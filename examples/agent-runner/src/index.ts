import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { createAgentRunner } from "./app.js";
import { loadConfig } from "./config.js";

const { port, ...config } = await loadConfig(process.env);
const { app, runner } = await createAgentRunner(config);
serve({ fetch: app.fetch, port }, () => console.log(`Agent runner listening on port ${port}`));

for (;;) {
  await runner.runDue();
  await sleep(1_000);
}
