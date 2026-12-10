import { StyleSheet, Text, View } from "react-native";
import { createThemedStyles } from "./appearance";
import type { DiaryDocumentV1, DiaryItemV1 } from "./generated/types.gen";
import { formatNutritionAmount, hasAiNutrition, knownCoverage, nutrients, type DisplayNutrition } from "./nutrition";
import { radius, space } from "./tokens";
import { Caption, Heading, Kicker } from "./ui";

type Precision = "rough" | "reference" | "exact";
type Bounds = { low: DisplayNutrition | null; high: DisplayNutrition | null };
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const tenth = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

// Add already-projected fields, never portions or rounded display values.
function sumProjected(rows: DiaryItemV1[], bound?: "low" | "high") {
  return knownCoverage(rows.map((row) => ({ included: row.included,
    nutrition: bound && row.nutritionEstimate ? row.nutritionEstimate[bound] : row.nutrition }))).amounts;
}

function amount(value: number, unit: "g" | "kcal", precision: Precision) {
  if (precision === "exact") return formatNutritionAmount(value);
  const integer = precision === "rough" && unit === "kcal";
  if (value > 0 && value < (integer ? 500 : 50)) return integer ? "<1" : "<0.1";
  return (integer ? whole : tenth).format(value / 1000);
}

function foodFacts(values: DisplayNutrition, precision: Precision, bounds?: Bounds | null) {
  return nutrients.map(({ key, label, unit }) => {
    const value = values[key], low = bounds?.low?.[key], high = bounds?.high?.[key];
    return { key, label, amount: value === null ? "Unknown" : `${amount(value, unit, precision)} ${unit}`,
      range: low != null && high != null && low !== high ? `${amount(low, unit, "rough")}–${amount(high, unit, "rough")} ${unit}` : undefined };
  });
}

type Readout = { heading: string; facts: ReturnType<typeof foodFacts>; origin?: string; note?: string };
export const readoutText = ({ heading, facts, origin, note }: Readout) => [heading,
  ...facts.map((f) => `${f.label}: ${f.amount}${f.range ? ` (${f.range})` : ""}`), origin, note].filter(Boolean).join("\n");

function NutrientFacts({ facts, summary = false }: { facts: Readout["facts"]; summary?: boolean }) {
  const styles = useStyles();
  return <View style={styles.grid}>
    {[facts.slice(0, 2), facts.slice(2)].filter((pair) => pair.length).map((pair) =>
      <View key={pair[0].key} style={styles.pair}>{pair.map(({ key, label, amount, range }) => {
        return <View key={key} style={styles.fact} testID={`${summary ? "summary" : "food"}-${key}`}>
          <Caption>{label}</Caption>
          <Text selectable style={[styles.value, summary && styles.summaryValue]}>{amount}</Text>
          {range && <Text selectable style={styles.range}>{range}</Text>}
        </View>;
      })}</View>)}
  </View>;
}

export function draftRowReadout(row: DiaryItemV1): Readout {
  const known = nutrients.filter(({ key }) => row.nutrition[key] !== null);
  if (!known.length) return { heading: "Nutrition unknown · Not in subtotal", facts: [] };
  const ai = hasAiNutrition(row);
  const aiLabel = row.nutritionEstimate?.source === "chat_model" ? "Chat estimate · not official nutrition" : "AI estimate";
  const source = ai ? known.some(({ key }) => row.origins[key].kind === "manual") ? `${aiLabel} + manual edits` : aiLabel
    : row.food ? `${row.food.source.publisher} · Catalog nutrition` : "Manual nutrition";
  return { heading: source, facts: foodFacts(row.nutrition, ai ? "rough" : row.origins.portion.kind === "estimated" ? "reference" : "exact",
    ai ? row.nutritionEstimate : undefined), note: known.length < nutrients.length ? "Incomplete nutrition · Only known values count" : undefined };
}

export function DraftRowNutrition({ row, info = draftRowReadout(row) }: { row: DiaryItemV1; info?: Readout }) {
  const styles = useStyles();
  if (!row.included) return null;
  if (!info.facts.length) return <Caption>{info.heading}</Caption>;
  return <View style={styles.copy}>
    <Kicker tone={hasAiNutrition(row) ? "review" : undefined}>{info.heading}</Kicker><NutrientFacts facts={info.facts} />
    {info.note && <Caption>{info.note}</Caption>}
  </View>;
}

export function draftSummaryReadout(document: DiaryDocumentV1, title: string, readOnly = false) {
  const included = document.items.filter((row) => row.included);
  const contributing = included.filter((row) => nutrients.some(({ key }) => row.nutrition[key] !== null));
  const partlyKnown = contributing.some((row) => nutrients.some(({ key }) => row.nutrition[key] === null));
  const ai = contributing.filter(hasAiNutrition).length;
  const portionEstimated = contributing.some((row) => row.origins.portion.kind === "estimated");
  const coverage = document.nutritionCoverage;
  const coveredCount = contributing.length;
  const missingNames = coverage?.missingNames ?? included.filter((row) => nutrients.some(({ key }) => row.nutrition[key] === null)).map((row) => row.name);
  const partial = missingNames.length > 0;
  const values = !coveredCount ? null : !partial ? document.totals : document.knownSubtotal ?? sumProjected(contributing);
  const bounds = !ai ? undefined : !partlyKnown && coverage ? coverage :
    { low: sumProjected(contributing, "low"), high: sumProjected(contributing, "high") };
  const count = coveredCount === included.length ? "Incomplete nutrition" : `${coveredCount} of ${included.length} foods`;
  const heading = !included.length ? "No included foods" : !values ? "Nutrition unknown"
    : partial ? `${ai || portionEstimated ? "Estimated" : "Known"} subtotal · ${count}` : title;
  return { heading, coveredCount, ai, partial, facts: values ? foodFacts(values, ai ? "rough" : portionEstimated ? "reference" : "exact", bounds) : [],
    origin: !values ? undefined : ai ? `Includes ${ai} AI estimate${ai === 1 ? "" : "s"}.` : portionEstimated ? "Based on estimated portions." : undefined,
    note: partial ? `${partlyKnown ? "Missing some nutrition" : "Not counted"}: ${missingNames.join(", ")}. ${readOnly ? "This is the original review, not the current draft."
      : missingNames.length === 1 ? "Log as is, or identify it in Chat."
        : "Log as is, or add nutrition by hand or in Chat."}` : !included.length ? "Include a food to see its nutrition." : undefined };
}

export function DraftNutritionSummary({ document, title, testID, readOnly = false, announce = false, showContext = true,
  info = draftSummaryReadout(document, title, readOnly) }: {
  document: DiaryDocumentV1; title: string; testID?: string; readOnly?: boolean; announce?: boolean; showContext?: boolean;
  info?: ReturnType<typeof draftSummaryReadout>;
}) {
  const styles = useStyles();
  return <View style={styles.summary} testID={testID} role={announce ? "status" : undefined} aria-live={announce ? "polite" : undefined}>
    {showContext && info.heading !== title && <Kicker>{title.replace(/ totals?$/i, "")}</Kicker>}
    <Heading level={3}>{info.heading}</Heading>
    {!!info.facts.length && <NutrientFacts facts={info.facts} summary />}
    {info.origin && <Caption>{info.origin}</Caption>}
    {info.note && <Caption>{info.note}</Caption>}
  </View>;
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  summary: {
    gap: space.s, padding: space.m, minWidth: 0, borderRadius: radius.medium,
    borderWidth: 1, borderColor: color.subtleStroke, backgroundColor: color.neutralBackground1,
  },
  copy: { gap: space.xs, minWidth: 0 },
  grid: { flexDirection: "row", flexWrap: "wrap", columnGap: space.s, rowGap: space.xs },
  pair: { flexDirection: "row", flexGrow: 1, flexBasis: 156, minWidth: 0, gap: space.s },
  fact: { flex: 1, minWidth: 0 },
  value: { color: color.neutralForeground1, fontSize: 15, lineHeight: 20, fontWeight: "600", fontVariant: ["tabular-nums"] },
  summaryValue: { fontSize: 18, lineHeight: 24 },
  range: { color: color.neutralForeground2, fontSize: 13, lineHeight: 18, fontVariant: ["tabular-nums"] },
}));
