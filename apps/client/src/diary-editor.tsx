import { useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { ConfirmationDialog } from "./confirmation-dialog";
import { resolveDiaryTime } from "./date-time";
import { NutritionSummary } from "./diary";
import { diaryError, foodPath, queryPath, useDiaryAction, useDiaryRead } from "./diary-requests";
import { diaryHref, mealHref, type HistoryRange } from "./diary-routes";
import { blankDiaryDraft, diaryDocumentInput, DraftInputError, editDiaryDraft, newDiaryItem, type DraftFields, type ItemFields } from "./draft-editor-state";
import { Field, PortionControl } from "./fields";
import type {
  CreateDiaryDraftResponse, DiaryDraftRevisionV1, DiaryDraftUpdateV1, DiaryDraftV1, FoodV1,
  GetDiaryDraftResponse, MealConfirmationV1, SearchFoodsResponse, UpdateDiaryDraftResponse,
} from "./generated/types.gen";
import { EatenAtEditor, ManualItemEditor } from "./meal-editor";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Card, Heading, Message, NotebookGrid, Page } from "./ui";
import { ApiError } from "./web-api";

type ConfirmIntent = { draftId: string; revision: number; key: string };

export function DiaryEditor({ startingDraft, timeZone, range }: { startingDraft?: DiaryDraftV1; timeZone: string; range: HistoryRange }) {
  const router = useRouter();
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const [draft, setDraft] = useState(startingDraft);
  const [fields, setFields] = useState(() => startingDraft ? editDiaryDraft(startingDraft.document) : blankDiaryDraft(timeZone));
  const [dirty, setDirty] = useState(false);
  const [intent, setIntent] = useState<ConfirmIntent>();
  const [dialog, setDialog] = useState<"discard" | "reload" | null>(null);
  const zone = draft?.document.entryTimeZone ?? timeZone;
  const correction = draft?.correction;
  const staleDraft = failure instanceof ApiError && failure.code === "draft_revision_conflict";
  const staleMeal = failure instanceof ApiError && failure.code === "meal_version_conflict";
  const locked = pending || !!intent;
  const clock = resolveDiaryTime(fields.eatenAt, zone);
  const status = intent ? "Confirmation pending" : "Draft — not logged";

  const change = (next: DraftFields) => {
    setFields(next);
    setDirty(true);
  };
  const accept = (updated: DiaryDraftV1) => {
    setDraft(updated);
    setFields(editDiaryDraft(updated.document));
    setDirty(false);
  };
  const save = async (confirming: boolean) => {
    const body = diaryDocumentInput(fields, zone, confirming);
    if (draft && !dirty) return draft;
    let updated: DiaryDraftV1;
    if (draft) {
      const update: DiaryDraftUpdateV1 = { expectedRevision: draft.revision, document: body };
      updated = await privateRequest<UpdateDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`, { method: "PATCH", body: update });
    } else {
      updated = await privateRequest<CreateDiaryDraftResponse>("/api/v1/drafts", { method: "POST", body });
    }
    accept(updated);
    return updated;
  };
  const confirm = async (target: ConfirmIntent) => {
    const body: DiaryDraftRevisionV1 = { expectedRevision: target.revision };
    setIntent(target);
    try {
      const receipt = await privateRequest<MealConfirmationV1>(`/api/v1/drafts/${target.draftId}/confirm`, {
        method: "POST", body, idempotencyKey: target.key,
      });
      router.replace(mealHref(receipt.mealId, range));
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) setIntent(undefined);
      throw error;
    }
  };
  const submit = (confirming: boolean) => void run(async () => {
    if (intent) {
      if (confirming) await confirm(intent);
      return;
    }
    const saved = await save(confirming);
    if (confirming) {
      if (!saved.document.items.filter((item) => item.included)
        .every((item) => Object.values(item.nutrition).every((value) => value !== null))) {
        throw new DraftInputError("An included item still has unknown nutrition. Fill it in before logging.");
      }
      await confirm({ draftId: saved.draftId, revision: saved.revision, key: crypto.randomUUID() });
    } else if (!startingDraft) {
      router.replace(diaryHref("/add-meal", { ...range, draft: saved.draftId }));
    }
  });
  const confirmDialog = () => {
    setDialog(null);
    void run(async () => {
      if (dialog === "reload" && draft) {
        accept(await privateRequest<GetDiaryDraftResponse>(`/api/v1/drafts/${draft.draftId}`));
      } else if (draft) {
        await privateRequest<void>(queryPath(`/api/v1/drafts/${draft.draftId}`, { expectedRevision: draft.revision }), { method: "DELETE" });
        router.replace(correction ? mealHref(correction.mealId, range) : diaryHref("/history", range));
      } else {
        setFields(blankDiaryDraft(zone));
        setDirty(false);
      }
    });
  };

  return (
    <Page title={correction ? "Edit meal" : "Add Meal"} eyebrow={status}
      description={intent ? "Waiting for acknowledgement from the diary." :
        correction ? "The confirmed meal won’t change until you save the correction." : "Only Log meal adds this draft to your diary."}>
      <NotebookGrid summary={(
        <>
          <Card>
            <Heading level={2}>Meal details</Heading>
            <Field label="Meal name" value={fields.title} onChangeText={(title) => change({ ...fields, title })} maxLength={120} editable={!locked} />
            <EatenAtEditor value={fields.eatenAt} onChange={(eatenAt) => change({ ...fields, eatenAt, occurrence: null })} disabled={locked} />
            <Caption>Entry time zone: {zone}</Caption>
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
          </Card>
          {draft && !dirty && <NutritionSummary title="Saved draft totals" nutrition={draft.document.totals} testID="draft-totals" />}
          {draft && dirty && <Caption>Save the draft to see updated server totals.</Caption>}
        </>
      )} detail={(
        <>
          {fields.items.map((item, index) => (
            <ItemEditor key={item.key} item={item} index={index} disabled={locked}
              onChange={(next) => change({ ...fields, items: fields.items.map((value) => value.key === item.key ? next : value) })}
              onRemove={fields.items.length > 1 ? () => change({ ...fields, items: fields.items.filter((value) => value.key !== item.key) }) : undefined} />
          ))}
          <Action variant="secondary" disabled={locked || fields.items.length >= 100}
            onPress={() => change({ ...fields, items: [...fields.items, newDiaryItem()] })}>Add item</Action>
          <Card>
            <Heading level={2}>{status}</Heading>
            {draft && !dirty && !intent && <Message>Draft saved. No meal has been logged by this draft.</Message>}
            {intent && !pending && <Message>The result couldn’t be confirmed. Retry the same confirmation before making more changes.</Message>}
            {pending && <Message>Waiting for the server…</Message>}
            {failure ? <Message error>{failure instanceof DraftInputError ? failure.message : diaryError(failure)}</Message> : null}
            {staleDraft && <Action variant="secondary" onPress={() => setDialog("reload")} disabled={locked}>Reload saved draft</Action>}
            {staleMeal && correction && <Action variant="secondary" href={mealHref(correction.mealId, range)}>View current meal</Action>}
            <ActionGroup>
              <Action onPress={() => submit(true)} disabled={pending || staleDraft || staleMeal}>
                {intent && !pending ? "Retry confirmation" : correction ? "Save correction" : "Log meal"}
              </Action>
              <Action variant="secondary" onPress={() => submit(false)}
                disabled={locked || staleDraft || staleMeal || (!!draft && !dirty)}>Save unlogged draft</Action>
              <Action variant="secondary" onPress={() => setDialog("discard")} disabled={locked || staleDraft}>Discard draft</Action>
            </ActionGroup>
          </Card>
        </>
      )} />
      <ConfirmationDialog open={dialog !== null}
        title={dialog === "reload" ? "Reload the saved draft?" : "Discard this draft?"}
        description={dialog === "reload" ? "Reloading replaces your unsaved edits with the current saved draft." : "This removes the draft. It doesn’t change any confirmed meal."}
        confirmLabel={dialog === "reload" ? "Reload draft" : "Discard draft"} onCancel={() => setDialog(null)} onConfirm={confirmDialog} />
    </Page>
  );
}

function ItemEditor({ item, index, disabled, onChange, onRemove }: {
  item: ItemFields; index: number; disabled: boolean; onChange: (item: ItemFields) => void; onRemove?: () => void;
}) {
  const active = item.mode === "manual" ? item.manual : item.catalog;
  const changeQuantity = (quantity: string) => {
    if (item.mode === "manual") onChange({ ...item, manual: { ...item.manual, quantity } });
    else onChange({ ...item, catalog: { ...item.catalog, quantity } });
  };
  return (
    <Card>
      <Heading level={2}>{`Item ${index + 1}`}</Heading>
      <ActionGroup>
        <Action variant="secondary" selected={item.mode === "manual"} onPress={() => onChange({ ...item, mode: "manual" })} disabled={disabled}>Manual</Action>
        <Action variant="secondary" selected={item.mode === "lookup"} onPress={() => onChange({ ...item, mode: "lookup" })} disabled={disabled}>Food lookup</Action>
      </ActionGroup>
      {item.mode === "manual" ? (
        <>
          <Caption>Enter nutrition for one unit. Use 1 portion to enter the full portion’s nutrition.</Caption>
          <ManualItemEditor value={item.manual} disabled={disabled} onChange={(manual) => onChange({ ...item, manual: { ...item.manual, ...manual } })} />
          <Field label="Portion unit" value={item.manual.unit} maxLength={32} editable={!disabled}
            onChangeText={(unit) => onChange({ ...item, manual: { ...item.manual, unit } })} />
        </>
      ) : <FoodPicker item={item.catalog} disabled={disabled} onChange={(catalog) => onChange({ ...item, catalog })} />}
      {(item.mode === "manual" || item.catalog.food) && (
        <PortionControl value={active.quantity} unit={active.unit || "portion"} onChange={changeQuantity} disabled={disabled} />
      )}
      <ActionGroup>
        <Action variant="secondary" onPress={() => onChange({ ...item, included: !item.included })} disabled={disabled}>
          {item.included ? "Exclude item" : "Include item"}
        </Action>
        {onRemove && <Action variant="secondary" onPress={onRemove} disabled={disabled}>Remove item</Action>}
      </ActionGroup>
      {!item.included && <Caption>This item doesn’t count toward the meal totals.</Caption>}
    </Card>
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
          <Caption>{item.food.source.publisher} · {item.food.source.dataset}</Caption>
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

const styles = StyleSheet.create({ lookup: { gap: space.m } });
