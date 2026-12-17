import { z } from "zod";
import { db, type Connector, type ConnectorRegistration } from "@weldall/db";
import { seal, unseal } from "../../auth/oidc-credentials";
import { ConnectorError } from "../errors";
import type { RegisteredClient } from "../provider";
import { getConnectorProvider } from "../registry";

const sealedSecretSchema = z.strictObject({
  clientSecret: z.string().min(1).max(4096),
  tokenEndpointAuthMethod: z.enum(["client_secret_post", "client_secret_basic"]),
  issuer: z.string().url(),
});

function registeredClient(row: ConnectorRegistration): RegisteredClient | undefined {
  if (row.status !== "READY" || !row.clientId) return undefined;
  if (!row.encryptedClientSecret) return { clientId: row.clientId };
  try {
    return {
      clientId: row.clientId,
      ...sealedSecretSchema.parse(
        JSON.parse(
          unseal("connector-registration-secret", row.connectorId, row.encryptedClientSecret),
        ),
      ),
    };
  } catch {
    throw new ConnectorError(
      "credential_unavailable",
      "Registered MCP client secret is unavailable.",
      503,
    );
  }
}

/** The client of a finished registration, for token requests after the sign-in has started. */
export async function readConnectorRegistration(connector: Pick<Connector, "id" | "providerType">) {
  if (!getConnectorProvider(connector.providerType).registration) return undefined;
  const row = await db.connectorRegistration.findUnique({ where: { connectorId: connector.id } });
  return row ? registeredClient(row) : undefined;
}

/** One database claim per connector, across workers. Never reclaim an ambiguous POST after a
 * crash or timeout: an administrator must explicitly change the server or OAuth client, or remove
 * the failed connector, to register anew.
 * Stores the public client ID, and the client secret sealed when the server requires one.
 * OAuth attempts/tokens use the selected envelope provider.
 */
export async function ensureConnectorRegistration(connector: Connector, callbackUrl: string) {
  const capability = getConnectorProvider(connector.providerType).registration;
  if (!capability) return undefined;
  const input = { config: connector.providerConfig, callbackUrl };
  const binding = capability.binding(input);
  const claimed = await db.connectorRegistration.createMany({
    data: [{ connectorId: connector.id, binding, status: "REGISTERING" }],
    skipDuplicates: true,
  });
  if (!claimed.count) {
    const existing = await db.connectorRegistration.findUnique({
      where: { connectorId: connector.id },
    });
    const client = existing?.binding === binding ? registeredClient(existing) : undefined;
    if (client) return client;
    throw new ConnectorError(
      "registration_unavailable",
      "MCP registration is in progress or requires administrator review.",
      503,
    );
  }
  try {
    const registered = await capability.register(input);
    const { clientId, ...secret } = registered;
    const saved = await db.connectorRegistration.updateMany({
      where: {
        connectorId: connector.id,
        status: "REGISTERING",
        binding,
        connector: { version: connector.version, enabled: true },
      },
      data: {
        status: "READY",
        clientId,
        encryptedClientSecret: secret.clientSecret
          ? seal(
              "connector-registration-secret",
              connector.id,
              JSON.stringify(sealedSecretSchema.parse(secret)),
            )
          : null,
      },
    });
    if (!saved.count) throw new Error();
    return registered;
  } catch (error) {
    const where = { connectorId: connector.id, status: "REGISTERING" as const, binding };
    // No client was requested yet, so the next sign-in may try again.
    if (error instanceof ConnectorError && error.code === "provider_unavailable")
      await db.connectorRegistration.deleteMany({ where });
    else await db.connectorRegistration.updateMany({ where, data: { status: "FAILED" } });
    // Provider errors are sanitized and say what the administrator has to change.
    if (error instanceof ConnectorError) throw error;
    throw new ConnectorError(
      "registration_failed",
      "MCP registration did not complete; administrator review is required before registering again.",
      503,
    );
  }
}
