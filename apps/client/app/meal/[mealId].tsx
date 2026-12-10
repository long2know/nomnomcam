import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { ConfirmationDialog } from "../../src/confirmation-dialog";
import { formatStoredDiaryDate } from "../../src/date-time";
import { MealRow, NutritionSummary } from "../../src/diary";
import { diaryError, queryPath, useDiaryAction, useDiaryRead } from "../../src/diary-requests";
import { diaryHref, historyRange, isResourceId, mealHref, type HistoryRange } from "../../src/diary-routes";
import type {
  DiaryMealVersionV1, GetDiaryMealResponse, ListSimilarDiaryMealsResponse, OpenMealEditDraftResponse, OpenMealRepeatDraftResponse,
} from "../../src/generated/types.gen";
import { MealPhotoSection } from "../../src/meal-photo";
import { DiaryReadNotice, formatEntryTime, PrivateDiary } from "../../src/private-diary";
import { formatPortion, hasAiNutrition } from "../../src/nutrition";
import { useSession } from "../../src/session";
import { Action, ActionGroup, Body, Heading, LedgerSection, Message, NotebookGrid, Page } from "../../src/ui";
import { ApiError } from "../../src/web-api";
import { VenueAttribution } from "../../src/venue-display";

export default function MealDetail() {
  const params = useLocalSearchParams<{ mealId?: string; from?: string; to?: string }>();
  const { mealId } = params;
  const range = historyRange(params);
  if (!isResourceId(mealId)) {
    return <Page title="Meal"><Message error>This meal link isn’t valid.</Message><Action href={diaryHref("/history")}>Back to history</Action></Page>;
  }
  return <PrivateDiary title="Meal">{() => <MealContent key={mealId} mealId={mealId} range={range} />}</PrivateDiary>;
}

function MealContent({ mealId, range }: { mealId: string; range: HistoryRange }) {
  const router = useRouter();
  const { privateRequest } = useSession();
  const read = useDiaryRead<GetDiaryMealResponse>(`/api/v1/meals/${mealId}`);
  const { pending, failure, run } = useDiaryAction();
  const [confirm, setConfirm] = useState(false);
  const meal = read.value;
  const needsReload = failure instanceof ApiError && (failure.code === "meal_version_conflict" || failure.status === 404);
  const history = diaryHref("/history", range);
  if (!meal) return (
    <Page title="Meal" eyebrow="Private diary">
      <DiaryReadNotice loading={read.loading} error={read.error} retry={read.reload} />
      <Action href={history} variant="secondary">Back to history</Action>
    </Page>
  );
  const { document, version } = meal;
  const edit = () => void run(async () => {
    const body: DiaryMealVersionV1 = { expectedVersion: version };
    const draft = await privateRequest<OpenMealEditDraftResponse>(`/api/v1/meals/${mealId}/edit-draft`, { method: "POST", body });
    router.push(diaryHref("/add-meal", { ...range, draft: draft.draftId }));
  });
  const repeat = () => void run(async () => {
    const body: DiaryMealVersionV1 = { expectedVersion: version };
    const draft = await privateRequest<OpenMealRepeatDraftResponse>(`/api/v1/meals/${mealId}/repeat-draft`, { method: "POST", body });
    router.push(diaryHref("/add-meal", { ...range, draft: draft.draftId }));
  });
  const remove = () => {
    setConfirm(false);
    void run(async () => {
      await privateRequest<void>(queryPath(`/api/v1/meals/${mealId}`, { expectedVersion: version }), { method: "DELETE" });
      router.replace(history);
    });
  };
  return (
    <Page title={document.title} eyebrow="Confirmed meal"
      description={`${formatStoredDiaryDate(document.diaryDate)} · ${formatEntryTime(document.eatenAtUtc, document.entryTimeZone)} · ${document.entryTimeZone}`}>
      <Action href={history} variant="secondary">Back to history</Action>
      {document.metadata && (
        <LedgerSection>
          <Heading level={2}>Meal details</Heading>
          {document.metadata.dishName && <Body>Dish: {document.metadata.dishName}</Body>}
          {document.metadata.restaurantName && <Body>Restaurant: {document.metadata.restaurantName}</Body>}
          {document.metadata.locality && <Body>Stated locality: {document.metadata.locality}</Body>}
          {document.metadata.venue && <><Body>Public venue: {document.metadata.venue.label} · {document.metadata.venue.locality}</Body><VenueAttribution /></>}
          {document.metadata.description && <Body>{document.metadata.description}</Body>}
        </LedgerSection>
      )}
      <LedgerSection>
        <Heading level={2}>Have this again?</Heading>
        <Body>Start a new unlogged draft for today, without copying the photo. Check ingredients and adjust portions before logging.</Body>
        <Action onPress={repeat} disabled={pending || needsReload}>Use again</Action>
      </LedgerSection>
      {pending && <Message>Waiting for the server…</Message>}
      {failure ? <Message error>{diaryError(failure)}</Message> : null}
      {needsReload && <Action onPress={() => void run(async () => read.reload())} variant="secondary">Reload meal</Action>}
      <NotebookGrid
        summary={<NutritionSummary title="Meal totals" nutrition={document.totals} knownSubtotal={document.knownSubtotal} testID="meal-totals" />}
        detail={(
          <LedgerSection>
            <Heading level={2}>Items</Heading>
            {document.items.map((item) => (
              <MealRow
                key={item.id}
                title={item.name}
                detail={`${formatPortion(item.portion.quantity, item.portion.unit)}${hasAiNutrition(item) ?
                  item.nutritionEstimate?.source === "chat_model" ? " · Chat estimate · not official nutrition" : " · AI estimate" : ""}`}
                nutrition={item.nutrition}
                excluded={!item.included}
              />
            ))}
            <ActionGroup>
              <Action onPress={edit} disabled={pending || needsReload}>Edit meal</Action>
              <Action onPress={() => setConfirm(true)} variant="danger" disabled={pending || needsReload}>Delete meal</Action>
            </ActionGroup>
          </LedgerSection>
        )}
      />
      <MealPhotoSection mealId={mealId} hasPhoto={!!meal.hasPhoto} disabled={pending || confirm} />
      <SimilarMeals mealId={mealId} range={range} />
      <ConfirmationDialog open={confirm} title="Delete this meal?" description="This removes the confirmed meal from your diary. You can’t undo it."
        confirmLabel="Delete meal" onCancel={() => setConfirm(false)} onConfirm={remove} />
    </Page>
  );
}

function SimilarMeals({ mealId, range }: { mealId: string; range: HistoryRange }) {
  const read = useDiaryRead<ListSimilarDiaryMealsResponse>(`/api/v1/meals/${mealId}/similar`);
  const meals = read.value?.meals;
  if (!read.error && !meals?.length) return null;
  return (
    <LedgerSection>
      <Heading level={2} id="similar-saved-dishes">Similar saved dishes</Heading>
      {read.error ? <DiaryReadNotice loading={read.loading} error={read.error} retry={read.reload} /> : (
        <View role="list" aria-labelledby="similar-saved-dishes">
          {meals?.map((meal) => (
            <MealRow key={meal.mealId} title={meal.title} detail={formatStoredDiaryDate(meal.diaryDate)}
              nutrition={meal.totals} knownSubtotal={meal.knownSubtotal} href={mealHref(meal.mealId, range)} />
          ))}
        </View>
      )}
    </LedgerSection>
  );
}
