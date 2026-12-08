import { useState } from "react";
import { ChoiceField } from "./choice-field";
import { FoodResearch } from "./food-research";
import { Caption } from "./ui";

export function PublicFoodResearch({ disabled }: { disabled: boolean }) {
  const [source, setSource] = useState<"google">();
  return <>
    <Caption>Published source research is separate from local catalog search. Choose a public source, then review what will be sent.</Caption>
    <ChoiceField label="Public research source" placeholder="Choose a source" value={source} disabled={disabled}
      options={[{ value: "google", label: "Google Search or optional Gemini research" }]} onChange={setSource} />
    {source === "google" && <FoodResearch inline disabled={disabled} />}
  </>;
}
