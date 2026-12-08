import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { StyleSheet, View } from "react-native";
import { diaryError } from "./diary-requests";
import type { ReadMenuPhotoData, ReadMenuPhotoResponse } from "./generated/types.gen";
import type { MenuPhotoLookupProps } from "./menu-photo-lookup";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Message } from "./ui";
import { ApiError } from "./web-api";

const route = "/api/v1/inference/menu-photo" satisfies ReadMenuPhotoData["url"];
const formats: Readonly<Record<string, string>> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
type Photo = { image: Blob; extension: string; url: string };

export function MenuPhotoLookup(props: MenuPhotoLookupProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Action variant="secondary" selected={open} disabled={props.disabled} onPress={() => setOpen(!open)}>Menu photo lookup</Action>
      {open && <MenuPhotoReader {...props} onUseName={(name) => {
        setOpen(false);
        props.onUseName(name);
      }} />}
    </>
  );
}

function MenuPhotoReader({ disabled, selected, onSelect, onUseName }: MenuPhotoLookupProps) {
  const { privateRequest } = useSession();
  const camera = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const attachment = useRef<Photo | null>(null);
  const active = useRef<AbortController | null>(null);
  const [photo, setPhoto] = useState<Photo | null>(null);
  const [result, setResult] = useState<ReadMenuPhotoResponse>();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const menuItem = result?.item;

  const release = useCallback(() => {
    active.current?.abort();
    active.current = null;
    if (attachment.current) URL.revokeObjectURL(attachment.current.url);
    attachment.current = null;
  }, []);
  useEffect(() => release, [release]);

  const reset = (next: Photo | null, message?: string) => {
    release();
    attachment.current = next;
    setPhoto(next);
    setResult(undefined);
    setError(message);
    setReading(false);
  };
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const suffix = file.name.split(".").pop()?.toLowerCase();
    const type = file.type || (suffix === "jpg" || suffix === "jpeg" ? "image/jpeg" : `image/${suffix}`);
    if (!Object.hasOwn(formats, type)) {
      setError("Choose a still JPEG, PNG or WebP menu photo.");
      return;
    }
    if (file.size === 0 || file.size > 10 * 1024 * 1024) {
      setError("Choose a non-empty image no larger than 10 MiB.");
      return;
    }
    reset({ image: file.slice(0, file.size, type), extension: formats[type], url: URL.createObjectURL(file) });
  };
  const read = async () => {
    if (!photo || disabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setReading(true);
    setResult(undefined);
    setError(undefined);
    try {
      const { image }: ReadMenuPhotoData["body"] = photo;
      const multipart = new FormData();
      multipart.append("image", image, `menu-photo.${photo.extension}`);
      const reply = await privateRequest<ReadMenuPhotoResponse>(route, { method: "POST", multipart, signal: controller.signal });
      if (!controller.signal.aborted) setResult(reply);
    } catch (error) {
      if (!controller.signal.aborted) setError(menuError(error));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setReading(false);
      }
    }
  };
  return (
    <View style={styles.group} role="group" accessibilityLabel="Read one printed menu item">
      <Caption>Crop to one readable menu item. Leave out other dishes and anything private.</Caption>
      <Caption>
        The preview stays in this tab. Only Read menu photo sends it to your private NomNomCam server and its local vision model.
        There’s no cloud processing. The app doesn’t save the photo or extracted text. Clear or close this lookup to remove the preview and results.
      </Caption>
      <input ref={camera} type="file" accept="image/*" capture="environment" aria-label="Menu photo camera"
        hidden disabled={disabled || reading} onChange={choose} />
      <input ref={upload} type="file" accept="image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp" aria-label="Menu photo file"
        hidden disabled={disabled || reading} onChange={choose} />
      <ActionGroup>
        <Action variant="secondary" disabled={disabled || reading} onPress={() => camera.current?.click()}>Take menu photo</Action>
        <Action variant="secondary" disabled={disabled || reading} onPress={() => upload.current?.click()}>Upload menu photo</Action>
      </ActionGroup>
      {photo && (
        <>
          <img alt="Selected menu photo" src={photo.url} onError={() => reset(null, "This menu photo could not be previewed. Choose another.")}
            style={{ display: "block", width: "100%", height: 190, objectFit: "contain" }} />
          <ActionGroup>
            <Action disabled={disabled || reading} onPress={() => void read()}>Read menu photo</Action>
            <Action variant="secondary" onPress={() => reset(null)}>Clear menu photo</Action>
          </ActionGroup>
        </>
      )}
      {reading && <Message>Reading menu text locally…</Message>}
      {error && <Message error>{error}</Message>}
      {result && (menuItem ? (
        <View style={styles.group}>
          <Message>Read from the menu: {menuItem.name}</Message>
          {menuItem.description ? <Caption>{menuItem.description}</Caption> : null}
          <Body>Similar catalog foods</Body>
          {result.foods.length > 0 ? (
            <>
              <Caption>These are reference foods, not the restaurant’s nutrition or serving size. Use a match only if it looks similar, then set the amount you ate.</Caption>
              {result.foods.map((food) => (
                <View key={`${food.foodId}-${food.version}`} style={styles.reference}>
                  <Action variant="secondary" disabled={disabled} onPress={() => onSelect(food)}
                    selected={food.foodId === selected?.foodId && food.version === selected.version}>
                    {`Use ${food.name}`}
                  </Action>
                  <Caption>{food.source.publisher} · {food.source.dataset} · {food.foodId} · Version {food.version}</Caption>
                </View>
              ))}
            </>
          ) : <Message>No similar catalog foods match. Edit the name to try a shorter or different search.</Message>}
          <Action variant="secondary" disabled={disabled} onPress={() => onUseName(menuItem.name)}>Edit name in Food lookup</Action>
        </View>
      ) : <Message>No single readable menu item was found. Crop to one item and try again, or type its name in Food lookup.</Message>)}
    </View>
  );
}

function menuError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === "ai_invalid_output") return "The local model couldn’t read usable menu text. Try a clear photo of one item, or search for the food by name.";
    if (error.status === 413) return "This image exceeds the upload limits. Crop or resize it and try again.";
    if (error.status === 415 || error.status === 422) return "Choose one intact still JPEG, PNG or WebP menu photo.";
    if (error.status === 429 || error.code === "ai_busy") return "Local photo reading is busy or at its limit. Try again shortly, or search for the food by name.";
    if (error.status === 408 || error.status === 504) return "Menu photo reading timed out. Try again, or search for the food by name.";
    if (error.status === 503) return "Local menu photo reading isn’t available right now. You can still search for the food by name.";
  }
  return diaryError(error);
}

const styles = StyleSheet.create({ group: { gap: space.m }, reference: { gap: space.xs } });
