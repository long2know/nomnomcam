import type { FoodV1 } from "./generated/types.gen";

export type MenuPhotoLookupProps = {
  disabled: boolean;
  selected: FoodV1 | null;
  onSelect: (food: FoodV1) => void;
  onUseName: (name: string) => void;
};

export function MenuPhotoLookup(_props: MenuPhotoLookupProps) { return null; }
