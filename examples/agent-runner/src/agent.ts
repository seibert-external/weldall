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

/** An agent without a model: it reads one address and keeps the answer. */
export const definitionSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    title: z.string().trim().min(1).max(200),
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

export type AgentDefinition = z.output<typeof definitionSchema>;

/** Stands for everything that decides what a run does. Any change to it needs a new confirmation. */
export function definitionHash({ resource, scopes, url }: AgentDefinition): string {
  return createHash("sha256")
    .update(JSON.stringify([resource, [...scopes].sort(), url]))
    .digest("hex");
}
