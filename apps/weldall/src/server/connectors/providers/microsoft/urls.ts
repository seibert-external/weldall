import { ConnectorError } from "../../errors";
import { parseCanonicalHttps } from "../../core/transport";
import type { ProviderUpstreamUrl } from "../../provider";

/**
 * Authorizes Microsoft Graph v1.0 except subscriptions and batches. The granted Microsoft
 * permissions bound all other upstream access, apart from the method limits below.
 */
export function resolveMicrosoftUpstreamUrl({
  requestedUrl,
  method,
  canWrite,
}: {
  requestedUrl: URL;
  method: string;
  canWrite: boolean;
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
  // permanentDelete, which skips the recycle bin, through softDelete for Teams messages and by
  // moving mail to Deleted Items.
  const path = decodeURIComponent(url.pathname);
  if (
    method === "DELETE" ||
    /[/.](permanentDelete|softDelete)(?=[/(:]|$)/i.test(path) ||
    /\/(messages|mailFolders)\/[^/]+\/move$/i.test(path)
  )
    throw new ConnectorError(
      "invalid_method",
      "Deleting is not supported for Microsoft 365, including permanentDelete, softDelete and moving mail.",
    );
  // Defense in depth on top of Graph's own scope checks: a connector without a write permission
  // is held to reads. Search is a read that Graph only offers as POST.
  if (
    !canWrite &&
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
