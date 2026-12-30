import { z } from "zod";
import { connectorCapabilitiesSchema } from "./connectors.js";
import {
  DELEGATION_DEFINITION_HEADER,
  DELEGATION_HEADER,
  DELEGATION_RUN_HEADER,
  DelegationRefusedError,
} from "./delegation.js";
import { createDpopProof } from "./dpop.js";
import { WeldallAuthError } from "./errors.js";
import {
  absoluteUrl,
  assertInput,
  digestPattern,
  identifierPattern,
  refusalOf,
} from "./machine-grant.js";
import type { DpopKeyPair } from "./types.js";

/** Which agent calls, for which run, and by which instructions. Weldall records all three. */
export interface DelegationRun {
  delegationId: string;
  runId: string;
  /** Digest of the instructions that this run follows. */
  definitionHash: string;
}

/** An agent service that acts for one of its agents. */
export interface DelegatedCaller {
  issuer: string;
  /** Machine token with `weldall:delegations` for the resource `<issuer>/api`. */
  accessToken: string;
  /** The machine's key, to which the token is bound. */
  key: DpopKeyPair;
  run: DelegationRun;
  fetch?: typeof globalThis.fetch;
}

const REASONS = [
  "service_stopped",
  "delegation_ended",
  "confirmation_required",
  "not_delegable",
  "right_withdrawn",
  "directory_unavailable",
];

/** The reason if the refusal is about the agent. Every other code is one that a person gets, too. */
export function delegationReasonOf(response: Response): string | undefined {
  const { code } = refusalOf(response);
  return code && REASONS.includes(code) ? code : undefined;
}

export function runHeaders({ delegationId, runId, definitionHash }: DelegationRun) {
  assertInput(identifierPattern.test(delegationId), "invalid delegation ID");
  assertInput(identifierPattern.test(runId), "invalid run ID");
  assertInput(digestPattern.test(definitionHash), "invalid definition hash");
  return {
    [DELEGATION_HEADER]: delegationId,
    [DELEGATION_RUN_HEADER]: runId,
    [DELEGATION_DEFINITION_HEADER]: definitionHash,
  };
}

/** Sends one request to Weldall for the agent. What names the caller wins over other headers. */
async function send(
  input: DelegatedCaller,
  path: string,
  { headers, method, ...init }: RequestInit & { method: string },
): Promise<Response> {
  const url = `${absoluteUrl(input.issuer, "issuer", true).origin}${path}`;
  const { accessToken, key } = input;
  assertInput(typeof accessToken === "string" && accessToken !== "", "an access token is required");
  const agent = runHeaders(input.run);
  const sent = new Headers(headers);
  for (const [name, value] of Object.entries({
    ...agent,
    authorization: `DPoP ${accessToken}`,
    dpop: await createDpopProof({ ...key, method, url, accessToken }),
  }))
    sent.set(name, value);
  return (input.fetch ?? globalThis.fetch)(url, {
    ...init,
    method,
    headers: sent,
    redirect: "error",
  });
}

async function refused(response: Response): Promise<DelegationRefusedError> {
  await response.body?.cancel();
  const { code = "server_error", retryAfter } = refusalOf(response);
  return new DelegationRefusedError(
    code,
    response.status,
    delegationReasonOf(response),
    retryAfter,
  );
}

const connectionsSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string(),
    accountName: z.string(),
    connectorKey: z.string(),
    /** `http` for `connectorFetch`, `mcp` for `createWeldallMcpClient`. */
    capabilities: connectorCapabilitiesSchema,
    status: z.string(),
  }),
);
export type DelegatedConnection = z.infer<typeof connectionsSchema>[number];

/**
 * The connections that the person chose for the agent, without those whose connector administrators
 * closed or halted, and without those that the person may not use any more. One whose `status` is
 * `RECONNECT_REQUIRED` works again once the person has reconnected it.
 */
export async function listDelegatedConnections(
  input: DelegatedCaller,
): Promise<DelegatedConnection[]> {
  const response = await send(input, "/api/me/connections", {
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw await refused(response);
  const connections = connectionsSchema.safeParse(await response.json().catch(() => null));
  if (!connections.success)
    throw new WeldallAuthError("server_error", "invalid list of connections", 500);
  return connections.data;
}

/**
 * Calls a provider through a connection that the person chose for the agent. Returns the answer of
 * the provider whatever its status, and throws `DelegationRefusedError` if Weldall refused the call.
 * Never repeats a request: after a lost answer the provider may have done what was asked.
 */
export async function connectorFetch(
  input: DelegatedCaller & {
    connectorKey: string;
    /** Id of the connection. An own one of the person also goes by its name, a shared one by its key. */
    connection: string;
    /** Address at the provider. */
    url: string;
    /** `GET` by default. */
    method?: string;
    headers?: HeadersInit;
    body?: string | Uint8Array;
    signal?: AbortSignal;
  },
): Promise<Response> {
  assertInput(/^[a-z0-9][a-z0-9._-]{0,119}$/.test(input.connectorKey), "invalid connector key");
  assertInput(input.connection !== "", "a connection is required");
  const headers = new Headers(input.headers);
  headers.set("x-weldall-connection", input.connection);
  headers.set("x-weldall-upstream-url", input.url);
  const response = await send(input, `/connectors/${input.connectorKey}`, {
    method: (input.method ?? "GET").toUpperCase(),
    headers,
    ...(input.body === undefined ? {} : { body: input.body as BodyInit }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  // Weldall removes this header from what providers answer.
  if (response.headers.has("x-weldall-error")) throw await refused(response);
  return response;
}
