import type { ReactNode } from 'react';
import { ScrollReveal } from './ScrollReveal';

interface SectionHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  titleId?: string;
  align?: 'left' | 'center';
  className?: string;
}

export function SectionHeader({
  title,
  subtitle,
  titleId,
  align = 'left',
  className,
}: SectionHeaderProps) {
  const centered = align === 'center';
  return (
    <ScrollReveal className={className}>
      <div className={`max-w-[900px] ${centered ? 'mx-auto text-center' : ''}`}>
        <h2 id={titleId} className="section-title text-ink">
          {title}
        </h2>
        {subtitle ? (
          <p
            className={`lede mt-4 max-w-[680px] ${
              centered ? 'mx-auto' : ''
            }`}
          >
            {subtitle}
          </p>
        ) : null}
      </div>
    </ScrollReveal>
  );
}
