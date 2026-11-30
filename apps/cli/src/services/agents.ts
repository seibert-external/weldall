import { agentListSchema, type AgentList } from "@weldall/sdk";
import type { WeldallConfig } from "../config.js";
import { CliError } from "../errors.js";
import { authenticatedGet } from "./skills.js";

/**
 * Shared agents the signed-in person may use: their own, and those shared with a scope they hold.
 * Served by `GET /api/me/agents`; a server that predates agent discovery answers 404. The answer's
 * contract is shared with the server (`agentListSchema` in `@weldall/sdk`).
 */
export type {
  AgentAudienceScope,
  AgentList,
  AgentRegistry,
  AgentSummary,
  AgentWarning,
} from "@weldall/sdk";

/** Checks the answer and returns it as the server sent it, fields of a newer server included. */
export function parseAgentList(value: unknown): AgentList {
  if (!agentListSchema.safeParse(value).success)
    throw new CliError("Weldall returned an invalid agent list");
  return value as AgentList;
}

export async function listAgents(config: WeldallConfig): Promise<AgentList> {
  try {
    const { value } = await authenticatedGet(
      config,
      `${config.issuer}/api/me/agents`,
      undefined,
      "Weldall agent list request",
    );
    return parseAgentList(value);
  } catch (error) {
    if (error instanceof CliError && error.httpStatus === 404)
      throw new CliError("This Weldall server does not offer shared agents.", {
        cause: error,
        hint: "Agent discovery needs a newer Weldall server.",
      });
    throw error;
  }
}
