/** Whether the text can be the signed request in a link of an agent service. */
export const isDelegationRequest = (value: string): boolean =>
  value.length <= 6_000 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);

/**
 * Where the login page sends a signed-in person: a pending connection setup, the request of an
 * agent service, an OAuth request or home.
 */
export function signedInPath(query: URLSearchParams): string {
  const setup = query.get("setup");
  if (setup !== null) return /^[\w-]+$/.test(setup) ? `/connections/setup/${setup}` : "/";
  const delegation = query.get("delegation");
  if (delegation !== null)
    return isDelegationRequest(delegation) ? `/delegations/start?request=${delegation}` : "/";
  return query.size ? `/api/auth/oauth2/authorize?${query}` : "/";
}
