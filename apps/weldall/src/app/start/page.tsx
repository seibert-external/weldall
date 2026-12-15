import type { ReactNode } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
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

export const dynamic = "force-dynamic";

const calendar = "What is on my calendar this week?";
const atlassian = [
  "Summarize what changed in Confluence this week.",
  "Which Jira issues are assigned to me?",
];
const providerLabels: Record<ProviderType, string> = {
  "atlassian-mcp": "Atlassian (Rovo MCP)",
  atlassian: "Atlassian",
  microsoft: "Microsoft 365",
  google: "Google Workspace",
};
const examplePrompts: Record<ProviderType, string[]> = {
  microsoft: [calendar, "Summarize my unread emails from today."],
  atlassian,
  "atlassian-mcp": atlassian,
  google: [calendar, "Find the latest document about our budget in Drive."],
};

/**
 * The steps from a fresh sign-in to the first chat, derived from instance state
 * (`onboardingState`). Administrators see the steps that connect the instance; admin rows,
 * consent links and tenant details never reach anyone else, because the state omits them.
 * Weldall starts no connection here: the desktop app does.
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
  const prompts = [
    ...new Set(
      usable
        .filter((connector) => connector.connectedByMe)
        .flatMap((connector) => examplePrompts[connector.type]),
    ),
  ];

  const adminDone = state.connectors.some((connector) => connector.enabled && connector.inUse);
  const accountsDone = usable.length > 0 && usable.every((connector) => connector.connectedByMe);
  const steps: { title: string; done?: boolean; body: ReactNode }[] = [];

  if (state.isAdmin) {
    steps.push({
      title: "Connect your systems",
      done: adminDone,
      body: (
        <>
          {state.connectors.length ? (
            <ul className="start-rows">
              {state.connectors.map((connector) => (
                <li key={connector.key}>
                  <div className="start-row-head">
                    <strong>{connector.name}</strong>
                    {!connector.enabled ? (
                      <Badge label="Disabled" variant="warning" />
                    ) : connector.inUse ? (
                      <Badge label="Ready" variant="success" />
                    ) : (
                      <Badge label="Not in use yet" />
                    )}
                  </div>
                  {!connector.enabled ? (
                    <div className="start-actions">
                      <Button
                        href="/admin/connectors"
                        label="Open Connectors"
                        size="sm"
                        variant="secondary"
                      />
                    </div>
                  ) : connector.inUse ? null : connector.type === "microsoft" ? (
                    <p className="start-hint">
                      When a Microsoft admin connects first, they can consent for the whole
                      organization. If your tenant blocks user consent, that step is needed.
                    </p>
                  ) : connector.type === "atlassian-mcp" && connector.allowlistOrigin ? (
                    <AtlassianAllowlist origin={connector.allowlistOrigin} />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {state.missingProviders.length ? (
            state.connectors.length ? (
              <details className="start-more">
                <summary>
                  Connect another system <Chevron />
                </summary>
                <MissingProviders providers={state.missingProviders} />
              </details>
            ) : (
              <MissingProviders providers={state.missingProviders} primary />
            )
          ) : null}
        </>
      ),
    });
  }

  steps.push({
    title: "Install the Weldall app",
    done: state.clientSignedIn,
    body: (
      <>
        {state.downloadUrl ? (
          <div className="start-actions">
            <Button
              href={state.downloadUrl}
              label="Download the Weldall app"
              rel="noopener noreferrer"
              variant={state.clientSignedIn ? "secondary" : "primary"}
            />
          </div>
        ) : (
          <p className="start-hint">Your admin provides the Weldall app.</p>
        )}
        <div className="start-field">
          <span>Instance address</span>
          <code>{new URL(WELDALL_ISSUER).host}</code>
        </div>
      </>
    ),
  });

  if (usable.length || !state.isAdmin) {
    steps.push({
      title: "Connect your accounts",
      done: accountsDone,
      body: usable.length ? (
        <>
          <p className="start-hint">In the app, open Connections and connect each one.</p>
          <ul className="start-rows">
            {usable.map((connector) => (
              <li key={connector.key}>
                <div className="start-row-head">
                  <strong>{connector.name}</strong>
                  {connector.connectedByMe ? (
                    <Badge label="Connected" variant="success" />
                  ) : (
                    <Badge label="Not connected" />
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="start-hint">Your admin is connecting your company&apos;s systems.</p>
      ),
    });
  }

  if (prompts.length) {
    steps.push({
      title: "Ask your first question",
      body: (
        <>
          <p className="start-hint">Copy one into a new chat in the app.</p>
          <ul className="start-prompts">
            {prompts.map((prompt) => (
              <li key={prompt}>
                <code>{prompt}</code>
              </li>
            ))}
          </ul>
        </>
      ),
    });
  }

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <div className="start-page">
          <header className="start-intro">
            <h1>Get started</h1>
            <p>What is left before your first chat with your own systems.</p>
          </header>
          <ol className="start-steps">
            {steps.map((step, index) => (
              <Step key={step.title} number={index + 1} {...step} />
            ))}
          </ol>
        </div>
      </main>
    </div>
  );
}

/** One numbered step; a done step shows a check and folds its details away. */
function Step({
  number,
  title,
  done,
  body,
}: {
  number: number;
  title: string;
  done?: boolean;
  body: ReactNode;
}) {
  const marker = (
    <span className="start-marker" aria-hidden="true">
      {done ? <Icon icon="check" size="sm" /> : number}
    </span>
  );
  return (
    <li className="start-step" data-done={done ? "" : undefined}>
      <Card padding={5}>
        {done ? (
          <details>
            <summary className="start-step-head">
              {marker}
              <h2>{title}</h2>
              <span className="start-done">Done</span>
              <Chevron />
            </summary>
            <div className="start-step-body">{body}</div>
          </details>
        ) : (
          <>
            <div className="start-step-head">
              {marker}
              <h2>{title}</h2>
            </div>
            <div className="start-step-body">{body}</div>
          </>
        )}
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

function MissingProviders({
  providers,
  primary,
}: {
  providers: OnboardingState["missingProviders"];
  primary?: boolean;
}) {
  return (
    <>
      <ul className="start-rows">
        {providers.map((provider) => (
          <li key={provider.type}>
            <div className="start-row-head">
              <strong>{providerLabels[provider.type]}</strong>
            </div>
            {provider.allowlistOrigin ? (
              <AtlassianAllowlist origin={provider.allowlistOrigin} />
            ) : (
              <div className="start-field">
                <span>Callback URL</span>
                <code>{provider.callbackUrl}</code>
              </div>
            )}
          </li>
        ))}
      </ul>
      <div className="start-actions">
        <Button
          href="/admin/connectors"
          label="Set up in Connectors"
          variant={primary ? "primary" : "secondary"}
        />
      </div>
    </>
  );
}

function AtlassianAllowlist({ origin }: { origin: string }) {
  return (
    <>
      <p className="start-hint">
        In Atlassian Administration, open Connectors, Atlassian MCP server, and add this domain:
      </p>
      <code>{origin}</code>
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
    </>
  );
}
