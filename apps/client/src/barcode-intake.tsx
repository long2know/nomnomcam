import type { ItemFields } from "./draft-editor-state";
import { Caption } from "./ui";

export type BarcodeIntakeProps = {
  disabled: boolean;
  inline?: boolean;
  onUse: (items: ItemFields[]) => void;
};

export const supportsBarcode: boolean = false;

export function BarcodeIntake(_props: BarcodeIntakeProps) {
  return <Caption>Barcode lookup is available in the private web notebook. You can enter the label manually here.</Caption>;
}
