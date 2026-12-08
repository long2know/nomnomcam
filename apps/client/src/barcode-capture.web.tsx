import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { Action, ActionGroup, Message } from "./ui";
import { barcodeFrame, decodeProductBarcode } from "./barcode-decode.web";

const formats: Readonly<Record<string, string>> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const allowedTypes = new Set(Object.values(formats));
const unreadable = "No readable UPC or EAN barcode was found. Try one clear barcode photo, or type the digits.";
type Phase = "opening" | "camera" | "reading";

function stop(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

export function BarcodeCapture({ disabled, onStart, onRead }: {
  disabled: boolean;
  onStart: () => void;
  onRead: (code: string) => void;
}) {
  const upload = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const active = useRef<AbortController | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const releasePhoto = useRef<(() => void) | null>(null);
  const [phase, setPhase] = useState<Phase>();
  const [message, setMessage] = useState<string>();

  const release = useCallback(() => {
    active.current?.abort();
    active.current = null;
    releasePhoto.current?.();
    releasePhoto.current = null;
    if (stream.current) stop(stream.current);
    stream.current = null;
    if (video.current) video.current.srcObject = null;
  }, []);
  const cancel = useCallback(() => { release(); setPhase(undefined); }, [release]);
  useEffect(() => {
    const visibility = () => { if (document.visibilityState === "hidden") cancel(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", cancel);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", cancel);
      release();
    };
  }, [cancel, release]);
  useEffect(() => {
    if (disabled) {
      cancel();
      setMessage(undefined);
    }
  }, [cancel, disabled]);

  const begin = (next: Phase) => {
    onStart();
    release();
    const controller = new AbortController();
    active.current = controller;
    setMessage(undefined);
    setPhase(next);
    return controller;
  };
  const openCamera = async () => {
    const controller = begin("opening");
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Camera unavailable");
      const media = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" } } });
      if (controller.signal.aborted) { stop(media); return; }
      stream.current = media;
      const view = video.current;
      if (!view) throw new Error("Camera preview unavailable");
      // Let the preview render before asking WebKit to play the stream.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (controller.signal.aborted) return;
      view.muted = true;
      view.srcObject = media;
      await view.play();
      if (!controller.signal.aborted) setPhase("camera");
    } catch {
      if (!controller.signal.aborted) {
        cancel();
        setMessage("Camera not available or permission denied. Upload a barcode photo or type the digits instead.");
      }
    }
  };

  const read = (frame: ReturnType<typeof barcodeFrame>) => {
    try {
      const code = decodeProductBarcode(frame);
      if (code) { onRead(code); return; }
    } catch {
      // Files and camera frames need not contain a decodable barcode.
    }
    setMessage(unreadable);
  };
  const takeFrame = () => {
    const view = video.current;
    if (!view || phase !== "camera") return;
    try {
      const frame = barcodeFrame(view, view.videoWidth, view.videoHeight);
      cancel();
      read(frame);
    } catch {
      cancel();
      setMessage(unreadable);
    }
  };

  const chooseImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const controller = begin("reading");
    try {
      const suffix = file.name.split(".").at(-1)?.toLowerCase() ?? "";
      const type = file.type || formats[suffix];
      if (!allowedTypes.has(type) || file.size === 0 || file.size > 12 * 1024 * 1024) {
        cancel();
        setMessage("Choose a non-empty JPEG, PNG or WebP under 12 MiB.");
        return;
      }
      const url = URL.createObjectURL(file.slice(0, file.size, type));
      const image = new Image();
      releasePhoto.current = () => { image.removeAttribute("src"); URL.revokeObjectURL(url); };
      image.src = url;
      await image.decode();
      if (controller.signal.aborted) return;
      const { naturalWidth, naturalHeight } = image;
      if (naturalWidth * naturalHeight > 50_000_000) throw new Error("Image too large");
      const frame = barcodeFrame(image, naturalWidth, naturalHeight);
      cancel();
      read(frame);
    } catch {
      if (!controller.signal.aborted) {
        cancel();
        setMessage(unreadable);
      }
    }
  };

  return (
    <>
      <input ref={upload} type="file" accept="image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp"
        aria-label="Barcode photo file" hidden disabled={disabled || !!phase} onChange={(event) => void chooseImage(event)} />
      <ActionGroup>
        <Action variant="secondary" disabled={disabled || !!phase} onPress={() => void openCamera()}>Open barcode camera</Action>
        <Action variant="secondary" disabled={disabled || !!phase} onPress={() => upload.current?.click()}>Upload barcode photo</Action>
      </ActionGroup>
      <video ref={video} hidden={phase !== "camera" && phase !== "opening"} aria-label="Live barcode camera" muted playsInline
        style={{ width: "100%", maxHeight: 280, objectFit: "contain" }} />
      {phase === "opening" && <Message>Opening the camera…</Message>}
      {phase === "reading" && <Message>Reading the barcode on this device…</Message>}
      {phase && (
        <ActionGroup>
          {phase === "camera" && <Action onPress={takeFrame}>Read current frame</Action>}
          <Action variant="secondary" onPress={cancel}>Cancel barcode capture</Action>
        </ActionGroup>
      )}
      {message && <Message error>{message}</Message>}
    </>
  );
}
