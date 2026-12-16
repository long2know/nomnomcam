import { useLocalSearchParams, useRouter } from "expo-router";
import { useLayoutEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { createThemedStyles } from "../src/appearance";
import { ConfirmationDialog } from "../src/confirmation-dialog";
import { localDateAndTime } from "../src/date-time";
import { MealRow } from "../src/diary";
import { DiaryEditor } from "../src/diary-editor";
import { useDiaryRead } from "../src/diary-requests";
import { diaryHref, historyRange, isDiaryDate, isResourceId, mealEntryIntent, mealPhotoSignInHref, type HistoryRange, type MealEntryIntent } from "../src/diary-routes";
import { Field, PortionControl } from "../src/fields";
import type { GetDiaryDraftResponse } from "../src/generated/types.gen";
import { EatenAtEditor, ManualItemEditor, type ManualItemFields } from "../src/meal-editor";
import { fixture } from "../src/meal-sample";
import { formatPortion } from "../src/nutrition";
import { DiaryReadNotice, PrivateDiary } from "../src/private-diary";
import { useSession } from "../src/session";
import { space } from "../src/tokens";
import { Action, ActionGroup, Callout, Caption, Card, Heading, Kicker, Message, NotebookGrid, Page, accountHref } from "../src/ui";

type PreviewDraft = {
  eatenAt: ReturnType<typeof localDateAndTime>;
  mode: "manual" | "lookup";
  manual: ManualItemFields;
  query: string;
  foodId: string | null;
  quantity: string;
};

function blankDraft(): PreviewDraft {
  return {
    eatenAt: localDateAndTime(),
    mode: "manual",
    manual: { name: "", calories: "", carbs: "", protein: "", fat: "" },
    query: "",
    foodId: null,
    quantity: "",
  };
}

export default function AddMeal() {
  const params = useLocalSearchParams<HistoryRange & { diary?: string; draft?: string; entry?: string; date?: string; item?: string }>();
  const { session } = useSession();
  const entry = mealEntryIntent(params.entry);
  if (params.diary === "1" && (params.draft !== undefined || session.kind !== "guest")) {
    return (
      <PrivateDiary title="Add Meal">
        {(timeZone) => <PrivateEditor timeZone={timeZone} draftId={params.draft} entry={entry} range={historyRange(params)}
          date={isDiaryDate(params.date) ? params.date : undefined} item={params.item} />}
      </PrivateDiary>
    );
  }
  return <GuestAddMeal entry={entry} />;
}

function PrivateEditor({ timeZone, draftId, entry, range, date, item }: {
  timeZone: string; draftId?: string; entry?: MealEntryIntent; range: HistoryRange; date?: string; item?: string;
}) {
  const router = useRouter();
  // Only the editor that just saved this draft can adopt the new URL without a read or remount.
  const [local, setLocal] = useState<{ id?: string; key: number }>({ key: 0 });
  const inPlace = draftId === local.id;
  const read = useDiaryRead<GetDiaryDraftResponse>(!inPlace && isResourceId(draftId) ? `/api/v1/drafts/${draftId}` : null);
  useLayoutEffect(() => {
    setLocal(previous => previous.id && draftId !== previous.id ? { key: previous.key + 1 } : previous);
  }, [draftId]);
  if (draftId === undefined || inPlace) return <DiaryEditor key={local.key} timeZone={timeZone} range={range} initialDate={date} initialEntry={entry}
    onSaved={id => {
      if (draftId !== undefined || !isResourceId(id)) return;
      setLocal({ ...local, id });
      router.setParams({ draft: id });
    }} />;
  if (!isResourceId(draftId)) return <Page title="Draft"><Message error>This draft link isn’t valid.</Message></Page>;
  if (read.value) {
    const repeat = entry === "repeat" && !read.value.correction;
    return <DiaryEditor key={draftId} timeZone={timeZone} range={range} startingDraft={read.value} repeat={repeat}
      initialEntry={repeat || entry === "manual" ? "manual" : undefined} initialItem={item} />;
  }
  return <Page title="Draft">
    <DiaryReadNotice loading={read.loading} error={read.error} retry={read.reload} />
    {!read.loading && <Action href={diaryHref("/")} variant="secondary">Back to Today</Action>}
  </Page>;
}

function GuestAddMeal({ entry }: { entry?: MealEntryIntent }) {
  const styles = useStyles();
  const [draft, setDraft] = useState(blankDraft);
  const [discardOpen, setDiscardOpen] = useState(false);
  const update = <Key extends keyof PreviewDraft>(key: Key, value: PreviewDraft[Key]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };
  const selectFood = (foodId: string) => {
    setDraft((current) => current.foodId === foodId ? current : { ...current, foodId, quantity: "1" });
  };
  const results = fixture.components.filter(({ name }) => name.toLowerCase().includes(draft.query.trim().toLowerCase()));
  const selected = fixture.components.find(({ id }) => id === draft.foodId);
  const photoCallout = (
    <Callout heading="Take or upload a meal photo"
      action={<Action href={mealPhotoSignInHref}>Sign in for meal photos</Action>}>
      Sign in to review a meal photo or keep it with a logged meal. Optional estimates use local Ollama by default. You can try manual entry without signing in.
    </Callout>
  );

  return (
    <Page title="Add Meal" eyebrow="Draft — not logged" description="Try the meal editor on this device. Nothing you enter is sent or saved.">
      {entry !== "manual" && photoCallout}
      <NotebookGrid
        detailFirst={entry === "manual"}
        summary={(
          <>
            <Card>
              <Heading level={2}>When you ate</Heading>
              <EatenAtEditor value={draft.eatenAt} onChange={(value) => update("eatenAt", value)} />
              <Caption>Dates and times in this preview use your device time zone.</Caption>
            </Card>
            <Action variant="secondary" href="/sample">Try guest sample</Action>
          </>
        )}
        detail={(
          <Card>
            <Heading level={2}>Item 1</Heading>
            <ActionGroup>
              <Action variant="secondary" selected={draft.mode === "manual"} onPress={() => update("mode", "manual")}>Manual</Action>
              <Action variant="secondary" selected={draft.mode === "lookup"} onPress={() => update("mode", "lookup")}>Sample foods</Action>
            </ActionGroup>
            {draft.mode === "manual" ? (
              <ManualItemEditor value={draft.manual} onChange={(value) => update("manual", value)} />
            ) : (
              <View style={styles.fields}>
                <Field label="Search sample foods" value={draft.query} onChangeText={(value) => update("query", value)} />
                {results.length ? (
                  <ActionGroup>
                    {results.map(({ id, name }) => (
                      <Action key={id} variant="secondary" selected={id === draft.foodId} onPress={() => selectFood(id)}>{name}</Action>
                    ))}
                  </ActionGroup>
                ) : <View role="status"><Caption>No bundled foods match your search.</Caption></View>}
                {selected && (
                  <>
                    <MealRow title={selected.name} detail="Nutrition per serving" nutrition={selected.perUnit} />
                    <PortionControl value={draft.quantity} onChange={(value) => update("quantity", value)} unit={formatPortion(1, selected.unit)} />
                  </>
                )}
              </View>
            )}
            <View style={styles.editorFooter}>
              <Kicker>Draft — not logged</Kicker>
              <Caption>Logging isn’t available in this preview.</Caption>
              <ActionGroup>
                <Action disabled>Log meal</Action>
                <Action onPress={() => setDiscardOpen(true)} variant="secondary">Discard draft</Action>
                <Action href={accountHref} variant="nav">Sign in</Action>
              </ActionGroup>
            </View>
          </Card>
        )}
      />
      {entry === "manual" && photoCallout}
      <ConfirmationDialog
        open={discardOpen}
        title="Discard this draft?"
        description="This clears the fields on this screen. No diary entry has been logged."
        confirmLabel="Discard draft"
        onCancel={() => setDiscardOpen(false)}
        onConfirm={() => { setDraft(blankDraft()); setDiscardOpen(false); }}
      />
    </Page>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  fields: { gap: space.m },
  editorFooter: {
    gap: space.s,
    paddingTop: space.m,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
}));
