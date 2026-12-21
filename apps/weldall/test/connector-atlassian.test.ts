import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atlassianProvider as adapter } from "../src/server/connectors/providers/atlassian";
import {
  atlassianConfigSchema,
  canonicalScopes,
  requiredScopes,
  scopeCatalog,
} from "../src/server/connectors/providers/atlassian/config";
import { JIRA_CLASSIC_SCOPES } from "../src/server/connectors/providers/atlassian/jira-scopes";
import {
  CONFLUENCE_GRANULAR_SCOPE_IDS,
  JIRA_GRANULAR_SCOPE_IDS,
  JIRA_PLATFORM_GRANULAR_SCOPE_IDS,
  JIRA_SERVICE_MANAGEMENT_GRANULAR_SCOPE_IDS,
  JIRA_SOFTWARE_GRANULAR_SCOPE_IDS,
} from "../src/server/connectors/providers/atlassian/granular-scopes";
import { validateResources } from "../src/server/connectors/providers/atlassian/grant";
import type { ConnectorProvider } from "../src/server/connectors/provider";
import { connectorConfig } from "../src/server/connectors/contracts";
import { getConnectorProvider } from "../src/server/connectors/registry";
import { RejectedProviderCredentials } from "../src/server/connectors/errors";
import { logger } from "../src/server/observability/logger";

const provider: ConnectorProvider = adapter;
const cloudId = "1324a887-45db-1bf4-1e99-ef0ff456d421";
// Atlassian's own cloud-ID example is not an RFC4122 variant UUID. Real cloud IDs are opaque UUID-shaped IDs.
const site = "8594f221-9797-5f78-afa4-485e198d7cd0";
const otherSite = "11223344-a1b2-4b33-8444-def123456789";
const config = {
  clientId: "client",
  grantType: "resource",
  products: ["jira"],
  allowedCloudIds: [site, otherSite],
  allowedScopes: ["read:jira-work"],
  defaultScopes: ["read:jira-work"],
};
const scopes = canonicalScopes([...requiredScopes, "read:jira-work"]);
const selection = { scopes };
const credentials = {
  accessToken: "private-access",
  refreshToken: "private-refresh",
  expiresAt: Date.now() + 3600_000,
  grantedScopes: scopes,
};
const resource = {
  id: site,
  name: "Company",
  url: "https://company.atlassian.net",
  scopes: ["read:jira-work"],
};
const secrets = { clientSecret: "private-secret" };
const fetcher = vi.fn<typeof fetch>();
let token: Record<string, unknown>;
let resources: unknown[];
let tokenStatus: number;
let tokenText: string | undefined;
let resourceStatus: number;
let me: Record<string, unknown>;
const callbackUrl = "https://weldall.example.com/api/connectors/atlassian/callback";
const complete = (
  existing: Pick<
    Parameters<ConnectorProvider["completeAuthorization"]>[0],
    "connections" | "previousGrant"
  > = { connections: [] },
  chosen: object = selection,
  providerConfig: object = config,
) =>
  provider.completeAuthorization({
    config: providerConfig,
    secrets,
    selection: chosen,
    callback: new URLSearchParams({ code: "private-code" }),
    attempt: {},
    callbackUrl,
    ...existing,
  });
const grant = () => validateResources({ config, selection, credentials, resources: [resource] });

beforeEach(() => {
  tokenStatus = 200;
  tokenText = undefined;
  resourceStatus = 200;
  me = { account_id: "account", name: "Owner", email: "owner@acme.com" };
  token = {
    access_token: credentials.accessToken,
    refresh_token: credentials.refreshToken,
    expires_in: 3600,
    token_type: "Bearer",
    scope: scopes.join(" "),
  };
  resources = [resource];
  fetcher.mockReset().mockImplementation(async (url) => {
    switch (String(url)) {
      case "https://auth.atlassian.com/oauth/token":
        if (tokenText !== undefined) return new Response(tokenText, { status: tokenStatus });
        return Response.json(token, { status: tokenStatus });
      case "https://api.atlassian.com/me":
        return Response.json(me);
      case "https://api.atlassian.com/oauth/token/accessible-resources":
        return Response.json(resources, { status: resourceStatus });
      default:
        throw new Error("Unexpected endpoint");
    }
  });
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => vi.unstubAllGlobals());

describe("Atlassian policy and provider boundary", () => {
  it("offers all six Jira classic scopes without changing defaults", () => {
    const ids = JIRA_CLASSIC_SCOPES.map((scope) => scope.id);
    expect(ids).toHaveLength(6);
    expect(
      scopeCatalog
        .filter((scope) => scope.product === "jira" && scope.mode === "classic")
        .map((scope) => scope.id),
    ).toEqual(ids);
    const policy = atlassianConfigSchema.parse({ ...config, allowedScopes: ids });
    expect(policy.defaultScopes).toEqual(config.defaultScopes);
    const display = provider.describeSetup({ config: policy });
    for (const scope of JIRA_CLASSIC_SCOPES) {
      expect(display.scopes).toContainEqual(
        expect.objectContaining({ id: scope.id, label: scope.label, required: false }),
      );
      expect(display.scopes.find((entry) => entry.id === scope.id)?.description).toContain(
        scope.description,
      );
      expect(() =>
        provider.validateSetupInput({
          config: policy,
          value: { scopes: [...requiredScopes, scope.id] },
        }),
      ).not.toThrow();
    }
  });
  it("offers every reviewed granular scope for the routed Atlassian APIs", () => {
    expect(JIRA_PLATFORM_GRANULAR_SCOPE_IDS).toHaveLength(177);
    expect(JIRA_SOFTWARE_GRANULAR_SCOPE_IDS).toHaveLength(12);
    expect(JIRA_SERVICE_MANAGEMENT_GRANULAR_SCOPE_IDS).toHaveLength(69);
    expect(JIRA_GRANULAR_SCOPE_IDS).toHaveLength(258);
    expect(CONFLUENCE_GRANULAR_SCOPE_IDS).toHaveLength(71);
    expect(new Set(scopeCatalog.map((scope) => scope.id)).size).toBe(scopeCatalog.length);
    for (const [product, ids] of [
      ["jira", JIRA_GRANULAR_SCOPE_IDS],
      ["confluence", CONFLUENCE_GRANULAR_SCOPE_IDS],
    ] as const)
      for (const scope of ids)
        expect(() =>
          atlassianConfigSchema.parse({
            ...config,
            products: [product],
            allowedScopes: [scope],
            defaultScopes: [],
          }),
        ).not.toThrow();
  });
  it("binds granular Jira and Confluence scopes to their routed products", () => {
    const granularScopes = canonicalScopes([
      ...requiredScopes,
      "read:sprint:jira-software",
      "read:request:jira-service-management",
      "read:page:confluence",
    ]);
    const granularConfig = {
      ...config,
      products: ["jira", "confluence"],
      allowedScopes: granularScopes.filter((scope) => !requiredScopes.includes(scope)),
      defaultScopes: [],
    };
    expect(
      validateResources({
        config: granularConfig,
        selection: { scopes: granularScopes },
        credentials: { ...credentials, grantedScopes: granularScopes },
        resources: [
          {
            ...resource,
            scopes: granularScopes.filter((scope) => !requiredScopes.includes(scope)),
          },
        ],
      }),
    ).toMatchObject({ products: ["jira", "confluence"], scopes: granularScopes });
  });
  it("accepts Jira scopes split across same-site accessible resource entries", () => {
    const granularScopes = canonicalScopes([
      ...requiredScopes,
      "read:issue-details:jira",
      "read:sprint:jira-software",
    ]);
    const granularConfig = {
      ...config,
      allowedScopes: granularScopes.filter((scope) => !requiredScopes.includes(scope)),
      defaultScopes: [],
    };
    expect(
      validateResources({
        config: granularConfig,
        selection: { scopes: granularScopes },
        credentials: { ...credentials, grantedScopes: granularScopes },
        resources: [
          { ...resource, scopes: ["read:issue-details:jira"] },
          { ...resource, scopes: ["read:sprint:jira-software"] },
        ],
      }),
    ).toMatchObject({ products: ["jira"], scopes: granularScopes });
  });
  it("accepts Confluence scopes that accessible-resources leaves out of the site entry", () => {
    const confluenceScopes = canonicalScopes([
      ...requiredScopes,
      "read:page:confluence",
      "read:folder:confluence",
      "read:hierarchical-content:confluence",
    ]);
    const confluenceConfig = {
      ...config,
      products: ["confluence"],
      allowedScopes: confluenceScopes.filter((scope) => !requiredScopes.includes(scope)),
      defaultScopes: [],
    };
    expect(
      validateResources({
        config: confluenceConfig,
        selection: { scopes: confluenceScopes },
        credentials: { ...credentials, grantedScopes: confluenceScopes },
        resources: [{ ...resource, scopes: ["read:page:confluence"] }],
      }),
    ).toMatchObject({ products: ["confluence"], scopes: confluenceScopes });
  });
  it("rejects a Confluence selection when the site lists no Confluence scope", () => {
    const confluenceScopes = canonicalScopes([...requiredScopes, "read:page:confluence"]);
    expect(() =>
      validateResources({
        config: {
          ...config,
          products: ["confluence"],
          allowedScopes: ["read:page:confluence"],
          defaultScopes: [],
        },
        selection: { scopes: confluenceScopes },
        credentials: { ...credentials, grantedScopes: confluenceScopes },
        resources: [{ ...resource, scopes: ["read:issue-details:jira"] }],
      }),
    ).toThrow(expect.objectContaining({ code: "grant_mismatch" }));
  });
  it.each(["read:unknown:jira", "read:unknown:confluence", "read:page:other"])(
    "rejects unreviewed scope %s",
    (scope) => {
      expect(() =>
        atlassianConfigSchema.parse({
          ...config,
          products: ["jira", "confluence"],
          allowedScopes: [scope],
          defaultScopes: [],
        }),
      ).toThrow();
    },
  );
  it("registers through the existing opaque provider boundary", () => {
    expect(getConnectorProvider("atlassian")).toBe(adapter);
    expect(
      connectorConfig.parse({
        key: "jira",
        name: "Jira",
        type: "atlassian",
        enabled: false,
        envelopeProvider: "LOCAL_ENV",
        requiredScopes: [],
        provider: config,
      }).type,
    ).toBe("atlassian");
    expect(() => getConnectorProvider("unknown")).toThrow();
  });
  it.each([
    { allowedCloudIds: [] },
    { grantType: "account" },
    { clientSecret: "secret" },
    { allowedScopes: ["read:confluence-content.all"] },
    { defaultScopes: ["write:jira-work"] },
    { allowedScopes: ["offline_access"] },
  ])("rejects unsafe policy %j", (patch) => {
    expect(() => atlassianConfigSchema.parse({ ...config, ...patch })).toThrow();
  });
  it("accepts UUID-shaped cloud IDs documented by Atlassian", () => {
    expect(
      atlassianConfigSchema.parse({ ...config, allowedCloudIds: [cloudId] }).allowedCloudIds,
    ).toEqual([cloudId]);
  });
  it("requires offline access and identity without a Weldall site choice", () => {
    const initial = provider.buildInitialSelection({ config });
    expect(initial).toMatchObject({ scopes });
    const display = provider.describeSetup({ config, previousSelection: selection });
    expect(display.choices).toBeUndefined();
    expect(initial).not.toHaveProperty("cloudId");
    expect(display.scopes.filter((scope) => scope.required).map((scope) => scope.id)).toEqual(
      requiredScopes,
    );
    expect(() =>
      provider.validateSetupInput({ config, value: { ...selection, scopes: ["read:jira-work"] } }),
    ).toThrow();
  });
  it("keeps fifty default product scopes valid after adding required OAuth scopes", () => {
    const productScopes = JIRA_GRANULAR_SCOPE_IDS.slice(0, 50);
    const policy = { ...config, allowedScopes: productScopes, defaultScopes: productScopes };
    const initial = provider.buildInitialSelection({ config: policy });
    expect(initial.scopes).toHaveLength(52);
    expect(initial.scopes).toEqual(canonicalScopes([...requiredScopes, ...productScopes]));
    expect(() => provider.validateSetupInput({ config: policy, value: initial })).not.toThrow();
  });
  it("includes mandatory scopes without inventing a resource-level authorize parameter", async () => {
    const result = await provider.beginAuthorization({
      config,
      secrets,
      selection,
      callbackUrl: "https://weldall.example.com/callback",
    });
    const url = new URL(result.url);
    expect(url.origin).toBe("https://auth.atlassian.com");
    expect(url.searchParams.get("scope")).toBe(scopes.join(" "));
    expect(url.searchParams.get("audience")).toBe("api.atlassian.com");
    expect(url.searchParams.get("state")).toBe(result.state);
    expect(result.state.length).toBeGreaterThan(32);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Atlassian authorization and rotation", () => {
  it("verifies identity and a single site, never exposing tokens in metadata", async () => {
    const result = await complete();
    expect(result).toMatchObject({
      accountId: "account",
      accountName: "Owner",
      credentials: {
        accessToken: "private-access",
        refreshToken: "private-refresh",
        grantedScopes: scopes,
      },
      grant: { cloudId: site, products: ["jira"] },
    });
    expect(
      JSON.stringify(provider.describeConnection({ selection, grant: result.grant })),
    ).not.toContain("private-");
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
  });
  it("rejects an issued token missing refresh_token and retains cleanup material", async () => {
    delete token.refresh_token;
    await expect(complete()).rejects.toBeInstanceOf(RejectedProviderCredentials);
  });
  it("accepts an omitted unchanged scope field but still verifies site permissions", async () => {
    delete token.scope;
    expect((await complete()).grant).toMatchObject({ scopes });
    resources = [{ ...resource, scopes: [] }];
    await expect(complete()).rejects.toBeInstanceOf(RejectedProviderCredentials);
  });
  it.each([
    [],
    [{ ...resource, id: cloudId }],
    [resource, { ...resource, id: otherSite }],
    [{ ...resource, scopes: [] }],
  ])("rejects missing/wrong/multiple sites or missing scopes", async (value) => {
    resources = value;
    await expect(complete()).rejects.toBeInstanceOf(RejectedProviderCredentials);
  });
  describe("tokens covering several sites", () => {
    const otherResource = {
      ...resource,
      id: otherSite,
      name: "Other",
      url: "https://other.atlassian.net",
    };
    const disallowed = { ...resource, id: cloudId, url: "https://outside.atlassian.net" };
    const connectedTo = (cloudId: string, accountId = "account") => ({
      connections: [{ accountId, grant: { ...grant(), cloudId } as ReturnType<typeof grant> }],
    });
    const named = (site: string) => provider.buildInitialSelection({ config, site });
    const failure = (existing: Parameters<typeof complete>[0], chosen?: object) =>
      complete(existing, chosen).then(
        () => expect.fail("authorization succeeded"),
        (error: RejectedProviderCredentials) => {
          expect(error).toBeInstanceOf(RejectedProviderCredentials);
          return error.code;
        },
      );
    it("binds the only site this account has not connected yet", async () => {
      resources = [resource, otherResource];
      expect((await complete(connectedTo(site))).grant).toMatchObject({
        cloudId: otherSite,
        siteName: "Other",
      });
    });
    it("binds the site the owner named, given as a host or URL", async () => {
      resources = [resource, otherResource];
      for (const host of ["other.atlassian.net", "https://Other.atlassian.net/jira/"])
        expect((await complete({ connections: [] }, named(host))).grant).toMatchObject({
          cloudId: otherSite,
        });
      expect(
        provider.validateSetupInput({ config, value: named("https://other.atlassian.net") }),
      ).toEqual({ scopes, site: "other.atlassian.net" });
      for (const host of ["http://other.atlassian.net", "other.atlassian.net:8443", ""])
        expect(() => named(host)).toThrow(expect.objectContaining({ code: "invalid_site" }));
    });
    it("asks for the site when several sites have no connection yet", async () => {
      resources = [resource, otherResource];
      expect(await failure({ connections: [] })).toBe("site_ambiguous");
      resources = [resource, otherResource, disallowed];
      expect(await failure(connectedTo(site, "other-account"))).toBe("site_ambiguous");
    });
    it("binds the only allowed site when the token also lists a site the connector does not allow", async () => {
      resources = [disallowed, otherResource];
      expect((await complete({ connections: [] })).grant).toMatchObject({ cloudId: otherSite });
    });
    it("explains why a site cannot be connected", async () => {
      resources = [disallowed];
      expect(await failure({ connections: [] })).toBe("site_not_allowed");
      resources = [resource, disallowed];
      expect(await failure(connectedTo(site))).toBe("site_already_connected");
      expect(await failure({ connections: [] }, named("outside.atlassian.net"))).toBe(
        "site_not_allowed",
      );
      resources = [resource];
      expect(await failure(connectedTo(site))).toBe("site_already_connected");
      expect(await failure(connectedTo(site), named("company.atlassian.net"))).toBe(
        "site_already_connected",
      );
      expect(await failure({ connections: [] }, named("other.atlassian.net"))).toBe(
        "site_not_approved",
      );
      resources = [];
      expect(await failure({ connections: [] })).toBe("site_not_approved");
    });
    it("merges product entries of the bound site next to another site", async () => {
      resources = [{ ...otherResource, scopes: [] }, resource, otherResource];
      expect(
        (
          await complete({
            connections: [],
            previousGrant: { ...grant(), cloudId: otherSite } as ReturnType<typeof grant>,
          })
        ).grant,
      ).toMatchObject({ cloudId: otherSite, products: ["jira"] });
    });
    it("takes product permissions from the bound site only", async () => {
      resources = [resource, { ...otherResource, scopes: [] }];
      await expect(complete(connectedTo(site))).rejects.toBeInstanceOf(RejectedProviderCredentials);
    });
    it("keeps a reconnected connection on its site", async () => {
      resources = [resource, otherResource];
      const previousGrant = { ...grant(), cloudId: otherSite } as ReturnType<typeof grant>;
      expect((await complete({ connections: [], previousGrant })).grant).toMatchObject({
        cloudId: otherSite,
      });
      resources = [resource];
      expect(await failure({ connections: [], previousGrant })).toBe("grant_mismatch");
    });
    it("keeps an existing connection working when its token gains a site", async () => {
      resources = [otherResource, resource];
      await expect(
        provider.ensureGrantCurrent({ config, selection, credentials, previousGrant: grant() }),
      ).resolves.toMatchObject({ cloudId: site, siteName: "Company" });
      await expect(
        provider.refreshCredentials({
          config,
          secrets,
          selection,
          credentials,
          previousGrant: grant(),
        }),
      ).resolves.toMatchObject({ grant: { cloudId: site } });
    });
  });
  it("binds to whichever single approved site was chosen on Atlassian", async () => {
    resources = [{ ...resource, id: otherSite }];
    expect((await complete()).grant).toMatchObject({ cloudId: otherSite });
  });
  it("rejects changing to another approved site during use or refresh", async () => {
    resources = [{ ...resource, id: otherSite }];
    await expect(
      provider.ensureGrantCurrent({ config, selection, credentials, previousGrant: grant() }),
    ).rejects.toMatchObject({ code: "grant_mismatch" });
    await expect(
      provider.refreshCredentials({
        config,
        secrets,
        selection,
        credentials,
        previousGrant: grant(),
      }),
    ).rejects.toBeInstanceOf(RejectedProviderCredentials);
  });
  it("rejects a removed site during grant revalidation", async () => {
    await expect(
      provider.ensureGrantCurrent({
        config: { ...config, allowedCloudIds: [otherSite] },
        selection,
        credentials,
        previousGrant: grant(),
      }),
    ).rejects.toMatchObject({ code: "grant_mismatch" });
  });
  it("rejects expanded token consent", async () => {
    token.scope = `${scopes.join(" ")} write:jira-work`;
    await expect(complete()).rejects.toBeInstanceOf(RejectedProviderCredentials);
  });
  it("logs scope reconciliation without credential values", () => {
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    try {
      grant();
      expect(debug).toHaveBeenCalledExactlyOnceWith(
        {
          event: "connector.atlassian.grant_scopes_observed",
          selectedScopes: scopes,
          issuedScopes: scopes,
          resourceScopes: ["read:jira-work"],
          resourceCount: 1,
          products: ["jira"],
        },
        "Observed Atlassian OAuth scopes during grant validation",
      );
      expect(JSON.stringify(debug.mock.calls)).not.toMatch(/private-access|private-refresh/);
    } finally {
      debug.mockRestore();
    }
  });
  it("supports separate product entries sharing a cloud ID", () => {
    const combinedScopes = canonicalScopes([...scopes, "read:confluence-content.all"]);
    const combined = {
      ...config,
      products: ["jira", "confluence"],
      allowedScopes: ["read:jira-work", "read:confluence-content.all"],
    };
    const result = validateResources({
      config: combined,
      selection: { ...selection, scopes: combinedScopes },
      credentials: { ...credentials, grantedScopes: combinedScopes },
      resources: [resource, { ...resource, scopes: ["read:confluence-content.all"] }],
    });
    expect(result.products).toEqual(["jira", "confluence"]);
  });
  it("returns the replacement refresh token for atomic persistence", async () => {
    token.refresh_token = "rotated-refresh";
    const result = await provider.refreshCredentials({
      config,
      secrets,
      selection,
      credentials,
      previousGrant: grant(),
    });
    expect(result.credentials).toMatchObject({ refreshToken: "rotated-refresh" });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "private-refresh",
    });
  });
  it("retains rotated credentials if post-refresh grant validation fails", async () => {
    token.refresh_token = "rotated-refresh";
    resources = [];
    const error = await provider
      .refreshCredentials({ config, secrets, selection, credentials, previousGrant: grant() })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(RejectedProviderCredentials);
    expect((error as RejectedProviderCredentials).credentials).toMatchObject({
      refreshToken: "rotated-refresh",
    });
    expect(JSON.stringify(error)).not.toMatch(/private-|rotated-refresh/);
  });
  it("marks invalid grants as authorization loss and retries transient token failures", async () => {
    tokenStatus = 403;
    token = { error: "invalid_grant" };
    await expect(complete()).rejects.toMatchObject({ authorizationLost: true, retryable: false });
    tokenStatus = 503;
    token = { error: "server_error" };
    await expect(complete()).rejects.toMatchObject({ authorizationLost: false, retryable: true });
    tokenText = "temporary outage";
    await expect(complete()).rejects.toMatchObject({ authorizationLost: false, retryable: true });
  });
  it("treats accessible-resources outages as transient grant verification failures", async () => {
    resourceStatus = 503;
    await expect(
      provider.ensureGrantCurrent({ config, selection, credentials, previousGrant: grant() }),
    ).rejects.toMatchObject({ code: "provider_unavailable", status: 502 });
  });
  it("persists rotated refresh credentials when post-refresh resource verification is transient", async () => {
    token.refresh_token = "rotated-refresh";
    resourceStatus = 503;
    const result = await provider.refreshCredentials({
      config,
      secrets,
      selection,
      credentials,
      previousGrant: grant(),
    });
    expect(result).toMatchObject({
      credentials: { refreshToken: "rotated-refresh" },
      grant: { cloudId: site },
    });
  });
  it("rechecks upstream access even without a refresh", async () => {
    resources = [];
    await expect(
      provider.ensureGrantCurrent({ config, selection, credentials, previousGrant: grant() }),
    ).rejects.toThrow();
  });
  it("does not revoke an app-wide grant or claim remote revocation", async () => {
    expect(await provider.disconnectGrant({ config, secrets, credentials })).toMatchObject({
      status: "unsupported",
      remediationUrl: "https://id.atlassian.com/manage-profile/apps",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Atlassian behind a callback relay", () => {
  const redirectUri = "https://relay.example.com/oauth/atlassian/callback";
  const relayed = { ...config, redirectUri, allowedEmailDomains: ["acme.com"] };

  it("sends the relay as redirect and prefixes the state with this host", async () => {
    const relay = await provider.beginAuthorization({
      config: relayed,
      secrets,
      selection,
      callbackUrl,
    });
    const params = new URL(relay.url).searchParams;
    expect(params.get("redirect_uri")).toBe(redirectUri);
    expect(relay.state).toMatch(/^weldall\.example\.com~[\w-]{43}$/);
    expect(params.get("state")).toBe(relay.state);
  });

  it("exchanges the code with the relay redirect and accepts an allowed domain", async () => {
    const result = await complete({ connections: [] }, selection, relayed);
    expect(result.accountName).toBe("Owner");
    const [, init] = fetcher.mock.calls.find(([target]) => String(target).endsWith("/token"))!;
    expect(JSON.parse(String(init!.body)).redirect_uri).toBe(redirectUri);
  });

  it("accepts any granted site without a site allowlist", async () => {
    const { allowedCloudIds: _, ...open } = relayed;
    const unlisted = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    resources = [{ ...resource, id: unlisted }];
    const result = await complete({ connections: [] }, selection, open);
    expect(result.grant).toMatchObject({ cloudId: unlisted });
  });

  it("binds the client secret to the relay fields but not to the sites", () => {
    const base = { ...relayed, allowedEmailDomains: ["acme.com", "acme.org"] };
    const identity = provider.getConfigurationIdentity(base);
    for (const change of [
      { redirectUri: "https://other.example.com/callback" },
      { allowedEmailDomains: ["acme.com"] },
    ])
      expect(provider.getConfigurationIdentity({ ...base, ...change })).not.toBe(identity);
    const { allowedCloudIds: _, ...anySite } = base;
    for (const same of [{ ...base, allowedEmailDomains: ["acme.org", "acme.com"] }, anySite])
      expect(provider.getConfigurationIdentity(same)).toBe(identity);
  });

  it("accepts an account without an email when no domain limit is set", async () => {
    me = { account_id: "account", name: "Owner", email: null };
    expect((await complete()).accountName).toBe("Owner");
  });

  it("rejects an account outside the allowed domains and keeps its tokens for cleanup", async () => {
    for (const email of ["owner@eu.acme.com", undefined, null]) {
      me = { account_id: "account", name: "Owner", email };
      const error: unknown = await complete({ connections: [] }, selection, relayed).catch(
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(RejectedProviderCredentials);
      expect(error).toMatchObject({
        code: "identity_unverified",
        credentials: { refreshToken: "private-refresh" },
      });
    }
  });
});

describe("Atlassian request boundary", () => {
  const resolve = (url: string, policy: unknown = config) =>
    provider.resolveUpstreamUrl({
      config: policy,
      selection,
      grant: grant(),
      requestedUrl: new URL(url),
    });
  it("allows only the selected product gateway and site", () => {
    expect(
      resolve(`https://api.atlassian.com/ex/jira/${site}/rest/api/3/search/jql?jql=project%3DABC`)
        .hostname,
    ).toBe("api.atlassian.com");
  });
  it.each([
    `https://company.atlassian.net/rest/api/3/issue/ABC-1`,
    `https://api.atlassian.com/ex/jira/${otherSite}/rest/api/3/myself`,
    `https://api.atlassian.com/ex/confluence/${site}/wiki/api/v2/pages`,
    `https://api.atlassian.com/ex/jira/${site}/oauth/token`,
    `https://api.atlassian.com/ex/jira/${site}/rest/api/3/%2f..%2fadmin`,
    `https://api.atlassian.com/ex/jira/${site}/rest/api/3//issue`,
    `https://user@api.atlassian.com/ex/jira/${site}/rest/api/3/myself`,
    `https://api.atlassian.com/ex/jira/${site}/rest/api/3/myself#fragment`,
    `https://api.atlassian.com.evil.test/ex/jira/${site}/rest/api/3/myself`,
  ])("rejects %s", (url) => expect(() => resolve(url)).toThrow());
  it("allows Confluence v1/v2 only with matching product consent", () => {
    const confluenceScopes = canonicalScopes([...requiredScopes, "read:confluence-content.all"]);
    const confluenceConfig = {
      ...config,
      products: ["confluence"],
      allowedScopes: ["read:confluence-content.all"],
      defaultScopes: [],
    };
    const confluenceSelection = { ...selection, scopes: confluenceScopes };
    const approved = validateResources({
      config: confluenceConfig,
      selection: confluenceSelection,
      credentials: { ...credentials, grantedScopes: confluenceScopes },
      resources: [{ ...resource, scopes: ["read:confluence-content.all"] }],
    });
    for (const path of ["wiki/api/v2/pages", "wiki/rest/api/content"]) {
      const requestedUrl = new URL(`https://api.atlassian.com/ex/confluence/${site}/${path}`);
      expect(
        provider
          .resolveUpstreamUrl({
            config: confluenceConfig,
            selection: confluenceSelection,
            grant: approved,
            requestedUrl,
          })
          .toString(),
      ).toBe(requestedUrl.toString());
    }
    expect(() =>
      provider.resolveUpstreamUrl({
        config: confluenceConfig,
        selection: confluenceSelection,
        grant: approved,
        requestedUrl: new URL(`https://api.atlassian.com/ex/jira/${site}/rest/api/3/myself`),
      }),
    ).toThrow();
  });
  it("immediately enforces a removed site or scope", () => {
    const url = `https://api.atlassian.com/ex/jira/${site}/rest/api/3/myself`;
    expect(() => resolve(url, { ...config, allowedCloudIds: [otherSite] })).toThrow();
    expect(() =>
      resolve(url, { ...config, allowedScopes: ["write:jira-work"], defaultScopes: [] }),
    ).toThrow();
  });
  it("injects credentials only in the server request and removes identity overrides", () => {
    const url = resolve(`https://api.atlassian.com/ex/jira/${site}/rest/api/3/myself`);
    const init = provider.buildUpstreamRequest({
      upstreamUrl: url,
      credentials,
      request: {
        requestedUrl: url,
        method: "GET",
        headers: new Headers({
          "x-atlassian-force-account-id": "true",
          "x-atlassian-token": "no-check",
          "x-http-method-override": "DELETE",
        }),
      },
      signal: AbortSignal.timeout(1000),
    });
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer private-access");
    expect(headers.has("x-http-method-override")).toBe(false);
    expect(headers.has("x-atlassian-force-account-id")).toBe(false);
    expect(headers.get("x-atlassian-token")).toBe("no-check");
    expect(init.redirect).toBe("error");
  });
});
