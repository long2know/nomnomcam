import { useState } from "react";
import type { ChoiceFieldProps } from "./choice-field";
import { FieldLayout } from "./fields";
import { color, radius, space } from "./tokens";

export function ChoiceField<Value extends string>({ label, options, value, placeholder, onChange, disabled }: ChoiceFieldProps<Value>) {
  const [focused, setFocused] = useState(false);
  return (
    <FieldLayout label={label}>
      {({ labelId }) => (
        <select aria-labelledby={labelId} value={value ?? ""} disabled={disabled} onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)} onChange={(event) => onChange(options.find((option) => option.value === event.target.value)?.value)}
          style={{ width: "100%", minHeight: 44, padding: `${space.s}px ${space.m}px`,
            fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif', fontSize: 16,
            color: color.neutralForeground1, border: `2px solid ${focused ? color.focusStroke : color.fieldStroke}`,
            borderRadius: radius.medium, background: color.neutralBackground1 }}>
          {placeholder && <option value="">{placeholder}</option>}
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      )}
    </FieldLayout>
  );
}
