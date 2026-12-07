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
      ownModels: false,
      homeSkills: ["basics.search", "expenses.review"],
      extensions: { developer: false },
      models: {
        provider: "example-provider",
        allowed: [{ name: "example-large", context_limit: 200000, supports_vision: true }],
      },
      modelKey: { url: "https://models.example.com/key", hosts: ["models.example.com"] },
    };
    const draft = draftFromPolicy(policy);
    expect(policyFromDraft("default", draft, null)).toEqual({ policy });
    expect(policyFromDraft("default", draft, policy)).toEqual({ policy });
  });

  it("round-trips the model app url and models", () => {
    const policy = {
      version: 1 as const,
      modelApp: { url: "https://model-app.example.com", models: ["a/x", "b/y"] },
    };
    const draft = draftFromPolicy(policy);
    expect(draft).toMatchObject({
      modelAppUrl: "https://model-app.example.com",
      modelAppModels: "a/x\nb/y",
    });
    expect(policyFromDraft("default", draft, null)).toEqual({ policy });
    expect(policyFromDraft("default", draft, policy)).toEqual({ policy });
    const group = { version: 1 as const, modelApp: { models: ["a/x"] } };
    expect(policyFromDraft("group", draftFromPolicy(group), null)).toEqual({ policy: group });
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
      modelKeyUrl: "http://models.example.com/key",
      modelKeyHosts: "models.example.com",
    };
    expect(policyFromDraft("default", draft, null)).toEqual({
      errors: { extensions: "Enter valid JSON or leave the field empty." },
    });
    expect(policyFromDraft("default", { ...draft, extensions: "" }, null)).toEqual({
      errors: {
        homeSkills: "Duplicate skill slugs.",
        modelKeyUrl: "url: Must be an absolute https URL.",
      },
    });
  });

  it("ignores fields the policy kind cannot carry", () => {
    const draft = { ...draftFromPolicy(null), instructions: "Be brief.", modelKeyUrl: "x" };
    expect(policyFromDraft("default", { ...draft, modelKeyUrl: "" }, null)).toEqual({
      policy: null,
    });
    expect(policyFromDraft("group", draft, null)).toEqual({
      policy: { version: 1, instructions: "Be brief." },
    });
  });

  it("removes own models from the stored policy when the switch is cleared", () => {
    const stored = { version: 1 as const, shell: true, ownModels: false };
    const draft = { ...draftFromPolicy(stored), ownModels: "unset" as const };
    const result = policyFromDraft("group", draft, stored);
    expect(result).toEqual({ policy: { version: 1, shell: true } });
    expect(result).not.toHaveProperty("policy.ownModels");
  });
});
