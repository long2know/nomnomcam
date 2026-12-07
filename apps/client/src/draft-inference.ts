import { useEffect, useRef, useState } from "react";
import { DraftInputError } from "./draft-editor-state";
import type {
  AnalyzeDiaryDraftPhotoResponse, DiaryDraftV1, DraftChatInputV1, GetInferenceAvailabilityResponse,
  ProposeDiaryDraftEditResponse, UpdateDiaryDraftData, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import type { PhotoAttachment } from "./photo-picker";
import { useSession } from "./session";
import { ApiError } from "./web-api";

export type InferenceTool = "photo" | "chat";
type RequestKind = InferenceTool | "availability" | "apply";
type Reply = AnalyzeDiaryDraftPhotoResponse | ProposeDiaryDraftEditResponse;
export type DraftAnswer = { draftId: string; reply: Reply };
type ProposalShape = { [K in "proposal" | "preview" | "document" | "proposalToken"]: NonNullable<Reply[K]> };

export function isProposal<T extends Reply>(reply: T): reply is T & ProposalShape {
  return reply.decision === "proposal" && !!(reply.proposal && reply.preview && reply.document && reply.proposalToken);
}

export function useDraftInference() {
  const { privateRequest } = useSession();
  const active = useRef<{ kind: RequestKind; controller: AbortController } | null>(null);
  const [working, setWorking] = useState<RequestKind | null>(null);
  const [availability, setAvailability] = useState<GetInferenceAvailabilityResponse>();
  const [answer, setAnswer] = useState<DraftAnswer>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [needsReload, setNeedsReload] = useState(false);

  useEffect(() => () => active.current?.controller.abort(), []);

  const stop = () => {
    active.current?.controller.abort();
    active.current = null;
    setWorking(null);
  };
  const reset = () => {
    stop();
    setAnswer(undefined);
    setNotice(undefined);
  };
  const refreshDraft = () => {
    reset();
    setNeedsReload(false);
  };
  const dismiss = () => {
    reset();
    setNotice({ text: "Review dismissed. The draft is unchanged." });
  };
  const cancel = () => {
    reset();
    setNotice({ text: "Request canceled. No suggestions were applied." });
  };
  const invalidateDraft = () => {
    if (!answer && (!active.current || active.current.kind === "availability")) return;
    stop();
    setAnswer(undefined);
    setNotice({ text: "Draft changed. Request a fresh review when you’re ready." });
  };
  const run = async (kind: RequestKind, work: (signal: AbortSignal) => Promise<void>) => {
    if (active.current) return false;
    const controller = new AbortController();
    active.current = { kind, controller };
    const { signal } = controller;
    setWorking(kind);
    setNotice(undefined);
    try {
      await work(signal);
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      const needsFreshDraft = error instanceof ApiError && (
        error.code === "draft_revision_conflict" || kind !== "availability" && error.status === 404 ||
        kind === "apply" && (error.status === 0 || error.status >= 500));
      if (needsFreshDraft) setNeedsReload(true);
      setNotice({ text: needsFreshDraft
        ? "Reload the saved draft before trying again. Your manual fields are still here."
        : inferenceError(error, kind), error: true });
      return false;
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        setWorking(null);
      }
    }
  };
  const receive = (draft: DiaryDraftV1, reply: Reply, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (reply.baseRevision !== draft.revision) throw new ApiError(409, "draft_revision_conflict");
    if (!isProposal(reply) && !(reply.decision === "clarification" && reply.question)) {
      throw new ApiError(0, "ai_invalid_output");
    }
    setAnswer({ draftId: draft.draftId, reply });
    if (isProposal(reply)) setNotice({ text: "Review ready. Nothing has been applied." });
  };
  const readAvailability = async (signal: AbortSignal) => {
    const result = await privateRequest<GetInferenceAvailabilityResponse>("/api/v1/inference/availability", { signal });
    signal.throwIfAborted();
    setAvailability(result);
    return result;
  };
  const check = () => run("availability", async (signal) => {
    setAvailability(undefined);
    await readAvailability(signal);
  });
  const analyze = (photo: PhotoAttachment, prepare: (signal: AbortSignal) => Promise<DiaryDraftV1>) =>
    run("photo", async (signal) => {
      setAnswer(undefined);
      if (!(availability ?? await readAvailability(signal)).analyzePhoto.available) return;
      const draft = await prepare(signal);
      signal.throwIfAborted();
      const reply = await privateRequest<AnalyzeDiaryDraftPhotoResponse>(`/api/v1/drafts/${draft.draftId}/analyze`, {
        ...photo.upload(draft.revision), signal,
      });
      receive(draft, reply, signal);
    });
  const chat = (draft: DiaryDraftV1, request: Omit<DraftChatInputV1, "baseRevision">) => run("chat", async (signal) => {
    setAnswer(undefined);
    if (!(availability ?? await readAvailability(signal)).proposeEdit.available) return;
    const body: DraftChatInputV1 = { ...request, baseRevision: draft.revision };
    const reply = await privateRequest<ProposeDiaryDraftEditResponse>(`/api/v1/drafts/${draft.draftId}/chat`, {
      method: "POST", body, signal,
    });
    receive(draft, reply, signal);
  });
  const apply = (draft: DiaryDraftV1, accept: (draft: DiaryDraftV1) => void) => run("apply", async (signal) => {
    const reply = answer?.reply;
    if (!reply || !isProposal(reply) || draft.draftId !== answer?.draftId || draft.revision !== reply.baseRevision) {
      setAnswer(undefined);
      throw new ApiError(409, "draft_revision_conflict");
    }
    const body: UpdateDiaryDraftData["body"] = {
      expectedRevision: reply.baseRevision, document: reply.document, proposalToken: reply.proposalToken,
    };
    try {
      const updated = await privateRequest<UpdateDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, {
        method: "PATCH", body, signal,
      });
      signal.throwIfAborted();
      accept(updated);
      setNotice({ text: "Applied to the draft. Nothing has been logged." });
    } finally {
      if (!signal.aborted) setAnswer(undefined);
    }
  });

  return { working, availability, answer, notice, needsReload, reset, dismiss, cancel, refreshDraft, invalidateDraft, check, analyze, chat, apply };
}

export type DraftInference = ReturnType<typeof useDraftInference>;

const guidance: Readonly<Record<string, string>> = {
  ai_disabled: "Ollama isn’t enabled in Compose for this notebook. Ask the notebook operator to enable the local profile.",
  ai_not_configured: "The local Ollama profile isn’t set up for this tool. Check with the notebook operator.",
  ai_misconfigured: "This suggestion tool isn’t ready. Check with the notebook operator.",
  ai_cloud_disallowed: "No local model is configured for this tool. No cloud fallback is used.",
  ai_model_not_installed: "The local model isn’t installed.",
  ai_model_digest_mismatch: "The installed model hasn’t been approved for this tool.",
  ai_model_not_local: "A local model is required. No cloud fallback is used.",
  ai_vision_required: "The configured model can’t look at photos.",
  ai_completion_required: "The configured model can’t make suggestions for this tool.",
  ai_unavailable: "The local model isn’t reachable. Ask the notebook operator to check Ollama, then try again.",
  ai_busy: "The local model is busy. Wait a moment and try again.",
  ai_quota: "You’ve reached the suggestion limit. Wait a minute and try again.",
  ai_timeout: "The local model took too long to answer.",
  ai_input_timeout: "Sending this request took too long.",
  ai_invalid_output: "The model didn’t return a usable review.",
  unsupported_image: "This image couldn’t be read. Use a still JPEG, PNG or WebP; export HEIC as JPEG.",
  invalid_image: "This photo is damaged or animated. Choose an intact, still image.",
  request_too_large: "The upload is too large. Try a still image up to 10 MB and 24 megapixels.",
  invalid_proposal_token: "This review expired or can’t be applied. Request a fresh review, or edit by hand.",
  offline: "Can’t connect. Check your connection and keep editing by hand.",
  request_timeout: "The server didn’t answer in time. Keep editing by hand or try again.",
};

export function inferenceGuidance(code: string) {
  return guidance[code] ?? "This suggestion couldn’t be completed. You can keep editing by hand.";
}

function inferenceError(error: unknown, kind: RequestKind) {
  if (error instanceof ApiError) {
    if (kind === "photo" && error.photoHint) return error.photoHint;
    if (kind === "chat" && error.status === 413) return "The note is too long. Send a shorter edit.";
    return inferenceGuidance(error.code);
  }
  if (error instanceof DraftInputError) return error.message;
  return "This suggestion couldn’t be completed. You can keep editing by hand.";
}
