import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { usePalette } from "./appearance";
import { Field } from "./fields";
import type { FoodResearchProps } from "./food-research";
import type { FoodResearchAvailabilityV1, FoodResearchInputV1, GroundedFoodV1 } from "./generated/types.gen";
import { GroundedFoodDialog, prepareGroundedFood, type PreparedFood } from "./grounded-food-display.web";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, Caption, Heading, Message } from "./ui";
import { ApiError } from "./web-api";

const endpoint = "/api/v1/food-research/google";
const foodName = /^[\p{L}\p{M}\p{Nd}'’&()-]+(?: [\p{L}\p{M}\p{Nd}'’&()-]+){0,9}$/u;
const statusMessage = (error: unknown) => {
  switch (error instanceof ApiError && error.code) {
    case "research_rate_limited": return "This account or server has reached its research limit. Try later or open Google Search.";
    case "research_not_grounded": return "Gemini returned no complete grounded result. Try a different name or open Google Search.";
    case "research_display_unsupported": return "The citations or required Google suggestions could not be verified. No result was displayed.";
    default: return "Gemini research is unavailable. You can still open Google Search or use the local catalog.";
  }
};

export function FoodResearch({ disabled, inline = false }: FoodResearchProps) {
  const { session, privateEpoch } = useSession();
  return session.kind === "signedIn" ? <ResearchPanel key={privateEpoch} disabled={disabled} inline={inline} /> : null;
}

function ResearchPanel({ disabled, inline }: Required<FoodResearchProps>) {
  const { privateRequest } = useSession();
  const colors = usePalette();
  const [open, setOpen] = useState(inline);
  const [query, setQuery] = useState("");
  const [reviewed, setReviewed] = useState("");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<PreparedFood>();
  const statusRequest = useRef<AbortController | null>(null);
  const lookup = useRef<AbortController | null>(null);
  const name = query.trim();
  const valid = name.length >= 2 && name.length <= 80 && /\p{L}/u.test(name) && foodName.test(name);
  const reset = () => {
    statusRequest.current?.abort(); lookup.current?.abort();
    statusRequest.current = lookup.current = null;
    setOpen(inline); setQuery(""); setReviewed(""); setConfigured(null); setConsent(false);
    setBusy(false); setMessage(""); setResult(undefined);
  };
  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => { window.removeEventListener("pagehide", reset); statusRequest.current?.abort(); lookup.current?.abort(); };
  }, [inline]);
  useEffect(() => { if (disabled) reset(); }, [disabled, inline]);
  const review = async () => {
    if (disabled || !valid || busy) return;
    setReviewed(name);
    if (statusRequest.current || configured !== null) return;
    const request = statusRequest.current = new AbortController();
    try {
      const state = await privateRequest<FoodResearchAvailabilityV1>(endpoint, { signal: request.signal });
      if (!request.signal.aborted) setConfigured(state.configured === true);
    } catch { if (!request.signal.aborted) setConfigured(false); }
  };
  const send = async () => {
    if (disabled || lookup.current || !configured || !consent || !valid || name !== reviewed) return;
    const request = lookup.current = new AbortController();
    setBusy(true); setConsent(false); setMessage(""); setResult(undefined);
    try {
      const body: FoodResearchInputV1 = { query: reviewed };
      const data = await privateRequest<GroundedFoodV1>(endpoint, { method: "POST", body, signal: request.signal });
      let prepared: PreparedFood;
      try { prepared = await prepareGroundedFood(data); } catch { throw new ApiError(502, "research_display_unsupported"); }
      if (!request.signal.aborted) setResult(prepared);
    } catch (error) {
      if (!request.signal.aborted) setMessage(statusMessage(error));
    } finally {
      if (lookup.current === request) { lookup.current = null; setBusy(false); }
    }
  };
  if (!open) return <Action variant="secondary" disabled={disabled} onPress={() => setOpen(true)}>Research beyond the local catalog</Action>;
  return <View style={{ gap: space.m }} role="group" accessibilityLabel="Optional public food research">
    <Heading level={3}>Google food research</Heading>
    <Caption>The local catalog needs no model or web search. For this Google lookup, type only a public food, brand or restaurant name. Leave out personal details, meal notes and photos.</Caption>
    <Field label="Public food name" value={query} editable={!busy && !disabled} maxLength={80} spellCheck={false} autoCorrect={false}
      hint="Up to 10 words. Review the exact term before choosing where to send it."
      onChangeText={value => { setQuery(value); setReviewed(""); setConsent(false); setMessage(""); setResult(undefined); }} />
    {!reviewed && <Action variant="secondary" disabled={disabled || !valid} onPress={review}>Review public name</Action>}
    {reviewed && <>
      <Caption>{`Public lookup term: ${reviewed}`}</Caption>
      <a href={`https://www.google.com/search?q=${encodeURIComponent(reviewed)}`} target="_blank" rel="noopener noreferrer"
        referrerPolicy="no-referrer" style={{ color: colors.brandForeground, fontFamily: "system-ui, sans-serif" }}>Open Google Search</a>
      <Caption>Opens Google's own results in a new tab without the diary URL. No app API key or API charges. Google sees a normal browser visit and decides whether to show an AI Overview.</Caption>
      {configured ? <>
        <Heading level={3}>Optional Gemini lookup</Heading>
        <Caption>Google will process this name and retain the grounding prompt and output for 30 days. One request may run multiple billable searches using the operator’s quota. No photo, diary account identifier, notes or saved meal is sent.</Caption>
        <Caption>View the result here only. Nothing is imported or logged. Select a published label or USDA reference separately before using nutrition numbers.</Caption>
        <label style={{ color: colors.neutralForeground1, fontFamily: "system-ui, sans-serif" }}>
          <input type="checkbox" checked={consent} disabled={busy || disabled} onChange={event => setConsent(event.target.checked)} />
          {" "}I am 18 or older and agree to send this public name to Google for this lookup.
        </label>
        <Action variant="secondary" disabled={!consent || busy || disabled} onPress={send}>Send reviewed name to Gemini</Action>
      </> : <Caption>{configured === null ? "Checking this server’s optional Gemini configuration…"
        : "In-app Gemini research is not configured or available. The Google Search link works without it."}</Caption>}
    </>}
    {busy && <Message>Waiting for Google. Closing research discards the result; it may not stop provider charges.</Message>}
    {message && <Message error>{message}</Message>}
    <Action variant="secondary" onPress={reset}>{inline ? "Clear public research" : "Close food research"}</Action>
    {result && <GroundedFoodDialog result={result} onClose={() => setResult(undefined)} />}
  </View>;
}
