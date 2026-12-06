import { StyleSheet, View, useWindowDimensions } from "react-native";
import type { EatenAtFields } from "./date-time";
import { DateTimeField } from "./date-time-field";
import { Field, decimalValue } from "./fields";
import { space } from "./tokens";
import { Caption } from "./ui";

export type ManualItemFields = { name: string; calories: string; carbs: string; protein: string; fat: string };

const nutrientFields = [
  { field: "calories", label: "Calories (kcal)" },
  { field: "carbs", label: "Carbs (g)" },
  { field: "protein", label: "Protein (g)" },
  { field: "fat", label: "Fat (g)" },
] as const;

export function EatenAtEditor({ value, onChange, disabled }: { value: EatenAtFields; onChange: (value: EatenAtFields) => void; disabled?: boolean }) {
  return (
    <View style={styles.group}>
      <DateTimeField kind="date" label="Eaten date" value={value.date} onChange={(date) => onChange({ ...value, date })} disabled={disabled} />
      <DateTimeField kind="time" label="Eaten time" value={value.time} onChange={(time) => onChange({ ...value, time })} disabled={disabled} />
    </View>
  );
}

export function ManualItemEditor({ value, onChange, disabled }: { value: ManualItemFields; onChange: (value: ManualItemFields) => void; disabled?: boolean }) {
  const wide = useWindowDimensions().width >= 420;
  return (
    <View style={styles.group}>
      <Field label="Food name" value={value.name} onChangeText={(name) => onChange({ ...value, name })} editable={!disabled} maxLength={160} />
      <Caption>Leave a value blank if it’s unknown. Enter 0 only if it’s zero.</Caption>
      <View style={styles.fieldsGrid}>
        {nutrientFields.map(({ field, label }) => (
          <View key={field} style={[styles.cell, wide && styles.pairedCell]}>
            <Field
              label={label}
              value={value[field]}
              placeholder="Unknown"
              inputMode="decimal"
              editable={!disabled}
              error={value[field].trim() && decimalValue(value[field]) === undefined ? "Enter zero or a positive number." : undefined}
              onChangeText={(next) => onChange({ ...value, [field]: next })}
            />
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: space.m },
  fieldsGrid: { flexDirection: "row", flexWrap: "wrap", gap: space.m },
  cell: { width: "100%", minWidth: 0 },
  pairedCell: { width: "47%", flexGrow: 1 },
});
