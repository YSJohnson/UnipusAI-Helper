import { useState, type CSSProperties } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowUpDown,
  AudioLines,
  BookOpen,
  ListChecks,
  TextCursorInput,
  type LucideIcon,
} from 'lucide-react';
import { questionCategories } from '../data/siteData';
import { handleSpotlightMove } from '../lib/spotlight';
import { EASE } from '../lib/animation';

const CATEGORY_THEME: Record<
  string,
  {
    icon: LucideIcon;
    iconBg: string;
    topBar: string;
    dot: string;
    pillBg: string;
    strategyColor: string;
    spot: string;
    border: string;
    shadow: string;
  }
> = {
  objective: {
    icon: ListChecks,
    iconBg: 'bg-gradient-to-br from-[#0066FF] to-[#3B82F6] text-white shadow-[0_8px_18px_-5px_rgba(0,102,255,0.5)]',
    topBar: 'from-[#0066FF] to-[#38BDF8]',
    dot: 'bg-[#0066FF]',
    pillBg: 'border-[#BFDBFE] bg-[#EFF6FF] text-[#1E40AF]',
    strategyColor: 'text-[#0055DD]',
    spot: 'rgba(0, 102, 255, 0.13)',
    border: 'rgba(0, 102, 255, 0.34)',
    shadow: 'rgba(0, 102, 255, 0.2)',
  },
  fill: {
    icon: TextCursorInput,
    iconBg: 'bg-gradient-to-br from-[#0284C7] to-[#06B6D4] text-white shadow-[0_8px_18px_-5px_rgba(6,182,212,0.5)]',
    topBar: 'from-[#0284C7] to-[#22D3EE]',
    dot: 'bg-[#0891B2]',
    pillBg: 'border-[#A5F3FC] bg-[#ECFEFF] text-[#155E75]',
    strategyColor: 'text-[#0E7490]',
    spot: 'rgba(6, 182, 212, 0.13)',
    border: 'rgba(6, 182, 212, 0.36)',
    shadow: 'rgba(6, 182, 212, 0.2)',
  },
  match: {
    icon: ArrowUpDown,
    iconBg: 'bg-gradient-to-br from-[#F59E0B] to-[#F97316] text-white shadow-[0_8px_18px_-5px_rgba(245,158,11,0.5)]',
    topBar: 'from-[#F59E0B] to-[#FB923C]',
    dot: 'bg-[#F59E0B]',
    pillBg: 'border-[#FDE68A] bg-[#FFFBEB] text-[#92400E]',
    strategyColor: 'text-[#B45309]',
    spot: 'rgba(245, 158, 11, 0.13)',
    border: 'rgba(245, 158, 11, 0.38)',
    shadow: 'rgba(245, 158, 11, 0.2)',
  },
  reading: {
    icon: BookOpen,
    iconBg: 'bg-gradient-to-br from-[#10B981] to-[#14B8A6] text-white shadow-[0_8px_18px_-5px_rgba(16,185,129,0.5)]',
    topBar: 'from-[#10B981] to-[#2DD4BF]',
    dot: 'bg-[#10B981]',
    pillBg: 'border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]',
    strategyColor: 'text-[#047857]',
    spot: 'rgba(16, 185, 129, 0.13)',
    border: 'rgba(16, 185, 129, 0.36)',
    shadow: 'rgba(16, 185, 129, 0.2)',
  },
  media: {
    icon: AudioLines,
    iconBg: 'bg-gradient-to-br from-[#6366F1] to-[#8B5CF6] text-white shadow-[0_8px_18px_-5px_rgba(99,102,241,0.5)]',
    topBar: 'from-[#6366F1] to-[#A78BFA]',
    dot: 'bg-[#6366F1]',
    pillBg: 'border-[#C7D2FE] bg-[#EEF2FF] text-[#3730A3]',
    strategyColor: 'text-[#4338CA]',
    spot: 'rgba(99, 102, 241, 0.13)',
    border: 'rgba(99, 102, 241, 0.36)',
    shadow: 'rgba(99, 102, 241, 0.2)',
  },
};

export function QuestionMatrix() {
  const [selected, setSelected] = useState<string>('all');

  const visible =
    selected === 'all'
      ? questionCategories
      : questionCategories.filter((cat) => cat.id === selected);

  return (
    <section aria-labelledby="questions-title" className="w-full">
      <div className="mx-auto w-full max-w-[1200px] px-4 sm:px-6">
        <div className="flex flex-col gap-3.5 sm:gap-4">
          <h2
            id="questions-title"
            className="text-[28px] font-bold leading-[1.16] tracking-[-0.028em] text-[#0A0A0C] sm:text-[40px]"
          >
            五类主流题型，
            <span className="bg-gradient-to-r from-[#0055FF] to-[#6366F1] bg-clip-text text-transparent">
              双代教材共用
            </span>
          </h2>

          <div
            role="tablist"
            aria-label="题型分类筛选"
            className="no-scrollbar -mx-4 flex flex-nowrap items-center gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={selected === 'all'}
              onClick={() => setSelected('all')}
              className={`relative isolate h-9 shrink-0 rounded-xl px-4 text-[13.5px] font-semibold transition-colors duration-150 sm:text-[14px] ${
                selected === 'all'
                  ? 'text-white'
                  : 'border border-[#CBD5E1] bg-white text-[#334155] hover:border-[#0066FF]/40 hover:text-[#0066FF]'
              }`}
            >
              {selected === 'all' ? (
                <motion.span
                  layoutId="q-filter-pill"
                  transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                  className="absolute inset-0 -z-10 rounded-xl bg-gradient-to-r from-[#0066FF] to-[#0EA5E9] shadow-[0_6px_16px_-4px_rgba(0,102,255,0.5)]"
                />
              ) : null}
              全部 5 类
            </button>

            {questionCategories.map((cat) => {
              const active = selected === cat.id;
              const theme = CATEGORY_THEME[cat.id];
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSelected(cat.id)}
                  className={`relative isolate inline-flex h-9 shrink-0 items-center gap-2 rounded-xl px-3.5 text-[13.5px] font-semibold transition-colors duration-150 sm:text-[14px] ${
                    active
                      ? 'text-white'
                      : 'border border-[#CBD5E1] bg-white text-[#334155] hover:border-[#0066FF]/40 hover:text-[#0A0A0C]'
                  }`}
                >
                  {active ? (
                    <motion.span
                      layoutId="q-filter-pill"
                      transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                      className="absolute inset-0 -z-10 rounded-xl bg-gradient-to-r from-[#0066FF] to-[#0EA5E9] shadow-[0_6px_16px_-4px_rgba(0,102,255,0.5)]"
                    />
                  ) : null}
                  <span
                    className={`h-2 w-2 rounded-full ${
                      active ? 'bg-white' : theme.dot
                    }`}
                  />
                  {cat.label}
                </button>
              );
            })}
          </div>
        </div>

        <motion.div
          layout
          className={`mt-6 grid gap-4 ${
            visible.length === 1
              ? 'mx-auto max-w-[620px] grid-cols-1'
              : 'grid-cols-1 md:grid-cols-6'
          }`}
        >
          <AnimatePresence mode="popLayout">
            {visible.map((cat, index) => {
              const theme = CATEGORY_THEME[cat.id];
              const Icon = theme.icon;
              const spanClass =
                visible.length === 1
                  ? ''
                  : index < 3
                    ? 'md:col-span-2'
                    : 'md:col-span-3';

              const style: CSSProperties = {
                ['--spot-color' as string]: theme.spot,
                ['--spot-border' as string]: theme.border,
                ['--spot-shadow' as string]: theme.shadow,
              };

              return (
                <motion.article
                  key={cat.id}
                  layout
                  initial={{ opacity: 0, y: 14, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{
                    duration: 0.34,
                    delay: index * 0.04,
                    ease: EASE,
                  }}
                  onMouseMove={handleSpotlightMove}
                  style={style}
                  className={`unslop-card group flex flex-col justify-between p-5 sm:p-6 ${spanClass}`}
                >
                  {/* Crisp top category color accent line */}
                  <div
                    className={`pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r ${theme.topBar}`}
                    aria-hidden="true"
                  />

                  <div>
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <span
                          className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 group-hover:scale-105 ${theme.iconBg}`}
                        >
                          <Icon className="h-5 w-5" strokeWidth={2} />
                        </span>
                        <h3 className="text-[19px] font-bold text-[#0A0A0C]">
                          {cat.label}
                        </h3>
                      </div>
                      <span className="font-mono text-[13px] font-bold text-[#64748B]">
                        {cat.items.length} 项
                      </span>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-2">
                      {cat.items.map((item) => (
                        <span
                          key={item}
                          className={`rounded-lg border px-2.5 py-1 text-[13.5px] font-semibold transition-transform duration-150 hover:-translate-y-0.5 ${theme.pillBg}`}
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="mt-5 flex items-center justify-between border-t border-[#0F172A]/[0.07] pt-3.5">
                    <span className={`text-[14.5px] font-bold ${theme.strategyColor}`}>
                      {cat.strategy}
                    </span>
                    <span className="rounded-md bg-[#F1F5F9] px-2 py-0.5 font-mono text-[12px] font-semibold text-[#475569]">
                      v2 / v3
                    </span>
                  </div>
                </motion.article>
              );
            })}
          </AnimatePresence>
        </motion.div>

        <p className="mt-5 text-center text-[13.5px] font-medium text-[#64748B]">
          AI 实时口语对话、附件上传与部分小组讨论自动跳过
        </p>
      </div>
    </section>
  );
}
