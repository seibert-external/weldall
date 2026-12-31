import { randomUUID } from "node:crypto";
import { DelegationRefusedError, WeldallAuthError } from "@weldall/sdk";
import { definitionHash, type AgentDefinition } from "./agent.js";
import { connectWeldall, ServiceError, type Machine } from "./weldall.js";

const MAX_AGENTS_PER_PERSON = 10;
const DEFAULT_RETRY_SECONDS = 30;

export type Agent = AgentDefinition & {
  /** Weldall user id of the person who handed the agent over. It only ever acts for them. */
  owner: string;
  definitionHash: string;
  delegationId?: string;
  /** Why the last delegation cannot be used any more. */
  stopped?: string;
  lastRun?: Run;
  nextRunAt: number;
};

type Run = { id: string; at: string } & (
  | { outcome: "succeeded"; result: unknown }
  /** Weldall gave no token or let no call through, and said why. */
  | { outcome: "refused"; reason: string }
  | { outcome: "failed" }
);

/** Keeps agents in memory and runs each of them once per interval. */
export function createRunner(config: {
  issuer: string;
  machine: Machine;
  runEverySeconds: number;
}) {
  const weldall = connectWeldall(config.issuer, config.machine);
  const agents = new Map<string, Agent>();
  // Two people may choose the same id for their agents.
  const keyOf = (owner: string, id: string) => JSON.stringify([owner, id]);

  /**
   * Stores the agent and answers the link with which its owner allows it; null if they have too many.
   * Handing the same agent over again gives a new link, for example before the delegation expires.
   */
  async function add(owner: string, definition: AgentDefinition): Promise<string | null> {
    const key = keyOf(owner, definition.id);
    const others = [...agents].filter(([other, agent]) => agent.owner === owner && other !== key);
    if (others.length >= MAX_AGENTS_PER_PERSON) return null;
    const agent: Agent = {
      ...definition,
      owner,
      definitionHash: definitionHash(definition),
      nextRunAt: 0,
    };
    const link = await weldall.confirmLink(agent);
    agents.set(key, agent);
    return link;
  }

  /** What the owner may see. */
  function describe(owner: string, id: string) {
    const agent = agents.get(keyOf(owner, id));
    if (!agent) return null;
    const { title, delegationId, stopped, lastRun } = agent;
    return {
      agent: id,
      title,
      status: delegationId ? "active" : stopped ? "stopped" : "waiting",
      ...(stopped ? { reason: stopped } : {}),
      ...(lastRun ? { lastRun } : {}),
    };
  }

  async function run(agent: Agent, now: number): Promise<void> {
    const id = randomUUID();
    const record = { id, at: new Date(now).toISOString() };
    try {
      agent.delegationId ??= await weldall.findDelegation(agent);
      if (!agent.delegationId) return;
      const result = await weldall.run(agent, agent.delegationId, id);
      agent.lastRun = { ...record, outcome: "succeeded", result };
      delete agent.stopped;
    } catch (error) {
      const reason = error instanceof DelegationRefusedError ? error.delegationReason : undefined;
      agent.lastRun = reason
        ? { ...record, outcome: "refused", reason }
        : { ...record, outcome: "failed" };
      // Weldall's audit knows the run by the same id. Titles and results are private to the owner.
      console.warn(`agent run ${id} failed: ${reason ?? describeFailure(error)}`);
      switch (reason) {
        case "delegation_ended":
        case "confirmation_required":
          // Over for this delegation. The owner may allow the agent again, or already did.
          delete agent.delegationId;
          agent.stopped = reason;
          break;
        case "directory_unavailable":
          // Says nothing about the person's rights, only that nobody can look them up now.
          agent.nextRunAt =
            now + ((error as DelegationRefusedError).retryAfter ?? DEFAULT_RETRY_SECONDS) * 1_000;
          break;
        // service_stopped, not_delegable and right_withdrawn can pass, so the next run asks again.
      }
    }
  }

  /** Runs every agent that is due. Wait for it before the next call, so that no run overlaps. */
  async function runDue(now = Date.now()): Promise<void> {
    const due = [...agents.values()].filter(({ nextRunAt }) => nextRunAt <= now);
    for (const agent of due) agent.nextRunAt = now + config.runEverySeconds * 1_000;
    await Promise.all(due.map((agent) => run(agent, now)));
  }

  return { add, describe, runDue };
}

export type Runner = ReturnType<typeof createRunner>;

/** What an operator may read. Messages of other errors can contain addresses. */
function describeFailure(error: unknown): string {
  if (error instanceof WeldallAuthError) return error.code;
  if (error instanceof ServiceError) return error.message;
  return error instanceof Error ? error.name : "unknown error";
}
