import { db, DELEGATIONS_SCOPE_KEY } from "@weldall/db";
import {
  createDpopProof,
  generateEs256KeyPair,
  type DelegatedCaller,
  type DelegationRun,
  type DpopKeyPair,
} from "@weldall/sdk";
import { WELDALL_ISSUER, WELDALL_RESOURCE } from "../src/server/oauth/constants.js";
import type { TestPerson } from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>;
const routes: [pattern: RegExp, load: () => Promise<object>][] = [
  [/^\/connectors\/(?<key>[^/]+)$/, () => import("../src/app/connectors/[key]/route.js")],
  [/^\/api\/me\/connectors$/, () => import("../src/app/api/me/connectors/route.js")],
  [/^\/api\/me\/connections$/, () => import("../src/app/api/me/connections/route.js")],
  [
    /^\/api\/me\/connections\/(?<selector>[^/]+)$/,
    () => import("../src/app/api/me/connections/[selector]/route.js"),
  ],
  [
    /^\/api\/me\/connection-authorizations\/(?<id>[^/]+)$/,
    () => import("../src/app/api/me/connection-authorizations/[id]/route.js"),
  ],
  [/^\/api\/me\/connection-leases$/, () => import("../src/app/api/me/connection-leases/route.js")],
  [
    /^\/api\/me\/connection-leases\/(?<id>[^/]+)\/revoke$/,
    () => import("../src/app/api/me/connection-leases/[id]/revoke/route.js"),
  ],
  [/^\/api\/me\/mcp\/connectors$/, () => import("../src/app/api/me/mcp/connectors/route.js")],
  [/^\/api\/me\/mcp\/connections$/, () => import("../src/app/api/me/mcp/connections/route.js")],
  ...(
    [
      ["tools", () => import("../src/app/api/me/mcp/connectors/[key]/tools/route.js")],
      ["resources", () => import("../src/app/api/me/mcp/connectors/[key]/resources/route.js")],
      ["call", () => import("../src/app/api/me/mcp/connectors/[key]/call/route.js")],
      [
        "read-resource",
        () => import("../src/app/api/me/mcp/connectors/[key]/read-resource/route.js"),
      ],
    ] as const
  ).map(([name, load]): [RegExp, () => Promise<object>] => [
    new RegExp(`^/api/me/mcp/connectors/(?<key>[^/]+)/${name}$`),
    load,
  ]),
  [/^\/api\/delegations\/requests$/, () => import("../src/app/api/delegations/requests/route.js")],
  [
    /^\/api\/delegations\/(?<id>[^/]+)\/decision$/,
    () => import("../src/app/api/delegations/[id]/decision/route.js"),
  ],
  [
    /^\/api\/delegations\/(?<id>[^/]+)\/end$/,
    () => import("../src/app/api/delegations/[id]/end/route.js"),
  ],
];

/** Answers a request to Weldall with the route of this process that serves it. */
export async function routeFetch(input: string | URL | Request, init?: RequestInit) {
  const request = input instanceof Request ? input : new Request(input, init);
  const { pathname } = new URL(request.url);
  for (const [pattern, load] of routes) {
    const match = pattern.exec(pathname);
    if (!match) continue;
    const handler = ((await load()) as Record<string, Handler>)[request.method];
    if (!handler) return new Response(null, { status: 405 });
    return handler(request, { params: Promise.resolve({ ...match.groups }) as Promise<never> });
  }
  return new Response(null, { status: 404 });
}

const run: Omit<DelegationRun, "delegationId"> = {
  runId: "run-42",
  definitionHash: "a".repeat(64),
};

/** An agent service as the SDK sees it, acting for one of its agents. */
export const agentOf = async (
  service: TestMachine,
  delegationId: string,
  change: Partial<DelegationRun> = {},
): Promise<DelegatedCaller> => ({
  issuer: WELDALL_ISSUER,
  accessToken: await service.token([DELEGATIONS_SCOPE_KEY]),
  key: service.key,
  run: { ...run, delegationId, ...change },
  fetch: routeFetch as typeof fetch,
});

/** The headers that name the run, for requests that the SDK does not send. */
export const runHeaders = (delegationId: string, change: Record<string, string> = {}) => ({
  "x-weldall-delegation": delegationId,
  "x-weldall-run": run.runId,
  "x-weldall-definition-hash": run.definitionHash,
  ...change,
});

/** The token of a person's own CLI. */
export async function personToken(
  person: TestPerson,
): Promise<{ key: DpopKeyPair; token: string }> {
  const { signWeldallJwt } = await import("../src/server/oauth/jwt.js");
  const key = await generateEs256KeyPair();
  const now = Math.floor(Date.now() / 1_000);
  const token = await signWeldallJwt({
    iss: WELDALL_ISSUER,
    aud: WELDALL_RESOURCE,
    sub: person.id,
    scope: "weldall:scopes",
    cnf: { jkt: key.jkt },
    iat: now,
    exp: now + 300,
  });
  return { key, token };
}

export interface Answer {
  status: number;
  /** The code of Weldall's own refusal. */
  error: string | null;
  retryAfter: string | null;
  body: unknown;
}

/** Sends any request with any token to the routes of this process. */
export async function send(input: {
  as: { key: DpopKeyPair; token: string };
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ReadableStream<Uint8Array>;
}): Promise<Answer> {
  const { key, token } = input.as;
  const { method = "GET", body } = input;
  const url = `${WELDALL_ISSUER}${input.path}`;
  const response = await routeFetch(
    new Request(url, {
      method,
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await createDpopProof({
          ...key,
          method,
          url: url.split("?")[0]!,
          accessToken: token,
        }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...input.headers,
      },
      ...(body === undefined ? {} : { body, duplex: "half" }),
    } as RequestInit),
  );
  const text = await response.text();
  const isJson = response.headers.get("content-type")?.includes("json");
  return {
    status: response.status,
    error: response.headers.get("x-weldall-error"),
    retryAfter: response.headers.get("retry-after"),
    body: text && isJson ? JSON.parse(text) : text,
  };
}

/** A body that arrives in two parts, with `between` while the server waits for the second one. */
export function slowBody(text: string, between: () => Promise<unknown>) {
  let started = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!started) {
          started = true;
          controller.enqueue(Buffer.from(text.slice(0, 1)));
          return;
        }
        await between();
        controller.enqueue(Buffer.from(text.slice(1)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

/** What the audit keeps about calls through connectors for a delegation, oldest first. */
export const callsOf = async (delegationId: string) =>
  (
    await db.auditEvent.findMany({
      where: { delegationId, eventType: { startsWith: "connector." } },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    })
  ).map(({ metadata, ...event }) => ({ ...event, metadata: metadata as Record<string, unknown> }));
