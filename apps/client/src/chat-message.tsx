import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { createThemedStyles } from "./appearance";
import { mealBreakdown, nutrientLine } from "./chat-breakdown";
import { ChatCopy } from "./chat-copy";
import { ChoiceField } from "./choice-field";
import { DraftNutritionSummary, DraftRowNutrition, readoutText } from "./draft-nutrition";
import type { ChatMessage, NutritionChoice, NutritionDetails } from "./draft-inference";
import { decimalValue, Field } from "./fields";
import type { DiaryItemV1, DraftNutritionCandidateV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion } from "./nutrition";
import { radius, space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Message } from "./ui";

type Reference = NutritionDetails["resolutions"][number];
export type UseReference = (choice: NutritionChoice, text: string) => void;
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const servingSize = ({ food, standardPortion: p }: DraftNutritionCandidateV1) => {
  const serving = food.servings.find((s) => s.unit === p.unit);
  const grams = serving?.milligramsPerUnit && p.unit !== "g" ? ` (${formatPortion(serving.milligramsPerUnit * p.quantity / 1000, "g")})` : "";
  return `${formatPortion(p.quantity, p.unit)}${grams}`;
};
const referenceText = (candidate: DraftNutritionCandidateV1) => {
  const { food, standardNutrition } = candidate;
  return [
    food.name,
    `${food.source.publisher} · ${food.source.dataset} · ${food.foodId} v${food.version}`,
    `Reference only: ${servingSize(candidate)}. Not an eaten amount.`,
    nutrientLine(standardNutrition),
  ];
};

export function ReplacementReference({ row, suggestion, onUse, disabled }: {
  row: DiaryItemV1; suggestion: Reference; onUse: UseReference; disabled: boolean;
}) {
  const styles = useStyles();
  const candidate = suggestion.candidates.find(c => c.food.foodId === suggestion.suggestedFoodId);
  if (!row.included || row.id !== suggestion.itemId || !candidate || suggestion.status !== "needsPortion") return null;
  const [name, source, serving, nutrition] = referenceText(candidate);
  return <View style={styles.reference} role="group" accessibilityLabel={`Portion for ${row.name}`}>
    <Body>{name}</Body>
    <Caption>{source}</Caption>
    <Caption>{suggestion.note}</Caption>
    {!suggestion.canEstimatePortion && <Caption>{`${serving} ${nutrition}`}</Caption>}
    <ReferencePortion row={row} candidate={candidate} reference={suggestion} onUse={onUse} disabled={disabled} />
  </View>;
}

function ReferencePortion({ row, candidate, reference, onUse, disabled }: {
  row: DiaryItemV1; candidate: DraftNutritionCandidateV1; reference: Reference; onUse: UseReference; disabled: boolean;
}) {
  const styles = useStyles();
  const { food, standardPortion } = candidate;
  const compatible = food.servings.some((s) => s.unit === row.portion.unit);
  const estimatedPortion = row.origins.portion.kind === "estimated";
  const estimate = reference.canEstimatePortion && reference.suggestedFoodId === food.foodId && !compatible;
  const [mode, setMode] = useState<"offer" | "change" | "unknown">("offer");
  const [quantity, setQuantity] = useState(compatible && !estimatedPortion ? String(row.portion.quantity) : "");
  const [unit, setUnit] = useState(compatible ? row.portion.unit : standardPortion.unit);
  const amount = decimalValue(quantity);
  const valid = amount !== undefined && amount >= 0.001 && amount <= 10_000 && Math.abs(1000 * amount - Math.round(1000 * amount)) < 0.000001;
  const choice = { itemId: row.id, foodId: food.foodId, foodVersion: food.version };
  if (estimate && mode === "unknown") return <View style={styles.section}>
    <Message>Amount left unknown. No serving was added to this preview.</Message>
    <Action variant="nav" disabled={disabled} onPress={() => setMode("offer")}>Review amount</Action>
  </View>;
  return <View style={styles.section}>
    {estimate && <>
      <Action variant="secondary" disabled={disabled} onPress={() => onUse({ ...choice, useEstimatedPortion: true },
        `Use an estimated ${servingSize(candidate)} of ${food.name} in the preview.`)}>
        {`Use estimated ${servingSize(candidate)}, about ${formatNutrition(candidate.standardNutrition.kcalMilli, "kcal")}`}
      </Action>
      <ActionGroup>
        <Action variant="nav" disabled={disabled} expanded={mode === "change"}
          onPress={() => setMode(mode === "change" ? "offer" : "change")}>Change amount</Action>
        <Action variant="nav" disabled={disabled} onPress={() => {
          setQuantity(""); setUnit(standardPortion.unit); setMode("unknown");
        }}>Leave unknown</Action>
      </ActionGroup>
    </>}
    {(!estimate || mode === "change") && <>
      <View style={styles.fields}>
        <View style={styles.field}><Field label={`Amount eaten for ${row.name}`} value={quantity} onChangeText={setQuantity}
          editable={!disabled} inputMode="decimal" placeholder="How much?"
          hint={compatible && estimatedPortion ? `Current portion: ${formatPortion(row.portion.quantity, row.portion.unit)} (estimated).` : undefined}
          error={quantity && !valid ? "Use 0.001 to 10,000, with up to three decimals." : undefined} /></View>
        <View style={styles.field}><ChoiceField label={`Unit for ${row.name}`} options={food.servings.map((s) => ({ value: s.unit, label: s.label }))}
          value={unit} disabled={disabled} onChange={(value) => value && setUnit(value)} /></View>
      </View>
      <Action variant="secondary" disabled={disabled || !valid || !food.servings.some((s) => s.unit === unit)}
        onPress={() => valid && onUse({ ...choice, portion: { quantity: amount, unit } },
          `Use ${food.name} · ${formatPortion(amount, unit)} in the preview.`)}>Use reference in preview</Action>
    </>}
  </View>;
}

export function MealChatMessage({ entry, canChoose, disabled, onUse, children }: {
  entry: ChatMessage; canChoose: boolean; disabled: boolean; onUse: UseReference; children?: ReactNode;
}) {
  const styles = useStyles();
  const assistant = entry.speaker === "assistant" ? entry : undefined;
  const { snapshot, question, nutrition } = assistant ?? {};
  const author = assistant ? "Assistant" : "You";
  const meta = assistant?.modelLabel ?? (nutrition ? "Private food lookup · No model call" :
    assistant?.breakdown ? "Notebook calculation · No model call" : "");
  const facts = useMemo(() => snapshot && mealBreakdown(snapshot, !!assistant?.breakdown, nutrition?.knownSubtotal),
    [snapshot, assistant?.breakdown, nutrition?.knownSubtotal]);
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (feedback !== "Message copied.") return;
    const timer = setTimeout(() => setFeedback(""), 2400);
    return () => clearTimeout(timer);
  }, [feedback]);
  const groups = (nutrition?.resolutions ?? []).flatMap((ref: Reference) => {
    const row = snapshot?.document?.items.find((item) => item.id === ref.itemId);
    if (!row?.included || !ref.candidates.length && ref.status === "known") return [];
    const candidate = ref.candidates.find((c) => c.food.foodId === (selection[row.id] ?? ref.suggestedFoodId)) ?? ref.candidates[0];
    const show = ref.status !== "known" || canChoose && !!expanded[row.id];
    return [{ row, ref, candidate, show, lines: show && candidate ? referenceText(candidate) : [] }];
  });
  const text = [
    entry.text, snapshot?.document && facts?.summary?.heading !== snapshot.title && snapshot.title, snapshot?.document && snapshot.description,
    ...(facts?.rows.flatMap(({ name, readout, detail, source }) => [name, readout && readoutText(readout), detail, source]) ?? []),
    facts?.excluded.length && "Excluded from totals", ...(facts?.excluded ?? []),
    ...groups.flatMap(({ row, ref, show, lines }) => show ? [row.name, ref.note, ...lines] : []),
    facts?.summary ? readoutText(facts.summary) : facts?.total, facts?.partial, meta,
  ].filter(Boolean).join("\n");
  const copy = async () => {
    setFeedback("Copying…");
    try {
      if (Platform.OS !== "web" || !globalThis.isSecureContext || !navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(text);
      setFeedback("Message copied.");
    } catch {
      setFeedback("Couldn’t copy. Select the message text and use your device’s Copy command.");
    }
  };
  return <View testID={`meal-chat-${entry.speaker}`} role="group" accessibilityLabel={`${author}, ${time.format(entry.time)}`} style={[styles.turn, !assistant && styles.right]}>
    <View style={[styles.byline, !assistant && styles.end]}>
      <View style={[styles.avatar, !assistant && styles.youAvatar]} aria-hidden accessibilityElementsHidden>
        <Text style={styles.initial}>{assistant ? "N" : "Y"}</Text>
      </View>
      <Text style={styles.author}>{author}</Text>
      {Platform.OS === "web" ? <time style={styles.time} dateTime={new Date(entry.time).toISOString()} data-testid="meal-chat-time">{time.format(entry.time)}</time>
        : <Text style={styles.time} testID="meal-chat-time">{time.format(entry.time)}</Text>}
      <ChatCopy label={`Copy ${assistant ? "assistant" : "your"} message`} onPress={() => void copy()} />
    </View>
    <View testID="meal-chat-bubble" style={[styles.bubble, assistant ? styles.answer : styles.you]}>
      {entry.text && <View testID={question ? "inference-question" : undefined}><Text selectable style={styles.text}>{entry.text}</Text></View>}
      {snapshot && facts && <View testID="meal-chat-nutrition" style={styles.section}>
        {snapshot.document && <>{facts.summary?.heading !== snapshot.title && <Text selectable style={styles.lead}>{snapshot.title}</Text>}<Caption>{snapshot.description}</Caption></>}
        {facts.rows.map((row) => <View key={row.item.id} testID="meal-chat-included-food" style={styles.detail}>
          <Text selectable style={styles.lead}>{row.name}</Text>
          {row.readout && <DraftRowNutrition row={row.item} info={row.readout} />}
          {!!row.detail && <Text selectable style={styles.small}>{row.detail}</Text>}
          {!!row.source && <Text selectable style={styles.small}>{row.source}</Text>}
        </View>)}
        {!!facts.excluded.length && <><Caption>Excluded from totals</Caption>{facts.excluded.map((row, i) => <Caption key={i}>{row}</Caption>)}</>}
        {groups.map(({ row, ref, candidate, show, lines }) => <View key={row.id} style={styles.reference}>
          {show && <><Text selectable style={styles.lead}>{row.name}</Text><Caption>{ref.note}</Caption></>}
          {canChoose && ref.status === "known" && candidate && <Action variant="nav" selected={show} onPress={() => setExpanded((old) =>
            ({ ...old, [row.id]: !show }))}>Adjust reference or amount</Action>}
          {show && !!candidate && <>
            {canChoose && ref.candidates.length > 1 ?
              <ChoiceField label={`Reference for ${row.name}`} disabled={disabled} value={candidate.food.foodId}
                options={ref.candidates.map(({ food }) => ({ value: food.foodId, label: food.name }))}
                onChange={(value) => { if (value) { setFeedback(""); setSelection((prior) => ({ ...prior, [row.id]: value })); } }} /> : <Body>{lines[0]}</Body>}
            {lines.slice(1).map((line, i) => <Text key={i} selectable style={styles.small}>{line}</Text>)}
            {canChoose && <ReferencePortion key={candidate.food.foodId} row={row} candidate={candidate} reference={ref} disabled={disabled} onUse={onUse} />}
          </>}
        </View>)}
        {facts.summary && snapshot.document ?
          <DraftNutritionSummary document={snapshot.document} title={snapshot.title} info={facts.summary} showContext={false} testID="reply-nutrition-summary" />
          : <Text selectable style={styles.lead}>{facts.total}</Text>}
        {!!facts.partial && <Caption>{facts.partial}</Caption>}
      </View>}
      {children}
      {!!meta && <Caption>{meta}</Caption>}
    </View>
    <View style={!feedback && styles.quiet}><Message error={feedback.startsWith("Couldn’t")}>{feedback}</Message></View>
  </View>;
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  turn: { alignSelf: "flex-start", maxWidth: "94%", minWidth: 0, gap: space.xs },
  right: { alignSelf: "flex-end", maxWidth: "88%" },
  quiet: { position: "absolute", width: 1, height: 1, overflow: "hidden" },
  byline: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, zIndex: 1 },
  end: { justifyContent: "flex-end" },
  avatar: { width: 22, height: 22, borderRadius: 11, backgroundColor: color.reviewBackground, alignItems: "center", justifyContent: "center" },
  youAvatar: { backgroundColor: color.brandBackground2 },
  initial: { fontSize: 12, fontWeight: "700", color: color.neutralForeground1 },
  author: { fontSize: 13, fontWeight: "700", color: color.neutralForeground1 },
  time: { fontSize: 12, color: color.neutralForeground2 },
  bubble: { minWidth: 0, paddingHorizontal: space.m, paddingVertical: space.s, gap: space.s, borderWidth: 1, borderColor: color.subtleStroke, borderRadius: radius.large },
  answer: { backgroundColor: color.neutralBackground1, borderTopLeftRadius: 3 },
  you: { backgroundColor: color.brandBackground2, borderTopRightRadius: 3 },
  text: { maxWidth: 760, fontSize: 16, lineHeight: 23, color: color.neutralForeground1 },
  lead: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: color.neutralForeground1 },
  small: { fontSize: 14, lineHeight: 20, color: color.neutralForeground2 },
  section: { gap: space.s, minWidth: 0 },
  detail: { minWidth: 0, gap: 2 },
  reference: { gap: space.s, paddingTop: space.s, borderTopWidth: 1, borderTopColor: color.subtleStroke },
  fields: { flexDirection: "row", flexWrap: "wrap", gap: space.s },
  field: { flex: 1, minWidth: 100 },
}));
