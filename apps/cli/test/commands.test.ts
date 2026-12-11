import { createElement } from "react";
import { cli } from "gunshi";
import { Text } from "ink";
import { describe, expect, it, vi } from "vitest";
import {
  ConnectorCard,
  connectionsCommand,
  connectorsCommand,
  findCachedSkills,
  formatSkillWarning,
  mainCommand,
  printPermissions,
  printSkills,
  scopesCommand,
  skillsCommand,
} from "../src/commands.js";
import {
  appendixFrame,
  brandHeading,
  Card,
  helpHeader,
  FieldList,
  Notice,
  TableCard,
  layoutTable,
  printError,
  renderUi,
  SkillsCard,
  terminalDocument,
  terminalText,
} from "../src/output.js";
import { printFriendlyValidation } from "../src/validation.js";

const runConnectionCli = async (args: string[]) =>
  cli(args, mainCommand, {
    name: "weldall",
    version: "0.0.0",
    description: "test",
    strict: true,
    subCommands: { connections: connectionsCommand, connectors: connectorsCommand },
    renderValidationErrors: null,
  });

const renderConnectionHelp = async (args: string[]) => {
  // gunshi prints help itself, through console.log.
  const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await runConnectionCli(args);
    return output.mock.calls.flat().join("\n");
  } finally {
    output.mockRestore();
  }
};

describe("friendly resource output", () => {
  it("shows assigned scopes even when no enabled resource exposes them", () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    printPermissions([], ["weldall:administer"]);
    const text = output.mock.calls.flat().join("\n");

    expect(text).toContain("╭");
    expect(text).toContain("Access");
    expect(text).toContain("Assigned scopes:");
    expect(text).toContain("• weldall:administer");
    expect(text).toContain("No enabled API resource");
    expect(text).not.toContain("No scopes are currently assigned");
    output.mockRestore();
  });

  it("shows only API names without repeating grants or technical registry values", () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    printPermissions([
      {
        key: "expenses",
        name: "Expenses",
        resourceIdentifier: "https://expenses.example/api",
        authorizationServer: "https://expenses.example",
        downstreamClientId: "private-client-shape",
        requestPrefixes: ["https://expenses.example/api"],
        supportedScopes: ["expenses:read"],
        grantedScopes: ["expenses:read"],
      },
    ]);
    const text = output.mock.calls.flat().join("\n");
    const availableApis = text.split("Available APIs:")[1];
    expect(availableApis).toContain("Expenses");
    expect(availableApis).not.toContain("Read data");
    expect(availableApis).not.toContain("expenses:read");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("private-client-shape");
    output.mockRestore();
  });
});

describe("skill registry output", () => {
  const skill = {
    id: "expenses.review",
    title: "Review expenses",
    available: true,
    missingScopes: [],
  };

  it("renders the skill name, ID, and availability in an Ink panel", () => {
    const output = renderUi({ node: createElement(SkillsCard, { skills: [skill] }) });

    expect(output).toContain("╭");
    expect(output).toContain("Skills");
    expect(output).toContain("✓ Review expenses");
    expect(output).toContain("ID: expenses.review");
  });

  it("explains unavailable skills and their missing scopes", () => {
    const output = renderUi({
      node: createElement(SkillsCard, {
        skills: [
          {
            ...skill,
            available: false,
            missingScopes: ["expenses:read", "expenses:write"],
          },
        ],
      }),
    });

    expect(output).toContain("! Review expenses");
    expect(output).toContain("Not available · missing expenses:read, expenses:write");
  });

  it("turns catalog warnings into user-facing sentences", () => {
    expect(
      formatSkillWarning({ source: "expenses", code: "catalog_temporarily_unavailable" }),
    ).toBe("Skills from expenses may be outdated because the catalog could not be refreshed.");
  });
});

describe("CLI brand", () => {
  it("renders the host and signed-in account in a rounded frame", () => {
    vi.stubEnv("NO_COLOR", "1");
    const heading = brandHeading({
      issuer: "https://weldall.example.com",
      identity: { name: "Ada Lovelace", email: "ada@example.com" },
    });
    const lines = heading.split("\n");

    expect(lines[0]).toMatch(/^╭─+╮$/);
    expect(heading).toContain("Weldall");
    expect(heading).toMatch(/Host\s+https:\/\/weldall\.example\.com/);
    expect(heading).toMatch(/Name\s+Ada Lovelace/);
    expect(heading).toMatch(/Email\s+ada@example\.com/);
    expect(new Set(lines.map((line) => line.length))).toHaveLength(1);
    expect(lines.at(-1)).toMatch(/^╰─+╯$/);
    expect(heading).not.toContain("\u001B");
    vi.unstubAllEnvs();
  });

  it("shows when no host or account is configured", () => {
    vi.stubEnv("NO_COLOR", "1");
    const heading = brandHeading({ issuer: null });
    expect(heading).toContain("Host");
    expect(heading).toContain("Not configured");
    expect(heading).toContain("Account");
    expect(heading).toContain("Not signed in");
    vi.unstubAllEnvs();
  });

  it("shows generic MCP capabilities and an MCP command in the cached header", () => {
    const heading = helpHeader({
      issuer: "https://weldall.example.com",
      identity: null,
      appendix: "",
      scopes: [],
      skills: [],
      connectors: [{ key: "work", name: "Work", groups: [], capabilities: ["mcp"] }],
      connections: [{ name: "work", connectorKey: "work", status: "READY", capabilities: ["mcp"] }],
      columns: 120,
    });
    expect(heading).toContain("Work (work) [mcp]");
    expect(heading).toContain("weldall mcp tools work --connection work --json");
    expect(heading).not.toContain("weldall request");
  });
  it("stacks the header and capped scope and skill previews vertically", () => {
    vi.stubEnv("NO_COLOR", "1");
    const heading = helpHeader({
      issuer: "https://weldall.example.com",
      identity: { name: "Ada Lovelace", email: "ada@example.com" },
      appendix: "Use approved skills.",
      scopes: ["one:read", "two:read", "three:read", "four:read", "five:read", "six:read"],
      connectors: [
        { key: "google", name: "Google", groups: ["Gmail", "Calendar"] },
        { key: "slack", name: "Slack", groups: ["Messages"] },
        { key: "github", name: "GitHub", groups: ["Repositories"] },
        { key: "notion", name: "Notion", groups: ["Pages"] },
        { key: "figma", name: "Figma", groups: ["Files"] },
        { key: "sixth", name: "Sixth Connector", groups: ["Hidden"] },
      ],
      connections: [
        { name: "my-google", connectorKey: "google", status: "READY" },
        { name: "old-slack", connectorKey: "slack", status: "RECONNECT_REQUIRED" },
      ],
      skills: [
        { slug: "one", title: "One", available: true },
        { slug: "two", title: "Two", available: true },
        { slug: "three", title: "Three", available: true },
        { slug: "four", title: "Four", available: true },
        { slug: "five", title: "Five", available: true },
        { slug: "six", title: "Six", available: false },
      ],
      columns: 100,
    });
    const lines = heading.split("\n");
    const weldallIndex = lines.findIndex((line) => line.includes("Weldall"));
    const organizationIndex = lines.findIndex((line) => line.includes("Organization instructions"));
    const instructionsIndex = lines.findIndex((line) => line.includes("Use approved skills."));
    const scopesIndex = lines.findIndex((line) => line.includes("Scopes"));
    const connectorsIndex = lines.findIndex((line) => line.includes("Connectors"));
    const skillsIndex = lines.findIndex((line) => line.includes("Skills"));

    expect(organizationIndex).toBeGreaterThan(weldallIndex);
    expect(instructionsIndex).toBeGreaterThan(organizationIndex);
    expect(scopesIndex).toBeGreaterThan(instructionsIndex);
    expect(connectorsIndex).toBeGreaterThan(scopesIndex);
    expect(skillsIndex).toBeGreaterThan(connectorsIndex);
    expect(heading).toContain("• five:read");
    expect(heading).not.toContain("• six:read");
    expect(heading).toContain("… 1 more");
    expect(heading).toContain("Run `weldall scopes` to view the complete list.");
    expect(heading).toContain("Connectors & connections");
    expect(heading).toContain("• Google (google) — Gmail, Calendar");
    expect(heading).toContain("✓ Connected: my-google is ready for Google requests.");
    expect(heading).toContain("! Connected, needs attention: old-slack · RECONNECT_REQUIRED");
    expect(heading).toContain("○ Not connected.");
    expect(heading).not.toContain("Sixth Connector");
    expect(heading).toContain(
      "Run `weldall connectors --agentic` for the complete permission catalog.",
    );
    expect(heading).toContain(
      "Request now: `weldall request --connection my-google <provider-https-url>`.",
    );
    expect(heading).not.toContain("weldall connections connect <key> --name <name>");
    expect(heading).toContain(
      "Provider-specific usage hints and request examples: weldall connections show",
    );
    expect(heading).toContain("<connection-name>.");
    expect(heading).toContain("weldall skills find <keyword>");
    expect(heading).toContain("6 cached skills");
    expect(heading).toContain("Run `weldall skills list` for the complete list.");
    expect(heading).not.toContain("Five (five)");
    vi.unstubAllEnvs();
  });
});

describe("cached skill search", () => {
  const skills = [
    {
      slug: "basics.search",
      title: "Search Seibert Group Basics",
      preview: "Find company facts and operational guidance such as Poolwagen booking.",
      available: true,
      tags: ["search"],
      sourceKey: "basics",
      sourceName: "Seibert Basics",
    },
    {
      slug: "templates.create_draft",
      title: "Create a contract draft",
      preview: "Start a new customer contract.",
      available: true,
      tags: ["contracts"],
      sourceKey: "templates",
      sourceName: "Contract Templates",
    },
  ];

  it("matches natural-language terms found only in the catalog preview", () => {
    expect(findCachedSkills(skills, "poolwagen").map((skill) => skill.slug)).toEqual([
      "basics.search",
    ]);
  });

  it("matches multi-word queries by individual terms and ranks broader overlap first", () => {
    expect(findCachedSkills(skills, "company contract draft").map((skill) => skill.slug)).toEqual([
      "templates.create_draft",
      "basics.search",
    ]);
  });
});

describe("responsive Ink layout", () => {
  it.each([1, 4, 7])("never exceeds a %i-column terminal", (columns) => {
    const output = renderUi({
      node: createElement(Card, { title: "Weldall" }, createElement(Text, null, "Host")),
      columns,
    });

    expect(output.split("\n").every((line) => line.length <= columns)).toBe(true);
  });

  it.each([10, 20])("keeps field panels inside a %i-column terminal", (columns) => {
    const output = renderUi({
      node: createElement(
        Card,
        { title: "Configuration" },
        createElement(FieldList, {
          fields: [
            ["Issuer", "https://weldall.example.com"],
            ["Source", "preferences"],
          ],
        }),
      ),
      columns,
    });

    expect(output.split("\n").every((line) => line.length <= columns)).toBe(true);
    expect(output).toContain("Issuer");
    expect(output).toContain("Source");
  });
});

describe("CLI appendix", () => {
  it("renders organization instructions in a separate prominent frame", () => {
    vi.stubEnv("NO_COLOR", "1");
    const frame = appendixFrame({ value: "Use approved skills.\nAsk before deleting data." });
    const lines = frame.split("\n");

    expect(lines[0]).toMatch(/^╭─+╮$/);
    expect(lines[1]).toContain("Organization instructions");
    expect(lines[3]).toContain("Use approved skills.");
    expect(lines[4]).toContain("Ask before deleting data.");
    expect(new Set(lines.map((line) => line.length))).toHaveLength(1);
    expect(lines.at(-1)).toMatch(/^╰─+╯$/);
    vi.unstubAllEnvs();
  });

  it("wraps lengthy instructions to the terminal width", () => {
    vi.stubEnv("NO_COLOR", "1");
    const frame = appendixFrame({
      value:
        "Use this CLI for all company tasks. Access to external services requires centrally managed tokens and approved skills.",
      columns: 48,
    });
    const lines = frame.split("\n");
    const content = lines.slice(3, -1).map((line) => line.slice(2, -2));

    expect(lines.every((line) => line.length === 48)).toBe(true);
    expect(content.join(" ").replaceAll(/\s+/g, " ").trim()).toBe(
      "Use this CLI for all company tasks. Access to external services requires centrally managed tokens and approved skills.",
    );
    vi.unstubAllEnvs();
  });

  it("omits the frame for an empty appendix", () => {
    expect(appendixFrame({ value: " \n\t " })).toBe("");
  });
});

describe("validation output", () => {
  it("colors stderr when only stderr is interactive", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    const previousNoColor = process.env.NO_COLOR;
    Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
    delete process.env.NO_COLOR;
    vi.stubEnv("TERM", "xterm-256color");

    try {
      const output = renderUi({
        node: createElement(Notice, { kind: "error", message: "Invalid command input" }),
        columns: 40,
        stream: "stderr",
      });
      expect(output).toContain("\u001B[");
    } finally {
      if (descriptor) Object.defineProperty(process.stderr, "isTTY", descriptor);
      else Reflect.deleteProperty(process.stderr, "isTTY");
      if (previousNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previousNoColor;
      vi.unstubAllEnvs();
    }
  });

  it("renders validation failures as Ink errors on stderr", () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    printFriendlyValidation(new AggregateError([new Error("Invalid command input")]));

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.flat().join("\n")).toContain("× Error  Invalid command input");
    stderr.mockRestore();
    stdout.mockRestore();
  });
});

describe("terminal output safety", () => {
  it("neutralizes control characters in server-provided labels", () => {
    expect(terminalText("Expenses\u001B]8;;https://attacker.example\u0007spoofed")).toBe(
      "Expenses�]8;;https://attacker.example�spoofed",
    );
  });

  it("preserves Markdown layout while neutralizing terminal escapes", () => {
    expect(terminalDocument("# Skill\r\n\nRun this\u001B]8;;bad\u0007now\n")).toBe(
      "# Skill\n\nRun this�]8;;bad�now\n",
    );
  });

  it("sanitizes untrusted API errors at the terminal sink", () => {
    const output = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    printError({ message: "failed\u001B]52;c;stolen\u0007", hint: "retry\u001B[2J" });
    expect(output.mock.calls.flat().join("\n")).not.toContain("\u001B");
    expect(output.mock.calls.flat().join("\n")).toContain("╭");
    expect(output.mock.calls.flat().join("\n")).toContain("failed�]52;c;stolen�");
    expect(output.mock.calls.flat().join("\n")).toContain("retry�[2J");
    output.mockRestore();
  });
});

describe("managed connection tables", () => {
  it("aligns columns and keeps the table inside the available width", () => {
    const widths = layoutTable({
      columns: [{ header: "Name" }, { header: "Status" }, { header: "Requests", align: "right" }],
      rows: [["a-very-long-connection-name", "RECONNECT_REQUIRED", "123"]],
      available: 32,
    });

    expect(widths.reduce((sum, width) => sum + width, 0) + 4).toBeLessThanOrEqual(32);
    expect(widths[2]).toBeGreaterThanOrEqual("Requests".length);
  });

  it("renders aligned connection rows in the standard rounded card", () => {
    const output = renderUi({
      node: createElement(TableCard, {
        title: "Connections",
        columns: [
          { header: "Name" },
          { header: "Status" },
          { header: "Requests", align: "right" as const },
        ],
        rows: [
          ["my-google", "READY", "12"],
          ["team-google", "RECONNECT_REQUIRED", "2"],
        ],
      }),
      columns: 60,
    });

    expect(output).toContain("╭");
    expect(output).toContain("Connections");
    expect(output).toMatch(/Name\s+Status\s+Requests/);
    expect(output).toMatch(/my-google\s+READY\s+12/);
  });

  it("renders each connector as a named card with grouped permission details", () => {
    const output = renderUi({
      node: createElement(ConnectorCard, {
        connector: {
          key: "google",
          name: "Google",
          type: "google",
          requiredScopes: [],
          scopes: [
            {
              id: "openid",
              label: "Identify your Google account",
              description: "Verify the connected account.",
              group: "Identity",
              required: true,
            },
            {
              id: "calendar.events",
              label: "Read and edit events",
              description: "Manage calendar events.",
              group: "Calendar",
              required: false,
            },
          ],
          defaultScopes: ["calendar.events"],
        },
        connections: [
          {
            id: "connection-1",
            ownerId: "owner-1",
            connectorId: "connector-1",
            name: "my-google",
            accountId: "account-1",
            accountName: "ada@example.com",
            selectedScopes: ["openid", "calendar.events"],
            grantedScopes: ["openid", "calendar.events"],
            status: "READY",
            version: 1,
            lastUsedAt: null,
            requestCount: 0,
            revocationError: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            connectorKey: "google",
            connectorEnabled: true,
          },
        ],
      }),
      columns: 80,
    });

    expect(output).toContain("Google");
    expect(output).toContain("Key google · Type google");
    expect(output).toContain("Connection status");
    expect(output).toContain("• Connected: my-google · ada@example.com · READY");
    expect(output).toContain("Identity");
    expect(output).toContain("• Identify your Google account (required)");
    expect(output).toContain("Verify the connected account.");
    expect(output).toContain("Calendar");
    expect(output).toContain("• Read and edit events (selected by default)");
    expect(output).toContain("Manage calendar events.");
  });

  it("explicitly identifies connectors without a connection", () => {
    const output = renderUi({
      node: createElement(ConnectorCard, {
        connector: {
          key: "atlassian",
          name: "Atlassian",
          type: "atlassian",
          requiredScopes: [],
          scopes: [],
          defaultScopes: [],
        },
      }),
      columns: 80,
    });

    expect(output).toContain("Connection status");
    expect(output).toContain("• Not connected");
  });

  it("wraps long cells instead of replacing their text with an ellipsis", () => {
    const output = renderUi({
      node: createElement(TableCard, {
        title: "Connectors",
        columns: [{ header: "Request prefix" }],
        rows: [["abcdefghijklmnopqrstuvwxyz"]],
      }),
      columns: 16,
    });

    expect(output).toContain("abcdefghijkl");
    expect(output).toContain("mnopqrstuvwx");
    expect(output).toContain("yz");
    expect(output).not.toContain("…");
  });
});

describe("provider-neutral connection guidance", () => {
  it("describes managed commands without assuming a provider", async () => {
    expect(await renderConnectionHelp(["connections", "--help"])).toContain(
      "Manage owner-only connections and use them for provider API requests",
    );
    expect(await renderConnectionHelp(["connections", "disconnect", "--help"])).toContain(
      "Delete a managed connection after best-effort provider revocation",
    );
    expect(await renderConnectionHelp(["connections", "cancel", "--help"])).toContain(
      "Cancel an attempt and clean up its unused provider grant where supported",
    );
  });
});

describe("connection output flags", () => {
  it("advertises both output modes on the public connection help surfaces", async () => {
    const connectionsHelp = await renderConnectionHelp(["connections", "--help"]);
    const connectionsListHelp = await renderConnectionHelp(["connections", "list", "--help"]);
    const connectorsHelp = await renderConnectionHelp(["connectors", "--help"]);

    expect(connectionsHelp).toContain("--json");
    expect(connectionsHelp).toContain("--agentic");
    expect(connectionsHelp).toContain("weldall connections --agentic");
    expect(connectionsListHelp).toContain("--json");
    expect(connectionsListHelp).toContain("--agentic");
    expect(connectionsListHelp).toContain("weldall connections list --agentic");
    expect(connectorsHelp).toContain("--json");
    expect(connectorsHelp).toContain("--agentic");
    expect(connectorsHelp).toContain("weldall connectors --agentic");
    expect(connectorsHelp).toContain(
      "weldall connections connect <connector-key> --name <connection-name>",
    );
    expect(connectorsHelp).toContain(
      "weldall request --connection <connection-name> <provider-https-url>",
    );
    expect(connectionsHelp).toContain(
      "weldall request --connection <connection-name-or-id> <provider-https-url>",
    );
    await expect(runConnectionCli(["connections", "connectors", "--help"])).rejects.toThrow();
  });

  it("rejects --json with --agentic before reaching the network", async () => {
    const run = (command: { run?: (context: never) => unknown }) =>
      command.run?.({ values: { json: true, agentic: true } } as never);

    await expect(run(connectionsCommand)).rejects.toThrow(
      "--json cannot be combined with --agentic",
    );
    await expect(run(connectorsCommand)).rejects.toThrow(
      "--json cannot be combined with --agentic",
    );
    for (const command of ["list", "connect", "reconnect", "show", "disconnect", "status"] as const)
      await expect(run(connectionsCommand.subCommands?.[command])).rejects.toThrow(
        "--json cannot be combined with --agentic",
      );
  });
});

describe("skills output flags", () => {
  it("rejects --json combined with --agentic instead of silently dropping one", async () => {
    await expect(printSkills({ asJson: true, asAgentic: true })).rejects.toThrow(
      "--json cannot be combined with --agentic",
    );
  });

  it("declares --agentic on both the skills command and its list subcommand", () => {
    expect(skillsCommand.args?.agentic).toBeDefined();
    expect(skillsCommand.subCommands?.list.args?.agentic).toBeDefined();
    expect(skillsCommand.subCommands?.list.examples).toContain("weldall skills list --agentic");
  });

  it("declares --agentic on scopes, skills show, and skills find", () => {
    expect(scopesCommand.args?.agentic).toBeDefined();
    expect(scopesCommand.examples).toContain("weldall scopes --agentic");
    expect(skillsCommand.subCommands?.show.args?.agentic).toBeDefined();
    expect(skillsCommand.subCommands?.show.examples).toContain(
      "weldall skills show expenses.review --agentic",
    );
    expect(skillsCommand.subCommands?.find.args?.agentic).toBeDefined();
    expect(skillsCommand.subCommands?.find.examples).toContain(
      "weldall skills find personio --agentic",
    );
  });

  it("rejects --json with --agentic before any of the three commands reaches the network", async () => {
    const run = (command: { run?: (context: never) => unknown }) =>
      command.run?.({ values: { json: true, agentic: true } } as never);

    await expect(run(scopesCommand)).rejects.toThrow("--json cannot be combined with --agentic");
    await expect(run(skillsCommand.subCommands?.show)).rejects.toThrow(
      "--json cannot be combined with --agentic",
    );
    await expect(run(skillsCommand.subCommands?.find)).rejects.toThrow(
      "--json cannot be combined with --agentic",
    );
  });

  it("passes both output flags from parsed arguments through to printSkills", async () => {
    const run = (command: { run?: (context: never) => unknown }, values: object) =>
      command.run?.({ values } as never);

    await expect(run(skillsCommand, { json: true, agentic: true })).rejects.toThrow(
      "--json cannot be combined with --agentic",
    );
    await expect(
      run(skillsCommand.subCommands?.list, { json: true, agentic: true }),
    ).rejects.toThrow("--json cannot be combined with --agentic");
  });
});
