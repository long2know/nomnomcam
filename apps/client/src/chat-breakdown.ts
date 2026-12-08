import type { MealSnapshot } from "./draft-chat";
import type { DiaryItemV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion, nutrients, type DisplayNutrition } from "./nutrition";

export const nutrientLine = (nutrition: DisplayNutrition) => nutrients
  .filter(({ key }) => nutrition[key] !== null)
  .map(({ key, label, unit }) => `${label}: ${formatNutrition(nutrition[key], unit)}`).join(" · ");

export const incomplete = (row: DiaryItemV1) => row.included && nutrients.some(({ key }) => row.nutrition[key] === null);

export function mealBreakdown(snapshot: MealSnapshot, detailed: boolean, serverSubtotal?: DisplayNutrition | null) {
  const { document } = snapshot;
  const included = document?.items.filter((row) => row.included) ?? [];
  const unresolved = included.filter(incomplete);
  const contributing = included.filter((row) => nutrients.some(({ key }) => row.nutrition[key] !== null));
  // Sum only server-projected nutrients. A missing measurement never contributes zero.
  const known: Record<keyof DisplayNutrition, number | null> = { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null };
  for (const { key } of nutrients) {
    const values = contributing.flatMap((row) => row.nutrition[key] === null ? [] : [row.nutrition[key]]);
    if (values.length) known[key] = values.reduce((sum, value) => sum + value, 0);
  }
  const values = unresolved.length ? serverSubtotal ?? known : document?.totals;
  const total = !document ? snapshot.description : !included.length ? "No foods are included in this total."
    : !contributing.length ? "No nutrition is known yet. Choose a food reference and a measured portion."
      : `${unresolved.length ? `Known subtotal from ${contributing.length} ${contributing.length === 1 ? "food" : "foods"}` : "Total"} · ${values && nutrientLine(values)}`;
  const rows = detailed ? included.map((row) => {
    const missing = nutrients.filter(({ key }) => row.nutrition[key] === null).map(({ label }) => label.toLowerCase());
    const portion = formatPortion(row.portion.quantity, row.portion.unit);
    return {
      id: row.id, name: `${row.name} · ${portion}${row.origins.portion.kind === "estimated" ? " estimated" : ""}`,
      detail: [nutrientLine(row.nutrition), missing.length ? `Needs a source or portion for ${missing.join(", ")}.` : ""].filter(Boolean).join("\n"),
      source: row.food ? `${row.food.source.publisher} · ${row.food.source.dataset} · ${row.food.foodId} v${row.food.version}` : undefined,
    };
  }) : [];
  const excluded = detailed ? document?.items.filter((row) => !row.included)
    .map((row) => `${row.name} · ${formatPortion(row.portion.quantity, row.portion.unit)}`) ?? [] : [];
  const partial = unresolved.length && contributing.length ? "Partial, not a meal total. Only available values are counted for each nutrient." : "";
  return { rows, excluded, total, partial };
}
