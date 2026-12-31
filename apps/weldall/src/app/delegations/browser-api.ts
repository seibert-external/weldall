import type { DelegationReason } from "@/server/delegations/audit-metadata";

/** The refusals of the browser API in the words of these pages. */
const refusals: Record<DelegationReason, string> & Record<string, string> = {
  invalid_request: "This link is not valid. Ask the service that runs the agent for a new one.",
  forbidden: "This link was made for another person.",
  request_expired: "This request has expired. Ask the service that runs the agent for a new link.",
  conflict: "This request was already decided. Reload this page to see how.",
  not_found: "There is no such request for the person signed in here.",
  unauthorized: "Your session has ended. Sign in to Weldall again.",
  sign_in_again:
    "Weldall cannot tell which account this session belongs to. Sign in to Weldall again.",
  service_stopped:
    "An administrator has stopped this for now. Try again later, or ask your administrator.",
  delegation_ended:
    "This permission has ended. Ask the service that runs the agent for a new link.",
  confirmation_required: "You have not allowed this agent yet.",
  not_delegable:
    "Something this agent asks for is not open for agents of this service, or was opened differently since. Ask the service for a new link, or ask your administrator.",
  right_withdrawn:
    "You do not hold everything this agent asks for. Ask your administrator for what is missing.",
  directory_unavailable:
    "Weldall cannot check your rights at the moment. Try again in a few minutes.",
  connection_changed: "Your connections have changed. Reload this page and choose again.",
  connection_required: "Choose a connection for every service listed above.",
  rate_limit: "You started too many connections. Wait ten minutes, then try again.",
};

/** A refused request; `message` is what the person reads. */
export class Refusal extends Error {
  constructor(
    readonly code: string,
    /** The server's own words, where they say more than the message. */
    readonly detail?: string,
  ) {
    super(
      Object.hasOwn(refusals, code)
        ? refusals[code]
        : "Weldall gave no answer. Reload this page to try again.",
    );
  }
}

/** Sends one request of the signed-in person to Weldall's browser API. */
export async function send<T>(url: string, body: object = {}): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-weldall-csrf": "1" },
    body: JSON.stringify(body),
  }).catch(() => null);
  const value = await response?.json().catch(() => null);
  if (response?.ok && value) return value;
  const code = String(value?.error);
  // Only here the server knows something that helps: which right is missing.
  throw new Refusal(code, code === "right_withdrawn" ? value.error_description : undefined);
}
