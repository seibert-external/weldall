import { db } from "@weldall/db";
import { errorForLog, logger } from "../observability/logger";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Removes what ended or expired 90 days ago and requests that nobody answered. The audit keeps its
 * records.
 */
export async function removeOldDelegations(now = new Date()): Promise<void> {
  const old = { lt: new Date(now.getTime() - 90 * DAY) };
  await db.agentDelegation.deleteMany({
    where: {
      OR: [
        { status: "OPEN", createdAt: { lt: new Date(now.getTime() - DAY) } },
        { status: "ACTIVE", expiresAt: old },
        { status: "ENDED", endedAt: old },
      ],
    },
  });
}

const cleanUpStartedKey = Symbol.for("weldall.agent-delegation-clean-up");

/** Removes old delegations at the start and then hourly, whether or not anyone uses them. */
export function startDelegationCleanUp(): void {
  const processState = globalThis as { [cleanUpStartedKey]?: true };
  if (processState[cleanUpStartedKey]) return;
  processState[cleanUpStartedKey] = true;
  const run = async (): Promise<void> => {
    try {
      await removeOldDelegations();
    } catch (error) {
      logger.warn(
        { event: "agent_delegation.clean_up_failed", error: errorForLog(error) },
        "Removing old agent delegations failed",
      );
    }
    setTimeout(() => void run(), HOUR).unref();
  };
  void run();
}
