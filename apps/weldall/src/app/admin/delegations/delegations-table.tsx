"use client";

import { useMemo, useState } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Pagination } from "@astryxdesign/core/Pagination";
import { Selector } from "@astryxdesign/core/Selector";
import { TableBody, TableCell, TableContext, TableRow } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from "@tanstack/react-table";
import { parseAsInteger, parseAsString, parseAsStringLiteral, useQueryStates } from "nuqs";
import type { AdminDelegation } from "@/server/delegations/admin";
import { useTRPC } from "@/trpc/react";
import { useOperationToast } from "../../_components/use-operation-toast";
import { OverflowFade, ResizableTableHeader } from "../resizable-table";

const PAGE_SIZE = 50;
const statuses = ["active", "open", "ended"] as const;
const statusOptions = [
  { value: "active", label: "Active" },
  { value: "open", label: "Not answered yet" },
  { value: "ended", label: "Ended" },
];
const endings: Record<NonNullable<AdminDelegation["endedBy"]>, string> = {
  EXPIRED: "Expired",
  DECLINED: "Declined",
  OWNER: "Ended by the person",
  ADMIN: "Ended by an administrator",
  SERVICE: "Given back by the service",
  REPLACED: "Replaced by a newer one",
  ACCOUNT_DISABLED: "Account disabled",
  IDENTITY_CHANGED: "Another identity signed in",
};
const noDelegations: AdminDelegation[] = [];
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** The filter "Service" names a connector or a resource; their keys can be equal. */
const placeOf = (kind: "connector" | "resource", key: string) => `${kind}:${key}`;
/** What the address holds for a choice there. A right belongs to the resource chosen before. */
export function placeFilter(value: string | null) {
  const [, kind, key] = value?.match(/^(connector|resource):(.*)$/) ?? [];
  return {
    connector: kind === "connector" ? key! : null,
    resource: kind === "resource" ? key! : null,
    right: null,
    page: 1,
  };
}

/** All delegations. Administrators end them here; only the person can allow or extend one. */
export function DelegationsTable() {
  const trpc = useTRPC();
  const [chosen, setChosen] = useState<AdminDelegation | null>(null);
  const [isEnding, setIsEnding] = useState(false);
  const [filters, setFilters] = useQueryStates(
    {
      person: parseAsString.withDefault(""),
      service: parseAsString.withDefault(""),
      connector: parseAsString.withDefault(""),
      resource: parseAsString.withDefault(""),
      right: parseAsString.withDefault(""),
      status: parseAsStringLiteral(statuses),
      page: parseAsInteger.withDefault(1),
    },
    { history: "replace", shallow: true },
  );
  const { person, service, connector, resource, right, status } = filters;
  const page = Math.max(1, filters.page);
  const delegations = useQuery(
    trpc.admin.delegations.list.queryOptions({
      page,
      pageSize: PAGE_SIZE,
      ...(person ? { person } : {}),
      ...(service ? { service } : {}),
      ...(connector ? { connector } : {}),
      ...(resource ? { resource } : {}),
      ...(right ? { scope: right } : {}),
      ...(status ? { status: upperStatus[status] } : {}),
    }),
  );
  const options = useQuery(trpc.admin.delegations.filterOptions.queryOptions());
  const resources = options.data?.resources ?? [];
  const rights = new Set(
    resources.filter(({ key }) => !resource || key === resource).flatMap(({ scopes }) => scopes),
  );

  const columns = useMemo<ColumnDef<AdminDelegation>[]>(
    () => [
      {
        id: "person",
        header: "Person",
        size: 175,
        minSize: 140,
        cell: ({ row }) => (
          <OverflowFade title={row.original.person.email}>{row.original.person.email}</OverflowFade>
        ),
      },
      {
        id: "service",
        header: "Agent service",
        size: 125,
        minSize: 110,
        cell: ({ row }) => (
          <OverflowFade title={row.original.service.clientId}>
            {row.original.service.name}
          </OverflowFade>
        ),
      },
      {
        accessorKey: "agentId",
        header: "Agent ID",
        size: 125,
        minSize: 110,
        cell: ({ getValue }) => (
          <OverflowFade title={getValue<string>()}>
            <code className="whitespace-nowrap text-sm">{getValue<string>()}</code>
          </OverflowFade>
        ),
      },
      {
        id: "rights",
        header: "Services and rights",
        size: 195,
        minSize: 160,
        cell: ({ row }) => (
          <div className="grid gap-1">
            {row.original.connectors.map(({ key, name, except }) => (
              <span key={key} className="wrap-anywhere">
                {`${name}: full access${except.length ? `, except: ${except.join("; ")}` : ""}`}
              </span>
            ))}
            {row.original.rights.map((entry) => (
              <span key={entry.resource.key} className="wrap-anywhere">
                {`${entry.resource.name}: ${entry.scopes.join(", ")}`}
              </span>
            ))}
          </div>
        ),
      },
      {
        id: "status",
        header: "Status",
        size: 185,
        minSize: 130,
        cell: ({ row: { original: delegation } }) => (
          <div className="grid justify-items-start gap-1">
            <Badge {...badgeOf(delegation)} />
            {delegation.status === "ACTIVE" && delegation.access === "full" && (
              <Badge label="Full access" variant="warning" />
            )}
            {delegation.status === "ACTIVE" && delegation.halted && (
              <Text color="secondary">
                {delegation.halted === "all" ? "Halted" : "Partly halted"}
              </Text>
            )}
            {delegation.canReturn && (
              <Text color="secondary">Works again if maxDays is raised</Text>
            )}
          </div>
        ),
      },
      {
        // One column for both dates: with two, the buttons are out of sight on a usual screen.
        id: "expires",
        header: "Expires",
        size: 130,
        minSize: 110,
        cell: ({ row: { original: delegation } }) => (
          <div className="grid gap-1">
            <DateText value={delegation.expiresAt} />
            <Text color="secondary">
              {delegation.confirmedAt ? (
                <>
                  Confirmed <DateText value={delegation.confirmedAt} />
                </>
              ) : (
                "Never confirmed"
              )}
            </Text>
          </div>
        ),
      },
      {
        id: "actions",
        header: "",
        size: 145,
        enableResizing: false,
        cell: ({ row }) => (
          <div className="flex justify-end gap-2">
            <Button
              href={`/admin/audit?delegation=${encodeURIComponent(row.original.id)}`}
              label="History"
              size="sm"
              variant="ghost"
            />
            {(row.original.status === "ACTIVE" || row.original.canReturn) && (
              <Button
                label="End"
                onClick={() => {
                  setChosen(row.original);
                  setIsEnding(true);
                }}
                size="sm"
                variant="destructive"
              />
            )}
          </div>
        ),
      },
    ],
    [],
  );
  const table = useReactTable({
    data: delegations.data?.items ?? noDelegations,
    columns,
    enableSorting: false,
    columnResizeMode: "onChange",
    getCoreRowModel: getCoreRowModel(),
  });
  const isFiltered = Boolean(person || service || connector || resource || right || status);

  return (
    <>
      <div className="admin-audit-filters" aria-label="Agent delegation filters">
        <TextInput
          hasClear
          isLabelHidden
          label="Person"
          onChange={(value) => void setFilters({ person: value || null, page: 1 })}
          placeholder="Email contains…"
          startIcon="search"
          value={person}
          width={240}
        />
        <Selector
          hasClear
          isLabelHidden
          label="Agent service"
          onChange={(value) => void setFilters({ service: value, page: 1 })}
          options={(options.data?.services ?? []).map(({ clientId, name }) => ({
            value: clientId,
            label: name,
          }))}
          placeholder="All agent services"
          value={service || null}
          width={200}
        />
        <Selector
          hasClear
          isLabelHidden
          label="Service"
          onChange={(value) => void setFilters(placeFilter(value))}
          options={[
            ...(options.data?.connectors ?? []).map(({ key, name }) => ({
              value: placeOf("connector", key),
              label: `${name} (connector)`,
            })),
            ...resources.map(({ key, name }) => ({ value: placeOf("resource", key), label: name })),
          ]}
          placeholder="All services"
          value={
            connector
              ? placeOf("connector", connector)
              : resource
                ? placeOf("resource", resource)
                : null
          }
          width={200}
        />
        <Selector
          hasClear
          isLabelHidden
          label="Right"
          isDisabled={Boolean(connector)}
          onChange={(value) => void setFilters({ right: value, page: 1 })}
          options={[...rights].sort().map((key) => ({ value: key, label: key }))}
          placeholder="All rights"
          value={right || null}
          width={200}
        />
        <Selector
          hasClear
          isLabelHidden
          label="Status"
          onChange={(value) =>
            void setFilters({ status: value as (typeof statuses)[number] | null, page: 1 })
          }
          options={statusOptions}
          placeholder="Any status"
          value={status}
          width={170}
        />
      </div>
      {delegations.error ? (
        <Banner
          container="card"
          status="error"
          title="Could not load agent delegations"
          description={delegations.error.message}
        />
      ) : (
        <div>
          <TableContext.Provider
            value={{
              density: "balanced",
              dividers: "grid",
              hasHover: false,
              isStriped: false,
              textOverflow: "wrap",
              verticalAlign: "middle",
            }}
          >
            <Card>
              <div className="w-full overflow-x-auto" role="group" aria-label="Agent delegations">
                <table
                  className="admin-resizable-table table-fixed border-collapse text-left"
                  style={{ minWidth: "100%", width: table.getTotalSize() }}
                >
                  <ResizableTableHeader table={table} />
                  <TableBody>
                    {table.getRowModel().rows.map((row) => (
                      <TableRow key={row.id}>
                        {row.getVisibleCells().map((cell) => (
                          <TableCell key={cell.id} style={{ width: cell.column.getSize() }}>
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                    {!table.getRowModel().rows.length && (
                      <TableRow>
                        <TableCell colSpan={columns.length}>
                          <Text color="secondary">
                            {delegations.isPending
                              ? "Loading agent delegations…"
                              : isFiltered
                                ? "No agent delegations match these filters."
                                : "No one has allowed an agent yet."}
                          </Text>
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </table>
              </div>
            </Card>
          </TableContext.Provider>
          <div className="admin-table-footer">
            <Pagination
              label="Agent delegation pages"
              onChange={(next) => void setFilters({ page: next })}
              page={page}
              pageSize={PAGE_SIZE}
              totalItems={delegations.data?.total ?? 0}
              variant="count"
            />
          </div>
        </div>
      )}
      {/* Closed but not removed: the dialog itself gives the focus back to the button. */}
      {chosen && (
        <EndDelegationDialog
          delegation={chosen}
          isOpen={isEnding}
          onClose={() => setIsEnding(false)}
        />
      )}
    </>
  );
}

const upperStatus = { active: "ACTIVE", open: "OPEN", ended: "ENDED" } as const;

function badgeOf({ status, endedBy }: AdminDelegation): { label: string; variant: BadgeVariant } {
  if (status === "ACTIVE") return { label: "Active", variant: "success" };
  if (status === "OPEN") return { label: "Not answered yet", variant: "warning" };
  return { label: endedBy ? endings[endedBy] : "Ended", variant: "neutral" };
}

const DateText = ({ value }: { value: string }) => (
  <time className="whitespace-nowrap">{dateFormatter.format(new Date(value))}</time>
);

/** Calls through connectors ask Weldall each time; tokens for services stay valid for minutes. */
function whenEnded({ person, rights, connectors }: AdminDelegation): string {
  const lost = `gets no further access in the name of ${person.email}`;
  if (!connectors.length) return `${lost}. Access it already has stops within about 11 minutes.`;
  if (!rights.length) return `${lost} and stops at once.`;
  return `${lost}. Through connectors it stops at once, at connected services within about 11 minutes.`;
}

export function EndDelegationDialog({
  delegation,
  isOpen,
  onClose,
}: {
  delegation: AdminDelegation;
  isOpen: boolean;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const operationToast = useOperationToast();
  const end = useMutation(
    trpc.admin.delegations.end.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: trpc.admin.delegations.list.queryKey() });
        onClose();
        operationToast.success("Delegation ended", "delegation-end");
      },
      onError: (error) =>
        operationToast.error("Could not end the delegation", error, "delegation-end"),
    }),
  );
  return (
    <AlertDialog
      actionLabel="End delegation"
      description={`The agent ${delegation.agentId} at ${delegation.service.name} ${whenEnded(delegation)} Only the person can allow it again.`}
      isActionLoading={end.isPending}
      isOpen={isOpen}
      onAction={() => end.mutate({ id: delegation.id })}
      onOpenChange={(open) => {
        if (!open && !end.isPending) onClose();
      }}
      title="End this delegation?"
    />
  );
}
