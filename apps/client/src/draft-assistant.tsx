import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ChoiceField } from "./choice-field";
import { inferenceGuidance, isProposal, type DraftInference, type InferenceTool } from "./draft-inference";
import { decimalValue, Field } from "./fields";
import type { DiaryDraftV1, DraftChatContextV1, DraftChatInputV1, InferenceQuestionV1 } from "./generated/types.gen";
import { formatPortion, portionUnitLabel } from "./nutrition";
import { PhotoPicker, PhotoPreview, supportsPhoto, type PhotoAttachment } from "./photo-picker";
import { ProposalReview } from "./proposal-review";
import { color, radius, space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Heading, Kicker, Message } from "./ui";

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
  const [tool, setTool] = useState<InferenceTool | null>(null);
  const [photo, setPhoto] = useState<PhotoAttachment | null>(null);
  const [photoError, setPhotoError] = useState<string>();
  const currentPhoto = useRef<PhotoAttachment | null>(null);

  useEffect(() => () => currentPhoto.current?.release(), []);

  const setAttachment = (next: PhotoAttachment | null, error?: string) => {
    currentPhoto.current?.release();
    currentPhoto.current = next;
    setPhoto(next);
    setPhotoError(error);
  };
  const chooseTool = (next: InferenceTool) => {
    inference.reset();
    setAttachment(null);
    setTool(tool === next ? null : next);
    if (tool !== next && !inference.availability) void inference.check();
  };
  const status = tool === "photo" ? inference.availability?.analyzePhoto : inference.availability?.proposeEdit;
  const activeReply = !dirty && draft && inference.answer?.draftId === draft.draftId &&
    inference.answer.reply.baseRevision === draft.revision && inference.answer.reply;
  const reviewing = !!activeReply && isProposal(activeReply);
  const disabled = locked || blocked || !!inference.working;
  const question = activeReply && activeReply.decision === "clarification" ? activeReply.question : null;

  return (
    <View testID="draft-tools" style={styles.workspace}>
      <View style={[styles.masthead, wide && styles.mastheadWide]}>
        <View style={styles.intro}>
          <Kicker>Local beta · Optional</Kicker>
          <Heading level={2}>A second look</Heading>
          <Body>Start from a photo or review a change to one food. You decide what counts.</Body>
        </View>
        <ActionGroup>
          {supportsPhoto && <Action variant="secondary" selected={tool === "photo"}
            disabled={locked} onPress={() => chooseTool("photo")}>Use photo</Action>}
          <Action variant="secondary" selected={tool === "chat"}
            disabled={locked} onPress={() => chooseTool("chat")}>Ask for an edit</Action>
          {tool && <Action variant="nav" disabled={locked} onPress={onManual}>Go to manual fields</Action>}
        </ActionGroup>
      </View>
      {tool && (
        <View style={styles.bench}>
          {tool === "photo" ? (
            <View style={[styles.photoLayout, wide && styles.photoLayoutWide]}>
              <View style={[styles.photoMat, wide && styles.right]}>
                {photo ? <PhotoPreview key={photo.previewUrl} photo={photo} compact={!wide || reviewing}
                  onError={() => setPhotoError("This browser couldn’t preview the photo. Try a different still image.")} /> : <PhotoMat />}
              </View>
              <View style={[styles.stack, wide && styles.left]}>
                <View style={styles.copy}>
                  <Kicker>{reviewing ? "03 / Review below" : photo ? "02 / Analyze when ready" : "01 / Choose a photo"}</Kicker>
                  <Heading level={3}>{reviewing ? "Photo ready to review" : photo ? "Photo selected" : "Start with what’s on the plate"}</Heading>
                  <Caption>{reviewing ? "The processed photo isn’t stored. This preview clears when you apply or leave."
                    : "The photo stays in this tab until Analyze. The server processes it with the notebook’s local model and keeps no raw image."}</Caption>
                </View>
                <ActionGroup>
                  <PhotoPicker hasPhoto={!!photo} disabled={locked}
                    onChoose={(next, error) => { inference.reset(); setAttachment(next, error); }} />
                  {photo && <Action variant="secondary" disabled={locked}
                    onPress={() => { inference.reset(); setAttachment(null); }}>Clear photo</Action>}
                </ActionGroup>
                {photoError && <Message error>{photoError}</Message>}
                {!photo && <Caption>Still JPEG, PNG or WebP · up to 10 MB and 24 MP.</Caption>}
                {photo && !reviewing && (
                  <>
                    {!draft && preparePhotoDraft && <Caption>Analyze starts an empty, unlogged draft. The photo rows won’t be added until you apply.</Caption>}
                    {!preparePhotoDraft && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
                    <Action disabled={disabled || !status?.available || !preparePhotoDraft}
                      onPress={() => preparePhotoDraft && void inference.analyze(photo, preparePhotoDraft)}>Analyze photo</Action>
                  </>
                )}
              </View>
            </View>
          ) : (
            <ChatEditor key={draft?.revision} draft={draft} question={question} disabled={disabled || !status?.available || dirty}
              fieldsLocked={locked} dirty={dirty} reviewing={reviewing} wide={wide} inference={inference} />
          )}
          {tool === "photo" && question && <Question question={question} />}
          {inference.working && (
            <View style={styles.progress} role="status" aria-live="polite">
              <ActivityIndicator size="small" color={color.brandForeground} accessibilityElementsHidden aria-hidden />
              <View style={styles.flex}><Caption>{progress[inference.working]}</Caption></View>
              {(inference.working === "photo" || inference.working === "chat") &&
                <Action variant="secondary" onPress={inference.reset}>Cancel request</Action>}
            </View>
          )}
          {status && !status.available && <Message>{inferenceGuidance(status.code)} Manual entry is below.</Message>}
          {inference.notice && <Message error={inference.notice.error}>{inference.notice.text}</Message>}
          {!inference.working && (!status?.available || inference.notice?.error) &&
            <Action variant="secondary" disabled={locked} onPress={() => void inference.check()}>Check local model again</Action>}
          {reviewing && draft && inference.answer && (
            <ProposalReview answer={inference.answer} draft={draft} disabled={disabled}
              onApply={() => void inference.apply(draft, (updated) => {
                onApplied(updated);
                setAttachment(null);
              })}
              onDismiss={inference.dismiss} />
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
const choices: { value: Intent; label: string }[] = [
  { value: "setPortion", label: "Change portion" }, { value: "replaceFood", label: "Replace food" },
  { value: "include", label: "Include food" }, { value: "exclude", label: "Exclude food" },
  { value: "addItem", label: "Add food" }, { value: "removeItem", label: "Remove food" },
];

function ChatEditor({ draft, question, disabled, fieldsLocked, dirty, reviewing, wide, inference }: {
  draft?: DiaryDraftV1; question: InferenceQuestionV1 | null; disabled: boolean; fieldsLocked: boolean;
  dirty: boolean; reviewing: boolean; wide: boolean; inference: DraftInference;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [intent, setIntent] = useState<Intent>("setPortion");
  const [message, setMessage] = useState("");
  const selected = draft?.document.items.find((row) => row.id === selectedId);
  const send = (request: Omit<DraftChatInputV1, "baseRevision">) => draft && void inference.chat(draft, request);
  const request = () => send({
    message: message.trim(), context: { intent, selectedItemId: intent === "addItem" ? undefined : selected?.id },
  });
  if (reviewing) return null;
  if (question?.units?.length && (intent === "setPortion" || intent === "addItem")) {
    const target = draft?.document.items.find((row) => row.id === question.itemId);
    return (
      <View style={styles.stack}>
        <Question question={question} />
        {target && <Caption>Selected: {target.name} · {formatPortion(target.portion.quantity, target.portion.unit)} saved</Caption>}
        <MeasuredPortion question={question} disabled={disabled || (intent === "addItem" && !message.trim())} wide={wide}
          onBack={inference.reset} onSubmit={(quantity, unit) => send({
            message: intent === "setPortion" ? "Use this amount" : message.trim(),
            context: { intent, selectedItemId: intent === "setPortion" ? question.itemId ?? selected?.id : undefined,
              portion: { quantity, unit } },
          })} />
      </View>
    );
  }
  const controlsLocked = fieldsLocked || !!inference.working;
  return (
    <View style={styles.stack}>
      <View style={styles.copy}>
        <Heading level={3}>Ask about one food</Heading>
        <Caption>Choose one action and one saved row. Or name that food clearly in your note. Notes aren’t stored as a conversation.</Caption>
      </View>
      {question && <Question question={question} />}
      {!draft ? <Message>Save an unlogged draft to ask for a specific edit.</Message> : (
        <View style={[styles.stack, wide && styles.split]}>
          <View style={[styles.stack, wide && styles.right]}>
            <ChoiceField label="Action" options={choices} value={intent} disabled={controlsLocked}
              onChange={(value) => { if (value && value !== intent) { inference.reset(); setIntent(value); } }} />
            {intent !== "addItem" && (
              <>
                <ChoiceField label="Saved food" value={selected?.id} placeholder="Choose a saved row"
                  disabled={controlsLocked || !draft.document.items.length}
                  options={draft.document.items.map((row, index) => ({
                    value: row.id, label: `${index + 1}. ${row.name}${row.included ? "" : " · excluded"}`,
                  }))}
                  onChange={(id) => { if (id !== selected?.id) inference.reset(); setSelectedId(id); }} />
                {selected && <Caption>Saved portion: {formatPortion(selected.portion.quantity, selected.portion.unit)}</Caption>}
              </>
            )}
          </View>
          <View style={[styles.stack, wide && styles.left]}>
            <Field label="Edit note" maxLength={600} editable={!controlsLocked}
              hint={intent === "replaceFood" ? "Example: Replace this item with tofu."
                : intent === "addItem" ? "Example: Add half a cup of cooked rice."
                : intent === "setPortion" ? "Example: Set rice to half a cup."
                : "Name the selected food or say “this item”."}
              value={message} onChangeText={setMessage} />
            {dirty && <Caption>Save your manual edits to an unlogged draft first.</Caption>}
            <Action onPress={request} disabled={disabled || !message.trim()}>Review edit</Action>
          </View>
        </View>
      )}
    </View>
  );
}

function Question({ question }: { question: InferenceQuestionV1 }) {
  return (
    <View role="status" aria-live="polite" style={styles.question} testID="inference-question">
      <Kicker>Clarify · Not applied</Kicker>
      <Heading level={3}>One detail to check</Heading>
      <Body>{question.message}</Body>
    </View>
  );
}

function MeasuredPortion({ question, disabled, wide, onSubmit, onBack }: {
  question: InferenceQuestionV1; disabled: boolean; wide: boolean;
  onSubmit: (quantity: number, unit: string) => void; onBack: () => void;
}) {
  const units = question.units ?? [];
  const [quantity, setQuantity] = useState(question.suggestedPortion ? String(question.suggestedPortion.quantity) : "");
  const [unit, setUnit] = useState(question.suggestedPortion?.unit ?? units[0]);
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
      <ActionGroup>
        <Action disabled={disabled || !valid || !units.includes(unit)}
          onPress={() => valid && units.includes(unit) && onSubmit(amount, unit)}>Review this amount</Action>
        <Action variant="secondary" onPress={onBack}>Change edit</Action>
      </ActionGroup>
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
  photoLayoutWide: { flexDirection: "row-reverse", alignItems: "flex-start", gap: space.xl },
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
  question: { padding: space.l, gap: space.xs, borderRadius: radius.medium, backgroundColor: color.brandBackground2,
    borderLeftWidth: 3, borderLeftColor: color.brandBackground },
});
