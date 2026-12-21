import { describe, expect, it } from "vitest";
import { draftFromPolicy, policyFromDraft } from "../src/app/_components/client-policy-draft";

describe("client policy draft", () => {
  it("builds a group policy from the form and leaves unset fields out", () => {
    const draft = { ...draftFromPolicy(null), sandbox: "on" as const };
    expect(policyFromDraft("group", draft, null)).toEqual({
      policy: { version: 1, sandbox: true },
    });
  });

  it("round-trips every field of a stored policy", () => {
    const policy = {
      version: 1 as const,
      approvalMode: "smart_approve" as const,
      shell: false,
      sandbox: true,
      replySuggestions: true,
      homeSkills: ["basics.search", "expenses.review"],
      extensions: { developer: false },
      models: {
        provider: "example-provider",
        allowed: [{ name: "example-large", context_limit: 200000, supports_vision: true }],
      },
      modelAccess: {
        endpoint: "https://example.openai.azure.com/openai/v1",
        api: "openai" as const,
        header: "api-key",
        credential: "user" as const,
      },
    };
    const draft = draftFromPolicy(policy);
    expect(policyFromDraft("default", draft, null)).toEqual({ policy });
    expect(policyFromDraft("default", draft, policy)).toEqual({ policy });
  });

  it("shows a stored model key as model access and replaces it only when edited", () => {
    const route = "https://models.example.com/launcher/v1/weldall/key";
    const stored = {
      version: 1 as const,
      modelKey: { url: route, hosts: ["models.example.com"] },
    };
    const draft = draftFromPolicy(stored);
    const access = {
      endpoint: "https://models.example.com/v1",
      api: "openai",
      credential: { route, scope: "llm-proxy:key" },
    };
    expect(JSON.parse(draft.modelAccess)).toEqual(access);
    expect(policyFromDraft("default", { ...draft, shell: "off" }, stored)).toEqual({
      policy: { ...stored, shell: false },
    });
    const edited = { ...access, credential: { route, scope: "models:key" } };
    expect(
      policyFromDraft("default", { ...draft, modelAccess: JSON.stringify(edited) }, stored),
    ).toEqual({ policy: { version: 1, modelAccess: edited } });
    expect(policyFromDraft("default", { ...draft, modelAccess: "" }, stored)).toEqual({
      policy: null,
    });
  });

  it("clears the policy when no field is set", () => {
    const stored = { version: 1 as const, shell: true };
    const draft = { ...draftFromPolicy(stored), shell: "unset" as const };
    expect(policyFromDraft("group", draft, stored)).toEqual({ policy: null });
  });

  it("keeps an untouched empty home-skills list while another field changes", () => {
    const stored = { version: 1 as const, homeSkills: [] };
    const draft = { ...draftFromPolicy(stored), sandbox: "on" as const };
    expect(policyFromDraft("default", draft, stored)).toEqual({
      policy: { version: 1, homeSkills: [], sandbox: true },
    });
  });

  it("puts errors on the field that caused them", () => {
    const draft = {
      ...draftFromPolicy(null),
      extensions: "{not json",
      homeSkills: "a\na",
      modelAccess: '{"app": "http://models.example.com"}',
    };
    expect(policyFromDraft("default", draft, null)).toEqual({
      errors: { extensions: "Enter valid JSON or leave the field empty." },
    });
    expect(policyFromDraft("default", { ...draft, extensions: "" }, null)).toEqual({
      errors: {
        homeSkills: "Duplicate skill slugs.",
        modelAccess: "app: Must be an https origin without a path.",
      },
    });
  });

  it("ignores fields the policy kind cannot carry", () => {
    const draft = { ...draftFromPolicy(null), instructions: "Be brief.", modelAccess: "x" };
    expect(policyFromDraft("default", { ...draft, modelAccess: "" }, null)).toEqual({
      policy: null,
    });
    expect(policyFromDraft("group", draft, null)).toEqual({
      policy: { version: 1, instructions: "Be brief." },
    });
  });
});
