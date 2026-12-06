import { Field } from "./fields";

export type DateTimeFieldProps = {
  kind: "date" | "time";
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
};

export function DateTimeField({ kind, label, value, onChange, disabled }: DateTimeFieldProps) {
  return <Field label={label} hint={kind === "date" ? "YYYY-MM-DD" : "HH:MM"} value={value} onChangeText={onChange} editable={!disabled} />;
}
