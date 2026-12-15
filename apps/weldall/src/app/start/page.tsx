import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { httpsHref } from "@/server/apps/href";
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
  const enabled = state.connectors.filter((connector) => connector.enabled);
  const downloadHref = state.downloadUrl ? httpsHref(state.downloadUrl) : null;
  const prompts = [
    ...new Set(
      enabled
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
              {enabled.length ? (
                <ul className="start-rows">
                  {enabled.map((connector) => (
                    <li key={connector.key}>
                      <strong>{connector.name}</strong>
                      {connector.inUse ? (
                        <span>Ready</span>
                      ) : connector.type === "microsoft" && connector.adminConsentUrl ? (
                        <a href={connector.adminConsentUrl} rel="noopener noreferrer">
                          Grant admin consent
                        </a>
                      ) : connector.type === "atlassian-mcp" && connector.allowlistOrigin ? (
                        <span>
                          Allow this Weldall in Atlassian: add{" "}
                          <code>{connector.allowlistOrigin}</code> in the{" "}
                          <a
                            href="https://admin.atlassian.com"
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            Rovo MCP settings
                          </a>
                          .
                        </span>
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
                        <span>
                          Callback URL: <code>{provider.callbackUrl}</code>
                        </span>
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
              {downloadHref ? (
                <a href={downloadHref} rel="noopener noreferrer">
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

          {enabled.length || !state.isAdmin ? (
            <section className="start-step">
              <h2>Connect your accounts</h2>
              {enabled.length ? (
                <>
                  <p>In the app, open Connections and connect each one.</p>
                  <ul className="start-rows">
                    {enabled.map((connector) => (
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
