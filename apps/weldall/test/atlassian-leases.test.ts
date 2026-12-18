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
const noLongerFits = "lease_call_denied 403: The confirmed template no longer fits the list.";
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

  it("holds project, type, assignee and reporter of a new issue fixed, not its summary", () => {
    const issueWith = (fields: object) => ({ fields: { ...issue.fields, ...fields } });
    expect(
      refusal(() =>
        prepare("POST", jira(3, "issue"), [issueWith({ project: { key: "${ .p }" } })]),
      ),
    ).toBe(computed("fields.project"));
    expect(
      refusal(() =>
        prepare("POST", jira(3, "issue"), [issueWith({ assignee: { id: "${ .who }" } })]),
      ),
    ).toBe(computed("fields.assignee"));
    expect(
      refusal(() => prepare("POST", jira(3, "issue"), [issueWith({ reporter: "${ .who }" })])),
    ).toBe(computed("fields.reporter"));
    expect(
      refusal(() =>
        prepare("POST", jira(3, "issue"), [issueWith({ issuetype: { name: "${ .t }" } })]),
      ),
    ).toBe(computed("fields.issuetype"));
    expect(
      refusal(() =>
        prepare("POST", jira(3, "issue"), [
          { ...issue, update: { assignee: [{ set: { accountId: "${ .who }" } }] } },
        ]),
      ),
    ).toBe(computed("update"));
    expect(prepare("POST", jira(3, "issue"), [issue]).bodies).toEqual([issue]);
  });

  it("holds the issue's fields fixed where a computed fields object would set them", () => {
    expect(refusal(() => prepare("POST", jira(3, "issue"), [{ fields: "${ .f }" }]))).toBe(
      computed("fields.project"),
    );
  });

  it("holds the transition, the assignee and update fixed when the status changes", () => {
    const moves = jira(3, "issue/ABC-1/transitions");
    expect(refusal(() => prepare("POST", moves, [{ transition: { id: "${ .t }" } }]))).toBe(
      computed("transition"),
    );
    expect(
      refusal(() =>
        prepare("POST", moves, [{ ...transition, fields: { assignee: { accountId: "${ .a }" } } }]),
      ),
    ).toBe(computed("fields.assignee"));
    expect(
      refusal(() =>
        prepare("POST", moves, [
          { ...transition, update: { comment: [{ add: { body: "${ .c }" } }] } },
        ]),
      ),
    ).toBe(computed("update"));
  });

  it("holds assignee, reporter, project, type and update fixed when fields change", () => {
    const at = jira(2, "issue/ABC-12");
    for (const key of ["assignee", "reporter", "project", "issuetype"])
      expect(refusal(() => prepare("PUT", at, [{ fields: { [key]: { id: "${ .x }" } } }]))).toBe(
        computed(`fields.${key}`),
      );
    expect(
      refusal(() => prepare("PUT", at, [{ update: { assignee: [{ set: { name: "${ .x }" } }] } }])),
    ).toBe(computed("update"));
  });

  it("holds a comment's visibility fixed and takes only its listed keys", () => {
    const at = jira(3, "issue/ABC-12/comment");
    expect(
      refusal(() =>
        prepare("POST", at, [{ ...comment3, visibility: { type: "role", value: "${ .r }" } }]),
      ),
    ).toBe(computed("visibility"));
    expect(
      refusal(() => prepare("POST", at, [{ ...comment3, author: { accountId: "5b10" } }])),
    ).toBe("lease_call_denied 403: the body does not take author.");
    const internal = {
      ...comment3,
      visibility: { type: "role", value: "Developers" },
      properties: [{ key: "sd.public.comment", value: { internal: true } }],
    };
    expect(prepare("POST", at, [internal]).bodies).toEqual([internal]);
  });

  it("takes only the listed keys for an issue and a page", () => {
    expect(refusal(() => prepare("POST", jira(3, "issue"), [{ ...issue, properties: [] }]))).toBe(
      "lease_call_denied 403: the body does not take properties.",
    );
    expect(refusal(() => prepare("POST", pages, [{ ...page, subtype: "live" }]))).toBe(
      "lease_call_denied 403: the body does not take subtype.",
    );
  });

  it("holds a page body to storage, when requested and in the run", () => {
    const adfPage = { ...page, body: { representation: "atlas_doc_format", value: "${ .doc }" } };
    expect(refusal(() => prepare("POST", pages, [adfPage]))).toBe(
      'lease_call_denied 403: the body must set body.representation to "storage".',
    );
    expect(
      refusal(() =>
        prepare("POST", pages, [{ ...page, body: { ...page.body, representation: "${ .r }" } }]),
      ),
    ).toBe('lease_call_denied 403: the body must set body.representation to "storage".');
    const call = prepare("POST", pages, [page]);
    expect(
      refusal(() =>
        authorize(call, "POST", pages, {
          ...page,
          title: "x",
          body: { representation: "atlas_doc_format", value: "x" },
        }),
      ),
    ).toBe("lease_call_denied 403: The body does not fit the confirmed template.");
  });

  it("refuses a stored page template in another format at every run", () => {
    const stored: StoredLeaseCall = {
      method: "POST",
      url: pages,
      dailyLimit: 10,
      bodies: [{ ...page, body: { representation: "atlas_doc_format", value: "${ .doc }" } }],
    };
    const body = { ...page, title: "t", body: { representation: "atlas_doc_format", value: "x" } };
    expect(refusal(() => authorize(stored, "POST", pages, body))).toBe(noLongerFits);
  });

  it("refuses a page body without a representation", () => {
    const { body: _body, ...bare } = page;
    expect(refusal(() => prepare("POST", pages, [bare]))).toBe(
      'lease_call_denied 403: the body must set body.representation to "storage".',
    );
  });

  it("refuses the nested body form of a page", () => {
    expect(
      refusal(() =>
        prepare("POST", pages, [{ ...page, body: { atlas_doc_format: { value: "${ .x }" } } }]),
      ),
    ).toBe('lease_call_denied 403: the body must set body.representation to "storage".');
  });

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

  it("changes only a page written out in the address", () => {
    expect(refusal(() => prepare("PUT", `${pages}/*`, [pageChange]))).toBe(notListed);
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

  it("refuses a mention node at any depth of an ADF body", () => {
    const at = jira(3, "issue/ABC-1/comment");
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
    expect(refusal(() => prepare("POST", at, [deep]))).toBe(mention);
    // A stored template is held to the list at every run too.
    const stored: StoredLeaseCall = { method: "POST", url: at, dailyLimit: 10, bodies: [deep] };
    expect(refusal(() => authorize(stored, "POST", at, deep))).toBe(noLongerFits);
  });

  it("refuses a mention written as fixed text, when requested and in the run", () => {
    const withComment = {
      ...issue,
      update: { comment: [{ add: { body: "Bitte [~accountid:5b10] ansehen" } }] },
    };
    expect(refusal(() => prepare("POST", jira(2, "issue"), [withComment]))).toBe(mention);
    const stored: StoredLeaseCall = {
      method: "POST",
      url: jira(2, "issue"),
      dailyLimit: 10,
      bodies: [withComment],
    };
    expect(
      refusal(() =>
        authorize(stored, "POST", jira(2, "issue"), {
          ...withComment,
          fields: { ...withComment.fields, summary: "x" },
        }),
      ),
    ).toBe(noLongerFits);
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

  it("names what each write does and what * stands for", () => {
    expect(rules().describeCall!(prepare("POST", jira(3, "issue/*/comment"), [comment3]))).toEqual({
      about:
        "Watchers of the issue are notified. On a service desk request the customer sees the comment. A text that mentions someone is refused.",
      any: "any issue you can see",
      link: undefined,
      lists: undefined,
    });
    expect(rules().describeCall!(prepare("POST", pages, [page])).about).toBe(
      "Everyone who can see the space sees the page, created under your name. A text that mentions someone is refused.",
    );
  });

  it.each([
    ["DELETE", jira(3, "issue/ABC-1"), undefined],
    ["POST", jira(3, "issue/ABC-1/notify"), [{}]],
    ["POST", jira(3, "issue/bulk"), [{}]],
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
