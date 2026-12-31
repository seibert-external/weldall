import type { ConnectionDisplay, ConnectorSetupDisplay } from "./display";
import type { ConnectorCapability } from "@weldall/sdk";
import type { BanRules } from "./core/agent-bans";
import type { StoredLeaseCall } from "./core/lease-calls";
import type { LeaseNameLookup } from "./core/lease-policy";

/** Derived from implemented transport support, never persisted or administrator-configurable. */
export function connectorCapabilities(provider: ConnectorProvider): ConnectorCapability[] {
  return provider.mcp ? ["mcp"] : ["http"];
}

declare const grantBrand: unique symbol;
declare const upstreamUrlBrand: unique symbol;
export type ProviderGrant<Data extends object = object> = Readonly<Data> & {
  readonly [grantBrand]: true;
};
export type ProviderUpstreamUrl = URL & { readonly [upstreamUrlBrand]: true };
export type ProviderContext = { config: unknown; selection: unknown };
export type ConnectorProxyRequest = {
  requestedUrl: URL;
  method: string;
  headers: Headers;
  body?: Uint8Array;
};

/** A dynamically registered OAuth client. A public client has no secret. */
export interface RegisteredClient {
  clientId: string;
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod?: "client_secret_post" | "client_secret_basic" | undefined;
  /** Set with a registered secret: the authorization server that issued it. */
  issuer?: string | undefined;
}

/** Provider-owned values remain opaque to lifecycle and transport code. Each adapter parses boundary input. */
export interface ConnectorProvider {
  readonly type: string;
  readonly staticConnection?: {
    parseRotateInput(value: unknown): object;
  };
  /** Dynamic client registration. Client IDs are public; a secret is kept only when the server
   * requires it at its token endpoint. `register` throws `provider_unavailable` only before it
   * has asked for a client. */
  readonly registration?: {
    binding(input: { callbackUrl: string; config: unknown }): string;
    register(input: { callbackUrl: string; config: unknown }): Promise<RegisteredClient>;
  };
  /** Set when an owner may name the site to connect, kept as `site` in the selection. */
  readonly sites?: true;
  /** Set when every connector of this provider is a service of its own: each gets its own
   * callback address, and none is selected through the provider type. */
  readonly ownService?: true;
  readonly mcp?: {
    getEndpoint(config: unknown): URL;
    validateEndpoint(input: { endpoint: URL; config: unknown }): void;
    buildAuthenticatedRequest(input: {
      endpoint: URL;
      credentials: unknown;
      method: string;
      headers: Headers;
      body?: string;
      signal: AbortSignal;
    }): RequestInit;
    assertSafeResult(value: unknown, credentials: unknown): void;
  };
  /** Parses public policy without accepting secrets. */
  parseConfiguration(value: unknown): object;
  /** Parses write-only application secrets. */
  parseSecrets(value: unknown): object;
  /** Identifies credential binding changes that require removing dependent connections. */
  getConfigurationIdentity(value: unknown): string;
  /** Describes provider-specific setup without exposing stored grants or credentials. */
  describeSetup(input: { config: unknown; previousSelection?: unknown }): ConnectorSetupDisplay;
  /** Projects provider-owned state into credential-free display metadata. */
  describeConnection(input: { selection: unknown; grant: unknown }): ConnectionDisplay;
  /** Validates untrusted owner selection against current policy. */
  validateSetupInput(input: { config: unknown; value: unknown }): object;
  /** Creates the initial selection, retaining only still-offered previous choices. */
  buildInitialSelection(input: {
    config: unknown;
    previousSelection?: unknown;
    site?: string | undefined;
  }): object;
  /** Creates provider redirect and opaque attempt data; core binds the returned state to its owner. */
  beginAuthorization(
    input: ProviderContext & {
      secrets: unknown;
      callbackUrl: string;
      registration?: RegisteredClient | undefined;
    },
  ): Promise<{ url: string; state: string; attempt: object }>;
  /** Verifies identity and provider-specific consent before returning executable credentials and a branded grant. */
  completeAuthorization(
    input: ProviderContext & {
      secrets: unknown;
      callback: URLSearchParams;
      attempt: unknown;
      callbackUrl: string;
      registration?: RegisteredClient | undefined;
      /** The owner's connections on this connector, so a provider can tell a new consent from earlier ones. */
      connections: { accountId: string; grant: ProviderGrant }[];
      /** Set when reconnecting an existing connection. */
      previousGrant?: ProviderGrant | undefined;
    },
  ): Promise<{ accountId: string; accountName: string; credentials: object; grant: ProviderGrant }>;
  /** Parses decrypted private state before use. */
  parseCredentials(value: unknown): object;
  /** Parses stored grant data; execution also requires reconciliation against selection. */
  parseGrant(value: unknown): ProviderGrant;
  /** Keeps provider expiry semantics outside core. */
  needsRefresh(value: unknown): boolean;
  /** Rotates credentials within selected consent; rejected credentials may only be retained for cleanup. */
  refreshCredentials(
    input: ProviderContext & {
      secrets: unknown;
      credentials: unknown;
      previousGrant: ProviderGrant;
      registration?: RegisteredClient | undefined;
    },
  ): Promise<{ credentials: object; grant: ProviderGrant }>;
  /** Runs before every dispatch, even when credentials did not need refresh. */
  ensureGrantCurrent(
    input: ProviderContext & { credentials: unknown; previousGrant: ProviderGrant },
  ): Promise<ProviderGrant>;
  /** Reports remote certainty independently of core's local deletion decision. */
  disconnectGrant(input: {
    config: unknown;
    secrets: unknown;
    credentials: unknown;
  }): Promise<{ status: "revoked" | "unsupported" | "unconfirmed"; remediationUrl?: string }>;
  /** Only this boundary may turn untrusted URL metadata into a transport target. */
  resolveUpstreamUrl(
    input: ProviderContext & { requestedUrl: URL; method: string; grant: ProviderGrant },
  ): ProviderUpstreamUrl;
  /** Rules for connection leases; a provider without them has no leases. */
  leases?: {
    /** Validates one requested lease call before the owner confirms it. */
    prepareCall(call: {
      method: string;
      url: string;
      dailyLimit: number;
      bodies?: unknown[] | undefined;
    }): StoredLeaseCall;
    /** Checks a leased request against its call and returns the body to forward. */
    authorizeRequest(input: {
      call: StoredLeaseCall;
      method: string;
      body: Uint8Array | undefined;
      upstreamUrl: URL;
    }): Uint8Array | undefined;
    /** What the confirmation page shows beside a call, with the list places. */
    describeCall(call: StoredLeaseCall): {
      /** Missing when Weldall has no sentence for the call. */
      action?: string;
      about?: string | undefined;
      any?: string | undefined;
      link?: string | undefined;
      lists?: readonly string[] | undefined;
      labels?: Readonly<Record<string, string>> | undefined;
      formatting?: Readonly<Record<string, readonly unknown[]>> | undefined;
      /** The parts of the address that say where; `target` marks the one `link` opens. */
      places?: { label: string; value: string; target: boolean }[];
    };
    /** Where the provider answers the name of the call's space, file, page or channel. */
    lookupName(call: StoredLeaseCall): LeaseNameLookup | undefined;
  };
  /**
   * How administrators can forbid agents addresses and named actions here. Without it they can only
   * forbid tools.
   */
  readonly bans?: BanRules;
  /** Adds provider authorization after core header filtering. */
  buildUpstreamRequest(input: {
    upstreamUrl: ProviderUpstreamUrl;
    credentials: unknown;
    request: ConnectorProxyRequest;
    signal: AbortSignal;
  }): RequestInit;
  /** Removes from an answer what would let the caller reach the provider past Weldall. */
  filterResponse?(input: { headers: Headers; body: Uint8Array }): Uint8Array;
}
