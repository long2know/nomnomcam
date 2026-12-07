import type { ListDiaryMealsData } from "./generated/types.gen";

export type HistoryRange = Pick<NonNullable<ListDiaryMealsData["query"]>, "from" | "to">;

export const mealPhotoIntent = "meal-photo";
export const mealPhotoSignInHref = { pathname: "/account", params: { next: mealPhotoIntent } } as const;

export type MealEntryIntent = "photo" | "manual";

export function mealEntryIntent(value: unknown): MealEntryIntent | undefined {
  return value === "photo" || value === "manual" ? value : undefined;
}

export function mealEntryHref(entry: MealEntryIntent, diary: boolean) {
  return { pathname: "/add-meal", params: { entry, diary: diary ? "1" : undefined } } as const;
}

export function diaryHref(pathname: "/" | "/add-meal" | "/history", params: HistoryRange & { draft?: string } = {}) {
  return { pathname, params: { ...params, diary: "1" } } as const;
}

export function mealHref(mealId: string, range: HistoryRange = {}) {
  return { pathname: "/meal/[mealId]", params: { ...range, mealId } } as const;
}

export function isResourceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function isDiaryDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function historyRange({ from, to }: { from?: unknown; to?: unknown }): HistoryRange {
  return { from: isDiaryDate(from) ? from : undefined, to: isDiaryDate(to) ? to : undefined };
}
