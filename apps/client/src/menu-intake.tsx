import { useRef, useState, type ComponentRef } from "react";
import { StyleSheet, View, type TextInput } from "react-native";
import { ChoiceField } from "./choice-field";
import { NutritionSummary } from "./diary";
import { diaryError, foodPath, useDiaryRead } from "./diary-requests";
import { newDiaryItem, type ItemFields } from "./draft-editor-state";
import { decimalValue, Field } from "./fields";
import type { FoodV1, SearchFoodsResponse } from "./generated/types.gen";
import { MenuPhotoLookup } from "./menu-photo-lookup";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, focusInView, Heading, Message } from "./ui";

const menuName = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

export function MenuIntake({ disabled, onUse }: { disabled: boolean; onUse: (items: ItemFields[]) => void }) {
  const queryInput = useRef<ComponentRef<typeof TextInput>>(null);
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState<string>();
  const [food, setFood] = useState<FoodV1 | null>(null);
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState<string>();
  const read = useDiaryRead<SearchFoodsResponse>(submitted === undefined ? null : foodPath({ query: submitted, limit: 30 }));
  const matches = read.value?.foods.filter((candidate) => menuName(candidate.name) === submitted);
  const selected = (candidate: FoodV1) => candidate.foodId === food?.foodId && candidate.version === food.version;
  const select = (candidate: FoodV1) => {
    if (selected(candidate)) return;
    setFood(candidate);
    setQuantity("");
    setUnit(candidate.servings[0]?.unit);
  };
  const editQuery = (text: string) => {
    setQuery(text);
    setSubmitted(undefined);
  };
  const search = () => {
    const name = menuName(query);
    if (!name || disabled || read.loading) return;
    if (submitted === name) read.reload();
    else setSubmitted(name);
  };
  const amount = decimalValue(quantity);
  const validAmount = amount !== undefined && amount > 0 && amount <= 10_000 && Number(amount.toFixed(3)) === amount;

  return (
    <View style={styles.group}>
      <MenuPhotoLookup disabled={disabled} selected={food} onSelect={select} onUseName={(name) => {
        editQuery(name);
        focusInView(queryInput.current);
      }} />
      <View style={styles.group} role="group" accessibilityLabel="Type or paste a dish name">
        <Heading level={3}>Type or paste a dish name</Heading>
        <Field label="Menu dish name" value={query} inputRef={queryInput} maxLength={120} editable={!disabled}
          hint="Search the catalog by dish name. For a long description, try just the dish’s specific name."
          onChangeText={editQuery} onSubmitEditing={search} enterKeyHint="search" />
        <Action variant="secondary" disabled={disabled || !query.trim() || read.loading} onPress={search}>Search menu names</Action>
        {read.loading && <Message>Searching the food catalog…</Message>}
        {read.error ? <Message error>{diaryError(read.error)}</Message> : null}
        {matches && (matches.length ? (
          <ActionGroup>
            {matches.map((candidate) => (
              <Action key={`${candidate.foodId}-${candidate.version}`} variant="secondary"
                disabled={disabled} selected={selected(candidate)} onPress={() => select(candidate)}>{`Select ${candidate.name}`}</Action>
            ))}
          </ActionGroup>
        ) : <Message>No exact catalog name matches. Try a shorter or different name, or choose Manual entry and use nutrition you know.</Message>)}
      </View>
      {food && (
        <View style={styles.group} role="group" accessibilityLabel="Review menu reference">
          <Heading level={3}>{food.name}</Heading>
          <Caption>{food.preparation} · {food.source.publisher} · {food.source.dataset} · {food.foodId} · Version {food.version}</Caption>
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
