import type { ReactNode } from "react";
import type { VenuePointV1 } from "./generated/types.gen";

export type PhotoAttachment = {
  previewUrl: string;
  nearbyPoint?: () => VenuePointV1 | undefined;
  upload: (baseRevision: number) => { method: "POST"; multipart: FormData };
  imageUpload: (method: "PUT" | "POST") => { method: "PUT" | "POST"; multipart: FormData };
  release: () => void;
};

export type PhotoPickerProps = {
  hasPhoto: boolean;
  disabled: boolean;
  purpose?: "meal" | "menu" | "recipe" | "barcode";
  children?: ReactNode;
  onClear: () => void;
  // Optional cleanup runs when validation finishes or the picker aborts the read.
  onReplacing?: () => void | (() => void);
  onChoose: (photo: PhotoAttachment | null, error?: string) => void;
};

export const supportsPhoto: boolean = false;
export function PhotoPicker(_props: PhotoPickerProps) { return null; }
export function PhotoPreview(_props: { photo: PhotoAttachment; compact: boolean; thumbnail?: boolean; purpose?: PhotoPickerProps["purpose"]; onError: () => void }) { return null; }
export function KeepPhotoChoice(_props: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) { return null; }
