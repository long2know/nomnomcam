import type { AnalyzeDiaryDraftPhotoResponse, DiaryDraftV1 } from "./generated/types.gen";

export type PhotoStage = "check-model" | "create-draft" | "analyze-photo";
export type FailureSource = "api" | "http" | "response" | "browser";
const hints = {
  "model-response": "The photo model returned an unexpected reply. Add the food by hand, or ask the notebook operator to check model compatibility.",
  "tool-activity": "The model response included tool activity or unverified tool details. Only a tool-free photo review can be accepted.",
  "no-final-text": "The model didn’t return a complete final text response. Nothing was added to the draft.",
  truncated: "The photo model stopped before finishing the photo review. Try a photo of just one plate, or add the food by hand.",
  "invalid-proposal": "The photo suggestions didn’t pass review. Nothing was added. Try a clear photo of one plate, or add the food by hand.",
} as const;
export type PhotoProblemKind = keyof typeof hints;
type Failure = { source: FailureSource; code: string; status: number; requestId?: string; photoKind?: PhotoProblemKind };

// Only notebook problem codes, never an arbitrary provider/proxy string or the URL of a private draft.
const supportCodes = new Set([
  "internal_error", "invalid_request", "invalid_diary", "invalid_revision", "draft_revision_conflict", "not_found",
  "diary_busy", "storage_unavailable", "authentication_required", "forbidden", "invalid_csrf", "invalid_origin",
  "rate_limited", "request_too_large", "invalid_image", "unsupported_image", "invalid_multipart", "unsupported_media_type",
  "ai_disabled", "ai_not_configured", "ai_misconfigured", "ai_cloud_disallowed", "ai_model_not_installed",
  "ai_model_digest_mismatch", "ai_model_not_local", "ai_vision_required", "ai_completion_required", "ai_unavailable",
  "ai_busy", "ai_quota", "ai_timeout", "ai_input_timeout", "ai_invalid_output", "local_model_changed",
  "copilot_disabled", "copilot_not_connected", "copilot_notebook_unavailable", "copilot_model_unavailable", "copilot_reasoning_effort_unsupported",
  "copilot_vision_required", "copilot_image_limit", "copilot_unavailable", "copilot_authentication_failed", "copilot_selection_conflict",
  "copilot_access_denied", "copilot_policy_unverified", "copilot_quota", "copilot_rate_limited",
  "azure_not_configured", "azure_misconfigured", "azure_deployment_changed", "azure_image_rejected", "azure_authentication_failed",
  "azure_access_denied", "azure_rate_limited", "azure_timeout", "azure_unavailable",
  "invalid_inference_selection", "invalid_proposal_token", "invalid_response", "request_failed", "request_timeout",
  "offline", "bootstrap_required",
]);

export function notebookRequestId(value: unknown) {
  // Kestrel's own connection ID and request counter, not a filename, arbitrary header or provider ID.
  return typeof value === "string" && value.length === 22 && /^[0-9A-V]{13}:[0-9A-F]{8}$/.test(value) ? value : undefined;
}

export function photoFailure(stage: PhotoStage, failure?: Failure) {
  const { source = "browser", code, status, requestId, photoKind } = failure ?? {};
  const http = source !== "browser" && status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599;
  const safeCode = code && supportCodes.has(code) ? code : source === "api" ? "unrecognized_problem" : undefined;
  const id = notebookRequestId(requestId);
  const subtype = stage === "analyze-photo" && code === "ai_invalid_output" && photoKind && Object.hasOwn(hints, photoKind) ? photoKind : undefined;
  const detail = "Support: " + [stage, source, http ? `HTTP ${status}` : undefined, safeCode, subtype, id && `request ${id}`].filter(Boolean).join(" · ");
  const action = stage === "create-draft" ? "Preparing the unlogged draft" : stage === "check-model" ? "Checking the model" : "Photo analysis";
  let text: string;
  if (source === "http" && status === 413 && stage === "analyze-photo")
    text = "The upload was rejected without a notebook problem response. A proxy may have a smaller photo limit. Keep the draft and check the photo route with the operator.";
  else if (source === "http" && status === 504 && stage === "analyze-photo")
    text = "The gateway stopped waiting for photo analysis without a notebook problem response. The model may or may not have finished. Nothing was retried or applied.";
  else if (source === "http" && (status === 502 || status === 504))
    text = `${action} received a gateway error without a notebook problem response. Ask the operator to check the proxy and notebook.`;
  else if (source === "http") text = `${action} failed without a notebook problem response. You can keep editing by hand.`;
  else if (source === "response") text = `${action} returned an unreadable or unexpected response. You can keep editing by hand.`;
  else if (source === "api") text = `${action} failed in the notebook. You can keep editing by hand.`;
  else text = `${action} couldn’t be completed in this browser. You can keep editing by hand.`;
  return { text, detail };
}

export function photoReviewKind(status: number, code: unknown, type: unknown): PhotoProblemKind | undefined {
  if (status !== 502 || code !== "ai_invalid_output") return;
  return (Object.keys(hints) as PhotoProblemKind[]).find(key => `urn:nomnomcam:problem:photo-review-${key}` === type);
}

export function photoReviewHint(kind: PhotoProblemKind) { return hints[kind]; }

export function isNewPhotoDraft(value: unknown) {
  const draft = value as Partial<DiaryDraftV1> | null;
  return typeof draft?.draftId === "string" && draft.draftId.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(draft.draftId) &&
    draft.revision === 1 && typeof draft.document?.title === "string" && typeof draft.document.eatenAtUtc === "string" &&
    typeof draft.document.entryTimeZone === "string" && Array.isArray(draft.document.items) && draft.document.items.length === 0;
}

export function isPhotoReview(value: unknown, originalItems: number) {
  const reply = value as Partial<AnalyzeDiaryDraftPhotoResponse> | null;
  if (reply?.schemaVersion !== "photo-proposal.v1" || !Number.isSafeInteger(reply.baseRevision)) return false;
  if (reply.decision === "clarification") return typeof reply.question?.message === "string" && !!reply.question.message.trim();
  return reply.decision === "proposal" && typeof reply.proposalToken === "string" && !!reply.proposalToken &&
    Array.isArray(reply.proposal?.groups) && !!reply.proposal.groups.length &&
    Array.isArray(reply.proposal.assumptions) && Array.isArray(reply.proposal.questions) && !!reply.preview?.totals &&
    Array.isArray(reply.document?.items) && reply.document.items.length > originalItems &&
    Array.isArray(reply.preview.items) && reply.preview.items.length === reply.document.items.length;
}
