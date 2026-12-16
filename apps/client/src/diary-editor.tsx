import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { Platform, StyleSheet, View, useWindowDimensions, type TextInput } from "react-native";
import { BarcodeIntake, supportsBarcode } from "./barcode-intake";
import { ConfirmationDialog } from "./confirmation-dialog";
import { resolveDiaryTime } from "./date-time";
import { MealRow, NutritionSummary } from "./diary";
import { diaryError, queryPath, useDiaryAction } from "./diary-requests";
import { diaryHref, mealHref, type HistoryRange, type MealEntryIntent } from "./diary-routes";
import { DraftAssistant } from "./draft-assistant";
import { blankDiaryDraft, diaryDocumentInput, DraftInputError, editDiaryDraft, hasOnlyBlankItems, isUntouchedItem, newDiaryItem, portionQuantity, type DraftFields, type ItemFields } from "./draft-editor-state";
import { answersForDraft, useDraftInference } from "./draft-inference";
import { DraftNutritionSummary, DraftRowNutrition } from "./draft-nutrition";
import { decimalValue, Field, PortionControl } from "./fields";
import { FoodReferenceMethod, FoodReferenceOptions, ReferenceSource, useFoodReferenceSearch } from "./food-reference-search";
import type {
  CreateDiaryDraftResponse, DiaryDocumentV1, DiaryDraftRevisionV1, DiaryDraftUpdateV1, DiaryDraftV1, DiaryItemV1, FoodV1,
  GetDiaryDraftResponse, MealConfirmationV1, MealMetadataV1, PublicVenueRefV1, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import { EatenAtEditor, ManualItemEditor } from "./meal-editor";
import { rejectedPhotoUpload } from "./meal-photo-requests";
import { MenuIntake } from "./menu-intake";
import { PublicFoodResearch } from "./public-food-research";
import { formatPortion, hasAiNutrition, nutritionSource, portionUnitLabel } from "./nutrition";
import { KeepPhotoChoice, supportsPhoto } from "./photo-picker";
import { isNewPhotoDraft } from "./photo-review-problem";
import { usePrivateDraftPage } from "./private-draft-page";
import { RecipeIntake } from "./recipe-intake";
import { RestaurantIntake, RestaurantMetadataFields } from "./restaurant-intake";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, LedgerSection, Message, NotebookGrid, Page } from "./ui";
import { ApiError } from "./web-api";
import { VenueAttribution } from "./venue-display";

type ConfirmTarget = { draftId: string; revision: number; key: string; multipart?: FormData };
type ConfirmIntent = { target: ConfirmTarget } & (
  { outcome: "sending" | "uncertain" } | { outcome: "photoRejected"; reason: string }
);

function rejectedConfirmation(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && [
    "invalid_request", "invalid_idempotency_key", "invalid_diary", "not_found",
    "draft_revision_conflict", "meal_version_conflict", "idempotency_conflict",
  ].includes(error.code);
}

const starts = [
  { value: "photo", text: "Meal photo" },
  { value: "chat", text: "Chat", label: "Chat about this meal" },
  { value: "manual", text: "Manual entry" },
] as const;
const tools = [
  { value: "menu", text: "Menu photo or text" },
  { value: "barcode", text: "Barcode" },
  { value: "recipe", text: "Recipe" },
  { value: "restaurant", text: "Restaurant" },
] as const;
type IntakeMode = (typeof starts | typeof tools)[number]["value"];

export function DiaryEditor({ startingDraft, timeZone, range, initialDate, initialEntry, initialItem, onSaved }: {
  startingDraft?: DiaryDraftV1; timeZone: string; range: HistoryRange; initialDate?: string; initialEntry?: MealEntryIntent; initialItem?: string;
  onSaved?: (id: string) => void;
}) {
  const router = useRouter();
  const narrow = useWindowDimensions().width < 820;
  // Only a fetched draft starts compact. Saving in place also adds a draft ID to the URL.
  const compact = !!startingDraft && !startingDraft.correction &&
    (initialEntry === "repeat" || initialEntry !== "manual" && startingDraft.document.items.length > 0);
  const resumed = compact && initialEntry !== "repeat";
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const mealName = useRef<ComponentRef<typeof TextInput>>(null);
  const launcher = useRef<ComponentRef<typeof View>>(null);
  const returningToLauncher = useRef(false);
  const manualIntro = useRef<ComponentRef<typeof View>>(null);
  const writeScope = useRef(new AbortController());
  const confirmRequest = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState(startingDraft);
  const inference = useDraftInference(draft);
  const [fields, setFields] = useState(() => startingDraft ? editDiaryDraft(startingDraft.document) : blankDiaryDraft(timeZone, initialDate));
  const [target] = useState(() => startingDraft?.correction && initialItem
    ? startingDraft.document.items[Number(initialItem) - 1]?.id : undefined);
  const [dirty, setDirty] = useState(false);
  const [intent, setIntent] = useState<ConfirmIntent>();
  const [keptAttachment, setKeptAttachment] = useState<string>();
  const [dialog, setDialog] = useState<"discard" | "reload" | null>(null);
  const [assistantVersion, resetAssistant] = useState(0);
  const [mode, setMode] = useState<IntakeMode>(!startingDraft && initialEntry === "chat" ? "chat" :
    compact || initialEntry === "manual" || startingDraft?.correction || !supportsPhoto ? "manual" : "photo");
  const [chatLaunch, setChatLaunch] = useState(0);
  const [intakeNotice, setIntakeNotice] = useState<{ error: boolean; message: string }>();
  const [metadataOpen, setMetadataOpen] = useState(Boolean(startingDraft?.document.metadata));
  const [requestedVenue, setRequestedVenue] = useState<PublicVenueRefV1>();
  useEffect(() => {
    if (mode !== "manual") return;
    if (returningToLauncher.current) { returningToLauncher.current = false; focusInView(launcher.current); }
    else if (intakeNotice && !intakeNotice.error) focusInView(manualIntro.current);
  }, [mode, intakeNotice]);
  const { resetWorkspace } = inference;
  const clearWorkspace = useCallback(() => {
    resetWorkspace();
    resetAssistant((value) => value + 1);
    setKeptAttachment(undefined);
    setIntakeNotice(undefined);
  }, [resetWorkspace]);
  const stopWrites = useCallback(() => {
    writeScope.current.abort();
    writeScope.current = new AbortController();
  }, []);
  useEffect(() => stopWrites, [stopWrites]);
  usePrivateDraftPage(useCallback(() => { stopWrites(); clearWorkspace(); }, [stopWrites, clearWorkspace]));
  const zone = draft?.document.entryTimeZone ?? timeZone;
  const correction = draft?.correction;
  const staleDraft = inference.needsReload || failure instanceof ApiError && failure.code === "draft_revision_conflict";
  const staleMeal = failure instanceof ApiError && failure.code === "meal_version_conflict";
  const unavailable = failure instanceof ApiError && failure.status === 404;
  const locked = pending || !!intent || inference.working === "apply";
  const answers = answersForDraft(inference, !dirty && !staleDraft && !staleMeal ? draft : undefined);
  const basis = answers.chat ?? answers.photo;
  const metadata = basis ? basis.reply.preview?.metadata : fields.metadata;
  const requestingVenue = inference.working === "venue" ? requestedVenue : undefined;
  const displayedMetadata = requestingVenue ? { ...metadata, restaurantName: requestingVenue.label, locality: requestingVenue.locality } : metadata;
  const reviewing = answers.chat ? "chat" : answers.photo ? "photo" : undefined;
  const { pendingReview, expiredReview } = inference;
  const guardReview = pendingReview || !!expiredReview;
  const detailsLocked = locked || pendingReview;
  const suggesting = !!inference.working && inference.working !== "availability";
  const intakeDisabled = locked || dialog !== null || !!inference.working;
  const clock = resolveDiaryTime(fields.eatenAt, zone);
  const photoRejected = intent?.outcome === "photoRejected";
  const status = intent && !photoRejected ? "Confirmation pending" : "Draft — not logged";
  const selectedPhoto = correction ? null : inference.photo;
  const keepPhoto = !!selectedPhoto && keptAttachment === selectedPhoto.previewUrl;

  const change = (next: DraftFields) => {
    inference.invalidateDraft();
    setFields(next);
    setDirty(true);
  };
  const chooseVenue = (venue: PublicVenueRefV1) => {
    if (intakeDisabled || staleDraft || staleMeal) return;
    setMetadataOpen(true);
    if (draft && basis) {
      setRequestedVenue(venue);
      setMode("chat");
      void inference.previewVenue(draft, venue.placeId, basis).finally(() =>
        setRequestedVenue(current => current === venue ? undefined : current));
      return;
    }
    const previous = fields.metadata;
    if (previous?.restaurantName !== venue.label || previous.locality !== venue.locality ||
        previous.venue && previous.venue.placeId !== venue.placeId) {
      change({ ...fields, metadata: { ...previous, restaurantName: venue.label, locality: venue.locality,
        ...(previous?.venue && { venue: null }) } });
    }
  };
  const chooseMode = (next: IntakeMode) => {
    setIntakeNotice(undefined);
    setMode(next);
    if (next === "manual") focusInView(mealName.current);
  };
  const useIntake = (items: ItemFields[], title?: string, metadata?: MealMetadataV1) => {
    if (intakeDisabled || staleDraft || staleMeal || !items.length) return false;
    if (reviewing) {
      setIntakeNotice({ error: true, message: `Return to the ${reviewing} preview and choose Apply or Dismiss before adding a food.` });
      return false;
    }
    const existing = fields.items;
    const placeholder = existing.findIndex(isUntouchedItem);
    if (existing.length + items.length - (placeholder >= 0 ? 1 : 0) > 100) {
      setIntakeNotice({ error: true, message: "There’s not enough room in this draft. Remove unused items before adding this selection." });
      return false;
    }
    change({
      ...fields, title: fields.title.trim() ? fields.title : title || fields.title,
      items: placeholder < 0 ? [...existing, ...items] : [...existing.slice(0, placeholder), ...items, ...existing.slice(placeholder + 1)],
      metadata: metadata ? {
        ...fields.metadata,
        dishName: fields.metadata?.dishName?.trim() ? fields.metadata.dishName : metadata.dishName,
        restaurantName: fields.metadata?.restaurantName?.trim() ? fields.metadata.restaurantName : metadata.restaurantName,
        locality: fields.metadata?.locality?.trim() ? fields.metadata.locality : metadata.locality,
        description: fields.metadata?.description?.trim() ? fields.metadata.description : metadata.description,
      } : fields.metadata,
    });
    if (metadata) setMetadataOpen(true);
    setMode("manual");
    setIntakeNotice({ error: false, message: `Added ${items.length === 1 ? "one item" : `${items.length} items`} to the draft. Nothing has been saved or logged.` });
    return true;
  };
  const replaceIntake = (id: string, item: ItemFields) => {
    if (dirty || intakeDisabled || staleDraft || staleMeal || reviewing || !draft?.document.items.some(row => row.id === id)) return false;
    change({ ...fields, items: fields.items.map(row => row.id !== id ? row : { ...row, mode: item.mode, catalog: item.catalog }) });
    setMode("manual");
    setIntakeNotice({ error: false, message: "Replaced one food and its portion with your menu selection. Nothing has been saved or logged." });
    return true;
  };
  const destination = { rows: draft?.document.items ?? [], reviewing: !!reviewing, dirty, onReplace: replaceIntake, onAdd: useIntake };
  const describe = (description: string) => {
    if (intakeDisabled || staleDraft || staleMeal) return;
    inference.models.clearConsent("chat");
    inference.setComposerText(current => current || description);
    chooseMode("chat");
    setChatLaunch(n => n + 1);
  };
  const preparePhotoDraft = draft ? !dirty : hasOnlyBlankItems(fields);
  const startEmpty = async (signal: AbortSignal, fallbackTitle: string) => {
    if (draft) return draft;
    const body = diaryDocumentInput({ ...fields, title: fields.title.trim() || fallbackTitle, items: [] }, zone, false);
    const saved = await privateRequest<CreateDiaryDraftResponse>("/api/v1/drafts", { method: "POST", body, signal, validateResponse: isNewPhotoDraft });
    signal.throwIfAborted();
    accept(saved, false);
    return saved;
  };
  const startPhoto = (signal: AbortSignal) => startEmpty(signal, "Meal from photo");
  const accept = (updated: DiaryDraftV1, publishLink = true) => {
    const nextFields = editDiaryDraft(updated.document);
    setDraft(updated);
    setFields(nextFields);
    setDirty(false);
    if (publishLink) onSaved?.(updated.draftId);
  };
  const save = async (confirming: boolean, signal: AbortSignal, input = fields) => {
    if (draft && !dirty) return draft;
    if (guardReview) throw new DraftInputError("Resolve the review before saving changes.");
    const body = diaryDocumentInput(input, zone, confirming);
    let updated: DiaryDraftV1;
    if (draft) {
      const update: DiaryDraftUpdateV1 = { expectedRevision: draft.revision, document: body };
      updated = await privateRequest<UpdateDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, { method: "PATCH", body: update, signal });
    } else {
      updated = await privateRequest<CreateDiaryDraftResponse>("/api/v1/drafts", { method: "POST", body, signal });
    }
    signal.throwIfAborted();
    accept(updated);
    return updated;
  };
  const chatNeedsSave = draft ? dirty : !hasOnlyBlankItems(fields);
  const prepareChatDraft = (signal: AbortSignal) => chatNeedsSave
    ? save(false, signal, { ...fields, title: draft ? fields.title : fields.title.trim() || "Meal from chat", items: hasOnlyBlankItems(fields) ? [] : fields.items })
    : startEmpty(signal, "Meal from chat");
  const confirm = async (target: ConfirmTarget, wasUncertain = false) => {
    setIntent({ target, outcome: "sending" });
    const controller = new AbortController();
    confirmRequest.current = controller;
    const signal = AbortSignal.any([controller.signal, writeScope.current.signal]);
    const { multipart, key: idempotencyKey } = target;
    const body: DiaryDraftRevisionV1 = { expectedRevision: target.revision };
    try {
      const receipt = await privateRequest<MealConfirmationV1>(`/api/v1/drafts/${target.draftId}/confirm`, {
        method: "POST", ...(multipart ? { multipart } : { body }), idempotencyKey, signal,
      });
      clearWorkspace();
      router.replace(mealHref(receipt.mealId, range));
    } catch (error) {
      // A retry can fail before reaching an earlier receipt. Never change its payload after an ambiguous attempt.
      const reason = !wasUncertain && multipart ? rejectedPhotoUpload(error) : undefined;
      if (reason) setIntent({ target, outcome: "photoRejected", reason });
      else if (!wasUncertain && rejectedConfirmation(error)) setIntent(undefined);
      else setIntent({ target, outcome: "uncertain" });
      throw error;
    } finally {
      confirmRequest.current = null;
    }
  };
  const submit = (confirming: boolean) => void run(async () => {
    if (intent) {
      if (confirming) await confirm(intent.target, intent.outcome === "uncertain");
      return;
    }
    if (unavailable || staleDraft || staleMeal || guardReview || inference.working === "apply" || confirming && suggesting) return;
    const chosen = keepPhoto ? selectedPhoto : null;
    inference.invalidateDraft();
    const signal = writeScope.current.signal;
    const saved = await save(confirming, signal);
    signal.throwIfAborted();
    if (confirming) {
      if (!saved.document.items.some((item) => item.included)) throw new DraftInputError("Include at least one item to log the meal.");
      await confirm({
        draftId: saved.draftId, revision: saved.revision, key: crypto.randomUUID(),
        multipart: chosen?.upload(saved.revision).multipart,
      });
    }
  });
  const logWithoutPhoto = () => {
    if (intent?.outcome !== "photoRejected") return;
    const { draftId, revision } = intent.target;
    void run(async () => {
      setKeptAttachment(undefined);
      await confirm({ draftId, revision, key: crypto.randomUUID() });
    });
  };
  const confirmDialog = () => {
    setDialog(null);
    if (dialog === "reload") inference.invalidateDraft();
    else if (draft) {
      inference.cancel();
      inference.invalidatePlan();
      inference.models.clearConsent();
    } else clearWorkspace();
    void run(async () => {
      const signal = writeScope.current.signal;
      if (dialog === "reload" && draft) {
        accept(await privateRequest<GetDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, { signal }));
        inference.refreshDraft();
      } else if (draft) {
        await privateRequest<void>(queryPath(`/api/v1/drafts/${draft.draftId}`, { expectedRevision: draft.revision }), { method: "DELETE", signal });
        clearWorkspace();
        router.replace(correction ? mealHref(correction.mealId, range) : diaryHref("/history", range));
      } else {
        setFields(blankDiaryDraft(zone, initialDate));
        setDirty(false);
        setMetadataOpen(false);
        inference.refreshDraft();
      }
    });
  };

  const manualActions = mode === "manual" && <ActionGroup>
    <Action ref={launcher} variant="secondary" disabled={intakeDisabled} onPress={() => { chooseMode("chat"); setChatLaunch(n => n + 1); }}>Describe meal in chat</Action>
    <Action disabled={locked || fields.items.length >= 100}
      onPress={() => change({ ...fields, items: [...fields.items, newDiaryItem()] })}>Add item</Action>
  </ActionGroup>;
  function renderIntake() {
    return (
      <View style={styles.lookup}>
        <View role="group" accessibilityLabel="Add items to this draft" style={!narrow && styles.wideModes}>
          <View style={!narrow && styles.wideStarts}>
            <ActionGroup segmented>
              {starts.filter(({ value }) => value !== "photo" || supportsPhoto).map((option) => (
                <Action key={option.value} variant="mode" symbol={option.value} selected={mode === option.value} disabled={intakeDisabled}
                  label={"label" in option ? option.label : undefined} onPress={() => chooseMode(option.value)}>{option.text}</Action>
              ))}
            </ActionGroup>
          </View>
          <View style={[styles.tools, !narrow && styles.wideTools]}>
            {tools.filter(({ value }) => value !== "barcode" || supportsBarcode).map(({ value, text }) => (
              <View key={value} style={value === "menu" && styles.menuTool}>
                <Action variant="tool" selected={mode === value} disabled={intakeDisabled} onPress={() => chooseMode(value)}>{text}</Action>
              </View>
            ))}
          </View>
        </View>
        {narrow && !compact && manualActions}
        {intakeNotice && <Message error={intakeNotice.error}>{intakeNotice.message}</Message>}
        {mode !== "photo" && mode !== "chat" && mode !== "manual" && (
          <LedgerSection key={`intake-${assistantVersion}`}>
            {mode === "menu" && <MenuIntake disabled={intakeDisabled || staleDraft || staleMeal} destination={destination}
              research={<PublicFoodResearch disabled={intakeDisabled || staleDraft || staleMeal} />} />}
            {mode === "barcode" && <BarcodeIntake inline disabled={intakeDisabled || staleDraft || staleMeal} onUse={useIntake} />}
            {mode === "recipe" && <RecipeIntake inline disabled={intakeDisabled || staleDraft || staleMeal} onUse={useIntake} />}
            {mode === "restaurant" && <RestaurantIntake restaurantName={displayedMetadata?.restaurantName ?? ""}
              locality={displayedMetadata?.locality ?? undefined} hasMessage={!!inference.composerText} onDescribe={describe}
              disabled={intakeDisabled || staleDraft || staleMeal} destination={destination} />}
          </LedgerSection>
        )}
        <DraftAssistant key={assistantVersion} inference={inference} draft={draft} range={range} answers={answers} reviewing={reviewing}
          dirty={dirty} locked={locked || dialog !== null}
          blocked={staleDraft || unavailable ? "draft" : staleMeal ? "meal" : undefined}
          launch={chatLaunch} chatNeedsSave={chatNeedsSave} venueMetadata={displayedMetadata} requestedVenueId={requestingVenue?.placeId}
          onChooseVenue={chooseVenue} prepareChatDraft={prepareChatDraft}
          preparePhotoDraft={preparePhotoDraft ? startPhoto : undefined} onApplied={accept} onPhotoChange={() => setKeptAttachment(undefined)}
          onMenuReplace={replaceIntake} onDescribe={describe}
          tool={mode === "photo" || mode === "chat" ? mode : null} onToolChange={setMode}
          onManual={() => {
            if (mode !== "chat") { chooseMode("manual"); return; }
            returningToLauncher.current = true; setIntakeNotice(undefined); setMode("manual");
          }} />
      </View>
    );
  }
  return (
    <Page title={correction ? "Edit meal" : resumed ? "Resume meal" : "Add Meal"} eyebrow={status}
      description={intent && !photoRejected ? "Waiting for acknowledgement from the diary." :
        correction ? "The confirmed meal won’t change until you save the correction." : "Only Log meal adds this draft to your diary."}>
      {!resumed && renderIntake()}
      <NotebookGrid detailFirst={compact && narrow} summary={(
        <>
          <LedgerSection>
            <Heading level={2}>Meal details</Heading>
            {reviewing && <Message>{`Apply or dismiss the ${reviewing} review before changing the meal name, date or time. Editing them would discard the preview.`}</Message>}
            {reviewing && mode !== reviewing && <Action variant="nav" disabled={intakeDisabled}
              onPress={() => chooseMode(reviewing)}>{`Return to ${reviewing} review`}</Action>}
            <Field label="Meal name" inputRef={mealName} value={fields.title} onChangeText={(title) => change({ ...fields, title })} maxLength={120} editable={!detailsLocked} />
            <EatenAtEditor value={fields.eatenAt} onChange={(eatenAt) => change({ ...fields, eatenAt, occurrence: null })} disabled={detailsLocked} />
            <Caption>Entry time zone: {zone}</Caption>
            {fields.metadata?.venue && <><Body>{reviewing ? "Saved public venue" : "Public venue"}: {fields.metadata.venue.label} · {fields.metadata.venue.locality}</Body><VenueAttribution /></>}
            {mode !== "restaurant" && (
              <>
                <Action variant="secondary" selected={metadataOpen} onPress={() => setMetadataOpen(!metadataOpen)}>
                  Dish, restaurant and description
                </Action>
                {metadataOpen && <>
                  {reviewing && <Caption>Showing the working preview’s meal details, not saved changes. Apply to use them with the proposed foods, or dismiss the review.</Caption>}
                  <RestaurantMetadataFields value={displayedMetadata ?? {}} disabled={detailsLocked}
                    onChange={(metadata) => change({ ...fields, metadata })} />
                </>}
              </>
            )}
            {clock.kind === "gap" && <Message error>This local time doesn’t exist in {zone}. Choose another time.</Message>}
            {clock.kind === "ambiguous" && (
              <>
                <Body>This time occurs twice. Choose when you ate.</Body>
                <ActionGroup>
                  {(["first", "last"] as const).map((occurrence) => (
                    <Action key={occurrence} variant="secondary" selected={fields.occurrence === occurrence} disabled={detailsLocked}
                      onPress={() => change({ ...fields, occurrence })}>
                      {`${occurrence === "first" ? "First" : "Second"} occurrence (${utcOffset(clock[occurrence], zone)})`}
                    </Action>
                  ))}
                </ActionGroup>
              </>
            )}
          </LedgerSection>
          {draft && !dirty && (draft.document.items.length
            ? <SavedDraftSummary document={draft.document} />
            : <Caption>No foods in the saved draft yet.</Caption>)}
          {draft && dirty && <Caption>Save the draft to see updated server totals.</Caption>}
        </>
      )} detail={(
        <>
          <View ref={manualIntro} tabIndex={-1} style={styles.editorIntro}>
            <Heading level={2}>{compact ? fields.title.trim() || "Meal items" : "Edit by hand"}</Heading>
            <Caption>{compact ? "Check portions and what’s included." : "These are the items in your draft. Add nutrition or exclude anything that shouldn’t count."}</Caption>
            {!compact && mode === "manual" && <>
              <Caption>Or describe the whole meal in your own words. No photo or calories needed to start. Choose your text model in Chat.</Caption>
              {!narrow && manualActions}
            </>}
          </View>
          {fields.items.map((item, index) => (
            <ItemEditor key={item.key} item={item} index={index} disabled={locked} focus={target !== undefined && item.id === target} compact={compact}
              saved={draft?.document.items.find(({ id }) => id === item.id)}
              onChange={(next) => change({ ...fields, items: fields.items.map((value) => value.key === item.key ? next : value) })}
              onRemove={fields.items.length > 1 ? () => change({ ...fields, items: fields.items.filter((value) => value.key !== item.key) }) : undefined} />
          ))}
          {compact && manualActions}
          {mode !== "manual" && <Action variant="secondary" disabled={locked || fields.items.length >= 100}
            onPress={() => change({ ...fields, items: [...fields.items, newDiaryItem()] })}>Add item</Action>}
        </>
      )} />
      {resumed && renderIntake()}
      <LedgerSection>
        <Heading level={2}>{status}</Heading>
        {draft && draft.document.items.length > 0 && !dirty && !intent && !unavailable && <Message>Draft saved. No meal has been logged by this draft.</Message>}
        {selectedPhoto && <KeepPhotoChoice checked={keepPhoto} disabled={locked}
          onChange={(checked) => setKeptAttachment(checked ? selectedPhoto.previewUrl : undefined)} />}
        {intent?.outcome === "uncertain" && <Message>{intent.target.multipart
          ? "The meal and photo may already be saved. Retry with the same photo to check the original confirmation."
          : "The result couldn’t be confirmed. Retry the same confirmation before making more changes."}</Message>}
        {pending && <Message>Waiting for the server…</Message>}
        {reviewing && !suggesting && <Caption>{`Apply or dismiss the ${reviewing} review before logging.`}</Caption>}
        {intent?.outcome === "photoRejected" ? <Message error>{`${intent.reason} The meal wasn’t logged.`}</Message> :
          failure ? <Message error>{failure instanceof DraftInputError ? failure.message : diaryError(failure)}</Message> : null}
        {unavailable && <Action variant="secondary" href={diaryHref("/")}>Back to Today</Action>}
        {inference.needsReload && !unavailable && <Message error>Reload this draft before saving or applying another change.</Message>}
        {staleDraft && !unavailable && <Action variant="secondary" onPress={() => setDialog("reload")} disabled={locked}>Reload saved draft</Action>}
        {staleMeal && correction && <Action variant="secondary" href={mealHref(correction.mealId, range)}>View current meal</Action>}
        {expiredReview && !pendingReview && !unavailable && !staleDraft && !staleMeal && <>
          <Message error>{expiredReview.message} Request a fresh review or keep the saved version before logging.</Message>
          {expiredReview.wording && inference.hasUnsent && <Caption>Clear your unsent message in Chat to restore the earlier wording.</Caption>}
          <ActionGroup>
            {expiredReview.wording && <Action variant="secondary" disabled={intakeDisabled || inference.hasUnsent} onPress={() => {
              inference.restoreWording();
              setMode("chat");
              setChatLaunch(n => n + 1);
            }}>Restore wording</Action>}
            <Action variant="secondary" disabled={intakeDisabled} onPress={inference.keepSaved}>Keep saved version</Action>
          </ActionGroup>
        </>}
        <ActionGroup>
          <Action onPress={() => submit(true)} disabled={pending || !intent && (guardReview || suggesting || staleDraft || staleMeal || unavailable)}>
            {intent && !pending ? "Retry confirmation" : correction ? "Save correction" : "Log meal"}
          </Action>
          {intent?.outcome === "sending" && <Action variant="secondary" onPress={() => confirmRequest.current?.abort()}>Stop waiting</Action>}
          {photoRejected && <Action variant="secondary" onPress={logWithoutPhoto}>Log without photo</Action>}
          <Action variant="secondary" onPress={() => submit(false)}
            disabled={locked || guardReview || unavailable || staleDraft || staleMeal || (!draft && inference.working === "chat") || (!!draft && !dirty)}>Save unlogged draft</Action>
          <Action variant="secondary" onPress={() => setDialog("discard")} disabled={locked || staleDraft || unavailable}>Discard draft</Action>
        </ActionGroup>
      </LedgerSection>
      <ConfirmationDialog open={dialog !== null}
        title={dialog === "reload" ? "Reload the saved draft?" : "Discard this draft?"}
        description={dialog === "reload" ? "Reloading replaces your unsaved edits with the current saved draft." : "This removes the draft. It doesn’t change any confirmed meal."}
        confirmLabel={dialog === "reload" ? "Reload draft" : "Discard draft"} onCancel={() => setDialog(null)} onConfirm={confirmDialog} />
    </Page>
  );
}

function SavedDraftSummary({ document }: { document: DiaryDocumentV1 }) {
  const included = document.items.filter((row) => row.included);
  const suggested = document.items.some((row) => Object.values(row.origins).some(({ kind }) => kind === "estimated"));
  if (!suggested && included.length && Object.values(document.totals).every((value) => value !== null)) {
    return <NutritionSummary title="Saved draft totals" nutrition={document.totals} testID="draft-totals" />;
  }
  return <DraftNutritionSummary title="Saved draft totals" document={document} testID="draft-totals" />;
}

function ItemEditor({ item, index, disabled, saved, focus, compact, onChange, onRemove }: {
  item: ItemFields; index: number; disabled: boolean; saved?: DiaryItemV1; focus: boolean; compact: boolean;
  onChange: (item: ItemFields) => void; onRemove?: () => void;
}) {
  const estimate = saved && Object.values(saved.origins).some(({ kind }) => kind === "estimated");
  const summary = compact && saved;
  const [expanded, setExpanded] = useState(focus || !estimate && !summary);
  const heading = useRef<ComponentRef<typeof View>>(null);
  useEffect(() => { if (focus) focusInView(heading.current, "start"); }, [focus]);
  const [editedAt, setEditedAt] = useState<DiaryItemV1>();
  const active = item.mode === "manual" ? item.manual : item.catalog;
  const update = (next: ItemFields) => { setEditedAt(saved); onChange(next); };
  const toggleIncluded = () => onChange({ ...item, included: !item.included });
  const changeQuantity = (quantity: string) => {
    if (item.mode === "manual") update({ ...item, manual: { ...item.manual, quantity } });
    else update({ ...item, catalog: { ...item.catalog, quantity } });
  };
  const edited = !!saved && (editedAt === saved || item.included !== saved.included || item.mode === "lookup" &&
    (item.catalog.food?.foodId !== saved.food?.foodId || item.catalog.food?.version !== saved.food?.version ||
      item.catalog.quantity !== String(saved.portion.quantity) || item.catalog.unit !== saved.portion.unit));
  if (estimate && !summary && !expanded) {
    const displayName = edited ? item.mode === "manual" ? item.manual.name.trim() : item.catalog.food?.name : saved.name;
    const quantity = decimalValue(active.quantity);
    const displayPortion = edited ? quantity && active.unit ? formatPortion(quantity, active.unit) : "Portion not set"
      : `${saved.origins.portion.kind === "estimated" ? "Estimated " : ""}${formatPortion(saved.portion.quantity, saved.portion.unit)}`;
    return (
      <LedgerSection testID={`draft-item-${index + 1}`}>
        <MealRow title={displayName || saved.name} detail={`${displayPortion} · ${item.included ? "Included" : "Excluded"}`}
          action={!edited && <DraftRowNutrition row={saved} />} />
        {edited && <Caption>Save the draft to see updated nutrition.</Caption>}
        <ActionGroup>
          <Action variant="secondary" label={`Edit item: ${saved.name}`} disabled={disabled}
            onPress={() => setExpanded(true)}>Edit item</Action>
          <Action variant="secondary" label={`${item.included ? "Exclude" : "Include"} ${saved.name}`} disabled={disabled}
            onPress={toggleIncluded}>{item.included ? "Exclude item" : "Include item"}</Action>
        </ActionGroup>
      </LedgerSection>
    );
  }
  const quantity = (item.mode === "manual" || item.catalog.food) && (active.unit === "unspecified"
    ? <Caption>Amount unknown. You can log it this way, or enter the portion unit and quantity you ate.</Caption>
    : <PortionControl value={active.quantity} unit={portionUnitLabel(active.unit || "portion")} onChange={changeQuantity} disabled={disabled} />);
  const unit = item.mode === "manual" && (
    <Field label="Portion unit" value={item.manual.unit === "unspecified" ? "" : item.manual.unit} maxLength={32} editable={!disabled}
      onChangeText={(unit) => update({ ...item, manual: { ...item.manual, ...(item.manual.unit === "unspecified" && { quantity: "" }), unit } })} />
  );
  const actions = (
    <ActionGroup>
      <Action variant="secondary" onPress={toggleIncluded} disabled={disabled}>
        {item.included ? "Exclude item" : "Include item"}
      </Action>
      {onRemove && <Action variant="secondary" onPress={onRemove} disabled={disabled}>Remove item</Action>}
      {estimate && !summary && <Action variant="secondary" disabled={disabled} onPress={() => setExpanded(false)}>Close item</Action>}
    </ActionGroup>
  );
  const editor = (
    <>
      {summary && <>{quantity}{unit}{actions}</>}
      {summary && estimate && !edited && <DraftRowNutrition row={summary} />}
      {estimate && <Caption>{saved.name} · {hasAiNutrition(saved)
        ? "Saved AI estimate. Enter your own nutrition only to replace it." : "From a suggestion"}</Caption>}
      <ActionGroup>
        <Action variant="secondary" selected={item.mode === "manual"} onPress={() => update({ ...item, mode: "manual" })} disabled={disabled}>Manual</Action>
        <Action variant="secondary" selected={item.mode === "lookup"} onPress={() => update({ ...item, mode: "lookup" })} disabled={disabled}>Food lookup</Action>
      </ActionGroup>
      {item.mode === "manual" ? (
        <>
          <Caption>{active.unit === "unspecified" ? "Leave nutrition blank unless you know it for the food as eaten."
            : "Enter nutrition for one unit. Use 1 portion to enter the full portion’s nutrition."}</Caption>
          <ManualItemEditor value={item.manual} disabled={disabled} onChange={(manual) => update({ ...item, manual: { ...item.manual, ...manual } })} />
          {!summary && unit}
          {active.unit !== "unspecified" && ![item.manual.calories, item.manual.carbs, item.manual.protein, item.manual.fat].some((v) => v.trim()) &&
            <Action variant="secondary" disabled={disabled}
              onPress={() => update({ ...item, manual: { ...item.manual, unit: "unspecified", quantity: "1" } })}>Amount not measured</Action>}
        </>
      ) : <FoodPicker item={item.catalog} disabled={disabled} onChange={(catalog) => update({ ...item, catalog })} />}
      {!summary && <>{quantity}{actions}</>}
      {!item.included && <Caption>This item doesn’t count toward the meal totals.</Caption>}
    </>
  );
  return (
    <LedgerSection testID={`draft-item-${index + 1}`}>
      {summary ? (
        <SavedItemHeader item={item} saved={summary} expanded={expanded} disabled={disabled}
          onToggle={() => setExpanded(!expanded)} edited={edited} />
      ) : (
        <View ref={heading} tabIndex={-1} style={styles.itemHeading}><Heading level={3}>{`Item ${index + 1}`}</Heading></View>
      )}
      {(!summary || expanded) && editor}
    </LedgerSection>
  );
}

function SavedItemHeader({ item, saved, expanded, disabled, edited, onToggle }: {
  item: ItemFields; saved: DiaryItemV1; expanded: boolean; disabled: boolean; edited: boolean; onToggle: () => void;
}) {
  const name = !edited ? saved.name :
    item.mode === "manual" ? item.manual.name.trim() || "Unnamed food" : item.catalog.food?.name || "Choose a food";
  const portion = item.mode === "manual" ? item.manual : item.catalog;
  const quantity = portionQuantity(portion.quantity);
  const unit = portion.unit.trim();
  const estimated = saved.origins.portion.kind === "estimated" && unit !== "unspecified" &&
    quantity === saved.portion.quantity && unit === saved.portion.unit;
  const amount = quantity && unit ? formatPortion(quantity, unit) : "Check portion";
  return (
    <View style={styles.savedRow}>
      <View style={styles.savedFood}>
        <Heading level={3}>{name}</Heading>
        <Caption>{`${estimated ? "Estimated " : ""}${amount} · ${item.included ? "Included" : "Excluded"}`}</Caption>
        {!expanded && !edited && hasAiNutrition(saved) && <Caption>{nutritionSource(saved)}</Caption>}
      </View>
      <Action variant="secondary" expanded={expanded} label={`${expanded ? "Close" : "Edit"} item: ${name}`}
        disabled={disabled} onPress={onToggle}>{expanded ? "Close" : "Edit"}</Action>
    </View>
  );
}

function FoodPicker({ item, disabled, onChange }: { item: ItemFields["catalog"]; disabled: boolean; onChange: (item: ItemFields["catalog"]) => void }) {
  const lookup = useFoodReferenceSearch(true);
  const select = (food: FoodV1) => {
    if (item.food?.foodId === food.foodId && item.food.version === food.version) return;
    onChange({ food, quantity: food.servings.some(({ unit }) => unit === "label_serving") ? "" : "1", unit: food.servings[0]?.unit ?? "" });
  };
  return (
    <View style={styles.lookup}>
      <FoodReferenceMethod lookup={lookup} disabled={disabled} />
      <Field label="Catalog food name" value={lookup.query} onChangeText={lookup.edit} maxLength={120} editable={!disabled}
        hint="Search local prepared foods, ingredients and packaged labels by name or brand." enterKeyHint="search"
        onSubmitEditing={() => { if (!disabled) lookup.search(); }} />
      <Action variant="secondary" onPress={() => void lookup.search()} disabled={disabled || !!lookup.stage}>Search foods</Action>
      <FoodReferenceOptions lookup={lookup} selected={item.food} disabled={disabled} onSelect={select} />
      {item.food && (
        <>
          <Body>{item.food.name} · {item.food.preparation}</Body>
          <ReferenceSource food={item.food} />
          <Caption>Serving unit</Caption>
          <ActionGroup>
            {item.food.servings.map(({ unit, label }) => (
              <Action key={unit} variant="secondary" selected={item.unit === unit} disabled={disabled}
                onPress={() => onChange({ ...item, unit })}>{label}</Action>
            ))}
          </ActionGroup>
        </>
      )}
    </View>
  );
}

function utcOffset(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
    .formatToParts(date).find(({ type }) => type === "timeZoneName")?.value ?? "";
}

const styles = StyleSheet.create({
  lookup: { gap: space.m },
  editorIntro: { gap: space.xs },
  itemHeading: { minWidth: 0, ...(Platform.OS === "web" && { scrollMarginTop: space.xl }) },
  savedRow: { flexDirection: "row", gap: space.m, alignItems: "center" },
  savedFood: { flex: 1, minWidth: 0, gap: space.xs },
  wideModes: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xl },
  wideStarts: { width: 384 },
  tools: { flexDirection: "row", justifyContent: "space-between", gap: space.xs },
  wideTools: { gap: space.l },
  menuTool: { flexShrink: 1 },
});
