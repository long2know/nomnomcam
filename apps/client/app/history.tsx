import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { DateTimeField } from "../src/date-time-field";
import { DiaryNotice } from "../src/diary";
import { diaryError, historyPath, useDiaryAction, useDiaryRead } from "../src/diary-requests";
import { diaryHref, historyRange, type HistoryRange } from "../src/diary-routes";
import type { ListDiaryMealsResponse } from "../src/generated/types.gen";
import { DiaryReadNotice, MealSummaries, PrivateDiary } from "../src/private-diary";
import { useSession } from "../src/session";
import { Action, ActionGroup, Heading, LedgerSection, Message, NotebookGrid, Page, accountHref } from "../src/ui";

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
  const [from, setFrom] = useState(range.from ?? "");
  const [to, setTo] = useState(range.to ?? "");
  const invalid = !!from && !!to && from > to;
  const reversed = !!range.from && !!range.to && range.from > range.to;
  const read = useDiaryRead<ListDiaryMealsResponse>(reversed ? null : historyPath(range));
  return (
    <Page title="History" eyebrow="Kitchen notebook" description="Browse only confirmed meals.">
      <NotebookGrid summary={(
        <LedgerSection>
          <Heading level={2}>Date range</Heading>
          <DateTimeField kind="date" label="From date" value={from} onChange={setFrom} />
          <DateTimeField kind="date" label="To date" value={to} onChange={setTo} />
          {invalid && <Message error>The end date must be on or after the start date.</Message>}
          <ActionGroup>
            <Action onPress={() => router.push(diaryHref("/history", historyRange({ from, to })))} disabled={invalid}>Apply dates</Action>
            <Action variant="secondary" onPress={() => router.push(diaryHref("/history"))}>Clear dates</Action>
          </ActionGroup>
        </LedgerSection>
      )} detail={reversed ? <DiaryNotice kind="unavailable" detail="Choose a valid date range to view meals." /> :
        read.value ? <HistoryEntries first={read.value} range={range} /> :
          <DiaryReadNotice loading={read.loading} error={read.error} retry={read.reload} />} />
    </Page>
  );
}

function HistoryEntries({ first, range }: { first: ListDiaryMealsResponse; range: HistoryRange }) {
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const [page, setPage] = useState(first);
  const loadMore = () => {
    if (!page.nextCursor) return;
    const cursor = page.nextCursor;
    void run(async () => {
      const next = await privateRequest<ListDiaryMealsResponse>(historyPath({ ...range, cursor }));
      setPage((previous) => ({
        meals: [...new Map([...previous.meals, ...next.meals].map((meal) => [meal.mealId, meal])).values()],
        nextCursor: next.nextCursor,
      }));
    });
  };

  if (!page.meals.length) return <DiaryNotice kind="empty" detail="No confirmed meals match these dates." />;
  return (
    <MealSummaries meals={page.meals} range={range} groupByDate showMealPhotos>
      {failure ? <Message error>{diaryError(failure)}</Message> : null}
      {page.nextCursor && <Action variant="secondary" onPress={loadMore} disabled={pending}>{pending ? "Loading…" : "Load more"}</Action>}
    </MealSummaries>
  );
}
