/** Grant of an agent service for an ID-JAG of the person who allowed one of its agents. */
export const AGENT_DELEGATION_GRANT = "urn:weldall:grant-type:agent-delegation";
export const AGENT_DELEGATION_FEATURE = "agent-delegation-v1";
/** `typ` of the client assertion of that grant, which no other grant accepts. */
export const DELEGATION_ASSERTION_TYP = "client-authentication+jwt";
/** `typ` of the signed request that a person opens to allow an agent. */
export const DELEGATION_REQUEST_TYP = "weldall-delegation-request+jwt";
