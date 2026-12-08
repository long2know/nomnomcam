import type { MealSnapshot } from "./draft-chat";
import type { DiaryItemV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion, knownCoverage, nutrients, type DisplayNutrition } from "./nutrition";

export const nutrientLine = (nutrition: DisplayNutrition) => nutrients
  .filter(({ key }) => nutrition[key] !== null)
  .map(({ key, label, unit }) => `${label}: ${formatNutrition(nutrition[key], unit)}`).join(" · ");

export const incomplete = (row: DiaryItemV1) => row.included && nutrients.some(({ key }) => row.nutrition[key] === null);

export function mealBreakdown(snapshot: MealSnapshot, detailed: boolean, serverSubtotal?: DisplayNutrition | null) {
  const { document } = snapshot;
  const included = document?.items.filter((row) => row.included) ?? [];
  const unresolved = included.filter(incomplete);
  const { foods, amounts } = knownCoverage(included);
  const values = unresolved.length ? serverSubtotal ?? amounts : document?.totals ?? amounts;
  const total = !document ? snapshot.description : !included.length ? "No foods are included in this total."
    : !foods ? "No nutrition is known yet. Choose a food reference and a measured portion."
      : `${unresolved.length ? `Known subtotal from ${foods} ${foods === 1 ? "food" : "foods"}` : "Total"} · ${nutrientLine(values)}`;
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
  const partial = unresolved.length && foods ? "Partial, not a meal total. Only available values are counted for each nutrient." : "";
  return { rows, excluded, total, partial };
}
