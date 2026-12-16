import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { diaryError } from "./diary-requests";
import { portionQuantity } from "./draft-editor-state";
import { Field } from "./fields";
import type { FoodV1, LookupRestaurantDishData, LookupRestaurantDishResponse, MealMetadataV1, PublicVenueRefV1 } from "./generated/types.gen";
import { MenuIntake, UseReference, type ReferenceDestination } from "./menu-intake";
import { formatNutrition, nutrients } from "./nutrition";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, Body, Caption, Card, Heading, Message } from "./ui";
import { ApiError } from "./web-api";

const route = "/api/v1/restaurants/lookup" satisfies LookupRestaurantDishData["url"];
const stateCodes = new Set(("AL AK AZ AR CA CO CT DC DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO " +
  "MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY").split(" "));

function statedPlace(text: string) {
  // Match the lookup's final city/state suffix only. An “in” inside a restaurant name is not a separator.
  const match = text.match(/^(.+)\s+in\s+(\p{L}[\p{L}\p{M}.'’ -]*(?:,\s*|\s+)([a-z]{2}))\.?$/iu);
  return match && stateCodes.has(match[3].toUpperCase())
    ? { restaurantName: match[1].trim(), locality: match[2] } : { restaurantName: text };
}

const placeKey = (value: string) => value.trim().toLowerCase().replace(/[,\s]+/g, " ");

export type RestaurantIntakeProps = {
  disabled: boolean;
  restaurantName?: string;
  locality?: string;
  branch?: PublicVenueRefV1;
  destination: ReferenceDestination;
  hasMessage: boolean;
  onDescribe: (description: string) => void;
};

export function RestaurantIntake({ disabled, destination, branch, restaurantName = "", locality, hasMessage, onDescribe }: RestaurantIntakeProps) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const [restaurant, setRestaurant] = useState(restaurantName);
  const [dish, setDish] = useState("row" in destination ? destination.row.name : "");
  const [result, setResult] = useState<LookupRestaurantDishResponse>();
  const [error, setError] = useState<string>();
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<FoodV1>();
  const [quantity, setQuantity] = useState("");
  const [metadata, setMetadata] = useState<MealMetadataV1>({});
  const portion = portionQuantity(quantity);
  const serving = selected?.servings.find(({ unit }) => unit === "listed_serving");
  const nutrition = selected?.nutritionPerServing;
  const [chainText, dishText] = [restaurant.trim(), dish.trim()];
  const phrase = !dishText && /\S\s+from\s+\S/i.test(chainText);
  const canSearch = Boolean(phrase || (chainText && dishText && chainText.length <= 120));
  const [foodText, place] = phrase ? chainText.split(/\s+from\s+/i) : [dishText, chainText];
  const stated = statedPlace(place);
  const sameRestaurant = !restaurantName.trim() || placeKey(stated.restaurantName) === placeKey(restaurantName);
  const sameArea = !locality?.trim() || !stated.locality || placeKey(stated.locality) === placeKey(locality);
  const area = !stated.locality && sameRestaurant ? locality : undefined;
  const description = (phrase ? chainText : `I had ${foodText} from ${place}`) + (area ? ` in ${area}` : "");
  // Keep the whole statement for Chat; never send the chain, area or tray as a single food search.
  const localFood = phrase ? foodText.replace(/^(?:I|we)\s+(?:had|ate|ordered)\s+(?:(?:the|an?)\s+)?/i, "")
    .split(/,\s+|\s+with\s+/i)[0] : foodText;
  const dishName = metadata.dishName?.trim();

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
  }, []);
  useEffect(() => {
    clear();
    setRestaurant(restaurantName);
  }, [clear, restaurantName, branch]);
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
    setMetadata({ dishName: food.name, restaurantName: food.restaurant, locality: stated.locality ?? area });
  };

  return (
    <View style={styles.group} role="group" accessibilityLabel="Restaurant dish lookup">
      <Caption>Look up published U.S. menu references. Nothing is added until you choose a matching listing and enter how much you ate.</Caption>
      <Field label="Restaurant or dish from restaurant" hint="Example: Cheeseburger Protein Style from In-N-Out in Kent, WA"
        value={restaurant} maxLength={246} editable={!disabled} onChangeText={(text) => { clear(); setRestaurant(text); }} />
      <Field label="Printed dish name and size" hint="Leave blank if you typed the whole phrase above."
        value={dish} maxLength={120} editable={!disabled} onChangeText={(text) => { clear(); setDish(text); }} />
      <Action variant="secondary" disabled={disabled || searching || !canSearch} onPress={() => void lookup()}>
        Find restaurant nutrition
      </Action>
      {searching && <Message>Searching the offline restaurant catalog…</Message>}
      {error && <Message error>{error}</Message>}
      {result?.match === "no_match" && (
        <>
          <Message>No published match in this snapshot. A branch doesn’t establish nutrition. Try the exact name and size or enter the restaurant’s current nutrition by hand.</Message>
          <Caption>{hasMessage ? "Your unsent Chat message will stay as written." :
            "Review this description in Chat before sending. Chat estimates are not published menu values."}</Caption>
          <Action variant="secondary" disabled={disabled} onPress={() => onDescribe(description)}>Continue in Chat</Action>
          <MenuIntake disabled={disabled} destination={destination} localFood={localFood}
            localPlace={sameRestaurant && sameArea ? { restaurantName: stated.restaurantName, locality: stated.locality ?? area } : undefined} />
        </>
      )}
      {result?.match === "candidates" && (
        <Message>Check the menu title and size against what you ate. These are similar listings, not exact matches.
          {result.hasMore ? " Add more of the printed dish name to narrow the results." : ""}</Message>
      )}
      {result?.match === "exact" && <Message>Matching listing found. Check the name and size before selecting it.</Message>}
      {result?.foods.map((food) => (
        <Card key={`${food.foodId}-${food.version}`}>
          <Heading level={3}>{food.name}</Heading>
          <Body>Published menu listing · {food.restaurant}</Body>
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
            value={quantity} inputMode="decimal" editable={!disabled} onChangeText={setQuantity}
            error={quantity && portion === undefined ? "Enter 0.001 to 10,000, with up to three decimal places." : undefined} />
          {portion !== undefined && nutrition && (
            <Body>{`For the amount eaten: ${nutrients.map(({ key, label, unit }) =>
              `${label}: ${formatNutrition(Math.round(nutrition[key] * Math.round(portion * 1000) / 1000), unit)}`).join(" · ")}`}</Body>
          )}
          <UseReference key={selected.foodId} destination={destination} disabled={disabled} food={selected} quantity={quantity}
            unit={serving.unit} title={dishName && dishName.length <= 120 ? dishName : selected.name} metadata={metadata}>
            <RestaurantMetadataFields value={metadata} onChange={setMetadata} disabled={disabled} />
          </UseReference>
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
