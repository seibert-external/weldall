import { db } from "@weldall/db";
import { z } from "zod";
import {
  authenticateConnectorBrowserActor,
  createConnectorErrorResponse,
  createJsonResponse,
  parseJsonRequestBody,
} from "@/server/connectors/http";
import { startConnection } from "@/server/connectors/core/connections";

const body = z.object({ connector: z.string().min(1).max(120) }).strict();
/** Leaves room for a number in a name of 120 characters. */
const STEM = 110;

/** Starts the setup of a new connection for the signed-in person, who gives it no name here. */
export async function POST(request: Request) {
  try {
    const actor = await authenticateConnectorBrowserActor({ request });
    const { connector } = await parseJsonRequestBody({ request, schema: body });
    const stem = connector.slice(0, STEM);
    const connections = await db.connection.findMany({
      where: { ownerId: actor.id, accessMode: "OWNER_ONLY", name: { startsWith: stem } },
      select: { name: true },
    });
    const taken = new Set(connections.map(({ name }) => name));
    let name = connector;
    for (let number = 2; taken.has(name); number++) name = `${stem}-${number}`;
    return createJsonResponse(await startConnection({ actor, input: { connector, name } }));
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
