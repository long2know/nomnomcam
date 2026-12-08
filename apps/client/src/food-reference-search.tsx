import { Link } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import { NutritionSummary } from "./diary";
import { diaryError, queryPath, useDiaryRead } from "./diary-requests";
import { Field } from "./fields";
import type { FoodV1, SearchFoodReferencesData, SearchFoodReferencesResponse, SuggestFoodAliasesData, SuggestFoodAliasesResponse } from "./generated/types.gen";
import { copilotGuidance, selectionLabel, type InferenceSelection } from "./inference-selection";
import { ModelSettings, useModelSettings } from "./model-settings";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, Message } from "./ui";
import { ApiError } from "./web-api";

const route = "/api/v1/foods/references" satisfies SearchFoodReferencesData["url"];
const aliasesRoute = "/api/v1/inference/food-aliases" satisfies SuggestFoodAliasesData["url"];
type Method = "auto" | "catalog" | "research";

export function useFoodReferenceSearch(allowBlank: boolean) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState<string>();
  const [method, setMethod] = useState<Method>("auto");
  const [publicQuery, setPublicQuery] = useState("");
  const [assistedBy, setAssistedBy] = useState<InferenceSelection>();
  const [rephrasing, setRephrasing] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const models = useModelSettings(() => { setEpoch(i => i + 1); setPublicQuery(""); });
  const control = models.forOperation("aliases");
  const read = useDiaryRead<SearchFoodReferencesResponse>(submitted === undefined ? null :
    queryPath(route, { query: submitted, limit: allowBlank ? undefined : 30 }));
  const clearPrivateContext = () => { models.clearConsent(); setPublicQuery(""); setAssistedBy(undefined); };
  const edit = (value: string) => { clearPrivateContext(); setQuery(value); setSubmitted(undefined); };
  const changeMethod = (value: Method) => { clearPrivateContext(); setSubmitted(undefined); setMethod(value); };
  const editPublic = (text: string) => { models.clearConsent(); setPublicQuery(text); };
  const search = (value = query, source?: InferenceSelection) => {
    const term = value.trim().replace(/\s+/g, " ");
    if ((!allowBlank && !term) || read.loading || method === "research") return;
    clearPrivateContext(); setAssistedBy(source);
    setQuery(value);
    if (submitted === term) read.reload(); else setSubmitted(term);
  };
  return { query, submitted, read, edit, search, method, changeMethod, control, publicQuery, editPublic, assistedBy, epoch, rephrasing, setRephrasing };
}

type Lookup = ReturnType<typeof useFoodReferenceSearch>;

export function FoodReferenceMethod({ lookup, disabled, research = false }: { lookup: Lookup; disabled: boolean; research?: boolean }) {
  return <>
    <ChoiceField label="Lookup method" value={lookup.method} disabled={disabled}
      options={[{ value: "auto", label: "Auto · local catalog first" }, { value: "catalog", label: "Local catalog only" },
        ...(research ? [{ value: "research", label: "Published source research" }] : [])]}
      onChange={value => lookup.changeMethod(value as Method)} />
    {lookup.method !== "research" && <Caption>Local search reads food references bundled on your NomNomCam server, not the web.
      {lookup.method === "auto" ? " Auto tries those first. If there’s no close reference, you can ask the selected model for other names." :
        " Catalog only never uses a model."} No Gemini key is needed.</Caption>}
    {lookup.method === "auto" && <ModelSettings control={lookup.control} disabled={disabled || lookup.rephrasing}
      publicQuery={lookup.control.hosted ? lookup.publicQuery.trim() : undefined} />}
  </>;
}

export function FoodReferenceOptions({ lookup, selected, disabled, onSelect, menu = false }: {
  lookup: Lookup; selected: FoodV1 | null; disabled: boolean; menu?: boolean;
  onSelect: (food: FoodV1) => void;
}) {
  const { read, submitted } = lookup;
  const kinds = { prepared: "Prepared food", ingredient: "Ingredient", packaged: "Packaged product", manufacturer: "Manufacturer label" };
  const basis = { name: "Full name", dishAlias: "Dish name / alias", terms: "Matching terms", broader: "Broader alternative", default: "Catalog default" };
  const strong = read.value?.matches.some(hit => hit.basis !== "broader" && hit.basis !== "default") ?? false;
  return (
    <>
      {read.loading && <Message>Searching the food catalog…</Message>}
      {read.error ? <Message error>{diaryError(read.error)}</Message> : null}
      {read.value && <Caption>{lookup.assistedBy ? `Local catalog · Search wording from ${selectionLabel(lookup.assistedBy)}` :
        "Local catalog · No model used"}</Caption>}
      {read.value && (!read.value.matches.length ?
        <Message>No local reference matched. Try a shorter name, a spelling or the brand, or enter nutrition manually.</Message> : (
          <View style={styles.group}>
            <Caption>Choose a reference only if its food, brand and preparation fit. A similar product may have a different filling or serving.</Caption>
            {read.value.matches.map(({ food, match, kind, brand, basis: how }) => {
              const name = kind === "packaged" && brand ? `${brand} · ${food.name}` : food.name;
              return <View key={`${food.foodId}-${food.version}`} style={styles.choice}>
                <Action variant="secondary" disabled={disabled} onPress={() => onSelect(food)}
                  selected={food.foodId === selected?.foodId && food.version === selected.version}>
                  {menu ? `Select ${name}` : name}
                </Action>
                <Caption>{match === "exactName" ? "Exact name" : "Similar reference"} · {kinds[kind]} · {basis[how]} · {food.source.dataset}</Caption>
              </View>;
            })}
          </View>
        ))}
      {lookup.method === "auto" && read.value && submitted && <AliasSuggestions key={`${submitted}:${lookup.epoch}`}
        lookup={lookup} strong={strong} disabled={disabled} />}
    </>
  );
}

export function ReferenceSource({ food }: { food: FoodV1 }) {
  return <>
    <Caption><Link href={food.source.url} target="_blank" rel="noopener noreferrer">{food.source.publisher}</Link>
      {" · "}{food.source.dataset} · {food.foodId} · Version {food.version}
      {food.source.retrievedOn ? ` · Retrieved ${food.source.retrievedOn}` : ""}</Caption>
    {food.nutritionServingWeightMg && food.nutritionPerServing ? <NutritionSummary
      title={`Label nutrition · ${food.servings.find(({ unit }) => unit === "label_serving")?.label}`}
      nutrition={food.nutritionPerServing} flat /> : null}
  </>;
}

function AliasSuggestions({ lookup, disabled, strong }: { lookup: Lookup; disabled: boolean; strong: boolean }) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const { rephrasing: working, setRephrasing: setWorking } = lookup;
  const [terms, setTerms] = useState<string[]>();
  const [failure, setFailure] = useState<string>();
  const [more, setMore] = useState(false);
  const [source, setSource] = useState<InferenceSelection>();
  const { control, publicQuery } = lookup;
  const input = (control.hosted ? publicQuery : lookup.submitted || "").trim();
  useEffect(() => () => { active.current?.abort(); setWorking(false); }, [setWorking]);
  const suggest = async () => {
    if (disabled || active.current || !input) return;
    const selection = control.take();
    if (!selection) return;
    const controller = new AbortController();
    active.current = controller;
    setSource(selection); setWorking(true); setFailure(undefined); setTerms(undefined);
    try {
      const result = await privateRequest<SuggestFoodAliasesResponse>(aliasesRoute, {
        method: "POST", body: { query: input }, inference: selection, signal: controller.signal,
      });
      if (!controller.signal.aborted) setTerms(result.terms);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(selection.provider === "github-copilot" && error instanceof ApiError ?
        copilotGuidance(error.code) ?? "GitHub didn’t return usable terms. Edit the search or choose a different model." :
        "Local rephrasing wasn’t available or didn’t produce usable terms. Edit the search and try again.");
    } finally {
      if (!controller.signal.aborted) { active.current = null; setWorking(false); }
    }
  };
  if (strong && !more) return <Action variant="nav" disabled={disabled} onPress={() => setMore(true)}>
    None of these fit? Try another search name</Action>;
  return <View style={styles.group}>
    <Caption>{strong ? "Try alternative wording" : "No close local reference"} · Optionally ask the selected model for names,
      not nutrition. Choose a suggested term to retry the local catalog, edit the query yourself or use a published label.</Caption>
    {control.hosted && <Field label="Public food query for GitHub" value={publicQuery} maxLength={120} editable={!disabled && !working}
      hint="Enter only a public food name. Your local search isn’t copied. Confirm the wording and model before sending."
      onChangeText={(text) => { lookup.editPublic(text); setTerms(undefined); setFailure(undefined); }} />}
    <Action variant="secondary" disabled={disabled || working || !control.ready || !input}
      onPress={() => control.request(() => void suggest())}>{control.hosted ? "Suggest other names with GitHub" : "Suggest other names locally"}</Action>
    {working && <Message>Asking the selected model for search terms…</Message>}
    {failure && <Message error>{failure}</Message>}
    {terms && (terms.length ? <>
      <Caption>Suggested wording{source ? ` · ${selectionLabel(source)}` : ""}, not verified foods. Choose a term to search the local catalog.</Caption>
      <ActionGroup>{terms.map(term => <Action key={term} variant="secondary" disabled={disabled}
        onPress={() => lookup.search(term, source)}>{`Search locally: ${term}`}</Action>)}</ActionGroup>
    </> : <Message>No other names suggested. You can still change your search.</Message>)}
  </View>;
}

const styles = StyleSheet.create({ group: { gap: space.m }, choice: { gap: space.xs } });
