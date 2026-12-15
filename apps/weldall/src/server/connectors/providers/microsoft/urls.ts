import { ConnectorError } from "../../errors";
import { parseCanonicalHttps } from "../../core/transport";
import type { ProviderUpstreamUrl } from "../../provider";
import { writeScopes } from "./setup";

/**
 * Authorizes Microsoft Graph v1.0 except subscriptions and batches. The granted Microsoft
 * permissions bound all other upstream access, apart from the method limits below.
 */
export function resolveMicrosoftUpstreamUrl({
  requestedUrl,
  method,
  scopes,
}: {
  requestedUrl: URL;
  method: string;
  scopes: readonly string[];
}): ProviderUpstreamUrl {
  const url = parseCanonicalHttps(requestedUrl.href);
  if (url.origin !== "https://graph.microsoft.com" || !url.pathname.startsWith("/v1.0/"))
    throw new ConnectorError("invalid_target", "Only Microsoft Graph v1.0 is supported.");
  // Subscriptions push data to caller-chosen hosts past Weldall; batches could hide them.
  if (/\/(subscriptions|\$batch)(?=[/(:]|$)/i.test(decodeURIComponent(url.pathname)))
    throw new ConnectorError(
      "invalid_target",
      "Graph subscriptions and batches are not supported.",
    );
  // Weldall rejects deletion; ReadWrite permissions would otherwise allow it, also through
  // permanentDelete, which skips the recycle bin, and by moving mail to Deleted Items.
  const path = decodeURIComponent(url.pathname);
  if (
    method === "DELETE" ||
    /[/.]permanentDelete(?=[/(:]|$)/i.test(path) ||
    (method === "POST" && /[/.]move(?=[/(]|$)/i.test(path))
  )
    throw new ConnectorError(
      "invalid_method",
      "Deleting is not supported for Microsoft 365, including permanentDelete and moving mail.",
    );
  // Graph lets Calendars.Read forward a meeting invitation to anyone. Forwarding sends mail, so
  // Weldall requires a permission the administrator chose for sending.
  if (
    method === "POST" &&
    /[/.]forward(?=[/(]|$)/i.test(path) &&
    !scopes.some((scope) => scope === "Mail.Send" || scope === "Calendars.ReadWrite")
  )
    throw new ConnectorError(
      "invalid_method",
      "Forwarding needs the Mail.Send or Calendars.ReadWrite permission.",
    );
  // Calendars.ReadWrite would also let the agent share a whole calendar with anyone.
  if (method !== "GET" && method !== "HEAD" && /\/calendarPermissions(?=[/(]|$)/i.test(path))
    throw new ConnectorError("invalid_method", "Sharing calendars is not supported.");
  // Defense in depth on top of Graph's own scope checks: a connector without a write permission
  // is held to reads. Search is a read that Graph only offers as POST.
  if (
    !scopes.some((scope) => writeScopes.includes(scope)) &&
    method !== "GET" &&
    method !== "HEAD" &&
    !(method === "POST" && url.pathname === "/v1.0/search/query")
  )
    throw new ConnectorError(
      "invalid_method",
      "This Microsoft 365 connector is read-only. Only GET, HEAD and search are supported.",
    );
  return url as ProviderUpstreamUrl;
}

/** Where a tenant administrator grants the app's permissions for the whole organization. */
export function microsoftAdminConsentUrl({
  tenantId,
  clientId,
}: {
  tenantId: string;
  clientId: string;
}) {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/adminconsent?client_id=${encodeURIComponent(clientId)}`;
}
