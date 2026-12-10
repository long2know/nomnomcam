import { useEffect, useRef, useState, type ComponentRef } from "react";
import { StyleSheet, View } from "react-native";
import { hasStepApprovals, planModel, stepNames, type AnalysisPlan, type AnalysisSlot, type PreparePhotoDraft } from "./analysis-plan";
import { ConfirmationDialog } from "./confirmation-dialog";
import type { DraftInference, PhotoAnswer } from "./draft-inference";
import type { DiaryDraftV1 } from "./generated/types.gen";
import { replyLabel } from "./inference-selection";
import { ModelSettings } from "./model-settings";
import { PhotoComparison } from "./photo-comparison";
import { space } from "./tokens";
import { Action, Body, Caption, focusInView, Heading, Message } from "./ui";

const heldModel = (answer: PhotoAnswer) => answer.selection.provider === "ollama"
  ? planModel(answer.selection) : replyLabel(answer.selection, answer.reply);

function PlanConfirmation({ plan, chatChoice, cancel, run }: {
  plan: AnalysisPlan; chatChoice: string; cancel: () => void; run: (allowed: ReadonlySet<AnalysisSlot>) => void;
}) {
  const [allowed, setAllowed] = useState(new Set<AnalysisSlot>());
  const hosted = plan.steps.filter((step) => step.selection.provider !== "ollama");
  const github = hosted.filter(step => step.selection.provider === "github-copilot").length;
  const azure = hosted.length - github;
  const cost = [github && `${github} may use Copilot credits`, azure && `${azure} may be billed to the notebook operator by Microsoft Azure`].filter(Boolean).join("; ");
  const count = plan.steps.length;
  return <ConfirmationDialog open title="Review this one-run plan" confirmVariant="primary"
    description={`Up to ${count} new model generation${count === 1 ? "" : "s"}; ${cost || "no hosted charges"}. No automatic fallback. Cancel sends nothing.`}
    confirmLabel={count === 1 ? "Run 1 step" : `Run these ${count} steps`} confirmDisabled={!hasStepApprovals(plan.steps, allowed)}
    onCancel={cancel} onConfirm={() => run(allowed)}>
    <Caption>{plan.draft ? `This photo · Current unlogged draft · Revision ${plan.draft.revision}.` : "This photo · Create one empty, unlogged draft first."}</Caption>
    {[plan.first, plan.second].map((c, i) => c && <Caption key={i}>{`Reuse ${i ? "B" : "A"} · ${heldModel(c)}. No rerun.`}</Caption>)}
    {plan.steps.map(({ slot, selection, input }, i) => <View key={slot} style={styles.step}>
      <Body>{`${i + 1}. ${stepNames[slot]} · ${planModel(selection)}`}</Body>
      <Caption>{`${slot === "reviewer" ? "Image + structured text" : "Image"}: send ${input}. ${selection.provider === "ollama" ? "Local only; no hosted charges." :
        selection.provider === "azure-openai" ? "The sanitized image leaves the notebook for Microsoft Azure. The notebook operator pays." : "GitHub receives this input. May use Copilot credits."}`}</Caption>
      {selection.provider !== "ollama" && <Action variant="secondary" selected={allowed.has(slot)} onPress={() => setAllowed((old) => {
        const next = new Set(old);
        if (next.has(slot)) next.delete(slot); else next.add(slot);
        return next;
      })}>{`Allow ${stepNames[slot]} to ${selection.provider === "azure-openai" ? "Microsoft Azure" : "GitHub"} for this run`}</Action>}
    </View>)}
    {plan.steps.some((s) => s.slot !== "reviewer" && s.selection.provider === "ollama") &&
      <Caption>Ollama may retry one transiently rejected estimate on the same local model. The workflow never retries a step.</Caption>}
    <Caption>{`Chat later: ${chatChoice}. This plan sends no message to Chat.`}</Caption>
    <Caption>Stops if a step needs clarification or fails. You choose the result; Apply and Log are not steps.</Caption>
  </ConfirmationDialog>;
}

export function AnalysisWorkflow({ inference, prepare, draft, locked, blocked, onChat }: {
  inference: DraftInference; prepare?: PreparePhotoDraft; draft?: DiaryDraftV1; locked: boolean; blocked: boolean; onChat: () => void;
}) {
  const [wantB, setWantB] = useState(false);
  const [wantReviewer, setWantReviewer] = useState(false);
  const [offer, setOffer] = useState<AnalysisPlan>();
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => setOffer(undefined), Math.max(0, offer.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [offer]);
  const status = useRef<ComponentRef<typeof View>>(null);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !inference.chainRunning) focusInView(status.current);
    wasRunning.current = inference.chainRunning;
  }, [inference.chainRunning]);
  const [first, second] = inference.reviews.candidates;
  const busy = locked || !!inference.working;
  const a = inference.models.forOperation("photo");
  const b = inference.models.forOperation("second", first?.selection ?? a.selection);
  const reviewer = inference.models.forOperation("reviewer");
  const chat = inference.models.forOperation("chat");
  const localChat = inference.availability?.proposeEdit.localModel;
  const chatChoice = !chat.explicit ? "the model of the working estimate, if available for Chat"
    : chat.selection?.provider === "ollama" ? localChat ? planModel({ provider: "ollama", model: localChat }) : "Local · Ollama (not verified for Chat)"
    : chat.selection ? planModel(chat.selection) : "choose a Chat model before sending a correction";
  const notice = inference.notice?.tool === "photo" || inference.notice?.tool === "all" ? inference.notice : undefined;
  const { plan, problem } = inference.analysisPlan(draft, blocked ? undefined : prepare, wantB, wantReviewer);
  if (!inference.photo) return <Caption>Select a meal photo first. Choosing one won’t upload it.</Caption>;
  return <View style={styles.group} role="group" accessibilityLabel="One-run analysis workflow">
    <Heading level={3}>Plan this photo analysis</Heading>
    <Caption>Choose actions and models now; review exactly what each will receive before anything is sent.</Caption>
    {first ? <Body>{`Held response A · ${heldModel(first)}. No new send.`}</Body> : <ModelSettings control={a} disabled={busy} />}
    {!second && <>
      <Action variant="secondary" selected={wantB} disabled={busy} onPress={() => {
        inference.invalidatePlan();
        setWantB(!wantB);
        setWantReviewer(false);
      }}>Include independent estimate B</Action>
      {wantB && <ModelSettings control={b} disabled={busy} expanded />}
    </>}
    {second && <Body>{`Held response B · ${heldModel(second)}. No new send.`}</Body>}
    {(wantB || second) && !inference.reviews.advisory && <>
      <Action variant="secondary" selected={wantReviewer} disabled={busy} onPress={() => {
        inference.invalidatePlan();
        setWantReviewer(!wantReviewer);
      }}>Include advisory on A and B</Action>
      {wantReviewer && <ModelSettings control={reviewer} disabled={busy} />}
    </>}
    <Caption>Chat follows the working estimate unless you choose a Chat model. Choosing one won’t send a message or the image.</Caption>
    <ModelSettings control={chat} disabled={busy} />
    {problem && !inference.chainRunning && <Caption>{problem}</Caption>}
    {a.hosted && !inference.availability?.analyzePhoto.available && <Action variant="nav" disabled={busy}
      onPress={() => void inference.check("photo")}>Check local workflow model</Action>}
    {plan && !inference.chainRunning && <Action disabled={busy} onPress={() => setOffer(plan)}>Review one-run plan</Action>}
    {offer && !offer.scope.aborted && !offer.owner.aborted && !busy && <PlanConfirmation plan={offer} chatChoice={chatChoice} cancel={() => {
      inference.invalidatePlan();
      setOffer(undefined);
    }} run={(allowed) => {
      setOffer(undefined);
      void inference.runAnalysis(offer, allowed);
    }} />}
    {!!inference.chainStatus && <View ref={status} role="status" aria-live="polite" tabIndex={-1}><Body>{inference.chainStatus}</Body></View>}
    {notice && <Message error={notice.error} detail={notice.detail}>{notice.text}</Message>}
    {inference.chainRunning && <Action variant="secondary" onPress={inference.cancel}>Cancel workflow</Action>}
    {second && draft && <PhotoComparison inline draft={draft} inference={inference} disabled={locked} blocked={blocked} onChat={onChat} />}
  </View>;
}
const styles = StyleSheet.create({ group: { gap: space.m, minWidth: 0 }, step: { gap: space.xs, minWidth: 0 } });
