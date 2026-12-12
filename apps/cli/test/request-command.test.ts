import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, define } from "gunshi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestCommand } from "../src/commands.js";
import { CliError } from "../src/errors.js";
import { successfulResponseStream } from "../src/http.js";
import { resourceRequest } from "../src/services/resources.js";

vi.mock("../src/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config.js")>()),
  resolveWeldallConfig: vi.fn(async () => ({})),
}));
vi.mock("../src/services/resources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/resources.js")>()),
  resourceRequest: vi.fn(),
}));

const URL_ = "https://decks.example/api/decks/d1/ops";
const LABEL = `POST ${URL_}`;

const run = (args: string[]) =>
  cli(["request", ...args], define({ name: "weldall", run: () => undefined }), {
    name: "weldall",
    version: "0.0.0",
    subCommands: { request: requestCommand },
    renderValidationErrors: null,
    renderHeader: () => "",
  });

/** Lets the mocked resource answer with one failed response, through the real error path. */
const failWith = (body: BodyInit | null, init: ResponseInit) =>
  vi.mocked(resourceRequest).mockImplementation(async (_config, input) =>
    successfulResponseStream(new Response(body, init), LABEL, {
      keepErrorBody: input.keepErrorBody,
    }),
  );

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as CliError;
  }
  throw new Error("expected the command to fail");
};

let stdout: string[];
beforeEach(() => {
  stdout = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    (typeof encoding === "function" ? encoding : callback)?.();
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

describe("weldall request failures", () => {
  // A deck conflict carries the slide's current state and the manual changes since the last
  // read; an agent needs all of it to merge, not the first 400 characters on stderr.
  const conflict = {
    error: "Folie „s3“ wurde seit deinem Lesen geändert",
    current: { id: "s3", html: "<section>" + "x".repeat(200 * 1024) + "</section>" },
    changes: [{ slide: "s3" }, { slide: "s4" }, { slide: "s5" }],
  };

  it("prints the complete failed JSON body to stdout and keeps the summary on the error", async () => {
    failWith(JSON.stringify(conflict), {
      status: 409,
      headers: { "content-type": "application/json" },
    });

    const error = await rejection(
      run(["-X", "POST", "--scope", "decks:write", "--json", "{}", URL_]),
    );

    expect(JSON.parse(stdout.join(""))).toEqual(conflict);
    expect(error).toBeInstanceOf(CliError);
    expect(error.httpStatus).toBe(409);
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(`${LABEL} failed with HTTP 409: ${conflict.error}`);
    expect(error.hint).toBe("The complete response body was written to stdout.");
    expect(resourceRequest).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ keepErrorBody: true }),
    );
  });

  it("prints failed text bodies as text", async () => {
    failWith("upstream says no", { status: 502, headers: { "content-type": "text/plain" } });

    const error = await rejection(run(["--scope", "decks:read", URL_]));

    expect(stdout.join("")).toBe("upstream says no\n");
    expect(error.httpStatus).toBe(502);
  });

  it("keeps raw failed bytes with --output - ", async () => {
    const bytes = JSON.stringify(conflict);
    failWith(bytes, { status: 409, headers: { "content-type": "application/json" } });

    const error = await rejection(run(["--scope", "decks:read", "--output", "-", URL_]));

    expect(stdout.join("")).toBe(bytes);
    expect(error.hint).toBe("The complete response body was written to stdout.");
  });

  it("leaves an --output file untouched and prints the failed body to stdout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "weldall-request-"));
    try {
      const destination = join(directory, "deck.json");
      failWith(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      });

      await rejection(run(["--scope", "decks:read", "--output", destination, URL_]));

      await expect(access(destination)).rejects.toThrow();
      expect(JSON.parse(stdout.join(""))).toEqual(conflict);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["empty", null, {}],
    ["binary", new Uint8Array([0, 1, 2]), { "content-type": "application/octet-stream" }],
  ] as const)("prints nothing for %s failed bodies", async (_, body, headers) => {
    failWith(body, { status: 500, headers });

    const error = await rejection(run(["--scope", "decks:read", URL_]));

    expect(stdout).toEqual([]);
    expect(error.message.startsWith(`${LABEL} failed with HTTP 500`)).toBe(true);
    expect(error.httpStatus).toBe(500);
    expect(error.hint).toBeUndefined();
  });
});
