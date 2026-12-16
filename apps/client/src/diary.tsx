import type { Href } from "expo-router";
import type { ReactNode } from "react";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { createThemedStyles } from "./appearance";
import { formatNutritionAmount, nutrients, nutritionFacts, subtotalTitle, type DisplayNutrition } from "./nutrition";
import { radius, space } from "./tokens";
import { Action, Body, Caption, Card, Heading, LedgerSection } from "./ui";

function incompleteLabel(totals: DisplayNutrition, known: DisplayNutrition) {
  const missing = nutrients.filter(({ key }) => totals[key] === null);
  return missing.length === nutrients.length ? subtotalTitle(known) : `Incomplete: ${missing.map(({ label }) => label).join(", ")}`;
}

export function NutritionSummary({ title, nutrition, knownSubtotal, announce, testID, flat, confirmed, mealCount, estimateNote }: {
  title: string; nutrition: DisplayNutrition; knownSubtotal?: DisplayNutrition; announce?: boolean; testID?: string; flat?: boolean;
  confirmed?: boolean; mealCount?: number; estimateNote?: string;
}) {
  const styles = useStyles();
  const layout = useConfirmedStyles();
  const [energy, ...macros] = nutritionFacts(nutrition, knownSubtotal);
  const narrowUnknown = useWindowDimensions().width < 380 && !confirmed && macros.some(({ value }) => value === null);
  const Surface = flat ? LedgerSection : Card;
  return (
    <Surface testID={testID}>
      <View style={layout.heading}>
        <Heading level={2}>{knownSubtotal ? incompleteLabel(nutrition, knownSubtotal) : title}</Heading>
        {mealCount !== undefined && <Caption>{`${mealCount} ${mealCount === 1 ? "meal" : "meals"}`}</Caption>}
      </View>
      <View style={[styles.summary, confirmed && layout.summary]} role={announce ? "status" : undefined} aria-live={announce ? "polite" : undefined}>
        <View style={confirmed && layout.energy} testID="summary-kcalMilli">
          <Caption>{energy.label}</Caption>
          <Text style={[styles.energy, confirmed && layout.energyValue]}>
            {energy.value === null ? "Unknown" : `${formatNutritionAmount(energy.value)} `}
            {energy.value !== null && <Text style={styles.energyUnit}>{energy.suffix}</Text>}
          </Text>
        </View>
        <View style={[styles.macroGrid, confirmed && layout.macroGrid, narrowUnknown && styles.macroRows]}>
          {macros.map(({ key, label, amount }) => (
            <View key={key} style={[styles.macro, narrowUnknown && styles.macroRow]} testID={`summary-${key}`}>
              <Caption>{label}</Caption>
              <Text style={styles.macroValue}>{amount}</Text>
            </View>
          ))}
        </View>
      </View>
      {knownSubtotal && <Caption>{mealCount === undefined ? "Missing values can stay blank." : "Open a meal to fill missing values."}</Caption>}
      {estimateNote && <Caption>{estimateNote}</Caption>}
    </Surface>
  );
}

export function MealRow({ title, detail, description, nutrition, knownSubtotal, testID, action, href, excluded = false, confirmed = !!href }: {
  title: string; detail?: string; description?: string; nutrition?: DisplayNutrition; knownSubtotal?: DisplayNutrition;
  testID?: string; action?: ReactNode; href?: Href; excluded?: boolean; confirmed?: boolean;
}) {
  const styles = useStyles();
  const layout = useConfirmedStyles();
  const facts = nutrition && nutritionFacts(nutrition, knownSubtotal);
  const [energy, ...macros] = facts ?? [];
  const name = href ? <Action href={href} variant="entry">{title}</Action> : <Heading level={3}>{title}</Heading>;
  return (
    <View style={[styles.mealRow, href && styles.linkedRow, confirmed && layout.row, excluded && layout.excluded]}
      role={href ? "listitem" : undefined} testID={testID}>
      {confirmed ? (
        <View style={layout.dish}>
          <View style={layout.name}>
            {excluded ? <Text role="heading" aria-level={3} style={layout.excludedName}>{title}</Text> : name}
            {detail && <Caption>{detail}</Caption>}
          </View>
          {energy && !excluded && <View style={layout.calories}>
            <Caption>{energy.label}</Caption>
            <Text style={layout.rowEnergy}>{energy.amount}</Text>
          </View>}
        </View>
      ) : <>{name}{detail && <Caption>{detail}</Caption>}</>}
      {description && <Body>{description}</Body>}
      {excluded && <Caption>Excluded from totals</Caption>}
      {knownSubtotal && nutrition && <Caption>{incompleteLabel(nutrition, knownSubtotal)}</Caption>}
      {facts && !excluded && (confirmed ? (
        <View style={layout.rowMacros}>
          {macros.map(({ key, label, amount }) => (
            <Text key={key} style={[styles.rowAmount, layout.cell]}>{label}:{"\n"}<Text style={layout.amount}>{amount}</Text></Text>
          ))}
        </View>
      ) : (
        <View style={styles.rowNutrition}>
          {facts.map(({ key, label, amount }) => (
            <Text key={key} style={styles.rowAmount}>{label}: {amount}</Text>
          ))}
        </View>
      ))}
      {action}
    </View>
  );
}

export function DiaryNotice({ kind, detail, action }: { kind: "empty" | "unavailable"; detail: string; action?: ReactNode }) {
  return (
    <LedgerSection>
      <Heading level={2}>{kind === "empty" ? "No meals to show" : "Diary unavailable"}</Heading>
      <Body>{detail}</Body>
      {action}
    </LedgerSection>
  );
}

const useConfirmedStyles = createThemedStyles((color) => StyleSheet.create({
  heading: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap", columnGap: space.s },
  summary: { gap: space.s },
  energy: { flexDirection: "row", alignItems: "baseline", gap: space.s, flexWrap: "wrap" },
  energyValue: { color: color.brandForeground, fontSize: 32, lineHeight: 38 },
  macroGrid: { paddingTop: space.s },
  row: { minWidth: 0, gap: space.s, paddingBottom: space.s },
  dish: { flexDirection: "row", alignItems: "center", gap: space.s },
  name: { flex: 1, minWidth: 0, gap: space.xs },
  calories: { alignItems: "flex-end", maxWidth: "45%" },
  rowEnergy: { color: color.brandForeground, fontSize: 17, lineHeight: 24, fontWeight: "600", fontVariant: ["tabular-nums"] },
  rowMacros: { flexDirection: "row", gap: space.s },
  cell: { flex: 1, minWidth: 0 },
  amount: { color: color.neutralForeground1, fontWeight: "600", fontSize: 15, lineHeight: 22 },
  excluded: { backgroundColor: color.paper, borderRadius: radius.medium, borderTopWidth: 0, padding: space.s },
  excludedName: { color: color.neutralForeground2, fontWeight: "500", fontSize: 16, lineHeight: 22 },
}));

const useStyles = createThemedStyles((color) => StyleSheet.create({
  summary: { gap: space.s },
  energy: {
    fontSize: 40,
    lineHeight: 44,
    letterSpacing: -1.2,
    fontWeight: "700",
    color: color.clay,
    fontVariant: ["tabular-nums"],
  },
  energyUnit: { fontSize: 16, lineHeight: 24, letterSpacing: 0, color: color.clay },
  macroGrid: {
    flexDirection: "row",
    gap: space.xs,
    padding: 10,
    marginHorizontal: -space.xs,
    borderRadius: 10,
    backgroundColor: color.brandBackground2,
  },
  macroRows: { flexDirection: "column" },
  macro: { flex: 1, minWidth: 0 },
  macroRow: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: space.s },
  macroValue: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
    color: color.brandForeground,
  },
  mealRow: {
    minWidth: 0,
    gap: space.xs,
    paddingTop: space.m,
    marginTop: space.xs,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
  linkedRow: { paddingTop: space.xs, paddingBottom: space.m, marginTop: 0 },
  rowNutrition: { flexDirection: "row", flexWrap: "wrap", maxWidth: 760, columnGap: space.s, rowGap: 2, paddingTop: space.xs },
  rowAmount: { flexBasis: 124, flexGrow: 1, color: color.neutralForeground1, fontSize: 14, lineHeight: 20, fontVariant: ["tabular-nums"] },
}));
