import { useEffect, useRef, useState } from "react";
import type { GetDiaryDayData, ListDiaryMealsData, SearchFoodsData } from "./generated/types.gen";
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

export function foodPath(query: SearchFoodsData["query"] = {}) {
  return queryPath("/api/v1/foods", query);
}

type Read<T> = { path: ApiPath | null; value?: T; loading: boolean; error?: unknown };

export function useDiaryRead<T>(path: ApiPath | null) {
  const { privateRequest } = useSession();
  const [read, setRead] = useState<Read<T>>({ path: null, loading: false });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!path) {
      setRead({ path, loading: false });
      return;
    }
    const controller = new AbortController();
    setRead({ path, loading: true });
    privateRequest<T>(path, { signal: controller.signal }).then(
      (value) => { if (!controller.signal.aborted) setRead({ path, value, loading: false }); },
      (error: unknown) => { if (!controller.signal.aborted) setRead({ path, error, loading: false }); },
    );
    return () => controller.abort();
  }, [path, privateRequest, attempt]);

  return {
    ...(read.path === path ? read : { value: undefined, error: undefined, loading: !!path }),
    reload: () => setAttempt((next) => next + 1),
  };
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
