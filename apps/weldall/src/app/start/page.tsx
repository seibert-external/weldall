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

/** `prepared` is the admin step that cannot be checked off for sure but blocks nothing. */
type Status = "done" | "prepared" | "current" | "coming";
type Step = {
  key: string;
  title: string;
  done: boolean;
  prepared?: boolean;
  /** An action that is required but cannot be detected, such as the Atlassian allowlist. */
  requiredOpen?: boolean;
  body?: ReactNode;
};

/**
 * The way from a fresh sign-in to the first chat, derived from instance state
 * (`onboardingState`): admins prepare the systems, everyone installs the app, connects one
 * account and asks a first question. Admin rows, callback URLs and consent hints never reach
 * anyone else, because the state omits them. Weldall starts no connection here: the app does.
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
  const usableProviders = [...new Set(usable.map((connector) => providerOf(connector.type)))];
  const configured = state.connectors.some((connector) => connector.enabled);
  const topics = [
    ...new Set(
      (usableProviders.length ? usableProviders : (["microsoft", "atlassian"] as const)).flatMap(
        (provider) => providers[provider].topics,
      ),
    ),
  ];

  const steps: Step[] = [];
  if (state.isAdmin) {
    steps.push({
      key: "systems",
      title: "Prepare your systems",
      done: false,
      prepared: configured,
      requiredOpen: state.connectors.some((c) => c.enabled && c.allowlistOrigin),
      body: <SystemRows state={state} empty={!configured} />,
    });
  }
  steps.push(
    {
      key: "app",
      title: "Install the app and sign in",
      done: state.clientSignedIn,
      body: <AppStep state={state} />,
    },
    {
      key: "connect",
      title: "Connect one account",
      done: usable.some((connector) => connector.connectedByMe),
      body: usable.length ? (
        <p>In the app, open Connections and connect one account. One is enough to try.</p>
      ) : state.isAdmin ? (
        <p>No system is available to you yet. Check who may use it in Connectors.</p>
      ) : (
        <p>Your admin is connecting your company&apos;s systems.</p>
      ),
    },
    {
      key: "ask",
      title: state.done ? "You're set" : "Ask your first question",
      done: false,
      body: (
        <>
          {usableProviders.length ? (
            <>
              <p>Copy one into a new chat in the app:</p>
              <Questions providers={usableProviders} />
            </>
          ) : null}
          {state.done ? (
            <div className="start-actions">
              <Button href="/skills" label="Browse skills" variant="primary" />
            </div>
          ) : null}
        </>
      ),
    },
  );
  const current = steps.find((step) => !step.done && !step.prepared);
  const statusOf = (step: Step): Status =>
    step.done ? "done" : step.prepared ? "prepared" : step === current ? "current" : "coming";

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <div className="start-page">
          <header className="start-intro">
            <h1>Get started with Weldall</h1>
            <p>Ask Weldall about your own {joinList(topics)}, right from the desktop app.</p>
            {state.done ? null : (
              <p className="start-mobile-note">
                The Weldall app runs on your computer, so the next steps happen there.
              </p>
            )}
          </header>
          <Card padding={6}>
            <ol className="start-steps">
              {steps.map((step, index) => {
                const status = statusOf(step);
                // The ask step previews its questions, muted, before it is reachable.
                const showBody =
                  status === "current" ||
                  status === "prepared" ||
                  (step.key === "ask" && status === "coming");
                return (
                  <li
                    key={step.key}
                    className="start-step"
                    data-status={status}
                    data-step={step.key}
                  >
                    <span className="start-marker" aria-hidden="true">
                      {status === "done" ||
                      (status === "prepared" && !step.requiredOpen) ||
                      (state.done && status === "current") ? (
                        <Icon icon="check" size="sm" />
                      ) : (
                        index + 1
                      )}
                    </span>
                    <div className="start-step-content">
                      <h2>{step.title}</h2>
                      {showBody && step.body ? (
                        <div className="start-step-body">{step.body}</div>
                      ) : step.key === "app" &&
                        status === "coming" &&
                        state.isAdmin &&
                        !state.downloadUrl ? (
                        <div className="start-step-body">
                          <DownloadNotConfigured />
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          </Card>
        </div>
      </main>
    </div>
  );
}

/** One row per system with the one thing an admin does about it. */
function SystemRows({ state, empty }: { state: OnboardingState; empty: boolean }) {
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
            ) : connector.allowlistOrigin ? (
              <AtlassianAllowlist origin={connector.allowlistOrigin} />
            ) : connector.type === "microsoft" ? (
              <p className="start-system-note">
                Ready. When you connect in the app, accept for your organization.
              </p>
            ) : (
              <div className="start-system-action">
                <Badge label="Ready" variant="success" />
              </div>
            )}
          </li>
        ))}
        {state.missingProviders.map((provider) => (
          <li key={provider.type}>
            <SystemName type={provider.type} name={providers[providerOf(provider.type)].label} />
            <div className="start-system-action">
              <span className="start-system-note">Not set up</span>
              {empty ? null : (
                <Button href="/admin/connectors" label="Set up" size="sm" variant="secondary" />
              )}
            </div>
            <details className="start-help">
              <summary>
                {provider.allowlistOrigin ? "Domain to allow" : "Callback URL"}
                <span className="start-chevron" aria-hidden="true">
                  <Icon icon="chevronDown" size="sm" />
                </span>
              </summary>
              <CopyField
                label={provider.allowlistOrigin ? "domain" : "callback URL"}
                value={provider.allowlistOrigin ?? provider.callbackUrl ?? ""}
              />
            </details>
          </li>
        ))}
      </ul>
      {empty ? (
        <div className="start-actions">
          <Button href="/admin/connectors" label="Set up in Connectors" variant="primary" />
        </div>
      ) : null}
    </>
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
      <p className="start-system-note">
        Allow this domain in Atlassian Administration, under Connectors, Atlassian MCP server.{" "}
        <strong>Required, otherwise connecting fails.</strong>
      </p>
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

function AppStep({ state }: { state: OnboardingState }) {
  const host = new URL(WELDALL_ISSUER).host;
  return (
    <>
      {state.downloadUrl ? (
        <div className="start-actions">
          <Button
            href={state.downloadUrl}
            label="Download the Weldall app"
            rel="noopener noreferrer"
            variant="primary"
          />
        </div>
      ) : state.isAdmin ? (
        <DownloadNotConfigured />
      ) : (
        <p>Your admin provides the Weldall app.</p>
      )}
      <p>Open the app, enter this instance address and sign in with your work account.</p>
      <CopyField label="instance address" value={host} />
    </>
  );
}

function DownloadNotConfigured() {
  return (
    <p>
      The download link is not configured. Set <code>WELDALL_CLIENT_DOWNLOAD_URL</code> as described
      in the <a href={setupDocs}>setup guide</a>.
    </p>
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

function Questions({ providers: shown }: { providers: Provider[] }) {
  return (
    <ul className="start-questions">
      {shown.map((provider) => (
        <li key={provider}>
          <span className="start-provider">
            <ProviderLogo provider={provider} />
            {providers[provider].label}
          </span>
          <p className="start-question">{providers[provider].question}</p>
          <CopyValue label="question" value={providers[provider].question} />
        </li>
      ))}
    </ul>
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
