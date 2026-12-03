import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Download,
  Expand,
  Globe,
  Terminal,
} from 'lucide-react';
import {
  installScreenshots,
  scriptManagers,
  site,
  sourceBuildCommands,
} from '../data/siteData';
import { CopyButton } from './CopyButton';
import { useLightbox } from './Lightbox';
import { handleSpotlightMove } from '../lib/spotlight';
import { EASE } from '../lib/animation';

type InstallMethod = 'release' | 'drag' | 'source';

const STEPS = [
  {
    num: '01',
    short: '管理器',
    title: '安装脚本管理器',
    summary: 'Tampermonkey 或 ScriptCat 二选一',
  },
  {
    num: '02',
    short: '开开关',
    title: '开启「允许用户脚本」',
    summary: 'Edge / Chrome 首次必做',
  },
  {
    num: '03',
    short: '装脚本',
    title: '安装脚本文件',
    summary: '一键安装、拖拽或源码构建',
  },
  {
    num: '04',
    short: '去授权',
    title: '跨源授权并生效',
    summary: '放行域名并打开 U 校园',
  },
] as const;

function BrowserIcon({ name }: { name: string }) {
  if (name === 'Chrome') {
    return (
      <img
        src="./images/icon-googlechrome.svg"
        alt=""
        className="h-4 w-4 shrink-0"
      />
    );
  }
  if (name === 'Firefox') {
    return (
      <img
        src="./images/icon-firefox.svg"
        alt=""
        className="h-4 w-4 shrink-0"
      />
    );
  }
  if (name === 'Safari') {
    return (
      <img
        src="./images/icon-safari.svg"
        alt=""
        className="h-4 w-4 shrink-0"
      />
    );
  }
  return <Globe className="h-4 w-4 shrink-0 text-[#0078D4]" strokeWidth={2} />;
}

export function InstallGuide() {
  const [step, setStep] = useState(0);
  const [method, setMethod] = useState<InstallMethod>('release');
  const { openImage } = useLightbox();

  const openShot = (index: number) => {
    const target = installScreenshots[index];
    if (!target) return;
    openImage(
      target.src,
      target.alt,
      target.caption,
      installScreenshots.map((s) => ({
        src: s.src,
        alt: s.alt,
        caption: s.caption,
      })),
      index,
    );
  };

  return (
    <section aria-labelledby="install-title" className="w-full">
      <div className="mx-auto w-full max-w-[1200px] px-4 sm:px-6">
        <h2
          id="install-title"
          className="text-[28px] font-bold leading-[1.16] tracking-[-0.028em] text-[#0A0A0C] sm:text-[40px]"
        >
          四步上手
        </h2>

        {/* Mobile / Tablet Compact 4-Step Progress Strip */}
        <div className="mt-5 lg:hidden">
          <div className="grid grid-cols-4 gap-1.5 rounded-2xl bg-[#EEF2F7] p-1.5">
            {STEPS.map((item, index) => {
              const active = step === index;
              const done = index < step;
              return (
                <button
                  key={item.num}
                  type="button"
                  onClick={() => setStep(index)}
                  className={`flex flex-col items-center justify-center rounded-xl py-2 text-center transition-all ${
                    active
                      ? 'bg-white text-[#0066FF] shadow-[0_3px_10px_-3px_rgba(15,23,42,0.16)]'
                      : done
                        ? 'text-[#059669]'
                        : 'text-[#64748B]'
                  }`}
                >
                  <span className="font-mono text-[11px] font-bold leading-none">
                    {done ? '✓' : item.num}
                  </span>
                  <span className="mt-1 text-[12.5px] font-bold leading-none">
                    {item.short}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex items-baseline justify-between gap-2 px-0.5">
            <div className="text-[16px] font-bold text-[#0A0A0C]">
              {STEPS[step].title}
            </div>
            <div className="text-[12.5px] font-medium text-[#0055DD]">
              {STEPS[step].summary}
            </div>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-6 sm:mt-6 lg:mt-7 lg:grid-cols-12 lg:items-start lg:gap-8">
          {/* Desktop Left 4-col Interactive Animated Rail */}
          <div className="hidden flex-col gap-2 lg:col-span-4 lg:flex">
            {STEPS.map((item, index) => {
              const active = step === index;
              const done = index < step;
              return (
                <button
                  key={item.num}
                  type="button"
                  onClick={() => setStep(index)}
                  className={`relative flex items-start gap-3.5 rounded-2xl px-4 py-3.5 text-left transition-colors duration-200 ${
                    active ? 'bg-[#EEF5FF]' : 'hover:bg-[#F5F8FC]'
                  }`}
                >
                  {active ? (
                    <motion.span
                      layoutId="install-rail-bar"
                      transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                      className="absolute inset-y-3 left-0 w-1 rounded-full bg-gradient-to-b from-[#0066FF] to-[#0EA5E9]"
                    />
                  ) : null}

                  <span
                    className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl font-mono text-[13px] font-bold transition-colors ${
                      active
                        ? 'bg-[#0066FF] text-white shadow-[0_6px_14px_-4px_rgba(0,102,255,0.55)]'
                        : done
                          ? 'bg-[#10B981]/15 text-[#059669]'
                          : 'bg-[#E2E8F0] text-[#475569]'
                    }`}
                  >
                    {done ? <Check className="h-4 w-4" strokeWidth={2.4} /> : item.num}
                  </span>

                  <div className="min-w-0">
                    <div
                      className={`text-[16px] font-bold ${
                        active ? 'text-[#0A0A0C]' : 'text-[#334155]'
                      }`}
                    >
                      {item.title}
                    </div>
                    <div
                      className={`mt-0.5 text-[13.5px] ${
                        active ? 'text-[#0055DD]' : 'text-[#64748B]'
                      }`}
                    >
                      {item.summary}
                    </div>
                  </div>
                </button>
              );
            })}

            <div className="mt-2 flex items-center gap-2.5">
              <button
                type="button"
                disabled={step === 0}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="h-10 flex-1 rounded-xl border border-[#CBD5E1] bg-white text-[14px] font-semibold text-[#1E293B] transition hover:border-[#0066FF]/40 disabled:cursor-not-allowed disabled:opacity-40"
              >
                上一步
              </button>
              <button
                type="button"
                disabled={step === STEPS.length - 1}
                onClick={() => setStep((s) => Math.min(STEPS.length - 1, s + 1))}
                className="primary-button h-10 flex-1 rounded-xl text-[14px] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
              >
                下一步
              </button>
            </div>
          </div>

          {/* Right 8-col Open Stage */}
          <div className="lg:col-span-8 lg:min-h-[388px]">
            <AnimatePresence mode="wait">
              {step === 0 && (
                <motion.div
                  key="step-0"
                  initial={{ opacity: 0, x: 14 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -12 }}
                  transition={{ duration: 0.28, ease: EASE }}
                  className="grid grid-cols-1 gap-4 sm:grid-cols-2"
                >
                  {scriptManagers.map((manager) => {
                    const isTM = manager.id === 'tampermonkey';
                    return (
                      <div
                        key={manager.id}
                        onMouseMove={handleSpotlightMove}
                        className="unslop-card flex flex-col justify-between p-6"
                      >
                        <div
                          className={`pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r ${
                            isTM
                              ? 'from-[#0066FF] to-[#0EA5E9]'
                              : 'from-[#0EA5E9] to-[#10B981]'
                          }`}
                          aria-hidden="true"
                        />

                        <div>
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex items-center gap-3.5">
                              <span className="inline-flex h-13 w-13 shrink-0 items-center justify-center rounded-2xl border border-[#0F172A]/10 bg-[#F8FAFC] p-2.5 shadow-xs">
                                <img
                                  src={
                                    isTM
                                      ? './images/tampermonkey-logo.svg'
                                      : './images/scriptcat-logo.png'
                                  }
                                  alt={manager.name}
                                  className="h-8 w-8 object-contain"
                                />
                              </span>
                              <div>
                                <div className="text-[19px] font-bold text-[#0A0A0C]">
                                  {manager.name}
                                </div>
                                <div className="text-[13.5px] font-medium text-[#475569]">
                                  {manager.cn}
                                </div>
                              </div>
                            </div>
                            {manager.recommended ? (
                              <span className="rounded-full bg-[#0066FF] px-3 py-0.5 text-[12px] font-bold text-white">
                                推荐
                              </span>
                            ) : null}
                          </div>

                          <p className="mt-4 text-[14.5px] leading-relaxed text-[#475569]">
                            {isTM
                              ? '生态最成熟，主流桌面浏览器全覆盖。'
                              : '国产开源，原生支持后台脚本与 GM 接口。'}
                          </p>

                          <div className="mt-4 flex flex-wrap gap-2">
                            {manager.browsers.map((browser) => (
                              <span
                                key={browser}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 py-1 text-[13px] font-semibold text-[#1E293B]"
                              >
                                <BrowserIcon name={browser} />
                                {browser}
                              </span>
                            ))}
                          </div>
                        </div>

                        <a
                          href={manager.href}
                          target="_blank"
                          rel="noreferrer noopener"
                          className={`mt-6 inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-xl text-[14.5px] font-semibold transition-all ${
                            isTM
                              ? 'primary-button btn-shine'
                              : 'border-2 border-[#0066FF] bg-white text-[#0066FF] hover:bg-[#0066FF] hover:text-white'
                          }`}
                        >
                          前往官网安装
                          <ArrowUpRight className="h-4 w-4" strokeWidth={2} />
                        </a>
                      </div>
                    );
                  })}
                </motion.div>
              )}

              {step === 1 && (
                <motion.div
                  key="step-1"
                  initial={{ opacity: 0, x: 14 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -12 }}
                  transition={{ duration: 0.28, ease: EASE }}
                  className="flex flex-col gap-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-[15.5px] font-medium text-[#334155]">
                      扩展管理页 → 篡改猴「详细信息」→ 开启{' '}
                      <strong className="font-bold text-[#0055DD]">
                        允许用户脚本
                      </strong>
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <CopyButton
                        value="edge://extensions/"
                        label="edge://extensions/"
                        variant="chip"
                        className="rounded-lg font-mono text-[13px]"
                      />
                      <CopyButton
                        value="chrome://extensions/"
                        label="chrome://extensions/"
                        variant="chip"
                        className="rounded-lg font-mono text-[13px]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {[0, 1].map((idx) => {
                      const shot = installScreenshots[idx];
                      return (
                        <motion.button
                          key={shot.id}
                          whileHover={{ y: -3 }}
                          type="button"
                          onClick={() => openShot(idx)}
                          className="group overflow-hidden rounded-2xl border border-[#CBD5E1] bg-white text-left shadow-[0_12px_28px_-14px_rgba(15,23,42,0.2)] transition-colors hover:border-[#0066FF]/45"
                        >
                          <div className="flex items-center justify-between border-b border-[#E2E8F0] px-4 py-2.5 text-[13.5px] font-bold text-[#0A0A0C]">
                            <span>{shot.caption}</span>
                            <Expand className="h-4 w-4 text-[#64748B] group-hover:text-[#0066FF]" />
                          </div>
                          <div className="flex h-[220px] items-center justify-center bg-[#202124] p-3">
                            <img
                              src={shot.src}
                              alt={shot.alt}
                              className="max-h-full w-auto max-w-full rounded-md object-contain"
                            />
                          </div>
                        </motion.button>
                      );
                    })}
                  </div>
                </motion.div>
              )}

              {step === 2 && (
                <motion.div
                  key="step-2"
                  initial={{ opacity: 0, x: 14 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -12 }}
                  transition={{ duration: 0.28, ease: EASE }}
                  className="flex flex-col gap-4"
                >
                  <div className="inline-flex w-fit flex-wrap gap-1 rounded-xl bg-[#EEF2F7] p-1">
                    {(
                      [
                        ['release', '一键安装（推荐）'],
                        ['drag', '拖拽本地文件'],
                        ['source', '源码本地构建'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setMethod(id)}
                        className={`relative h-9 rounded-lg px-4 text-[13.5px] font-bold transition-colors ${
                          method === id
                            ? 'text-[#0066FF]'
                            : 'text-[#475569] hover:text-[#0A0A0C]'
                        }`}
                      >
                        {method === id ? (
                          <motion.span
                            layoutId="install-method-tab"
                            transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                            className="absolute inset-0 rounded-lg bg-white shadow-xs"
                          />
                        ) : null}
                        <span className="relative z-10">{label}</span>
                      </button>
                    ))}
                  </div>

                  {method === 'release' && (
                    <div
                      onMouseMove={handleSpotlightMove}
                      className="unslop-card p-7"
                    >
                      <h3 className="text-[20px] font-bold text-[#0A0A0C]">
                        点击直链，脚本管理器自动弹出安装确认页
                      </h3>
                      <p className="mt-2 text-[15px] text-[#475569]">
                        拉取 GitHub Releases 最新打包的{' '}
                        <code className="rounded-md bg-[#EEF5FF] px-2 py-0.5 font-mono text-[13.5px] font-semibold text-[#0055DD]">
                          unipus-ai-helper.user.js
                        </code>
                      </p>
                      <div className="mt-6 flex flex-wrap items-center gap-3">
                        <a
                          href={site.installUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="primary-button btn-shine inline-flex h-11 items-center gap-2 rounded-xl px-6 text-[15px] font-semibold"
                        >
                          <Download className="h-4.5 w-4.5" strokeWidth={2} />
                          一键安装 {site.version} (.user.js)
                        </a>
                        <a
                          href={site.releasesUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="inline-flex h-11 items-center gap-1.5 rounded-xl border border-[#CBD5E1] bg-white px-5 text-[14.5px] font-semibold text-[#0A0A0C] hover:border-[#0066FF]/45 hover:text-[#0066FF]"
                        >
                          全部 Releases
                          <ArrowUpRight className="h-4 w-4" />
                        </a>
                      </div>
                    </div>
                  )}

                  {method === 'drag' && (
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      {[
                        ['01', '打开管理面板', '点击右上角油猴或脚本猫图标进入管理面板。'],
                        ['02', '拖入脚本文件', '将 dist/unipus-ai-helper.user.js 拖入窗口。'],
                        ['03', '点击安装', '在自动弹出的确认页点击「安装」完成。'],
                      ].map(([n, title, desc]) => (
                        <div
                          key={n}
                          onMouseMove={handleSpotlightMove}
                          className="unslop-card p-5"
                        >
                          <span className="font-mono text-[13px] font-bold text-[#0066FF]">
                            STEP {n}
                          </span>
                          <div className="mt-2 text-[17px] font-bold text-[#0A0A0C]">
                            {title}
                          </div>
                          <p className="mt-1.5 text-[14px] leading-relaxed text-[#475569]">
                            {desc}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}

                  {method === 'source' && (
                    <div className="overflow-hidden rounded-2xl border border-[#BFDBFE] bg-[#F0F7FF]">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#BFDBFE]/70 bg-white px-4 py-3 sm:px-5">
                        <span className="inline-flex items-center gap-2 font-mono text-[12px] font-semibold text-[#0055DD] sm:text-[13px]">
                          <Terminal className="h-4 w-4 shrink-0" />
                          Node.js 18+ · 输出至 dist/unipus-ai-helper.user.js
                        </span>
                        <CopyButton
                          value={sourceBuildCommands.join('\n')}
                          label="复制命令"
                          variant="light"
                        />
                      </div>
                      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-[1.85] text-[#0F172A] sm:p-5 sm:text-[14.5px]">
                        <code>{sourceBuildCommands.join('\n')}</code>
                      </pre>
                    </div>
                  )}
                </motion.div>
              )}

              {step === 3 && (
                <motion.div
                  key="step-3"
                  initial={{ opacity: 0, x: 14 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -12 }}
                  transition={{ duration: 0.28, ease: EASE }}
                  className="grid grid-cols-1 gap-5 sm:grid-cols-12 sm:items-center"
                >
                  <div className="flex flex-col gap-3.5 sm:col-span-5">
                    <div className="rounded-2xl border border-[#BFDBFE] bg-[#EFF6FF] p-4">
                      <div className="text-[16px] font-bold text-[#1E3A8A]">
                        点击「总是允许全部域名」
                      </div>
                      <p className="mt-1 text-[14px] leading-relaxed text-[#1E40AF]/85">
                        首次跨源提示点左下角推荐项，避免后续反复弹窗。
                      </p>
                    </div>

                    <div className="flex items-start gap-2.5 rounded-2xl border border-[#FDE68A] bg-[#FFFBEB] p-4 text-[13.5px] font-medium leading-relaxed text-[#92400E]">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                      <span>
                        切勿添加 <code className="font-mono font-bold">@noframes</code>，否则新版 ipub 子框架无法注入。
                      </span>
                    </div>

                    <a
                      href={site.ucloudUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="primary-button btn-shine inline-flex h-11 items-center justify-center gap-1.5 rounded-xl px-5 text-[14.5px] font-semibold"
                    >
                      打开 U 校园验证生效
                      <ArrowUpRight className="h-4 w-4" strokeWidth={2} />
                    </a>
                  </div>

                  <motion.button
                    whileHover={{ y: -3 }}
                    type="button"
                    onClick={() => openShot(2)}
                    className="group overflow-hidden rounded-2xl border border-[#CBD5E1] bg-white text-left shadow-[0_14px_30px_-14px_rgba(15,23,42,0.18)] transition-colors hover:border-[#0066FF]/45 sm:col-span-7"
                  >
                    <div className="flex items-center justify-between border-b border-[#E2E8F0] px-4 py-2.5 text-[13.5px] font-bold text-[#0A0A0C]">
                      <span>跨源授权提示（点击放大）</span>
                      <Expand className="h-4 w-4 text-[#64748B] group-hover:text-[#0066FF]" />
                    </div>
                    <div className="flex h-[256px] items-center justify-center bg-[#F8FAFC] p-3">
                      <img
                        src={installScreenshots[2].src}
                        alt={installScreenshots[2].alt}
                        className="max-h-full w-auto max-w-full rounded-md object-contain"
                      />
                    </div>
                  </motion.button>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Mobile / Tablet Next & Prev Controls right below stage */}
            <div className="mt-4 flex items-center gap-2.5 lg:hidden">
              <button
                type="button"
                disabled={step === 0}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="h-11 flex-1 rounded-xl border border-[#CBD5E1] bg-white text-[14px] font-semibold text-[#1E293B] transition hover:border-[#0066FF]/40 disabled:cursor-not-allowed disabled:opacity-40"
              >
                上一步
              </button>
              <button
                type="button"
                disabled={step === STEPS.length - 1}
                onClick={() => setStep((s) => Math.min(STEPS.length - 1, s + 1))}
                className="primary-button h-11 flex-1 rounded-xl text-[14px] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
              >
                下一步
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
