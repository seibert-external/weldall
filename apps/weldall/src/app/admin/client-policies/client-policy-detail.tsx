"use client";

import { useEffect, useId } from "react";
import { useRouter } from "next/navigation";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Text } from "@astryxdesign/core/Text";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ManagementBadge } from "@/components/admin/management-badge";
import { useTRPC } from "@/trpc/react";
import { ClientPolicyFields } from "../../_components/client-policy-fields";
import {
  draftFromPolicy,
  policyFromDraft,
  validatePolicyDraft,
} from "../../_components/client-policy-draft";
import { HerocrumbsActions, HerocrumbsTitle } from "../../_components/herocrumbs";
import { useOperationToast } from "../../_components/use-operation-toast";

export function ClientPolicyDetail({ target }: { target: string }) {
  const kind = target === "default" ? "default" : "group";
  const trpc = useTRPC();
  const router = useRouter();
  const queryClient = useQueryClient();
  const formId = useId();
  const operationToast = useOperationToast();
  const defaultQuery = useQuery({
    ...trpc.admin.clientPolicies.getDefault.queryOptions(),
    enabled: kind === "default",
  });
  const groupsQuery = useQuery({
    ...trpc.admin.clientPolicies.listGroups.queryOptions(),
    enabled: kind === "group",
  });
  const group = groupsQuery.data?.find(({ id }) => id === target);
  const query =
    kind === "default"
      ? defaultQuery
      : {
          ...groupsQuery,
          data: group,
          error:
            groupsQuery.error ??
            (groupsQuery.data && !group ? new Error("Group assignment not found.") : null),
        };
  const stored = query.data?.policy ?? null;
  const onSuccess = async () => {
    operationToast.success("Client policy saved", "client-policy-save");
    await queryClient.invalidateQueries();
    router.push("/admin/client-policies");
  };
  const onError = (error: { message: string }) =>
    operationToast.error("Could not save client policy", error, "client-policy-save");
  const updateDefault = useMutation(
    trpc.admin.clientPolicies.updateDefault.mutationOptions({ onSuccess, onError }),
  );
  const updateGroup = useMutation(
    trpc.admin.clientPolicies.updateGroup.mutationOptions({ onSuccess, onError }),
  );
  const form = useForm({
    defaultValues: { policy: draftFromPolicy(null) },
    onSubmit: async ({ value }) => {
      if (!query.data) return;
      const result = policyFromDraft(kind, value.policy, stored);
      if ("errors" in result) return;
      const expectedVersion = query.data.version;
      if (kind === "default")
        await updateDefault.mutateAsync({
          policy: result.policy as Parameters<typeof updateDefault.mutateAsync>[0]["policy"],
          expectedVersion,
        });
      else
        await updateGroup.mutateAsync({
          id: target,
          policy: result.policy as Parameters<typeof updateGroup.mutateAsync>[0]["policy"],
          expectedVersion,
        });
    },
  });

  useEffect(() => {
    if (query.data) form.reset({ policy: draftFromPolicy(query.data.policy) });
  }, [form, query.data]);

  const title =
    kind === "default" ? "Default client policy" : `Client policy for ${group?.groupId ?? "group"}`;
  if (query.isPending) {
    return (
      <>
        <HerocrumbsTitle title={title} />
        <Text color="secondary">Loading client policy…</Text>
      </>
    );
  }
  if (query.error) {
    return (
      <>
        <HerocrumbsTitle title={title} />
        <Banner
          container="card"
          description={query.error.message}
          status="error"
          title="Could not load client policy"
        />
      </>
    );
  }

  return (
    <>
      <HerocrumbsTitle title={title} />
      <HerocrumbsActions>
        <Button href="/admin/client-policies" label="Cancel" variant="secondary" />
        <form.Subscribe selector={(state) => state.canSubmit}>
          {(canSubmit) => (
            <Button
              form={formId}
              isDisabled={!canSubmit}
              isLoading={updateDefault.isPending || updateGroup.isPending}
              label="Save"
              type="submit"
              variant="primary"
            />
          )}
        </form.Subscribe>
      </HerocrumbsActions>
      <div className="skill-detail-surface">
        {group ? (
          <div className="flex flex-wrap items-center gap-2">
            <Text color="secondary">
              Group <code>{group.groupId}</code> from {group.providerName}.{" "}
              <a className="underline" href={`/admin/group-assignments/${group.id}`}>
                Its scopes
              </a>
            </Text>
            <ManagementBadge management={group.management} />
          </div>
        ) : null}
        <Card padding={6}>
          <form
            className="admin-dialog-form"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void form.handleSubmit();
            }}
          >
            <FormLayout>
              <form.Field
                name="policy"
                validators={{
                  onChange: ({ value }) => validatePolicyDraft(kind, value, stored),
                }}
              >
                {(field) => {
                  const result = policyFromDraft(kind, field.state.value, stored);
                  return (
                    <ClientPolicyFields
                      draft={field.state.value}
                      errors={"errors" in result ? result.errors : {}}
                      kind={kind}
                      onChange={field.handleChange}
                    />
                  );
                }}
              </form.Field>
            </FormLayout>
          </form>
        </Card>
      </div>
    </>
  );
}
