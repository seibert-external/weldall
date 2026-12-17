import { vi } from "vitest";

let offset = 0;

/** Moves the clock past the 30 s membership cache, so the next decision asks the provider again. */
export function expireCachedMemberships() {
  offset += 31_000;
  if (!vi.isMockFunction(performance.now)) {
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
  }
}
