import { createHash } from "node:crypto";
import { z } from "zod";

/** True if `url` belongs to the API that `resource` names. */
function isWithin(url: string, resource: string): boolean {
  const [target, base] = [new URL(url), new URL(resource)];
  const path = base.pathname.replace(/\/$/, "");
  return (
    target.origin === base.origin &&
    (target.pathname === path || target.pathname.startsWith(`${path}/`))
  );
}

const described = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  title: z.string().trim().min(1).max(200),
});

/** Reads one address of a connected service. */
const readerSchema = described
  .extend({
    /** Identifier of the resource at Weldall, and the scopes that the agent needs there. */
    resource: z.url(),
    scopes: z.array(z.string().min(1).max(160)).min(1).max(20),
    url: z.url(),
  })
  // The person allows a resource. The token for it must not reach any other address.
  .refine(({ url, resource }) => isWithin(url, resource), {
    path: ["url"],
    message: "must belong to the resource",
  });

/** Sends one request through a connection of the person, with everything they can do there. */
const callerSchema = described.extend({
  /** Key of the connector at Weldall. The person chooses the connection. */
  connector: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/),
  call: z.strictObject({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    /** Weldall itself checks that the address belongs to the provider. */
    url: z.url({ protocol: /^https$/ }),
    body: z.json().optional(),
  }),
});

export type Reader = z.output<typeof readerSchema>;
export type Caller = z.output<typeof callerSchema>;
/** An agent without a model: it does one thing and keeps the answer. */
export type AgentDefinition = Reader | Caller;

/** Checks it as the kind it wants to be: what the other kind lacks would help nobody. */
export function parseDefinition(value: unknown) {
  const isCaller = typeof value === "object" && value !== null && "connector" in value;
  return (isCaller ? callerSchema : readerSchema).safeParse(value);
}

/** Stands for everything that decides what a run does. Any change to it needs a new confirmation. */
export function definitionHash(agent: AgentDefinition): string {
  const parts =
    "connector" in agent
      ? [agent.connector, agent.call.method, agent.call.url, agent.call.body ?? null]
      : [agent.resource, [...agent.scopes].sort(), agent.url];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
