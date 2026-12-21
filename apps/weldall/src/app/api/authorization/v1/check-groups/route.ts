import { withRequestLogging } from "@/server/observability/http";
import { checkGroupsApi } from "@/server/oauth/group-apis";

export const POST = withRequestLogging("/api/authorization/v1/check-groups", checkGroupsApi);
