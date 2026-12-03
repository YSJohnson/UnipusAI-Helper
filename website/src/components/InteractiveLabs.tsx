import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { RefreshCw, Shield, SlidersHorizontal, Volume2 } from 'lucide-react';
import { AppleSwitch } from './AppleSwitch';
import { handleSpotlightMove } from '../lib/spotlight';

type PresetId = '100' | '92' | '85' | 'range';
type SkipMode = 'off' | 'follow_aloud' | 'all';

interface SimQuestion {
  id: number;
  label: string;
  unit: string;
  protected?: boolean;
}

const QUESTIONS: SimQuestion[] = [
  { id: 1, label: '单选 #1', unit: '小题' },
  { id: 2, label: '单选 #2', unit: '小题' },
  { id: 3, label: '判断 #3', unit: '小题' },
  { id: 4, label: '填空 空1', unit: '分空' },
  { id: 5, label: '填空 空2', unit: '分空' },
  { id: 6, label: '填空 空3', unit: '分空' },
  { id: 7, label: '匹配 空1', unit: '分空' },
  { id: 8, label: '匹配 空2', unit: '分空' },
  { id: 9, label: '短文写作', unit: '不扰动', protected: true },
  { id: 10, label: '句子跟读', unit: '不扰动', protected: true },
];

const OBJECTIVE_COUNT = 8;

function sampleWrongIndices(count: number, seed: number): Set<number> {
  const pool = [0, 1, 2, 3, 4, 5, 6, 7];
  let s = (seed * 9301 + 49297) % 233280;
  for (let i = pool.length - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280;
    const j = s % (i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return new Set(pool.slice(0, Math.max(0, Math.min(OBJECTIVE_COUNT, count))));
}

export function InteractiveLabs() {
  const [preset, setPreset] = useState<PresetId>('85');
  const [sliderValue, setSliderValue] = useState(85);
  const [seed, setSeed] = useState(3);

  const [skipMode, setSkipMode] = useState<SkipMode>('off');
  const [vocabRecord, setVocabRecord] = useState(true);
  const [ttsReady, setTtsReady] = useState(true);

  const effectiveTarget = preset === 'range' ? 85 : sliderValue;
  const targetFloor = preset === 'range' ? 80 : sliderValue;

  const wrongCount = useMemo(() => {
    if (effectiveTarget >= 100) return 0;
    const desiredCorrect = Math.round((effectiveTarget / 100) * OBJECTIVE_COUNT);
    const minCorrect = targetFloor >= 60 ? Math.ceil(OBJECTIVE_COUNT * 0.6) : 0;
    return OBJECTIVE_COUNT - Math.max(desiredCorrect, minCorrect);
  }, [effectiveTarget, targetFloor]);

  const wrongIndices = useMemo(
    () => sampleWrongIndices(wrongCount, seed),
    [wrongCount, seed],
  );

  const simulatedAccuracy =
    Math.round(((OBJECTIVE_COUNT - wrongIndices.size) / OBJECTIVE_COUNT) * 1000) /
    10;

  const linkedThreshold =
    effectiveTarget >= 100 ? 80 : Math.max(40, Math.min(80, targetFloor - 10));

  const selectPreset = (next: PresetId) => {
    setPreset(next);
    if (next === '100') setSliderValue(100);
    if (next === '92') setSliderValue(92);
    if (next === '85') setSliderValue(85);
    if (next === 'range') setSliderValue(85);
    setSeed((n) => n + 1);
  };

  const routes = useMemo(() => {
    const vocabBadge =
      skipMode !== 'off'
        ? { text: '跳过保留', tone: 'amber' as const }
        : vocabRecord
          ? { text: '原声注入', tone: 'emerald' as const }
          : { text: '仅翻页不录', tone: 'blue' as const };

    const followBadge =
      skipMode !== 'off'
        ? { text: '跳过保留', tone: 'amber' as const }
        : { text: '原声注入', tone: 'emerald' as const };

    const freeSpeakBadge =
      skipMode === 'all'
        ? { text: '跳过全部', tone: 'amber' as const }
        : ttsReady
          ? { text: 'TTS 注入', tone: 'emerald' as const }
          : { text: '安全跳过', tone: 'neutral' as const };

    const imageBadge =
      skipMode === 'all'
        ? { text: '跳过全部', tone: 'amber' as const }
        : { text: '多模态直取', tone: 'blue' as const };

    return [
      { title: '词汇卡跟读', badge: vocabBadge },
      { title: '句子 / 段落跟读', badge: followBadge },
      { title: '无样音自由口语', badge: freeSpeakBadge },
      { title: '带图口语 / 听力图', badge: imageBadge },
    ];
  }, [skipMode, vocabRecord, ttsReady]);

  const badgeToneClass = {
    emerald: 'bg-[#10B981] text-white shadow-[0_4px_12px_-3px_rgba(16,185,129,0.5)]',
    blue: 'bg-[#0066FF] text-white shadow-[0_4px_12px_-3px_rgba(0,102,255,0.5)]',
    amber: 'bg-[#F59E0B] text-white shadow-[0_4px_12px_-3px_rgba(245,158,11,0.5)]',
    neutral: 'bg-[#64748B] text-white',
  };

  const sliderPercent = ((sliderValue - 60) / 40) * 100;

  return (
    <section aria-labelledby="labs-title" className="w-full">
      <div className="mx-auto w-full max-w-[1200px] px-4 sm:px-6">
        <h2
          id="labs-title"
          className="text-[28px] font-bold leading-[1.16] tracking-[-0.028em] text-[#0A0A0C] sm:text-[40px]"
        >
          目标正确率与
          <span className="bg-gradient-to-r from-[#0055FF] to-[#10B981] bg-clip-text text-transparent">
            口语路由
          </span>
        </h2>

        <div className="mt-5 grid grid-cols-1 gap-5 sm:mt-6 sm:gap-6 lg:grid-cols-12">
          {/* Left 7 cols: Kinetic Accuracy Control */}
          <div
            onMouseMove={handleSpotlightMove}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-7"
          >
            <div>
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#0066FF] to-[#0EA5E9] text-white shadow-[0_8px_18px_-5px_rgba(0,102,255,0.55)] sm:h-11 sm:w-11">
                    <SlidersHorizontal className="h-5 w-5" strokeWidth={2} />
                  </span>
                  <div>
                    <h3 className="text-[18px] font-bold text-[#0A0A0C] sm:text-[20px]">
                      目标正确率
                    </h3>
                    <p className="text-[12.5px] text-[#475569] sm:text-[13.5px]">
                      按小题与填空分空控分 · 跨页自动拉齐
                    </p>
                  </div>
                </div>

                <motion.div
                  key={`${preset}-${sliderValue}`}
                  initial={{ scale: 0.9, opacity: 0.6 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ type: 'spring', stiffness: 500, damping: 28 }}
                  className="shrink-0 bg-gradient-to-r from-[#0055FF] to-[#0EA5E9] bg-clip-text font-mono text-[32px] font-bold leading-none tracking-[-0.03em] text-transparent min-[390px]:text-[36px] sm:text-[48px]"
                >
                  {preset === 'range' ? '80–90%' : `${sliderValue}%`}
                </motion.div>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 sm:mt-5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ['100', '100%'],
                      ['92', '92%'],
                      ['85', '85%'],
                      ['range', '80–90%'],
                    ] as const
                  ).map(([id, label]) => {
                    const active = preset === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => selectPreset(id)}
                        className={`relative isolate h-9 rounded-xl px-3 text-[13px] font-semibold transition-colors duration-150 sm:px-4 sm:text-[14px] ${
                          active
                            ? 'text-white'
                            : 'border border-[#CBD5E1] bg-[#F8FAFC] text-[#334155] hover:border-[#0066FF]/40 hover:text-[#0066FF]'
                        }`}
                      >
                        {active ? (
                          <motion.span
                            layoutId="accuracy-preset-pill"
                            transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                            className="absolute inset-0 -z-10 rounded-xl bg-gradient-to-r from-[#0066FF] to-[#0EA5E9] shadow-[0_6px_14px_-4px_rgba(0,102,255,0.55)]"
                          />
                        ) : null}
                        {label}
                      </button>
                    );
                  })}
                </div>

                <motion.button
                  whileTap={{ scale: 0.94 }}
                  type="button"
                  onClick={() => setSeed((n) => n + 1)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[#CBD5E1] bg-white px-3.5 text-[14px] font-semibold text-[#0A0A0C] transition-colors hover:border-[#0066FF] hover:text-[#0066FF]"
                >
                  <RefreshCw className="h-4 w-4 text-[#0066FF]" strokeWidth={2} />
                  重新抽样
                </motion.button>
              </div>

              <div className="mt-5">
                <input
                  type="range"
                  min={60}
                  max={100}
                  step={1}
                  aria-label="目标正确率滑块"
                  value={sliderValue}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    setSliderValue(next);
                    setPreset(
                      next === 100 ? '100' : next === 92 ? '92' : '85',
                    );
                  }}
                  className="tactile-slider"
                  style={{
                    background: `linear-gradient(90deg, #0066FF 0%, #0EA5E9 ${sliderPercent}%, #E2E8F0 ${sliderPercent}%, #E2E8F0 100%)`,
                  }}
                />
              </div>

              <div className="mt-5 flex flex-wrap items-center gap-5 text-[13.5px] font-semibold text-[#334155]">
                <span className="inline-flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#10B981]" />
                  标准答案
                </span>
                <span className="inline-flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#F59E0B]" />
                  控分错项
                </span>
                <span className="inline-flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#0066FF]" />
                  主观保护
                </span>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                {QUESTIONS.map((q, index) => {
                  const isProtected = Boolean(q.protected);
                  const isWrong = !isProtected && wrongIndices.has(index);
                  const tileClass = isProtected
                    ? 'border-[#93C5FD] bg-gradient-to-b from-[#EFF6FF] to-[#DBEAFE]/65 text-[#1D4ED8]'
                    : isWrong
                      ? 'border-[#FBBF24] bg-gradient-to-b from-[#FFFBEB] to-[#FEF3C7] text-[#B45309] shadow-[0_6px_14px_-6px_rgba(245,158,11,0.55)]'
                      : 'border-[#6EE7B7] bg-gradient-to-b from-[#ECFDF5] to-[#D1FAE5]/65 text-[#047857]';

                  return (
                    <motion.div
                      key={`${q.id}-${isWrong ? 'w' : 'c'}`}
                      initial={{ scale: 0.92, opacity: 0.7 }}
                      animate={{ scale: 1, opacity: 1 }}
                      whileHover={{ y: -2 }}
                      transition={{ type: 'spring', stiffness: 500, damping: 28 }}
                      className={`flex h-14 flex-col items-center justify-center rounded-xl border-2 px-2 text-center ${tileClass}`}
                    >
                      <span className="text-[10.5px] leading-none font-semibold opacity-70">
                        {q.unit}
                      </span>
                      <span className="mt-1 text-[13.5px] leading-none font-bold">
                        {q.label}
                      </span>
                    </motion.div>
                  );
                })}
              </div>
            </div>

            <div className="mt-5 grid grid-cols-3 divide-x divide-[#0F172A]/[0.08] rounded-2xl border border-[#DBEAFE] bg-gradient-to-r from-[#F8FBFF] to-[#F0F7FF] py-3 sm:mt-6 sm:py-3.5">
              <div className="px-2.5 sm:px-4">
                <div className="truncate text-[11.5px] font-medium text-[#475569] sm:text-[13px]">
                  模拟客观正确率
                </div>
                <div className="mt-0.5 whitespace-nowrap font-mono text-[17px] font-bold text-[#0066FF] sm:text-[22px]">
                  {simulatedAccuracy}%
                </div>
              </div>
              <div className="px-2.5 sm:px-4">
                <div className="truncate text-[11.5px] font-medium text-[#475569] sm:text-[13px]">
                  联动重做下限
                </div>
                <div className="mt-0.5 whitespace-nowrap font-mono text-[17px] font-bold text-[#0A0A0C] sm:text-[22px]">
                  {linkedThreshold} 分
                </div>
              </div>
              <div className="px-2.5 sm:px-4">
                <div className="truncate text-[11.5px] font-medium text-[#475569] sm:text-[13px]">
                  v3 提交底线
                </div>
                <div className="mt-0.5 inline-flex items-center gap-1 whitespace-nowrap font-mono text-[16px] font-bold text-[#059669] sm:gap-1.5 sm:text-[20px]">
                  <Shield className="h-4 w-4 shrink-0 sm:h-4.5 sm:w-4.5" strokeWidth={2.2} />
                  ≥ 60%
                </div>
              </div>
            </div>
          </div>

          {/* Right 5 cols: Vibrant All-Light Speaking Router */}
          <div
            onMouseMove={handleSpotlightMove}
            className="unslop-card flex flex-col justify-between p-4.5 sm:p-6 lg:col-span-5"
          >
            <div>
              <div className="flex items-center gap-3">
                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#10B981] to-[#06B6D4] text-white shadow-[0_8px_18px_-5px_rgba(16,185,129,0.5)] sm:h-11 sm:w-11">
                  <Volume2 className="h-5 w-5" strokeWidth={2} />
                </span>
                <div>
                  <h3 className="text-[18px] font-bold text-[#0A0A0C] sm:text-[20px]">
                    口语与录音策略
                  </h3>
                  <p className="text-[13px] text-[#475569] sm:text-[14px]">
                    按题型动态分流，未配语音安全跳过
                  </p>
                </div>
              </div>

              <div className="mt-5 grid grid-cols-3 gap-1 rounded-xl bg-[#EEF2F7] p-1">
                {(
                  [
                    ['off', '关闭跳过'],
                    ['follow_aloud', '仅跳跟读'],
                    ['all', '跳过全部'],
                  ] as const
                ).map(([mode, label]) => {
                  const active = skipMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setSkipMode(mode)}
                      className={`relative h-10 rounded-lg text-[13px] font-bold transition-colors duration-150 sm:h-9 sm:text-[13.5px] ${
                        active ? 'text-[#0066FF]' : 'text-[#475569] hover:text-[#0A0A0C]'
                      }`}
                    >
                      {active ? (
                        <motion.span
                          layoutId="skip-mode-pill"
                          transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                          className="absolute inset-0 rounded-lg bg-white shadow-[0_2px_6px_rgba(15,23,42,0.08)]"
                        />
                      ) : null}
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="mt-4 divide-y divide-[#0F172A]/[0.07] rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] px-4">
                <div className="flex h-12 items-center justify-between">
                  <span className="text-[15px] font-semibold text-[#0A0A0C]">
                    词汇逐词录音
                  </span>
                  <AppleSwitch
                    checked={vocabRecord}
                    onChange={() => setVocabRecord((v) => !v)}
                    label="词汇逐词录音"
                  />
                </div>
                <div className="flex h-12 items-center justify-between">
                  <span className="text-[15px] font-semibold text-[#0A0A0C]">
                    已配置在线 TTS
                  </span>
                  <AppleSwitch
                    checked={ttsReady}
                    onChange={() => setTtsReady((v) => !v)}
                    label="已配置在线 TTS"
                  />
                </div>
              </div>
            </div>

            <div className="mt-5 divide-y divide-[#0F172A]/[0.07] border-t border-[#0F172A]/[0.08]">
              {routes.map((row) => (
                <div
                  key={row.title}
                  className="flex h-13 items-center justify-between gap-3"
                >
                  <span className="text-[15px] font-bold text-[#0A0A0C]">
                    {row.title}
                  </span>
                  <motion.span
                    key={row.badge.text}
                    initial={{ scale: 0.88, opacity: 0.6 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ type: 'spring', stiffness: 480, damping: 26 }}
                    className={`rounded-full px-3.5 py-1 text-[13px] font-bold ${
                      badgeToneClass[row.badge.tone]
                    }`}
                  >
                    {row.badge.text}
                  </motion.span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
