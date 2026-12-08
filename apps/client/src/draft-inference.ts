import { useCallback, useEffect, useRef, useState } from "react";
import type { MealSnapshot } from "./draft-chat";
import { DraftInputError } from "./draft-editor-state";
import type {
  AnalyzeDiaryDraftPhotoResponse, DiaryDocumentV1, DiaryDraftV1, DraftChatInputV1, GetInferenceAvailabilityResponse,
  InferenceQuestionV1, ProposeDiaryDraftEditResponse, UpdateDiaryDraftData, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import type { PhotoAttachment } from "./photo-picker";
import { useSession } from "./session";
import { ApiError } from "./web-api";

export type InferenceTool = "photo" | "chat";
type RequestKind = InferenceTool | "availability" | "apply";
type Reply = AnalyzeDiaryDraftPhotoResponse | ProposeDiaryDraftEditResponse;
export type DraftAnswer<T extends Reply = Reply> = { draftId: string; reply: T };
export type ChatAnswer = DraftAnswer<ProposeDiaryDraftEditResponse> & {
  validUntil: number;
  before: DiaryDocumentV1;
  basis: InferenceTool | "saved";
};
export type PhotoAnswer = DraftAnswer<AnalyzeDiaryDraftPhotoResponse> & {
  baseItemCount: number;
  validUntil?: number;
  state: "pending" | "applied" | "dismissed" | "superseded" | "stale";
};
type ChatBasis = ChatAnswer | PhotoAnswer;
type Notice = { tool: InferenceTool; text: string; error?: boolean };
type ChatMessage = { id: number } & (
  | { speaker: "you"; text: string }
  | { speaker: "assistant"; text?: string; question?: InferenceQuestionV1; snapshot?: MealSnapshot; breakdown?: boolean }
);
type ChatEntry = Omit<Extract<ChatMessage, { speaker: "you" }>, "id"> | Omit<Extract<ChatMessage, { speaker: "assistant" }>, "id">;
const recentMessageLimit = 12;
// The proof's clock is opaque. Start the server's 15-minute window before the request, never on receipt.
const proofLifetime = 15 * 60 * 1000;
type ProposalShape = { [K in "proposal" | "preview" | "document" | "proposalToken"]: NonNullable<Reply[K]> };
type ChatInput = DraftChatInputV1 & { sourceProposal?: Pick<ProposalShape, "document" | "proposalToken"> };
export type ChatRequest = Pick<DraftChatInputV1, "message" | "context">;

export function isProposal<T extends Reply>(reply: T): reply is T & ProposalShape {
  return reply.decision === "proposal" && !!(reply.proposal && reply.preview && reply.document && reply.proposalToken);
}

function answerForDraft<T extends DraftAnswer>(answer: T | undefined, draft: DiaryDraftV1 | undefined) {
  return draft && answer && answer.draftId === draft.draftId && answer.reply.baseRevision === draft.revision ? answer : undefined;
}

function activeProposal<T extends ChatBasis>(answer: T | undefined, draft: DiaryDraftV1 | undefined) {
  return answer?.validUntil && answer.validUntil > Date.now() ? answerForDraft(answer, draft) : undefined;
}

export function answersForDraft(inference: {
  photoAnswer?: PhotoAnswer; chatAnswer?: ChatAnswer; chatQuestion?: DraftAnswer<ProposeDiaryDraftEditResponse>;
}, draft: DiaryDraftV1 | undefined) {
  return {
    photo: inference.photoAnswer?.state === "pending" ? activeProposal(inference.photoAnswer, draft) : undefined,
    chat: activeProposal(inference.chatAnswer, draft),
    question: answerForDraft(inference.chatQuestion, draft)?.reply.question ?? null,
  };
}

export function useDraftInference() {
  const { privateRequest } = useSession();
  const active = useRef<{ kind: RequestKind; tool: InferenceTool; controller: AbortController } | null>(null);
  const attachment = useRef<PhotoAttachment | null>(null);
  const messageId = useRef(0);
  const [working, setWorking] = useState<RequestKind | null>(null);
  const [availability, setAvailability] = useState<GetInferenceAvailabilityResponse>();
  const [photo, setPhoto] = useState<PhotoAttachment | null>(null);
  const [photoAnswer, setPhotoAnswer] = useState<PhotoAnswer>();
  const [chatAnswer, setChatAnswer] = useState<ChatAnswer>();
  const [chatQuestion, setChatQuestion] = useState<DraftAnswer<ProposeDiaryDraftEditResponse>>();
  const [conversation, setConversation] = useState<ChatMessage[]>([]);
  const [notice, setNotice] = useState<Notice>();
  const [needsReload, setNeedsReload] = useState(false);

  const dispose = useCallback(() => {
    active.current?.controller.abort();
    active.current = null;
    attachment.current?.release();
    attachment.current = null;
  }, []);
  const resetWorkspace = useCallback(() => {
    dispose();
    setWorking(null);
    setPhoto(null);
    setPhotoAnswer(undefined);
    setChatAnswer(undefined);
    setChatQuestion(undefined);
    setConversation([]);
    setNotice(undefined);
  }, [dispose]);
  useEffect(() => dispose, [dispose]);
  useEffect(() => {
    if (photoAnswer?.state !== "pending" || !photoAnswer.validUntil) return;
    const timer = setTimeout(() => {
      setPhotoAnswer((current) => current === photoAnswer ? { ...current, state: "stale" } : current);
      if (!chatAnswer) setChatQuestion(undefined);
    }, Math.max(0, photoAnswer.validUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [photoAnswer, chatAnswer]);
  useEffect(() => {
    if (!chatAnswer) return;
    const timer = setTimeout(() => {
      setChatAnswer((current) => current === chatAnswer ? undefined : current);
      setChatQuestion(undefined);
    }, Math.max(0, chatAnswer.validUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [chatAnswer]);

  const stop = () => {
    active.current?.controller.abort();
    active.current = null;
    setWorking(null);
  };
  const replacePhoto = (next: PhotoAttachment | null) => {
    if (active.current?.tool === "photo") stop();
    attachment.current?.release();
    attachment.current = next;
    setPhoto(next);
    setPhotoAnswer(undefined);
    if (photoAnswer?.state === "pending" && photoAnswer.validUntil) setChatQuestion(undefined);
    setConversation((recent) => recent.filter((entry) => entry.speaker === "you" ||
      entry.snapshot?.source !== "photo" && entry.snapshot?.source !== "original-photo"));
    setNotice((current) => current?.tool === "photo" ? undefined : current);
  };
  const clearChatQuestion = () => {
    setChatQuestion(undefined);
    setNotice((current) => current?.tool === "chat" ? undefined : current);
  };
  const settlePhoto = (state: Exclude<PhotoAnswer["state"], "pending">) =>
    setPhotoAnswer((current) => current?.state === "pending" ? { ...current, state } : current);
  const invalidateAnswers = () => {
    settlePhoto("stale");
    setChatAnswer(undefined);
    setChatQuestion(undefined);
  };
  const refreshDraft = () => {
    stop();
    invalidateAnswers();
    setNotice(undefined);
    setNeedsReload(false);
  };
  const dismiss = (tool: InferenceTool) => {
    if (tool === "photo") settlePhoto("dismissed");
    else setChatAnswer(undefined);
    setChatQuestion(undefined);
    setNotice({ tool, text: "Review dismissed. The draft is unchanged." });
  };
  const cancel = () => {
    const tool = active.current?.tool;
    if (!tool) return;
    stop();
    setNotice({ tool, text: "Request canceled. No suggestions were applied." });
  };
  const invalidateDraft = () => {
    const tool = active.current && active.current.kind !== "availability" ? active.current.tool :
      chatAnswer || chatQuestion ? "chat" : photoAnswer?.state === "pending" ? "photo" : null;
    if (!tool) return;
    stop();
    invalidateAnswers();
    setNotice({ tool, text: "Draft changed. Request a fresh review when you’re ready." });
  };
  const addChatMessages = (...entries: ChatEntry[]) => {
    const messages = entries.map((entry) => ({ id: ++messageId.current, ...entry }));
    setConversation((recent) => [...recent, ...messages].slice(-recentMessageLimit));
  };
  const answerMeal = (text: string, snapshot: MealSnapshot) => {
    if (active.current) return false;
    addChatMessages({ speaker: "you", text }, { speaker: "assistant", snapshot, breakdown: true });
    return true;
  };
  const run = async (kind: RequestKind, tool: InferenceTool, work: (signal: AbortSignal) => Promise<void>) => {
    if (active.current) return false;
    const controller = new AbortController();
    active.current = { kind, tool, controller };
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
      if (needsFreshDraft) {
        invalidateAnswers();
        setNeedsReload(true);
      }
      setNotice({ tool, text: needsFreshDraft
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
  const validateReply = (draft: DiaryDraftV1, reply: Reply, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (reply.baseRevision !== draft.revision) throw new ApiError(409, "draft_revision_conflict");
    if (!isProposal(reply) && !(reply.decision === "clarification" && reply.question)) {
      throw new ApiError(0, "ai_invalid_output");
    }
  };
  const readAvailability = async (signal: AbortSignal) => {
    const result = await privateRequest<GetInferenceAvailabilityResponse>("/api/v1/inference/availability", { signal });
    signal.throwIfAborted();
    setAvailability(result);
    return result;
  };
  const check = (tool: InferenceTool) => run("availability", tool, async (signal) => {
    setAvailability(undefined);
    await readAvailability(signal);
  });
  const analyze = (prepare: (signal: AbortSignal) => Promise<DiaryDraftV1>) => {
    const selected = attachment.current;
    if (!selected) return;
    return run("photo", "photo", async (signal) => {
      if (!(availability ?? await readAvailability(signal)).analyzePhoto.available) return;
      const draft = await prepare(signal);
      signal.throwIfAborted();
      const validUntil = Date.now() + proofLifetime;
      const reply = await privateRequest<AnalyzeDiaryDraftPhotoResponse>(`/api/v1/drafts/${draft.draftId}/analyze`, {
        ...selected.upload(draft.revision), signal,
      });
      validateReply(draft, reply, signal);
      const proposal = isProposal(reply);
      setPhotoAnswer({ draftId: draft.draftId, reply, baseItemCount: draft.document.items.length,
        validUntil: proposal ? validUntil : undefined, state: "pending" });
      setChatQuestion(undefined);
      if (proposal) setNotice({ tool: "photo", text: "Review ready. Nothing has been applied." });
    });
  };
  const invalidateBasis = (source: ChatBasis) => {
    if ("state" in source) {
      setPhotoAnswer((current) => current === source ? { ...current, state: "stale" } : current);
    } else {
      setChatAnswer((current) => current === source ? undefined : current);
    }
    setChatQuestion(undefined);
  };
  const chat = (draft: DiaryDraftV1, request: ChatRequest, display: string, source?: ChatBasis) => run("chat", "chat", async (signal) => {
    addChatMessages({ speaker: "you", text: display });
    const readiness = (availability ?? await readAvailability(signal)).proposeEdit;
    if (!readiness.available) throw new ApiError(503, readiness.code);
    const sourceReply = source?.reply;
    if (source && (!activeProposal(source, draft) || !sourceReply || !isProposal(sourceReply) ||
        "state" in source && source.state !== "pending")) {
      invalidateBasis(source);
      throw new ApiError(422, "invalid_proposal_token");
    }
    const body: ChatInput = { baseRevision: draft.revision, message: request.message,
      ...(request.context ? { context: request.context } : {}),
      ...(sourceReply && isProposal(sourceReply) ? {
        sourceProposal: { document: sourceReply.document, proposalToken: sourceReply.proposalToken },
      } : {}),
    };
    const validUntil = Date.now() + proofLifetime;
    try {
      const reply = await privateRequest<ProposeDiaryDraftEditResponse>(`/api/v1/drafts/${draft.draftId}/chat`, {
        method: "POST", body, signal,
      });
      validateReply(draft, reply, signal);
      if (isProposal(reply)) {
        const basis = source ? "state" in source ? "photo" : "chat" : "saved";
        setChatAnswer({ draftId: draft.draftId, reply, validUntil, before: sourceReply?.preview ?? draft.document, basis });
        setChatQuestion(undefined);
        if (basis === "photo") settlePhoto("superseded");
        addChatMessages({ speaker: "assistant", text: "Proposed one change for review.", snapshot: {
          source: "chat", title: "Proposed total", description: "Not applied.", document: reply.preview,
        } });
      } else if (reply.question) {
        if (!source || activeProposal(source, draft)) setChatQuestion({ draftId: draft.draftId, reply });
        addChatMessages({ speaker: "assistant", text: reply.question.message, question: reply.question });
      }
    } catch (error) {
      if (!signal.aborted && source && error instanceof ApiError && error.code === "invalid_proposal_token") {
        invalidateBasis(source);
      }
      throw error;
    }
  });
  const apply = (tool: InferenceTool, draft: DiaryDraftV1, accept: (draft: DiaryDraftV1) => void) => {
    const answers = answersForDraft({ photoAnswer, chatAnswer }, draft);
    const reply = answers[tool]?.reply;
    if (needsReload || !reply || !isProposal(reply)) return;
    return run("apply", tool, async (signal) => {
      const body: UpdateDiaryDraftData["body"] = {
        expectedRevision: reply.baseRevision, document: reply.document, proposalToken: reply.proposalToken,
      };
      try {
        const updated = await privateRequest<UpdateDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, {
          method: "PATCH", body, signal,
        });
        signal.throwIfAborted();
        settlePhoto(tool === "photo" ? "applied" : "stale");
        setChatAnswer(undefined);
        setChatQuestion(undefined);
        accept(updated);
        addChatMessages({ speaker: "assistant", text: "Applied to the draft. Nothing has been logged." });
      } catch (error) {
        if (!signal.aborted) {
          if (tool === "photo") settlePhoto("stale");
          else setChatAnswer(undefined);
          setChatQuestion(undefined);
        }
        throw error;
      }
    });
  };

  return {
    working, availability, photo, photoAnswer, chatAnswer, chatQuestion, conversation, notice, needsReload,
    replacePhoto, clearChatQuestion, resetWorkspace, dismiss, cancel, refreshDraft, invalidateDraft, check, analyze, answerMeal, chat, apply,
  };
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
