import { z } from "zod";
import { logger } from "../../../observability/logger";
import { ConnectorError } from "../../errors";
import type { ProviderGrant, ProviderUpstreamUrl } from "../../provider";
import {
  atlassianConfigSchema,
  canonicalScopes,
  cloudIdSchema,
  requiredScopes,
  scopeCatalog,
  validateSelection,
} from "./config";
import { credentialsSchema, type Resource } from "./oauth";

const grantSchema = z
  .object({
    cloudId: cloudIdSchema,
    siteName: z.string().max(500),
    siteUrl: z.string().url(),
    scopes: z.array(z.string()),
    products: z
      .array(z.enum(["jira", "confluence"]))
      .min(1)
      .max(2),
  })
  .strict();
type Grant = z.infer<typeof grantSchema>;
export const parseGrant = (value: unknown) => grantSchema.parse(value) as ProviderGrant<Grant>;
const equalScopes = (a: string[], b: string[]) =>
  JSON.stringify(canonicalScopes(a)) === JSON.stringify(canonicalScopes(b));
export function validateResources({
  config,
  selection,
  credentials,
  resources,
  expectedCloudId,
  connectedCloudIds = [],
}: {
  config: unknown;
  selection: unknown;
  credentials: unknown;
  resources: Resource[];
  /** The site an existing connection is bound to. */
  expectedCloudId?: string | undefined;
  /** Sites this account already has a connection for on this connector; only new connections use them. */
  connectedCloudIds?: string[];
}): ProviderGrant<Grant> {
  const policy = atlassianConfigSchema.parse(config);
  const selected = validateSelection(policy, selection);
  const tokens = credentialsSchema.parse(credentials);
  // Consent is per account and app, so the token lists every site this account approved for the app.
  // The connection stays bound to one of them; resolveUpstream refuses the others.
  const allowed = [...new Set(resources.map((resource) => resource.id))].filter((id) =>
    policy.allowedCloudIds.includes(id),
  );
  const open = allowed.filter((id) => !connectedCloudIds.includes(id));
  const cloudId = expectedCloudId ?? (open.length === 1 ? open[0] : undefined);
  if (cloudId === undefined || !allowed.includes(cloudId))
    throw new ConnectorError(
      "grant_mismatch",
      expectedCloudId !== undefined
        ? "This connection's Atlassian site is no longer approved for this connector or no longer authorized. A connection cannot switch sites."
        : open.length > 1
          ? "Your Atlassian account approved several sites for this connector that are not connected yet, so Weldall cannot tell which one you chose. Removing the app at https://id.atlassian.com/manage-profile/apps resets this, but also disconnects your other Atlassian connections for it until you reconnect them one site at a time."
          : resources.some((resource) => !policy.allowedCloudIds.includes(resource.id))
            ? "The Atlassian site you approved is not allowed for this connector. Ask your Weldall administrator to allow it."
            : allowed.length
              ? "You already have a connection for this Atlassian site on this connector. Reconnect that connection instead."
              : "Approve an Atlassian site during authorization.",
    );
  if (!equalScopes(tokens.grantedScopes, selected.scopes))
    throw new ConnectorError(
      "grant_mismatch",
      "Atlassian granted different permissions than requested. Connect again and approve the requested permissions.",
    );
  const siteResources = resources.filter((resource) => resource.id === cloudId);
  const productScopes = selected.scopes.filter((scope) => !requiredScopes.includes(scope));
  const resourceScopes = canonicalScopes(siteResources.flatMap((resource) => resource.scopes));
  const products = (["jira", "confluence"] as const).filter((product) => {
    const scopes = productScopes.filter((id) =>
      scopeCatalog.some((scope) => scope.id === id && scope.product === product),
    );
    return scopes.length > 0 && scopes.every((scope) => resourceScopes.includes(scope));
  });
  logger.debug(
    {
      event: "connector.atlassian.grant_scopes_observed",
      selectedScopes: selected.scopes,
      issuedScopes: tokens.grantedScopes,
      resourceScopes,
      resourceCount: resources.length,
      products,
    },
    "Observed Atlassian OAuth scopes during grant validation",
  );
  if (
    productScopes.some(
      (id) => !scopeCatalog.some((scope) => scope.id === id && products.includes(scope.product)),
    )
  )
    throw new ConnectorError(
      "grant_mismatch",
      "The selected site did not grant the requested product permissions.",
    );
  const site = siteResources[0]!;
  return parseGrant({
    cloudId,
    siteName: site.name,
    siteUrl: site.url,
    scopes: selected.scopes,
    products,
  });
}
export function resolveUpstream({
  config,
  selection,
  grant,
  requestedUrl,
}: {
  config: unknown;
  selection: unknown;
  grant: unknown;
  requestedUrl: URL;
}): ProviderUpstreamUrl {
  const policy = atlassianConfigSchema.parse(config);
  const selected = validateSelection(policy, selection);
  const approved = parseGrant(grant);
  const match = /^\/ex\/(jira|confluence)\/([^/]+)(\/.*)$/.exec(requestedUrl.pathname);
  if (
    requestedUrl.origin !== "https://api.atlassian.com" ||
    requestedUrl.username ||
    requestedUrl.password ||
    requestedUrl.hash ||
    !match ||
    match[2] !== approved.cloudId ||
    !policy.allowedCloudIds.includes(approved.cloudId) ||
    !equalScopes(approved.scopes, selected.scopes) ||
    !approved.products.includes(match[1] as "jira" | "confluence") ||
    !policy.products.includes(match[1] as "jira" | "confluence") ||
    // No encoded separators, traversal, or alternate gateway paths.
    /%|\\|\/\//.test(requestedUrl.pathname) ||
    !(
      match[1] === "jira"
        ? /^\/rest\/(api\/(2|3)|agile\/1\.0|servicedeskapi)\//
        : /^\/wiki\/(rest\/api|api\/v2)\//
    ).test(match[3]!)
  )
    throw new ConnectorError(
      "upstream_denied",
      "URL is outside this connection's approved site and products.",
      403,
    );
  return new URL(requestedUrl.toString()) as ProviderUpstreamUrl;
}
