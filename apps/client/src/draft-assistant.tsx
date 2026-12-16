import { Component, Fragment, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions, type TextInput } from "react-native";
import { AnalysisWorkflow } from "./analysis-workflow";
import { incomplete } from "./chat-breakdown";
import { MealChatMessage } from "./chat-message";
import { ChatWindow } from "./chat-window";
import { DraftNutritionSummary, draftSummaryReadout } from "./draft-nutrition";
import { ChoiceField } from "./choice-field";
import { ConfirmationDialog } from "./confirmation-dialog";
import type { HistoryRange } from "./diary-routes";
import { isMealBreakdownRequest, isNutritionLookupRequest, isPortionReply, mealSnapshot, portionReplyTarget } from "./draft-chat";
import { inferenceGuidance, isProposal, type answersForDraft, type ChatRequest, type DraftInference, type InferenceTool, type NutritionChoice } from "./draft-inference";
import { decimalValue, Field } from "./fields";
import type { ItemFields } from "./draft-editor-state";
import type { DiaryDraftV1, DraftChatContextV1, InferenceQuestionV1, MealMetadataV1, PublicVenueRefV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion, portionUnitLabel } from "./nutrition";
import { PhotoMatches } from "./photo-matches";
import { PhotoComparison } from "./photo-comparison";
import { ModelSettings } from "./model-settings";
import { replyLabel, selectionLabel } from "./inference-selection";
import { PhotoPicker, PhotoPreview, type PhotoAttachment } from "./photo-picker";
import { ChatProposal, ProposalReview, type ReviewActions } from "./proposal-review";
import { createThemedStyles, usePalette } from "./appearance";
import { radius, space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker, Message } from "./ui";
import { VenueChooser } from "./venue-chooser";

type Props = {
  inference: DraftInference;
  draft?: DiaryDraftV1;
  range: HistoryRange;
  answers: ReturnType<typeof answersForDraft>;
  reviewing?: InferenceTool;
  dirty: boolean;
  locked: boolean;
  blocked?: "draft" | "meal";
  tool: InferenceTool | null;
  onToolChange: (tool: InferenceTool) => void;
  preparePhotoDraft?: (signal: AbortSignal) => Promise<DiaryDraftV1>;
  prepareChatDraft: (signal: AbortSignal) => Promise<DiaryDraftV1>;
  chatNeedsSave: boolean;
  venueMetadata?: MealMetadataV1 | null;
  requestedVenueId?: string;
  onChooseVenue: (venue: PublicVenueRefV1) => void;
  launch: number;
  onApplied: (draft: DiaryDraftV1) => void;
  onPhotoChange: () => void;
  onMenuReplace: (id: string, item: ItemFields) => boolean;
  onDescribe: (description: string) => void;
  onManual: () => void;
};

const progress = {
  availability: "Checking the local model…",
  photo: "Looking at your photo. This can take up to two minutes.",
  second: "Getting one second opinion. Your first review stays here.",
  reviewer: "Asking for an advisory. Your working review won’t change.",
  chat: "Checking your meal…",
  nutrition: "Checking private food references…",
  venue: "Preparing a venue preview on this notebook…",
  apply: "Applying to the draft, not logging…",
};

export function DraftAssistant({ inference, draft, range, answers, reviewing, dirty, locked, blocked, tool, onToolChange, preparePhotoDraft,
  launch, prepareChatDraft, chatNeedsSave, venueMetadata, requestedVenueId, onChooseVenue, onApplied, onPhotoChange, onMenuReplace, onDescribe, onManual }: Props) {
  const styles = useStyles();
  const color = usePalette();
  const wide = useWindowDimensions().width >= 820;
  const [photoError, setPhotoError] = useState<string>();
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const { replacingPhoto, photoAnswer } = inference;
  const photo = inference.photo ?? replacingPhoto;
  const toolIntro = useRef<ComponentRef<typeof View>>(null);
  const workspace = useRef<ComponentRef<typeof View>>(null);
  const toolTitle = useId();
  const composer = useRef<ComponentRef<typeof TextInput>>(null);
  const focusChat = useRef<"intro" | "composer" | null>(null);
  const previousTool = useRef<InferenceTool | null>(null);
  const previousLaunch = useRef(launch);

  useLayoutEffect(() => { inference.models.clearConsent(); }, [tool, inference.models.clearConsent]);
  useEffect(() => {
    if (Platform.OS !== "web" || tool !== "chat" || !(workspace.current instanceof HTMLElement)) return;
    const panel = workspace.current;
    // Keep an active composer while pressing a chat button. WebKit can restore its pre-focus
    // scroll position on mousedown blur, moving the button away before the actual click.
    const keepCursor = (event: MouseEvent) => {
      if (event.button === 0 && document.activeElement === composer.current && event.target instanceof Element &&
          event.target.closest("button,[role=button]")) event.preventDefault();
    };
    panel.addEventListener("mousedown", keepCursor);
    return () => panel.removeEventListener("mousedown", keepCursor);
  }, [tool]);

  useEffect(() => {
    const fresh = previousTool.current !== "chat" && !inference.conversation.length && !reviewing && !inference.working;
    if (tool !== "chat") focusChat.current = null;
    else if (launch !== previousLaunch.current) focusChat.current = "composer";
    else if (previousTool.current !== "chat") focusChat.current ??= fresh ? "composer" : "intro";
    previousLaunch.current = launch;
    previousTool.current = tool;
    if (tool === "chat" && !locked && !inference.working && focusChat.current) {
      const target = focusChat.current;
      focusChat.current = null;
      if (target === "composer" && composer.current) focusInView(composer.current, fresh && wide ? "nearest" : "center");
      else focusInView(toolIntro.current);
    }
  }, [tool, launch, locked, reviewing, inference.working, inference.notice, inference.conversation.length, wide]);

  const beginReplacement = () => {
    onPhotoChange();
    setWorkflowOpen(false);
    return inference.beginReplacement();
  };
  const setAttachment = (next: PhotoAttachment | null, error?: string) => {
    if (photo || !next) setWorkflowOpen(false);
    onPhotoChange();
    inference.replacePhoto(next);
    setPhotoError(error);
  };
  // Disabling the picker itself would abort the read. Clear, close and reselect stay available.
  const pickerDisabled = locked || !!inference.working;
  const switchingDisabled = pickerDisabled || !!replacingPhoto;
  const chooseTool = (next: InferenceTool, focus = false) => {
    if (tool === next || switchingDisabled) return;
    focusChat.current = next === "chat" ? focus ? "composer" : "intro" : null;
    onToolChange(next);
  };
  const control = inference.models.forOperation(tool === "chat" ? "chat" : "photo");
  const status = control.hosted ? undefined : tool === "photo" ? inference.availability?.analyzePhoto : inference.availability?.proposeEdit;
  const disabled = switchingDisabled || !!blocked;
  const notice = inference.notice?.tool === tool || inference.notice?.tool === "all" ? inference.notice : undefined;
  const photoInChat = !!answers.chat?.fromPhoto;
  const photoProposal = photoAnswer && isProposal(photoAnswer.reply);
  const photoState = photoAnswer?.state === "pending" && photoProposal && !answers.photo ? "stale" : photoAnswer?.state;
  const photoQuestion = photoAnswer?.reply.decision === "clarification" ? photoAnswer.reply.question : null;
  const canRequest = !disabled && status?.available !== false && control.ready;
  const basis = answers.chat ?? answers.photo;
  const workingDocument = basis?.reply.preview ?? draft?.document;
  const closePhoto = () => {
    setAttachment(null);
    if (reviewing === "chat") {
      focusChat.current = "composer";
      onToolChange("chat");
    } else {
      onManual();
    }
  };
  const reviewActions = reviewing && draft && reviewing === tool ? {
    disabled,
    onApply: () => void inference.apply(reviewing, draft, (updated) => {
      onApplied(updated);
      focusChat.current = "composer";
      onToolChange("chat");
    }),
    onDismiss: () => { focusChat.current = reviewing === "chat" ? "composer" : null; inference.dismiss(reviewing, draft); },
    onPortions: reviewing === "chat" && answers.chat?.kind === "intake" && answers.chat.choices ?
      (suggested: boolean) => inference.chooseIntakePortions(draft, suggested) : undefined,
  } : undefined;
  const previewError = () => setPhotoError("This browser couldn’t preview the photo. Try a different still image.");
  const activity = inference.working && (
    <View style={styles.progress} role="status" aria-live="polite">
      <ActivityIndicator size="small" color={color.brandForeground} accessibilityElementsHidden aria-hidden />
      <View style={styles.flex}><Caption>{progress[inference.working]}</Caption></View>
      {!inference.chainRunning && inference.working !== "apply" && inference.working !== "availability" &&
        <Action variant="nav" onPress={() => {
          focusChat.current = tool === "chat" ? "composer" : null;
          inference.cancel();
        }}>Cancel request</Action>}
    </View>);

  const splitPhotoStart = wide && tool === "photo" && !photo && !workflowOpen && !reviewing;
  const renderWorkspace = (floating: boolean, windowControls: ReactNode) => (
    <View ref={workspace} testID="draft-tools" style={[tool ? styles.workspace : styles.hidden, floating && styles.floatingWorkspace]}>
      {tool && (
        <View ref={toolIntro} tabIndex={-1} aria-labelledby={toolTitle}
          style={[styles.intro, tool === "photo" && styles.photoIntro, wide && !floating && styles.introWide]}>
          {tool === "photo" && <Kicker>{`Optional · ${control.selection ? selectionLabel(control.selection) : "Choose a photo model"}`}</Kicker>}
          <View style={styles.header}>
            <Heading level={2} id={toolTitle}>{tool === "chat" ? "Meal chat" : "Add from a photo"}</Heading>
            {tool === "chat" && <View style={styles.headerActions}>
              {inference.conversation.length > 0 && <Action variant="nav" disabled={switchingDisabled}
                onPress={() => { focusChat.current = "composer"; inference.newChat(); }}>New chat</Action>}
              {windowControls}
              <Action variant="nav" disabled={switchingDisabled} onPress={() => {
                inference.models.clearConsent("chat"); onManual();
              }}>Close chat</Action>
            </View>}
          </View>
          {tool === "chat" && <Caption>Private to this tab · Not logged</Caption>}
        </View>
      )}
      <View style={[tool === "chat" ? styles.chatBench : styles.bench, splitPhotoStart && styles.split, floating && styles.floatingBench]}>
          {tool === "photo" && (
            <View style={[styles.photoLayout, splitPhotoStart && styles.left, wide && !!photo && styles.photoLayoutWide]}>
              <View style={[styles.stack, wide && !!photo && styles.left, splitPhotoStart && styles.commands]}>
                <View style={[styles.stack, splitPhotoStart && styles.capture]}>
                  <PhotoPicker hasPhoto={!!photo} disabled={pickerDisabled || photoInChat}
                    onClear={() => setAttachment(null)} onReplacing={beginReplacement} onChoose={setAttachment}>
                    <Action variant="nav" disabled={locked || photoInChat} onPress={closePhoto}>Close photo</Action>
                  </PhotoPicker>
                  <View style={styles.copy}>
                    {photo && <View role="status"><Heading level={3}>{reviewing === "photo" ? "Photo ready to review" : photoAnswer ? "Original photo" : "Photo selected"}</Heading></View>}
                    <Caption>{control.hosted ? `Choosing a photo doesn’t upload it. Approving analysis sends one sanitized image to ${control.source === "azure-openai" ? "Microsoft Azure" : "GitHub"}. Chat doesn’t send the image.`
                      : "Photo and review stay in this tab. Analyze sends the photo to the local model without keeping it. Chat doesn’t send the image."}</Caption>
                  </View>
                  {photoError && <Message error>{photoError}</Message>}
                </View>
                {!workflowOpen && reviewing !== "photo" && <View style={styles.command}><ModelSettings key="photo" control={control} disabled={switchingDisabled} /></View>}
                {reviewing === "chat" && <Message>Return to Chat to apply or dismiss the edit review before analyzing another photo.</Message>}
                {photoInChat && <Caption>Clearing or replacing this photo would discard its pending Chat edit.</Caption>}
                {photo && <PhotoMatches key={photo.previewUrl} photo={photo} range={range} disabled={disabled || !!reviewing} />}
                {/* A press begun on one photo must not activate the next one on release. */}
                <Fragment key={`actions:${inference.photo?.previewUrl}`}>
                  {!workflowOpen && photo && reviewing !== "photo" && (
                    <>
                      {!draft && preparePhotoDraft && <Caption>Analyze starts an empty, unlogged draft. The photo rows won’t be added until you apply.</Caption>}
                      {!preparePhotoDraft && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
                      <Action disabled={!canRequest || !preparePhotoDraft || reviewing === "chat"}
                        onPress={() => preparePhotoDraft && control.request(() => void inference.analyze(preparePhotoDraft))}>
                        {photoAnswer ? "Analyze photo again" : "Analyze photo"}
                      </Action>
                    </>
                  )}
                  <Action variant="nav" expanded={workflowOpen} disabled={switchingDisabled} onPress={() => {
                    inference.invalidatePlan();
                    inference.models.clearConsent();
                    setWorkflowOpen(!workflowOpen);
                    if (!workflowOpen && !inference.availability) void inference.check("photo");
                  }}>Analysis workflow</Action>
                  {workflowOpen && <AnalysisWorkflow draft={draft} prepare={preparePhotoDraft}
                    inference={inference} locked={locked} blocked={!!blocked || !!draft && dirty} onChat={() => chooseTool("chat", true)} />}
                </Fragment>
              </View>
              {photo && (
                <View style={[styles.photoMat, wide && styles.right]}>
                  <PhotoPreview key={photo.previewUrl} photo={photo} compact={!wide || !!photoAnswer} onError={previewError} />
                </View>
              )}
            </View>
          )}
          {tool === "chat" && photo && (
            <View style={styles.attachment}>
              <View style={[styles.photoMat, styles.thumbnail]}>
                <PhotoPreview key={photo.previewUrl} photo={photo} compact thumbnail onError={previewError} />
              </View>
              <View style={styles.attachmentText}>
                <Action variant="nav" disabled={switchingDisabled} onPress={() => chooseTool("photo")}>
                  {photoAnswer ? "Review original photo" : "View selected photo"}
                </Action>
                <Caption>Not sent with chat</Caption>
                {photoError && <Message error>{photoError}</Message>}
              </View>
            </View>
          )}
          <ChatEditor key={inference.thread} draft={draft} answers={answers} prepare={prepareChatDraft} needsSave={chatNeedsSave}
            visible={tool === "chat"} modelUnavailable={status?.available === false || !control.ready} fieldsLocked={locked}
            dirty={dirty} blocked={blocked} wide={wide} floating={floating} inference={inference} composer={composer} reviewActions={reviewActions} activity={activity} />
          {tool && (
            <View style={[styles.stack, splitPhotoStart && styles.startTools, tool === "chat" && wide && !floating && styles.commands]}>
          <VenueChooser key={JSON.stringify([photo?.previewUrl, draft?.draftId])}
            document={workingDocument} metadata={venueMetadata} revision={draft?.revision} nearbyPoint={photo?.nearbyPoint}
            reviewing={!!basis} requestedVenueId={requestedVenueId} disabled={disabled} onChoose={onChooseVenue} canPreview={!!draft && !dirty}
            hasMessage={!!inference.composerText} onDescribe={onDescribe} onReplace={onMenuReplace} onPreview={id => {
              if (!draft || dirty || disabled) return;
              onToolChange("chat");
              void inference.previewVenue(draft, id, basis);
            }} />
          {tool === "photo" && photoQuestion && (
            <View style={styles.copy}>
              <Caption>{`Photo response · ${replyLabel(photoAnswer.selection, photoAnswer.reply)}`}</Caption>
              {photoState === "stale" && <Caption>Original photo response · Read-only</Caption>}
              <Question question={photoQuestion} />
            </View>
          )}
          {tool === "photo" && activity}
          {status && !status.available && <Message>{inferenceGuidance(status.code)} Manual entry is below.</Message>}
          {tool === "photo" && status?.available && !inference.working && !notice?.error && <Message>Local Ollama is ready.</Message>}
          {tool === "photo" && !workflowOpen && notice && <Message error={notice.error} detail={notice.detail}>{notice.text}</Message>}
          {!control.hosted && !inference.working && (!status?.available || notice?.error) &&
            <Action variant="nav" disabled={switchingDisabled} onPress={() => void inference.check(tool)}>
              {status || notice?.error ? "Check local model again" : "Check local model"}
            </Action>}
          {tool === "photo" && photoProposal && photoState &&
            <ProposalReview answer={photoAnswer} state={photoState} actions={reviewActions} focusOnReply={!workflowOpen}
              onChat={() => chooseTool("chat", true)} chatDisabled={switchingDisabled} />}
          {tool === "photo" && !workflowOpen && draft && photo && <PhotoComparison key={photo.previewUrl} draft={draft} inference={inference}
            disabled={locked || !!replacingPhoto} blocked={dirty || !!blocked} onChat={() => chooseTool("chat", true)} />}
            </View>
          )}
      </View>
    </View>
  );
  return <ChatWindow active={tool === "chat"} launch={launch}>{renderWorkspace}</ChatWindow>;
}

type Intent = NonNullable<DraftChatContextV1["intent"]>;
const choices: { value: Intent | "auto"; label: string }[] = [
  { value: "auto", label: "Auto (from message)" },
  { value: "setPortion", label: "Change portion" }, { value: "replaceFood", label: "Replace food" },
  { value: "include", label: "Include food" }, { value: "exclude", label: "Exclude food" },
  { value: "addItem", label: "Add food" }, { value: "removeItem", label: "Remove food" },
];

type TranscriptSnapshotProps = {
  latest?: number; log: RefObject<ComponentRef<typeof ScrollView> | null>; follow: RefObject<boolean>; children: ReactNode;
};

// A queued scroll event can see the new reply's height. Snapshot the *old* bottom before React
// changes the DOM, so the layout effect follows a reader who just returned, but not one who left.
class TranscriptSnapshot extends Component<TranscriptSnapshotProps> {
  getSnapshotBeforeUpdate(previous: TranscriptSnapshotProps) {
    const node = this.props.log.current;
    if (previous.latest === this.props.latest || Platform.OS !== "web" || !(node instanceof HTMLElement)) return null;
    return node.scrollHeight - node.clientHeight - node.scrollTop <= 24;
  }
  componentDidUpdate(_previous: TranscriptSnapshotProps, _state: unknown, wasAtBottom: boolean | null) {
    if (wasAtBottom !== null) this.props.follow.current = wasAtBottom;
  }
  render() { return this.props.children; }
}

function ChatEditor({ draft, answers, visible, modelUnavailable, fieldsLocked, dirty, blocked, wide, floating, inference, composer, reviewActions, activity, prepare, needsSave }: {
  draft?: DiaryDraftV1; answers: Props["answers"]; visible: boolean; modelUnavailable: boolean; fieldsLocked: boolean;
  dirty: boolean; blocked: Props["blocked"]; wide: boolean; floating: boolean;
  inference: DraftInference; composer: RefObject<ComponentRef<typeof TextInput> | null>; reviewActions?: ReviewActions; activity: ReactNode;
  prepare: Props["prepareChatDraft"]; needsSave: boolean;
}) {
  const styles = useStyles();
  const [advanced, setAdvanced] = useState(false);
  const [sideRail, setSideRail] = useState(false);
  const [selection, setSelection] = useState<{ draftId: string; revision: number; id: string }>();
  const [intent, setIntent] = useState<Intent>();
  const message = inference.composerText;
  const unsent = useRef(message);
  const submitting = useRef(false);
  const [saveOffer, setSaveOffer] = useState<{ request: ChatRequest; display: string }>();
  const updateMessage = (text: string) => {
    unsent.current = text;
    inference.setComposerText(text);
  };
  const log = useRef<ComponentRef<typeof ScrollView>>(null);
  const atBottom = useRef(true);
  const lastOffset = useRef(0);
  const { height } = useWindowDimensions();
  const { question } = answers;
  const basis = answers.chat ?? answers.photo;
  const [submittedBasis, setSubmittedBasis] = useState<{ basis: typeof basis }>();
  useLayoutEffect(() => {
    // A staged restaurant description did not go through the text field. Send the visible text, without a prior edit target.
    if (unsent.current === message) return;
    unsent.current = message;
    setSelection(undefined); setIntent(undefined); setSubmittedBasis(undefined); setSaveOffer(undefined);
  }, [message]);
  useEffect(() => {
    setSelection(undefined); setIntent(undefined); setAdvanced(false); setSubmittedBasis(undefined); setSaveOffer(undefined);
  }, [draft?.draftId, draft?.revision, dirty, blocked]);
  useEffect(() => {
    if (!visible) setSaveOffer(undefined);
  }, [visible]);
  const rows = (basis?.reply.preview ?? draft?.document)?.items ?? [];
  const snapshot = () => mealSnapshot({
    chat: answers.chat?.reply.preview ?? undefined, photo: answers.photo?.reply.preview ?? undefined,
    saved: draft?.document, original: inference.photoAnswer?.reply.preview ?? undefined,
    dirty, stale: !!blocked,
  });
  const current = snapshot();
  const currentInfo = current.document && draftSummaryReadout(current.document, current.title, current.source === "original-photo");
  const originalOnly = inference.photoAnswer && !basis;
  const correctionBlock = blocked === "draft" ? "Reload the saved draft before asking for a correction."
    : blocked === "meal" ? "Open the current meal before asking for a correction."
      : submittedBasis && submittedBasis.basis !== basis ? "The preview changed. Edit your message for the new preview before sending it again."
        : undefined;
  const currentDraft = dirty || blocked || needsSave ? undefined : draft;
  const selected = currentDraft && selection?.draftId === currentDraft.draftId && selection.revision === currentDraft.revision
    ? rows.find((row) => row.id === selection.id) : undefined;
  const portionQuestion = question?.code === "need_portion" ? question : undefined;
  // A new topic ends implicit scope without discarding the signed review. Local breakdowns don't.
  const lastTurn = inference.conversation.findLast(entry => entry.speaker === "assistant" &&
    (entry.question || entry.proposed || entry.answerItemId !== undefined));
  const prior = portionReplyTarget(currentDraft, answers);
  const followUp = lastTurn?.speaker === "assistant" && (lastTurn.question || lastTurn.proposed || lastTurn.answerItemId === prior?.id)
    ? prior : undefined;
  const target = portionQuestion ? followUp : undefined;
  const adjusting = !intent || intent === "setPortion" ? selected ?? followUp : undefined;
  const cue = adjusting && (!message.trim() || isPortionReply(message)) ? `Adjusting ${adjusting.name}` : undefined;
  const measure = !!portionQuestion?.units?.length && (target || portionQuestion.itemId === null && intent === "addItem");
  const controlsLocked = fieldsLocked || !!inference.working;
  const correctionsDisabled = controlsLocked || !!correctionBlock || modelUnavailable;
  const notice = inference.notice?.tool === "chat" || inference.notice?.tool === "all" ? inference.notice : undefined;
  const send = (request: ChatRequest, display = request.message, allowSave = false) => {
    if (!visible || correctionsDisabled || submitting.current || !request.message) return;
    if (needsSave && !allowSave) { setSaveOffer({ request, display }); return; }
    const food = rows.find(row => row.id === request.context?.selectedItemId);
    const portion = request.context?.portion;
    inference.models.forOperation("chat").request(() => {
      const sentText = unsent.current;
      submitting.current = true;
      setSubmittedBasis({ basis });
      composer.current?.focus();
      void inference.chat(prepare, request, display, basis).then((answered) => {
        if (answered) setSelection(undefined);
        if (answered && unsent.current === sentText) {
          updateMessage("");
          setSubmittedBasis(undefined);
        }
      }).finally(() => { submitting.current = false; });
    }, `Message: “${request.message}”.${food ? ` Selected food: ${food.name}.` : ""}${portion ? ` Entered portion: ${formatPortion(portion.quantity, portion.unit)}.` : ""}`);
  };
  const lookup = inference.lookup;
  const activeLookup = !dirty && !blocked && draft && lookup && lookup.draftId === draft.draftId &&
    lookup.revision === draft.revision && lookup.basis === basis ? lookup : undefined;
  const suggestion = !activeLookup && currentDraft && answers.chat?.kind === "edit" ? answers.chat.reply.portionSuggestion : undefined;
  const calculate = (text: string, fromComposer: boolean, choice?: NutritionChoice) => {
    if (!visible || controlsLocked || submitting.current || choice && !activeLookup && suggestion?.itemId !== choice.itemId) return;
    if (!draft || dirty || blocked || current.source === "original-photo" || !choice && !current.document?.items.some(incomplete)) {
      if (inference.answerMeal(text, current) && fromComposer) { updateMessage(""); setSubmittedBasis(undefined); }
      return;
    }
    const sent = unsent.current;
    submitting.current = true;
    if (fromComposer) setSubmittedBasis({ basis });
    void inference.nutritionReview(draft, text, current, basis, choice).then((answered) => {
      if (answered && fromComposer && unsent.current === sent) { updateMessage(""); setSubmittedBasis(undefined); }
    }).finally(() => { submitting.current = false; });
  };
  const request = () => {
    const text = unsent.current.trim();
    if (!visible || controlsLocked || submitting.current || !text) return;
    if (isNutritionLookupRequest(text)) { calculate(text, true); return; }
    if (isMealBreakdownRequest(text)) {
      if (inference.answerMeal(text, snapshot())) {
        updateMessage("");
        setSubmittedBasis(undefined);
        composer.current?.focus();
      }
      return;
    }
    const selectedItemId = intent === "addItem" ? undefined : selected?.id ?? (isPortionReply(text) ? adjusting?.id : undefined);
    send({ message: text, ...(intent || selectedItemId ? { context: { intent, selectedItemId } } : {}) });
  };
  const keyboardSend = useEffectEvent(request);
  useEffect(() => {
    if (Platform.OS !== "web" || !visible) return;
    const input = composer.current;
    if (!(input instanceof HTMLTextAreaElement)) return;
    let composing = false;
    let allowLineBreak = false;
    const compositionStart = () => { composing = true; };
    const compositionEnd = () => { composing = false; };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter") return;
      allowLineBreak = event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || composing ||
        event.isComposing || event.keyCode === 229;
      if (allowLineBreak || event.defaultPrevented) return;
      event.preventDefault();
      if (!event.repeat) keyboardSend();
    };
    const resetLineBreak = () => { allowLineBreak = false; };
    // Soft keyboards may send only an input event; hardware Enter was already consumed above.
    const beforeInput = (event: InputEvent) => {
      if (event.inputType !== "insertLineBreak" && event.inputType !== "insertParagraph") return;
      if (allowLineBreak || composing || event.isComposing || !event.cancelable || event.defaultPrevented) return;
      event.preventDefault();
      keyboardSend();
    };
    input.addEventListener("keydown", keyDown);
    input.addEventListener("keyup", resetLineBreak);
    input.addEventListener("blur", resetLineBreak);
    input.addEventListener("compositionstart", compositionStart);
    input.addEventListener("compositionend", compositionEnd);
    input.addEventListener("beforeinput", beforeInput);
    return () => {
      input.removeEventListener("keydown", keyDown);
      input.removeEventListener("keyup", resetLineBreak);
      input.removeEventListener("blur", resetLineBreak);
      input.removeEventListener("compositionstart", compositionStart);
      input.removeEventListener("compositionend", compositionEnd);
      input.removeEventListener("beforeinput", beforeInput);
    };
  }, [composer, visible]);
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || !visible || globalThis.CSS?.supports("field-sizing", "content")) return;
    const input = composer.current;
    if (!(input instanceof HTMLTextAreaElement)) return;
    const fit = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(140, input.scrollHeight + 4)}px`;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = input.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (width === input.clientWidth) return;
      width = input.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(input);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [composer, visible, message]);
  const lastMessageId = inference.conversation.at(-1)?.id;
  useLayoutEffect(() => {
    if (visible && lastMessageId && atBottom.current) log.current?.scrollToEnd({ animated: false });
  }, [visible, lastMessageId]);
  useLayoutEffect(() => {
    if (visible && !atBottom.current) log.current?.scrollTo({ y: lastOffset.current, animated: false });
  }, [visible]);

  if (!visible) return null;
  const { conversation } = inference;
  const followLatest = () => { if (conversation.length && atBottom.current) log.current?.scrollToEnd({ animated: false }); };
  const originalTurn = answers.chat?.kind === "intake" ? answers.chat.choices?.reported.preview : undefined;
  const reviewEntry = answers.chat && conversation.findLast((entry) => entry.speaker === "assistant" && entry.proposed &&
    (entry.snapshot?.document === answers.chat?.reply.preview || originalTurn && entry.snapshot?.document === originalTurn));
  const review = answers.chat && reviewActions ? <ChatProposal answer={answers.chat} actions={reviewActions} expanded={!reviewEntry}
    onReference={suggestion ? (choice, text) => calculate(text, false, choice) : undefined} /> : null;
  const detailedContext = currentInfo && (!currentInfo.coveredCount || currentInfo.partial || currentInfo.ai > 0);
  const model = inference.models.forOperation("chat");
  const measuredControls = portionQuestion && measure && (
    <View style={styles.copy}>
      <Caption>{target ? `Portion question for ${target.name} · ${formatPortion(target.portion.quantity, target.portion.unit)} in ${basis ? "the preview" : "the saved draft"}. Reply with a measured amount or use these controls.`
        : "Name the food to add in the message field before reviewing this amount."}</Caption>
      <MeasuredPortion key={`${portionQuestion.itemId}:${portionQuestion.suggestedPortion?.unit}`} question={portionQuestion}
        disabled={correctionsDisabled} submitDisabled={!target && !message.trim()} wide={wide}
        onSubmit={(quantity, unit) => send({
          message: target ? String(quantity) : message.trim(),
          context: { intent: target ? "setPortion" : "addItem", ...(target ? { selectedItemId: target.id } : {}), portion: { quantity, unit } },
        }, target ? formatPortion(quantity, unit) : `${message.trim()} · ${formatPortion(quantity, unit)}`)} />
    </View>);
  return (
    <View style={[styles.stack, floating && styles.grow]} testID="meal-chat-workspace" onLayout={Platform.OS === "web" ?
      (e) => setSideRail(e.nativeEvent.layout.width >= 800) : undefined}>
      {current.document && !detailedContext && <View style={styles.context} testID="chat-draft-totals">
        <Text role="heading" aria-level={3} style={styles.contextTitle}>{current.title}</Text>
        <Caption>{current.document.items.length ? formatNutrition(current.document.totals.kcalMilli, "kcal") : "No foods in this preview"}</Caption>
      </View>}
      {detailedContext && conversation.length > 0 && <View style={styles.context}>
        <Action variant="nav" label="View current meal nutrition" onPress={() => {
          atBottom.current = false; log.current?.scrollTo({ y: 0, animated: false });
        }}>{currentInfo.facts.length ? `${currentInfo.heading} · ${currentInfo.facts[0].amount}` : currentInfo.heading}</Action>
      </View>}
      {answers.photo && !answers.chat &&
        <Caption>{`Using ${inference.reviews.selected ? "estimate B" : "estimate A"} · ${replyLabel(answers.photo.selection, answers.photo.reply)} · Not applied`}</Caption>}
      <View style={[styles.stack, sideRail && styles.chatWide, floating && styles.grow]}>
      <View style={[styles.conversationPanel, !conversation.length && styles.freshChat, sideRail && styles.chatMain, floating && styles.grow]}>
        <TranscriptSnapshot latest={lastMessageId} log={log} follow={atBottom}>
        <ScrollView ref={log} role="log" aria-label="Recent meal conversation" tabIndex={0} keyboardShouldPersistTaps="handled"
          style={[styles.chatLog, floating ? styles.floatingLog :
            { maxHeight: wide && Platform.OS === "web" ? height * 0.62 : Math.max(140, Math.min(460, height * (wide ? 0.5 : cue ? 0.35 : 0.42))) }]} contentContainerStyle={styles.thread}
          scrollEventThrottle={16}
          onScroll={({ nativeEvent: e }) => {
            const y = e.contentOffset.y;
            if (e.contentSize.height - y - e.layoutMeasurement.height <= 24) atBottom.current = true;
            // A late scroll event can see a newly appended reply's height. Only moving up
            // leaves follow mode; content growing below the viewport is not a reader gesture.
            else if (y < lastOffset.current) atBottom.current = false;
            lastOffset.current = y;
          }}
          onContentSizeChange={followLatest} onLayout={Platform.OS === "web" ? followLatest : undefined}>
          {detailedContext && current.document && <DraftNutritionSummary document={current.document} title={current.title} info={currentInfo}
            testID="chat-draft-totals" readOnly={current.source === "original-photo"} />}
          {!conversation.length && <View style={styles.welcome}>
            <Heading level={3}>{current.document?.items.length ? "What would you like to check?" : "What’s on your plate?"}</Heading>
            <Caption>{current.document?.items.length ? "Ask about calories or tell me which food looks wrong." :
              "Include portions if you know them. Restaurant and town are optional."}</Caption>
          </View>}
          {conversation.map((entry) => <Fragment key={entry.id}>
            <MealChatMessage entry={entry} canChoose={!!activeLookup && entry.speaker === "assistant" && entry.nutrition === activeLookup.details}
              disabled={controlsLocked} onUse={(choice, text) => calculate(text, false, choice)}>
              {entry.speaker === "assistant" && entry.question === portionQuestion && measuredControls}
            </MealChatMessage>
            {entry.id === reviewEntry?.id && review}
          </Fragment>)}
          {review && !reviewEntry && review}
          {measure && !conversation.some((entry) => entry.speaker === "assistant" && entry.question === portionQuestion) && measuredControls}
        </ScrollView>
        </TranscriptSnapshot>
        <View style={styles.composer} testID="meal-chat-composer">
          {activity}
          {notice && <Message error={notice.error}>{notice.text}</Message>}
          {notice?.error && submittedBasis && !correctionBlock && message.trim() &&
            <Caption>Your message is still here. Send again when you’re ready.</Caption>}
          {cue && <View role="status" aria-live="polite"><Caption>{cue}</Caption></View>}
          <Field label="Meal message" inputRef={composer} maxLength={600} editable={!fieldsLocked} multiline numberOfLines={1} autoGrow
            placeholder={rows.length ? "Ask about this meal…" : "What did you eat?"} enterKeyHint="send" submitBehavior={Platform.OS === "web" ? undefined : "submit"}
            onSubmitEditing={Platform.OS === "web" ? undefined : request}
            value={message} onChangeText={(text) => { inference.models.clearConsent("chat"); setSaveOffer(undefined); setSubmittedBasis(undefined); updateMessage(text); }} />
          <View style={styles.toolbar}>
            <Action variant="secondary" disabled={controlsLocked} onPress={() => calculate("Calculate nutrition", false)}>Calculate nutrition</Action>
            <Action onPress={request} disabled={controlsLocked || !message.trim() ||
              correctionsDisabled && !isMealBreakdownRequest(message)}>Send</Action>
          </View>
          {Platform.OS === "web" && <Caption>Enter: send · Shift+Enter: new line</Caption>}
          {originalOnly && !rows.length && <Caption>The original photo is read-only. Describe a fresh meal here without sending the image. Analyze the photo again or add and save a food for a new estimate instead.</Caption>}
          {needsSave ? <Caption>Save your manual edits to an unlogged draft before asking for a correction. Send offers you that choice; Cancel leaves them untouched.</Caption>
            : !draft && <Caption>Send starts an unlogged draft with your meal name and time. Review foods before applying.</Caption>}
          {correctionBlock && <Caption>{correctionBlock}</Caption>}
        </View>
      </View>
      <View style={[styles.stack, sideRail && styles.chatRail]}>
      <ModelSettings control={model} disabled={controlsLocked} />
      <ActionGroup>
        <Action variant="nav" selected={advanced} disabled={controlsLocked}
          onPress={() => {
            if (advanced) {
              if (intent || selected) inference.clearChatQuestion();
              setIntent(undefined);
              setSelection(undefined);
            }
            setAdvanced(!advanced);
          }}>Choose action or food</Action>
      </ActionGroup>
      {advanced && (
        <View style={[styles.stack, wide && !sideRail && styles.split]}>
          <View style={[styles.stack, wide && !sideRail && styles.right]}>
            <ChoiceField label="Action" options={choices} value={intent ?? "auto"} disabled={correctionsDisabled}
              onChange={(value) => {
                if (value !== (intent ?? "auto")) inference.clearChatQuestion();
                setIntent(value === "auto" ? undefined : value);
                if (value === "addItem") setSelection(undefined);
              }} />
          </View>
          {intent !== "addItem" && (
            <View style={[styles.stack, wide && !sideRail && styles.left]}>
              <ChoiceField label={basis ? "Preview food" : "Saved food"} value={selected?.id} placeholder="Choose a food"
                disabled={correctionsDisabled || !currentDraft || !rows.length}
                options={rows.map((row, index) => ({
                  value: row.id, label: `${index + 1}. ${row.name}${row.included ? "" : " · excluded"}`,
                }))}
                onChange={(id) => {
                  if (id !== selected?.id) inference.clearChatQuestion();
                  setSelection(currentDraft && id ? { draftId: currentDraft.draftId, revision: currentDraft.revision, id } : undefined);
                }} />
              {selected && <Caption>{basis ? "Preview" : "Saved"} portion: {formatPortion(selected.portion.quantity, selected.portion.unit)}</Caption>}
            </View>
          )}
        </View>
      )}
      <Caption>Chat uses the current meal and your new message, not the photo or transcript. Calculate nutrition never contacts a model.</Caption>
      <ConfirmationDialog open={!!saveOffer} title="Use your unsaved edits as the starting point?"
        description="Continuing saves your current manual fields to the unlogged draft before requesting a preview. Cancel to leave them untouched. A hosted model still needs a separate Send approval."
        confirmLabel="Save edits and continue" confirmVariant="primary" onCancel={() => setSaveOffer(undefined)}
        onConfirm={() => { const offer = saveOffer; setSaveOffer(undefined); if (offer) send(offer.request, offer.display, true); }} />
      </View>
      </View>
    </View>
  );
}

function Question({ question }: { question: InferenceQuestionV1 }) {
  const styles = useStyles();
  return (
    <View role="status" aria-live="polite" style={styles.question} testID="inference-question">
      <Heading level={3}>One detail to check</Heading>
      <Body>{question.message}</Body>
    </View>
  );
}

function MeasuredPortion({ question, disabled, submitDisabled, wide, onSubmit }: {
  question: InferenceQuestionV1; disabled: boolean; submitDisabled: boolean; wide: boolean;
  onSubmit: (quantity: number, unit: string) => void;
}) {
  const styles = useStyles();
  const units = question.units ?? [];
  const suggested = question.suggestedPortion && question.suggestedPortion.unit !== "unspecified" &&
    units.includes(question.suggestedPortion.unit) ? question.suggestedPortion : undefined;
  const [quantity, setQuantity] = useState(suggested ? String(suggested.quantity) : "");
  const [unit, setUnit] = useState(suggested?.unit ?? units[0]);
  const amount = decimalValue(quantity);
  const valid = amount !== undefined && amount >= 0.001 && amount <= 10_000 &&
    Math.abs(amount * 1000 - Math.round(amount * 1000)) < 0.000001;
  return (
    <View style={styles.stack}>
      <View style={[styles.stack, wide && styles.split]}>
        <View style={wide && styles.left}>
          <Field label="Measured quantity" value={quantity} onChangeText={setQuantity} inputMode="decimal" editable={!disabled}
            hint={suggested ? "Starts at the current quantity, not a conversion." : "Use a measured amount."}
            error={valid ? undefined : "Enter 0.001 to 10,000 with up to three decimal places."} />
        </View>
        <View style={wide && styles.right}>
          <ChoiceField label="Measured unit" options={units.map((value) => ({ value, label: portionUnitLabel(value) }))}
            value={unit} disabled={disabled} onChange={(value) => value && setUnit(value)} />
        </View>
      </View>
      <Action disabled={disabled || submitDisabled || !valid || !units.includes(unit)}
        onPress={() => valid && units.includes(unit) && onSubmit(amount, unit)}>Review this amount</Action>
    </View>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  workspace: { borderWidth: 1, borderColor: color.subtleStroke, borderRadius: radius.large, backgroundColor: color.neutralBackground1 },
  floatingWorkspace: { flex: 1, minHeight: 0, borderWidth: 0 },
  intro: { minWidth: 0, flexShrink: 1, gap: space.xs, padding: space.m },
  photoIntro: { backgroundColor: color.apricotBackground, borderTopLeftRadius: radius.large, borderTopRightRadius: radius.large },
  introWide: { paddingHorizontal: space.xl, paddingVertical: space.l },
  bench: { gap: space.l, padding: space.l,
    borderBottomLeftRadius: radius.large, borderBottomRightRadius: radius.large },
  startTools: { flex: 2, alignSelf: "stretch", borderLeftWidth: 1, borderColor: color.subtleStroke, paddingLeft: space.l },
  commands: { flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap" },
  command: { maxWidth: "100%", minWidth: 0 },
  capture: { width: "100%" },
  chatBench: { gap: space.m, paddingHorizontal: space.m, paddingBottom: space.m },
  floatingBench: { flex: 1, minHeight: 0, ...(Platform.OS === "web" && { overflowX: "hidden", overflowY: "auto" }) },
  grow: { flexGrow: 1 },
  chatWide: { flexDirection: "row" },
  chatMain: { flex: 1 },
  chatRail: { width: 240, alignSelf: "flex-start" },
  floatingLog: { flexBasis: 96, height: 96, flexGrow: 1 },
  header: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space.s },
  headerActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.s },
  attachment: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.s },
  attachmentText: { flex: 1, minWidth: 125, gap: 2, alignItems: "flex-start" },
  copy: { gap: space.xs, minWidth: 0 },
  stack: { gap: space.m, minWidth: 0 },
  hidden: { display: "none" },
  split: { flexDirection: "row", alignItems: "flex-start", gap: space.xl },
  photoLayout: { gap: space.l },
  photoLayoutWide: { flexDirection: "row", alignItems: "flex-start", gap: space.xl },
  left: { flex: 3 },
  right: { flex: 2 },
  photoMat: {
    justifyContent: "center", minWidth: 0, backgroundColor: color.paper, padding: space.s,
    borderRadius: radius.medium, borderWidth: 1, borderColor: color.subtleStroke,
  },
  thumbnail: { width: 64, padding: 2 },
  progress: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", padding: space.m, gap: space.s,
    backgroundColor: color.paper, borderRadius: radius.medium },
  flex: { flexGrow: 1, flexShrink: 1, minWidth: 110 },
  context: { flexDirection: "row", flexWrap: "wrap", gap: space.s, alignItems: "baseline" },
  contextTitle: { fontWeight: "600", fontSize: 14, color: color.neutralForeground1 },
  conversationPanel: { minWidth: 0, backgroundColor: color.paper, borderColor: color.subtleStroke, borderWidth: 1, borderRadius: radius.large },
  freshChat: { backgroundColor: color.brandBackground2 },
  chatLog: { minHeight: 88, flexGrow: 0 },
  thread: { gap: space.l, padding: space.m },
  welcome: { gap: space.xs },
  composer: { gap: space.s, padding: space.m, backgroundColor: color.neutralBackground1, borderTopColor: color.subtleStroke,
    borderTopWidth: 1, borderBottomLeftRadius: radius.large, borderBottomRightRadius: radius.large },
  toolbar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.s },
  question: { gap: space.xs },
}));
