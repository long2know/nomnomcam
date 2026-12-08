import type { MealSnapshot } from "./draft-chat";
import { draftRowReadout, draftSummaryReadout } from "./draft-nutrition";
import type { DiaryItemV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion, hasAiNutrition, nutrients, type DisplayNutrition } from "./nutrition";

export const nutrientLine = (nutrition: DisplayNutrition) => nutrients
  .filter(({ key }) => nutrition[key] !== null)
  .map(({ key, label, unit }) => `${label}: ${formatNutrition(nutrition[key], unit)}`).join(" · ");

export const incomplete = (row: DiaryItemV1) => row.included && nutrients.some(({ key }) => row.nutrition[key] === null);

export function mealBreakdown(snapshot: MealSnapshot, detailed: boolean, serverSubtotal?: DisplayNutrition | null) {
  const { document } = snapshot;
  const included = document?.items.filter((row) => row.included) ?? [];
  const unresolved = included.filter(incomplete);
  const info = document && draftSummaryReadout(document, snapshot.title, snapshot.source === "original-photo");
  const summary = info && (info.partial || info.ai || !included.length) ? info : undefined;
  const total = !document ? snapshot.description : summary ? undefined : `Total · ${nutrientLine(document.totals)}`;
  const rows = detailed ? included.map((row) => {
    const missing = nutrients.filter(({ key }) => row.nutrition[key] === null).map(({ label }) => label.toLowerCase());
    const portion = formatPortion(row.portion.quantity, row.portion.unit);
    const readout = summary || hasAiNutrition(row) || missing.length ? draftRowReadout(row) : undefined;
    return { item: row, name: `${row.name} · ${portion}${row.origins.portion.kind === "estimated" ? " estimated" : ""}`, readout,
      detail: missing.length ? `Needs a source or portion for ${missing.join(", ")}.` : !readout ? nutrientLine(row.nutrition) : undefined,
      source: row.food ? `${row.food.source.publisher} · ${row.food.source.dataset} · ${row.food.foodId} v${row.food.version}` :
        !readout ? "Manual nutrition" : undefined };
  }) : [];
  const excluded = detailed ? document?.items.filter((row) => !row.included)
    .map((row) => `${row.name} · ${formatPortion(row.portion.quantity, row.portion.unit)}`) ?? [] : [];
  const partialFields = unresolved.some((row) => nutrients.some(({ key }) => row.nutrition[key] !== null));
  const partial = serverSubtotal && partialFields ? `Available fields across included foods (including incomplete rows, not the meal subtotal): ${nutrientLine(serverSubtotal)}`
    : serverSubtotal && summary?.partial && !summary.ai && summary.coveredCount ?
      `Known subtotal from ${summary.coveredCount} ${summary.coveredCount === 1 ? "food" : "foods"} with complete nutrition.` : undefined;
  return { rows, excluded, total, partial, summary };
}
