import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import { BarcodeCapture } from "./barcode-capture.web";
import type { BarcodeIntakeProps } from "./barcode-intake";
import { normalizeGtin } from "./barcode-normalize";
import { ChoiceField } from "./choice-field";
import { diaryError, queryPath } from "./diary-requests";
import { newDiaryItem } from "./draft-editor-state";
import { decimalValue, Field } from "./fields";
import type { BarcodeLookupV1, LookupBarcodeData } from "./generated/types.gen";
import { formatNutrition, nutrients } from "./nutrition";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, focusInView, Heading, Message } from "./ui";

const route = "/api/v1/foods/barcode" satisfies LookupBarcodeData["url"];
export const supportsBarcode = true;

export function BarcodeIntake({ disabled, inline, onUse }: BarcodeIntakeProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  if (inline) return <BarcodeReader disabled={disabled} onUse={onUse} />;
  return (
    <>
      <Action variant="secondary" disabled={disabled} selected={open} onPress={() => setOpen(!open)}>
        {open ? "Close barcode lookup" : "Scan barcode"}
      </Action>
      {open && !disabled && <BarcodeReader disabled={disabled} onUse={(items) => { setOpen(false); onUse(items); }} />}
    </>
  );
}

function BarcodeReader({ disabled, onUse }: Pick<BarcodeIntakeProps, "disabled" | "onUse">) {
  const { privateRequest } = useSession();
  const active = useRef<AbortController | null>(null);
  const quantityInput = useRef<ComponentRef<typeof TextInput>>(null);
  const [code, setCode] = useState("");
  const [result, setResult] = useState<BarcodeLookupV1>();
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState<string>();
  const [error, setError] = useState<string>();
  const [looking, setLooking] = useState(false);
  const [decoded, setDecoded] = useState(false);
  const abort = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  useEffect(() => abort, [abort]);

  const reset = () => {
    abort();
    setResult(undefined);
    setQuantity("");
    setUnit(undefined);
    setError(undefined);
    setLooking(false);
    setDecoded(false);
  };
  const lookup = async (input: string) => {
    if (disabled || active.current) return;
    reset();
    const gtin = normalizeGtin(input);
    if (!gtin) {
      setError("Enter 8, 12, 13 or 14 barcode digits with a valid check digit. Check the digits printed on the package.");
      return;
    }

    const controller = new AbortController();
    active.current = controller;
    setLooking(true);
    try {
      const query: LookupBarcodeData["query"] = { code: gtin };
      const reply = await privateRequest<BarcodeLookupV1>(queryPath(route, query), { signal: controller.signal });
      if (!controller.signal.aborted) {
        setResult(reply);
        setUnit(reply.match?.food.servings[0]?.unit);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(diaryError(failure));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setLooking(false);
      }
    }
  };

  const match = result?.match;
  const food = match?.food;
  const basis = food?.per100Grams;
  useEffect(() => {
    if (food && !disabled) focusInView(quantityInput.current);
  }, [disabled, food]);
  const amount = decimalValue(quantity);
  const validAmount = amount !== undefined && amount > 0 && amount <= 10_000 && Number(amount.toFixed(3)) === amount;

  return (
    <View style={styles.group} role="group" accessibilityLabel="Packaged food barcode lookup">
      <Caption>Point the camera at one UPC or EAN barcode, choose a barcode photo, or enter its digits.</Caption>
      <Caption>Images stay in this browser. Only the validated code goes to your private NomNomCam server.</Caption>
      <BarcodeCapture disabled={disabled || looking} onStart={reset} onRead={(read) => { setCode(read); setDecoded(true); }} />
      <Field label="Barcode digits" inputMode="numeric" value={code} editable={!disabled}
        onChangeText={(text) => { setCode(text); reset(); }} onSubmitEditing={() => void lookup(code)} enterKeyHint="search" />
      {decoded && <Message>Barcode read on this device. Choose Find product to look it up.</Message>}
      <Action variant="secondary" disabled={disabled || looking || !code.trim()} onPress={() => void lookup(code)}>Find product</Action>
      {looking && <Message>Looking up the exact barcode…</Message>}
      {error && <Message error>{error}</Message>}
      {result && !basis && (
        <Message>No supported packaged label matches this barcode. Try Food lookup by name, or enter the label manually.</Message>
      )}
      {food && match && basis && (
        <View style={styles.group}>
          <Heading level={3}>{food.name}</Heading>
          <Caption>{match.brand} · GTIN {result.gtin}</Caption>
          <Caption>{food.source.publisher} · {food.source.dataset} · {food.foodId} · {food.source.publishedOn} · Version {food.version}</Caption>
          <Caption>Check that the name and label match your package; products can change.</Caption>
          <Caption>USDA label nutrition per 100 g</Caption>
          <View style={styles.nutrition}>
            {nutrients.map(({ key, label, unit }) => (
              <Caption key={key}>{`${label}: ${formatNutrition(basis[key], unit)}`}</Caption>
            ))}
          </View>
          <ChoiceField label="Amount unit" options={food.servings.map((serving) => ({ label: serving.label, value: serving.unit }))}
            value={unit} onChange={setUnit} disabled={disabled} />
          <Field label="Amount eaten" inputMode="decimal" inputRef={quantityInput} value={quantity} onChangeText={setQuantity} editable={!disabled}
            hint="Choose what you ate. We do not set an amount from the package or label serving."
            error={quantity && !validAmount ? "Enter a positive amount up to 10,000 with up to three decimal places." : undefined} />
          <Action disabled={disabled || !validAmount || !unit} onPress={() => {
            if (validAmount && unit) {
              onUse([{ ...newDiaryItem(), mode: "lookup", catalog: { food, quantity, unit } }]);
            }
          }}>Use in draft</Action>
          <Caption>This adds an editable item. It does not save or log the meal.</Caption>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: space.m },
  nutrition: { flexDirection: "row", flexWrap: "wrap", columnGap: space.m, rowGap: space.xs },
});
