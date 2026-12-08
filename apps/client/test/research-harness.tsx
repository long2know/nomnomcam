import { registerRootComponent } from "expo";
import { useState } from "react";
import { AppearanceProvider } from "../src/appearance";
import { FoodResearch } from "../src/food-research";
import { SessionProvider } from "../src/session";

registerRootComponent(function ResearchFixture() {
  const [research, choose] = useState(false);
  return <AppearanceProvider><SessionProvider connect><main>
    <label>Separate private local query <input defaultValue="Private fixture notes" /></label>
    <button onClick={() => choose(!research)}>{research ? "Use local catalog" : "Published source research"}</button>
    {research && <FoodResearch inline disabled={false} />}
  </main></SessionProvider></AppearanceProvider>;
});
