"use client";

import { CLIENT_POLICY_APPROVAL_MODES } from "@weldall/sdk";
import { Heading } from "@astryxdesign/core/Heading";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import {
  type ClientPolicyDraft,
  type ClientPolicyDraftErrors,
  type ClientPolicyKind,
} from "./client-policy-draft";

const NOT_SET = { value: "unset", label: "Not set" };
const TOGGLE_OPTIONS = [NOT_SET, { value: "on", label: "On" }, { value: "off", label: "Off" }];

// Each hint states the merge rule an admin needs at that field: how a group's value combines with
// the default and with the person's other groups.
const HINTS: Record<ClientPolicyKind, Record<string, string>> = {
  group: {
    intro:
      "Applies to the members of this group. A field that is not set leaves the default policy in place.",
    approvalMode: "If a person's groups differ, the most permissive mode wins.",
    shell: "On in any of a person's groups turns the shell on for that person.",
    sandbox:
      "The sandbox is on only if every one of a person's groups that sets it says On. Off here also turns it off for members of other groups.",
    homeSkills: "One skill slug per line. Pins from groups come before the default's.",
    extensions:
      "JSON, e.g. {\"developer\": false}. Per extension, On in any of a person's groups wins; the default's other extensions stay.",
    models:
      'JSON, e.g. {"provider": "example-provider", "allowed": [{"name": "example-large", "context_limit": 200000, "supports_vision": true}]}. Allowed models from all groups are combined.',
    instructions: "Added to the client's instructions for members of this group.",
  },
  default: {
    intro:
      "Applies to everyone. A group's policy replaces a field it sets. Leave a field not set to let the client decide.",
    homeSkills: "One skill slug per line.",
    extensions: 'JSON, e.g. {"developer": false}.',
    models:
      'JSON, e.g. {"provider": "example-provider", "allowed": [{"name": "example-large", "context_limit": 200000, "supports_vision": true}]}.',
    modelKeyUrl:
      "Where the client fetches each person's model key. Leave both fields empty for none.",
    modelKeyHosts: "One host per line. The URL's host must be one of them.",
  },
};

export function ClientPolicyFields({
  kind,
  draft,
  errors,
  onChange,
}: {
  kind: ClientPolicyKind;
  draft: ClientPolicyDraft;
  errors: ClientPolicyDraftErrors;
  onChange: (draft: ClientPolicyDraft) => void;
}) {
  const hints = HINTS[kind];
  const set =
    <K extends keyof ClientPolicyDraft>(key: K) =>
    (value: string) =>
      onChange({ ...draft, [key]: value as ClientPolicyDraft[K] });
  const common = <K extends keyof ClientPolicyDraft>(key: K) => ({
    ...(hints[key] ? { description: hints[key] } : {}),
    ...(errors[key] ? { status: { type: "error" as const, message: errors[key] } } : {}),
    onChange: set(key),
    value: draft[key],
    width: "100%" as const,
  });

  return (
    <>
      <Heading level={3}>Client policy</Heading>
      <Text color="secondary">{hints.intro}</Text>
      <Selector
        label="Approval mode"
        options={[
          NOT_SET,
          ...CLIENT_POLICY_APPROVAL_MODES.map((mode) => ({ value: mode, label: mode })),
        ]}
        {...common("approvalMode")}
      />
      <Selector label="Shell" options={TOGGLE_OPTIONS} {...common("shell")} />
      <Selector label="Sandbox" options={TOGGLE_OPTIONS} {...common("sandbox")} />
      <TextArea label="Home skills" rows={4} {...common("homeSkills")} />
      <TextArea label="Extensions" rows={4} {...common("extensions")} />
      <TextArea label="Models" rows={6} {...common("models")} />
      {kind === "group" ? (
        <TextArea label="Instructions" maxLength={100_000} rows={8} {...common("instructions")} />
      ) : (
        <>
          <TextInput label="Model key URL" {...common("modelKeyUrl")} />
          <TextArea label="Model key hosts" rows={3} {...common("modelKeyHosts")} />
        </>
      )}
    </>
  );
}
