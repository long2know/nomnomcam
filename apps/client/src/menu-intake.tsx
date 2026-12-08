import { useRef, useState, type ComponentRef, type ReactNode } from "react";
import { StyleSheet, View, type TextInput } from "react-native";
import { ChoiceField } from "./choice-field";
import { NutritionSummary } from "./diary";
import { newDiaryItem, type ItemFields } from "./draft-editor-state";
import { decimalValue, Field } from "./fields";
import { FoodReferenceMethod, FoodReferenceOptions, ReferenceSource, useFoodReferenceSearch } from "./food-reference-search";
import type { FoodV1 } from "./generated/types.gen";
import { MenuPhotoLookup } from "./menu-photo-lookup";
import { space } from "./tokens";
import { Action, Caption, focusInView, Heading } from "./ui";

export function MenuIntake({ disabled, onUse, research }: { disabled: boolean; onUse: (items: ItemFields[]) => void; research?: ReactNode }) {
  const queryInput = useRef<ComponentRef<typeof TextInput>>(null);
  const lookup = useFoodReferenceSearch(false);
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
  const amount = decimalValue(quantity);
  const validAmount = amount !== undefined && amount > 0 && amount <= 10_000 && Number(amount.toFixed(3)) === amount;

  return (
    <View style={styles.group}>
      {lookup.method !== "research" && <MenuPhotoLookup disabled={disabled} selected={food} onSelect={select} onUseName={(name) => {
        lookup.edit(name);
        focusInView(queryInput.current);
      }} />}
      <View style={styles.group} role="group" accessibilityLabel="Type or paste a dish name">
        <Heading level={3}>Type or paste a dish name</Heading>
        <FoodReferenceMethod lookup={lookup} disabled={disabled} research={!!research} />
        {lookup.method === "research" ? research : <>
          <Field label="Menu dish name" value={lookup.query} inputRef={queryInput} maxLength={120} editable={!disabled}
            hint="Search local references by dish, preparation, filling or brand. For a long description, try the dish name first."
            onChangeText={lookup.edit} onSubmitEditing={search} enterKeyHint="search" />
          <Action variant="secondary" disabled={disabled || !lookup.query.trim() || lookup.read.loading} onPress={search}>Search menu names</Action>
          <FoodReferenceOptions lookup={lookup} selected={food} disabled={disabled} menu onSelect={select} />
        </>}
      </View>
      {food && lookup.method !== "research" && (
        <View style={styles.group} role="group" accessibilityLabel="Review menu reference">
          <Heading level={3}>{food.name}</Heading>
          {food.preparation && <Caption>{food.preparation}</Caption>}
          <ReferenceSource food={food} />
          <Caption>This is a catalog reference, not the restaurant’s nutrition or serving size.</Caption>
          {food.per100Grams && <NutritionSummary title="Catalog nutrition per 100 g" nutrition={food.per100Grams} flat />}
          <ChoiceField label="Menu amount unit" options={food.servings.map(({ label, unit }) => ({ label, value: unit }))}
            value={unit} disabled={disabled} onChange={setUnit} />
          <Field label="Menu amount eaten" value={quantity} inputMode="decimal" maxLength={16} onChangeText={setQuantity}
            editable={!disabled} hint="Enter the amount you ate. We do not set it from the menu."
            error={quantity && !validAmount ? "Enter a positive amount up to 10,000 with up to three decimal places." : undefined} />
          <Action disabled={disabled || !validAmount || !unit} onPress={() => {
            if (validAmount && unit) onUse([{ ...newDiaryItem(), mode: "lookup", catalog: { food, quantity, unit } }]);
          }}>Use menu reference in draft</Action>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ group: { gap: space.m } });
