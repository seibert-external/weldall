"use client";

import { CLIENT_POLICY_APPROVAL_MODES } from "@weldall/sdk";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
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
  sandbox: "Keeps the app's terminal commands and file tools inside the chat's project folder.",
  homeSkills:
    "Skills pinned at the top of the app's home screen, in this order. One skill slug per line.",
  extensions:
    'Turns app extensions on or off, for example "developer" (terminal and file tools). Extensions that ship with the app can be turned on or off, any other only off. JSON, e.g. {"developer": false}.',
  models:
    'The models people may choose in the app, all from one provider, each with its context limit in tokens and whether it reads images. JSON, e.g. {"provider": "example-provider", "allowed": [{"name": "example-large", "context_limit": 200000, "supports_vision": true}]}.',
  instructions: "Text added to the app's instructions for the members of this group.",
  modelAccess:
    'How the app reaches your models, in one of three ways. One central key: run the model app and enter its address, {"app": "https://models.example.com"}. A proxy that issues each person a key: {"endpoint": "https://llm.example.com/v1", "api": "openai", "credential": {"route": "https://llm.example.com/weldall/key", "scope": "llm:key"}}; the app fetches the key from the route with the person\'s Weldall sign-in, and the scope must belong to a resource that accepts the route. People who already have their own keys: {"endpoint": "...", "api": "openai", "credential": "user"}; each person enters their key in the app. "api" is openai or anthropic; add "header": "api-key" when the endpoint expects the key in another header. Never put a key here: everyone can read their policy.',
};

// How a group's value combines with the default and with a person's other groups.
const GROUP_RULE: Partial<Record<Field, string>> = {
  approvalMode: "If a person's groups differ, the most permissive mode wins.",
  shell: "On in any of a person's groups turns the terminal on for that person.",
  sandbox:
    "On only if every one of a person's groups that sets it says On, so Off here also turns it off for members of other groups.",
  homeSkills: "Pins from groups come before the default's.",
  extensions:
    "Per extension, On in any of a person's groups wins; the default's other extensions stay.",
  models: "Allowed models from all of a person's groups are combined.",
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
    [WHAT[key], kind === "group" ? GROUP_RULE[key] : undefined].filter(Boolean).join(" ");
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
      <Selector label="Sandbox" options={TOGGLE_OPTIONS} {...common("sandbox")} />
      <TextArea label="Home skills" rows={4} {...common("homeSkills")} />
      <TextArea label="Extensions" rows={4} {...common("extensions")} />
      <TextArea label="Models" rows={6} {...common("models")} />
      {kind === "group" ? (
        <TextArea label="Instructions" maxLength={100_000} rows={8} {...common("instructions")} />
      ) : (
        <TextArea label="Model access" rows={6} {...common("modelAccess")} />
      )}
    </>
  );
}
