import type { JWTPayload } from "jose";

export type VerifiedEmailClaims = JWTPayload & {
  email: string;
  email_verified: true;
};

export const hasVerifiedEmail = (payload: JWTPayload): payload is VerifiedEmailClaims =>
  typeof payload.email === "string" &&
  payload.email.length <= 320 &&
  payload.email === payload.email.trim() &&
  /^[^\s@]+@[^\s@]+$/.test(payload.email) &&
  payload.email_verified === true;

const MAX_NAME_LENGTH = 200;

/**
 * The person's display name as a token may carry it, or undefined. The name is
 * only there to be shown: one that is empty, too long or holds control or
 * bidirectional formatting characters counts as missing and never makes a
 * token invalid.
 */
export const displayName = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const name = value.normalize("NFC").trim();
  return name &&
    name.length <= MAX_NAME_LENGTH &&
    !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name)
    ? name
    : undefined;
};
