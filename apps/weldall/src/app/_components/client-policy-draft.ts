import {
  clientPolicySchema,
  defaultClientPolicySchema,
  type ClientPolicy,
  type ClientPolicyApprovalMode,
  type DefaultClientPolicy,
} from "@weldall/sdk";

/** A group's policy carries instructions; the default carries the organization's model key. */
export type ClientPolicyKind = "group" | "default";

type Toggle = "unset" | "on" | "off";

/** The form's view of a policy: every field as the text or choice the admin edits. */
export interface ClientPolicyDraft {
  approvalMode: ClientPolicyApprovalMode | "unset";
  shell: Toggle;
  ownModels: Toggle;
  sandbox: Toggle;
  /** One skill slug per line. */
  homeSkills: string;
  /** JSON object of extension name to boolean, or empty. */
  extensions: string;
  /** JSON object `{ provider, allowed: [...] }`, or empty. */
  models: string;
  instructions: string;
  modelKeyUrl: string;
  /** One host per line. */
  modelKeyHosts: string;
  modelAppUrl: string;
  /** One model id (`provider/model`) per line. */
  modelAppModels: string;
}

export type ClientPolicyDraftErrors = Partial<Record<keyof ClientPolicyDraft, string>>;

type PolicyField = Exclude<keyof ClientPolicy | keyof DefaultClientPolicy, "version">;

// Which draft field edits which policy field. Fails to compile when the SDK schema gains a
// field the form does not edit.
const DRAFT_FIELD: Record<PolicyField, keyof ClientPolicyDraft> = {
  approvalMode: "approvalMode",
  shell: "shell",
  ownModels: "ownModels",
  sandbox: "sandbox",
  homeSkills: "homeSkills",
  extensions: "extensions",
  models: "models",
  instructions: "instructions",
  modelKey: "modelKeyUrl",
  modelApp: "modelAppUrl",
};

export function draftFromPolicy(
  policy: ClientPolicy | DefaultClientPolicy | null,
): ClientPolicyDraft {
  const toggle = (value: boolean | undefined): Toggle =>
    value === undefined ? "unset" : value ? "on" : "off";
  const json = (value: unknown) => (value === undefined ? "" : JSON.stringify(value, null, 2));
  const modelKey = policy && "modelKey" in policy ? policy.modelKey : undefined;
  const modelApp = policy?.modelApp;
  return {
    approvalMode: policy?.approvalMode ?? "unset",
    shell: toggle(policy?.shell),
    ownModels: toggle(policy?.ownModels),
    sandbox: toggle(policy?.sandbox),
    homeSkills: (policy?.homeSkills ?? []).join("\n"),
    extensions: json(policy?.extensions),
    models: json(policy?.models),
    instructions: policy && "instructions" in policy ? (policy.instructions ?? "") : "",
    modelKeyUrl: modelKey?.url ?? "",
    modelKeyHosts: (modelKey?.hosts ?? []).join("\n"),
    modelAppUrl: modelApp && "url" in modelApp ? (modelApp.url ?? "") : "",
    modelAppModels: (modelApp?.models ?? []).join("\n"),
  };
}

/**
 * Builds the policy the server stores, validated with the same SDK schema IaC uses. A field the
 * admin did not touch keeps its stored value, so values the form cannot tell apart (an empty
 * `homeSkills` list and no list) survive an unrelated edit. A draft with no field set is `null`,
 * which clears the stored policy.
 */
export function policyFromDraft(
  kind: ClientPolicyKind,
  draft: ClientPolicyDraft,
  stored: ClientPolicy | DefaultClientPolicy | null,
): { policy: ClientPolicy | DefaultClientPolicy | null } | { errors: ClientPolicyDraftErrors } {
  const errors: ClientPolicyDraftErrors = {};
  const candidate: Record<string, unknown> = { version: 1 };
  if (draft.approvalMode !== "unset") candidate.approvalMode = draft.approvalMode;
  if (draft.shell !== "unset") candidate.shell = draft.shell === "on";
  if (draft.ownModels !== "unset") candidate.ownModels = draft.ownModels === "on";
  if (draft.sandbox !== "unset") candidate.sandbox = draft.sandbox === "on";
  const skills = lines(draft.homeSkills);
  if (skills.length) candidate.homeSkills = skills;
  for (const field of ["extensions", "models"] as const) {
    if (!draft[field].trim()) continue;
    try {
      candidate[field] = JSON.parse(draft[field]);
    } catch {
      errors[field] = "Enter valid JSON or leave the field empty.";
    }
  }
  if (kind === "group" && draft.instructions.trim()) candidate.instructions = draft.instructions;
  const hosts = lines(draft.modelKeyHosts);
  if (kind === "default" && (draft.modelKeyUrl.trim() || hosts.length))
    candidate.modelKey = { url: draft.modelKeyUrl.trim(), hosts };
  const modelAppModels = lines(draft.modelAppModels);
  const modelAppUrl = draft.modelAppUrl.trim();
  if (kind === "group" ? modelAppModels.length : modelAppUrl || modelAppModels.length)
    candidate.modelApp =
      kind === "group"
        ? { models: modelAppModels }
        : { url: modelAppUrl, ...(modelAppModels.length ? { models: modelAppModels } : {}) };
  const storedDraft = draftFromPolicy(stored);
  const storedFields: Record<string, unknown> = stored ?? {};
  for (const [field, key] of Object.entries(DRAFT_FIELD)) {
    const keys =
      field === "modelKey"
        ? (["modelKeyUrl", "modelKeyHosts"] as const)
        : field === "modelApp"
          ? (["modelAppUrl", "modelAppModels"] as const)
          : [key];
    if (keys.some((name) => draft[name] !== storedDraft[name]) || !(field in storedFields))
      continue;
    candidate[field] = storedFields[field];
    delete errors[key];
  }
  if (Object.keys(errors).length) return { errors };
  if (Object.keys(candidate).length === 1) return { policy: null };

  const schema = kind === "group" ? clientPolicySchema : defaultClientPolicySchema;
  const parsed = schema.safeParse(candidate);
  if (parsed.success) return { policy: parsed.data };
  for (const issue of parsed.error.issues) {
    const [field, child] = issue.path;
    const key =
      field === "modelKey" && child === "hosts"
        ? "modelKeyHosts"
        : field === "modelApp" && child === "models"
          ? "modelAppModels"
          : DRAFT_FIELD[field as PolicyField];
    if (!key || errors[key]) continue;
    const where = issue.path.slice(1).join(".");
    errors[key] = where ? `${where}: ${issue.message}` : issue.message;
  }
  return { errors };
}

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** A form validator: one summary message; the fields show the details. */
export function validatePolicyDraft(
  kind: ClientPolicyKind,
  draft: ClientPolicyDraft,
  stored: ClientPolicy | DefaultClientPolicy | null,
): string | undefined {
  return "errors" in policyFromDraft(kind, draft, stored) ? "Fix the client policy." : undefined;
}
