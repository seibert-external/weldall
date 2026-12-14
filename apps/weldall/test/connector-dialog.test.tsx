import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConnectorDialog } from "../src/app/admin/connectors/provider-dialog";
import { GoogleConnectorDialog } from "../src/app/admin/connectors/configuration-page";
import { AtlassianConnectorDialog } from "../src/app/admin/connectors/providers/atlassian-dialog";
import { AtlassianMcpConnectorDialog } from "../src/app/admin/connectors/providers/atlassian-mcp-dialog";
import { MicrosoftConnectorDialog } from "../src/app/admin/connectors/providers/microsoft-dialog";
import { McpServerConnectorDialog } from "../src/app/admin/connectors/providers/mcp-dialog";

// Render dialog content without a portal; this is an SSR unit test, not a browser test.
vi.mock("@astryxdesign/core/Dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
}));
vi.mock("@astryxdesign/core/MultiSelector", () => ({
  MultiSelector: ({
    label,
    hasSearch,
    searchPlaceholder,
  }: {
    label: string;
    hasSearch?: boolean;
    searchPlaceholder?: string;
  }) => (
    <div
      data-selector={label}
      data-searchable={hasSearch ? "true" : "false"}
      data-search-placeholder={searchPlaceholder}
    />
  ),
}));
vi.mock("../src/app/_components/use-operation-toast", () => ({
  useOperationToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/trpc/react", () => ({
  useTRPC: () => ({ admin: { managed: { saveConnector: { mutationOptions: () => ({}) } } } }),
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ isPending: false, error: null, mutateAsync: vi.fn() }),
}));
const props = {
  connector: null,
  scopeOptions: [],
  onClose: vi.fn(),
  onDelete: vi.fn(),
  onSaved: vi.fn(),
};

describe("connector dialog presentation", () => {
  it("includes local brand marks with the provider selection buttons", () => {
    const html = renderToStaticMarkup(<ConnectorDialog {...props} googleDialog={() => null} />);
    expect(html).toContain("Google Workspace");
    expect(html).toContain("Atlassian Cloud");
    expect(html).toContain("Atlassian MCP");
    expect(html).toContain("Microsoft 365");
    expect(html).toContain('fill="#4285F4"');
    expect(html).toContain('fill="#0052CC"');
    expect(html).toContain('fill="#F25022"');
    expect(html).toContain("Other MCP server");
    expect(html.match(/<svg/g)).toHaveLength(5);
  });
  it("configures any MCP server with URL, scopes and an optional OAuth client", () => {
    const html = renderToStaticMarkup(<McpServerConnectorDialog {...props} />);
    expect(html).toContain("Add MCP server connector");
    for (const label of [
      "Server URL",
      "OAuth scopes",
      "OAuth client ID",
      "Authorization server",
      "Client secret",
    ])
      expect(html).toContain(label);
    expect(html).toContain("the redirect URI shown here once the connector key is entered");
    expect(html).not.toContain("/api/connectors/mcp/callback");
    const password = html.match(/<input[^>]*type="password"[^>]*>/)?.[0];
    expect(password).toBeDefined();
    expect(password).not.toContain("required");
  });
  it("shows the redirect URI of an MCP server connector with its key", () => {
    const html = renderToStaticMarkup(
      <McpServerConnectorDialog
        {...props}
        connector={{
          id: "id",
          version: 1,
          config: {
            key: "my-mcp-server",
            name: "My MCP server",
            type: "mcp",
            enabled: true,
            envelopeProvider: "LOCAL_ENV",
            requiredScopes: [],
            provider: { url: "https://mcp.example.com/mcp", scopes: [] },
          },
          capabilities: ["mcp"],
          staticProvisioning: false,
          managed: false,
          secretConfigured: false,
        }}
      />,
    );
    expect(html).toContain(
      "the redirect URI https://&lt;weldall&gt;/api/connectors/mcp/callback/my-mcp-server<",
    );
  });
  it("configures MCP without an endpoint, client ID or client secret", () => {
    const html = renderToStaticMarkup(<AtlassianMcpConnectorDialog {...props} />);
    expect(html).toContain("Add Atlassian MCP connector");
    expect(html).toContain('data-selector="Allowed permissions"');
    expect(html).toContain('data-selector="Required Weldall scopes"');
    expect(html).toContain("Connector key");
    expect(html).toContain("Envelope provider");
    expect(html).not.toContain("OAuth client ID");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("Endpoint URL");
  });
  it.each([GoogleConnectorDialog, AtlassianConnectorDialog, MicrosoftConnectorDialog])(
    "allows disabled OAuth drafts without a client secret",
    (Component) => {
      const html = renderToStaticMarkup(<Component {...props} />);
      const password = html.match(/<input[^>]*type="password"[^>]*>/)?.[0];
      expect(password).toBeDefined();
      expect(password).not.toContain("required");
      expect(html).toContain("Optional for disabled drafts");
    },
  );
  it("asks for the Microsoft tenant, application and permissions", () => {
    const html = renderToStaticMarkup(<MicrosoftConnectorDialog {...props} />);
    expect(html).toContain("Add Microsoft connector");
    expect(html).toContain("Directory (tenant) ID");
    expect(html).toContain("Application (client) ID");
    for (const label of ["Allowed permissions", "Required Weldall scopes"])
      expect(html).toContain(`data-selector="${label}"`);
    expect(html).not.toContain("Selected by default");
  });
  it("uses the standard labeled textarea without presets or the setup paragraph", () => {
    const html = renderToStaticMarkup(<AtlassianConnectorDialog {...props} />);
    expect(html).toContain("Allowed site cloud IDs");
    expect(html).toContain("Enter one cloud ID per line.");
    expect(html).toContain("<textarea");
    expect(html).toContain('rows="4"');
    expect(html).not.toContain("Cloud preset");
    expect(html).not.toContain("Create a resource-level OAuth");
    expect(html).not.toContain("Register the callback URL");
    expect(html).not.toContain("rounded border p-2");
    expect(html.match(/data-searchable="true"/g)).toHaveLength(2);
    expect(html).toContain('data-selector="Allowed permissions"');
    expect(html).toContain('data-selector="Selected by default"');
    expect(html).toContain('data-search-placeholder="Search permissions..."');
    expect(html).toContain('type="button"');
    expect(html).toContain("Select all");
  });
});
