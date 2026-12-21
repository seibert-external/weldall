import { z } from "zod";
import { domainSchema } from "../../auth/oidc-config";

/** Lets several deployments share one OAuth client whose only redirect URI is a relay on another host. */
export const relayConfigFields = {
  /** A relay on another host that forwards the provider's callback to this deployment. */
  redirectUri: z
    .url({ protocol: /^https$/ })
    .max(2000)
    .optional(),
  allowedEmailDomains: z.array(domainSchema).min(1).max(50).optional(),
};

/** Starts the OAuth state, so the relay can route the callback back to this deployment by its host. */
export const relayStatePrefix = (callbackUrl: string, redirectUri: string | undefined) =>
  redirectUri ? `${new URL(callbackUrl).host}~` : "";

/** A client secret is bound to the client, where its codes go and who may connect. */
export const relayIdentity = ({
  clientId,
  redirectUri,
  allowedEmailDomains,
}: {
  clientId: string;
  redirectUri?: string | undefined;
  allowedEmailDomains?: string[] | undefined;
}) => JSON.stringify([clientId, redirectUri ?? "", [...new Set(allowedEmailDomains)].sort()]);
