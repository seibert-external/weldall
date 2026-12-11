import type { Prisma } from "@weldall/db";
import { requestPrefixAccepts, type ModelAccess } from "@weldall/sdk";

/**
 * Why the client could not get a key through the key route of `access`, or `null`. The client
 * asks for it with `weldall request --scope <scope> <route>`, so an enabled resource must support
 * the scope and accept the route. A system scope is refused: the client's tools lose the scope
 * of a key route, and they need the system scopes for other work.
 */
export async function modelAccessProblem(
  tx: Prisma.TransactionClient,
  access: ModelAccess,
): Promise<string | null> {
  if (!("credential" in access) || typeof access.credential !== "object") return null;
  const { route, scope } = access.credential;
  const row = await tx.scope.findUnique({
    where: { key: scope },
    select: {
      isSystem: true,
      resources: {
        where: { resource: { enabled: true } },
        select: { resource: { select: { requestPrefixes: { select: { urlPrefix: true } } } } },
      },
    },
  });
  if (!row) return `Scope ${scope} does not exist.`;
  if (row.isSystem) return `${scope} is a system scope.`;
  const accepted = row.resources.some(({ resource }) =>
    resource.requestPrefixes.some(({ urlPrefix }) => requestPrefixAccepts(urlPrefix, route)),
  );
  return accepted ? null : `No enabled resource with scope ${scope} accepts ${route}.`;
}
