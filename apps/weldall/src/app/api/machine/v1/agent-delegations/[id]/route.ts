import { getDelegationApi } from "@/server/delegations/machine-api";
import { withRequestLogging } from "@/server/observability/http";

export const GET = withRequestLogging("/api/machine/v1/agent-delegations/[id]", getDelegationApi);
