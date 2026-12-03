const slideLabels = ['首页', '特性', '控分', '题型', '安装', '对比', '问答'];

interface SlideNavDotsProps {
  activeIndex: number;
  onSelect: (index: number) => void;
}

export function SlideNavDots({ activeIndex, onSelect }: SlideNavDotsProps) {
  return (
    <nav
      aria-label="页面章节"
      className="fixed right-4 top-1/2 z-50 hidden -translate-y-1/2 flex-col items-end gap-1 lg:flex xl:right-6"
    >
      {slideLabels.map((label, index) => {
        const active = index === activeIndex;
        return (
          <button
            key={label}
            type="button"
            onClick={() => onSelect(index)}
            aria-label={`前往${label}`}
            aria-current={active ? 'page' : undefined}
            data-active={active || undefined}
            className="group relative flex h-7 items-center justify-end pl-4"
          >
            <span className="pointer-events-none absolute right-6 whitespace-nowrap rounded-md border border-[#111827]/[0.08] bg-white px-2.5 py-1 text-[12px] font-medium text-[#111827] opacity-0 shadow-[0_4px_12px_rgba(17,24,39,0.08)] transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
              {label}
            </span>
            <span
              aria-hidden="true"
              className={`block rounded-full transition-[height,background-color] duration-200 ${
                active
                  ? 'h-5 w-1.5 bg-[#0066FF]'
                  : 'h-1.5 w-1.5 bg-[#CBD5E1] group-hover:bg-[#64748B]'
              }`}
            />
          </button>
        );
      })}
    </nav>
  );
}
