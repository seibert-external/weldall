import { endDelegationApi } from "@/server/delegations/machine-api";
import { withRequestLogging } from "@/server/observability/http";

export const POST = withRequestLogging(
  "/api/machine/v1/agent-delegations/[id]/end",
  endDelegationApi,
);
