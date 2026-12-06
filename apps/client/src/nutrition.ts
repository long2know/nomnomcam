import type { Nutrition } from "./generated/types.gen";

export type DisplayNutrition = { readonly [Key in keyof Nutrition]: number | null };

export const nutrients = [
  { key: "kcalMilli", label: "Calories", unit: "kcal" },
  { key: "carbsMg", label: "Carbs", unit: "g" },
  { key: "proteinMg", label: "Protein", unit: "g" },
  { key: "fatMg", label: "Fat", unit: "g" },
] as const;

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

export function formatPortion(quantity: number, unit: string) {
  const name = unit.replaceAll("_", " ");
  const suffix = quantity > 1 ? "s" : "";
  const label = unit === "cup_cooked" ? `cup${suffix} cooked`
    : unit === "cup" || unit === "tablespoon" ? `${name}${suffix}` : name;
  return `${number.format(quantity)} ${label}`;
}

export function formatNutrition(value: number | null, unit: "g" | "kcal") {
  return value === null ? "Unknown" : `${formatNutritionAmount(value)} ${unit}`;
}

export function formatNutritionAmount(value: number) {
  return number.format(value / 1000);
}
