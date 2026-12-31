import { loadEs256KeyPairFromEnv } from "@weldall/sdk";
import { calculateJwkThumbprint } from "jose";
import { z } from "zod";
import type { AgentRunnerConfig } from "./app.js";

const schema = z.object({
  WELDALL_ISSUER: z.url(),
  PUBLIC_ORIGIN: z.url(),
  PORT: z.coerce.number().int().default(8788),
  RUN_EVERY_SECONDS: z.coerce.number().int().min(1).default(3_600),
  MACHINE_CLIENT_ID: z.string().min(1).default("agent-runner"),
  MACHINE_SIGNING_KID: z.string().min(1),
  MACHINE_SIGNING_PRIVATE_JWK: z.string().min(1),
  MACHINE_SIGNING_PUBLIC_JWK: z.string().min(1),
});

export async function loadConfig(
  env: NodeJS.ProcessEnv,
): Promise<AgentRunnerConfig & { port: number }> {
  const values = schema.parse(env);
  const pair = await loadEs256KeyPairFromEnv({
    privateName: "MACHINE_SIGNING_PRIVATE_JWK",
    privateValue: values.MACHINE_SIGNING_PRIVATE_JWK,
    publicName: "MACHINE_SIGNING_PUBLIC_JWK",
    publicValue: values.MACHINE_SIGNING_PUBLIC_JWK,
  });
  return {
    port: values.PORT,
    issuer: new URL(values.WELDALL_ISSUER).origin,
    publicOrigin: new URL(values.PUBLIC_ORIGIN).origin,
    runEverySeconds: values.RUN_EVERY_SECONDS,
    machine: {
      clientId: values.MACHINE_CLIENT_ID,
      kid: values.MACHINE_SIGNING_KID,
      key: { ...pair, jkt: await calculateJwkThumbprint(pair.publicJwk, "sha256") },
    },
  };
}
