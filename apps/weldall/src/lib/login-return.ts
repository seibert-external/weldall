/** The login page's address that leads back to one connection setup page afterwards. */
export const setupLoginPath = (id: string) => `/login?setup=${encodeURIComponent(id)}`;

/** Where the login page sends a signed-in person: a pending connection setup, an OAuth request or home. */
export function signedInPath(query: URLSearchParams): string {
  const setup = query.get("setup");
  if (setup !== null) return /^[\w-]+$/.test(setup) ? `/connections/setup/${setup}` : "/";
  return query.size ? `/api/auth/oauth2/authorize?${query}` : "/";
}
