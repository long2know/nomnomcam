import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import { diaryError } from "./diary-requests";
import { newDiaryItem, type ItemFields } from "./draft-editor-state";
import { decimalValue, Field } from "./fields";
import type {
  DiaryManualNutritionInputV1, FoodV1, ReadRecipePhotoData, ReadRecipeTextData, RecipeIngredientMatchV1,
  RecipeIntakeV1, RecipeNutritionV1, RecipeReviewRowV1, RecipeReviewV1, ReviewRecipePortionData,
  SearchRecipeIngredientsData, SearchRecipeIngredientsResponse,
} from "./generated/types.gen";
import { formatNutrition, formatPortion, nutrients, type DisplayNutrition } from "./nutrition";
import { ModelSettings, useModelSettings } from "./model-settings";
import { copilotGuidance, selectionLabel, type InferenceSelection } from "./inference-selection";
import { PhotoPicker, PhotoPreview, supportsPhoto, type PhotoAttachment } from "./photo-picker";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Message } from "./ui";
import { ApiError, type ApiOptions } from "./web-api";

const photoRoute = "/api/v1/inference/recipe-photo" satisfies ReadRecipePhotoData["url"];
const textRoute = "/api/v1/inference/recipe-text" satisfies ReadRecipeTextData["url"];
const searchRoute = "/api/v1/recipes/ingredients" satisfies SearchRecipeIngredientsData["url"];
const reviewRoute = "/api/v1/recipes/review" satisfies ReviewRecipePortionData["url"];

type Props = { disabled: boolean; inline?: boolean; onUse: (items: ItemFields[], title?: string) => void };
type Mode = "photo" | "text" | "manual";
type Row = {
  id: number;
  evidence?: RecipeIngredientMatchV1;
  name: string;
  quantity: string;
  unit: string;
  food: FoodV1 | null;
  manual: boolean;
  nutrition: Record<keyof DisplayNutrition, string>;
};

const emptyNutrition = { kcalMilli: "", carbsMg: "", proteinMg: "", fatMg: "" };
const maxIngredients = 20;
const mass = [
  { value: "g", label: "Grams (g)" }, { value: "kg", label: "Kilograms (kg)" },
  { value: "mg", label: "Milligrams (mg)" }, { value: "oz", label: "Ounces by weight (oz)" },
  { value: "lb", label: "Pounds (lb)" },
];

export function RecipeIntake({ disabled, inline, onUse }: Props) {
  const [open, setOpen] = useState(false);
  if (inline) return <RecipeReader disabled={disabled} onUse={onUse} />;
  return (
    <>
      <Action variant="secondary" selected={open && !disabled} disabled={disabled} onPress={() => setOpen(!open)}>Recipe intake</Action>
      {open && !disabled && <RecipeReader disabled={disabled} onUse={(items, title) => {
        setOpen(false);
        onUse(items, title);
      }} />}
    </>
  );
}

function RecipeReader({ disabled, onUse }: Pick<Props, "disabled" | "onUse">) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const attachment = useRef<PhotoAttachment | null>(null);
  const nextRow = useRef(0);
  const [mode, setMode] = useState<Mode>(supportsPhoto ? "photo" : "text");
  const [photo, setPhoto] = useState<PhotoAttachment | null>(null);
  const [text, setText] = useState("");
  const [extraction, setExtraction] = useState<RecipeIntakeV1>();
  const [rows, setRows] = useState<Row[]>([]);
  const [title, setTitle] = useState("");
  const [made, setMade] = useState("");
  const [eaten, setEaten] = useState("");
  const [review, setReview] = useState<RecipeReviewV1>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<"reading" | "reviewing">();
  const [source, setSource] = useState<InferenceSelection>();
  const models = useModelSettings(() => {
    if (busy === "reading" && source?.provider === "github-copilot") {
      active.current?.abort();
      active.current = null;
      setBusy(undefined);
      setError("GitHub connection changed. Your recipe input is still here.");
    }
  });
  const control = models.forOperation(mode === "photo" ? "recipePhoto" : "recipeText");

  const release = useCallback(() => {
    active.current?.abort();
    active.current = null;
    attachment.current?.release();
    attachment.current = null;
  }, []);
  useEffect(() => release, [release]);

  const newRow = (evidence?: RecipeIngredientMatchV1): Row => ({
    id: ++nextRow.current, evidence, name: evidence?.name ?? "", quantity: "", unit: "",
    food: null, manual: false, nutrition: { ...emptyNutrition },
  });
  const clearReview = () => {
    active.current?.abort();
    active.current = null;
    setBusy(undefined);
    setReview(undefined);
    setError(undefined);
  };
  const clearExtracted = (addManual = false) => {
    clearReview();
    setExtraction(undefined);
    setRows(addManual ? [newRow()] : []);
    setTitle("");
    setMade("");
    setEaten("");
  };
  const clear = (next = mode) => {
    release();
    models.clearConsent();
    setMode(next);
    setPhoto(null);
    setText("");
    setBusy(undefined);
    clearExtracted(next === "manual");
  };
  const changeMode = (next: Mode) => { if (next !== mode) clear(next); };
  const choose = (next: PhotoAttachment | null, message?: string) => {
    clear();
    attachment.current = next;
    setPhoto(next);
    setError(message);
  };
  const run = async <T,>(kind: NonNullable<typeof busy>, path: typeof photoRoute | typeof textRoute | typeof reviewRoute,
    options: ApiOptions, apply: (reply: T) => void) => {
    const controller = new AbortController();
    active.current = controller;
    setBusy(kind);
    try {
      const reply = await privateRequest<T>(path, { ...options, signal: controller.signal });
      if (!controller.signal.aborted) apply(reply);
    } catch (problem) {
      if (!controller.signal.aborted) setError(options.inference?.provider === "github-copilot" && problem instanceof ApiError
        ? copilotGuidance(problem.code, options.inference.source) ?? "GitHub could not read this recipe. Your input is still here; you can also enter ingredients."
        : recipeError(problem, kind));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(undefined);
      }
    }
  };
  const read = () => {
    if (disabled || active.current || mode === "manual" || (mode === "photo" ? !photo : !text.trim())) return;
    const selection = control.take();
    if (!selection) return;
    clearExtracted();
    setSource(selection);
    const body: ReadRecipeTextData["body"] = { text };
    void run<RecipeIntakeV1>("reading", mode === "photo" ? photoRoute : textRoute,
      mode === "photo" && photo ? { ...photo.imageUpload("POST"), inference: selection } : { method: "POST", body, inference: selection }, (reply) => {
        setExtraction(reply);
        setTitle(reply.title ?? "");
        setRows(reply.ingredients.map(newRow));
      });
  };
  const calculate = () => {
    if (disabled || active.current || !rows.length) return;
    clearReview();
    try {
      const body: ReviewRecipePortionData["body"] = {
        portionsMade: quantity(made),
        portionsEaten: quantity(eaten),
        ingredients: rows.map((row, index) => {
          if (!row.name.trim()) throw new Error(`Name ingredient ${index + 1} before calculating.`);
          const base = { name: row.name.trim(), quantity: quantity(row.quantity), unit: row.unit.trim() || null };
          if (row.food) return { ...base, foodId: row.food.foodId, foodVersion: row.food.version };
          if (row.manual) return { ...base, manualPerUnit: toManual(row.nutrition) };
          return { ...base, quantity: null, unit: null };
        }),
      };
      if (body.portionsMade !== null && body.portionsEaten !== null && body.portionsEaten > body.portionsMade)
        throw new Error("The number of portions eaten cannot exceed the batch.");
      void run<RecipeReviewV1>("reviewing", reviewRoute, { method: "POST", body }, setReview);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Check the entered quantities.");
    }
  };
  const update = (index: number, patch: Partial<Row>) => {
    clearReview();
    setRows((current) => current.map((row, i) => i === index ? { ...row, ...patch } : row));
  };
  const usePortion = () => {
    if (disabled || active.current || !review?.readyToUse) return;
    const items = review.rows.flatMap((row) => {
      const saved = asDraftItem(row);
      return saved ? [saved] : [];
    });
    if (items.length === rows.length && items.length) onUse(items, title.trim() || undefined);
  };
  const rowInputs = mode === "manual" || !!extraction?.ingredients.length;
  const locked = disabled || !!busy;
  return (
    <View role="group" accessibilityLabel="Review one recipe" style={styles.group}>
      <Caption>Crop to the title and ingredient list of one recipe. Only Read recipe sends your photo or pasted text to your private server and selected model. Calculation and ingredient lookup don’t use a model. Clear or close to remove your input and review.</Caption>
      <ActionGroup>
        {supportsPhoto && <Action variant="secondary" selected={mode === "photo"} disabled={disabled} onPress={() => changeMode("photo")}>Recipe photo</Action>}
        <Action variant="secondary" selected={mode === "text"} disabled={disabled} onPress={() => changeMode("text")}>Paste recipe text</Action>
        <Action variant="secondary" selected={mode === "manual"} disabled={disabled} onPress={() => changeMode("manual")}>Enter ingredients</Action>
      </ActionGroup>
      {mode === "photo" && (
        <>
          <PhotoPicker purpose="recipe" hasPhoto={!!photo} disabled={locked} onChoose={choose} onClear={() => choose(null)}
            onReplacing={() => models.clearConsent()} />
          {photo && <PhotoPreview purpose="recipe" photo={photo} compact={false} onError={() => choose(null, "This recipe photo could not be previewed.")} />}
        </>
      )}
      {mode === "text" && (
        <Field label="Recipe text" hint="Paste one ingredient list (up to 3,000 characters)." maxLength={3000} multiline
          value={text} editable={!locked} onChangeText={(value) => { clearExtracted(); models.clearConsent("recipeText"); setText(value); }} />
      )}
      {mode !== "manual" && <ModelSettings key={mode} control={control} disabled={locked} />}
      <ActionGroup>
        {mode !== "manual" && <Action disabled={locked || !control.ready || (mode === "photo" ? !photo : !text.trim())}
          onPress={() => control.request(read, mode === "text" ? `Recipe text: “${text}”.` : undefined)}>Read recipe</Action>}
        <Action variant="secondary" disabled={disabled} onPress={() => { models.reset(); clear(); }}>Clear recipe</Action>
      </ActionGroup>
      {busy && <Message>{busy === "reading" ? source?.provider === "github-copilot" ? "Reading recipe facts with GitHub Copilot…" : "Reading recipe facts locally…" : "Calculating the reviewed portion…"}</Message>}
      {error && <Message error>{error}</Message>}
      {extraction && source && <Caption>{`Recipe reading · ${selectionLabel(source)}`}</Caption>}
      {extraction && (extraction.ingredients.length ? (
        <Caption>{extraction.reportedServings === null ? "The recipe did not report a single readable serving count."
          : `Reported servings: ${extraction.reportedServings}. Enter the number you actually made.`} Check the read text against your recipe.</Caption>
      ) : <Message>No single readable ingredient list was found. Try a tighter crop or enter ingredients yourself.</Message>)}
      {rowInputs && (
        <>
          <Field label="Recipe title" value={title} onChangeText={setTitle} maxLength={120} editable={!locked} />
          <Caption>Choose only a reference with the right preparation (raw, cooked, or otherwise). A volume counts only if the selected reference lists that exact measure. Otherwise weigh the ingredient or enter your own nutrition per measured unit.</Caption>
          {rows.map((row, i) => <Ingredient key={row.id} row={row} number={i + 1} disabled={locked} review={review?.rows[i]}
            onChange={(patch) => update(i, patch)} onRemove={() => {
              clearReview();
              setRows((current) => current.filter((entry) => entry.id !== row.id));
            }} />)}
          <Action variant="secondary" disabled={locked || rows.length >= maxIngredients} onPress={() => {
            clearReview();
            setRows([...rows, newRow()]);
          }}>Add recipe ingredient</Action>
          <Field label="Portions made" hint="The total number of portions in this batch." value={made} inputMode="decimal" maxLength={16}
            onChangeText={(value) => { clearReview(); setMade(value); }} editable={!locked} />
          <Field label="Portions eaten" hint="Your share only; for example, 0.5 for half a portion." value={eaten} inputMode="decimal" maxLength={16}
            onChangeText={(value) => { clearReview(); setEaten(value); }} editable={!locked} />
          <Action onPress={calculate} disabled={locked || !rows.length}>Calculate portions</Action>
        </>
      )}
      {review && (
        <View role="group" accessibilityLabel="Recipe totals" style={styles.group}>
          <Nutrition label="Whole recipe total" value={review.whole} />
          <Nutrition label="Eaten portion total" value={review.eaten} />
          {!review.readyToUse && <Caption>Set both portion counts and a usable amount for every ingredient before adding your share. Remove an ingredient only if it should not be counted.</Caption>}
          {review.readyToUse && Object.values(review.eaten).some((value) => value === null) &&
            <Caption>You can log this meal with missing nutrition. Only known values count toward its subtotal.</Caption>}
          <Action disabled={!review.readyToUse || locked} onPress={usePortion}>Use reviewed portion</Action>
          <Caption>This only adds editable ingredients to your draft, not to the diary. Log the meal separately when it is ready.</Caption>
        </View>
      )}
    </View>
  );
}

function Ingredient({ row, number, disabled, review, onChange, onRemove }: {
  row: Row; number: number; disabled: boolean; review?: RecipeReviewRowV1;
  onChange: (patch: Partial<Row>) => void; onRemove: () => void;
}) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const [results, setResults] = useState<FoodV1[]>();
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => () => active.current?.abort(), []);

  const foods = results ?? (row.name === row.evidence?.name ? row.evidence?.foods : undefined);
  const choices = [
    ...(foods ?? []).map((food) => ({ value: referenceKey(food), label: food.name })),
    { value: "manual", label: "Enter manually (unknown unless supplied)" },
  ];
  const search = async () => {
    if (active.current || disabled || !row.name.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setSearching(true);
    setError(undefined);
    onChange({ food: null, unit: "", manual: false });
    try {
      const body: SearchRecipeIngredientsData["body"] = { query: row.name.trim() };
      const reply = await privateRequest<SearchRecipeIngredientsResponse>(searchRoute, { method: "POST", body, signal: controller.signal });
      if (!controller.signal.aborted) setResults(reply.foods);
    } catch (problem) {
      if (!controller.signal.aborted) setError(diaryError(problem));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setSearching(false);
      }
    }
  };
  const units = row.food ? [...mass, ...row.food.servings.flatMap(({ unit, label, milligramsPerUnit }) =>
    milligramsPerUnit === null || mass.some(({ value }) => unit === value) ? []
      : [{ value: unit, label: `${label} (${formatPortion(milligramsPerUnit / 1000, "g")})` }])] : [];
  return (
    <View role="group" accessibilityLabel={`Recipe ingredient ${number}`} style={styles.group}>
      {row.evidence && <Caption>{`Read: ${row.evidence.name} · ${row.evidence.amount ?? "amount not stated"}${row.evidence.unit ? ` ${row.evidence.unit}` : ""}`}</Caption>}
      <Field label="Ingredient name" value={row.name} maxLength={120} editable={!disabled && !searching}
        onChangeText={(name) => {
          setResults(undefined);
          setError(undefined);
          onChange({ name, food: null, manual: false, unit: "", nutrition: { ...emptyNutrition } });
        }} />
      <Action variant="secondary" disabled={disabled || searching || !row.name.trim()} onPress={() => void search()}>Search USDA references</Action>
      {searching && <Caption>Searching references…</Caption>}
      {error && <Message error>{error}</Message>}
      {foods?.length === 0 && <Caption>No USDA reference matched. Edit the name to search again, or enter your own measurement and nutrition.</Caption>}
      <ChoiceField label="Ingredient reference or manual entry" options={choices}
        value={row.food ? referenceKey(row.food) : row.manual ? "manual" : undefined} disabled={disabled || searching}
        placeholder="Choose a reference or enter manually" onChange={(value) => onChange({
          food: foods?.find((food) => referenceKey(food) === value) ?? null, manual: value === "manual", unit: "",
        })} />
      {row.food && <Caption>{row.food.preparation ? `${row.food.preparation} · ` : ""}
        <Link href={row.food.source.url} target="_blank" rel="noreferrer">{row.food.source.dataset} · {row.food.foodId} · v{row.food.version}</Link>
      </Caption>}
      <Field label="Whole-recipe amount" value={row.quantity} inputMode="decimal" maxLength={16}
        editable={!disabled && !searching} onChangeText={(value) => onChange({ quantity: value })} />
      {row.food && <ChoiceField label="Amount unit" options={units} value={row.unit || undefined} placeholder="Choose the measured unit"
        disabled={disabled || searching} onChange={(value) => onChange({ unit: value ?? "" })} />}
      {row.manual && (
        <>
          <Field label="Amount unit" hint="Use g for grams, or name the unit you measured." value={row.unit} maxLength={32}
            editable={!disabled && !searching} onChangeText={(unit) => onChange({ unit })} />
          <Caption>Enter nutrition for one measured unit. Leave unknown values blank; enter 0 only for a known zero.</Caption>
          {nutrients.map(({ key, label, unit }) => <Field key={key} label={`${label} per unit (${unit})`}
            value={row.nutrition[key]} inputMode="decimal" maxLength={16} editable={!disabled && !searching}
            onChangeText={(value) => onChange({ nutrition: { ...row.nutrition, [key]: value } })} />)}
        </>
      )}
      {review && (
        <>
          <Nutrition label="Whole ingredient" value={review.whole.nutrition} measure={review.whole} />
          <Nutrition label="Eaten ingredient" value={review.eaten.nutrition} measure={review.eaten} portion={review.item?.portion} />
          {review.issue && <Caption>{issues[review.issue]}</Caption>}
        </>
      )}
      <Action variant="secondary" disabled={disabled} onPress={onRemove}>Remove ingredient</Action>
    </View>
  );
}

const issues: Record<NonNullable<RecipeReviewRowV1["issue"]>, string> = {
  measure_ingredient: "Choose a reference or manual entry, then set the measured amount and unit.",
  unsupported_unit: "This reference does not document that volume or size. Choose a matching unit or weigh the ingredient.",
  measure_out_of_range: "Use a measurable quantity, no more than 10,000 g for one reference ingredient.",
  share_too_small: "The eaten amount is below the diary’s precision for this unit and was not rounded to zero.",
};

function Nutrition({ label, value, measure, portion }: {
  label: string; value: DisplayNutrition; measure?: RecipeNutritionV1; portion?: { quantity: number; unit: string };
}) {
  const amount = measure?.weightMg != null ? formatPortion(measure.weightMg / 1000, "g")
    : portion ? formatPortion(portion.quantity, portion.unit) : undefined;
  return (
    <View role="group" accessibilityLabel={label} style={styles.summary}>
      <Body>{label}{amount ? ` · ${amount}` : ""}</Body>
      <Caption>{nutrients.map(({ key, label, unit }) => `${label}: ${formatNutrition(value[key], unit)}`).join(" · ")}</Caption>
    </View>
  );
}

function referenceKey(food: FoodV1) {
  return `${food.foodId}:${food.version}`;
}

function asDraftItem({ food, item }: RecipeReviewRowV1): ItemFields | undefined {
  if (!item) return;
  const fields = newDiaryItem();
  const { unit, quantity } = item.portion;
  const portion = { unit, quantity: String(quantity) };
  if (food) return { ...fields, mode: "lookup", catalog: { ...portion, food } };
  const { kcalMilli, carbsMg, proteinMg, fatMg } = item.manualPerUnit ?? {};
  const field = (value: number | null | undefined) => value == null ? "" : String(value / 1000);
  return { ...fields, manual: { ...portion, name: item.name ?? "", calories: field(kcalMilli), carbs: field(carbsMg),
    protein: field(proteinMg), fat: field(fatMg) } };
}

function quantity(input: string): number | null {
  if (!input.trim()) return null;
  const fraction = /^(?:(\d+)\s+)?(\d+)\/(\d+)$/.exec(input.trim());
  const value = fraction ? Number(fraction[1] ?? 0) + Number(fraction[2]) / Number(fraction[3]) : decimalValue(input);
  if (value === undefined || !Number.isFinite(value) || value <= 0 || value > 10_000 ||
      Math.abs(value * 1000 - Math.round(value * 1000)) >= 0.000001) {
    throw new Error("Enter positive amounts up to 10,000 with up to three decimal places (for example 0.5).");
  }
  return Number(value.toFixed(3));
}

function toManual(fields: Row["nutrition"]): DiaryManualNutritionInputV1 {
  const result: DiaryManualNutritionInputV1 = {};
  for (const { key } of nutrients) {
    const text = fields[key].trim();
    if (!text) continue;
    const value = decimalValue(text);
    if (value === undefined || value > 100_000 || Math.abs(value * 1000 - Math.round(value * 1000)) >= 0.000001)
      throw new Error("Manual nutrition must be between 0 and 100,000 with up to three decimal places.");
    result[key] = Math.round(value * 1000);
  }
  return result;
}

function recipeError(error: unknown, kind: "reading" | "reviewing") {
  if (error instanceof ApiError) {
    if (error.code === "ai_invalid_output") return "The local model couldn’t read usable recipe facts. Try one clear ingredient list or enter the ingredients yourself.";
    if (error.status === 503 && error.code !== "ai_busy") return "Local recipe reading is unavailable. You can still enter the ingredients yourself.";
    if (error.status === 429 || error.code === "ai_busy") return "Local recipe reading is busy or at its limit. Try again shortly or enter the ingredients yourself.";
    if ([408, 504].includes(error.status)) return "The recipe request timed out. Try again or keep editing manually.";
    if (error.status === 413) return "This recipe input exceeds the limits. Try a smaller crop or a shorter ingredient list.";
    if (kind === "reading" && [415, 422].includes(error.status)) return "Choose one intact still JPEG, PNG or WebP recipe photo.";
    if (kind === "reviewing" && error.status === 422) return "Check all ingredient quantities and units, and make sure your eaten portion is no larger than the batch.";
  }
  return diaryError(error);
}

const styles = StyleSheet.create({ group: { gap: space.m }, summary: { gap: space.xs } });
