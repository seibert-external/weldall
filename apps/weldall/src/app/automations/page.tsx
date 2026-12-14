import type { CSSProperties } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { httpsHref } from "@/server/apps/href";
import { listVisibleAutomations } from "@/server/automations/service";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { refreshDueCatalogs } from "@/server/skills/catalogs";
import { DirectoryHeader } from "../_components/directory-header";
import { DirectoryUserMenu } from "../_components/directory-user-menu";
import { directoryMenu } from "../_components/directory-menu";
import { SkillIconTile } from "../_components/skill-icon-tile";

export const dynamic = "force-dynamic";

/**
 * The automations shared with the signed-in person through a permission they hold
 * (`listVisibleAutomations`, the list a client gets from `GET /api/me/automations`). Read-only:
 * Weldall runs none of them. A card links to the automation's repository (https only) and names
 * the link's host next to the repository name, since both come from the resource.
 */
export default async function AutomationsPage() {
  const [logoUrls, session] = await Promise.all([
    getEffectiveCliLogoUrls(),
    auth.api.getSession({ headers: await headers() }),
  ]);
  if (!session?.user.email) redirect("/login");

  after(() => refreshDueCatalogs());
  const [{ items }, menu] = await Promise.all([
    listVisibleAutomations({ email: session.user.email }),
    directoryMenu(session.user.email),
  ]);

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={session.user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <section className="skill-directory-layout" aria-label="Automations">
          <div className="skill-directory-results">
            <div className="skill-directory-results-heading">
              <h1>Automations</h1>
            </div>
            {items.length ? (
              <div className="skill-directory-list">
                {items.map((automation, index) => {
                  const repositoryHref = httpsHref(automation.repository.url);
                  return (
                    <article
                      className="skill-card"
                      key={automation.id}
                      style={
                        { "--skill-card-animation-order": Math.min(index, 8) } as CSSProperties
                      }
                    >
                      {repositoryHref ? (
                        <a
                          aria-label={`Open the repository of ${automation.title}`}
                          className="skill-card-link"
                          href={repositoryHref}
                          rel="noopener noreferrer"
                          target="_blank"
                        />
                      ) : null}
                      <div className="skill-card-heading">
                        <div className="skill-card-title">
                          <SkillIconTile seed={automation.id} />
                          <div className="skill-card-name">
                            <h2>{automation.title}</h2>
                          </div>
                        </div>
                        <p className="skill-card-preview">
                          <code>{automation.schedule.cron}</code> ({automation.schedule.timezone})
                        </p>
                        <div className="skill-card-tags">
                          <span className="skill-card-resource-tag">by {automation.owner}</span>
                          <span>{automation.sourceId}</span>
                          <span>
                            {repositoryHref
                              ? `${automation.repository.name} on ${new URL(repositoryHref).host}`
                              : automation.repository.name}
                          </span>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="skill-directory-empty">
                <h2>No automations are shared with you</h2>
                <p>Automations shared with a permission you hold appear here.</p>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
