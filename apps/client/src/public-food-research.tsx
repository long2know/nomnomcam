import { useState } from "react";
import { ChoiceField } from "./choice-field";
import { CopilotFoodResearch } from "./copilot-food-research";
import { FoodResearch } from "./food-research";
import { Caption } from "./ui";

export function PublicFoodResearch({ disabled }: { disabled: boolean }) {
  const [source, setSource] = useState<"google" | "usda-copilot">();
  return <>
    <Caption>Published source research is separate from local catalog search. Choose a public source, then review what will be sent.</Caption>
    <ChoiceField label="Public research source" placeholder="Choose a source" value={source} disabled={disabled}
      options={[{ value: "google", label: "Google Search or optional Gemini research" },
        { value: "usda-copilot", label: "USDA records with optional GitHub Copilot comparison" }]} onChange={setSource} />
    {source === "google" && <FoodResearch inline disabled={disabled} />}
    {source === "usda-copilot" && <CopilotFoodResearch disabled={disabled} />}
  </>;
}
