import type { JWK, JWTPayload } from "jose";
import type { AgentProvider } from "./agents.js";
import type { SkillProvider } from "./skills.js";
import type { NativeMcpProvider } from "./mcp/native.js";

export type DpopKeyPair = { privateJwk: JWK; publicJwk: JWK; jkt: string };
export type VerifiedDpop = {
  payload: JWTPayload & {
    htm: string;
    htu: string;
    jti: string;
    iat: number;
    ath?: string;
  };
  publicJwk: JWK;
  jkt: string;
};
export type JwtKey = { kid: string; privateJwk: JWK; publicJwk: JWK };
export type IdJagClaims = JWTPayload & {
  iss: string;
  sub: string;
  email: string;
  email_verified: true;
  /** Display name of the person, only to be shown. Servers from before the claim leave it out. */
  name?: string;
  aud: string;
  client_id: string;
  resource: string;
  scope: string;
  cnf: { jkt: string };
  jti: string;
  iat: number;
  exp: number;
};

export interface ReplayStore {
  /** Atomically consumes a key. true is the first use; false is a replay. */
  consume(key: string, expiresAt: Date): Promise<boolean>;
}

export type DirectSigningKey = { kid: string; privateJwk: JWK; publicJwk: JWK };
export interface ProviderSigningKey {
  kid: string;
  publicJwk: JWK;
  sign(
    payload: JWTPayload,
    protectedHeader: { alg: "ES256"; kid: string; typ: string },
  ): Promise<string>;
}
export interface SigningKeyProvider {
  current(): Promise<ProviderSigningKey>;
  jwks(): Promise<readonly JWK[]>;
}
export type Signing = DirectSigningKey | SigningKeyProvider;

export type ScopePolicy = {
  /** Every listed scope is required. */
  scopes?: readonly string[];
  /** In addition, at least one listed scope is required. */
  anyScopes?: readonly string[];
};

export type UserPrincipal = {
  type: "user";
  subject: string;
  email: string;
  emailVerified: true;
  /**
   * Display name of the person at Weldall, only to be shown: it is not unique and
   * can change. Missing when Weldall has none or is older than the claim.
   */
  name?: string;
};
export type MachinePrincipal = {
  type: "machine";
  subject: string;
  clientId: string;
};
export type AuthContext =
  | {
      identityType: "user";
      identity: UserPrincipal;
      subject: string;
      email: string;
      emailVerified: true;
      clientId: string;
      scopes: readonly string[];
      tokenId: string;
    }
  | {
      identityType: "machine";
      identity: MachinePrincipal;
      subject: string;
      clientId: string;
      scopes: readonly string[];
      tokenId: string;
    };

export type VerifyResult =
  | { ok: true; auth: AuthContext }
  | {
      ok: false;
      error: import("./errors.js").WeldallAuthError;
      response: Response;
    };

export type WeldallOptions = {
  resource: string;
  publicOrigin: string;
  clientId: string;
  supportedScopes: readonly string[];
  signingKey: Signing;
  replayStore: ReplayStore | "disabled";
  discoveryTimeoutMs?: number;
  discoveryProxyOrigin?: string;
  allowInsecureLoopback?: boolean;
  skills?: SkillProvider;
  agents?: AgentProvider;
  mcp?: NativeMcpProvider;
};
