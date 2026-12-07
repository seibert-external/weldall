"use client";

import { CLIENT_POLICY_APPROVAL_MODES } from "@weldall/sdk";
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

export const CLIENT_POLICY_DOCS_URL =
  "https://docs.weldall.ai/infrastructure-as-code/#client-policy";

type Field = keyof ClientPolicyDraft;

// What each field does in the desktop client, in the words of the people it affects.
const WHAT: Partial<Record<Field, string>> = {
  approvalMode:
    "When the app asks before it acts: chat only talks and uses no tools, approve asks before every tool call, smart_approve asks only before risky ones, auto never asks.",
  shell: "Whether the app may run commands in a terminal on the computer.",
  ownModels: "Whether people may use models and providers they set up themselves in the app.",
  sandbox: "Keeps the app's terminal commands and file tools inside the chat's project folder.",
  homeSkills:
    "Skills pinned at the top of the app's home screen, in this order. One skill slug per line.",
  extensions:
    'Turns app extensions on or off, for example "developer" (terminal and file tools). Extensions that ship with the app can be turned on or off, any other only off. JSON, e.g. {"developer": false}.',
  models:
    'The models people may choose in the app, all from one provider, each with its context limit in tokens and whether it reads images. JSON, e.g. {"provider": "example-provider", "allowed": [{"name": "example-large", "context_limit": 200000, "supports_vision": true}]}.',
  instructions: "Text added to the app's instructions for the members of this group.",
  modelKeyUrl:
    "Where the app fetches each person's own key for your model server, so nobody has to paste one. An https address; leave both fields empty for none.",
  modelKeyHosts:
    "Your model servers, one host per line. The app's AI tools may never ask them for the key. The URL's host must be one of them.",
  modelAppUrl: "Where the desktop app gets models: the model app's address.",
  modelAppModels:
    "Models from the model app this group may use in addition to the default's, one per line, as provider/model.",
};

// The default policy's own wording where the group's would be wrong.
const DEFAULT_WHAT: Partial<Record<Field, string>> = {
  modelAppModels:
    "The models from the model app everyone may use, one per line, as provider/model. Leave empty to allow every model.",
};

// How a group's value combines with the default and with a person's other groups.
const GROUP_RULE: Partial<Record<Field, string>> = {
  approvalMode: "If a person's groups differ, the most permissive mode wins.",
  shell: "On in any of a person's groups turns the terminal on for that person.",
  ownModels: "Allowed in any of a person's groups allows it for that person.",
  sandbox:
    "On only if every one of a person's groups that sets it says On, so Off here also turns it off for members of other groups.",
  homeSkills: "Pins from groups come before the default's.",
  extensions:
    "Per extension, On in any of a person's groups wins; the default's other extensions stay.",
  models: "Allowed models from all of a person's groups are combined.",
  modelAppModels:
    "Added to the default's models. Has no effect while the default lists none, because then every model is allowed.",
};

const INTRO: Record<ClientPolicyKind, string> = {
  group:
    "Applies to the members of this group. A field that is not set leaves the default policy in place.",
  default:
    "Applies to everyone. A group's policy replaces a field it sets. Leave a field not set to let the app decide.",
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
  const hint = (key: Field) =>
    [
      (kind === "default" && DEFAULT_WHAT[key]) || WHAT[key],
      kind === "group" ? GROUP_RULE[key] : undefined,
    ]
      .filter(Boolean)
      .join(" ");
  const set =
    <K extends keyof ClientPolicyDraft>(key: K) =>
    (value: string) =>
      onChange({ ...draft, [key]: value as ClientPolicyDraft[K] });
  const common = <K extends keyof ClientPolicyDraft>(key: K) => ({
    ...(hint(key) ? { description: hint(key) } : {}),
    ...(errors[key] ? { status: { type: "error" as const, message: errors[key] } } : {}),
    onChange: set(key),
    value: draft[key],
    width: "100%" as const,
  });

  return (
    <>
      <Text color="secondary">
        {INTRO[kind]}{" "}
        <a className="underline" href={CLIENT_POLICY_DOCS_URL} rel="noreferrer" target="_blank">
          How client policies work
        </a>
      </Text>
      <Selector
        label="Approval mode"
        options={[
          NOT_SET,
          ...CLIENT_POLICY_APPROVAL_MODES.map((mode) => ({ value: mode, label: mode })),
        ]}
        {...common("approvalMode")}
      />
      <Selector label="Shell" options={TOGGLE_OPTIONS} {...common("shell")} />
      <Selector label="Own models" options={TOGGLE_OPTIONS} {...common("ownModels")} />
      <Selector label="Sandbox" options={TOGGLE_OPTIONS} {...common("sandbox")} />
      <TextArea label="Home skills" rows={4} {...common("homeSkills")} />
      <TextArea label="Extensions" rows={4} {...common("extensions")} />
      <TextArea label="Models" rows={6} {...common("models")} />
      <TextArea label="Model app models" rows={4} {...common("modelAppModels")} />
      {kind === "group" ? (
        <TextArea label="Instructions" maxLength={100_000} rows={8} {...common("instructions")} />
      ) : (
        <>
          <TextInput label="Model app URL" {...common("modelAppUrl")} />
          <TextInput label="Model key URL" {...common("modelKeyUrl")} />
          <TextArea label="Model key hosts" rows={3} {...common("modelKeyHosts")} />
        </>
      )}
    </>
  );
}
