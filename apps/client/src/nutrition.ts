import type { DiaryItemV1, Nutrition } from "./generated/types.gen";

export type DisplayNutrition = { readonly [Key in keyof Nutrition]: number | null };

export const nutrients = [
  { key: "kcalMilli", label: "Calories", unit: "kcal" },
  { key: "carbsMg", label: "Carbs", unit: "g" },
  { key: "proteinMg", label: "Protein", unit: "g" },
  { key: "fatMg", label: "Fat", unit: "g" },
] as const;

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

export function hasAiNutrition(row: DiaryItemV1) {
  return nutrients.some(({ key }) => row.origins[key].kind === "estimated");
}

export function formatPortion(quantity: number, unit: string) {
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
