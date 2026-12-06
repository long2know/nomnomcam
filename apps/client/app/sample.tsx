import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { fixture, formatNutrition, formatPortion, getSampleTray, type Nutrition } from "../src/meal-sample";
import { color, radius, space } from "../src/tokens";
import { Action, Body, Card, Heading, Page } from "../src/ui";

const nutrients = [
  { key: "kcalMilli", label: "Calories", unit: "kcal" },
  { key: "carbsMg", label: "Carbs", unit: "g" },
  { key: "proteinMg", label: "Protein", unit: "g" },
  { key: "fatMg", label: "Fat", unit: "g" },
] as const;

function NutritionValues({ nutrition }: { nutrition: Nutrition }) {
  return (
    <View style={styles.values}>
      {nutrients.map(({ key, label, unit }) => (
        <Text key={key} style={styles.metric}>{label}: {formatNutrition(nutrition[key], unit)}</Text>
      ))}
    </View>
  );
}

export default function Sample() {
  const [corrected, setCorrected] = useState(false);
  const { items, total } = getSampleTray(corrected);
  const correction = fixture.correction.operations[0];
  const original = fixture.components.find(({ id }) => id === correction.itemId);

  return (
    <Page title="Guest sample" description="This is an example, not a diary entry. Changes stay on this screen and are never saved.">
      <Card>
        <Heading level={2}>{fixture.title}</Heading>
        {items.map(({ id, name, quantity, unit, nutrition }) => (
          <View key={id} style={styles.item} testID={`sample-item-${id}`}>
            <Heading level={3}>{name}</Heading>
            <Body>{formatPortion(quantity, unit)}</Body>
            <NutritionValues nutrition={nutrition} />
          </View>
        ))}
      </Card>
      <Card testID="sample-totals">
        <Heading level={2}>Sample totals</Heading>
        <View accessibilityLiveRegion="polite" aria-atomic={true}>
          <NutritionValues nutrition={total} />
        </View>
      </Card>
      <Card>
        <Heading level={2}>Scripted portion correction</Heading>
        {original && (
          <Body>
            Change only the rice: {formatPortion(original.quantity, original.unit)} to {formatPortion(correction.quantity, correction.unit)}.
          </Body>
        )}
        <Action onPress={() => setCorrected((current) => !current)}>
          {corrected ? "Reset sample" : "Apply rice correction"}
        </Action>
      </Card>
    </Page>
  );
}

const styles = StyleSheet.create({
  item: {
    gap: space.xs,
    borderTopWidth: 1,
    borderTopColor: color.neutralStroke1,
    paddingTop: space.m,
  },
  values: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.s,
  },
  metric: {
    backgroundColor: color.neutralBackground3,
    borderRadius: radius.medium,
    paddingHorizontal: space.s,
    paddingVertical: space.xs,
    color: color.neutralForeground2,
    fontSize: 14,
    lineHeight: 20,
  },
});
