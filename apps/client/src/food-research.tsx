import { Caption } from "./ui";

export type FoodResearchProps = { disabled: boolean; inline?: boolean };

export function FoodResearch(_props: FoodResearchProps) {
  return <Caption>Optional public food research is available in the web notebook.</Caption>;
}
