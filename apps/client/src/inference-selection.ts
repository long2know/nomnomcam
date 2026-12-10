import type { AnalyzeDiaryDraftPhotoData, ChatProvenanceV1, CopilotModelCatalogV1, CopilotReasoningEffortV1,
  CopilotSourceV1, CopilotStatusV1, GetCopilotModelsData, GetInferenceAvailabilityData, NotebookCopilotV1, ProposeMealChatData } from "./generated/types.gen";

const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = CopilotReasoningEffortV1;
export const validEffort = (value: unknown): value is ReasoningEffort => efforts.some((e) => e === value);
export const validModelId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(value);
export type CopilotSource = CopilotSourceV1;
export type Connection = { source: "personal" } | { source: "notebook"; billing: NonNullable<NotebookCopilotV1["billing"]> };
export type HostedSelection = (Connection & { provider: "github-copilot"; model: string; reasoningEffort?: ReasoningEffort }) |
  { provider: "azure-openai"; model: string };
export type InferenceSelection = { provider: "ollama"; model?: string } | HostedSelection;
export type PhotoModelBasis = { selection: InferenceSelection; owner?: AbortSignal; accountId?: string };
export const consentLifetime = 15 * 60 * 1000;
export const localModel: InferenceSelection = { provider: "ollama" };
export const validLocalTag = (tag: unknown): tag is string => typeof tag === "string" && tag.length <= 120 &&
  /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?:[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tag);

export const sourceNames = { personal: "My Copilot", notebook: "Notebook Copilot", "azure-openai": "Azure OpenAI" } as const;
export const notebookUnavailable = "Notebook Copilot isn’t available to this account. Ask the notebook operator about access, or explicitly choose another source.";
export const personalSetup = "For My Copilot in stock Compose, the operator sets NOMNOMCAM_COPILOT_ENABLED=true and NOMNOMCAM_COPILOT_CLIENT_ID to the GitHub App’s public Client ID (not the App ID), then recreates the app container.";

export function connectionFor(status: CopilotStatusV1, source: CopilotSource): Connection | undefined {
  if (source === "personal") return status.status === "connected" ? { source } : undefined;
  const notebook = status.notebook;
  if (notebook?.available === true && (notebook.billing === "organization" || notebook.billing === "operator_personal"))
    return { source, billing: notebook.billing };
}

export function connectionHelp(status: CopilotStatusV1, source: CopilotSource) {
  if (source === "notebook") return notebookUnavailable;
  if (status.reason === "configuration_missing" || status.status === "disabled") return `My Copilot isn’t enabled or configured. ${personalSetup}`;
  if (status.reason === "sso_required") return "GitHub requires organization sign-in. Complete SSO and reconnect My Copilot in Account.";
  if (status.status === "pending") return "Finish connecting your own GitHub account in Account, then check models again.";
  return "Open Account to connect or reconnect your own GitHub account for My Copilot, then check models again.";
}

export function connectionLabel(connection: Connection) {
  return `${sourceNames[connection.source]} · ${connection.source === "personal" ? "your plan" :
    connection.billing === "organization" ? "organization plan" : "notebook owner’s individual plan"}`;
}

export function sameConnection(a: Connection, b?: Connection) {
  return a.source === b?.source && (a.source === "personal" || b?.source === "notebook" && a.billing === b.billing);
}

export function checkedModels(catalog: CopilotModelCatalogV1, source: CopilotSource) {
  if ((catalog?.source === undefined ? "personal" : catalog.source) !== source ||
      !Array.isArray(catalog?.models) || catalog.models.length > 100 || !catalog.models.every(m =>
        m && validModelId(m.id) && typeof m.name === "string" && m.name.trim() && m.name.length <= 120 &&
        typeof m.supportsCompletion === "boolean" && typeof m.supportsVision === "boolean" &&
        Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length <= efforts.length &&
        m.reasoningEfforts.every(validEffort) && new Set(m.reasoningEfforts).size === m.reasoningEfforts.length) ||
      new Set(catalog.models.map(m => m.id)).size !== catalog.models.length) throw new Error("invalid_catalog");
  return catalog.models;
}

export function selectionLabel(selection: InferenceSelection) {
  return selection.provider === "ollama" ? "Local · Ollama" :
    selection.provider === "azure-openai" ? `Azure OpenAI · notebook operator’s deployment · ${selection.model}` :
    `${connectionLabel(selection)} · ${selection.model}${selection.reasoningEffort ? ` · ${selection.reasoningEffort} reasoning` : ""}`;
}

export function matchesProvenance(selection: InferenceSelection, hosted?: ChatProvenanceV1) {
  if (hosted === undefined) return true;
  if (!hosted || selection.model !== hosted.model) return false;
  return hosted.source === "azure-openai" ? selection.provider === "azure-openai" && Object.keys(hosted).every(key => key === "source" || key === "model") :
    selection.provider === "github-copilot" && hosted.source === selection.source && hosted.reasoningEffort === selection.reasoningEffort;
}

// A selected connection is permission for one request, not evidence that a generation happened.
export function replyLabel(selection: InferenceSelection, reply: { hosted?: ChatProvenanceV1; decision?: string }) {
  if (!reply.hosted && reply.decision === "answer") return "Notebook answer · No hosted generation reported";
  return !reply.hosted && selection.provider !== "ollama" ? `No hosted generation reported · Requested: ${selectionLabel(selection)}` : selectionLabel(selection);
}

export function sameModel(a: InferenceSelection, b: InferenceSelection) {
  return a.provider === b.provider && (a.provider === "ollama" || a.model === b.model);
}

export type ComparisonAttempt = { count: 1 | 2; selection: InferenceSelection; retryAt?: number };

export function retryMatches(attempt: ComparisonAttempt, current?: InferenceSelection): attempt is ComparisonAttempt & { count: 1; retryAt: number } {
  const prior = attempt.selection;
  return attempt.count === 1 && attempt.retryAt !== undefined && !!current && sameModel(prior, current) &&
    (prior.provider === "ollama" || prior.provider === "azure-openai" || prior.provider === "github-copilot" && current.provider === "github-copilot" && sameConnection(prior, current) &&
      current.reasoningEffort === prior.reasoningEffort);
}

export function comparisonRetryAt(failure: { status: number; code: string; retryAt?: number } | "canceled", now = Date.now()) {
  if (failure === "canceled") return now + 2_000;
  const { status, code, retryAt } = failure;
  const quota = status === 429 || code === "ai_quota";
  if (!quota && !["offline", "request_timeout", "ai_busy", "ai_unavailable", "ai_timeout", "ai_input_timeout", "copilot_unavailable", "azure_unavailable", "azure_timeout"].includes(code) &&
      !(code === "request_failed" && [408, 500, 502, 503, 504].includes(status))) return;
  return Math.max(now, retryAt ?? now + (quota ? 60_000 : 2_000));
}

export function inferenceHeaders(path: string, method: string, selection?: InferenceSelection, source?: CopilotSource) {
  if (source !== undefined) {
    const allowed = method === "GET" && ["/api/v1/account/copilot/models", "/api/v1/food-research/copilot"].includes(path) ||
      method === "POST" && ["/api/v1/food-research/copilot/references", "/api/v1/food-research/copilot/compare"].includes(path);
    if (selection || !allowed || source !== "personal" && source !== "notebook") throw new Error("invalid_inference_selection");
    return { "X-NomNomCam-Copilot-Source": source } satisfies NonNullable<GetCopilotModelsData["headers"]>;
  }
  if (!selection) return;
  if (selection.provider === "azure-openai") {
    if (method !== "POST" || !/^\/api\/v1\/drafts\/[a-zA-Z0-9-]+\/(?:analyze|review-comparison|meal-chat|chat)$/.test(path) ||
        !validModelId(selection.model) || Object.keys(selection).some(key => key !== "model" && key !== "provider"))
      throw new Error("invalid_inference_selection");
    return { "X-NomNomCam-Inference-Provider": selection.provider, "X-NomNomCam-Inference-Model": selection.model } satisfies
      Pick<ProposeMealChatData["headers"], "X-NomNomCam-Inference-Provider" | "X-NomNomCam-Inference-Model">;
  }
  if (selection.provider === "ollama") {
    if (selection.model === undefined) return;
    if (!validLocalTag(selection.model) || method !== "POST" || !/^\/api\/v1\/drafts\/[a-zA-Z0-9-]+\/(?:analyze|review-comparison|meal-chat|chat)$/.test(path))
      throw new Error("invalid_inference_selection");
    return { "X-NomNomCam-Expected-Local-Model": selection.model } satisfies Pick<AnalyzeDiaryDraftPhotoData["headers"], "X-NomNomCam-Expected-Local-Model">;
  }
  const allowed = method === "GET" && path === "/api/v1/inference/availability" || method === "POST" && (
    /^\/api\/v1\/drafts\/[a-zA-Z0-9-]+\/(?:analyze|chat|meal-chat|review-comparison)$/.test(path) ||
    ["/api/v1/inference/menu-photo", "/api/v1/inference/recipe-photo", "/api/v1/inference/recipe-text",
      "/api/v1/inference/food-aliases"].includes(path));
  if (!allowed || selection.provider !== "github-copilot" || selection.source !== "personal" && selection.source !== "notebook" || !validModelId(selection.model) ||
      selection.reasoningEffort !== undefined && !validEffort(selection.reasoningEffort)) {
    throw new Error("invalid_inference_selection");
  }
  const headers: NonNullable<GetInferenceAvailabilityData["headers"]> = {
    "X-NomNomCam-Inference-Provider": selection.provider,
    "X-NomNomCam-Inference-Model": selection.model,
    "X-NomNomCam-Copilot-Source": selection.source,
  };
  if (selection.reasoningEffort) headers["X-NomNomCam-Reasoning-Effort"] = selection.reasoningEffort;
  return headers;
}

export const connectionEvent = "nomnomcam:copilot-connection-changed";

export function notifyConnectionChange(source?: CopilotSource) {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function")
    window.dispatchEvent(typeof CustomEvent === "function" ? new CustomEvent(connectionEvent, { detail: source }) : new Event(connectionEvent));
}

export function copilotGuidance(code: string, source?: CopilotSource) {
  switch (code) {
    case "copilot_notebook_unavailable": return notebookUnavailable;
    case "copilot_not_connected": return source === "notebook" ? notebookUnavailable : "My Copilot isn’t connected. Open Account to connect your own GitHub account, then check models again.";
    case "copilot_disabled": return source === "notebook" ? notebookUnavailable : `My Copilot isn’t enabled. ${personalSetup}`;
    case "copilot_model_unavailable": return "This model isn’t available to this account. Check GitHub models again.";
    case "copilot_selection_conflict": return "GitHub Copilot didn’t confirm the exact model and reasoning effort you chose. No suggestion was accepted.";
    case "copilot_vision_required": return "This model doesn’t support this image. Choose a model with vision.";
    case "copilot_reasoning_effort_unsupported": return "This model doesn’t support that reasoning effort. Check GitHub models again.";
    case "copilot_image_limit": return "This photo exceeds the selected model’s image limits. Choose a smaller image for a new review.";
    case "ai_unavailable":
    case "copilot_unavailable": return "GitHub Copilot is unavailable. Nothing was retried with another model.";
    case "copilot_policy_unverified": return "The notebook couldn’t verify that GitHub Copilot policy permits tool-free inference. No photo or prompt was sent.";
    case "copilot_authentication_failed": return source === "notebook"
      ? "GitHub Copilot couldn’t authenticate the notebook credential. Ask the notebook operator to check it. My Copilot was not used."
      : "GitHub Copilot couldn’t authenticate this request. Check My Copilot in Account.";
    case "copilot_access_denied": return "GitHub Copilot denied this request. A listed model doesn’t guarantee generation access; check the account’s access and policy.";
    case "copilot_quota": return source === "notebook"
      ? "GitHub Copilot reported a usage or credit limit for the notebook plan. Ask the operator to check its usage."
      : "GitHub Copilot reported a usage or credit limit. Check Copilot usage before sending another request.";
    case "copilot_rate_limited": return "GitHub Copilot is limiting requests. Nothing was retried.";
    case "invalid_inference_selection": return "This model selection isn’t valid. Check GitHub models again.";
    case "ai_quota": return "The request limit was reached. Nothing was retried or applied.";
    case "ai_busy": return "This model is busy. Nothing was retried or applied.";
    case "ai_timeout": return "The selected model timed out. Nothing was retried or applied.";
    default: return undefined;
  }
}
