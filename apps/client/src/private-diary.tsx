import { createContext, useContext, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { formatStoredDiaryDate } from "./date-time";
import { DiaryNotice, MealRow } from "./diary";
import { diaryError } from "./diary-requests";
import { type HistoryRange, mealHref } from "./diary-routes";
import type { DiaryMealSummaryV1 } from "./generated/types.gen";
import { MealPhotoThumbnail } from "./meal-photo";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Heading, LedgerSection, Message, Page, accountHref } from "./ui";

export function PrivateDiary({ title, children }: { title: string; children: (timeZone: string) => ReactNode }) {
  const { session, refresh } = useSession();
  if (session.kind === "signedIn") return children(session.timeZone);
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

const HistorySearchContext = createContext<{ query: string; setQuery: (query: string) => void } | null>(null);

export function HistorySearchScope({ children }: { children: ReactNode }) {
  const [query, setQuery] = useState("");
  return <HistorySearchContext.Provider value={{ query, setQuery }}>{children}</HistorySearchContext.Provider>;
}

export function useHistorySearch() {
  const state = useContext(HistorySearchContext);
  if (!state) throw new Error("Missing History search scope.");
  return state;
}

export function DiaryReadNotice({ loading, error, retry }: { loading: boolean; error: unknown; retry: () => void }) {
  if (loading) return <Message>Loading diary…</Message>;
  return <DiaryNotice kind="unavailable" detail={diaryError(error)} action={<Action onPress={retry}>Try again</Action>} />;
}

export function MealSummaries({ meals, range, groupByDate = false, showMealPhotos = false, children }: {
  meals: readonly DiaryMealSummaryV1[]; range?: HistoryRange; groupByDate?: boolean; showMealPhotos?: boolean; children?: ReactNode;
}) {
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
          <Heading level={2} id={date ? `ledger-${date}` : "confirmed-meals"}>
            {date ? formatStoredDiaryDate(date) : "Confirmed meals"}
          </Heading>
          <View role="list" aria-labelledby={date ? `ledger-${date}` : "confirmed-meals"}>
            {entries.map((meal) => (
              <MealRow key={meal.mealId} title={meal.title}
                detail={`${formatEntryTime(meal.eatenAtUtc, meal.entryTimeZone)} · ${meal.entryTimeZone}`}
                description={meal.description} nutrition={meal.totals} knownSubtotal={meal.knownSubtotal} href={mealHref(meal.mealId, range)}
                action={showMealPhotos && meal.hasPhoto ? <MealPhotoThumbnail mealId={meal.mealId} title={meal.title} /> : undefined} />
            ))}
          </View>
        </LedgerSection>
      ))}
      {children}
    </View>
  );
}

export function formatEntryTime(instant: string, entryTimeZone: string) {
  return new Intl.DateTimeFormat(undefined, { timeStyle: "short", timeZone: entryTimeZone })
    .format(new Date(instant));
}

export function DiaryDayLabel({ date, timeZone }: { date: string; timeZone: string }) {
  return (
    <View style={styles.dayLabel}>
      <Body>{formatStoredDiaryDate(date)}</Body>
      <Caption>Diary time zone: {timeZone}</Caption>
    </View>
  );
}

const styles = StyleSheet.create({ ledger: { gap: space.l }, dayLabel: { gap: space.xs } });
