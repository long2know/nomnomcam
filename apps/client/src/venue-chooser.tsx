import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import type { ItemFields } from "./draft-editor-state";
import { Field } from "./fields";
import type { DiaryDocumentV1, MealMetadataV1, PublicVenueRefV1, SearchPublicVenuesData, SearchPublicVenuesResponse, VenuePointV1, VenueSearchInputV1 } from "./generated/types.gen";
import { formatPortion } from "./nutrition";
import { RestaurantIntake } from "./restaurant-intake";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, Heading, Message } from "./ui";
import { VenueAttribution, VenuePins } from "./venue-display";

export function VenueChooser({ document, metadata: meta, nearbyPoint, disabled, canPreview, canReplace, onPreview, onReplace }: {
  document?: DiaryDocumentV1; metadata?: MealMetadataV1 | null; nearbyPoint?: () => VenuePointV1 | undefined; disabled: boolean; canPreview: boolean; canReplace: boolean;
  onPreview: (placeId: string | null) => void; onReplace: (id: string, item: ItemFields) => boolean;
}) {
  const { privateRequest } = useSession();
  const [open, setOpen] = useState(false);
  const [area, setArea] = useState(meta?.locality ?? "");
  const [name, setName] = useState(meta?.restaurantName ?? "");
  const [menu, setMenu] = useState(false);
  const [rowId, setRowId] = useState<string>();
  const [result, setResult] = useState<SearchPublicVenuesResponse>();
  const [chosen, setChosen] = useState<PublicVenueRefV1>();
  const [pins, setPins] = useState(false);
  const [fromPhoto, setFromPhoto] = useState(false);
  const [error, setError] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  const clear = () => {
    active.current?.abort(); active.current = null;
    setResult(undefined); setChosen(undefined); setPins(false); setFromPhoto(false); setWaiting(false); setError(false);
  };
  const search = async (target: VenueSearchInputV1) => {
    if (disabled || active.current) return;
    clear(); setOpen(true); setWaiting(true);
    const request = new AbortController();
    active.current = request;
    try {
      const body: VenueSearchInputV1 = { ...target, ...(name.trim() ? { name: name.trim() } : {}) };
      const answer = await privateRequest<SearchPublicVenuesResponse>("/api/v1/venues/search" satisfies SearchPublicVenuesData["url"],
        { method: "POST", body, signal: request.signal });
      if (!request.signal.aborted) { setFromPhoto("point" in target); setResult(answer); }
    } catch { if (!request.signal.aborted) setError(true); }
    finally { if (active.current === request) { active.current = null; setWaiting(false); } }
  };
  const row = document?.items.find(i => i.id === rowId);
  return <View style={styles.stack} role="group" accessibilityLabel="Optional venue and menu">
    <ActionGroup>
      <Action variant="nav" expanded={open} onPress={() => { if (open) clear(); setOpen(!open); }}>Find a venue</Action>
      {nearbyPoint && !area.trim() && <Action variant="secondary" disabled={disabled || waiting}
        onPress={() => { const point = nearbyPoint(); if (point) void search({ point }); }}>Near this photo</Action>}
      {!!document?.items.length && <Action variant="nav" expanded={menu} onPress={() => setMenu(!menu)}>Check a published menu</Action>}
    </ActionGroup>
    {nearbyPoint && !area.trim() && <Caption>Near this photo sends its embedded location only to this notebook’s offline place index. It does not use your current location or contact a model.</Caption>}
    {open && <>
      <Heading level={3}>Find a public restaurant</Heading>
      <Caption>These fields search the installed local index. A typed area replaces the photo location. To change the meal’s stated locality, say so in Chat or edit Meal details.</Caption>
      <Field label="City, area or ZIP" value={area} maxLength={120} editable={!disabled}
        onChangeText={value => { clear(); setArea(value); }} />
      <Field label="Filter by restaurant name" value={name} maxLength={120} editable={!disabled}
        onChangeText={value => { clear(); setName(value); }} />
      <Action variant="secondary" disabled={disabled || waiting || !area.trim()} onPress={() => void search({ area: area.trim() })}>Search this area</Action>
      {waiting && <Message>Searching the local place index…</Message>}
      {error && <Message error>The notebook couldn’t search its place index. Your draft is unchanged.</Message>}
      {result && <View style={styles.stack} role="group" accessibilityLabel="Public venue matches">
        <Caption>{result.coverage} · Partial offline coverage</Caption>
        <VenueAttribution />
        {result.status !== "matches" && <Message>{result.status === "outside_coverage" ? "This area is outside the installed coverage." :
          "No matching restaurant in this local snapshot."} You can still type the restaurant and locality yourself.</Message>}
        {result.venues.map((hit, i) => <View style={styles.stack} key={hit.venue.placeId}>
          <Body>{i + 1}. {hit.venue.label} · {hit.venue.locality}</Body>
          {hit.publicAddress && <Caption>{hit.publicAddress}</Caption>}
          {hit.approximateDistanceMeters !== undefined && <Caption>Within about {hit.approximateDistanceMeters.toLocaleString()} m</Caption>}
          <Action variant="secondary" selected={chosen?.placeId === hit.venue.placeId} disabled={disabled}
            label={`Choose ${hit.venue.label}, ${hit.publicAddress ?? hit.venue.locality}`} onPress={() => setChosen(hit.venue)}>Choose this branch</Action>
        </View>)}
        {result.hasMore && <Caption>More branches match. Narrow the name or area.</Caption>}
        <Action variant="nav" disabled={disabled} onPress={clear}>None of these</Action>
        {result.venues.some(hit => hit.publicPoint) && <Action variant="nav" expanded={pins}
          onPress={() => setPins(!pins)}>{pins ? "Hide local pins" : "Show local pins"}</Action>}
        {pins && <VenuePins hits={result.venues} capture={fromPhoto ? nearbyPoint?.() : undefined} />}
      </View>}
      {chosen && <>
        <Body>Selected: {chosen.label} · {chosen.locality}</Body>
        {!canPreview && <Caption>Start a meal description, analyze a photo or save your manual edits to an unlogged draft before previewing a venue.</Caption>}
        <Action disabled={disabled || !canPreview} onPress={() => onPreview(chosen.placeId)}>Review selected venue</Action>
      </>}
      {meta?.venue && <>
        <Body>Current public venue: {meta.venue.label} · {meta.venue.locality}</Body><VenueAttribution />
        <Action variant="secondary" disabled={disabled || !canPreview} onPress={() => onPreview(null)}>Clear selected venue</Action>
      </>}
    </>}
    {menu && !!document?.items.length && <>
      <Heading level={3}>Check one food against published menu data</Heading>
      <Caption>Choose the existing food to replace and enter the listed servings you actually ate. Similar names are not an exact match.</Caption>
      <ChoiceField label="Meal food to match" value={rowId} placeholder="Choose an existing food" disabled={disabled}
        options={document.items.map(i => ({ value: i.id, label: `${i.name} · ${formatPortion(i.portion.quantity, i.portion.unit)}` }))} onChange={setRowId} />
      {row && <RestaurantIntake key={row.id} disabled={disabled}
        matching={{ restaurant: meta?.restaurantName || meta?.venue?.label || "", dish: row.name, canUse: canReplace }}
        onUse={([item]) => onReplace(row.id, item)} />}
    </>}
  </View>;
}

const styles = StyleSheet.create({ stack: { minWidth: 0, gap: space.s } });
