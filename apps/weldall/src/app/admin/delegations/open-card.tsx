"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { VStack } from "@astryxdesign/core/Stack";
import {
  TableBody,
  TableCell,
  TableContext,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import type { OpenForAgents } from "@/server/delegations/open-for-agents";
import { useTRPC } from "@/trpc/react";

const documentation = "https://docs.weldall.ai/agent-delegations/";

/** What the manifest opens for agents and what it forbids them. It changes nothing. */
export function OpenForAgentsCard() {
  const trpc = useTRPC();
  const open = useQuery(trpc.admin.delegations.openForAgents.queryOptions());
  if (open.error)
    return (
      <Banner
        container="card"
        status="error"
        title="Could not load what is open for agents"
        description={open.error.message}
      />
    );
  return (
    <Card>
      <VStack gap={3} hAlign="stretch">
        <Heading level={2}>Open for agents</Heading>
        <Text as="p" color="secondary">
          Set in the manifest. Agents can use nothing that is not listed here.{" "}
          <Link href={documentation} target="_blank">
            How to open and forbid
          </Link>
        </Text>
        {open.data?.length ? (
          <OpenTable rows={open.data} />
        ) : (
          <Text as="p">
            {open.isPending ? "Loading what is open…" : "Nothing is open for agents yet."}
          </Text>
        )}
      </VStack>
    </Card>
  );
}

function OpenTable({ rows }: { rows: OpenForAgents[] }) {
  return (
    <TableContext.Provider
      value={{
        density: "balanced",
        dividers: "rows",
        hasHover: false,
        isStriped: false,
        textOverflow: "wrap",
        verticalAlign: "top",
      }}
    >
      <div className="w-full overflow-x-auto" role="group" aria-label="Open for agents">
        <table className="w-full min-w-[900px] border-collapse text-left">
          <TableHeader>
            <TableRow isHeaderRow>
              <TableHeaderCell scope="col">Service or connector</TableHeaderCell>
              <TableHeaderCell scope="col">What agents may do</TableHeaderCell>
              <TableHeaderCell scope="col">Forbidden</TableHeaderCell>
              <TableHeaderCell scope="col">Agent services</TableHeaderCell>
              <TableHeaderCell scope="col">Longest</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={`${row.kind}:${row.key}`}>
                <TableCell>
                  <div className="grid justify-items-start gap-1">
                    <Text className="wrap-anywhere" weight="semibold">
                      {row.name}
                    </Text>
                    <code className="text-sm wrap-anywhere">{row.key}</code>
                    <Text color="secondary">
                      {row.kind === "connector" ? "Connector" : "Service"}
                    </Text>
                    {row.halted && <Badge label="Halted" variant="error" />}
                    {!row.enabled && <Badge label="Disabled" variant="neutral" />}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="grid justify-items-start gap-1">
                    {row.rights === "full" ? (
                      <Badge label="Full access" variant="warning" />
                    ) : (
                      <Lines
                        lines={row.rights.map(({ key, mode }) => `${key} (${mode})`)}
                        empty=""
                      />
                    )}
                    {row.narrowedBy.length > 0 && (
                      <Text className="wrap-anywhere" color="secondary">
                        {`Limited by ${row.narrowedBy.join(", ")}`}
                      </Text>
                    )}
                    {row.haltedScopes.length > 0 && (
                      <Text className="wrap-anywhere" color="secondary">
                        {`Halted: ${row.haltedScopes.join(", ")}`}
                      </Text>
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  <Lines lines={row.except} empty="Nothing" />
                </TableCell>
                <TableCell>
                  <Lines
                    lines={row.services.map(
                      ({ name, halted }) => `${name}${halted ? " (halted)" : ""}`,
                    )}
                    empty="None"
                  />
                </TableCell>
                <TableCell>
                  <span className="whitespace-nowrap">
                    {row.maxDays === 1 ? "1 day" : `${row.maxDays} days`}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </table>
      </div>
    </TableContext.Provider>
  );
}

function Lines({ lines, empty }: { lines: string[]; empty: string }) {
  if (!lines.length) return <Text color="secondary">{empty}</Text>;
  return (
    <div className="grid gap-1">
      {lines.map((line) => (
        <span key={line} className="wrap-anywhere">
          {line}
        </span>
      ))}
    </div>
  );
}
