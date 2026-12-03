import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronDown, Download } from 'lucide-react';
import { readmeBadges, site } from '../data/siteData';
import { GitHubIcon } from './BrandMark';
import { InteractiveWorkbench } from './InteractiveWorkbench';
import { EASE } from '../lib/animation';

interface HeroSectionProps {
  onNavigate?: (index: number) => void;
}

function PointingHandSvg() {
  return (
    <svg
      viewBox="0 0 52 44"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="h-12 w-14 shrink-0 drop-shadow-[0_6px_12px_rgba(15,23,42,0.16)]"
      aria-hidden="true"
    >
      {/* Palm + extended index finger pointing right */}
      <path
        d="M8 18.5C8 15.2 10.6 12.5 13.8 12.5H16.2L19.6 7.4C20.9 5.5 23.6 5.1 25.3 6.6C26.7 7.8 26.8 9.9 25.7 11.4L23.5 14.2H43.5C45.7 14.2 47.5 16 47.5 18.2C47.5 20.4 45.7 22.2 43.5 22.2H29.5V23.4C31.3 23.4 32.8 24.9 32.8 26.7C32.8 28.2 31.8 29.4 30.5 29.8C31.5 30.5 32 31.8 31.7 33.1C31.3 34.6 30 35.6 28.4 35.6H26.8C27.5 36.4 27.7 37.5 27.2 38.6C26.6 39.8 25.4 40.5 24 40.5H15.8C11.5 40.5 8 37 8 32.7V18.5Z"
        fill="#FFFFFF"
        stroke="#0A0A0C"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Curled finger creases */}
      <path
        d="M23.5 22.2H30.2M23 28.4H29.6M22.5 34.4H27.2"
        stroke="#0A0A0C"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      {/* Fingernail hint */}
      <path
        d="M42.8 16.5C44.1 16.5 45 17.2 45 18.2C45 19.2 44.1 19.9 42.8 19.9"
        stroke="#0066FF"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function HeroSection({ onNavigate }: HeroSectionProps) {
  const [interacted, setInteracted] = useState(false);

  return (
    <section
      aria-labelledby="hero-title"
      className="relative flex w-full flex-col justify-center"
    >
      {/* Subtle bright pastel ambient drift */}
      <div
        className="aurora-orb pointer-events-none absolute -top-24 right-[10%] h-[360px] w-[360px] rounded-full bg-[#0066FF]/[0.07] blur-[90px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto w-full max-w-[1200px] px-4 sm:px-6">
        <div className="grid grid-cols-1 items-center gap-8 lg:grid-cols-12 lg:gap-8">
          <div className="flex flex-col items-start lg:col-span-5">
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.42, ease: EASE }}
              className="inline-flex items-center gap-2 rounded-full border border-[#0066FF]/20 bg-[#EEF5FF] px-3 py-1 text-[12.5px] font-semibold text-[#0055DD] sm:px-3.5 sm:text-[13px]"
            >
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#10B981] opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[#10B981]" />
              </span>
              Userscript {site.version} · 油猴 / 脚本猫版
            </motion.div>

            <motion.h1
              id="hero-title"
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.48, delay: 0.05, ease: EASE }}
              className="mt-4 text-[32px] font-bold leading-[1.14] tracking-[-0.03em] text-[#0A0A0C] min-[390px]:text-[36px] sm:mt-5 sm:text-[46px] xl:text-[50px]"
            >
              <span className="block whitespace-nowrap">{site.name}</span>
              <span className="mt-1.5 block whitespace-nowrap text-[27px] min-[390px]:text-[31px] sm:text-[38px] xl:text-[42px]">
                U 校园全自动
                <span className="bg-gradient-to-r from-[#0055FF] via-[#007AFF] to-[#06B6D4] bg-clip-text text-transparent">
                  学习助手
                </span>
              </span>
            </motion.h1>

            <motion.p
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.48, delay: 0.1, ease: EASE }}
              className="mt-4 max-w-[430px] text-[15.5px] leading-[1.68] text-[#475569] sm:mt-5 sm:text-[17px]"
            >
              官方答案直填、AI 作答与虚拟麦克风跟读，
              <br className="hidden sm:inline" />
              装上油猴脚本，打开网页即刻运行。
            </motion.p>

            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.48, delay: 0.15, ease: EASE }}
              className="mt-6 flex w-full flex-col gap-2.5 sm:mt-8 sm:w-auto sm:flex-row sm:items-center sm:gap-3"
            >
              <a
                href={site.installUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="primary-button btn-shine inline-flex h-12 items-center justify-center gap-2 rounded-xl px-6 text-[15px] font-semibold"
              >
                <Download className="h-[18px] w-[18px]" strokeWidth={2} />
                一键安装 (.user.js)
              </a>

              <a
                href={site.repoUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-[#CBD5E1] bg-white px-5 text-[15px] font-semibold text-[#0A0A0C] shadow-[0_2px_8px_rgba(15,23,42,0.05)] transition-all duration-200 hover:-translate-y-0.5 hover:border-[#0066FF]/40 hover:text-[#0066FF]"
              >
                <GitHubIcon className="h-[18px] w-[18px]" />
                GitHub
              </a>
            </motion.div>

            {/* Official README img.shields.io badges */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.48, delay: 0.22, ease: EASE }}
              className="mt-5 flex max-w-[440px] flex-wrap items-center gap-1.5 sm:mt-6 sm:gap-2"
              aria-label="项目版本与生态徽章"
            >
              {readmeBadges.map((badge) => {
                const img = (
                  <img
                    src={badge.src}
                    alt={badge.alt}
                    height={22}
                    loading="eager"
                    className="block h-[22px] w-auto rounded-[4px] shadow-[0_1px_3px_rgba(15,23,42,0.1)] transition-transform duration-200 hover:-translate-y-0.5"
                  />
                );

                if (badge.href) {
                  return (
                    <a
                      key={badge.alt}
                      href={badge.href}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex"
                    >
                      {img}
                    </a>
                  );
                }

                return (
                  <span key={badge.alt} className="inline-flex">
                    {img}
                  </span>
                );
              })}
            </motion.div>
          </div>

          <motion.div
            initial={{ opacity: 0, y: 18, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.54, delay: 0.08, ease: EASE }}
            onPointerDown={() => setInteracted(true)}
            className="relative lg:col-span-7"
          >
            {/* Mobile / Tablet compact slanted pointing callout above workbench */}
            <AnimatePresence>
              {!interacted && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, height: 0, marginBottom: 0 }}
                  transition={{ duration: 0.35, delay: 0.35, ease: EASE }}
                  className="pointer-events-none mb-2.5 flex items-center justify-center gap-2.5 select-none lg:hidden"
                  aria-hidden="true"
                >
                  <div className="-rotate-[6deg]">
                    <span className="block text-[21px] leading-none font-black tracking-[-0.02em] text-[#0A0A0C]">
                      点点试试
                    </span>
                    <svg
                      viewBox="0 0 110 12"
                      fill="none"
                      className="mt-0.5 h-2.5 w-[96px]"
                    >
                      <path
                        d="M3 9C28 3 72 2 106 6.5"
                        stroke="#0066FF"
                        strokeWidth="3.2"
                        strokeLinecap="round"
                      />
                    </svg>
                  </div>
                  <span className="animate-bob inline-flex rotate-[75deg] scale-[0.72]">
                    <PointingHandSvg />
                  </span>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Desktop Bold Frameless Diagonal Pointing Callout ("点点试试") */}
            <AnimatePresence>
              {!interacted && (
                <motion.div
                  initial={{ opacity: 0, x: -20, y: 8, scale: 0.9 }}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={{ opacity: 0, x: -12, scale: 0.9 }}
                  transition={{ duration: 0.4, delay: 0.4, ease: EASE }}
                  className="pointer-events-none absolute top-[158px] left-[22px] z-30 hidden origin-center -rotate-[11deg] flex-col items-start select-none lg:flex lg:scale-[0.88] xl:left-[34px] xl:scale-100"
                  aria-hidden="true"
                >
                  <div className="relative">
                    <span className="block text-[27px] leading-none font-black tracking-[-0.02em] text-[#0A0A0C] [text-shadow:0_2px_16px_rgba(255,255,255,0.98),0_0_6px_rgba(255,255,255,0.95)] xl:text-[30px]">
                      点点试试
                    </span>
                    {/* Energetic cobalt hand-drawn underline swoosh */}
                    <svg
                      viewBox="0 0 132 14"
                      fill="none"
                      className="mt-1 h-3.5 w-[122px] xl:w-[132px]"
                    >
                      <path
                        d="M3 10.5C32 3.5 84 2 128 7.5"
                        stroke="#0066FF"
                        strokeWidth="3.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </div>

                  <div className="mt-1.5 flex items-center gap-3 pl-9">
                    <span className="animate-finger-nudge inline-flex items-center">
                      <PointingHandSvg />
                    </span>
                    <span className="relative flex h-5 w-5 items-center justify-center">
                      <span className="animate-tap-ring absolute inline-flex h-full w-full rounded-full bg-[#0066FF]" />
                      <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#0066FF] shadow-[0_0_12px_rgba(0,102,255,0.65)]" />
                    </span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <InteractiveWorkbench />
          </motion.div>
        </div>

        <div className="mt-4 hidden justify-center lg:flex">
          <button
            type="button"
            onClick={() => onNavigate?.(1)}
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px] font-medium text-[#64748B] transition-colors hover:text-[#0066FF]"
          >
            <span>向下滚动</span>
            <ChevronDown className="animate-bob h-4 w-4 text-[#0066FF]" strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </section>
  );
}
