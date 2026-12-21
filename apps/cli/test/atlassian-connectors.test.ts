import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateAtlassianConfiguration } from "../src/iac/atlassian.js";
import {
  CONFLUENCE_GRANULAR_SCOPE_IDS,
  JIRA_GRANULAR_SCOPE_IDS,
} from "../src/iac/atlassian-granular-scopes.js";
import { loadWorkspace, newLock, serverManifest } from "../src/iac/manifest.js";
import { isConnectionSummary } from "../src/services/connections.js";
import { encodeConnectionDetailToon } from "../src/connections-toon.js";
// Keep CLI validation aligned with the provider's authoritative scope catalog.
import { JIRA_CLASSIC_SCOPES } from "../../weldall/src/server/connectors/providers/atlassian/jira-scopes.js";
import { scopeCatalog } from "../../weldall/src/server/connectors/providers/atlassian/config.js";

const site = "8594f221-9797-5f78-1fa4-485e198d7cd0";
const provider = {
  clientId: "client",
  grantType: "resource",
  products: ["jira"],
  allowedCloudIds: [site],
  allowedScopes: ["read:jira-work"],
  defaultScopes: ["read:jira-work"],
};
describe("Atlassian connector IaC", () => {
  it.each(JIRA_CLASSIC_SCOPES)("accepts classic scope $id", ({ id }) => {
    expect(() =>
      validateAtlassianConfiguration({ ...provider, allowedScopes: [id], defaultScopes: [id] }),
    ).not.toThrow();
  });
  it("accepts every provider-reviewed granular scope", () => {
    for (const scope of scopeCatalog.filter((scope) => scope.mode === "granular"))
      expect(() =>
        validateAtlassianConfiguration({
          ...provider,
          products: [scope.product],
          allowedScopes: [scope.id],
          defaultScopes: [scope.id],
        }),
      ).not.toThrow();
  });
  it("keeps the standalone CLI scope mirror aligned with the provider catalog", () => {
    expect(JIRA_GRANULAR_SCOPE_IDS).toEqual(
      scopeCatalog
        .filter((scope) => scope.product === "jira" && scope.mode === "granular")
        .map((scope) => scope.id),
    );
    expect(CONFLUENCE_GRANULAR_SCOPE_IDS).toEqual(
      scopeCatalog
        .filter((scope) => scope.product === "confluence" && scope.mode === "granular")
        .map((scope) => scope.id),
    );
  });
  it.each(["read:page:other", "unknown:jira", "read::jira"])(
    "rejects malformed scope %s",
    (scope) => {
      expect(() =>
        validateAtlassianConfiguration({
          ...provider,
          products: ["jira", "confluence"],
          allowedScopes: [scope],
          defaultScopes: [],
        }),
      ).toThrow();
    },
  );
  it("accepts relay fields and rejects invalid ones", () => {
    const relay = {
      ...provider,
      redirectUri: "https://relay.example.com/oauth/atlassian/callback",
      allowedEmailDomains: ["example.com"],
    };
    expect(() => validateAtlassianConfiguration(relay)).not.toThrow();
    const { allowedCloudIds: _, ...anySite } = relay;
    expect(() => validateAtlassianConfiguration(anySite)).not.toThrow();
    for (const invalid of [
      { redirectUri: "http://relay.example.com/oauth/atlassian/callback" },
      { allowedEmailDomains: [] },
      { allowedEmailDomains: ["Example.com"] },
    ])
      expect(() => validateAtlassianConfiguration({ ...relay, ...invalid })).toThrow(
        "Invalid Atlassian provider configuration",
      );
  });
  it("rejects syntactically valid scopes absent from the reviewed provider catalog", () => {
    expect(() =>
      validateAtlassianConfiguration({
        ...provider,
        allowedScopes: ["read:not-a-real:jira"],
        defaultScopes: [],
      }),
    ).toThrow();
  });
  it("keeps manifest schema scopes aligned to the reviewed provider catalog", async () => {
    const schema = JSON.parse(
      await readFile(
        new URL("../../../schemas/weldall-manifest-v1.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const atlassianProviderSchema =
      schema.properties.connectors.additionalProperties.properties.provider.oneOf.find(
        (branch: { properties?: { grantType?: { const?: string } } }) =>
          branch.properties?.grantType?.const === "resource",
      );
    const reviewedScopeIds = scopeCatalog.map((scope) => scope.id);
    const acceptsItem = (property: "allowedScopes" | "defaultScopes", value: unknown) => {
      const allowedValues = atlassianProviderSchema.properties[property].items.enum;
      expect(allowedValues).toEqual(reviewedScopeIds);
      return allowedValues.includes(value);
    };
    expect(acceptsItem("allowedScopes", 123)).toBe(false);
    expect(acceptsItem("defaultScopes", 123)).toBe(false);
    expect(acceptsItem("allowedScopes", "read:jira-work")).toBe(true);
    expect(acceptsItem("allowedScopes", "read:not-a-real:jira")).toBe(false);
  });
  it.each([
    { grantType: "account" },
    { allowedCloudIds: [] },
    { allowedCloudIds: ["https://site.atlassian.net"] },
    { clientSecret: "secret" },
    { allowedScopes: ["offline_access"] },
    { defaultScopes: ["write:jira-work"] },
    { products: ["unknown"] },
  ])("rejects %j", (patch) => {
    expect(() => validateAtlassianConfiguration({ ...provider, ...patch })).toThrow();
  });
  it("loads and canonicalizes Atlassian policy without changing existing wire fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "weldall-atlassian-test-"));
    try {
      await writeFile(
        join(root, "weldall.yml"),
        JSON.stringify({
          apiVersion: "weldall.dev/v1",
          workspace: { name: "test", issuer: "https://weldall.example.com" },
          connectors: {
            jira: {
              key: "company-jira",
              name: "Company Jira",
              type: "atlassian",
              enabled: false,
              envelopeProvider: "LOCAL_ENV",
              requiredScopes: [],
              provider: { ...provider, allowedCloudIds: [site, site] },
            },
          },
        }),
      );
      const loaded = await loadWorkspace(root);
      const result = serverManifest(loaded.manifest, newLock(loaded.manifest));
      expect(result.connectors.jira.provider).toEqual(provider);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("provider-neutral connection details", () => {
  const connection = {
    id: "id",
    ownerId: "owner",
    connectorId: "connector",
    name: "my-jira",
    accountId: "account",
    accountName: "Owner",
    selectedScopes: [],
    grantedScopes: [],
    status: "READY",
    version: 1,
    lastUsedAt: null,
    requestCount: 0,
    revocationError: null,
    createdAt: "now",
    updatedAt: "now",
    connectorKey: "company-jira",
    connectorEnabled: true,
  };
  it("accepts older responses with no details", () =>
    expect(isConnectionSummary(connection)).toBe(true));
  it("validates and renders provider-owned display metadata", () => {
    const details = [{ label: "Site", value: site }];
    expect(isConnectionSummary({ ...connection, details })).toBe(true);
    expect(isConnectionSummary({ ...connection, details: [{ label: "Site", value: {} }] })).toBe(
      false,
    );
    expect(
      encodeConnectionDetailToon({
        connection: { ...connection, details },
        issuer: "https://weldall.example.com",
      }),
    ).toContain(site);
  });
});
