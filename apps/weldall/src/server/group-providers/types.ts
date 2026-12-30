export type GroupProviderAdapterType = "management-api-v1" | "entra-id";

export interface GroupProviderGroup {
  id: string;
  name: string;
  description?: string;
}

export interface GroupProviderUserSummary {
  id: string;
  email: string;
  active: boolean;
  /**
   * Set when `active: false` does not mean that anyone disabled the account: a guest, whose home is
   * another directory, or an enabled account that the directory does not call a member.
   */
  external?: true;
  /** Absolute HTTPS avatar URL reported by the provider, when it reports a usable one. */
  avatarUrl?: string;
}

export interface GroupProviderUser extends GroupProviderUserSummary {
  groupIds: string[];
}

export interface GroupProviderAdapter {
  searchGroups(query: string, limit: number): Promise<GroupProviderGroup[]>;
  getGroups(groupIds: string[]): Promise<GroupProviderGroup[]>;
  getGroup(groupId: string): Promise<GroupProviderGroup>;
  testConnection(): Promise<{ groupCount: number }>;
  findUserByEmail(email: string): Promise<GroupProviderUserSummary | null>;
  getUser(userId: string): Promise<GroupProviderUser>;
}

export type GroupProviderAdapterConfig =
  | { adapterType: "management-api-v1"; baseUrl: string; token: string }
  | { adapterType: "entra-id"; tenantId: string; clientId: string; token: string };
