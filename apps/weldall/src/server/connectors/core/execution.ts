import { db } from "@weldall/db";
import { WeldallAuthError } from "@weldall/sdk";
import { mcpConnectorKeySchema } from "@weldall/sdk/mcp";
import { DelegationError } from "../../delegations/errors";
import { ConnectorError, type AuthorizedConnectorActor } from "../contracts";
import { logger } from "../../observability/logger";
import type { ProviderUpstreamUrl } from "../provider";
import {
  fingerprintConnectorRequest,
  writeConnectorAuditLog,
  type ConnectorAuditDetails,
} from "../audit";
import { authorizeConnectionUse } from "./authorization";
import { liveConnectorActor } from "./connection-access";
import { matchLeaseCall, rebuildLeaseQuery } from "./lease-calls";
import {
  assertHeaderSize,
  dispatchUpstream,
  filterProxyHeaders,
  parseCanonicalHttps,
  readBoundedBody,
  TRANSFER_LIMIT,
} from "./transport";

/** HTTP proxy and MCP share the owner/quota/refresh/version authorization boundary. */
export async function executeConnectionRequest({
  request,
  actor,
  connectorKey,
}: {
  request: Request;
  actor: AuthorizedConnectorActor;
  connectorKey: string;
}) {
  assertHeaderSize(request.headers);
  const selector = actor.lease?.connectionId ?? request.headers.get("x-weldall-connection");
  if (!selector || selector.length > 160)
    throw new ConnectorError(
      "connection_required",
      "Select a connection using X-Weldall-Connection.",
    );
  if (!/^[A-Z]{1,20}$/.test(request.method))
    throw new ConnectorError("invalid_method", "Invalid request method.");
  const started = Date.now();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
  let connectionId =
    actor.lease?.connectionId ??
    (actor.delegation?.connectionIds.includes(selector) ? selector : "unknown");
  let details: ConnectorAuditDetails = {
    method: request.method,
    ...(actor.lease && {
      ownerId: actor.lease.ownerId,
      authorizationSource: "lease",
      leaseId: actor.lease.id,
      automationId: actor.lease.automationId,
    }),
    ...(actor.delegation && {
      connectorKey: mcpConnectorKeySchema.safeParse(connectorKey).data ?? "unknown",
    }),
  };
  /** Where the call goes, as preflight reads it and then as it is sent. */
  let upstreamUrl: ProviderUpstreamUrl;
  try {
    // A leased call always uses the lease's connection; x-weldall-connection is not read.
    if (actor.lease || actor.delegation) actor = await liveConnectorActor(actor);
    const requestedUrl = parseCanonicalHttps(request.headers.get("x-weldall-upstream-url") ?? "");
    details.requestFingerprint = fingerprintConnectorRequest({
      method: request.method,
      requestedUrl,
    });
    return await authorizeConnectionUse({
      actor,
      selector,
      connectorKey,
      signal,
      sameRequest: true,
      // Every header as it came: one that is not passed on may still show what was meant.
      call: () => ({ method: request.method, url: upstreamUrl, headers: request.headers }),
      preflight(row, provider) {
        connectionId = row.id;
        details = { ...details, provider: provider.type };
        upstreamUrl = provider.resolveUpstreamUrl({
          requestedUrl,
          method: request.method,
          config: row.connector.providerConfig,
          selection: row.providerSelection,
          grant: provider.parseGrant(row.providerGrant),
        });
        if (!actor.lease) return;
        const leaseCallIndex = matchLeaseCall(actor.lease.calls, request.method, upstreamUrl);
        if (leaseCallIndex < 0)
          throw new ConnectorError(
            "lease_call_denied",
            "The connection lease does not allow this call.",
            403,
          );
        return leaseCallIndex;
      },
      async run({ row, provider, credentials, grant, leaseCallIndex, assertCurrent }) {
        upstreamUrl = provider.resolveUpstreamUrl({
          requestedUrl,
          method: request.method,
          config: row.connector.providerConfig,
          selection: row.providerSelection,
          grant,
        });
        if (actor.lease) rebuildLeaseQuery(upstreamUrl);
        let body =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await readBoundedBody({ response: request, maximum: TRANSFER_LIMIT, signal });
        if (actor.lease) {
          // A lease exists only on a connector whose provider has lease rules.
          if (!provider.leases) throw new Error("The provider has no lease rules.");
          body = provider.leases.authorizeRequest({
            call: actor.lease.calls[leaseCallIndex!]!,
            method: request.method,
            body,
            upstreamUrl,
          });
        }
        // A leased call carries only what the automations service needs: no header can widen
        // what the person confirmed. The provider sets authorization.
        let headers: Headers;
        if (actor.lease) {
          headers = new Headers();
          const accept = request.headers.get("accept");
          if (accept) headers.set("accept", accept);
          // The hook checked the body as UTF-8 JSON; the provider must read the bytes the same way.
          if (body) headers.set("content-type", "application/json");
        } else headers = filterProxyHeaders({ input: request.headers });
        await assertCurrent();
        const response = await dispatchUpstream({
          upstreamUrl,
          signal,
          init: provider.buildUpstreamRequest({
            upstreamUrl,
            credentials,
            request: {
              requestedUrl,
              method: request.method,
              headers,
              ...(body === undefined ? {} : { body }),
            },
            signal,
          }),
        });
        if (!response.ok)
          logger.warn(
            {
              event: "connector.request.upstream_failed",
              provider: provider.type,
              connectorId: row.connectorId,
              connectionId: row.id,
              method: request.method,
              requestFingerprint: details.requestFingerprint,
              status: response.status,
              atlTraceId: response.headers.get("atl-traceid") ?? undefined,
              atlassianRequestId: response.headers.get("x-arequestid") ?? undefined,
            },
            "Connector upstream request failed",
          );
        let responseHeaders: Headers;
        try {
          responseHeaders = filterProxyHeaders({ input: response.headers, response: true });
        } catch (error) {
          await response.body?.cancel();
          throw error;
        }
        let bytes = await readBoundedBody({ response, maximum: TRANSFER_LIMIT, signal });
        if (provider.filterResponse)
          bytes = provider.filterResponse({ headers: responseHeaders, body: bytes });
        responseHeaders.set("cache-control", "no-store");
        responseHeaders.set("x-content-type-options", "nosniff");
        await writeConnectorAuditLog({
          tx: db,
          actor,
          event: "request",
          subjectId: row.id,
          operation: "proxy.request",
          outcome: response.ok ? "success" : "failed",
          details: {
            ...details,
            connectorId: row.connectorId,
            durationMs: Date.now() - started,
            status: response.status,
          },
        });
        return new Response(
          request.method === "HEAD" || [204, 205, 304].includes(response.status)
            ? null
            : Buffer.from(bytes),
          { status: response.status, headers: responseHeaders },
        );
      },
    });
  } catch (error) {
    const refusesAgent = error instanceof DelegationError;
    const errorCode = refusesAgent
      ? error.delegationReason
      : error instanceof ConnectorError || error instanceof WeldallAuthError
        ? error.code
        : "connector_unavailable";
    // A leased call names every refusal: the automations service decides by these codes.
    const leaseError = actor.lease && errorCode;
    await writeConnectorAuditLog({
      tx: db,
      actor,
      event: "request",
      subjectId: connectionId,
      operation: "proxy.request",
      outcome:
        leaseError?.startsWith("lease_") ||
        (refusesAgent && error.status < 500) ||
        (error instanceof ConnectorError && [403, 404].includes(error.status))
          ? "denied"
          : "failed",
      details: {
        ...details,
        ...(leaseError && { leaseError }),
        errorCode,
        durationMs: Date.now() - started,
      },
      refusal: error,
    });
    throw error;
  }
}
