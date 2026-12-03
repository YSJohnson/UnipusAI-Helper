import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

type CopyVariant = 'chip' | 'console' | 'light' | 'ghost';

interface CopyButtonProps {
  value: string;
  label?: string;
  copiedLabel?: string;
  variant?: CopyVariant;
  className?: string;
}

function fallbackCopy(text: string) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.setAttribute('readonly', '');
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  document.body.removeChild(textarea);
}

const BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-full px-2.5 py-1.5 text-[13px] font-medium leading-none transition-colors duration-200 focus-visible:outline-offset-2';

const VARIANTS: Record<CopyVariant, string> = {
  chip: 'border border-hairline bg-[var(--surface-subtle)] text-body hover:bg-[var(--surface)] hover:text-ink',
  console:
    'border border-white/[0.1] bg-white/[0.06] text-white/[0.65] hover:bg-white/[0.1] hover:text-white',
  light:
    'border border-[var(--hairline-strong)] bg-[var(--surface)] text-body hover:border-[var(--accent)] hover:text-accent',
  ghost: 'text-muted hover:bg-[rgba(118,118,128,0.1)] hover:text-ink',
};

export function CopyButton({
  value,
  label = '复制',
  copiedLabel = '已复制',
  variant = 'chip',
  className = '',
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        fallbackCopy(value);
      }
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      try {
        fallbackCopy(value);
        setCopied(true);
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1800);
      } catch {
        setCopied(false);
      }
    }
  };

  const copiedClass =
    variant === 'console'
      ? 'border-[#30d158]/40 bg-[#30d158]/15 text-[#30d158]'
      : 'border-[#34c759]/35 bg-[#34c759]/10 text-[#248a3d]   ';

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={`${BASE} ${copied ? copiedClass : VARIANTS[variant]} ${className}`}
      aria-label={`${copied ? copiedLabel : label}：${value}`}
      aria-live="polite"
    >
      {copied ? (
        <Check className="h-3.5 w-3.5" strokeWidth={2.2} aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
      )}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}
