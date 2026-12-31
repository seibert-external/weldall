"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Text } from "@astryxdesign/core/Text";
import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { Fragment, useState, type ReactNode } from "react";
import type { DelegationView } from "@/server/delegations/lifecycle";
import { useOperationToast } from "../_components/use-operation-toast";
import { send, type Refusal } from "./browser-api";
import { ConnectAccount } from "./connect-account";
import { asPart, endingOf, haltWords, isFullAccess, useFormatDate } from "./delegation-text";

/** The active leases that a person allowed together for one automation. */
export interface Automation {
  id: string;
  title: string;
  automationId: string;
  expiresAt: string;
  connections: string[];
}
type Entry =
  | ({ type: "agent" } & Pick<DelegationView, "id" | "title" | "rights" | "connectors">)
  | { type: "automation"; id: string; title: string };

/** What an agent uses at one connector, and what is gone there. */
function connectorLines(
  { connector: { name }, connections, except, lost }: DelegationView["connectors"][number],
  isActive: boolean,
): string[] {
  const forbidden = except.length ? `, except: ${except.join("; ")}` : "";
  const using = connections.map((connection) => connection.name).join(", ");
  return [
    ...(!isActive ? [`${name}: asks for full access${forbidden}`] : []),
    ...(isActive && using ? [`${name}: full access with ${using}${forbidden}`] : []),
    ...(lost
      ? [
          `${name}: ${using ? "a" : "the"} connection was deleted, so the agent cannot use it any more.`,
        ]
      : []),
  ];
}

/**
 * Agents and automations of the person, each with its end; what ended stays below, closed. What only
 * a lowered `maxDays` stops is listed there with an end, too, because it could work again.
 */
export function RunningList({
  delegations,
  automations,
}: {
  delegations: DelegationView[];
  automations: Automation[];
}) {
  const formatDate = useFormatDate();
  const [entry, setEntry] = useState<Entry | null>(null);
  const [isEnding, setIsEnding] = useState(false);
  const askToEnd = (chosen: Entry) => {
    setEntry(chosen);
    setIsEnding(true);
  };
  const agents = delegations.filter(({ status }) => status !== "ENDED");
  const ended = delegations.filter(({ status }) => status === "ENDED");
  return (
    <>
      {!agents.length && !automations.length && (
        <Card>
          <EmptyState
            description="Agents and automations that you allow to work for you appear here, and you can end them here."
            headingLevel={2}
            title="Nothing runs in your name"
          />
        </Card>
      )}
      {agents.length > 0 && (
        <Section title="Agents">
          {agents.map((agent) => {
            const { id, title, status, service, rights, connectors, expiresAt, halted } = agent;
            const isActive = status === "ACTIVE";
            return (
              <Row
                key={id}
                id={id}
                title={title}
                badge={
                  isActive ? (
                    <>
                      <Badge label="Active" variant="success" />
                      {isFullAccess(agent) && <Badge label="Full access" variant="warning" />}
                    </>
                  ) : (
                    <Badge label="Waiting for your answer" variant="warning" />
                  )
                }
                onEnd={isActive ? () => askToEnd({ type: "agent", ...agent }) : null}
              >
                <Text as="p" className="wrap-anywhere">
                  Runs at {service.name} ({service.clientId})
                </Text>
                {connectors
                  .flatMap((entry) => connectorLines(entry, isActive))
                  .map((line, index) => (
                    <Text key={index} as="p" className="wrap-anywhere">
                      {line}
                    </Text>
                  ))}
                {isActive &&
                  connectors.map((entry) => <Renewals key={entry.connector.key} {...entry} />)}
                {rights.map(({ resource, scopes }) => (
                  <Text key={resource.key} as="p" className="wrap-anywhere">
                    {resource.name}:{" "}
                    {scopes
                      .map(
                        ({ says, mode }) =>
                          `${asPart(says)}${mode === "FULL" ? " (full access)" : ""}`,
                      )
                      .join("; ")}
                  </Text>
                ))}
                {isActive && halted && <Text as="p">{haltWords[halted]}</Text>}
                <Text as="p" color="secondary">
                  {isActive
                    ? `Works until ${formatDate(expiresAt)}`
                    : `Open the link from ${service.name} again to answer.`}
                </Text>
              </Row>
            );
          })}
        </Section>
      )}
      {automations.length > 0 && (
        <Section title="Automations">
          {automations.map(({ id, title, automationId, expiresAt, connections }) => (
            <Row
              key={id}
              id={id}
              title={title}
              badge={<Badge label="Active" variant="success" />}
              onEnd={() => askToEnd({ type: "automation", id, title })}
            >
              <Text as="p" className="wrap-anywhere">
                {automationId}
              </Text>
              <Text as="p" className="wrap-anywhere">
                Uses your connections {connections.join(", ")}
              </Text>
              <Text as="p" color="secondary">
                Works until {formatDate(expiresAt)}
              </Text>
            </Row>
          ))}
        </Section>
      )}
      {ended.length > 0 && (
        <Collapsible
          trigger={<Text color="secondary">Ended ({ended.length})</Text>}
          defaultIsOpen={false}
        >
          <ul className="m-0 mt-3 flex list-none flex-col gap-3 p-0">
            {ended.map((delegation) => (
              <li key={delegation.id} className="flex flex-wrap items-start justify-between gap-4">
                <div className="grid min-w-0 flex-1 basis-64 gap-1">
                  <Text id={`title-${delegation.id}`} as="p" className="wrap-anywhere">
                    {JSON.stringify(delegation.title)}
                  </Text>
                  <Text as="p" color="secondary">
                    {endingOf(delegation, formatDate)}
                  </Text>
                </div>
                {delegation.canReturn && (
                  <EndButton
                    id={delegation.id}
                    onClick={() => askToEnd({ type: "agent", ...delegation })}
                  />
                )}
              </li>
            ))}
          </ul>
        </Collapsible>
      )}
      {/* Closed but not removed: the dialog itself gives the focus back to the button. */}
      {entry && <EndDialog entry={entry} isOpen={isEnding} onClose={() => setIsEnding(false)} />}
    </>
  );
}

/** The connections of an agent at one connector that need the person, or an administrator, first. */
function Renewals({ connector, connections }: DelegationView["connectors"][number]) {
  return connections
    .filter(({ needsReconnect }) => needsReconnect)
    .map(({ id, name, shared }) => (
      <Fragment key={id}>
        <Text as="p" className="wrap-anywhere">
          {connector.name}: “{name}” must be reconnected{shared ? " by an administrator" : ""}.
          Until then the agent cannot use it.
        </Text>
        {!shared && <ConnectAccount connector={connector} reconnect={{ id, name }} />}
      </Fragment>
    ));
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-3" aria-label={title}>
      <Heading level={2}>{title}</Heading>
      <Card padding={0}>
        <ul className="m-0 list-none divide-y divide-[var(--color-border)] p-0">{children}</ul>
      </Card>
    </section>
  );
}

function Row({
  id,
  title,
  badge,
  onEnd,
  children,
}: {
  id: string;
  title: string;
  badge: ReactNode;
  onEnd: (() => void) | null;
  children: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-4 p-4">
      <div className="grid min-w-0 flex-1 basis-64 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          {/* The service or the author chose the title: quotes that it cannot close say so. */}
          <Text id={`title-${id}`} weight="semibold" className="wrap-anywhere">
            {JSON.stringify(title)}
          </Text>
          {badge}
        </div>
        {children}
      </div>
      {onEnd && <EndButton id={id} onClick={onEnd} />}
    </li>
  );
}

function EndButton({ id, onClick }: { id: string; onClick: () => void }) {
  return (
    <Button
      aria-describedby={`title-${id}`}
      label="End"
      onClick={onClick}
      size="sm"
      type="button"
      variant="secondary"
    />
  );
}

/** Calls through connections ask Weldall each time; tokens for services stay valid for minutes. */
function whenEnded(entry: Entry): string {
  if (entry.type === "automation")
    return "can no longer use any of your connections. To let it work for you again, request and allow it again.";
  const stops = !entry.connectors.length
    ? "gets no further access. Access it already has stops within about 11 minutes."
    : entry.rights.length
      ? "gets no further access. Through your connections it stops at once, at connected services within about 11 minutes."
      : "gets no further access and stops at once.";
  return `${stops} To let it work for you again, ask its service for a new link.`;
}

/** Asks once more and ends one permission; for leases, with all connections allowed with it. */
export function EndDialog({
  entry,
  isOpen,
  onClose,
}: {
  entry: Entry;
  isOpen: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const operationToast = useOperationToast();
  const id = encodeURIComponent(entry.id);
  const end = useMutation<unknown, Refusal>({
    mutationFn: () =>
      entry.type === "agent"
        ? send(`/api/delegations/${id}/end`)
        : send(`/api/connectors/leases/${id}`, { decision: "revoke" }),
    onSuccess: () => {
      operationToast.success("Permission ended", "permission-end");
      // The server loaded the list, so only the server knows what is left of it.
      router.refresh();
      onClose();
    },
    onError: (error) =>
      operationToast.error("Could not end the permission", error, "permission-end"),
  });
  return (
    <AlertDialog
      actionLabel="End permission"
      description={`${JSON.stringify(entry.title)} ${whenEnded(entry)}`}
      isActionLoading={end.isPending}
      isOpen={isOpen}
      onAction={() => end.mutate()}
      onOpenChange={(open) => {
        if (!open && !end.isPending) onClose();
      }}
      title="End this permission?"
    />
  );
}
