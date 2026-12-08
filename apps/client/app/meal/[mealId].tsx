import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { ConfirmationDialog } from "../../src/confirmation-dialog";
import { formatStoredDiaryDate } from "../../src/date-time";
import { MealRow, NutritionSummary } from "../../src/diary";
import { diaryError, queryPath, useDiaryAction, useDiaryRead } from "../../src/diary-requests";
import { diaryHref, historyRange, isResourceId, type HistoryRange } from "../../src/diary-routes";
import type { DiaryMealVersionV1, GetDiaryMealResponse, OpenMealEditDraftResponse } from "../../src/generated/types.gen";
import { DiaryReadNotice, formatEntryTime, PrivateDiary } from "../../src/private-diary";
import { formatPortion } from "../../src/nutrition";
import { useSession } from "../../src/session";
import { Action, ActionGroup, Body, Heading, LedgerSection, Message, NotebookGrid, Page } from "../../src/ui";
import { ApiError } from "../../src/web-api";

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
  const stale = failure instanceof ApiError && failure.code === "meal_version_conflict";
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
          {document.metadata.description && <Body>{document.metadata.description}</Body>}
        </LedgerSection>
      )}
      <NotebookGrid
        summary={<NutritionSummary title="Meal totals" nutrition={document.totals} testID="meal-totals" />}
        detail={(
          <LedgerSection>
            <Heading level={2}>Items</Heading>
            {document.items.map((item) => (
              <MealRow
                key={item.id}
                title={item.name}
                detail={formatPortion(item.portion.quantity, item.portion.unit)}
                nutrition={item.nutrition}
                excluded={!item.included}
              />
            ))}
            {pending && <Message>Waiting for the server…</Message>}
            {failure ? <Message error>{diaryError(failure)}</Message> : null}
            <ActionGroup>
              <Action onPress={edit} disabled={pending || stale}>Edit meal</Action>
              <Action onPress={() => setConfirm(true)} variant="danger" disabled={pending || stale}>Delete meal</Action>
              {stale && <Action onPress={() => void run(async () => read.reload())} variant="secondary">Reload meal</Action>}
            </ActionGroup>
          </LedgerSection>
        )}
      />
      <ConfirmationDialog open={confirm} title="Delete this meal?" description="This removes the confirmed meal from your diary. You can’t undo it."
        confirmLabel="Delete meal" onCancel={() => setConfirm(false)} onConfirm={remove} />
    </Page>
  );
}
