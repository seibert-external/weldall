import type { ReactNode } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { siAtlassian, siGoogle } from "simple-icons";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { WELDALL_ISSUER } from "@/server/oauth/constants";
import {
  onboardingState,
  type OnboardingState,
  type ProviderType,
} from "@/server/onboarding/state";
import { DirectoryHeader } from "../_components/directory-header";
import { DirectoryUserMenu } from "../_components/directory-user-menu";
import { directoryMenu } from "../_components/directory-menu";
import { CopyValue } from "./copy-value";
import { RefreshOnFocus } from "./refresh-on-focus";

export const dynamic = "force-dynamic";

/** Both Atlassian connector types read the same systems, so the page treats them as one. */
type Provider = "atlassian" | "microsoft" | "google" | "mcp";
const providerOf = (type: ProviderType): Provider =>
  type === "atlassian-mcp" ? "atlassian" : type;

const providers: Record<Provider, { label: string; topics: string[]; question: string }> = {
  microsoft: {
    label: "Microsoft 365",
    topics: ["mail", "calendar"],
    question: "What is on my calendar this week, and what should I prepare for?",
  },
  atlassian: {
    label: "Atlassian",
    topics: ["Confluence", "Jira"],
    question: "Summarize what changed in Confluence this week.",
  },
  google: {
    label: "Google Workspace",
    topics: ["mail", "calendar", "Drive"],
    question: "Summarize my unread emails from today.",
  },
  // A generic MCP server's topics depend on the server, so its admin-given name stands alone.
  mcp: {
    label: "MCP server",
    topics: [],
    question: "Which tools from my connected systems can you use?",
  },
};
const setupDocs = "https://docs.weldall.ai/weldall-setup/";
/** Only the current step's main action is a primary button. */
type Variant = "primary" | "secondary";
type Step = { key: string; title: string; checked: boolean; body: (variant: Variant) => ReactNode };

/** An own Atlassian app is the classic Cloud connector, not Rovo MCP. */
const ownAppLabel = (type: OnboardingState["redirectUrls"][number]["type"]) =>
  type === "atlassian" ? "Atlassian Cloud" : providers[type].label;

/**
 * The way from a fresh sign-in to the first answer, derived from instance state
 * (`onboardingState`): admins get one card for the organization's systems, and everyone the
 * same three steps: install the app, connect one account, ask a first question. Admin rows and
 * redirect URLs never reach anyone else, because the state omits them.
 */
export default async function StartPage() {
  const [logoUrls, session] = await Promise.all([
    getEffectiveCliLogoUrls(),
    auth.api.getSession({ headers: await headers() }),
  ]);
  if (!session?.user.email) redirect("/login");

  const { user } = session;
  const [state, menu] = await Promise.all([
    onboardingState({ id: user.id, email: user.email }),
    directoryMenu(user.email),
  ]);
  const usable = state.connectors.filter((connector) => connector.usable);
  const connected = usable.some((connector) => connector.connectedByMe);
  const configured = state.connectors.some((connector) => connector.enabled);
  // On an empty instance the admin card is the main task, so no step gets the primary action.
  const adminFirst = state.isAdmin && !configured;
  // Only systems the instance has: for non-admins these are the usable ones.
  const topics = [
    ...new Set(
      state.connectors
        .filter((connector) => connector.enabled)
        .flatMap((connector) => providers[providerOf(connector.type)].topics),
    ),
  ];
  const firstProvider = providerOf(
    (usable.find((connector) => connector.connectedByMe) ?? usable[0])?.type ?? "microsoft",
  );

  const steps: Step[] = [
    {
      key: "app",
      title: "Install the app and sign in",
      checked: state.clientSignedIn,
      body: (variant) => <AppStep state={state} variant={variant} />,
    },
    {
      key: "connect",
      title: "Connect one account",
      checked: connected,
      body: () => <ConnectStep state={state} />,
    },
    {
      key: "ask",
      title: "Ask your first question",
      checked: false,
      body: (variant) =>
        usable.length ? (
          <ChatPreview provider={firstProvider} variant={variant} />
        ) : (
          <p>An example question appears here once a system is ready for you.</p>
        ),
    },
  ];
  const currentIndex = adminFirst ? -1 : steps.findIndex((step) => !step.checked);

  return (
    <div className="public-page">
      <RefreshOnFocus />
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <div className="start-page">
          <header className="start-intro">
            <h1>Get started with Weldall</h1>
            <p>
              Ask Weldall about your own {topics.length ? joinList(topics) : "systems"}, right from
              the desktop app.
            </p>
            {state.done || !state.canUseApp ? null : (
              <p className="start-mobile-note">
                The Weldall app runs on your computer, so the next steps happen there.
              </p>
            )}
          </header>
          {state.isAdmin ? (
            <SystemsCard state={state} connected={connected} configured={configured} />
          ) : null}
          {state.canUseApp ? (
            <ol className="start-steps">
              {steps.map((step, index) => (
                <StepItem
                  key={step.key}
                  current={index === currentIndex}
                  number={index + 1}
                  step={step}
                />
              ))}
            </ol>
          ) : (
            <Card padding={6}>
              <h2 className="start-title-large">Your account can&apos;t use the Weldall app yet</h2>
              <p className="start-no-access">
                {state.isAdmin
                  ? "Assign yourself the weldall:login scope to try it yourself."
                  : "Ask your admin for access."}
              </p>
            </Card>
          )}
        </div>
      </main>
    </div>
  );
}

/** The current step is a large open card; the others are compact rows that fold open. */
function StepItem({ step, number, current }: { step: Step; number: number; current: boolean }) {
  const marker = (
    <span className="start-marker" aria-hidden="true">
      {step.checked ? <Icon icon="check" size="sm" /> : number}
    </span>
  );
  if (current) {
    return (
      <li data-status="current" data-step={step.key}>
        <Card padding={6}>
          <div className="start-step-head">
            {marker}
            <h2 className="start-title-large">{step.title}</h2>
            <Badge label="Next step" />
          </div>
          <div className="start-step-body">{step.body("primary")}</div>
        </Card>
      </li>
    );
  }
  return (
    <li data-status={step.checked ? "done" : "coming"} data-step={step.key}>
      <Card padding={4}>
        <details className="start-row">
          <summary className="start-step-head">
            {marker}
            <h2 className="start-title">{step.title}</h2>
            <Chevron />
          </summary>
          <div className="start-step-body">{step.body("secondary")}</div>
        </details>
      </Card>
    </li>
  );
}

function Chevron() {
  return (
    <span className="start-chevron" aria-hidden="true">
      <Icon icon="chevronDown" size="sm" />
    </span>
  );
}

/**
 * The organization's systems for an admin: one row each with at most one fast-path action, and
 * one shared way to use own OAuth apps. It folds away once the admin has a connection.
 */
function SystemsCard({
  state,
  connected,
  configured,
}: {
  state: OnboardingState;
  connected: boolean;
  configured: boolean;
}) {
  // The Atlassian allowlist cannot be detected until the connector works, so the card stays open.
  const allowlistPending = state.connectors.some(
    (connector) => connector.enabled && connector.allowlistOrigin && !connector.inUse,
  );
  const done = connected && !allowlistPending;
  return (
    <section aria-label="Systems for your organization" data-step="systems">
      <Card padding={5}>
        <details className="start-row" open={!connected || allowlistPending}>
          <summary className="start-step-head">
            {done ? (
              <span className="start-marker" aria-hidden="true">
                <Icon icon="check" size="sm" />
              </span>
            ) : null}
            <span className="start-systems-heading">
              <h2 className="start-title">Systems for your organization</h2>
              <span className="start-system-note">One system is enough to get started.</span>
            </span>
            <Chevron />
          </summary>
          <div className="start-systems-body">
            <ul className="start-systems">
              {state.connectors.map((connector) => (
                <li key={connector.key}>
                  <SystemName type={connector.type} name={connector.name} />
                  <SystemStatus connector={connector} />
                </li>
              ))}
              {state.missingProviders.map((provider) => (
                <li key={provider.type}>
                  <SystemName
                    type={provider.type}
                    name={providers[providerOf(provider.type)].label}
                  />
                  <span className="start-system-note">
                    {provider.type === "atlassian-mcp"
                      ? "Not set up. Add Atlassian (Rovo MCP) in Connectors."
                      : "Needs your own app"}
                  </span>
                </li>
              ))}
            </ul>
            <hr className="border-border" />
            <details className="start-own-app" open={!configured}>
              <summary>
                Use your own app
                <Chevron />
              </summary>
              <div className="start-own-app-body">
                <p className="start-system-note">
                  Create an OAuth app at the provider with its redirect URL, then add it in
                  Connectors. Pre-configured connectors keep working until you disable them.
                </p>
                <ul className="start-systems">
                  {state.redirectUrls.map(({ type, url }) => (
                    <li key={type}>
                      <SystemName type={type} name={ownAppLabel(type)} />
                      <CopyField label={`${ownAppLabel(type)} redirect URL`} value={url} />
                    </li>
                  ))}
                </ul>
                <div className="start-actions">
                  <Button
                    href="/admin/connectors"
                    label="Open Connectors"
                    variant={configured ? "secondary" : "primary"}
                  />
                </div>
              </div>
            </details>
          </div>
        </details>
      </Card>
    </section>
  );
}

function SystemStatus({ connector }: { connector: OnboardingState["connectors"][number] }) {
  if (!connector.enabled) {
    return (
      <div className="start-system-action">
        <Badge label="Disabled" variant="warning" />
        <Button href="/admin/connectors" label="Open Connectors" size="sm" variant="secondary" />
      </div>
    );
  }
  // A working Atlassian MCP connector shows the allowlist entry exists.
  if (connector.allowlistOrigin && !connector.inUse) {
    return (
      <div className="start-system-detail">
        <span className="start-system-note">
          Before connecting, allow this domain in Atlassian Administration, under Connectors,
          Atlassian MCP server.
        </span>
        <CopyField label="domain" value={connector.allowlistOrigin} />
        <div className="start-actions">
          <Button
            endContent={<Icon icon="externalLink" size="sm" />}
            href="https://admin.atlassian.com"
            label="Atlassian Administration"
            rel="noopener noreferrer"
            size="sm"
            target="_blank"
            variant="secondary"
          />
        </div>
      </div>
    );
  }
  return (
    <span className="start-system-note">
      {connector.type === "microsoft"
        ? "Ready. You approve it for your organization when you first connect."
        : "Ready"}
    </span>
  );
}

function SystemName({ type, name }: { type: ProviderType; name: string }) {
  return (
    <span className="start-provider">
      <ProviderLogo provider={providerOf(type)} />
      <strong>{name}</strong>
    </span>
  );
}

function ConnectStep({ state }: { state: OnboardingState }) {
  const usable = state.connectors.filter((connector) => connector.usable);
  if (!usable.length) {
    return state.isAdmin ? (
      <p>No system is available to you yet. Check who may use it in Connectors.</p>
    ) : (
      <p>Your admin is connecting your company&apos;s systems.</p>
    );
  }
  return (
    <>
      <p>In the app, open Connections and connect one account. One is enough to try.</p>
      <ul className="start-provider-list">
        {usable.map((connector) => (
          <li key={connector.key}>
            <SystemName type={connector.type} name={connector.name} />
          </li>
        ))}
      </ul>
    </>
  );
}

function AppStep({ state, variant }: { state: OnboardingState; variant: Variant }) {
  const host = new URL(WELDALL_ISSUER).host;
  return (
    <>
      {state.downloadUrl ? (
        <div className="start-actions">
          <Button href={state.downloadUrl} label="Download the Weldall app" variant={variant} />
        </div>
      ) : state.isAdmin ? (
        <p>
          The download link is not configured. Set <code>WELDALL_CLIENT_DOWNLOAD_URL</code> as
          described in the <a href={setupDocs}>setup guide</a>.
        </p>
      ) : (
        <p>Your admin provides the Weldall app.</p>
      )}
      <p>Open the app, enter this instance address and sign in with your work account.</p>
      <CopyField label="instance address" value={host} />
    </>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="start-copy-field">
      <code>{value}</code>
      <CopyValue label={label} value={value} />
    </div>
  );
}

/** A preview of the first chat: one question as the person would send it. */
function ChatPreview({ provider, variant }: { provider: Provider; variant: Variant }) {
  const { label, question } = providers[provider];
  return (
    <>
      <div className="start-chat">
        <span className="start-provider">
          <ProviderLogo provider={provider} />
          {label}
        </span>
        <div className="start-chat-bubble">{question}</div>
      </div>
      <div className="start-actions">
        <CopyValue
          label="question"
          size="md"
          text="Copy question"
          value={question}
          variant={variant}
        />
      </div>
      <p>Paste it into a new chat in the app.</p>
    </>
  );
}

const microsoftSquares = [
  ["0", "0", "#f25022"],
  ["11", "0", "#7fba00"],
  ["0", "11", "#00a4ef"],
  ["11", "11", "#ffb900"],
] as const;

function ProviderLogo({ provider }: { provider: Provider }) {
  if (provider === "mcp") return null;
  if (provider === "microsoft") {
    return (
      <svg className="start-logo" viewBox="0 0 21 21" aria-hidden="true">
        {microsoftSquares.map(([x, y, fill]) => (
          <rect key={fill} x={x} y={y} width="10" height="10" fill={fill} />
        ))}
      </svg>
    );
  }
  const icon = provider === "atlassian" ? siAtlassian : siGoogle;
  return (
    <svg className="start-logo" viewBox="0 0 24 24" aria-hidden="true" fill={`#${icon.hex}`}>
      <path d={icon.path} />
    </svg>
  );
}

function joinList(items: string[]) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
