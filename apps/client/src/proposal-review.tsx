import { useEffect, useId, useRef, useState, type ComponentRef } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { createThemedStyles } from "./appearance";
import { ReplacementReference, type UseReference } from "./chat-message";
import { MealRow } from "./diary";
import { changedPortions, nutritionChanges } from "./draft-chat";
import { isProposal, type ChatAnswer, type EditAnswer, type PhotoAnswer } from "./draft-inference";
import { DraftNutritionSummary, DraftRowNutrition } from "./draft-nutrition";
import type { DiaryItemV1, PhotoComponentV1 } from "./generated/types.gen";
import { formatNutrition, formatPortion } from "./nutrition";
import { radius, space } from "./tokens";
import { replyLabel } from "./inference-selection";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker } from "./ui";

export type ReviewActions = {
  disabled: boolean;
  onApply: () => void;
  onDismiss: () => void;
  onPortions?: (suggested: boolean) => void;
};
type Props = { actions?: ReviewActions; answer: PhotoAnswer; state: PhotoAnswer["state"]; onChat: () => void; chatDisabled: boolean; focusOnReply?: boolean };

const portion = (item: DiaryItemV1) => formatPortion(item.portion.quantity, item.portion.unit);

export function ProposalReview(props: Props) {
  const styles = useStyles();
  const wide = useWindowDimensions().width >= 820;
  const region = useRef<ComponentRef<typeof View>>(null);
  const titleId = useId();
  const { answer: { reply }, actions, focusOnReply = true } = props;
  useEffect(() => { if (focusOnReply) focusInView(region.current, "start"); }, [reply, focusOnReply]);
  if (!isProposal(reply)) return null;
  const photo = props;
  const readOnly = !actions;
  const status = readOnly ? `${photo.state === "applied" ? "Applied" : photo.state === "dismissed" ? "Dismissed"
    : photo.state === "superseded" ? "Revised in Chat" : "Out of date"} · Read-only` : "Not applied";
  return (
    <View ref={region} role="region" aria-labelledby={titleId} tabIndex={-1} testID="proposal-review" style={[styles.review, wide && styles.roomy]}>
      <View style={styles.copy}>
        <Kicker tone="review">Photo review · {status}</Kicker>
        <Caption>{replyLabel(props.answer.selection, reply)}{!readOnly ? " · Not logged" : ""}</Caption>
        <Heading level={2} id={titleId}>Check what’s on the plate</Heading>
        {readOnly && <Body>These are the original photo estimates, not your current draft. This review can no longer be applied.</Body>}
      </View>
      <View style={[styles.sheet, wide && styles.split]}>
        <View style={[styles.copy, wide && styles.totals]}>
          <DraftNutritionSummary title={readOnly ? "Original projected draft total" : "Projected draft total"}
            document={reply.preview} testID="projected-totals" readOnly={readOnly} showContext={readOnly} />
        </View>
        <View style={[styles.copy, wide && styles.changes]}>
          <PhotoReview groups={reply.proposal.groups} added={reply.preview.items.slice(photo.answer.baseItemCount)} />
          {reply.schemaVersion === "photo-proposal.v1" && (
            <View style={styles.copy} testID="photo-uncertainty">
              <ReviewNotes title="Assumptions" notes={reply.proposal.assumptions} />
              <ReviewNotes title="Things to check" notes={reply.proposal.questions} />
            </View>
          )}
        </View>
      </View>
      <View style={styles.footer}>
        <ActionGroup>
          {actions && (
            <>
              <Action onPress={actions.onApply} disabled={actions.disabled}>Apply to draft</Action>
              <Action variant="secondary" disabled={actions.disabled} onPress={() => {
                focusInView(region.current, "start");
                actions.onDismiss();
              }}>Dismiss</Action>
            </>
          )}
          <Action variant="secondary" disabled={photo.chatDisabled} onPress={photo.onChat}>Back to chat</Action>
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
    <MealRow title={row.name} testID="photo-food-row"
      detail={[
        candidate.preparation, `${portion(row)} estimated`, row.included ? "Included"
          : candidate.placement === "background" ? "Background · excluded" : "Alternative whole · excluded",
      ].join(" · ")}
      action={<>
        <DraftRowNutrition row={row} />
        {range && <Caption>Estimated range: {formatPortion(range.min, unit)} to {formatPortion(range.max, unit)}</Caption>}
      </>} />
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

export function ChatProposal({ answer, actions, expanded, onReference }: {
  answer: ChatAnswer; actions: ReviewActions; expanded: boolean; onReference?: UseReference;
}) {
  const styles = useStyles();
  const titleId = useId();
  const [details, setDetails] = useState(expanded);
  const preview = answer.reply.preview;
  if (!preview) return null;
  const portionEdits = answer.kind === "intake" && answer.reply.proposal?.kind === "mealContext" ? changedPortions(answer.before, preview) : [];
  const choices = answer.kind === "intake" ? answer.choices : undefined;
  const usingSuggested = choices?.suggested.preview === preview;
  const edit = answer.kind === "edit" ? answer.reply.proposal?.operations[0] : undefined;
  const suggestion = answer.kind === "edit" ? answer.reply.portionSuggestion : undefined;
  const replacement = edit?.kind === "replaceFood" && suggestion ? preview.items.find(row => row.id === edit.itemId) : undefined;
  return <View style={styles.chatReview} role="region" aria-labelledby={titleId} testID="proposal-review">
    <View style={styles.reviewHead}>
      <Heading level={3} id={titleId}>{answer.kind === "edit" ? "Review one change" : answer.kind === "intake" ?
        answer.reply.proposal?.kind === "initialItems" ? "Review described meal" : portionEdits.length ? "Review meal details and portion" : "Review meal details"
          : answer.kind === "venue" ? "Review venue" : "Review nutrition"}</Heading>
      <Action variant="nav" label="Change details" selected={details} onPress={() => setDetails(!details)}>Details</Action>
    </View>
    {answer.selection && <Caption>{replyLabel(answer.selection, answer.reply)}</Caption>}
    {replacement && suggestion && onReference && <ReplacementReference row={replacement} suggestion={suggestion}
      disabled={actions.disabled} onUse={onReference} />}
    {choices && actions.onPortions && <View style={styles.group} role="group" accessibilityLabel="Choose portion assumptions">
      <Heading level={3}>Portion assumptions</Heading>
      <Caption>These suggested amounts and nutrition are rough Chat estimates, not measured portions or official menu nutrition.</Caption>
      {changedPortions(choices.reported.preview, choices.suggested.preview).map(({ item }) => <Body key={item.id}>
        {`${item.name}: assume ${portion(item)}${item.nutritionEstimate ? ` · ${formatNutrition(item.nutritionEstimate.low.kcalMilli, "kcal")} to ${formatNutrition(item.nutritionEstimate.high.kcalMilli, "kcal")}` : ""}.`}
      </Body>)}
      <ActionGroup>
        <Action variant="secondary" selected={usingSuggested} disabled={actions.disabled} onPress={() => actions.onPortions?.(true)}>Use suggested portions</Action>
        <Action variant="secondary" selected={!usingSuggested} disabled={actions.disabled} onPress={() => actions.onPortions?.(false)}>Use stated portions only</Action>
      </ActionGroup>
      <Caption>{usingSuggested ? "Working preview uses the suggested portions. Apply will save them as estimates." :
        "Working preview uses only stated portions. Unstated amounts remain unknown."} Switching previews doesn’t call a model, save or log. Choose before refining.</Caption>
      {usingSuggested && <DraftNutritionSummary document={preview} title="Suggested portions · estimated total" testID="suggested-portion-totals" />}
    </View>}
    {answer.kind === "venue" && <Caption>{preview.metadata?.venue ?
      `Public venue: ${preview.metadata.venue.label} · ${preview.metadata.venue.locality} · © OpenStreetMap contributors` : "Remove the public venue link only."}</Caption>}
    {details && preview.metadata && <Caption>{[preview.metadata.dishName && `Dish: ${preview.metadata.dishName}`,
      preview.metadata.restaurantName && `Restaurant: ${preview.metadata.restaurantName}`, preview.metadata.locality && `Stated locality: ${preview.metadata.locality}`]
      .filter(Boolean).join(" · ")}</Caption>}
    {details && answer.kind === "edit" && answer.reply.proposal &&
      <EditReview before={answer.before.items} after={preview.items} operation={answer.reply.proposal.operations[0]} />}
    {details && portionEdits.map(({ old, item }) => <View key={item.id} style={styles.compare}>
      <Compare label="Before" item={old} testID="proposal-before" fallback="" />
      <Compare label="After" item={item} testID="proposal-after" fallback="" />
    </View>)}
    {details && answer.kind === "nutrition" && nutritionChanges(answer).map((row) =>
      <Body key={row.id}>{row.name} · {portion(row)}{row.origins.portion.kind === "estimated" ? " estimated" : ""}{row.food ? ` · ${row.food.source.publisher}` : ""}</Body>)}
    {details && (answer.kind === "intake" || answer.kind === "venue") && preview.items.map(row =>
      <Body key={row.id}>{row.name} · {portion(row)}{row.included ? "" : " · excluded"}</Body>)}
    {details && <Caption>Apply saves this preview to the draft. It doesn’t log a meal.</Caption>}
    <ActionGroup>
      <Action disabled={actions.disabled} onPress={actions.onApply}>Apply to draft</Action>
      <Action variant="nav" disabled={actions.disabled} onPress={actions.onDismiss}>Dismiss</Action>
    </ActionGroup>
  </View>;
}

type Operation = NonNullable<EditAnswer["reply"]["proposal"]>["operations"][0];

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
            action={<DraftRowNutrition row={item} />} />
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
  split: { flexDirection: "row-reverse", alignItems: "flex-start", gap: space.xl },
  changes: { flex: 2 },
  totals: { flex: 1, minWidth: 270 },
  chatReview: { minWidth: 0, gap: space.xs, paddingHorizontal: space.m, paddingBottom: space.s, borderRadius: radius.medium,
    borderLeftWidth: 3, borderLeftColor: color.reviewForeground, backgroundColor: color.reviewBackground },
  reviewHead: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", gap: space.xs },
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
