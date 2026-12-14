import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadWorkspace } from "../src/iac/manifest.js";

const head =
  "apiVersion: weldall.dev/v1\nworkspace:\n  name: test\n  issuer: https://weldall.example.com\n";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "weldall-yaml-anchors-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("YAML aliases and tags", () => {
  it.each([
    ["an anchor and alias", "cli: &c\n  logoUrl: ''\nother: *c\n"],
    ["a custom tag", "cli: !custom\n  logoUrl: ''\n"],
  ])("rejects %s", async (_name, body) => {
    await writeFile(join(root, "weldall.yml"), head + body);
    await expect(loadWorkspace(root)).rejects.toThrow(
      "YAML anchors, aliases and tags are forbidden",
    );
  });
  it("accepts &, * and ! inside strings", async () => {
    await writeFile(
      join(root, "weldall.yml"),
      head +
        "cli:\n  logoUrl: 'https://example.com/a?x=1&endDateTime=2&*bold*&!note'\n" +
        "skills:\n  demo:\n    slug: demo\n    title: Demo\n    visibility: DEFAULT\n    requiredScopes: []\n    content: |\n      **bold** https://x/?a=1&endDateTime=2 !note\n",
    );
    await expect(loadWorkspace(root)).resolves.toBeDefined();
  });
});
