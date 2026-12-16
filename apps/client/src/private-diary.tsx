import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { formatStoredDiaryDate } from "./date-time";
import { DiaryNotice, MealRow } from "./diary";
import { diaryError, staleMeal, useDiaryAction, useOpenMealDraft } from "./diary-requests";
import { diaryHref, type HistoryRange, mealHref } from "./diary-routes";
import type { DiaryMealSummaryV1 } from "./generated/types.gen";
import { MealPhotoThumbnail } from "./meal-photo";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Heading, LedgerSection, Message, Page, accountHref } from "./ui";

export function PrivateDiary({ title, children }: { title: string; children: (timeZone: string) => ReactNode }) {
  const { session, refresh } = useSession();
  const { timeZone } = useDiaryScope();
  if (session.kind === "signedIn") return children(timeZone ?? session.timeZone);
  return (
    <Page title={title} eyebrow="Private diary">
      {session.kind === "loading" || session.kind === "idle" ? <Message>Checking your session…</Message> : (
        <DiaryNotice
          kind="unavailable"
          detail={session.kind === "offline" ? "The notebook couldn’t be reached." : "Sign in to open your private diary."}
          action={(
            <ActionGroup>
              {session.kind === "offline" ? <Action onPress={() => void refresh()}>Try again</Action> : <Action href={accountHref}>Sign in</Action>}
              <Action href="/sample" variant="secondary">Try guest sample</Action>
            </ActionGroup>
          )}
        />
      )}
    </Page>
  );
}

const DiaryScope = createContext<{
  query: string; setQuery: (query: string) => void; timeZone?: string; setTimeZone: (zone: string) => void;
} | null>(null);

export function HistorySearchScope({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const accountZone = session.kind === "signedIn" ? session.timeZone : undefined;
  const [query, setQuery] = useState("");
  // A day read can observe a preference changed in another tab. Keep that zone for the next new draft.
  const [timeZone, setTimeZone] = useState(accountZone);
  useEffect(() => setTimeZone(accountZone), [accountZone]);
  return <DiaryScope.Provider value={{ query, setQuery, timeZone, setTimeZone }}>{children}</DiaryScope.Provider>;
}

export function useDiaryScope() {
  const state = useContext(DiaryScope);
  if (!state) throw new Error("Missing private diary scope.");
  return state;
}

export function DiaryReadNotice({ loading, error, retry }: { loading: boolean; error: unknown; retry: () => void }) {
  if (loading) return <Message>Loading diary…</Message>;
  return <DiaryNotice kind="unavailable" detail={diaryError(error)} action={<Action onPress={retry}>Try again</Action>} />;
}

export function MealSummaries({ meals, range, groupByDate = false, showMealPhotos = false, earlier = false, repeatCount = 0, children }: {
  meals: readonly DiaryMealSummaryV1[]; range?: HistoryRange; groupByDate?: boolean; showMealPhotos?: boolean; children?: ReactNode;
  earlier?: boolean; repeatCount?: number;
}) {
  const { timeZone } = useDiaryScope();
  const groups = new Map<string, DiaryMealSummaryV1[]>();
  for (const meal of meals) {
    const key = groupByDate ? meal.diaryDate : "";
    const group = groups.get(key);
    if (group) group.push(meal);
    else groups.set(key, [meal]);
  }
  return (
    <View style={styles.ledger}>
      {[...groups].map(([date, entries]) => (
        <LedgerSection key={date}>
          <View style={styles.header} role={date ? "group" : undefined} aria-labelledby={date ? `ledger-${date}` : undefined}>
            <Heading level={2} id={date ? `ledger-${date}` : earlier ? "recent-meals" : "confirmed-meals"}>
              {date ? formatStoredDiaryDate(date) : earlier ? "Recent meals" : "Confirmed meals"}
            </Heading>
            {date && <View style={styles.dayActions}>
              {timeZone && entries.some(meal => meal.entryTimeZone === timeZone) && <Caption>{timeZone}</Caption>}
              <Action variant="nav" href={diaryHref("/", { date })}>View this day</Action>
            </View>}
          </View>
          {earlier && <Caption>Use again starts an unlogged draft for today.</Caption>}
          <View role="list" aria-labelledby={date ? `ledger-${date}` : earlier ? "recent-meals" : "confirmed-meals"}>
            {entries.map((meal, index) => (
              <MealRow key={meal.mealId} title={meal.title}
                detail={mealWhen(meal, earlier, timeZone)}
                description={earlier ? undefined : meal.description} nutrition={meal.totals} knownSubtotal={meal.knownSubtotal}
                href={mealHref(meal.mealId, range)}
                action={index < repeatCount ? <RepeatMeal key={meal.version} meal={meal} /> :
                  showMealPhotos && meal.hasPhoto ? <MealPhotoThumbnail mealId={meal.mealId} title={meal.title} /> : undefined} />
            ))}
          </View>
        </LedgerSection>
      ))}
      {children}
    </View>
  );
}

function mealWhen(meal: DiaryMealSummaryV1, earlier: boolean, timeZone?: string) {
  const when = earlier ? formatStoredDiaryDate(meal.diaryDate) : formatEntryTime(meal.eatenAtUtc, meal.entryTimeZone);
  return meal.entryTimeZone === timeZone ? when : `${when} · ${meal.entryTimeZone}`;
}

function RepeatMeal({ meal }: { meal: DiaryMealSummaryV1 }) {
  const open = useOpenMealDraft();
  const { pending, failure, run } = useDiaryAction();
  return (
    <>
      <Action variant="nav" label={`Use again: ${meal.title}`} disabled={pending || staleMeal(failure)}
        onPress={() => void run(() => open(meal, "repeat"))}>Use again</Action>
      {pending && <Message>Opening a draft for today…</Message>}
      {failure ? <Message error>{diaryError(failure)}</Message> : null}
      {staleMeal(failure) && <Action variant="secondary" href={mealHref(meal.mealId)}>View current meal</Action>}
    </>
  );
}

export function formatEntryTime(instant: string, entryTimeZone: string) {
  return new Intl.DateTimeFormat(undefined, { timeStyle: "short", timeZone: entryTimeZone })
    .format(new Date(instant));
}

export function DiaryDayLabel({ date, timeZone }: { date: string; timeZone: string }) {
  return (
    <View style={styles.dayLabel} role="status" aria-live="polite">
      <Body>{formatStoredDiaryDate(date)}</Body>
      <Caption>{timeZone}</Caption>
    </View>
  );
}

const styles = StyleSheet.create({
  ledger: { gap: space.l },
  header: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", columnGap: space.s },
  dayActions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space.m },
  dayLabel: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.m },
});
