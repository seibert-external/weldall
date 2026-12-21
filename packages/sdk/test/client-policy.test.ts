import { describe, expect, it } from "vitest";
import {
  clientPolicySchema,
  defaultClientPolicySchema,
  legacyModelKeyFor,
  modelAccessFromModelKey,
  type ModelAccess,
} from "../src/client-policy.js";

const model = { name: "gpt", context_limit: 128_000, supports_vision: true };
const extensions = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`e${index}`, true]));
const slugs = (count: number) => Array.from({ length: count }, (_, index) => `skill.${index}`);
const modelKey = {
  url: "https://vllm.example.com/launcher/v1/weldall/key",
  hosts: ["vllm.example.com"],
};
const keyRoute = {
  endpoint: "https://llm.example.com/v1",
  api: "openai",
  credential: { route: "https://llm.example.com/launcher/v1/weldall/key", scope: "llm-proxy:key" },
};
const withModelAccess = (value: Record<string, unknown>) => ({
  version: 1,
  modelAccess: { ...keyRoute, ...value },
});
const withModelKey = (value: Record<string, unknown>) => ({
  version: 1,
  modelKey: { ...modelKey, ...value },
});

// Each case sits on a boundary of one field: [valid as a group policy, valid as the default].
const cases: Record<string, [unknown, boolean, boolean]> = {
  minimal: [{ version: 1 }, true, true],
  full: [
    {
      version: 1,
      approvalMode: "smart_approve",
      extensions: { developer: true, memory: false },
      shell: false,
      sandbox: true,
      models: { provider: "openai", allowed: [model] },
      instructions: "Be careful.",
    },
    true,
    false,
  ],
  "chat approval mode": [{ version: 1, approvalMode: "chat" }, true, true],
  "unknown approval mode": [{ version: 1, approvalMode: "yolo" }, false, false],
  "version 2": [{ version: 2 }, false, false],
  "missing version": [{ approvalMode: "auto" }, false, false],
  "unknown field": [{ version: 1, theme: "dark" }, false, false],
  "100 extensions": [{ version: 1, extensions: extensions(100) }, true, true],
  "101 extensions": [{ version: 1, extensions: extensions(101) }, false, false],
  "empty extension key": [{ version: 1, extensions: { "": true } }, false, false],
  "long extension key": [{ version: 1, extensions: { ["x".repeat(101)]: true } }, false, false],
  "non-boolean extension": [{ version: 1, extensions: { developer: "yes" } }, false, false],
  "non-boolean shell": [{ version: 1, shell: "no" }, false, false],
  "non-boolean sandbox": [{ version: 1, sandbox: "yes" }, false, false],
  "non-boolean replySuggestions": [{ version: 1, replySuggestions: "yes" }, false, false],
  "no allowed models": [{ version: 1, models: { provider: "openai", allowed: [] } }, false, false],
  "201 allowed models": [
    {
      version: 1,
      models: { provider: "openai", allowed: Array.from({ length: 201 }, () => model) },
    },
    false,
    false,
  ],
  "empty provider": [{ version: 1, models: { provider: "", allowed: [model] } }, false, false],
  "unknown models field": [
    { version: 1, models: { provider: "openai", allowed: [model], default: "gpt" } },
    false,
    false,
  ],
  "unknown model field": [
    { version: 1, models: { provider: "openai", allowed: [{ ...model, price: 1 }] } },
    false,
    false,
  ],
  "fractional context limit": [
    { version: 1, models: { provider: "openai", allowed: [{ ...model, context_limit: 1.5 }] } },
    false,
    false,
  ],
  "zero context limit": [
    { version: 1, models: { provider: "openai", allowed: [{ ...model, context_limit: 0 }] } },
    false,
    false,
  ],
  "100k instructions": [{ version: 1, instructions: "x".repeat(100_000) }, true, false],
  "instructions over 100k": [{ version: 1, instructions: "x".repeat(100_001) }, false, false],
  "no home skills": [{ version: 1, homeSkills: [] }, true, true],
  "50 home skills": [{ version: 1, homeSkills: slugs(50) }, true, true],
  "51 home skills": [{ version: 1, homeSkills: slugs(51) }, false, false],
  "duplicate home skills": [{ version: 1, homeSkills: ["a.b", "c.d", "a.b"] }, false, false],
  "empty home skill": [{ version: 1, homeSkills: [""] }, false, false],
  "200-character home skill": [{ version: 1, homeSkills: ["x".repeat(200)] }, true, true],
  "201-character home skill": [{ version: 1, homeSkills: ["x".repeat(201)] }, false, false],
  "model key": [{ version: 1, modelKey }, false, true],
  "model key URL host in another case": [
    withModelKey({ url: "https://VLLM.Example.com/key" }),
    false,
    true,
  ],
  "model key with 20 hosts": [
    withModelKey({ hosts: ["vllm.example.com", ...slugs(19).map((slug) => `${slug}.example`)] }),
    false,
    true,
  ],
  "model key with 21 hosts": [
    withModelKey({ hosts: ["vllm.example.com", ...slugs(20).map((slug) => `${slug}.example`)] }),
    false,
    false,
  ],
  "model key over http": [withModelKey({ url: "http://vllm.example.com/key" }), false, false],
  "relative model key URL": [withModelKey({ url: "/launcher/v1/weldall/key" }), false, false],
  "model key URL host not listed": [
    withModelKey({ url: "https://other.example.com/key" }),
    false,
    false,
  ],
  "upper-case model key host": [
    withModelKey({ url: "https://vllm.example.com/key", hosts: ["VLLM.example.com"] }),
    false,
    false,
  ],
  "empty model key host": [withModelKey({ hosts: ["vllm.example.com", ""] }), false, false],
  "no model key hosts": [withModelKey({ hosts: [] }), false, false],
  "model key host with scheme": [
    withModelKey({ hosts: ["vllm.example.com", "https://vllm.example.com"] }),
    false,
    false,
  ],
  "model key host with port": [
    withModelKey({ hosts: ["vllm.example.com", "vllm.example.com:443"] }),
    false,
    false,
  ],
  "model key host with path": [
    withModelKey({ hosts: ["vllm.example.com", "vllm.example.com/key"] }),
    false,
    false,
  ],
  "unknown model key field": [withModelKey({ header: "x-key" }), false, false],
  "model app": [{ version: 1, modelAccess: { app: "https://models.example.com" } }, false, true],
  "model app with a path": [
    { version: 1, modelAccess: { app: "https://models.example.com/api" } },
    false,
    false,
  ],
  "model app with an endpoint": [
    { version: 1, modelAccess: { ...keyRoute, app: "https://models.example.com" } },
    false,
    false,
  ],
  "key route": [{ version: 1, modelAccess: keyRoute }, false, true],
  "key route on another host with a header": [
    withModelAccess({
      endpoint: "https://example.openai.azure.com/openai/v1",
      header: "api-key",
      credential: { route: "https://keys.example.com/weldall/key", scope: "azure:key" },
    }),
    false,
    true,
  ],
  "anthropic with user keys": [
    withModelAccess({ api: "anthropic", header: "x-api-key", credential: "user" }),
    false,
    true,
  ],
  "unknown api": [withModelAccess({ api: "vertex" }), false, false],
  "endpoint over http": [withModelAccess({ endpoint: "http://llm.example.com/v1" }), false, false],
  "endpoint with user info": [
    withModelAccess({ endpoint: "https://user:secret@llm.example.com/v1" }),
    false,
    false,
  ],
  "endpoint with a query": [
    withModelAccess({ endpoint: "https://llm.example.com/v1?key=secret" }),
    false,
    false,
  ],
  "percent-encoded route": [
    withModelAccess({ credential: { route: "https://llm.example.com/%6Bey", scope: "llm:key" } }),
    false,
    false,
  ],
  "route without a scope": [
    withModelAccess({ credential: { route: "https://llm.example.com/key" } }),
    false,
    false,
  ],
  "malformed scope": [
    withModelAccess({ credential: { route: "https://llm.example.com/key", scope: "Key" } }),
    false,
    false,
  ],
  "a key in the policy": [withModelAccess({ credential: { key: "sk-secret" } }), false, false],
  "unknown model access field": [withModelAccess({ apiKey: "sk-secret" }), false, false],
  "header with a space": [withModelAccess({ header: "api key" }), false, false],
  "model access and model key": [{ version: 1, modelAccess: keyRoute, modelKey }, false, false],
  "endpoint with its provider and models": [
    withModelAccess({ provider: "org", models: [model] }),
    false,
    true,
  ],
  "endpoint provider without models": [withModelAccess({ provider: "org" }), false, false],
  "endpoint models without a provider": [withModelAccess({ models: [model] }), false, false],
  "endpoint with an empty model list": [
    withModelAccess({ provider: "org", models: [] }),
    false,
    false,
  ],
  "endpoint model without its limit": [
    withModelAccess({ provider: "org", models: [{ name: "gpt", supports_vision: true }] }),
    false,
    false,
  ],
  "endpoint provider restricted by models of the same provider": [
    {
      ...withModelAccess({ provider: "org", models: [model] }),
      models: { provider: "org", allowed: [model] },
    },
    false,
    true,
  ],
  "endpoint models beyond what models allows": [
    {
      ...withModelAccess({ provider: "org", models: [model, { ...model, name: "other" }] }),
      models: { provider: "org", allowed: [model] },
    },
    false,
    false,
  ],
  "endpoint provider restricted by models of another provider": [
    {
      ...withModelAccess({ provider: "org", models: [model] }),
      models: { provider: "other", allowed: [model] },
    },
    false,
    false,
  ],
};

describe("client policy schemas", () => {
  for (const [name, [value, group, fallback]] of Object.entries(cases))
    it(name, () => {
      expect(clientPolicySchema.safeParse(value).success).toBe(group);
      expect(defaultClientPolicySchema.safeParse(value).success).toBe(fallback);
    });
});

describe("model access", () => {
  it("names the fields of the form meant", () => {
    const result = defaultClientPolicySchema.safeParse(withModelAccess({ api: "vertex" }));
    expect(result.error?.issues.map(({ path }) => path)).toEqual([["modelAccess", "api"]]);
  });

  const legacy = keyRoute as ModelAccess;
  it("derives the old clients' model key with the endpoint's provider and models too", () => {
    expect(
      legacyModelKeyFor({ ...legacy, provider: "org", models: [model] } as ModelAccess),
    ).toEqual(legacyModelKeyFor(legacy));
  });

  it("derives the old clients' model key from the launcher route", () => {
    expect(legacyModelKeyFor(legacy)).toEqual({
      url: "https://llm.example.com/launcher/v1/weldall/key",
      hosts: ["llm.example.com"],
    });
    expect(
      legacyModelKeyFor({ ...legacy, endpoint: "https://LLM.example.com/v1/" } as ModelAccess),
    ).toBeDefined();
  });

  for (const [name, change] of Object.entries<Record<string, unknown>>({
    "another endpoint host": { endpoint: "https://other.example.com/v1" },
    "another endpoint path": { endpoint: "https://llm.example.com/openai/v1" },
    "the anthropic api": { api: "anthropic" },
    "a header": { header: "api-key" },
    "user keys": { credential: "user" },
    "another scope": {
      credential: { route: "https://llm.example.com/launcher/v1/weldall/key", scope: "llm:key" },
    },
    "another route path": {
      credential: { route: "https://llm.example.com/launcher/v1/weldallx", scope: "llm-proxy:key" },
    },
  }))
    it(`derives no model key with ${name}`, () => {
      expect(legacyModelKeyFor({ ...legacy, ...change } as ModelAccess)).toBeUndefined();
    });

  it("derives no model key for a model app", () => {
    expect(legacyModelKeyFor({ app: "https://models.example.com" })).toBeUndefined();
  });

  it("reads a stored model key as the model access it stands for", () => {
    const access = modelAccessFromModelKey(modelKey);
    expect(access).toEqual({
      endpoint: "https://vllm.example.com/v1",
      api: "openai",
      credential: { route: modelKey.url, scope: "llm-proxy:key" },
    });
    expect(legacyModelKeyFor(access!)).toEqual(modelKey);
    expect(
      modelAccessFromModelKey({ ...modelKey, url: "https://vllm.example.com/key?user=x" }),
    ).toBeUndefined();
  });
});
