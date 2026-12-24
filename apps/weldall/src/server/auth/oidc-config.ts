import { z } from "zod";

export class LoginError extends Error {
  /** `identity` is the person a verified ID token names; `email` only if the provider verified it. */
  constructor(
    readonly code: string,
    public identity?: { subject: string; email?: string },
  ) {
    super(code);
  }
}
export const emailSchema = z.string().trim().toLowerCase().email().max(320);
export function httpsUrl(value: string): string {
  const url = new URL(value);
  if (value.length > 2048 || url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new LoginError("invalid_url");
  return value;
}
export const httpsUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      httpsUrl(value);
      return true;
    } catch {
      return false;
    }
  });
export const oidcScopeSchema = z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/);
export const oidcScopesSchema = z
  .array(oidcScopeSchema)
  .min(2)
  .max(20)
  .default(["openid", "profile", "email"])
  .refine(
    (scopes) =>
      scopes.includes("openid") &&
      scopes.includes("email") &&
      !scopes.includes("offline_access") &&
      new Set(scopes).size === scopes.length,
  );
export const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const parseDomains = (value: string) => value.split(/[\s,]+/).filter(Boolean);
/** Button defaults of the /setup form and of the environment installation. */
export const defaultButton = { label: "Continue with SSO", color: "#2563eb" };
export const providerConfigSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    buttonLabel: z.string().trim().min(1).max(80),
    buttonColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    sortOrder: z.number().int().min(-10000).max(10000).default(0),
    issuer: httpsUrlSchema.refine((value) => {
      try {
        return !new URL(value).search;
      } catch {
        return false;
      }
    }),
    discoveryUrl: httpsUrlSchema.optional(),
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().min(1).max(4096),
    tokenEndpointAuthMethod: z.enum(["client_secret_basic", "client_secret_post"]),
    scopes: oidcScopesSchema,
    allowedEmailDomains: z.array(domainSchema).max(100).default([]),
    /** Only people with `weldall:login` may sign in; see `mayUseWebsite`. */
    requireLoginPermission: z.boolean().default(false),
  })
  .strict();
export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export function discoveryUrl(config: ProviderConfig): string {
  return (
    config.discoveryUrl ?? `${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`
  );
}
export function buttonForeground(color: string): string {
  const channels = [1, 3, 5]
    .map((i) => parseInt(color.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722 > 0.179
    ? "#000000"
    : "#ffffff";
}
