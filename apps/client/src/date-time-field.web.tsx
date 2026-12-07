import { useState, type CSSProperties } from "react";
import type { DateTimeFieldProps } from "./date-time-field";
import { FieldLayout } from "./fields";
import { color, radius, space, webFocus } from "./tokens";

export function DateTimeField({ kind, label, value, onChange, disabled }: DateTimeFieldProps) {
  const [focused, setFocused] = useState(false);
  return (
    <FieldLayout label={label}>
      {({ inputId, labelId }) => (
        <input
          id={inputId}
          type={kind}
          aria-labelledby={labelId}
          autoComplete="off"
          disabled={disabled}
          style={focused ? { ...inputStyle, ...webFocus } : inputStyle}
          value={value}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      )}
    </FieldLayout>
  );
}

const inputStyle: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
  minHeight: 44,
  padding: `${space.s}px ${space.m}px`,
  border: `2px solid ${color.fieldStroke}`,
  borderRadius: radius.medium,
  backgroundColor: color.neutralBackground1,
  color: color.neutralForeground1,
  outlineColor: color.focusStroke,
  font: "16px/24px system-ui, sans-serif",
  fontVariantNumeric: "tabular-nums",
};
