import type { WeldallConfig } from "../config.js";
import { CliError } from "../errors.js";
import { refresh } from "../oauth/session.js";
import {
  keychain,
  type StoredAccessSession,
  type StoredCredentials,
  type StoredCredentialsInput,
  type StoredCredentialsV2,
} from "../storage/keychain.js";
import { withCredentialLock } from "../storage/lock.js";
import { phaseTiming, timingNow } from "../timing.js";

export interface AccessSession extends StoredAccessSession {
  credentials: StoredCredentialsV2;
}

interface CredentialStore {
  get(issuer: string): Promise<StoredCredentials | null>;
  set(issuer: string, credentials: StoredCredentialsInput): Promise<void>;
}

type RefreshCredentials = typeof refresh;
type SessionLock = <T>(operation: () => Promise<T>) => Promise<T>;

const inputFrom = (
  credentials: StoredCredentials,
  patch: Partial<Pick<StoredCredentialsV2, "accessSession" | "identity">> = {},
  clearAccessSession = false,
): StoredCredentialsInput => ({
  privateJwk: credentials.privateJwk,
  publicJwk: credentials.publicJwk,
  refreshToken: credentials.refreshToken,
  ...(credentials.identity === undefined ? {} : { identity: credentials.identity }),
  ...(!clearAccessSession && credentials.version === 2 && credentials.accessSession !== undefined
    ? { accessSession: credentials.accessSession }
    : {}),
  ...patch,
});

const usable = (credentials: StoredCredentials, now: number): AccessSession | null => {
  if (credentials.version !== 2 || !credentials.accessSession) return null;
  return credentials.accessSession.expiresAt > now + 60
    ? { ...credentials.accessSession, credentials }
    : null;
};

const notLoggedIn = (issuer: string) =>
  new CliError(`You are not logged in to ${issuer}`, {
    code: "signed_out",
    hint: "Run `weldall login` first.",
  });

export class SessionManager {
  constructor(
    private readonly config: WeldallConfig,
    private readonly store: CredentialStore = keychain,
    private readonly lock: SessionLock = (operation) =>
      withCredentialLock(config.issuer, operation),
    private readonly refreshCredentials: RefreshCredentials = refresh,
    private readonly now: () => number = () => Math.floor(Date.now() / 1_000),
  ) {}

  /** Throws when `subject` is no longer the one signed in on this machine. Asks no server. */
  async assertSignedIn(subject: string): Promise<void> {
    const read = () => this.store.get(this.config.issuer);
    // As below, a miss counts only under the lock.
    const credentials = (await read()) ?? (await this.lock(read));
    if (!credentials) throw notLoggedIn(this.config.issuer);
    // Missing for a moment while a refresh rotates the credentials.
    const stored = credentials.version === 2 ? credentials.accessSession?.subject : undefined;
    if (stored !== undefined && stored !== subject)
      throw new CliError("Another account is signed in now", { code: "account_changed" });
  }

  async getAccessSession(signal?: AbortSignal): Promise<AccessSession> {
    signal?.throwIfAborted();
    const readStartedAt = timingNow();
    // Read outside the lock first so a valid session costs a single keychain access. A miss is
    // not final: on macOS an explicit login deletes and reinserts the item, so the locked
    // read below, which waits for that rewrite, decides whether the user is logged in.
    const initial = await this.store.get(this.config.issuer);
    signal?.throwIfAborted();
    phaseTiming("keychain-read", readStartedAt);
    const cached = initial ? usable(initial, this.now()) : null;
    if (cached) {
      phaseTiming("session-reused", readStartedAt);
      return cached;
    }

    const refreshStartedAt = timingNow();
    const session = await this.lock(async () => {
      signal?.throwIfAborted();
      const credentials = await this.store.get(this.config.issuer);
      signal?.throwIfAborted();
      if (!credentials) throw notLoggedIn(this.config.issuer);
      const followerSession = usable(credentials, this.now());
      if (followerSession) return followerSession;

      const fresh = await this.refreshCredentials(
        this.config,
        credentials,
        async (rotated) => {
          await this.store.set(this.config.issuer, inputFrom(rotated, {}, true));
        },
        signal,
      );
      signal?.throwIfAborted();
      const accessSession: StoredAccessSession = {
        accessToken: fresh.accessToken,
        subject: fresh.subject,
        expiresAt: fresh.expiresAt as number,
      };
      await this.store.set(this.config.issuer, inputFrom(fresh.credentials, { accessSession }));
      const stored: StoredCredentialsV2 = {
        version: 2,
        issuer: this.config.issuer,
        ...inputFrom(fresh.credentials, { accessSession }),
      };
      return { ...accessSession, credentials: stored };
    });
    phaseTiming("session-refresh", refreshStartedAt);
    return session;
  }
}
