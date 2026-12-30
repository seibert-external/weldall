import { generateEs256KeyPair, inMemory } from "@weldall/sdk";
import { initWeldall, type WeldallVariables } from "@weldall/sdk/hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { definitionSchema } from "./agent.js";
import { createRunner } from "./runner.js";
import type { Machine } from "./weldall.js";

export interface AgentRunnerConfig {
  /** Origin of Weldall. */
  issuer: string;
  /** Origin under which people reach this service. */
  publicOrigin: string;
  runEverySeconds: number;
  machine: Machine;
}

const SCOPE = "agents:push";

/** The agent service: an API for the people who own agents, and the runner behind it. */
export async function createAgentRunner(config: AgentRunnerConfig) {
  const { privateJwk, publicJwk } = await generateEs256KeyPair();
  const weldall = initWeldall(config.issuer, {
    resource: `${config.publicOrigin}/api`,
    publicOrigin: config.publicOrigin,
    clientId: "weldall-cli-at-agent-runner",
    supportedScopes: [SCOPE],
    signingKey: { kid: "development-only", privateJwk, publicJwk },
    replayStore: inMemory({ suppressWarning: true }),
  });
  const runner = createRunner(config);

  const app = new Hono<{ Variables: WeldallVariables }>();
  weldall.registerRoutes(app);
  app.use("/api/agents/*", weldall.protect({ scopes: [SCOPE] }), async (c, next) => {
    // An agent works in the name of whoever hands it over, and a machine is nobody.
    if (weldall.getAuth(c).identityType !== "user")
      return c.json({ error: "person_required" }, 403);
    await next();
    c.header("cache-control", "no-store");
  });
  app.post("/api/agents", bodyLimit({ maxSize: 16 * 1_024 }), async (c) => {
    const definition = definitionSchema.safeParse(await c.req.json().catch(() => null));
    if (!definition.success)
      return c.json(
        {
          error: "invalid_agent",
          issues: definition.error.issues.map(({ path, message }) => ({
            path: path.join("."),
            message,
          })),
        },
        400,
      );
    try {
      const confirm = await runner.add(weldall.getAuth(c).subject, definition.data);
      return confirm
        ? c.json({ agent: definition.data.id, confirm }, 201)
        : c.json({ error: "too_many_agents" }, 409);
    } catch (error) {
      // The SDK refuses what does not fit into a link.
      if (error instanceof TypeError)
        return c.json(
          { error: "invalid_agent", issues: [{ path: "", message: error.message }] },
          400,
        );
      throw error;
    }
  });
  app.get("/api/agents/:id", (c) => {
    const agent = runner.describe(weldall.getAuth(c).subject, c.req.param("id"));
    return agent ? c.json(agent) : c.json({ error: "not_found" }, 404);
  });
  return { app, runner };
}
