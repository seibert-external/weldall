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

type Step = { key: string; title: string; done: boolean; body?: ReactNode };

/**
 * The way from a fresh sign-in to the first chat, derived from instance state
 * (`onboardingState`): the questions people can ask, their one next step, and their systems.
 * Admin rows, callback URLs and consent hints never reach anyone else, because the state
 * omits them. Weldall starts no connection here: the desktop app does.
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
  const needsFirstSystem =
    state.isAdmin && !state.connectors.some((connector) => connector.enabled);

  // The person's own systems first; without any, the most common pair as an illustration.
  const shown = [
    ...new Set(
      [...usable]
        .sort((a, b) => Number(b.connectedByMe) - Number(a.connectedByMe))
        .map((connector) => providerOf(connector.type)),
    ),
  ];
  const questionProviders = (shown.length ? shown : (["microsoft", "atlassian"] as const)).slice(
    0,
    2,
  );
  const topics = [...new Set(questionProviders.flatMap((p) => providers[p].topics))];

  const steps: Step[] = [];
  if (needsFirstSystem) {
    steps.push({
      key: "system",
      title: "Set up your first system",
      done: false,
      body: (
        <>
          <p>
            Connect Atlassian, Microsoft 365 or Google Workspace. The details each one needs are
            under Help with connecting.
          </p>
          <div className="start-actions">
            <Button href="/admin/connectors" label="Open Connectors" variant="primary" />
          </div>
        </>
      ),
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
      done: connected,
      body: usable.length ? (
        <p>In the app, open Connections and connect one account. One is enough to try.</p>
      ) : state.isAdmin ? (
        <p>No system is available to you yet. Check who may use it in Connectors.</p>
      ) : (
        <p>Your admin is connecting your company&apos;s systems.</p>
      ),
    },
    state.done
      ? {
          key: "ask",
          title: "You're set",
          done: false,
          body: (
            <>
              <p>Copy a question above into a new chat in the app. Skills show what else works.</p>
              <div className="start-actions">
                <Button href="/skills" label="Browse skills" variant="primary" />
              </div>
            </>
          ),
        }
      : { key: "ask", title: "Ask your first question", done: false },
  );
  const current = steps.find((step) => !step.done);

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <div className="start-page">
          <header className="start-intro">
            <h1>{state.done ? "Ask your first question" : "Get started with Weldall"}</h1>
            <p>Ask Weldall about your own {joinList(topics)}. For example:</p>
            {state.done ? null : (
              <p className="start-mobile-note">
                The Weldall app runs on your computer, so the next steps happen there.
              </p>
            )}
          </header>
          <ul className="start-questions">
            {questionProviders.map((provider) => (
              <li key={provider}>
                <Card padding={5}>
                  <span className="start-provider">
                    <ProviderLogo provider={provider} />
                    {providers[provider].label}
                  </span>
                  <p className="start-question">{providers[provider].question}</p>
                  <CopyValue label="question" value={providers[provider].question} />
                </Card>
              </li>
            ))}
          </ul>
          <div className="start-layout">
            <Card padding={6}>
              <h2 className="start-card-title">
                {state.done ? "Your progress" : "Your next step"}
              </h2>
              <ol className="start-steps">
                {steps.map((step, index) => (
                  <li
                    key={step.key}
                    className="start-step"
                    data-status={step.done ? "done" : step === current ? "current" : "coming"}
                  >
                    <span className="start-marker" aria-hidden="true">
                      {step.done || (state.done && step === current) ? (
                        <Icon icon="check" size="sm" />
                      ) : (
                        index + 1
                      )}
                    </span>
                    <div className="start-step-content">
                      <h3>{step.title}</h3>
                      {step === current && step.body ? (
                        <div className="start-step-body">{step.body}</div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            </Card>
            <Systems state={state} />
          </div>
        </div>
      </main>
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
        <p>
          The download link is not configured. Set <code>WELDALL_CLIENT_DOWNLOAD_URL</code> as
          described in the <a href={setupDocs}>setup guide</a>.
        </p>
      ) : (
        <p>Your admin provides the Weldall app.</p>
      )}
      <p>Open the app, enter this instance address and sign in with your work account.</p>
      <div className="start-copy-field">
        <code>{host}</code>
        <CopyValue label="instance address" value={host} />
      </div>
    </>
  );
}

/** One list of systems: what the person may use, and for admins what is configured. */
function Systems({ state }: { state: OnboardingState }) {
  const rows: {
    key: string;
    name: string;
    type: ProviderType;
    status?: ReactNode;
    help?: ReactNode;
  }[] = state.connectors
    .filter((connector) => state.isAdmin || connector.usable)
    .map((connector) => ({
      key: connector.key,
      name: connector.name,
      type: connector.type,
      status: !connector.enabled ? (
        <>
          <Badge label="Disabled" variant="warning" />
          <a href="/admin/connectors">Open Connectors</a>
        </>
      ) : connector.connectedByMe ? (
        <Badge label="Connected" variant="success" />
      ) : connector.usable ? (
        <Badge label="Ready" />
      ) : undefined,
      help:
        state.isAdmin && connector.enabled ? (
          connector.allowlistOrigin ? (
            <AtlassianAllowlist origin={connector.allowlistOrigin} />
          ) : connector.type === "microsoft" ? (
            <p>
              If your Microsoft tenant blocks user consent, a Microsoft admin connects first and
              consents for the whole organization.
            </p>
          ) : undefined
        ) : undefined,
    }));
  // An empty instance: the systems an admin can add, each with what its setup needs.
  if (!state.connectors.length) {
    for (const provider of state.missingProviders) {
      rows.push({
        key: provider.type,
        name: providers[providerOf(provider.type)].label,
        type: provider.type,
        help: provider.allowlistOrigin ? (
          <AtlassianAllowlist origin={provider.allowlistOrigin} />
        ) : provider.callbackUrl ? (
          <>
            <p>Register this callback URL with the provider:</p>
            <div className="start-copy-field">
              <code>{provider.callbackUrl}</code>
              <CopyValue label="callback URL" value={provider.callbackUrl} />
            </div>
          </>
        ) : undefined,
      });
    }
  }

  return (
    <Card padding={6}>
      <h2 className="start-card-title">
        {state.isAdmin && !state.connectors.length ? "Systems you can connect" : "Your systems"}
      </h2>
      {rows.length ? (
        <ul className="start-systems">
          {rows.map((row) => (
            <li key={row.key}>
              <div className="start-system-head">
                <span className="start-provider">
                  <ProviderLogo provider={providerOf(row.type)} />
                  <strong>{row.name}</strong>
                </span>
                {row.status ? <span className="start-status">{row.status}</span> : null}
              </div>
              {row.help ? (
                <details className="start-help">
                  <summary>
                    Help with connecting
                    <span className="start-chevron" aria-hidden="true">
                      <Icon icon="chevronDown" size="sm" />
                    </span>
                  </summary>
                  <div className="start-help-body">{row.help}</div>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="start-hint">No systems yet. Your admin is connecting them.</p>
      )}
    </Card>
  );
}

function AtlassianAllowlist({ origin }: { origin: string }) {
  return (
    <>
      <p>
        In{" "}
        <a href="https://admin.atlassian.com" rel="noopener noreferrer" target="_blank">
          Atlassian Administration
        </a>
        , open Connectors, Atlassian MCP server, and add this domain:
      </p>
      <div className="start-copy-field">
        <code>{origin}</code>
        <CopyValue label="domain" value={origin} />
      </div>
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
