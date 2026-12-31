import { randomUUID } from "node:crypto";
import {
  AGENT_DELEGATION_FEATURE,
  createDpopProof,
  createMachineClientAssertion,
  WORKLOAD_FEDERATION_FEATURE,
} from "@weldall/sdk";
import type { JWK } from "jose";
import { skillMcpDependenciesSchema } from "@weldall/sdk/mcp";
import { CliError } from "../errors.js";
import type { Lockfile, Manifest } from "./manifest.js";
import { SECRET_PRIMITIVES_FEATURE, secretSections } from "./secret-primitives.js";

interface Discovery {
  issuer: string;
  token_endpoint: string;
  weldall_iac?: { endpoint: string; installationId?: string; scope: string; features?: string[] };
}
interface Credentials {
  clientId: string;
  kid: string;
  privateJwk: JWK;
  publicJwk: JWK;
}

function credentials(env: NodeJS.ProcessEnv = process.env): Credentials {
  const clientId = env.WELDALL_M2M_CLIENT_ID?.trim();
  const kid = env.WELDALL_M2M_KID?.trim();
  let privateJwk: JWK;
  let publicJwk: JWK;
  try {
    privateJwk = JSON.parse(env.WELDALL_M2M_PRIVATE_JWK ?? "") as JWK;
    publicJwk = JSON.parse(env.WELDALL_M2M_PUBLIC_JWK ?? "") as JWK;
  } catch {
    throw new CliError("M2M JWK environment values must be valid JSON");
  }
  if (
    !clientId ||
    !kid ||
    !privateJwk?.d ||
    publicJwk?.d ||
    privateJwk.kty !== "EC" ||
    publicJwk.kty !== "EC"
  )
    throw new CliError(
      "Set WELDALL_M2M_CLIENT_ID, WELDALL_M2M_KID, WELDALL_M2M_PRIVATE_JWK, and public WELDALL_M2M_PUBLIC_JWK",
    );
  return { clientId, kid, privateJwk, publicJwk };
}

/**
 * Whether this process holds a complete machine-client credential set. IaC
 * commands authenticate with `WELDALL_M2M_*` rather than a browser login, so
 * this also decides whether they are worth advertising in help.
 */
export function isIacMachineConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    credentials(env);
    return true;
  } catch {
    return false;
  }
}

export class IacClient {
  private constructor(
    private discovery: Discovery,
    private auth: Credentials,
    readonly installationId: string,
  ) {}
  static async connect(manifest: Manifest, lock: Lockfile | null): Promise<IacClient> {
    const url = new URL("/.well-known/oauth-authorization-server", manifest.workspace.issuer);
    const response = await fetch(url, {
      redirect: "error",
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new CliError(`Weldall discovery failed with HTTP ${response.status}`);
    const discovery = (await response.json()) as Discovery;
    if (
      discovery.issuer !== manifest.workspace.issuer ||
      !discovery.weldall_iac?.endpoint ||
      discovery.weldall_iac.scope !== "weldall:iac" ||
      !discovery.weldall_iac.installationId
    )
      throw new CliError("Server does not advertise native Weldall IaC v1");
    if (
      lock?.server.installationId &&
      lock.server.installationId !== discovery.weldall_iac.installationId
    )
      throw new CliError("Lockfile installation ID does not match this server; refusing mutation");
    if (
      (Object.values(manifest.connectors ?? {}).some(
        (connector) => (connector as { type?: string }).type === "atlassian-mcp",
      ) ||
        Object.values(manifest.skills ?? {}).some(
          (skill) =>
            Array.isArray((skill as { mcpDependencies?: unknown }).mcpDependencies) &&
            (skill as { mcpDependencies: unknown[] }).mcpDependencies.length > 0,
        )) &&
      !discovery.weldall_iac.features?.includes("mcp")
    )
      throw new CliError(
        "This Weldall server does not support MCP connectors or skill dependencies. Upgrade the server before applying MCP configuration.",
      );
    if (
      Object.values(manifest.connectors ?? {}).some(
        (connector) => (connector as { type?: string }).type === "mcp",
      ) &&
      !discovery.weldall_iac.features?.includes("mcp-server-v1")
    )
      throw new CliError(
        "This Weldall server does not support MCP server connectors. Upgrade the server before applying this configuration.",
      );
    if (
      Object.values(manifest.skills ?? {}).some((skill) =>
        skillMcpDependenciesSchema
          .parse((skill as { mcpDependencies?: unknown }).mcpDependencies ?? [])
          .some((dependency) => "kind" in dependency),
      ) &&
      !discovery.weldall_iac.features?.includes("mcp-discovery-v1")
    )
      throw new CliError(
        "This server does not support whole-source MCP dependencies. Upgrade the server before applying this configuration.",
      );
    if (
      Object.values(manifest.machines ?? {}).some((m) =>
        Object.hasOwn(m as object, "federationSubject"),
      ) &&
      !discovery.weldall_iac.features?.includes(WORKLOAD_FEDERATION_FEATURE)
    )
      throw new CliError(
        "Upgrade the Weldall server before configuring machine federation subjects.",
      );
    if (
      [manifest.resources, manifest.connectors].some((section) =>
        Object.values(section ?? {}).some(
          (object) => (object as { delegation?: unknown }).delegation !== undefined,
        ),
      ) &&
      !discovery.weldall_iac.features?.includes(AGENT_DELEGATION_FEATURE)
    )
      throw new CliError("Upgrade the Weldall server before opening rights for agents.");
    if (
      secretSections.some((section) => manifest[section] !== undefined) &&
      !discovery.weldall_iac.features?.includes(SECRET_PRIMITIVES_FEATURE)
    )
      throw new CliError(
        "This server does not support UI-provisioned IaC primitives. Upgrade the server before using these sections.",
      );
    return new IacClient(discovery, credentials(), discovery.weldall_iac.installationId);
  }
  private async token(): Promise<string> {
    const assertion = await createMachineClientAssertion({
      clientId: this.auth.clientId,
      kid: this.auth.kid,
      privateJwk: this.auth.privateJwk,
      tokenEndpoint: this.discovery.token_endpoint,
    });
    const dpop = await createDpopProof({
      method: "POST",
      url: this.discovery.token_endpoint,
      privateJwk: this.auth.privateJwk,
      publicJwk: this.auth.publicJwk,
    });
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.auth.clientId,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
      resource: `${this.discovery.issuer}/api`,
      scope: "weldall:iac",
    });
    const response = await fetch(this.discovery.token_endpoint, {
      method: "POST",
      redirect: "error",
      headers: { dpop, "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!response.ok)
      throw new CliError(`Machine token request failed with HTTP ${response.status}`);
    const value = (await response.json()) as { access_token?: string };
    if (!value.access_token) throw new CliError("Machine token response was invalid");
    return value.access_token;
  }
  async request(path: string, method: "GET" | "POST", body?: unknown): Promise<any> {
    if (
      path === "/import" &&
      ["sharedConnection", "groupProvider", "loginProvider"].includes(
        String((body as { kind?: unknown })?.kind),
      ) &&
      !this.discovery.weldall_iac?.features?.includes(SECRET_PRIMITIVES_FEATURE)
    )
      throw new CliError("Upgrade the server before importing UI-provisioned IaC primitives.");
    const url = path.startsWith("http") ? path : `${this.discovery.weldall_iac!.endpoint}${path}`;
    const token = await this.token();
    const dpop = await createDpopProof({
      method,
      url,
      privateJwk: this.auth.privateJwk,
      publicJwk: this.auth.publicJwk,
      accessToken: token,
    });
    const response = await fetch(url, {
      method,
      redirect: "error",
      headers: {
        authorization: `DPoP ${token}`,
        dpop,
        accept: "application/json",
        ...(body ? { "content-type": "application/json", "x-idempotency-key": randomUUID() } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const value = (await response.json().catch(() => null)) as any;
    if (!response.ok)
      throw new CliError(value?.error?.message ?? `IaC API failed with HTTP ${response.status}`);
    return value;
  }
}
