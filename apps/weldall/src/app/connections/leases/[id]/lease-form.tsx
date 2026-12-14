"use client";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { getLease } from "@/server/connectors/core/leases";

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const outcomes: Record<string, (expiresAt: string) => string> = {
  active: (expiresAt) =>
    `You confirmed this lease. It expires on ${dateFormatter.format(new Date(expiresAt))}.`,
  revoked: () => "This lease was revoked.",
  expired: () => "This lease has expired. Request it again from the CLI.",
};

type Lease = Omit<Awaited<ReturnType<typeof getLease>>, "expiresAt"> & { expiresAt: string };

/** Lets the owner confirm or decline exactly the calls Weldall stored for an automation. */
export function LeaseForm({ id }: { id: string }) {
  const url = `/api/connectors/leases/${encodeURIComponent(id)}`;
  const query = useQuery({
    queryKey: ["connection-lease", id],
    retry: false,
    queryFn: async () => {
      const response = await fetch(url, { cache: "no-store" });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error_description);
      return value as Lease;
    },
  });
  const decide = useMutation({
    mutationFn: async (decision: "confirm" | "decline") => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-weldall-csrf": "1" },
        body: JSON.stringify({ decision }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error_description);
      return result as { status: string };
    },
  });
  if (query.isPending) return <Text color="secondary">Loading connection lease…</Text>;
  if (query.error)
    return (
      <VStack gap={3} hAlign="stretch">
        <Banner status="error" title="Lease unavailable" description={query.error.message} />
        <Text as="p" color="secondary">
          <Link href="/login" isExternalLink>
            Sign in to Weldall
          </Link>{" "}
          as the person who requested the lease, then reload this page.
        </Text>
      </VStack>
    );
  const lease = query.data!;
  const status = decide.data?.status ?? lease.status;
  const about = (
    <VStack gap={1} hAlign="stretch">
      <Text type="label">{lease.title}</Text>
      <Text as="p" color="secondary" className="break-all">
        {lease.automationId} · {lease.id}
      </Text>
    </VStack>
  );
  if (status !== "pending")
    return (
      <VStack gap={4} hAlign="stretch">
        <Heading level={1}>Connection lease</Heading>
        {about}
        <Text as="p">
          {status === "revoked" && !lease.confirmed
            ? "This request was declined."
            : outcomes[status]?.(lease.expiresAt)}
        </Text>
      </VStack>
    );
  const free = lease.calls.some((call) =>
    call.queries?.some((query) => Object.values(query).includes(null)),
  );
  return (
    <VStack gap={5} hAlign="stretch">
      <VStack gap={2} hAlign="stretch">
        <Heading level={1}>Confirm a connection lease</Heading>
        {about}
        <Text as="p">
          The automation may use your account {lease.account} at {lease.connector} for these calls
          until {dateFormatter.format(new Date(lease.expiresAt))}.
        </Text>
      </VStack>
      <ul className="flex flex-col gap-3 border-y border-[var(--color-border)] py-4">
        {lease.calls.map((call) => (
          <li key={`${call.method} ${call.url}`} className="flex flex-col gap-1">
            <Text className="break-all">
              {call.method} {call.url}
            </Text>
            <Text color="secondary">Up to {call.dailyLimit} calls per day</Text>
            {call.queries?.map((query) => (
              <Text key={JSON.stringify(query)} color="secondary" className="break-all">
                {Object.keys(query).length
                  ? `Options: ${Object.entries(query)
                      .map(([name, value]) =>
                        value === null
                          ? `${name}: any value, chosen at every run`
                          : `${name} = ${value}`,
                      )
                      .join("; ")}`
                  : "Without options"}
              </Text>
            ))}
            {call.recipients && (
              <Text color="secondary" className="break-all">
                Mail only to {call.recipients.join(", ")}
              </Text>
            )}
          </li>
        ))}
      </ul>
      {lease.calls.some((call) => call.url.includes("*")) && (
        <Text as="p" color="secondary">
          * stands for one part of the address, such as an ID. It never stands for delta or for a
          part that begins with delta(, $, graph. or microsoft.graph.; other names Microsoft reads
          as a function can stand there.
        </Text>
      )}
      {lease.calls.some((call) => call.method === "GET") && (
        <Text as="p" color="secondary">
          A read call is held to its address and the options listed under it. The automation can
          read exactly what these calls return{free ? "." : " and nothing next to it."}
          {free && " An option listed with any value can carry any value or be left out."}
        </Text>
      )}
      {lease.calls.some((call) => call.recipients) && (
        <Text as="p" color="secondary">
          Subject and text of a mail are whatever the automation sends.
        </Text>
      )}
      {decide.error && (
        <Banner status="error" title="Cannot continue" description={decide.error.message} />
      )}
      <HStack gap={2} hAlign="end">
        <Button
          type="button"
          label="Decline"
          variant="secondary"
          isDisabled={decide.isPending}
          onClick={() => decide.mutate("decline")}
        />
        <Button
          type="button"
          label="Confirm"
          variant="primary"
          isLoading={decide.isPending}
          isDisabled={decide.isPending}
          onClick={() => decide.mutate("confirm")}
        />
      </HStack>
    </VStack>
  );
}
