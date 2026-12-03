import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowUpRight,
  Check,
  Expand,
  Minus,
  Monitor,
  Terminal,
  X,
} from 'lucide-react';
import {
  comparisonRows,
  desktopCommands,
  desktopScreenshot,
  site,
} from '../data/siteData';
import { CopyButton } from './CopyButton';
import { useLightbox } from './Lightbox';
import { handleSpotlightMove } from '../lib/spotlight';
import { EASE } from '../lib/animation';

type OsTab = 'windows' | 'macos';

export function EditionComparison() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [osTab, setOsTab] = useState<OsTab>('windows');
  const { openImage } = useLightbox();

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  return (
    <section aria-labelledby="compare-title" className="w-full">
      <div className="mx-auto w-full max-w-[1080px] px-4 sm:px-6">
        <h2
          id="compare-title"
          className="text-center text-[28px] font-bold leading-[1.16] tracking-[-0.028em] text-[#0A0A0C] sm:text-[40px]"
        >
          脚本版，还是
          <span className="bg-gradient-to-r from-[#0055FF] to-[#0EA5E9] bg-clip-text text-transparent">
            桌面版？
          </span>
        </h2>

        <div
          onMouseMove={handleSpotlightMove}
          className="unslop-card mt-5 overflow-hidden sm:mt-7"
        >
          {/* Header */}
          <div className="grid grid-cols-2 border-b border-[#E2E8F0] sm:grid-cols-[152px_minmax(0,1fr)_minmax(0,1fr)]">
            <div className="hidden items-center px-6 py-5 text-[14px] font-semibold text-[#64748B] sm:flex">
              对比维度
            </div>

            <div className="relative bg-gradient-to-b from-[#EBF3FF] to-[#F5F9FF] px-3.5 py-4 sm:border-l sm:border-l-[#BFDBFE] sm:px-6 sm:py-5">
              {/* Shimmering top bar */}
              <div
                className="animate-shimmer-bar absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#0066FF] via-[#38BDF8] to-[#0066FF]"
                aria-hidden="true"
              />
              <div className="flex items-center gap-2.5 sm:gap-3.5">
                <img
                  src="./images/icon-javascript.svg"
                  alt="JavaScript"
                  className="h-8 w-8 shrink-0 rounded-lg shadow-[0_6px_14px_-4px_rgba(247,223,30,0.5)] sm:h-10 sm:w-10 sm:rounded-xl"
                />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                    <span className="text-[15px] font-bold text-[#0A0A0C] sm:text-[18px]">
                      浏览器脚本版
                    </span>
                    <span className="rounded-full bg-[#0066FF] px-2 py-0.5 text-[11px] font-bold text-white shadow-[0_4px_10px_-2px_rgba(0,102,255,0.5)] sm:px-2.5 sm:text-[12px]">
                      推荐
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[12px] font-semibold text-[#0055DD] sm:text-[13px]">
                    {site.versionLabel}
                  </div>
                </div>
              </div>
            </div>

            <div className="border-l border-l-[#E2E8F0] px-3.5 py-4 sm:px-6 sm:py-5">
              <div className="flex items-center gap-2.5 sm:gap-3.5">
                <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] p-1 sm:h-10 sm:w-10 sm:rounded-xl sm:p-1.5">
                  <img
                    src="./images/icon-python.svg"
                    alt="Python"
                    className="h-6 w-6 object-contain sm:h-7 sm:w-7"
                  />
                </span>
                <div className="min-w-0">
                  <div className="text-[15px] font-bold text-[#334155] sm:text-[18px]">
                    Python 桌面版
                  </div>
                  <div className="mt-0.5 font-mono text-[12px] font-medium text-[#64748B] sm:text-[13px]">
                    {site.desktopVersion}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* 6 Animated Rows */}
          <div className="divide-y divide-[#E2E8F0]/80">
            {comparisonRows.map((row, index) => (
              <motion.div
                key={row.label}
                initial={{ opacity: 0, y: 8 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.2 }}
                transition={{ duration: 0.3, delay: index * 0.04, ease: EASE }}
                className="grid grid-cols-1 sm:grid-cols-[152px_minmax(0,1fr)_minmax(0,1fr)]"
              >
                <div className="flex items-center px-4 pt-3 pb-1.5 text-[13px] font-bold text-[#475569] sm:px-6 sm:py-3.5 sm:text-[14px] sm:font-semibold">
                  {row.label}
                </div>
                <div className="flex items-start gap-2 bg-[#F4F8FF]/90 px-4 py-2.5 text-[14px] font-bold text-[#0A0A0C] sm:items-center sm:gap-2.5 sm:border-l sm:border-l-[#BFDBFE]/80 sm:px-6 sm:py-3.5 sm:text-[15px]">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#10B981]/15 text-[#059669] sm:mt-0">
                    <Check className="h-3.5 w-3.5" strokeWidth={2.6} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="mr-1.5 inline-block rounded bg-[#0066FF]/12 px-1.5 py-0.5 text-[11px] font-bold text-[#0055DD] sm:hidden">
                      脚本版
                    </span>
                    <span>{row.js}</span>
                  </div>
                </div>
                <div className="flex items-start gap-2 px-4 pt-2 pb-3 text-[13.5px] text-[#64748B] sm:items-center sm:gap-2.5 sm:border-l sm:border-l-[#E2E8F0] sm:px-6 sm:py-3.5 sm:text-[14.5px]">
                  <Minus className="mt-1 h-4 w-4 shrink-0 text-[#CBD5E1] sm:mt-0" />
                  <div className="min-w-0 flex-1">
                    <span className="mr-1.5 inline-block rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[11px] font-semibold text-[#64748B] sm:hidden">
                      桌面版
                    </span>
                    <span>{row.python}</span>
                  </div>
                </div>
              </motion.div>
            ))}
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="inline-flex h-10 items-center gap-2 rounded-xl border border-[#CBD5E1] bg-white px-4 text-[14px] font-semibold text-[#0A0A0C] shadow-xs transition hover:border-[#0066FF]/45 hover:text-[#0066FF]"
          >
            <Monitor className="h-4 w-4 text-[#0066FF]" />
            查看 Python 桌面版界面与启动命令
          </button>

          <a
            href={site.changelogUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 px-3 py-2 text-[14px] font-semibold text-[#475569] transition hover:text-[#0066FF]"
          >
            完整更新日志 (CHANGELOG)
            <ArrowUpRight className="h-4 w-4" />
          </a>
        </div>
      </div>

      {/* Light Desktop Preview Modal */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {drawerOpen && (
              <motion.div
                role="dialog"
                aria-modal="true"
                aria-label="Python 桌面版界面与启动命令"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-[95] flex items-center justify-center bg-[#0F172A]/45 p-4 backdrop-blur-xs"
                onClick={() => setDrawerOpen(false)}
              >
                <motion.div
                  initial={{ opacity: 0, y: 14, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 10, scale: 0.96 }}
                  transition={{ duration: 0.22, ease: EASE }}
                  onClick={(e) => e.stopPropagation()}
                  className="max-h-[88dvh] w-full max-w-[900px] overflow-y-auto rounded-2xl border border-[#E2E8F0] bg-white text-[#0A0A0C] shadow-2xl"
                >
                  <div className="flex items-center justify-between border-b border-[#E2E8F0] px-4 py-3.5 sm:px-6 sm:py-4">
                    <div className="flex items-center gap-2.5">
                      <img
                        src="./images/icon-python.svg"
                        alt=""
                        className="h-5 w-5"
                      />
                      <span className="text-[16px] font-bold">
                        Python 桌面版 {site.desktopVersion}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setDrawerOpen(false)}
                      aria-label="关闭窗口"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0A0A0C]"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-6 p-6 md:grid-cols-12 md:items-center">
                    <button
                      type="button"
                      onClick={() =>
                        openImage(
                          desktopScreenshot.src,
                          desktopScreenshot.alt,
                          desktopScreenshot.caption,
                        )
                      }
                      className="group relative overflow-hidden rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] md:col-span-6"
                    >
                      <img
                        src={desktopScreenshot.src}
                        alt={desktopScreenshot.alt}
                        className="w-full object-cover"
                      />
                      <span className="absolute right-3 bottom-3 inline-flex items-center gap-1 rounded-lg bg-white/95 px-2.5 py-1 text-[12px] font-bold text-[#0A0A0C] shadow-xs">
                        <Expand className="h-3.5 w-3.5" />
                        查看大图
                      </span>
                    </button>

                    <div className="flex flex-col gap-3 md:col-span-6">
                      <div className="flex items-center justify-between">
                        <div className="inline-flex rounded-lg bg-[#EEF2F7] p-1">
                          {(['windows', 'macos'] as const).map((os) => (
                            <button
                              key={os}
                              type="button"
                              onClick={() => setOsTab(os)}
                              className={`h-8 rounded-md px-3 text-[13px] font-bold transition ${
                                osTab === os
                                  ? 'bg-[#0066FF] text-white'
                                  : 'text-[#475569] hover:text-[#0A0A0C]'
                              }`}
                            >
                              {os === 'windows' ? 'Windows' : 'macOS'}
                            </button>
                          ))}
                        </div>
                        <CopyButton
                          value={desktopCommands[osTab].join('\n')}
                          label="复制"
                          variant="light"
                        />
                      </div>

                      <div className="rounded-xl border border-[#DBEAFE] bg-[#F0F7FF] p-4">
                        <div className="mb-2 flex items-center gap-1.5 font-mono text-[12px] font-semibold text-[#0055DD]">
                          <Terminal className="h-3.5 w-3.5" />
                          {osTab === 'windows' ? 'PowerShell' : 'Terminal'}
                        </div>
                        <pre className="overflow-x-auto font-mono text-[13px] leading-[1.75] text-[#0F172A]">
                          <code>{desktopCommands[osTab].join('\n')}</code>
                        </pre>
                      </div>
                    </div>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </section>
  );
}
