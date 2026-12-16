import { Redirect, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { createThemedStyles } from "../src/appearance";
import { diaryDateAndTime, formatDiaryDate, formatStoredDiaryDate, previousDiaryDate } from "../src/date-time";
import { DateTimeField } from "../src/date-time-field";
import { DiaryNotice, MealRow, NutritionSummary } from "../src/diary";
import { historyPath, useDiaryDay, useDiaryRead } from "../src/diary-requests";
import { diaryHref, isDiaryDate, mealEntryHref } from "../src/diary-routes";
import type { GetDiaryDayResponse, ListDiaryMealsResponse } from "../src/generated/types.gen";
import { fixture, getSampleTray } from "../src/meal-sample";
import { DiaryDayLabel, DiaryReadNotice, MealSummaries, PrivateDiary, useDiaryScope } from "../src/private-diary";
import { ResumeDrafts } from "../src/resume-drafts";
import { radius, space } from "../src/tokens";
import { Action, ActionGroup, Caption, Heading, Kicker, LedgerSection, NotebookGrid, Page, PlateStamp, accountHref } from "../src/ui";

export default function Today() {
  const { view, diary, date } = useLocalSearchParams<{ view?: string; diary?: string; date?: string }>();
  if (view === "account") return <Redirect href={accountHref} />;
  if (diary === "1") return (
    <PrivateDiary title="Today">
      {(timeZone) => <PrivateToday timeZone={timeZone} date={isDiaryDate(date) ? date : undefined} />}
    </PrivateDiary>
  );
  return <GuestToday />;
}

function PrivateToday({ timeZone, date }: { timeZone: string; date?: string }) {
  const { setTimeZone } = useDiaryScope();
  const { value: day, loading, error, reload, reloadCount } = useDiaryDay(date, timeZone);
  const zone = day?.timeZone ?? timeZone;
  useEffect(() => { if (day) setTimeZone(day.timeZone); }, [day, setTimeZone]);
  const today = !date && day ? day.diaryDate : diaryDateAndTime(new Date(), zone).date;
  const yesterday = previousDiaryDate(today);
  return (
    <Page title={!date ? "Today" : date === yesterday ? "Yesterday" : "Selected day"} meta={(
      <>
        <DiaryDayLabel date={date ?? today} timeZone={zone} />
        <DayPicker date={date} today={today} yesterday={yesterday} />
      </>
    )}>
      <NotebookGrid
        summary={(
          <>
            {day && <NutritionSummary confirmed title="Confirmed totals" nutrition={day.totals} knownSubtotal={day.knownSubtotal}
              mealCount={day.mealCount} testID="confirmed-totals" />}
            <TodayEntry diary date={date} />
            {!date && <ResumeDrafts refreshKey={reloadCount} />}
          </>
        )}
        detail={day ? <DayMeals day={day} live={!date} /> : <DiaryReadNotice loading={loading} error={error} retry={reload} />}
      />
    </Page>
  );
}

function DayPicker({ date, today, yesterday }: { date?: string; today: string; yesterday: string }) {
  const styles = useStyles();
  const router = useRouter();
  const [choice, setChoice] = useState<string>();
  const select = (next?: string) => {
    setChoice(undefined);
    router.replace(diaryHref("/", { date: next }));
  };
  return (
    <View role="group" accessibilityLabel="Diary day" style={styles.picker}>
      <ActionGroup>
        <Action variant="nav" selected={date === yesterday} onPress={() => select(yesterday)}>Yesterday</Action>
        <Action variant="nav" selected={!date} onPress={() => select()}>Today</Action>
        <Action variant="nav" expanded={choice !== undefined}
          onPress={() => setChoice(choice === undefined ? date ?? today : undefined)}>Choose date</Action>
      </ActionGroup>
      {choice !== undefined && <View style={styles.pickDate}>
        <View style={styles.dateField}><DateTimeField label="Diary date" kind="date" value={choice} onChange={setChoice} /></View>
        <View><Action disabled={!isDiaryDate(choice)} onPress={() => select(choice)}>View day</Action></View>
      </View>}
    </View>
  );
}

function DayMeals({ day, live }: { day: GetDiaryDayResponse; live: boolean }) {
  const range = { from: day.diaryDate, to: day.diaryDate };
  // Use the day’s own rows first. Only fill remaining shortcuts from earlier dates.
  const shortcuts = live ? 3 : 0;
  const remaining = shortcuts - day.mealCount;
  const earlier = useDiaryRead<ListDiaryMealsResponse>(
    remaining > 0 ? historyPath({ to: previousDiaryDate(day.diaryDate), limit: remaining }) : null,
    { refreshKey: day, background: true });
  return (
    <>
      {day.mealCount === 0 ? <DiaryNotice kind="empty" detail="No meals have been logged for this day." /> : (
        <MealSummaries meals={day.meals} repeatCount={shortcuts}>
          {day.nextCursor && <Action variant="secondary" href={diaryHref("/history", range)}>See full day in history</Action>}
        </MealSummaries>
      )}
      {!!earlier.value?.meals.length && <MealSummaries meals={earlier.value.meals} earlier repeatCount={remaining} />}
      {!!earlier.error && <Action variant="nav" onPress={earlier.reload}>Try recent meals again</Action>}
    </>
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

function TodayEntry({ diary = false, date }: { diary?: boolean; date?: string }) {
  const styles = useStyles();
  const roomy = useWindowDimensions().width >= 630;
  if (diary) return (
    <View role="group" accessibilityLabel={date ? `Add a meal on ${formatStoredDiaryDate(date)}` : "Start a meal"} style={styles.picker}>
      {date && <Kicker>Add to this day</Kicker>}
      <ActionGroup>
        <Action label="Add from photo" href={mealEntryHref("photo", true, date)}>Photo</Action>
        <Action href={mealEntryHref("chat", true, date)} variant="secondary">Describe</Action>
        <Action label="Add manually" href={mealEntryHref("manual", true, date)} variant="secondary">Manual</Action>
      </ActionGroup>
    </View>
  );
  return (
    <View style={[styles.entry, roomy && styles.entryWide]}>
      <View style={styles.entryCopy}>
        <Kicker>Guest preview</Kicker>
        <Heading level={2}>Start a meal</Heading>
        <Caption>Practice entering a meal offline. Sign in to use meal photos or keep a diary.</Caption>
        <ActionGroup>
          <Action href={mealEntryHref("photo", false)}>Add from photo</Action>
          <Action href={mealEntryHref("manual", false)} variant="secondary">Add manually</Action>
        </ActionGroup>
        <View style={styles.guestActions}>
          <ActionGroup>
            <Action href={accountHref} variant="nav">Sign in</Action>
            <Action href="/sample" variant="nav">Try guest sample</Action>
          </ActionGroup>
        </View>
      </View>
      {roomy && <PlateStamp large />}
    </View>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  picker: { gap: space.s },
  pickDate: { flexDirection: "row", alignItems: "flex-end", gap: space.s, flexWrap: "wrap" },
  dateField: { flexGrow: 1, flexBasis: 155, maxWidth: 230, minWidth: 0 },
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
