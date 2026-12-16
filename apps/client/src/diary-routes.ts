import type { ListDiaryMealsData } from "./generated/types.gen";

export type HistoryRange = Pick<NonNullable<ListDiaryMealsData["query"]>, "from" | "to">;

export const mealPhotoIntent = "meal-photo";
export const mealPhotoSignInHref = { pathname: "/account", params: { next: mealPhotoIntent } } as const;

export type MealEntryIntent = "photo" | "manual" | "chat" | "repeat";

export function mealEntryIntent(value: unknown): MealEntryIntent | undefined {
  return value === "photo" || value === "manual" || value === "chat" || value === "repeat" ? value : undefined;
}

export function mealEntryHref(entry: MealEntryIntent, diary: boolean, date?: string) {
  return { pathname: "/add-meal", params: { entry, diary: diary ? "1" : undefined, date: diary ? date : undefined } } as const;
}

export function diaryHref(pathname: "/" | "/add-meal" | "/history", params: HistoryRange & {
  date?: string; draft?: string; entry?: MealEntryIntent; item?: string;
} = {}) {
  return { pathname, params: { ...params, diary: "1" } } as const;
}

export function repeatDraftHref(draft: string, range: HistoryRange) {
  return diaryHref("/add-meal", { ...range, draft, entry: "repeat" });
}

export function mealHref(mealId: string, range: HistoryRange = {}) {
  return { pathname: "/meal/[mealId]", params: { ...range, mealId } } as const;
}

export function isResourceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function isDiaryDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function historyRange({ from, to }: { from?: unknown; to?: unknown }): HistoryRange {
  return { from: isDiaryDate(from) ? from : undefined, to: isDiaryDate(to) ? to : undefined };
}
