import { useEffect, useId, useRef, useState, type ComponentRef, type RefObject } from "react";
import { StyleSheet, View } from "react-native";
import { isProposal, type DraftInference, type PhotoAnswer } from "./draft-inference";
import type { DiaryDraftV1, DiaryItemV1 } from "./generated/types.gen";
import { retryMatches, sameModel, selectionLabel, type ComparisonAttempt } from "./inference-selection";
import { HostedConfirmation, ModelSettings, type ModelControl } from "./model-settings";
import { formatNutrition, formatPortion, nutrients, type DisplayNutrition } from "./nutrition";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Kicker } from "./ui";

type Props = { inference: DraftInference; draft: DiaryDraftV1; disabled: boolean; blocked: boolean; onChat: () => void; inline?: boolean };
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

function RetryAction({ attempt, control, expires, reviewer = false, disabled, submit }: {
  attempt: ComparisonAttempt; control: ModelControl; expires: number; reviewer?: boolean; disabled: boolean; submit: () => void;
}) {
  const [, wake] = useState(0);
  const at = attempt.retryAt;
  useEffect(() => {
    if (at === undefined || at >= expires) return;
    const timer = setTimeout(() => wake((i) => i + 1), Math.max(0, at - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [at, expires]);
  const name = reviewer ? "Advisory" : "Estimate B";
  const retain = reviewer ? "You can still choose either estimate." : "Your first review is still here.";
  if (attempt.count === 2 || !retryMatches(attempt, control.selection) || at === undefined || at >= expires) {
    return <Caption>{`${name} · ${attempt.count === 2 ? "Both attempts used." : at !== undefined && at >= expires
      ? "The wait ends after the signed review expires." : "No retry is available for this result."} ${retain}`}</Caption>;
  }
  const waiting = Date.now() < at;
  return <View style={styles.copy}>
    <Caption>{`${name} · First attempt didn’t finish with a review. ${retain} One manual retry remains with ${selectionLabel(attempt.selection)}. It won’t rerun ${reviewer ? "either estimate" : "A"}.`}</Caption>
    <Caption>{`Retry sends ${control.input}.${control.hosted ? " The first attempt may already have used credits; another request may cost more." : " No GitHub credits."}`}</Caption>
    {waiting && <Caption>{`Retry available after ${new Date(at).toLocaleTimeString()}. Nothing is sent automatically.`}</Caption>}
    <Action disabled={disabled || waiting || !control.ready || Date.now() >= expires}
      onPress={() => control.request(submit)}>{reviewer ? "Retry advisory" : "Retry estimate B"}</Action>
    <HostedConfirmation control={control} retry />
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

export function PhotoComparison({ inference, draft, disabled, blocked, onChat, inline = false }: Props) {
  const [open, setOpen] = useState(inference.reviews.candidates.length === 2);
  const [askReviewer, setAskReviewer] = useState(false);
  const { candidates: [first, second], selected, attempts, advisory } = inference.reviews;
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
  return <View style={styles.group} role="group" accessibilityLabel="Photo opinions">
    {!inline && <Action variant="secondary" disabled={disabled || !!inference.working && !comparing} selected={open} onPress={() => {
      if (open && comparing) inference.cancel();
      if (open) {
        inference.models.clearConsent("second");
        inference.models.clearConsent("reviewer");
        setAskReviewer(false);
      }
      setOpen(!open);
    }}>{open ? "Close comparison" : second ? "Compare photo reviews" : "Compare with another model"}</Action>}
    {(inline || open) && <>
      <Heading level={3}>{second ? "Two opinions · Same photo" : "One optional second opinion"}</Heading>
      <Body>{`Estimate A · First review · ${selectionLabel(first.selection)}`}</Body>
      {!second ? <>
        <Caption>The first review stays here. Send the same photo to a different model; the first model won’t run again.</Caption>
        {!attempts.second && <ModelSettings control={control} disabled={busy} expanded />}
        {duplicate && !attempts.second && <Caption>Choose a different provider or model, not just another reasoning effort.</Caption>}
        {!control.hosted && !attempts.second && !duplicate && <Caption>The local model receives the same sanitized photo, not the first review. No GitHub credits.</Caption>}
        {!attempts.second && <Action disabled={busy || !eligible(first) || !control.ready || !!duplicate}
          onPress={() => control.request(() => void inference.analyze(draft))}>Get a second opinion</Action>}
        {attempts.second && !comparing && <RetryAction attempt={attempts.second} control={control} expires={first.validUntil ?? 0}
          disabled={busy || !eligible(first) || !!duplicate} submit={() => void inference.analyze(draft)} />}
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
        {!inline && eligible(first) && eligible(second) && !attempts.reviewer && <>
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
        {!inline && eligible(first) && eligible(second) && attempts.reviewer && !advisory && !comparing &&
          <RetryAction reviewer attempt={attempts.reviewer} control={reviewer} expires={Math.min(first.validUntil ?? 0, second.validUntil ?? 0)}
            disabled={busy} submit={() => void inference.reviewComparison(draft)} />}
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
