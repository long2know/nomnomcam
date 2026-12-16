import type { Href } from "expo-router";
import type { ReactNode } from "react";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { createThemedStyles } from "./appearance";
import { formatNutrition, formatNutritionAmount, nutrients, type DisplayNutrition } from "./nutrition";
import { space } from "./tokens";
import { Action, Body, Caption, Card, Heading, LedgerSection } from "./ui";

const subtotalTitle = (values: DisplayNutrition) =>
  nutrients.some(({ key }) => values[key] !== null) ? "Known nutrition subtotal" : "Nutrition unknown";

export function NutritionSummary({ title, nutrition: totals, knownSubtotal, announce, testID, flat }: {
  title: string; nutrition: DisplayNutrition; knownSubtotal?: DisplayNutrition; announce?: boolean; testID?: string; flat?: boolean;
}) {
  const styles = useStyles();
  const nutrition = knownSubtotal ?? totals;
  const [energy, ...macros] = nutrients;
  const calories = nutrition[energy.key];
  const narrowUnknown = useWindowDimensions().width < 380 && macros.some(({ key }) => nutrition[key] === null);
  const Surface = flat ? LedgerSection : Card;
  return (
    <Surface testID={testID}>
      <Heading level={2}>{knownSubtotal ? subtotalTitle(knownSubtotal) : title}</Heading>
      {knownSubtotal && <Caption>Nutrition is incomplete. Only recorded values are counted.</Caption>}
      <View style={styles.summary} role={announce ? "status" : undefined} aria-live={announce ? "polite" : undefined}>
        <View>
          <Caption>{energy.label}</Caption>
          <Text style={styles.energy}>
            {calories === null ? "Unknown" : `${formatNutritionAmount(calories)} `}
            {calories !== null && <Text style={styles.energyUnit}>{energy.unit}</Text>}
          </Text>
        </View>
        <View style={[styles.macroGrid, narrowUnknown && styles.macroRows]}>
          {macros.map(({ key, label, unit }) => (
            <View key={key} style={[styles.macro, narrowUnknown && styles.macroRow]} testID={`summary-${key}`}>
              <Caption>{label}</Caption>
              <Text style={styles.macroValue}>{formatNutrition(nutrition[key], unit)}</Text>
            </View>
          ))}
        </View>
      </View>
    </Surface>
  );
}

export function MealRow({ title, detail, description, nutrition: totals, knownSubtotal, testID, action, href, excluded = false }: {
  title: string; detail?: string; description?: string; nutrition?: DisplayNutrition; knownSubtotal?: DisplayNutrition;
  testID?: string; action?: ReactNode; href?: Href; excluded?: boolean;
}) {
  const styles = useStyles();
  const nutrition = knownSubtotal ?? totals;
  return (
    <View style={[styles.mealRow, href && styles.linkedRow]} role={href ? "listitem" : undefined} testID={testID}>
      {href ? <Action href={href} variant="entry">{title}</Action> : <Heading level={3}>{title}</Heading>}
      {detail && <Caption>{detail}</Caption>}
      {description && <Body>{description}</Body>}
      {excluded && <Caption>Excluded from totals</Caption>}
      {knownSubtotal && <Caption>{subtotalTitle(knownSubtotal)} · Incomplete</Caption>}
      {nutrition && (
        <View style={styles.rowNutrition}>
          {nutrients.map(({ key, label, unit }) => (
            <Text key={key} style={styles.rowAmount}>{label}: {formatNutrition(nutrition[key], unit)}</Text>
          ))}
        </View>
      )}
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
