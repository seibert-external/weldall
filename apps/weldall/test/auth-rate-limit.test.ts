import { betterAuth } from "better-auth";
import { expect, it, vi } from "vitest";
import { auth } from "@/server/auth/auth";
import { WELDALL_ISSUER } from "@/server/oauth/constants";

// Without it, creating the auth instance writes to the database.
vi.hoisted(() => {
  process.env.WELDALL_SKIP_RESOURCE_SEED = "true";
});

it("does not lock out an address that reads userinfo often", async () => {
  // Better Auth limits only in production unless told otherwise.
  const limited = betterAuth({
    ...auth.options,
    rateLimit: { ...auth.options.rateLimit, enabled: true },
  });
  const statuses = new Set<number>();
  for (let i = 0; i < 70; i++) {
    const response = await limited.handler(
      new Request(`${WELDALL_ISSUER}/api/auth/oauth2/userinfo`, {
        headers: { "x-forwarded-for": "203.0.113.7" },
      }),
    );
    statuses.add(response.status);
  }
  expect([...statuses]).toEqual([401]);
});
