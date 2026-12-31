import { db } from "@weldall/db";
import { banWords } from "./bans";
import { connectorDelegationState, storedDelegation, type ResourceDelegation } from "./contracts";
import { listHalts } from "./halts";

/** A connector or a resource that the manifest opens for agents. It names no person. */
export interface OpenForAgents {
  kind: "connector" | "resource";
  key: string;
  name: string;
  enabled: boolean;
  halted: boolean;
  /** Everything but `except`, or the single scopes that are open. */
  rights: "full" | { key: string; mode: "read" | "full" }[];
  /** Scopes that are halted on their own. */
  haltedScopes: string[];
  /** A service that nobody registered yet has only its client ID. */
  services: { clientId: string; name: string; halted: boolean }[];
  maxDays: number;
  /** What is forbidden, in words at a connector and as scopes at a resource. */
  except: string[];
  /** Scopes that limit an agent if its person holds them. */
  narrowedBy: string[];
}

const rightsOf = ({ access, scopes }: ResourceDelegation): OpenForAgents["rights"] =>
  access ??
  Object.entries(scopes)
    .map(([key, { mode }]) => ({ key, mode }))
    .sort((left, right) => left.key.localeCompare(right.key));

/** All that agents can use, by name, the connectors first. What is missing here is closed. */
export async function listOpenForAgents(): Promise<OpenForAgents[]> {
  const open = {
    where: { delegationMaxDays: { not: null } },
    orderBy: [{ name: "asc" as const }, { key: "asc" as const }],
  };
  const connectors = (await db.connector.findMany(open)).flatMap((row) => {
    const { delegation } = connectorDelegationState(row);
    return delegation ? [{ row, delegation }] : [];
  });
  const resources = (
    await db.downstreamResource.findMany({
      ...open,
      include: { scopes: { include: { scope: { select: { key: true } } } } },
    })
  ).flatMap((row) => {
    const delegation = storedDelegation(row);
    return delegation ? [{ row, delegation }] : [];
  });
  const named = [...connectors, ...resources].flatMap(({ delegation }) => delegation.agentServices);
  const machines = await db.machineClient.findMany({
    where: { clientId: { in: named } },
    select: { clientId: true, name: true },
  });
  const names = new Map(machines.map(({ clientId, name }) => [clientId, name]));
  const halts = await listHalts();

  const common = (
    { key, name, enabled }: { key: string; name: string; enabled: boolean },
    { maxDays, agentServices }: { maxDays: number; agentServices: string[] },
  ) => ({
    key,
    name,
    enabled,
    maxDays,
    services: agentServices.map((clientId) => ({
      clientId,
      name: names.get(clientId) ?? clientId,
      halted: halts.some(({ service }) => service?.clientId === clientId),
    })),
  });
  return [
    ...connectors.map(({ row, delegation }) => ({
      ...common(row, delegation),
      kind: "connector" as const,
      rights: delegation.access,
      halted: halts.some(({ connector }) => connector?.key === row.key),
      haltedScopes: [],
      except: (delegation.except ?? []).map(banWords).sort(),
      narrowedBy: [],
    })),
    ...resources.map(({ row, delegation }) => {
      const here = halts.filter(({ resource }) => resource?.key === row.key);
      return {
        ...common(row, delegation),
        kind: "resource" as const,
        rights: rightsOf(delegation),
        halted: here.some(({ scope }) => scope === null),
        haltedScopes: here.flatMap(({ scope }) => scope ?? []).sort(),
        except: delegation.except ?? [],
        narrowedBy: delegation.narrowedBy ?? [],
      };
    }),
  ];
}
