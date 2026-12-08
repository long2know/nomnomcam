import { useEffect, useRef, useState, type ComponentRef, type Ref } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, View, useWindowDimensions, type TextInput } from "react-native";
import { ChoiceField } from "./choice-field";
import { NutritionSummary } from "./diary";
import { inferenceGuidance, isProposal, type answersForDraft, type DraftInference, type InferenceTool } from "./draft-inference";
import { decimalValue, Field } from "./fields";
import type { DiaryDraftV1, DraftChatContextV1, DraftChatInputV1, InferenceQuestionV1 } from "./generated/types.gen";
import { formatPortion, portionUnitLabel } from "./nutrition";
import { PhotoPicker, PhotoPreview, supportsPhoto, type PhotoAttachment } from "./photo-picker";
import { ProposalReview } from "./proposal-review";
import { createThemedStyles, usePalette } from "./appearance";
import { radius, space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker, Message } from "./ui";

type Props = {
  inference: DraftInference;
  draft?: DiaryDraftV1;
  answers: ReturnType<typeof answersForDraft>;
  reviewing?: InferenceTool;
  dirty: boolean;
  locked: boolean;
  blocked: boolean;
  manualFirst: boolean;
  preparePhotoDraft?: (signal: AbortSignal) => Promise<DiaryDraftV1>;
  onApplied: (draft: DiaryDraftV1) => void;
  onManual: () => void;
};

const progress = {
  availability: "Checking the local model…",
  photo: "Looking at your photo. This can take up to two minutes.",
  chat: "Checking the requested edit…",
  apply: "Applying to the draft, not logging…",
};

export function DraftAssistant({ inference, draft, answers, reviewing, dirty, locked, blocked, manualFirst, preparePhotoDraft, onApplied, onManual }: Props) {
  const styles = useStyles();
  const color = usePalette();
  const wide = useWindowDimensions().width >= 820;
  const [tool, setTool] = useState<InferenceTool | null>(() => supportsPhoto && !draft?.correction && !manualFirst ? "photo" : null);
  const [photoError, setPhotoError] = useState<string>();
  const { photo, photoAnswer } = inference;
  const toolIntro = useRef<ComponentRef<typeof View>>(null);
  const composer = useRef<ComponentRef<typeof TextInput>>(null);
  const focusChat = useRef(false);

  useEffect(() => {
    if (tool === "chat" && !locked && !inference.working && focusChat.current) {
      focusChat.current = false;
      if (reviewing !== "chat") focusInView(composer.current ?? toolIntro.current);
    }
  }, [tool, locked, reviewing, inference.working, inference.notice]);

  const setAttachment = (next: PhotoAttachment | null, error?: string) => {
    inference.replacePhoto(next);
    setPhotoError(error);
  };
  const switchingDisabled = locked || !!inference.working;
  const chooseTool = (next: InferenceTool, focus = false) => {
    if (tool === next || switchingDisabled) return;
    focusChat.current = next === "chat" && focus;
    setTool(next);
  };
  const status = tool === "photo" ? inference.availability?.analyzePhoto : inference.availability?.proposeEdit;
  const disabled = switchingDisabled || blocked;
  const notice = inference.notice?.tool === tool ? inference.notice : undefined;
  const photoState = photoAnswer?.state === "pending" && !answers.photo ? "stale" : photoAnswer?.state;
  const photoProposal = photoAnswer && isProposal(photoAnswer.reply);
  const photoQuestion = photoAnswer?.reply.decision === "clarification" ? photoAnswer.reply.question : null;
  const chatQuestion = answers.chat?.reply.decision === "clarification" ? answers.chat.reply.question : null;
  const canRequest = !disabled && status?.available !== false;
  const closePhoto = () => {
    setAttachment(null);
    if (reviewing === "chat") {
      focusChat.current = true;
      setTool("chat");
    } else {
      setTool(null);
      onManual();
    }
  };
  const reviewActions = reviewing && draft && reviewing === tool ? {
    disabled,
    onApply: () => void inference.apply(reviewing, draft, (updated) => {
      onApplied(updated);
      focusChat.current = true;
      setTool("chat");
    }),
    onDismiss: () => { focusChat.current = reviewing === "chat"; inference.dismiss(reviewing); },
  } : undefined;
  const previewError = () => setPhotoError("This browser couldn’t preview the photo. Try a different still image.");

  return (
    <View testID="draft-tools" style={styles.workspace}>
      <View style={[styles.masthead, wide && styles.mastheadWide]}>
        <View ref={toolIntro} tabIndex={-1} style={styles.intro}>
          <Kicker>Optional · Local Ollama beta</Kicker>
          <Heading level={2}>{tool === "chat" ? "Chat about this meal" : tool === "photo" ? "Add from a photo" : "Meal assistant"}</Heading>
          <Caption>{tool === "chat" ? "Describe one correction to one food at a time."
            : "Review suggested foods before applying them to your draft."}</Caption>
        </View>
        <ActionGroup>
          {supportsPhoto && tool !== "photo" && !photo && <Action variant="secondary"
            disabled={switchingDisabled} onPress={() => chooseTool("photo")}>Use a photo</Action>}
          <Action variant="secondary" selected={tool === "chat"}
            disabled={switchingDisabled} onPress={() => chooseTool("chat")}>Chat about this meal</Action>
          <Action variant="secondary" disabled={locked} onPress={onManual}>Manual entry</Action>
        </ActionGroup>
      </View>
      {tool && (
        <View style={styles.bench}>
          {tool === "photo" && (
            <View style={[styles.photoLayout, wide && !!photo && styles.photoLayoutWide]}>
              <View style={[styles.stack, wide && !!photo && styles.left]}>
                <PhotoPicker hasPhoto={!!photo} disabled={switchingDisabled}
                  onClear={() => setAttachment(null)} onChoose={setAttachment}>
                  <Action variant="nav" disabled={locked} onPress={closePhoto}>Close photo</Action>
                </PhotoPicker>
                <View style={styles.copy}>
                  {photo && <View role="status"><Heading level={3}>{reviewing === "photo" ? "Photo ready to review" : photoAnswer ? "Original photo" : "Photo selected"}</Heading></View>}
                  <Caption>The photo and its review stay in this tab while you edit. Only Analyze sends the photo to the notebook’s local model. The server doesn’t store the photo.</Caption>
                  {!photo && <Caption>Take photo opens a picker if capture isn’t available. Paste with Ctrl+V or Command+V outside a text field. JPEG, PNG or WebP up to 10 MB and 24 MP.</Caption>}
                </View>
                {photoError && <Message error>{photoError}</Message>}
                {reviewing === "chat" && <Message>Return to Chat to apply or dismiss the edit review before analyzing another photo.</Message>}
                {photo && reviewing !== "photo" && (
                  <>
                    {!draft && preparePhotoDraft && <Caption>Analyze starts an empty, unlogged draft. The photo rows won’t be added until you apply.</Caption>}
                    {!preparePhotoDraft && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
                    <Action disabled={!canRequest || !preparePhotoDraft || reviewing === "chat"}
                      onPress={() => preparePhotoDraft && void inference.analyze(preparePhotoDraft)}>
                      {photoAnswer ? "Analyze photo again" : "Analyze photo"}
                    </Action>
                  </>
                )}
              </View>
              {photo && (
                <View style={[styles.photoMat, wide && styles.right]}>
                  <PhotoPreview key={photo.previewUrl} photo={photo} compact={!wide || !!photoAnswer} onError={previewError} />
                </View>
              )}
            </View>
          )}
          {(tool === "chat" || photo) && (
            <View style={tool === "chat" ? styles.stack : styles.hidden}>
              {tool === "chat" && photo && (
                <View style={[styles.stack, wide && styles.split]}>
                  <View style={[styles.photoMat, styles.thumbnail]}>
                    <PhotoPreview key={photo.previewUrl} photo={photo} compact onError={previewError} />
                  </View>
                  <View style={[styles.copy, wide && styles.left]}>
                    <Caption>Photo reference · Only in this tab. The image is not sent with chat.</Caption>
                    <Action variant="secondary" disabled={switchingDisabled} onPress={() => chooseTool("photo")}>
                      {photoAnswer ? "Review original photo" : "View selected photo"}
                    </Action>
                    {photoError && <Message error>{photoError}</Message>}
                  </View>
                </View>
              )}
              <ChatEditor key={`${draft?.draftId}:${draft?.revision}:${dirty}:${blocked}`} draft={draft} question={chatQuestion}
                disabled={!canRequest || dirty} fieldsLocked={locked} dirty={dirty} blocked={blocked} reviewing={reviewing === "chat"}
                pendingPhoto={reviewing === "photo"} wide={wide} inference={inference} composer={composer} />
            </View>
          )}
          {tool === "photo" && photoQuestion && (
            <View style={styles.copy}>
              {photoState === "stale" && <Caption>Original photo response · Read-only</Caption>}
              <Question question={photoQuestion} />
            </View>
          )}
          {inference.working && (
            <View style={styles.progress} role="status" aria-live="polite">
              <ActivityIndicator size="small" color={color.brandForeground} accessibilityElementsHidden aria-hidden />
              <View style={styles.flex}><Caption>{progress[inference.working]}</Caption></View>
              {(inference.working === "photo" || inference.working === "chat") &&
                <Action variant="secondary" onPress={() => {
                  focusChat.current = tool === "chat";
                  inference.cancel();
                }}>Cancel request</Action>}
            </View>
          )}
          {status && !status.available && <Message>{inferenceGuidance(status.code)} Manual entry is below.</Message>}
          {status?.available && !inference.working && !notice?.error && <Message>Local Ollama is ready.</Message>}
          {tool === "photo" && notice && <Message error={notice.error}>{notice.text}</Message>}
          {!inference.working && (!status?.available || notice?.error) &&
            <Action variant="nav" disabled={locked} onPress={() => void inference.check(tool)}>
              {status || notice?.error ? "Check local model again" : "Check local model"}
            </Action>}
          {tool === "photo" && photoProposal && photoState &&
            <ProposalReview answer={photoAnswer} state={photoState} actions={reviewActions}
              onChat={() => chooseTool("chat", true)} chatDisabled={switchingDisabled} />}
          {tool === "chat" && answers.chat && draft && reviewActions &&
            <ProposalReview answer={answers.chat} draft={draft} actions={reviewActions} />}
        </View>
      )}
    </View>
  );
}

type Intent = NonNullable<DraftChatContextV1["intent"]>;
type ChatRequest = Omit<DraftChatInputV1, "baseRevision">;
// Only an amount by itself inherits the live question's row. The server interprets the amount and unit.
const portionReply = /^(?:\d{1,5}(?:\.\d{1,3})?|\d{1,3}\/\d{1,3}|half|one|two|three)\s+(?:an?\s+)?(?:g|grams?|cups?|cup_cooked|tablespoons?|tbsp(?:_cooked)?|teaspoons?|tsp|pieces?|portions?)\.?$/i;
const choices: { value: Intent | "auto"; label: string }[] = [
  { value: "auto", label: "Auto (from message)" },
  { value: "setPortion", label: "Change portion" }, { value: "replaceFood", label: "Replace food" },
  { value: "include", label: "Include food" }, { value: "exclude", label: "Exclude food" },
  { value: "addItem", label: "Add food" }, { value: "removeItem", label: "Remove food" },
];

function ChatEditor({ draft, question, disabled, fieldsLocked, dirty, blocked, reviewing, pendingPhoto, wide, inference, composer }: {
  draft?: DiaryDraftV1; question: InferenceQuestionV1 | null; disabled: boolean; fieldsLocked: boolean;
  dirty: boolean; blocked: boolean; reviewing: boolean; pendingPhoto: boolean; wide: boolean;
  inference: DraftInference; composer: Ref<ComponentRef<typeof TextInput>>;
}) {
  const styles = useStyles();
  const [advanced, setAdvanced] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [intent, setIntent] = useState<Intent>();
  const [message, setMessage] = useState("");
  const log = useRef<ComponentRef<typeof ScrollView>>(null);
  const rows = draft?.document.items ?? [];
  const selected = rows.find((row) => row.id === selectedId);
  const portionQuestion = question?.code === "need_portion" && !!question.units?.length ? question : undefined;
  const target = rows.find((row) => row.id === portionQuestion?.itemId);
  const measure = !!portionQuestion && (target || portionQuestion.itemId === null && intent === "addItem");
  const controlsLocked = fieldsLocked || !!inference.working || reviewing;
  const notice = inference.notice?.tool === "chat" ? inference.notice : undefined;
  const send = (request: ChatRequest, display = request.message) => {
    if (!draft || disabled || controlsLocked || pendingPhoto || !request.message) return;
    setMessage("");
    void inference.chat(draft, request, display);
  };
  const request = () => {
    const text = message.trim();
    const followUpTarget = !intent && target && portionReply.test(text) ? target.id : undefined;
    const selectedItemId = intent === "addItem" ? undefined : selected?.id ?? followUpTarget;
    send({ message: text, ...(intent || selectedItemId ? { context: { intent, selectedItemId } } : {}) });
  };

  return (
    <View style={styles.stack}>
      <Caption>The server uses your saved draft and note for the edit, not the photo. Recent messages stay in this editor tab; they aren’t saved or sent as history.</Caption>
      <Caption>Apply to draft updates the saved meal for your next message. It doesn’t log a meal.</Caption>
      {inference.conversation.length > 0 && (
        <ScrollView ref={log} role="log" aria-label="Recent meal conversation" tabIndex={0}
          style={styles.chatLog} contentContainerStyle={styles.stack}
          onContentSizeChange={() => log.current?.scrollToEnd({ animated: false })}>
          {inference.conversation.map((entry, index) => (
            <View key={entry.id} style={styles.exchange} testID={`meal-chat-${entry.speaker}`}>
              <Kicker>{entry.speaker === "you" ? "You" : "Assistant"}</Kicker>
              {question && entry.speaker === "assistant" && index === inference.conversation.length - 1
                ? <Question question={question} /> : <Body>{entry.text}</Body>}
            </View>
          ))}
        </ScrollView>
      )}
      {notice && <Message error={notice.error}>{notice.text}</Message>}
      {pendingPhoto && <Message>Apply or dismiss the photo review before sending a chat correction.</Message>}
      {portionQuestion && measure && !pendingPhoto && (
        <View style={styles.exchange}>
          <Caption>{target ? `Portion question for ${target.name} · ${formatPortion(target.portion.quantity, target.portion.unit)} saved. Reply with a measured amount or use these controls.`
            : "Name the food to add in the message field before reviewing this amount."}</Caption>
          <MeasuredPortion question={portionQuestion} disabled={disabled} submitDisabled={!target && !message.trim()} wide={wide}
            onSubmit={(quantity, unit) => send({
              message: target ? String(quantity) : message.trim(),
              context: {
                intent: target ? "setPortion" : "addItem",
                ...(target ? { selectedItemId: target.id } : {}),
                portion: { quantity, unit },
              },
            }, target ? formatPortion(quantity, unit) : `${message.trim()} · ${formatPortion(quantity, unit)}`)} />
        </View>
      )}
      {!draft ? <Message>Apply a photo review or save an unlogged draft to chat about this meal.</Message> : !reviewing && !pendingPhoto && (
        <View style={styles.stack}>
          <Field label="Meal message" inputRef={composer} maxLength={600} editable={!controlsLocked} multiline
            hint="For example: “The Thai basil leaves are actually cilantro.”"
            value={message} onChangeText={setMessage} />
          {dirty && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
          <ActionGroup>
            <Action onPress={request} disabled={disabled || !message.trim()}>Send</Action>
            <Action variant="secondary" selected={advanced} disabled={controlsLocked}
              onPress={() => {
                if (advanced) {
                  if (intent || selected) inference.resetChat();
                  setIntent(undefined);
                  setSelectedId(undefined);
                }
                setAdvanced(!advanced);
              }}>Choose action or food</Action>
          </ActionGroup>
          {advanced && (
            <View style={[styles.stack, wide && styles.split]}>
              <View style={[styles.stack, wide && styles.right]}>
                <ChoiceField label="Action" options={choices} value={intent ?? "auto"} disabled={controlsLocked}
                  onChange={(value) => {
                    if (value !== (intent ?? "auto")) inference.resetChat();
                    setIntent(value === "auto" ? undefined : value);
                    if (value === "addItem") setSelectedId(undefined);
                  }} />
              </View>
              {intent !== "addItem" && (
                <View style={[styles.stack, wide && styles.left]}>
                  <ChoiceField label="Saved food" value={selected?.id} placeholder="Choose a saved row"
                    disabled={controlsLocked || !rows.length}
                    options={rows.map((row, index) => ({
                      value: row.id, label: `${index + 1}. ${row.name}${row.included ? "" : " · excluded"}`,
                    }))}
                    onChange={(id) => {
                      if (id !== selectedId) inference.resetChat();
                      setSelectedId(id);
                    }} />
                  {selected && <Caption>Saved portion: {formatPortion(selected.portion.quantity, selected.portion.unit)}</Caption>}
                </View>
              )}
            </View>
          )}
          {draft && !pendingPhoto && !dirty && !blocked && (
            <View style={styles.copy}>
              <NutritionSummary title="Current saved draft totals" nutrition={draft.document.totals} testID="chat-draft-totals" flat announce />
              <Caption>The app calculates nutrition for catalog foods. For unknown foods, choose a catalog match or enter nutrition by hand.</Caption>
              {rows.some((row) => row.included && Object.values(row.nutrition).some((amount) => amount === null)) &&
                <Caption>Unknowns aren’t zero. Add nutrition or exclude those foods before logging.</Caption>}
            </View>
          )}
        </View>
      )}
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
  const [quantity, setQuantity] = useState(question.suggestedPortion ? String(question.suggestedPortion.quantity) : "");
  const [unit, setUnit] = useState(question.suggestedPortion && units.includes(question.suggestedPortion.unit)
    ? question.suggestedPortion.unit : units[0]);
  const amount = decimalValue(quantity);
  const valid = amount !== undefined && amount >= 0.001 && amount <= 10_000 &&
    Math.abs(amount * 1000 - Math.round(amount * 1000)) < 0.000001;
  return (
    <View style={styles.stack}>
      <View style={[styles.stack, wide && styles.split]}>
        <View style={wide && styles.left}>
          <Field label="Measured quantity" value={quantity} onChangeText={setQuantity} inputMode="decimal" editable={!disabled}
            hint={question.suggestedPortion ? "Starts at the saved quantity, not a conversion." : "Use a measured amount."}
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
  masthead: { gap: space.m, padding: space.l },
  mastheadWide: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: space.xl, gap: space.xl },
  intro: { minWidth: 0, flexShrink: 1, maxWidth: 530, gap: space.xs },
  bench: { gap: space.l, padding: space.l, borderTopWidth: 1, borderColor: color.subtleStroke,
    borderBottomLeftRadius: radius.large, borderBottomRightRadius: radius.large },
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
  thumbnail: { width: "100%", maxWidth: 240 },
  progress: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", padding: space.m, gap: space.s,
    backgroundColor: color.paper, borderRadius: radius.medium },
  flex: { flexGrow: 1, flexShrink: 1, minWidth: 110 },
  chatLog: { maxHeight: 240, flexGrow: 0 },
  exchange: { padding: space.m, gap: space.s, borderRadius: radius.medium, backgroundColor: color.paper },
  question: { gap: space.xs },
}));
