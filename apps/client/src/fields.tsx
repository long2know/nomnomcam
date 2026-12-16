import { useId, useState, type ComponentRef, type ReactNode, type Ref } from "react";
import { Platform, StyleSheet, Text, TextInput, View, type TextInputProps } from "react-native";
import { createThemedStyles, usePalette } from "./appearance";
import { radius, space, webFocus } from "./tokens";
import { Action, Caption } from "./ui";

type FieldIds = { inputId: string; labelId: string; descriptionId?: string };
type FieldLayoutProps = {
  label: string;
  hint?: string;
  error?: string;
  children: (ids: FieldIds) => ReactNode;
};

export function FieldLayout({ label, hint, error, children }: FieldLayoutProps) {
  const styles = useStyles();
  const id = useId();
  const message = error ?? hint;
  const inputId = `${id}-input`;
  const labelId = `${id}-label`;
  const descriptionId = message ? `${id}-description` : undefined;
  return (
    <View style={styles.field}>
      {Platform.OS === "web"
        ? <label id={labelId} htmlFor={inputId}
            style={{ ...styles.label, fontFamily: "system-ui, sans-serif", lineHeight: "20px" }}>{label}</label>
        : <Text nativeID={labelId} style={styles.label}>{label}</Text>}
      {children({ inputId, labelId, descriptionId })}
      {message && (
        <View nativeID={descriptionId} role={error ? "alert" : undefined}>
          <Caption tone={error ? "error" : "neutral"}>{message}</Caption>
        </View>
      )}
    </View>
  );
}

type FieldProps = Pick<TextInputProps,
  "value" | "onChangeText" | "placeholder" | "inputMode" | "autoComplete" | "autoFocus" | "maxLength" | "editable" | "multiline" |
  "enterKeyHint" | "submitBehavior" | "onSubmitEditing" | "returnKeyType" | "numberOfLines" | "spellCheck" | "autoCorrect"> &
  Omit<FieldLayoutProps, "children"> & { inputRef?: Ref<ComponentRef<typeof TextInput>>; autoGrow?: boolean };

export function Field({ label, hint, error, inputRef, autoComplete = "off", autoGrow, ...input }: FieldProps) {
  const styles = useStyles();
  const color = usePalette();
  const [focused, setFocused] = useState(false);
  const [touched, setTouched] = useState(false);
  const [height, setHeight] = useState(44);
  const shownError = touched ? error : undefined;
  return (
    <FieldLayout label={label} hint={hint} error={shownError}>
      {({ inputId, labelId, descriptionId }) => (
        <TextInput
          {...input}
          ref={inputRef}
          nativeID={inputId}
          accessibilityLabel={label}
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          aria-invalid={Boolean(shownError)}
          autoComplete={autoComplete}
          autoCapitalize="none"
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); setTouched(true); }}
          placeholderTextColor={color.neutralForeground2}
          onContentSizeChange={autoGrow && Platform.OS !== "web" ? (e) => setHeight(Math.max(44, Math.min(140, e.nativeEvent.contentSize.height + 4))) : undefined}
          style={[styles.input, Platform.OS === "web" && !input.multiline && styles.shortField, input.multiline && !autoGrow && styles.multiline, autoGrow && Platform.OS !== "web" && { height },
            input.editable === false && styles.disabled, focused && styles.focus, shownError && styles.invalid]}
        />
      )}
    </FieldLayout>
  );
}

const decimal = new Intl.NumberFormat().formatToParts(1.1).find(({ type }) => type === "decimal")?.value ?? ".";

export function decimalValue(text: string) {
  const normalized = text.trim().replace(decimal, ".");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) return undefined;
  const result = Number(normalized);
  return Number.isFinite(result) ? result : undefined;
}

export function PortionControl({ value, onChange, unit, step = 0.5, disabled }: {
  value: string; onChange: (value: string) => void; unit: string; step?: number; disabled?: boolean;
}) {
  const styles = useStyles();
  const quantity = decimalValue(value);
  const valid = quantity !== undefined && quantity > 0;
  const nudge = (change: number) => {
    if (!valid) return;
    const next = Number((quantity + change).toFixed(6));
    if (Number.isFinite(next) && next > 0) onChange(String(next));
  };
  return (
    <View style={styles.portion} role="group" accessibilityLabel="Portion">
      <View style={styles.quantityField}>
        <Field
          label="Quantity"
          hint={`Serving unit: ${unit}`}
          value={value}
          onChangeText={onChange}
          inputMode="decimal"
          editable={!disabled}
          error={valid ? undefined : "Enter a quantity greater than zero."}
        />
      </View>
      <View style={styles.stepButtons}>
        <Action variant="secondary" label={`Decrease quantity by ${step}`} onPress={() => nudge(-step)} disabled={disabled || !valid || quantity <= step}>−</Action>
        <Action variant="secondary" label={`Increase quantity by ${step}`} onPress={() => nudge(step)} disabled={disabled || !valid}>+</Action>
      </View>
    </View>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  field: { minWidth: 0, gap: space.xs },
  label: { color: color.neutralForeground1, fontSize: 14, fontWeight: "600", lineHeight: 20 },
  input: {
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: space.m,
    paddingVertical: space.s,
    borderWidth: 1,
    borderBottomWidth: 2,
    borderColor: color.fieldStroke,
    borderRadius: radius.medium,
    backgroundColor: color.neutralBackground1,
    color: color.neutralForeground1,
    fontSize: 16,
    lineHeight: 24,
  },
  multiline: { minHeight: 82, textAlignVertical: "top" },
  shortField: { maxWidth: 640 },
  disabled: { color: color.neutralForeground2, backgroundColor: color.neutralBackground2, borderColor: color.subtleStroke },
  invalid: { borderColor: color.dangerForeground },
  focus: { borderColor: color.brandForeground, ...(Platform.OS === "web" && webFocus(color)) },
  portion: { flexDirection: "row", alignItems: "flex-start", gap: space.s },
  quantityField: { flex: 1, minWidth: 72 },
  stepButtons: { flexDirection: "row", gap: space.s, paddingTop: space.xl },
}));
