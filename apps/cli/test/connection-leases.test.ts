import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "gunshi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionsCommand, mainCommand } from "../src/commands.js";

vi.mock("../src/config.js", async (original) => ({
  ...(await original<typeof import("../src/config.js")>()),
  resolveWeldallConfig: vi.fn(async () => ({ issuer: "https://weldall.example.com" })),
}));
vi.mock("@weldall/sdk", async (original) => ({
  ...(await original<object>()),
  createDpopProof: vi.fn().mockResolvedValue("weldall-proof"),
}));
vi.mock("../src/services/auth.js", () => ({
  withAccess: (_config: unknown, operation: (session: unknown) => unknown) =>
    operation({ accessToken: "weldall-token", credentials: {} }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const api = "https://weldall.example.com/api/me";
const lease = {
  id: "lease-id",
  automationId: "finance/offene-rechnungen",
  title: "Offene Rechnungen täglich melden",
  connector: "microsoft-365-automation",
  connection: "work",
  status: "active",
  fileHash: "a".repeat(64),
  expiresAt: "2027-03-12T07:00:00.000Z",
  createdAt: "2026-12-12T07:00:00.000Z",
};
async function run(args: string[], response: unknown, status = 200) {
  const fetcher = vi.fn().mockResolvedValue(Response.json(response, { status }));
  vi.stubGlobal("fetch", fetcher);
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await cli(["connections", ...args], mainCommand, {
    name: "weldall",
    version: "0.0.0",
    strict: true,
    subCommands: { connections: connectionsCommand },
    renderValidationErrors: null,
  });
  const [url, init] = fetcher.mock.calls[0]!;
  return { url: String(url), init, text: output.mock.calls.flat().join("") };
}

describe("connection lease commands", () => {
  it("lease-request sends the input file and prints id and confirmUrl", async () => {
    const input = { connector: "microsoft-365-automation", calls: [] };
    const file = join(await mkdtemp(join(tmpdir(), "lease-")), "lease.json");
    await writeFile(file, JSON.stringify(input));
    const result = {
      id: "lease-id",
      confirmUrl: "https://weldall.example.com/connections/leases/lease-id",
    };
    const { url, init, text } = await run(["lease-request", "--input", file, "--json"], result);
    expect(url).toBe(`${api}/connection-leases`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual(input);
    expect(JSON.parse(text)).toEqual(result);
    const human = await run(["lease-request", "--input", file], result);
    expect(human.text).toContain("lease-id");
    expect(human.text).toContain(result.confirmUrl);
  });

  it("leases prints the list", async () => {
    const { url, init, text } = await run(["leases", "--json"], { leases: [lease] });
    expect(url).toBe(`${api}/connection-leases`);
    expect(init.method).toBe("GET");
    expect(JSON.parse(text)).toEqual([lease]);
    const human = await run(["leases"], { leases: [lease] });
    // The connector beside the id tells the rows of one group apart.
    expect(human.text).toContain(
      "lease-id  ·  microsoft-365-automation  ·  Offene Rechnungen täglich melden  ·  active",
    );
  });

  it("lease-revoke revokes a lease with every connection confirmed together with it", async () => {
    const { url, init, text } = await run(["lease-revoke", "lease-id"], { revoked: true });
    expect(url).toBe(`${api}/connection-leases/lease-id/revoke`);
    expect(init.method).toBe("POST");
    // The message box wraps long lines.
    expect(text.replace(/[│\s]+/g, " ")).toContain(
      "Revoked lease lease-id and every connection confirmed together with it.",
    );
  });

  it("names the code of a refusal in its message", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "lease-")), "lease.json");
    await writeFile(file, "{}");
    await expect(
      run(
        ["lease-request", "--input", file],
        { error: "leases_disabled", error_description: "Refused." },
        403,
      ),
    ).rejects.toThrow(
      "Weldall connection request failed with HTTP 403 (leases_disabled): Refused.",
    );
  });
});
