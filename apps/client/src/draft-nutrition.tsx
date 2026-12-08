import { StyleSheet, Text, View } from "react-native";
import { createThemedStyles } from "./appearance";
import type { DiaryDocumentV1, DiaryItemV1 } from "./generated/types.gen";
import { formatNutritionAmount, hasAiNutrition, nutrients, type DisplayNutrition } from "./nutrition";
import { radius, space } from "./tokens";
import { Caption, Heading, Kicker } from "./ui";

type Precision = "rough" | "reference" | "exact";
type Bounds = { low: DisplayNutrition | null; high: DisplayNutrition | null };
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const tenth = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

// Older documents omit coverage. Add only their already-projected, complete rows; do not calculate portions here.
function sumCovered(rows: DiaryItemV1[], bound?: "low" | "high") {
  const total = { kcalMilli: 0, carbsMg: 0, proteinMg: 0, fatMg: 0 };
  for (const row of rows) {
    const values = bound && row.nutritionEstimate ? row.nutritionEstimate[bound] : row.nutrition;
    for (const { key } of nutrients) total[key] += values[key]!;
  }
  return total;
}

function amount(value: number, unit: "g" | "kcal", precision: Precision) {
  if (precision === "exact") return formatNutritionAmount(value);
  const integer = precision === "rough" && unit === "kcal";
  if (value > 0 && value < (integer ? 500 : 50)) return integer ? "<1" : "<0.1";
  return (integer ? whole : tenth).format(value / 1000);
}

function NutrientFacts({ values, bounds, precision, summary = false }: {
  values: DisplayNutrition; bounds?: Bounds | null; precision: Precision; summary?: boolean;
}) {
  const styles = useStyles();
  const facts = nutrients.filter(({ key }) => values[key] !== null);
  return <View style={styles.grid}>
    {[facts.slice(0, 2), facts.slice(2)].filter((pair) => pair.length).map((pair) =>
      <View key={pair[0].key} style={styles.pair}>{pair.map(({ key, label, unit }) => {
        const low = bounds?.low?.[key], high = bounds?.high?.[key];
        return <View key={key} style={styles.fact} testID={`${summary ? "summary" : "food"}-${key}`}>
          <Caption>{label}</Caption>
          <Text style={[styles.value, summary && styles.summaryValue]}>{`${amount(values[key]!, unit, precision)} ${unit}`}</Text>
          {low != null && high != null && low !== high &&
            <Text style={styles.range}>{`${amount(low, unit, "rough")}–${amount(high, unit, "rough")} ${unit}`}</Text>}
        </View>;
      })}</View>)}
  </View>;
}

export function DraftRowNutrition({ row }: { row: DiaryItemV1 }) {
  const styles = useStyles();
  if (!row.included) return null;
  const known = nutrients.filter(({ key }) => row.nutrition[key] !== null);
  if (!known.length) return <Caption>Nutrition unknown · Not in subtotal</Caption>;
  const ai = hasAiNutrition(row);
  const source = ai ? known.some(({ key }) => row.origins[key].kind === "manual") ? "AI estimate + manual edits" : "AI estimate"
    : row.food ? `${row.food.source.publisher} · Catalog nutrition` : "Manual nutrition";
  return <View style={styles.copy}>
    <Kicker tone={ai ? "review" : undefined}>{source}</Kicker>
    <NutrientFacts values={row.nutrition} bounds={ai ? row.nutritionEstimate : undefined}
      precision={ai ? "rough" : row.origins.portion.kind === "estimated" ? "reference" : "exact"} />
    {known.length < nutrients.length && <Caption>Incomplete nutrition · Not in subtotal</Caption>}
  </View>;
}

export function DraftNutritionSummary({ document, title, testID, readOnly = false, announce = false, showContext = true }: {
  document: DiaryDocumentV1; title: string; testID?: string; readOnly?: boolean; announce?: boolean; showContext?: boolean;
}) {
  const styles = useStyles();
  const included = document.items.filter((row) => row.included);
  const covered = included.filter((row) => nutrients.every(({ key }) => row.nutrition[key] !== null));
  const ai = covered.filter(hasAiNutrition).length;
  const portionEstimated = covered.some((row) => row.origins.portion.kind === "estimated");
  const coverage = document.nutritionCoverage;
  const coveredCount = coverage?.coveredCount ?? covered.length;
  const missingNames = coverage?.missingNames ?? included.filter((row) => !covered.includes(row)).map((row) => row.name);
  const partial = missingNames.length > 0;
  const values = !coveredCount ? null : !partial ? document.totals : coverage ? coverage.subtotal : sumCovered(covered);
  const bounds = coverage ?? (covered.some((row) => row.nutritionEstimate)
    ? { low: sumCovered(covered, "low"), high: sumCovered(covered, "high") } : undefined);
  const heading = !included.length ? "No included foods" : !values ? "Nutrition needs a reference"
    : partial ? `${ai || portionEstimated ? "Estimated" : "Known"} subtotal · ${coveredCount} of ${included.length} foods` : title;
  return <View style={styles.summary} testID={testID} role={announce ? "status" : undefined} aria-live={announce ? "polite" : undefined}>
    {showContext && heading !== title && <Kicker>{title.replace(/ totals?$/i, "")}</Kicker>}
    <Heading level={3}>{heading}</Heading>
    {values && <NutrientFacts values={values} bounds={bounds} precision={ai ? "rough" : portionEstimated ? "reference" : "exact"} summary />}
    {values && (ai ? <Caption>{`Includes ${ai} AI estimate${ai === 1 ? "" : "s"}.`}</Caption>
      : portionEstimated ? <Caption>Based on estimated portions.</Caption> : null)}
    {partial && <Caption>{`Not counted: ${missingNames.join(", ")}. ${readOnly ? "This is the original review, not the current draft."
      : missingNames.length === 1 ? "Identify it in Chat or exclude it before logging."
        : "Identify them in Chat, add nutrition by hand, or exclude them before logging."}`}</Caption>}
    {!included.length && <Caption>Include a food to see its nutrition.</Caption>}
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
