import { useLocalSearchParams } from "expo-router";
import { formatDiaryDate } from "../src/date-time";
import { MealRow, NutritionSummary } from "../src/diary";
import { fixture, getSampleTray } from "../src/meal-sample";
import { Action, ActionGroup, Body, Callout, Card, Heading, Kicker, NotebookGrid, Page, accountHref } from "../src/ui";

export default function Today() {
  const { view } = useLocalSearchParams<{ view?: string }>();
  return view === "account" ? <GuestAccount /> : <GuestToday />;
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
        Your personal meals aren’t available in this preview. The sample doesn’t need an account.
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

function GuestAccount() {
  return (
    <Page title="Account" eyebrow="Private diary" description="You’re browsing as a guest.">
      <Callout heading="Sign-in is unavailable" action={<Action href="/sample">Try guest sample</Action>}>
        This preview can’t send an email code or connect to a diary.
      </Callout>
      <Card>
        <Heading level={2}>What stays in the preview</Heading>
        <Body>Sample changes and meal drafts aren’t sent or saved. Reloading clears them. There’s no photo upload in this preview.</Body>
      </Card>
    </Page>
  );
}
