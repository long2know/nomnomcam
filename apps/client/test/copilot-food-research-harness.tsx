import { registerRootComponent } from "expo";
import { AppearanceProvider } from "../src/appearance";
import { CopilotFoodResearch } from "../src/copilot-food-research";
import { SessionProvider } from "../src/session";

registerRootComponent(function Fixture() {
  return <AppearanceProvider><SessionProvider connect><CopilotFoodResearch disabled={false} /></SessionProvider></AppearanceProvider>;
});
