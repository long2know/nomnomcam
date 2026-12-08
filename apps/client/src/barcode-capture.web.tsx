import { useCallback, useEffect, useRef, useState } from "react";
import { Action, ActionGroup, Message } from "./ui";
import { barcodeFrame, decodeProductBarcode } from "./barcode-decode.web";
import { PhotoPicker, type PhotoAttachment } from "./photo-picker";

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

  const chooseImage = async (photo: PhotoAttachment | null, error?: string) => {
    if (disabled || active.current) { photo?.release(); return; }
    if (!photo) {
      onStart();
      setMessage(error);
      return;
    }
    const controller = begin("reading");
    try {
      const image = new Image();
      releasePhoto.current = () => { image.removeAttribute("src"); photo.release(); };
      image.src = photo.previewUrl;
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
      <PhotoPicker purpose="barcode" hasPhoto={false} disabled={disabled || !!phase}
        onClear={cancel} onChoose={(photo, error) => void chooseImage(photo, error)}>
        <Action variant="secondary" disabled={disabled || !!phase} onPress={() => void openCamera()}>Open barcode camera</Action>
      </PhotoPicker>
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
