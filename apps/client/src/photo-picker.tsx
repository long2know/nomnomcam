import type { ReactNode } from "react";
import type { ApiOptions } from "./web-api";

export type PhotoAttachment = {
  previewUrl: string;
  upload: (baseRevision: number) => Extract<ApiOptions, { multipart: FormData }>;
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
