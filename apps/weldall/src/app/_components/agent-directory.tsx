"use client";

import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { parseAsString, parseAsStringEnum, useQueryStates } from "nuqs";
import { useMemo, type CSSProperties } from "react";
import { SkillIconTile } from "./skill-icon-tile";

/** A shared agent as the directory shows it on a card. */
export interface DirectoryAgent {
  id: string;
  name: string;
  description: string;
  own: boolean;
  /** "You" for the person's own. */
  sharedBy: string;
  scopes: string[];
  resource: { key: string; name: string };
  updatedAt: string;
  expired: boolean;
  /** The skills the agent chose; empty when it uses all of them or its content is not shown. */
  skills: string[];
}

const SHARES = ["all", "mine", "others"] as const;
type Share = (typeof SHARES)[number];
const shareLabels: Record<Share, string> = {
  all: "All",
  mine: "Shared by me",
  others: "Shared with me",
};
const SORTS = ["name", "changed"] as const;
type Sort = (typeof SORTS)[number];
const shareOptions = SHARES.filter((share) => share !== "all").map((share) => ({
  value: share,
  label: shareLabels[share],
}));
const sortOptions = [
  { value: "name", label: "Name" },
  { value: "changed", label: "Last changed" },
];

/**
 * The agents shared with the signed-in person, as cards like the skills: filtered by who shared,
 * by resource and by permission, searched and sorted. A card opens the agent's page.
 */
export function AgentDirectory({ agents }: { agents: DirectoryAgent[] }) {
  const [state, setState] = useQueryStates(
    {
      q: parseAsString.withDefault(""),
      resource: parseAsString.withDefault(""),
      scope: parseAsString.withDefault(""),
      share: parseAsStringEnum<Share>([...SHARES]).withDefault("all"),
      sort: parseAsStringEnum<Sort>([...SORTS]).withDefault("name"),
    },
    { history: "replace", shallow: true },
  );
  const options = (pairs: Array<[string, string]>) =>
    Array.from(new Map(pairs))
      .map(([value, label]) => ({ value, label }))
      .sort((left, right) => left.label.localeCompare(right.label));
  const resourceOptions = useMemo(
    () => options(agents.map((agent) => [agent.resource.key, agent.resource.name])),
    [agents],
  );
  const scopeOptions = useMemo(
    () =>
      options(
        agents.flatMap((agent) => agent.scopes.map((scope): [string, string] => [scope, scope])),
      ),
    [agents],
  );
  const resource = resourceOptions.some(({ value }) => value === state.resource)
    ? state.resource
    : "";
  const scope = scopeOptions.some(({ value }) => value === state.scope) ? state.scope : "";
  const terms = useMemo(
    () => state.q.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean),
    [state.q],
  );
  const shown = useMemo(
    () =>
      agents
        .filter(
          (agent) =>
            (state.share === "all" || (state.share === "mine") === agent.own) &&
            (!resource || agent.resource.key === resource) &&
            (!scope || agent.scopes.includes(scope)) &&
            matches(agent, terms),
        )
        .sort((left, right) =>
          state.sort === "changed"
            ? right.updatedAt.localeCompare(left.updatedAt) || left.name.localeCompare(right.name)
            : left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
        ),
    [agents, resource, scope, state.share, state.sort, terms],
  );

  return (
    <section className="skill-directory-layout" aria-label="Agents">
      <div className="skill-directory-results">
        <div className="skill-directory-results-heading">
          <h1>{state.share === "all" ? "All agents" : shareLabels[state.share]}</h1>
          <div className="directory-heading-actions">
            <Selector
              changeAction={async (value) => {
                await setState({ sort: value === "changed" ? "changed" : null });
              }}
              isLabelHidden
              label="Sort agents"
              options={sortOptions}
              size="lg"
              startIcon="arrowsUpDown"
              value={state.sort}
              width={168}
            />
            <Selector
              hasClear
              isLabelHidden
              changeAction={async (value) => {
                await setState({ share: value === "mine" || value === "others" ? value : null });
              }}
              label="Filter by who shared"
              options={shareOptions}
              placeholder="Shared by anyone"
              size="lg"
              value={state.share === "all" ? null : state.share}
              width={190}
            />
            <Selector
              hasClear
              isLabelHidden
              changeAction={async (value) => {
                await setState({ resource: value });
              }}
              label="Filter by resource"
              options={resourceOptions}
              placeholder="All resources"
              size="lg"
              value={resource || null}
              width={190}
            />
            <Selector
              hasClear
              isLabelHidden
              changeAction={async (value) => {
                await setState({ scope: value });
              }}
              label="Filter by permission"
              options={scopeOptions}
              placeholder="All permissions"
              size="lg"
              value={scope || null}
              width={220}
            />
            <div className="directory-inline-search">
              <TextInput
                hasClear
                isLabelHidden
                label="Search agents"
                onChange={(value) => void setState({ q: value || null })}
                placeholder="Search agents"
                startIcon="search"
                value={state.q}
                width="100%"
              />
            </div>
          </div>
        </div>
        {shown.length ? (
          <div className="skill-directory-list">
            {shown.map((agent, index) => (
              <AgentCard agent={agent} animationOrder={Math.min(index, 8)} key={agent.id} />
            ))}
          </div>
        ) : (
          <div className="skill-directory-empty">
            <h2>{agents.length ? "No matching agents" : "No agents are shared with you"}</h2>
            <p>
              {agents.length
                ? "Try another search or another filter."
                : "An agent is made and shared in the client. Agents shared with a permission you hold appear here."}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

function AgentCard({ agent, animationOrder }: { agent: DirectoryAgent; animationOrder: number }) {
  const style = { "--skill-card-animation-order": animationOrder } as CSSProperties;
  return (
    <article className="skill-card" style={style}>
      <a
        aria-label={`View ${agent.name}`}
        className="skill-card-link"
        href={`/agent/${encodeURIComponent(agent.id)}`}
      />
      <div className="skill-card-heading">
        <div className="skill-card-title">
          <SkillIconTile seed={agent.id} />
          <div className="skill-card-name">
            <h2>{agent.name}</h2>
          </div>
        </div>
        {agent.description && agent.description !== agent.name ? (
          <p className="skill-card-preview">{agent.description}</p>
        ) : null}
        <div className="skill-card-tags">
          <span className="skill-card-resource-tag">
            {agent.own ? "Shared by you" : `By ${agent.sharedBy}`}
          </span>
          {agent.expired ? <span>Not confirmed for a while</span> : null}
          {agent.skills.map((skill) => (
            <span key={skill}>{skill}</span>
          ))}
        </div>
      </div>
    </article>
  );
}

function matches(agent: DirectoryAgent, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const text = [
    agent.name,
    agent.description,
    agent.sharedBy,
    agent.resource.name,
    ...agent.scopes,
    ...agent.skills,
  ]
    .join(" ")
    .toLocaleLowerCase();
  return terms.every((term) => text.includes(term));
}
