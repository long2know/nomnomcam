import { useState } from "react";
import { MealRow, NutritionSummary } from "../src/diary";
import { fixture, getSampleTray } from "../src/meal-sample";
import { formatPortion } from "../src/nutrition";
import { Action, Body, Caption, Card, Heading, Kicker, NotebookGrid, Page } from "../src/ui";

export default function Sample() {
  const [corrected, setCorrected] = useState(false);
  const { items, total } = getSampleTray(corrected);
  const correction = fixture.correction.operations[0];
  const original = fixture.components.find(({ id }) => id === correction.itemId);

  return (
    <Page title="Guest sample" eyebrow="A practice tray" description="This is an example, not a diary entry. Nothing is sent or saved.">
      <NotebookGrid
        summary={(
          <>
            <NutritionSummary title="Sample totals" nutrition={total} announce testID="sample-totals" />
            <Card tone="blue">
              <Heading level={2}>Correct a portion</Heading>
              {original && (
                <Body>
                  Change only the rice: {formatPortion(original.quantity, original.unit)} to {formatPortion(correction.quantity, correction.unit)}.
                </Body>
              )}
              {corrected && <Caption>Correction previewed. The curry and chutney are unchanged.</Caption>}
              <Action variant={corrected ? "secondary" : "primary"} onPress={() => setCorrected((current) => !current)}>
                {corrected ? "Reset sample" : "Apply rice correction"}
              </Action>
            </Card>
          </>
        )}
        detail={(
          <Card>
            <Kicker>Sample meal</Kicker>
            <Heading level={2}>{fixture.title}</Heading>
            {items.map(({ id, name, quantity, unit, nutrition }) => (
              <MealRow key={id} title={name} detail={formatPortion(quantity, unit)} nutrition={nutrition} testID={`sample-item-${id}`} />
            ))}
          </Card>
        )}
      />
    </Page>
  );
}
