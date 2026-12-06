import { Redirect, useLocalSearchParams } from "expo-router";
import { diaryDateAndTime, formatDiaryDate } from "../src/date-time";
import { DiaryNotice, MealRow, NutritionSummary } from "../src/diary";
import { dayPath, useDiaryRead } from "../src/diary-requests";
import { diaryHref } from "../src/diary-routes";
import type { GetDiaryDayResponse } from "../src/generated/types.gen";
import { fixture, getSampleTray } from "../src/meal-sample";
import { DiaryDayLabel, DiaryReadNotice, MealSummaries, PrivateDiary } from "../src/private-diary";
import { Action, ActionGroup, Body, Callout, Card, Heading, Kicker, NotebookGrid, Page, accountHref } from "../src/ui";

export default function Today() {
  const { view, diary } = useLocalSearchParams<{ view?: string; diary?: string }>();
  if (view === "account") return <Redirect href={accountHref} />;
  if (diary === "1") return <PrivateDiary title="Today">{(timeZone) => <PrivateToday timeZone={timeZone} />}</PrivateDiary>;
  return <GuestToday />;
}

function PrivateToday({ timeZone }: { timeZone: string }) {
  const date = diaryDateAndTime(new Date(), timeZone).date;
  const day = useDiaryRead<GetDiaryDayResponse>(dayPath());
  return (
    <Page title="Today" eyebrow="Kitchen notebook">
      <DiaryDayLabel date={day.value?.diaryDate ?? date} timeZone={day.value?.timeZone ?? timeZone} />
      {day.value ? (
        <NotebookGrid
          summary={<NutritionSummary title="Confirmed totals" nutrition={day.value.totals} testID="confirmed-totals" />}
          detail={day.value.mealCount === 0 ? (
            <DiaryNotice kind="empty" detail="No meals have been logged for this day." action={<Action href={diaryHref("/add-meal")}>Add Meal</Action>} />
          ) : (
            <MealSummaries meals={day.value.meals}>
              <Action href={diaryHref("/add-meal")}>Add Meal</Action>
              {day.value.nextCursor && (
                <Action variant="secondary" href={diaryHref("/history", { from: day.value.diaryDate, to: day.value.diaryDate })}>See full day in history</Action>
              )}
            </MealSummaries>
          )}
        />
      ) : <DiaryReadNotice loading={day.loading} error={day.error} retry={day.reload} />}
    </Page>
  );
}

function GuestToday() {
  const { total } = getSampleTray(false);
  return (
    <Page title="Today" eyebrow="Kitchen notebook" description={formatDiaryDate(new Date())}>
      <Callout
        heading="Your diary"
        action={(
          <ActionGroup>
            <Action href={accountHref}>Sign in</Action>
            <Action variant="secondary" href="/sample">Try guest sample</Action>
          </ActionGroup>
        )}
      >
        Sign in to open your private notebook, or explore a practice tray without an account.
      </Callout>
      <NotebookGrid
        summary={<NutritionSummary title="Example day" nutrition={total} testID="today-example-totals" />}
        detail={(
          <Card testID="today-example-meals">
            <Kicker>Guest example</Kicker>
            <Heading level={2}>Meals</Heading>
            <MealRow title={fixture.title} detail={`${fixture.components.length} foods · Sample tray`} />
            <Body>See how changing a rice portion updates this example’s nutrition. It isn’t a food log or a target.</Body>
          </Card>
        )}
      />
    </Page>
  );
}
