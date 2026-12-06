import type { CSSProperties } from "react";
import type { DateTimeFieldProps } from "./date-time-field";
import { FieldLayout } from "./fields";
import { color, radius, space } from "./tokens";

export function DateTimeField({ kind, label, value, onChange, disabled }: DateTimeFieldProps) {
  return (
    <FieldLayout label={label}>
      {({ labelId }) => (
        <input
          type={kind}
          aria-labelledby={labelId}
          autoComplete="off"
          disabled={disabled}
          style={inputStyle}
          value={value}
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
};
