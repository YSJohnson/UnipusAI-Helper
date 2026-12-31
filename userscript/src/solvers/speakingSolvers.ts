/**
 * 口语 / 录音作答器（`speakingSolvers`）。
 *
 * 浏览器原生虚拟麦克风：
 * - `installVirtualMicHook` 在 document-start 阶段覆写 `getUserMedia`；
 * - 本模块负责把音频字节 decode 后写入 `win.__ucRec`、`arm(true)`，结束后 **必须**
 *   在 `finally` 中 `arm(false)` 恢复真实麦克风。
 *
 * 所有等待都通过注入的 `now` / `sleepFn` 驱动，便于离线验证重试、超时与跳过语义。
 */

import type { LogLevel, Question, RecordItem, UserConfig } from '../types/models';
import { questionTypeName } from '../types/models';
import { PromptBuilder } from '../api/aiClient';
import { installVirtualMicHook, type VirtualMicController } from '../browser/bootstrap';
import {
  cleanText,
  elementText,
  extractImagesAsDataUrls,
  isReallyVisible,
  jsMouseClick,
  resolveDocument,
  safeClick,
} from '../browser/domUtils';
import { cleanSpeechScript } from '../core/answerParser';
import { getPageWindow, gmRequestPromise } from '../core/gm';
import { clamp, sleep } from '../core/py';
import { shouldSkipRecordQuestion } from '../core/recordSkip';
import {
  completeBlankSpeakingLines,
  extractFiberRecordAudioUrl,
  extractFiberReferenceText,
  walkReactFibers,
  fillRecordBlankTemplate,
  hasBlankPlaceholder,
  insertOfficialPhraseIntoTemplate,
  isBlankFillSpeakingContext,
  stripSpeakerAndScoreNoise,
  type ResolvedRecordLineSource,
} from './speaking/blankSpeaking';
import { runRolePlay } from './speaking/rolePlay';
import { answerScript, parseSpeakingDecision, recordingLimit, scriptTarget } from './speaking/intent';

// --------------------------------------------------------------------------- //
// 音频下载（LRU 64）
// --------------------------------------------------------------------------- //

const AUDIO_REFERER = 'https://ucontent.unipus.cn/';
export const AUDIO_CACHE_LIMIT = 64;
export const RECORD_LEAD_PAD = 0.8;
export const RECORD_RETRY_PAD = 1.3;
export const RECORD_MAX_SECONDS = 105;

const audioCache = new Map<string, ArrayBuffer>();

/** 测试隔离用；生产不调用。 */
export function clearAudioBytesCache(): void {
  audioCache.clear();
}

function toArrayBuffer(value: unknown): ArrayBuffer | null {
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  if (value && Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    return value as ArrayBuffer;
  }
  return null;
}

function rememberAudio(key: string, buffer: ArrayBuffer): void {
  audioCache.delete(key);
  audioCache.set(key, buffer);
  while (audioCache.size > AUDIO_CACHE_LIMIT) {
    const oldest = audioCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    audioCache.delete(oldest);
  }
}

export interface AudioFetchDeps {
  /** 测试注入：直接返回字节，不再走网络。 */
  fetcher?: (url: string, headers: Record<string, string>) => Promise<ArrayBuffer | null>;
  cache?: Map<string, ArrayBuffer>;
}

/** `_download_record_audio`：带 Referer 下载音频，按 URL（去 fragment）LRU 缓存。 */
export async function fetchAudioBytes(
  url: string,
  deps: AudioFetchDeps = {},
): Promise<ArrayBuffer | null> {
  let source = String(url ?? '').trim();
  if (!source) return null;
  if (source.startsWith('//')) source = `https:${source}`;
  if (!/^https?:\/\//i.test(source) && !source.startsWith('data:')) return null;
  const key = source.split('#')[0];
  const cache = deps.cache ?? audioCache;
  const cached = cache.get(key);
  if (cached) {
    if (cache !== audioCache) {
      cache.delete(key);
      cache.set(key, cached);
    } else {
      rememberAudio(key, cached);
    }
    return cached;
  }

  if (source.startsWith('data:')) {
    const match = /^data:[^;]*;base64,(.*)$/i.exec(source);
    if (!match) return null;
    try {
      const binary = atob(match[1]);
      if (!binary.length) return null;
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const buffer = bytes.buffer;
      cache.set(key, buffer);
      return buffer;
    } catch {
      return null;
    }
  }

  try {
    let buffer: ArrayBuffer | null = null;
    if (deps.fetcher) {
      buffer = await deps.fetcher(key, { Referer: AUDIO_REFERER });
    } else {
      const response = await gmRequestPromise({
        method: 'GET',
        url: key,
        headers: { Referer: AUDIO_REFERER },
        responseType: 'arraybuffer',
        timeout: 30000,
      });
      if (response.status >= 200 && response.status < 300) {
        buffer = toArrayBuffer(response.response);
      }
    }
    if (!buffer || buffer.byteLength === 0) return null;
    if (cache !== audioCache) cache.set(key, buffer);
    else rememberAudio(key, buffer);
    return buffer;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// 虚拟麦克风
// --------------------------------------------------------------------------- //

export interface VirtualMicLoadResult {
  ok: boolean;
  dur?: number;
  srcDur?: number;
  error?: string;
}

function pageWindow(win?: Window | null): (Window & typeof globalThis) | null {
  // P0-1：未显式传入时必须先取页面真实窗口（`unsafeWindow`），再回退沙箱 `window`。
  if (win) return win as Window & typeof globalThis;
  const page = getPageWindow();
  if (page) return page;
  if (typeof window !== 'undefined') return window as Window & typeof globalThis;
  return null;
}

export function virtualMicOf(win?: Window | null): VirtualMicController | null {
  const page = pageWindow(win) as
    | (Window & typeof globalThis & { __ucRec?: VirtualMicController })
    | null;
  if (!page) return null;
  if (page.__ucRec) return page.__ucRec;
  return installVirtualMicHook(page);
}

/**
 * 把音频写入虚拟麦克风并武装。返回的 `dur` 是「前置 pad + 可用音频长度」，
 * 调用方应使用它在录音时等待 `dur` 秒再停止。
 *
 * 注意：本函数只负责 arm(true)；调用方必须在 `finally` 中调用
 * `disarmVirtualMic(win)`（各 solve* 已内置）。
 */
export async function loadAudioIntoVirtualMic(
  win: Window | null | undefined,
  bytes: ArrayBuffer | Uint8Array,
  pad = 0.8,
  maxDur = 0,
): Promise<VirtualMicLoadResult> {
  const mic = virtualMicOf(win);
  if (!mic) return { ok: false, error: '虚拟麦克风不可用' };
  const result = await mic.loadAudioBytes(bytes, pad, maxDur);
  if (!result.ok) return { ok: false, error: result.error };
  mic.arm(true);
  return { ok: true, dur: result.dur, srcDur: result.srcDur };
}

export function disarmVirtualMic(win?: Window | null): void {
  try {
    virtualMicOf(win)?.arm(false);
  } catch {
    // ignore
  }
}

async function decodeBuffers(
  win: Window | null | undefined,
  buffers: ArrayBuffer[],
): Promise<AudioBuffer[]> {
  const mic = virtualMicOf(win);
  const page = (win ?? getPageWindow()) as (Window & typeof globalThis) | null;
  const PageUint8Array =
    (page as unknown as { Uint8Array?: typeof Uint8Array } | null)?.Uint8Array ?? Uint8Array;
  const exportFn = (
    globalThis as unknown as {
      exportFunction?: <F extends (...args: never[]) => unknown>(
        fn: F,
        targetScope: object,
        options?: { defineAs?: string },
      ) => F;
    }
  ).exportFunction;
  const exportCallback = <F extends (...args: never[]) => unknown>(fn: F): F => {
    if (typeof exportFn !== 'function' || !page) return fn;
    try {
      return exportFn(fn, page);
    } catch {
      return fn;
    }
  };
  const out: AudioBuffer[] = [];
  for (const buffer of buffers) {
    try {
      if (typeof mic?.decodeAudioBytes === 'function') {
        const decoded = await mic.decodeAudioBytes(buffer);
        if (decoded) {
          out.push(decoded);
          continue;
        }
      }
      const ctx = mic?.ctxOf();
      if (!ctx || typeof ctx.decodeAudioData !== 'function') continue;
      const bytes = new Uint8Array(buffer);
      const pageBytes = new PageUint8Array(bytes.byteLength);
      pageBytes.set(bytes);
      const arrayBuffer = pageBytes.buffer.slice(
        pageBytes.byteOffset,
        pageBytes.byteOffset + pageBytes.byteLength,
      ) as ArrayBuffer;
      const decoded = await new Promise<AudioBuffer | null>((resolve) => {
        let settled = false;
        const done = (value: AudioBuffer | null): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        try {
          const maybePromise = ctx.decodeAudioData(arrayBuffer);
          if (maybePromise && typeof (maybePromise as Promise<AudioBuffer>).then === 'function') {
            (maybePromise as Promise<AudioBuffer>).then(
              (value) => done(value),
              () => done(null),
            );
            return;
          }
        } catch {
          // 旧实现或单测 mock 需要回调参数，继续走下方回退路径
        }
        try {
          const safeDone = exportCallback((value: AudioBuffer) => done(value));
          const safeFail = exportCallback(() => done(null));
          const maybe = ctx.decodeAudioData(arrayBuffer, safeDone, safeFail);
          if (maybe && typeof (maybe as Promise<AudioBuffer>).then === 'function') {
            (maybe as Promise<AudioBuffer>).then(
              (value) => done(value),
              () => done(null),
            );
          }
        } catch {
          done(null);
        }
      });
      if (decoded) out.push(decoded);
    } catch {
      // ignore
    }
  }
  return out;
}

// --------------------------------------------------------------------------- //
// 通用
// --------------------------------------------------------------------------- //

export type SpeakingOutcome = 'done' | 'failed' | 'skipped_record' | 'skipped_no_ai' | 'skipped_no_tts';

export interface SpeakingAiDeps {
  enabled?: boolean;
  ask?(prompt: string, options?: { screenshot?: string | null }): Promise<string | null>;
}

export interface SpeakingSynthDeps {
  readonly enabled?: boolean;
  synthesize?(text: string, options?: { voice?: string; model?: string }): Promise<ArrayBuffer | null>;
}

function isTtsEnabled(synth: SpeakingSynthDeps | null | undefined): boolean {
  return Boolean(synth && typeof synth.synthesize === 'function' && synth.enabled !== false);
}

export type SolverLogLike =
  | ((message: string, level?: LogLevel) => void)
  | { log(message: string, level?: LogLevel): unknown };

function loggerOf(
  log?: (message: string, level?: LogLevel) => void,
  logger?: SolverLogLike | null,
): (message: string, level?: LogLevel) => void {
  if (log) return log;
  if (typeof logger === 'function') return logger;
  if (logger && typeof logger.log === 'function') return (message, level) => logger.log(message, level);
  return () => undefined;
}

export interface SpeakingDeps {
  doc?: Document | null;
  logger?: SolverLogLike | null;
  win?: Window | null;
  config?: Partial<UserConfig>;
  aiClient?: SpeakingAiDeps | null;
  synthesizer?: SpeakingSynthDeps | null;
  promptBuilder?: PromptBuilder;
  log?: (message: string, level?: LogLevel) => void;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  fetchAudio?: (url: string) => Promise<ArrayBuffer | null>;
  imageExtractor?: (elements: Element[]) => Promise<string[]>;
  /** 测试 / 真实场景可缩短的等待上限。 */
  recordUploadTimeoutMs?: number;
  recordFinishTimeoutMs?: number;
  oralTimeoutMs?: number;
  rolePlayTimeoutMs?: number;
  cardTimeoutMs?: number;
  /** 自由口语的朗读目标秒数（与 RECORD_MAX_SECONDS * 0.85 对齐）。 */
  targetSeconds?: number;
  /** 可选官方参考句列表（与当前录音题各行一一对应，仅用于无原声跟读/挖空口语）。 */
  officialScripts?: readonly string[];
}

const RECORD_BUTTON_SELECTOR = [
  '.record-icon.button-record',
  '.ucomp-recorder .button-record',
  '.button-record',
  '.oral-record-btn',
  '.record-btn',
  '.record-button',
  '[class*="record"][class*="btn"]',
].join(', ');

function resolveWin(deps: SpeakingDeps): Window & typeof globalThis | null {
  if (deps.win) return deps.win as Window & typeof globalThis;
  if (typeof window !== 'undefined') return window as Window & typeof globalThis;
  return null;
}

function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element)) : '';
}

function queryAll(root: ParentNode, selector: string, win?: Window | null): Element[] {
  try {
    return [...root.querySelectorAll(selector)].filter((element) =>
      isReallyVisible(element, win),
    );
  } catch {
    return [];
  }
}

function first(root: ParentNode | null, selectors: readonly string[], win?: Window | null): Element | null {
  if (!root) return null;
  for (const selector of selectors) {
    for (const element of queryAll(root, selector, win)) return element;
  }
  return null;
}

/**
 * B-8：参考音频发现（Python `RECORD_ITEMS_JS.audioOf`）。
 * - `.audio-replay` 里的是「我的录音」，绝不能当原声；
 * - 只接受 http(s) / data URL；
 * - 优先 `.question-audio` 内的 audio，最后回退 `.question-audio.audio-origin[title]`。
 */
function audioSrc(root: Element | null | undefined): string {
  if (!root) return '';
  const seen = new Set<Element>();
  const usable: Array<{ element: Element; src: string }> = [];
  for (const node of root.querySelectorAll('audio[src], audio[data-src], source[src]')) {
    if (seen.has(node)) continue;
    seen.add(node);
    if (node.closest('.audio-replay')) continue;
    const src = String(node.getAttribute('src') ?? node.getAttribute('data-src') ?? '').trim();
    if (!/^(https?:|data:)/i.test(src)) continue;
    usable.push({ element: node, src });
  }
  const origin = usable.find((item) => Boolean(item.element.closest('.question-audio')));
  if (origin) return origin.src;
  if (usable.length) return usable[0].src;
  const originNode = root.querySelector('.question-audio.audio-origin[title]');
  const title = String(originNode?.getAttribute('title') ?? '').trim();
  if (/^(https?:|data:)/i.test(title)) return title;
  return '';
}

function scoreOf(root: Element | null | undefined): number | null {
  if (!root) return null;
  const own =
    root.matches('.score_layout, .score, [class*="score"]') ? textOf(root) : '';
  const hit = (own || textOf(root.querySelector('.score_layout, .score, [class*="score"]'))).match(
    /(\d{1,3}(?:\.\d+)?)/,
  );
  if (!hit) return null;
  const value = Number(hit[1]);
  return Number.isFinite(value) ? value : null;
}

function sleepDeps(deps: SpeakingDeps): (ms: number) => Promise<void> {
  return deps.sleepFn ?? ((ms: number) => (ms > 0 ? sleep(ms, deps.signal) : Promise.resolve()));
}

function nowDeps(deps: SpeakingDeps): () => number {
  return deps.now ?? (() => Date.now());
}

async function waitFor(
  deps: SpeakingDeps,
  check: () => boolean,
  timeoutMs: number,
  intervalMs = 250,
): Promise<boolean> {
  const now = nowDeps(deps);
  const sleepFn = sleepDeps(deps);
  const start = now();
  let attempts = 0;
  for (;;) {
    attempts += 1;
    if (deps.signal?.aborted) return false;
    if (check()) return true;
    if (attempts > 10000 || now() - start >= timeoutMs) return false;
    try {
      await sleepFn(intervalMs);
    } catch {
      return false;
    }
  }
}

function recordItems(question: Question): RecordItem[] {
  return Array.isArray(question.record_items) ? question.record_items : [];
}

function itemText(item: RecordItem, question: Question): string {
  return cleanText(
    String(item.text ?? item.prompt ?? (item.lines ?? []).join(' ') ?? question.text ?? ''),
  );
}

function isVocabularyItem(question: Question): boolean {
  // P1-12：只有真存在 `.vocabulary-wrapper`（或 parser 明确标了 `vocab`）才算 swiper
  // 词汇卡；仅凭 class 名含 vocabulary 会把普通句子跟读误判成词汇题。
  if (question.element?.querySelector('.vocabulary-wrapper')) return true;
  return recordItems(question).some((item) => item.vocab === true);
}

function isRolePlayQuestion(question: Question): boolean {
  if (question.element?.querySelector('.role-play-wrapper')) return true;
  return recordItems(question).some((item) => item.role_play === true);
}

function isOralAloudQuestion(question: Question): boolean {
  return (
    questionTypeName(question) === 'ORAL_ALOUD' ||
    Boolean(question.element?.querySelector('.p-oral-aloud'))
  );
}

// --------------------------------------------------------------------------- //
// 词汇跟读（Swiper）
// --------------------------------------------------------------------------- //

interface SwiperLike {
  slideTo?(index: number, speed?: number): void;
  slideNext?(speed?: number): void;
  activeIndex?: number;
}

type SwiperContainer = Element & { swiper?: SwiperLike };

interface VocabCardInfo {
  word: string;
  definition: string;
  audio: string;
  duration: number;
  name: string;
  index: number;
  total: number;
  slideCount: number;
  hasButton: boolean;
  recording: boolean;
  recordings: string[];
}

const VOCAB_WRAPPER_SELECTOR = '.vocabulary-wrapper';
const VOCAB_BUTTON_SELECTOR = '.ucomp-recorder .button-record, .button-record';
const VOCAB_NEXT_SELECTORS = [
  '.swiper-button-next',
  '.action.next',
  '[class*="vocNext"]',
  '[class*="next-btn"]',
  '[class*="nextBtn"]',
];

/** 找到 `.vocabulary-wrapper`（root 自身或后代）。 */
function vocabularyWrapperOf(root: Element | null): Element | null {
  if (!root) return null;
  if (root.matches(VOCAB_WRAPPER_SELECTOR)) return root;
  return root.querySelector(VOCAB_WRAPPER_SELECTOR);
}

/** 当前活动卡片（排除 swiper 用于循环克隆的 duplicate slide）。 */
function vocabSlideOf(wrapper: Element): Element | null {
  const active = wrapper.querySelector('.swiper-slide-active');
  if (active && !active.classList.contains('swiper-slide-duplicate')) return active;
  const vocabSlide = wrapper.querySelector('.swiper-vocabulary-slide');
  if (vocabSlide && !vocabSlide.classList.contains('swiper-slide-duplicate')) {
    return vocabSlide;
  }
  return wrapper.querySelector('.swiper-slide:not(.swiper-slide-duplicate)');
}

function vocabRecordButton(wrapper: Element, slide: Element | null): Element | null {
  const local = slide?.querySelector(VOCAB_BUTTON_SELECTOR) ?? null;
  if (local) return local;
  return wrapper.querySelector(VOCAB_BUTTON_SELECTOR);
}

/** 非 duplicate 卡片数量（优先 `.swiper-slide`，兼容只有 `.swiper-vocabulary-slide` 的旧 DOM）。 */
function vocabSlideCount(wrapper: Element): number {
  const slides = wrapper.querySelectorAll('.swiper-slide:not(.swiper-slide-duplicate)');
  if (slides.length) return slides.length;
  return wrapper.querySelectorAll('.swiper-vocabulary-slide:not(.swiper-slide-duplicate)').length;
}

/** 1:1 移植 Python `VOCAB_CARD_JS`。 */
export function readVocabCardInfo(wrapper: Element): VocabCardInfo {
  const slide = vocabSlideOf(wrapper);
  const textIn = (root: Element | null, selector: string): string =>
    root ? textOf(root.querySelector(selector)) : '';
  const audioNode = slide?.querySelector('.soundWrap .question-audio audio, .soundWrap audio');
  const raw = String(
    audioNode?.getAttribute('src') ?? audioNode?.getAttribute('title') ?? '',
  ).trim();
  const durationMatch = /duration=([0-9.]+)/.exec(raw);
  const duration = durationMatch ? Number(durationMatch[1]) || 0 : 0;
  const nameMatch = /name=([^&]*)/.exec(raw);
  let name = '';
  if (nameMatch) {
    try {
      name = decodeURIComponent(nameMatch[1]);
    } catch {
      name = nameMatch[1];
    }
  }
  let index = 0;
  let total = 0;
  const spans = wrapper.querySelectorAll('.progressBar .ratio span');
  if (spans.length >= 2) {
    index = Number.parseInt(textOf(spans[0]), 10) || 0;
    total = Number.parseInt(textOf(spans[1]).replace(/[^0-9]/g, ''), 10) || 0;
  }
  const slideCount = vocabSlideCount(wrapper);
  // 单卡牌组偶尔不渲染 progressBar：把 index 当作 1，避免永远等不到目标卡
  if (index <= 0 && slideCount === 1) index = 1;
  const button = vocabRecordButton(wrapper, slide);
  const recordings: string[] = [];
  for (const scope of [slide, wrapper]) {
    if (!scope) continue;
    for (const audio of scope.querySelectorAll('.practice-recorder audio')) {
      const src = String(audio.getAttribute('src') ?? '');
      if (src && !recordings.includes(src)) recordings.push(src);
    }
  }
  return {
    word: textIn(slide, '.vocWord .component-htmlview'),
    definition: textIn(slide, '.explanations'),
    audio: raw,
    duration,
    name,
    index,
    total,
    slideCount,
    hasButton: Boolean(button),
    recording: Boolean(button?.querySelector('svg rect[fill="currentColor"]')),
    recordings,
  };
}

function swiperInstance(wrapper: Element): SwiperLike | null {
  try {
    // 注意方向：`.swiper-container` 是 wrapper 的**后代**，不是祖先
    const container = wrapper.querySelector(
      '.swiper-container, [class*="swiper-container"]',
    ) as SwiperContainer | null;
    if (container?.swiper) return container.swiper;
  } catch {
    // ignore
  }
  return null;
}

function windowSwiper(win: Window | null, key: string): SwiperLike | null {
  const page = win as (Window & Record<string, unknown>) | null;
  const value = page?.[key];
  return value && typeof value === 'object' ? (value as SwiperLike) : null;
}

/** 1:1 移植 Python `VOCAB_NEXT_JS`（`reset=true` 回到第 1 张）。 */
export function moveVocabSlide(
  wrapper: Element,
  win: Window | null,
  reset = false,
): 'swiper' | 'button' | 'window' | '' {
  const move = (instance: SwiperLike | null): boolean => {
    if (!instance) return false;
    if (reset) {
      if (typeof instance.slideTo !== 'function') return false;
      instance.slideTo(0, 0);
      return true;
    }
    if (typeof instance.slideNext !== 'function') return false;
    instance.slideNext(0);
    return true;
  };
  if (move(swiperInstance(wrapper))) return 'swiper';
  if (!reset) {
    for (const selector of VOCAB_NEXT_SELECTORS) {
      const button = wrapper.querySelector(selector);
      if (!button) continue;
      safeClick(button, win) || jsMouseClick(button, win);
      return 'button';
    }
  }
  for (const key of ['vocSwiper', 'swiper', 'mySwiper']) {
    if (move(windowSwiper(win, key))) return 'window';
  }
  return '';
}

/**
 * 等目标卡片就绪：`index` 必须等于目标值、单词非空；录音模式下还要求有录音按钮。
 * 最多 24 次轮询（合计 `cardTimeoutMs`，默认 6s）。
 */
async function waitVocabCard(
  wrapper: Element,
  targetIndex: number,
  deps: SpeakingDeps,
  requireButton: boolean,
): Promise<VocabCardInfo | null> {
  const now = nowDeps(deps);
  const sleepFn = sleepDeps(deps);
  const timeout = Math.max(250, deps.cardTimeoutMs ?? 6000);
  const interval = Math.max(50, Math.round(timeout / 24));
  const start = now();
  for (let attempt = 0; attempt < 24; attempt += 1) {
    if (deps.signal?.aborted) return null;
    const info = readVocabCardInfo(wrapper);
    const indexReady = info.index === targetIndex || (info.index <= 0 && info.slideCount <= 1);
    if (indexReady && info.word && (!requireButton || info.hasButton)) return info;
    if (now() - start >= timeout) break;
    try {
      await sleepFn(interval);
    } catch {
      return null;
    }
  }
  return null;
}

/** `_wait_vocab_upload`：确认本次录音出现了新的非 blob 上传地址。 */
async function waitVocabUpload(
  wrapper: Element,
  baseline: VocabCardInfo,
  deps: SpeakingDeps,
): Promise<boolean> {
  const previous = new Set(baseline.recordings);
  return waitFor(
    deps,
    () => {
      const info = readVocabCardInfo(wrapper);
      if (info.index !== baseline.index || info.word !== baseline.word) return false;
      const uploaded = info.recordings.some(
        (src) => /^https?:\/\//i.test(src) && !previous.has(src),
      );
      return uploaded && !info.recording;
    },
    deps.recordUploadTimeoutMs ?? 30000,
    250,
  );
}

/** `_stop_vocab_recording_if_active`：残留录音状态先停再重试。 */
async function stopVocabRecordingIfActive(
  wrapper: Element,
  info: VocabCardInfo,
  deps: SpeakingDeps,
): Promise<VocabCardInfo | null> {
  if (!info.recording) return info;
  const win = resolveWin(deps);
  const button = vocabRecordButton(wrapper, vocabSlideOf(wrapper));
  if (button) safeClick(button, win) || jsMouseClick(button, win);
  await waitFor(deps, () => !readVocabCardInfo(wrapper).recording, 3000, 250);
  return readVocabCardInfo(wrapper);
}

/** `_record_vocab_card`：注入卡片原声（或 TTS）→ 开始/停止录音 → 等上传。 */
async function recordVocabCard(
  wrapper: Element,
  info: VocabCardInfo,
  deps: SpeakingDeps,
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const win = resolveWin(deps);
  const sleepFn = sleepDeps(deps);
  const word = info.word;
  const url = info.audio.split('#')[0].trim();
  const bytes = url
    ? await (deps.fetchAudio ?? ((value: string) => fetchAudioBytes(value)))(url)
    : await synthesizeBytes(word, deps);
  if (!bytes) {
    log(`   ${word}: ${url ? '原声下载失败' : 'TTS 生成失败'}`);
    return false;
  }
  const baseline = readVocabCardInfo(wrapper);
  if (baseline.index !== info.index || baseline.word !== word) return false;
  const button = vocabRecordButton(wrapper, vocabSlideOf(wrapper));
  if (!button) {
    log(`   ${word}: 没找到录音按钮`);
    return false;
  }
  const pad = RECORD_LEAD_PAD;
  const loaded = await loadAudioIntoVirtualMic(win, bytes, pad, 0);
  if (!loaded.ok) {
    log(`   ${word}: 音频注入失败`);
    return false;
  }
  const clip = loaded.dur || info.duration + pad;
  try {
    safeClick(button, win);
    await sleepFn(Math.max(0, clip + 0.8) * 1000);
    const stopButton = vocabRecordButton(wrapper, vocabSlideOf(wrapper));
    if (!stopButton || !(safeClick(stopButton, win) || jsMouseClick(stopButton, win))) {
      log(`   ${word}: 点击停止失败`);
      return false;
    }
    if (deps.signal?.aborted) return false;
    if (!(await waitVocabUpload(wrapper, baseline, deps))) {
      log(`   ${word}: 未确认本次录音上传完成`);
      return false;
    }
    return true;
  } finally {
    disarmVirtualMic(win);
  }
}

/**
 * 词汇跟读：`vocab_total` 驱动逐张翻页（录音后可配置为只遍历不录音）。
 *
 * 严格返回 `done === total`：只录了 1 张就报完成会把整题当作已完成，
 * 导致剩余单词全部漏答。
 */
export async function solveVocabularyReadAloud(
  question: Question,
  deps: SpeakingDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const win = resolveWin(deps);
  const wrapper = vocabularyWrapperOf(question.element ?? null);
  if (!wrapper) return false;
  const sleepFn = sleepDeps(deps);
  const recordEnabled = (deps.config ?? {}).vocab_record_enabled !== false;
  const firstItem = recordItems(question)[0] ?? {};
  const initial = readVocabCardInfo(wrapper);
  let total = Number(firstItem.vocab_total ?? 0) || 0;
  if (total <= 0) total = initial.total > 0 ? initial.total : initial.slideCount;
  if (total <= 0) {
    log('   未读到词汇卡片总数，停止以免遗漏卡片');
    return false;
  }
  log(
    `词汇跟读：共 ${total} 张卡片（${
      recordEnabled ? '原声逐词跟读' : '已关闭录音，仅浏览卡片'
    }）`,
    'info',
  );

  try {
    if (initial.index !== 1) {
      if (!moveVocabSlide(wrapper, win, true)) {
        log('   无法返回第一张词汇卡片，停止');
        return false;
      }
    }
  } catch {
    return false;
  }

  let done = 0;
  try {
    for (let targetIndex = 1; targetIndex <= total; targetIndex += 1) {
      if (deps.signal?.aborted) return false;
      let info = await waitVocabCard(wrapper, targetIndex, deps, recordEnabled);
      if (!info) {
        log(`   第 ${targetIndex} 张卡片尚未就绪，停止`);
        break;
      }
      const word = info.word;
      if (!recordEnabled) {
        log(`词汇学习 [${targetIndex}/${total}] ${word}（仅浏览）`, 'info');
        await sleepFn(400);
        done += 1;
      } else {
        let ok = await recordVocabCard(wrapper, info, deps);
        if (!ok && !deps.signal?.aborted) {
          log(`词汇跟读 [${targetIndex}/${total}] ${word} 首次未成功，重试一次…`, 'warning');
          await sleepFn(500);
          let retryInfo = await waitVocabCard(wrapper, targetIndex, deps, true);
          if (retryInfo?.recording) {
            retryInfo = await stopVocabRecordingIfActive(wrapper, retryInfo, deps);
          }
          if (retryInfo && !retryInfo.recording) {
            ok = await recordVocabCard(wrapper, retryInfo, deps);
            info = retryInfo;
          }
        }
        log(`词汇跟读 [${targetIndex}/${total}] ${word}：${ok ? '完成' : '失败'}`, ok ? 'info' : 'error');
        if (!ok || deps.signal?.aborted) return false;
        done += 1;
      }

      if (targetIndex === total) {
        // Python：末页另有总结卡（slideCount > total）时再翻一页并短暂停留
        if (info.slideCount > total) {
          try {
            moveVocabSlide(wrapper, win, false);
          } catch {
            // ignore
          }
          await sleepFn(1500);
        }
        break;
      }
      const moved = moveVocabSlide(wrapper, win, false);
      if (!moved) {
        log('   找不到下一张卡片的切换方式，停止');
        break;
      }
    }
  } catch {
    // 中止（sleep 被 reject）或卡片 DOM 异常：一律按未完成处理
    return false;
  }
  log(`词汇跟读完成（${done}/${total} 张）`, done === total ? 'info' : 'warning');
  return done === total && !deps.signal?.aborted;
}

async function synthesizeBytes(text: string, deps: SpeakingDeps): Promise<ArrayBuffer | null> {
  const spoken = cleanSpeechScript(text);
  if (!spoken || !deps.synthesizer?.synthesize) return null;
  try {
    return await deps.synthesizer.synthesize(spoken);
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// 段落朗读
// --------------------------------------------------------------------------- //

/** 段落朗读：TTS 注入 → `.button-start` → 倒计时到达 `dur+1` 停止 → 等分数。 */
export async function solveOralAloud(
  question: Question,
  deps: SpeakingDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const win = resolveWin(deps);
  const root =
    question.element?.querySelector('.p-oral-aloud') ?? question.element ?? null;
  if (!root) return false;
  if (scoreOf(root) !== null) {
    log('   段落朗读已有分数，跳过');
    return true;
  }
  const sentences = queryAll(root, '.p-oral-aloud-sentence .component-htmlview', win)
    .map((node) => textOf(node))
    .filter((text) => text.length > 40);
  const text = cleanText(
    (sentences.length ? sentences.join(' ') : textOf(root) || String(question.text ?? '')).slice(0, 900),
  );
  const bytes = await synthesizeBytes(text, deps);
  if (!bytes) {
    log('   段落朗读缺少 TTS 音频，跳过本题');
    return false;
  }
  const button =
    first(root, ['.p-oral-aloud-button .button-start', '.button-start'], win) ??
    first(root, ['.button-start', 'button'], win);
  if (!button) return false;

  const now = nowDeps(deps);
  const sleepFn = sleepDeps(deps);
  const start = now();
  let stopAfter = 0;
  /** 倒计时首次出现非零（真正开始计时）的时刻；停止基准必须从它起算。 */
  let activeStart: number | null = null;
  try {
    const loaded = await loadAudioIntoVirtualMic(win, bytes, 0.8, 105);
    if (!loaded.ok) return false;
    stopAfter = (loaded.dur ?? 0) + 1.0;
    safeClick(button, win);

    const timeout = deps.oralTimeoutMs ?? 420000;
    let stopped = false;
    for (;;) {
      if (deps.signal?.aborted) return false;
      if (scoreOf(root) !== null) return true;
      const countdown = textOf(root.querySelector('.count-down-time'));
      const match = /(\d{1,2}):(\d{2})/.exec(countdown);
      const active = Boolean(match && (Number(match[1]) > 0 || Number(match[2]) > 0));
      if (active) {
        if (activeStart === null) activeStart = now();
        if (
          !stopped &&
          stopAfter > 0 &&
          now() - activeStart >= stopAfter * 1000
        ) {
          const stopButton = first(
            root,
            ['.record-icon.button-record', RECORD_BUTTON_SELECTOR],
            win,
          );
          if (stopButton) safeClick(stopButton, win) || jsMouseClick(stopButton, win);
          stopped = true;
        }
      }
      if (now() - start >= timeout) {
        log('   段落朗读等待分数超时');
        return false;
      }
      try {
        await sleepFn(2000);
      } catch {
        return false;
      }
    }
  } finally {
    disarmVirtualMic(win);
  }
}

// --------------------------------------------------------------------------- //
// 角色扮演（委托独立模块 speaking/rolePlay.ts）
// --------------------------------------------------------------------------- //

/** 角色扮演：选角色 → 读原声（fail-closed） → 队列注入 → 点座位 → 等全部得分。 */
export async function solveRolePlay(
  question: Question,
  deps: SpeakingDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const win = resolveWin(deps);
  return runRolePlay(
    question,
    {
      win,
      config: deps.config as Record<string, unknown> | undefined,
      log,
      now: nowDeps(deps),
      sleepFn: sleepDeps(deps),
      signal: deps.signal,
      fetchAudio: deps.fetchAudio,
      rolePlayTimeoutMs: deps.rolePlayTimeoutMs,
      cardTimeoutMs: deps.cardTimeoutMs,
    },
    {
      fetchAudioBytes: (url) => fetchAudioBytes(url),
      virtualMicOf: (w) => virtualMicOf(w),
      decodeBuffers: (w, buffers) => decodeBuffers(w, [...buffers]),
      disarmVirtualMic: (w) => disarmVirtualMic(w),
      leadPad: RECORD_LEAD_PAD,
    },
  );
}

// --------------------------------------------------------------------------- //
// 逐句跟读 / 视频配音 / 自由口语
// --------------------------------------------------------------------------- //

async function speakingScript(
  question: Question,
  item: RecordItem,
  deps: SpeakingDeps,
  limit: number | undefined,
  classify: boolean,
  score?: number,
) {
  const ai = deps.aiClient;
  if (!ai?.ask || ai.enabled === false || deps.signal?.aborted) return null;
  const text = itemText(item, question) || item.prompt || question.text;
  const builder = deps.promptBuilder ?? new PromptBuilder();
  let prompt = builder.buildSpeakingScript(
    { ...question, text }, question.directions, scriptTarget(limit, deps.targetSeconds), classify,
  );
  if (item.context && item.context !== text) prompt += `\n【上下文】${item.context.slice(0, 800)}`;
  if (classify) prompt += `\n【题目音频】${item.url ? '有' : '未发现'}`;
  if (score !== undefined) prompt += `\n上次录音得 ${score} 分。以题目要求为准，检查是否误读题干，回答时给出具体理由或例子。`;
  let screenshot: string | null = null;
  const config = deps.config ?? {};
  const root = question.element;
  if (config.screenshot && root?.querySelector('img[src], img[data-src]')) {
    try {
      const extractor = deps.imageExtractor ?? ((elements: Element[]) => extractImagesAsDataUrls(elements));
      const images = await extractor([root]);
      screenshot = images[0] ?? null;
    } catch {
      screenshot = null;
    }
  }
  try {
    const answer = await ai.ask(prompt, { screenshot });
    if (classify) return parseSpeakingDecision(answer ?? '', text);
    const script = answerScript(answer ?? '', text);
    return script ? { mode: 'answer' as const, script } : null;
  } catch {
    return null;
  }
}

interface RecordRowState {
  replay: string;
  score: number | null;
  /** 仍在录音（停图标在录音按钮内部，不是整行任意 svg）。 */
  stop: boolean;
  /** 非 blob/data 的 http 音频数（上传成功的录音 + 样音）。 */
  uploaded: number;
  /** blob/data 音频数（本地已录但未上传）。 */
  blob: number;
}

function audioSrcOf(audio: Element): string {
  return String(audio.getAttribute('src') ?? '').trim();
}

/**
 * 1:1 移植 Python `RECORD_ROW_STATE_JS`：
 * - 行选择三级回退（句子行 → 配音行 → record-button-group）；
 * - 分数取 `.score_layout`，必要时把 scope 扩到外层容器；
 * - 排除 `.paragraphPlayerContainer` 与 `.record-button-wrap`（除 `.audio-replay`）的样音；
 * - `uploaded` / `blob` 分开统计，避免「本来就有样音」被当成已录音。
 */
function rowState(row: Element): RecordRowState {
  const blank: RecordRowState = { score: null, stop: false, uploaded: 0, blob: 0, replay: '' };
  if (!row) return blank;
  let scope: Element = row;
  try {
    const outer = row.closest('.oral-paragraph-container, .p-oral-personal-state');
    if (
      outer &&
      !row.querySelector('.score_layout') &&
      outer.querySelectorAll(RECORD_BUTTON_SELECTOR).length === 1
    ) {
      scope = outer;
    }
  } catch {
    scope = row;
  }
  const scoreNode =
    row.querySelector('.score_layout') ??
    (row.matches('.item') ? row.querySelector('.score') : null) ??
    scope.querySelector('.score_layout');
  const scoreText = scoreNode ? textOf(scoreNode) : '';
  const scoreMatch = /(\d{1,3}(?:\.\d+)?)/.exec(scoreText);
  const icon = row.querySelector(RECORD_BUTTON_SELECTOR);
  const stop = recordActiveState(icon);
  const audios = [...scope.querySelectorAll('audio')].filter((audio) => {
    if (audio.closest('.paragraphPlayerContainer')) return false;
    if (audio.closest('.record-button-wrap') && !audio.closest('.audio-replay')) return false;
    return audioSrcOf(audio).length > 0;
  });
  const blob = audios.filter((audio) => /^(?:blob:|data:)/i.test(audioSrcOf(audio))).length;
  return {
    score: scoreMatch ? Number(scoreMatch[1]) : null,
    replay: scope.querySelector('.audio-replay audio')?.getAttribute('src') ?? '',
    stop,
    uploaded: audios.length - blob,
    blob,
  };
}

/**
 * 录音按钮是否处于「正在录音」状态。
 *
 * 空闲态 `.ucomp-recorder .record-icon.button-record` 的 SVG 里同时有
 * `<path>`（麦克风图标）与 `<circle stroke-dasharray="2814.867..."
 * stroke-dashoffset="0">`（进度环 0 进度），旧逻辑仅凭 `circle[stroke-dasharray]`
 * 就判为录音中，会把空闲状态当成 `stop: true` 再点一次麦克风（重新开始录音）。
 */
function recordActiveState(icon: Element | null | undefined): boolean {
  if (!icon) return false;
  // 1) React Fiber 的 `isRecording` 是最权威的信号
  for (const fiber of walkReactFibers(icon, 6)) {
    const props = fiber.memoizedProps as Record<string, unknown> | undefined;
    if (props && typeof props === 'object' && typeof props.isRecording === 'boolean') {
      return props.isRecording;
    }
  }
  // 2) 兜底 DOM 特征：方块停止图标 → 录音中
  if (icon.querySelector('svg rect[fill="currentColor"]')) return true;
  // 3) 进度环：只有非「空闲 0 进度环」才算录音中
  for (const circle of icon.querySelectorAll('svg circle[stroke-dasharray]')) {
    const dashOffset = circle.getAttribute('stroke-dashoffset');
    const numeric = dashOffset === null ? null : Number.parseFloat(dashOffset);
    const idleMicRing =
      numeric === 0 && Boolean(circle.closest('svg')?.querySelector('path'));
    if (!idleMicRing) return true;
  }
  return false;
}

function recordRowOf(button: Element): Element {
  return (
    button.closest(
      '.oral-study-sentence, .oral-paragraph-container, .question-video-dub-pc .question-common-abs-reply > .item',
    ) ??
    button.closest('.record-button-group') ??
    button.parentElement ??
    button
  );
}

function videoDubRange(row: Element): { start: number; end: number } | null {
  for (const fiber of walkReactFibers(row, 12)) {
    const point = (fiber.memoizedProps as { point?: { start?: number; end?: number } } | undefined)
      ?.point;
    const { start, end } = point ?? {};
    if (typeof start === 'number' && typeof end === 'number' &&
      Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
      return { start, end };
    }
  }
  return null;
}

/** 逐句跟读 / 视频配音 / 自由口语：逐行虚拟麦克风录音（首轮 + 缺失行补录）。 */
export async function solveRecordItems(
  question: Question,
  deps: SpeakingDeps = {},
): Promise<SpeakingOutcome> {
  const log = loggerOf(deps.log, deps.logger);
  const win = resolveWin(deps);
  const root = question.element;
  if (!root) return 'failed';
  const recordButtons = queryAll(root, RECORD_BUTTON_SELECTOR, win);
  const timedStart = !recordButtons.length && root.matches('.p-oral-personal-state')
    ? first(root, ['.p-oral-personal-state-flow-wrapper .button-start'], win)
    : null;
  const buttons = timedStart ? [timedStart] : recordButtons;
  if (!buttons.length) return 'failed';
  const items = recordItems(question);

  // B-16：解析阶段去重了同行的多个录音按钮，必须用 `row_index` 找回对应按钮，
  // 而不是用 item 下标去点 buttons 数组。
  interface RecordTarget {
    button: Element;
    item: RecordItem;
  }
  const targets: RecordTarget[] = [];
  if (items.length) {
    for (const [itemIndex, item] of items.entries()) {
      const rawIndex = Number(item.row_index);
      const button =
        Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < buttons.length
          ? buttons[rawIndex]
          : buttons[itemIndex];
      if (button) targets.push({ button, item });
    }
  } else {
    for (const [index, button] of buttons.entries()) targets.push({ button, item: {} });
  }
  if (!targets.length) return 'failed';
  if (items.length && targets.length !== items.length) {
    log('   录音条目与录音按钮数量不匹配，保留未完成');
    return 'failed';
  }

  const officialList = Array.isArray(deps.officialScripts) ? deps.officialScripts : [];
  const intent = question.speaking_intent;
  const dub = root.matches('.question-video-dub-pc') ? root : root.querySelector('.question-video-dub-pc');
  const video = dub?.querySelector('video');
  const videoUrl = video?.currentSrc || video?.src;
  let dubAudio: Promise<AudioBuffer | undefined> | undefined;
  const blankMode = isBlankFillSpeakingContext(question);
  const limits = targets.map(({ button }) => recordingLimit(
    targets.length === 1 ? root : recordRowOf(button), question.directions ?? '',
  ));

  const answerSource = (script = ''): ResolvedRecordLineSource => ({
    mediaUrl: '', spokenText: script, sourceLabel: 'AI 写稿', needsBlankAi: false,
    needsFreeScript: true, template: '', context: '', wordBank: '',
  });
  const resolvedSources: ResolvedRecordLineSource[] = targets.map((target, index) => {
    if (intent === 'answer') return answerSource();
    const row = recordRowOf(target.button);
    const template = String(target.item.text ?? target.item.prompt ?? '').trim();
    const context = String(target.item.context ?? '');
    const wordBank = String(target.item.word_bank ?? '');
    const mediaUrl = dub
      ? audioSrc(row.querySelector('.audio-origin'))
      : String(target.item.url ?? '') || audioSrc(row) || extractFiberRecordAudioUrl(target.button, row);
    if (mediaUrl) {
      return {
        mediaUrl,
        spokenText: '',
        sourceLabel: '原声',
        needsBlankAi: false,
        needsFreeScript: false,
        template,
        context,
        wordBank,
      };
    }

    const cleanTpl = stripSpeakerAndScoreNoise(template);
    const tplWords = cleanTpl.match(/[A-Za-z]{2,}/g) ?? [];
    const hasPlainFullTemplate = !blankMode && !hasBlankPlaceholder(template) && tplWords.length > 0;

    // 1) 官方答案接口
    const officialRaw = String(officialList[index] ?? '').trim();
    if (officialRaw) {
      const merged = fillRecordBlankTemplate(template, officialRaw);
      const cleanOff = stripSpeakerAndScoreNoise(cleanSpeechScript(officialRaw));
      const offWords = cleanOff.match(/[A-Za-z]{2,}/g) ?? [];
      const officialTruncatesFullText =
        hasPlainFullTemplate &&
        tplWords.length >= 8 &&
        offWords.length < Math.ceil(tplWords.length * 0.6);
      const missingMidBlank =
        blankMode &&
        !hasBlankPlaceholder(cleanTpl) &&
        tplWords.length >= 3 &&
        offWords.length > 0 &&
        !cleanTpl.toLowerCase().includes(cleanOff.toLowerCase()) &&
        !tplWords.every((w) => cleanOff.toLowerCase().includes(w.toLowerCase()));
      if (!officialTruncatesFullText && merged && !hasBlankPlaceholder(merged)) {
        return {
          mediaUrl: '',
          spokenText: merged,
          sourceLabel: '官方答案',
          needsBlankAi: false,
          needsOfficialMergeAi: missingMidBlank,
          officialPhrase: missingMidBlank ? cleanOff : undefined,
          needsFreeScript: false,
          template,
          context,
          wordBank,
        };
      }
    }

    // 2) React Fiber 页面参考句
    const fiberRef = extractFiberReferenceText(target.button, row, template);
    if (fiberRef && !hasBlankPlaceholder(fiberRef)) {
      return {
        mediaUrl: '',
        spokenText: fiberRef,
        sourceLabel: '页面参考句',
        needsBlankAi: false,
        needsFreeScript: false,
        template,
        context,
        wordBank,
      };
    }

    // 3) 挖空口语题 → AI 结合词库与对话上下文补全
    if (hasBlankPlaceholder(template) || (blankMode && template)) {
      return {
        mediaUrl: '',
        spokenText: '',
        sourceLabel: 'AI 补全',
        needsBlankAi: true,
        needsFreeScript: false,
        template,
        context,
        wordBank,
      };
    }

    // 4) 普通自带完整台词（含多行对话合并与说话人标签剥离）→ TTS 直读
    if (cleanTpl) {
      return {
        mediaUrl: '',
        spokenText: cleanTpl,
        sourceLabel: '原文朗读',
        needsBlankAi: false,
        needsFreeScript: false,
        template,
        context,
        wordBank,
      };
    }

    // 5) 既无原声又无台词 → AI 写稿
    return answerSource();
  });

  const needsScript =
    intent === 'unknown' ||
    resolvedSources.some((entry) => entry.needsBlankAi || entry.needsFreeScript) ||
    (question.needs_speech_script === true &&
      resolvedSources.some((entry) => !entry.mediaUrl && !entry.spokenText));
  if (
    needsScript &&
    (!deps.aiClient || deps.aiClient.enabled === false || typeof deps.aiClient.ask !== 'function')
  ) {
    log('   口语题需要 AI 补全或写稿，但未配置 AI 接口，跳过该任务');
    return 'skipped_no_ai';
  }
  const needsTts = !dub && resolvedSources.some((entry) => !entry.mediaUrl);
  if (needsTts && !isTtsEnabled(deps.synthesizer)) {
    log('   口语题需要语音合成，但未配置 TTS，跳过该题（未调用 AI）');
    return 'skipped_no_tts';
  }

  const skipped = new Set<number>();
  if (intent === 'unknown') {
    for (const [index, source] of resolvedSources.entries()) {
      log(`   第 ${index + 1} 句指令不明确，使用 AI 判断口语意图`);
      const decision = await speakingScript(question, targets[index].item, deps, limits[index], true);
      if (!decision || deps.signal?.aborted) {
        log('   无法确认录音意图，保留未完成');
        return 'failed';
      }
      if (decision.mode === 'read') {
        log('   AI 判断：跟读');
        if (deps.config?.skip_record_mode === 'follow_aloud') skipped.add(index);
        else if (!source.mediaUrl && !source.spokenText) return 'failed';
      } else {
        log('   AI 判断：自主回答');
        resolvedSources[index] = answerSource(decision.script);
      }
    }
    if (skipped.size === targets.length) return 'skipped_record';
  } else if (intent) {
    log(`   题型或指令判定：${intent === 'answer' ? '自主回答' : '跟读'}`);
  }

  // 对所有待补全的挖空口语行做一次批量 AI 补全，避免词库重复选用
  const blankEntries = resolvedSources
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.needsBlankAi)
    .map(({ entry, index }) => ({
      index,
      template: entry.template,
      context: entry.context,
      wordBank: entry.wordBank,
    }));
  if (blankEntries.length) {
    const completed = await completeBlankSpeakingLines(question, blankEntries, deps);
    for (const [idx, sentence] of completed.entries()) {
      resolvedSources[idx].spokenText = sentence;
      resolvedSources[idx].needsBlankAi = false;
    }
  }

  // 对官方短语未检出显式句中下划线的行，尝试用 AI 将官方短语准确插回原句
  for (const entry of resolvedSources) {
    if (entry.needsOfficialMergeAi && entry.officialPhrase && entry.template) {
      const merged = await insertOfficialPhraseIntoTemplate(
        entry.template,
        entry.officialPhrase,
        deps,
      );
      if (merged) entry.spokenText = merged;
      entry.needsOfficialMergeAi = false;
    }
  }

  const sleepFn = sleepDeps(deps);
  const synthesizedCache = new Map<number, ArrayBuffer>();
  const reviewed = new Set<number>();
  const threshold = deps.config?.record_score_threshold ?? 60;

  const recordRow = async (index: number): Promise<boolean> => {
    if (deps.signal?.aborted) return false;
    const target = targets[index];
    const button = target.button;
    const item = target.item;
    if (timedStart && !timedStart.isConnected) return false;
    const row = timedStart ? root : recordRowOf(button);
    let source = resolvedSources[index];
    const limit = limits[index];
    const label = `   第 ${index + 1} 句`;
    const range = dub ? videoDubRange(row) : null;
    let clip: AudioBuffer | null = null;
    if (range && videoUrl) {
      dubAudio ??= (async () => {
        const bytes = await (deps.fetchAudio ?? fetchAudioBytes)(videoUrl);
        return bytes ? (await decodeBuffers(win, [bytes]))[0] : undefined;
      })().catch(() => undefined);
      const audio = await dubAudio;
      if (audio && range.end <= audio.duration + 0.05) {
        const start = Math.round(range.start * audio.sampleRate);
        const end = Math.min(audio.length, Math.round(range.end * audio.sampleRate));
        const mic = virtualMicOf(win);
        if (mic && end > start) {
          clip = mic.ctxOf().createBuffer(audio.numberOfChannels, end - start, audio.sampleRate);
          for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
            clip.copyToChannel(audio.getChannelData(channel).subarray(start, end), channel);
          }
        }
      }
    }
    if (!clip && source.needsBlankAi) {
      log(`${label}口语填空补全失败，跳过该句`);
      return false;
    }
    if (!clip && source.needsFreeScript && !source.spokenText) {
      if (intent === 'read') {
        log(`${label}跟读缺少样音和台词，保留未完成`);
        return false;
      }
      const answer = await speakingScript(question, item, deps, limit, false);
      if (!answer?.script || deps.signal?.aborted) {
        log(`${label}口语稿生成失败，跳过该句`);
        return false;
      }
      source.spokenText = answer.script;
    }
    let bytes = !clip && source.mediaUrl
      ? await (deps.fetchAudio ?? fetchAudioBytes)(source.mediaUrl)
      : synthesizedCache.get(index);
    let attempts = timedStart ? 1 : 2;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const pad = attempt === 0 ? RECORD_LEAD_PAD : RECORD_RETRY_PAD;
      if (deps.signal?.aborted) return false;
      if (!clip && !bytes && !source.mediaUrl) {
        if (!deps.synthesizer?.synthesize) {
          log('   TTS 已关闭，跳过该题');
          return false;
        }
        bytes = await synthesizeBytes(source.spokenText, deps);
        if (!bytes || deps.signal?.aborted) {
          log(`${label} TTS 合成失败，跳过该题`);
          return false;
        }
        synthesizedCache.set(index, bytes);
      }
      const baseline = rowState(row);
      let score: number | null = null;
      try {
        let duration: number;
        if (clip) {
          log(`${label}使用视频原声，时长 ${clip.duration.toFixed(1)} 秒`);
          const mic = virtualMicOf(win);
          if (!mic) return false;
          mic.buf = clip;
          mic.pad = pad;
          mic.maxDur = 0;
          mic.srcDur = clip.duration;
          mic.dur = duration = clip.duration + pad;
          mic.arm(true);
        } else if (bytes) {
          const maxSeconds = source.needsFreeScript && limit
            ? Math.max(1, Math.min(RECORD_MAX_SECONDS, limit - pad - 1)) : RECORD_MAX_SECONDS;
          const loaded = await loadAudioIntoVirtualMic(
            win, bytes, pad, source.mediaUrl ? 0 : maxSeconds,
          );
          if (!loaded.ok) return false;
          duration = loaded.dur ?? 0;
          const original = loaded.srcDur ?? duration - pad;
          const origin = source.mediaUrl ? '原声' : `${source.sourceLabel} + TTS（${source.spokenText.split(/\s+/).length} 词）`;
          log(`${label}来源：${origin}，音频 ${original.toFixed(1)} 秒${limit ? `，录音上限 ${limit} 秒` : ''}`);
          if (!source.mediaUrl && original > maxSeconds) log(`${label}音频超长，仅录制前 ${maxSeconds.toFixed(1)} 秒`);
        } else {
          log(`${label}缺少音频，跳过该句`);
          return false;
        }
        if (deps.signal?.aborted) return false;
        safeClick(button, win);
        if (timedStart && !await waitFor(deps, () => rowState(row).stop, deps.oralTimeoutMs ?? 120000, 250)) {
          log(`${label}等待自动录音超时，保留未完成`);
          return false;
        }
        let scoreCleared = baseline.score === null || rowState(row).score === null;
        await sleepFn(Math.max(0, duration + 1.0) * 1000);
        // 仅当仍在录音态时才点停止（避免把第二次点击当成新的开始录音）
        const during = rowState(row);
        if (during.score === null) scoreCleared = true;
        const stop = timedStart ? first(root, [RECORD_BUTTON_SELECTOR], win) : button;
        if (during.stop && stop) safeClick(stop, win) || jsMouseClick(stop, win);

        const timeout = deps.recordFinishTimeoutMs ?? clamp(duration * 1.2, 30, 120) * 1000;
        const now = nowDeps(deps);
        let uploadedAt: number | undefined;
        const finished = await waitFor(
          deps,
          () => {
            const current = rowState(row);
            if (current.score !== null) {
              return scoreCleared || current.score !== baseline.score ||
                Boolean(current.replay && current.replay !== baseline.replay);
            }
            scoreCleared = true;
            // 回放可能比评分先出现，保留无评分题的上传兜底。
            if (current.uploaded <= baseline.uploaded && current.blob <= baseline.blob) return false;
            uploadedAt ??= now();
            return now() - uploadedAt >= Math.min(timeout, 1500);
          },
          timeout,
          500,
        );
        if (finished || (uploadedAt !== undefined && !deps.signal?.aborted)) {
          score = rowState(row).score;
          if (score === null) {
            log(`${label}已检测到新录音，页面未显示评分`);
            return true;
          }
          log(`${label}课程评分：${score} 分`);
          if (score >= threshold) return true;
        }
      } catch {
        if (deps.signal?.aborted) return false;
      } finally {
        disarmVirtualMic(win);
      }
      if (deps.signal?.aborted) return false;
      if (timedStart) return false;
      if (score !== null && !dub && !blankMode && !button.closest('.dialog-follow-question-wrapper')) {
        if (reviewed.has(index)) return false;
        reviewed.add(index);
        // 首次评分可能在时序重试后才出现，给复核结果保留一次录音机会。
        attempts = attempt + 2;
        if (intent === 'read' || !deps.aiClient?.ask || deps.aiClient.enabled === false) {
          log(`${label}低分，保留原策略并调整录音时序`);
        } else {
          log(`${label}低分，复核${source.sourceLabel}是否符合题目要求`);
          const decision = await speakingScript(question, item, deps, limit, intent !== 'answer', score);
          if (!decision || deps.signal?.aborted) {
            log(`${label}无法确认录音意图，保留未完成`);
            return false;
          }
          if (decision.mode === 'answer') {
            source = answerSource(decision.script);
            synthesizedCache.delete(index);
            bytes = undefined;
            log(`${label}复核为自主回答，使用新回答稿`);
          } else if (source.needsFreeScript) {
            log(`${label}两次判断冲突，保留未完成`);
            return false;
          } else {
            log(`${label}复核为跟读，保留原音频`);
          }
        }
      }
      log(
        `${label}${score === null ? '未获得新评分或录音' : '录音未通过'}，${attempt + 1 < attempts ? '调整时序重试…' : '本轮结束'}`,
        'warning',
      );
      log(
        `${label}${score === null ? '未获得新评分或录音' : '录音未通过'}（pad=${pad}s），${attempt + 1 < attempts ? '用 1.3s 重试' : '本轮结束'}`,
        'debug',
      );
    }
    return false;
  };

  const results: boolean[] = new Array(targets.length).fill(false);
  try {
    for (let index = 0; index < targets.length; index += 1) {
      if (deps.signal?.aborted) return 'failed';
      results[index] = skipped.has(index) || await recordRow(index);
    }
    // P2-6：首轮结束后扫一遍，对未录成功 / 缺失分数的行补录一轮
    const missing = results
      .map((value, index) => (value ? -1 : index))
      .filter((index) => index >= 0 && !reviewed.has(index));
    if (missing.length && !timedStart) {
      log(`   有 ${missing.length} 条没有录制结果，补录: ${missing.map((i) => i + 1).join(',')}`);
      for (const index of missing) {
        if (deps.signal?.aborted) return 'failed';
        results[index] = await recordRow(index);
      }
    }
  } finally {
    disarmVirtualMic(win);
  }
  if (!results.every(Boolean)) return 'failed';
  return skipped.size ? 'skipped_record' : 'done';
}

// --------------------------------------------------------------------------- //
// 入口分发
// --------------------------------------------------------------------------- //

/** 录音/口语题总入口；命中 `skip_record_mode` 时返回 `skipped_record`。 */
export async function solveRecordQuestion(
  question: Question,
  deps: SpeakingDeps = {},
): Promise<SpeakingOutcome> {
  const config = deps.config ?? {};
  if (shouldSkipRecordQuestion(question, config.skip_record_mode ?? 'off')) {
    (deps.log ?? (() => undefined))('   命中 skip_record_mode，跳过录音题');
    return 'skipped_record';
  }
  if (isVocabularyItem(question)) {
    return (await solveVocabularyReadAloud(question, deps)) ? 'done' : 'failed';
  }
  if (isOralAloudQuestion(question)) {
    const root = question.element?.querySelector('.p-oral-aloud') ?? question.element ?? null;
    if (root && scoreOf(root) === null && !isTtsEnabled(deps.synthesizer)) {
      (deps.log ?? (() => undefined))('   段落朗读需要语音合成，但未配置 TTS，跳过该题');
      return 'skipped_no_tts';
    }
    return (await solveOralAloud(question, deps)) ? 'done' : 'failed';
  }
  if (isRolePlayQuestion(question)) {
    return (await solveRolePlay(question, deps)) ? 'done' : 'failed';
  }
  return solveRecordItems(question, deps);
}

/** 兼容导出：供测试直接检查当前窗口的虚拟麦状态。 */
export function virtualMicState(win?: Window | null): {
  armed: boolean;
  calls: number;
  dur: number;
  queued: number;
} | null {
  const mic = virtualMicOf(win);
  if (!mic) return null;
  const state = mic.getState();
  return { armed: state.armed, calls: state.calls, dur: state.dur, queued: state.queued };
}

export { resolveDocument as resolveSpeakingDocument };
export {
  completeBlankSpeakingLines,
  extractFiberRecordAudioUrl,
  extractFiberReferenceText,
  fillRecordBlankTemplate,
  hasBlankPlaceholder,
  stripSpeakerAndScoreNoise,
} from './speaking/blankSpeaking';
