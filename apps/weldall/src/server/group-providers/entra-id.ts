import { createHash } from "node:crypto";
import { z } from "zod";
import { entraObjectIdSchema } from "../domain/secret-primitive-contracts";
import { GroupProviderRequestError, readBoundedBody } from "./management-api-v1";
import type {
  GroupProviderAdapter,
  GroupProviderGroup,
  GroupProviderUser,
  GroupProviderUserSummary,
} from "./types";

const GRAPH = "https://graph.microsoft.com/v1.0";
const LOGIN = "https://login.microsoftonline.com";
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_GROUPS = 10_000;
const REQUEST_TIMEOUT_MS = 5_000;
// Graph allows at most 15 values in an `in` filter.
const MAX_IDS_PER_FILTER = 15;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

const graphGroupSchema = z.object({
  id: entraObjectIdSchema,
  displayName: z.string().trim().max(256).nullable().optional(),
  description: z.string().trim().nullable().optional(),
});
const graphUserSchema = z.object({
  id: entraObjectIdSchema,
  mail: z.string().email().max(320),
  accountEnabled: z.boolean().nullable().optional(),
  userType: z.string().nullable().optional(),
  creationType: z.string().nullable().optional(),
});
const page = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    value: z.array(item),
    "@odata.nextLink": z.string().optional(),
    "@odata.count": z.number().int().nonnegative().optional(),
  });
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().int().positive(),
});

export interface EntraIdConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

// Only the Graph access token is kept here; memberships are cached in policy/resources.ts.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Reads groups and transitive memberships of one Entra ID tenant through Microsoft Graph (app-only). */
export class EntraIdAdapter implements GroupProviderAdapter {
  constructor(
    private readonly config: EntraIdConfig,
    private readonly request: typeof fetch = fetch,
  ) {}

  async searchGroups(query: string, limit: number): Promise<GroupProviderGroup[]> {
    const top = Math.max(1, Math.min(limit, 100));
    const term = query.replace(/["\\]/g, " ").trim();
    const params = new URLSearchParams({ $select: "id,displayName,description", $top: `${top}` });
    if (term) params.set("$search", `"displayName:${term}"`);
    const result = page(graphGroupSchema).parse(
      await this.graph(`/groups?${params}`, { advanced: Boolean(term) }),
    );
    return result.value.map(mapGroup);
  }

  async getGroups(groupIds: string[]): Promise<GroupProviderGroup[]> {
    if (groupIds.length > 100) throw new GroupProviderRequestError("request_limit");
    // A value that is not an object ID cannot name an Entra group; it simply resolves to nothing.
    const ids = [
      ...new Set(groupIds.flatMap((id) => entraObjectIdSchema.safeParse(id).data ?? [])),
    ];
    const found: GroupProviderGroup[] = [];
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_FILTER) {
      const chunk = ids.slice(i, i + MAX_IDS_PER_FILTER);
      const params = new URLSearchParams({
        $filter: `id in (${chunk.map((id) => `'${id}'`).join(",")})`,
        $select: "id,displayName,description",
      });
      found.push(
        ...page(graphGroupSchema)
          .parse(await this.graph(`/groups?${params}`))
          .value.map(mapGroup),
      );
    }
    const byId = new Map(found.map((group) => [group.id, group]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async getGroup(groupId: string): Promise<GroupProviderGroup> {
    const id = entraObjectIdSchema.safeParse(groupId).data;
    if (!id) throw new GroupProviderRequestError("http_404");
    const group = graphGroupSchema.parse(
      await this.graph(`/groups/${id}?$select=id,displayName,description`),
    );
    if (group.id !== id) throw new GroupProviderRequestError("group_identity_mismatch");
    return mapGroup(group);
  }

  async testConnection(): Promise<{ groupCount: number }> {
    const result = page(graphGroupSchema.pick({ id: true })).parse(
      await this.graph("/groups?$select=id&$top=1&$count=true", { advanced: true }),
    );
    return { groupCount: result["@odata.count"] ?? result.value.length };
  }

  async findUserByEmail(email: string): Promise<GroupProviderUserSummary | null> {
    const normalizedEmail = normalizeEmail(email);
    const params = new URLSearchParams({
      $filter: `mail eq '${normalizedEmail.replaceAll("'", "''")}'`,
      $select: "id,mail,accountEnabled,userType,creationType",
      $top: "2",
    });
    const result = page(graphUserSchema).parse(await this.graph(`/users?${params}`));
    if (result.value.length === 0) return null;
    if (result.value.length !== 1) throw new GroupProviderRequestError("ambiguous_user");
    const user = mapUser(result.value[0]!);
    if (user.email !== normalizedEmail) throw new GroupProviderRequestError("user_email_mismatch");
    return user;
  }

  async getUser(userId: string): Promise<GroupProviderUser> {
    const id = entraObjectIdSchema.safeParse(userId).data;
    if (!id) throw new GroupProviderRequestError("http_404");
    const user = mapUser(
      graphUserSchema.parse(
        await this.graph(`/users/${id}?$select=id,mail,accountEnabled,userType,creationType`),
      ),
    );
    // Transitive membership resolves nested groups; the cast drops directory roles and units.
    // No advanced query here: its index can lag, and a removed member must lose scopes at once.
    const groupIds = new Set<string>();
    let next: string | undefined =
      `${GRAPH}/users/${id}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`;
    while (next) {
      const result = page(graphGroupSchema.pick({ id: true })).parse(await this.graph(next));
      for (const group of result.value) groupIds.add(group.id);
      if (groupIds.size > MAX_GROUPS) throw new GroupProviderRequestError("group_limit");
      next = result["@odata.nextLink"];
    }
    return { ...user, groupIds: [...groupIds] };
  }

  private async graph(pathOrLink: string, options: { advanced?: boolean } = {}): Promise<unknown> {
    const url = pathOrLink.startsWith("https://") ? pathOrLink : `${GRAPH}${pathOrLink}`;
    if (!url.startsWith(`${GRAPH}/`)) throw new GroupProviderRequestError("unexpected_link");
    const key = cacheKey(this.config);
    const result = await this.send(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${await this.accessToken(key)}`,
        Accept: "application/json",
        ...(options.advanced ? { ConsistencyLevel: "eventual" } : {}),
      },
    });
    // A revoked consent or deleted secret must not stay cached until the token expires.
    if (result.status === 401) tokenCache.delete(key);
    if (!result.ok) throw new GroupProviderRequestError(`http_${result.status}`);
    return result.body;
  }

  private async accessToken(key: string): Promise<string> {
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.token;
    const response = await this.send(`${LOGIN}/${this.config.tenantId}/oauth2/v2.0/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        scope: "https://graph.microsoft.com/.default",
      }),
    });
    if (!response.ok) throw new GroupProviderRequestError(`token_http_${response.status}`);
    const token = tokenResponseSchema.parse(response.body);
    tokenCache.set(key, {
      token: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1000,
    });
    return token.access_token;
  }

  /** One request, with the body read inside the same 5 s budget. Error bodies are not read. */
  private async send(
    url: string,
    init: RequestInit,
  ): Promise<{ ok: boolean; status: number; body: unknown }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.request(url, {
        ...init,
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new GroupProviderRequestError("redirect");
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, status: response.status, body: undefined };
      }
      return { ok: true, status: response.status, body: await readJson(response) };
    } catch (error) {
      if (error instanceof GroupProviderRequestError) throw error;
      throw new GroupProviderRequestError(error instanceof DOMException ? "timeout" : "transport");
    } finally {
      clearTimeout(timeout);
    }
  }
}

async function readJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.startsWith("application/json")) {
    throw new GroupProviderRequestError("content_type");
  }
  const bytes = await readBoundedBody(response, MAX_RESPONSE_BYTES);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new GroupProviderRequestError("invalid_json");
  }
}

function cacheKey(config: EntraIdConfig): string {
  const secret = createHash("sha256").update(config.clientSecret).digest("base64url");
  return `${config.tenantId}\0${config.clientId}\0${secret}`;
}

/** An Entra group ID as Graph reports it (lowercase); a value that is no object ID stays as is. */
export function canonicalEntraGroupId(groupId: string): string {
  return entraObjectIdSchema.safeParse(groupId).data ?? groupId;
}

function mapGroup(group: z.infer<typeof graphGroupSchema>): GroupProviderGroup {
  return {
    id: group.id,
    name: group.displayName || group.id,
    ...(group.description ? { description: group.description.slice(0, 2_000) } : {}),
  };
}

function mapUser(user: z.infer<typeof graphUserSchema>): GroupProviderUserSummary {
  // Entra sign-in refuses B2B accounts, and invited accounts can carry userType Member, so
  // both checks are needed for groups to grant nothing that sign-in would refuse.
  const guest = user.userType === "Guest" || user.creationType === "Invitation";
  const member = user.userType === "Member" && !guest;
  // Entra leaves the userType of old accounts empty. They do not count as members, but a disabled
  // one is no guest either: somebody disabled the account.
  const external = guest || (!member && user.accountEnabled !== false);
  return {
    id: user.id,
    email: normalizeEmail(user.mail),
    active: user.accountEnabled === true && member,
    ...(external ? { external } : {}),
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
