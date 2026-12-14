import { z } from "zod";
import type { StoredLeaseCall } from "../../core/lease-calls";
import { parseCanonicalHttps } from "../../core/transport";
import { ConnectorError } from "../../errors";
import type { ConnectorProvider } from "../../provider";
import { resolveMicrosoftUpstreamUrl } from "./urls";

const sendMailUrl = "https://graph.microsoft.com/v1.0/me/sendMail";
const denied = () =>
  new ConnectorError("lease_call_denied", "The connection lease does not allow this call.", 403);

const recipients = z
  .array(
    z.strictObject({
      emailAddress: z.strictObject({ address: z.string(), name: z.string().optional() }),
    }),
  )
  .optional();
const sendMailSchema = z.strictObject({
  message: z.strictObject({
    subject: z.string().optional(),
    body: z.strictObject({ contentType: z.string(), content: z.string() }).optional(),
    toRecipients: recipients,
    ccRecipients: recipients,
    bccRecipients: recipients,
    importance: z.string().optional(),
  }),
  // A mail sent in the person's name keeps its copy in their Sent Items.
  saveToSentItems: z.literal(true).optional(),
});

function parseSendMail(value: unknown) {
  const parsed = sendMailSchema.safeParse(value);
  if (!parsed.success) throw denied();
  return parsed.data;
}

const listAddresses = ({ message }: z.infer<typeof sendMailSchema>) =>
  [message.toRecipients, message.ccRecipients, message.bccRecipients]
    .flatMap((list) => list ?? [])
    .map(({ emailAddress }) => emailAddress.address);

// toLowerCase maps some non-ASCII characters onto ASCII, such as the Kelvin sign onto k.
const isAscii = (address: string) => /^[\x00-\x7f]*$/.test(address);

type LeaseRules = NonNullable<ConnectorProvider["leases"]>;

/** Allows every GET the provider rules allow and, as the only write, sendMail to literal recipients. */
export const prepareMicrosoftLeaseCall: LeaseRules["prepareCall"] = ({
  method,
  url,
  dailyLimit,
  bodies,
}): StoredLeaseCall => {
  if (method === "GET") {
    const { href } = resolveMicrosoftUpstreamUrl({
      requestedUrl: parseCanonicalHttps(url),
      method,
      scopes: [],
    });
    if (href.includes("?")) throw denied();
    return { method, url: href, dailyLimit };
  }
  if (method !== "POST" || url !== sendMailUrl) throw denied();
  const allowed = new Set(
    (bodies ?? []).flatMap((body) =>
      listAddresses(parseSendMail(body)).map((address) => {
        if (!isAscii(address)) throw denied();
        // The page shows the string, Exchange parses it: only one plain address reads the same.
        if (
          address.length > 254 ||
          !/^[^\s<>,;@\x00-\x1f\x7f]+@[^\s<>,;@\x00-\x1f\x7f]+$/.test(address)
        )
          throw denied();
        return address.toLowerCase();
      }),
    ),
  );
  if (allowed.size === 0) throw denied();
  return { method, url, dailyLimit, recipients: [...allowed] };
};

/**
 * Returns the body to forward: none for GET, the strictly parsed and rewritten mail for sendMail.
 * The caller has matched `call` and applied the provider rules to the address; the only write a
 * lease stores is sendMail.
 */
export const authorizeMicrosoftLeaseRequest: LeaseRules["authorizeRequest"] = ({
  call,
  method,
  body,
}) => {
  if (method === "GET") return undefined;
  if (!body) throw denied();
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw denied();
  }
  const mail = parseSendMail(value);
  if (
    listAddresses(mail).some(
      (address) => !isAscii(address) || !call.recipients?.includes(address.toLowerCase()),
    )
  )
    throw new ConnectorError(
      "lease_recipient_denied",
      "The connection lease does not allow this mail recipient.",
      403,
    );
  return new TextEncoder().encode(JSON.stringify(mail));
};
