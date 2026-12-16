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
type Provider = "atlassian" | "microsoft" | "google";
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
};
const setupDocs = "https://docs.weldall.ai/weldall-setup/";

/** Only the current step's main action is a primary button. */
type Variant = "primary" | "secondary";
type Step = {
  key: string;
  title: string;
  /** Checked off; the admin step counts once a system is configured and nothing required is open. */
  checked: boolean;
  /** Blocks the steps after it; the admin step does once no system is configured. */
  blocking: boolean;
  /** Stays open while collapsed rows are shut, for an action that cannot be detected. */
  keepOpen?: boolean;
  body: (variant: Variant) => ReactNode;
};

/**
 * The way from a fresh sign-in to the first answer, derived from instance state
 * (`onboardingState`): admins prepare the systems, everyone installs the app, connects one
 * account and asks a first question. Admin rows and consent hints never
 * reach anyone else, because the state omits them. Weldall starts no connection here.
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
  const configured = state.connectors.some((connector) => connector.enabled);
  // A working Atlassian MCP connector shows the allowlist entry exists.
  const requiredOpen = state.connectors.some((c) => c.enabled && c.allowlistOrigin && !c.inUse);
  // Only systems the instance has: for non-admins these are the usable ones.
  const topics = [
    ...new Set(
      state.connectors
        .filter((connector) => connector.enabled)
        .flatMap((connector) => providers[providerOf(connector.type)].topics),
    ),
  ];

  const steps: Step[] = [];
  if (state.isAdmin) {
    steps.push({
      key: "systems",
      title: "Prepare your systems",
      checked: configured && !requiredOpen,
      blocking: !configured,
      keepOpen: requiredOpen,
      body: (variant) => <SystemRows state={state} empty={!configured} variant={variant} />,
    });
  }
  const connected = usable.some((connector) => connector.connectedByMe);
  // Without app access only the admin's preparation for others is left.
  if (state.canUseApp)
    steps.push(
      {
        key: "app",
        title: "Install the app and sign in",
        checked: state.clientSignedIn,
        blocking: !state.clientSignedIn,
        body: (variant) => <AppStep state={state} variant={variant} />,
      },
      {
        key: "connect",
        title: "Connect one account",
        checked: connected,
        blocking: !connected,
        body: () => <ConnectStep state={state} />,
      },
    );
  // The first chat, previewed with a question for a system the person can use.
  const firstProvider = providerOf(
    (usable.find((connector) => connector.connectedByMe) ?? usable[0])?.type ?? "microsoft",
  );
  if (state.canUseApp && usable.length) {
    steps.push({
      key: "ask",
      title: "Ask your first question",
      checked: false,
      blocking: true,
      body: (variant) => <ChatPreview provider={firstProvider} variant={variant} />,
    });
  }
  const currentIndex = steps.findIndex((step) => step.blocking);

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
          {steps.length ? (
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
          ) : null}
          {state.canUseApp ? null : (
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
        <details className="start-row" open={step.keepOpen}>
          <summary className="start-step-head">
            {marker}
            <h2 className="start-title">{step.title}</h2>
            <span className="start-chevron" aria-hidden="true">
              <Icon icon="chevronDown" size="sm" />
            </span>
          </summary>
          <div className="start-step-body">{step.body("secondary")}</div>
        </details>
      </Card>
    </li>
  );
}

/** One row per system with the one thing an admin does about it; setup lives in Connectors. */
function SystemRows({
  state,
  empty,
  variant,
}: {
  state: OnboardingState;
  empty: boolean;
  variant: Variant;
}) {
  return (
    <>
      {empty ? (
        <p>Connect at least one system in Connectors so people can use it from the app.</p>
      ) : null}
      <ul className="start-systems">
        {state.connectors.map((connector) => (
          <li key={connector.key}>
            <SystemName type={connector.type} name={connector.name} />
            {!connector.enabled ? (
              <div className="start-system-action">
                <Badge label="Disabled" variant="warning" />
                <Button
                  href="/admin/connectors"
                  label="Open Connectors"
                  size="sm"
                  variant="secondary"
                />
              </div>
            ) : (
              <div className="start-system-detail">
                {connector.allowlistOrigin && !connector.inUse ? (
                  <AtlassianAllowlist origin={connector.allowlistOrigin} />
                ) : (
                  <div className="start-system-action">
                    <span className="start-system-note">Ready</span>
                  </div>
                )}
                {connector.callbackUrl ? (
                  <OwnApp
                    callbackUrl={connector.callbackUrl}
                    rovo={connector.type === "atlassian-mcp"}
                  />
                ) : null}
              </div>
            )}
          </li>
        ))}
        {state.missingProviders.map((provider) => (
          <li key={provider.type}>
            <SystemName type={provider.type} name={providers[providerOf(provider.type)].label} />
            <div className="start-system-detail">
              <div className="start-system-action">
                <span className="start-system-note">Not set up</span>
                {empty ? null : (
                  <Button href="/admin/connectors" label="Set up" size="sm" variant="secondary" />
                )}
              </div>
              {/* The connector forms do not show it, and the provider app needs it first. */}
              {provider.callbackUrl ? (
                <>
                  <span className="start-system-note">Redirect URL for your app:</span>
                  <CopyField label="redirect URL" value={provider.callbackUrl} />
                </>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {empty ? (
        <div className="start-actions">
          <Button href="/admin/connectors" label="Set up in Connectors" variant={variant} />
        </div>
      ) : null}
    </>
  );
}

/** The quiet alternative to a pre-configured app; the fast path stays the default. */
function OwnApp({ callbackUrl, rovo }: { callbackUrl: string; rovo: boolean }) {
  return (
    <details className="start-own-app">
      <summary>
        {rovo ? "Use your own Atlassian app instead" : "Use your own app instead"}
        <span className="start-chevron" aria-hidden="true">
          <Icon icon="chevronDown" size="sm" />
        </span>
      </summary>
      <div className="start-system-detail">
        {rovo ? (
          <span className="start-system-note">
            If Rovo MCP is not allowed in your organization, create an Atlassian OAuth app with this
            redirect URL and add it as an Atlassian connector in{" "}
            <a href="/admin/connectors">Connectors</a>.
          </span>
        ) : (
          <span className="start-system-note">
            Create an app with this redirect URL, then add it as a connector in{" "}
            <a href="/admin/connectors">Connectors</a>. Ours keeps working until you disable it.
          </span>
        )}
        <CopyField label="redirect URL" value={callbackUrl} />
      </div>
    </details>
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

function AtlassianAllowlist({ origin }: { origin: string }) {
  return (
    <div className="start-system-detail">
      <div className="start-system-action">
        <Badge label="Required" variant="warning" />
        <span className="start-system-note">
          Allow this domain in Atlassian Administration, under Connectors, Atlassian MCP server.
        </span>
      </div>
      <div className="start-copy-field">
        <code>{origin}</code>
        <CopyValue label="domain" value={origin} />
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
      {state.isAdmin && usable.some((connector) => connector.type === "microsoft") ? (
        <p>Connecting Microsoft 365? Accept for your organization when asked.</p>
      ) : null}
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
