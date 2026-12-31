import { ConnectorError, type AgentDelegationUse } from "./contracts";

export const connectorScopeInclude = {
  requiredScopes: { include: { scope: { select: { key: true } } } },
} as const;

type ConnectorAccessPolicy = {
  id: string;
  requiredScopes: { scope: { key: string } }[];
};
type AccessActor = { scopeKeys: readonly string[]; delegation?: AgentDelegationUse };

/** The chosen connections that an agent may use now, and none while nobody has read them. */
export const openConnections = ({ live = [] }: AgentDelegationUse) =>
  live.filter(({ refusal }) => !refusal);

/** Returns required application scope keys in stable order for public configuration state. */
export function getConnectorRequiredScopeKeys(
  connector: Pick<ConnectorAccessPolicy, "requiredScopes">,
): string[] {
  return connector.requiredScopes.map(({ scope }) => scope.key).sort();
}

/**
 * Reports whether an authenticated actor holds every scope required by a connector. An agent also
 * needs a connection there that its person chose.
 */
export function canAccessConnector({
  connector,
  actor,
}: {
  connector: ConnectorAccessPolicy;
  actor: AccessActor;
}): boolean {
  if (
    actor.delegation &&
    !openConnections(actor.delegation).some(({ connectorId }) => connectorId === connector.id)
  )
    return false;
  const granted = new Set<string>(actor.scopeKeys);
  return connector.requiredScopes.every(({ scope }) => granted.has(scope.key));
}

/** Rejects connector setup or execution unless the actor holds every required scope. */
export function assertConnectorAccess({
  connector,
  actor,
}: {
  connector: ConnectorAccessPolicy;
  actor: AccessActor;
}): void {
  if (!canAccessConnector({ connector, actor }))
    throw new ConnectorError(
      "connection_denied",
      "Connector is not available to this caller.",
      403,
    );
}
