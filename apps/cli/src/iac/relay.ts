/** Optional fields of a connector whose OAuth client is shared through a callback relay. */
export const relayFields = ["redirectUri", "allowedEmailDomains"];

/** True when a present `redirectUri` or `allowedEmailDomains` does not match the server's rules. */
export function invalidRelayFields(value: Record<string, unknown>) {
  return (
    (value.redirectUri !== undefined &&
      (typeof value.redirectUri !== "string" ||
        value.redirectUri.length > 2000 ||
        URL.parse(value.redirectUri)?.protocol !== "https:")) ||
    (value.allowedEmailDomains !== undefined &&
      (!Array.isArray(value.allowedEmailDomains) ||
        !value.allowedEmailDomains.length ||
        value.allowedEmailDomains.length > 50 ||
        value.allowedEmailDomains.some(
          (domain) =>
            typeof domain !== "string" ||
            domain.length > 253 ||
            !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain),
        )))
  );
}
