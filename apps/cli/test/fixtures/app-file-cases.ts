/**
 * Shared cases for the marker file `weldall-app.yml`. This file is copied verbatim between the
 * Weldall CLI (`apps/cli/test/fixtures/app-file-cases.ts`, checked by `test/app-file.test.ts`
 * against `src/publish/app-file.ts`) and the registry (`test/fixtures/app-file-cases.ts`, checked
 * by `test/app-definition.test.ts` against `src/apps/definition.ts`): the CLI refuses to publish
 * exactly the files the registry refuses to read. Change both copies together, and never import
 * anything here.
 *
 * `problem` is text both sides' problem descriptions contain (a field name or a fixed word);
 * without it the file is valid, and `app`, when given, is what both read from it.
 */
export interface AppFileCase {
  name: string;
  file: string;
  problem?: string;
  app?: {
    version: number;
    name: string;
    description: string;
    scopes: string[];
    url?: string;
  };
}

const valid = [
  "version: 1",
  "name: Meeting rooms",
  "description: It shows free meeting rooms",
].join("\n");
const BASE = {
  version: 1,
  name: "Meeting rooms",
  description: "It shows free meeting rooms",
  scopes: [],
};
const withLine = (line: string) => `${valid}\n${line}`;
const withScopes = (...scopes: string[]) =>
  `${valid}\nscopes:\n${scopes.map((scope) => `  - ${JSON.stringify(scope)}`).join("\n")}`;
const replacing = (field: "version" | "name" | "description", value: string) =>
  valid
    .split("\n")
    .map((line) => (line.startsWith(`${field}:`) ? `${field}: ${value}` : line))
    .join("\n");

export const APP_FILE_CASES: AppFileCase[] = [
  {
    name: "the full example",
    file: [
      "version: 1",
      "name: Travel expenses            # required, single line",
      "description: Submit and track travel expense claims",
      "scopes:",
      "  - registry:team-sales",
      "  - intranet:user",
      "url: https://travel.example.com",
    ].join("\n"),
    app: {
      version: 1,
      name: "Travel expenses",
      description: "Submit and track travel expense claims",
      scopes: ["intranet:user", "registry:team-sales"],
      url: "https://travel.example.com/",
    },
  },
  {
    name: "only version, name and description",
    file: valid,
    app: {
      version: 1,
      name: "Meeting rooms",
      description: "It shows free meeting rooms",
      scopes: [],
    },
  },
  {
    name: "text that is cleaned",
    file: 'version: 1\nname: "  Travel  expenses "\ndescription: |\n  First line\r\n  Second line\n',
    app: {
      version: 1,
      name: "Travel  expenses",
      description: "First line\nSecond line",
      scopes: [],
    },
  },
  { name: "an empty list of scopes", file: withLine("scopes: []") },
  { name: "emoji with a joiner", file: replacing("name", '"Team \\U0001F469\\u200d\\U0001F4BB"') },
  {
    name: "a script that needs a joiner",
    file: replacing("description", '"\\u0645\\u06cc\\u200c\\u062e\\u0648\\u0627\\u0647\\u0645"'),
  },
  { name: "a byte order mark", file: `﻿${valid}` },
  { name: "a comment only line", file: `# notes\n${valid}` },

  {
    name: "a punycode host that the URL parser of Bun refuses",
    file: withLine("url: https://xn--a.example"),
    app: { ...BASE, url: "https://xn--a.example/" },
  },
  {
    name: "a link in upper case with the default port and a query",
    file: withLine("url: HTTPS://Rooms.Example.com:443?x=1"),
    app: { ...BASE, url: "https://rooms.example.com/?x=1" },
  },
  {
    name: "a link with a port and a path",
    file: withLine("url: https://rooms.example.com:8443/Floor/2#map"),
    app: { ...BASE, url: "https://rooms.example.com:8443/Floor/2#map" },
  },
  {
    name: "a link to an IPv4 address",
    file: withLine("url: https://192.0.2.1/rooms"),
    app: { ...BASE, url: "https://192.0.2.1/rooms" },
  },
  {
    name: "an emoji with a variation selector before the joiner",
    file: replacing("name", '"Hot \\u2764\\ufe0f\\u200d\\U0001F525"'),
  },
  { name: "another version", file: replacing("version", "2"), problem: "version" },
  { name: "a version as text", file: replacing("version", '"1"'), problem: "version" },
  { name: "no version", file: valid.replace("version: 1\n", ""), problem: "version" },
  { name: "no name", file: valid.replace("name: Meeting rooms\n", ""), problem: "name" },
  { name: "an empty name", file: replacing("name", '"  "'), problem: "name" },
  { name: "a name on two lines", file: replacing("name", '"Meeting\\nrooms"'), problem: "name" },
  { name: "a long name", file: replacing("name", "x".repeat(121)), problem: "name" },
  { name: "an empty description", file: replacing("description", '""'), problem: "description" },
  {
    name: "a description of only a joiner",
    file: replacing("description", '"\\u200d"'),
    problem: "description",
  },
  {
    name: "a long description",
    file: replacing("description", "x".repeat(1_001)),
    problem: "description",
  },
  {
    name: "a zero-width space",
    file: replacing("name", '"Meeting\\u200brooms"'),
    problem: "invisible",
  },
  {
    name: "a direction override",
    file: replacing("description", '"abc\\u202edef"'),
    problem: "invisible",
  },
  {
    name: "a control character",
    file: replacing("description", '"a\\u0007b"'),
    problem: "control",
  },
  { name: "an http link", file: withLine("url: http://rooms.example.com"), problem: "https" },
  {
    name: "a link with credentials",
    file: withLine("url: https://user:pw@rooms.example.com"),
    problem: "credentials",
  },
  { name: "a link that is no URL", file: withLine("url: rooms.example.com"), problem: "absolute" },
  {
    name: "a long link",
    file: withLine(`url: https://rooms.example.com/${"x".repeat(500)}`),
    problem: "url",
  },
  {
    name: "a host that is not ASCII",
    file: withLine("url: https://bücher.example"),
    problem: "url",
  },
  { name: "an IPv6 address", file: withLine("url: https://[::1]/"), problem: "url" },
  {
    name: "a host read as an incomplete IPv4 address",
    file: withLine("url: https://1.2.3"),
    problem: "url",
  },
  {
    name: "a host read as a hexadecimal IPv4 address",
    file: withLine("url: https://0x7f.1"),
    problem: "url",
  },
  {
    name: "a port out of range",
    file: withLine("url: https://rooms.example.com:99999"),
    problem: "url",
  },
  { name: "an empty port", file: withLine("url: https://rooms.example.com:/"), problem: "url" },
  {
    name: "a character URLs must encode",
    file: withLine("url: https://rooms.example.com/a|b"),
    problem: "url",
  },
  {
    name: "a backslash in the host",
    file: withLine("url: https://rooms.example.com\\\\evil.example"),
    problem: "url",
  },
  {
    name: "a non-joiner in a name",
    file: replacing("name", '"Rooms\\u200cA"'),
    problem: "invisible",
  },
  {
    name: "a joiner after an emoji at the end",
    file: replacing("name", '"Team \\U0001F469\\u200d"'),
    problem: "invisible",
  },
  {
    name: "a joiner between letters",
    file: replacing("name", '"Ro\\u200doms"'),
    problem: "invisible",
  },
  { name: "a scope that is no scope key", file: withScopes("Sales Team"), problem: "scopes.0" },
  { name: "a scope in upper case", file: withScopes("Sales:member"), problem: "scopes.0" },
  { name: "a scope without a colon", file: withScopes("sales"), problem: "scopes.0" },
  { name: "Weldall's own permission", file: withScopes("weldall:login"), problem: "Weldall's own" },
  { name: "a repeated scope", file: withScopes("team:sales", "team:sales"), problem: "unique" },
  {
    name: "too many scopes",
    file: withScopes(...Array.from({ length: 21 }, (_, index) => `team:s${index}`)),
    problem: "scopes",
  },
  { name: "scopes as text", file: withLine("scopes: registry:team-sales"), problem: "scopes" },
  {
    name: "sharing under another key",
    file: withLine("share:\n  - sales:member"),
    problem: "unknown field",
  },
  { name: "an unknown field", file: withLine("run: rm -rf /"), problem: "unknown field" },
  { name: "a __proto__ field", file: withLine("__proto__: { evil: 1 }"), problem: "unknown field" },
  {
    name: "a __proto__ field that would supply the description",
    file: 'version: 1\nname: N\n__proto__: { description: "inherited" }',
    problem: "unknown field",
  },
  { name: "a constructor field", file: withLine("constructor: x"), problem: "unknown field" },
  {
    name: "an anchor and alias",
    file: "version: 1\nname: &n Rooms\ndescription: *n",
    problem: "anchors",
  },
  {
    name: "an explicit tag",
    file: "version: 1\nname: !!str Rooms\ndescription: x",
    problem: "tags",
  },
  {
    name: "a custom tag",
    file: "version: 1\nname: !secret Rooms\ndescription: x",
    problem: "YAML",
  },
  { name: "a duplicate key", file: withLine("name: Other"), problem: "DUPLICATE_KEY" },
  { name: "two documents", file: `${valid}\n---\n${valid}`, problem: "exactly one" },
  { name: "a list", file: "- version: 1", problem: "map" },
  { name: "plain text", file: "just text", problem: "map" },
  { name: "an empty file", file: "", problem: "empty" },
  { name: "only a comment", file: "# nothing here", problem: "empty" },
  { name: "a key that is no string", file: "? [a]\n: 1", problem: "YAML" },
  { name: "broken YAML", file: "version: 1\nname: [Rooms", problem: "YAML" },
  {
    name: "a file above the size limit",
    file: `${valid}\n# ${"x".repeat(16_384)}`,
    problem: "larger than 16384 bytes",
  },
];
