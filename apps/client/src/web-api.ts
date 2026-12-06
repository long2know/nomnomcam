import Constants from "expo-constants";
import { getBrowserOrigin } from "./browser-origin";
import type { ApiProblemV1, CsrfToken } from "./generated/types.gen";

export type ApiPath = `/api/v1/${string}`;
export type ApiOptions = { signal?: AbortSignal } & (
  | { method?: "GET"; body?: never; idempotencyKey?: never }
  | { method: "POST" | "PATCH" | "DELETE"; body?: unknown; idempotencyKey?: string }
);

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAt?: number) {
    super(code);
  }
}

const mount: unknown = Constants.expoConfig?.extra?.apiMount;

export async function webApi<T>(path: ApiPath, options: ApiOptions = {}, csrf?: CsrfToken): Promise<T> {
  const origin = getBrowserOrigin();
  if (!origin || typeof mount !== "string") {
    throw new ApiError(0, "offline");
  }
  const url = new URL(`${mount}${path}`, origin);
  if (url.origin !== origin || !url.pathname.startsWith(`${mount}/api/v1/`)) {
    throw new ApiError(0, "invalid_api_path");
  }
  const { method = "GET", signal, body, idempotencyKey } = options;
  const headers = new Headers({ Accept: "application/json, application/problem+json" });
  if (method !== "GET") {
    if (!csrf) throw new ApiError(0, "bootstrap_required");
    headers.set("X-CSRF-Token", csrf);
  }
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);

  let response: Response;
  try {
    const timeout = AbortSignal.timeout(15_000);
    response = await fetch(url, {
      method, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, "offline");
  }
  if (!response.ok) {
    const problem: Partial<ApiProblemV1> | null = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof problem?.code === "string" ? problem.code : "request_failed",
      retryDeadline(response.headers.get("Retry-After")));
  }
  if (response.status === 204) return undefined as T;
  if (!response.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new ApiError(response.status, "invalid_response");
  }
  return response.json();
}

function retryDeadline(header: string | null) {
  if (header === null) return undefined;
  const deadline = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(deadline) ? deadline : undefined;
}
