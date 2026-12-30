import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auditRequestIdentifiers } from "@/server/audit/service";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { listLeasesForOwner } from "@/server/connectors/core/leases";
import { listDelegationsForOwner } from "@/server/delegations/lifecycle";
import { DirectoryHeader } from "../_components/directory-header";
import { directoryMenu } from "../_components/directory-menu";
import { DirectoryUserMenu } from "../_components/directory-user-menu";
import { RunningList, type Automation } from "./running-list";

export const metadata: Metadata = { title: "Running in your name | Weldall" };
export const dynamic = "force-dynamic";

/** Everything that works for the signed-in person while they are away, and how to end it. */
export default async function DelegationsPage() {
  const requestHeaders = await headers();
  const [logoUrls, session] = await Promise.all([
    getEffectiveCliLogoUrls(),
    auth.api.getSession({ headers: requestHeaders }),
  ]);
  if (!session?.user.email) redirect("/login");

  const { id, email } = session.user;
  const [delegations, { leases }, menu] = await Promise.all([
    listDelegationsForOwner(id),
    listLeasesForOwner({ id, ...auditRequestIdentifiers({ headers: requestHeaders }) }),
    directoryMenu(email),
  ]);
  // A group of leases is one permission: it was allowed at once and ends at once.
  const automations = new Map<string, Automation>();
  for (const { groupId, title, automationId, status, expiresAt, ...lease } of leases) {
    if (status !== "active" || !expiresAt) continue;
    const { connections } = automations.get(groupId) ?? { connections: [] };
    automations.set(groupId, {
      id: groupId,
      title,
      automationId,
      expiresAt: expiresAt.toISOString(),
      connections: [...connections, `${lease.connector} (${lease.connection})`].sort(),
    });
  }

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        <div className="grid gap-6">
          <h1 className="m-0 text-xl font-semibold">Running in your name</h1>
          <RunningList delegations={delegations} automations={[...automations.values()]} />
        </div>
      </main>
    </div>
  );
}
