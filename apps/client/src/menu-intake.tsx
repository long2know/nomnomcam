import { useRef, useState, type ComponentRef, type ReactNode } from "react";
import { StyleSheet, View, type TextInput } from "react-native";
import { ChoiceField } from "./choice-field";
import { NutritionSummary } from "./diary";
import { newDiaryItem, portionQuantity, type ItemFields } from "./draft-editor-state";
import { Field } from "./fields";
import { FoodReferenceMethod, FoodReferenceOptions, ReferenceSource, useFoodReferenceSearch } from "./food-reference-search";
import type { DiaryItemV1, FoodV1, MealMetadataV1 } from "./generated/types.gen";
import { MenuPhotoLookup } from "./menu-photo-lookup";
import { formatPortion } from "./nutrition";
import { space } from "./tokens";
import { Action, Caption, focusInView, Heading, Message } from "./ui";

export type ReferenceDestination = {
  reviewing: boolean;
  dirty: boolean;
  onReplace: (id: string, item: ItemFields) => boolean;
} & ({ row: DiaryItemV1 } | {
  rows: DiaryItemV1[];
  onAdd: (items: ItemFields[], title?: string, metadata?: MealMetadataV1) => boolean;
});

export function UseReference({ destination, disabled, food, quantity, unit, title, metadata, children }: {
  destination: ReferenceDestination; disabled: boolean; food: FoodV1; quantity: string; unit?: string;
  title?: string; metadata?: MealMetadataV1; children?: ReactNode;
}) {
  const [choice, setChoice] = useState<string>();
  const rows = "rows" in destination ? destination.rows : [];
  const row = "row" in destination ? destination.row : rows.find(r => r.id === choice);
  const adding = "onAdd" in destination && (choice === "add" || !choice && !rows.length);
  const blocked = disabled || destination.reviewing || (!adding && (!row || destination.dirty)) ||
    !unit || portionQuantity(quantity) === undefined;
  const use = () => {
    if (blocked) return;
    const item: ItemFields = { ...newDiaryItem(), mode: "lookup", catalog: { food, quantity, unit } };
    if (row) destination.onReplace(row.id, item);
    else if (adding) destination.onAdd([item], title, metadata);
  };
  return <>
    {destination.reviewing ? <Message>Return to the photo or Chat preview and choose Apply or Dismiss before adding or replacing a food.</Message> :
      destination.dirty && <Caption>Save your edits as an unlogged draft before replacing a food.</Caption>}
    {(!!rows.length || !!choice) && <ChoiceField label="Add or replace" value={choice} placeholder="Choose what to change"
      disabled={disabled || destination.reviewing} onChange={setChoice} options={[
        { value: "add", label: "Add a separate food" },
        ...rows.map((r, i) => ({ value: r.id,
          label: `Replace ${i + 1}. ${r.name} · ${formatPortion(r.portion.quantity, r.portion.unit)}${r.included ? "" : " · excluded"}` })),
      ]} />}
    {adding && children}
    {row && <Caption>{`Replaces only ${row.name} and its portion. It stays ${row.included ? "included" : "excluded"}. Nothing is saved or logged.`}</Caption>}
    <Action disabled={blocked} onPress={use}>
      {adding ? "Add as a new food" : !row ? "Choose Add or Replace" :
        food.restaurant ? "Replace this food with listed serving" : "Replace this food with reference"}
    </Action>
  </>;
}

export function MenuIntake({ disabled, destination, research, localFood, localPlace }: {
  disabled: boolean; destination: ReferenceDestination; research?: ReactNode; localFood?: string;
  localPlace?: Pick<MealMetadataV1, "restaurantName" | "locality">;
}) {
  const queryInput = useRef<ComponentRef<typeof TextInput>>(null);
  const local = localFood !== undefined;
  const lookup = useFoodReferenceSearch(false, localFood);
  const [food, setFood] = useState<FoodV1 | null>(null);
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState<string>();
  const selected = (candidate: FoodV1) => candidate.foodId === food?.foodId && candidate.version === food.version;
  const select = (candidate: FoodV1) => {
    if (selected(candidate)) return;
    setFood(candidate);
    setQuantity("");
    setUnit(candidate.servings[0]?.unit);
  };
  const search = () => { if (!disabled) lookup.search(); };
  const heading = local ? "Find a local reference for one food" : "Type or paste a dish name";

  return (
    <View style={styles.group}>
      {!local && lookup.method !== "research" && <MenuPhotoLookup disabled={disabled} selected={food} onSelect={select} onUseName={(name) => {
        lookup.edit(name);
        focusInView(queryInput.current);
      }} />}
      <View style={styles.group} role="group" accessibilityLabel={heading}>
        <Heading level={3}>{heading}</Heading>
        {local ? <Caption>Compare one food, not the whole meal. This searches only your notebook’s catalog, without a model or the web.</Caption> :
          <FoodReferenceMethod lookup={lookup} disabled={disabled} research={!!research} />}
        {lookup.method === "research" ? research : <>
          <Field label={local ? "Local food name" : "Menu dish name"} value={lookup.query} inputRef={queryInput} maxLength={120} editable={!disabled}
            hint="Search local references by dish, preparation, filling or brand. For a long description, try the dish name first."
            onChangeText={text => { if (local) setFood(null); lookup.edit(text); }} onSubmitEditing={search} enterKeyHint="search" />
          <Action variant="secondary" disabled={disabled || !lookup.query.trim() || !!lookup.stage} onPress={search}>
            {local ? "Search local references" : "Search menu names"}
          </Action>
          <FoodReferenceOptions lookup={lookup} selected={food} disabled={disabled} menu onSelect={select} />
        </>}
      </View>
      {food && lookup.method !== "research" && (
        <View style={styles.group} role="group" accessibilityLabel={local ? "Review local reference" : "Review menu reference"}>
          <Heading level={3}>{food.name}</Heading>
          {food.preparation && <Caption>{food.preparation}</Caption>}
          <ReferenceSource food={food} />
          {food.per100Grams && <NutritionSummary title="Catalog nutrition per 100 g" nutrition={food.per100Grams} flat />}
          <ChoiceField label={local ? "Reference amount unit" : "Menu amount unit"} options={food.servings.map(({ label, unit }) => ({ label, value: unit }))}
            value={unit} disabled={disabled} onChange={setUnit} />
          <Field label={local ? "Reference amount eaten" : "Menu amount eaten"} value={quantity} inputMode="decimal" maxLength={16} onChangeText={setQuantity}
            editable={!disabled} hint="Enter the amount you ate. We do not set it from the menu."
            error={quantity && portionQuantity(quantity) === undefined ? "Enter a positive amount up to 10,000 with up to three decimal places." : undefined} />
          <UseReference key={food.foodId} destination={destination} disabled={disabled} food={food} quantity={quantity}
            unit={unit} title={local ? lookup.submitted : undefined} metadata={localPlace}>
            {localPlace && <Caption>Meal details only: {localPlace.restaurantName}{localPlace.locality ? ` · ${localPlace.locality}` : ""}. Not the nutrition source.</Caption>}
          </UseReference>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ group: { gap: space.m } });
