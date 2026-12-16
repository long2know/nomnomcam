import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { DateTimeField } from "../src/date-time-field";
import { DiaryNotice } from "../src/diary";
import { diaryError, historyPath, useDiaryAction, useDiaryRead } from "../src/diary-requests";
import { diaryHref, historyRange, type HistoryRange } from "../src/diary-routes";
import { Field } from "../src/fields";
import type { ListDiaryMealsResponse } from "../src/generated/types.gen";
import { DiaryReadNotice, MealSummaries, PrivateDiary, useDiaryScope } from "../src/private-diary";
import { useSession } from "../src/session";
import { space } from "../src/tokens";
import { Action, ActionGroup, Message, NotebookGrid, Page, accountHref } from "../src/ui";

export default function History() {
  const params = useLocalSearchParams<{ diary?: string; from?: string; to?: string }>();
  const range = historyRange(params);
  if (params.diary === "1") {
    return (
      <PrivateDiary title="History">
        {() => <PrivateHistory key={historyPath(range)} range={range} />}
      </PrivateDiary>
    );
  }
  return (
    <Page title="History" eyebrow="Kitchen notebook" description="Only confirmed meals belong in your diary history.">
      <DiaryNotice
        kind="unavailable"
        detail="This preview isn’t connected to a diary, so it can’t show your meal history."
        action={<Action href={accountHref}>Sign in</Action>}
      />
      <Action href="/sample" variant="secondary">Try guest sample</Action>
    </Page>
  );
}

function PrivateHistory({ range }: { range: HistoryRange }) {
  const router = useRouter();
  const { query, setQuery } = useDiaryScope();
  const [searchText, setSearchText] = useState(query);
  const [from, setFrom] = useState(range.from ?? "");
  const [to, setTo] = useState(range.to ?? "");
  const [datesOpen, setDatesOpen] = useState(!!range.from || !!range.to);
  const invalid = !!from && !!to && from > to;
  const reversed = !!range.from && !!range.to && range.from > range.to;
  const path = historyPath({ ...range, query: query || undefined });
  const read = useDiaryRead<ListDiaryMealsResponse>(reversed ? null : path);
  const search = () => setQuery(searchText.trim());
  return (
    <Page title="History" eyebrow="Confirmed meals">
      <NotebookGrid summary={(
        <View style={styles.filters}>
          <Field label="Search saved dishes" placeholder="Dish, ingredient or restaurant"
            value={searchText} onChangeText={setSearchText} maxLength={120} returnKeyType="search" onSubmitEditing={search} />
          <ActionGroup>
            <Action onPress={search}>Search</Action>
            <Action variant="secondary" expanded={datesOpen} onPress={() => setDatesOpen(!datesOpen)}>Date range</Action>
            {!!(searchText || query) && <Action variant="nav" onPress={() => {
              setSearchText("");
              setQuery("");
            }}>Clear search</Action>}
          </ActionGroup>
          {datesOpen && <>
            <View style={styles.dates}>
              <View style={styles.field}><DateTimeField kind="date" label="From date" value={from} onChange={setFrom} /></View>
              <View style={styles.field}><DateTimeField kind="date" label="To date" value={to} onChange={setTo} /></View>
            </View>
            {invalid && <Message error>The end date must be on or after the start date.</Message>}
            <ActionGroup>
              <Action onPress={() => router.push(diaryHref("/history", historyRange({ from, to })))} disabled={invalid}>Apply dates</Action>
              <Action variant="secondary" onPress={() => router.push(diaryHref("/history"))}>Clear dates</Action>
            </ActionGroup>
          </>}
        </View>
      )} detail={reversed ? <DiaryNotice kind="unavailable" detail="Choose a valid date range to view meals." /> :
        read.value ? <HistoryEntries key={path} first={read.value} range={range} query={query} /> :
          <DiaryReadNotice loading={read.loading} error={read.error} retry={read.reload} />} />
    </Page>
  );
}

const styles = StyleSheet.create({
  filters: { gap: space.s },
  dates: { flexDirection: "row", flexWrap: "wrap", gap: space.s },
  field: { flexGrow: 1, flexBasis: 155, minWidth: 0 },
});

function HistoryEntries({ first, range, query }: { first: ListDiaryMealsResponse; range: HistoryRange; query: string }) {
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const [page, setPage] = useState(first);
  const loadMore = () => {
    if (!page.nextCursor) return;
    const cursor = page.nextCursor;
    void run(async () => {
      const next = await privateRequest<ListDiaryMealsResponse>(historyPath({ ...range, query: query || undefined, cursor }));
      setPage((previous) => ({
        meals: [...new Map([...previous.meals, ...next.meals].map((meal) => [meal.mealId, meal])).values()],
        nextCursor: next.nextCursor,
      }));
    });
  };

  if (!page.meals.length) return <DiaryNotice kind="empty"
    detail={query ? "No confirmed meals match this search and date range." : "No confirmed meals match these dates."} />;
  return (
    <MealSummaries meals={page.meals} range={range} groupByDate showMealPhotos>
      {failure ? <Message error>{diaryError(failure)}</Message> : null}
      {page.nextCursor && <Action variant="secondary" onPress={loadMore} disabled={pending}>{pending ? "Loading…" : "Load more"}</Action>}
    </MealSummaries>
  );
}
