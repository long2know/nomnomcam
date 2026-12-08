import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { diaryError } from "./diary-requests";
import type { ReadMenuPhotoData, ReadMenuPhotoResponse } from "./generated/types.gen";
import type { MenuPhotoLookupProps } from "./menu-photo-lookup";
import { ModelSettings, useModelSettings } from "./model-settings";
import { copilotGuidance, selectionLabel, type InferenceSelection } from "./inference-selection";
import { PhotoPicker, PhotoPreview, type PhotoAttachment } from "./photo-picker";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Message } from "./ui";
import { ApiError } from "./web-api";

const route = "/api/v1/inference/menu-photo" satisfies ReadMenuPhotoData["url"];

export function MenuPhotoLookup({ disabled, selected, onSelect, onUseName }: MenuPhotoLookupProps) {
  const { privateRequest } = useSession();
  const attachment = useRef<PhotoAttachment | null>(null);
  const active = useRef<AbortController | null>(null);
  const [photo, setPhoto] = useState<PhotoAttachment | null>(null);
  const [result, setResult] = useState<ReadMenuPhotoResponse>();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const [source, setSource] = useState<InferenceSelection>();
  const models = useModelSettings(() => {
    if (source?.provider !== "github-copilot") return;
    active.current?.abort();
    active.current = null;
    setReading(false);
    setResult(undefined);
    setError("GitHub connection changed. Your menu photo is still here.");
  });
  const control = models.forOperation("menu");
  const menuItem = result?.item;

  const release = useCallback(() => {
    active.current?.abort();
    active.current = null;
    attachment.current?.release();
    attachment.current = null;
  }, []);
  useEffect(() => release, [release]);

  const reset = (next: PhotoAttachment | null, message?: string, replacing = false) => {
    release();
    attachment.current = next;
    setPhoto(next);
    if (next || replacing) models.clearConsent(); else models.reset();
    setResult(undefined);
    setError(message);
    setReading(false);
  };
  const read = async () => {
    if (!photo || disabled || active.current) return;
    const selection = control.take();
    if (!selection) return;
    const controller = new AbortController();
    active.current = controller;
    setReading(true);
    setResult(undefined);
    setError(undefined);
    setSource(selection);
    try {
      const reply = await privateRequest<ReadMenuPhotoResponse>(route, { ...photo.imageUpload("POST"), inference: selection, signal: controller.signal });
      if (!controller.signal.aborted) setResult(reply);
    } catch (error) {
      if (!controller.signal.aborted) setError(selection.provider === "github-copilot" && error instanceof ApiError
        ? copilotGuidance(error.code, selection.source) ?? "GitHub could not read this menu. Your image is still here; you can also search by name." : menuError(error));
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
        The preview stays in this tab. Only Read menu photo sends it to your private NomNomCam server.
        {control.hosted ? " A hosted request sends a sanitized copy to the selected GitHub model." : " Reading uses the local model. There’s no cloud fallback."}
        {" "}The app doesn’t save the photo or extracted text. Clear or close this lookup to remove the preview and results.
      </Caption>
      <PhotoPicker purpose="menu" hasPhoto={!!photo} disabled={disabled || reading}
        onClear={() => reset(null)} onReplacing={() => reset(null, undefined, true)}
        onChoose={(next, message) => message ? setError(message) : reset(next)} />
      <ModelSettings control={control} disabled={disabled || reading} />
      {photo && (
        <>
          <PhotoPreview key={photo.previewUrl} purpose="menu" photo={photo} compact={false}
            onError={() => reset(null, "This menu photo could not be previewed. Choose another.")} />
          <ActionGroup>
            <Action disabled={disabled || reading || !control.ready} onPress={() => control.request(() => void read())}>Read menu photo</Action>
            {reading && <Action variant="secondary" disabled={disabled} onPress={() => reset(null)}>Cancel reading and clear photo</Action>}
          </ActionGroup>
        </>
      )}
      {reading && <Message>{source?.provider === "github-copilot" ? "Reading menu text with GitHub Copilot…" : "Reading menu text locally…"}</Message>}
      {error && <Message error>{error}</Message>}
      {result && source && <Caption>{`Menu reading · ${selectionLabel(source)}`}</Caption>}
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
                    {`Select ${food.name}`}
                  </Action>
                  {food.preparation ? <Caption>{food.preparation}</Caption> : null}
                  <Caption>{food.source.publisher} · {food.source.dataset} · {food.foodId} · Version {food.version}</Caption>
                </View>
              ))}
            </>
          ) : <Message>No similar catalog foods match. Edit the name to try a shorter or different search.</Message>}
          <Action variant="secondary" disabled={disabled} onPress={() => { reset(null); onUseName(menuItem.name); }}>Edit name for menu search</Action>
        </View>
      ) : <Message>No single readable menu item was found. Crop to one item and try again, or type its name below.</Message>)}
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
