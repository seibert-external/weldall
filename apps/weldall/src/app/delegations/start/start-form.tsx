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
import type { DelegationView } from "@/server/delegations/lifecycle";
import { SignOutButton } from "../../access-denied/sign-out-button";
import { send, type Refusal } from "../browser-api";
import { endingOf, useFormatDate } from "../delegation-text";

/** Lets the person an agent service asked allow or decline exactly what Weldall stored. */
export function StartForm({ request, email }: { request: string; email: string }) {
  const formatDate = useFormatDate();
  // A POST, because it stores the request; opening the same link again finds the same one.
  const opened = useQuery<DelegationView, Refusal>({
    queryKey: ["delegation-request", request],
    retry: false,
    queryFn: () => send("/api/delegations/requests", { request }),
  });
  const decide = useMutation<DelegationView, Refusal, "allow" | "decline">({
    mutationFn: (decision) =>
      send(`/api/delegations/${encodeURIComponent(opened.data!.id)}/decision`, { decision }),
  });
  if (opened.isPending) return <Text color="secondary">Loading…</Text>;
  if (opened.error) return <Unavailable refusal={opened.error} request={request} email={email} />;

  const delegation = decide.data ?? opened.data;
  if (delegation.status !== "OPEN") return <Decided delegation={delegation} />;

  const { service, rights, replaces, expiresAt } = delegation;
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
      <Text as="p" className="wrap-anywhere">
        It runs at {service.name} ({service.clientId}), also when you are away.
      </Text>
      {rights.map(({ resource, scopes }) => (
        <section key={resource.key} className="border-t border-[var(--color-border)] pt-5">
          <VStack gap={2} hAlign="stretch">
            <Heading level={2}>{resource.name}</Heading>
            <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
              {scopes.map(({ key, says }) => (
                <li key={key}>
                  <Text className="wrap-anywhere">{says}</Text>
                </li>
              ))}
            </ul>
          </VStack>
        </section>
      ))}
      <VStack gap={3} hAlign="stretch" className="border-t border-[var(--color-border)] pt-5">
        <Text as="p">
          With this permission it cannot change, create, delete or send anything there.
        </Text>
        <Text as="p">
          A language model may decide what it reads. What it reads goes to {service.name}. To these
          services it looks as if you were accessing them yourself; only Weldall records that it was
          your agent. Title and instructions come from {service.name}. Allow this only if you handed
          the agent over yourself.
        </Text>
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
      <Details delegation={delegation} />
      {decide.error && <Refused title="Cannot continue" refusal={decide.error} request={request} />}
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
          label="Allow"
          variant="primary"
          isLoading={decide.isPending && decide.variables === "allow"}
          isDisabled={decide.isPending}
          onClick={() => decide.mutate("allow")}
        />
      </HStack>
    </VStack>
  );
}

/** The service's words, in quotes that they cannot close. */
function Title({
  delegation,
  children,
}: {
  delegation: DelegationView;
  children?: React.ReactNode;
}) {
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
function Details({ delegation }: { delegation: DelegationView }) {
  const rows = [
    ["Agent ID", delegation.agentId],
    ["Permission ID", delegation.id],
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
