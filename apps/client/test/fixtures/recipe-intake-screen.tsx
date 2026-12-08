import { useState } from "react";
import { newDiaryItem, type ItemFields } from "../../src/draft-editor-state";
import { RecipeIntake } from "../../src/recipe-intake";
import { useSession } from "../../src/session";
import { Body, Page } from "../../src/ui";

export default function RecipeFixture() {
  const { session } = useSession();
  const [title, setTitle] = useState("");
  const [draft, setDraft] = useState(() => {
    const item = newDiaryItem();
    item.manual.name = "Existing banana";
    return [item];
  });
  const use = (items: ItemFields[], name?: string) => {
    setDraft((current) => [...current, ...items]);
    if (name) setTitle(name);
  };
  return (
    <Page title="Recipe test mount">
      {session.kind === "signedIn" && <RecipeIntake disabled={false} onUse={use} />}
      <Body>{`Local draft ingredients: ${draft.length}`}</Body>
      {title ? <Body>{`Local draft title: ${title}`}</Body> : null}
      {draft.map(({ key, mode, catalog, manual }) => <Body key={key}>{mode === "lookup"
        ? `${catalog.food?.foodId} v${catalog.food?.version}: ${catalog.quantity} ${catalog.unit}`
        : manual.name}</Body>)}
    </Page>
  );
}
