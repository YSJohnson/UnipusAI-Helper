import { useState, type CSSProperties } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowLeftRight,
  CheckCircle2,
  Cpu,
  Layers,
  Mic,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { AppleSwitch } from './AppleSwitch';
import { handleSpotlightMove } from '../lib/spotlight';
import { EASE } from '../lib/animation';

const EQ_BARS = [
  { h: 20, dur: '0.95s', delay: '0s', color: 'from-[#0066FF] to-[#38BDF8]' },
  { h: 36, dur: '1.15s', delay: '0.08s', color: 'from-[#0066FF] to-[#38BDF8]' },
  { h: 52, dur: '0.88s', delay: '0.16s', color: 'from-[#0284C7] to-[#22D3EE]' },
  { h: 30, dur: '1.08s', delay: '0.24s', color: 'from-[#0284C7] to-[#22D3EE]' },
  { h: 60, dur: '0.84s', delay: '0.1s', color: 'from-[#0891B2] to-[#34D399]' },
  { h: 46, dur: '1.22s', delay: '0.2s', color: 'from-[#0891B2] to-[#34D399]' },
  { h: 64, dur: '0.92s', delay: '0.04s', color: 'from-[#059669] to-[#34D399]' },
  { h: 48, dur: '1.12s', delay: '0.28s', color: 'from-[#0891B2] to-[#34D399]' },
  { h: 56, dur: '0.9s', delay: '0.14s', color: 'from-[#0284C7] to-[#22D3EE]' },
  { h: 34, dur: '1.06s', delay: '0.32s', color: 'from-[#0066FF] to-[#38BDF8]' },
  { h: 44, dur: '1.0s', delay: '0.18s', color: 'from-[#0066FF] to-[#38BDF8]' },
  { h: 24, dur: '1.18s', delay: '0.06s', color: 'from-[#0066FF] to-[#60A5FA]' },
];

function spotStyle(color: string, border: string, shadow: string): CSSProperties {
  return {
    ['--spot-color' as string]: color,
    ['--spot-border' as string]: border,
    ['--spot-shadow' as string]: shadow,
  };
}

export function BentoArchitecture() {
  const [redacted, setRedacted] = useState(true);

  return (
    <section aria-labelledby="architecture-title" className="w-full">
      <div className="mx-auto w-full max-w-[1200px] px-4 sm:px-6">
        <h2
          id="architecture-title"
          className="text-[28px] font-bold leading-[1.16] tracking-[-0.028em] text-[#0A0A0C] sm:text-[40px]"
        >
          零依赖架构，
          <span className="bg-gradient-to-r from-[#0055FF] to-[#0EA5E9] bg-clip-text text-transparent">
            能力不减
          </span>
        </h2>

        <div className="mt-5 grid grid-cols-1 gap-4 sm:mt-6 lg:grid-cols-12">
          {/* Card 1 (7 cols): Vivid Animated FrameBridge Circuit */}
          <motion.article
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.2 }}
            transition={{ duration: 0.45, ease: EASE }}
            onMouseMove={handleSpotlightMove}
            style={spotStyle(
              'rgba(0, 102, 255, 0.13)',
              'rgba(0, 102, 255, 0.34)',
              'rgba(0, 102, 255, 0.22)',
            )}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-7"
          >
            <div className="flex items-center justify-between gap-3 sm:gap-4">
              <div className="flex items-center gap-3">
                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#0066FF] to-[#0EA5E9] text-white shadow-[0_6px_16px_-4px_rgba(0,102,255,0.5)]">
                  <ArrowLeftRight className="h-5 w-5" strokeWidth={2} />
                </span>
                <div>
                  <h3 className="text-[17.5px] font-bold text-[#0A0A0C] sm:text-[19px]">
                    双代播放器全桥接
                  </h3>
                  <p className="text-[13.5px] text-[#475569] sm:text-[14px]">
                    postMessage 实时直连 v2 与 v3 跨域子框架
                  </p>
                </div>
              </div>
              <span className="hidden rounded-full bg-[#EEF5FF] px-3 py-1 font-mono text-[12px] font-semibold text-[#0055DD] sm:inline-flex">
                v2 + v3
              </span>
            </div>

            <div className="mt-4 overflow-hidden rounded-2xl border border-[#BFDBFE]/70 bg-gradient-to-b from-[#F0F7FF] to-[#F8FBFF] px-2.5 py-2.5 sm:mt-5 sm:px-4 sm:py-3">
              <svg
                viewBox="0 0 560 150"
                className="h-auto w-full sm:h-[144px]"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id="path-v2" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#0066FF" />
                    <stop offset="100%" stopColor="#10B981" />
                  </linearGradient>
                  <linearGradient id="path-v3" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#0066FF" />
                    <stop offset="100%" stopColor="#6366F1" />
                  </linearGradient>
                </defs>

                {/* Curved Tracks */}
                <path
                  id="curve-left"
                  d="M 280 42 C 280 84, 138 74, 138 110"
                  fill="none"
                  stroke="url(#path-v2)"
                  strokeOpacity="0.35"
                  strokeWidth="2.4"
                />
                <path
                  id="curve-right"
                  d="M 280 42 C 280 84, 422 74, 422 110"
                  fill="none"
                  stroke="url(#path-v3)"
                  strokeOpacity="0.35"
                  strokeWidth="2.4"
                />

                {/* Flowing Live Data Packets */}
                <circle r="4.5" fill="#10B981">
                  <animateMotion dur="2.1s" repeatCount="indefinite">
                    <mpath href="#curve-left" />
                  </animateMotion>
                </circle>
                <circle r="4.5" fill="#0066FF">
                  <animateMotion dur="2.1s" begin="1.05s" repeatCount="indefinite">
                    <mpath href="#curve-left" />
                  </animateMotion>
                </circle>
                <circle r="4.5" fill="#6366F1">
                  <animateMotion dur="2.1s" begin="0.4s" repeatCount="indefinite">
                    <mpath href="#curve-right" />
                  </animateMotion>
                </circle>
                <circle r="4.5" fill="#0EA5E9">
                  <animateMotion dur="2.1s" begin="1.45s" repeatCount="indefinite">
                    <mpath href="#curve-right" />
                  </animateMotion>
                </circle>

                {/* Top Node: ucloud */}
                <g transform="translate(158, 4)">
                  <rect
                    width="244"
                    height="38"
                    rx="11"
                    fill="#0066FF"
                  />
                  <circle cx="20" cy="19" r="4" fill="#7DD3FC" />
                  <text
                    x="33"
                    y="23.5"
                    fill="#FFFFFF"
                    fontSize="13.5"
                    fontWeight="600"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    ucloud.unipus.cn
                  </text>
                </g>

                {/* Center Pill: FrameBridge */}
                <g transform="translate(206, 60)">
                  <rect
                    width="148"
                    height="28"
                    rx="14"
                    fill="#FFFFFF"
                    stroke="#0066FF"
                    strokeWidth="1.5"
                  />
                  <text
                    x="74"
                    y="18.5"
                    textAnchor="middle"
                    fill="#0055DD"
                    fontSize="12.5"
                    fontWeight="700"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    ⇄ FrameBridge
                  </text>
                </g>

                {/* Bottom Left: course-v2 */}
                <g transform="translate(26, 108)">
                  <rect
                    width="224"
                    height="38"
                    rx="11"
                    fill="#ECFDF5"
                    stroke="#34D399"
                    strokeWidth="1.5"
                  />
                  <circle cx="18" cy="19" r="4" fill="#10B981" />
                  <text
                    x="31"
                    y="23.5"
                    fill="#065F46"
                    fontSize="13.5"
                    fontWeight="600"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    course-v2 · ucontent
                  </text>
                </g>

                {/* Bottom Right: course-v3 */}
                <g transform="translate(310, 108)">
                  <rect
                    width="224"
                    height="38"
                    rx="11"
                    fill="#EEF2FF"
                    stroke="#818CF8"
                    strokeWidth="1.5"
                  />
                  <circle cx="18" cy="19" r="4" fill="#6366F1" />
                  <text
                    x="31"
                    y="23.5"
                    fill="#3730A3"
                    fontSize="13.5"
                    fontWeight="600"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    course-v3 · ipub iframe
                  </text>
                </g>
              </svg>
            </div>
          </motion.article>

          {/* Card 2 (5 cols): Vibrant Color-Coded Official Answer Cascade */}
          <motion.article
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.2 }}
            transition={{ duration: 0.45, delay: 0.06, ease: EASE }}
            onMouseMove={handleSpotlightMove}
            style={spotStyle(
              'rgba(16, 185, 129, 0.13)',
              'rgba(16, 185, 129, 0.36)',
              'rgba(16, 185, 129, 0.2)',
            )}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-5"
          >
            <div className="flex items-center gap-3">
              <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#10B981] to-[#14B8A6] text-white shadow-[0_6px_16px_-4px_rgba(16,185,129,0.5)]">
                <CheckCircle2 className="h-5 w-5" strokeWidth={2} />
              </span>
              <div>
                <h3 className="text-[17.5px] font-bold text-[#0A0A0C] sm:text-[19px]">
                  官方答案优先
                </h3>
                <p className="text-[13.5px] text-[#475569] sm:text-[14px]">
                  客观题零配置直填，主观题 AI 兜底
                </p>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-2.5 sm:mt-5">
              <motion.div
                whileHover={{ x: 4 }}
                transition={{ duration: 0.18 }}
                className="flex h-12 items-center justify-between gap-2 rounded-xl border border-[#6EE7B7] bg-gradient-to-r from-[#ECFDF5] to-[#D1FAE5]/60 px-3.5 sm:px-4"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[#10B981]" />
                  <span className="truncate text-[14.5px] font-bold text-[#065F46] sm:text-[15px]">
                    按天本地缓存
                  </span>
                </div>
                <span className="shrink-0 rounded-lg bg-[#10B981] px-2.5 py-0.5 font-mono text-[12.5px] font-bold text-white sm:text-[13px]">
                  0 ms
                </span>
              </motion.div>

              <motion.div
                whileHover={{ x: 4 }}
                transition={{ duration: 0.18 }}
                className="flex h-12 items-center justify-between gap-2 rounded-xl border border-[#93C5FD] bg-gradient-to-r from-[#EFF6FF] to-[#DBEAFE]/70 px-3.5 sm:px-4"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[#0066FF]" />
                  <span className="truncate text-[14.5px] font-bold text-[#1E3A8A] sm:text-[15px]">
                    官方答案直填
                  </span>
                </div>
                <span className="shrink-0 rounded-lg bg-[#0066FF] px-2.5 py-0.5 font-mono text-[12.5px] font-bold text-white sm:text-[13px]">
                  0 Token
                </span>
              </motion.div>

              <motion.div
                whileHover={{ x: 4 }}
                transition={{ duration: 0.18 }}
                className="flex h-12 items-center justify-between gap-2 rounded-xl border border-[#C7D2FE] bg-gradient-to-r from-[#EEF2FF] to-[#E0E7FF]/60 px-3.5 sm:px-4"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Cpu className="h-4 w-4 shrink-0 text-[#4F46E5]" strokeWidth={2} />
                  <span className="truncate text-[14.5px] font-bold text-[#3730A3] sm:text-[15px]">
                    OpenAI 兼容大模型
                  </span>
                </div>
                <span className="shrink-0 rounded-lg bg-[#4F46E5] px-2.5 py-0.5 text-[12px] font-bold text-white sm:text-[12.5px]">
                  自动兜底
                </span>
              </motion.div>
            </div>
          </motion.article>

          {/* Card 3 (4 cols): Live Multi-Color Dancing Audio Spectrum */}
          <motion.article
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.2 }}
            transition={{ duration: 0.45, delay: 0.1, ease: EASE }}
            onMouseMove={handleSpotlightMove}
            style={spotStyle(
              'rgba(14, 165, 233, 0.14)',
              'rgba(14, 165, 233, 0.38)',
              'rgba(14, 165, 233, 0.22)',
            )}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-4"
          >
            <div className="flex items-center gap-3">
              <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#0284C7] to-[#06B6D4] text-white shadow-[0_6px_16px_-4px_rgba(6,182,212,0.5)]">
                <Mic className="h-5 w-5" strokeWidth={2} />
              </span>
              <div>
                <h3 className="text-[18px] font-bold text-[#0A0A0C]">
                  纯浏览器虚拟麦克风
                </h3>
                <p className="text-[13.5px] text-[#475569]">
                  原声 / TTS 直注 MediaStream
                </p>
              </div>
            </div>

            <div className="mt-5 flex h-[112px] flex-col items-center justify-center rounded-2xl border border-[#BAE6FD] bg-gradient-to-b from-[#F0F9FF] to-[#ECFEFF] px-4">
              <div className="flex h-16 items-center gap-1.5" aria-hidden="true">
                {EQ_BARS.map((bar, index) => (
                  <span
                    key={index}
                    className={`eq-bar-vivid w-1.5 rounded-full bg-gradient-to-t ${bar.color}`}
                    style={{
                      height: `${bar.h}px`,
                      ['--dur' as string]: bar.dur,
                      ['--delay' as string]: bar.delay,
                    }}
                  />
                ))}
              </div>
              <span className="mt-1.5 font-mono text-[12px] font-semibold text-[#0369A1]">
                getUserMedia → window.__ucRec
              </span>
            </div>
          </motion.article>

          {/* Card 4 (4 cols): Floating 3D Layered Shadow DOM + Resume */}
          <motion.article
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.2 }}
            transition={{ duration: 0.45, delay: 0.14, ease: EASE }}
            onMouseMove={handleSpotlightMove}
            style={spotStyle(
              'rgba(99, 102, 241, 0.13)',
              'rgba(99, 102, 241, 0.36)',
              'rgba(99, 102, 241, 0.2)',
            )}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-4"
          >
            <div className="flex items-center gap-3">
              <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#6366F1] to-[#8B5CF6] text-white shadow-[0_6px_16px_-4px_rgba(99,102,241,0.5)]">
                <Layers className="h-5 w-5" strokeWidth={2} />
              </span>
              <div>
                <h3 className="text-[18px] font-bold text-[#0A0A0C]">
                  Shadow DOM · 断点续跑
                </h3>
                <p className="text-[13.5px] text-[#475569]">
                  零样式冲突，跨页自动续接
                </p>
              </div>
            </div>

            <div className="mt-5 flex h-[112px] flex-col justify-between rounded-2xl border border-[#C7D2FE] bg-gradient-to-b from-[#F5F3FF] to-[#EEF2FF]/70 p-3.5">
              <div className="animate-float-gentle flex items-center justify-between rounded-xl border border-[#818CF8]/50 bg-white px-3.5 py-2 shadow-[0_8px_20px_-8px_rgba(99,102,241,0.35)]">
                <span className="font-mono text-[13px] font-bold text-[#312E81]">
                  #shadow-root
                </span>
                <span className="rounded-md bg-[#4F46E5] px-2 py-0.5 font-mono text-[12px] font-semibold text-white">
                  all: initial
                </span>
              </div>

              <div className="flex items-center justify-between px-1 text-[13px] font-semibold text-[#4338CA]">
                <span className="inline-flex items-center gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5 text-[#10B981]" strokeWidth={2.2} />
                  目录 ⇄ 播放器
                </span>
                <span className="font-mono text-[12px] text-[#6366F1]">
                  GM_setValue
                </span>
              </div>
            </div>
          </motion.article>

          {/* Card 5 (4 cols): Interactive Local Privacy Redaction */}
          <motion.article
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.2 }}
            transition={{ duration: 0.45, delay: 0.18, ease: EASE }}
            onMouseMove={handleSpotlightMove}
            style={spotStyle(
              'rgba(245, 158, 11, 0.13)',
              'rgba(245, 158, 11, 0.36)',
              'rgba(245, 158, 11, 0.2)',
            )}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-4"
          >
            <div className="flex items-center gap-3">
              <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#F59E0B] to-[#F97316] text-white shadow-[0_6px_16px_-4px_rgba(245,158,11,0.5)]">
                <ShieldCheck className="h-5 w-5" strokeWidth={2} />
              </span>
              <div>
                <h3 className="text-[18px] font-bold text-[#0A0A0C]">
                  本地存储 · 一键脱敏
                </h3>
                <p className="text-[13.5px] text-[#475569]">
                  密钥不离本机，导出自动打码
                </p>
              </div>
            </div>

            <div className="mt-5 flex h-[112px] flex-col justify-between rounded-2xl border border-[#FDE68A] bg-gradient-to-b from-[#FFFBEB] to-[#FEF3C7]/45 p-3.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[12px] font-semibold text-[#92400E]">
                  structure.json
                </span>
                <div className="flex items-center gap-2">
                  <span
                    className={`text-[12px] font-bold ${
                      redacted ? 'text-[#059669]' : 'text-[#D97706]'
                    }`}
                  >
                    {redacted ? '脱敏开启' : '脱敏预览'}
                  </span>
                  <AppleSwitch
                    checked={redacted}
                    onChange={() => setRedacted((v) => !v)}
                    label="切换脱敏预览"
                  />
                </div>
              </div>

              <div className="space-y-1 font-mono text-[13px] leading-snug">
                <div className="truncate">
                  <span className="text-[#78350F]">"api_key": </span>
                  <span
                    className={`font-semibold transition-all duration-300 ${
                      redacted
                        ? 'text-[#0055DD]'
                        : 'text-[#B45309] blur-[2.5px]'
                    }`}
                  >
                    "sk-••••••9a4f"
                  </span>
                </div>
                <div className="truncate">
                  <span className="text-[#78350F]">"token": </span>
                  <span
                    className={`font-semibold transition-all duration-300 ${
                      redacted
                        ? 'text-[#059669]'
                        : 'text-[#B45309] blur-[2.5px]'
                    }`}
                  >
                    "eyJh••••[REDACTED]"
                  </span>
                </div>
              </div>
            </div>
          </motion.article>
        </div>
      </div>
    </section>
  );
}
