import type { ReactNode } from "react";
import { formatDiaryDate } from "./date-time";
import { DiaryNotice, MealRow } from "./diary";
import { diaryError } from "./diary-requests";
import { type HistoryRange, mealHref } from "./diary-routes";
import type { DiaryMealSummaryV1 } from "./generated/types.gen";
import { useSession } from "./session";
import { Action, ActionGroup, Body, Card, Heading, Message, Page, accountHref } from "./ui";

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

export function DiaryReadNotice({ loading, error, retry }: { loading: boolean; error: unknown; retry: () => void }) {
  if (loading) return <Message>Loading diary…</Message>;
  return <DiaryNotice kind="unavailable" detail={diaryError(error)} action={<Action onPress={retry}>Try again</Action>} />;
}

export function MealSummaries({ meals, range, title = "Confirmed meals", children }: {
  meals: readonly DiaryMealSummaryV1[]; range?: HistoryRange; title?: string; children?: ReactNode;
}) {
  return (
    <Card>
      <Heading level={2}>{title}</Heading>
      {meals.map((meal) => (
        <MealRow
          key={meal.mealId}
          title={meal.title}
          detail={formatEntryTime(meal.eatenAtUtc, meal.entryTimeZone)}
          nutrition={meal.totals}
          action={<Action href={mealHref(meal.mealId, range)} variant="secondary" label={`View ${meal.title}`}>View meal</Action>}
        />
      ))}
      {children}
    </Card>
  );
}

export function formatEntryTime(instant: string, entryTimeZone: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: entryTimeZone })
    .format(new Date(instant));
}

export function DiaryDayLabel({ date, timeZone }: { date: string; timeZone: string }) {
  return <Body>{formatDiaryDate(new Date(`${date}T00:00:00Z`), "UTC")} · {timeZone}</Body>;
}
