import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { View } from "react-native";
import { formatStoredDiaryDate } from "./date-time";
import { diaryError } from "./diary-requests";
import { diaryHref, isDiaryDate, isResourceId, mealHref, type HistoryRange } from "./diary-routes";
import type { DiaryMealVersionV1, DiaryPhotoMatchV1, FindDiaryPhotoMatchesResponse, GetDiaryMealResponse, OpenMealRepeatDraftResponse } from "./generated/types.gen";
import { MealPhotoThumbnail } from "./meal-photo";
import { rejectedPhotoUpload } from "./meal-photo-requests";
import type { PhotoAttachment } from "./photo-picker";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Heading, LedgerSection, Message } from "./ui";
import { ApiError } from "./web-api";

type Activity = "match" | "repeat";
const fallback = "You can still analyze as a new meal or enter it by hand.";

export function PhotoMatches({ photo, range, disabled }: { photo: PhotoAttachment; range: HistoryRange; disabled: boolean }) {
  const router = useRouter();
  const { privateRequest } = useSession();
  const labelId = useId();
  const active = useRef<AbortController | null>(null);
  const [activity, setActivity] = useState<Activity>();
  const [candidates, setCandidates] = useState<DiaryPhotoMatchV1[]>();
  const [failure, setFailure] = useState<string>();

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setActivity(undefined);
  }, []);
  useFocusEffect(useCallback(() => {
    const leave = () => {
      cancel();
      setCandidates(undefined);
      setFailure(undefined);
    };
    if (typeof document !== "undefined") window.addEventListener("pagehide", leave);
    return () => {
      if (typeof document !== "undefined") window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [cancel]));
  useEffect(() => { if (disabled) cancel(); }, [cancel, disabled]);

  const run = async (kind: Activity, work: (signal: AbortSignal) => Promise<void>) => {
    if (disabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setActivity(kind);
    setFailure(undefined);
    try {
      await work(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (kind === "repeat") setFailure(diaryError(error));
      else if (error instanceof ApiError && error.code === "photo_matches_unavailable") {
        setFailure(`Local photo matching is unavailable. ${fallback}`);
      } else setFailure(`${rejectedPhotoUpload(error) ?? "Couldn’t compare this photo to your saved meals."} ${fallback}`);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setActivity(undefined);
      }
    }
  };
  const match = () => void run("match", async (signal) => {
    setCandidates(undefined);
    const { candidates } = await privateRequest<FindDiaryPhotoMatchesResponse>("/api/v1/meals/photo-matches", {
      ...photo.imageUpload("POST"), signal,
    });
    if (!Array.isArray(candidates) || candidates.length > 3 || !candidates.every((candidate) =>
      isResourceId(candidate?.mealId) && isDiaryDate(candidate.diaryDate) && typeof candidate.title === "string")) {
      throw new ApiError(200, "invalid_response");
    }
    setCandidates(candidates);
  });
  const repeat = (id: string) => void run("repeat", async (signal) => {
    const meal = await privateRequest<GetDiaryMealResponse>(`/api/v1/meals/${id}`, { signal });
    const body: DiaryMealVersionV1 = { expectedVersion: meal.version };
    const draft = await privateRequest<OpenMealRepeatDraftResponse>(`/api/v1/meals/${id}/repeat-draft`, { method: "POST", body, signal });
    router.push(diaryHref("/add-meal", { ...range, draft: draft.draftId }));
  });
  const busy = disabled || !!activity;

  return (
    <View testID="private-photo-matches" style={{ gap: space.s }}>
      <Caption>Compare this photo to your own kept meal photos on this server. Matching doesn’t keep this upload or log anything.</Caption>
      <ActionGroup>
        <Action variant="secondary" disabled={busy} onPress={match}>Find similar saved meals</Action>
        {activity === "match" && <Action variant="secondary" onPress={cancel}>Cancel matching</Action>}
      </ActionGroup>
      {activity && <Message>{activity === "match" ? "Comparing with your kept photos…" : "Opening an unlogged draft…"}</Message>}
      {failure && <Message error>{failure}</Message>}
      {candidates?.length === 0 && <Message>{`No close visual matches among your indexed photos. ${fallback}`}</Message>}
      {!!candidates?.length && (
        <LedgerSection>
          <Heading level={3} id={labelId}>Possible repeats</Heading>
          <Caption>A visual match may be a different meal. Check ingredients and portions. Use again starts an unlogged draft without copying the photo.</Caption>
          <View role="list" aria-labelledby={labelId} style={{ gap: space.m }}>
            {candidates.map(({ mealId, title, diaryDate }) => (
              <View key={mealId} role="listitem" style={{ gap: space.xs }}>
                <MealPhotoThumbnail mealId={mealId} title={title} />
                <Body>{title}</Body>
                <Caption>{`Possible repeat · ${formatStoredDiaryDate(diaryDate)}`}</Caption>
                <ActionGroup>
                  <Action variant="secondary" label={`Open meal: ${title}`} href={mealHref(mealId, range)}>Open meal</Action>
                  <Action variant="secondary" label={`Use again: ${title}`} disabled={busy} onPress={() => repeat(mealId)}>Use again</Action>
                </ActionGroup>
              </View>
            ))}
          </View>
        </LedgerSection>
      )}
    </View>
  );
}
