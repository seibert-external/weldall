"use client";

import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { TableBody, TableCell, TableContext, TableRow } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import { useTRPC } from "@/trpc/react";
import { useOperationToast } from "../../_components/use-operation-toast";
import { ResizableTableHeader } from "../resizable-table";

interface Lease {
  id: string;
  title: string;
  automationId: string;
  owner: string;
  connectorName: string;
  connection: string;
  expiresAt: string | null;
}
const emptyLeases: Lease[] = [];
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** All active connection leases; revoking one stops the automation that uses it. */
export function ConnectionLeasesTable() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const operationToast = useOperationToast();
  const leases = useQuery(trpc.admin.managed.leases.queryOptions());
  const [leaseToRevoke, setLeaseToRevoke] = useState<{ id: string; title: string } | null>(null);
  const revoke = useMutation(
    trpc.admin.managed.revokeLease.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: trpc.admin.managed.leases.queryKey() });
        setLeaseToRevoke(null);
        operationToast.success("Lease revoked", "lease-revoke");
      },
      onError: (error) => operationToast.error("Could not revoke lease", error, "lease-revoke"),
    }),
  );
  const columns = useMemo<ColumnDef<Lease>[]>(
    () => [
      {
        id: "automation",
        header: "Automation",
        size: 360,
        minSize: 200,
        cell: ({ row }) => (
          <div className="grid gap-1">
            <span>{row.original.title}</span>
            <Text color="secondary">{row.original.automationId}</Text>
          </div>
        ),
      },
      { accessorKey: "owner", header: "Owner", size: 240, minSize: 140 },
      {
        id: "connection",
        header: "Connection",
        size: 240,
        minSize: 140,
        cell: ({ row }) => (
          <div className="grid gap-1">
            <span>{row.original.connectorName}</span>
            <Text color="secondary">{row.original.connection}</Text>
          </div>
        ),
      },
      {
        id: "expires",
        header: "Expires",
        size: 140,
        minSize: 110,
        cell: ({ row }) => dateFormatter.format(new Date(row.original.expiresAt!)),
      },
      {
        id: "revoke",
        header: "",
        size: 120,
        enableResizing: false,
        cell: ({ row }) => (
          <div className="flex justify-end">
            <Button
              isDisabled={revoke.isPending}
              label="Revoke"
              onClick={() => setLeaseToRevoke(row.original)}
              size="sm"
              variant="destructive"
            />
          </div>
        ),
      },
    ],
    [revoke.isPending],
  );
  const table = useReactTable({
    data: leases.data ?? emptyLeases,
    columns,
    enableSorting: false,
    columnResizeMode: "onChange",
    getCoreRowModel: getCoreRowModel(),
  });
  if (leases.error)
    return (
      <Banner
        container="card"
        status="error"
        title="Could not load leases"
        description={leases.error.message}
      />
    );
  return (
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
        <div className="w-full overflow-x-auto" role="group" aria-label="Connection leases">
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
              {!table.getRowModel().rows.length ? (
                <TableRow>
                  <TableCell colSpan={columns.length}>
                    <Text color="secondary">
                      {leases.data ? "No active leases." : "Loading leases…"}
                    </Text>
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </table>
        </div>
      </Card>
      <Text color="secondary">The 200 newest active leases are listed.</Text>
      <AlertDialog
        actionLabel="Revoke lease"
        description={`Revoke ${leaseToRevoke?.title ?? "this lease"}? The automation can no longer use this connection. Other connections confirmed with it for this automation are revoked too. Its owner has to request and confirm a new lease.`}
        isActionLoading={revoke.isPending}
        isOpen={Boolean(leaseToRevoke)}
        onAction={() => {
          if (leaseToRevoke) revoke.mutate({ id: leaseToRevoke.id });
        }}
        onOpenChange={(open) => {
          if (!open && !revoke.isPending) setLeaseToRevoke(null);
        }}
        title="Revoke lease?"
      />
    </TableContext.Provider>
  );
}
