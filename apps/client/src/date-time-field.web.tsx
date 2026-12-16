import { usePalette } from "./appearance";
import type { DateTimeFieldProps } from "./date-time-field";
import { FieldLayout } from "./fields";
import { webField } from "./tokens";
import "./date-time-field.css";

export function DateTimeField({ kind, label, value, onChange, disabled }: DateTimeFieldProps) {
  const color = usePalette();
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
          style={{ ...webField(color, disabled), fontVariantNumeric: "tabular-nums" }}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      )}
    </FieldLayout>
  );
}
