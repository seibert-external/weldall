import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ResourceDto } from "../src/server/admin/service";

const mocks = vi.hoisted(() => ({ resource: null as unknown }));

// Every procedure answers the same options; only the resource query carries data.
vi.mock("../src/trpc/react", () => {
  const procedure = (path: string) => ({
    queryOptions: () => ({ queryKey: [path] }),
    mutationOptions: () => ({}),
  });
  return {
    useTRPC: () => ({
      admin: {
        resources: {
          get: procedure("resource"),
          create: procedure("create"),
          update: procedure("update"),
          delete: procedure("delete"),
          refreshSkills: procedure("refreshSkills"),
        },
        scopes: { options: procedure("scopeOptions") },
      },
    }),
  };
});
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: string[] }) => ({
    data: options.queryKey[0] === "resource" ? mocks.resource : [],
  }),
  useMutation: () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../src/app/_components/herocrumbs", () => ({
  HerocrumbsActions: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../src/app/_components/use-operation-toast", () => ({
  useOperationToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

import { ResourceDetail } from "../src/app/admin/resources/resource-detail";

const side = {
  state: "fresh" as const,
  lastSuccessfulRefreshAt: "2026-12-12T07:00:00.000Z",
  lastFailureCategory: null,
  lastFailureAt: null,
  skippedCount: 0,
};

const automationsOnly: ResourceDto = {
  id: "resource-1",
  key: "registry",
  name: "Registry",
  resourceIdentifier: "https://registry.example.com",
  authorizationServer: "https://weldall.example.com",
  downstreamClientId: "registry",
  enabled: true,
  skillDiscoveryEnabled: false,
  agentDiscoveryEnabled: false,
  appDiscoveryEnabled: false,
  automationDiscoveryEnabled: true,
  catalogStatus: {
    state: "fresh",
    skillCount: 0,
    agentCount: 0,
    appCount: 0,
    automationCount: 2,
    lastAttemptAt: "2026-12-12T07:00:00.000Z",
    lastSuccessfulRefreshAt: "2026-12-12T07:00:00.000Z",
    lastFailureCategory: null,
    lastFailureAt: null,
    agents: null,
    apps: null,
    automations: side,
  },
  version: 1,
  scopeIds: [],
  scopeKeys: [],
  requestPrefixes: [],
  createdAt: "2026-12-12T07:00:00.000Z",
  updatedAt: "2026-12-12T07:00:00.000Z",
  management: {
    type: "iac",
    workspaceId: "w1",
    workspaceName: "Platform",
    address: "resources.registry",
  },
};

describe("admin resource detail", () => {
  it("reloads and shows the automation side of a resource that discovers only automations", () => {
    mocks.resource = automationsOnly;
    const html = renderToStaticMarkup(<ResourceDetail resourceId="resource-1" />);
    const reload = /<button[^>]*>(?:(?!<\/button>).)*Reload automations/s.exec(html)?.[0];
    expect(reload).toBeDefined();
    expect(reload).not.toMatch(/disabled/);
    expect(html).toContain("Automation discovery:");
    expect(html).not.toContain("Skill discovery:");
    expect(html).not.toContain("Discovered skills:");
  });
});
