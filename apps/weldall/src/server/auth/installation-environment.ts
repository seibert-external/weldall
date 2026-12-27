import {
  defaultButton,
  emailSchema,
  parseDomains,
  providerConfigSchema,
  type ProviderConfig,
} from "./oidc-config";
import { isTenantBoundEntraIssuer } from "./oidc-entra";

const variables = {
  adminEmail: "WELDALL_INSTALL_ADMIN_EMAIL",
  issuer: "WELDALL_INSTALL_OIDC_ISSUER",
  clientId: "WELDALL_INSTALL_OIDC_CLIENT_ID",
  clientSecret: "WELDALL_INSTALL_OIDC_CLIENT_SECRET",
  allowedEmailDomains: "WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS",
  requireLoginPermission: "WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION",
} as const;
export const INSTALLATION_VARIABLES = Object.values(variables);

/** Names the invalid variables only; values may contain the client secret. */
export class InstallationEnvironmentError extends Error {
  constructor(readonly variables: string[]) {
    super(`Invalid installation environment: ${variables.join(", ")}`);
    this.name = "InstallationEnvironmentError";
  }
}

export function installationVariablesSet(env: NodeJS.ProcessEnv = process.env): string[] {
  return INSTALLATION_VARIABLES.filter((name) => env[name]?.trim());
}

/**
 * Reads the first-installation provider from `WELDALL_INSTALL_*`. Returns undefined when none is set.
 * A partial or invalid set throws, so a half-configured automated install fails instead of waiting for /setup.
 */
export function readInstallationEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): { adminEmail: string; config: ProviderConfig } | undefined {
  if (!installationVariablesSet(env).length) return undefined;
  const value = (name: string) => env[name]?.trim() ?? "";
  const adminEmail = emailSchema.safeParse(value(variables.adminEmail));
  const issuer = value(variables.issuer);
  const requireLoginPermission = value(variables.requireLoginPermission);
  const fields = {
    issuer,
    clientId: value(variables.clientId),
    clientSecret: value(variables.clientSecret),
    allowedEmailDomains: parseDomains(value(variables.allowedEmailDomains)),
    // Anything but true, false or empty stays a string and fails the schema: a typo must not open the site.
    requireLoginPermission:
      requireLoginPermission === "true" ||
      (["", "false"].includes(requireLoginPermission) ? false : requireLoginPermission),
  };
  const config = providerConfigSchema.safeParse({
    ...fields,
    name: URL.canParse(issuer) ? new URL(issuer).host : issuer,
    buttonLabel: defaultButton.label,
    buttonColor: defaultButton.color,
    tokenEndpointAuthMethod: "client_secret_basic",
  });
  const invalid = new Set<string>();
  if (!adminEmail.success) invalid.add(variables.adminEmail);
  // A domain filter that excludes the admin would reject the only administrator at every login.
  const domains = config.data?.allowedEmailDomains ?? [];
  if (adminEmail.success && domains.length && !domains.includes(adminEmail.data.split("@")[1]!))
    invalid.add(variables.adminEmail);
  for (const issue of config.error?.issues ?? [])
    invalid.add(variables[issue.path[0] as keyof typeof fields] ?? variables.issuer);
  // Without the /setup test login, a multi-tenant or v1 Entra issuer would only fail at every later login.
  if (
    URL.canParse(issuer) &&
    new URL(issuer).hostname === "login.microsoftonline.com" &&
    !isTenantBoundEntraIssuer(issuer)
  )
    invalid.add(variables.issuer);
  if (!adminEmail.success || !config.success || invalid.size)
    throw new InstallationEnvironmentError(
      INSTALLATION_VARIABLES.filter((name) => invalid.has(name)),
    );
  return { adminEmail: adminEmail.data, config: config.data };
}
