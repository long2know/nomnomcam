import { Redirect, useLocalSearchParams } from "expo-router";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { createThemedStyles } from "../src/appearance";
import { diaryDateAndTime, formatDiaryDate } from "../src/date-time";
import { DiaryNotice, MealRow, NutritionSummary } from "../src/diary";
import { dayPath, useDiaryRead } from "../src/diary-requests";
import { diaryHref, mealEntryHref } from "../src/diary-routes";
import type { GetDiaryDayResponse } from "../src/generated/types.gen";
import { fixture, getSampleTray } from "../src/meal-sample";
import { DiaryDayLabel, DiaryReadNotice, MealSummaries, PrivateDiary } from "../src/private-diary";
import { ResumeDrafts } from "../src/resume-drafts";
import { radius, space } from "../src/tokens";
import { Action, ActionGroup, Caption, Heading, Kicker, LedgerSection, NotebookGrid, Page, PlateStamp, accountHref } from "../src/ui";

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
    <Page title="Today" eyebrow="Kitchen notebook"
      meta={<DiaryDayLabel date={day.value?.diaryDate ?? date} timeZone={day.value?.timeZone ?? timeZone} />}>
      <TodayEntry diary />
      <ResumeDrafts />
      {day.value ? (
        <NotebookGrid
          summary={<NutritionSummary title="Confirmed totals" nutrition={day.value.totals} knownSubtotal={day.value.knownSubtotal} testID="confirmed-totals" />}
          detail={day.value.mealCount === 0 ? (
            <DiaryNotice kind="empty" detail="No meals have been logged for this day." />
          ) : (
            <MealSummaries meals={day.value.meals}>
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
      <TodayEntry />
      <NotebookGrid
        summary={<NutritionSummary title="Example day" nutrition={total} testID="today-example-totals" />}
        detail={(
          <LedgerSection testID="today-example-meals">
            <Kicker>Guest example</Kicker>
            <Heading level={2}>Meals</Heading>
            <MealRow title={fixture.title} detail={`${fixture.components.length} foods · Sample tray`} />
            <Caption>See how changing a rice portion updates this example’s nutrition. It isn’t a food log or a target.</Caption>
          </LedgerSection>
        )}
      />
    </Page>
  );
}

function TodayEntry({ diary = false }: { diary?: boolean }) {
  const styles = useStyles();
  const roomy = useWindowDimensions().width >= 630;
  return (
    <View style={[styles.entry, roomy && styles.entryWide]}>
      <View style={styles.entryCopy}>
        {!diary && <Kicker>Guest preview</Kicker>}
        <Heading level={2}>Start a meal</Heading>
        <Caption>{diary ? "Start with a photo or write it down yourself. You’ll decide when to log it."
          : "Practice entering a meal offline. Sign in to use meal photos or keep a diary."}</Caption>
        <ActionGroup>
          <Action href={mealEntryHref("photo", diary)}>Add from photo</Action>
          <Action href={mealEntryHref("manual", diary)} variant="secondary">Add manually</Action>
        </ActionGroup>
        {!diary && <View style={styles.guestActions}>
          <ActionGroup>
            <Action href={accountHref} variant="nav">Sign in</Action>
            <Action href="/sample" variant="nav">Try guest sample</Action>
          </ActionGroup>
        </View>}
      </View>
      {roomy && <PlateStamp large />}
    </View>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  entry: {
    gap: space.l,
    padding: space.m,
    backgroundColor: color.neutralBackground1,
    borderWidth: 1,
    borderColor: color.subtleStroke,
    borderRadius: radius.large,
  },
  entryWide: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: space.xl },
  entryCopy: { minWidth: 0, flexShrink: 1, gap: space.s },
  guestActions: { borderTopWidth: 1, borderTopColor: color.subtleStroke },
}));
