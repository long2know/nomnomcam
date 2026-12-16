import type { DiaryItemV1, DiaryMealV1, Nutrition } from "./generated/types.gen";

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

export function nutritionFacts(totals: DisplayNutrition, knownSubtotal?: DisplayNutrition) {
  return nutrients.map(({ key, label, unit }) => {
    const value = totals[key] ?? knownSubtotal?.[key] ?? null;
    const partial = totals[key] === null && value !== null;
    const suffix = partial ? `${unit} known` : unit;
    return { key, label, value, suffix, amount: value === null ? "Unknown" : `${formatNutritionAmount(value)} ${suffix}` };
  });
}

export function subtotalTitle(known: DisplayNutrition) {
  return nutrients.some(({ key }) => known[key] !== null) ? "Known nutrition subtotal" : "Nutrition unknown";
}

export function nutritionSource(item: DiaryItemV1) {
  if (hasAiNutrition(item)) {
    const source = (item.nutritionEstimate?.source ?? item.estimateBasis?.source) === "chat_model"
      ? "Chat estimate · not official nutrition" : "AI estimate";
    return nutrients.some(({ key }) => item.origins[key].kind === "manual") ? `${source} + manual edits` : source;
  }
  if (item.food) return "Catalog nutrition";
  return nutrients.some(({ key }) => item.nutrition[key] !== null) ? "Manual nutrition" : "Nutrition unknown";
}

export function mealEstimateNote(items: DiaryItemV1[]) {
  const contributing = items.filter(item => item.included && nutrients.some(({ key }) => item.nutrition[key] !== null));
  const nutrition = contributing.some(hasAiNutrition);
  const portions = contributing.some(item => item.origins.portion.kind === "estimated");
  return nutrition ? `Includes estimated nutrition${portions ? " and portions" : ""}.` : portions ? "Includes estimated portions." : undefined;
}

export function confirmedMealText({ document }: DiaryMealV1, kind: "foods" | "totals") {
  const included = document.items.filter(item => item.included);
  if (kind === "foods") {
    return ["Foods & portions", ...included.map(item => {
      const { quantity, unit } = item.portion;
      const estimated = unit !== "unspecified" && item.origins.portion.kind === "estimated";
      const missing = nutrients.filter(({ key }) => item.nutrition[key] === null);
      return [
        `${item.name}: ${formatPortion(quantity, unit)}${estimated ? " (estimated)" : ""}`,
        nutritionSource(item),
        missing.length && missing.length < nutrients.length && `Missing: ${missing.map(({ label }) => label).join(", ")}`,
      ].filter(Boolean).join(" · ");
    })].join("\n");
  }
  const { totals, knownSubtotal } = document;
  const facts = nutritionFacts(totals, knownSubtotal);
  return [
    knownSubtotal ? `${subtotalTitle(knownSubtotal)} · Incomplete` : "Meal totals",
    ...facts.map(({ key, label, amount }) => {
      const estimated = included.some(item => item.nutrition[key] !== null &&
        (item.origins[key].kind === "estimated" || item.origins.portion.kind === "estimated"));
      return `${label}: ${amount}${estimated ? " (estimated)" : ""}`;
    }),
    mealEstimateNote(included),
  ].filter(Boolean).join("\n");
}
