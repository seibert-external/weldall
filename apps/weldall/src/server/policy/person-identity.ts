import { db } from "@weldall/db";
import { normalizePolicyEmail } from "./email";

/**
 * How a machine names the person it asks about: the `sub` of a verified Weldall user token, or an
 * email address the machine verified itself, for example through a login at the company identity
 * provider. An email needs no Weldall user: it stands for whoever holds that address in the
 * directory and in email assignments.
 */
export type PersonIdentity = { subject: string } | { email: string };

/** The normalized email to evaluate, or null for an unknown or unverified Weldall subject. */
export async function policyEmailFor(identity: PersonIdentity): Promise<string | null> {
  if ("email" in identity) return normalizePolicyEmail(identity.email);
  const user = await db.user.findUnique({
    where: { id: identity.subject },
    select: { email: true, emailVerified: true },
  });
  return user?.emailVerified ? normalizePolicyEmail(user.email) : null;
}
