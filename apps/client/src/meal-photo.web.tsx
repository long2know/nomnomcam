import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { usePalette } from "./appearance";
import { ConfirmationDialog } from "./confirmation-dialog";
import { useDiaryAction } from "./diary-requests";
import type { GetDiaryMealPhotoResponse, GetDiaryMealResponse } from "./generated/types.gen";
import { mealPhotoPath, savedPhotoError } from "./meal-photo-requests";
import { PhotoPicker, PhotoPreview, type PhotoAttachment } from "./photo-picker";
import { useSession } from "./session";
import { radius } from "./tokens";
import { Action, ActionGroup, Caption, Heading, LedgerSection, Message } from "./ui";

type PhotoResult = { url: string } | { error: unknown };

function SavedPhoto({ mealId, alt, thumbnail = false }: { mealId: string; alt: string; thumbnail?: boolean }) {
  const { privateRequest } = useSession();
  const color = usePalette();
  const holder = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<PhotoResult>();
  const [retry, setRetry] = useState(0);

  useFocusEffect(useCallback(() => {
    let download: AbortController | undefined;
    let url: string | undefined;
    let observer: IntersectionObserver | undefined;
    let active = false;
    const fetchPhoto = () => {
      if (!active || download) return;
      observer?.disconnect();
      download = new AbortController();
      const { signal } = download;
      void privateRequest<GetDiaryMealPhotoResponse>(mealPhotoPath(mealId), { response: "jpeg", signal }).then(
        (blob) => {
          if (signal.aborted) return;
          url = URL.createObjectURL(blob);
          setResult({ url });
        },
        (error: unknown) => { if (!signal.aborted) setResult({ error }); },
      );
    };
    const start = () => {
      if (active) return;
      active = true;
      if (thumbnail && holder.current && typeof IntersectionObserver !== "undefined") {
        observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) fetchPhoto();
        });
        observer.observe(holder.current);
      } else fetchPhoto();
    };
    const release = () => {
      active = false;
      observer?.disconnect();
      download?.abort();
      download = undefined;
      if (url) URL.revokeObjectURL(url);
      url = undefined;
      setResult(undefined);
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) start(); };
    start();
    window.addEventListener("pagehide", release);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pagehide", release);
      window.removeEventListener("pageshow", restore);
      release();
    };
  }, [mealId, privateRequest, retry, thumbnail]));

  const url = result && "url" in result ? result.url : undefined;
  return (
    <div ref={holder} style={thumbnail ? { alignSelf: "flex-start", width: 64, minHeight: 64 } : undefined}>
      {url ? <img src={url} alt={alt} loading={thumbnail ? "lazy" : undefined} decoding="async"
        onError={() => { URL.revokeObjectURL(url); setResult({ error: undefined }); }}
        style={{ display: "block", width: thumbnail ? 64 : "100%", height: thumbnail ? 64 : "auto", maxHeight: thumbnail ? 64 : 420,
          objectFit: thumbnail ? "cover" : "contain", borderRadius: radius.medium, backgroundColor: color.neutralBackground1 }} />
        : result && "error" in result ? (thumbnail ? <Caption>Photo unavailable</Caption> : (
          <ActionGroup>
            <Message error>{savedPhotoError(result.error)}</Message>
            <Action variant="secondary" onPress={() => setRetry((last) => last + 1)}>Reload photo</Action>
          </ActionGroup>
        )) : !thumbnail && <Message>Loading saved photo…</Message>}
    </div>
  );
}

export function MealPhotoThumbnail({ mealId, title }: { mealId: string; title: string }) {
  return <SavedPhoto mealId={mealId} alt={`Meal photo: ${title}`} thumbnail />;
}

export function MealPhotoSection({ mealId, hasPhoto, disabled }: { mealId: string; hasPhoto: boolean; disabled: boolean }) {
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const [present, setPresent] = useState(hasPhoto);
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [candidate, setCandidate] = useState<PhotoAttachment | null>(null);
  const [choiceError, setChoiceError] = useState<string>();
  const preview = useRef<PhotoAttachment | null>(null);
  const active = useRef<AbortController | null>(null);
  const select = useCallback((next: PhotoAttachment | null, error?: string) => {
    preview.current?.release();
    preview.current = next;
    setCandidate(next);
    setChoiceError(error);
  }, []);
  const closePicker = useCallback(() => {
    select(null);
    setEditing(false);
  }, [select]);

  useFocusEffect(useCallback(() => {
    const leave = () => {
      active.current?.abort();
      closePicker();
      setConfirmRemove(false);
    };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [closePicker]));

  const changePhoto = (change: { photo: PhotoAttachment } | { remove: true }) => void run(async () => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const options = "photo" in change ? change.photo.imageUpload("PUT") : { method: "DELETE" as const };
    try {
      await privateRequest<void>(mealPhotoPath(mealId), { ...options, signal });
      setPresent("photo" in change);
      closePicker();
    } catch (error) {
      if (signal.aborted) return;
      // A lost write response can still have changed the photo. Re-read it without repeating the write.
      const current = await privateRequest<GetDiaryMealResponse>(`/api/v1/meals/${mealId}`, { signal }).catch(() => undefined);
      if (signal.aborted) return;
      if (current) setPresent(!!current.hasPhoto);
      throw error;
    } finally {
      active.current = null;
    }
  });
  const busy = pending || disabled;
  const saveLabel = present ? "Replace saved photo" : "Save photo";

  return (
    <LedgerSection>
      <Heading level={2}>Meal photo</Heading>
      {present && !busy && <SavedPhoto mealId={mealId} alt="Saved meal photo" />}
      {pending && <Message>Updating the meal photo…</Message>}
      {failure ? <Message error>{savedPhotoError(failure)}</Message> : null}
      {editing ? (
        <>
          <PhotoPicker hasPhoto={!!candidate} disabled={busy} onClear={() => select(null)} onChoose={select} />
          {choiceError && <Message error>{choiceError}</Message>}
          {candidate && <PhotoPreview key={candidate.previewUrl} photo={candidate} compact
            onError={() => select(null, "This browser couldn’t preview the photo. Try a different still image.")} />}
          <Caption>{`Choosing a photo only previews it in this tab. Choose ${saveLabel} to keep a sanitized copy on your private server.`}</Caption>
          <ActionGroup>
            <Action disabled={busy || !candidate} onPress={() => { if (candidate) changePhoto({ photo: candidate }); }}>{saveLabel}</Action>
            <Action variant="secondary" disabled={busy} onPress={closePicker}>Cancel photo change</Action>
          </ActionGroup>
        </>
      ) : (
        <ActionGroup>
          <Action variant="secondary" disabled={busy} onPress={() => setEditing(true)}>{present ? "Replace photo" : "Attach photo"}</Action>
          {present && <Action variant="danger" disabled={busy} onPress={() => setConfirmRemove(true)}>Remove photo</Action>}
        </ActionGroup>
      )}
      <ConfirmationDialog open={confirmRemove} title="Remove this photo?"
        description="This removes the photo from this meal. It doesn’t change your logged foods."
        confirmLabel="Remove photo" onCancel={() => setConfirmRemove(false)}
        onConfirm={() => { setConfirmRemove(false); changePhoto({ remove: true }); }} />
    </LedgerSection>
  );
}
