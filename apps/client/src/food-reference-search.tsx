import { Link } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import { NutritionSummary } from "./diary";
import { diaryError, queryPath } from "./diary-requests";
import { Field } from "./fields";
import { aliasHits, searchTerms, type AliasHit } from "./food-search-terms";
import type { FoodReferenceMatchV1, FoodV1, SearchFoodReferencesData, SearchFoodReferencesResponse, SuggestFoodAliasesData, SuggestFoodAliasesResponse } from "./generated/types.gen";
import { copilotGuidance, selectionLabel, type InferenceSelection } from "./inference-selection";
import { ModelSettings, useModelSettings } from "./model-settings";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, Message } from "./ui";
import { ApiError } from "./web-api";

const route = "/api/v1/foods/references" satisfies SearchFoodReferencesData["url"];
const aliasesRoute = "/api/v1/inference/food-aliases" satisfies SuggestFoodAliasesData["url"];
type Method = "auto" | "catalog" | "research";
type Expansion = { terms: string[]; source: InferenceSelection; hits: AliasHit[]; searched: string[]; automatic: boolean };
type Stage = "catalog" | "model" | "alternate";
const closeMatch = (hit: FoodReferenceMatchV1) => hit.basis !== "broader" && hit.basis !== "default";

export function useFoodReferenceSearch(allowBlank: boolean, localFood?: string) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const [query, setQuery] = useState(localFood ?? "");
  const [submitted, setSubmitted] = useState<string>();
  const [method, setMethod] = useState<Method>(localFood === undefined ? "auto" : "catalog");
  const [publicQuery, setPublicQuery] = useState("");
  const [assistedBy, setAssistedBy] = useState<InferenceSelection>();
  const [lastModel, setLastModel] = useState<InferenceSelection>();
  const [armed, setArmed] = useState(false);
  const [stage, setStage] = useState<Stage>();
  const [value, setValue] = useState<SearchFoodReferencesResponse>();
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState("");
  const [expansion, setExpansion] = useState<Expansion>();
  const cancel = () => {
    active.current?.abort(); active.current = null; setStage(undefined);
  };
  useEffect(() => () => active.current?.abort(), []);
  const models = useModelSettings(() => {
    cancel(); setPublicQuery(""); setArmed(false); setNotice("Model connection changed. No other provider was tried.");
  });
  const control = models.forOperation("aliases");
  const reset = () => {
    cancel(); models.clearConsent(); setSubmitted(undefined); setPublicQuery(""); setAssistedBy(undefined);
    setValue(undefined); setExpansion(undefined); setLastModel(undefined); setError(undefined); setNotice("");
  };
  const edit = (text: string) => { reset(); setQuery(text); };
  const changeMethod = (next: Method) => { reset(); setArmed(false); setMethod(next); };
  const editPublic = (text: string) => { models.clearConsent(); setPublicQuery(text); setNotice(""); };
  const catalog = (term: string, signal: AbortSignal) => privateRequest<SearchFoodReferencesResponse>(
    queryPath(route, { query: term, limit: allowBlank ? undefined : 30 }), { signal });
  const expand = async (automatic: boolean, selection: InferenceSelection, original: string, input: string,
    matches: FoodReferenceMatchV1[], controller: AbortController) => {
    const { signal } = controller;
    setLastModel(selection); setStage("model"); setNotice("");
    try {
      const result = await privateRequest<SuggestFoodAliasesResponse>(aliasesRoute, {
        method: "POST", body: { query: input }, inference: selection, signal,
      });
      signal.throwIfAborted();
      const terms = searchTerms(result.terms, original, input);
      if (!terms.length) { setNotice("No distinct, compatible alternate names were returned. Your original results are unchanged."); return; }
      if (!automatic) { setExpansion({ source: selection, terms, hits: [], searched: [], automatic }); return; }
      setStage("alternate");
      const pages: { term: string; matches: FoodReferenceMatchV1[] }[] = [];
      for (const term of terms) {
        const reply = await catalog(term, signal);
        signal.throwIfAborted();
        pages.push({ term, matches: reply.matches });
      }
      setExpansion({ source: selection, terms, searched: pages.map(page => page.term), automatic,
        hits: aliasHits(pages, original, input, matches, allowBlank ? 20 : 30) });
    } catch (problem) {
      if (!signal.aborted) setNotice(selection.provider === "github-copilot" && problem instanceof ApiError ?
        copilotGuidance(problem.code, selection.source) ?? "Couldn’t complete the alternate lookup. Your previous results are unchanged." :
        "Couldn’t complete the alternate lookup. Your previous results are unchanged.");
    }
  };
  const finish = (controller: AbortController) => {
    if (active.current === controller) { active.current = null; setStage(undefined); }
  };
  const search = async (text = query, source?: InferenceSelection) => {
    const term = text.trim().replace(/\s+/g, " ");
    if ((!allowBlank && !term) || active.current || method === "research") return;
    const auto = !!term && !source && method === "auto" && armed && control.selection?.provider === "ollama";
    if (submitted !== term) reset(); else { models.clearConsent(); setError(undefined); setNotice(""); }
    setAssistedBy(source); setArmed(false); setQuery(text); setSubmitted(term);
    const controller = active.current = new AbortController();
    setStage("catalog");
    try {
      const reply = await catalog(term, controller.signal);
      controller.signal.throwIfAborted();
      setValue(reply); setExpansion(undefined); setLastModel(undefined);
      if (auto && !reply.matches.some(closeMatch))
        await expand(true, { provider: "ollama" }, term, term, reply.matches, controller);
    } catch (problem) {
      if (!controller.signal.aborted) setError(problem);
    } finally { finish(controller); }
  };
  const requestExpansion = (automatic: boolean) => {
    const input = (control.hosted ? publicQuery : submitted)?.trim();
    if (method !== "auto" || !submitted || !input || !value || active.current) return;
    control.request(() => {
      const selection = control.take();
      if (!selection || active.current) return;
      const controller = active.current = new AbortController();
      void expand(automatic, selection, submitted, input, value.matches, controller).finally(() => finish(controller));
    }, `Public query: “${input}”.`);
  };
  return { query, submitted, read: { value, error, loading: stage === "catalog" }, edit, search, method, changeMethod, control, lastModel, limit: allowBlank ? 20 : 30,
    publicQuery, editPublic, assistedBy, armed, setArmed, stage, expansion, notice, requestExpansion,
    stop: () => { cancel(); models.clearConsent(); setNotice("Stopped. Your search and previous results are unchanged."); } };
}

type Lookup = ReturnType<typeof useFoodReferenceSearch>;

export function FoodReferenceMethod({ lookup, disabled, research = false }: { lookup: Lookup; disabled: boolean; research?: boolean }) {
  return <>
    <ChoiceField label="Lookup method" value={lookup.method} disabled={disabled}
      options={[{ value: "auto", label: "Auto · local catalog first" }, { value: "catalog", label: "Local catalog only" },
        ...(research ? [{ value: "research", label: "Published source research" }] : [])]}
      onChange={value => lookup.changeMethod(value as Method)} />
    {lookup.method !== "research" && <Caption>Local search reads food references bundled on your NomNomCam server, not the web.
      {lookup.method === "auto" ? " Auto shows close local matches first. If none fit, you can approve one model turn and up to three local searches." :
        " Catalog only never uses a model."} No Gemini key is needed.</Caption>}
    {lookup.method === "auto" && <>
      <ModelSettings control={lookup.control} disabled={disabled || !!lookup.stage} />
      {!lookup.control.hosted && <Action variant="secondary" selected={lookup.armed} disabled={disabled || !!lookup.stage}
        onPress={() => lookup.setArmed(!lookup.armed)}>If needed, try other names with Ollama on my next search</Action>}
    </>}
  </>;
}

export function FoodReferenceOptions({ lookup, selected, disabled, onSelect, menu = false }: {
  lookup: Lookup; selected: FoodV1 | null; disabled: boolean; menu?: boolean;
  onSelect: (food: FoodV1) => void;
}) {
  const { read, submitted } = lookup;
  const kinds = { prepared: "Prepared food", ingredient: "Ingredient", packaged: "Packaged product", manufacturer: "Manufacturer label" };
  const basis = { name: "Full name", dishAlias: "Dish name / alias", terms: "Matching terms", broader: "Broader alternative", default: "Catalog default" };
  const strong = read.value?.matches.some(closeMatch) ?? false;
  const expansion = lookup.expansion;
  const [hiddenExpansion, setHiddenExpansion] = useState<Expansion>();
  const original = read.value?.matches ?? [];
  const additional = expansion?.automatic && hiddenExpansion !== expansion ? expansion.hits : [];
  const shown = additional.length ? original.slice(0, lookup.limit - additional.length) : original;
  const row = ({ food, match, kind, brand, basis: how }: FoodReferenceMatchV1, via?: string) => {
    const name = kind === "packaged" && brand ? `${brand} · ${food.name}` : food.name;
    return <View key={`${food.foodId}-${food.version}`} style={styles.choice}>
      <Action variant="secondary" disabled={disabled} onPress={() => onSelect(food)}
        selected={food.foodId === selected?.foodId && food.version === selected.version}>
        {menu ? `Select ${name}` : name}
      </Action>
      <Caption>{match === "exactName" && !via ? "Exact name" : "Similar reference"} · {kinds[kind]} · {basis[how]} · {food.source.dataset}
        {via ? ` · Found using “${via}”` : ""}</Caption>
    </View>;
  };
  return (
    <>
      {read.loading && <Message>Searching the food catalog…</Message>}
      {read.error ? <Message error>{diaryError(read.error)}</Message> : null}
      {lookup.stage === "model" && lookup.lastModel && <Message>{`Asking ${selectionLabel(lookup.lastModel)} for search terms…`}</Message>}
      {lookup.stage === "alternate" && <Message>Trying the alternate names in the local catalog…</Message>}
      {lookup.stage && <Action variant="secondary" onPress={lookup.stop}>Cancel lookup</Action>}
      {lookup.notice && <Message>{lookup.notice}</Message>}
      {read.value && <Caption>{lookup.assistedBy ? `Local catalog · Search wording from ${selectionLabel(lookup.assistedBy)}` :
        lookup.lastModel ? "Original local catalog results" : "Local catalog · No model used"}</Caption>}
      {expansion?.automatic && <View style={styles.group}>
        <Caption>{`Local catalog · Search wording from ${selectionLabel(expansion.source)}`}</Caption>
        <Caption>{`Searched locally: ${expansion.searched.join("; ")}. Nothing selected.`}</Caption>
        {expansion.hits.length ? <>
          {additional.map(({ hit, term }) => row(hit, term))}
          <Action variant="nav" disabled={disabled} onPress={() => setHiddenExpansion(additional.length ? expansion : undefined)}>
            {additional.length ? "Show original results only" : "Show alternate results"}</Action>
        </> :
          <Message>No additional compatible references. Edit the search or enter the published label manually.</Message>}
      </View>}
      {read.value && (!read.value.matches.length ? !expansion?.hits.length &&
        <Message>No local reference matched. Try a shorter name, a spelling or the brand, or enter nutrition manually.</Message> : (
          <View style={styles.group}>
            <Caption>Choose a reference only if its food, brand and preparation fit. A similar product may have a different filling or serving.</Caption>
            {shown.map(hit => row(hit))}
          </View>
        ))}
      {lookup.method === "auto" && read.value && submitted && <AliasSuggestions key={submitted}
        lookup={lookup} strong={strong} disabled={disabled} />}
    </>
  );
}

export function ReferenceSource({ food }: { food: FoodV1 }) {
  const label = food.servings.find(({ unit }) => unit === "label_serving");
  return <>
    <Caption>{food.restaurant ? `Published menu listing · ${food.restaurant} · Listed serving, no documented weight` :
      label ? `Packaged label · ${label.label} · Not a restaurant serving` :
        "Generic food reference · An estimate for your meal, not restaurant nutrition"}</Caption>
    <Caption><Link href={food.source.url} target="_blank" rel="noopener noreferrer">{food.source.publisher}</Link>
      {" · "}{food.source.dataset} · {food.foodId} · Version {food.version}
      {food.source.retrievedOn ? ` · Retrieved ${food.source.retrievedOn}` : ""}</Caption>
    {food.nutritionServingWeightMg && food.nutritionPerServing ? <NutritionSummary
      title={`Label nutrition · ${label?.label}`}
      nutrition={food.nutritionPerServing} flat /> : null}
  </>;
}

function AliasSuggestions({ lookup, disabled, strong }: { lookup: Lookup; disabled: boolean; strong: boolean }) {
  const [more, setMore] = useState(false);
  const { control, publicQuery, expansion } = lookup;
  const working = !!lookup.stage;
  const input = (control.hosted ? publicQuery : lookup.submitted || "").trim();
  if (strong && !more) return <Action variant="nav" disabled={disabled} onPress={() => setMore(true)}>
    None of these fit? Try another search name</Action>;
  return <View style={styles.group}>
    <Caption>{strong ? "Try alternative wording" : "No close original match"} · Use one model turn for names, not nutrition.
      Auto tries up to three compatible names locally. No web, additional model turn or diary write.</Caption>
    {control.hosted && <>
      <Field label="Public food query for GitHub" value={publicQuery} maxLength={120} editable={!disabled && !working}
        hint="Enter only a public food name, or copy your search text yourself. Check the exact wording and model before sending."
        onChangeText={lookup.editPublic} />
      <Action variant="secondary" disabled={disabled || working} onPress={() => lookup.editPublic(lookup.submitted ?? "")}>Use this search text</Action>
    </>}
    <Action variant="secondary" disabled={disabled || working || !control.ready || !input}
      onPress={() => lookup.requestExpansion(true)}>Try alternate names automatically</Action>
    <Action variant="nav" disabled={disabled || working || !control.ready || !input}
      onPress={() => lookup.requestExpansion(false)}>{control.hosted ? "Suggest other names with GitHub" : "Suggest other names locally"}</Action>
    {expansion && <>
      <Caption>{`Alternate wording from ${selectionLabel(expansion.source)}. To search just one name:`}</Caption>
      <ActionGroup>{expansion.terms.map(term => <Action key={term} variant="secondary" disabled={disabled || working}
        onPress={() => void lookup.search(term, expansion.source)}>{`Search locally: ${term}`}</Action>)}</ActionGroup>
    </>}
  </View>;
}

const styles = StyleSheet.create({ group: { gap: space.m }, choice: { gap: space.xs } });
