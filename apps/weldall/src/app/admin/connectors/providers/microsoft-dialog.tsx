"use client";
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { TextInput } from "@astryxdesign/core/TextInput";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Switch } from "@astryxdesign/core/Switch";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { microsoftConfigSchema } from "@/server/connectors/providers/microsoft/config";
import { scopeCatalog } from "@/server/connectors/providers/microsoft/setup";
import type { ConnectorConfigInput } from "@/server/connectors/contracts";
import { useTRPC } from "@/trpc/react";
import { EnvelopeProviderField } from "../envelope-provider-field";
import type { ConnectorDialogProps } from "../provider-dialog";

type MicrosoftInput = Extract<ConnectorConfigInput, { type: "microsoft" }>;
type Props = Omit<ConnectorDialogProps, "connector"> & {
  connector:
    | (Omit<NonNullable<ConnectorDialogProps["connector"]>, "config"> & {
        config: Extract<
          NonNullable<ConnectorDialogProps["connector"]>["config"],
          { type: "microsoft" }
        >;
      })
    | null;
};
const permissionOptions = scopeCatalog
  .filter((scope) => !scope.required)
  .map((scope) => ({ value: scope.id, label: `${scope.label} (${scope.id})` }));
/** Microsoft-only configuration stays outside shared connector forms. */
export function MicrosoftConnectorDialog({
  connector,
  scopeOptions,
  onClose,
  onDelete,
  onSaved,
}: Props) {
  const trpc = useTRPC();
  const formId = useId();
  const [value, setValue] = useState<MicrosoftInput>(
    connector?.config ?? {
      key: "",
      name: "",
      type: "microsoft",
      enabled: false,
      envelopeProvider: "LOCAL_ENV",
      requiredScopes: [],
      provider: {
        tenantId: "",
        clientId: "",
        allowedScopes: [],
      },
    },
  );
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string>();
  const save = useMutation(trpc.admin.managed.saveConnector.mutationOptions());
  const provider = (patch: Partial<MicrosoftInput["provider"]>) =>
    setValue((prior) => ({ ...prior, provider: { ...prior.provider, ...patch } }));
  const close = () => {
    if (!save.isPending) onClose();
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => {
        if (!open) close();
      }}
      purpose="form"
      width="min(760px, calc(100vw - 32px))"
    >
      <Layout
        header={
          <DialogHeader
            title={connector ? "Edit Microsoft connector" : "Add Microsoft connector"}
            subtitle="One Entra tenant and one app registration per connector. Allow exactly the permissions consented in Entra."
            onOpenChange={(open) => {
              if (!open) close();
            }}
          />
        }
        content={
          <LayoutContent>
            <form
              id={formId}
              className="admin-dialog-form"
              onSubmit={async (event) => {
                event.preventDefault();
                setError(undefined);
                const parsed = microsoftConfigSchema.safeParse(value.provider);
                if (!parsed.success) {
                  setError(parsed.error.issues.map((issue) => issue.message).join(" "));
                  return;
                }
                try {
                  await save.mutateAsync({
                    ...(connector ? { id: connector.id } : {}),
                    version: connector?.version ?? null,
                    config: { ...value, provider: parsed.data },
                    ...(secret ? { providerSecrets: { clientSecret: secret } } : {}),
                  });
                  await onSaved();
                } catch {
                  /* Mutation renders the sanitized server error below. */
                }
              }}
            >
              <FormLayout>
                <TextInput
                  label="Connector key"
                  isRequired
                  isDisabled={Boolean(connector)}
                  value={value.key}
                  onChange={(key) => setValue({ ...value, key })}
                  width="100%"
                />
                <TextInput
                  label="Name"
                  isRequired
                  value={value.name}
                  onChange={(name) => setValue({ ...value, name })}
                  width="100%"
                />
                <TextInput
                  label="Directory (tenant) ID"
                  isRequired
                  value={value.provider.tenantId}
                  onChange={(tenantId) => provider({ tenantId })}
                  width="100%"
                />
                <TextInput
                  label="Application (client) ID"
                  isRequired
                  value={value.provider.clientId}
                  onChange={(clientId) => provider({ clientId })}
                  width="100%"
                />
                <TextInput
                  label="Client secret"
                  type="password"
                  isRequired={
                    (value.enabled && !connector?.secretConfigured) ||
                    Boolean(
                      connector?.secretConfigured &&
                      (value.provider.clientId !== connector.config.provider.clientId ||
                        value.provider.tenantId !== connector.config.provider.tenantId),
                    )
                  }
                  description="Optional for disabled drafts. Provisioning does not enable the connector; IaC manages public configuration only."
                  value={secret}
                  onChange={setSecret}
                  placeholder={
                    connector?.secretConfigured
                      ? "Leave empty to keep existing secret"
                      : "Enter client secret"
                  }
                  width="100%"
                />
                <MultiSelector
                  label="Allowed permissions"
                  value={value.provider.allowedScopes}
                  options={permissionOptions}
                  onChange={(allowedScopes) => provider({ allowedScopes })}
                  hasSearch
                  searchPlaceholder="Search permissions..."
                  width="100%"
                />
                <MultiSelector
                  label="Required Weldall scopes"
                  value={value.requiredScopes}
                  options={scopeOptions.map((scope) => ({ value: scope.key, label: scope.key }))}
                  onChange={(requiredScopes) => setValue({ ...value, requiredScopes })}
                  width="100%"
                />
                <EnvelopeProviderField
                  existing={Boolean(connector)}
                  value={value.envelopeProvider}
                  onChange={(envelopeProvider) => setValue({ ...value, envelopeProvider })}
                />
                <Switch
                  label="Enabled"
                  value={value.enabled}
                  onChange={(enabled) => setValue({ ...value, enabled })}
                />
                {(error || save.error) && (
                  <Banner
                    status="error"
                    title="Cannot save connector"
                    description={error ?? save.error?.message}
                  />
                )}
              </FormLayout>
            </form>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <div className="flex w-full justify-end gap-2">
              {connector && (
                <Button
                  type="button"
                  label="Delete connector"
                  variant="destructive"
                  isDisabled={save.isPending}
                  onClick={() => onDelete(connector)}
                />
              )}
              <Button
                type="button"
                label="Cancel"
                variant="secondary"
                isDisabled={save.isPending}
                onClick={close}
              />
              <Button
                type="submit"
                form={formId}
                label="Save connector"
                isLoading={save.isPending}
                isDisabled={save.isPending}
              />
            </div>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
