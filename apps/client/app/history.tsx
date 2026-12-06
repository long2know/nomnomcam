import { Body, Card, Heading, Page } from "../src/ui";

export default function History() {
  return (
    <Page title="History" description="When meal logging is available, this page will show your confirmed meals.">
      <Card>
        <Heading level={2}>No meals to show</Heading>
        <Body>This preview doesn’t record meals, so there’s no diary history to display.</Body>
      </Card>
    </Page>
  );
}
