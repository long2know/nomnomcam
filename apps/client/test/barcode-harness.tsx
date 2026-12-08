import { registerRootComponent } from "expo";
import { useState } from "react";
import { AppearanceProvider } from "../src/appearance";
import { BarcodeIntake } from "../src/barcode-intake";
import type { ItemFields } from "../src/draft-editor-state";
import { SessionProvider, useSession } from "../src/session";

function Fixture() {
  const { session } = useSession();
  const [present, setPresent] = useState(true);
  const [items, setItems] = useState<ItemFields[]>([]);
  return (
    <main>
      <button onClick={() => setPresent(!present)}>{present ? "Leave intake" : "Return to intake"}</button>
      {present && <BarcodeIntake disabled={session.kind !== "signedIn"} onUse={setItems} />}
      <output data-testid="emitted-items">{JSON.stringify(items)}</output>
    </main>
  );
}

registerRootComponent(function BarcodeTestApp() {
  return <AppearanceProvider><SessionProvider connect><Fixture /></SessionProvider></AppearanceProvider>;
});
