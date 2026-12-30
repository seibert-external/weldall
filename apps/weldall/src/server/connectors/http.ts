import { decodeProtectedHeader } from "jose";
import { authenticateWeldallMachineApiRequest } from "../oauth/machine-api";
import { scopeKeySchema } from "../policy/scope-key";
import { DELEGATION_HEADER, MACHINE_TOKEN_TYP, WeldallAuthError } from "@weldall/sdk";
import { AUTOMATIONS_SCOPE_KEY, db } from "@weldall/db";
import { z } from "zod";
import { auth } from "../auth/auth";
import { isTrustedBrowserRequest } from "../auth/browser-request";
import { authenticateCliApiRequest } from "../oauth/cli-api";
import { WELDALL_ISSUER } from "../oauth/constants";
import { auditRequestIdentifiers } from "../audit/service";
import { writeConnectorAuditLog } from "./audit";
import { effectiveScopesRequiringSystemScopeFor } from "../policy/resources";
import { ConnectorError, type AuthorizedConnectorActor } from "./contracts";
import { readBoundedBody } from "./core/transport";
import { connectionDenied } from "./core/connection-access";
import type { StoredLeaseCall } from "./core/lease-calls";
import { authenticateDelegatedActor } from "../delegations/connector-calls";
import { DelegationError, RETRY_AFTER_SECONDS } from "../delegations/errors";

export const privateHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
/** Authenticates a DPoP-bound CLI caller for owner-scoped connector HTTP routes. */
export async function authenticateConnectorActor({
  request,
}: {
  request: Request;
}): Promise<AuthorizedConnectorActor> {
  return authorizeConnectorActor({
    request,
    user: await authenticateCliApiRequest(request, {
      expectedUrl: `${WELDALL_ISSUER}${new URL(request.url).pathname}`,
      requiredScope: "weldall:scopes",
    }),
  });
}
/**
 * Authenticates the automations machine acting on the connection a person leased to it. The
 * live lease check runs in executeConnectionRequest, which audits its refusals. A lease that is
 * not found gives no actor that could reach it, so that refusal is audited here.
 */
export async function authenticateConnectorLeaseActor({
  request,
  connectorKey,
}: {
  request: Request;
  connectorKey: string;
}): Promise<AuthorizedConnectorActor> {
  const machine = await authenticateWeldallMachineApiRequest(request, AUTOMATIONS_SCOPE_KEY);
  const id = request.headers.get("x-weldall-lease") ?? "";
  const lease = await db.connectionLease.findFirst({
    where: { id, connection: { connector: { key: connectorKey } } },
  });
  if (!lease) {
    // Ids only: the presented one when it fits the audit record.
    await writeConnectorAuditLog({
      tx: db,
      actor: { ...machine, type: "machine" },
      event: "request",
      subjectId: "unknown",
      operation: "proxy.request",
      outcome: "denied",
      details: {
        method: request.method,
        authorizationSource: "lease",
        ...(id.length <= 191 && { leaseId: id }),
        leaseError: "connection_denied",
        errorCode: "connection_denied",
      },
    });
    connectionDenied();
  }
  return {
    ...machine,
    type: "machine",
    scopeKeys: [],
    lease: {
      id,
      connectionId: lease.connectionId,
      ownerId: lease.ownerId,
      automationId: lease.automationId,
      presentedFileHash: request.headers.get("x-weldall-file-hash") ?? "",
      calls: lease.calls as StoredLeaseCall[],
    },
  };
}
/** Whoever names a delegation is an agent service, whatever token comes with it. */
export const namesDelegation = (request: Request) => request.headers.has(DELEGATION_HEADER);
/**
 * The named delegation or else the token type selects a verifier, never a fallback after failed
 * authentication.
 */
export async function authenticateConnectorRuntimeActor({
  request,
}: {
  request: Request;
}): Promise<AuthorizedConnectorActor> {
  if (namesDelegation(request)) return authenticateDelegatedActor(request);
  const authorization = request.headers.get("authorization");
  let machine = false;
  try {
    machine =
      authorization?.startsWith("DPoP ") === true &&
      decodeProtectedHeader(authorization.slice(5)).typ === MACHINE_TOKEN_TYP;
  } catch {
    throw new ConnectorError("unauthorized", "Weldall authentication failed.", 401);
  }
  if (!machine) return authenticateConnectorActor({ request });
  const actor = await authenticateWeldallMachineApiRequest(request, "weldall:mcp");
  return {
    ...actor,
    type: "machine",
    scopeKeys: actor.scopeKeys.map((key) => scopeKeySchema.parse(key)),
  };
}
/**
 * The session behind a request from one of Weldall's own pages. It says who sent the request, not
 * what they may do: giving up access needs no permission and must work while a directory is down.
 */
export async function authenticateBrowserSession({ request }: { request: Request }) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user.emailVerified)
    throw new ConnectorError("unauthorized", "Sign in to Weldall to continue setup.", 401);
  if (!isTrustedBrowserRequest(request))
    throw new ConnectorError("csrf", "Untrusted browser request.", 403);
  return session;
}
/** Uses the signed Weldall session for both setup and the returning OAuth callback. */
export async function authenticateConnectorBrowserActor({
  request,
}: {
  request: Request;
}): Promise<AuthorizedConnectorActor> {
  const { user } = await authenticateBrowserSession({ request });
  return authorizeConnectorActor({ request, user });
}
/**
 * Requires live login permission for either authenticated transport.
 * Offboarding must also revoke access at the provider (e.g. disable the user's Google account and
 * revoke its grants); denying Weldall login alone does not invalidate provider credentials.
 */
export async function authorizeConnectorActor({
  request,
  user,
}: {
  request: Request;
  user: { id: string; email: string };
}): Promise<AuthorizedConnectorActor> {
  const scopeKeys = await effectiveScopesRequiringSystemScopeFor({
    email: user.email,
    requiredSystemScope: "weldall:login",
  });
  if (!scopeKeys)
    throw new ConnectorError(
      "unauthorized",
      "Sign in to Weldall with an active login permission.",
      401,
    );
  return {
    type: "user",
    id: user.id,
    email: user.email,
    scopeKeys,
    ...auditRequestIdentifiers(request),
  };
}
/** Parses a bounded JSON body for connector routes and applies the route's Zod contract. */
export async function parseJsonRequestBody<T extends z.ZodType>({
  request,
  schema,
}: {
  request: Request;
  schema: T;
}): Promise<z.infer<T>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw new ConnectorError("invalid_request", "JSON required.");
  try {
    return schema.parse(
      JSON.parse(
        Buffer.from(await readBoundedBody({ response: request, maximum: 32_000 })).toString("utf8"),
      ),
    );
  } catch {
    throw new ConnectorError("invalid_request", "Invalid request body.");
  }
}
/** Creates a non-cacheable JSON response for private connector metadata and lifecycle APIs. */
export function createJsonResponse(value: unknown) {
  return Response.json(value, { headers: privateHeaders });
}
/** Maps connector and Weldall authentication failures onto the stable private HTTP error contract. */
export function createConnectorErrorResponse(error: unknown) {
  if (error instanceof DelegationError) {
    const later = error.status === 503;
    return createConnectorErrorResponse(
      new ConnectorError(
        error.delegationReason,
        error.message,
        later ? 503 : 403,
        later ? RETRY_AFTER_SECONDS : undefined,
      ),
    );
  }
  if (error instanceof ConnectorError)
    return Response.json(
      { error: error.code, error_description: error.message },
      {
        status: error.status,
        headers: {
          ...privateHeaders,
          "x-weldall-error": error.code,
          ...(error.retryAfter && { "retry-after": String(error.retryAfter) }),
        },
      },
    );
  if (error instanceof WeldallAuthError)
    return Response.json(
      { error: error.code, error_description: "Weldall authentication failed." },
      { status: error.status, headers: { ...privateHeaders, "x-weldall-error": error.code } },
    );
  return Response.json(
    {
      error: "connector_unavailable",
      error_description: "Connector operation could not complete. Reload status before retrying.",
    },
    { status: 503, headers: { ...privateHeaders, "x-weldall-error": "connector_unavailable" } },
  );
}
