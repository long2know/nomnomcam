import { FieldLayout } from "./fields";
import { Action, ActionGroup } from "./ui";

export type ChoiceFieldProps<Value extends string> = {
  label: string;
  options: { value: Value; label: string }[];
  value?: Value;
  placeholder?: string;
  onChange: (value: Value | undefined) => void;
  disabled?: boolean;
};

export function ChoiceField<Value extends string>({ label, options, value, placeholder, onChange, disabled }: ChoiceFieldProps<Value>) {
  return (
    <FieldLayout label={label}>
      {() => (
        <ActionGroup>
          {placeholder && <Action variant="secondary" disabled={disabled} selected={!value} onPress={() => onChange(undefined)}>{placeholder}</Action>}
          {options.map((option) => <Action key={option.value} variant="secondary" selected={value === option.value}
            disabled={disabled} onPress={() => onChange(option.value)}>{option.label}</Action>)}
        </ActionGroup>
      )}
    </FieldLayout>
  );
}
