import type { DiaryItemV1, Nutrition } from "./generated/types.gen";

export type DisplayNutrition = { readonly [Key in keyof Nutrition]: number | null };

export const nutrients = [
  { key: "kcalMilli", label: "Calories", unit: "kcal" },
  { key: "carbsMg", label: "Carbs", unit: "g" },
  { key: "proteinMg", label: "Protein", unit: "g" },
  { key: "fatMg", label: "Fat", unit: "g" },
] as const;

export function knownCoverage(rows: readonly { included: boolean; nutrition: DisplayNutrition }[]) {
  const amounts: Record<keyof DisplayNutrition, number | null> = { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null };
  let foods = 0;
  for (const row of rows) {
    if (!row.included || !nutrients.some(({ key }) => row.nutrition[key] !== null)) continue;
    foods++;
    // Amounts are already projected by the server, in integer milli-units, not reference-serving estimates.
    for (const { key } of nutrients) {
      const value = row.nutrition[key];
      if (value !== null) amounts[key] = (amounts[key] ?? 0) + value;
    }
  }
  return { foods, amounts };
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

export function hasAiNutrition(row: DiaryItemV1) {
  return nutrients.some(({ key }) => row.origins[key].kind === "estimated");
}

export function formatPortion(quantity: number, unit: string) {
  if (unit === "unspecified") return "amount unknown";
  return `${number.format(quantity)} ${portionUnitLabel(unit, quantity)}`;
}

export function portionUnitLabel(unit: string, quantity = 1) {
  const suffix = quantity > 1 ? "s" : "";
  switch (unit) {
    case "cup_cooked": return `cup${suffix} cooked`;
    case "tbsp_cooked": return "tbsp cooked";
    case "cup": case "tablespoon": case "piece": case "portion": return `${unit}${suffix}`;
    default: return unit.replaceAll("_", " ");
  }
}

export function formatNutrition(value: number | null, unit: "g" | "kcal") {
  return value === null ? "Unknown" : `${formatNutritionAmount(value)} ${unit}`;
}

export function formatNutritionAmount(value: number) {
  return number.format(value / 1000);
}
