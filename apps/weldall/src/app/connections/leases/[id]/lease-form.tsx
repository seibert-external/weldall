"use client";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";
import type { getLease } from "@/server/connectors/core/leases";
import { HIDDEN_TEXT, SLOT } from "@/server/connectors/core/lease-calls";

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const outcomes: Record<string, (expiresAt: string) => string> = {
  active: (expiresAt) =>
    `You confirmed this lease. It expires on ${dateFormatter.format(new Date(expiresAt))}.`,
  revoked: () => "This lease was revoked.",
  expired: () => "This lease has expired. Request it again from the CLI.",
};

type Lease = Omit<Awaited<ReturnType<typeof getLease>>, "expiresAt"> & { expiresAt: string };

const hidden = new RegExp(HIDDEN_TEXT.source, "gu");
/** A fixed value as JSON, with characters that would hide or reorder text written as escapes. */
const fixedText = (value: unknown) =>
  JSON.stringify(value).replace(hidden, (text) =>
    text
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );

/**
 * A body template as indented JSON. A computed place is an unquoted marker in its own element, so
 * fixed text that reads `<computed>` still shows in quotes. Paths are spelled as `lists` spells them.
 */
function template(value: unknown, lists: string[], path = "", indent = ""): ReactNode {
  if (typeof value === "string" && SLOT.test(value))
    return (
      <Text color="accent" weight="semibold">
        {lists.includes(path) ? "<computed list>" : "<computed>"}
      </Text>
    );
  if (typeof value !== "object" || value === null) return fixedText(value);
  const list = Array.isArray(value);
  const entries: [string, unknown, string][] = list
    ? value.map((item) => ["", item, `${path}[]`])
    : Object.entries(value).map(([key, item]) => [
        `${fixedText(key)}: `,
        item,
        path ? `${path}.${key}` : key,
      ]);
  const [open, close] = list ? "[]" : "{}";
  if (!entries.length) return `${open}${close}`;
  const inner = `${indent}  `;
  return (
    <>
      {`${open}\n`}
      {entries.map(([label, item, at], index) => (
        <span key={index}>
          {inner}
          {label}
          {template(item, lists, at, inner)}
          {index < entries.length - 1 ? ",\n" : "\n"}
        </span>
      ))}
      {`${indent}${close}`}
    </>
  );
}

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
        {lease.details.map(({ label, value }) => (
          <Text key={label} as="p" color="secondary" className="break-all">
            {label}: {value}
          </Text>
        ))}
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
            {call.description?.about && <Text color="secondary">{call.description.about}</Text>}
            {call.description?.link && (
              <Text color="secondary" className="break-all">
                <Link href={call.description.link} isExternalLink>
                  {call.description.link}
                </Link>
              </Text>
            )}
            {call.description?.any && call.url.includes("*") && (
              <Text color="secondary">* stands for {call.description.any}.</Text>
            )}
            {call.bodies && (
              <Text color="secondary">
                Sends exactly this content. Values marked as computed can be any text, number or
                yes/no at every run.
              </Text>
            )}
            {call.bodies?.map((body) => (
              <pre
                key={JSON.stringify(body)}
                className="m-0 overflow-auto whitespace-pre-wrap break-all text-xs"
              >
                {template(body, call.lists ?? [])}
              </pre>
            ))}
            {call.mentions && <Text color="secondary">Mentions are refused.</Text>}
          </li>
        ))}
      </ul>
      {lease.calls.some((call) => call.url.includes("*")) && (
        <Text as="p" color="secondary">
          {lease.calls.some((call) => call.description)
            ? "* stands for one part of the address, such as an ID: any one the automation computes."
            : "* stands for one part of the address, such as an ID. It never stands for delta or for a part that begins with delta(, $, graph. or microsoft.graph.; other names Microsoft reads as a function can stand there."}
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
