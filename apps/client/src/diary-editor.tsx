import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { StyleSheet, View, type TextInput } from "react-native";
import { BarcodeIntake, supportsBarcode } from "./barcode-intake";
import { ConfirmationDialog } from "./confirmation-dialog";
import { resolveDiaryTime } from "./date-time";
import { MealRow, NutritionSummary } from "./diary";
import { diaryError, foodPath, queryPath, useDiaryAction, useDiaryRead } from "./diary-requests";
import { diaryHref, mealHref, type HistoryRange } from "./diary-routes";
import { DraftAssistant } from "./draft-assistant";
import { blankDiaryDraft, diaryDocumentInput, DraftInputError, editDiaryDraft, hasOnlyBlankItems, isUntouchedItem, newDiaryItem, type DraftFields, type ItemFields } from "./draft-editor-state";
import { answersForDraft, useDraftInference } from "./draft-inference";
import { DraftNutritionSummary, DraftRowNutrition } from "./draft-nutrition";
import { decimalValue, Field, PortionControl } from "./fields";
import type {
  CreateDiaryDraftResponse, DiaryDocumentV1, DiaryDraftRevisionV1, DiaryDraftUpdateV1, DiaryDraftV1, DiaryItemV1, FoodV1,
  GetDiaryDraftResponse, MealConfirmationV1, MealMetadataV1, SearchFoodsResponse, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import { EatenAtEditor, ManualItemEditor } from "./meal-editor";
import { rejectedPhotoUpload } from "./meal-photo-requests";
import { MenuIntake } from "./menu-intake";
import { formatPortion, hasAiNutrition, portionUnitLabel } from "./nutrition";
import { KeepPhotoChoice, supportsPhoto } from "./photo-picker";
import { RecipeIntake } from "./recipe-intake";
import { RestaurantIntake, RestaurantMetadataFields } from "./restaurant-intake";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, LedgerSection, Message, NotebookGrid, Page } from "./ui";
import { ApiError } from "./web-api";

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

const modes = [
  { value: "photo", text: "Meal photo" },
  { value: "menu", text: "Menu photo or text" },
  { value: "barcode", text: "Barcode" },
  { value: "recipe", text: "Recipe" },
  { value: "restaurant", text: "Restaurant" },
  { value: "manual", text: "Manual entry" },
  { value: "chat", text: "Chat", label: "Chat about this meal" },
] as const;
type IntakeMode = (typeof modes)[number]["value"];

export function DiaryEditor({ startingDraft, timeZone, range, manualFirst = false }: {
  startingDraft?: DiaryDraftV1; timeZone: string; range: HistoryRange; manualFirst?: boolean;
}) {
  const router = useRouter();
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const inference = useDraftInference();
  const mealName = useRef<ComponentRef<typeof TextInput>>(null);
  const manualIntro = useRef<ComponentRef<typeof View>>(null);
  const writeScope = useRef(new AbortController());
  const confirmRequest = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState(startingDraft);
  const [fields, setFields] = useState(() => startingDraft ? editDiaryDraft(startingDraft.document) : blankDiaryDraft(timeZone));
  const [dirty, setDirty] = useState(false);
  const [intent, setIntent] = useState<ConfirmIntent>();
  const [keptAttachment, setKeptAttachment] = useState<string>();
  const [dialog, setDialog] = useState<"discard" | "reload" | null>(null);
  const [assistantVersion, resetAssistant] = useState(0);
  const [mode, setMode] = useState<IntakeMode>(manualFirst || startingDraft?.correction || !supportsPhoto ? "manual" : "photo");
  const [intakeNotice, setIntakeNotice] = useState<{ error: boolean; message: string }>();
  const [metadataOpen, setMetadataOpen] = useState(Boolean(startingDraft?.document.metadata));
  useEffect(() => {
    if (mode === "manual" && intakeNotice && !intakeNotice.error) focusInView(manualIntro.current);
  }, [mode, intakeNotice]);
  const { resetWorkspace } = inference;
  const clearWorkspace = useCallback(() => {
    resetWorkspace();
    resetAssistant((value) => value + 1);
    setKeptAttachment(undefined);
    setIntakeNotice(undefined);
  }, [resetWorkspace]);
  useEffect(() => {
    const stopWrites = () => {
      writeScope.current.abort();
      writeScope.current = new AbortController();
    };
    const leavePage = () => { stopWrites(); clearWorkspace(); };
    if (typeof document !== "undefined") window.addEventListener("pagehide", leavePage);
    return () => {
      if (typeof document !== "undefined") window.removeEventListener("pagehide", leavePage);
      stopWrites();
    };
  }, [clearWorkspace]);
  const zone = draft?.document.entryTimeZone ?? timeZone;
  const correction = draft?.correction;
  const staleDraft = inference.needsReload || failure instanceof ApiError && failure.code === "draft_revision_conflict";
  const staleMeal = failure instanceof ApiError && failure.code === "meal_version_conflict";
  const locked = pending || !!intent || inference.working === "apply";
  const answers = answersForDraft(inference, !dirty && !staleDraft && !staleMeal ? draft : undefined);
  const reviewing = answers.chat ? "chat" : answers.photo ? "photo" : undefined;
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
  const chooseMode = (next: IntakeMode) => {
    setIntakeNotice(undefined);
    setMode(next);
    if (next === "manual") focusInView(mealName.current);
  };
  const useIntake = (items: ItemFields[], title?: string, metadata?: MealMetadataV1) => {
    if (intakeDisabled || staleDraft || staleMeal || !items.length) return false;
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
        dishName: fields.metadata?.dishName?.trim() ? fields.metadata.dishName : metadata.dishName,
        restaurantName: fields.metadata?.restaurantName?.trim() ? fields.metadata.restaurantName : metadata.restaurantName,
        description: fields.metadata?.description?.trim() ? fields.metadata.description : metadata.description,
      } : fields.metadata,
    });
    if (metadata) setMetadataOpen(true);
    setMode("manual");
    setIntakeNotice({ error: false, message: `Added ${items.length === 1 ? "one item" : `${items.length} items`} to the draft. Nothing has been saved or logged.` });
    return true;
  };
  const preparePhotoDraft = draft ? !dirty : hasOnlyBlankItems(fields);
  const startPhoto = async (signal: AbortSignal) => {
    if (draft) return draft;
    const body = diaryDocumentInput({ ...fields, title: fields.title.trim() || "Meal from photo", items: [] }, zone, false);
    const saved = await privateRequest<CreateDiaryDraftResponse>("/api/v1/drafts", { method: "POST", body, signal });
    signal.throwIfAborted();
    accept(saved);
    return saved;
  };
  const accept = (updated: DiaryDraftV1) => {
    setDraft(updated);
    setFields(editDiaryDraft(updated.document));
    setDirty(false);
  };
  const save = async (confirming: boolean, signal: AbortSignal) => {
    if (draft && !dirty) return draft;
    const body = diaryDocumentInput(fields, zone, confirming);
    let updated: DiaryDraftV1;
    if (draft) {
      const update: DiaryDraftUpdateV1 = { expectedRevision: draft.revision, document: body };
      updated = await privateRequest<UpdateDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, { method: "PATCH", body: update, signal });
    } else {
      updated = await privateRequest<CreateDiaryDraftResponse>("/api/v1/drafts", { method: "POST", body, signal });
    }
    accept(updated);
    return updated;
  };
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
    if (inference.working === "apply" || confirming && (reviewing || suggesting)) return;
    const chosen = keepPhoto ? selectedPhoto : null;
    inference.invalidateDraft();
    const signal = writeScope.current.signal;
    const saved = await save(confirming, signal);
    signal.throwIfAborted();
    if (confirming) {
      const included = saved.document.items.filter((item) => item.included);
      if (!included.length) throw new DraftInputError("Include at least one item to log the meal.");
      if (!included.every((item) => Object.values(item.nutrition).every((value) => value !== null))) {
        throw new DraftInputError("An included item still has unknown nutrition. Fill it in before logging.");
      }
      await confirm({
        draftId: saved.draftId, revision: saved.revision, key: crypto.randomUUID(),
        multipart: chosen?.upload(saved.revision).multipart,
      });
    } else if (!draft && !inference.photo) {
      // Changing routes remounts the editor; don't do that for an active photo workspace or an existing draft.
      router.replace(diaryHref("/add-meal", { ...range, draft: saved.draftId }));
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
    else clearWorkspace();
    void run(async () => {
      if (dialog === "reload" && draft) {
        accept(await privateRequest<GetDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`));
        inference.refreshDraft();
      } else if (draft) {
        await privateRequest<void>(queryPath(`/api/v1/drafts/${draft.draftId}`, { expectedRevision: draft.revision }), { method: "DELETE" });
        router.replace(correction ? mealHref(correction.mealId, range) : diaryHref("/history", range));
      } else {
        setFields(blankDiaryDraft(zone));
        setDirty(false);
        setMetadataOpen(false);
        inference.refreshDraft();
      }
    });
  };

  return (
    <Page title={correction ? "Edit meal" : "Add Meal"} eyebrow={status}
      description={intent && !photoRejected ? "Waiting for acknowledgement from the diary." :
        correction ? "The confirmed meal won’t change until you save the correction." : "Only Log meal adds this draft to your diary."}>
      <View style={styles.lookup}>
        <View role="group" accessibilityLabel="Add items to this draft">
          <ActionGroup>
            {modes.filter(({ value }) => !(value === "photo" && !supportsPhoto || value === "barcode" && !supportsBarcode)).map((option) => (
              <Action key={option.value} variant="secondary" selected={mode === option.value} disabled={intakeDisabled}
                label={"label" in option ? option.label : undefined} onPress={() => chooseMode(option.value)}>{option.text}</Action>
            ))}
          </ActionGroup>
        </View>
        {intakeNotice && <Message error={intakeNotice.error}>{intakeNotice.message}</Message>}
        {mode !== "photo" && mode !== "chat" && mode !== "manual" && (
          <LedgerSection key={`intake-${assistantVersion}`}>
            {mode === "menu" && <MenuIntake disabled={intakeDisabled || staleDraft || staleMeal} onUse={useIntake} />}
            {mode === "barcode" && <BarcodeIntake inline disabled={intakeDisabled || staleDraft || staleMeal} onUse={useIntake} />}
            {mode === "recipe" && <RecipeIntake inline disabled={intakeDisabled || staleDraft || staleMeal} onUse={useIntake} />}
            {mode === "restaurant" && <RestaurantIntake disabled={intakeDisabled || staleDraft || staleMeal} onUse={useIntake} />}
          </LedgerSection>
        )}
        <DraftAssistant key={assistantVersion} inference={inference} draft={draft} range={range} answers={answers} reviewing={reviewing}
          dirty={dirty} locked={locked || dialog !== null}
          blocked={staleDraft ? "draft" : staleMeal ? "meal" : undefined}
          preparePhotoDraft={preparePhotoDraft ? startPhoto : undefined} onApplied={accept}
          tool={mode === "photo" || mode === "chat" ? mode : null} onToolChange={setMode} onManual={() => chooseMode("manual")} />
      </View>
      <NotebookGrid summary={(
        <>
          <LedgerSection>
            <Heading level={2}>Meal details</Heading>
            <Field label="Meal name" inputRef={mealName} value={fields.title} onChangeText={(title) => change({ ...fields, title })} maxLength={120} editable={!locked} />
            <EatenAtEditor value={fields.eatenAt} onChange={(eatenAt) => change({ ...fields, eatenAt, occurrence: null })} disabled={locked} />
            <Caption>Entry time zone: {zone}</Caption>
            {mode !== "restaurant" && (
              <>
                <Action variant="secondary" selected={metadataOpen} onPress={() => setMetadataOpen(!metadataOpen)}>
                  Dish, restaurant and description
                </Action>
                {metadataOpen && <RestaurantMetadataFields value={fields.metadata ?? {}} disabled={locked}
                  onChange={(metadata) => change({ ...fields, metadata })} />}
              </>
            )}
            {clock.kind === "gap" && <Message error>This local time doesn’t exist in {zone}. Choose another time.</Message>}
            {clock.kind === "ambiguous" && (
              <>
                <Body>This time occurs twice. Choose when you ate.</Body>
                <ActionGroup>
                  {(["first", "last"] as const).map((occurrence) => (
                    <Action key={occurrence} variant="secondary" selected={fields.occurrence === occurrence} disabled={locked}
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
            <Heading level={2}>Edit by hand</Heading>
            <Caption>These are the items in your draft. Add nutrition or exclude anything that shouldn’t count.</Caption>
          </View>
          {fields.items.map((item, index) => (
            <ItemEditor key={item.key} item={item} index={index} disabled={locked}
              saved={draft?.document.items.find(({ id }) => id === item.id)}
              onChange={(next) => change({ ...fields, items: fields.items.map((value) => value.key === item.key ? next : value) })}
              onRemove={fields.items.length > 1 ? () => change({ ...fields, items: fields.items.filter((value) => value.key !== item.key) }) : undefined} />
          ))}
          <Action variant="secondary" disabled={locked || fields.items.length >= 100}
            onPress={() => change({ ...fields, items: [...fields.items, newDiaryItem()] })}>Add item</Action>
        </>
      )} />
      <LedgerSection>
        <Heading level={2}>{status}</Heading>
        {draft && !dirty && !intent && <Message>Draft saved. No meal has been logged by this draft.</Message>}
        {selectedPhoto && <KeepPhotoChoice checked={keepPhoto} disabled={locked}
          onChange={(checked) => setKeptAttachment(checked ? selectedPhoto.previewUrl : undefined)} />}
        {intent?.outcome === "uncertain" && <Message>{intent.target.multipart
          ? "The meal and photo may already be saved. Retry with the same photo to check the original confirmation."
          : "The result couldn’t be confirmed. Retry the same confirmation before making more changes."}</Message>}
        {pending && <Message>Waiting for the server…</Message>}
        {reviewing && !suggesting && <Caption>{`Apply or dismiss the ${reviewing} review before logging.`}</Caption>}
        {intent?.outcome === "photoRejected" ? <Message error>{`${intent.reason} The meal wasn’t logged.`}</Message> :
          failure ? <Message error>{failure instanceof DraftInputError ? failure.message : diaryError(failure)}</Message> : null}
        {inference.needsReload && <Message error>Reload this draft before saving or applying another change.</Message>}
        {staleDraft && <Action variant="secondary" onPress={() => setDialog("reload")} disabled={locked}>Reload saved draft</Action>}
        {staleMeal && correction && <Action variant="secondary" href={mealHref(correction.mealId, range)}>View current meal</Action>}
        <ActionGroup>
          <Action onPress={() => submit(true)} disabled={pending || !intent && (!!reviewing || suggesting || staleDraft || staleMeal)}>
            {intent && !pending ? "Retry confirmation" : correction ? "Save correction" : "Log meal"}
          </Action>
          {intent?.outcome === "sending" && <Action variant="secondary" onPress={() => confirmRequest.current?.abort()}>Stop waiting</Action>}
          {photoRejected && <Action variant="secondary" onPress={logWithoutPhoto}>Log without photo</Action>}
          <Action variant="secondary" onPress={() => submit(false)}
            disabled={locked || staleDraft || staleMeal || (!!draft && !dirty)}>Save unlogged draft</Action>
          <Action variant="secondary" onPress={() => setDialog("discard")} disabled={locked || staleDraft}>Discard draft</Action>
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
  const complete = included.filter((row) => Object.values(row.nutrition).every((value) => value !== null)).length;
  const suggested = document.items.some((row) => Object.values(row.origins).some(({ kind }) => kind === "estimated"));
  // Keep the manual editor's known individual fields visible while someone fills in a single incomplete food.
  if (!suggested && included.length && (complete === included.length ||
    !complete && Object.values(document.totals).some((value) => value !== null))) {
    return <NutritionSummary title="Saved draft totals" nutrition={document.totals} testID="draft-totals" />;
  }
  return <DraftNutritionSummary title="Saved draft totals" document={document} testID="draft-totals" />;
}

function ItemEditor({ item, index, disabled, saved, onChange, onRemove }: {
  item: ItemFields; index: number; disabled: boolean; saved?: DiaryItemV1;
  onChange: (item: ItemFields) => void; onRemove?: () => void;
}) {
  const estimate = saved && Object.values(saved.origins).some(({ kind }) => kind === "estimated");
  const [expanded, setExpanded] = useState(!estimate);
  const [editedAt, setEditedAt] = useState<DiaryItemV1>();
  const active = item.mode === "manual" ? item.manual : item.catalog;
  const update = (next: ItemFields) => { setEditedAt(saved); onChange(next); };
  const toggleIncluded = () => onChange({ ...item, included: !item.included });
  const changeQuantity = (quantity: string) => {
    if (item.mode === "manual") update({ ...item, manual: { ...item.manual, quantity } });
    else update({ ...item, catalog: { ...item.catalog, quantity } });
  };
  if (estimate && !expanded) {
    const edited = editedAt === saved || item.included !== saved.included;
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
  return (
    <LedgerSection testID={`draft-item-${index + 1}`}>
      <Heading level={3}>{`Item ${index + 1}`}</Heading>
      {estimate && <Caption>{saved.name} · {hasAiNutrition(saved)
        ? "Saved AI estimate. Enter your own nutrition only to replace it." : "From a suggestion"}</Caption>}
      <ActionGroup>
        <Action variant="secondary" selected={item.mode === "manual"} onPress={() => update({ ...item, mode: "manual" })} disabled={disabled}>Manual</Action>
        <Action variant="secondary" selected={item.mode === "lookup"} onPress={() => update({ ...item, mode: "lookup" })} disabled={disabled}>Food lookup</Action>
      </ActionGroup>
      {item.mode === "manual" ? (
        <>
          <Caption>Enter nutrition for one unit. Use 1 portion to enter the full portion’s nutrition.</Caption>
          <ManualItemEditor value={item.manual} disabled={disabled} onChange={(manual) => update({ ...item, manual: { ...item.manual, ...manual } })} />
          <Field label="Portion unit" value={item.manual.unit} maxLength={32} editable={!disabled}
            onChangeText={(unit) => update({ ...item, manual: { ...item.manual, unit } })} />
        </>
      ) : <FoodPicker item={item.catalog} disabled={disabled} onChange={(catalog) => update({ ...item, catalog })} />}
      {(item.mode === "manual" || item.catalog.food) && (
        <PortionControl value={active.quantity} unit={portionUnitLabel(active.unit || "portion")} onChange={changeQuantity} disabled={disabled} />
      )}
      <ActionGroup>
        <Action variant="secondary" onPress={toggleIncluded} disabled={disabled}>
          {item.included ? "Exclude item" : "Include item"}
        </Action>
        {onRemove && <Action variant="secondary" onPress={onRemove} disabled={disabled}>Remove item</Action>}
        {estimate && <Action variant="secondary" disabled={disabled} onPress={() => setExpanded(false)}>Close item</Action>}
      </ActionGroup>
      {!item.included && <Caption>This item doesn’t count toward the meal totals.</Caption>}
    </LedgerSection>
  );
}

function FoodPicker({ item, disabled, onChange }: { item: ItemFields["catalog"]; disabled: boolean; onChange: (item: ItemFields["catalog"]) => void }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<string>();
  const read = useDiaryRead<SearchFoodsResponse>(filter === undefined ? null : foodPath({ query: filter }));
  const select = (food: FoodV1) => {
    if (item.food?.foodId === food.foodId && item.food.version === food.version) return;
    onChange({ food, quantity: "1", unit: food.servings[0]?.unit ?? "" });
  };
  return (
    <View style={styles.lookup}>
      <Field label="Catalog food name" value={query} onChangeText={setQuery} maxLength={120} editable={!disabled} />
      <Action variant="secondary" onPress={() => filter === query.trim() ? read.reload() : setFilter(query.trim())}
        disabled={disabled || read.loading}>Search foods</Action>
      {read.loading && <Message>Searching the food catalog…</Message>}
      {read.error ? <Message error>{diaryError(read.error)}</Message> : null}
      {read.value && (!read.value.foods.length ? <Message>No catalog foods match.</Message> : (
        <ActionGroup>
          {read.value.foods.map((food) => (
            <Action key={`${food.foodId}-${food.version}`} variant="secondary" onPress={() => select(food)} disabled={disabled}
              selected={food.foodId === item.food?.foodId && food.version === item.food.version}>{food.name}</Action>
          ))}
        </ActionGroup>
      ))}
      {item.food && (
        <>
          <Body>{item.food.name} · {item.food.preparation}</Body>
          <Caption>{item.food.source.publisher} · {item.food.source.dataset} · Version {item.food.version}</Caption>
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

const styles = StyleSheet.create({ lookup: { gap: space.m }, editorIntro: { gap: space.xs } });
