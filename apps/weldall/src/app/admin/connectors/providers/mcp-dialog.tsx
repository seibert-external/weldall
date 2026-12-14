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
import { mcpServerConfigSchema } from "@weldall/sdk/mcp";
import type { ConnectorConfigInput } from "@/server/connectors/contracts";
import { useTRPC } from "@/trpc/react";
import { EnvelopeProviderField } from "../envelope-provider-field";
import type { ConnectorDialogProps } from "../provider-dialog";

type McpInput = Extract<ConnectorConfigInput, { type: "mcp" }>;
type Props = Omit<ConnectorDialogProps, "connector"> & {
  connector: (NonNullable<ConnectorDialogProps["connector"]> & { config: McpInput }) | null;
};
export function McpServerConnectorDialog({
  connector,
  scopeOptions,
  onClose,
  onDelete,
  onSaved,
}: Props) {
  const trpc = useTRPC();
  const formId = useId();
  const [value, setValue] = useState<McpInput>(
    connector?.config ?? {
      key: "",
      name: "",
      type: "mcp",
      enabled: false,
      envelopeProvider: "LOCAL_ENV",
      requiredScopes: [],
      provider: { url: "", scopes: [] },
    },
  );
  const [scopes, setScopes] = useState(value.provider.scopes.join(" "));
  const [clientId, setClientId] = useState(value.provider.clientId ?? "");
  const [authorizationServer, setAuthorizationServer] = useState(
    value.provider.authorizationServer ?? "",
  );
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string>();
  const save = useMutation(trpc.admin.managed.saveConnector.mutationOptions());
  const close = () => {
    if (!save.isPending) onClose();
  };
  const origin = typeof window === "undefined" ? "https://<weldall>" : window.location.origin;
  const redirectUri = value.key
    ? `${origin}/api/connectors/mcp/callback/${value.key}`
    : "shown here once the connector key is entered";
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
            title={connector ? "Edit MCP server connector" : "Add MCP server connector"}
            subtitle="Connects a remote MCP server (Streamable HTTP). Each user signs in to the server with OAuth."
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
                const parsed = mcpServerConfigSchema.safeParse({
                  url: value.provider.url.trim(),
                  scopes: scopes.split(/[\s,]+/).filter(Boolean),
                  ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
                  ...(authorizationServer.trim()
                    ? { authorizationServer: authorizationServer.trim() }
                    : {}),
                });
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
                  label="Server URL"
                  isRequired
                  description="The MCP endpoint, for example https://mcp.example.com/mcp. Changing it later requires deleting existing connections."
                  value={value.provider.url}
                  onChange={(url) => setValue({ ...value, provider: { ...value.provider, url } })}
                  width="100%"
                />
                <TextInput
                  label="OAuth scopes"
                  description="Separated by spaces. Leave empty to let the server choose."
                  value={scopes}
                  onChange={setScopes}
                  width="100%"
                />
                <TextInput
                  label="OAuth client ID"
                  description={`Leave empty if the server supports dynamic client registration. Otherwise create an OAuth app at the provider with the redirect URI ${redirectUri}`}
                  value={clientId}
                  onChange={setClientId}
                  width="100%"
                />
                <TextInput
                  label="Authorization server"
                  isRequired={Boolean(clientId.trim())}
                  description="Issuer URL of the OAuth app's authorization server, required with a client ID. Weldall sends the client ID and secret only there."
                  value={authorizationServer}
                  onChange={setAuthorizationServer}
                  width="100%"
                />
                <TextInput
                  label="Client secret"
                  type="password"
                  description="Only for a confidential OAuth app. Stored encrypted and never shown again; IaC manages public configuration only. Changing the server URL, client ID or authorization server clears the stored secret unless you enter it again."
                  value={secret}
                  onChange={setSecret}
                  placeholder={
                    connector?.secretConfigured ? "Leave empty to keep existing secret" : "Optional"
                  }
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
