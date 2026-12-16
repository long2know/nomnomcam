import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { hasStepApprovals, stepNames, type AnalysisPlan, type AnalysisSlot, type AnalysisStep, type PreparePhotoDraft } from "./analysis-plan";
import { changedPortions, nutritionChanges, type MealSnapshot } from "./draft-chat";
import { DraftInputError } from "./draft-editor-state";
import type {
  AnalyzeDiaryDraftPhotoResponse, DiaryDocumentV1, DiaryDraftV1, DraftChatInputV1, DraftNutritionReviewInputV1, DraftNutritionReviewV1, GetInferenceAvailabilityResponse,
  DraftVenueInputV1, DraftVenuePreviewV1, InferenceQuestionV1, MealChatInputV1, MealChatReplyV1, MealIntakeReplyV1, MealSuggestedPortionsV1,
  PhotoComparisonSourceV1, ProposeDiaryDraftEditResponse, ReviewDraftComparisonResponse, UpdateDiaryDraftData, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import type { PhotoAttachment } from "./photo-picker";
import { isPhotoReview, photoFailure, photoReviewHint, type PhotoStage } from "./photo-review-problem";
import { comparisonRetryAt, consentLifetime, copilotGuidance, localModel, matchesProvenance, replyLabel, retryMatches, sameModel, validLocalTag, type ComparisonAttempt, type HostedSelection, type InferenceSelection, type PhotoModelBasis } from "./inference-selection";
import { useModelSettings } from "./model-settings";
import { formatNutrition, formatPortion, nutrients } from "./nutrition";
import { watchDraftDeadline } from "./private-draft-page";
import { useSession } from "./session";
import { ApiError } from "./web-api";

export type InferenceTool = "photo" | "chat";
type RequestKind = InferenceTool | "second" | "reviewer" | "nutrition" | "venue" | "availability" | "apply";
type Reply = AnalyzeDiaryDraftPhotoResponse | MealChatReplyV1;
export type DraftAnswer<T extends Reply = Reply> = { draftId: string; reply: T; selection: InferenceSelection };
type ChatContext = {
  draftId: string;
  validUntil: number;
  wording?: string;
  before: DiaryDocumentV1;
  basis: InferenceTool | "saved";
  fromPhoto: boolean;
  grants: Grants;
};
export type EditAnswer = ChatContext & DraftAnswer<ProposeDiaryDraftEditResponse> & { kind: "edit" };
export type NutritionAnswer = ChatContext & { kind: "nutrition"; selection?: undefined; reply: DraftNutritionReviewV1 };
type IntakeChoices = { reported: MealIntakeReplyV1 & { preview: DiaryDocumentV1 }; suggested: MealSuggestedPortionsV1 };
type IntakeAnswer = ChatContext & DraftAnswer<MealIntakeReplyV1> & { kind: "intake"; choices?: IntakeChoices };
type VenueAnswer = ChatContext & { kind: "venue"; selection?: undefined; reply: DraftVenuePreviewV1 };
export type ChatAnswer = EditAnswer | NutritionAnswer | IntakeAnswer | VenueAnswer;
export { nutritionChanges };
export type NutritionDetails = Pick<DraftNutritionReviewV1, "knownSubtotal" | "resolutions" | "unresolvedCount">;
export type NutritionChoice = NonNullable<DraftNutritionReviewInputV1["choices"]>[number];
export type PhotoAnswer = DraftAnswer<AnalyzeDiaryDraftPhotoResponse> & PhotoModelBasis & {
  baseItemCount: number;
  validUntil?: number;
  state: "pending" | "applied" | "dismissed" | "superseded" | "stale";
};
type ChatBasis = ChatAnswer | PhotoAnswer;
type ExpiredReview = { draftId: string; revision: number; message: string; wording?: string };
type ComparisonSlot = "second" | "reviewer";
type PhotoSelection = { photo: PhotoAttachment; replacing?: boolean };
type PhotoReviews = {
  candidates: PhotoAnswer[]; selected: number; attempts: Partial<Record<ComparisonSlot, ComparisonAttempt>>;
  applied?: PhotoModelBasis & { draftId: string };
  advisory?: { selection: InferenceSelection; result: ReviewDraftComparisonResponse };
};
const emptyReviews: PhotoReviews = { candidates: [], selected: 0, attempts: {} };
type Notice = { tool: InferenceTool | "all"; text: string; detail?: string; error?: boolean };
export type ChatMessage = { id: number; time: number } & (
  | { speaker: "you"; text: string }
  | { speaker: "assistant"; text?: string; modelLabel?: string; answerItemId?: string | null; question?: InferenceQuestionV1; snapshot?: MealSnapshot; breakdown?: boolean; proposed?: boolean; nutrition?: NutritionDetails }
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

function expiredReviewFor(answer: ChatBasis, draft: DiaryDraftV1): ExpiredReview {
  // Compare against the saved meal, not a possibly multi-turn intermediate preview.
  const preview = new Map(answer.reply.preview?.items.map(row => [row.id, row]));
  const stillIncluded: string[] = [], stillExcluded: string[] = [], portions: string[] = [];
  for (const row of draft.document.items) {
    const proposed = preview.get(row.id);
    if (row.included && !proposed?.included) stillIncluded.push(row.name);
    else if (!row.included && proposed?.included) stillExcluded.push(row.name);
    else if (proposed && (proposed.portion.quantity !== row.portion.quantity || proposed.portion.unit !== row.portion.unit))
      portions.push(`${row.name}: ${formatPortion(row.portion.quantity, row.portion.unit)}`);
  }
  const message = ["state" in answer ? "Photo review expired." : "Correction expired."];
  if ("state" in answer) message.push("The photo estimates weren’t added.");
  if (stillIncluded.length) message.push(`${stillIncluded.join(", ")} ${stillIncluded.length === 1 ? "is" : "are"} still included.`);
  if (stillExcluded.length) message.push(`${stillExcluded.join(", ")} ${stillExcluded.length === 1 ? "is" : "are"} still excluded.`);
  if (portions.length) message.push(`Saved portions: ${portions.join("; ")}.`);
  message.push(draft.document.items.length ? "The saved draft hasn’t changed." : "No foods were saved.");
  return { draftId: draft.draftId, revision: draft.revision, message: message.join(" "),
    wording: "kind" in answer ? answer.wording : undefined };
}

function proofFor(source: ChatBasis) {
  const { document, proposalToken } = source.reply;
  return document && proposalToken ? { document, proposalToken } : undefined;
}

type Grants = readonly HostedSelection["provider"][];
const withGrant = (selection?: InferenceSelection, grants: Grants = []): Grants =>
  selection && selection.provider !== "ollama" && !grants.includes(selection.provider) ? [...grants, selection.provider] : grants;
const basisGrants = (source?: ChatBasis): Grants => source && "grants" in source ? source.grants : withGrant(source?.selection);

function currentPhoto(answer: PhotoAnswer, draft?: DiaryDraftV1) {
  return !answer.owner?.aborted && answer.state === "pending" && !!activeProposal(answer, draft) && isProposal(answer.reply);
}

function chatQuestionFor(reply?: MealChatReplyV1) {
  const refinement = reply?.schemaVersion === "meal-intake.v1" && reply.proposal?.kind === "mealContext" ? reply.proposal.portionReview : undefined;
  return refinement?.status === "needsPortion" ? refinement.question : reply?.decision === "clarification" ? reply.question : null;
}

function intakeChoices(reply: MealIntakeReplyV1 & ProposalShape): IntakeChoices | undefined {
  const alt = reply.suggestedPortions;
  if (reply.proposal.kind !== "initialItems" || !alt?.document || !alt.proposalToken || alt.proposalToken === reply.proposalToken ||
    !Array.isArray(alt.preview?.items) || alt.preview.items.length !== reply.preview.items.length ||
    alt.preview.title !== reply.preview.title || alt.preview.eatenAtUtc !== reply.preview.eatenAtUtc ||
    alt.preview.diaryDate !== reply.preview.diaryDate || alt.preview.entryTimeZone !== reply.preview.entryTimeZone ||
    alt.preview.items.some((row, i) => {
      const original = reply.preview.items[i];
      return row.id !== original.id || row.included !== original.included || row.name !== original.name ||
        row.food?.foodId !== original.food?.foodId || row.food?.version !== original.food?.version;
    })) return;
  const assumed = changedPortions(reply.preview, alt.preview);
  if (!assumed.length || assumed.some(({ old, item }) => !old.included || old.portion.unit !== "unspecified" ||
    item.portion.unit === "unspecified" || item.nutritionEstimate?.source !== "chat_model")) return;
  return { reported: reply, suggested: alt };
}

export function answersForDraft(inference: {
  photoAnswer?: PhotoAnswer; chatAnswer?: ChatAnswer; chatQuestion?: DraftAnswer<MealChatReplyV1>;
}, draft: DiaryDraftV1 | undefined) {
  return {
    photo: inference.photoAnswer?.state === "pending" ? activeProposal(inference.photoAnswer, draft) : undefined,
    chat: activeProposal(inference.chatAnswer, draft),
    question: chatQuestionFor(answerForDraft(inference.chatQuestion, draft)?.reply),
  };
}

export function useDraftInference(currentDraft: DiaryDraftV1 | undefined) {
  const { privateRequest, privateSignal } = useSession();
  const active = useRef<{ kind: RequestKind; tool: InferenceTool; controller: AbortController; grants: Grants; attempt?: ComparisonAttempt } | null>(null);
  const planScope = useRef(new AbortController());
  const chain = useRef<{ scope: AbortSignal; step: AnalysisSlot; grants: Grants } | null>(null);
  const [chainStatus, setChainStatus] = useState("");
  const [picked, setPicked] = useState<PhotoSelection | null>(null);
  const attachment = useRef(picked);
  const photo = picked?.replacing ? null : picked?.photo ?? null;
  // A queued action belongs to the selection that rendered it, never its successor.
  const selectedPhoto = () => attachment.current === picked ? photo : null;
  const messageId = useRef(0);
  const [working, setWorking] = useState<RequestKind | null>(null);
  const [availability, setAvailability] = useState<GetInferenceAvailabilityResponse>();
  const [reviews, setReviews] = useState<PhotoReviews>(emptyReviews);
  const photoAnswer = reviews.candidates[reviews.selected];
  const [chatAnswer, setChatAnswer] = useState<ChatAnswer>();
  const pendingPortions = useRef<IntakeAnswer | undefined>(undefined);
  useLayoutEffect(() => { pendingPortions.current = undefined; }, [chatAnswer]);
  const contextParent = useRef<{ child: ChatAnswer; parent: ChatBasis } | undefined>(undefined);
  const [chatQuestion, setChatQuestion] = useState<DraftAnswer<MealChatReplyV1>>();
  const [lookup, setLookup] = useState<{ details: NutritionDetails; basis?: ChatBasis; revision: number; draftId: string }>();
  const [conversation, setConversation] = useState<ChatMessage[]>([]);
  const [thread, setThread] = useState(0);
  const [notice, setNotice] = useState<Notice>();
  const [needsReload, setNeedsReload] = useState(false);
  const [expired, setExpired] = useState<ExpiredReview>();
  const expiredReview = expired && expired.draftId === currentDraft?.draftId && expired.revision === currentDraft.revision ? expired : undefined;
  // Keep the guard even if the browser has suspended the timeout and the proof is already unusable.
  const pendingReview = answerForDraft(chatAnswer, currentDraft) ??
    (photoAnswer?.state === "pending" && isProposal(photoAnswer.reply) ? answerForDraft(photoAnswer, currentDraft) : undefined);
  const [composerText, setComposerText] = useState("");
  const hasUnsent = !!composerText.trim();
  const workingPhoto = answerForDraft(photoAnswer, currentDraft) && (currentPhoto(photoAnswer, currentDraft) ||
    photoAnswer.state === "superseded" && activeProposal(chatAnswer, currentDraft)?.fromPhoto) ? photoAnswer : undefined;
  const applied = currentDraft && reviews.applied?.draftId === currentDraft.draftId ? reviews.applied : undefined;
  // Don't silently replace an expired/revoked working model with another
  // model (even a previously applied estimate's) while the user is composing.
  const lostPhoto = photoAnswer && photoAnswer.draftId === currentDraft?.draftId && isProposal(photoAnswer.reply) &&
    photoAnswer.state !== "dismissed" && photoAnswer.selection !== applied?.selection;

  const stop = () => {
    active.current?.controller.abort();
    active.current = null;
    setWorking(null);
  };
  const invalidatePlan = useCallback(() => {
    planScope.current.abort();
    planScope.current = new AbortController();
    if (!chain.current) return;
    setChainStatus(`Workflow stopped at ${stepNames[chain.current.step]}. No later steps will run.`);
    chain.current = null;
    active.current?.controller.abort();
    active.current = null;
    setWorking(null);
  }, []);
  const models = useModelSettings((provider) => {
    const pending = active.current;
    if (!chain.current || chain.current.grants.includes(provider)) invalidatePlan();
    if (pending?.grants.includes(provider)) stop();
    setReviews((r) => {
      const affected = r.candidates.some(c => c.selection.provider === provider);
      const revokeRetry = (a?: ComparisonAttempt) => a && (affected || a.selection.provider === provider) ? { ...a, retryAt: undefined } : a;
      return { ...r, advisory: affected || r.advisory?.selection.provider === provider ? undefined : r.advisory,
        attempts: { second: revokeRetry(r.attempts.second), reviewer: revokeRetry(r.attempts.reviewer) },
        applied: r.applied?.selection.provider === provider ? { ...r.applied, owner: undefined, accountId: undefined } : r.applied,
        candidates: r.candidates.map(c => c.selection.provider === provider && c.state === "pending" ? { ...c, state: "stale" } : c) };
    });
    setChatAnswer((c) => c?.grants.includes(provider) ? undefined : c);
    setChatQuestion(q => q && (q.selection.provider === provider || basisGrants(chatAnswer ?? photoAnswer).includes(provider)) ? undefined : q);
    setLookup(l => basisGrants(l?.basis).includes(provider) ? undefined : l);
    const uncertain = pending?.kind === "apply" && pending.grants.includes(provider);
    if (uncertain) setNeedsReload(true);
    const name = provider === "azure-openai" ? "Azure OpenAI" : "GitHub";
    setNotice({ tool: "all", text: uncertain ? `${name} connection changed during Apply. Reload the draft to check the result.` :
      `${name} connection changed. Check your model choice. Affected reviews can’t be applied. No request was retried.` });
  }, invalidatePlan, { photo: workingPhoto ?? (lostPhoto ? "unavailable" : applied),
    localTag: availability?.proposeEdit.available ? availability.proposeEdit.localModel : undefined });
  const resetModels = models.reset;
  const clearConsent = models.clearConsent;
  useLayoutEffect(() => clearConsent(), [currentDraft?.draftId, currentDraft?.revision, clearConsent]);
  const recordExpiry = useCallback((answer: ChatBasis) => {
    if (!currentDraft || !answerForDraft(answer, currentDraft)) return;
    invalidatePlan();
    clearConsent();
    contextParent.current = undefined;
    pendingPortions.current = undefined;
    setChatQuestion(undefined);
    setLookup(undefined);
    setExpired(expiredReviewFor(answer, currentDraft));
    setNotice({ tool: "all", text: "Review expired. Check the saved draft and your options before logging." });
  }, [currentDraft, invalidatePlan, clearConsent]);
  const restoreWording = () => {
    if (!expiredReview?.wording || hasUnsent || active.current || pendingReview) return;
    clearConsent();
    setComposerText(expiredReview.wording);
    setThread(n => n + 1);
    setExpired({ ...expiredReview, wording: undefined });
    setNotice({ tool: "chat", text: "Wording restored, not sent. Check the food and wording before requesting a new review." });
  };
  const keepSaved = () => {
    if (active.current || pendingReview) return;
    clearConsent();
    setExpired(undefined);
    setNotice(undefined);
  };

  const dispose = useCallback(() => {
    contextParent.current = undefined;
    pendingPortions.current = undefined;
    planScope.current.abort();
    planScope.current = new AbortController();
    chain.current = null;
    active.current?.controller.abort();
    active.current = null;
    attachment.current?.photo.release();
    attachment.current = null;
  }, []);
  const resetWorkspace = useCallback(() => {
    dispose();
    setWorking(null);
    setPicked(null);
    setReviews(emptyReviews);
    setChatAnswer(undefined);
    setChatQuestion(undefined);
    setLookup(undefined);
    setConversation([]);
    setComposerText("");
    setExpired(undefined);
    setChainStatus("");
    setNotice(undefined);
    resetModels();
  }, [dispose, resetModels]);
  useEffect(() => dispose, [dispose]);
  useEffect(() => {
    privateSignal.addEventListener("abort", resetWorkspace, { once: true });
    return () => privateSignal.removeEventListener("abort", resetWorkspace);
  }, [privateSignal, resetWorkspace]);
  useEffect(() => {
    if (contextParent.current?.child !== chatAnswer) contextParent.current = undefined;
    const deadlines = reviews.candidates.flatMap((c) => c.state === "pending" && c.validUntil ? [c.validUntil] : []);
    if (chatAnswer) deadlines.push(chatAnswer.validUntil);
    if (!deadlines.length) return;
    return watchDraftDeadline(Math.min(...deadlines), () => {
      const now = Date.now();
      if (pendingReview?.validUntil && pendingReview.validUntil <= now) recordExpiry(pendingReview);
      else { invalidatePlan(); clearConsent(); }
      setReviews((r) => ({ ...r, advisory: undefined, candidates: r.candidates.map((c) => c.state === "pending" && c.validUntil && c.validUntil <= now
        ? { ...c, state: "stale" } : c) }));
      if (!chatAnswer) setChatQuestion(undefined);
      else if (chatAnswer.validUntil <= now) setChatAnswer(current => current === chatAnswer ? undefined : current);
    });
  }, [reviews, chatAnswer, pendingReview, recordExpiry, clearConsent, invalidatePlan]);

  const selectPhoto = (next: PhotoSelection | null) => {
    attachment.current = next;
    setPicked(next);
  };
  const beginReplacement = () => {
    invalidatePlan();
    clearConsent();
    if (!attachment.current) return;
    const pending = { photo: attachment.current.photo, replacing: true };
    selectPhoto(pending);
    return () => {
      if (attachment.current === pending) selectPhoto({ photo: pending.photo });
    };
  };
  const replacePhoto = (next: PhotoAttachment | null) => {
    invalidatePlan();
    setChainStatus("");
    if (active.current?.tool === "photo" || active.current?.kind === "chat" || active.current?.kind === "nutrition" || active.current?.kind === "venue") stop();
    attachment.current?.photo.release();
    selectPhoto(next && { photo: next });
    setReviews(emptyReviews);
    if (next) models.clearConsent(); else models.clearPhoto();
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
  const settlePhoto = (state: Exclude<PhotoAnswer["state"], "pending">, applied?: PhotoReviews["applied"]) =>
    setReviews((r) => ({ ...r, ...(applied && { applied }), advisory: undefined, candidates: r.candidates.map((c, i) => c.state === "pending"
      ? { ...c, state: state === "applied" && i !== r.selected ? "stale" : state } : c) }));
  const invalidateAnswers = () => {
    clearConsent();
    settlePhoto("stale");
    setChatAnswer(undefined);
    setChatQuestion(undefined);
    setLookup(undefined);
  };
  const refreshDraft = () => {
    invalidatePlan();
    stop();
    invalidateAnswers();
    setExpired(undefined);
    setNotice(undefined);
    setNeedsReload(false);
  };
  const dismiss = (tool: InferenceTool, draft: DiaryDraftV1) => {
    if (tool === "photo" && !selectedPhoto()) return;
    invalidatePlan();
    clearConsent();
    const undo = contextParent.current;
    const parent = tool === "chat" && undo && undo.child === chatAnswer ? activeProposal(undo.parent, draft) : undefined;
    if (tool === "photo") settlePhoto("dismissed");
    else {
      contextParent.current = undefined;
      setChatAnswer(parent && "kind" in parent ? parent : undefined);
      if (parent && "state" in parent) setReviews(r => ({ ...r, candidates: r.candidates.map(c =>
        c.reply === parent.reply && c.state === "superseded" ? { ...c, state: "pending" } : c) }));
    }
    setChatQuestion(parent && "kind" in parent && parent.kind === "intake" && chatQuestionFor(parent.reply) ? parent : undefined);
    setLookup(undefined);
    setNotice({ tool, text: parent ? chatAnswer?.kind === "nutrition"
      ? "Estimated portion dismissed. The previous signed food preview is still here."
      : "Place or meal details dismissed. The previous signed food preview is still here." : "Review dismissed. The draft is unchanged." });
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
    invalidatePlan();
    stop();
    const cost = attempt?.selection.provider === "azure-openai" ? " Azure may already have billed the notebook operator." :
      attempt?.selection.provider === "github-copilot" ? " The request may already have used Copilot credits." : "";
    setNotice({ tool, text: kind === "second" ? `Second opinion canceled. Your first review is still here.${cost}`
      : kind === "reviewer" ? `Reviewer canceled. Both candidates are still here.${cost}`
      : "Request canceled. No suggestions were applied." });
  };
  const invalidateDraft = () => {
    invalidatePlan();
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
  const run = async (kind: RequestKind, tool: InferenceTool, work: (signal: AbortSignal, at: (stage: PhotoStage) => void) => Promise<void>, selection = localModel, grants: Grants = [], scope?: AbortSignal) => {
    if (active.current || privateSignal.aborted || pendingPortions.current || scope !== chain.current?.scope || scope?.aborted) return false;
    if (!scope) invalidatePlan();
    let attempt: ComparisonAttempt | undefined;
    if (kind === "second" || kind === "reviewer") {
      const prior = reviews.attempts[kind];
      if (prior && (!retryMatches(prior, selection) || Date.now() < prior.retryAt)) return false;
      attempt = { count: prior ? 2 : 1, selection };
      setReviews((r) => ({ ...r, attempts: { ...r.attempts, [kind]: attempt } }));
    }
    const controller = new AbortController();
    active.current = { kind, tool, controller, grants: withGrant(selection, grants), attempt };
    const signal = AbortSignal.any([controller.signal, privateSignal]);
    setWorking(kind);
    setNotice(undefined);
    let stage: PhotoStage | undefined;
    try {
      await work(signal, next => { stage = next; });
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      if (error instanceof ApiError && error.code === "local_model_changed") setAvailability(undefined);
      if (selection.provider === "azure-openai" && error instanceof ApiError) {
        const revoked = error.code === "azure_authentication_failed" || error.code === "azure_access_denied";
        if (revoked || ["azure_deployment_changed", "azure_misconfigured", "azure_not_configured"].includes(error.code))
          models.invalidateAzure(revoked);
      }
      const needsFreshDraft = error instanceof ApiError && (
        error.code === "draft_revision_conflict" || kind !== "availability" && kind !== "reviewer" && error.status === 404 &&
          (!stage || stage === "analyze-photo" && error.code === "not_found") ||
        kind === "apply" && (error.status === 0 || error.status >= 500));
      if (pendingReview && error instanceof ApiError && error.code === "invalid_proposal_token") recordExpiry(pendingReview);
      if (needsFreshDraft) {
        invalidateAnswers();
        setNeedsReload(true);
      } else if (kind === "reviewer" && error instanceof ApiError && error.code === "invalid_proposal_token") invalidateAnswers();
      else if (error instanceof ApiError) offerRetry(kind, attempt, comparisonRetryAt(error));
      const diagnostic = stage && photoFailure(stage, error instanceof ApiError ? error : undefined);
      const message = stage === "create-draft" && diagnostic && error instanceof ApiError && error.source !== "browser"
        ? `${diagnostic.text} No photo was submitted.` : inferenceError(error, kind, selection, diagnostic?.text);
      setNotice({ tool, detail: diagnostic?.detail, text: needsFreshDraft
        ? "Reload the saved draft before trying again. Your manual fields are still here."
        : `${kind === "second" ? "No second review was added. " : kind === "reviewer" ? "No advisory was added. " : ""}${message}`, error: true });
      return false;
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        setWorking(null);
      }
    }
  };
  const validateReply = (draft: DiaryDraftV1, reply: Reply, signal: AbortSignal, selection: InferenceSelection) => {
    signal.throwIfAborted();
    if (!matchesProvenance(selection, reply.hosted)) throw new ApiError(502, "ai_invalid_output");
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
  const requestPhoto = async (basis: PreparePhotoDraft | DiaryDraftV1, first: PhotoAnswer | undefined, selection: InferenceSelection, scope?: AbortSignal) => {
    const selected = selectedPhoto();
    if (!selected || needsReload || first && (typeof basis === "function" || !currentPhoto(first, basis) || chatAnswer || sameModel(first.selection, selection))) return;
    let completed: { draft: DiaryDraftV1; answer: PhotoAnswer } | undefined;
    const ok = await run(first ? "second" : "photo", "photo", async (signal, at) => {
      let chosen = selection;
      if (selection.provider === "ollama") {
        at("check-model");
        const status = (first && reviews.attempts.second ? await readAvailability(signal) : availability ?? await readAvailability(signal)).analyzePhoto;
        if (!status.available) {
          if (first || scope) throw new ApiError(503, status.code);
          return;
        }
        if (selection.model && selection.model !== status.localModel) throw new ApiError(412, "local_model_changed");
        if (validLocalTag(status.localModel)) chosen = { provider: "ollama", model: status.localModel };
      }
      at("create-draft");
      const draft = typeof basis === "function" ? await basis(signal) : basis;
      signal.throwIfAborted();
      at("analyze-photo");
      if (first && !currentPhoto(first, draft)) throw new ApiError(422, "invalid_proposal_token");
      const validUntil = Date.now() + proofLifetime;
      const reply = await privateRequest<AnalyzeDiaryDraftPhotoResponse>(`/api/v1/drafts/${draft.draftId}/analyze`, {
        ...selected.upload(draft.revision), inference: chosen, signal, validateResponse: value => isPhotoReview(value, draft.document.items.length),
      });
      validateReply(draft, reply, signal, chosen);
      if (first && !currentPhoto(first, draft)) throw new ApiError(422, "invalid_proposal_token");
      const proposal = isProposal(reply);
      if (first && !proposal) {
        setNotice({ tool: "photo", text: `No second proposal: ${reply.question?.message ?? "more detail was needed"}. Your first review is still here.` });
        return;
      }
      if (proposal && chosen.provider === "azure-openai" && !reply.hosted) throw new ApiError(502, "ai_invalid_output");
      const answer: PhotoAnswer = { draftId: draft.draftId, reply, selection: chosen, baseItemCount: draft.document.items.length, owner: privateSignal,
        accountId: reply.hosted && chosen.provider === "github-copilot" ? models.forOperation(first ? "second" : "photo").catalog.accountId : undefined,
        validUntil: proposal ? validUntil : undefined, state: "pending" };
      setReviews((r) => first ? { ...r, candidates: [first, answer] } : { applied: r.applied, candidates: [answer], selected: 0, attempts: {} });
      setChatQuestion(undefined);
      if (proposal) setNotice({ tool: "photo", text: first ? "Second opinion ready. Your first review is still selected."
        : "Review ready. Nothing has been applied." });
      if (proposal) completed = { draft, answer };
    }, selection, basisGrants(first), scope);
    return ok ? completed : undefined;
  };
  const analyze = (basis: PreparePhotoDraft | DiaryDraftV1) => {
    const second = typeof basis !== "function";
    const first = second ? reviews.candidates[0] : undefined;
    if (active.current || chain.current || second && (!first || reviews.candidates.length !== 1)) return;
    const selection = models.forOperation(second ? "second" : "photo", first?.selection).take();
    const prior = second ? reviews.attempts.second?.selection : undefined;
    if (selection) return requestPhoto(basis, first, selection.provider === "ollama" && prior?.provider === "ollama" ? prior : selection);
  };
  const choosePhoto = (i: number, draft: DiaryDraftV1) => {
    const candidate = reviews.candidates[i];
    if (!selectedPhoto() || active.current || needsReload || hasUnsent || chatAnswer || chatQuestion || !candidate ||
        candidate.state !== "pending" || !activeProposal(candidate, draft)) return false;
    setReviews((r) => ({ ...r, selected: i }));
    invalidatePlan();
    setNotice(undefined);
    models.clearConsent("chat");
    return true;
  };
  const requestReview = (draft: DiaryDraftV1, a: PhotoAnswer, b: PhotoAnswer, selection: InferenceSelection, scope?: AbortSignal) => {
    const selected = selectedPhoto();
    if (!selected || reviews.advisory || needsReload || !currentPhoto(a, draft) || !currentPhoto(b, draft) ||
        !isProposal(a.reply) || !isProposal(b.reply)) return;
    const sources = [a.reply, b.reply] as const;
    return run("reviewer", "photo", async (signal) => {
      const upload = selected.upload(draft.revision);
      sources.forEach((source, i) => upload.multipart.append(i ? "candidateB" : "candidateA",
        JSON.stringify({ document: source.document, proposalToken: source.proposalToken } satisfies PhotoComparisonSourceV1)));
      const result = await privateRequest<ReviewDraftComparisonResponse>(`/api/v1/drafts/${draft.draftId}/review-comparison`,
        { ...upload, signal, inference: selection });
      signal.throwIfAborted();
      if (!activeProposal(a, draft) || !activeProposal(b, draft)) throw new ApiError(422, "invalid_proposal_token");
      if (!result || !matchesProvenance(selection, result.hosted) || !["a", "b", "uncertain"].includes(result.recommendation) || typeof result.reason !== "string" ||
          selection.provider === "azure-openai" && !result.hosted && (result.recommendation !== "uncertain" || result.reason !== "Both options describe the same foods, portions and inclusion choices.") ||
          !result.reason.trim() || result.reason.length > 160 || !Array.isArray(result.checks) || result.checks.length > 3 ||
          !result.checks.every((c) => typeof c === "string" && c.length <= 120)) throw new ApiError(502, "ai_invalid_output");
      setReviews((r) => ({ ...r, advisory: { result, selection } }));
      setNotice({ tool: "photo", text: "Advisory ready. Your working review has not changed." });
    }, selection, withGrant(a.selection, basisGrants(b)), scope);
  };
  const reviewComparison = (draft: DiaryDraftV1) => {
    const [a, b] = reviews.candidates;
    if (active.current || chain.current || !a || !b) return;
    const selection = models.forOperation("reviewer").take();
    const prior = reviews.attempts.reviewer?.selection;
    if (selection) return requestReview(draft, a, b, selection.provider === "ollama" && prior?.provider === "ollama" ? prior : selection);
  };
  const analysisPlan = (draft: DiaryDraftV1 | undefined, prepare: PreparePhotoDraft | undefined, second: boolean, reviewer: boolean):
    { plan?: AnalysisPlan; problem?: string } => {
    if (!photo) return { problem: "Select a meal photo first. Nothing is sent when you choose one." };
    if (needsReload || !prepare) return { problem: "Save or reload your unlogged draft before planning analysis." };
    if (chatAnswer || chatQuestion) return { problem: "Finish your current Chat review before starting a workflow." };
    const [a, b] = reviews.candidates;
    if (reviews.candidates.some((c) => !currentPhoto(c, draft))) return { problem: "The earlier photo response isn’t a current signed estimate. Review it or request a fresh analysis yourself." };
    const firstModel = a?.selection ?? models.forOperation("photo").selection;
    const steps: AnalysisStep[] = [];
    for (const slot of ["photo", "second", "reviewer"] as const) {
      if (slot === "photo" && a || slot === "second" && (!second || b) || slot === "reviewer" && (!reviewer || reviews.advisory)) continue;
      if (slot === "reviewer" && !b && !second) return { problem: "An advisory needs two independent estimates." };
      if (slot !== "photo" && reviews.attempts[slot]) return { problem: `${stepNames[slot]} was already attempted. Close the workflow and open comparison to check for a manual retry.` };
      const control = models.forOperation(slot, slot === "second" ? firstModel : undefined);
      let selection = control.selection;
      if (!selection || !control.ready || slot === "second" && firstModel && sameModel(firstModel, selection))
        return { problem: slot === "second" ? "Estimate B needs a different eligible vision model. Choose another provider or model, or leave B off to use just A."
          : `Choose an available vision model for ${stepNames[slot]}.` };
      if (selection.provider === "ollama") {
        const status = availability?.analyzePhoto;
        if (!status?.available || !validLocalTag(status.localModel)) return { problem: status && !status.available
          ? inferenceGuidance(status.code) : "Check the local model to include its qualified tag in the plan." };
        selection = { provider: "ollama", model: status.localModel };
      }
      steps.push({ slot, selection, input: control.input });
    }
    if (!steps.length) return { problem: b ? "Both estimates are already here. Choose one below. No rerun needed."
      : "Estimate A is already here. Add a different model for B, or continue with your first review." };
    return { plan: { scope: planScope.current.signal, owner: privateSignal, expires: Date.now() + consentLifetime, photo, draft, prepare, first: a, second: b, steps } };
  };
  const runAnalysis = async (plan: AnalysisPlan, allowHosted: ReadonlySet<AnalysisSlot>) => {
    if (active.current || chain.current || plan.owner.aborted || plan.owner !== privateSignal || Date.now() >= plan.expires ||
        plan.scope.aborted || plan.scope !== planScope.current.signal || plan.photo !== selectedPhoto() ||
        plan.draft?.draftId !== currentDraft?.draftId || plan.draft?.revision !== currentDraft?.revision ||
        reviews.candidates[0] !== plan.first || reviews.candidates[1] !== plan.second || needsReload || chatAnswer || chatQuestion ||
        !hasStepApprovals(plan.steps, allowHosted)) return;
    let { draft, first, second } = plan;
    const remaining = [...plan.steps]; // One-use slots scoped to this photo, editor generation and draft only.
    const grants = remaining.reduce<Grants>((g, step) => withGrant(step.selection, g), withGrant(second?.selection, basisGrants(first)));
    models.clearConsent();
    try {
      while (remaining.length && !plan.scope.aborted && !plan.owner.aborted) {
        const { slot, selection } = remaining.shift()!;
        chain.current = { scope: plan.scope, step: slot, grants };
        setChainStatus(`Step ${plan.steps.length - remaining.length} of ${plan.steps.length} · ${stepNames[slot]} in progress.`);
        if (Date.now() >= plan.expires || first && !currentPhoto(first, draft) || second && !currentPhoto(second, draft)) {
          setNotice({ tool: "photo", error: true, text: inferenceGuidance("invalid_proposal_token") });
          return;
        }
        if (slot === "reviewer") {
          if (!draft || !first || !second || !await requestReview(draft, first, second, selection, plan.scope)) return;
        } else {
          if (slot === "second" && (!first || !draft) || slot === "photo" && first) return;
          const output = await requestPhoto(draft ?? plan.prepare, first, selection, plan.scope);
          if (!output || plan.scope.aborted) return;
          draft = output.draft;
          if (slot === "photo") first = output.answer;
          else second = output.answer;
        }
      }
      if (!plan.scope.aborted && !plan.owner.aborted) {
        setChainStatus("Workflow complete. Review the estimates yourself. Nothing was applied or logged.");
        chain.current = null;
      }
    } finally {
      remaining.length = 0;
      if (plan.scope === planScope.current.signal) invalidatePlan();
    }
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
    wording: source && "kind" in source ? source.wording : undefined,
    basis: source ? "state" in source ? "photo" : "chat" : "saved",
    fromPhoto: !!source && ("state" in source || source.fromPhoto), grants: basisGrants(source),
  });
  const nutritionReview = (draft: DiaryDraftV1, text: string, snapshot: MealSnapshot, source?: ChatBasis, choice?: NutritionChoice) =>
    run("nutrition", "chat", async (signal) => {
      const sourceProposal = currentProof(source, draft);
      const body: DraftNutritionReviewInputV1 = { baseRevision: draft.revision,
        ...(sourceProposal ? { sourceProposal } : {}), ...(choice ? { choices: [choice] } : {}) };
      if (choice) clearConsent("chat");
      addChatMessages({ speaker: "you", text });
      const validUntil = Date.now() + proofLifetime;
      try {
        const reply = await privateRequest<DraftNutritionReviewV1>(`/api/v1/drafts/${draft.draftId}/nutrition-review`, { method: "POST", body, signal });
        signal.throwIfAborted();
        if (reply.baseRevision !== draft.revision) throw new ApiError(409, "draft_revision_conflict");
        currentProof(source, draft);
        if (!reply.preview?.items || !Array.isArray(reply.resolutions) || Boolean(reply.document) !== Boolean(reply.proposalToken))
          throw new ApiError(502, "invalid_response");
        if (choice?.useEstimatedPortion && (!reply.proposalToken || !reply.preview.items.some(row => row.id === choice.itemId &&
          row.included && row.food?.foodId === choice.foodId && row.food.version === choice.foodVersion &&
          row.origins.portion.kind === "estimated" && !row.origins.portion.pinned)))
          throw new ApiError(502, "invalid_response");
        let basis = source;
        if (reply.document && reply.proposalToken) {
          basis = { kind: "nutrition", reply, ...contextFor(draft, validUntil, source) };
          contextParent.current = choice?.useEstimatedPortion && source ? { child: basis, parent: source } : undefined;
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
    }, localModel, basisGrants(source));
  const sendChat = (prepare: PreparePhotoDraft, request: ChatRequest, display: string, selection: InferenceSelection, source?: ChatBasis) => run("chat", "chat", async (signal) => {
    let localTag: string | undefined;
    if (selection.provider === "ollama") {
      const readiness = (availability ?? await readAvailability(signal)).proposeEdit;
      if (!readiness.available) throw new ApiError(503, readiness.code);
      if (selection.model && selection.model !== readiness.localModel) throw new ApiError(412, "local_model_changed");
      if (validLocalTag(readiness.localModel)) localTag = readiness.localModel;
    }
    const draft = await prepare(signal);
    signal.throwIfAborted();
    const sourceProposal = currentProof(source, draft);
    const common = { baseRevision: draft.revision, message: request.message, ...(sourceProposal ? { sourceProposal } : {}) };
    const body: ChatInput | MealChatInputV1 = request.context ? { ...common, context: request.context } : {
      ...common, mode: !draft.document.items.length && !source?.reply.preview?.items.length ? "initial" : "conversation",
    };
    addChatMessages({ speaker: "you", text: display });
    const validUntil = Date.now() + proofLifetime;
    try {
      const reply = await privateRequest<MealChatReplyV1>(`/api/v1/drafts/${draft.draftId}/${request.context ? "chat" : "meal-chat"}`, {
        method: "POST", body, signal, inference: selection,
      });
      if (reply?.schemaVersion !== "edit-proposal.v1" && (!("mode" in body) || reply?.schemaVersion !== "meal-intake.v1"))
        throw new ApiError(502, "ai_invalid_output");
      validateReply(draft, reply, signal, selection);
      const modelLabel = replyLabel(selection, reply) + (localTag && reply.schemaVersion === "meal-intake.v1" ? ` · ${localTag}` : "");
      if (source && !activeProposal(source, draft)) throw new ApiError(422, "invalid_proposal_token");
      if (isProposal(reply)) {
        const context = contextFor(draft, validUntil, source);
        const shared = { ...context, selection, grants: withGrant(selection, context.grants), wording: display };
        const intake = reply.schemaVersion === "meal-intake.v1";
        const text = intake ? intakeDescription(reply, context.before) : editDescription(reply, context.before);
        const question = chatQuestionFor(reply) ?? undefined;
        const answer: ChatAnswer = intake ? { ...shared, kind: "intake", reply, choices: intakeChoices(reply) } : { ...shared, kind: "edit", reply };
        contextParent.current = source && intake && reply.proposal.kind === "mealContext" ? { child: answer, parent: source } : undefined;
        setChatAnswer(answer);
        setLookup(undefined);
        setChatQuestion(question ? { draftId: draft.draftId, reply, selection } : undefined);
        if (context.basis === "photo") settlePhoto("superseded");
        addChatMessages({ speaker: "assistant", modelLabel, proposed: true, text: question ? `${text}\n${question.message}` : text, question, snapshot: {
          source: "chat", title: intake ? "Described meal preview" : "Proposed total", description: "Not applied.", document: reply.preview,
        } });
      } else if (reply.decision === "answer" && reply.answer) {
        addChatMessages({ speaker: "assistant", modelLabel, text: reply.answer.message, answerItemId: reply.answer.itemId });
      } else if (reply.question) {
        if (!source || activeProposal(source, draft)) setChatQuestion({ draftId: draft.draftId, reply, selection });
        addChatMessages({ speaker: "assistant", modelLabel, text: reply.question.message, question: reply.question });
      }
    } catch (error) {
      if (!signal.aborted && source && error instanceof ApiError && error.code === "invalid_proposal_token") {
        invalidateBasis(source);
      }
      throw error;
    }
  }, selection, basisGrants(source));
  const chat = async (prepare: PreparePhotoDraft, request: ChatRequest, display: string, source?: ChatBasis) => {
    if (active.current) return false;
    const selection = models.forOperation("chat").take();
    return selection ? sendChat(prepare, request, display, selection, source) : false;
  };
  const chooseIntakePortions = (draft: DiaryDraftV1, suggested: boolean) => {
    const answer = activeProposal(pendingPortions.current ?? chatAnswer, draft);
    if (active.current || needsReload || answer?.kind !== "intake" || !answer.choices) return;
    const choices = answer.choices;
    if (suggested === (answer.reply.preview === choices.suggested.preview)) return;
    const { preview, document, proposalToken } = choices.suggested;
    const reply = suggested ? { ...choices.reported, preview, document, proposalToken } : choices.reported;
    models.clearConsent("chat");
    const next = { ...answer, reply };
    // A rapid Apply/Send must not consume the old proof before React shows the newly selected preview.
    pendingPortions.current = next;
    setChatAnswer(next);
    setChatQuestion(undefined);
    setLookup(undefined);
    setNotice(undefined);
  };
  const previewVenue = (draft: DiaryDraftV1, placeId: string | null, workingBasis?: ChatBasis) => run("venue", "chat", async (signal) => {
    // Replace an unapplied branch on its original food preview, not on the locality copied by the first pick.
    const undo = contextParent.current;
    const source = placeId && workingBasis && "kind" in workingBasis && workingBasis.kind === "venue" &&
      workingBasis.reply.preview.metadata?.venue && undo?.child === workingBasis && activeProposal(undo.parent, draft)
      ? undo.parent : workingBasis;
    const sourceProposal = currentProof(source, draft);
    const body: DraftVenueInputV1 = { baseRevision: draft.revision, placeId, ...(placeId && { useVenueDetails: true }),
      ...(sourceProposal ? { sourceProposal } : {}) };
    const validUntil = Date.now() + proofLifetime;
    try {
      const reply = await privateRequest<DraftVenuePreviewV1>(`/api/v1/drafts/${draft.draftId}/venue`, { method: "POST", body, signal });
      signal.throwIfAborted();
      currentProof(source, draft);
      if (reply.baseRevision !== draft.revision) throw new ApiError(409, "draft_revision_conflict");
      const venue = reply.preview?.metadata?.venue;
      if (!reply.proposalToken || !reply.document || !reply.preview || (venue?.placeId ?? null) !== placeId ||
        venue && (reply.preview.metadata?.restaurantName !== venue.label || reply.preview.metadata.locality !== venue.locality))
        throw new ApiError(502, "invalid_response");
      const context = contextFor(draft, validUntil, source);
      const answer: VenueAnswer = { ...context, kind: "venue", reply };
      contextParent.current = source ? { child: answer, parent: source } : undefined;
      setChatAnswer(answer);
      setLookup(undefined);
      setChatQuestion(undefined);
      if (context.basis === "photo") settlePhoto("superseded");
      addChatMessages({ speaker: "assistant", proposed: true, text: venue ?
        `Selected public venue: ${venue.label} · ${venue.locality}. © OpenStreetMap contributors. Apply to use this restaurant and locality with the working foods.`
        : "Cleared the public venue in this preview. Foods and stated details are unchanged.", snapshot: {
        source: "chat", title: "Venue preview", description: "Not applied.", document: reply.preview,
      } });
    } catch (error) {
      if (!signal.aborted && source && error instanceof ApiError && error.code === "invalid_proposal_token") invalidateBasis(source);
      throw error;
    }
  }, localModel, basisGrants(workingBasis));
  const apply = (tool: InferenceTool, draft: DiaryDraftV1, accept: (draft: DiaryDraftV1) => void) => {
    if (tool === "photo" && !selectedPhoto()) return;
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
        if (updated.draftId !== draft.draftId || updated.revision !== draft.revision + 1) throw new ApiError(502, "invalid_response");
        accept(updated);
        setExpired(undefined);
        setNotice(undefined);
        const origin = tool === "photo" ? answers.photo : chatAnswer?.fromPhoto ? workingPhoto : undefined;
        settlePhoto(tool === "photo" ? "applied" : "stale", origin && { draftId: updated.draftId, selection: origin.selection, accountId: origin.accountId, owner: origin.owner });
        setChatAnswer(undefined);
        setChatQuestion(undefined);
        setLookup(undefined);
        addChatMessages({ speaker: "assistant", text: "Applied to the draft. Nothing has been logged." });
      } catch (error) {
        if (!signal.aborted) {
          if (tool === "photo") settlePhoto("stale");
          else setChatAnswer(undefined);
          setChatQuestion(undefined);
        }
        throw error;
      }
    }, answer.selection, basisGrants(answer));
  };

  return {
    working, availability, photo, photoAnswer, chatAnswer, chatQuestion, conversation, thread, notice, needsReload, reviews, models, hasUnsent, composerText, setComposerText, choosePhoto,
    pendingReview: !!pendingReview, expiredReview, restoreWording, keepSaved,
    analysisPlan, runAnalysis, invalidatePlan, chainStatus, chainRunning: !!chain.current,
    replacingPhoto: picked?.replacing ? picked.photo : null, beginReplacement, replacePhoto,
    clearChatQuestion, resetWorkspace, dismiss, cancel, refreshDraft, invalidateDraft, check, analyze, reviewComparison, answerMeal, chat, apply, newChat, lookup, nutritionReview, previewVenue, chooseIntakePortions,
  };
}

export type DraftInference = ReturnType<typeof useDraftInference>;

function intakeDescription(reply: MealIntakeReplyV1 & ProposalShape, before: DiaryDocumentV1) {
  const { proposal, preview } = reply;
  const details = preview.metadata;
  if (proposal.kind === "mealContext") {
    const lines = ["Review the changes to your meal:"];
    for (const [key, label] of [["dishName", "Dish"], ["restaurantName", "Stated restaurant"], ["locality", "Stated locality"]] as const) {
      const old = before.metadata?.[key] ?? null, next = details?.[key] ?? null;
      if (old !== next) lines.push(`${label}: ${old ?? "not set"} → ${next ?? "cleared"}.`);
    }
    if (before.metadata?.venue && !details?.venue) lines.push("The previous public venue is no longer selected.");
    const portions = changedPortions(before, preview);
    const claim = proposal.portionReview;
    if (before.items.length !== preview.items.length || before.items.some((row, i) => row.id !== preview.items[i].id) ||
      (claim?.status === "changed" ? portions.length !== 1 || portions[0].item.id !== claim.itemId ||
        portions[0].item.portion.quantity !== claim.portion.quantity || portions[0].item.portion.unit !== claim.portion.unit : portions.length !== 0) ||
      (claim?.status === "needsPortion" && (!preview.items.some(row => row.id === claim.itemId) ||
        claim.question.code !== "need_portion" || claim.question.itemId !== claim.itemId))) throw new ApiError(502, "ai_invalid_output");
    for (const { old, item } of portions) lines.push(`${item.name}: ${formatPortion(old.portion.quantity, old.portion.unit)} → ${formatPortion(item.portion.quantity, item.portion.unit)}.`);
    lines.push(portions.length ? "No other portions changed." : "No portions changed.");
    return lines.join("\n");
  }
  const lines = ["Review the foods you described:"];
  if (proposal.kind === "initialItems") {
    if (!Array.isArray(proposal.foods) || !proposal.foods.length || proposal.foods.length > 8 || preview.items.length !== proposal.foods.length)
      throw new ApiError(502, "ai_invalid_output");
    let estimated = 0, low = 0, high = 0;
    for (const [i, food] of proposal.foods.entries()) {
      const row = preview.items[i], range = food.roughEstimate;
      lines.push(`• ${food.name} · ${formatPortion(row.portion.quantity, row.portion.unit)}${row.included ? "" : " · excluded"}`);
      if (row.food) lines.push(`  ${row.food.restaurant ? "Published menu listing" : "Generic catalog reference, not a restaurant recipe"}: ${row.food.name} · ${row.food.source.publisher} · ${row.food.source.dataset}.
  ${nutrients.map(n => `${n.label}: ${formatNutrition(row.nutrition[n.key], n.unit)}`).join(" · ")}`);
      if (range) lines.push(`  Rough model estimate${range.portionAssumption ? ` (${range.portionAssumption})` : ""}, ${row.nutritionEstimate?.source === "chat_model"
        ? "for your stated portion, not official nutrition" : "not included in the stated-only preview"}: ${["kcal", "g carbs", "g protein", "g fat"]
        .map((unit, j) => `${range.low[j]}–${range.high[j]} ${unit}`).join(" · ")}`);
      if (range && row.included) { estimated++; low += range.low[0]; high += range.high[0]; }
    }
    if (estimated) lines.push(`Rough subtotal under the assumptions above: ${low.toLocaleString()}–${high.toLocaleString()} kcal across ${estimated} of ${preview.items.filter(i => i.included).length} included foods. Not a published value or a logged total.`);
  }
  if (details?.dishName) lines.push(`Dish: ${details.dishName}`);
  if (details?.restaurantName) lines.push(`Stated restaurant: ${details.restaurantName}`);
  if (details?.locality) lines.push(`Stated locality: ${details.locality}`);
  return lines.join("\n");
}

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
  azure_not_configured: "Azure OpenAI isn’t configured. Ask the notebook operator to configure a deployment.",
  azure_misconfigured: "Azure OpenAI configuration is incomplete or invalid. Check the deployment in the model chooser for operator guidance.",
  azure_deployment_changed: "The operator’s Azure deployment changed. Check it again and review a new send.",
  azure_image_rejected: "Azure rejected the photo request. Ask the operator to check that the deployment accepts images with the configured API mode and version. No text retry or fallback was attempted.",
  azure_authentication_failed: "Azure rejected the operator credential. Ask the notebook operator to check the Azure API key.",
  azure_access_denied: "Azure denied access to the deployment. Ask the notebook operator to check permissions.",
  azure_rate_limited: "Azure reported a rate or quota limit for the operator’s deployment. Nothing was retried.",
  azure_timeout: "Azure OpenAI took too long to answer. Nothing was retried.",
  azure_unavailable: "Azure OpenAI couldn’t complete the request. Ask the operator to check the deployment, API mode and version.",
  local_model_changed: "The local model changed. Check the local model again and review a new plan. No fallback was used.",
  unsupported_image: "The server couldn’t read this image format. Export the key photo as JPEG and try again.",
  invalid_image: "The server couldn’t verify the selected still. Choose an intact copy or export the key photo as JPEG.",
  request_too_large: "The upload is too large. Try a still image up to 10 MiB and 24 megapixels.",
  invalid_proposal_token: "This review expired or can’t be applied. Request a fresh review, or edit by hand.",
  venue_area_conflict: "That branch doesn’t match the meal’s stated area. Choose a different branch or explicitly correct the locality first.",
  offline: "Can’t connect. Check your connection and keep editing by hand.",
  request_timeout: "The server didn’t answer in time. Keep editing by hand or try again.",
};

export function inferenceGuidance(code: string, fallback = "This suggestion couldn’t be completed. You can keep editing by hand.") {
  return Object.hasOwn(guidance, code) ? guidance[code] : fallback;
}

function inferenceError(error: unknown, kind: RequestKind, selection: InferenceSelection, fallback?: string) {
  if (error instanceof ApiError) {
    if (selection.provider === "github-copilot" && copilotGuidance(error.code, selection.source)) return copilotGuidance(error.code, selection.source);
    if (selection.provider === "azure-openai") {
      if (error.code === "ai_timeout") return guidance.azure_timeout;
      if (error.code === "ai_unavailable") return guidance.azure_unavailable;
      if (error.code === "ai_busy") return "The notebook is busy. No other model was tried.";
      if (error.code === "invalid_inference_selection") return "Select the operator’s exact Azure deployment and review a new request.";
      if ((kind === "photo" || kind === "second" || kind === "reviewer") && error.code === "ai_invalid_output")
        return `Azure OpenAI didn’t return a usable review. ${error.photoKind ? photoReviewHint(error.photoKind) : "Nothing was applied. Check the image-capable deployment or edit by hand."}`;
    }
    if ((kind === "photo" || kind === "second") && error.photoKind) return photoReviewHint(error.photoKind);
    if (kind === "chat" && error.status === 413) return "The note is too long. Send a shorter edit.";
    if (kind === "nutrition" && error.code === "invalid_nutrition_choice")
      return "That reference or amount doesn’t fit this food. Calculate nutrition again and choose a listed unit. Nothing was applied.";
    return inferenceGuidance(error.code, fallback);
  }
  if (error instanceof DraftInputError) return error.message;
  return fallback ?? "This suggestion couldn’t be completed. You can keep editing by hand.";
}
