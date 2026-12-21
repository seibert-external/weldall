import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { z } from "zod";
import { errorForLog, logger } from "../../../observability/logger";
import { runConnectorTransaction } from "../../configuration";
import type { ConnectorActor } from "../../contracts";
import { liveConnectorActor } from "../../core/connection-access";
import { accessCredentials } from "../../core/connections";
import { deleteConnectionState } from "../../core/deletion";
import { credentialsSchema } from "./oauth";

// Atlassian's personal data reporting API for OAuth 2.0 apps:
// https://developer.atlassian.com/cloud/jira/platform/user-privacy-developer-guide/
const REPORT_URL = "https://api.atlassian.com/app/report-accounts/";
const BATCH_SIZE = 90;
const HOUR_MS = 3_600_000;
const CYCLE_MS = 7 * 24 * HOUR_MS;
const TOKEN_ATTEMPTS = 3;

const reportResponse = z.object({
  accounts: z.array(z.object({ accountId: z.string(), status: z.string() })),
});

type ReportedAccount = { accountId: string; updatedAt: Date };
type Outcome = { closed: string[] } | { retryAfterMs: number };

/** Reports one batch. Returns the closed accounts; "updated" needs no action (see below). */
export async function reportAtlassianAccounts(
  accessToken: string,
  accounts: ReportedAccount[],
): Promise<Outcome> {
  const response = await fetch(REPORT_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      accounts: accounts.map(({ accountId, updatedAt }) => ({
        accountId,
        updatedAt: updatedAt.toISOString(),
      })),
    }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 204) return { closed: [] };
  if (response.status === 429) {
    await response.body?.cancel();
    const seconds = Number(response.headers.get("retry-after"));
    return { retryAfterMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000 };
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`Atlassian report-accounts answered ${response.status}.`);
  }
  const cyclePeriod = response.headers.get("cycle-period");
  if (cyclePeriod)
    logger.info(
      { event: "connector.atlassian_personal_data.cycle_period", cyclePeriod },
      "Atlassian asked for a different reporting cycle",
    );
  // "updated" means the stored name may be stale. Weldall reads only the account ID for access
  // decisions and replaces the stored name on the next reconnect.
  const { accounts: answered } = reportResponse.parse(await response.json());
  return {
    closed: answered.filter(({ status }) => status === "closed").map(({ accountId }) => accountId),
  };
}

/** Borrows a current token from one of the connector's connections, refreshing it if needed. */
async function borrowAccessToken(
  connections: { id: string; ownerId: string; status: string; enabled: boolean }[],
) {
  for (const connection of connections
    .filter(({ status, enabled }) => status === "READY" && enabled)
    .slice(0, TOKEN_ATTEMPTS)) {
    try {
      const actor = await liveConnectorActor({
        id: connection.ownerId,
        requestId: randomUUID(),
        scopeKeys: [],
      });
      const { credentials } = await accessCredentials({ actor, selector: connection.id });
      return credentialsSchema.parse(credentials).accessToken;
    } catch (error) {
      logger.warn(
        {
          event: "connector.atlassian_personal_data.token_unavailable",
          connectionId: connection.id,
          error: errorForLog(error),
        },
        "Could not use a connection to report Atlassian accounts",
      );
    }
  }
  return null;
}

/** Reports every account of one connector and deletes the connections of closed accounts. */
export async function reportConnectorAccounts(
  connectorId: string,
): Promise<{ retryAfterMs: number } | undefined> {
  const connections = await db.connection.findMany({
    where: { connectorId },
    select: {
      id: true,
      ownerId: true,
      accountId: true,
      createdAt: true,
      status: true,
      enabled: true,
    },
    orderBy: { lastUsedAt: { sort: "desc", nulls: "last" } },
  });
  // The stored name was fetched with the connection, so its creation is the oldest retrieval time.
  const accounts = new Map<string, Date>();
  for (const { accountId, createdAt } of connections) {
    if (accountId === "unknown") continue;
    const known = accounts.get(accountId);
    if (!known || createdAt < known) accounts.set(accountId, createdAt);
  }
  if (accounts.size > 0) {
    const accessToken = await borrowAccessToken(connections);
    if (!accessToken) return;
    const reported = [...accounts].map(([accountId, updatedAt]) => ({ accountId, updatedAt }));
    const closed: string[] = [];
    for (let start = 0; start < reported.length; start += BATCH_SIZE) {
      const outcome = await reportAtlassianAccounts(
        accessToken,
        reported.slice(start, start + BATCH_SIZE),
      );
      if ("retryAfterMs" in outcome) return outcome;
      closed.push(...outcome.closed.filter((accountId) => accounts.has(accountId)));
    }
    const actor: ConnectorActor = {
      id: "atlassian-personal-data-reporting",
      type: "machine",
      requestId: randomUUID(),
    };
    for (const accountId of closed)
      await runConnectorTransaction(async (tx) => {
        for (const { id } of await tx.connection.findMany({
          where: { connectorId, accountId },
          select: { id: true },
        }))
          await deleteConnectionState({ tx, target: { connectionId: id }, actor });
      });
    logger.info(
      {
        event: "connector.atlassian_personal_data.reported",
        connectorId,
        accounts: accounts.size,
        closed: closed.length,
      },
      "Reported Atlassian accounts",
    );
  }
  await db.connector.update({
    where: { id: connectorId },
    data: { personalDataReportedAt: new Date() },
  });
}

let notBefore = 0;

/** Reports each Atlassian connector whose last report is a cycle old. Never throws. */
export async function reportDueAtlassianConnectors(now = Date.now()) {
  if (now < notBefore) return;
  try {
    const due = await db.connector.findMany({
      where: {
        providerType: "atlassian",
        OR: [
          { personalDataReportedAt: null },
          { personalDataReportedAt: { lt: new Date(now - CYCLE_MS) } },
        ],
      },
      select: { id: true },
    });
    for (const { id } of due) {
      try {
        const outcome = await reportConnectorAccounts(id);
        if (outcome) {
          // Stop this round; the first check after Retry-After reports the connectors still due.
          notBefore = now + outcome.retryAfterMs;
          return;
        }
      } catch (error) {
        logger.warn(
          {
            event: "connector.atlassian_personal_data.report_failed",
            connectorId: id,
            error: errorForLog(error),
          },
          "Failed to report Atlassian accounts",
        );
      }
    }
  } catch (error) {
    logger.warn(
      { event: "connector.atlassian_personal_data.report_failed", error: errorForLog(error) },
      "Failed to report Atlassian accounts",
    );
  }
}

const reportingStartedKey = Symbol.for("weldall.atlassian-personal-data-reporting");

/** Checks hourly for due connectors, starting at a random point so reports avoid fixed times. */
export function startAtlassianPersonalDataReporting(): void {
  const processState = globalThis as { [reportingStartedKey]?: true };
  if (processState[reportingStartedKey]) return;
  processState[reportingStartedKey] = true;
  const run = async (): Promise<void> => {
    await reportDueAtlassianConnectors();
    setTimeout(() => void run(), HOUR_MS).unref();
  };
  setTimeout(() => void run(), Math.random() * HOUR_MS).unref();
}
