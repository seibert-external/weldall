import { randomUUID } from "node:crypto";
import { db, MACHINE_ONLY_SYSTEM_SCOPE_KEYS, type Prisma } from "@weldall/db";
import {
  WORKLOAD_FEDERATION_GRANT,
  isWorkloadAudience,
  MACHINE_TOKEN_LIFETIME_SECONDS,
  MACHINE_TOKEN_TYP,
  WeldallAuthError,
  type ReplayStore,
} from "@weldall/sdk";
import type { AuditReasonCode } from "../../lib/audit";
import { auditRequestIdentifiers, type AuditWriter } from "../audit/service";
import { errorForLog, logger } from "../observability/logger";
import { WELDALL_ISSUER, WELDALL_RESOURCE, WORKLOAD_ISSUER } from "./constants";
import { signWeldallJwt } from "./jwt";
import {
  authenticateMachine,
  lockMachineIdentity,
  machineCredentials,
  MACHINE_TOKEN_PROFILE,
  requiredParameter,
  safeId,
} from "./machine-identity";

const scopePattern = /^[\x21\x23-\x5b\x5d-\x7e]{1,160}$/;

type Context = ReturnType<typeof auditRequestIdentifiers> & {
  actorId: string;
  actorType: "anonymous" | "machine";
  clientId: string | null;
  kid: string | null;
  audience: string | null;
  requestedScopes: string[];
  federation: boolean;
};

export function machineAuditContext(request: Request, form: FormData): Context {
  const rawClient = form.get("client_id");
  const federation = form.get("grant_type") === WORKLOAD_FEDERATION_GRANT;
  const rawResource = form.get(federation ? "audience" : "resource");
  const rawScope = form.get("scope");
  return {
    ...auditRequestIdentifiers(request),
    federation,
    actorId: "anonymous",
    actorType: "anonymous",
    clientId: typeof rawClient === "string" && safeId.test(rawClient) ? rawClient : null,
    kid: null,
    audience: safeAuditString(rawResource, 2_000),
    requestedScopes:
      typeof rawScope === "string"
        ? [...new Set(rawScope.split(" ").filter((scope) => scopePattern.test(scope)))]
            .sort()
            .slice(0, 100)
        : [],
  };
}

function safeAuditString(value: FormDataEntryValue | null, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(normalized)
    ? normalized
    : null;
}

export async function issueMachineToken(
  request: Request,
  form: FormData,
  context: Context,
  auditWriter: AuditWriter,
  replay: ReplayStore,
): Promise<Response> {
  const allowedParameters = new Set([
    "grant_type",
    "client_id",
    "client_assertion_type",
    "client_assertion",
    ...(context.federation ? ["audience"] : ["resource", "scope"]),
  ]);
  if ([...form.keys()].some((name) => !allowedParameters.has(name)))
    throw new WeldallAuthError("invalid_request", "unsupported OAuth parameter");
  const { clientId, assertion } = machineCredentials(form);
  const audience = requiredParameter(form, context.federation ? "audience" : "resource");
  if (context.federation && !isWorkloadAudience(audience))
    throw new WeldallAuthError("invalid_target", "invalid workload audience");
  const scopes = context.federation
    ? []
    : [...new Set(requiredParameter(form, "scope").split(" ").filter(Boolean))].sort();
  if (!context.federation && (!scopes.length || scopes.some((scope) => !scopePattern.test(scope))))
    throw new WeldallAuthError("invalid_scope");

  const machine = await authenticateMachine({
    request,
    clientId,
    assertion,
    context,
    replay,
    profile: MACHINE_TOKEN_PROFILE,
  });
  const { kid } = machine.key;

  return db.$transaction(async (tx) => {
    const locked = await lockMachineIdentity(tx, machine);

    if (context.federation) {
      if (!locked.federationSubject)
        throw new WeldallAuthError("invalid_grant", "workload federation is not enabled");
    } else {
      await authorizeMachineResource(tx, locked.clientId, audience, scopes);
    }
    const issuedAt = Math.floor(Date.now() / 1_000);
    const expiresAt = issuedAt + MACHINE_TOKEN_LIFETIME_SECONDS;
    const jti = randomUUID();
    const common = { aud: audience, iat: issuedAt, exp: expiresAt, jti, identity_type: "machine" };
    const token = context.federation
      ? await signWeldallJwt(
          {
            ...common,
            iss: WORKLOAD_ISSUER,
            sub: locked.federationSubject!,
            token_use: "workload_federation",
          },
          "JWT",
        )
      : await signWeldallJwt(
          {
            ...common,
            iss: WELDALL_ISSUER,
            sub: `machine:${clientId}`,
            client_id: clientId,
            azp: clientId,
            scope: scopes.join(" "),
            token_type: "machine",
            cnf: { jkt: locked.thumbprint },
          },
          { typ: MACHINE_TOKEN_TYP },
        );
    try {
      await auditWriter.write(
        {
          eventType: "machine_token.issued",
          actorType: "machine",
          actorId: clientId,
          clientId,
          requestId: context.requestId,
          ...(context.correlationId ? { correlationId: context.correlationId } : {}),
          outcome: "success",
          subjectType: context.federation ? "workload_identity_token" : "machine_access_token",
          subjectId: jti,
          metadata: {
            clientId,
            kid,
            audience,
            ...(context.federation
              ? { tokenUse: "workload_federation", federationSubject: locked.federationSubject }
              : {}),
            requestedScopes: context.requestedScopes,
            grantedScopes: scopes,
            jti,
            issuedAt: new Date(issuedAt * 1_000).toISOString(),
            expiresAt: new Date(expiresAt * 1_000).toISOString(),
          },
        },
        tx,
      );
    } catch {
      throw new WeldallAuthError("server_error", "audit store unavailable", 500);
    }
    return Response.json(
      context.federation
        ? { id_token: token, expires_in: MACHINE_TOKEN_LIFETIME_SECONDS }
        : {
            access_token: token,
            token_type: "DPoP",
            expires_in: MACHINE_TOKEN_LIFETIME_SECONDS,
            scope: scopes.join(" "),
          },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    );
  });
}

async function authorizeMachineResource(
  tx: Prisma.TransactionClient,
  machineId: string,
  resourceIdentifier: string,
  scopes: string[],
) {
  const internalWeldallRequest =
    resourceIdentifier === WELDALL_RESOURCE &&
    (scopes.includes("weldall:mcp") ||
      scopes.every((scope) =>
        (MACHINE_ONLY_SYSTEM_SCOPE_KEYS as readonly string[]).includes(scope),
      ));
  const lockedResources = internalWeldallRequest
    ? [{ resourceId: "weldall-api" }]
    : await tx.$queryRaw<Array<{ resourceId: string }>>`
        SELECT r."id" AS "resourceId"
        FROM "DownstreamResource" r
        WHERE r."resourceIdentifier" = ${resourceIdentifier}
        FOR SHARE OF r
      `;
  if (lockedResources.length !== 1) throw new WeldallAuthError("invalid_target");
  const lockedResource = lockedResources[0]!;

  if (!internalWeldallRequest) {
    const lockedAccess = await tx.$queryRaw<Array<{ resourceId: string }>>`
      SELECT a."resourceId"
      FROM "MachineAllowedResource" a
      WHERE a."machineClientId" = ${machineId}
        AND a."resourceId" = ${lockedResource.resourceId}
      FOR SHARE OF a
    `;
    if (lockedAccess.length !== 1) throw new WeldallAuthError("invalid_target");
  }

  const client = await tx.machineClient.findUniqueOrThrow({
    where: { id: machineId },
    select: {
      allowedResources: {
        where: { resourceId: lockedResource.resourceId },
        include: { resource: { include: { scopes: { include: { scope: true } } } } },
      },
      allowedScopes: { include: { scope: true } },
    },
  });
  const allowedResource = client.allowedResources[0];
  if (
    !internalWeldallRequest &&
    (!allowedResource ||
      !allowedResource.resource.enabled ||
      allowedResource.resource.resourceIdentifier !== resourceIdentifier)
  )
    throw new WeldallAuthError("invalid_target");
  const allowedScopes = new Set(client.allowedScopes.map(({ scope }) => scope.key));
  const supportedScopes = internalWeldallRequest
    ? new Set<string>([
        ...MACHINE_ONLY_SYSTEM_SCOPE_KEYS,
        ...(scopes.includes("weldall:mcp")
          ? client.allowedScopes
              .filter(({ scope }) => !scope.isSystem)
              .map(({ scope }) => scope.key)
          : []),
      ])
    : new Set(allowedResource!.resource.scopes.map(({ scope }) => scope.key));
  if (scopes.some((scope) => !allowedScopes.has(scope) || !supportedScopes.has(scope)))
    throw new WeldallAuthError("invalid_scope");
}

export async function auditMachineFailure(
  context: Context,
  error: unknown,
  auditWriter: AuditWriter,
): Promise<void> {
  const failed = !(error instanceof WeldallAuthError) || error.status >= 500;
  try {
    await auditWriter.write({
      eventType: failed ? "machine_token.failed" : "machine_token.denied",
      actorType: context.actorType,
      actorId: context.actorId,
      ...(context.actorType === "machine" && context.clientId
        ? { clientId: context.clientId }
        : {}),
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      outcome: failed ? "failed" : "denied",
      reasonCode: reason(error),
      ...(context.audience ? { subjectType: "resource", subjectId: context.audience } : {}),
      metadata: {
        clientId: context.clientId,
        kid: context.kid,
        ...(context.federation ? { tokenUse: "workload_federation" } : {}),
        audience: context.audience,
        requestedScopes: context.requestedScopes,
      },
    });
  } catch (auditError) {
    logger.error(
      { event: "audit.machine_token.write_failed", error: errorForLog(auditError) },
      "Machine token audit write failed",
    );
  }
}

function reason(error: unknown): AuditReasonCode {
  if (!(error instanceof WeldallAuthError)) return "internal_error";
  if (error.status >= 500)
    return error.message === "audit store unavailable"
      ? "audit_store_unavailable"
      : "internal_error";
  if (error.reason === "replay_detected") return "replay_detected";
  if (error.code === "invalid_client") return "invalid_client";
  if (error.code === "invalid_grant") return "invalid_grant";
  if (error.code === "invalid_target") return "invalid_resource";
  if (error.code === "invalid_scope") return "scope_not_granted";
  if (error.code === "invalid_dpop_proof") return "invalid_dpop_proof";
  return "invalid_request";
}
