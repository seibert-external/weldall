import { db } from "@weldall/db";
import {
  completeInstallationFromEnvironment,
  ENVIRONMENT_ACTOR,
} from "../server/auth/login-service";
import { seedInstallationConnectors } from "../server/connectors/installation";
import { installationVariablesSet } from "../server/auth/installation-environment";
import { readConnectorCallbackEnvironment } from "../server/connectors/core/callback";
import { prepareProductionDatabase } from "../server/deployment";
import { errorForLog, logger } from "../server/observability/logger";
import { refreshDueCatalogs } from "../server/skills/catalogs";

async function installFromEnvironment() {
  const outcome = await completeInstallationFromEnvironment((tx) =>
    seedInstallationConnectors(tx, ENVIRONMENT_ACTOR),
  );
  if (outcome === "completed")
    logger.info(
      { event: "login.installation.environment_completed" },
      "Installation completed from environment",
    );
  if (outcome === "ignored")
    logger.warn(
      { event: "login.installation.environment_ignored", variables: installationVariablesSet() },
      "Installation already completed; remove the WELDALL_INSTALL_* variables",
    );
}

logger.info({ event: "deployment_init.started" }, "Deployment initialization started");
try {
  // A half-configured relay would only fail at the first connector callback; stop the start instead.
  readConnectorCallbackEnvironment();
  if (process.env.WELDALL_DEPLOYMENT_MODE === "production") {
    await prepareProductionDatabase();
    await installFromEnvironment();
  }

  await refreshDueCatalogs();

  logger.info({ event: "deployment_init.completed" }, "Deployment initialization completed");
} catch (error) {
  logger.fatal(
    { event: "deployment_init.failed", error: errorForLog(error) },
    "Deployment initialization failed",
  );
  throw error;
} finally {
  await db.$disconnect();
}
