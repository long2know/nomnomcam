import { useEffect, useRef, useState, type ComponentRef, type Ref } from "react";
import { ActivityIndicator, StyleSheet, Text, View, useWindowDimensions, type TextInput } from "react-native";
import { ChoiceField } from "./choice-field";
import { inferenceGuidance, isProposal, type DraftInference, type InferenceTool } from "./draft-inference";
import { decimalValue, Field } from "./fields";
import type { DiaryDraftV1, DraftChatContextV1, DraftChatInputV1, InferenceQuestionV1 } from "./generated/types.gen";
import { formatPortion, portionUnitLabel } from "./nutrition";
import { PhotoPicker, PhotoPreview, supportsPhoto, type PhotoAttachment } from "./photo-picker";
import { ProposalReview } from "./proposal-review";
import { color, radius, space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker, Message } from "./ui";

type Props = {
  inference: DraftInference;
  draft?: DiaryDraftV1;
  dirty: boolean;
  locked: boolean;
  blocked: boolean;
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

export function DraftAssistant({ inference, draft, dirty, locked, blocked, preparePhotoDraft, onApplied, onManual }: Props) {
  const wide = useWindowDimensions().width >= 820;
  const [tool, setTool] = useState<InferenceTool | null>(() => supportsPhoto && !draft?.correction ? "photo" : null);
  const [photo, setPhoto] = useState<PhotoAttachment | null>(null);
  const [photoError, setPhotoError] = useState<string>();
  const currentPhoto = useRef<PhotoAttachment | null>(null);
  const composer = useRef<ComponentRef<typeof TextInput>>(null);
  const focusChat = useRef(false);

  useEffect(() => () => currentPhoto.current?.release(), []);
  useEffect(() => {
    if (tool === "chat" && !locked && !inference.working && focusChat.current && composer.current) {
      focusChat.current = false;
      focusInView(composer.current);
    }
  }, [tool, locked, inference.working, inference.notice]);

  const setAttachment = (next: PhotoAttachment | null, error?: string) => {
    currentPhoto.current?.release();
    currentPhoto.current = next;
    setPhoto(next);
    setPhotoError(error);
  };
  const chooseTool = (next: InferenceTool | null) => {
    if (tool === next) return;
    inference.reset();
    setAttachment(null);
    focusChat.current = next === "chat" && !!draft;
    setTool(next);
  };
  const status = tool === "photo" ? inference.availability?.analyzePhoto : inference.availability?.proposeEdit;
  const activeReply = !dirty && draft && inference.answer?.draftId === draft.draftId &&
    inference.answer.reply.baseRevision === draft.revision && inference.answer.reply;
  const reviewing = !!activeReply && isProposal(activeReply);
  const disabled = locked || blocked || !!inference.working;
  const question = activeReply && activeReply.decision === "clarification" ? activeReply.question : null;
  const canRequest = !disabled && status?.available !== false;
  const closePhoto = () => { chooseTool(null); onManual(); };

  return (
    <View testID="draft-tools" style={styles.workspace}>
      <View style={[styles.masthead, wide && styles.mastheadWide]}>
        <View style={styles.intro}>
          <Kicker>Optional · Local Ollama beta</Kicker>
          <Heading level={2}>{tool === "chat" ? "Chat about this meal" : "Add from a photo"}</Heading>
          <Body>{tool === "chat" ? "Ask for one change to one food in your draft."
            : "Take or upload a photo, review the foods, then chat to correct one item."}</Body>
        </View>
        <ActionGroup>
          {supportsPhoto && tool !== "photo" && <Action variant="secondary"
            disabled={locked} onPress={() => chooseTool("photo")}>Use a photo</Action>}
          {tool !== "chat" && <Action variant="secondary"
            disabled={locked} onPress={() => chooseTool("chat")}>Chat about this meal</Action>}
          <Action variant="secondary" disabled={locked} onPress={onManual}>Manual entry</Action>
        </ActionGroup>
      </View>
      {tool && (
        <View style={styles.bench}>
          {tool === "photo" ? (
            <View style={[styles.photoLayout, wide && styles.photoLayoutWide]}>
              <View style={[styles.stack, wide && styles.left]}>
                <PhotoPicker hasPhoto={!!photo} disabled={locked || !!inference.working}
                  onClear={() => { inference.reset(); setAttachment(null); }}
                  onChoose={(next, error) => { inference.reset(); setAttachment(next, error); }}>
                  <Action variant="nav" disabled={locked} onPress={closePhoto}>Close photo</Action>
                </PhotoPicker>
                <View style={styles.copy}>
                  {photo && <View role="status"><Heading level={3}>{reviewing ? "Photo ready to review" : "Photo selected"}</Heading></View>}
                  <Caption>{reviewing ? "This preview clears when you apply or leave."
                    : "The photo stays in this tab until Analyze. The server uses this notebook’s local model and doesn’t store the photo."}</Caption>
                  {!photo && <Caption>Take photo uses your camera when supported, or opens a picker. To paste a copied image, use Paste photo or press Ctrl+V or Command+V outside text fields. JPEG, PNG or WebP up to 10 MB and 24 MP.</Caption>}
                </View>
                {photoError && <Message error>{photoError}</Message>}
                {photo && !reviewing && (
                  <>
                    {!draft && preparePhotoDraft && <Caption>Analyze starts an empty, unlogged draft. The photo rows won’t be added until you apply.</Caption>}
                    {!preparePhotoDraft && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
                    <Action disabled={!canRequest || !preparePhotoDraft}
                      onPress={() => preparePhotoDraft && void inference.analyze(photo, preparePhotoDraft)}>Analyze photo</Action>
                  </>
                )}
              </View>
              {(photo || wide) && (
                <View style={[styles.photoMat, wide && styles.right]}>
                  {photo ? <PhotoPreview key={photo.previewUrl} photo={photo} compact={!wide || reviewing}
                    onError={() => setPhotoError("This browser couldn’t preview the photo. Try a different still image.")} /> : <PhotoMat />}
                </View>
              )}
            </View>
          ) : (
            <ChatEditor key={`${draft?.revision}:${dirty}:${blocked}`} draft={draft} question={question}
              disabled={!canRequest || dirty} fieldsLocked={locked} dirty={dirty} reviewing={reviewing} wide={wide}
              inference={inference} composer={composer} />
          )}
          {tool === "photo" && question && <Question question={question} />}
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
          {status?.available && !inference.working && !inference.notice?.error && <Message>Local Ollama is ready.</Message>}
          {tool === "photo" && inference.notice && <Message error={inference.notice.error}>{inference.notice.text}</Message>}
          {!inference.working && (!status?.available || inference.notice?.error) &&
            <Action variant="nav" disabled={locked} onPress={() => void inference.check()}>
              {status || inference.notice?.error ? "Check local model again" : "Check local model"}
            </Action>}
          {reviewing && draft && inference.answer && (
            <ProposalReview answer={inference.answer} draft={draft} disabled={disabled}
              onApply={() => void inference.apply(draft, (updated) => {
                onApplied(updated);
                setAttachment(null);
                focusChat.current = true;
                setTool("chat");
              })}
              onDismiss={() => { focusChat.current = tool === "chat"; inference.dismiss(); }} />
          )}
        </View>
      )}
    </View>
  );
}

function PhotoMat() {
  return (
    <View aria-hidden style={styles.placeholder}>
      <View style={styles.crop}>
        <View style={[styles.corner, styles.topLeft]} />
        <View style={[styles.corner, styles.topRight]} />
        <View style={[styles.corner, styles.bottomLeft]} />
        <View style={[styles.corner, styles.bottomRight]} />
        <View style={styles.plate}><View style={styles.plateCenter} /></View>
      </View>
      <Text style={styles.matLabel}>PHOTO STAYS IN THIS TAB</Text>
    </View>
  );
}

type Intent = NonNullable<DraftChatContextV1["intent"]>;
type ChatRequest = Omit<DraftChatInputV1, "baseRevision">;
const choices: { value: Intent | "auto"; label: string }[] = [
  { value: "auto", label: "Auto (from message)" },
  { value: "setPortion", label: "Change portion" }, { value: "replaceFood", label: "Replace food" },
  { value: "include", label: "Include food" }, { value: "exclude", label: "Exclude food" },
  { value: "addItem", label: "Add food" }, { value: "removeItem", label: "Remove food" },
];

function ChatEditor({ draft, question, disabled, fieldsLocked, dirty, reviewing, wide, inference, composer }: {
  draft?: DiaryDraftV1; question: InferenceQuestionV1 | null; disabled: boolean; fieldsLocked: boolean;
  dirty: boolean; reviewing: boolean; wide: boolean; inference: DraftInference; composer: Ref<ComponentRef<typeof TextInput>>;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [intent, setIntent] = useState<Intent>();
  const [message, setMessage] = useState("");
  const [sent, setSent] = useState<string>();
  const rows = draft?.document.items ?? [];
  const selected = rows.find((row) => row.id === selectedId);
  const target = rows.find((row) => row.id === question?.itemId);
  const measure = question?.code === "need_portion" && !!question.units?.length &&
    (target || question.itemId === null && intent === "addItem");
  const controlsLocked = fieldsLocked || !!inference.working || reviewing;
  const send = (request: ChatRequest, display = request.message) => {
    if (!draft || disabled || controlsLocked || !request.message) return;
    setSent(display);
    setMessage("");
    void inference.chat(draft, request);
  };
  const request = () => {
    const selectedItemId = intent === "addItem" ? undefined : selected?.id;
    send({ message: message.trim(), ...(intent || selectedItemId ? { context: { intent, selectedItemId } } : {}) });
  };
  const resetScope = () => {
    inference.reset();
    setSent(undefined);
  };

  return (
    <View style={styles.stack}>
      <Caption>The server uses your saved draft and note for the edit, not the photo. This exchange stays in this tab, with no saved chat history.</Caption>
      {sent && (
        <View style={styles.exchange} testID="meal-chat-you">
          <Kicker>You</Kicker>
          <Body>{sent}</Body>
        </View>
      )}
      {(question || inference.notice) && (
        <View style={styles.exchange} testID="meal-chat-assistant">
          <Kicker>Assistant</Kicker>
          {question ? <Question question={question} /> :
            <Message error={inference.notice?.error}>{inference.notice?.text}</Message>}
          {question && measure && (
            <>
              <Caption>{target ? `${target.name} · ${formatPortion(target.portion.quantity, target.portion.unit)} saved`
                : "Name the food to add in the message field before reviewing this amount."}</Caption>
              <MeasuredPortion question={question} disabled={disabled} submitDisabled={!target && !message.trim()} wide={wide}
                onSubmit={(quantity, unit) => send({
                  message: target ? String(quantity) : message.trim(),
                  context: {
                    intent: target ? "setPortion" : "addItem",
                    ...(target ? { selectedItemId: target.id } : {}),
                    portion: { quantity, unit },
                  },
                }, target ? formatPortion(quantity, unit) : `${message.trim()} · ${formatPortion(quantity, unit)}`)} />
            </>
          )}
        </View>
      )}
      {!draft ? <Message>Apply a photo review or save an unlogged draft to chat about this meal.</Message> : !reviewing && (
        <View style={styles.stack}>
          <Field label="Meal message" inputRef={composer} maxLength={600} editable={!controlsLocked} multiline
            placeholder="It was two serving spoons of rice, not a cup."
            value={message} onChangeText={setMessage} />
          {dirty && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
          <ActionGroup>
            <Action onPress={request} disabled={disabled || !message.trim()}>Send</Action>
            <Action variant="secondary" selected={advanced} disabled={controlsLocked}
              onPress={() => {
                if (advanced) {
                  if (intent || selected) resetScope();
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
                    if (value !== (intent ?? "auto")) resetScope();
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
                      if (id !== selectedId) resetScope();
                      setSelectedId(id);
                    }} />
                  {selected && <Caption>Saved portion: {formatPortion(selected.portion.quantity, selected.portion.unit)}</Caption>}
                </View>
              )}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

function Question({ question }: { question: InferenceQuestionV1 }) {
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

const styles = StyleSheet.create({
  workspace: { borderWidth: 1, borderColor: color.subtleStroke, borderRadius: radius.large, backgroundColor: color.neutralBackground1 },
  masthead: { gap: space.m, padding: space.l },
  mastheadWide: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: space.xl, gap: space.xl },
  intro: { minWidth: 0, flexShrink: 1, maxWidth: 530, gap: space.xs },
  bench: { gap: space.l, padding: space.l, backgroundColor: color.paper, borderTopWidth: 1, borderColor: color.subtleStroke,
    borderBottomLeftRadius: radius.large, borderBottomRightRadius: radius.large },
  copy: { gap: space.xs, minWidth: 0 },
  stack: { gap: space.m, minWidth: 0 },
  split: { flexDirection: "row", alignItems: "flex-start", gap: space.xl },
  photoLayout: { gap: space.l },
  photoLayoutWide: { flexDirection: "row", alignItems: "flex-start", gap: space.xl },
  left: { flex: 3 },
  right: { flex: 2 },
  photoMat: {
    justifyContent: "center", minWidth: 0, backgroundColor: color.brandBackground2, padding: space.s,
    borderRadius: radius.medium, borderWidth: 1, borderColor: color.subtleStroke,
  },
  placeholder: { alignItems: "center", justifyContent: "center", paddingVertical: space.m, minHeight: 112, gap: space.s },
  crop: { width: 80, height: 66, alignItems: "center", justifyContent: "center" },
  corner: { position: "absolute", width: 16, height: 16, borderColor: color.brandForeground },
  topLeft: { top: 0, left: 0, borderTopWidth: 2, borderLeftWidth: 2, borderTopLeftRadius: radius.medium },
  topRight: { top: 0, right: 0, borderTopWidth: 2, borderRightWidth: 2, borderTopRightRadius: radius.medium },
  bottomLeft: { bottom: 0, left: 0, borderBottomWidth: 2, borderLeftWidth: 2, borderBottomLeftRadius: radius.medium },
  bottomRight: { bottom: 0, right: 0, borderBottomWidth: 2, borderRightWidth: 2, borderBottomRightRadius: radius.medium },
  plate: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: color.brandForeground },
  plateCenter: { width: 28, height: 28, borderRadius: 14, borderWidth: 1, borderColor: color.brandForeground },
  matLabel: { fontSize: 10, fontWeight: "700", color: color.brandForeground, letterSpacing: 0.85, textAlign: "center" },
  progress: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", padding: space.m, gap: space.s,
    backgroundColor: color.brandBackground2, borderRadius: radius.medium },
  flex: { flexGrow: 1, flexShrink: 1, minWidth: 110 },
  exchange: { padding: space.m, gap: space.s, borderRadius: radius.medium, backgroundColor: color.brandBackground2 },
  question: { gap: space.xs },
});
