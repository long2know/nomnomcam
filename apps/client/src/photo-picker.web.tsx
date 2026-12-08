import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { usePalette } from "./appearance";
import type { DiaryDraftPhotoConfirmationV1, PutDiaryMealPhotoData } from "./generated/types.gen";
import type { PhotoAttachment, PhotoPickerProps } from "./photo-picker";
import { radius, space, webFocus } from "./tokens";
import { Action, ActionGroup, Caption, focusInView, Message } from "./ui";

export const supportsPhoto = true;
const formats: Readonly<Record<string, "jpg" | "png" | "webp">> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
};
type Format = (typeof formats)[string];
type Purpose = NonNullable<PhotoPickerProps["purpose"]>;
const formatHint = "Choose JPEG, PNG or WebP. For HEIC, export a JPEG and try again.";

export function PhotoPicker({ hasPhoto, disabled, purpose = "meal", children, onClear, onChoose }: PhotoPickerProps) {
  const color = usePalette();
  const camera = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const pasteArea = useRef<HTMLDivElement>(null);
  const pasteHintId = useId();
  const attempt = useRef(0);
  const [reading, setReading] = useState(false);
  const [pasteNotice, setPasteNotice] = useState<string>();
  const [pasteFocused, setPasteFocused] = useState(false);
  const photo = purpose === "meal" ? "photo" : `${purpose} photo`;
  const photoLabel = `${purpose[0].toUpperCase()}${purpose.slice(1)} photo`;
  const stillCamera = purpose !== "barcode";

  useEffect(() => () => { attempt.current++; }, []);
  useEffect(() => {
    if (disabled) {
      attempt.current++;
      setReading(false);
    }
  }, [disabled]);
  useEffect(() => {
    if (pasteNotice && !disabled) focusInView(pasteArea.current);
  }, [pasteNotice, disabled]);

  const clearPaste = () => {
    attempt.current++;
    setReading(false);
    setPasteNotice(undefined);
    setPasteFocused(false);
  };
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (disabled || !file) return;
    clearPaste();
    const result = validate(file, purpose);
    if (result.format) onChoose(attachment(file, result.format, purpose));
    else onChoose(null, result.error);
  };

  const readPhoto = async (read: () => Promise<File | undefined>) => {
    const readingAttempt = ++attempt.current;
    setReading(true);
    try {
      const file = await read();
      if (readingAttempt !== attempt.current) return;
      if (!file) {
        setPasteNotice("There’s no supported photo in the clipboard. Copy a JPEG, PNG or WebP image first.");
        return;
      }
      const result = validate(file, purpose);
      if (!result.format) {
        setPasteNotice(result.error);
        return;
      }
      const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      if (readingAttempt !== attempt.current) return;
      if (!matchesHeader(header, result.format)) {
        setPasteNotice("The clipboard didn’t contain a valid JPEG, PNG or WebP image.");
        return;
      }
      setPasteNotice(undefined);
      onChoose(attachment(file, result.format, purpose));
    } catch {
      if (readingAttempt === attempt.current) setPasteNotice("Clipboard access isn’t available from this button.");
    } finally {
      if (readingAttempt === attempt.current) setReading(false);
    }
  };

  const pasteFromButton = () => {
    if (!window.isSecureContext || typeof navigator.clipboard?.read !== "function") {
      setPasteNotice("This browser doesn’t let this button read the clipboard.");
      focusInView(pasteArea.current);
      return;
    }
    void readPhoto(async () => {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((value) => Object.hasOwn(formats, value));
        if (type) return new File([await item.getType(type)], "clipboard-photo", { type });
      }
    });
  };

  useEffect(() => {
    if (disabled) return;
    const paste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      const inPasteArea = pasteArea.current?.contains(target ?? null);
      if (!inPasteArea && (target?.closest("input, textarea, select") || target instanceof HTMLElement && target.isContentEditable)) return;
      const data = event.clipboardData;
      const files = Array.from(data?.files ?? []);
      if (!files.length) {
        for (const item of Array.from(data?.items ?? [])) {
          if (item.kind !== "file") continue;
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      const image = files.find((file) => Boolean(formatOf(file))) ?? files.find((file) => file.type.startsWith("image/"));
      if (!inPasteArea && !image) return;
      event.preventDefault();
      void readPhoto(async () => image);
    };
    document.addEventListener("paste", paste);
    return () => document.removeEventListener("paste", paste);
  }, [disabled, purpose, readPhoto]);

  return (
    <>
      <ActionGroup>
        {stillCamera && <input ref={camera} type="file" accept="image/*" capture="environment"
          aria-label={`${photoLabel} camera`} hidden disabled={disabled} onChange={choose} />}
        <input ref={upload} type="file" accept="image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp"
          aria-label={`${photoLabel} file`} hidden disabled={disabled} onChange={choose} />
        {!stillCamera && children}
        {stillCamera && <Action variant={hasPhoto ? "secondary" : "primary"} disabled={disabled} onPress={() => camera.current?.click()}>
          {`Take ${photo}`}
        </Action>}
        <Action variant="secondary" disabled={disabled} onPress={() => upload.current?.click()}>
          {`Upload ${photo}`}
        </Action>
        <Action variant="secondary" disabled={disabled || reading} onPress={pasteFromButton}>{`Paste ${photo}`}</Action>
        {hasPhoto && <Action variant="secondary" disabled={disabled}
          onPress={() => { clearPaste(); onClear(); }}>{purpose === "menu" ? "Clear menu photo" : "Clear photo"}</Action>}
        {stillCamera && children}
      </ActionGroup>
      {reading && <Message>Reading a photo from the clipboard…</Message>}
      {pasteNotice && (
        <>
          <Message>{pasteNotice}</Message>
          <div id={pasteHintId}><Caption>{`Tap and hold to paste here, or press Ctrl+V or Command+V. You can also use Upload ${photo}.`}</Caption></div>
          <div ref={pasteArea} role="textbox" aria-label={`Paste ${purpose} photo here`} aria-describedby={pasteHintId}
            tabIndex={disabled ? -1 : 0} contentEditable={!disabled} aria-disabled={disabled} spellCheck={false}
            onFocus={() => setPasteFocused(true)} onBlur={() => setPasteFocused(false)}
            onDrop={(event) => event.preventDefault()}
            onInput={(event) => { event.currentTarget.replaceChildren(); }}
            style={{ minHeight: 44, minWidth: 0, border: `2px dashed ${color.fieldStroke}`, borderRadius: radius.medium,
              backgroundColor: color.neutralBackground1, color: color.neutralForeground1, padding: space.s,
              ...(pasteFocused && webFocus(color)) }} />
        </>
      )}
    </>
  );
}

function formatOf(file: File): Format | undefined {
  if (Object.hasOwn(formats, file.type)) return formats[file.type];
  if (file.type) return;
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "jpeg" || extension === "jpg") return "jpg";
  if (extension === "png" || extension === "webp") return extension;
}

function validate(file: File, purpose: Purpose): { format: Format; error?: never } | { format?: never; error: string } {
  const format = formatOf(file);
  if (purpose === "barcode" && (!format || !file.size || file.size > 12 * 1024 * 1024)) {
    return { error: "Choose a non-empty JPEG, PNG or WebP under 12 MiB." };
  }
  if (!format) return { error: formatHint };
  if (purpose !== "barcode" && file.size > 10 * 1024 * 1024) return { error: "This photo is larger than 10 MB. Choose a smaller copy." };
  if (!file.size) return { error: "This file is empty. Choose another photo." };
  return { format };
}

function matchesHeader(bytes: Uint8Array, format: Format) {
  const matches = (signature: number[], offset = 0) => signature.every((value, i) => value === bytes[i + offset]);
  if (format === "jpg") return matches([0xff, 0xd8, 0xff]);
  if (format === "png") return matches([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return matches([0x52, 0x49, 0x46, 0x46]) && matches([0x57, 0x45, 0x42, 0x50], 8);
}

function attachment(file: File, format: Format, purpose: Purpose): PhotoAttachment {
  const type = format === "jpg" ? "image/jpeg" : `image/${format}`;
  const source = file.type === type ? file : file.slice(0, file.size, type);
  const previewUrl = URL.createObjectURL(source);
  const form = (image: PutDiaryMealPhotoData["body"]["image"], revision?: number) => {
    const multipart = new FormData();
    if (revision !== undefined) multipart.append("baseRevision", String(revision));
    multipart.append("image", image, `${purpose}-photo.${format}`);
    return multipart;
  };
  return {
    previewUrl,
    upload(baseRevision) {
      const { image, baseRevision: revision }: DiaryDraftPhotoConfirmationV1 = { image: source, baseRevision };
      return { method: "POST", multipart: form(image, revision) };
    },
    imageUpload: (method) => ({ method, multipart: form(source) }),
    release: () => URL.revokeObjectURL(previewUrl),
  };
}

export function PhotoPreview({ photo, compact, thumbnail, purpose = "meal", onError }: {
  photo: PhotoAttachment; compact: boolean; thumbnail?: boolean; purpose?: Purpose; onError: () => void;
}) {
  return <img alt={`Selected ${purpose} photo`} src={photo.previewUrl} onError={onError}
    style={{ display: "block", width: "100%", height: thumbnail ? 44 : compact ? 144 : 218, objectFit: "contain" }} />;
}

export function KeepPhotoChoice({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) {
  const descriptionId = useId();
  const color = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <div>
      <label style={{ display: "flex", alignItems: "center", gap: space.s, minHeight: 44,
        color: color.neutralForeground1, cursor: disabled ? "default" : "pointer" }}>
        <input type="checkbox" checked={checked} disabled={disabled} aria-describedby={descriptionId}
          onChange={(event) => onChange(event.currentTarget.checked)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          style={{ margin: 0, width: 20, height: 20, flexShrink: 0, ...(focused && webFocus(color)) }} />
        <span>Keep photo with logged meal</span>
      </label>
      <div id={descriptionId}>
        <Caption>Off by default. Check this and choose Log meal to keep a sanitized copy of the selected meal photo on your private server.</Caption>
      </div>
    </div>
  );
}
