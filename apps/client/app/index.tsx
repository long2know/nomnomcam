import { Redirect, useLocalSearchParams } from "expo-router";
import { formatDiaryDate } from "../src/date-time";
import { MealRow, NutritionSummary } from "../src/diary";
import { fixture, getSampleTray } from "../src/meal-sample";
import { Action, ActionGroup, Body, Callout, Card, Heading, Kicker, NotebookGrid, Page, accountHref } from "../src/ui";

export default function Today() {
  const { view } = useLocalSearchParams<{ view?: string }>();
  return view === "account" ? <Redirect href={accountHref} /> : <GuestToday />;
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
