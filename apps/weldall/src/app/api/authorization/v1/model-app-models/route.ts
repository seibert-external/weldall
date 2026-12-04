import { withRequestLogging } from "@/server/observability/http";
import { modelAppModels } from "@/server/oauth/model-app-models-api";

export const POST = withRequestLogging("/api/authorization/v1/model-app-models", modelAppModels);
