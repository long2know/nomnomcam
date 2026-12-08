import type { ReactNode } from "react";

export type PhotoAttachment = {
  previewUrl: string;
  upload: (baseRevision: number) => { method: "POST"; multipart: FormData };
  mealUpload: () => { method: "PUT"; multipart: FormData };
  release: () => void;
};

export type PhotoPickerProps = {
  hasPhoto: boolean;
  disabled: boolean;
  children?: ReactNode;
  onClear: () => void;
  onChoose: (photo: PhotoAttachment | null, error?: string) => void;
};

export const supportsPhoto: boolean = false;
export function PhotoPicker(_props: PhotoPickerProps) { return null; }
export function PhotoPreview(_props: { photo: PhotoAttachment; compact: boolean; onError: () => void }) { return null; }
export function KeepPhotoChoice(_props: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) { return null; }
