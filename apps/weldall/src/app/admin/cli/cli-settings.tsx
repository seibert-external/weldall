"use client";

import { useEffect, useId } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Card } from "@astryxdesign/core/Card";
import { Button } from "@astryxdesign/core/Button";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "@/trpc/react";
import { messages } from "../../messages/en";
import { HerocrumbsActions } from "../../_components/herocrumbs";
import { ClientPolicyFields } from "../../_components/client-policy-fields";
import {
  draftFromPolicy,
  policyFromDraft,
  policyToSave,
  validatePolicyDraft,
} from "../../_components/client-policy-draft";
import { useOperationToast } from "../../_components/use-operation-toast";

export function CliSettings() {
  const copy = messages.cliSettings;
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const formId = useId();
  const operationToast = useOperationToast();
  const settingsQuery = useQuery(trpc.admin.cli.get.queryOptions());
  const updateMutation = useMutation(
    trpc.admin.cli.update.mutationOptions({
      onSuccess: () => operationToast.success("CLI settings saved", "cli-settings-save"),
      onError: (error) =>
        operationToast.error("Could not save CLI settings", error, "cli-settings-save"),
    }),
  );
  const form = useForm({
    defaultValues: { appendix: "", logoUrl: "", darkLogoUrl: "", policy: draftFromPolicy(null) },
    onSubmit: async ({ value }) => {
      if (!settingsQuery.data) return;
      const policy = policyToSave("default", value.policy, settingsQuery.data.policy);
      const updated = await updateMutation.mutateAsync({
        appendix: value.appendix,
        logoUrl: value.logoUrl,
        darkLogoUrl: value.darkLogoUrl,
        ...(policy !== undefined ? { policy } : {}),
        expectedVersion: settingsQuery.data.version,
      });
      form.reset({
        appendix: updated.appendix,
        logoUrl: updated.logoUrl,
        darkLogoUrl: updated.darkLogoUrl,
        policy: draftFromPolicy(updated.policy),
      });
      await queryClient.invalidateQueries();
    },
  });

  useEffect(() => {
    if (settingsQuery.data)
      form.reset({
        appendix: settingsQuery.data.appendix,
        logoUrl: settingsQuery.data.logoUrl,
        darkLogoUrl: settingsQuery.data.darkLogoUrl,
        policy: draftFromPolicy(settingsQuery.data.policy),
      });
  }, [form, settingsQuery.data]);
  const storedPolicy = settingsQuery.data?.policy ?? null;

  if (settingsQuery.isPending) return <Text color="secondary">Loading CLI settings…</Text>;
  if (settingsQuery.error) {
    return (
      <Banner
        container="card"
        status="error"
        title="Could not load CLI settings"
        description={settingsQuery.error.message}
      />
    );
  }

  return (
    <>
      <HerocrumbsActions>
        <form.Subscribe selector={(state) => state.canSubmit}>
          {(canSubmit) => (
            <Button
              form={formId}
              isDisabled={!canSubmit}
              isLoading={updateMutation.isPending}
              label="Save"
              type="submit"
              variant="primary"
            />
          )}
        </form.Subscribe>
      </HerocrumbsActions>

      <div className="skill-detail-surface">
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
                name="logoUrl"
                validators={{
                  onChange: ({ value }) =>
                    value.length <= 2_000 ? undefined : copy.logoUrl.tooLong,
                  onSubmit: ({ value }) =>
                    value.length <= 2_000 ? undefined : copy.logoUrl.tooLong,
                }}
              >
                {(field) => (
                  <TextInput
                    label={copy.logoUrl.label}
                    onBlur={field.handleBlur}
                    onChange={field.handleChange}
                    placeholder={copy.logoUrl.placeholder}
                    value={String(field.state.value)}
                  />
                )}
              </form.Field>
              <form.Field
                name="darkLogoUrl"
                validators={{
                  onChange: ({ value }) =>
                    value.length <= 2_000 ? undefined : copy.darkLogoUrl.tooLong,
                  onSubmit: ({ value }) =>
                    value.length <= 2_000 ? undefined : copy.darkLogoUrl.tooLong,
                }}
              >
                {(field) => (
                  <TextInput
                    label={copy.darkLogoUrl.label}
                    onBlur={field.handleBlur}
                    onChange={field.handleChange}
                    placeholder={copy.darkLogoUrl.placeholder}
                    value={String(field.state.value)}
                  />
                )}
              </form.Field>
              <form.Field
                name="appendix"
                validators={{
                  onChange: ({ value }) =>
                    value.length <= 100_000
                      ? undefined
                      : "CLI appendix must be 100,000 characters or less.",
                  onSubmit: ({ value }) =>
                    value.length <= 100_000
                      ? undefined
                      : "CLI appendix must be 100,000 characters or less.",
                }}
              >
                {(field) => (
                  <TextArea
                    label="CLI appendix"
                    maxLength={100_000}
                    onBlur={field.handleBlur}
                    onChange={field.handleChange}
                    placeholder="Use this CLI for everything that is related to ACME Corp. and their internal tools like Stripe, Hubspot and Jira."
                    rows={24}
                    value={String(field.state.value)}
                  />
                )}
              </form.Field>
              <form.Field
                name="policy"
                validators={{
                  onChange: ({ value }) => validatePolicyDraft("default", value, storedPolicy),
                  onSubmit: ({ value }) => validatePolicyDraft("default", value, storedPolicy),
                }}
              >
                {(field) => {
                  const result = policyFromDraft("default", field.state.value, storedPolicy);
                  return (
                    <ClientPolicyFields
                      draft={field.state.value}
                      errors={"errors" in result ? result.errors : {}}
                      kind="default"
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
