import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MAX_FILE_BYTES, WeldallCli } from "../src/cli.js";
import { ExtensionError } from "../src/errors.js";
import { SessionFiles } from "../src/files.js";
import { ATTACHED_LIST_ENV, attachedFile, callTool } from "../src/tools.js";
import { fixture } from "./fixture.mjs";

const pdf = Buffer.from("%PDF-1.7\n\xff\x00", "latin1");
const input = {
  url: "https://graph.microsoft.com/v1.0/me/drive/items/1/contentStream",
  connection: "work",
  responseMode: "pdf",
};
const cleanups: (() => unknown)[] = [];
const folder = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "goose-files-"));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("session files", () => {
  it.each([
    ["docx", "PK\x03\x04"],
    ["pdf", "%PDF-"],
  ] as const)("saves only a response that starts like a .%s", (type, start) => {
    const directory = folder();
    const files = new SessionFiles();
    expect(() => files.save(Buffer.from(`#!${start}`), type, directory)).toThrow("requested type");
    expect(fs.readdirSync(directory)).toEqual([]);
    const { path: file } = files.save(Buffer.from(start), type, directory);
    expect(path.dirname(file)).toBe(directory);
    expect(path.extname(file)).toBe(`.${type}`);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("puts what it saves on the host's list of attached files, resolved", () => {
    const directory = folder();
    const list = path.join(directory, "attached-files");
    fs.writeFileSync(list, "/elsewhere/attached.docx\n");
    vi.stubEnv(ATTACHED_LIST_ENV, list);
    const { path: file } = new SessionFiles().save(Buffer.from("PK\x03\x04"), "docx", directory);
    const real = fs.realpathSync.native(file);
    expect(fs.readFileSync(list, "utf8")).toBe(`/elsewhere/attached.docx\n${real}\n`);
    expect(attachedFile(file)).toBe(real);
  });

  it("saves without a list, and without listing", () => {
    const directory = folder();
    vi.stubEnv(ATTACHED_LIST_ENV, path.join(directory, "missing", "attached-files"));
    expect(() => new SessionFiles().save(pdf, "pdf", directory)).not.toThrow();
  });

  it("limits what one session saves", () => {
    const directory = folder();
    const files = new SessionFiles(2 * pdf.length);
    files.save(pdf, "pdf", directory);
    files.save(pdf, "pdf", directory);
    expect(() => files.save(pdf, "pdf", directory)).toThrow("100 MB");
    expect(fs.readdirSync(directory)).toHaveLength(2);
  });

  it("removes only its unchanged files at the end", () => {
    const directory = folder();
    const files = new SessionFiles();
    const unchanged = files.save(pdf, "pdf", directory).path;
    const edited = files.save(pdf, "pdf", directory).path;
    fs.utimesSync(edited, 1, 1);
    files.close();
    expect(fs.existsSync(unchanged)).toBe(false);
    expect(fs.existsSync(edited)).toBe(true);
    expect(() => files.save(pdf, "pdf", directory)).toThrow("cancelled");
  });
});

describe("get with a file type", () => {
  it("requests nothing without a folder named by the host", async () => {
    const cli = { run: vi.fn(), runBytes: vi.fn() };
    const result = await callTool(cli, "get", input);
    expect(result.structuredContent).toMatchObject({ error: { code: "file_unavailable" } });
    expect(cli.runBytes).not.toHaveBeenCalled();
  });

  it("retries a file read after a transient failure", async () => {
    const failure = new ExtensionError("cli_failed", {
      exitCode: 1,
      stderr: "failed with HTTP 503",
    });
    const cli = {
      run: vi.fn(),
      runBytes: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(pdf),
    };
    const save = vi.fn().mockReturnValue({ path: "/chat/file.pdf" });
    const result = await callTool(cli, "get", input, undefined, undefined, save);
    expect(result.structuredContent).toEqual({ path: "/chat/file.pdf" });
    expect(save).toHaveBeenCalledExactlyOnceWith(pdf, "pdf");
  });
});

describe.skipIf(process.platform === "win32")("files through the CLI and stdio MCP", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  beforeAll(() => {
    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root });
  });
  const served = async (bytes: Buffer) => {
    const f = await fixture();
    cleanups.push(f.cleanup);
    const file = path.join(f.root, "served");
    fs.writeFileSync(file, bytes);
    return { ...f, env: { ...f.env, FAKE_FILE: file } };
  };

  it.each([
    ["saves", 3 * 1024 * 1024, undefined],
    ["stops", MAX_FILE_BYTES + 1, "output_limit"],
  ])("%s a response of %d bytes", async (_name, size, code) => {
    const f = await served(Buffer.alloc(size));
    const cli = new WeldallCli(f.executable, f.env);
    cleanups.push(() => cli.close());
    const save = vi.fn((bytes: Buffer) => ({ path: String(bytes.length) }));
    const { structuredContent } = await callTool(cli, "get", input, undefined, undefined, save);
    expect(structuredContent).toMatchObject(code ? { error: { code } } : { path: String(size) });
  });

  it("saves the exact bytes in the folder the host names and removes them at the end", async () => {
    const f = await served(pdf);
    const directory = folder();
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(root, "dist/index.js")],
        cwd: f.cwd,
        env: f.env as Record<string, string>,
      }),
    );
    cleanups.push(() => client.close());
    const call = async (folder: unknown) =>
      (
        await client.callTool({
          name: "get",
          arguments: input,
          _meta: { "agent-working-dir": folder },
        })
      ).structuredContent as { path: string };
    for (const unusable of [".", 1])
      expect(await call(unusable)).toMatchObject({ error: { code: "file_unavailable" } });
    const { path: file } = await call(directory);
    expect(path.dirname(file)).toBe(directory);
    expect(fs.readFileSync(file)).toEqual(pdf);
    await client.close();
    await vi.waitFor(() => expect(fs.readdirSync(directory)).toEqual([]), 5000);
  });
});
