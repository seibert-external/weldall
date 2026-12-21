"use client";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Fragment, type ReactNode } from "react";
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

/** The parts of an object or list with their paths, spelled as `lists` spells them; none for a value. */
const parts = (value: unknown, path: string): [string, unknown, string][] | undefined =>
  typeof value !== "object" || value === null
    ? undefined
    : Array.isArray(value)
      ? value.map((item) => ["", item, `${path}[]`])
      : Object.entries(value).map(([key, item]) => [
          `${fixedText(key)}: `,
          item,
          path ? `${path}.${key}` : key,
        ]);

/** The computed places of a template: `list` where one may hold a list, `value` elsewhere. */
const places = (value: unknown, lists: readonly string[], path = ""): ("value" | "list")[] =>
  typeof value === "string" && SLOT.test(value)
    ? [lists.includes(path) ? "list" : "value"]
    : (parts(value, path) ?? []).flatMap(([, item, at]) => places(item, lists, at));

/** What a person reads over the templates: whether anything varies, and how. */
function bodySentence(bodies: unknown[], lists: readonly string[]) {
  const what = bodies.length > 1 ? "one of these contents" : "this content";
  const found = bodies.flatMap((body) => places(body, lists));
  if (!found.length) return `Sends exactly ${what}.`;
  const list = found.includes("list");
  return (
    `Sends ${what}. Each place marked ${list ? "<computed> or <computed list>" : "<computed>"} is ` +
    "filled in at every run, with any text, number or yes/no. Everything else is sent exactly as shown." +
    (list ? " A computed list holds any number of rows of such values." : "")
  );
}

/**
 * A body template as indented JSON. A computed place is an unquoted marker in its own element with
 * a label for screen readers, so fixed text that reads `<computed>` still shows in quotes.
 */
function template(value: unknown, lists: readonly string[], path = "", indent = ""): ReactNode {
  if (typeof value === "string" && SLOT.test(value)) {
    const list = lists.includes(path);
    return (
      <Text
        color="accent"
        weight="semibold"
        role="img"
        aria-label={list ? "computed list at every run" : "computed at every run"}
      >
        {list ? "<computed list>" : "<computed>"}
      </Text>
    );
  }
  const entries = parts(value, path);
  if (!entries) return fixedText(value);
  const [open, close] = Array.isArray(value) ? "[]" : "{}";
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
      <Text as="p" color="secondary" className="whitespace-pre-wrap break-all">
        {fixedText(lease.automationId)} · {lease.id}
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
  // A provider with describeCall gives a read an empty description, and the page its sentence on *.
  const described = lease.calls.some((call) => call.description !== undefined);
  const free = lease.calls.some((call) =>
    call.queries?.some((query) => Object.values(query).includes(null)),
  );
  return (
    <VStack gap={5} hAlign="stretch">
      <VStack gap={2} hAlign="stretch">
        <Heading level={1}>Confirm a connection lease</Heading>
        {about}
        <Text as="p">
          The automation may use your account {lease.account} at {lease.connector}, connection{" "}
          {lease.connection}, for these calls until{" "}
          {dateFormatter.format(new Date(lease.expiresAt))}.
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
            {/* What the call does comes first; its address is the proof below it. */}
            {call.description?.about && <Text>{call.description.about}</Text>}
            <Text color={call.description?.about ? "secondary" : "primary"} className="break-all">
              {call.method} {call.url}
            </Text>
            <Text color="secondary">Up to {call.dailyLimit} calls per day</Text>
            {call.queries?.map((query, index, queries) => (
              <Fragment key={JSON.stringify(query)}>
                {/* Several sets of options are alternatives, as several templates are. */}
                {queries.length > 1 && <Text color="secondary">{index ? "or" : "Either"}</Text>}
                {Object.keys(query).length ? (
                  <>
                    <Text color="secondary">Options:</Text>
                    {/* One marked item per option, quoted: a value cannot read as a second option. */}
                    <ul className="m-0 list-disc pl-5">
                      {Object.entries(query).map(([name, value]) => (
                        <li
                          key={name}
                          className="whitespace-pre-wrap break-all text-sm text-[var(--color-text-secondary)]"
                        >
                          {value === null
                            ? `${fixedText(name)}: any value, chosen at every run`
                            : `${fixedText(name)} = ${fixedText(value)}`}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <Text color="secondary">Without options</Text>
                )}
              </Fragment>
            ))}
            {call.recipients && (
              <Text color="secondary" className="break-all">
                Mail only to {call.recipients.join(", ")}
              </Text>
            )}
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
                {bodySentence(call.bodies, call.description?.lists ?? [])}
              </Text>
            )}
            {call.bodies?.map((body, index, bodies) => (
              <Fragment key={JSON.stringify(body)}>
                {bodies.length > 1 && <Text color="secondary">{index ? "or" : "Either"}</Text>}
                <pre className="m-0 overflow-auto whitespace-pre-wrap break-all text-sm">
                  {template(body, call.description?.lists ?? [])}
                </pre>
              </Fragment>
            ))}
          </li>
        ))}
      </ul>
      {lease.calls.some((call) => call.url.includes("*") && !call.description?.any) && (
        <Text as="p" color="secondary">
          {described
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
      <Text as="p" color="secondary">
        If you confirmed this automation before, confirming again replaces those leases.
      </Text>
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
