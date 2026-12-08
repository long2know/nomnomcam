import type { ItemFields } from "./draft-editor-state";
import { Caption } from "./ui";

export type BarcodeIntakeProps = {
  disabled: boolean;
  onUse: (items: ItemFields[]) => void;
};

export function BarcodeIntake(_props: BarcodeIntakeProps) {
  return <Caption>Barcode lookup is available in the private web notebook. You can enter the label manually here.</Caption>;
}
