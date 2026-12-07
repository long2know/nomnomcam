import type { CSSProperties } from "react";
import { createThemedStyles } from "./appearance";
import type { DateTimeFieldProps } from "./date-time-field";
import { FieldLayout } from "./fields";
import { radius, space } from "./tokens";
import "./date-time-field.css";

export function DateTimeField({ kind, label, value, onChange, disabled }: DateTimeFieldProps) {
  const inputStyle = useInputStyle();
  return (
    <FieldLayout label={label}>
      {({ inputId, labelId }) => (
        <input
          id={inputId}
          type={kind}
          aria-labelledby={labelId}
          autoComplete="off"
          disabled={disabled}
          className="nomnomcam-date-time"
          style={inputStyle}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      )}
    </FieldLayout>
  );
}

const useInputStyle = createThemedStyles((color): CSSProperties => ({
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
}));
