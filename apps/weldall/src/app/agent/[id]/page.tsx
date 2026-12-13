import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { after } from "next/server";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { DirectoryHeader } from "../../_components/directory-header";
import { DirectoryUserMenu } from "../../_components/directory-user-menu";
import { SkillContent } from "../../_components/skill-content";
import { SkillIconTile } from "../../_components/skill-icon-tile";
import { BackLink } from "../../_components/back-link";
import { SkillBadge } from "../../_components/skill-badge";
import { isAdminEmail } from "@/server/admin/service";
import {
  agentContent,
  agentsOffered,
  clientAgentHref,
  getVisibleAgent,
  sharedByLabel,
} from "@/server/agents/service";
import { appsOffered } from "@/server/apps/service";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { refreshDueCatalogs } from "@/server/skills/catalogs";
import { canViewStatistics } from "@/server/statistics/access";
import { neverExpires } from "@/lib/expiry";

export const dynamic = "force-dynamic";

/**
 * One agent shared with the signed-in person: what it is told to do, what it asks for and uses,
 * who shared it with whom. An agent the person may not use is a 404, like one that does not exist.
 */
export default async function AgentPage({ params }: { params: Promise<{ id: string }> }) {
  const [{ id }, requestHeaders, logoUrls] = await Promise.all([
    params,
    headers(),
    getEffectiveCliLogoUrls(),
  ]);
  const session = await auth.api.getSession({ headers: requestHeaders });
  if (!session?.user.email) redirect("/login");

  after(() => refreshDueCatalogs());
  const [agent, isAdmin, canSeeStatistics, showAgents, showApps] = await Promise.all([
    getVisibleAgent({ id: session.user.id, email: session.user.email }, decodeURIComponent(id)),
    isAdminEmail(session.user.email),
    canViewStatistics(session.user.email),
    agentsOffered(),
    appsOffered(),
  ]);
  if (!agent) notFound();
  const content = agentContent(agent.config);
  const badges = (items: string[], tone: "tag" | "resource" | "granted" = "tag") => (
    <ul className="skill-scope-list">
      {items.map((item) => (
        <li key={item}>
          <SkillBadge tone={tone}>{item}</SkillBadge>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="skill-detail-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu
          email={session.user.email}
          isAdmin={isAdmin}
          canViewStatistics={canSeeStatistics}
          showAgents={showAgents}
          showApps={showApps}
        />
      </DirectoryHeader>
      <main className="skill-detail-main">
        <div className="skill-detail-layout">
          <div className="skill-detail-primary">
            {agent.expired ? (
              <div className="skill-detail-warning">
                <Banner
                  container="card"
                  description="Its owner has not confirmed for a while that this agent is still needed. It can still be used."
                  status="warning"
                  title="Not confirmed for a while"
                />
              </div>
            ) : null}

            <div className="skill-detail-intro">
              <Card padding={8}>
                <div className="skill-detail-toolbar">
                  <BackLink href="/agents" label="Back to agents overview" />
                </div>

                <header className="skill-detail-hero">
                  <div className="skill-detail-title-row">
                    <SkillIconTile seed={agent.id} size={44} />
                    <h1>{agent.name}</h1>
                  </div>
                  {agent.description && agent.description !== agent.name ? (
                    <p className="skill-detail-muted">{agent.description}</p>
                  ) : null}
                  <div className="mt-4">
                    <Button
                      href={clientAgentHref(agent.id)}
                      label="Open in client"
                      variant="primary"
                    />
                    <p className="skill-detail-muted mt-2">
                      No client installed? Ask your administrator.
                    </p>
                  </div>
                </header>

                <div className="skill-detail-instructions">
                  {content ? (
                    <>
                      <SkillContent
                        content={content.instructions || "_This agent has no instructions._"}
                      />
                      {content.prompt || content.starters.length ? (
                        // The same text styles as the instructions above.
                        <div className="skill-markdown">
                          {content.prompt ? (
                            <>
                              <h2>First message</h2>
                              <p>{content.prompt}</p>
                            </>
                          ) : null}
                          {content.starters.length ? (
                            <>
                              <h2>Starter questions</h2>
                              <ul>
                                {content.starters.map((starter, index) => (
                                  <li key={`${index}:${starter}`}>{starter}</li>
                                ))}
                              </ul>
                            </>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <p className="skill-detail-muted">
                      This agent is in a format ({agent.config.format}, version{" "}
                      {agent.config.version}) that is not shown here. Open it in the client.
                    </p>
                  )}
                </div>
              </Card>
            </div>
          </div>
          <aside className="skill-detail-sidebar" aria-label="Agent information">
            <Card padding={6}>
              <div className="skill-detail-sidebar-sections">
                <section>
                  <dl>
                    <div>
                      <dt>Shared by</dt>
                      <dd>{sharedByLabel(agent)}</dd>
                    </div>
                    <div>
                      <dt>Kept at</dt>
                      <dd>{agent.source.name}</dd>
                    </div>
                    <div>
                      <dt>Created</dt>
                      <dd>{agent.createdAt.slice(0, 10)}</dd>
                    </div>
                    <div>
                      <dt>Last changed</dt>
                      <dd>{agent.updatedAt.slice(0, 10)}</dd>
                    </div>
                    {neverExpires(agent.expiresAt) ? null : (
                      <div>
                        <dt>{agent.expired ? "Expired" : "Expires"}</dt>
                        <dd>{agent.expiresAt.slice(0, 10)}</dd>
                      </div>
                    )}
                    <div>
                      <dt>Agent ID</dt>
                      <dd>
                        <code>{agent.id}</code>
                      </dd>
                    </div>
                  </dl>
                </section>
                <section>
                  <h2>Use it</h2>
                  <p>In the desktop client, on the Agents page.</p>
                </section>
                <section>
                  <h2>Shared with holders of any of</h2>
                  {agent.scopes.length ? (
                    badges(agent.scopes, "granted")
                  ) : (
                    <p className="skill-detail-muted">Only you.</p>
                  )}
                </section>
                {content ? (
                  <>
                    <section>
                      <h2>Skills</h2>
                      {content.chosen ? (
                        content.chosen.skills.length ? (
                          badges(content.chosen.skills)
                        ) : (
                          <p className="skill-detail-muted">None.</p>
                        )
                      ) : (
                        <p className="skill-detail-muted">All skills of the person using it.</p>
                      )}
                    </section>
                    <section>
                      <h2>Connections</h2>
                      {content.chosen ? (
                        content.chosen.connections.length ? (
                          badges(content.chosen.connections, "resource")
                        ) : (
                          <p className="skill-detail-muted">None.</p>
                        )
                      ) : (
                        <p className="skill-detail-muted">
                          All connections of the person using it.
                        </p>
                      )}
                    </section>
                    {content.inputs.length ? (
                      <section>
                        <h2>Asks for</h2>
                        {badges(
                          content.inputs.map((input) =>
                            input.description && input.description !== input.key
                              ? `${input.key}: ${input.description}`
                              : input.key,
                          ),
                        )}
                      </section>
                    ) : null}
                  </>
                ) : null}
              </div>
            </Card>
          </aside>
        </div>
      </main>
    </div>
  );
}
