import { useState } from "react";
import { usePalette } from "./appearance";
import type { ChoiceFieldProps } from "./choice-field";
import { FieldLayout } from "./fields";
import { webField, webFocus } from "./tokens";

export function ChoiceField<Value extends string>({ label, options, value, placeholder, onChange, disabled }: ChoiceFieldProps<Value>) {
  const color = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <FieldLayout label={label}>
      {({ inputId, labelId }) => (
        <select id={inputId} aria-labelledby={labelId} value={value ?? ""} disabled={disabled} onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)} onChange={(event) => onChange(options.find((option) => option.value === event.target.value)?.value)}
          style={{ ...webField(color, disabled), ...(focused && webFocus(color)) }}>
          {placeholder && <option value="">{placeholder}</option>}
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      )}
    </FieldLayout>
  );
}
