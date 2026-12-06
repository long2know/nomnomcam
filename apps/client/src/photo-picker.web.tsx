import { useRef } from "react";
import type { AnalyzeDiaryDraftPhotoData } from "./generated/types.gen";
import type { PhotoAttachment, PhotoPickerProps } from "./photo-picker";
import { Action } from "./ui";

export const supportsPhoto = true;
const formats: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export function PhotoPicker({ hasPhoto, disabled, onChoose }: PhotoPickerProps) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp"
        aria-label="Meal photo file" hidden disabled={disabled} onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          const extension = file.name.split(".").pop()?.toLowerCase();
          const format = Object.hasOwn(formats, file.type) ? formats[file.type] :
            !file.type && extension && /^(jpe?g|png|webp)$/.test(extension) ? extension : undefined;
          if (!format) return onChoose(null, "Choose JPEG, PNG or WebP. For HEIC, export a JPEG and try again.");
          if (file.size > 10 * 1024 * 1024) return onChoose(null, "This photo is larger than 10 MB. Choose a smaller copy.");
          if (!file.size) return onChoose(null, "This file is empty. Choose another photo.");
          const previewUrl = URL.createObjectURL(file);
          onChoose({
            previewUrl,
            upload(baseRevision) {
              const { image, baseRevision: revision }: AnalyzeDiaryDraftPhotoData["body"] = { image: file, baseRevision };
              const multipart = new FormData();
              multipart.append("baseRevision", String(revision));
              multipart.append("image", image, `meal-photo.${format}`);
              return { method: "POST", multipart };
            },
            release: () => URL.revokeObjectURL(previewUrl),
          });
        }} />
      <Action variant="secondary" disabled={disabled} onPress={() => input.current?.click()}>
        {hasPhoto ? "Change photo" : "Choose photo"}
      </Action>
    </>
  );
}

export function PhotoPreview({ photo, compact, onError }: { photo: PhotoAttachment; compact: boolean; onError: () => void }) {
  return <img alt="Selected meal photo" src={photo.previewUrl} onError={onError}
    style={{ display: "block", width: "100%", height: compact ? 144 : 218, objectFit: "contain" }} />;
}
