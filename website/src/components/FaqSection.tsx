import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Plus } from 'lucide-react';
import { faqItems } from '../data/siteData';
import { EASE } from '../lib/animation';

export function FaqSection() {
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <section aria-labelledby="faq-title" className="w-full">
      <div className="mx-auto w-full max-w-[1160px] px-4 sm:px-6">
        <h2
          id="faq-title"
          className="text-center text-[28px] font-bold leading-[1.16] tracking-[-0.028em] text-[#0A0A0C] sm:text-[38px]"
        >
          常见问题
        </h2>

        <div className="mt-6 grid grid-cols-1 gap-x-10 lg:grid-cols-2">
          {faqItems.map((item) => {
            const expanded = openId === item.id;
            return (
              <div
                key={item.id}
                className="border-b border-[#0F172A]/[0.09]"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpenId((current) =>
                      current === item.id ? null : item.id,
                    )
                  }
                  className="group flex w-full items-center justify-between gap-4 py-4 text-left"
                >
                  <span
                    className={`text-[15.5px] font-bold transition-colors duration-150 ${
                      expanded
                        ? 'text-[#0066FF]'
                        : 'text-[#0A0A0C] group-hover:text-[#0066FF]'
                    }`}
                  >
                    {item.question}
                  </span>
                  <span
                    className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-200 ${
                      expanded
                        ? 'rotate-45 bg-[#0066FF] text-white shadow-[0_4px_12px_-2px_rgba(0,102,255,0.55)]'
                        : 'bg-[#EEF5FF] text-[#0055DD] group-hover:bg-[#0066FF] group-hover:text-white'
                    }`}
                  >
                    <Plus className="h-4 w-4" strokeWidth={2.4} />
                  </span>
                </button>

                <AnimatePresence initial={false}>
                  {expanded && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.24, ease: EASE }}
                      className="overflow-hidden"
                    >
                      <p className="pb-4 pr-2 text-[14px] leading-[1.68] text-[#475569] sm:pr-8 sm:text-[14.5px]">
                        {item.answer}
                      </p>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
