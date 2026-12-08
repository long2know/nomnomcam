import { useEffect, useId, useRef, useState, type ComponentRef, type RefObject } from "react";
import { StyleSheet, View } from "react-native";
import { isProposal, type DraftInference, type PhotoAnswer } from "./draft-inference";
import type { DiaryDraftV1, DiaryItemV1 } from "./generated/types.gen";
import { sameModel, selectionLabel } from "./inference-selection";
import { ModelSettings } from "./model-settings";
import { formatNutrition, formatPortion, nutrients, type DisplayNutrition } from "./nutrition";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker } from "./ui";

type Props = { inference: DraftInference; draft: DiaryDraftV1; disabled: boolean; blocked: boolean; onChat: () => void };
const nutrition = (n: DisplayNutrition) => nutrients.map(({ key, label, unit }) => `${label}: ${formatNutrition(n[key], unit)}`).join(" · ");
const byName = (rows: DiaryItemV1[]) => {
  const grouped = new Map<string, DiaryItemV1[]>();
  for (const row of rows) {
    const key = row.name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  return grouped;
};

function CandidateRows({ label, rows }: { label: string; rows?: DiaryItemV1[] }) {
  return <View style={styles.copy}>
    <Kicker>{label}</Kicker>
    {!rows ? <Caption>Not identified</Caption> : rows.map((row) => <View key={row.id}>
      <Body>{`${formatPortion(row.portion.quantity, row.portion.unit)} · ${row.included ? "Included" : "Excluded"}`}</Body>
      <Caption>{nutrition(row.nutrition)}</Caption>
    </View>)}
  </View>;
}

function Differences({ a, b, region }: { a: PhotoAnswer; b: PhotoAnswer; region: RefObject<ComponentRef<typeof View> | null> }) {
  const title = useId();
  if (!isProposal(a.reply) || !isProposal(b.reply)) return null;
  const first = byName(a.reply.preview.items.slice(a.baseItemCount));
  const second = byName(b.reply.preview.items.slice(b.baseItemCount));
  return <View ref={region} tabIndex={-1} role="region" aria-labelledby={title} style={styles.group} testID="candidate-differences">
    <Heading level={3} id={title}>Compare what each model saw</Heading>
    <Caption>Matched by food name, not row order. Different names may describe the same food. Check your plate; agreement isn’t proof of accuracy.</Caption>
    {[...new Set([...first.keys(), ...second.keys()])].map((name) =>
      <View key={name} style={styles.group}>
        <Body>{(first.get(name) ?? second.get(name))![0].name}</Body>
        <CandidateRows label="First review" rows={first.get(name)} />
        <CandidateRows label="Second opinion" rows={second.get(name)} />
      </View>)}
    {([a, b] as const).map(({ reply, selection }, i) => <View key={i} style={styles.copy}>
      <Kicker>{`${i ? "Second opinion" : "First review"} · ${selectionLabel(selection)}`}</Kicker>
      <Body>{`Projected draft total · ${nutrition(reply.preview!.totals)}`}</Body>
      <Caption>{`Assumptions: ${reply.proposal!.assumptions.join(" • ") || "None reported"}`}</Caption>
      <Caption>{`Things to check: ${reply.proposal!.questions.join(" • ") || "None reported"}`}</Caption>
    </View>)}
    <Caption>Nutrition comes from the proposal’s preview. Unknown is not zero.</Caption>
  </View>;
}

export function PhotoComparison({ inference, draft, disabled, blocked, onChat }: Props) {
  const [open, setOpen] = useState(inference.reviews.candidates.length === 2);
  const [askReviewer, setAskReviewer] = useState(false);
  const { candidates: [first, second], selected, attempted } = inference.reviews;
  const region = useRef<ComponentRef<typeof View>>(null);
  const previous = useRef(second?.reply);
  useEffect(() => {
    if (open && second?.reply && previous.current !== second.reply) focusInView(region.current, "start");
    previous.current = second?.reply;
  }, [open, second?.reply]);
  if (!first || !isProposal(first.reply)) return null;
  const eligible = (c: PhotoAnswer) => !blocked && c.state === "pending" && !!c.validUntil && c.validUntil > Date.now() &&
    c.draftId === draft.draftId && c.reply.baseRevision === draft.revision;
  if (!eligible(first) && !second) return null;
  const comparing = inference.working === "second" || inference.working === "reviewer";
  const busy = disabled || !!inference.working;
  const control = inference.models.forOperation("second", first.selection);
  const duplicate = control.selection && sameModel(first.selection, control.selection);
  const guarded = !!(inference.hasUnsent || inference.chatAnswer || inference.chatQuestion);
  const reviewer = inference.models.forOperation("reviewer");
  const { advisory, reviewerAttempted } = inference.reviews;
  return <View style={styles.group} role="group" accessibilityLabel="Photo opinions">
    <Action variant="secondary" disabled={disabled || !!inference.working && !comparing} selected={open} onPress={() => {
      if (open && comparing) inference.cancel();
      if (open) {
        inference.models.clearConsent("second");
        inference.models.clearConsent("reviewer");
        setAskReviewer(false);
      }
      setOpen(!open);
    }}>{open ? "Close comparison" : second ? "Compare photo reviews" : "Compare with another model"}</Action>
    {open && <>
      <Heading level={3}>{second ? "Two opinions · Same photo" : "One optional second opinion"}</Heading>
      <Body>{`Estimate A · First review · ${selectionLabel(first.selection)}`}</Body>
      {!second ? <>
        <Caption>The first review stays here. Send the same photo once to a different model; the first model won’t run again.</Caption>
        {!attempted && <ModelSettings control={control} disabled={busy} expanded />}
        {duplicate && !attempted && <Caption>Choose a different provider or model, not just another reasoning effort.</Caption>}
        {!control.hosted && !attempted && !duplicate && <Caption>The local model receives the same sanitized photo, not the first review. No GitHub credits.</Caption>}
        {!attempted && <Action disabled={busy || !eligible(first) || !control.ready || !!duplicate}
          onPress={() => control.request(() => void inference.analyze(draft))}>Get a second opinion</Action>}
        {attempted && !comparing && <Caption>The extra request for this review has been used. You can continue with the first review.</Caption>}
      </> : <>
        <Body>{`Estimate B · Second opinion · ${selectionLabel(second.selection)}`}</Body>
        <Differences a={first} b={second} region={region} />
        <Heading level={3}>Working review</Heading>
        <Caption>{`Selected: ${selected ? "Second opinion" : "First review"}. Choosing a review doesn’t apply it or send anything.`}</Caption>
        {guarded && <Caption>Finish or clear your Chat edit before switching. Revised photos stay read-only.</Caption>}
        <ActionGroup>
          {[first, second].map((c, i) => <Action key={i} variant="secondary" selected={selected === i}
            disabled={busy || guarded || !eligible(c)} onPress={() => inference.choosePhoto(i, draft)}>
            {i ? "Use second opinion" : "Use first review"}
          </Action>)}
        </ActionGroup>
        <Heading level={3}>Continue in Chat</Heading>
        <ActionGroup>
          {[first, second].map((c, i) => <Action key={i} variant="secondary" disabled={busy || !eligible(c) || guarded && i !== selected}
            onPress={() => { if (i === selected || inference.choosePhoto(i, draft)) onChat(); }}>{i ? "Use B in chat" : "Use A in chat"}</Action>)}
        </ActionGroup>
        {eligible(first) && eligible(second) && !reviewerAttempted && <>
          <Action variant="nav" selected={askReviewer} disabled={busy} onPress={() => {
            if (askReviewer) inference.models.clearConsent("reviewer");
            setAskReviewer(!askReviewer);
          }}>Ask a reviewer about differences</Action>
          {askReviewer && <>
            <Caption>Optional third pass: send the same photo and the two candidates’ food estimates to one reviewer. A hosted call may use additional credits. It won’t choose, edit, apply or log anything.</Caption>
            <ModelSettings control={reviewer} disabled={busy} />
            <Action disabled={busy || !reviewer.ready} onPress={() => reviewer.request(() => void inference.reviewComparison(draft))}>Request one advisory</Action>
          </>}
        </>}
        {advisory && <View style={styles.copy} role="status" testID="comparison-advisory">
          <Kicker>{`Advisory only · ${selectionLabel(advisory.selection)}`}</Kicker>
          <Body>{advisory.result.recommendation === "uncertain" ? "Reviewer is uncertain" :
            `Reviewer leans toward the ${advisory.result.recommendation === "a" ? "first review" : "second opinion"}`}</Body>
          <Caption>{advisory.result.reason}</Caption>
          {advisory.result.checks.map((check, i) => <Caption key={i}>{`Check: ${check}`}</Caption>)}
          <Caption>The choice is still yours. A reviewer’s opinion is not a measure of accuracy.</Caption>
        </View>}
      </>}
    </>}
  </View>;
}
const styles = StyleSheet.create({ group: { gap: space.m, minWidth: 0 }, copy: { gap: space.xs, minWidth: 0 } });
