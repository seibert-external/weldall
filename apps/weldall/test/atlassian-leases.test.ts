import { describe, expect, it } from "vitest";
import type { StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import { ConnectorError } from "../src/server/connectors/errors";
import { atlassianProvider } from "../src/server/connectors/providers/atlassian";

const rules = () => atlassianProvider.leases!;
const cloud = "8594f221-9797-5f78-afa4-485e198d7cd0";
const jira = (version: 2 | 3, path: string) =>
  `https://api.atlassian.com/ex/jira/${cloud}/rest/api/${version}/${path}`;
const pages = `https://api.atlassian.com/ex/confluence/${cloud}/wiki/api/v2/pages`;

const prepare = (method: string, url: string, bodies?: unknown[]) =>
  rules().prepareCall({ method, url, dailyLimit: 10, ...(bodies ? { bodies } : {}) });
const authorize = (call: StoredLeaseCall, method: string, url: string, body?: unknown) =>
  rules().authorizeRequest({
    call,
    method,
    body: body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
    upstreamUrl: new URL(url),
  });
const forwarded = (body: Uint8Array | undefined) =>
  body && JSON.parse(new TextDecoder().decode(body));
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error;
    return `${error.code} ${error.status}: ${error.message}`;
  }
  return "no error";
};
const mention = "lease_call_denied 403: The body holds a mention.";
const notListed = "lease_call_denied 403: the call is not on the list of writes.";
const computed = (path: string) =>
  `lease_call_denied 403: ${path} must be fixed in the file, not a placeholder.`;

const issue = {
  fields: {
    project: { key: "OPS" },
    issuetype: { name: "Task" },
    summary: "${ .summary }",
    assignee: { id: "5b10" },
  },
};
const adf = (text: unknown) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});
const comment2 = { body: "${ .text }" };
const comment3 = { body: adf("${ .text }") };
const transition = { transition: { id: "31" }, fields: { resolution: { name: "Done" } } };
const edit = { fields: { labels: ["automated"], customfield_10010: "${ .value }" } };
const page = {
  spaceId: "123",
  status: "current",
  title: "${ .title }",
  parentId: "456",
  body: { representation: "storage", value: "${ .html }" },
};
const pageChange = {
  id: "789",
  status: "current",
  title: "${ .title }",
  body: { representation: "storage", value: "${ .html }" },
  version: { number: "${ .next }" },
};

describe("Atlassian lease list", () => {
  it.each([2, 3] as const)("allows each Jira write in v%i once", (version) => {
    const text = version === 2 ? "Erledigt" : adf("Erledigt");
    const filledIssue = { fields: { ...issue.fields, summary: "Neu" } };
    expect(
      forwarded(
        authorize(
          prepare("POST", jira(version, "issue"), [issue]),
          "POST",
          jira(version, "issue"),
          filledIssue,
        ),
      ),
    ).toEqual(filledIssue);
    const template = version === 2 ? comment2 : comment3;
    const at = jira(version, "issue/ABC-12/comment");
    expect(
      forwarded(
        authorize(prepare("POST", jira(version, "issue/*/comment"), [template]), "POST", at, {
          body: text,
        }),
      ),
    ).toEqual({ body: text });
    const moves = jira(version, "issue/10001/transitions");
    expect(
      forwarded(authorize(prepare("POST", moves, [transition]), "POST", moves, transition)),
    ).toEqual(transition);
    const filled = { fields: { labels: ["automated"], customfield_10010: 7 } };
    expect(
      forwarded(
        authorize(
          prepare("PUT", jira(version, "issue/*"), [edit]),
          "PUT",
          jira(version, "issue/ABC-12"),
          filled,
        ),
      ),
    ).toEqual(filled);
  });

  it("allows creating and changing a Confluence page in storage format", () => {
    const filled = { ...page, title: "Report", body: { ...page.body, value: "<p>Hi</p>" } };
    expect(forwarded(authorize(prepare("POST", pages, [page]), "POST", pages, filled))).toEqual(
      filled,
    );
    const changed = {
      ...pageChange,
      title: "Report",
      body: { ...pageChange.body, value: "<p>Hi</p>" },
      version: { number: 4 },
    };
    expect(
      forwarded(
        authorize(prepare("PUT", `${pages}/789`, [pageChange]), "PUT", `${pages}/789`, changed),
      ),
    ).toEqual(changed);
  });

  it("holds project, type, assignee, reporter, security and update of a new issue fixed, not its summary", () => {
    for (const key of ["project", "issuetype", "assignee", "reporter", "security"])
      expect(
        refusal(() =>
          prepare("POST", jira(3, "issue"), [
            { fields: { ...issue.fields, [key]: { id: "${ .x }" } } },
          ]),
        ),
      ).toBe(computed(`fields.${key}`));
    expect(
      refusal(() =>
        prepare("POST", jira(3, "issue"), [
          { ...issue, update: { assignee: [{ set: { accountId: "${ .who }" } }] } },
        ]),
      ),
    ).toBe(computed("update"));
    expect(prepare("POST", jira(3, "issue"), [issue]).bodies).toEqual([issue]);
  });

  it("holds the transition, assignee, reporter, security and update fixed when the status changes", () => {
    const moves = jira(3, "issue/ABC-1/transitions");
    expect(refusal(() => prepare("POST", moves, [{ transition: { id: "${ .t }" } }]))).toBe(
      computed("transition"),
    );
    for (const key of ["assignee", "reporter", "security"])
      expect(
        refusal(() =>
          prepare("POST", moves, [{ ...transition, fields: { [key]: { id: "${ .x }" } } }]),
        ),
      ).toBe(computed(`fields.${key}`));
    expect(
      refusal(() =>
        prepare("POST", moves, [
          { ...transition, update: { comment: [{ add: { body: "${ .c }" } }] } },
        ]),
      ),
    ).toBe(computed("update"));
  });

  it("holds assignee, reporter, project, type, security and update fixed when fields change", () => {
    const at = jira(2, "issue/ABC-12");
    for (const key of ["assignee", "reporter", "project", "issuetype", "security"])
      expect(refusal(() => prepare("PUT", at, [{ fields: { [key]: { id: "${ .x }" } } }]))).toBe(
        computed(`fields.${key}`),
      );
    expect(
      refusal(() => prepare("PUT", at, [{ update: { assignee: [{ set: { name: "${ .x }" } }] } }])),
    ).toBe(computed("update"));
  });

  it("holds a comment's visibility fixed and allows its properties", () => {
    const at = jira(3, "issue/ABC-12/comment");
    expect(
      refusal(() =>
        prepare("POST", at, [{ ...comment3, visibility: { type: "role", value: "${ .r }" } }]),
      ),
    ).toBe(computed("visibility"));
    const internal = {
      ...comment3,
      visibility: { type: "role", value: "Developers" },
      properties: [{ key: "sd.public.comment", value: { internal: true } }],
    };
    expect(prepare("POST", at, [internal]).bodies).toEqual([internal]);
  });

  it.each([
    ["an issue", jira(3, "issue"), { ...issue, properties: [] }, "properties"],
    [
      "a comment",
      jira(3, "issue/ABC-12/comment"),
      { ...comment3, author: { id: "5b10" } },
      "author",
    ],
    ["a page", pages, { ...page, subtype: "live" }, "subtype"],
  ])("takes only the listed keys for %s", (_what, url, body, key) => {
    expect(refusal(() => prepare("POST", url, [body]))).toBe(
      `lease_call_denied 403: the body does not take ${key}.`,
    );
  });

  it.each([
    ["another representation", { representation: "atlas_doc_format", value: "${ .doc }" }],
    ["a computed representation", { representation: "${ .r }", value: "${ .doc }" }],
    ["the nested form", { atlas_doc_format: { value: "${ .x }" } }],
    ["no body", undefined],
  ])("holds a page body to storage: refuses %s", (_what, body) => {
    const { body: _body, ...bare } = page;
    expect(refusal(() => prepare("POST", pages, [body ? { ...bare, body } : bare]))).toBe(
      'lease_call_denied 403: the body must set body.representation to "storage".',
    );
  });

  it.each([
    ["POST", pages, page],
    ["PUT", `${pages}/789`, pageChange],
  ])("holds a page body to exactly representation and value: %s", (method, url, template) => {
    const body = {
      ...template.body,
      atlas_doc_format: { representation: "atlas_doc_format", value: "${ .document }" },
    };
    expect(refusal(() => prepare(method, url, [{ ...template, body }]))).toBe(
      "lease_call_denied 403: body holds only representation and value.",
    );
  });

  it("holds a page's value to a text, in the template and in the run", () => {
    const valueText = "lease_call_denied 403: body.value must be a text.";
    expect(
      refusal(() => prepare("POST", pages, [{ ...page, body: { representation: "storage" } }])),
    ).toBe(valueText);
    expect(
      refusal(() =>
        prepare("POST", pages, [
          { ...page, body: { representation: "storage", value: { doc: "${ .d }" } } },
        ]),
      ),
    ).toBe(valueText);
    const call = prepare("POST", pages, [page]);
    expect(call.bodies).toEqual([page]);
    for (const value of [true, 7])
      expect(
        refusal(() =>
          authorize(call, "POST", pages, { ...page, title: "t", body: { ...page.body, value } }),
        ),
      ).toBe(valueText);
  });

  const issueWrites = [
    [
      "create",
      "POST",
      jira(3, "issue"),
      (fields: object) => ({ fields: { ...issue.fields, ...fields } }),
    ],
    ["change fields", "PUT", jira(3, "issue/ABC-12"), (fields: object) => ({ fields })],
    [
      "change status",
      "POST",
      jira(3, "issue/ABC-12/transitions"),
      (fields: object) => ({ ...transition, fields }),
    ],
  ] as const;

  it.each(
    issueWrites.flatMap((write) =>
      ["accountId", "id"].map((member) => [member, ...write] as const),
    ),
  )("never computes %s in an issue's fields: %s", (member, _what, method, url, body) => {
    expect(
      refusal(() =>
        prepare(method, url, [body({ customfield_10042: [{ [member]: "${ .who }" }] })]),
      ),
    ).toBe(
      `lease_call_denied 403: fields.customfield_10042[].${member} must be fixed in the file, not a placeholder.`,
    );
    expect(
      refusal(() => prepare(method, url, [body({ customfield_10043: { [member]: "${ .who }" } })])),
    ).toBe(
      `lease_call_denied 403: fields.customfield_10043.${member} must be fixed in the file, not a placeholder.`,
    );
    expect(
      refusal(() =>
        prepare(method, url, [body({ customfield_10044: { [member]: ["${ .who }"] } })]),
      ),
    ).toBe(
      `lease_call_denied 403: fields.customfield_10044.${member} must be fixed in the file, not a placeholder.`,
    );
    expect(
      refusal(() =>
        prepare(method, url, [body({ customfield_10044: { [member]: { value: "${ .who }" } } })]),
      ),
    ).toBe(
      `lease_call_denied 403: fields.customfield_10044.${member} must be fixed in the file, not a placeholder.`,
    );
    const fixed = body({ customfield_10042: [{ [member]: "5b10" }] });
    expect(prepare(method, url, [fixed]).bodies).toEqual([fixed]);
    const named = body({ priority: { name: "${ .priority }" } });
    expect(prepare(method, url, [named]).bodies).toEqual([named]);
  });

  it.each([2, 3] as const)(
    "says a computed custom field can widen who sees an issue, v%i",
    (version) => {
      const widen =
        "A computed custom field can widen who sees the issue, for example the organizations a service desk request is shared with.";
      for (const [method, url, template] of [
        ["POST", jira(version, "issue"), issue],
        ["PUT", jira(version, "issue/*"), edit],
        ["POST", jira(version, "issue/*/transitions"), transition],
      ] as const)
        expect(rules().describeCall!(prepare(method, url, [template])).about).toContain(widen);
    },
  );

  it("holds a new page's space, parent and status fixed", () => {
    for (const key of ["spaceId", "parentId", "status"])
      expect(refusal(() => prepare("POST", pages, [{ ...page, [key]: "${ .x }" }]))).toBe(
        computed(key),
      );
  });

  it("holds a changed page's id, space, owner, parent and status fixed", () => {
    for (const key of ["id", "spaceId", "ownerId", "parentId", "status"])
      expect(
        refusal(() => prepare("PUT", `${pages}/789`, [{ ...pageChange, [key]: "${ .x }" }])),
      ).toBe(computed(key));
  });

  it("refuses mentions in every form, in the run", () => {
    const v2 = prepare("POST", jira(2, "issue/*/comment"), [comment2]);
    for (const body of ["Hallo [~accountid:5b10]", "Hallo [~accountId:5b10]", "[~bob]"])
      expect(refusal(() => authorize(v2, "POST", jira(2, "issue/ABC-1/comment"), { body }))).toBe(
        mention,
      );
    const storage = prepare("POST", pages, [page]);
    for (const value of ['<ri:user ri:account-id="x"/>', '<RI:USER ri:userkey="x"/>'])
      expect(
        refusal(() =>
          authorize(storage, "POST", pages, { ...page, title: "t", body: { ...page.body, value } }),
        ),
      ).toBe(mention);
    expect(
      forwarded(
        authorize(v2, "POST", jira(2, "issue/ABC-1/comment"), {
          body: "Siehe [Link|https://example.com]",
        }),
      ),
    ).toEqual({ body: "Siehe [Link|https://example.com]" });
  });

  it("refuses a storage user element under another namespace prefix", () => {
    const value =
      '<x:user xmlns:x="http://atlassian.com/resource/identifier" x:account-id="5b10"/>';
    const storage = prepare("POST", pages, [page]);
    expect(
      refusal(() =>
        authorize(storage, "POST", pages, { ...page, title: "t", body: { ...page.body, value } }),
      ),
    ).toBe(mention);
    expect(
      refusal(() => prepare("POST", pages, [{ ...page, body: { ...page.body, value } }])),
    ).toBe(mention);
  });

  it("refuses a mention node at any depth of an ADF body", () => {
    const deep = {
      body: {
        type: "doc",
        version: 1,
        content: [
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [
                  { type: "paragraph", content: [{ type: "mention", attrs: { id: "5b10" } }] },
                ],
              },
            ],
          },
        ],
      },
    };
    expect(refusal(() => prepare("POST", jira(3, "issue/ABC-1/comment"), [deep]))).toBe(mention);
  });

  it("refuses a mention written as fixed text or built in an expression", () => {
    const withComment = {
      ...issue,
      update: { comment: [{ add: { body: "Bitte [~accountid:5b10] ansehen" } }] },
    };
    expect(refusal(() => prepare("POST", jira(2, "issue"), [withComment]))).toBe(mention);
    expect(
      refusal(() =>
        prepare("POST", jira(2, "issue/*/comment"), [{ body: '${ "[~" + .id + "]" }' }]),
      ),
    ).toBe(mention);
  });

  it("allows an issue key or id in place of {id} and refuses Jira's words there", () => {
    expect(prepare("POST", jira(3, "issue/ABC-12/comment"), [comment3]).url).toBe(
      jira(3, "issue/ABC-12/comment"),
    );
    expect(prepare("POST", jira(3, "issue/10001/transitions"), [transition]).url).toBe(
      jira(3, "issue/10001/transitions"),
    );
    expect(prepare("PUT", jira(3, "issue/ABC-12"), [edit]).url).toBe(jira(3, "issue/ABC-12"));
    expect(refusal(() => prepare("PUT", jira(3, "issue/picker"), [edit]))).toBe(notListed);
    expect(refusal(() => prepare("POST", jira(3, "issue/bulk/comment"), [comment3]))).toBe(
      notListed,
    );
    expect(refusal(() => prepare("POST", jira(3, "issue/ABC-0/comment"), [comment3]))).toBe(
      notListed,
    );
  });

  it("holds a computed issue to an issue key or id in the run", () => {
    const call = prepare("PUT", jira(3, "issue/*"), [edit]);
    const body = { fields: { labels: ["automated"], customfield_10010: "x" } };
    for (const word of ["picker", "archive", "properties", "ABC-0"])
      expect(refusal(() => authorize(call, "PUT", jira(3, `issue/${word}`), body))).toBe(
        "lease_call_denied 403: The address does not fit the confirmed call.",
      );
  });

  it.each([
    ["DELETE", jira(3, "issue/ABC-1"), undefined],
    ["POST", jira(3, "issue/ABC-1/notify"), [{}]],
    ["PUT", `${pages}/*`, [pageChange]],
    [
      "POST",
      `https://api.atlassian.com/ex/jira/${cloud}/rest/servicedeskapi/request/1/comment`,
      [{}],
    ],
    [
      "POST",
      `https://api.atlassian.com/ex/confluence/${cloud}/wiki/rest/api/content/1/restriction`,
      [{}],
    ],
  ])("refuses %s %s, which is not on the list", (method, url, bodies) => {
    expect(refusal(() => prepare(method, url, bodies))).toBe(notListed);
  });
});
