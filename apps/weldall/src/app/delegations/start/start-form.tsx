"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { banWords } from "@/server/delegations/bans";
import type { DelegationView, OpenedDelegation } from "@/server/delegations/lifecycle";
import { SignOutButton } from "../../access-denied/sign-out-button";
import { Refusal, send } from "../browser-api";
import { asPart, endingOf, isFullAccess, useFormatDate } from "../delegation-text";
import { forgetRequest } from "../pending-request";
import { chosenConnections, ConnectionChoices, COVERS_SHOWN } from "./connection-choices";

/** Lets the person an agent service asked allow or decline exactly what Weldall stored. */
export function StartForm({ request, email }: { request: string; email: string }) {
  const formatDate = useFormatDate();
  const [ticked, setTicked] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => void forgetRequest(), []);
  // A POST, because it stores the request; opening the same link again finds the same one.
  const opened = useQuery<OpenedDelegation, Refusal>({
    queryKey: ["delegation-request", request],
    retry: false,
    queryFn: () => send("/api/delegations/requests", { request }),
  });
  const choices = opened.data?.choices;
  const chosen = new Set(
    Object.values(choices ?? {}).flatMap((offered) =>
      chosenConnections(offered, ticked).map(({ id }) => id),
    ),
  );
  const decide = useMutation<DelegationView, Refusal, "allow" | "decline">({
    mutationFn: (decision) =>
      send(`/api/delegations/${encodeURIComponent(opened.data!.id)}/decision`, {
        decision,
        ...(decision === "allow" ? { connections: [...chosen] } : {}),
      }),
  });
  if (opened.isPending) return <Text color="secondary">Loading…</Text>;
  if (opened.error) return <Unavailable refusal={opened.error} request={request} email={email} />;

  const delegation = decide.data ?? opened.data;
  if (delegation.status !== "OPEN") return <Decided delegation={delegation} />;

  const { service, rights, connectors, replaces, expiresAt } = delegation;
  const isFull = isFullAccess(delegation);
  const readOnly = rights.filter(({ scopes }) => scopes.every(({ mode }) => mode === "READ"));
  const { obstacle } = opened.data;
  const obstacles = obstacle
    ? obstacleWords(obstacle)
    : connectors.flatMap(({ connector: { key, name } }) => {
        const connections = choices?.[key] ?? [];
        if (connections.some(({ id }) => chosen.has(id))) return [];
        return connections.length
          ? `Choose at least one connection for ${name}.`
          : `Connect your account to ${name} first.`;
      });
  return (
    <VStack gap={5} hAlign="stretch">
      <VStack gap={2} hAlign="stretch">
        <Heading level={1}>May this agent work in your name?</Heading>
        <Title delegation={delegation}>
          <Badge label={replaces ? "Replaces an earlier permission" : "New agent"} variant="info" />
        </Title>
        <Text as="p" color="secondary">
          This title comes from {service.name}.
        </Text>
      </VStack>
      {isFull && (
        <Banner
          status="warning"
          title="This agent can change, send and delete in your name"
          description={`It does so without asking you again, and not everything it does can be undone.${readOnly.length ? " This applies wherever you see “Full access” below." : ""}`}
        />
      )}
      <Text as="p" className="wrap-anywhere">
        It runs at {service.name} ({service.clientId}), also when you are away.
      </Text>
      {connectors.map(({ connector, except }) => (
        <Part key={connector.key} name={connector.name} isFull>
          <Reach connector={connector} except={except} />
          {choices && (
            <ConnectionChoices
              connector={connector}
              choices={choices[connector.key] ?? []}
              chosen={chosen}
              onChange={(id, isChosen) =>
                setTicked(new Set(isChosen ? [...chosen, id] : [...chosen].filter((o) => o !== id)))
              }
              request={request}
            />
          )}
        </Part>
      ))}
      {rights.map((right) => (
        <Part
          key={right.resource.key}
          name={right.resource.name}
          isFull={!readOnly.includes(right)}
        >
          <Rights right={right} isUnsure={obstacle !== null} />
          {isFull && readOnly.includes(right) && <Text as="p">{READ_ONLY}</Text>}
        </Part>
      ))}
      <VStack gap={3} hAlign="stretch" className="border-t border-[var(--color-border)] pt-5">
        {isFull ? (
          <Text as="p">
            A language model may decide what it does, and text that others wrote, such as an e-mail,
            can mislead it. What it reads goes to {service.name}. To these services it looks as if
            you were doing it yourself; only Weldall records that it was your agent. Title and
            instructions come from {service.name}. Allow this only if you handed the agent over
            yourself.
          </Text>
        ) : (
          <>
            <Text as="p">{READ_ONLY}</Text>
            <Text as="p">
              A language model may decide what it reads. What it reads goes to {service.name}. To
              these services it looks as if you were accessing them yourself; only Weldall records
              that it was your agent. Title and instructions come from {service.name}. Allow this
              only if you handed the agent over yourself.
            </Text>
          </>
        )}
        {replaces && (
          <Text as="p">
            Your earlier permission for this agent works until {formatDate(replaces.expiresAt)}.
            Allowing this one ends it.
          </Text>
        )}
        <Text as="p">
          Works until {formatDate(expiresAt)}. You can end it any time under Running in your name.
        </Text>
      </VStack>
      <Details delegation={delegation} choices={choices} />
      {decide.error && <Refused title="Cannot continue" refusal={decide.error} request={request} />}
      <div id="cannot-allow" role="status" className="grid gap-1 empty:hidden">
        {obstacles.map((obstacle, index) => (
          <Text key={index} as="p" color="secondary">
            {obstacle}
          </Text>
        ))}
      </div>
      <HStack gap={2} hAlign="end">
        <Button
          type="button"
          label="Decline"
          variant="secondary"
          isLoading={decide.isPending && decide.variables === "decline"}
          isDisabled={decide.isPending}
          onClick={() => decide.mutate("decline")}
        />
        <Button
          type="button"
          label={isFull ? "Allow full access" : "Allow"}
          variant="primary"
          isLoading={decide.isPending && decide.variables === "allow"}
          isDisabled={decide.isPending || obstacles.length > 0}
          aria-describedby="cannot-allow"
          onClick={() => decide.mutate("allow")}
        />
      </HStack>
    </VStack>
  );
}

/** Why the person cannot allow the request now, although they can read and decline it. */
const obstacleWords = ({ reason, message }: NonNullable<OpenedDelegation["obstacle"]>): string[] =>
  reason === "directory_unavailable"
    ? [
        "Weldall cannot check your rights at the moment. Reload this page in a few minutes to allow the agent.",
      ]
    : [new Refusal(reason).message, ...(reason === "right_withdrawn" ? [message] : [])];

const READ_ONLY = "With this permission it cannot change, create, delete or send anything there.";

/** One service or connector, and whether the agent can only read there. */
function Part({ name, isFull, children }: { name: string; isFull: boolean; children: ReactNode }) {
  return (
    <section className="border-t border-[var(--color-border)] pt-5">
      <VStack gap={2} hAlign="stretch">
        <div className="flex flex-wrap items-center gap-2">
          <Heading level={2}>{name}</Heading>
          <Badge
            label={isFull ? "Full access" : "Read only"}
            variant={isFull ? "warning" : "neutral"}
          />
        </div>
        {children}
      </VStack>
    </section>
  );
}

function Bullets({ items }: { items: string[] }) {
  return (
    <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
      {items.map((item, index) => (
        <li key={index}>
          <Text className="wrap-anywhere">{item}</Text>
        </li>
      ))}
    </ul>
  );
}

/** What the agent can do through a connector: everything but what administrators forbid. */
function Reach({
  connector,
  except,
}: Pick<DelegationView["connectors"][number], "connector" | "except">) {
  const all = connector.capabilities.includes("mcp")
    ? "It can use every tool there that you can use with your connection, also those that create, change, send and delete"
    : "It can do everything there that you can do with your connection: read, create, change, send and delete";
  return (
    <>
      <Text as="p">
        {all}
        {except.length ? ", except:" : "."}
      </Text>
      {except.length > 0 && <Bullets items={except} />}
      {except.includes(banWords("mail.send")) && (
        <Text as="p" color="secondary">
          Mail that the service sends by itself, such as invitations and notices about shared files,
          is not covered.
        </Text>
      )}
    </>
  );
}

/** What the agent may do at one service, with what it can change before what it can only read. */
function Rights({
  right: { scopes, limits },
  isUnsure,
}: {
  right: DelegationView["rights"][number];
  /** Nobody can tell at the moment whether the limits apply to the person. */
  isUnsure: boolean;
}) {
  const lists = (["FULL", "READ"] as const)
    .map((mode) => ({ mode, says: scopes.filter((s) => s.mode === mode).map(({ says }) => says) }))
    .filter(({ says }) => says.length);
  return (
    <>
      {lists.map(({ mode, says }) => (
        <VStack key={mode} gap={1} hAlign="stretch">
          {lists.length > 1 && (
            <Text as="p">{mode === "FULL" ? "It can read and change:" : "It can only read:"}</Text>
          )}
          <Bullets items={says} />
        </VStack>
      ))}
      {limits.length > 0 && (
        <Text as="p" color="secondary" className="wrap-anywhere">
          {isUnsure
            ? "If one of these limits applies to you, it applies to the agent as well: "
            : "What limits you there also limits the agent: "}
          {limits.map(asPart).join("; ")}.
        </Text>
      )}
    </>
  );
}

/** The service's words, in quotes that they cannot close. */
function Title({ delegation, children }: { delegation: DelegationView; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Text weight="semibold" className="wrap-anywhere">
        {JSON.stringify(delegation.title)}
      </Text>
      {children}
    </div>
  );
}

/** What became of the request, now or when the link was used before. */
function Decided({ delegation }: { delegation: DelegationView }) {
  const formatDate = useFormatDate();
  const { status, endedBy, expiresAt, service } = delegation;
  return (
    <VStack gap={4} hAlign="stretch">
      <Heading level={1}>Permission for an agent</Heading>
      <Title delegation={delegation} />
      <Text as="p">
        {status === "ACTIVE"
          ? `You allowed this until ${formatDate(expiresAt)}.`
          : endingOf(delegation, formatDate)}
      </Text>
      {endedBy === "EXPIRED" && (
        <Text as="p">Ask {service.name} for a new link if the agent should work for you.</Text>
      )}
      <Text as="p">
        See everything that runs for you under <Link href="/delegations">Running in your name</Link>
        .
      </Text>
      <Details delegation={delegation} />
    </VStack>
  );
}

/** The login comes back to the same request. */
const loginFor = (request: string) => `/login?delegation=${request}`;

function Refused({
  title,
  refusal,
  request,
}: {
  title: string;
  refusal: Refusal;
  request: string;
}) {
  return (
    <VStack gap={2} hAlign="stretch">
      <Banner status="error" title={title} description={refusal.message} />
      {refusal.detail && (
        <Text as="p" color="secondary" className="wrap-anywhere">
          {refusal.detail}
        </Text>
      )}
      {/* Signs out first: with a session, the login page would only send the person back here. */}
      {(refusal.code === "unauthorized" || refusal.code === "sign_in_again") && (
        <SignOutButton label="Sign in again" returnTo={loginFor(request)} />
      )}
    </VStack>
  );
}

/** Nothing about the agent: the person signed in may not be the one the link was made for. */
function Unavailable({
  refusal,
  request,
  email,
}: {
  refusal: Refusal;
  request: string;
  email: string;
}) {
  return (
    <VStack gap={4} hAlign="stretch">
      <Refused title="Request unavailable" refusal={refusal} request={request} />
      {refusal.code === "forbidden" && (
        <>
          <Text as="p" className="wrap-anywhere">
            You are signed in as {email}. Sign out to open the link as the person who handed the
            agent over.
          </Text>
          <SignOutButton returnTo={loginFor(request)} />
        </>
      )}
    </VStack>
  );
}

/** What support and the agent service need: ids, addresses and the names of the rights. */
function Details({
  delegation,
  choices,
}: {
  delegation: DelegationView;
  choices?: OpenedDelegation["choices"] | undefined;
}) {
  const rows = [
    ["Agent ID", delegation.agentId],
    ["Permission ID", delegation.id],
    ...delegation.connectors.map(({ connector: { key, name }, connections }) => [
      name,
      [key, ...connections.map(({ name, id }) => `${name} (${id})`)].join(", "),
    ]),
    ...delegation.connectors.flatMap(({ connector: { key } }) =>
      (choices?.[key] ?? [])
        .filter(({ covers }) => covers.length > COVERS_SHOWN)
        .map(({ name, covers }) => [`“${name}” covers`, covers.join(", ")]),
    ),
    ...delegation.rights.map(({ resource, scopes }) => [
      resource.name,
      `${scopes.map(({ key }) => key).join(", ")} at ${resource.identifier}`,
    ]),
  ];
  return (
    <Collapsible trigger={<Text color="secondary">Technical details</Text>} defaultIsOpen={false}>
      <div className="mt-3">
        <MetadataList label={{ position: "start", width: "clamp(5.5rem, 32%, 10rem)" }}>
          {rows.map(([label, value], index) => (
            <MetadataListItem key={index} label={label!} className="wrap-anywhere">
              <span className="wrap-anywhere">{value}</span>
            </MetadataListItem>
          ))}
        </MetadataList>
      </div>
    </Collapsible>
  );
}
