import { z } from "zod";

/** Ordered from least to most permissive. */
export const CLIENT_POLICY_APPROVAL_MODES = ["chat", "approve", "smart_approve", "auto"] as const;
export type ClientPolicyApprovalMode = (typeof CLIENT_POLICY_APPROVAL_MODES)[number];

/** A model with its context limit in tokens and whether it reads images. */
const modelSchema = z
  .object({
    name: z.string().min(1).max(200),
    context_limit: z.number().int().positive(),
    supports_vision: z.boolean(),
  })
  .strict();

const modelListSchema = z.array(modelSchema).min(1).max(200);

const policyFields = {
  version: z.literal(1),
  approvalMode: z.enum(CLIENT_POLICY_APPROVAL_MODES).optional(),
  extensions: z
    .record(z.string().min(1).max(100), z.boolean())
    .refine((value) => Object.keys(value).length <= 100, "At most 100 extensions.")
    .optional(),
  shell: z.boolean().optional(),
  sandbox: z.boolean().optional(),
  /** Whether the client offers suggested replies after each answer, at one extra model call each round. */
  replySuggestions: z.boolean().optional(),
  models: z
    .object({
      provider: z.string().min(1).max(100),
      allowed: modelListSchema,
    })
    .strict()
    .optional(),
  /** Skill slugs the client pins on its home screen, in order. It skips slugs the user lacks. */
  homeSkills: z
    .array(z.string().min(1).max(200))
    .max(50)
    .refine((slugs) => new Set(slugs).size === slugs.length, "Duplicate skill slugs.")
    .optional(),
};

/** A lower-case DNS name or IPv4 address: no scheme, port or path. */
const hostname = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/);

/** Where the client fetches the user's personal model key. Organization-wide only. Superseded by
 * `modelAccess`; still accepted so stored policies and manifests stay valid. */
const modelKeySchema = z
  .object({ url: z.string().max(2000), hosts: z.array(hostname).min(1).max(20) })
  .strict()
  .superRefine(({ url, hosts }, context) => {
    const parsed = URL.canParse(url) ? new URL(url) : null;
    if (parsed?.protocol !== "https:")
      context.addIssue({
        code: "custom",
        path: ["url"],
        message: "Must be an absolute https URL.",
      });
    else if (!hosts.includes(parsed.hostname))
      context.addIssue({ code: "custom", path: ["url"], message: "Host must be one of hosts." });
  });

export type ModelKey = z.infer<typeof modelKeySchema>;

/** An absolute https URL without user info, query, fragment or percent-encoding, which
 * `weldall request` refuses. */
const httpsUrl = z
  .string()
  .max(2000)
  .refine((value) => {
    const url = URL.canParse(value) ? new URL(value) : null;
    return (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !url.pathname.includes("%")
    );
  }, "Must be an https URL without user info, query, fragment or percent-encoding.");

const modelAppAccessSchema = z
  .object({
    /** The model app's origin. It lists the models and issues short-lived credentials. */
    app: z
      .string()
      .max(2000)
      .refine(
        (value) =>
          URL.canParse(value) &&
          new URL(value).protocol === "https:" &&
          value === new URL(value).origin,
        "Must be an https origin without a path.",
      ),
  })
  .strict();

const endpointAccessSchema = z
  .object({
    /** The API base the client appends paths such as `/chat/completions` to. */
    endpoint: httpsUrl,
    api: z.enum(["openai", "anthropic"]),
    /** The header that carries the key as it is. Without it: `Authorization: Bearer <key>`. */
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,100}$/, "Must be an HTTP header name.")
      .optional(),
    /**
     * `user`: each person enters their own key in the client. A route: the client gets the
     * person's key with `weldall request -X POST --scope <scope> <route>`.
     */
    credential: z.union([
      z.literal("user"),
      z
        .object({
          route: httpsUrl,
          scope: z
            .string()
            .max(160)
            .regex(/^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/, "Must be a scope key."),
        })
        .strict(),
    ]),
    /**
     * The name of the provider the client sets up for this endpoint, and its models. They are
     * offered beside every other model the person may choose; `models` restricts the choice.
     * Without them the client takes both from `models`.
     */
    provider: z.string().min(1).max(100).optional(),
    models: modelListSchema.optional(),
  })
  .strict()
  .refine(({ provider, models }) => (provider === undefined) === (models === undefined), {
    path: ["provider"],
    message: "Set provider and models together.",
  });

/**
 * How the client reaches the organization's models. Organization-wide only. Never holds a
 * credential: everyone can read their policy.
 */
export const modelAccessSchema = z.unknown().transform((value, context) => {
  // Picked by key instead of a union so that errors name the fields of the form meant.
  const schema =
    typeof value === "object" && value !== null && "app" in value
      ? modelAppAccessSchema
      : endpointAccessSchema;
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues)
    context.addIssue({ code: "custom", path: issue.path, message: issue.message });
  return z.NEVER;
});

export type ModelAccess =
  z.infer<typeof modelAppAccessSchema> | z.infer<typeof endpointAccessSchema>;

/** The launcher route and scope that clients before `modelAccess` know. */
const LEGACY_KEY_PATH = "/launcher/v1/weldall";
const LEGACY_KEY_SCOPE = "llm-proxy:key";

/**
 * The `modelKey` that clients before `modelAccess` read, when they would reach the same model
 * with it: an OpenAI endpoint at `<route origin>/v1` with the default header, and a key route on
 * the launcher path with its scope. Otherwise `undefined`.
 */
export function legacyModelKeyFor(access: ModelAccess): ModelKey | undefined {
  if (!("endpoint" in access) || access.api !== "openai" || access.header) return undefined;
  if (typeof access.credential !== "object" || access.credential.scope !== LEGACY_KEY_SCOPE)
    return undefined;
  const route = new URL(access.credential.route);
  const onLauncherPath =
    route.pathname === LEGACY_KEY_PATH || route.pathname.startsWith(`${LEGACY_KEY_PATH}/`);
  const endpoint = new URL(access.endpoint);
  if (!onLauncherPath || endpoint.origin !== route.origin || !/^\/v1\/?$/.test(endpoint.pathname))
    return undefined;
  return { url: access.credential.route, hosts: [route.hostname] };
}

/**
 * A stored `modelKey` as the `modelAccess` it stands for, by the old clients' fixed conventions,
 * or `undefined` when its URL is not a valid key route.
 */
export function modelAccessFromModelKey(modelKey: ModelKey): ModelAccess | undefined {
  const access = endpointAccessSchema.safeParse({
    endpoint: `${new URL(modelKey.url).origin}/v1`,
    api: "openai",
    credential: { route: modelKey.url, scope: LEGACY_KEY_SCOPE },
  });
  return access.success ? access.data : undefined;
}

/**
 * Whether a restricting `models` list leaves the endpoint's own models choosable: it names the
 * endpoint's provider and allows each of its models. True when either side is absent.
 */
export function endpointModelsFit(
  modelAccess: ModelAccess | undefined,
  models: { provider: string; allowed: { name: string }[] } | undefined,
): boolean {
  if (!modelAccess || !("provider" in modelAccess) || !modelAccess.provider || !models) return true;
  return (
    models.provider === modelAccess.provider &&
    (modelAccess.models ?? []).every((offered) =>
      models.allowed.some((allowed) => allowed.name === offered.name),
    )
  );
}

/** A group's client policy. Only groups carry instructions. */
export const clientPolicySchema = z
  .object({ ...policyFields, instructions: z.string().max(100_000).optional() })
  .strict();

/** The organization's default client policy (the IaC `cli.policy` block). */
export const defaultClientPolicySchema = z
  .object({
    ...policyFields,
    modelAccess: modelAccessSchema.optional(),
    modelKey: modelKeySchema.optional(),
  })
  .strict()
  .refine((policy) => !(policy.modelAccess && policy.modelKey), {
    path: ["modelKey"],
    message: "Set modelAccess or modelKey, not both. modelAccess replaces modelKey.",
  })
  .refine(({ modelAccess, models }) => endpointModelsFit(modelAccess, models), {
    path: ["models"],
    message:
      "Must name the provider of modelAccess and allow each of its models, or people could not choose them.",
  });

export type ClientPolicy = z.infer<typeof clientPolicySchema>;
export type DefaultClientPolicy = z.infer<typeof defaultClientPolicySchema>;
/** The merged policy as served: group fields plus the default's organization-wide model access. */
export type ClientPolicyWithoutInstructions = Omit<ClientPolicy, "instructions"> &
  Pick<DefaultClientPolicy, "modelAccess" | "modelKey">;
