import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describeAppFileProblems, readAppFile } from "../src/publish/app-file.js";
import { APP_FILE_CASES } from "./fixtures/app-file-cases.js";

const read = (text: string) => readAppFile(Buffer.from(text));

describe("weldall-app.yml, under the registry's rules", () => {
  // The same table runs in the registry's test suite against its reader.
  it.each(APP_FILE_CASES)("$name", ({ file, problem, app }) => {
    const result = read(file);
    if (problem === undefined) {
      expect(result, JSON.stringify(result)).toMatchObject({ valid: true });
      if (app) expect(result).toEqual({ valid: true, app });
    } else {
      expect(result.valid).toBe(false);
      if (!result.valid) expect(describeAppFileProblems(result.problems)).toContain(problem);
    }
  });

  it("names every problem per field, unknown fields included, so an agent can fix them", () => {
    const result = read(
      "version: 1\nname: Rooms\ndescription: It shows free meeting rooms\nshare:\n  - sales:member\nurl: http://rooms.example.com",
    );
    expect(result).toEqual({
      valid: false,
      problems: [
        {
          field: "share",
          message:
            'unknown field: who sees the app is the list "scopes" (version 1 knows version, name, description, scopes, url)',
        },
        { field: "url", message: "must use https" },
      ],
    });
    expect(read("version: 1\nname: Rooms")).toEqual({
      valid: false,
      problems: [{ field: "description", message: "is missing" }],
    });
  });

  it("refuses text that is not UTF-8", () => {
    expect(readAppFile(new Uint8Array([0x76, 0x3a, 0xff, 0xfe]))).toEqual({
      valid: false,
      problems: [{ field: "file", message: "the file is not UTF-8 text" }],
    });
  });
});

/**
 * The standalone CLI runs on Bun, the registry on Node: the shared table must give the same
 * answers on both. Runs where `bun` is on PATH (the `cli-native` CI job sets up the pinned Bun
 * before it runs this suite); elsewhere it is skipped.
 */
const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
const bunVersion = bun.status === 0 ? bun.stdout.trim() : null;

describe.skipIf(bunVersion === null)(`the shared cases under Bun ${bunVersion ?? ""}`, () => {
  it("gives exactly the answers Node gives", () => {
    const reader = fileURLToPath(new URL("../src/publish/app-file.ts", import.meta.url));
    const cases = fileURLToPath(new URL("./fixtures/app-file-cases.ts", import.meta.url));
    const script = `
      const { readAppFile } = await import(${JSON.stringify(reader)});
      const { APP_FILE_CASES } = await import(${JSON.stringify(cases)});
      console.log(JSON.stringify(APP_FILE_CASES.map(({ file }) => readAppFile(Buffer.from(file)))));
    `;
    const run = spawnSync("bun", ["--eval", script], { encoding: "utf8", timeout: 60_000 });
    expect(run.status, run.stderr).toBe(0);
    const underBun = JSON.parse(run.stdout) as unknown[];
    expect(underBun).toEqual(APP_FILE_CASES.map(({ file }) => read(file)));
  });
});
