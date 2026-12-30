/**
 * The request of an agent service that a person left to connect an account first. It stays in this
 * tab, so that no address has to name where to go back to.
 */
const KEY = "weldall.delegation-request";

/** Without storage the person comes back by the link that they opened. */
const storage = <T>(use: (session: Storage) => T): T | null => {
  try {
    return use(window.sessionStorage);
  } catch {
    return null;
  }
};

export const rememberRequest = (request: string) =>
  storage((session) => session.setItem(KEY, request));
export const pendingRequest = () => storage((session) => session.getItem(KEY));
export const forgetRequest = () => storage((session) => session.removeItem(KEY));
