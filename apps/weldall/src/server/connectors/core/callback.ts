import { randomBytes } from "node:crypto";
import { WELDALL_ISSUER } from "../../oauth/constants";
import type { ConnectorProvider } from "../provider";

const variables = {
  base: "WELDALL_CONNECTOR_CALLBACK_BASE",
  statePrefix: "WELDALL_CONNECTOR_STATE_PREFIX",
} as const;

/** Names the invalid variables only, like the installation environment. */
export class ConnectorCallbackEnvironmentError extends Error {
  constructor(readonly variables: string[]) {
    super(`Invalid connector callback environment: ${variables.join(", ")}`);
    this.name = "ConnectorCallbackEnvironmentError";
  }
}

/**
 * Optional central OAuth callback relay for hosts whose provider clients serve many instances.
 * Both variables or neither; a partial or invalid pair throws, and deployment initialization reads it
 * first so the start fails. The prefix only
 * tells the relay where to forward the callback; Weldall still matches the full state by its hash.
 */
export function readConnectorCallbackEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): { base: string; statePrefix: string } | undefined {
  const base = env[variables.base]?.trim() ?? "";
  const statePrefix = env[variables.statePrefix]?.trim() ?? "";
  if (!base && !statePrefix) return undefined;
  const url = URL.canParse(base) ? new URL(base) : null;
  const invalid: string[] = [];
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    invalid.push(variables.base);
  if (!/^[a-z0-9-]{1,40}$/.test(statePrefix)) invalid.push(variables.statePrefix);
  if (invalid.length) throw new ConnectorCallbackEnvironmentError(invalid);
  return { base: `${url!.origin}${url!.pathname.replace(/\/+$/, "")}`, statePrefix };
}

/**
 * Callback routing is fixed by the reviewed provider discriminator, never caller input. Providers with
 * dynamic client registration keep the instance URL: their registration is bound to it.
 */
export function connectorCallbackUrl(provider: Pick<ConnectorProvider, "type" | "registration">) {
  const relay = readConnectorCallbackEnvironment();
  return relay && !provider.registration
    ? `${relay.base}/${provider.type}/callback`
    : `${WELDALL_ISSUER}/api/connectors/${provider.type}/callback`;
}

/** Unpredictable single-use OAuth state, prefixed with the relay routing hint when configured. */
export function createConnectorState() {
  const relay = readConnectorCallbackEnvironment();
  const random = randomBytes(32).toString("base64url");
  return relay ? `${relay.statePrefix}.${random}` : random;
}
