import { WeldallAuthError } from "@weldall/sdk";
import type { z } from "zod";
import { SubjectScopeCheckError } from "../policy/resources";
import { loggedOauthErrorResponse } from "./error-response";

const MAX_BODY_BYTES = 16_000;

/** Reads a bounded JSON body from a machine request and validates it with `schema`. */
export async function readJsonBody<T extends z.ZodType>(
  request: Request,
  schema: T,
  invalidMessage: string,
): Promise<z.infer<T>> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new WeldallAuthError("invalid_request", "JSON content type required");
  }
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new WeldallAuthError("invalid_request", "request body is too large");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    throw new WeldallAuthError("invalid_request", "request body is too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new WeldallAuthError("invalid_request", "invalid JSON body");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WeldallAuthError("invalid_request", invalidMessage);
  return parsed.data;
}

/** Maps a `SubjectScopeCheckError` to 403, 404 or 503 (with `retry-after`); others pass through. */
export function subjectCheckErrorResponse(
  error: unknown,
  messages: { forbidden: string; unavailable: string },
): Response {
  if (!(error instanceof SubjectScopeCheckError)) return loggedOauthErrorResponse(error);
  if (error.code === "FORBIDDEN") {
    return loggedOauthErrorResponse(
      new WeldallAuthError("insufficient_scope", messages.forbidden, 403),
    );
  }
  if (error.code === "NOT_FOUND") {
    return loggedOauthErrorResponse(
      new WeldallAuthError("not_found", "subject was not found", 404),
    );
  }
  const response = loggedOauthErrorResponse(
    new WeldallAuthError("temporarily_unavailable", messages.unavailable, 503),
  );
  response.headers.set("retry-after", "30");
  return response;
}
