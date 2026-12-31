import { describe, expect, it } from "vitest";
import {
  banProblem,
  findBan,
  HIDDEN_CALL,
  liftedBans,
} from "../src/server/connectors/core/agent-bans.js";
import { getConnectorProvider } from "../src/server/connectors/registry.js";
import { writeScopes } from "../src/server/connectors/providers/microsoft/setup.js";
import type { AgentBan } from "../src/server/delegations/bans.js";

const google = getConnectorProvider("google");
const microsoft = getConnectorProvider("microsoft");
const atlassian = getConnectorProvider("atlassian");
const mcp = getConnectorProvider("mcp");

const http = (
  provider: typeof google,
  bans: AgentBan[],
  method: string,
  url: string,
  headers: Record<string, string> = {},
) => findBan(provider, bans, { method, url: new URL(url), headers: new Headers(headers) });
const tool = (bans: AgentBan[], name: string) => findBan(mcp, bans, { tool: name });

const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";
const graph = "https://graph.microsoft.com/v1.0";
const jira = "https://api.atlassian.com/ex/jira/6f0c2a4e-0000-4000-8000-000000000000";

describe("without a ban", () => {
  it("nothing is forbidden, not even what can hide other calls", () => {
    expect(http(google, [], "POST", `${gmail}/messages/send`)).toBeNull();
    expect(http(google, [], "POST", "https://www.googleapis.com/batch/gmail/v1")).toBeNull();
    expect(http(microsoft, [], "POST", `${graph}/me/sendMail`)).toBeNull();
    expect(
      http(atlassian, [], "POST", `${jira}/rest/api/3/issue`, { "x-http-method": "DELETE" }),
    ).toBeNull();
    expect(tool([], "delete_issue")).toBeNull();
  });
});

describe("mail.send at Google", () => {
  const banned = (method: string, url: string) => http(google, ["mail.send"], method, url);

  // Every method of the Gmail API that is not a GET, from its discovery document (December 2026).
  it.each([
    ["POST", "messages/send"],
    ["POST", "messages/import"],
    ["POST", "drafts/send"],
    ["PUT", "settings/autoForwarding"],
    ["PUT", "settings/language"],
    ["PUT", "settings/imap"],
    ["PUT", "settings/pop"],
    ["PUT", "settings/vacation"],
    ["POST", "settings/filters"],
    ["DELETE", "settings/filters/1"],
    ["POST", "settings/forwardingAddresses"],
    ["DELETE", "settings/forwardingAddresses/bob@example.com"],
    ["POST", "settings/delegates"],
    ["DELETE", "settings/delegates/bob@example.com"],
    ["POST", "settings/sendAs"],
    ["PUT", "settings/sendAs/bob@example.com"],
    ["PATCH", "settings/sendAs/bob@example.com"],
    ["DELETE", "settings/sendAs/bob@example.com"],
    ["POST", "settings/sendAs/bob@example.com/verify"],
    ["POST", "settings/sendAs/bob@example.com/smimeInfo"],
    ["POST", "settings/sendAs/bob@example.com/smimeInfo/1/setDefault"],
    ["DELETE", "settings/sendAs/bob@example.com/smimeInfo/1"],
    ["POST", "settings/cse/identities"],
    ["PATCH", "settings/cse/identities/alice@example.com"],
    ["DELETE", "settings/cse/identities/alice@example.com"],
    ["POST", "settings/cse/keypairs"],
    ["POST", "settings/cse/keypairs/1:enable"],
    ["POST", "settings/cse/keypairs/1:disable"],
    ["POST", "settings/cse/keypairs/1:obliterate"],
    // What the API does not have, or not yet.
    ["POST", "messages/1/forward"],
    ["POST", "messages/1:send"],
    ["POST", "drafts/1/send"],
    ["POST", "drafts:send"],
    ["PATCH", "drafts/1"],
    ["PURGE", "messages/1"],
    ["POST", ""],
  ])("refuses %s %s, however it is spelled", (method, path) => {
    for (const url of [
      `${gmail}/${path}`,
      `https://gmail.googleapis.com/gmail/v1/users/alice@example.com/${path}`,
      `https://gmail.googleapis.com/gmail/v1/users/alice%40example.com/${path}`,
      `https://www.googleapis.com/gmail/v1/users/me/${path}`,
      `https://calendar.googleapis.com/gmail/v1/users/me/${path}`,
      `https://gmail.googleapis.com/upload/gmail/v1/users/me/${path}?uploadType=media`,
      `https://www.googleapis.com/upload/gmail/v1/users/me/${path}?uploadType=multipart`,
      `https://gmail.googleapis.com/resumable/upload/gmail/v1/users/me/${path}`,
      `https://www.googleapis.com/resumable/upload/gmail/v1/users/me/${path}`,
      `https://gmail.googleapis.com/gmail/v2/users/me/${path}`,
      `https://gmail.googleapis.com/v1/users/me/${path}`,
      `https://www.googleapis.com//gmail//v1/users/me/${path}`,
      `https://www.googleapis.com/Gmail/v1/users/me/${path}`,
      `https://www.googleapis.com/%67mail/v1/users/me/${path}`,
      `https://www.googleapis.com/gmail;x=1/v1/users/me/${path}`,
      `${gmail}/${path}/`,
      `${gmail}/${path};x=1`,
      `${gmail}/${path.replace("send", "%73end").replace("settings", "%73ettings")}`,
      `${gmail}/${path}?alt=json&prettyPrint=false`,
    ])
      expect(banned(method, url), url).toBe("Send mail");
  });

  it.each([
    ["POST", "drafts"],
    ["PUT", "drafts/1"],
    ["DELETE", "drafts/1"],
    ["POST", "labels"],
    ["PUT", "labels/1"],
    ["PATCH", "labels/1"],
    ["DELETE", "labels/1"],
    ["POST", "messages/1/modify"],
    ["POST", "messages/1/trash"],
    ["POST", "messages/1/untrash"],
    ["POST", "messages/batchModify"],
    ["POST", "messages/batchDelete"],
    ["DELETE", "messages/1"],
    // Google: "Does not send a message."
    ["POST", "messages"],
    ["POST", "threads/1/modify"],
    ["POST", "threads/1/trash"],
    ["POST", "threads/1/untrash"],
    ["DELETE", "threads/1"],
    ["POST", "watch"],
    ["POST", "stop"],
    ["GET", "messages"],
    ["GET", "messages/1/attachments/2"],
    ["GET", "settings/filters"],
    ["HEAD", "profile"],
  ])("leaves %s %s to the agent", (method, path) => {
    for (const url of [
      `${gmail}/${path}`,
      `https://www.googleapis.com/gmail/v1/users/alice%40example.com/${path}?fields=id`,
      `https://gmail.googleapis.com/upload/gmail/v1/users/me/${path}?uploadType=media`,
    ])
      expect(banned(method, url), url).toBeNull();
  });

  it.each([
    ["POST", "https://www.googleapis.com/calendar/v3/calendars/primary/events"],
    ["POST", "https://calendar.googleapis.com/calendar/v3/calendars/alice@gmail.com/events"],
    ["DELETE", "https://www.googleapis.com/drive/v3/files/1"],
    ["PATCH", "https://www.googleapis.com/upload/drive/v3/files/1?uploadType=media"],
    ["POST", "https://bigquery.googleapis.com/bigquery/v2/projects/p/queries"],
    ["POST", "https://sheets.googleapis.com/v4/spreadsheets/1:batchUpdate"],
    ["POST", "https://docs.googleapis.com/v1/documents"],
    ["POST", "https://chat.googleapis.com/v1/spaces/1/messages"],
    ["POST", "https://googleads.googleapis.com/v21/customers/1/campaigns:mutate"],
    ["DELETE", "https://tasks.googleapis.com/tasks/v1/users/@me/lists/1"],
    ["POST", "https://www.googleapis.com/tasks/v1/lists/1/tasks"],
  ])("does not touch %s %s", (method, url) => {
    expect(banned(method, url)).toBeNull();
  });

  it("refuses writes at addresses of no API it knows", () => {
    for (const url of [
      "https://www.googleapis.com/mail/v1/users/me/messages/send",
      "https://www.googleapis.com/v1/users/me/messages/send",
      "https://www.googleapis.com/",
      "https://docs.googleapis.com/v1/gmail/users/me/messages/send",
    ])
      expect(banned("POST", url), url).toBe("Send mail");
  });
});

describe("mail.send at Microsoft", () => {
  const banned = (method: string, url: string) => http(microsoft, ["mail.send"], method, url);
  /** The person in every form that Graph takes. */
  const people = [
    "me",
    "ME",
    "users/alice@example.com",
    "users/alice%40example.com",
    "Users/6f0c2a4e-0000-4000-8000-000000000001",
    "users('alice@example.com')",
    "users(%27alice@example.com%27)",
    "directoryObjects/6f0c2a4e-0000-4000-8000-000000000001/microsoft.graph.user",
    "me/microsoft.graph.user",
    "me/manager/microsoft.graph.user",
    "groups/1/members/2/microsoft.graph.user",
  ];

  // Every action and property of the v1.0 metadata (December 2026) that can send mail, now or later.
  it.each([
    ["POST", "sendMail"],
    ["POST", "messages/1/send"],
    ["POST", "messages/1/reply"],
    ["POST", "messages/1/replyAll"],
    ["POST", "messages/1/forward"],
    ["POST", "mailFolders/inbox/messages/1/send"],
    ["POST", "mailFolders/1/childFolders/2/childFolders/3/messages/4/forward"],
    ["POST", "mailFolders/inbox/messageRules"],
    ["PATCH", "mailFolders/inbox/messageRules/1"],
    ["PATCH", "mailboxSettings"],
    ["PATCH", "mailboxSettings/automaticRepliesSetting"],
    ["PUT", "mailboxSettings"],
    ["POST", "inferenceClassification/overrides"],
    ["POST", "messages/1/microsoft.graph.calendarSharingMessage/accept"],
    ["POST", "mailFolders/outbox/messages"],
    ["POST", "messages/1/reportMessage"],
    ["POST", "messages/1/move"],
    ["POST", "events/1/forward"],
    ["POST", "calendar/events/1/forward"],
    ["POST", "calendars/1/events/2/forward"],
    ["POST", "calendarGroups/1/calendars/2/events/3/forward"],
    ["POST", "calendarView/1/forward"],
    ["POST", "events/1/instances/2/forward"],
    ["POST", "events/1/attachments/2/microsoft.graph.itemAttachment/item/send"],
    ["PATCH", ""],
    ["POST", "messages/1/sendLater"],
    ["PURGE", "messages/1"],
  ])("refuses %s %s, however it is spelled", (method, path) => {
    const last = path.split("/").at(-1)!;
    const before = path.slice(0, path.length - last.length);
    const forms = [
      path,
      path.toUpperCase(),
      `${path}/`,
      `/${path}`,
      `${before}microsoft.graph.${last}`,
      `${before}Microsoft.Graph.${last}`,
      `${before}graph.${last}`,
      `${path}()`,
      `${before}microsoft.graph.${last}()`,
      path.replace(/^(\w+)\/([^/]+)/, "$1('$2')"),
      path.replace("s", "%73").replace("f", "%66").replace("r", "%72"),
      `${path};x=1`,
      `${path}?$select=id`,
    ];
    for (const person of people)
      for (const form of path ? forms : [""])
        expect(banned(method, `${graph}/${person}/${form}`), `${person}/${form}`).toBe("Send mail");
  });

  it("refuses mail through groups, files and members", () => {
    for (const path of [
      "groups/1/conversations",
      "groups/1/threads",
      "groups/1/threads/2/reply",
      "groups/1/threads/2/posts/3/reply",
      "groups/1/threads/2/posts/3/forward",
      "groups/1/conversations/2/threads/3/posts/4/microsoft.graph.forward",
      "groups/1/events/2/forward",
      "groups/1/calendar/events/2/forward",
      "groups('1')/threads('2')/reply",
      "drives/1/items/2/createdByUser/sendMail",
      "me/drive/root/lastModifiedByUser/microsoft.graph.sendMail",
      "me/drive/root:/a.txt:/createdByUser/sendMail",
      "sites/root/createdByUser/messages",
      "chats/1/members/2/microsoft.graph.aadUserConversationMember/user/sendMail",
      "teams/1/group/threads",
      "teams/1/channels/2/filesFolder/createdByUser/messages",
      "sites/root/getByPath(path='a')/createdByUser/sendMail",
      "myOrganization/me/sendMail",
      "contoso.com/users/alice@example.com/sendMail",
      "users",
      "invitations",
      "deviceManagement/notificationMessageTemplates/1/sendTestMessage",
      "solutions/bookingBusinesses/1/appointments/2/cancel",
      "somethingNew/sendMail",
    ])
      expect(banned("POST", `${graph}/${path}`), path).toBe("Send mail");
  });

  it.each([
    ["POST", "messages"],
    ["PATCH", "messages/1"],
    ["DELETE", "messages/1"],
    ["POST", "messages/1/createReply"],
    ["POST", "messages/1/createReplyAll"],
    ["POST", "messages/1/createForward"],
    ["POST", "messages/1/attachments"],
    ["POST", "messages/1/attachments/createUploadSession"],
    ["DELETE", "messages/1/attachments/2"],
    ["PATCH", "mailFolders/inbox/messages/1"],
    ["PATCH", "mailFolders/1/childFolders/2/messages/3"],
    ["POST", "mailFolders"],
    ["POST", "mailFolders/1/childFolders"],
    ["PATCH", "mailFolders/1"],
    ["POST", "mailFolders/1/updateAllMessagesReadState"],
    ["POST", "getMailTips"],
    ["POST", "findMeetingTimes"],
    ["GET", "messages"],
    ["GET", "mailboxSettings"],
    ["GET", "mailFolders/inbox/messageRules"],
    ["HEAD", "messages/1"],
    // Outlook sends invitations and answers by itself. That is not covered.
    ["POST", "events"],
    ["PATCH", "events/1"],
    ["POST", "events/1/cancel"],
    ["POST", "events/1/accept"],
    ["POST", "calendars/1/events"],
    ["POST", "calendar/getSchedule"],
    ["PUT", "drive/items/1/content"],
    ["PUT", "drive/root:/Group/User/forward/sendMail:/content"],
    ["PUT", "drive/items/1:/reply:/content"],
    ["POST", "drive/items/1/invite"],
    ["POST", "chats/1/messages"],
    ["POST", "todo/lists/1/tasks"],
    ["PATCH", "planner/tasks/1"],
  ])("leaves %s %s to the agent", (method, path) => {
    for (const person of ["me", "users/alice@example.com", "users('alice@example.com')"])
      expect(banned(method, `${graph}/${person}/${path}`), `${person}/${path}`).toBeNull();
  });

  it.each([
    ["POST", "chats/19:abc@thread.v2/messages"],
    ["POST", "teams/1/channels/2/messages"],
    ["POST", "teams/1/channels/2/messages/3/replies"],
    ["POST", "sites/contoso.sharepoint.com,1,2/lists/Group/items"],
    ["PATCH", "sites/root/lists/User/items/1/fields"],
    ["POST", "drives/1/items/2/workbook/tables/Message/rows/add"],
    ["POST", "planner/tasks"],
    ["PATCH", "planner/tasks/1/details"],
    ["POST", "groups/1/events"],
    ["POST", "search/query"],
  ])("does not touch %s %s", (method, path) => {
    expect(banned(method, `${graph}/${path}`)).toBeNull();
  });
});

describe("calls that can hide others", () => {
  const files = "https://www.googleapis.com/drive/v3/files";
  const ban: AgentBan[] = [{ method: "DELETE", url: `${files}/*` }];

  it("are refused as soon as anything is forbidden", () => {
    for (const url of [
      "https://www.googleapis.com/batch",
      "https://www.googleapis.com/batch/drive/v3",
      "https://gmail.googleapis.com/batch/gmail/v1",
      "https://sheets.googleapis.com/Batch",
      "https://www.googleapis.com/%62atch/drive/v3",
      "https://www.googleapis.com/upload/batch/drive/v3",
      "https://www.googleapis.com/rpc",
      "https://www.googleapis.com/$rpc/google.drive.v3.Files/Delete",
      "https://sheets.googleapis.com/google.apps.sheets.v4.Spreadsheets/BatchUpdate",
    ])
      expect(http(google, ban, "POST", url), url).toBe(HIDDEN_CALL);
    for (const path of [
      "$batch",
      "%24batch",
      "me/$batch",
      "me/messages/$query",
      "$entity",
      // Graph may read the argument as one part, others as three.
      "sites/root/getByPath(path='/sites/a')/lists",
    ])
      expect(http(microsoft, ["mail.send"], "POST", `${graph}/${path}`), path).toBe(HIDDEN_CALL);
  });

  it("by overriding the method, are refused in headers and queries", () => {
    for (const name of [
      "X-HTTP-Method-Override",
      "X-HTTP-Method",
      "X-Method-Override",
      "X-Original-URL",
      "X-Rewrite-URL",
    ])
      for (const provider of [google, microsoft, atlassian])
        expect(
          http(provider, ["mail.send"], "GET", "https://example.com/a", { [name]: "DELETE" }),
          name,
        ).toBe(HIDDEN_CALL);
    for (const query of [
      "$httpMethod=DELETE",
      "%24http%4Dethod=DELETE",
      "x-http-method-override=DELETE",
      "a=1&X-HTTP-Method=DELETE",
      "a=1;_method=DELETE",
      "$httpHeaders=X-HTTP-Method-Override%3ADELETE",
    ])
      expect(http(google, ban, "GET", `${files}/1?${query}`), query).toBe(HIDDEN_CALL);
  });

  it("are not suspected in an ordinary value", () => {
    expect(http(google, ban, "GET", `${files}?q=name='method'&fields=files(id)`)).toBeNull();
    expect(http(google, ban, "PATCH", `${files}/batch`)).toBeNull();
    expect(
      http(microsoft, ["mail.send"], "PUT", `${graph}/me/drive/root:/batch/$rpc/a:/content`),
    ).toBeNull();
  });
});

describe("a forbidden address at Google", () => {
  const files = "https://www.googleapis.com/drive/v3/files";

  it("covers every spelling, version and origin of it", () => {
    const ban: AgentBan[] = [{ method: "DELETE", url: `${files}/*` }];
    for (const url of [
      `${files}/1`,
      `${files}/1/`,
      `${files}//1`,
      `${files}/1?supportsAllDrives=true`,
      `${files}/trash`,
      "https://www.googleapis.com/drive/v2/files/1",
      "https://www.googleapis.com/drive/v3beta1/files/1",
      "https://www.googleapis.com/Drive/V3/Files/1",
      "https://www.googleapis.com/%64rive/v3/file%73/1",
      "https://www.googleapis.com/upload/drive/v3/files/1",
      "https://www.googleapis.com/resumable/upload/drive/v3/files/1",
      "https://gmail.googleapis.com/drive/v3/files/1",
      `${files};a=b/1;c=d`,
    ])
      expect(http(google, ban, "DELETE", url), url).toBe(
        "DELETE www.googleapis.com/drive/v3/files/*",
      );
    // A method that nobody lists could be a further name for DELETE.
    expect(http(google, ban, "PURGE", `${files}/1`)).not.toBeNull();
    for (const [method, url] of [
      ["GET", `${files}/1`],
      ["PATCH", `${files}/1`],
      ["DELETE", files],
      ["DELETE", `${files}/1/permissions/2`],
      ["DELETE", "https://www.googleapis.com/calendar/v3/calendars/1/events/2"],
    ] as const)
      expect(http(google, ban, method, url), `${method} ${url}`).toBeNull();
  });

  it("with any method and everything below", () => {
    const everything = (url: string): AgentBan[] => [{ method: "*", url }];
    const sheet = everything("https://sheets.googleapis.com/v4/spreadsheets/secret/**");
    for (const [method, url] of [
      ["GET", "https://sheets.googleapis.com/v4/spreadsheets/secret"],
      ["POST", "https://sheets.googleapis.com/v4/spreadsheets/secret:batchUpdate"],
      ["POST", "https://sheets.googleapis.com/v4/spreadsheets/secret%3AbatchUpdate"],
      ["PUT", "https://sheets.googleapis.com/v4/spreadsheets/secret/values/A1:B2"],
      ["PUT", "https://www.googleapis.com/v4/spreadsheets/secret/values/A1"],
      ["PUT", "https://docs.googleapis.com/v4/spreadsheets/secret/values/A1"],
      ["PUT", "https://www.googleapis.com/sheets/v4/spreadsheets/secret/values/A1"],
    ] as const)
      expect(http(google, sheet, method, url), url).toBe(
        "Every call to sheets.googleapis.com/v4/spreadsheets/secret/**",
      );
    expect(
      http(google, sheet, "GET", "https://sheets.googleapis.com/v4/spreadsheets/other"),
    ).toBeNull();

    const sheets = everything("https://sheets.googleapis.com/**");
    expect(
      http(google, sheets, "GET", "https://sheets.googleapis.com/v4/spreadsheets/1"),
    ).not.toBeNull();
    expect(
      http(google, sheets, "GET", "https://www.googleapis.com/v4/spreadsheets/1"),
    ).not.toBeNull();
    expect(http(google, sheets, "GET", "https://docs.googleapis.com/v1/documents/1")).toBeNull();
    expect(http(google, sheets, "GET", `${files}/1`)).toBeNull();

    const mail = everything("https://gmail.googleapis.com/**");
    for (const url of [`${gmail}/messages`, "https://www.googleapis.com/gmail/v1/users/me/labels"])
      expect(http(google, mail, "GET", url), url).not.toBeNull();
    const all = everything("https://www.googleapis.com/**");
    expect(http(google, all, "GET", `${gmail}/messages`)).not.toBeNull();
  });

  it("covers a change in Drive in both versions, which use other methods for it", () => {
    const forbids = (banned: AgentBan, method: string, path: string) =>
      http(google, [banned], method, `https://www.googleapis.com/${path}`) !== null;
    const patch: AgentBan = { method: "PATCH", url: `${files}/*` };
    const put: AgentBan = { method: "PUT", url: "https://www.googleapis.com/drive/v2/files/*" };
    for (const ban of [patch, put])
      for (const [method, path] of [
        ["PATCH", "drive/v3/files/1"],
        ["PUT", "drive/v2/files/1"],
        ["PATCH", "drive/v2/files/1"],
        ["PUT", "upload/drive/v2/files/1?uploadType=media"],
        ["PUT", "resumable/upload/drive/v2/files/1"],
        // What v3 does with a change of the file has calls of its own in v2.
        ["POST", "drive/v2/files/1/trash"],
        ["POST", "drive/v2/files/1/untrash"],
        ["POST", "drive/v2/files/1/touch"],
        ["POST", "drive/v2/files/folder/children"],
        ["DELETE", "drive/v2/files/folder/children/1"],
        ["POST", "drive/v2/files/1/parents"],
        ["DELETE", "drive/v2/files/1/parents/folder"],
        ["PUT", "drive/v2/files/1/properties/key"],
      ] as const)
        expect(forbids(ban, method, path), `${method} ${path}`).toBe(true);
    const share: AgentBan = { method: "PATCH", url: `${files}/*/permissions/*` };
    expect(forbids(share, "PUT", "drive/v2/files/1/permissions/2")).toBe(true);
    expect(forbids(share, "PUT", "drive/v2/files/1")).toBe(false);
    const drives: AgentBan = {
      method: "PATCH",
      url: "https://www.googleapis.com/drive/v3/drives/*",
    };
    expect(forbids(drives, "PUT", "drive/v2/teamdrives/1")).toBe(true);

    for (const [method, path] of [
      ["GET", "drive/v2/files/1"],
      ["GET", "drive/v2/files/1/parents"],
      ["POST", "drive/v3/files"],
      ["POST", "drive/v2/files/1/copy"],
      ["DELETE", "drive/v3/files/1"],
      ["PUT", "drive/v2/files/1/comments/2"],
    ] as const)
      expect(forbids(patch, method, path), `${method} ${path}`).toBe(false);
    // Elsewhere the reference lists both methods at the same address.
    const event = "calendar/v3/calendars/primary/events/1";
    expect(
      forbids({ method: "PATCH", url: `https://www.googleapis.com/${event}` }, "PUT", event),
    ).toBe(false);
  });

  it("covers GET also as HEAD", () => {
    const ban: AgentBan[] = [{ method: "GET", url: `${files}/*` }];
    expect(http(google, ban, "HEAD", `${files}/1`)).not.toBeNull();
    expect(http(google, ban, "POST", `${files}/1`)).toBeNull();
  });

  it("covers a person's own mailbox and calendar under every name", () => {
    const events = (calendar: string) =>
      `https://www.googleapis.com/calendar/v3/calendars/${calendar}/events`;
    const forbids = (banned: string, called: string) =>
      http(google, [{ method: "POST", url: banned }], "POST", called) !== null;
    expect(forbids(events("primary"), events("alice@example.com"))).toBe(true);
    expect(forbids(events("alice@example.com"), events("primary"))).toBe(true);
    expect(forbids(events("alice%40example.com"), events("alice@example.com"))).toBe(true);
    expect(forbids(events("team*"), events("team-lead@example.com"))).toBe(true);
    expect(forbids(events("*"), events("primary"))).toBe(true);
    // A calendar with an address of its own is nobody's first calendar.
    const team = "team1@group.calendar.google.com";
    expect(forbids(events(team), events(team))).toBe(true);
    expect(forbids(events(team), events("primary"))).toBe(false);
    expect(forbids(events("primary"), events(team))).toBe(false);
    expect(
      forbids(`${gmail}/drafts`, "https://gmail.googleapis.com/gmail/v1/users/a@b.example/drafts"),
    ).toBe(true);
    const lists = (id: string) => `https://tasks.googleapis.com/tasks/v1/lists/${id}/tasks`;
    expect(forbids(lists("@default"), lists("MTIz"))).toBe(true);
    expect(forbids(lists("MTIz"), lists("@default"))).toBe(true);
    // A project has a number as well.
    const jobs = (project: string) =>
      `https://bigquery.googleapis.com/bigquery/v2/projects/${project}/jobs`;
    expect(forbids(jobs("secret-project"), jobs("123456789012"))).toBe(true);
    expect(forbids(jobs("123456789012"), jobs("secret-project"))).toBe(true);
    expect(forbids(jobs("secret-project"), jobs("other-project"))).toBe(false);
    const drives = "https://www.googleapis.com/drive/v3/drives";
    expect(
      forbids(`${drives}/*/hide`, "https://www.googleapis.com/drive/v3/teamdrives/1/hide"),
    ).toBe(true);
  });
});

describe("a `*` in a forbidden address", () => {
  const every = (url: string): AgentBan[] => [{ method: "*", url }];

  it("covers its own address, whatever stands in its place", () => {
    const filled = ["1", "v1", "v4", "me", "root", "primary", "page"];
    for (const [provider, url] of [
      [google, "https://sheets.googleapis.com/*/spreadsheets/secret/**"],
      [google, "https://www.googleapis.com/*/*/files/*"],
      [google, "https://www.googleapis.com/drive/*3/files/*"],
      [google, "https://www.googleapis.com/*/drive/v3/files/*"],
      [google, "https://gmail.googleapis.com/gmail/v1/*/*/messages"],
      [microsoft, `${graph}/*/messages`],
      [microsoft, `${graph}/m*/messages/**`],
      [microsoft, `${graph}/*/me/messages`],
      [microsoft, `${graph}/me/drive/*/children`],
      [microsoft, `${graph}/me/drive/special/*/children`],
      [microsoft, `${graph}/me/*/*/messages/*`],
      [microsoft, `${graph}/sites/*/lists/*/items/*/driveItem`],
      [microsoft, `${graph}/shares/*/list/items/*`],
      [atlassian, "https://api.atlassian.com/ex/jira/*/rest/*/3/issue/*"],
      [atlassian, "https://api.atlassian.com/ex/confluence/*/wiki/*/*/pages/*"],
      [atlassian, "https://api.atlassian.com/ex/confluence/*/wiki/rest/api/*/1"],
    ] as const)
      for (const text of filled) {
        const called = url.replace("**", "a/b").replaceAll("*", text);
        expect(http(provider, every(url), "GET", called), `${url} <- ${called}`).not.toBeNull();
      }
  });

  it("stands for the version at Google, in every spelling of the address", () => {
    for (const [banned, method, called] of [
      [
        "sheets.googleapis.com/*/spreadsheets/secret/**",
        "GET",
        "sheets.googleapis.com/v4/spreadsheets/secret/values/A1",
      ],
      [
        "sheets.googleapis.com/*/spreadsheets/secret/**",
        "GET",
        "www.googleapis.com/v4/spreadsheets/secret/values/A1",
      ],
      [
        "sheets.googleapis.com/*/spreadsheets/secret/**",
        "GET",
        "www.googleapis.com/sheets/v4/spreadsheets/secret/values/A1",
      ],
      ["sheets.googleapis.com/**", "GET", "sheets.googleapis.com/v4/spreadsheets/secret"],
      ["sheets.googleapis.com/*/**", "GET", "www.googleapis.com/v4/spreadsheets/secret"],
      ["docs.googleapis.com/*/documents/*", "GET", "docs.googleapis.com/v1/documents/1"],
      ["docs.googleapis.com/*/documents/*", "GET", "www.googleapis.com/docs/v1/documents/1"],
      ["chat.googleapis.com/*/spaces/**", "POST", "chat.googleapis.com/v1/spaces/1/messages"],
      [
        "googleads.googleapis.com/*/customers/*/campaigns:mutate",
        "POST",
        "googleads.googleapis.com/v21/customers/1/campaigns:mutate",
      ],
      ["www.googleapis.com/drive/*/files/*", "GET", "gmail.googleapis.com/drive/v3/files/1"],
      ["www.googleapis.com/*/v3/files/*", "GET", "gmail.googleapis.com/drive/v3/files/1"],
      [
        "www.googleapis.com/cal*/**",
        "GET",
        "calendar.googleapis.com/calendar/v3/calendars/primary",
      ],
    ] as const)
      expect(
        http(google, every(`https://${banned}`), method, `https://${called}`),
        `${banned} <- ${called}`,
      ).not.toBeNull();
    // It can also stand for the prefix of uploads and downloads, which leads to the same call.
    const files = "drive/v3/files";
    const send = (person: string) => `gmail/v1/users/${person}/messages/send`;
    for (const [banned, method, ...addresses] of [
      [`www.googleapis.com/*/${files}`, "POST", files, `upload/${files}`],
      [`www.googleapis.com/*/*/${files}`, "POST", files, `resumable/upload/${files}`],
      [`www.googleapis.com/up*/${files}`, "POST", files, `resumable/upload/${files}`],
      [`www.googleapis.com/upload/*/${files}`, "POST", files, `resumable/upload/${files}`],
      ["www.googleapis.com/*/drive/*/files", "POST", files, `resumable/upload/${files}`],
      ["www.googleapis.com/*/drive/**", "GET", `${files}/1`, `download/${files}/1`],
      ["www.googleapis.com/*/*/v3/files", "POST", files, `resumable/upload/${files}`],
      [`gmail.googleapis.com/*/${send("*")}`, "POST", send("me"), `upload/${send("a@b.example")}`],
    ] as const)
      for (const address of addresses)
        for (const origin of ["www", "gmail"])
          expect(
            http(
              google,
              every(`https://${banned}`),
              method,
              `https://${origin}.googleapis.com/${address}`,
            ),
            `${banned} <- ${origin} ${address}`,
          ).not.toBeNull();
    // Chat leaves its name out of the address, so there the version follows the prefix.
    const attach = "v1/spaces/1/attachments:upload";
    for (const banned of [
      "chat.googleapis.com/*/v1/spaces/*/attachments:upload",
      "chat.googleapis.com/*/*/v1/spaces/*/attachments:upload",
      "chat.googleapis.com/*/*/spaces/*/attachments:upload",
      "chat.googleapis.com/resumable/*/v1/spaces/*/attachments:upload",
      "www.googleapis.com/*/v1/spaces/*/attachments:upload",
      "www.googleapis.com/*/*/v1/spaces/*/attachments:upload",
    ])
      for (const prefix of ["", "upload/", "resumable/upload/"])
        expect(
          http(
            google,
            every(`https://${banned}`),
            "POST",
            `https://chat.googleapis.com/${prefix}${attach}`,
          ),
          `${banned} <- ${prefix}`,
        ).not.toBeNull();
    // And for nothing beyond the API that the address names.
    for (const [banned, called] of [
      ["sheets.googleapis.com/*/**", "gmail.googleapis.com/gmail/v1/users/me/messages"],
      ["gmail.googleapis.com/*/**", "www.googleapis.com/drive/v3/files"],
      ["www.googleapis.com/cal*/**", "www.googleapis.com/drive/v3/files"],
      ["docs.googleapis.com/*/documents/*", "sheets.googleapis.com/v4/spreadsheets/1"],
      ["www.googleapis.com/*/drive/v3/files", "www.googleapis.com/calendar/v3/files"],
      ["www.googleapis.com/x*/drive/v3/files", "www.googleapis.com/drive/v3/files"],
      ["chat.googleapis.com/*/v1/spaces/*", "chat.googleapis.com/v1/spaces/1/messages"],
      ["chat.googleapis.com/*/sp*/**", "chat.googleapis.com/v1/customEmojis"],
      ["www.googleapis.com/*/v1/spaces/**", "www.googleapis.com/v1/documents/1"],
    ] as const)
      expect(
        http(google, every(`https://${banned}`), "GET", `https://${called}`),
        `${banned} <- ${called}`,
      ).toBeNull();
  });

  it("stands for the person at Microsoft, in every form that Graph takes", () => {
    for (const [banned, called] of [
      ["*/messages", "messages"],
      ["m*/messages", "messages"],
      ["me*/messages/**", "messages/1"],
      ["*/*/messages", "messages"],
      ["*/events/*/cancel", "events/1/cancel"],
      ["*/events/*/cancel", "calendars/2/events/1/cancel"],
      ["*/drive/*/children", "drive/root/children"],
      ["me/drive/*/children", "drive/root/children"],
      ["me/drive/special/*/children", "drive/special/documents/children"],
    ] as const)
      for (const person of [
        "me",
        "ME",
        "users/alice@example.com",
        "users('alice@example.com')",
        "myorganization/me",
      ])
        expect(
          http(microsoft, every(`${graph}/${banned}`), "POST", `${graph}/${person}/${called}`),
          `${banned} <- ${person}/${called}`,
        ).not.toBeNull();
    for (const [banned, called] of [
      ["me*/**", "search/query"],
      ["*/messages", "me/events"],
      ["u*/*/messages", "me/events"],
    ] as const)
      expect(
        http(microsoft, every(`${graph}/${banned}`), "POST", `${graph}/${called}`),
        `${banned} <- ${called}`,
      ).toBeNull();
  });
});

describe("a forbidden address at Microsoft", () => {
  const forbids = (banned: string, called: string, method = "POST") =>
    http(
      microsoft,
      [{ method: "POST", url: `${graph}/${banned}` }],
      method,
      `${graph}/${called}`,
    ) !== null;

  it("covers every spelling of it", () => {
    for (const called of [
      "me/events/1/cancel",
      "ME/Events/1/CANCEL",
      "me/events/1/cancel/",
      "me/events('1')/cancel",
      "me/events(%271%27)/cancel()",
      "me/events(id='1')/cancel",
      "me/events/1/microsoft.graph.cancel",
      "me/events/1/graph.cancel()",
      "me/events/1/microsoft.graph.event/cancel",
      "me/events/1/%63ancel",
      "users/alice@example.com/events/1/cancel",
      "users('alice@example.com')/events/1/cancel",
      "me/calendar/events/1/cancel",
      "me/calendars/2/events/1/cancel",
      "me/calendarGroups/3/calendars/2/events/1/cancel",
      "me/calendarView/1/cancel",
      "me/events/9/instances/1/cancel",
    ]) {
      expect(forbids("me/events/*/cancel", called), called).toBe(true);
      expect(forbids("users/*/events/*/cancel", called), called).toBe(true);
      expect(forbids("me/calendars/*/events/*/cancel", called), called).toBe(true);
      expect(forbids("me/events('*')/microsoft.graph.cancel", called), called).toBe(true);
    }
    expect(forbids("me/events/*/cancel", "me/events/1/accept")).toBe(false);
    expect(forbids("me/events/*/cancel", "me/messages/1/cancel")).toBe(false);
  });

  it("covers the other addresses of the same mail, file, chat and task", () => {
    for (const [banned, called] of [
      ["me/messages/*/createReply", "me/mailFolders/inbox/messages/1/createReply"],
      ["me/messages/*/createReply", "me/mailFolders/a/childFolders/b/messages/1/createReply"],
      ["me/mailFolders/*/messages/*/createReply", "me/messages/1/createReply"],
      [
        "me/mailFolders/a/childFolders/*/messages/*/createReply",
        "users/x/mailFolders/b/messages/1/createReply",
      ],
      ["me/messages", "me/messages/microsoft.graph.eventMessage"],
      ["me/drive/items/*/content", "drives/1/items/2/content"],
      ["me/drive/items/*/content", "myOrganization/me/drive/items/2/content"],
      [
        "me/drive/items/*/content",
        "6f0c2a4e-0000-4000-8000-000000000000/users/x/drive/items/2/content",
      ],
      ["me/drive/items/*/content", "contoso.com/users/x/drive/items/2/content"],
      ["drives/*/items/*/content", "teams/1/channels/2/filesFolder/content"],
      ["drives/*/items/*/content", "me/drive/following/1/content"],
      ["drives/*/items/*/content", "drives/1/bundles/2/content"],
      ["sites/s,1,2/lists/*/items", "sites/root/getByPath(path='a')/lists/3/items"],
      ["sites/*/lists/*/items/*/fields", "sites/s,1,2/items/4/microsoft.graph.listItem/fields"],
      [
        "drives/*/items/*/workbook/tables/*/rows/add",
        "me/drive/items/1/workbook/tables('T')/rows/add",
      ],
      [
        "drives/*/items/*/workbook/tables/*/rows/add",
        "me/drive/items/1/workbook/tables/itemAt(index=0)/rows/add",
      ],
      [
        "drives/*/items/*/workbook/tables/*/rows/add",
        "me/drive/items/1/workbook/worksheets/2/tables/3/rows/add",
      ],
      [
        "drives/*/items/*/workbook/worksheets/*/tables/*/rows/add",
        "me/drive/items/1/workbook/tables/3/rows/add",
      ],
      ["me/onlineMeetings/*/transcripts", "communications/onlineMeetings/1/transcripts"],
      ["me/drive/items/*/content", "me/drive/root:/folder/name.txt:/content"],
      ["me/drive/items/*/content", "drives('1')/root:/Reports (old)/name.txt:/content"],
      ["me/drive/items/*/content", "me/drive/items/1:/name.txt:/content"],
      ["me/drive/items/*/content", "me/drive/root:/a%E2%80%A8b.txt:/content"],
      ["me/drive/items/*/content", "sites/contoso.sharepoint.com:/sites/a:/drive/items/2/content"],
      ["me/drive/items/*/content", "sites/s,1,2/drives/1/items/2/content"],
      ["drives/*/items/*/content", "me/drive/items/2/content"],
      ["drives/*/items/*/content", "groups/1/drive/items/2/content"],
      ["drives/*/items/*/content", "sites/s,1,2/drive/items/2/content"],
      ["me/drive/items/*/content", "shares/u!abc/driveItem/content"],
      ["drives/*/items/*/content", "sites/s,1,2/lists/3/items/4/driveItem/content"],
      ["me/drive/items/*/content", "me/drive/items/1/children/2/content"],
      ["me/drive/root:/secret/*:/content", "drives/1/items/2/content"],
      ["me/drive/root/children", "drives/1/items/2/children"],
      ["drives/*/items/*/invite", "me/drive/items/1/microsoft.graph.invite"],
      ["sites/s,1,2/**", "drives/1/items/2/content"],
      ["sites/s,1,2/lists/*/items", "sites/root/lists/3/items"],
      ["sites/*/lists/*/items/*/fields", "drives/1/items/2/listItem/fields"],
      ["sites/s,1,2/lists/Salaries/items", "sites/s,1,2/lists/Other/items"],
      ["sites/s,1,2/drive/**", "sites/s,1,2/lists/3/items/4/fields"],
      ["sites/s,1,2/**", "groups/1/sites/s,1,2/lists/3/items"],
      ["groups/1/sites/s,1,2/**", "sites/s,1,2/lists/3/items"],
      ["groups/1/**", "sites/s,1,2/lists/3/items"],
      ["groups/1/drive/**", "groups(uniqueName='hr')/drive/items/3/content"],
      ["sites/s,1,2/**", "sites/1,2/lists/3/items"],
      ["sites/contoso.sharepoint.com,*/**", "sites/contoso.sharepoint.com,1,2/lists/3/items"],
      ["drives/1/**", "me/drive/items/2/content"],
      ["me/drive/**", "sites/contoso-my.sharepoint.com,1,2/drive/items/3/content"],
      [
        "me/drive/items/*/invite",
        "sites/contoso-my.sharepoint.com:/personal/alice:/lists/3/drive/root:/a.txt:/invite",
      ],
      ["me/drive/**", "drives/1/root:/a.txt:/content"],
      ["me/**", "drives/1/items/2/content"],
      ["chats/*/messages", "me/chats/1/messages"],
      ["me/chats/*/messages", "chats/1/messages"],
      ["teams/*/channels/*/messages", "groups/1/team/channels/2/messages"],
      ["teams/*/channels/*/messages", "me/joinedTeams/1/channels/2/messages"],
      ["teams/*/channels/*/messages", "teams/1/primaryChannel/messages"],
      ["teams/1/**", "me/teamwork/associatedTeams/1/team/channels/2/messages"],
      ["planner/tasks/*/details", "me/planner/tasks/1/details"],
      ["planner/tasks/*/details", "planner/plans/1/buckets/2/tasks/3/details"],
      ["planner/plans/*/tasks/*/details", "planner/tasks/3/details"],
      ["users/**", "me/events"],
      ["**", "planner/tasks"],
    ] as const)
      expect(forbids(banned, called), `${banned} <- ${called}`).toBe(true);
    for (const [banned, called] of [
      ["me/drive/items/*/content", "me/drive/items/1/invite"],
      // Whatever the address says about the place is believed.
      ["sites/s,1,2/**", "sites/s,1,3/lists/1/items"],
      ["sites/contoso.sharepoint.com,*/**", "sites/other.sharepoint.com,1,2/lists/3/items"],
      ["sites/s,1,2/**", "sites/s,1,3/lists/1/items/4/fields"],
      ["sites/s,1,2/**", "sites/s,1,3/drive/items/4/content"],
      ["sites/s,1,2/**", "me/drive/items/4/content"],
      ["me/drive/**", "sites/s,1,3/lists/1/items/4/fields"],
      ["me/drive/**", "groups/1/drive/items/4/content"],
      ["drives/1/**", "drives/2/items/3/content"],
      ["groups/1/drive/**", "me/drive/items/3/content"],
      ["chats/19:a/messages", "chats/19:b/messages"],
      ["teams/1/**", "teams/2/channels/3/messages"],
      ["planner/tasks", "planner/buckets"],
      ["me/calendar/events", "me/messages"],
    ] as const)
      expect(forbids(banned, called), `${banned} <- ${called}`).toBe(false);
  });
});

describe("addresses that the reference of Microsoft Graph lists together", () => {
  const bans = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*",
    path: string,
  ): AgentBan[] => [{ method, url: `${graph}/${path}` }];

  /** One file by itself and by its entry in the list of its library, anywhere and in the own drive. */
  const inLibrary = [
    "drives/*/items/*",
    "drives/*/root",
    "drives/*/list/items/*",
    "drives/*/items/*/listItem",
    "drives/*/list/items/*/driveItem",
    "sites/*/drive/items/*",
    "sites/*/lists/*/items/*",
    "sites/*/lists/*/items/*/driveItem",
    "sites/*/lists/*/items/*/driveItem/listItem",
    "shares/*/driveItem",
    "shares/*/listItem",
    "shares/*/list/items/*",
    "shares/*/site/lists/*/items/*",
    "groups/*/drive/items/*",
    "teams/*/channels/*/filesFolder/listItem",
    "sites/*/drives/*/items/*",
    "sites/*/lists/*/drive/items/*",
    "groups/*/drives/*/items/*",
  ];
  const inOwnDrive = [
    "me/drive/items/*",
    "me/drive/root",
    "me/drive/list/items/*",
    "me/drive/items/*/listItem",
    "me/drive/root/children/*/listItem",
    "users/a@example.com/drive/items/*",
    "drives/*/items/*",
    "drives/*/list/items/*",
    "shares/*/driveItem",
    "shares/*/listItem",
    "drive/items/*",
    "me/drives/*/items/*",
    // The drive of a person is the library of a site of its own.
    "sites/example-my.example.com,1,2/drive/items/*",
    "sites/example-my.example.com,1,2/lists/*/drive/items/*",
    "sites/example-my.example.com,1,2/lists/*/items/*",
  ];
  /** Each line is one thing, by all its addresses: a ban on any of them covers the others. */
  const same: [method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", ...addresses: string[]][] = [
    // calendar-get.md, calendar-update.md, calendar-delete.md
    [
      "GET",
      "me/calendar",
      "users/a@example.com/calendar",
      "me/calendars/*",
      "me/calendarGroups/*/calendars/*",
      "me/events/*/calendar",
    ],
    ["PATCH", "me/calendar", "me/calendars/*", "me/calendarGroups/*/calendars/*"],
    ["DELETE", "me/calendars/*", "me/calendarGroups/*/calendars/*"],
    // calendargroup-post-calendars.md, calendargroup-list-calendars.md
    ["POST", "me/calendars", "me/calendarGroups/*/calendars"],
    ["GET", "me/calendars", "me/calendarGroups/*/calendars"],
    // calendar-getschedule.md, calendar-list-calendarpermissions.md
    [
      "POST",
      "me/calendar/getSchedule",
      "me/calendars/*/getSchedule",
      "me/calendarGroups/*/calendars/*/getSchedule",
    ],
    [
      "GET",
      "me/calendar/calendarPermissions",
      "me/calendars/*/calendarPermissions",
      "me/events/*/calendar/calendarPermissions",
      "me/calendarView/*/calendar/calendarPermissions",
    ],
    [
      "GET",
      "groups/1/calendar/calendarPermissions",
      "groups/1/events/*/calendar/calendarPermissions",
    ],
    // event-list-instances.md, event-cancel.md
    [
      "GET",
      "me/events/*/instances",
      "me/calendar/events/*/instances",
      "me/calendars/*/events/*/instances",
      "me/calendarGroups/*/calendars/*/events/*/instances",
    ],
    [
      "POST",
      "me/events/*/cancel",
      "me/calendar/events/*/cancel",
      "me/events/*/calendar/events/*/cancel",
    ],
    // eventmessage-get.md
    [
      "GET",
      "me/messages/*",
      "me/messages/*/$value",
      "me/mailFolders/*/messages/*",
      "me/mailFolders/*/childFolders/*/messages/*/$value",
    ],
    ["GET", "me/events/*", "me/messages/*/microsoft.graph.eventMessage/event"],
    // driveitem-put-content.md, shares-get.md, driveitem-get.md, listitem-get.md
    [
      "PUT",
      "drive/items/*/content",
      "me/drives/*/items/*/content",
      "sites/example-my.example.com,1,2/drive/items/*/content",
      "sites/example-my.example.com,1,2/lists/*/drive/items/*/content",
      "sites/example-my.example.com,1,2/lists/*/items/*/driveItem/content",
      "me/drive/items/*/content",
      "me/drive/root/content",
      "me/drive/list/items/*/driveItem/content",
      "drives/*/items/*/content",
      "drives/*/list/items/*/driveItem/content",
      "shares/*/driveItem/content",
      "shares/*/list/items/*/driveItem/content",
    ],
    [
      "PUT",
      "drives/*/items/*/content",
      "groups/*/drive/items/*/content",
      "groups/*/drives/*/items/*/content",
      "sites/*/lists/*/drive/items/*/content",
      "sites/*/drive/items/*/content",
      "drives/*/list/items/*/driveItem/content",
      "sites/*/lists/*/items/*/driveItem/content",
      "sites/*/lists/*/items/*/driveItem/children/*/content",
      "shares/*/driveItem/content",
      "shares/*/root/content",
      "shares/*/items/*/content",
      "shares/*/list/items/*/driveItem/content",
      "shares/*/listItem/driveItem/content",
      "shares/*/site/drive/items/*/content",
      "teams/*/channels/*/filesFolder/children/*/content",
      "drives/*/items/*/analytics/itemActivityStats/*/activities/*/driveItem/content",
    ],
    [
      "PATCH",
      "sites/*/lists/*/items/*/fields",
      "drives/*/list/items/*/fields",
      "drives/*/items/*/listItem/fields",
      "drives/*/root/listItem/fields",
      "shares/*/list/items/*/fields",
      "shares/*/listItem/fields",
      "shares/*/items/*/listItem/fields",
      "shares/*/driveItem/listItem/fields",
      "shares/*/site/lists/*/items/*/fields",
      "sites/*/lists/*/items/*/driveItem/listItem/fields",
    ],
    [
      "POST",
      "sites/*/lists/*/items",
      "drives/*/list/items",
      "shares/*/list/items",
      "shares/*/site/lists/*/items",
    ],
    [
      "PATCH",
      "me/drive/list/items/*/fields",
      "me/drive/items/*/listItem/fields",
      "drives/*/list/items/*/fields",
      "shares/*/listItem/fields",
    ],
    ["GET", "sites/*", "shares/*/site", "groups/*/sites/*", "me/followedSites/*"],
    ["POST", "teams/1/channels/*/messages", "teams/1/primaryChannel/messages"],
    ["POST", "groups/1/threads/*/reply", "groups/1/conversations/*/threads/*/reply"],
    [
      "DELETE",
      "drives/*/items/*/permissions/*",
      "me/drive/items/*/permissions/*",
      "shares/*/permission",
    ],
    // driveitem-createlink.md, listitem-createlink.md, listitemversion-restore.md, itemanalytics-get.md,
    // listitem-delete.md: what Graph offers at a file and at its entry in a list alike
    ...(
      [
        ["POST", "/createLink"],
        ["POST", "/permissions"],
        ["GET", "/permissions"],
        ["PATCH", "/permissions/*"],
        ["GET", "/versions"],
        ["POST", "/versions/*/restoreVersion"],
        ["GET", "/analytics/allTime"],
        ["DELETE", ""],
      ] as const
    ).flatMap(([method, rest]) =>
      [inLibrary, inOwnDrive].map((addresses): (typeof same)[number] => [
        method,
        ...addresses.map((at) => `${at}${rest}`),
      ]),
    ),
  ];

  it.each(same)("%s %s", (method, ...addresses) => {
    for (const banned of addresses)
      for (const address of addresses) {
        const called = address.replace("sites/*", "sites/s,1,2").replaceAll("*", "7");
        expect(
          http(microsoft, bans(method, banned), method, `${graph}/${called}`),
          `${banned} <- ${called}`,
        ).not.toBeNull();
      }
  });

  it("covers everything in SharePoint, also behind a link", () => {
    for (const called of [
      "shares/u!x/site",
      "shares/u!x/site/lists",
      "shares/u!x/list",
      "shares/u!x/list/items",
      "shares/u!x/listItem",
      "shares/u!x/driveItem/content",
      "drives/1/list/items/7/driveItem/content",
      "groups/1/drive/items/2/content",
      "teams/1/channels/2/filesFolder:/a.txt:/content",
    ])
      expect(
        http(microsoft, bans("*", "sites/**"), "GET", `${graph}/${called}`),
        called,
      ).not.toBeNull();
    // The own OneDrive is not one of the sites that people mean.
    for (const called of ["me/drive/items/1", "me/drive/items/1/createLink", "me/drive/root"])
      expect(
        http(microsoft, bans("*", "sites/**"), "GET", `${graph}/${called}`),
        called,
      ).toBeNull();
  });

  it("believes the calendar, site and list that an address names", () => {
    for (const [method, banned, called] of [
      ["PATCH", "me/calendars/a", "me/calendars/b"],
      ["PATCH", "me/calendars/a", "me/calendarGroups/1/calendars/b"],
      ["POST", "me/calendars", "me/calendars/1/events"],
      ["PATCH", "me/calendars/*", "me/calendarGroups/1"],
      ["GET", "groups/1/calendar", "groups/2/events/3/calendar"],
      ["GET", "groups/1/calendar", "me/calendar"],
      ["PUT", "sites/s,1,2/drive/items/*/content", "sites/s,1,3/lists/1/items/2/driveItem/content"],
      ["PUT", "me/drive/items/*/content", "groups/1/drive/list/items/2/driveItem/content"],
      ["GET", "shares/*/site", "shares/u!x/driveItem"],
      ["POST", "me/drive/items/*/createLink", "sites/s,1,2/lists/3/items/4/createLink"],
      ["POST", "me/drive/items/*/createLink", "sites/s,1,2/lists/3/drive/items/4/createLink"],
      ["POST", "sites/s,1,2/lists/*/items/*/createLink", "sites/s,1,3/drive/items/4/createLink"],
      ["POST", "sites/s,1,2/drive/items/*/invite", "sites/s,1,3/lists/3/drive/items/4/invite"],
      ["POST", "groups/1/drives/*/items/*/invite", "groups/2/drive/items/4/invite"],
      // An entry has more than a file, and a file more than an entry.
      ["POST", "drives/*/items/*/createLink", "sites/s,1,2/lists/3/items"],
      ["PATCH", "drives/*/items/*/*", "sites/s,1,2/lists/3/items/4/fields"],
      ["GET", "sites/*/lists/*/items/**", "drives/1/items/2/content"],
    ] as const)
      expect(
        http(microsoft, bans(method, banned), method, `${graph}/${called}`),
        `${banned} <- ${called}`,
      ).toBeNull();
  });

  it("covers what a call reads along with `$expand`", () => {
    const items = "sites/*/lists/*/items/**";
    for (const [banned, called] of [
      [items, "sites/s,1,2/lists/3?expand=items(expand=fields)"],
      [
        items,
        "sites/s,1,2/lists/3?$expand=columns,items($expand=fields($select=Title,Name);$top=5)",
      ],
      [items, "sites/s,1,2/lists/3?%24EXPAND=Items%28%24expand%3Dfields%29"],
      [items, "sites/s,1,2/lists?$select=id&$expand=items"],
      [items, "drives/1/list?expand=items"],
      ["sites/*/lists/*/items/*/fields", "sites/s,1,2/lists/3?expand=items(expand=fields)"],
      ["sites/*/lists/*/items/*/fields", "sites/s,1,2/lists/3/items?$expand=fields"],
      ["sites/*/lists/*/items/*/fields", "me/drive/root/children?$expand=listItem($expand=fields)"],
      ["me/mailFolders/*/messages", "me/mailFolders/inbox?$expand=messages"],
      ["me/messages/*", "me/mailFolders?$expand=messages($top=10)"],
      ["me/messages/*/attachments", "me/messages/1?$expand=attachments"],
      ["me/messages/*/attachments", "me/messages/1?$expand=*"],
      ["me/messages/*/attachments/*", "me/messages/1?$expand=*"],
      ["me/events/*", "me/messages/1?$expand=microsoft.graph.eventMessage/event"],
      ["me/drive/items/*/children", "me/drive/root?$expand=children"],
      ["drives/*/items/*", "shares/u!x?$expand=driveItem"],
    ] as const) {
      expect(
        http(microsoft, bans("GET", banned), "GET", `${graph}/${called}`),
        `${banned} <- ${called}`,
      ).not.toBeNull();
      expect(
        http(microsoft, bans("*", banned), "GET", `${graph}/${called}`),
        `* ${banned} <- ${called}`,
      ).not.toBeNull();
    }
    for (const [method, banned, called] of [
      ["GET", items, "sites/s,1,2/lists/3?$expand=columns"],
      ["GET", items, "sites/s,1,2/lists/3?$select=items"],
      ["GET", "me/messages/*/attachments", "me/events/1?$expand=attachments"],
      [
        "GET",
        "me/messages",
        "sites/s,1,2/lists/3/items?$expand=fields($select=Title,Name)&$filter=fields/Name eq 'a(b'",
      ],
      // It only reads, so it touches no other ban.
      ["DELETE", "me/messages/*/attachments", "me/messages/1?$expand=attachments"],
      [
        "GET",
        "me/messages/*/attachments",
        "me/messages/1?$expand=singleValueExtendedProperties($filter=id eq 'String {1} Name ,);(')",
      ],
    ] as const)
      expect(
        http(microsoft, bans(method, banned), "GET", `${graph}/${called}`),
        `${banned} <- ${called}`,
      ).toBeNull();
    // What cannot be read could be anything.
    for (const query of [
      "$expand=items(",
      "$expand=items)",
      "$expand=a(b",
      `$expand=${"a,".repeat(60)}a`,
      "$expand='",
    ])
      expect(http(microsoft, bans("GET", items), "GET", `${graph}/me?${query}`), query).toBe(
        HIDDEN_CALL,
      );
  });
});

describe("the rules of the providers", () => {
  it("know every permission to write that a Microsoft connector offers", () => {
    // Without an example here, a new permission would be useless next to `mail.send`.
    const allowed: Record<string, [string, string] | null> = {
      "Files.ReadWrite": ["PUT", "me/drive/items/1/content"],
      "Files.ReadWrite.All": ["PUT", "drives/1/items/2/content"],
      "Sites.Selected": ["POST", "sites/s,1,2/lists/3/items"],
      "Mail.ReadWrite": ["POST", "me/messages"],
      "Mail.Send": null,
      "Calendars.ReadWrite": ["POST", "me/events"],
      "ChatMessage.Send": ["POST", "chats/1/messages"],
      "ChannelMessage.Send": ["POST", "teams/1/channels/2/messages"],
      "Tasks.ReadWrite": ["PATCH", "planner/tasks/1"],
    };
    expect(Object.keys(allowed).sort()).toEqual([...writeScopes].sort());
    for (const [method, path] of Object.values(allowed).flatMap((call) => (call ? [call] : [])))
      expect(http(microsoft, ["mail.send"], method, `${graph}/${path}`), path).toBeNull();
  });

  it("know every API that a Google connector reaches", () => {
    for (const base of google.bans!.bases) {
      if (/(www|gmail)\./.test(base)) continue;
      expect(http(google, ["mail.send"], "POST", `${base}v1/anything`), base).toBeNull();
    }
  });

  it("read the longest address without delay", () => {
    const started = performance.now();
    for (const part of [
      "children/a/",
      "items/a/children/",
      "drive/items/",
      "drives/a/items/b/",
      "sites/a/",
      "sites/a:/b:/",
      "childFolders/a/",
      "mailFolders/a/childFolders/",
      "planner/plans/a/buckets/",
      "microsoft.graph.a/",
      "a(",
      "root:/a:/",
      "listItem/driveItem/",
      "list/drive/",
      "list/items/a/driveItem/",
      "events/a/calendar/",
      "calendars/a/",
      "shares/a/",
    ]) {
      const url = `${graph}/me/${part.repeat(8_000 / part.length)}`;
      http(microsoft, [{ method: "*", url: `${graph}/teams/*/x` }, "mail.send"], "POST", url);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("a forbidden address at Atlassian", () => {
  const forbids = (banned: string, called: string) =>
    http(atlassian, [{ method: "POST", url: banned }], "POST", called) !== null;

  it("covers every version of it", () => {
    expect(forbids(`${jira}/rest/api/3/issue`, `${jira}/rest/api/2/issue`)).toBe(true);
    expect(
      forbids(`${jira}/rest/api/2/issue/*/comment`, `${jira}/rest/api/3/issue/A-1/comment`),
    ).toBe(true);
    expect(
      forbids(
        "https://api.atlassian.com/ex/jira/*/rest/agile/1.0/sprint",
        `${jira}/rest/agile/1.0/sprint`,
      ),
    ).toBe(true);
    expect(forbids(`${jira}/rest/api/3/issue`, `${jira}/rest/api/3/issue/A-1/comment`)).toBe(false);
  });

  it("covers an issue also as a request of the service desk and in the agile API", () => {
    const api = `${jira}/rest/api/3/issue`;
    const desk = `${jira}/rest/servicedeskapi/request`;
    for (const [one, other] of [
      [api, desk],
      [`${api}/A-1/comment`, `${desk}/A-1/comment`],
      [`${api}/A-1/transitions`, `${desk}/A-1/transition`],
      [`${api}/A-1/attachments`, `${desk}/A-1/attachment`],
      [`${api}/A-1`, `${jira}/rest/agile/1.0/issue/A-1`],
    ] as const) {
      expect(forbids(one, other), `${one} <- ${other}`).toBe(true);
      expect(forbids(other, one), `${other} <- ${one}`).toBe(true);
    }
    expect(forbids(`${api}/A-1/comment`, `${desk}/A-2/comment`)).toBe(false);
    expect(forbids(`${api}/A-1/comment`, `${desk}/A-1/transition`)).toBe(false);
    expect(forbids(api, `${jira}/rest/servicedeskapi/servicedesk/1/customer`)).toBe(false);
  });

  it("covers an issue whose number says nothing about its project", () => {
    const hr = "https://api.atlassian.com/ex/jira/*/rest/api/3/issue/HR-*/**";
    expect(forbids(hr, `${jira}/rest/api/3/issue/HR-1/comment`)).toBe(true);
    expect(forbids(hr, `${jira}/rest/api/3/issue/hr-1/comment`)).toBe(true);
    expect(forbids(hr, `${jira}/rest/api/3/issue/10001/comment`)).toBe(true);
    expect(forbids(hr, `${jira}/rest/api/3/issue/OPS-1/comment`)).toBe(false);
  });
});

describe("a forbidden address at Confluence", () => {
  const wiki = "https://api.atlassian.com/ex/confluence/6f0c2a4e-0000-4000-8000-000000000000/wiki";
  const forbids = (
    banned: string,
    called: string,
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  ) =>
    http(atlassian, [{ method, url: `${wiki}/${banned}` }], method, `${wiki}/${called}`) !== null;

  /** Each line is one thing in both versions of the API, first v1. */
  const same: ["GET" | "POST" | "PUT" | "DELETE", v1: string, v2: string][] = [
    ["DELETE", "rest/api/content/*", "api/v2/pages/*"],
    ["DELETE", "rest/api/content/*", "api/v2/blogposts/*"],
    ["DELETE", "rest/api/content/*", "api/v2/footer-comments/*"],
    ["DELETE", "rest/api/content/*", "api/v2/inline-comments/*"],
    ["DELETE", "rest/api/content/*", "api/v2/attachments/*"],
    ["DELETE", "rest/api/content/*", "api/v2/custom-content/*"],
    ["DELETE", "rest/api/content/*", "api/v2/whiteboards/*"],
    ["PUT", "rest/api/content/*", "api/v2/pages/*"],
    ["PUT", "rest/api/content/*", "api/v2/pages/*/title"],
    ["POST", "rest/api/content", "api/v2/pages"],
    ["POST", "rest/api/content", "api/v2/footer-comments"],
    ["GET", "rest/api/content", "api/v2/pages"],
    ["GET", "rest/api/content/*", "api/v2/pages/*"],
    ["GET", "rest/api/content/*/label", "api/v2/pages/*/labels"],
    ["GET", "rest/api/content/*/property/*", "api/v2/pages/*/properties/*"],
    // v1 creates and finds a property at its key, v2 without one.
    ["POST", "rest/api/content/*/property/*", "api/v2/pages/*/properties"],
    ["POST", "rest/api/content/*/property", "api/v2/attachments/*/properties"],
    ["GET", "rest/api/content/*/property/*", "api/v2/blogposts/*/properties"],
    ["POST", "rest/api/space/*/property/*", "api/v2/spaces/*/properties"],
    ["GET", "rest/api/content/*/version/*", "api/v2/blogposts/*/versions/*"],
    ["GET", "rest/api/content/*/child/page", "api/v2/pages/*/children"],
    ["GET", "rest/api/content/*/child/attachment", "api/v2/pages/*/attachments"],
    ["GET", "rest/api/content/*/child/comment", "api/v2/pages/*/footer-comments"],
    ["GET", "rest/api/content/*/descendant", "api/v2/pages/*/descendants"],
    ["GET", "rest/api/content/*/child/attachment/*", "api/v2/attachments/*"],
    ["GET", "rest/api/space", "api/v2/spaces"],
    ["GET", "rest/api/space/*", "api/v2/spaces/*"],
    ["GET", "rest/api/space/*/content/page", "api/v2/spaces/*/pages"],
    ["GET", "rest/api/space/*/property", "api/v2/spaces/*/properties"],
    ["PUT", "rest/api/inlinetasks/*", "api/v2/tasks/*"],
    ["GET", "rest/api/inlinetasks/search", "api/v2/tasks"],
  ];

  it.each(same)("%s %s is the same as %s", (method, v1, v2) => {
    const called = (path: string) => path.replaceAll("*", "123");
    expect(forbids(v1, called(v2), method), `${v1} <- ${v2}`).toBe(true);
    expect(forbids(v2, called(v1), method), `${v2} <- ${v1}`).toBe(true);
    expect(forbids(v1, called(v1), method)).toBe(true);
    expect(forbids(v2, called(v2), method)).toBe(true);
  });

  it("covers a page also with all that is below it", () => {
    for (const banned of ["api/v2/pages/*", "rest/api/content/*"])
      expect(forbids(banned, "rest/api/content/1/pageTree", "DELETE"), banned).toBe(true);
    for (const banned of ["api/v2/pages/*", "rest/api/content/*"])
      expect(forbids(banned, "rest/api/content/1/move/append/2", "PUT"), banned).toBe(true);
    // A key in one version and a number in the other.
    expect(forbids("rest/api/space/HR/**", "api/v2/spaces/123/pages")).toBe(true);
    expect(forbids("api/v2/spaces/123/**", "rest/api/space/HR/content/page")).toBe(true);
    expect(forbids("**", "api/v2/pages/1")).toBe(true);
    expect(forbids("rest/api/**", "api/v2/pages/1")).toBe(true);
    expect(forbids("api/v2/pages/**", "rest/api/content/1/label")).toBe(true);
  });

  it("covers a property in v1 with and without its key", () => {
    for (const at of ["rest/api/content/1/property", "rest/api/space/HR/property"]) {
      expect(forbids(at, `${at}/key`, "POST"), at).toBe(true);
      expect(forbids(`${at}/*`, at, "POST"), at).toBe(true);
      expect(forbids(`${at}/*`, at.replace("property", "label"), "POST"), at).toBe(false);
    }
  });

  it("leaves everything else open", () => {
    for (const [method, banned, called] of [
      ["POST", "api/v2/pages/*/properties", "rest/api/content/1/label"],
      ["POST", "api/v2/pages/*/properties", "rest/api/space/HR/property/key"],
      // v1 has no version in its addresses: these are different collections.
      ["GET", "rest/api/audit", "rest/api/search?cql=type%3Dpage"],
      ["GET", "rest/api/audit", "rest/api/content"],
      ["GET", "rest/api/audit", "rest/api/space"],
      ["PUT", "rest/api/content/*", "rest/api/template/1"],
      ["PUT", "rest/api/content/*", "rest/api/space/1"],
      ["PUT", "rest/api/content/*", "api/v2/tasks/1"],
      ["DELETE", "api/v2/pages/*", "rest/api/space/HR"],
      ["DELETE", "api/v2/pages/*", "rest/api/content/1/label/a"],
      ["DELETE", "api/v2/pages/*", "rest/api/content/1/restriction"],
      ["DELETE", "api/v2/pages/*", "api/v2/footer-comments/1"],
      ["DELETE", "api/v2/spaces/*", "rest/api/content/1"],
      ["GET", "api/v2/pages/*", "rest/api/search?cql=type%3Dpage"],
      ["GET", "api/v2/pages/*/labels", "rest/api/content/1"],
      ["GET", "api/v2/pages/1", "rest/api/content/2"],
      ["GET", "api/v2/pages/1", "api/v2/pages/2"],
    ] as const)
      expect(forbids(banned, called, method), `${banned} <- ${called}`).toBe(false);
  });
});

describe("a forbidden tool", () => {
  it("is found by the name that is sent", () => {
    const bans: AgentBan[] = [{ tool: "delete_*" }, { tool: "sendMessage" }, { tool: "*admin*" }];
    expect(tool(bans, "delete_issue")).toBe("Tool delete_*");
    expect(tool(bans, "delete_")).toBe("Tool delete_*");
    expect(tool(bans, "Delete_Issue")).toBe("Tool delete_*");
    expect(tool(bans, " sendmessage ")).toBe("Tool sendMessage");
    expect(tool(bans, "admin")).toBe("Tool *admin*");
    expect(tool(bans, "list_admins")).toBe("Tool *admin*");
    for (const name of ["undelete_issue", "sendMessages", "get_issue"])
      expect(tool(bans, name), name).toBeNull();
  });
});

describe("a ban that is replaced", () => {
  const lifted = (provider: typeof google, before: string, after: string) =>
    liftedBans(provider, [{ method: "PATCH", url: before }], [{ method: "PATCH", url: after }])
      .length === 1;

  it("is lifted unless the new one forbids all of it, as the provider reads both", () => {
    const sheet = (version: string) =>
      `https://sheets.googleapis.com/${version}/spreadsheets/secret/**`;
    expect(lifted(google, sheet("v4"), sheet("*"))).toBe(false);
    expect(lifted(google, sheet("v3"), sheet("v4"))).toBe(false);
    expect(lifted(google, sheet("*"), sheet("v4"))).toBe(false);
    expect(lifted(google, sheet("v4"), "https://sheets.googleapis.com/v4/spreadsheets/1/**")).toBe(
      true,
    );
    expect(lifted(microsoft, `${graph}/me/messages/*`, `${graph}/*/messages/*`)).toBe(false);
    expect(lifted(microsoft, `${graph}/me/messages/*`, `${graph}/users/*/messages/*`)).toBe(false);
    expect(lifted(microsoft, `${graph}/me/messages/*`, `${graph}/me/messages/1`)).toBe(true);
    // `root` is an item, but `*` is one part of an address, and an item has two.
    expect(
      lifted(microsoft, `${graph}/me/drive/root/children`, `${graph}/me/drive/*/children`),
    ).toBe(true);
    expect(lifted(atlassian, `${jira}/rest/api/2/issue/*`, `${jira}/rest/api/3/issue/**`)).toBe(
      false,
    );
  });
});

describe("a ban that this version does not know", () => {
  it("forbids everything", () => {
    const unknown = ["calendar.write", { path: "/a" }, null] as unknown as AgentBan[];
    for (const ban of unknown) {
      expect(http(google, [ban], "GET", `${gmail}/messages`)).not.toBeNull();
      expect(tool([ban], "get_issue")).not.toBeNull();
    }
    // It could mean anything.
    const circles = `${graph}/sites/a/${"getByPath(path='a')/".repeat(20)}lists`;
    expect(http(microsoft, [{ method: "PUT", url: circles }], "PUT", `${graph}/me`)).not.toBeNull();
    expect(banProblem(microsoft, { method: "PUT", url: circles })).toMatch(/shorter/);
    // Named actions exist only where the provider defines them.
    expect(http(atlassian, ["mail.send"], "GET", `${jira}/rest/api/3/myself`)).not.toBeNull();
    expect(tool(["mail.send"], "get_issue")).not.toBeNull();
    expect(http(mcp, [{ tool: "a" }], "GET", "https://mcp.example.com/mcp")).not.toBeNull();
  });
});
