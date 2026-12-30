import { randomUUID } from "node:crypto";
import type { JWK } from "jose";
import { ID_JAG_TOKEN_TYPE } from "./constants.js";
import { isSha256JwkThumbprint } from "./crypto.js";
import { WeldallAuthError } from "./errors.js";
import {
  absoluteUrl,
  grantAddresses,
  postAssertionGrant,
  signAsMachine,
  uniqueTokens,
  type MachineCredentials,
} from "./machine-grant.js";
import type { DpopKeyPair } from "./types.js";

/** Grant of an agent service for an ID-JAG of the person who allowed one of its agents. */
export const AGENT_DELEGATION_GRANT = "urn:weldall:grant-type:agent-delegation";
export const AGENT_DELEGATION_FEATURE = "agent-delegation-v1";
/** `typ` of the client assertion of that grant, which no other grant accepts. */
export const DELEGATION_ASSERTION_TYP = "client-authentication+jwt";
/** `typ` of the signed request that a person opens to allow an agent. */
export const DELEGATION_REQUEST_TYP = "weldall-delegation-request+jwt";
/**
 * Name delegation, run and definition hash of a call through a connector. The first one makes
 * Weldall check the call as one of an agent.
 */
export const DELEGATION_HEADER = "x-weldall-delegation";
export const DELEGATION_RUN_HEADER = "x-weldall-run";
export const DELEGATION_DEFINITION_HEADER = "x-weldall-definition-hash";

const identifierPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const connectorKeyPattern = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const REQUEST_LIFETIME_SECONDS = 15 * 60;
/** What a link carries through common proxies. It is reached long before the counts below. */
const MAX_REQUEST_LENGTH = 6_000;
const MAX_RESOURCES = 50;
const MAX_SCOPES = 100;
const MAX_CONNECTORS = 50;
const MAX_DAYS = 365;

function assertInput(condition: boolean, message: string): asserts condition {
  if (!condition) throw new TypeError(message);
}

/**
 * Signs the request that lets a person allow an agent, and builds the link they open. Hand it only
 * to the person who gave you the agent: `subject` is their Weldall user id, and Weldall refuses
 * everyone else. The link works for 15 minutes.
 */
export async function createDelegationRequest(input: {
  issuer: string;
  clientId: string;
  kid: string;
  privateJwk: JWK;
  subject: string;
  /** `definitionHash` is the SHA-256 digest of the agent's instructions, as 64 hex digits. */
  agent: { id: string; title: string; definitionHash: string };
  /** Scopes at connected services. */
  rights?: { resource: string; scopes: string[] }[];
  /**
   * Keys of connectors. The person chooses which of their connections the agent may use there, and
   * it can do everything with them that they can do. Name rights, connectors or both.
   */
  connectors?: string[];
  days: number;
  now?: number;
  jti?: string;
}): Promise<{ request: string; confirmUrl: string }> {
  const { origin: issuer } = absoluteUrl(input.issuer, "issuer", true);
  const { agent, rights = [], connectors = [], days, subject } = input;
  assertInput(
    typeof subject === "string" && subject.length >= 1 && subject.length <= 191,
    "invalid subject",
  );
  assertInput(identifierPattern.test(agent.id), "invalid agent ID");
  assertInput(
    agent.title.trim().length >= 1 && agent.title.length <= 200,
    "the agent's title must have 1 to 200 characters",
  );
  assertInput(digestPattern.test(agent.definitionHash), "invalid definition hash");
  assertInput(
    Number.isInteger(days) && days >= 1 && days <= MAX_DAYS,
    `days must be from 1 to ${MAX_DAYS}`,
  );
  assertInput(rights.length + connectors.length >= 1, "rights or connectors are required");
  assertInput(rights.length <= MAX_RESOURCES, `at most ${MAX_RESOURCES} resources are possible`);
  assertInput(
    connectors.length <= MAX_CONNECTORS &&
      connectors.every((key) => connectorKeyPattern.test(key)) &&
      new Set(connectors).size === connectors.length,
    `connectors must be up to ${MAX_CONNECTORS} different keys`,
  );
  const requested = rights.map(({ resource, scopes }) => {
    assertInput(
      scopes.length >= 1 && scopes.length <= MAX_SCOPES,
      `1 to ${MAX_SCOPES} scopes are required for each resource`,
    );
    return {
      resource: absoluteUrl(resource, "resource", false).toString(),
      scopes: uniqueTokens(scopes, "scopes"),
    };
  });
  assertInput(
    new Set(requested.map(({ resource }) => resource)).size === requested.length,
    "each resource may be named once",
  );
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  const request = await signAsMachine(
    {
      aud: issuer,
      iat: now,
      exp: now + REQUEST_LIFETIME_SECONDS,
      jti: input.jti ?? randomUUID(),
      agent: { id: agent.id, title: agent.title, definition_hash: agent.definitionHash },
      ...(requested.length ? { rights: requested } : {}),
      ...(connectors.length ? { connectors } : {}),
      days,
    },
    { ...input, typ: DELEGATION_REQUEST_TYP },
  );
  assertInput(request.length <= MAX_REQUEST_LENGTH, "the request names too many rights for a link");
  return { request, confirmUrl: `${issuer}/delegations/start?request=${request}` };
}

/**
 * Weldall refused an agent an ID-JAG or a call through a connector. `delegationReason` says what to
 * do about the agent.
 */
export class DelegationRefusedError extends WeldallAuthError {
  constructor(
    code: string,
    status: number,
    /**
     * `service_stopped`, `delegation_ended`, `confirmation_required`, `not_delegable`,
     * `right_withdrawn` or `directory_unavailable`. Missing when the request itself was refused.
     */
    readonly delegationReason?: string,
    /** Seconds after which the same request can succeed. */
    readonly retryAfter?: number,
  ) {
    super(code, `delegation refused: ${delegationReason ?? code}`, status);
    this.name = "DelegationRefusedError";
  }
}

/**
 * Gets an ID-JAG of the person for one run of their agent. It is bound to `runKey`, which must be a
 * new key for each run and not the machine's own. Redeem it at the resource like any other ID-JAG.
 * `scope` in the answer can name more than was asked for: a scope that limits the person limits their
 * agent, too.
 */
export async function requestDelegatedIdJag(
  input: MachineCredentials & {
    runKey: DpopKeyPair;
    delegationId: string;
    runId: string;
    /** Digest of the instructions that this run follows. */
    definitionHash: string;
    resource: string;
    scopes: readonly string[];
  },
): Promise<{ idJag: string; expiresIn: number; scope: string }> {
  const { issuer, tokenEndpoint } = grantAddresses(input);
  assertInput(
    isSha256JwkThumbprint(input.runKey.jkt) && input.runKey.jkt !== input.key.jkt,
    "the run needs a key of its own",
  );
  assertInput(identifierPattern.test(input.delegationId), "invalid delegation ID");
  assertInput(identifierPattern.test(input.runId), "invalid run ID");
  assertInput(digestPattern.test(input.definitionHash), "invalid definition hash");
  const scopes = uniqueTokens(input.scopes, "scopes");
  assertInput(scopes.length >= 1, "at least one scope is required");
  const now = Math.floor(Date.now() / 1_000);
  const assertion = await signAsMachine(
    {
      aud: issuer,
      iat: now,
      exp: now + 60,
      jti: randomUUID(),
      cnf: { jkt: input.runKey.jkt },
      weldall_delegation: input.delegationId,
      weldall_run_id: input.runId,
      weldall_definition_hash: input.definitionHash,
      resource: absoluteUrl(input.resource, "resource", false).toString(),
      scope: scopes.join(" "),
    },
    {
      clientId: input.clientId,
      kid: input.kid,
      privateJwk: input.key.privateJwk,
      typ: DELEGATION_ASSERTION_TYP,
    },
  );
  const { response, body } = await postAssertionGrant({
    tokenEndpoint,
    clientId: input.clientId,
    assertion,
    proofKey: input.runKey,
    fetch: input.fetch,
    parameters: { grant_type: AGENT_DELEGATION_GRANT },
  });
  if (!response.ok) {
    const reason = response.headers.get("x-weldall-error") ?? "";
    const retryAfter = response.headers.get("retry-after") ?? "";
    throw new DelegationRefusedError(
      typeof body?.error === "string" ? body.error : "server_error",
      response.status,
      /^[a-z_]{1,64}$/.test(reason) ? reason : undefined,
      /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) : undefined,
    );
  }
  if (
    typeof body?.access_token !== "string" ||
    !body.access_token ||
    body.issued_token_type !== ID_JAG_TOKEN_TYPE ||
    typeof body.expires_in !== "number" ||
    !(body.expires_in >= 1 && body.expires_in <= 300) ||
    typeof body.scope !== "string"
  )
    throw new WeldallAuthError("server_error", "invalid delegated grant response", 500);
  return { idJag: body.access_token, expiresIn: body.expires_in, scope: body.scope };
}
