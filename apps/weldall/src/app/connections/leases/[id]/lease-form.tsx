"use client";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Link } from "@astryxdesign/core/Link";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Eye, Pencil, Trash2 } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import type { getLease } from "@/server/connectors/core/leases";
import { SLOT } from "@/server/connectors/core/lease-calls";

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const outcomes: Record<string, (expiresAt: string) => string> = {
  active: (expiresAt) =>
    `You allowed this. It works until ${dateFormatter.format(new Date(expiresAt))}.`,
  revoked: () => "This permission was stopped.",
  expired: () => "This permission has expired. Request it again.",
};
/** The API's refusals in the words of this page; any other shows as the server wrote it. */
const refusals: Record<string, string> = {
  not_found: "There is no such request for the person signed in here.",
  forbidden: "Only the person who requested this can decide on it.",
  conflict: "This request was already decided.",
  lease_request_expired: "This request has expired. Request it again.",
};
async function answer<T>(response: Response): Promise<T> {
  const value = await response.json();
  if (!response.ok) throw new Error(refusals[value.error] ?? value.error_description);
  return value;
}

type Lease = Omit<Awaited<ReturnType<typeof getLease>>, "expiresAt"> & { expiresAt: string };

/**
 * Wider than HIDDEN_TEXT, which lets joiners, the soft hyphen and variation selectors through for
 * names and emoji: on the page each of them could hide a difference, as in a link.
 */
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
/**
 * A fixed value as JSON, with characters that would hide or reorder text written as escapes. A line
 * break is only ever the indentation: JSON escapes those of the value.
 */
const fixedText = (value: unknown, indent?: number) =>
  JSON.stringify(value, null, indent).replace(hidden, (text) =>
    text === "\n"
      ? text
      : text
          .split("")
          .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
  );

type Call = Lease["parts"][number]["calls"][number];
type Labels = Readonly<Record<string, string>> | undefined;
/** A `hidden` row holds formatting that the page leaves out. */
type Row = { label: string; value: ReactNode; hidden?: boolean };
type Description = NonNullable<Call["description"]>;

/**
 * The label of a known field or option. Any other shows its own name, quoted behind `noun`, so that
 * a name the automation's file chose never reads as one of Weldall's labels.
 */
const labelOf = (labels: Labels, name: string, noun: "Field" | "Option") =>
  labels && Object.hasOwn(labels, name) ? labels[name]! : `${noun} ${fixedText(name)}`;

/** The entries in the order of the labels, those without one last: the database keeps no order. */
const ordered = <T,>(entries: [string, T][], labels: Labels, path = "") => {
  const known = Object.keys(labels ?? {});
  const place = ([name]: [string, T]) => {
    const index = known.findIndex((label) => label.startsWith(`${path}${name}`));
    return index < 0 ? known.length : index;
  };
  return entries.sort((a, b) => place(a) - place(b));
};

/** A value set at each run: unquoted, so that fixed text of the same words cannot pass for it. */
const Varies = ({ children }: { children: ReactNode }) => (
  <Text color="accent" weight="semibold">
    {children}
  </Text>
);

/**
 * Every value of a body with its path, spelled as `lists` and `labels` spell it. Values of a list
 * with several entries carry the entry's number; a key with other characters than a name's is
 * quoted, so that it cannot spell the path of another field. Only the exact values the entry lists as
 * formatting are hidden, and never all there is of a field or a body: a document without text empties
 * the field it is sent to.
 */
function bodyRows(value: unknown, description: Description, path = "", number = ""): Row[] {
  const { lists, labels, formatting } = description;
  const label = `${labelOf(labels, path, "Field")}${number && ` ${number}`}`;
  if (!path && typeof value === "object" && value !== null && !Object.keys(value).length) return [];
  if (typeof value === "object" && value !== null && Object.keys(value).length) {
    const rows = Array.isArray(value)
      ? value.flatMap((item, index) =>
          bodyRows(
            item,
            description,
            `${path}[]`,
            value.length > 1 ? `${number && `${number}.`}${index + 1}` : number,
          ),
        )
      : ordered(Object.entries(value), labels, path && `${path}.`).flatMap(([key, item]) => {
          const name = /^[\w-]+$/.test(key) ? key : fixedText(key);
          return bodyRows(item, description, path ? `${path}.${name}` : name, number);
        });
    if (!rows.every(({ hidden }) => hidden)) return rows;
    if (!path) return rows.map((row) => ({ ...row, hidden: false }));
    return labels && Object.hasOwn(labels, path) ? [{ label, value: fixedText(value) }] : rows;
  }
  return [
    {
      label,
      hidden:
        formatting && Object.hasOwn(formatting, path) ? formatting[path]!.includes(value) : false,
      value:
        typeof value === "string" && SLOT.test(value) ? (
          <Varies>
            {lists?.includes(path)
              ? "any number of rows, written by the automation at each run"
              : "written by the automation at each run"}
          </Varies>
        ) : (
          fixedText(value)
        ),
    },
  ];
}

const queryRows = (query: NonNullable<Call["queries"]>[number], labels: Labels): Row[] =>
  ordered(Object.entries(query), labels).map(([name, value]) => ({
    label: labelOf(labels, name, "Option"),
    value:
      value === null ? <Varies>any value or none, chosen at each run</Varies> : fixedText(value),
  }));

function Rows({ rows }: { rows: Row[] }) {
  return (
    <MetadataList label={{ position: "start", width: "clamp(5.5rem, 32%, 10rem)" }}>
      {rows.map(({ label, value }, index) => (
        <MetadataListItem key={index} label={label} className="wrap-anywhere">
          <span className="whitespace-pre-wrap wrap-anywhere">{value}</span>
        </MetadataListItem>
      ))}
    </MetadataList>
  );
}

/** Sets of rows of which each run uses one. */
const Alternatives = ({ sets, empty }: { sets: Row[][]; empty: string | undefined }) =>
  sets.map((rows, index) => (
    <Fragment key={index}>
      {sets.length > 1 && <Text weight="semibold">{index ? "or" : "Either"}</Text>}
      {rows.length ? <Rows rows={rows} /> : empty && <Text color="secondary">{empty}</Text>}
    </Fragment>
  ));

/** One call: what it does, where, with which values, who sees it and how often. */
function CallItem({ call, name }: { call: Call; name: string | undefined }) {
  const { action, about, any, link, labels, places } = call.description ?? {};
  // A * that stands alone reads as its meaning; one that shows as part of a text needs a line.
  const partial = !action || places?.some(({ value }) => value !== "*" && value.includes("*"));
  const bodies = call.bodies?.map((body) => bodyRows(body, call.description ?? {}));
  // The provider's answer, quoted but without fixedText: its escapes would break common emoji, the
  // lookup refuses the other hidden characters, and nothing is enforced by the name.
  const quotedName = name && JSON.stringify(name);
  const where = (places ?? []).map(({ label, value, target }) => ({
    label,
    value: value.includes("*") ? (
      <Varies>{value === "*" ? `${any}, chosen at each run` : value}</Varies>
    ) : !target ? (
      fixedText(value)
    ) : link ? (
      <Link href={link} isExternalLink>
        {quotedName ?? `Open this ${label.toLowerCase()}`}
      </Link>
    ) : quotedName ? (
      `${quotedName}, ID ${fixedText(value)}`
    ) : (
      `ID ${fixedText(value)}`
    ),
  }));
  const unknownOption = call.queries?.some((query) =>
    Object.keys(query).some((option) => !Object.hasOwn(labels ?? {}, option)),
  );
  return (
    <li className="flex gap-3">
      <span className="pt-0.5">
        <Icon
          icon={call.method === "GET" ? Eye : call.method === "DELETE" ? Trash2 : Pencil}
          color="secondary"
          size="sm"
        />
      </span>
      <div className="flex min-w-0 grow flex-col gap-2">
        {action ? (
          <Text weight="semibold">{action}</Text>
        ) : (
          <>
            {/* A write gets here only when a release took it off the list; its runs are refused. */}
            <Text weight="semibold">
              {call.method === "GET"
                ? "Read data at an address Weldall has no description for"
                : "Weldall has no description for this call"}
            </Text>
            <Text className="wrap-anywhere">
              {call.method} {call.url}
            </Text>
          </>
        )}
        {where.length > 0 && <Rows rows={where} />}
        {partial && call.url.includes("*") && (
          <Text color="secondary">
            * stands for{" "}
            {action
              ? `${any} that fits`
              : (any ?? "one part of the address, such as an ID: any one the automation computes")}
            , chosen at each run.
          </Text>
        )}
        <Alternatives
          // A read's only set may be empty in silence: its sentence already says what it reads.
          empty={
            call.bodies
              ? "No text or other content"
              : call.queries && call.queries.length > 1
                ? "No filter or other option"
                : undefined
          }
          sets={
            call.queries?.map((query) => queryRows(query, labels)) ??
            bodies?.map((rows) => rows.filter(({ hidden }) => !hidden)) ??
            []
          }
        />
        {bodies?.flat().some(({ hidden }) => hidden) && (
          <Text color="secondary">Formatting details are under Technical details.</Text>
        )}
        {unknownOption && (
          <Text color="secondary">
            Weldall does not know an option whose name is in quotes. The service may ignore it and
            return more.
          </Text>
        )}
        {about && <Text color="secondary">{about}</Text>}
        <Text color="secondary">
          {call.dailyLimit === 1 ? "Up to once a day" : `Up to ${call.dailyLimit} times a day`}
        </Text>
      </div>
    </li>
  );
}

/** What support and the author need: IDs, addresses and the stored templates as they are. */
function Details({ lease, calls = [] }: { lease: Lease; calls?: Call[] }) {
  return (
    <Collapsible trigger={<Text color="secondary">Technical details</Text>} defaultIsOpen={false}>
      <div className="mt-3 flex flex-col gap-3">
        <Rows
          rows={[
            { label: "Automation ID", value: fixedText(lease.automationId) },
            { label: "Lease ID", value: lease.id },
          ]}
        />
        {calls.map((call, index) => (
          <pre key={index} className="m-0 whitespace-pre-wrap wrap-anywhere text-sm">
            {[`${call.method} ${call.url}`, ...(call.queries ?? call.bodies ?? [])]
              .map((part) => (typeof part === "string" ? part : fixedText(part, 2)))
              .join("\n")}
          </pre>
        ))}
      </div>
    </Collapsible>
  );
}

/** "no writes", "1 write", "3 writes". */
const count = (n: number, noun: string) => `${n || "no"} ${noun}${n === 1 ? "" : "s"}`;

/** Lets the owner allow or refuse exactly the calls Weldall stored for an automation. */
export function LeaseForm({ id }: { id: string }) {
  const url = `/api/connectors/leases/${encodeURIComponent(id)}`;
  const query = useQuery({
    queryKey: ["connection-lease", id],
    retry: false,
    queryFn: async () => answer<Lease>(await fetch(url, { cache: "no-store" })),
  });
  // Names come from the provider and may be slow or missing: the page shows and works without them.
  const names = useQuery({
    queryKey: ["connection-lease-names", id],
    retry: false,
    enabled: query.data?.status === "pending",
    queryFn: async () =>
      answer<{ names: Record<string, string> }>(await fetch(`${url}/names`, { cache: "no-store" })),
  }).data?.names;
  const decide = useMutation({
    mutationFn: async (decision: "confirm" | "decline") =>
      answer<{ status: string }>(
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-weldall-csrf": "1" },
          body: JSON.stringify({ decision }),
        }),
      ),
  });
  if (query.isPending) return <Text color="secondary">Loading…</Text>;
  if (query.error)
    return (
      <VStack gap={3} hAlign="stretch">
        <Banner status="error" title="Request unavailable" description={query.error.message} />
        <Text as="p" color="secondary">
          <Link href="/login" isExternalLink>
            Sign in to Weldall
          </Link>{" "}
          as the person who requested this, then reload this page.
        </Text>
      </VStack>
    );
  const lease = query.data!;
  const status = decide.data?.status ?? lease.status;
  // The author's words, in quotes that they cannot close.
  const title = (
    <Text as="p" className="wrap-anywhere">
      {JSON.stringify(lease.title)}
    </Text>
  );
  if (status !== "pending")
    return (
      <VStack gap={4} hAlign="stretch">
        <Heading level={1}>Permission for an automation</Heading>
        {title}
        <Text as="p">
          {status === "revoked" && !lease.confirmed
            ? "This request was declined."
            : outcomes[status]?.(lease.expiresAt)}
        </Text>
        <Details lease={lease} />
      </VStack>
    );
  const group = lease.parts.length > 1;
  const calls = lease.parts.flatMap((part) => part.calls);
  const reads = calls.filter((call) => call.method === "GET").length;
  return (
    <VStack gap={5} hAlign="stretch">
      <VStack gap={2} hAlign="stretch">
        <Heading level={1}>
          {group
            ? `Allow this automation to use ${lease.parts.length} of your connections?`
            : `Allow this automation to use your ${lease.parts[0]!.connector} account?`}
        </Heading>
        {title}
      </VStack>
      {lease.parts.map((part, index) => (
        <section key={index} className="border-t border-[var(--color-border)] pt-5">
          <VStack gap={4} hAlign="stretch">
            {group && <Heading level={2}>{part.connector}</Heading>}
            <Rows
              rows={[
                { label: "Account", value: part.account },
                { label: "Connection", value: part.connection },
                ...part.details,
              ]}
            />
            <Text as="p">It will be able to:</Text>
            <ul className="m-0 flex list-none flex-col gap-5 p-0">
              {part.calls.map((call) => (
                <CallItem key={`${call.method} ${call.url}`} call={call} name={names?.[call.url]} />
              ))}
            </ul>
          </VStack>
        </section>
      ))}
      <VStack gap={2} hAlign="stretch" className="border-t border-[var(--color-border)] pt-5">
        {/* Weldall's own count, where the person decides. */}
        {group && (
          <Text as="p">
            Allow covers all connections above together: {count(reads, "read")} and{" "}
            {count(calls.length - reads, "write")}. Cancel allows none of them.
          </Text>
        )}
        <Text as="p">
          It can use {group ? "these connections" : "this connection"} for nothing else. Values in
          quotes are fixed.
        </Text>
        <Text as="p">
          Works until {dateFormatter.format(new Date(lease.expiresAt))}. You can stop it any time
          with the Weldall CLI, or ask an administrator.
        </Text>
        <Text as="p">
          If you allowed the automation {fixedText(lease.automationId)} before, this replaces that
          permission.
        </Text>
      </VStack>
      <Details lease={lease} calls={calls} />
      {decide.error && (
        <Banner status="error" title="Cannot continue" description={decide.error.message} />
      )}
      <HStack gap={2} hAlign="end">
        <Button
          type="button"
          label="Cancel"
          variant="secondary"
          isDisabled={decide.isPending}
          onClick={() => decide.mutate("decline")}
        />
        <Button
          type="button"
          label="Allow"
          variant="primary"
          isLoading={decide.isPending}
          isDisabled={decide.isPending}
          onClick={() => decide.mutate("confirm")}
        />
      </HStack>
    </VStack>
  );
}
