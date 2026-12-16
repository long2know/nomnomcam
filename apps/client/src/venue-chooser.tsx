import { useEffect, useEffectEvent, useRef, useState, type ComponentRef } from "react";
import { StyleSheet, View, type TextInput } from "react-native";
import { ChoiceField } from "./choice-field";
import type { ItemFields } from "./draft-editor-state";
import { Field } from "./fields";
import type { DiaryDocumentV1, MealMetadataV1, PublicVenueRefV1, SearchPublicVenuesData, SearchPublicVenuesResponse, VenueHitV1, VenuePointV1, VenueSearchInputV1 } from "./generated/types.gen";
import { formatPortion } from "./nutrition";
import { RestaurantIntake } from "./restaurant-intake";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Caption, focusInView, Heading, Message } from "./ui";
import { VenueAttribution, VenuePins } from "./venue-display";

type PickedBranch = Pick<VenueHitV1, "venue" | "publicAddress"> & { signed: boolean };

export function VenueChooser({ document, metadata: meta, revision, reviewing, requestedVenueId, nearbyPoint, disabled, canPreview, hasMessage, onDescribe, onChoose, onPreview, onReplace }: {
  document?: DiaryDocumentV1; metadata?: MealMetadataV1 | null; nearbyPoint?: () => VenuePointV1 | undefined; disabled: boolean; canPreview: boolean;
  hasMessage: boolean; onDescribe: (description: string) => void;
  revision?: number; reviewing: boolean; requestedVenueId?: string; onChoose: (venue: PublicVenueRefV1) => void;
  onPreview: (placeId: string | null) => void; onReplace: (id: string, item: ItemFields) => boolean;
}) {
  const { privateRequest } = useSession();
  const [open, setOpen] = useState(false);
  const [area, setArea] = useState(meta?.locality ?? "");
  const [name, setName] = useState(meta?.restaurantName ?? "");
  const [menu, setMenu] = useState(false);
  const [rowId, setRowId] = useState<string>();
  const [result, setResult] = useState<SearchPublicVenuesResponse>();
  const [picked, setPicked] = useState<PickedBranch>();
  const [pins, setPins] = useState(false);
  const [fromPhoto, setFromPhoto] = useState(false);
  const [error, setError] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const active = useRef<AbortController | null>(null);
  const changeButton = useRef<ComponentRef<typeof View>>(null);
  const filter = useRef<ComponentRef<typeof TextInput>>(null);
  const reopening = useRef(false);
  const chosen = picked && (requestedVenueId === picked.venue.placeId || meta?.venue?.placeId === picked.venue.placeId ||
    !picked.signed && !reviewing && !meta?.venue && meta?.restaurantName === picked.venue.label && meta.locality === picked.venue.locality)
    ? picked : undefined;
  const selected = chosen?.venue ?? meta?.venue;
  useEffect(() => () => { active.current?.abort(); }, []);
  const clear = () => {
    active.current?.abort(); active.current = null;
    setResult(undefined); setPins(false); setFromPhoto(false); setWaiting(false); setError(false);
  };
  const resetSearch = useEffectEvent(() => {
    if (chosen) return; // Keep the clicked branch and its previous matches across its own draft or preview update.
    clear(); setPicked(undefined); setOpen(false);
    setArea(meta?.locality ?? ""); setName(meta?.restaurantName ?? "");
  });
  useEffect(() => { resetSearch(); }, [revision, canPreview, reviewing, meta?.restaurantName, meta?.locality, meta?.venue?.placeId, requestedVenueId]);
  useEffect(() => {
    if (open && reopening.current) { reopening.current = false; focusInView(filter.current); }
    else if (!open && chosen) focusInView(changeButton.current);
  }, [open, chosen]);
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
  const choose = (hit: VenueHitV1) => {
    if (disabled) return;
    const venue = { ...hit.venue }; // Re-selecting a cached hit should also reset an edited menu search.
    setPicked({ venue, publicAddress: hit.publicAddress, signed: reviewing }); setPins(false); setOpen(false);
    setArea(venue.locality); setName(venue.label);
    onChoose(venue);
  };
  const row = document?.items.find(i => i.id === rowId);
  const showNearby = nearbyPoint && !area.trim() && (open || !selected);
  return <View style={styles.stack} role="group" accessibilityLabel="Optional venue and menu">
    {selected && <View role="status" aria-live="polite">
      <Body>Selected: {selected.label} · {selected.locality}{chosen?.publicAddress ? ` · ${chosen.publicAddress}` : ""}</Body>
      {reviewing && <Caption>Working preview · Not applied</Caption>}
      <VenueAttribution />
    </View>}
    <ActionGroup>
      <Action ref={changeButton} variant="nav" expanded={open} onPress={() => {
        if (open) clear();
        reopening.current = !open && !!selected;
        setOpen(!open);
      }}>{selected ? "Change branch" : "Find a venue"}</Action>
      {showNearby && <Action variant="secondary" disabled={disabled || waiting}
        onPress={() => { const point = nearbyPoint(); if (point) void search({ point }); }}>Near this photo</Action>}
      {!!document?.items.length && <Action variant="nav" expanded={menu} onPress={() => setMenu(!menu)}>Check a published menu</Action>}
    </ActionGroup>
    {showNearby && <Caption>Near this photo sends its embedded location only to this notebook’s offline place index. It does not use your current location or contact a model.</Caption>}
    {open && <>
      <Heading level={3}>Find a public restaurant</Heading>
      <Caption>Search the installed local index. A typed area replaces the photo location. Choose a branch to fill the meal’s restaurant and locality.</Caption>
    </>}
    {(open || selected) && <>
      <Field label="City, area or ZIP" value={open ? area : selected?.locality} maxLength={120} editable={open && !disabled}
        onChangeText={value => { clear(); setArea(value); }} />
      <Field inputRef={filter} label="Filter by restaurant name" value={open ? name : selected?.label} maxLength={120} editable={open && !disabled}
        onChangeText={value => { clear(); setName(value); }} />
    </>}
    {open && <>
      <Action variant="secondary" disabled={disabled || waiting || !area.trim()} onPress={() => void search({ area: area.trim() })}>Search this area</Action>
      {waiting && <Message>Searching the local place index…</Message>}
      {error && <Message error>The notebook couldn’t search its place index. Your draft is unchanged.</Message>}
      {result && <View style={styles.stack} role="group" accessibilityLabel="Public venue matches">
        <Caption>{fromPhoto ? "Matches near this photo" : "Area search matches"} · {result.coverage} · Partial offline coverage</Caption>
        <VenueAttribution />
        {result.status !== "matches" && <Message>{result.status === "outside_coverage" ? "This area is outside the installed coverage." :
          "No matching restaurant in this local snapshot."} You can still type the restaurant and locality yourself.</Message>}
        {result.venues.map((hit, i) => <View style={styles.stack} key={hit.venue.placeId}>
          <Body>{i + 1}. {hit.venue.label} · {hit.venue.locality}</Body>
          {hit.publicAddress && <Caption>{hit.publicAddress}</Caption>}
          {hit.approximateDistanceMeters !== undefined && <Caption>Within about {hit.approximateDistanceMeters.toLocaleString()} m</Caption>}
          <Action variant="secondary" selected={selected?.placeId === hit.venue.placeId} disabled={disabled}
            label={`Choose ${hit.venue.label}, ${hit.publicAddress ?? hit.venue.locality}`} onPress={() => choose(hit)}>Choose this branch</Action>
        </View>)}
        {result.hasMore && <Caption>More branches match. Narrow the name or area.</Caption>}
        <Action variant="nav" disabled={disabled} onPress={clear}>None of these</Action>
        {result.venues.some(hit => hit.publicPoint) && <Action variant="nav" expanded={pins}
          onPress={() => setPins(!pins)}>{pins ? "Hide local pins" : "Show local pins"}</Action>}
        {pins && <VenuePins hits={result.venues} capture={fromPhoto ? nearbyPoint?.() : undefined} />}
      </View>}
    </>}
    {!open && chosen && !reviewing && !meta?.venue && (canPreview ?
      <Action disabled={disabled} onPress={() => onPreview(chosen.venue.placeId)}>Review selected venue</Action> :
      <Caption>Restaurant and locality filled in. Nothing saved or logged.</Caption>)}
    {meta?.venue && <Action variant="secondary" disabled={disabled || !canPreview} onPress={() => onPreview(null)}>Clear selected venue</Action>}
    {menu && !!document?.items.length && <>
      <Heading level={3}>Check one food against published menu data</Heading>
      <Caption>Choose the existing food to replace and enter the listed servings you actually ate. Similar names are not an exact match.</Caption>
      <ChoiceField label="Meal food to match" value={rowId} placeholder="Choose an existing food" disabled={disabled}
        options={document.items.map(i => ({ value: i.id, label: `${i.name} · ${formatPortion(i.portion.quantity, i.portion.unit)}` }))} onChange={setRowId} />
      {row && <RestaurantIntake key={`${row.id}-${row.name}`} disabled={disabled} restaurantName={meta?.restaurantName || selected?.label || ""}
        locality={meta?.locality || selected?.locality} branch={chosen?.venue} hasMessage={hasMessage} onDescribe={onDescribe}
        destination={{ row, reviewing, dirty: !canPreview, onReplace }} />}
    </>}
  </View>;
}

const styles = StyleSheet.create({ stack: { minWidth: 0, gap: space.s } });
