import { z } from "zod";

/** The form in which email scope assignments and directory lookups compare email addresses. */
export const policyEmailSchema = z.string().trim().toLowerCase().email().max(320);

export function normalizePolicyEmail(email: string): string {
  const parsed = policyEmailSchema.safeParse(email);
  if (!parsed.success) throw new TypeError("Enter a valid email address.");
  return parsed.data;
}
