"use client";

import { useRouter } from "next/navigation";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { ManagementBadge } from "@/components/admin/management-badge";
import { useTRPC } from "@/trpc/react";
import { CLIENT_POLICY_DOCS_URL } from "../../_components/client-policy-fields";
import { HerocrumbsActions } from "../../_components/herocrumbs";

export function ClientPoliciesPage() {
  const trpc = useTRPC();
  const router = useRouter();
  const defaultQuery = useQuery(trpc.admin.clientPolicies.getDefault.queryOptions());
  const groupsQuery = useQuery(trpc.admin.clientPolicies.listGroups.queryOptions());
  const groups = groupsQuery.data ?? [];
  const withPolicy = groups.filter((group) => group.policy);
  const withoutPolicy = groups.filter((group) => !group.policy);
  const error = defaultQuery.error ?? groupsQuery.error;

  return (
    <>
      <HerocrumbsActions>
        <Selector
          isDisabled={withoutPolicy.length === 0}
          isLabelHidden
          label="Add a policy for a group"
          onChange={(id) => router.push(`/admin/client-policies/${id}`)}
          options={withoutPolicy.map((group) => ({
            value: group.id,
            label: `${group.groupId} (${group.providerName})`,
          }))}
          placeholder="Add group policy…"
          value=""
          width={280}
        />
      </HerocrumbsActions>
      {error ? (
        <Banner
          container="card"
          description={error.message}
          status="error"
          title="Could not load client policies"
        />
      ) : null}
      <Text color="secondary">
        A client policy sets how the Weldall desktop client behaves: approval mode, sandbox, shell,
        reply suggestions, extensions, models and home skills. The default applies to everyone; a
        group&apos;s policy replaces the fields it sets for that group&apos;s members. A
        person&apos;s page shows the result.{" "}
        <a className="underline" href={CLIENT_POLICY_DOCS_URL} rel="noreferrer" target="_blank">
          How client policies work
        </a>
      </Text>
      <Card padding={6}>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="grid gap-2">
            <Heading level={2}>Default</Heading>
            <PolicyFields policy={defaultQuery.data?.policy ?? null} />
          </div>
          <Button href="/admin/client-policies/default" label="Edit default" variant="secondary" />
        </div>
      </Card>
      <Card padding={6}>
        <div className="grid gap-4">
          <Heading level={2}>Groups</Heading>
          {groupsQuery.isPending ? <Text color="secondary">Loading groups…</Text> : null}
          {!groupsQuery.isPending && withPolicy.length === 0 ? (
            <Text color="secondary">No group has its own policy.</Text>
          ) : null}
          {withPolicy.map((group) => (
            <a
              className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-border)] pt-4 text-inherit no-underline"
              href={`/admin/client-policies/${group.id}`}
              key={group.id}
            >
              <div className="grid gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="text-sm">{group.groupId}</code>
                  <Text color="secondary">{group.providerName}</Text>
                  <ManagementBadge management={group.management} />
                </div>
                <PolicyFields policy={group.policy} />
              </div>
              <Text color="secondary">Edit</Text>
            </a>
          ))}
        </div>
      </Card>
    </>
  );
}

/** The fields a policy sets, so the overview shows what each policy does at a glance. */
function PolicyFields({ policy }: { policy: Record<string, unknown> | null }) {
  const fields = Object.entries(policy ?? {}).filter(([name]) => name !== "version");
  if (!fields.length) return <Text color="secondary">Not set</Text>;
  return (
    <div className="flex flex-wrap gap-1">
      {fields.map(([name, value]) => (
        <Badge key={name} label={fieldLabel(name, value)} />
      ))}
    </div>
  );
}

function fieldLabel(name: string, value: unknown): string {
  if (typeof value === "boolean") return `${name}: ${value ? "on" : "off"}`;
  if (name === "approvalMode") return `${name}: ${String(value)}`;
  return name;
}
