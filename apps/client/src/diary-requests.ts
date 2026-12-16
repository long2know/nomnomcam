import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { millisecondsToNextDiaryDay } from "./date-time";
import { diaryHref, repeatDraftHref, type HistoryRange } from "./diary-routes";
import type {
  DiaryMealSummaryV1, DiaryMealVersionV1, GetDiaryDayData, GetDiaryDayResponse, ListDiaryMealsData, OpenMealEditDraftResponse,
  OpenMealRepeatDraftResponse,
} from "./generated/types.gen";
import { useSession } from "./session";
import { type ApiPath, ApiError } from "./web-api";

export function queryPath<Path extends ApiPath>(path: Path, query: Record<string, string | number | undefined>): `${Path}${string}` {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value));
  }
  const search = params.toString();
  return `${path}${search ? `?${search}` : ""}`;
}

export function dayPath(query: GetDiaryDayData["query"] = {}) {
  return queryPath("/api/v1/diary", query);
}

export function historyPath(query: ListDiaryMealsData["query"] = {}) {
  return queryPath("/api/v1/meals", query);
}

type Read<T> = { path: ApiPath | null; value?: T; loading: boolean; error?: unknown };

export function useDiaryRead<T>(path: ApiPath | null, { refreshKey, background = false }: { refreshKey?: unknown; background?: boolean } = {}) {
  const { privateRequest } = useSession();
  const [read, setRead] = useState<Read<T>>({ path: null, loading: false });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt(next => next + 1), []);

  useEffect(() => {
    if (!path) {
      setRead({ path, loading: false });
      return;
    }
    const controller = new AbortController();
    setRead(previous => ({ path, loading: true, value: background && previous.path === path ? previous.value : undefined }));
    privateRequest<T>(path, { signal: controller.signal }).then(
      (value) => { if (!controller.signal.aborted) setRead({ path, value, loading: false }); },
      (error: unknown) => { if (!controller.signal.aborted) setRead({ path, error, loading: false }); },
    );
    return () => controller.abort();
  }, [path, privateRequest, attempt, refreshKey, background]);

  return {
    ...(read.path === path ? read : { value: undefined, error: undefined, loading: !!path }),
    reload,
    reloadCount: attempt,
  };
}

export function useDiaryDay(date: string | undefined, timeZone: string) {
  const day = useDiaryRead<GetDiaryDayResponse>(dayPath({ date }), { background: true });
  const { reload } = day;
  const zone = day.value?.timeZone ?? timeZone;
  const visited = useRef(false);

  // Refresh Today and its summaries, never the session or an editor. Browsers often deliver several wake events together.
  useFocusEffect(useCallback(() => {
    if (visited.current) reload();
    visited.current = true;
    if (typeof document === "undefined") return;
    let pending: ReturnType<typeof setTimeout>;
    const wake = () => {
      clearTimeout(pending);
      if (document.visibilityState !== "hidden") pending = setTimeout(reload, 50);
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) wake(); };
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", wake);
    document.addEventListener("resume", wake);
    return () => {
      clearTimeout(pending);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", wake);
      document.removeEventListener("resume", wake);
    };
  }, [reload]));

  useFocusEffect(useCallback(() => {
    if (date) return;
    let midnight: ReturnType<typeof setTimeout>;
    const schedule = () => {
      midnight = setTimeout(rollover, millisecondsToNextDiaryDay(new Date(), zone));
    };
    const rollover = () => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") reload();
      schedule();
    };
    schedule();
    return () => clearTimeout(midnight);
  }, [date, zone, reload]));

  return day;
}

export function useOpenMealDraft(range: HistoryRange = {}) {
  const { privateRequest } = useSession();
  const router = useRouter();
  const active = useRef<AbortController | null>(null);
  useFocusEffect(useCallback(() => () => active.current?.abort(), []));
  return async ({ mealId, version }: Pick<DiaryMealSummaryV1, "mealId" | "version">, action: "repeat" | "edit", item?: number) => {
    const body: DiaryMealVersionV1 = { expectedVersion: version };
    const controller = new AbortController();
    active.current = controller;
    const draft = await privateRequest<OpenMealRepeatDraftResponse | OpenMealEditDraftResponse>(
      `/api/v1/meals/${mealId}/${action}-draft`, { method: "POST", body, signal: controller.signal });
    router.push(action === "repeat" ? repeatDraftHref(draft.draftId, range)
      : diaryHref("/add-meal", { ...range, draft: draft.draftId, item: item?.toString() }));
  };
}

export function staleMeal(error: unknown) {
  return error instanceof ApiError && (error.code === "meal_version_conflict" || error.status === 404);
}

export function useDiaryAction() {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const active = useRef(false);
  const run = async (task: () => Promise<void>) => {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setFailure(undefined);
    try {
      await task();
    } catch (error) {
      setFailure(error);
    } finally {
      active.current = false;
      setPending(false);
    }
  };
  return { pending, failure, run };
}

export function diaryError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This entry is unavailable. It may have been removed or expired.";
    switch (error.code) {
      case "draft_revision_conflict":
      case "meal_version_conflict":
        return "This entry changed elsewhere. Reload the server version before making changes.";
      case "invalid_diary": return "The diary didn’t accept these details. Check the date, time and portions.";
      case "invalid_search_query": return "Search with 1–8 different words, up to 120 characters.";
      case "diary_busy": return "The diary is busy. Wait a moment, then try again.";
      case "authentication_required": return "Sign in again to view your diary.";
      case "offline": return "The diary couldn’t be reached. Check your connection and try again.";
      case "request_timeout": return "The diary didn’t answer in time. Please try again.";
    }
  }
  return "The diary request didn’t complete. Please try again.";
}
