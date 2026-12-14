import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { printErrorLine, printLine } from "../src/stdio.js";

afterEach(() => vi.restoreAllMocks());

const sourceFiles = async (directory: string): Promise<string[]> =>
  (
    await Promise.all(
      (await readdir(directory, { withFileTypes: true })).map((entry) =>
        entry.isDirectory()
          ? sourceFiles(join(directory, entry.name))
          : /\.tsx?$/.test(entry.name)
            ? [join(directory, entry.name)]
            : [],
      ),
    )
  ).flat();

describe("CLI line output", () => {
  it("writes lines through the stdout and stderr streams", () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    printLine("out");
    printLine();
    printErrorLine("err");

    expect(stdout.mock.calls).toEqual([["out\n"], ["\n"]]);
    expect(stderr.mock.calls).toEqual([["err\n"]]);
  });

  // The standalone CLI runs on Bun, whose console methods write the descriptor directly and drop
  // everything a slow pipe reader has not taken past the first 64 KiB once process.stdout exists.
  it("leaves no console output in the CLI source", async () => {
    const root = join(import.meta.dirname, "..", "src");
    const offenders: string[] = [];
    for (const file of await sourceFiles(root)) {
      const lines = (await readFile(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (/\bconsole\.(log|error|warn|info|debug)\s*\(/.test(line))
          offenders.push(`${file.slice(root.length + 1)}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
