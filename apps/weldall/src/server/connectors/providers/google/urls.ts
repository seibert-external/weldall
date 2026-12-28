import { ConnectorError } from "../../errors";
import { parseCanonicalHttps } from "../../core/transport";
import type { ProviderUpstreamUrl } from "../../provider";

const allowedOrigins = new Set([
  "https://gmail.googleapis.com",
  "https://www.googleapis.com",
  "https://calendar.googleapis.com",
  "https://bigquery.googleapis.com",
  "https://sheets.googleapis.com",
  "https://docs.googleapis.com",
  "https://slides.googleapis.com",
  "https://forms.googleapis.com",
  "https://chat.googleapis.com",
  "https://googleads.googleapis.com",
  "https://tasks.googleapis.com",
  "https://people.googleapis.com",
]);
/**
 * Authorizes only reviewed Google origins, without interpreting API paths or query parameters.
 * Planned ConnectorPolicy primitives will couple endpoint/method combinations to required Weldall
 * scopes. That operation-level policy is deferred; Google scopes currently bound upstream access.
 */
export function resolveGoogleUpstreamUrl({
  requestedUrl,
  scopes,
}: {
  requestedUrl: URL;
  scopes: readonly string[];
}): ProviderUpstreamUrl {
  const url = parseCanonicalHttps(requestedUrl.href);
  if (!allowedOrigins.has(url.origin))
    throw new ConnectorError("invalid_target", "Provider origin is not supported.");
  // Google documents Slides writes as open to drive.readonly and spreadsheets too, so a connection
  // without the Slides permission stays out.
  if (
    url.origin === "https://slides.googleapis.com" &&
    !scopes.includes("https://www.googleapis.com/auth/presentations")
  )
    throw new ConnectorError(
      "invalid_target",
      'Google Slides needs the permission "Read and edit presentations" on this connection.',
    );
  return url as ProviderUpstreamUrl;
}
