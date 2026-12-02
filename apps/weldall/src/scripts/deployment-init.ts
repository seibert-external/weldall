import { db } from "@weldall/db";
import { completeInstallationFromEnvironment } from "../server/auth/login-service";
import { LoginError } from "../server/auth/oidc-config";
import {
  InstallationEnvironmentError,
  installationVariablesSet,
} from "../server/auth/installation-environment";
import { prepareProductionDatabase } from "../server/deployment";
import { errorForLog, logger } from "../server/observability/logger";
import { refreshDueCatalogs } from "../server/skills/catalogs";

async function installFromEnvironment() {
  try {
    const outcome = await completeInstallationFromEnvironment();
    if (outcome === "completed")
      logger.info(
        { event: "login.installation.environment_completed" },
        "Installation completed from environment",
      );
    if (outcome === "skipped")
      logger.info(
        { event: "login.installation.environment_skipped" },
        "Installation completed by another replica",
      );
    if (outcome === "ignored")
      logger.warn(
        { event: "login.installation.environment_ignored", variables: installationVariablesSet() },
        "Installation already completed; remove the WELDALL_INSTALL_* variables",
      );
  } catch (error) {
    logger.error(
      {
        event: "login.installation.environment_failed",
        ...(error instanceof InstallationEnvironmentError
          ? { variables: error.variables }
          : { reason: error instanceof LoginError ? error.code : "unexpected" }),
      },
      "Installation from environment failed",
    );
    throw error;
  }
}

logger.info({ event: "deployment_init.started" }, "Deployment initialization started");
try {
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
