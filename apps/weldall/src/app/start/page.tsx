import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { WELDALL_ISSUER } from "@/server/oauth/constants";
import { onboardingState, type ProviderType } from "@/server/onboarding/state";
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

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <div className="start-page">
          <h1>Get started</h1>

          {state.isAdmin ? (
            <section className="start-step">
              <h2>Connect your systems</h2>
              {state.connectors.length ? (
                <ul className="start-rows">
                  {state.connectors.map((connector) => (
                    <li key={connector.key}>
                      <strong>{connector.name}</strong>
                      {!connector.enabled ? (
                        <span>
                          Disabled. <a href="/admin/connectors">Open Connectors</a>
                        </span>
                      ) : connector.inUse ? (
                        <span>Ready</span>
                      ) : connector.type === "microsoft" ? (
                        <span>
                          When a Microsoft admin connects first, they can consent for the whole
                          organization. If your tenant blocks user consent, that step is needed.
                        </span>
                      ) : connector.type === "atlassian-mcp" && connector.allowlistOrigin ? (
                        <AtlassianAllowlist origin={connector.allowlistOrigin} />
                      ) : (
                        <span>Not in use yet</span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}
              {state.missingProviders.length ? (
                <details>
                  <summary>Connect another system</summary>
                  <ul className="start-rows">
                    {state.missingProviders.map((provider) => (
                      <li key={provider.type}>
                        <strong>{providerLabels[provider.type]}</strong>
                        {provider.allowlistOrigin ? (
                          <AtlassianAllowlist origin={provider.allowlistOrigin} />
                        ) : (
                          <span>
                            Callback URL: <code>{provider.callbackUrl}</code>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  <p>
                    <a href="/admin/connectors">Set up in Connectors</a>
                  </p>
                </details>
              ) : null}
            </section>
          ) : null}

          <section className="start-step">
            <h2>
              Install the Weldall app
              {state.clientSignedIn ? <span className="start-done"> (done)</span> : null}
            </h2>
            <p>
              {state.downloadUrl ? (
                <a href={state.downloadUrl} rel="noopener noreferrer">
                  Download the Weldall app
                </a>
              ) : (
                "Your admin provides the Weldall app."
              )}
            </p>
            <p>
              Instance address: <code>{new URL(WELDALL_ISSUER).host}</code>
            </p>
          </section>

          {usable.length || !state.isAdmin ? (
            <section className="start-step">
              <h2>Connect your accounts</h2>
              {usable.length ? (
                <>
                  <p>In the app, open Connections and connect each one.</p>
                  <ul className="start-rows">
                    {usable.map((connector) => (
                      <li key={connector.key}>
                        <strong>{connector.name}</strong>
                        {connector.connectedByMe ? (
                          <span className="start-done">Connected</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>Your admin is connecting your company&apos;s systems.</p>
              )}
            </section>
          ) : null}

          {prompts.length ? (
            <section className="start-step">
              <h2>Ask your first question</h2>
              <ul className="start-rows">
                {prompts.map((prompt) => (
                  <li key={prompt}>
                    <code>{prompt}</code>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </main>
    </div>
  );
}

function AtlassianAllowlist({ origin }: { origin: string }) {
  return (
    <span>
      In{" "}
      <a href="https://admin.atlassian.com" rel="noopener noreferrer" target="_blank">
        Atlassian Administration
      </a>
      , open Connectors, Atlassian MCP server, and add this domain: <code>{origin}</code>
    </span>
  );
}
