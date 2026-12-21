import { withRequestLogging } from "@/server/observability/http";
import { listGroupsApi } from "@/server/oauth/group-apis";

export const GET = withRequestLogging("/api/directory/v1/list-groups", listGroupsApi);
