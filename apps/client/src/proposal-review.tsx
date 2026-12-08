import { useEffect, useId, useRef, type ComponentRef } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { createThemedStyles } from "./appearance";
import { MealRow, NutritionSummary } from "./diary";
import { isProposal, type ChatAnswer, type PhotoAnswer } from "./draft-inference";
import type { DiaryDraftV1, DiaryItemV1, PhotoComponentV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion, nutrients } from "./nutrition";
import { radius, space } from "./tokens";
import { selectionLabel } from "./inference-selection";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker } from "./ui";

type ReviewActions = {
  disabled: boolean;
  onApply: () => void;
  onDismiss: () => void;
};
type Props = { actions?: ReviewActions; focusOnReply?: boolean } & (
  | { answer: PhotoAnswer; state: PhotoAnswer["state"]; onChat: () => void; chatDisabled: boolean }
  | { answer: ChatAnswer; draft: DiaryDraftV1 }
);

const portion = (item: DiaryItemV1) => formatPortion(item.portion.quantity, item.portion.unit);

function nutritionSource(item: DiaryItemV1) {
  return item.food ? "Catalog nutrition" : Object.values(item.nutrition).some((amount) => amount === null)
    ? "Nutrition unknown" : "Manual nutrition";
}

export function ProposalReview(props: Props) {
  const styles = useStyles();
  const wide = useWindowDimensions().width >= 820;
  const region = useRef<ComponentRef<typeof View>>(null);
  const titleId = useId();
  const { answer: { reply }, actions, focusOnReply = true } = props;
  useEffect(() => { if (focusOnReply) focusInView(region.current, "start"); }, [reply, focusOnReply]);
  if (!isProposal(reply)) return null;
  const photo = "state" in props ? props : undefined;
  const edit = "draft" in props ? props : undefined;
  const saved = "draft" in props ? props.draft.document : undefined;
  const readOnly = photo && !actions;
  const status = readOnly ? `${photo.state === "applied" ? "Applied" : photo.state === "dismissed" ? "Dismissed"
    : photo.state === "superseded" ? "Revised in Chat" : "Out of date"} · Read-only` : "Not applied";
  return (
    <View ref={region} role="region" aria-labelledby={titleId} tabIndex={-1} testID="proposal-review" style={[styles.review, wide && styles.roomy]}>
      <View style={styles.copy}>
        <Kicker tone="review">{photo ? "Photo review" : "Edit review"} · {status}</Kicker>
        <Caption>{selectionLabel(props.answer.selection)}</Caption>
        <Heading level={2} id={titleId}>{photo ? "Check what’s on the plate" : "Review one change"}</Heading>
        <Body>{readOnly ? "These are the original photo estimates, not your current draft. This review can no longer be applied."
          : photo ? "Check these estimates before adding them to your draft. Anything already in the draft stays as it is."
          : `Compare the ${edit?.answer.basis === "photo" ? "working photo preview" : edit?.answer.basis === "chat" ? "previous chat preview"
            : "saved draft"} with the proposed change. Keep editing in Chat or apply the full preview to the draft without logging it.`}</Body>
        {!readOnly && <Caption>{photo ? "Editing the draft makes this preview read-only." : "Editing your draft clears this pending review."}</Caption>}
      </View>
      <View style={[styles.sheet, wide && styles.split]}>
        <View style={[styles.copy, wide && styles.changes]}>
          {reply.schemaVersion === "photo-proposal.v1" && photo
            ? <PhotoReview groups={reply.proposal.groups} added={reply.preview.items.slice(photo.answer.baseItemCount)} />
            : reply.schemaVersion === "edit-proposal.v1" && edit
              ? <EditReview before={edit.answer.before.items} after={reply.preview.items} operation={reply.proposal.operations[0]} /> : null}
          {reply.schemaVersion === "photo-proposal.v1" && (
            <View style={styles.copy} testID="photo-uncertainty">
              <ReviewNotes title="Assumptions" notes={reply.proposal.assumptions} />
              <ReviewNotes title="Things to check" notes={reply.proposal.questions} />
            </View>
          )}
        </View>
        <View style={[styles.copy, wide && styles.totals]}>
          <NutritionSummary title={readOnly ? "Original projected draft total" : "Projected draft total"}
            nutrition={reply.preview.totals} testID="projected-totals" flat />
          {reply.preview.items.some((item) => item.included && Object.values(item.nutrition).some((value) => value === null)) &&
            <Caption>{readOnly ? "Some original estimates had unknown nutrition."
              : "Unknowns aren’t zero. Add nutrition or exclude those items before logging."}</Caption>}
          {saved && <View style={styles.current} testID="current-draft-totals">
            <Heading level={3}>Current saved total</Heading>
            <Caption>{saved.items.length ? nutrients.map(({ key, label, unit }) =>
              `${label}: ${formatNutrition(saved.totals[key], unit)}`).join(" · ") : "No foods in the saved draft yet."}</Caption>
          </View>}
        </View>
      </View>
      <View style={styles.footer}>
        <ActionGroup>
          {actions && (
            <>
              <Action onPress={actions.onApply} disabled={actions.disabled}>Apply to draft</Action>
              <Action variant="secondary" disabled={actions.disabled} onPress={() => {
                if (photo) focusInView(region.current, "start");
                actions.onDismiss();
              }}>Dismiss</Action>
            </>
          )}
          {photo && <Action variant="secondary" disabled={photo.chatDisabled} onPress={photo.onChat}>Back to chat</Action>}
        </ActionGroup>
        {actions && <Caption>You’ll still choose when to log or save the correction.</Caption>}
      </View>
    </View>
  );
}

function PhotoReview({ groups, added }: {
  groups: { label: string; components: PhotoComponentV1[] }[];
  added: DiaryItemV1[];
}) {
  const styles = useStyles();
  let offset = 0;
  return (
    <View style={styles.blocks}>
      {groups.map((group, index) => {
        const rows = added.slice(offset, offset + group.components.length);
        offset += rows.length;
        const included = rows.map((row, i) => ({ row, candidate: group.components[i] })).filter(({ row }) => row.included);
        const excluded = rows.map((row, i) => ({ row, candidate: group.components[i] })).filter(({ row }) => !row.included);
        return (
          <View key={index} style={styles.group}>
            <Heading level={3}>{group.label}</Heading>
            {included.map(({ row, candidate }) => <PhotoRow key={row.id} row={row} candidate={candidate} />)}
            {excluded.length > 0 && (
              <View style={styles.aside}>
                <Kicker tone="review">Not counted</Kicker>
                {excluded.map(({ row, candidate }) => <PhotoRow key={row.id} row={row} candidate={candidate} />)}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

function PhotoRow({ row, candidate }: { row: DiaryItemV1; candidate: PhotoComponentV1 }) {
  const range = candidate.portion.range;
  const { unit } = row.portion;
  return (
    <MealRow title={row.name} nutrition={row.included && Object.values(row.nutrition).some((amount) => amount !== null) ? row.nutrition : undefined}
      detail={[
        candidate.preparation, `${portion(row)} estimated`, row.included ? `Included · ${nutritionSource(row)}`
          : candidate.placement === "background" ? "Background · excluded" : "Alternative whole · excluded",
      ].join(" · ")}
      action={range && <Caption>Estimated range: {formatPortion(range.min, unit)} to {formatPortion(range.max, unit)}</Caption>} />
  );
}

function ReviewNotes({ title, notes }: { title: string; notes: string[] }) {
  const styles = useStyles();
  if (!notes.length) return null;
  return (
    <View style={styles.notes}>
      <Heading level={3}>{title}</Heading>
      {notes.map((note, index) => <Caption key={index}>• {note}</Caption>)}
    </View>
  );
}

type Operation = NonNullable<ChatAnswer["reply"]["proposal"]>["operations"][0];

function EditReview({ before, after, operation }: { before: DiaryItemV1[]; after: DiaryItemV1[]; operation: Operation }) {
  const styles = useStyles();
  const previous = operation.kind === "addItem" ? undefined : before.find((row) => row.id === operation.itemId);
  const next = operation.kind === "addItem" ? after.find((row) => !before.some((old) => old.id === row.id))
    : after.find((row) => row.id === operation.itemId);
  const excludedNeighbors = after.filter((row) => !row.included && row.id !== next?.id);
  return (
    <View style={styles.blocks}>
      <View style={styles.compare}>
        <Compare label="Before" item={previous} testID="proposal-before" fallback="Not in the draft" />
        <Compare label="After" item={next} testID="proposal-after" fallback="Removed from the draft" />
      </View>
      {excludedNeighbors.length > 0 &&
        <Caption>Still excluded: {excludedNeighbors.map((row) => row.name).join(", ")}.</Caption>}
    </View>
  );
}

function Compare({ label, item, fallback, testID }: { label: string; item?: DiaryItemV1; fallback: string; testID: string }) {
  const styles = useStyles();
  return (
    <View style={[styles.compareCard, label === "After" && styles.after]} testID={testID}>
      <Kicker tone={label === "After" ? "review" : undefined}>{label}</Kicker>
      {item
        ? <MealRow title={item.name} detail={`${portion(item)} · ${item.included ? "Included" : "Excluded"}`}
            nutrition={item.included ? item.nutrition : undefined} />
        : <Caption>{fallback}</Caption>}
    </View>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  review: {
    gap: space.l, padding: space.m, backgroundColor: color.reviewBackground, borderRadius: radius.large,
    borderWidth: 1, borderColor: color.subtleStroke, borderTopWidth: 3, borderTopColor: color.reviewForeground,
  },
  roomy: { padding: space.xl, gap: space.xl },
  copy: { gap: space.s, minWidth: 0 },
  sheet: { gap: space.l },
  split: { flexDirection: "row", alignItems: "flex-start", gap: space.xl },
  changes: { flex: 2 },
  totals: { flex: 1, minWidth: 270 },
  current: { gap: space.xs, paddingTop: space.m, borderTopWidth: 1, borderTopColor: color.subtleStroke },
  blocks: { gap: space.m },
  group: { gap: space.xs, padding: space.m, backgroundColor: color.neutralBackground1, borderRadius: radius.medium },
  aside: {
    gap: space.xs, marginTop: space.m, paddingVertical: space.s, paddingLeft: space.m, backgroundColor: color.paper,
    borderLeftWidth: 2, borderLeftColor: color.fieldStroke,
  },
  notes: { paddingVertical: space.s, gap: space.xs },
  compare: { flexDirection: "row", flexWrap: "wrap", gap: space.s },
  compareCard: {
    flex: 1, flexBasis: 185, minWidth: 0, gap: space.xs, padding: space.m,
    borderRadius: radius.medium, backgroundColor: color.neutralBackground1,
  },
  after: { borderWidth: 1, borderColor: color.reviewForeground },
  footer: { gap: space.s, borderTopWidth: 1, borderTopColor: color.subtleStroke, paddingTop: space.l },
}));
