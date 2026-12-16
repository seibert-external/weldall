import { z } from "zod";
import { logger } from "../../../observability/logger";
import { ConnectorError } from "../../errors";
import type { ProviderGrant, ProviderUpstreamUrl } from "../../provider";
import {
  type AtlassianConfig,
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
/**
 * Consent is per account and app, so the token lists every site this account ever approved for the app,
 * and Atlassian does not say which one was just chosen. A new connection binds to the site the owner
 * named, or else to the only allowed site that has no connection yet. resolveUpstream refuses all other sites.
 */
function chooseSite({
  policy,
  resources,
  site,
  connectedCloudIds,
}: {
  policy: AtlassianConfig;
  resources: Resource[];
  site: string | undefined;
  connectedCloudIds: string[];
}) {
  const ids = [...new Set(resources.map(({ id }) => id))];
  const allowed = ids.filter((id) => policy.allowedCloudIds.includes(id));
  const candidates =
    site === undefined
      ? allowed.filter((id) => !connectedCloudIds.includes(id))
      : ids.filter((id) => resources.some((r) => r.id === id && new URL(r.url).host === site));
  if (site === undefined && candidates.length > 1)
    throw new ConnectorError(
      "site_ambiguous",
      "Atlassian lists several sites for your account. Connect again and name the site, for example --site company.atlassian.net.",
    );
  const cloudId = candidates[0];
  if (cloudId === undefined) {
    if (site !== undefined || !ids.length)
      throw new ConnectorError(
        "site_not_approved",
        "Approve the site on Atlassian's consent screen, then connect again.",
      );
    throw allowed.length ? siteAlreadyConnected() : siteNotAllowed();
  }
  if (!policy.allowedCloudIds.includes(cloudId)) throw siteNotAllowed();
  if (connectedCloudIds.includes(cloudId)) throw siteAlreadyConnected();
  return cloudId;
}
const siteNotAllowed = () =>
  new ConnectorError(
    "site_not_allowed",
    "This Atlassian site is not allowed for this connector. Ask your Weldall administrator to allow it.",
  );
const siteAlreadyConnected = () =>
  new ConnectorError(
    "site_already_connected",
    "You already have a connection for this Atlassian site on this connector. Reconnect that connection instead.",
  );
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
  const cloudId =
    expectedCloudId ?? chooseSite({ policy, resources, site: selected.site, connectedCloudIds });
  if (
    expectedCloudId !== undefined &&
    (!policy.allowedCloudIds.includes(cloudId) || !resources.some(({ id }) => id === cloudId))
  )
    throw new ConnectorError(
      "grant_mismatch",
      "This connection's Atlassian site is no longer approved for this connector or no longer authorized. A connection cannot switch sites.",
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
    // accessible-resources omits some granted Confluence scopes (read:folder, read:hierarchical-content),
    // so it only proves the product is enabled on the site, not each scope.
    return scopes.some((scope) => resourceScopes.includes(scope));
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
  // A site without one of the products (e.g. Jira only) still connects; resolveUpstream routes only granted products.
  if (!products.length)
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
