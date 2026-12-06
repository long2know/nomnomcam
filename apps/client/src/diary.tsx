import type { ReactNode } from "react";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { formatNutrition, formatNutritionAmount, nutrients, type DisplayNutrition } from "./nutrition";
import { color, space } from "./tokens";
import { Body, Caption, Card, Heading } from "./ui";

export function NutritionSummary({ title, nutrition, announce, testID }: {
  title: string; nutrition: DisplayNutrition; announce?: boolean; testID?: string;
}) {
  const [energy, ...macros] = nutrients;
  const calories = nutrition[energy.key];
  const narrowUnknown = useWindowDimensions().width < 380 && macros.some(({ key }) => nutrition[key] === null);
  return (
    <Card testID={testID}>
      <Heading level={2}>{title}</Heading>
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
    </Card>
  );
}

export function MealRow({ title, detail, nutrition, testID, action }: {
  title: string; detail?: string; nutrition?: DisplayNutrition; testID?: string; action?: ReactNode;
}) {
  return (
    <View style={styles.mealRow} testID={testID}>
      <Heading level={3}>{title}</Heading>
      {detail && <Caption>{detail}</Caption>}
      {nutrition && (
        <View style={styles.rowNutrition}>
          {nutrients.map(({ key, label, unit }) => (
            <Caption key={key}>{label}: {formatNutrition(nutrition[key], unit)}</Caption>
          ))}
        </View>
      )}
      {action}
    </View>
  );
}

export function DiaryNotice({ kind, detail, action }: { kind: "empty" | "unavailable"; detail: string; action?: ReactNode }) {
  return (
    <Card>
      <Heading level={2}>{kind === "empty" ? "No meals to show" : "Diary unavailable"}</Heading>
      <Body>{detail}</Body>
      {action}
    </Card>
  );
}

const styles = StyleSheet.create({
  summary: { gap: space.l },
  energy: {
    fontSize: 36,
    lineHeight: 44,
    letterSpacing: -1,
    fontWeight: "600",
    color: color.neutralForeground1,
    fontVariant: ["tabular-nums"],
  },
  energyUnit: { fontSize: 16, lineHeight: 24, letterSpacing: 0, color: color.neutralForeground2 },
  macroGrid: {
    flexDirection: "row",
    gap: space.s,
    paddingTop: space.m,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
  macroRows: { flexDirection: "column" },
  macro: { flex: 1, minWidth: 0 },
  macroRow: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: space.s },
  macroValue: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    color: color.neutralForeground1,
  },
  mealRow: {
    gap: space.xs,
    paddingTop: space.m,
    marginTop: space.xs,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
  rowNutrition: { flexDirection: "row", flexWrap: "wrap", columnGap: space.l, rowGap: space.xs },
});
