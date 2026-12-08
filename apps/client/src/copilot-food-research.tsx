import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, Platform, Text, View } from "react-native";
import { usePalette } from "./appearance";
import { ChoiceField } from "./choice-field";
import { ConfirmationDialog } from "./confirmation-dialog";
import { Field } from "./fields";
import type { ComparePublicFoodReferencesData, ComparePublicFoodReferencesResponse, FindPublicFoodReferencesData,
  FoodResearchCapabilityV1, FoodResearchReferencesV1, GetCopilotModelsResponse, PublicFoodReferenceV1 } from "./generated/types.gen";
import { checkedModels, connectionEvent, connectionFor, connectionHelp, connectionLabel, copilotGuidance, sourceNames, type Connection, type CopilotSource } from "./inference-selection";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Heading, Message, accountHref } from "./ui";
import { ApiError } from "./web-api";

const root = "/api/v1/food-research/copilot" as const;
const kinds = { dish: "Survey dish reference", reference: "Generic food reference", branded: "Branded product" };
const citation = (id: number) => `https://api.nal.usda.gov/fdc/v1/food/${id}?api_key=DEMO_KEY`;
const validQuery = (text: string) => text.length >= 2 && text.length <= 72 && text.split(" ").length <= 8 && /\p{L}/u.test(text) &&
  /^[\p{L}\p{N}][\p{L}\p{M}\p{N}'’,&-]*(?: (?:& )?[\p{L}\p{N}][\p{L}\p{M}\p{N}'’,&-]*)*$/u.test(text) && !/\p{N}{5}/u.test(text);
const bounded = (n: unknown, max: number) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= max;
const material = (r: PublicFoodReferenceV1) => `FDC ${r.id} · ${r.name} · ${kinds[r.kind]}${r.brand ? ` · ${r.brand}` : ""}`;
type Review = { kind: "references"; query: string } | { kind: "compare"; query: string; model: string; evidence: FoodResearchReferencesV1 };

function validEvidence(data: FoodResearchReferencesV1) {
  const refs = data?.references;
  return Array.isArray(refs) && refs.length <= 3 &&
    (refs.length === 0 ? data.reviewTicket === null : typeof data.reviewTicket === "string" && data.reviewTicket.length > 0 && data.reviewTicket.length <= 8192) &&
    refs.every(r => r && Number.isSafeInteger(r.id) && r.id > 0 && r.id <= 2147483647 && r.sourceUrl === citation(r.id) &&
      typeof r.name === "string" && r.name.trim() && r.name.length <= 160 && Object.hasOwn(kinds, r.kind) &&
      (r.brand === null || r.kind === "branded" && typeof r.brand === "string" && r.brand.length <= 80) &&
      (r.serving === null || r.kind === "branded" && r.serving && bounded(r.serving.size, 10000) && r.serving.size > 0 &&
        ["g", "mL"].includes(r.serving.unit) && (r.serving.caloriesKcal === null || bounded(r.serving.caloriesKcal, 100000)) &&
        [r.serving.carbsG, r.serving.proteinG, r.serving.fatG].every(n => n === null || bounded(n, 10000)))) &&
    new Set(refs.map(r => r.id)).size === refs.length;
}

function Reference({ row }: { row: PublicFoodReferenceV1 }) {
  const color = usePalette();
  const label = row.serving;
  const values = label ? [[label.caloriesKcal, "kcal"], [label.proteinG, "g protein"], [label.carbsG, "g carbs"], [label.fatG, "g fat"]]
    .filter(([n]) => n !== null).map(([n, unit]) => `${n} ${unit}`).join(" · ") : "";
  const link = `USDA record · FDC ${row.id} (JSON)`;
  return <View style={{ gap: space.xs }}>
    <Body>{row.name}</Body>
    <Caption>{kinds[row.kind]}{row.brand ? ` · ${row.brand}` : ""}</Caption>
    <Caption>{label ? `Label serving: ${label.size} ${label.unit}${values ? ` · ${values} per serving` : " · no label nutrients reported"}` :
      "No verified serving label. This is not a portion or calorie estimate."}</Caption>
    {Platform.OS === "web" ? <a href={row.sourceUrl} target="_blank" rel="noopener noreferrer" style={{ color: color.brandForeground }}>{link}</a> :
      <Text accessibilityRole="link" style={{ color: color.brandForeground }} onPress={() => void Linking.openURL(row.sourceUrl)}>{link}</Text>}
  </View>;
}

export function CopilotFoodResearch({ disabled }: { disabled: boolean }) {
  const { session, privateEpoch } = useSession();
  return session.kind === "signedIn" && !disabled ? <ResearchSources key={privateEpoch} /> : null;
}

function ResearchSources() {
  const [source, setSource] = useState<CopilotSource>();
  const [generation, reset] = useState(0);
  const scope = useRef(new AbortController());
  const invalidate = useCallback(() => {
    scope.current.abort();
    scope.current = new AbortController();
    reset(v => v + 1);
  }, []);
  useEffect(() => {
    if (typeof window !== "undefined") window.addEventListener(connectionEvent, invalidate);
    return () => { scope.current.abort(); if (typeof window !== "undefined") window.removeEventListener(connectionEvent, invalidate); };
  }, [invalidate]);
  return <View role="group" accessibilityLabel="Research with Copilot" style={{ gap: space.s }}>
    <Heading level={3}>Research with Copilot</Heading>
    <Caption>Choose which connection to check. A public USDA lookup is separate from the optional paid comparison. Changing connection clears the lookup and its approval.</Caption>
    <ActionGroup>{(["notebook", "personal"] as const).map(s =>
      <Action key={s} variant="secondary" selected={s === source} onPress={() => { invalidate(); setSource(s); }}>{sourceNames[s]}</Action>)}</ActionGroup>
    {source && <Panel key={generation} source={source} scope={scope.current.signal} />}
  </View>;
}

function Panel({ source, scope }: { source: CopilotSource; scope: AbortSignal }) {
  const { privateRequest, readCopilotStatus, privateSignal, modelPreferences } = useSession();
  const [connection, setConnection] = useState<Connection>();
  const [capability, setCapability] = useState<FoodResearchCapabilityV1>();
  const [query, setQuery] = useState("");
  const [evidence, setEvidence] = useState<FoodResearchReferencesV1>();
  const [models, setModels] = useState<string[]>();
  const [model, setModel] = useState<string>();
  const [unavailableChoice, setUnavailableChoice] = useState(false);
  const [review, setReview] = useState<Review>();
  const [ranking, setRanking] = useState<number[]>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const run = useCallback(async (action: (signal: AbortSignal) => Promise<void>) => {
    if (active.current || scope.aborted || privateSignal.aborted) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage("");
    const signal = AbortSignal.any([controller.signal, scope, privateSignal]);
    try { await action(signal); }
    catch (e) {
      if (!signal.aborted) setMessage(e instanceof ApiError && copilotGuidance(e.code, source) ||
        (e instanceof ApiError && e.code === "invalid_food_review" ? "This review expired. Look up fresh USDA records." :
          "Research unavailable or the reply could not be verified. No retry, web search or diary change was made."));
    } finally { if (active.current === controller) { active.current = null; setBusy(false); } }
  }, [privateSignal, scope, source]);
  useEffect(() => {
    void run(async signal => {
      const account = await readCopilotStatus(signal);
      signal.throwIfAborted();
      const verified = connectionFor(account, source);
      setConnection(verified);
      const state = await privateRequest<FoodResearchCapabilityV1>(root, { signal, copilotSource: source });
      signal.throwIfAborted();
      if (!state || state.webSearchAvailable !== false || !["ready", "not_connected", "disabled"].includes(state.reason) ||
          state.referenceAvailable !== (state.reason === "ready")) throw new Error();
      setCapability(state);
      if (!verified) setMessage(connectionHelp(account, source));
    });
    return () => { active.current?.abort(); active.current = null; };
  }, [run, privateRequest, readCopilotStatus, source]);

  const name = query.trim();
  const edit = (value: string) => { setQuery(value); setEvidence(undefined); setReview(undefined); setRanking(undefined); setMessage(""); };
  const discover = () => void run(async signal => {
    if (!connection) return;
    const result = await privateRequest<GetCopilotModelsResponse>("/api/v1/account/copilot/models", { signal, copilotSource: source });
    signal.throwIfAborted();
    const ids = checkedModels(result, source).filter(m => m.supportsCompletion).map(m => m.id);
    const last = modelPreferences.get("research", connection);
    const eligible = last && !last.effort && ids.includes(last.id);
    setModel(eligible ? last.id : undefined);
    setUnavailableChoice(!!last && !eligible);
    setModels(ids);
  });
  const dispatch = () => {
    const offer = review;
    setReview(undefined);
    if (!offer || busy || !capability?.referenceAvailable || !connection || offer.query !== name || scope.aborted || privateSignal.aborted) return;
    if (offer.kind === "references") {
      setEvidence(undefined); setRanking(undefined);
      void run(async signal => {
        const body: FindPublicFoodReferencesData["body"] = { publicQuery: offer.query, confirmed: true };
        const result = await privateRequest<FoodResearchReferencesV1>(`${root}/references`, { method: "POST", body, signal, copilotConnection: connection });
        signal.throwIfAborted();
        if (!validEvidence(result)) throw new Error();
        setEvidence(result);
      });
    } else if (offer.evidence === evidence && evidence.reviewTicket && offer.model === model) {
      setRanking(undefined);
      const body: ComparePublicFoodReferencesData["body"] = { reviewTicket: evidence.reviewTicket, model: offer.model, confirmed: true };
      void run(async signal => {
        const result = await privateRequest<ComparePublicFoodReferencesResponse>(`${root}/compare`, { method: "POST", body, signal, copilotConnection: connection });
        signal.throwIfAborted();
        if (!Array.isArray(result?.matches) || result.matches.length > 3 || new Set(result.matches).size !== result.matches.length ||
            !result.matches.every(id => evidence.references.some(r => r.id === id))) throw new Error();
        setRanking(result.matches);
      });
    }
  };
  return <View style={{ gap: space.s }}>
    {connection && <Body>{connectionLabel(connection)}</Body>}
    <Caption>General web search is unavailable for this account/runtime. Look up public USDA records instead, or use local food search.</Caption>
    {connection && capability?.reason === "not_connected" && <Message>{copilotGuidance("copilot_not_connected", source)}</Message>}
    {capability?.reason === "disabled" && <Message>USDA and Copilot research isn’t available for this connection. Ask the notebook operator, or try local food search.</Message>}
    {capability?.referenceAvailable && connection && <>
      <Field label="Public food name, filling or brand" value={query} onChangeText={edit} maxLength={72} editable={!busy}
        hint="Use up to eight words. Don’t include personal names, places, photos, links or meal notes."
        error={query && !validQuery(name) ? "Use a short public food name, not a sentence, URL, or identifying number." : undefined} />
      <Action variant="secondary" disabled={busy || !validQuery(name)} onPress={() => setReview({ kind: "references", query: name })}>Review USDA lookup</Action>
    </>}
    {evidence && (evidence.references.length ? <>
      <Caption>USDA FoodData Central · These records are references, not the food or amount you ate.</Caption>
      {evidence.references.map(row => <Reference key={row.id} row={row} />)}
      {!models && <Action variant="secondary" disabled={busy} onPress={discover}>{`List ${sourceNames[source]} models (no food sent)`}</Action>}
      {unavailableChoice && <Message>Your last comparison model isn’t available on this connection. Choose a listed model before comparing.</Message>}
      {models && (models.length ? <ChoiceField label="Food research Copilot model" value={model}
        options={models.map(id => ({ label: id, value: id }))} placeholder="Choose a GitHub model" disabled={busy}
        onChange={v => {
          if (!connection || scope.aborted || privateSignal.aborted) return;
          modelPreferences.set("research", connection, v ? { id: v } : undefined);
          setModel(v); setUnavailableChoice(false); setRanking(undefined); setReview(undefined);
        }} /> : <Message>No eligible Copilot model is available. You can still read the USDA records.</Message>)}
      {model && <Action disabled={busy} onPress={() => setReview({ kind: "compare", query: name, evidence, model })}>Review Copilot comparison</Action>}
      {ranking && <Message>{ranking.length ? `Possible matches, in Copilot’s order: ${ranking.map(id => `FDC ${id} · ${evidence.references.find(r => r.id === id)!.name}`).join("; ")}. Nothing was added.` :
        "Copilot found no plausible match among these records. Nothing was added."}</Message>}
    </> : <Message>No usable USDA references. Try a different public name or use local search.</Message>)}
    {busy && <Message>Checking…</Message>}
    {message && <Message error>{message}</Message>}
    {((!connection && !!message) || capability?.referenceAvailable === false) && <Action variant="nav" href={accountHref}>Open Account</Action>}
    {review && connection && <ConfirmationDialog open confirmVariant="primary" onCancel={() => setReview(undefined)} onConfirm={dispatch}
      title={review.kind === "references" ? "Send this name to USDA?" : "Send these references to GitHub Copilot?"}
      description={review.kind === "references" ?
        `Public query: “${review.query}”. Only USDA FoodData Central receives this name; the notebook retrieves up to three public records. No photos, diary data or Copilot credits are used. A later comparison would use ${connectionLabel(connection)} only if you approve it.` :
        `${connectionLabel(connection)} · ${review.model} will receive “${review.query}” and only these USDA candidate fields:\n\n${review.evidence.references.map(material).join("\n")}\n\nThis may use Copilot credits. No photo, diary, new search or automatic entry.`}
      confirmLabel={review.kind === "references" ? "Send name to USDA" : "Send comparison to Copilot"} />}
  </View>;
}
