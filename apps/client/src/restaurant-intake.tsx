import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { diaryError } from "./diary-requests";
import { newDiaryItem, portionQuantity, type ItemFields } from "./draft-editor-state";
import { Field } from "./fields";
import type { FoodV1, LookupRestaurantDishData, LookupRestaurantDishResponse, MealMetadataV1, PublicVenueRefV1 } from "./generated/types.gen";
import { formatNutrition, nutrients } from "./nutrition";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Card, Heading, Message } from "./ui";
import { ApiError } from "./web-api";

const route = "/api/v1/restaurants/lookup" satisfies LookupRestaurantDishData["url"];

export type RestaurantIntakeProps = {
  disabled: boolean;
  restaurantName?: string;
  matching?: { branch?: PublicVenueRefV1; dish: string; canUse: boolean };
  onUse: (items: ItemFields[], title?: string, metadata?: MealMetadataV1) => boolean | void;
};

export function RestaurantIntake({ disabled, onUse, matching, restaurantName = "" }: RestaurantIntakeProps) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const [restaurant, setRestaurant] = useState(restaurantName);
  const [dish, setDish] = useState(matching?.dish ?? "");
  const [result, setResult] = useState<LookupRestaurantDishResponse>();
  const [error, setError] = useState<string>();
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<FoodV1>();
  const [quantity, setQuantity] = useState("");
  const [metadata, setMetadata] = useState<MealMetadataV1>({});
  const [added, setAdded] = useState(false);
  const portion = portionQuantity(quantity);
  const serving = selected?.servings.find(({ unit }) => unit === "listed_serving");
  const nutrition = selected?.nutritionPerServing;
  const [chainText, dishText] = [restaurant.trim(), dish.trim()];
  const phrase = !dishText && /\S\s+from\s+\S/i.test(chainText);
  const canSearch = Boolean(phrase || (chainText && dishText && chainText.length <= 120));

  useEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.abort();
  }, []);

  const clear = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setSearching(false);
    setResult(undefined);
    setError(undefined);
    setSelected(undefined);
    setQuantity("");
    setMetadata({});
    setAdded(false);
  }, []);
  useEffect(() => {
    clear();
    setRestaurant(restaurantName);
  }, [clear, restaurantName, matching?.branch]);
  const lookup = async () => {
    if (!canSearch || disabled || active.current) return;
    clear();
    const body: LookupRestaurantDishData["body"] = phrase ? { query: chainText } : { restaurant: chainText, dish: dishText };
    const request = new AbortController();
    active.current = request;
    setSearching(true);
    try {
      const answer = await privateRequest<LookupRestaurantDishResponse>(route, { method: "POST", body, signal: request.signal });
      if (active.current === request) setResult(answer);
    } catch (failure) {
      if (active.current === request) setError(failure instanceof ApiError && failure.code === "invalid_request"
        ? "Enter the restaurant and printed dish name, or one “dish from restaurant” phrase." : diaryError(failure));
    } finally {
      if (active.current === request) {
        active.current = null;
        setSearching(false);
      }
    }
  };
  const choose = (food: FoodV1) => {
    setSelected(food);
    setQuantity("");
    setAdded(false);
    setMetadata({ dishName: food.name, restaurantName: food.restaurant });
  };
  const useInDraft = () => {
    if (disabled || matching && !matching.canUse || added || !selected || !serving || portion === undefined) return;
    const item: ItemFields = {
      ...newDiaryItem(), mode: "lookup", catalog: { food: selected, quantity, unit: serving.unit },
    };
    const dishName = metadata.dishName?.trim();
    if (onUse([item], dishName && dishName.length <= 120 ? dishName : selected.name, metadata) !== false) setAdded(true);
  };

  return (
    <View style={styles.group} role="group" accessibilityLabel="Restaurant dish lookup">
      <Caption>Look up published U.S. menu references. Nothing is added until you choose a matching listing and enter how much you ate.</Caption>
      <Field label="Restaurant or dish from restaurant" hint="Example: Cheeseburger Protein Style from In-N-Out"
        value={restaurant} maxLength={246} editable={!disabled} onChangeText={(text) => { clear(); setRestaurant(text); }} />
      <Field label="Printed dish name and size" hint="Leave blank if you typed the whole phrase above."
        value={dish} maxLength={120} editable={!disabled} onChangeText={(text) => { clear(); setDish(text); }} />
      <Action variant="secondary" disabled={disabled || searching || !canSearch} onPress={() => void lookup()}>
        Find restaurant nutrition
      </Action>
      {searching && <Message>Searching the offline restaurant catalog…</Message>}
      {error && <Message error>{error}</Message>}
      {result?.match === "no_match" && (
        <Message>No published match in this snapshot. Try the restaurant’s full name and exact dish or size. If it’s not listed or the recipe changed, enter current nutrition from the restaurant manually.</Message>
      )}
      {result?.match === "candidates" && (
        <Message>Check the menu title and size against what you ate. These are similar listings, not exact matches.
          {result.hasMore ? " Add more of the printed dish name to narrow the results." : ""}</Message>
      )}
      {result?.match === "exact" && <Message>Matching listing found. Check the name and size before selecting it.</Message>}
      {result?.foods.map((food) => (
        <Card key={`${food.foodId}-${food.version}`}>
          <Heading level={3}>{food.name}</Heading>
          <Body>{food.restaurant}</Body>
          <Caption>Nutrition for one listed serving · No documented weight</Caption>
          {food.nutritionPerServing && (
            <Body>{nutrients.map(({ key, label, unit }) =>
              `${label}: ${formatNutrition(food.nutritionPerServing![key], unit)}`).join(" · ")}</Body>
          )}
          <Caption>
            <Link href={food.source.url} target="_blank" rel="noreferrer">{food.source.publisher}</Link>
            {` · Compiled snapshot ${food.source.publishedOn}`}
            {food.source.license && food.source.licenseUrl && (
              <>{" · "}<Link href={food.source.licenseUrl} target="_blank" rel="noreferrer">{food.source.license}</Link></>
            )}
            {" · Adapted to include energy and macros only. Not a current menu or a recipe guarantee."}
          </Caption>
          <Action variant="secondary" selected={selected?.foodId === food.foodId} disabled={disabled}
            label={`Select ${food.name}`} onPress={() => choose(food)}>Select this listing</Action>
        </Card>
      ))}
      {selected && serving && (
        <View style={styles.group} role="group" accessibilityLabel="Selected restaurant serving">
          <Heading level={3}>{`Portion for ${selected.name}`}</Heading>
          <Field label="Listed servings eaten" hint="Use a decimal, such as 0.5 for half a listed serving."
            value={quantity} inputMode="decimal" editable={!disabled && !added} onChangeText={setQuantity}
            error={quantity && portion === undefined ? "Enter 0.001 to 10,000, with up to three decimal places." : undefined} />
          {portion !== undefined && nutrition && (
            <Body>{`For the amount eaten: ${nutrients.map(({ key, label, unit }) =>
              `${label}: ${formatNutrition(Math.round(nutrition[key] * Math.round(portion * 1000) / 1000), unit)}`).join(" · ")}`}</Body>
          )}
          {!matching && <RestaurantMetadataFields value={metadata} onChange={setMetadata} disabled={disabled || added} />}
          {matching && <Caption>{matching.canUse ? `Replaces only ${matching.dish} and its portion in the editable draft. Nothing is saved or logged.` :
            "Apply the working preview or save your edits first. The listing will not be added as a duplicate."}</Caption>}
          <ActionGroup>
            <Action disabled={disabled || added || portion === undefined || !!matching && !matching.canUse}
              onPress={useInDraft}>{matching ? "Replace this food with listed serving" : "Use in draft"}</Action>
            {added && <Message>Added to the editable draft, not logged.</Message>}
          </ActionGroup>
        </View>
      )}
    </View>
  );
}

export function RestaurantMetadataFields({ value, onChange, disabled }: {
  value: MealMetadataV1;
  onChange: (metadata: MealMetadataV1) => void;
  disabled: boolean;
}) {
  return (
    <View style={styles.group} role="group" accessibilityLabel="Restaurant meal details">
      <Caption>Optional notebook details. Changing these does not change the selected nutrition reference.</Caption>
      <Field label="Meal dish name" value={value.dishName ?? ""} maxLength={160} editable={!disabled}
        onChangeText={(dishName) => onChange({ ...value, dishName })} />
      <Field label="Meal restaurant name" value={value.restaurantName ?? ""} maxLength={120} editable={!disabled}
        onChangeText={(restaurantName) => onChange({ ...value, restaurantName, ...(value.venue && { venue: null }) })} />
      <Field label="Meal locality" value={value.locality ?? ""} maxLength={120} editable={!disabled}
        onChangeText={(locality) => onChange({ ...value, locality, ...(value.venue && { venue: null }) })} />
      <Field label="Short meal description" value={value.description ?? ""} maxLength={240} editable={!disabled}
        onChangeText={(description) => onChange({ ...value, description })} />
    </View>
  );
}

const styles = StyleSheet.create({ group: { gap: space.m } });
