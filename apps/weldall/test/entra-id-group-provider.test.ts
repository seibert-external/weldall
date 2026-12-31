import { afterEach, describe, expect, it, vi } from "vitest";
import { EntraIdAdapter } from "../src/server/group-providers/entra-id.js";
import { GroupProviderRequestError } from "../src/server/group-providers/management-api-v1.js";

const tenantId = "00000000-0000-4000-8000-000000000001";
const clientId = "00000000-0000-4000-8000-000000000002";
const alice = "00000000-0000-4000-8000-00000000a11c";
const finance = "00000000-0000-4000-8000-0000000f1a4e";
const nested = "00000000-0000-4000-8000-00000000e57e";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; odata.metadata=minimal" },
  });
}

/** A fake Graph tenant; each test gets its own client secret so the token cache never leaks. */
function fakeGraph(routes: (url: URL, init: RequestInit) => Response | undefined) {
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === "https://login.microsoftonline.com") {
      return json({ access_token: "graph-token", expires_in: 3599, token_type: "Bearer" });
    }
    return routes(url, init ?? {}) ?? json({ error: "not found" }, 404);
  });
  const adapter = new EntraIdAdapter(
    { tenantId, clientId, clientSecret: `secret-${Math.random()}` },
    request,
  );
  return { adapter, request };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("entra-id group provider adapter", () => {
  it("authenticates with client credentials once and reuses the Graph token", async () => {
    const { adapter, request } = fakeGraph((url, init) => {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer graph-token");
      if (url.pathname === "/v1.0/groups") return json({ value: [], "@odata.count": 42 });
      return undefined;
    });

    await expect(adapter.testConnection()).resolves.toEqual({ groupCount: 42 });
    await adapter.testConnection();

    const tokenCalls = request.mock.calls.filter(([url]) => String(url).includes("login."));
    expect(tokenCalls).toHaveLength(1);
    expect(String(tokenCalls[0]![0])).toBe(
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    );
    const body = new URLSearchParams(String(tokenCalls[0]![1]!.body));
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("client_id")).toBe(clientId);
    expect(body.get("scope")).toBe("https://graph.microsoft.com/.default");
  });

  it("finds a member by mail and returns transitive groups across pages", async () => {
    const { adapter } = fakeGraph((url, init) => {
      if (url.pathname === "/v1.0/users") {
        expect(url.searchParams.get("$filter")).toBe("mail eq 'o''brien@example.com'");
        return json({
          value: [
            { id: alice, mail: "O'Brien@Example.com", accountEnabled: true, userType: "Member" },
          ],
        });
      }
      if (url.pathname === `/v1.0/users/${alice}`) {
        return json({
          id: alice,
          mail: "o'brien@example.com",
          accountEnabled: true,
          userType: "Member",
        });
      }
      if (url.pathname.endsWith("/transitiveMemberOf/microsoft.graph.group")) {
        // Membership must not come from the lagging advanced-query index.
        expect(new Headers(init.headers).get("consistencylevel")).toBeNull();
        return url.searchParams.has("$skiptoken")
          ? json({ value: [{ id: nested }] })
          : json({
              value: [{ id: finance }, { id: finance }],
              "@odata.nextLink": `https://graph.microsoft.com/v1.0/users/${alice}/transitiveMemberOf/microsoft.graph.group?$skiptoken=next`,
            });
      }
      return undefined;
    });

    const summary = await adapter.findUserByEmail(" O'Brien@Example.com ");
    expect(summary).toEqual({ id: alice, email: "o'brien@example.com", active: true });
    await expect(adapter.getUser(alice)).resolves.toEqual({
      id: alice,
      email: "o'brien@example.com",
      active: true,
      groupIds: [finance, nested],
    });
  });

  it("treats guests and disabled accounts as inactive and rejects ambiguous mail", async () => {
    const users = {
      guest: [{ id: alice, mail: "guest@example.com", accountEnabled: true, userType: "Guest" }],
      disabled: [
        { id: alice, mail: "disabled@example.com", accountEnabled: false, userType: "Member" },
      ],
      invited: [
        {
          id: alice,
          mail: "invited@example.com",
          accountEnabled: true,
          userType: "Member",
          creationType: "Invitation",
        },
      ],
      // Entra ID leaves the type of old accounts empty.
      untyped: [{ id: alice, mail: "untyped@example.com", accountEnabled: true, userType: null }],
      old: [{ id: alice, mail: "old@example.com", accountEnabled: false, userType: null }],
      twice: [
        { id: alice, mail: "twice@example.com", accountEnabled: true, userType: "Member" },
        { id: finance, mail: "twice@example.com", accountEnabled: true, userType: "Member" },
      ],
      none: [],
    };
    const { adapter } = fakeGraph((url) => {
      const local = url.searchParams.get("$filter")!.match(/'(.*)@/)![1] as keyof typeof users;
      return json({ value: users[local] });
    });

    expect(await adapter.findUserByEmail("guest@example.com")).toMatchObject({
      active: false,
      external: true,
    });
    const disabled = await adapter.findUserByEmail("disabled@example.com");
    expect(disabled?.active).toBe(false);
    expect(disabled).not.toHaveProperty("external");
    expect(await adapter.findUserByEmail("invited@example.com")).toMatchObject({
      active: false,
      external: true,
    });
    // Nobody disabled it, but it does not count as a member either.
    expect(await adapter.findUserByEmail("untyped@example.com")).toMatchObject({
      active: false,
      external: true,
    });
    const old = await adapter.findUserByEmail("old@example.com");
    expect(old?.active).toBe(false);
    expect(old).not.toHaveProperty("external");
    await expect(adapter.findUserByEmail("none@example.com")).resolves.toBeNull();
    await expect(adapter.findUserByEmail("twice@example.com")).rejects.toMatchObject({
      category: "ambiguous_user",
    });
  });

  it("looks up assigned groups in chunks and ignores IDs that cannot exist in Entra", async () => {
    const ids = Array.from(
      { length: 20 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    const filters: string[] = [];
    const { adapter } = fakeGraph((url) => {
      const filter = url.searchParams.get("$filter")!;
      filters.push(filter);
      const requested = [...filter.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
      return json({
        value: requested.map((id) => ({
          id,
          displayName: `Group ${id.slice(-2)}`,
          description: null,
        })),
      });
    });

    const groups = await adapter.getGroups([...ids, ids[1]!.toUpperCase(), "sec-weldall-access"]);

    expect(filters).toHaveLength(2);
    expect(groups.map((group) => group.id)).toEqual(ids);
    expect(groups[0]).toEqual({ id: ids[0], name: "Group 00" });
  });

  it("searches groups by display name with advanced query headers", async () => {
    const { adapter } = fakeGraph((url, init) => {
      expect(url.searchParams.get("$search")).toBe('"displayName:Fin ance"');
      expect(url.searchParams.get("$top")).toBe("5");
      expect(new Headers(init.headers).get("consistencylevel")).toBe("eventual");
      return json({ value: [{ id: finance, displayName: "Finance", description: "Team" }] });
    });

    await expect(adapter.searchGroups(' Fin"ance ', 5)).resolves.toEqual([
      { id: finance, name: "Finance", description: "Team" },
    ]);
  });

  it("lists the first groups without a search text and without an advanced query", async () => {
    const { adapter } = fakeGraph((url, init) => {
      expect(url.pathname).toBe("/v1.0/groups");
      expect(url.searchParams.has("$search")).toBe(false);
      expect(url.searchParams.get("$top")).toBe("2");
      expect(url.searchParams.get("$select")).toBe("id,displayName,description");
      expect(new Headers(init.headers).has("consistencylevel")).toBe(false);
      return json({ value: [{ id: finance, displayName: "Finance" }, { id: nested }] });
    });

    await expect(adapter.searchGroups("", 2)).resolves.toEqual([
      { id: finance, name: "Finance" },
      { id: nested, name: nested },
    ]);
  });

  it("fails closed on token errors, redirects and foreign next links", async () => {
    const tokenFailure = new EntraIdAdapter(
      { tenantId, clientId, clientSecret: "wrong" },
      vi.fn<typeof fetch>(async () => json({ error: "invalid_client" }, 401)),
    );
    await expect(tokenFailure.testConnection()).rejects.toMatchObject({
      category: "token_http_401",
    });

    const redirect = fakeGraph(
      () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    );
    await expect(redirect.adapter.getGroup(finance)).rejects.toBeInstanceOf(
      GroupProviderRequestError,
    );

    const foreign = fakeGraph((url) =>
      url.pathname.endsWith("/microsoft.graph.group")
        ? json({ value: [], "@odata.nextLink": "https://evil.example/v1.0/next" })
        : json({ id: alice, mail: "a@example.com", accountEnabled: true, userType: "Member" }),
    );
    await expect(foreign.adapter.getUser(alice)).rejects.toMatchObject({
      category: "unexpected_link",
    });
  });
  it("drops a rejected Graph token and fetches a new one on the next request", async () => {
    let graphStatus = 401;
    const { adapter, request } = fakeGraph(() =>
      graphStatus === 401
        ? json({ error: "InvalidAuthenticationToken" }, 401)
        : json({ value: [] }),
    );
    await expect(adapter.testConnection()).rejects.toMatchObject({ category: "http_401" });
    graphStatus = 200;
    await expect(adapter.testConnection()).resolves.toEqual({ groupCount: 0 });
    expect(request.mock.calls.filter(([url]) => String(url).includes("login."))).toHaveLength(2);
  });

  it("times out a response whose body stalls after the headers", async () => {
    vi.useFakeTimers();
    const { adapter } = fakeGraph((_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError")),
          );
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    });
    const pending = adapter.getGroup(finance);
    const outcome = expect(pending).rejects.toMatchObject({ category: "timeout" });
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
  });
});
