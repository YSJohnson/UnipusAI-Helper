import { Check, Minus } from 'lucide-react';

interface RoundCheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  onToggle: () => void;
  label: string;
  disabled?: boolean;
}

export function RoundCheckbox({
  checked,
  indeterminate = false,
  onToggle,
  label,
  disabled = false,
}: RoundCheckboxProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={label}
      className="wb-roundcheck"
      disabled={disabled}
      onClick={onToggle}
    >
      {indeterminate ? (
        <Minus aria-hidden="true" />
      ) : checked ? (
        <Check aria-hidden="true" />
      ) : null}
    </button>
  );
}

interface ToggleSwitchProps {
  checked: boolean;
  onChange: () => void;
  label: string;
  disabled?: boolean;
}

export function ToggleSwitch({
  checked,
  onChange,
  label,
  disabled = false,
}: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="wb-switch"
      disabled={disabled}
      onClick={onChange}
    />
  );
}
