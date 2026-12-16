import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { Platform, View, useWindowDimensions, type TextInput } from "react-native";
import { ConfirmationDialog } from "../../src/confirmation-dialog";
import { formatStoredDiaryDate } from "../../src/date-time";
import { MealRow, NutritionSummary } from "../../src/diary";
import { diaryError, queryPath, staleMeal, useDiaryAction, useDiaryRead, useOpenMealDraft } from "../../src/diary-requests";
import { diaryHref, historyRange, isResourceId, mealHref, type HistoryRange } from "../../src/diary-routes";
import { Field } from "../../src/fields";
import type { GetDiaryMealResponse, ListSimilarDiaryMealsResponse } from "../../src/generated/types.gen";
import { MealPhotoSection } from "../../src/meal-photo";
import { DiaryReadNotice, formatEntryTime, PrivateDiary } from "../../src/private-diary";
import { confirmedMealText, formatPortion, mealEstimateNote, nutrients, nutritionSource } from "../../src/nutrition";
import { useSession } from "../../src/session";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, LedgerSection, Message, NotebookGrid, Page } from "../../src/ui";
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
  const read = useDiaryRead<GetDiaryMealResponse>(`/api/v1/meals/${mealId}`);
  if (!read.value) return (
    <Page title="Meal" eyebrow="Private diary">
      <DiaryReadNotice loading={read.loading} error={read.error} retry={read.reload} />
      <Action href={diaryHref("/history", range)} variant="secondary">Back to history</Action>
    </Page>
  );
  return <ConfirmedMeal key={read.value.version} meal={read.value} range={range} reload={read.reload} />;
}

function ConfirmedMeal({ meal, range, reload }: { meal: GetDiaryMealResponse; range: HistoryRange; reload: () => void }) {
  const router = useRouter();
  const wide = useWindowDimensions().width >= 820;
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const openDraft = useOpenMealDraft(range);
  const copy = useMealCopy(meal);
  const [confirm, setConfirm] = useState(false);
  const { document, version, mealId } = meal;
  const needsReload = staleMeal(failure) || staleMeal(copy.failure);
  const disabled = pending || copy.pending || needsReload || confirm;
  const history = diaryHref("/history", range);
  const edit = (item?: number) => void run(() => openDraft(meal, "edit", item));
  const remove = () => {
    setConfirm(false);
    void run(async () => {
      await privateRequest<void>(queryPath(`/api/v1/meals/${mealId}`, { expectedVersion: version }), { method: "DELETE" });
      router.replace(history);
    });
  };
  const actions = (
    <>
      <LedgerSection>
        <ActionGroup>
          <Action onPress={() => edit()} disabled={disabled}>Edit meal</Action>
          <Action variant="secondary" onPress={() => void run(() => openDraft(meal, "repeat"))} disabled={disabled}>Use again</Action>
        </ActionGroup>
        <Caption>Use again starts an unlogged draft for today without the photo or venue.</Caption>
        {pending && <Message>Waiting for the server…</Message>}
        {failure ? <Message error>{diaryError(failure)}</Message> : null}
        {needsReload && <Action onPress={reload} variant="secondary">Reload meal</Action>}
      </LedgerSection>
      <LedgerSection>
        <Heading level={2}>Manual tracker entry</Heading>
        <Caption>Paste into MyFitnessPal or another tracker. Nothing syncs automatically.</Caption>
        <ActionGroup>
          <Action variant="secondary" onPress={() => copy.write("foods")} disabled={disabled}>Copy foods &amp; portions</Action>
          <Action variant="secondary" onPress={() => copy.write("totals")} disabled={disabled}>Copy totals</Action>
        </ActionGroup>
        {copy.pending && <Message>Checking the confirmed meal…</Message>}
        {copy.failure ? <Message error>{diaryError(copy.failure)}</Message> : null}
        {!needsReload && copy.result && <CopyStatus result={copy.result} />}
      </LedgerSection>
      <ActionGroup>
        <Action href={diaryHref("/", { date: document.diaryDate })} variant="nav">View this day</Action>
        <Action href={history} variant="nav">Back to history</Action>
      </ActionGroup>
    </>
  );
  return (
    <Page title={document.title} eyebrow="Confirmed meal"
      description={`${formatStoredDiaryDate(document.diaryDate)} · ${formatEntryTime(document.eatenAtUtc, document.entryTimeZone)} · ${document.entryTimeZone}`}>
      <NotebookGrid
        summary={<>
          <NutritionSummary confirmed title="Meal totals" nutrition={document.totals} knownSubtotal={document.knownSubtotal}
            estimateNote={mealEstimateNote(document.items)} testID="meal-totals" />
          {wide && actions}
        </>}
        detail={(
          <LedgerSection>
            <Heading level={2}>Items</Heading>
            {document.items.map((item, index) => (
              <MealRow confirmed key={item.id} title={item.name}
                detail={item.portion.unit === "unspecified" || !item.included ? formatPortion(item.portion.quantity, item.portion.unit)
                  : `${formatPortion(item.portion.quantity, item.portion.unit)} · ${nutritionSource(item)}`}
                nutrition={item.nutrition} excluded={!item.included}
                action={item.included && <>
                  {item.origins.portion.kind === "estimated" && item.portion.unit !== "unspecified" && <Caption>Estimated portion</Caption>}
                  {nutrients.some(({ key }) => item.nutrition[key] === null) && (
                    <Action variant="nav" label={`Fill missing nutrition: ${item.name}`}
                      onPress={() => edit(index + 1)} disabled={disabled}>Fill missing nutrition</Action>
                  )}
                </>} />
            ))}
          </LedgerSection>
        )}
      />
      {!wide && actions}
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
      <MealPhotoSection mealId={mealId} hasPhoto={!!meal.hasPhoto} disabled={pending || confirm} />
      <SimilarMeals mealId={mealId} range={range} />
      <Action onPress={() => setConfirm(true)} variant="danger" disabled={disabled}>Delete meal</Action>
      <ConfirmationDialog open={confirm} title="Delete this meal?" description="This removes the confirmed meal from your diary. You can’t undo it."
        confirmLabel="Delete meal" onCancel={() => setConfirm(false)} onConfirm={remove} />
    </Page>
  );
}

type CopyResult = { label: string; fallback?: string };

function useMealCopy({ mealId, version }: GetDiaryMealResponse) {
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const [result, setResult] = useState<CopyResult>();
  const active = useRef<AbortController | null>(null);
  useFocusEffect(useCallback(() => () => active.current?.abort(), []));

  const write = (kind: "foods" | "totals") => void run(async () => {
    setResult(undefined);
    const controller = new AbortController();
    active.current = controller;
    const current = await privateRequest<GetDiaryMealResponse>(`/api/v1/meals/${mealId}`, { signal: controller.signal });
    if (current.mealId !== mealId || current.version !== version) throw new ApiError(409, "meal_version_conflict");
    const text = confirmedMealText(current, kind);
    const label = kind === "foods" ? "Foods & portions" : "Totals";
    try {
      if (Platform.OS !== "web" || !globalThis.isSecureContext || !navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(text);
      setResult({ label });
    } catch {
      setResult({ label, fallback: text });
    }
  });
  return { pending, failure, result, write };
}

function CopyStatus({ result }: { result: CopyResult }) {
  const text = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => { if (result.fallback) focusInView(text.current); }, [result]);
  return result.fallback ? (
    <>
      <Message error>Couldn’t copy. Select the text below and use your device’s Copy command.</Message>
      <Field label={`${result.label} to copy`} value={result.fallback} multiline editable={false} inputRef={text} />
    </>
  ) : <Message>{`${result.label} copied.`}</Message>;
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
