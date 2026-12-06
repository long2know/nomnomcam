import { Action, Body, Card, Heading, Page } from "../src/ui";

export default function Today() {
  return (
    <Page title="Today" description="NomNomCam is a private meal diary in development. This preview does not save meals.">
      <Card>
        <Heading level={2}>See a portion correction</Heading>
        <Body>Explore an example tray and adjust its rice portion. No account is needed.</Body>
        <Action href="/sample">Try guest sample</Action>
      </Card>
      <Card>
        <Heading level={2}>Meal logging is not available yet</Heading>
        <Body>Private meal entries and daily totals will appear here in a later release.</Body>
      </Card>
    </Page>
  );
}
