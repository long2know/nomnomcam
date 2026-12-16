import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import { usePalette } from "./appearance";
import type { DiaryDraftPhotoConfirmationV1, PutDiaryMealPhotoData, VenuePointV1 } from "./generated/types.gen";
import type { PhotoAttachment, PhotoPickerProps } from "./photo-picker";
import { photoAccept, photoFormat, selectStill, supportsPhotoType } from "./photo-still.web";
import { invalidPhoto } from "./photo-bytes";
import { radius, space, webFocus } from "./tokens";
import { Action, ActionGroup, Caption, focusInView, Message } from "./ui";

export const supportsPhoto = true;
const barcodeFormats: Readonly<Record<string, "jpg" | "png" | "webp">> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
};
type Format = (typeof barcodeFormats)[string];
type Purpose = NonNullable<PhotoPickerProps["purpose"]>;
const barcodeAccept = "image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp";

export function PhotoPicker({ hasPhoto, disabled, purpose = "meal", children, onClear, onChoose, onReplacing }: PhotoPickerProps) {
  const color = usePalette();
  const camera = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const pasteArea = useRef<HTMLDivElement>(null);
  const pasteHintId = useId();
  const active = useRef<AbortController | null>(null);
  const [reading, setReading] = useState(false);
  const [replacementError, setReplacementError] = useState<string>();
  const [pasteNotice, setPasteNotice] = useState<string>();
  const [pasteFocused, setPasteFocused] = useState(false);
  const photo = purpose === "meal" ? "photo" : `${purpose} photo`;
  const photoLabel = `${purpose[0].toUpperCase()}${purpose.slice(1)} photo`;
  const stillCamera = purpose !== "barcode";

  useLayoutEffect(() => {
    const stop = () => { active.current?.abort(); active.current = null; setReading(false); };
    const inputs = [camera.current, upload.current];
    inputs.forEach((input) => input?.addEventListener("cancel", stop));
    stop();
    window.addEventListener("pagehide", stop);
    return () => {
      inputs.forEach((input) => input?.removeEventListener("cancel", stop));
      window.removeEventListener("pagehide", stop);
      active.current?.abort();
    };
  }, [disabled, purpose]);
  useEffect(() => {
    if (pasteNotice && !disabled) focusInView(pasteArea.current);
  }, [pasteNotice, disabled]);

  const cancel = () => {
    active.current?.abort();
    setReading(false);
    setReplacementError(undefined);
    setPasteNotice(undefined);
    setPasteFocused(false);
  };
  const readPhoto = async (read: File | (() => Promise<File | undefined>)) => {
    if (disabled) return;
    active.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    const paste = typeof read === "function";
    setReading(true);
    setReplacementError(undefined);
    if (!paste) setPasteNotice(undefined);
    // Revoke approvals before any asynchronous read, including clipboard access.
    const finishReplacement = hasPhoto && stillCamera ? onReplacing?.() : undefined;
    if (finishReplacement) signal.addEventListener("abort", finishReplacement, { once: true });
    try {
      const file = paste ? await read().catch(() => { throw new Error("Clipboard access isn’t available from this button."); }) : read;
      if (signal.aborted) return;
      if (!file) {
        setPasteNotice("There’s no supported photo in the clipboard. Copy the photo itself, not a link.");
        return;
      }
      let source: Blob;
      let point: VenuePointV1 | undefined;
      if (purpose === "barcode") {
        const format = barcodeFormat(file);
        if (!format || !file.size || file.size > 12 * 1024 * 1024) throw new Error("Choose a non-empty JPEG, PNG or WebP under 12 MiB.");
        if (paste && !matchesHeader(new Uint8Array(await file.slice(0, 12).arrayBuffer()), format))
          throw new Error("The clipboard didn’t contain a valid JPEG, PNG or WebP image.");
        source = file.slice(0, file.size, format === "jpg" ? "image/jpeg" : `image/${format}`);
      } else {
        source = await selectStill(file, signal, purpose === "meal" ? (p) => { point = p; } : undefined, hasPhoto);
      }
      if (signal.aborted) return;
      setPasteNotice(undefined);
      onChoose(attachment(source, purpose, point));
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : invalidPhoto;
      if (hasPhoto) setReplacementError(`${message} The previous photo is still selected.`);
      else if (paste) setPasteNotice(message);
      else onChoose(null, message);
    } finally {
      if (!signal.aborted) { active.current = null; setReading(false); finishReplacement?.(); }
    }
  };
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) void readPhoto(file); else cancel();
  };

  const pasteFromButton = () => {
    if (!window.isSecureContext || typeof navigator.clipboard?.read !== "function") {
      cancel();
      setPasteNotice("This browser doesn’t let this button read the clipboard.");
      focusInView(pasteArea.current);
      return;
    }
    void readPhoto(async () => {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((value) => stillCamera ? supportsPhotoType(value) : Object.hasOwn(barcodeFormats, value));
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
      const image = files.find((file) => stillCamera ? photoFormat(file) : barcodeFormat(file)) ??
        files.find((file) => file.type.startsWith("image/")) ?? (inPasteArea ? files[0] : undefined);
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
        <input ref={upload} type="file" accept={stillCamera ? photoAccept : barcodeAccept}
          aria-label={`${photoLabel} file`} hidden disabled={disabled} onChange={choose} />
        {!stillCamera && children}
        {stillCamera && <Action variant={hasPhoto ? "secondary" : "primary"} disabled={disabled} onPress={() => camera.current?.click()}>
          {`Take ${photo}`}
        </Action>}
        <Action variant="secondary" disabled={disabled} onPress={() => upload.current?.click()}>
          {`Upload ${photo}`}
        </Action>
        <Action variant="secondary" disabled={disabled || reading} onPress={pasteFromButton}>{`Paste ${photo}`}</Action>
        {(hasPhoto || reading) && <Action variant="secondary" disabled={disabled}
          onPress={() => { cancel(); onClear(); }}>{purpose === "menu" ? "Clear menu photo" : "Clear photo"}</Action>}
        {stillCamera && children}
      </ActionGroup>
      {stillCamera && !hasPhoto && <PhotoTips photo={photo} />}
      {reading && <Message>Preparing the photo on this device…</Message>}
      {hasPhoto && replacementError && <Message error>{replacementError}</Message>}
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

function PhotoTips({ photo }: { photo: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <Action variant="nav" expanded={open} onPress={() => setOpen(!open)}>Photo formats · 10 MiB, 24 MP</Action>
    {open && <>
      <Caption>JPEG, PNG, WebP, GIF or supported HEIC/HEIF. Supported Motion Photos and animations open as one still. For Live Photos choose the still, not the MOV.</Caption>
      <Caption>{`Take ${photo} opens a picker if capture isn’t available. Paste with Ctrl+V or Command+V outside a text field.`}</Caption>
    </>}
  </>;
}

function barcodeFormat(file: File): Format | undefined {
  if (Object.hasOwn(barcodeFormats, file.type)) return barcodeFormats[file.type];
  if (file.type) return;
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "jpeg" || extension === "jpg") return "jpg";
  if (extension === "png" || extension === "webp") return extension;
}

function matchesHeader(bytes: Uint8Array, format: Format) {
  const matches = (signature: number[], offset = 0) => signature.every((value, i) => value === bytes[i + offset]);
  if (format === "jpg") return matches([0xff, 0xd8, 0xff]);
  if (format === "png") return matches([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return matches([0x52, 0x49, 0x46, 0x46]) && matches([0x57, 0x45, 0x42, 0x50], 8);
}

function attachment(source: Blob, purpose: Purpose, point?: VenuePointV1): PhotoAttachment {
  const format = source.type === "image/jpeg" ? "jpg" : source.type.slice(6);
  const previewUrl = URL.createObjectURL(source);
  const form = (image: PutDiaryMealPhotoData["body"]["image"], revision?: number) => {
    const multipart = new FormData();
    if (revision !== undefined) multipart.append("baseRevision", String(revision));
    multipart.append("image", image, `${purpose}-photo.${format}`);
    return multipart;
  };
  return {
    previewUrl,
    ...(point && { nearbyPoint: () => point }),
    upload(baseRevision) {
      const { image, baseRevision: revision }: DiaryDraftPhotoConfirmationV1 = { image: source, baseRevision };
      return { method: "POST", multipart: form(image, revision) };
    },
    imageUpload: (method) => ({ method, multipart: form(source) }),
    release: () => { point = undefined; URL.revokeObjectURL(previewUrl); },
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
