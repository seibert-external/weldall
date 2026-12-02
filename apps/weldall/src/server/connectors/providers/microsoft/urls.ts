import { ConnectorError } from "../../errors";
import { parseCanonicalHttps } from "../../core/transport";
import type { ProviderUpstreamUrl } from "../../provider";

/**
 * Authorizes Microsoft Graph v1.0 except subscriptions and batches. The granted Microsoft
 * permissions bound all other upstream access.
 */
export function resolveMicrosoftUpstreamUrl({
  requestedUrl,
}: {
  requestedUrl: URL;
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
  return url as ProviderUpstreamUrl;
}
