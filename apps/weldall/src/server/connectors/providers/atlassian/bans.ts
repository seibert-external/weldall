import { pathParts, type BanRules } from "../../core/agent-bans";

/** `/ex/{product}/{site}/…` with every version of an API read as one. */
function readAddress(url: URL): string[][] {
  const path = pathParts(url)
    .join("/")
    .replace(/\/(rest\/(?:api|agile)|wiki\/api)\/(?!\*\*)[^/]+(?=\/|$)/, "/$1/v")
    // Jira takes the number of an issue or a project as well, which does not say where it belongs.
    .replace(/\/(issue|project|request)\/\d+(?=\/|$)/g, "/$1/?");
  return [path.split("/")];
}

export const atlassianBans: BanRules = {
  bases: ["https://api.atlassian.com/ex/jira/", "https://api.atlassian.com/ex/confluence/"],
  actions: {},
  readAddress,
  carriesCalls: () => false,
};
