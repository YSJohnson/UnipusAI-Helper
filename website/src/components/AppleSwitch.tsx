interface AppleSwitchProps {
  checked: boolean;
  onChange: () => void;
  label: string;
  disabled?: boolean;
  className?: string;
}

/** Site-level iOS-green switch for the light Studio theme. */
export function AppleSwitch({
  checked,
  onChange,
  label,
  disabled = false,
  className = '',
}: AppleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full border transition-colors duration-300 disabled:cursor-not-allowed disabled:opacity-40 ${
        checked
          ? 'border-[#34c759] bg-[#34c759]  '
          : 'border-[var(--hairline-strong)] bg-[rgba(120,120,128,0.2)] '
      } ${className}`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 left-[2px] h-[17px] w-[17px] -translate-y-1/2 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.22),0_0.5px_1px_rgba(0,0,0,0.12)] transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
          checked ? 'translate-x-[16px]' : 'translate-x-0'
        }`}
      />
    </button>
  );
}
