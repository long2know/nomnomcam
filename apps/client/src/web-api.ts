import Constants from "expo-constants";
import { getBrowserOrigin } from "./browser-origin";
import type { ApiProblemV1, CsrfToken } from "./generated/types.gen";
import { inferenceHeaders, notifyConnectionChange, type Connection, type CopilotSource, type InferenceSelection } from "./inference-selection";
import { notebookRequestId, photoReviewKind, type FailureSource, type PhotoProblemKind } from "./photo-review-problem";

export type ApiPath = `/api/v1/${string}`;
type SelectionOptions = { inference?: InferenceSelection; copilotSource?: never; copilotConnection?: never } |
  { method?: "GET"; inference?: never; copilotSource: CopilotSource; copilotConnection?: never } |
  { method: "POST"; inference?: never; copilotSource?: never; copilotConnection: Connection };
export type ApiOptions = { signal?: AbortSignal; validateResponse?: (value: unknown) => boolean } & SelectionOptions & (
  | { method?: "GET"; response?: "jpeg"; body?: never; multipart?: never; idempotencyKey?: never }
  | { method: "POST" | "PATCH" | "DELETE"; response?: never; body?: unknown; multipart?: never; idempotencyKey?: string }
  | { method: "POST" | "PUT"; response?: never; body?: never; multipart: FormData; idempotencyKey?: string }
);

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAt?: number, readonly photoKind?: PhotoProblemKind,
    readonly source: FailureSource = "browser", readonly requestId?: string) {
    super(code);
  }
}

const mount: unknown = Constants.expoConfig?.extra?.apiMount;
export const privateChangeChannel = typeof mount === "string" ? `nomnomcam:private-session:${mount}` : undefined;

export async function webApi<T>(path: ApiPath, options: ApiOptions = {}, csrf?: CsrfToken): Promise<T> {
  const origin = getBrowserOrigin();
  if (!origin || typeof mount !== "string") {
    throw new ApiError(0, "offline");
  }
  const url = new URL(`${mount}${path}`, origin);
  if (url.origin !== origin || !url.pathname.startsWith(`${mount}/api/v1/`)) {
    throw new ApiError(0, "invalid_api_path");
  }
  const { method = "GET", signal, body, multipart, idempotencyKey } = options;
  const headers = new Headers({ Accept: options.response === "jpeg" ? "image/jpeg, application/problem+json" : "application/json, application/problem+json" });
  try {
    for (const [key, value] of Object.entries(inferenceHeaders(path, method, options.inference, options.copilotSource ?? options.copilotConnection?.source) ?? {})) headers.set(key, value);
  } catch {
    throw new ApiError(400, "invalid_inference_selection");
  }
  if (method !== "GET") {
    if (!csrf) throw new ApiError(0, "bootstrap_required");
    headers.set("X-CSRF-Token", csrf);
  }
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);

  const timeout = AbortSignal.timeout(requestBudget(path, method, !!multipart, body));
  // Keep the composed signal live through body consumption; WebKit can collect a fetch-only signal.
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(url, {
      method, signal: requestSignal, headers,
      body: multipart ?? (body === undefined ? undefined : JSON.stringify(body)),
      mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
    });
    requestSignal.throwIfAborted();
    const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok) {
      const problem: Partial<ApiProblemV1> | null = type === "application/problem+json" || type === "application/json"
        ? await response.json().catch(() => null) : null;
      requestSignal.throwIfAborted();
      const code = typeof problem?.code === "string" && problem.code.length <= 64 && /^[a-z][a-z0-9_]*$/.test(problem.code) ? problem.code : undefined;
      const payer = options.inference?.provider === "github-copilot" ? options.inference.source : options.copilotConnection?.source;
      if (method !== "GET" && (payer === "personal" && response.status === 409 && code === "copilot_not_connected" ||
          payer === "notebook" && response.status === 403 && code === "copilot_notebook_unavailable"))
        notifyConnectionChange(payer);
      throw new ApiError(response.status, code ?? "request_failed", retryDeadline(response.headers.get("Retry-After")),
        photoReviewKind(response.status, code, problem?.type), code ? "api" : "http", notebookRequestId(problem?.requestId));
    }
    if (options.response === "jpeg") return await readKeptPhoto(response, requestSignal) as T;
    const invalid = () => new ApiError(response.status, "invalid_response", undefined, undefined, "response",
      notebookRequestId(response.headers.get("X-Request-ID")));
    if (response.status === 204 && !options.validateResponse) return undefined as T;
    if (type !== "application/json") throw invalid();
    const result = await response.json().catch(error => {
      // WebKit reports JSON parse failures as a DOMException named SyntaxError.
      if (error?.name === "SyntaxError") throw invalid();
      throw error;
    });
    requestSignal.throwIfAborted();
    if (options.validateResponse && !options.validateResponse(result)) throw invalid();
    return result;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) throw new ApiError(0, "request_timeout");
    if (error instanceof ApiError) throw error;
    if (error instanceof SyntaxError) throw new ApiError(0, "invalid_response");
    throw new ApiError(0, "offline");
  }
}

async function readKeptPhoto(response: Response, signal: AbortSignal) {
  const limit = 2 * 1024 * 1024;
  const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  const invalid = () => new ApiError(response.status, "invalid_response");
  if (response.status !== 200 || type !== "image/jpeg" || !response.body ||
      Number(response.headers.get("Content-Length")) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  const reader = response.body.getReader();
  const parts: BlobPart[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw invalid();
      parts.push(value);
    }
    if (!length) throw invalid();
    return new Blob(parts, { type });
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function requestBudget(path: string, method: string, multipart: boolean, body: unknown) {
  // Give the server time to return its bounded problem response, not an earlier browser timeout.
  if (method === "POST") {
    if (/^\/api\/v1\/drafts\/[a-zA-Z0-9-]+\/meal-chat$/.test(path))
      return body && typeof body === "object" && "mode" in body && body.mode === "initial" ? 125_000 : 50_000;
    if (path.endsWith("/api/v1/food-research/google")) return 25_000;
    if (path.endsWith("/api/v1/food-research/copilot/compare")) return 50_000;
    if (/\/api\/v1\/(?:drafts\/[^/]+\/(?:analyze|review-comparison)|inference\/(?:menu|recipe)-photo)$/.test(path)) return 125_000;
    if (/\/api\/v1\/(?:drafts\/[^/]+\/chat|inference\/(?:recipe-text|food-aliases))$/.test(path)) return 50_000;
  }
  if (multipart && (method === "PUT" || /\/(?:confirm|photo-matches)$/.test(path))) return 50_000;
  return 15_000;
}

function retryDeadline(header: string | null) {
  if (header === null) return undefined;
  const deadline = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(deadline) ? deadline : undefined;
}
