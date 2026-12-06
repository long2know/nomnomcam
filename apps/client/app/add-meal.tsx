import { Action, Body, Card, Heading, Page } from "../src/ui";

export default function AddMeal() {
  return (
    <Page title="Add Meal" description="Meal entry isn’t available in this preview. Nothing can be saved here.">
      <Card>
        <Heading level={2}>Try an example instead</Heading>
        <Body>Change a portion on a sample tray to see how its nutrition totals respond.</Body>
        <Action href="/sample">Try guest sample</Action>
      </Card>
    </Page>
  );
}
