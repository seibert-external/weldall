import { db } from "@weldall/db";
import { z } from "zod";
import {
  authenticateConnectorBrowserActor,
  createConnectorErrorResponse,
  createJsonResponse,
  parseJsonRequestBody,
} from "@/server/connectors/http";
import { startConnection } from "@/server/connectors/core/connections";

const body = z
  .object({
    connector: z.string().min(1).max(120),
    /** The id of the person's own connection to renew, instead of a new one. */
    reconnect: z.string().min(1).max(160).optional(),
    /** The site to connect, for a new connection at a provider that has several. */
    site: z.string().min(1).max(300).optional(),
  })
  .strict();
/** Leaves room for a number in a name of 120 characters. */
const STEM = 110;

/** The first name after the connector that none of the person's connections has. */
async function freeName(ownerId: string, connector: string): Promise<string> {
  const stem = connector.slice(0, STEM);
  const connections = await db.connection.findMany({
    where: { ownerId, accessMode: "OWNER_ONLY", name: { startsWith: stem } },
    select: { name: true },
  });
  const taken = new Set(connections.map(({ name }) => name));
  let name = connector;
  for (let number = 2; taken.has(name); number++) name = `${stem}-${number}`;
  return name;
}

/**
 * Starts the setup of a new connection for the signed-in person, who gives it no name here, or of
 * one of theirs that must be reconnected and keeps its name.
 */
export async function POST(request: Request) {
  try {
    const actor = await authenticateConnectorBrowserActor({ request });
    const input = await parseJsonRequestBody({ request, schema: body });
    const name = await freeName(actor.id, input.connector);
    return createJsonResponse(await startConnection({ actor, input: { ...input, name } }));
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
