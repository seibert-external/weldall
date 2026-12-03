import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@weldall/db";
import { InstallationEnvironmentError } from "../auth/installation-environment";
import { saveConnectorConfiguration } from "./configuration";
import { connectorConfig } from "./contracts";
import { getConnectorProvider } from "./registry";

const variable = "WELDALL_INSTALL_CONNECTORS";

/**
 * Reads `WELDALL_INSTALL_CONNECTORS`: connectors as the admin UI saves them, each with its write-only
 * `secrets` (none for registration providers). Throws naming only the variable; the value holds secrets.
 */
export function readInstallationConnectors(env: NodeJS.ProcessEnv = process.env) {
  const value = env[variable]?.trim();
  if (!value) return [];
  try {
    const entries = z
      .array(z.object({ secrets: z.unknown() }).passthrough())
      .max(20)
      .parse(JSON.parse(value));
    const connectors = entries.map(({ secrets, ...entry }) => {
      const config = connectorConfig.parse(entry);
      const provider = getConnectorProvider(config.type);
      provider.parseConfiguration(config.provider);
      return {
        config,
        secrets: provider.registration ? undefined : provider.parseSecrets(secrets),
      };
    });
    if (new Set(connectors.map(({ config }) => config.key)).size === connectors.length)
      return connectors;
  } catch {
    /* Parser errors quote the value. */
  }
  throw new InstallationEnvironmentError([variable]);
}

/**
 * Saves the connectors through the admin write path inside the installation transaction and locks
 * their OAuth client and secret, which hosts may share across instances.
 */
export async function seedInstallationConnectors(
  tx: Prisma.TransactionClient,
  actorId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  for (const { config, secrets } of readInstallationConnectors(env)) {
    const row = await saveConnectorConfiguration({
      tx,
      value: config,
      id: undefined,
      expectedVersion: null,
      actor: { id: actorId, type: "machine", requestId: randomUUID() },
      providerSecrets: secrets,
    });
    await tx.connector.update({ where: { id: row.id }, data: { environmentManaged: true } });
  }
}
