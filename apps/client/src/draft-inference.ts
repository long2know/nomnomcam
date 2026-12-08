import { useCallback, useEffect, useRef, useState } from "react";
import type { MealSnapshot } from "./draft-chat";
import { DraftInputError } from "./draft-editor-state";
import type {
  AnalyzeDiaryDraftPhotoResponse, DiaryDocumentV1, DiaryDraftV1, DraftChatInputV1, DraftNutritionReviewInputV1, DraftNutritionReviewV1, GetInferenceAvailabilityResponse,
  InferenceQuestionV1, PhotoComparisonSourceV1, ProposeDiaryDraftEditResponse, ReviewDraftComparisonResponse, UpdateDiaryDraftData, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import type { PhotoAttachment } from "./photo-picker";
import { comparisonRetryAt, copilotGuidance, localModel, retryMatches, sameModel, type ComparisonAttempt, type InferenceSelection } from "./inference-selection";
import { useModelSettings } from "./model-settings";
import { formatPortion } from "./nutrition";
import { useSession } from "./session";
import { ApiError } from "./web-api";

export type InferenceTool = "photo" | "chat";
type RequestKind = InferenceTool | "second" | "reviewer" | "nutrition" | "availability" | "apply";
type Reply = AnalyzeDiaryDraftPhotoResponse | ProposeDiaryDraftEditResponse;
export type DraftAnswer<T extends Reply = Reply> = { draftId: string; reply: T; selection: InferenceSelection };
type ChatContext = {
  draftId: string;
  validUntil: number;
  before: DiaryDocumentV1;
  basis: InferenceTool | "saved";
  fromPhoto: boolean;
  fromHosted: boolean;
};
export type EditAnswer = ChatContext & DraftAnswer<ProposeDiaryDraftEditResponse> & { kind: "edit" };
export type NutritionAnswer = ChatContext & { kind: "nutrition"; selection?: undefined; reply: DraftNutritionReviewV1 };
export type ChatAnswer = EditAnswer | NutritionAnswer;
export function nutritionChanges(answer: NutritionAnswer) {
  const before = new Map(answer.before.items.map((row) => [row.id, row]));
  return answer.reply.preview.items.filter((row) => {
    const old = before.get(row.id);
    return old?.food?.foodId !== row.food?.foodId || old?.food?.version !== row.food?.version ||
      old?.portion.unit !== row.portion.unit || old?.portion.quantity !== row.portion.quantity;
  });
}
export type NutritionDetails = Pick<DraftNutritionReviewV1, "knownSubtotal" | "resolutions" | "unresolvedCount">;
export type NutritionChoice = NonNullable<DraftNutritionReviewInputV1["choices"]>[number];
export type PhotoAnswer = DraftAnswer<AnalyzeDiaryDraftPhotoResponse> & {
  baseItemCount: number;
  validUntil?: number;
  state: "pending" | "applied" | "dismissed" | "superseded" | "stale";
};
type ChatBasis = ChatAnswer | PhotoAnswer;
type ComparisonSlot = "second" | "reviewer";
type PhotoReviews = {
  candidates: PhotoAnswer[]; selected: number; attempts: Partial<Record<ComparisonSlot, ComparisonAttempt>>;
  advisory?: { selection: InferenceSelection; result: ReviewDraftComparisonResponse };
};
const emptyReviews: PhotoReviews = { candidates: [], selected: 0, attempts: {} };
type Notice = { tool: InferenceTool | "all"; text: string; error?: boolean };
export type ChatMessage = { id: number; time: number } & (
  | { speaker: "you"; text: string }
  | { speaker: "assistant"; text?: string; selection?: InferenceSelection; question?: InferenceQuestionV1; snapshot?: MealSnapshot; breakdown?: boolean; proposed?: boolean; nutrition?: NutritionDetails }
);
type ChatEntry = Omit<Extract<ChatMessage, { speaker: "you" }>, "id" | "time"> | Omit<Extract<ChatMessage, { speaker: "assistant" }>, "id" | "time">;
const recentMessageLimit = 12;
// The proof's clock is opaque. Start the server's 15-minute window before the request, never on receipt.
const proofLifetime = 15 * 60 * 1000;
type ProposalShape = { [K in "proposal" | "preview" | "document" | "proposalToken"]: NonNullable<Reply[K]> };
type ChatInput = DraftChatInputV1 & { sourceProposal?: Pick<ProposalShape, "document" | "proposalToken"> };
export type ChatRequest = Pick<DraftChatInputV1, "message" | "context">;

export function isProposal<T extends Reply>(reply: T): reply is T & ProposalShape {
  return reply.decision === "proposal" && !!(reply.proposal && reply.preview && reply.document && reply.proposalToken);
}

function answerForDraft<T extends { draftId: string; reply: { baseRevision: number } }>(answer: T | undefined, draft: DiaryDraftV1 | undefined) {
  return draft && answer && answer.draftId === draft.draftId && answer.reply.baseRevision === draft.revision ? answer : undefined;
}

function activeProposal<T extends ChatBasis>(answer: T | undefined, draft: DiaryDraftV1 | undefined) {
  return answer?.validUntil && answer.validUntil > Date.now() ? answerForDraft(answer, draft) : undefined;
}

function proofFor(source: ChatBasis) {
  const { document, proposalToken } = source.reply;
  return document && proposalToken ? { document, proposalToken } : undefined;
}

const hostedBasis = (source?: ChatBasis) => !!source &&
  (source.selection?.provider === "github-copilot" || "fromHosted" in source && source.fromHosted);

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
  const active = useRef<{ kind: RequestKind; tool: InferenceTool; controller: AbortController; hosted: boolean; attempt?: ComparisonAttempt } | null>(null);
  const attachment = useRef<PhotoAttachment | null>(null);
  const messageId = useRef(0);
  const [working, setWorking] = useState<RequestKind | null>(null);
  const [availability, setAvailability] = useState<GetInferenceAvailabilityResponse>();
  const [photo, setPhoto] = useState<PhotoAttachment | null>(null);
  const [reviews, setReviews] = useState<PhotoReviews>(emptyReviews);
  const photoAnswer = reviews.candidates[reviews.selected];
  const [chatAnswer, setChatAnswer] = useState<ChatAnswer>();
  const [chatQuestion, setChatQuestion] = useState<DraftAnswer<ProposeDiaryDraftEditResponse>>();
  const [lookup, setLookup] = useState<{ details: NutritionDetails; basis?: ChatBasis; revision: number; draftId: string }>();
  const [conversation, setConversation] = useState<ChatMessage[]>([]);
  const [thread, setThread] = useState(0);
  const [notice, setNotice] = useState<Notice>();
  const [needsReload, setNeedsReload] = useState(false);
  const [composerText, setComposerText] = useState("");
  const hasUnsent = !!composerText.trim();

  const stop = () => {
    active.current?.controller.abort();
    active.current = null;
    setWorking(null);
  };
  const models = useModelSettings(() => {
    const pending = active.current;
    if (pending?.hosted) stop();
    const revokeRetry = (a?: ComparisonAttempt) => a && { ...a, retryAt: undefined };
    setReviews((r) => ({ ...r, advisory: undefined, attempts: { second: revokeRetry(r.attempts.second), reviewer: revokeRetry(r.attempts.reviewer) },
      candidates: r.candidates.map((c) => c.selection.provider === "github-copilot" && c.state === "pending"
      ? { ...c, state: "stale" } : c) }));
    setChatAnswer((c) => c?.fromHosted ? undefined : c);
    setChatQuestion(undefined);
    setLookup(undefined);
    const uncertain = pending?.kind === "apply" && pending.hosted;
    if (uncertain) setNeedsReload(true);
    setNotice({ tool: "all", text: uncertain ? "GitHub connection changed during Apply. Reload the draft to check the result." :
      "GitHub connection changed. Check your model choice or reconnect in Account. Hosted reviews can’t be applied. No request was retried." });
  });
  const resetModels = models.reset;
  const clearConsent = models.clearConsent;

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
    setReviews(emptyReviews);
    setChatAnswer(undefined);
    setChatQuestion(undefined);
    setLookup(undefined);
    setConversation([]);
    setComposerText("");
    setNotice(undefined);
    resetModels();
  }, [dispose, resetModels]);
  useEffect(() => dispose, [dispose]);
  useEffect(() => {
    const deadlines = reviews.candidates.flatMap((c) => c.state === "pending" && c.validUntil ? [c.validUntil] : []);
    if (!deadlines.length) return;
    const timer = setTimeout(() => {
      setReviews((r) => ({ ...r, advisory: undefined, candidates: r.candidates.map((c) => c.state === "pending" && c.validUntil && c.validUntil <= Date.now()
        ? { ...c, state: "stale" } : c) }));
      clearConsent();
      if (!chatAnswer) setChatQuestion(undefined);
    }, Math.max(0, Math.min(...deadlines) - Date.now()));
    return () => clearTimeout(timer);
  }, [reviews, chatAnswer, clearConsent]);
  useEffect(() => {
    if (!chatAnswer) return;
    const timer = setTimeout(() => {
      setChatAnswer((current) => current === chatAnswer ? undefined : current);
      setChatQuestion(undefined);
      clearConsent("chat");
    }, Math.max(0, chatAnswer.validUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [chatAnswer, clearConsent]);

  const replacePhoto = (next: PhotoAttachment | null) => {
    if (active.current?.tool === "photo" || active.current?.kind === "chat" || active.current?.kind === "nutrition") stop();
    attachment.current?.release();
    attachment.current = next;
    setPhoto(next);
    setReviews(emptyReviews);
    if (next) models.clearConsent(); else models.reset();
    if (chatAnswer?.fromPhoto) setChatAnswer(undefined);
    setChatQuestion(undefined);
    setLookup(undefined);
    setConversation((recent) => recent.filter((entry) => entry.speaker === "you" ||
      entry.snapshot?.source !== "photo" && entry.snapshot?.source !== "original-photo"));
    setNotice((current) => current?.tool === "photo" ? undefined : current);
  };
  const clearChatQuestion = () => {
    setChatQuestion(undefined);
    setNotice((current) => current?.tool === "chat" ? undefined : current);
  };
  const settlePhoto = (state: Exclude<PhotoAnswer["state"], "pending">) =>
    setReviews((r) => ({ ...r, advisory: undefined, candidates: r.candidates.map((c, i) => c.state === "pending"
      ? { ...c, state: state === "applied" && i !== r.selected ? "stale" : state } : c) }));
  const invalidateAnswers = () => {
    clearConsent();
    settlePhoto("stale");
    setChatAnswer(undefined);
    setChatQuestion(undefined);
    setLookup(undefined);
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
    setLookup(undefined);
    setNotice({ tool, text: "Review dismissed. The draft is unchanged." });
  };
  const offerRetry = (slot: RequestKind, attempt: ComparisonAttempt | undefined, retryAt: number | undefined) => {
    if ((slot !== "second" && slot !== "reviewer") || attempt?.count !== 1 || retryAt === undefined) return;
    setReviews((r) => r.attempts[slot] !== attempt ? r :
      { ...r, attempts: { ...r.attempts, [slot]: { ...attempt, retryAt } } });
  };
  const cancel = () => {
    const tool = active.current?.tool;
    if (!tool || !active.current) return;
    const { kind, attempt } = active.current;
    offerRetry(kind, attempt, comparisonRetryAt("canceled"));
    stop();
    setNotice({ tool, text: kind === "second" ? "Second opinion canceled. Your first review is still here. The request may already have used credits."
      : kind === "reviewer" ? "Reviewer canceled. Both candidates are still here. A hosted request may already have used credits."
      : "Request canceled. No suggestions were applied." });
  };
  const invalidateDraft = () => {
    models.clearConsent();
    const tool = active.current && active.current.kind !== "availability" ? active.current.tool :
      chatAnswer || chatQuestion || lookup ? "chat" : reviews.candidates.some((c) => c.state === "pending") ? "photo" : null;
    if (!tool) return;
    stop();
    invalidateAnswers();
    setNotice({ tool, text: "Draft changed. Request a fresh review when you’re ready." });
  };
  const addChatMessages = (...entries: ChatEntry[]) => {
    const messages = entries.map((entry) => ({ id: ++messageId.current, time: Date.now(), ...entry }));
    setConversation((recent) => [...recent, ...messages].slice(-recentMessageLimit));
  };
  const answerMeal = (text: string, snapshot: MealSnapshot) => {
    if (active.current) return false;
    setNotice(undefined);
    addChatMessages({ speaker: "you", text }, { speaker: "assistant", snapshot, breakdown: true });
    return true;
  };
  const newChat = () => {
    if (active.current) return;
    setConversation([]);
    setThread((n) => n + 1);
    setLookup(undefined);
    setChatQuestion(undefined);
    models.clearConsent("chat");
    setNotice({ tool: "chat", text: "New chat started. Your meal and any working preview are unchanged." });
  };
  const run = async (kind: RequestKind, tool: InferenceTool, work: (signal: AbortSignal) => Promise<void>, selection = localModel, hostedBasis = false) => {
    if (active.current) return false;
    let attempt: ComparisonAttempt | undefined;
    if (kind === "second" || kind === "reviewer") {
      const prior = reviews.attempts[kind];
      if (prior && (!retryMatches(prior, selection) || Date.now() < prior.retryAt)) return false;
      attempt = { count: prior ? 2 : 1, selection };
      setReviews((r) => ({ ...r, attempts: { ...r.attempts, [kind]: attempt } }));
    }
    const controller = new AbortController();
    active.current = { kind, tool, controller, hosted: hostedBasis || selection.provider === "github-copilot", attempt };
    const { signal } = controller;
    setWorking(kind);
    setNotice(undefined);
    try {
      await work(signal);
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      const needsFreshDraft = error instanceof ApiError && (
        error.code === "draft_revision_conflict" || kind !== "availability" && kind !== "reviewer" && error.status === 404 ||
        kind === "apply" && (error.status === 0 || error.status >= 500));
      if (needsFreshDraft) {
        invalidateAnswers();
        setNeedsReload(true);
      } else if (kind === "reviewer" && error instanceof ApiError && error.code === "invalid_proposal_token") invalidateAnswers();
      else if (error instanceof ApiError) offerRetry(kind, attempt, comparisonRetryAt(error));
      setNotice({ tool, text: needsFreshDraft
        ? "Reload the saved draft before trying again. Your manual fields are still here."
        : `${kind === "second" ? "No second review was added. " : kind === "reviewer" ? "No advisory was added. " : ""}${inferenceError(error, kind, selection)}`, error: true });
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
    if (!isProposal(reply) && !(reply.decision === "clarification" && reply.question) &&
        !(reply.decision === "answer" && reply.answer?.message?.trim())) {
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
  const analyze = (basis: ((signal: AbortSignal) => Promise<DiaryDraftV1>) | DiaryDraftV1) => {
    const secondDraft = typeof basis === "function" ? undefined : basis;
    const selected = attachment.current;
    const first = reviews.candidates[0];
    if (active.current || !selected || secondDraft && (needsReload || reviews.candidates.length !== 1 || !first || first.state !== "pending" ||
        !activeProposal(first, secondDraft) || chatAnswer || !isProposal(first.reply))) return;
    const selection = models.forOperation(secondDraft ? "second" : "photo", secondDraft ? first.selection : undefined).take();
    if (!selection || secondDraft && sameModel(first.selection, selection)) return;
    return run(secondDraft ? "second" : "photo", "photo", async (signal) => {
      if (selection.provider === "ollama") {
        const status = (secondDraft && reviews.attempts.second ? await readAvailability(signal) : availability ?? await readAvailability(signal)).analyzePhoto;
        if (!status.available) {
          if (secondDraft) throw new ApiError(503, status.code);
          return;
        }
      }
      const draft = typeof basis === "function" ? await basis(signal) : basis;
      signal.throwIfAborted();
      if (secondDraft && !activeProposal(first, draft)) throw new ApiError(422, "invalid_proposal_token");
      const validUntil = Date.now() + proofLifetime;
      const reply = await privateRequest<AnalyzeDiaryDraftPhotoResponse>(`/api/v1/drafts/${draft.draftId}/analyze`, {
        ...selected.upload(draft.revision), inference: selection, signal,
      });
      validateReply(draft, reply, signal);
      if (secondDraft && !activeProposal(first, draft)) throw new ApiError(422, "invalid_proposal_token");
      const proposal = isProposal(reply);
      if (secondDraft && !proposal) {
        setNotice({ tool: "photo", text: `No second proposal: ${reply.question?.message ?? "more detail was needed"}. Your first review is still here.` });
        return;
      }
      const answer: PhotoAnswer = { draftId: draft.draftId, reply, selection, baseItemCount: draft.document.items.length,
        validUntil: proposal ? validUntil : undefined, state: "pending" };
      setReviews((r) => secondDraft ? { ...r, candidates: [r.candidates[0], answer] } : { candidates: [answer], selected: 0, attempts: {} });
      setChatQuestion(undefined);
      if (proposal) setNotice({ tool: "photo", text: secondDraft ? "Second opinion ready. Your first review is still selected."
        : "Review ready. Nothing has been applied." });
    }, selection, !!secondDraft && first.selection.provider === "github-copilot");
  };
  const choosePhoto = (i: number, draft: DiaryDraftV1) => {
    const candidate = reviews.candidates[i];
    if (active.current || needsReload || hasUnsent || chatAnswer || chatQuestion || !candidate ||
        candidate.state !== "pending" || !activeProposal(candidate, draft)) return false;
    setReviews((r) => ({ ...r, selected: i }));
    setNotice(undefined);
    models.clearConsent("chat");
    return true;
  };
  const reviewComparison = (draft: DiaryDraftV1) => {
    const selected = attachment.current;
    const [a, b] = reviews.candidates;
    if (!selected || active.current || reviews.advisory || needsReload || !a || !b ||
        a.state !== "pending" || b.state !== "pending" || !activeProposal(a, draft) || !activeProposal(b, draft) ||
        !isProposal(a.reply) || !isProposal(b.reply)) return;
    const selection = models.forOperation("reviewer").take();
    if (!selection) return;
    const upload = selected.upload(draft.revision);
    for (const [field, source] of [["candidateA", a.reply], ["candidateB", b.reply]] as const) {
      upload.multipart.append(field, JSON.stringify({ document: source.document, proposalToken: source.proposalToken } satisfies PhotoComparisonSourceV1));
    }
    return run("reviewer", "photo", async (signal) => {
      const result = await privateRequest<ReviewDraftComparisonResponse>(`/api/v1/drafts/${draft.draftId}/review-comparison`,
        { ...upload, signal, inference: selection });
      signal.throwIfAborted();
      if (!activeProposal(a, draft) || !activeProposal(b, draft)) throw new ApiError(422, "invalid_proposal_token");
      if (!result || !["a", "b", "uncertain"].includes(result.recommendation) || typeof result.reason !== "string" ||
          !result.reason.trim() || result.reason.length > 160 || !Array.isArray(result.checks) || result.checks.length > 3 ||
          !result.checks.every((c) => typeof c === "string" && c.length <= 120)) throw new ApiError(502, "ai_invalid_output");
      setReviews((r) => ({ ...r, advisory: { result, selection } }));
      setNotice({ tool: "photo", text: "Advisory ready. Your working review has not changed." });
    }, selection, a.selection.provider === "github-copilot" || b.selection.provider === "github-copilot");
  };
  const invalidateBasis = (source: ChatBasis) => {
    if ("state" in source) {
      settlePhoto("stale");
    } else {
      setChatAnswer((current) => current === source ? undefined : current);
    }
    setChatQuestion(undefined);
    setLookup(undefined);
  };
  const currentProof = (source: ChatBasis | undefined, draft: DiaryDraftV1) => {
    if (!source) return;
    const proof = proofFor(source);
    if (!activeProposal(source, draft) || !proof || "state" in source && source.state !== "pending") {
      invalidateBasis(source);
      throw new ApiError(422, "invalid_proposal_token");
    }
    return proof;
  };
  const contextFor = (draft: DiaryDraftV1, validUntil: number, source?: ChatBasis): ChatContext => ({
    draftId: draft.draftId, validUntil, before: source?.reply.preview ?? draft.document,
    basis: source ? "state" in source ? "photo" : "chat" : "saved",
    fromPhoto: !!source && ("state" in source || source.fromPhoto), fromHosted: hostedBasis(source),
  });
  const nutritionReview = (draft: DiaryDraftV1, text: string, snapshot: MealSnapshot, source?: ChatBasis, choice?: NutritionChoice) =>
    run("nutrition", "chat", async (signal) => {
      const sourceProposal = currentProof(source, draft);
      const body: DraftNutritionReviewInputV1 = { baseRevision: draft.revision,
        ...(sourceProposal ? { sourceProposal } : {}), ...(choice ? { choices: [choice] } : {}) };
      addChatMessages({ speaker: "you", text });
      const validUntil = Date.now() + proofLifetime;
      try {
        const reply = await privateRequest<DraftNutritionReviewV1>(`/api/v1/drafts/${draft.draftId}/nutrition-review`, { method: "POST", body, signal });
        signal.throwIfAborted();
        if (reply.baseRevision !== draft.revision) throw new ApiError(409, "draft_revision_conflict");
        currentProof(source, draft);
        if (!reply.preview?.items || !Array.isArray(reply.resolutions) || Boolean(reply.document) !== Boolean(reply.proposalToken))
          throw new ApiError(502, "invalid_response");
        let basis = source;
        if (reply.document && reply.proposalToken) {
          basis = { kind: "nutrition", reply, ...contextFor(draft, validUntil, source) };
          setChatAnswer(basis);
          setChatQuestion(undefined);
          if (source && "state" in source) settlePhoto("superseded");
        }
        const changed = basis && "kind" in basis && basis.kind === "nutrition" && basis.reply === reply ? nutritionChanges(basis) : [];
        const details: NutritionDetails = { knownSubtotal: reply.knownSubtotal, unresolvedCount: reply.unresolvedCount,
          resolutions: reply.resolutions.filter((r) => r.status !== "known" || changed.some((row) => row.id === r.itemId)) };
        setLookup({ details, basis, revision: draft.revision, draftId: draft.draftId });
        addChatMessages({ speaker: "assistant", nutrition: details, breakdown: true, proposed: !!reply.proposalToken, snapshot: reply.proposalToken ? {
          source: "chat", title: "Working nutrition preview", description: "Reference changes are only in this preview, not applied or logged.", document: reply.preview,
        } : { ...snapshot, document: reply.preview } });
      } catch (error) {
        if (!signal.aborted && source && error instanceof ApiError && error.code === "invalid_proposal_token") invalidateBasis(source);
        throw error;
      }
    }, localModel, hostedBasis(source));
  const sendChat = (draft: DiaryDraftV1, request: ChatRequest, display: string, selection: InferenceSelection, source?: ChatBasis) => run("chat", "chat", async (signal) => {
    addChatMessages({ speaker: "you", text: display });
    if (selection.provider === "ollama") {
      const readiness = (availability ?? await readAvailability(signal)).proposeEdit;
      if (!readiness.available) throw new ApiError(503, readiness.code);
    }
    const sourceProposal = currentProof(source, draft);
    const body: ChatInput = { baseRevision: draft.revision, message: request.message,
      ...(request.context ? { context: request.context } : {}),
      ...(sourceProposal ? { sourceProposal } : {}),
    };
    const validUntil = Date.now() + proofLifetime;
    try {
      const reply = await privateRequest<ProposeDiaryDraftEditResponse>(`/api/v1/drafts/${draft.draftId}/chat`, {
        method: "POST", body, signal, inference: selection,
      });
      validateReply(draft, reply, signal);
      if (source && !activeProposal(source, draft)) throw new ApiError(422, "invalid_proposal_token");
      if (isProposal(reply)) {
        const context = contextFor(draft, validUntil, source);
        setChatAnswer({ ...context, kind: "edit", reply, selection, fromHosted: selection.provider === "github-copilot" || context.fromHosted });
        setLookup(undefined);
        setChatQuestion(undefined);
        if (context.basis === "photo") settlePhoto("superseded");
        addChatMessages({ speaker: "assistant", selection, proposed: true, text: editDescription(reply, context.before), snapshot: {
          source: "chat", title: "Proposed total", description: "Not applied.", document: reply.preview,
        } });
      } else if (reply.decision === "answer" && reply.answer) {
        addChatMessages({ speaker: "assistant", selection, text: reply.answer.message });
      } else if (reply.question) {
        if (!source || activeProposal(source, draft)) setChatQuestion({ draftId: draft.draftId, reply, selection });
        addChatMessages({ speaker: "assistant", selection, text: reply.question.message, question: reply.question });
      }
    } catch (error) {
      if (!signal.aborted && source && error instanceof ApiError && error.code === "invalid_proposal_token") {
        invalidateBasis(source);
      }
      throw error;
    }
  }, selection, hostedBasis(source));
  const chat = async (draft: DiaryDraftV1, request: ChatRequest, display: string, source?: ChatBasis) => {
    if (active.current) return false;
    const selection = models.forOperation("chat").take();
    return selection ? sendChat(draft, request, display, selection, source) : false;
  };
  const apply = (tool: InferenceTool, draft: DiaryDraftV1, accept: (draft: DiaryDraftV1) => void) => {
    const answers = answersForDraft({ photoAnswer, chatAnswer }, draft);
    const answer = answers[tool];
    const proof = answer && proofFor(answer);
    if (needsReload || !answer || !proof) return;
    return run("apply", tool, async (signal) => {
      const body: UpdateDiaryDraftData["body"] = {
        expectedRevision: answer.reply.baseRevision, ...proof,
      };
      try {
        const updated = await privateRequest<UpdateDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, {
          method: "PATCH", body, signal,
        });
        signal.throwIfAborted();
        settlePhoto(tool === "photo" ? "applied" : "stale");
        setChatAnswer(undefined);
        setChatQuestion(undefined);
        setLookup(undefined);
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
    }, answers[tool]?.selection, tool === "chat" && chatAnswer?.fromHosted);
  };

  return {
    working, availability, photo, photoAnswer, chatAnswer, chatQuestion, conversation, thread, notice, needsReload, reviews, models, hasUnsent, composerText, setComposerText, choosePhoto,
    replacePhoto, clearChatQuestion, resetWorkspace, dismiss, cancel, refreshDraft, invalidateDraft, check, analyze, reviewComparison, answerMeal, chat, apply, newChat, lookup, nutritionReview,
  };
}

export type DraftInference = ReturnType<typeof useDraftInference>;

function editDescription(reply: ProposeDiaryDraftEditResponse & ProposalShape, before: DiaryDocumentV1) {
  const operation = reply.proposal.operations[0];
  const row = operation.kind === "addItem" ? reply.preview.items.find((item) => !before.items.some((old) => old.id === item.id)) :
    (operation.kind === "removeItem" ? before : reply.preview).items.find((item) => item.id === operation.itemId);
  if (row) {
    switch (operation.kind) {
      case "replaceFood": return `I’ve changed the food to ${row.name} in the preview.`;
      case "setPortion": return `I’ve updated the portion for ${row.name} to ${formatPortion(row.portion.quantity, row.portion.unit)} in the preview.`;
      case "include": return `The preview now counts ${row.name}.`;
      case "exclude": return `The preview no longer counts ${row.name}.`;
      case "removeItem": return `I’ve removed ${row.name} from the preview.`;
      case "addItem": return `I’ve added ${row.name} · ${formatPortion(row.portion.quantity, row.portion.unit)} to the preview.`;
    }
  }
  return "Your change is ready to review.";
}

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

function inferenceError(error: unknown, kind: RequestKind, selection: InferenceSelection) {
  if (error instanceof ApiError) {
    if (selection.provider === "github-copilot" && copilotGuidance(error.code)) return copilotGuidance(error.code);
    if ((kind === "photo" || kind === "second") && error.photoHint) return error.photoHint;
    if (kind === "chat" && error.status === 413) return "The note is too long. Send a shorter edit.";
    if (kind === "nutrition" && error.code === "invalid_nutrition_choice")
      return "That reference or amount doesn’t fit this food. Calculate nutrition again and choose a listed unit. Nothing was applied.";
    return inferenceGuidance(error.code);
  }
  if (error instanceof DraftInputError) return error.message;
  return "This suggestion couldn’t be completed. You can keep editing by hand.";
}
