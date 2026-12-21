import { GROUPS_CHECK_SCOPE_KEY, GROUPS_LIST_SCOPE_KEY } from "@weldall/db";
import { WeldallAuthError } from "@weldall/sdk";
import { z } from "zod";
import {
  checkDirectoryGroupMemberships,
  DirectoryGroupError,
  findDirectoryGroups,
  type DirectoryGroupQuery,
} from "../group-providers/directory-groups";
import { policyEmailFor } from "../policy/person-identity";
import { loggedOauthErrorResponse, retryLaterResponse } from "./error-response";
import { authenticateWeldallMachineApiRequest } from "./machine-api";
import {
  PERSON_IDENTITY_REQUIREMENT,
  personIdentityFields,
  readMachineJsonBody,
  withPersonIdentity,
} from "./machine-request-body";

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;
const MAX_RESOLVED_IDS = 50;
const MAX_CHECKED_GROUPS = 100;
// 100 groups with 191-character IDs need about 24 KB.
const MAX_CHECK_BODY_BYTES = 32 * 1024;
const LIST_PARAMETERS = new Set(["q", "limit", "providerKey", "ids"]);
const controlCharacters = /[\u0000-\u001f\u007f]/;
const noStore = { "cache-control": "no-store", pragma: "no-cache" };

const providerKeySchema = z.string().min(1).max(120);
const groupIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(191)
  .refine((value) => !controlCharacters.test(value));
const groupRefSchema = z.strictObject({ providerKey: providerKeySchema, groupId: groupIdSchema });
const groupRefKey = ({ providerKey, groupId }: z.infer<typeof groupRefSchema>) =>
  `${providerKey}\u0000${groupId}`;

const checkBodySchema = z
  .strictObject({
    ...personIdentityFields,
    groups: z.array(groupRefSchema).min(1).max(MAX_CHECKED_GROUPS),
  })
  .refine(({ groups }) => new Set(groups.map(groupRefKey)).size === groups.length, {
    message: "groups must be unique",
    path: ["groups"],
  })
  .transform(withPersonIdentity);

/** `GET /api/directory/v1/list-groups`: search, list or resolve directory groups. */
export async function listGroupsApi(request: Request): Promise<Response> {
  try {
    await authenticateWeldallMachineApiRequest(request, GROUPS_LIST_SCOPE_KEY);
    const result = await findDirectoryGroups(listQuery(new URL(request.url).searchParams));
    return Response.json(result, { headers: noStore });
  } catch (error) {
    return groupApiErrorResponse(error);
  }
}

/** `POST /api/authorization/v1/check-groups`: is this person a member of these groups? */
export async function checkGroupsApi(request: Request): Promise<Response> {
  try {
    await authenticateWeldallMachineApiRequest(request, GROUPS_CHECK_SCOPE_KEY);
    const parsed = checkBodySchema.safeParse(
      await readMachineJsonBody(request, MAX_CHECK_BODY_BYTES),
    );
    if (!parsed.success) {
      throw invalidRequest(
        `${PERSON_IDENTITY_REQUIREMENT} and 1 to ${MAX_CHECKED_GROUPS} unique groups are required`,
      );
    }
    const normalizedEmail = await policyEmailFor(parsed.data.identity);
    if (!normalizedEmail) {
      throw new WeldallAuthError("not_found", "subject was not found", 404);
    }
    const result = await checkDirectoryGroupMemberships(normalizedEmail, parsed.data.groups);
    return Response.json(
      { ...result, evaluatedAt: new Date().toISOString() },
      { headers: noStore },
    );
  } catch (error) {
    return groupApiErrorResponse(error);
  }
}

/** Exactly one mode: `ids` resolves stored references; otherwise `q` searches, or its absence lists. */
function listQuery(params: URLSearchParams): DirectoryGroupQuery {
  const names = [...params.keys()];
  if (names.some((name) => !LIST_PARAMETERS.has(name))) {
    throw invalidRequest("unknown query parameter");
  }
  if (["q", "limit", "providerKey"].some((name) => params.getAll(name).length > 1)) {
    throw invalidRequest("q, limit and providerKey may each appear once");
  }
  const ids = params.getAll("ids");
  if (ids.length > 0) {
    if (["q", "limit", "providerKey"].some((name) => params.has(name))) {
      throw invalidRequest("ids cannot be combined with q, limit or providerKey");
    }
    return { kind: "resolve", groups: groupRefsFromIds(ids) };
  }
  const providerKey = params.get("providerKey");
  return {
    kind: "search",
    query: searchText(params.get("q")),
    limit: listLimit(params.get("limit")),
    ...(providerKey === null ? {} : { providerKey }),
  };
}

function groupRefsFromIds(ids: string[]) {
  const groups = ids.map((value) => {
    const separator = value.indexOf(":");
    return groupRefSchema.safeParse({
      providerKey: value.slice(0, Math.max(0, separator)),
      groupId: separator < 0 ? "" : value.slice(separator + 1),
    });
  });
  const parsed = groups.flatMap((group) => (group.success ? [group.data] : []));
  if (
    parsed.length !== ids.length ||
    parsed.length > MAX_RESOLVED_IDS ||
    new Set(parsed.map(groupRefKey)).size !== parsed.length
  ) {
    throw invalidRequest(
      `ids must hold 1 to ${MAX_RESOLVED_IDS} unique entries of the form providerKey:groupId`,
    );
  }
  return parsed;
}

/** The search text, or "" to list a provider's first groups. */
function searchText(raw: string | null): string {
  if (raw === null) return "";
  const query = raw.trim();
  if (query.length < 2 || query.length > 100) {
    throw invalidRequest("q must contain 2 to 100 characters");
  }
  if (controlCharacters.test(query)) throw invalidRequest("q must not contain control characters");
  return query;
}

function listLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_LIST_LIMIT;
  const limit = /^\d{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(limit >= 1 && limit <= MAX_LIST_LIMIT)) {
    throw invalidRequest(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
  }
  return limit;
}

function invalidRequest(description: string): WeldallAuthError {
  return new WeldallAuthError("invalid_request", description);
}

function groupApiErrorResponse(error: unknown): Response {
  if (error instanceof DirectoryGroupError) {
    return error.code === "UNKNOWN_PROVIDER"
      ? loggedOauthErrorResponse(invalidRequest("unknown group provider"))
      : retryLaterResponse("group providers cannot be evaluated authoritatively");
  }
  return loggedOauthErrorResponse(error);
}
