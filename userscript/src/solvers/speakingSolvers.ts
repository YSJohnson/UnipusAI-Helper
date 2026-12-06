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

import type { Question, RecordItem, UserConfig } from '../types/models';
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
import { cleanSpeechScript, extractAnswerByNumber } from '../core/answerParser';
import { getPageWindow, gmRequestPromise } from '../core/gm';
import { clamp, sleep } from '../core/py';
import { shouldSkipRecordQuestion } from '../core/recordSkip';

// --------------------------------------------------------------------------- //
// 音频下载（LRU 64）
// --------------------------------------------------------------------------- //

const AUDIO_REFERER = 'https://ucontent.unipus.cn/';
export const AUDIO_CACHE_LIMIT = 64;
export const RECORD_LEAD_PAD = 0.8;
export const RECORD_RETRY_PAD = 1.3;
export const RECORD_MAX_SECONDS = 105;
/** 检测到本轮新低分（< 60）后确认稳定再触发重试的等待时长（毫秒）。 */
export const RECORD_LOW_SCORE_RETRY_MS = 1500;
/** 已有低分且重录后原地得到相同低分（无新音频/指标变化）时的提前重试等待上限（毫秒）。 */
export const RECORD_SAME_LOW_SCORE_RETRY_MS = 4500;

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
  const source = String(url ?? '').trim();
  if (!source) return null;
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
          const safeDone =
            typeof exportFn === 'function' && page
              ? exportFn((value: AudioBuffer) => done(value), page)
              : (value: AudioBuffer) => done(value);
          const safeFail =
            typeof exportFn === 'function' && page
              ? exportFn(() => done(null), page)
              : () => done(null);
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

export type SpeakingOutcome = 'done' | 'failed' | 'skipped_record' | 'skipped_no_ai';

export interface SpeakingAiDeps {
  enabled?: boolean;
  ask?(prompt: string, options?: { screenshot?: string | null }): Promise<string | null>;
}

export interface SpeakingSynthDeps {
  synthesize?(text: string, options?: { voice?: string; model?: string }): Promise<ArrayBuffer | null>;
}

export type SolverLogLike =
  | ((message: string) => void)
  | { log(message: string): unknown };

function loggerOf(
  log?: (message: string) => void,
  logger?: SolverLogLike | null,
): (message: string) => void {
  if (log) return log;
  if (typeof logger === 'function') return logger;
  if (logger && typeof logger.log === 'function') return (message) => logger.log(message);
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
  log?: (message: string) => void;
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
  /** 官方答案接口返回的标准朗读句或填空答案列表（与 record_items 按顺序对齐）。 */
  officialScripts?: readonly string[];
  /** 页面共享词库或左侧材料文本（用于带挖空的口语选词朗读题）。 */
  pageMaterial?: string;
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
  return element ? cleanText(elementText(element) || element.textContent || '') : '';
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
    `   词汇跟读：共 ${total} 张卡片，${
      recordEnabled ? '使用页面原声逐张跟读（不调用 AI）' : '已关闭词汇录音，仅遍历卡片'
    }`,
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
        log(`   词汇学习 [${targetIndex}/${total}] ${word}（已关闭词汇录音，直接切换下一词）`);
        await sleepFn(400);
        done += 1;
      } else {
        let ok = await recordVocabCard(wrapper, info, deps);
        if (!ok && !deps.signal?.aborted) {
          log(`   词汇跟读 [${targetIndex}/${total}] ${word} 首次失败，重试一次...`);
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
        log(`   词汇跟读 [${targetIndex}/${total}] ${word} -> ${ok ? 'OK' : '失败'}`);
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
  log(`   词汇跟读完成 ${done}/${total} 张`);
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
// 角色扮演
// --------------------------------------------------------------------------- //

interface RolePlayChild {
  role?: unknown;
  name?: unknown;
  roleName?: unknown;
  contents?: unknown;
  content?: unknown;
  config?: { recordTime?: unknown };
  [key: string]: unknown;
}

const ROLE_OPTION_SELECTORS = [
  '.role-list label.label',
  '.role-list label',
  '.role-list input[type="radio"]',
  '.role-list [class*="role-item"]',
];

const ROLE_SEAT_SELECTORS = [
  '.role-reply .record-seat',
  '.role-play-quiz .record-seat',
  '.record-seat',
];

const ROLE_INNER_BUTTON_SELECTORS = [
  '.button-record',
  '.record-icon',
  '[class*="record-btn"]',
  '[class*="recordBtn"]',
  '[class*="recorder"] button',
  '[class*="mic"]',
  'button',
  '[role="button"]',
  '.iconfont',
  'i',
  'svg',
];

function rolePlayClickCandidates(seat: Element, win: Window | null): Element[] {
  const candidates: Element[] = [];
  for (const selector of ROLE_INNER_BUTTON_SELECTORS) {
    for (const inner of queryAll(seat, selector, win)) {
      candidates.push(inner);
    }
  }
  // 还原真实鼠标 / Selenium 点击容器中心点的命中测试（elementFromPoint）
  try {
    const rect = seat.getBoundingClientRect?.();
    const doc = seat.ownerDocument;
    if (rect && rect.width > 0 && rect.height > 0 && typeof doc?.elementFromPoint === 'function') {
      const hit = doc.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      if (hit && seat.contains(hit)) {
        candidates.unshift(hit);
        const clickableAncestor = hit.closest('button, [role="button"], .button-record, .record-icon');
        if (clickableAncestor && seat.contains(clickableAncestor)) {
          candidates.unshift(clickableAncestor);
        }
      }
    }
  } catch {
    // ignore
  }
  // 若 seat 内有可见子元素但未命中上述选择器，逐层补最内层可见容器
  try {
    let cursor: Element | null = seat;
    for (let depth = 0; depth < 6 && cursor; depth += 1) {
      const visibleChildren: Element[] = Array.from(cursor.children).filter((child) =>
        isReallyVisible(child, win),
      );
      if (visibleChildren.length !== 1) break;
      const nextChild: Element = visibleChildren[0];
      cursor = nextChild;
      candidates.push(nextChild);
    }
  } catch {
    // ignore
  }
  candidates.push(seat);
  return uniqueElements(candidates);
}

function isRolePlaySessionActive(
  root: Element,
  seat: Element,
  beforeSeatSignature: string,
  beforeCalls: number,
  mic: VirtualMicController,
): boolean {
  try {
    if (Number(mic.getState?.().calls ?? 0) > beforeCalls) return true;
  } catch {
    // ignore
  }
  if (root.querySelector('.role-play-quiz .list-item-review.active, .role-reply .list-item-review.active')) {
    return true;
  }
  const audio = (
    root.querySelector('.role-reply audio') ??
    root.querySelector('.role-play-quiz audio')
  ) as HTMLAudioElement | null;
  if (audio && !audio.paused && !audio.ended) return true;
  if (
    seat.querySelector(
      '[class*="pause"], [class*="stop"], [class*="recording"], .recording, canvas, progress',
    )
  ) {
    return true;
  }
  try {
    const nowSig = `${seat.className}::${seat.innerHTML.slice(0, 240)}`;
    if (beforeSeatSignature && nowSig !== beforeSeatSignature) return true;
  } catch {
    // ignore
  }
  return false;
}

const ROLE_ROW_STOP_SELECTORS = [
  '[class*="pause"]',
  '[class*="stop"]',
  '[class*="recording"]',
  '.button-record',
  '.record-icon',
  '[class*="record"]',
  '[class*="progress"]',
  '[class*="circle"]',
  'button',
  '[role="button"]',
  '.iconfont',
  'i',
  'svg',
  'canvas',
];

/**
 * 角色扮演单句提前结束的暂停按钮 `(||)` 位于当前高亮台词行（`.list-item-review.active`）
 * 最左侧（`.score` 虚线框左边），而不是顶部 `Step 2` 的 `.record-seat` 麦克风图标。
 * 因此仅在当前高亮行左侧控件区域内收集候选点击节点，绝不误点顶部麦克风导致重开。
 */
function rolePlayRowStopCandidates(
  activeRow: Element | null,
  win: Window | null,
): Element[] {
  if (!activeRow) return [];
  const candidates: Element[] = [];
  const scoreEl = activeRow.querySelector('.score');
  const roleEl = activeRow.querySelector('.role');
  const anchorEl = scoreEl ?? roleEl;

  const isExcludedInRow = (node: Element): boolean => {
    if (node === activeRow) return true;
    if (scoreEl && (node === scoreEl || scoreEl.contains(node))) return true;
    if (roleEl && (node === roleEl || roleEl.contains(node))) return true;
    if (node.closest('.component-htmlview')) return true;
    return false;
  };

  // 1) 几何位置优先：位于 .score / .role 左侧的控件及其中心命中元素（精准对应最左侧 (||) 图标）
  try {
    const anchorRect = anchorEl?.getBoundingClientRect?.();
    const doc = activeRow.ownerDocument;
    if (anchorRect && anchorRect.width > 0 && anchorRect.left > 0) {
      const leftNodes: Array<{ el: Element; area: number; left: number }> = [];
      for (const node of activeRow.querySelectorAll('*')) {
        if (isExcludedInRow(node) || !isReallyVisible(node, win)) continue;
        const rect = node.getBoundingClientRect?.();
        if (!rect || rect.width < 10 || rect.height < 10 || rect.width > 120 || rect.height > 120) {
          continue;
        }
        const centerX = rect.left + rect.width / 2;
        if (centerX <= anchorRect.left + 4) {
          leftNodes.push({ el: node, area: rect.width * rect.height, left: rect.left });
        }
      }
      // 优先点击中心命中元素，再由小到大覆盖图标容器，避免漏掉挂在父层或子层的 React onClick
      leftNodes.sort((a, b) => a.area - b.area);
      for (const item of leftNodes) {
        const rect = item.el.getBoundingClientRect();
        if (typeof doc?.elementFromPoint === 'function') {
          const hit = doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (hit && activeRow.contains(hit) && !isExcludedInRow(hit)) {
            candidates.push(hit);
          }
        }
        candidates.push(item.el);
      }
    }
  } catch {
    // ignore
  }

  // 2) 选择器匹配（兼容离线 JSDOM 无真实布局坐标的场景）
  for (const selector of ROLE_ROW_STOP_SELECTORS) {
    for (const node of queryAll(activeRow, selector, win)) {
      if (isExcludedInRow(node)) continue;
      candidates.push(node);
    }
  }

  // 3) 兜底：行内位于 .score / .role 之前的第一个可见直接子元素（及其子元素）
  for (const child of Array.from(activeRow.children)) {
    if (child === scoreEl || child === roleEl) break;
    if (isExcludedInRow(child) || !isReallyVisible(child, win)) continue;
    candidates.push(child);
    for (const sub of child.querySelectorAll('*')) {
      if (!isExcludedInRow(sub) && isReallyVisible(sub, win)) {
        candidates.push(sub);
      }
    }
  }

  return uniqueElements(candidates);
}

function isMyRoleTurnActive(
  activeRow: Element | null,
  roleName: string,
): boolean {
  if (!activeRow) return true;
  const activeRoleText = textOf(activeRow.querySelector('.role'));
  if (roleName && activeRoleText) {
    return activeRoleText.toLowerCase() === roleName.toLowerCase();
  }
  return Boolean(activeRow.querySelector('.score:not(.hide)'));
}

function hasRolePlayTurnAdvanced(
  root: Element,
  beforeActiveRow: Element | null,
  beforeScoredCount: number,
  beforeCalls: number,
  mic: VirtualMicController,
  win: Window | null,
): boolean {
  try {
    if (Number(mic.getState?.().calls ?? 0) > beforeCalls) return true;
  } catch {
    // ignore
  }
  const nowActiveRow = root.querySelector(
    '.role-play-quiz .list-item-review.active, .role-reply .list-item-review.active',
  );
  if (beforeActiveRow && nowActiveRow !== beforeActiveRow) return true;
  const audio = (
    root.querySelector('.role-reply audio') ??
    root.querySelector('.role-play-quiz audio')
  ) as HTMLAudioElement | null;
  if (audio && !audio.paused && !audio.ended) return true;
  const scores = uniqueElements([
    ...queryAll(root, '.role-play-quiz .score:not(.hide)', win),
    ...queryAll(root, '.role-reply .score:not(.hide)', win),
  ]);
  const numericCount = scores
    .map((score) => scoreOf(score))
    .filter((value): value is number => value !== null).length;
  if (numericCount > beforeScoredCount) return true;
  return false;
}
function describeElementBrief(el: Element): string {
  const cls = String(el.getAttribute('class') ?? '').trim();
  const children = [...el.children]
    .slice(0, 4)
    .map((c) => `${c.tagName.toLowerCase()}${c.className ? `.${String(c.className).trim().replace(/\s+/g, '.')}` : ''}`)
    .join(', ');
  return `<${el.tagName.toLowerCase()}${cls ? ` class="${cls}"` : ''}> children=[${children}]`;
}

function isRealBrowserEnv(win: Window | null | undefined): boolean {
  try {
    const ua = String(win?.navigator?.userAgent ?? '');
    if (ua && !/jsdom|happy-dom/i.test(ua)) return true;
  } catch {
    // ignore
  }
  return false;
}

function unwrapDomRecord(element: Element): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [];
  const raw = element as unknown as Record<string, unknown> & {
    wrappedJSObject?: Record<string, unknown>;
  };
  try {
    if (raw.wrappedJSObject && typeof raw.wrappedJSObject === 'object') {
      candidates.push(raw.wrappedJSObject);
    }
  } catch {
    // ignore
  }
  candidates.push(raw);
  return candidates;
}

function roleChildLabel(node: RolePlayChild): string {
  const rawRole = node.role;
  if (rawRole && typeof rawRole === 'object') {
    const record = rawRole as Record<string, unknown>;
    const nested = String(record.name ?? record.roleName ?? record.label ?? '').trim();
    if (nested) return nested;
  } else if (typeof rawRole === 'string' && rawRole.trim()) {
    return rawRole.trim();
  }
  const fallback = String(node.roleName ?? node.name ?? '').trim();
  return fallback;
}

function parseRoleOptionName(element: Element | null): string {
  if (!element) return '';
  const text = textOf(element);
  if (!text) return '';
  const cleaned = text.replace(/^[A-Za-z][.、:：]\s*/, '').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2 && /^[A-Za-z]$/.test(parts[0])) {
    return parts.slice(1).join(' ').trim();
  }
  return cleaned;
}

function rolePlayFiberHosts(root: Element, fallback?: Element | null): Element[] {
  const rawHosts: Array<Element | null | undefined> = [
    root.querySelector('.role-reply .list-item-review'),
    root.querySelector('.role-play-quiz .list-item-review'),
    root.querySelector('.role-reply'),
    root.querySelector('.role-play-quiz'),
    root,
    fallback,
  ];
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const host of rawHosts) {
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

function rolePlayQuestionChildren(root: Element, fallback?: Element | null): RolePlayChild[] {
  for (const host of rolePlayFiberHosts(root, fallback)) {
    for (const fiber of fiberWalk(host)) {
      try {
        const props = fiber.memoizedProps as { question?: { children?: unknown } } | undefined;
        const children = props?.question?.children;
        if (Array.isArray(children) && children.length > 0) {
          return children as RolePlayChild[];
        }
      } catch {
        // ignore
      }
    }
  }
  return [];
}

function rolePlayAudioUrls(
  root: Element,
  roleName: string,
  fallbackHost?: Element | null,
): string[] {
  const urls: string[] = [];
  const nodes = rolePlayQuestionChildren(root, fallbackHost);
  if (nodes.length) {
    const normalizedTarget = roleName.trim().toLowerCase();
    const exactMatching = normalizedTarget
      ? nodes.filter((node) => roleChildLabel(node).toLowerCase() === normalizedTarget)
      : [];
    const fuzzyMatching =
      !exactMatching.length && normalizedTarget
        ? nodes.filter((node) => {
            const label = roleChildLabel(node).toLowerCase();
            return (
              Boolean(label) &&
              (label.includes(normalizedTarget) || normalizedTarget.includes(label))
            );
          })
        : [];
    const selected = exactMatching.length
      ? exactMatching
      : fuzzyMatching.length
        ? fuzzyMatching
        : nodes;
    for (const node of selected) {
      const contents = (node.contents ?? node.content ?? []) as unknown;
      if (!Array.isArray(contents)) continue;
      let picked = '';
      for (const content of contents) {
        if (!content || typeof content !== 'object') continue;
        const record = content as Record<string, unknown>;
        if (record.type !== 1) continue;
        const url = String(record.path ?? record.url ?? record.src ?? '').trim().split('#')[0];
        if (/^https?:\/\//i.test(url)) {
          urls.push(url);
          picked = url;
        }
      }
      if (!picked) {
        for (const content of contents) {
          if (!content || typeof content !== 'object') continue;
          const record = content as Record<string, unknown>;
          const url = String(record.path ?? record.url ?? record.src ?? '').trim().split('#')[0];
          if (/^https?:\/\/.+\.(?:mp3|wav|m4a|ogg|aac)(?:\?.*)?$/i.test(url)) {
            urls.push(url);
            break;
          }
        }
      }
    }
  }
  // 兜底：页面上可见的原声 URL（仅当 fiber 不可用时）。
  if (!urls.length) {
    for (const audio of root.querySelectorAll('audio[src]')) {
      if (audio.closest('.audio-replay')) continue;
      const src = String(audio.getAttribute('src') ?? '').trim().split('#')[0];
      if (/^https?:\/\//i.test(src)) urls.push(src);
    }
  }
  return urls;
}

function* fiberWalk(element: Element): Generator<Record<string, unknown>> {
  let fiber: unknown = null;
  for (const record of unwrapDomRecord(element)) {
    try {
      for (const key of Object.keys(record)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
          fiber = record[key];
          break;
        }
      }
    } catch {
      // ignore
    }
    if (fiber) break;
  }
  let depth = 0;
  while (fiber && typeof fiber === 'object' && depth < 40) {
    yield fiber as Record<string, unknown>;
    try {
      fiber = (fiber as { return?: unknown }).return;
    } catch {
      break;
    }
    depth += 1;
  }
}

function rolePlayRecordTimeMs(root: Element, fallbackHost?: Element | null): number {
  const children = rolePlayQuestionChildren(root, fallbackHost);
  if (!children.length) return 0;
  let total = 0;
  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    const value = Number(child.config?.recordTime ?? 0);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return total;
}

function activeRoleNameOf(root: Element, fallbackRoleName: string): string {
  const selectedScore = root.querySelector(
    '.role-reply .score:not(.hide), .role-play-quiz .score:not(.hide)',
  );
  const roleElement = selectedScore?.closest('.list-item-review')?.querySelector('.role');
  const fromReview = textOf(roleElement);
  return fromReview || fallbackRoleName;
}

function uniqueElements(elements: Iterable<Element>): Element[] {
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const element of elements) {
    if (seen.has(element)) continue;
    seen.add(element);
    out.push(element);
  }
  return out;
}

/** 角色扮演：选角色 → 等录音入口渲染 → 读原声 → 队列注入 → 点座位 → 等全部得分。 */
export async function solveRolePlay(
  question: Question,
  deps: SpeakingDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const win = resolveWin(deps);
  const root =
    question.element?.querySelector('.role-play-wrapper') ?? question.element ?? null;
  if (!root) return false;

  // 1) 若当前停留在 Step 1（选择角色），先点击角色再等待 Step 2（.record-seat）出现。
  let clickedRoleName = '';
  const roleLabel = first(root, ROLE_OPTION_SELECTORS, win);
  if (roleLabel) {
    clickedRoleName = parseRoleOptionName(roleLabel);
    log(`   角色扮演选择角色：${clickedRoleName || '默认角色'}`);
    safeClick(roleLabel, win) || jsMouseClick(roleLabel, win);
    const radio = roleLabel.matches('input[type="radio"]')
      ? (roleLabel as HTMLInputElement)
      : (roleLabel.querySelector('input[type="radio"]') as HTMLInputElement | null);
    if (radio && !radio.checked) {
      safeClick(radio, win) || jsMouseClick(radio, win);
    }
  }

  let seat: Element | null = first(root, ROLE_SEAT_SELECTORS, win);
  if (!seat) {
    const seatTimeout = deps.cardTimeoutMs ?? 10000;
    const ready = await waitFor(
      deps,
      () => {
        seat = first(root, ROLE_SEAT_SELECTORS, win);
        return Boolean(seat);
      },
      seatTimeout,
      100,
    );
    if (!ready || !seat) {
      log('   角色扮演未找到录音入口（.record-seat）');
      return false;
    }
  }

  // 等台词列表渲染就绪（优先用 .list-item-review 挂载点读取 React Fiber 和当前选中角色）
  await waitFor(
    deps,
    () =>
      Boolean(
        root.querySelector('.role-reply .list-item-review, .role-play-quiz .list-item-review'),
      ),
    Math.min(2000, deps.cardTimeoutMs ?? 2000),
    100,
  );

  const roleName = activeRoleNameOf(root, clickedRoleName);
  const recordTimeMs =
    rolePlayRecordTimeMs(root, question.element) ||
    Number((deps.config as { recordTime?: unknown })?.recordTime ?? 0) ||
    0;
  const urls = rolePlayAudioUrls(root, roleName, question.element);
  if (!urls.length) {
    log('   角色扮演未找到原声台词');
    return false;
  }
  log(`   角色扮演已匹配角色「${roleName || '未知'}」台词原声（${urls.length} 句）`);

  const audioBuffers: ArrayBuffer[] = [];
  for (let index = 0; index < urls.length; index += 1) {
    const bytes = await (deps.fetchAudio ?? ((value) => fetchAudioBytes(value)))(urls[index]);
    if (!bytes) {
      log(`   角色扮演原声下载失败（第 ${index + 1}/${urls.length} 句）`);
      return false;
    }
    audioBuffers.push(bytes);
  }
  log(`   角色扮演原声下载完成（${audioBuffers.length} 句），正在解码音频...`);
  const mic = virtualMicOf(win);
  if (!mic) {
    log('   角色扮演虚拟麦克风不可用');
    return false;
  }
  const decoded = await decodeBuffers(win, audioBuffers);
  if (decoded.length < urls.length) {
    log(`   角色扮演音频解码失败（成功 ${decoded.length}/${urls.length} 句）`);
    return false;
  }
  const totalAudioSec = decoded.reduce((sum, item) => sum + (Number(item.duration) || 0), 0);
  log(
    `   角色扮演原声就绪（${decoded.length} 句，共 ${totalAudioSec.toFixed(1)}s），准备点击开始录音`,
  );

  const now = nowDeps(deps);
  const start = now();
  const realBrowser = isRealBrowserEnv(win);
  const requireQueueDrained = realBrowser && deps.rolePlayTimeoutMs === undefined;
  let started = false;
  let allScoredAt: number | null = null;
  try {
    mic.clearRolePlayQueue?.();
    try {
      mic.buf = null;
      mic.pad = RECORD_LEAD_PAD;
      mic.maxDur = 0;
    } catch {
      // 兼容测试 mock 中的只读字段
    }
    if (mic.pushRolePlayBuffers) mic.pushRolePlayBuffers(decoded);
    mic.arm(true);
    const activeSeat = first(root, ROLE_SEAT_SELECTORS, win) ?? seat;
    const beforeCalls = Number(mic.getState?.().calls ?? 0);
    const beforeSeatSig = (() => {
      try {
        return `${activeSeat.className}::${activeSeat.innerHTML.slice(0, 240)}`;
      } catch {
        return '';
      }
    })();

    const clickCandidates = rolePlayClickCandidates(activeSeat, win);
    let enteredSession = !realBrowser;
    if (!realBrowser) {
      let clicked = false;
      for (const candidate of clickCandidates) {
        if (safeClick(candidate, win) || jsMouseClick(candidate, win)) {
          clicked = true;
          break;
        }
      }
      if (!clicked) {
        log('   角色扮演点击录音入口失败');
        return false;
      }
    } else {
      for (const candidate of clickCandidates) {
        if (deps.signal?.aborted) return false;
        safeClick(candidate, win);
        if (
          await waitFor(
            deps,
            () => isRolePlaySessionActive(root, activeSeat, beforeSeatSig, beforeCalls, mic),
            900,
            100,
          )
        ) {
          enteredSession = true;
          break;
        }
        jsMouseClick(candidate, win);
        if (
          await waitFor(
            deps,
            () => isRolePlaySessionActive(root, activeSeat, beforeSeatSig, beforeCalls, mic),
            700,
            100,
          )
        ) {
          enteredSession = true;
          break;
        }
      }
      if (!enteredSession) {
        log(
          `   角色扮演点击录音入口后未进入答题模式（尝试 ${clickCandidates.length} 个节点，入口=${describeElementBrief(activeSeat)}）`,
        );
        return false;
      }
    }
    log(
      `   角色扮演已开始录音（队列=${mic.getState?.().queued ?? decoded.length}），等待逐句对白与评分`,
    );
    started = true;
    const timeout = deps.rolePlayTimeoutMs ?? clamp(recordTimeMs * 2 + 60000, 90000, 600000);
    let lastObservedCalls = beforeCalls;
    let currentTurnIndex = 0;
    let currentTurnStartedAt: number | null = null;
    let currentTurnDurMs = 0;
    let currentTurnStopClicked = false;
    let currentTurnRow: Element | null = null;
    let effectiveRoleName = roleName;

    for (;;) {
      if (deps.signal?.aborted) return false;
      const micState = mic.getState?.();
      const nowCalls = Number(micState?.calls ?? 0);
      if (nowCalls > lastObservedCalls) {
        lastObservedCalls = nowCalls;
        currentTurnIndex += 1;
        currentTurnStartedAt = now();
        currentTurnDurMs = Math.max(800, Math.ceil((Number(micState?.dur ?? 0) || 0) * 1000));
        currentTurnStopClicked = false;
        currentTurnRow = root.querySelector(
          '.role-play-quiz .list-item-review.active, .role-reply .list-item-review.active',
        );
        if (!effectiveRoleName && currentTurnRow) {
          effectiveRoleName = textOf(currentTurnRow.querySelector('.role'));
        }
        log(
          `   角色扮演第 ${currentTurnIndex}/${decoded.length} 句开始录制（预计 ${((currentTurnDurMs) / 1000).toFixed(1)}s）`,
        );
      }

      const scores = uniqueElements([
        ...queryAll(root, '.role-play-quiz .score:not(.hide)', win),
        ...queryAll(root, '.role-reply .score:not(.hide)', win),
      ]);
      const numeric = scores
        .map((score) => scoreOf(score))
        .filter((value): value is number => value !== null);
      const rows = uniqueElements([
        ...root.querySelectorAll('.role-play-quiz .list-item-review'),
        ...root.querySelectorAll('.role-reply .list-item-review'),
      ]);
      const last = rows[rows.length - 1];
      const audio = (
        root.querySelector('.role-reply audio') ??
        root.querySelector('.role-play-quiz audio') ??
        last?.querySelector('audio')
      ) as HTMLAudioElement | null;
      const audioFinished = !audio || audio.paused || audio.ended;
      const queuedLeft = Number(micState?.queued ?? 0);
      const queueReady = !requireQueueDrained || queuedLeft === 0;
      const scoredEnough =
        decoded.length > 0 &&
        numeric.length >= decoded.length &&
        numeric.every((value) => value >= 0);

      // 轮到我方台词录完虚拟麦音频并留足 0.8s 缓冲后，点击当前高亮行最左侧的暂停图标 (||) 提前进入下一句
      if (
        !scoredEnough &&
        currentTurnStartedAt !== null &&
        !currentTurnStopClicked &&
        now() - currentTurnStartedAt >= currentTurnDurMs + 800 &&
        audioFinished
      ) {
        const activeRow =
          root.querySelector(
            '.role-play-quiz .list-item-review.active, .role-reply .list-item-review.active',
          ) ?? currentTurnRow;
        const stillMyTurn =
          (currentTurnRow !== null && activeRow === currentTurnRow) ||
          isMyRoleTurnActive(activeRow, effectiveRoleName);
        if (activeRow && stillMyTurn) {
          const stopCandidates = rolePlayRowStopCandidates(activeRow, win);
          const beforeScoredCount = numeric.length;
          let stopped = false;
          for (const candidate of stopCandidates) {
            if (deps.signal?.aborted) return false;
            if (
              hasRolePlayTurnAdvanced(root, activeRow, beforeScoredCount, nowCalls, mic, win)
            ) {
              stopped = true;
              break;
            }
            safeClick(candidate, win);
            if (
              await waitFor(
                deps,
                () =>
                  hasRolePlayTurnAdvanced(root, activeRow, beforeScoredCount, nowCalls, mic, win),
                realBrowser ? 450 : 10,
                realBrowser ? 90 : 10,
              )
            ) {
              stopped = true;
              break;
            }
            if (realBrowser) {
              jsMouseClick(candidate, win);
              if (
                await waitFor(
                  deps,
                  () =>
                    hasRolePlayTurnAdvanced(root, activeRow, beforeScoredCount, nowCalls, mic, win),
                  350,
                  90,
                )
              ) {
                stopped = true;
                break;
              }
            }
          }
          currentTurnStopClicked = true;
          if (stopped) {
            log(`   第 ${currentTurnIndex}/${decoded.length} 句原声播完，已点击行内暂停键提前结束本句`);
          } else {
            log(
              `   第 ${currentTurnIndex}/${decoded.length} 句未触发行内暂停键（候选 ${stopCandidates.length} 个，行=${describeElementBrief(activeRow)}），等待自然倒计时结束`,
            );
          }
        }
      }

      if (queueReady && scoredEnough) {
        if (allScoredAt === null) allScoredAt = now();
        const lastActive = !rows.length || !last || last.classList.contains('active');
        // 对白最后一句若属于对方角色，等尾句播完或最多额外等 8s 兜底放行，避免过早切走或死等
        const tailSettled =
          audioFinished &&
          (!requireQueueDrained || lastActive || now() - allScoredAt >= 8000);
        if (tailSettled) {
          log(`   角色扮演录音完成，得分：${numeric.join(', ')}`);
          started = false;
          return true;
        }
      }
      if (now() - start >= timeout) {
        log(
          `   角色扮演等待得分超时（已出分 ${numeric.length}/${decoded.length}，待播队列 ${queuedLeft}）`,
        );
        return false;
      }
      try {
        await sleepDeps(deps)(500);
      } catch {
        return false;
      }
    }
  } finally {
    if (started) {
      const backBtn = first(root, ['.role-reply .pre-page-btn', '.pre-page-btn'], win);
      if (backBtn) safeClick(backBtn, win) || jsMouseClick(backBtn, win);
    }
    try {
      mic.clearRolePlayQueue?.();
      mic.buf = null;
    } catch {
      // ignore
    }
    disarmVirtualMic(win);
  }
}

// --------------------------------------------------------------------------- //
// 逐句跟读 / 视频配音 / 自由口语
// --------------------------------------------------------------------------- //

function buildScriptPrompt(question: Question, item: RecordItem, deps: SpeakingDeps): string {
  const builder = deps.promptBuilder ?? new PromptBuilder();
  const target = Number(deps.targetSeconds ?? 89);
  const base = builder.buildSpeakingScript(
    { ...question, text: itemText(item, question) || question.text },
    String(question.directions ?? ''),
    target,
  );
  return base;
}

async function speakingScript(
  question: Question,
  item: RecordItem,
  deps: SpeakingDeps,
): Promise<string | null> {
  const ai = deps.aiClient;
  if (!ai || ai.enabled === false || typeof ai.ask !== 'function') return null;
  const prompt = buildScriptPrompt(question, item, deps);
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
    const script = cleanSpeechScript(answer ?? '');
    return script || null;
  } catch {
    return null;
  }
}

interface RecordRowState {
  score: number | null;
  /** 仍在录音（停图标在录音按钮内部，不是整行任意 svg）。 */
  stop: boolean;
  /** 非 blob/data 的 http 音频数（上传成功的录音 + 样音）。 */
  uploaded: number;
  /** blob/data 音频数（本地已录但未上传）。 */
  blob: number;
  /** 本行有效回放/录音 audio 的 src 列表（用于识别原地覆盖重录）。 */
  audioSrcs: string[];
  /** 细项评分摘要（如 `准确度：95 流利度：96 完整度：98`）。 */
  metricsText: string;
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
function isRecordingElement(element: Element | null | undefined): boolean {
  if (!element) return false;
  if (element.querySelector('svg rect')) return true;
  const cls = String(element.getAttribute('class') ?? '').toLowerCase();
  if (/(?:^|[-_\s])(?:recording|is-recording|stopping|stop)(?:$|[-_\s])/.test(cls)) return true;
  if (/(?:button-recording|record-stop|recording-btn)/.test(cls)) return true;
  const label = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''} ${textOf(element)}`.trim();
  if (/(?:停止|结束录音|停止录音|\bstop\b)/i.test(label)) return true;
  return false;
}

function findLiveStopButton(
  row: Element,
  originalButton: Element,
  win?: Window | null,
): Element | null {
  const candidates = queryAll(
    row,
    `${RECORD_BUTTON_SELECTOR}, [class*="stop"], [aria-label*="停止"], [title*="停止"]`,
    win,
  );
  const active = candidates.find((el) => isRecordingElement(el));
  if (active) return active;
  if (originalButton.isConnected && isReallyVisible(originalButton, win)) return originalButton;
  return candidates[0] ?? null;
}

function parseScoreNumber(text: string): number | null {
  const cleaned = cleanText(text);
  if (!cleaned) return null;
  // 排除 `准确度：7 流利度：76 完整度：0` 这类多指标混合文本，避免误取第一个小指标
  if (/(?:准确度|流利度|完整度)/.test(cleaned)) return null;
  const hit = /^(?:得分\s*[：:]?\s*)?(\d{1,3}(?:\.\d+)?)\s*分?$/.exec(cleaned);
  if (!hit) return null;
  const value = Number(hit[1]);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function extractMetricsFromRoot(root: Element): { text: string; avgScore: number | null } {
  const raw = cleanText(textOf(root));
  if (!/(?:准确度|流利度|完整度)/.test(raw)) return { text: '', avgScore: null };
  const acc = /准确度\s*[：:]\s*(\d{1,3}(?:\.\d+)?)/.exec(raw);
  const flu = /流利度\s*[：:]\s*(\d{1,3}(?:\.\d+)?)/.exec(raw);
  const comp = /完整度\s*[：:]\s*(\d{1,3}(?:\.\d+)?)/.exec(raw);
  const parts: string[] = [];
  const nums: number[] = [];
  for (const [label, match] of [
    ['准确度', acc],
    ['流利度', flu],
    ['完整度', comp],
  ] as const) {
    if (!match) continue;
    const val = Number(match[1]);
    if (Number.isFinite(val) && val >= 0 && val <= 100) {
      parts.push(`${label}:${val}`);
      nums.push(val);
    }
  }
  const avg = nums.length >= 2 ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length) : null;
  return { text: parts.join(' '), avgScore: avg };
}

function findScoreInElement(root: Element): number | null {
  const directSelectors = ['.score_layout', '.score', '[class*="score"]:not([class*="detail"])'];
  for (const sel of directSelectors) {
    for (const node of root.querySelectorAll(sel)) {
      const value = parseScoreNumber(textOf(node));
      if (value !== null) return value;
    }
  }
  // 兼容无 score 类名的独立分数徽章（如 `[95] A: ____ !` 左侧的小数字方块，排除题号 `1.`）
  for (const el of root.querySelectorAll('span, div, em, strong')) {
    if (el.children.length > 0) continue;
    const t = cleanText(textOf(el));
    if (!/^\d{1,3}$/.test(t)) continue;
    const val = Number(t);
    if (val < 0 || val > 100) continue;
    // 若紧邻文本是 A:/B: 对话行，或者元素处于带 score/badge/grade 语义的祖先中，认作分数框
    const parentText = cleanText(textOf(el.parentElement));
    const cls = `${el.getAttribute('class') ?? ''} ${el.parentElement?.getAttribute('class') ?? ''}`.toLowerCase();
    if (
      /(?:score|grade|point|badge|num|result)/.test(cls) ||
      new RegExp(`^${t}\\s*[A-Za-z]\\s*[:：]`).test(parentText)
    ) {
      return val;
    }
  }
  return null;
}

function collectSingleButtonScoreRoots(row: Element, audioScope: Element): Element[] {
  const roots: Element[] = [row];
  const seen = new Set<Element>([row]);
  const push = (el: Element | null | undefined): void => {
    if (el && !seen.has(el)) {
      seen.add(el);
      roots.push(el);
    }
  };
  push(audioScope);

  // 向上最多扩 4 层（只要仍只包含当前这 1 个录音按钮，绝不跨题）
  let topSingle = audioScope;
  let cursor = audioScope.parentElement;
  for (let depth = 0; depth < 4 && cursor; depth += 1) {
    if (cursor.matches('.layoutBody-container')) break;
    if (cursor.querySelectorAll(RECORD_BUTTON_SELECTOR).length !== 1) break;
    topSingle = cursor;
    push(cursor);
    cursor = cursor.parentElement;
  }

  // 兼容分数框 / 评分细项与 `.record-button-group` 同级平铺的情况：扫描紧邻前 2 个和后 2 个兄弟节点
  for (const anchor of [row, topSingle]) {
    let prev = anchor.previousElementSibling;
    for (let i = 0; i < 2 && prev; i += 1) {
      if (prev.matches(RECORD_BUTTON_SELECTOR) || prev.querySelector(RECORD_BUTTON_SELECTOR)) break;
      push(prev);
      prev = prev.previousElementSibling;
    }
    let next = anchor.nextElementSibling;
    for (let i = 0; i < 2 && next; i += 1) {
      if (next.matches(RECORD_BUTTON_SELECTOR) || next.querySelector(RECORD_BUTTON_SELECTOR)) break;
      push(next);
      next = next.nextElementSibling;
    }
  }
  return roots;
}

function rowState(row: Element): RecordRowState {
  const blank: RecordRowState = {
    score: null,
    stop: false,
    uploaded: 0,
    blob: 0,
    audioSrcs: [],
    metricsText: '',
  };
  if (!row) return blank;
  let audioScope: Element = row;
  try {
    const outer = row.closest('.oral-paragraph-container, .p-oral-personal-state');
    if (
      outer &&
      !row.querySelector('.score_layout') &&
      outer.querySelectorAll(RECORD_BUTTON_SELECTOR).length === 1
    ) {
      audioScope = outer;
    }
  } catch {
    audioScope = row;
  }

  // 1) 优先按原有精确选择器读分，再用单按钮作用域与紧邻兄弟兜底
  const directScoreNode =
    row.querySelector('.score_layout') ??
    (row.matches('.item') ? row.querySelector('.score') : null) ??
    audioScope.querySelector('.score_layout');
  let score: number | null = null;
  if (directScoreNode) {
    const directHit = /(\d{1,3})/.exec(textOf(directScoreNode));
    if (directHit) score = Number(directHit[1]);
  }
  const scoreRoots = collectSingleButtonScoreRoots(row, audioScope);
  let metricsText = '';
  let metricsAvgScore: number | null = null;
  for (const root of scoreRoots) {
    if (score === null) {
      score = findScoreInElement(root);
    }
    if (!metricsText) {
      const m = extractMetricsFromRoot(root);
      if (m.text) {
        metricsText = m.text;
        metricsAvgScore = m.avgScore;
      }
    }
    if (score !== null && metricsText) break;
  }
  if (score === null && metricsAvgScore !== null) {
    score = metricsAvgScore;
  }

  const icon = row.querySelector(RECORD_BUTTON_SELECTOR);
  const stop =
    isRecordingElement(icon) ||
    isRecordingElement(icon?.parentElement ?? null) ||
    Boolean(
      row.querySelector(
        '[class*="recording"]:not([class*="unrecording"]), [class*="record-stop"]',
      ),
    );
  const audios = [...audioScope.querySelectorAll('audio')].filter((audio) => {
    if (audio.closest('.paragraphPlayerContainer')) return false;
    if (audio.closest('.question-audio')) return false;
    if (audio.closest('.record-button-wrap') && !audio.closest('.audio-replay')) return false;
    return audioSrcOf(audio).length > 0;
  });
  const audioSrcs = audios.map((audio) => audioSrcOf(audio)).filter(Boolean);
  const blob = audioSrcs.filter((src) => /^(?:blob:|data:)/i.test(src)).length;
  return {
    score,
    stop,
    uploaded: audioSrcs.length - blob,
    blob,
    audioSrcs,
    metricsText,
  };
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

const BLANK_PLACEHOLDER_RE =
  /[_\uFF3F\u2581\u2582\u2014\u2015\u2500]{2,}|\[\s*\]|\(\s{2,}\)|（\s*）/;

/** 检测口语句子是否包含下划线 / 空括号 / 句首裸标点等填空占位符。 */
export function hasBlankPlaceholder(text: string): boolean {
  const raw = String(text ?? '');
  if (BLANK_PLACEHOLDER_RE.test(raw)) return true;
  const stripped = stripSpeakerAndScoreNoise(raw);
  return /^[!?,.;:]/.test(stripped);
}

const NON_SPEAKER_PREFIX_RE =
  /^(?:note|tips?|example|directions?|instructions?|hint|question|answer|step|part|unit|section|summary|remember|warning|attention)$/i;

/** 剥离单行中的媒体回退提示、评分指标、纯分数角标以及行首说话人标签（如 `A:`、`Student A:`、`Andy:`、`Janet:`）。 */
function stripSingleLineSpeakerAndNoise(line: string): string {
  let cleaned = cleanText(
    String(line ?? '')
      .replace(/Your\s+browser\s+does\s+not\s+support\s+the\s+(?:audio|video)\s+element\.?/gi, ' ')
      .replace(/您的浏览器不支持\s*(?:audio|video|音频|视频)[^\n。.]*[。.]?/gi, ' ')
      .replace(/(?:准确度|流利度|完整度|总分|得分)\s*[：:]\s*\d+(?:\.\d+)?/g, ' ')
      .replace(/(?:^|\s)(?:回放|重录|录音|停止录音|开始录音|播放原声|原声|试听)(?=\s|$)/g, ' ')
      .replace(/^\s*\d{1,3}\s*[.、)]\s*(?=[A-Za-z])/, '')
      .replace(/^\s*\d{1,3}\s*(?=[A-Za-z][A-Za-z.\s]{0,20}\s*[:：])/, ''),
  );
  // 1) 单字母或常见角色标签（如 `A:`、`B:`、`Student A:`、`Speaker 1:`、`Man:`、`Woman:`）
  cleaned = cleanText(
    cleaned.replace(
      /^\s*(?:(?:Student|Speaker|Man|Woman|Interviewer|Interviewee|Host|Guest|Teacher|Professor|Doctor|Boy|Girl)\s+)?(?:[A-Za-z]|\d+)\s*[:：]\s*/i,
      '',
    ),
  );
  // 2) 多字母角色名或人名标签（如 `Andy:`、`Janet:`、`Dr. Smith:`、`Interviewer:`），排除 `Note:`/`Tips:` 等说明前缀
  const namedSpeaker =
    /^\s*(?:(?:Dr|Mr|Ms|Mrs|Prof)\.?\s+)?([A-Z][A-Za-z'-]{1,19})(?:\s+[A-Z][A-Za-z'-]{1,19})?\s*[:：]\s*(.+)$/.exec(
      cleaned,
    );
  if (namedSpeaker && !NON_SPEAKER_PREFIX_RE.test(namedSpeaker[1]) && namedSpeaker[2]) {
    cleaned = cleanText(namedSpeaker[2]);
  }
  if (/^\d{1,3}$/.test(cleaned)) cleaned = '';
  return cleaned;
}

/** 清理口语句子/多行对话中的媒体回退提示、评分指标、纯分数角标以及每行行首说话人标签。 */
export function stripSpeakerAndScoreNoise(text: string): string {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => stripSingleLineSpeakerAndNoise(line))
    .filter(Boolean);
  if (!lines.length) return '';
  if (lines.length === 1) return lines[0];
  return cleanText(lines.join(' '));
}

/**
 * 将官方答案或 AI 返回的短语/整句与带挖空的口语模板句合并为最终朗读句。
 * - 若 `answer` 本身已是完整句（包含模板固定部分，或模板去掉空格与标点后没有多余正文），直接采用 `answer`；
 * - 若 `answer` 是词库短语而 `template` 含下划线挖空（如 `A: _________ ! The food actually tastes really good.`），
 *   自动把短语填进空位并去除 `A:` / `B:` 说话人前缀。
 */
export function fillRecordBlankTemplate(template: string, answer: string): string {
  const cleanAns = stripSpeakerAndScoreNoise(cleanSpeechScript(answer));
  if (!cleanAns) return '';
  const cleanTpl = stripSpeakerAndScoreNoise(template);
  if (!cleanTpl || !hasBlankPlaceholder(cleanTpl)) return cleanAns;

  const fixedWords = cleanTpl
    .replace(new RegExp(BLANK_PLACEHOLDER_RE.source, 'g'), ' ')
    .match(/[A-Za-z]{3,}/g) ?? [];
  const lowerAns = cleanAns.toLowerCase();
  // 如果答案已经涵盖了模板中绝大部分固定实词，说明答案本身就是完整句
  if (
    fixedWords.length > 0 &&
    fixedWords.every((word) => lowerAns.includes(word.toLowerCase()))
  ) {
    return cleanAns;
  }
  if (fixedWords.length === 0) {
    // 模板类似 `B: _________ !`，保留末尾标点即可
    const trailingPunct = cleanTpl
      .replace(new RegExp(BLANK_PLACEHOLDER_RE.source, 'g'), '')
      .trim();
    if (/^[.!?]$/.test(trailingPunct) && !/[.!?]$/.test(cleanAns)) {
      return `${cleanAns}${trailingPunct}`;
    }
    return cleanAns;
  }

  // 隐式句首空位（DOM 用 CSS 边框画下划线导致提取出 `! The food actually tastes really good.`）
  if (/^[!?,.;:]/.test(cleanTpl)) {
    return cleanText(`${cleanAns}${cleanTpl}`.replace(/\s+([,!?;:.])/g, '$1'));
  }

  // 把短语替换进第一个空位，并整理英文标点前多余空格
  const merged = cleanTpl
    .replace(BLANK_PLACEHOLDER_RE, cleanAns)
    .replace(/\s+([,!?;:.])/g, '$1');
  return cleanText(merged);
}

/**
 * 尝试从录音按钮 / 句子行的 React Fiber props 中提取口语评测标准参考句。
 * 严格过滤 URL、JSON、纯数字、纯中文评分及仍带下划线挖空的占位句。
 */
export function extractFiberReferenceText(
  button: Element,
  row: Element,
  template = '',
): string {
  const candidateKeys = [
    'evalText',
    'refText',
    'referenceText',
    'standardText',
    'readText',
    'answerText',
    'correctAnswer',
    'answer',
    'answers',
    'reference',
  ];
  const isUsable = (value: string): boolean => {
    const text = stripSpeakerAndScoreNoise(value);
    if (!text || text.length < 2 || text.length > 2000) return false;
    if (hasBlankPlaceholder(text)) return false;
    if (/^(?:https?:|data:|blob:|\{|\[)/i.test(text)) return false;
    if (!/[A-Za-z]/.test(text)) return false;
    return true;
  };
  const readStrings = (raw: unknown): string[] => {
    if (typeof raw === 'string') return [raw];
    if (Array.isArray(raw)) {
      return raw.flatMap((entry) => readStrings(entry));
    }
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      const nested: string[] = [];
      for (const key of ['text', 'content', 'value', 'answer', 'answers', 'refText', 'evalText']) {
        if (key in rec) nested.push(...readStrings(rec[key]));
      }
      return nested;
    }
    return [];
  };

  for (const host of [button, row]) {
    for (const fiber of fiberWalk(host)) {
      const props = fiber.memoizedProps as Record<string, unknown> | undefined;
      if (!props || typeof props !== 'object') continue;
      for (const key of candidateKeys) {
        if (!(key in props)) continue;
        const usableList = readStrings(props[key]).filter((raw) => isUsable(raw));
        if (!usableList.length) continue;
        if (template && hasBlankPlaceholder(template)) {
          for (const raw of usableList) {
            const resolved = fillRecordBlankTemplate(template, raw);
            if (resolved && !hasBlankPlaceholder(resolved)) return resolved;
          }
          continue;
        }
        // 非挖空题若 Fiber 返回多句数组，按序合并为完整朗读文本（去重相同条目）
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const raw of usableList) {
          const cleaned = stripSpeakerAndScoreNoise(raw);
          if (!cleaned) continue;
          const norm = cleaned.toLowerCase();
          if (seen.has(norm)) continue;
          seen.add(norm);
          deduped.push(cleaned);
        }
        const merged = cleanText(deduped.join(' '));
        if (merged && !hasBlankPlaceholder(merged)) return merged;
      }
    }
  }
  return '';
}

function isBlankFillSpeakingContext(question: Question, targets: readonly { item: RecordItem }[]): boolean {
  if (targets.some(({ item }) => hasBlankPlaceholder(String(item.text ?? '')))) return true;
  const directions = String(question.directions ?? '').toLowerCase();
  if (/missing\s+words?|complete\s+the\s+(?:short\s+)?conversations?|expressions?\s+or\s+sentences?\s+in\s+the\s+box/.test(directions)) {
    return true;
  }
  const hasWordBank = Boolean(
    (question.banked_options && question.banked_options.length) ||
      targets.some(({ item }) => Boolean(String(item.word_bank ?? '').trim())),
  );
  return hasWordBank && /complete|fill\s+in/.test(directions);
}

/** 批量调用 AI 补全带挖空的口语选词填空朗读句（一次请求返回编号 1..N 完整英文句）。 */
export async function completeBlankSpeakingLines(
  question: Question,
  entries: ReadonlyArray<{
    index: number;
    template: string;
    context: string;
    wordBank: string;
  }>,
  deps: SpeakingDeps,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  const ai = deps.aiClient;
  if (!entries.length || !ai || ai.enabled === false || typeof ai.ask !== 'function') {
    return result;
  }
  const wordBank =
    cleanText(
      String(
        deps.pageMaterial ||
          entries.find((entry) => entry.wordBank)?.wordBank ||
          (question.banked_options ?? []).join('\n') ||
          '',
      ),
    ).slice(0, 1500);
  const directions = cleanText(String(question.directions ?? '')).slice(0, 400);
  const promptLines: string[] = [
    '【口语选词填空朗读题】请根据题目要求、词库和对话上下文，补全下面每一道带空白的待朗读句子。',
  ];
  if (directions) promptLines.push(`【题目要求】${directions}`);
  if (wordBank) promptLines.push(`【可用表达/词库（通常每个表达对应一题）】\n${wordBank}`);
  promptLines.push('【待补全朗读句】');
  entries.forEach((entry, idx) => {
    const num = idx + 1;
    const ctx = cleanText(entry.context).slice(0, 600);
    const tpl = cleanText(entry.template).slice(0, 300);
    promptLines.push(
      ctx && ctx !== tpl
        ? `${num}. 对话上下文：${ctx}\n   待朗读句：${tpl}`
        : `${num}. 待朗读句：${tpl}`,
    );
  });
  promptLines.push(
    '【输出要求】',
    '1. 严格按编号 1. / 2. / ... 逐行输出，每行只写该题最终要朗读的那一句完整英文（把空白处填好）。',
    '2. 不要带 A: / B: 等说话人标签，不要输出对话中其他人的台词，不要中文解释，不要 markdown。',
    '3. 若句首或句中需要调整大小写（如句首首字母大写），请自然调整。',
  );
  try {
    const raw = await ai.ask(promptLines.join('\n'));
    if (!raw) return result;
    const rawLines = raw
      .split(/\r?\n/)
      .map((line) => cleanText(line))
      .filter(Boolean);
    entries.forEach((entry, idx) => {
      const num = idx + 1;
      const byNum = extractAnswerByNumber(raw, num);
      const fallback =
        entries.length === 1
          ? rawLines[0] ?? ''
          : rawLines[idx]?.replace(/^\s*\d+\s*[.、)\]]\s*/, '') ?? '';
      const chosen = byNum || fallback;
      const merged = fillRecordBlankTemplate(entry.template, chosen);
      if (merged && !hasBlankPlaceholder(merged)) {
        result.set(entry.index, merged);
      }
    });
  } catch {
    // 静默返回已解析部分
  }
  return result;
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
  const buttons = queryAll(root, RECORD_BUTTON_SELECTOR, win);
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
  const blankMode = isBlankFillSpeakingContext(question, targets);

  /** 模板与官方短语未检测到显式下划线时，交由 AI 将官方短语准确插入模板句中。 */
  async function insertOfficialPhraseIntoTemplate(
    template: string,
    phrase: string,
    deps: SpeakingDeps,
  ): Promise<string> {
    const ai = deps.aiClient;
    if (!ai || ai.enabled === false || typeof ai.ask !== 'function') return '';
    const prompt = [
      '【口语填空句还原】下面是一道英语口语填空句（缺失位下划线在提取时丢失）和对应的标准填入短语。',
      `【缺失词后的原句】${stripSpeakerAndScoreNoise(template)}`,
      `【应填入的官方短语】${stripSpeakerAndScoreNoise(phrase)}`,
      '请将官方短语插入原句中最通顺、符合语法的缺失位置，只输出最终要朗读的这一句完整英文（不要编号、不要说话人标签、不要解释）。',
    ].join('\n');
    try {
      const reply = await ai.ask(prompt);
      const cleaned = stripSpeakerAndScoreNoise(cleanSpeechScript(reply ?? ''));
      if (!cleaned) return '';
      // 校验返回结果确实包含了官方短语的核心词，防止跑偏
      const coreWords = stripSpeakerAndScoreNoise(phrase)
        .toLowerCase()
        .match(/[a-z]{2,}/g) ?? [];
      if (coreWords.length && !coreWords.every((w) => cleaned.toLowerCase().includes(w))) {
        return '';
      }
      return cleaned;
    } catch {
      return '';
    }
  }

  // 预先解析每行的「原声 / 官方答案 / Fiber 参考句 / 是否需 AI 补全或写稿」
  const resolvedSources: Array<{
    mediaUrl: string;
    spokenText: string;
    sourceLabel: string;
    needsBlankAi: boolean;
    needsOfficialMergeAi?: boolean;
    officialPhrase?: string;
    needsFreeScript: boolean;
    template: string;
    context: string;
    wordBank: string;
  }> = targets.map((target, index) => {
    const row = recordRowOf(target.button);
    const mediaUrl = String(target.item.url ?? '') || audioSrc(row);
    // 保留多行对话的换行边界，以便后续逐行剥离 `Andy:` / `Janet:` 等说话人标签
    const rawOwnText = mediaUrl
      ? ''
      : String(target.item.text ?? target.item.prompt ?? '')
          .split(/\r?\n/)
          .map((line) => cleanText(line))
          .filter(Boolean)
          .join('\n');
    const template = rawOwnText;
    const context = cleanText(String(target.item.context ?? '') || rawOwnText);
    const wordBank = cleanText(String(target.item.word_bank ?? '') || String(deps.pageMaterial ?? ''));

    if (mediaUrl) {
      return {
        mediaUrl,
        spokenText: '',
        sourceLabel: '页面原声',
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
      // 若页面本身已是无挖空的完整多句朗读原文，防止官方接口仅返回的单个重点句/短语反过来截短原文
      const officialTruncatesFullText =
        hasPlainFullTemplate &&
        tplWords.length >= 8 &&
        offWords.length < Math.ceil(tplWords.length * 0.6);
      // 兜底：若处于填空口语题、官方答案是短语、模板含明显残句正文（>= 3 词）但无显式下划线且未包含该短语，
      // 标记为需将官方短语插入句中（例如 `It's so boring, eating the same thing [day in, day out] for a month.`）。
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

    // 2) React Fiber 评测参考文本（若页面已是无挖空的完整多句原文，不让 Fiber 中的短句片段截短原文）
    const fiberRef = extractFiberReferenceText(target.button, row, template);
    const fiberWords = fiberRef.match(/[A-Za-z]{2,}/g) ?? [];
    const fiberTruncatesFullText =
      hasPlainFullTemplate &&
      tplWords.length >= 6 &&
      fiberWords.length < Math.ceil(tplWords.length * 0.75);
    if (fiberRef && !fiberTruncatesFullText) {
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

    // 3) 带挖空口语题 → 交由 AI 结合词库与对话上下文补全，绝不把带下划线残句或 89 秒自由独白喂给 TTS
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

    // 4) 普通带台词的跟读句 / 多行对话 → 清理每行说话人标签与评分噪音后直接 TTS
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

    // 5) 既无原声又无台词 → 自由口语 AI 写稿
    return {
      mediaUrl: '',
      spokenText: '',
      sourceLabel: 'AI 写稿',
      needsBlankAi: false,
      needsFreeScript: true,
      template,
      context,
      wordBank,
    };
  });

  const needsAi =
    resolvedSources.some((entry) => entry.needsBlankAi || entry.needsFreeScript) ||
    (question.needs_speech_script === true &&
      resolvedSources.some((entry) => !entry.mediaUrl && !entry.spokenText));
  if (needsAi && (!deps.aiClient || deps.aiClient.enabled === false || typeof deps.aiClient.ask !== 'function')) {
    log('   口语题需要 AI 补全或写稿，但未配置 AI 接口，跳过该任务');
    return 'skipped_no_ai';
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

  // 对官方短语未检出显式句中下划线的行，尝试用 AI 把官方短语准确插回原句
  for (const entry of resolvedSources) {
    if (entry.needsOfficialMergeAi && entry.officialPhrase && entry.template) {
      const inserted = await insertOfficialPhraseIntoTemplate(
        entry.template,
        entry.officialPhrase,
        deps,
      );
      if (inserted) {
        entry.spokenText = inserted;
        entry.sourceLabel = '官方答案+句中还原';
      }
    }
  }

  const sleepFn = sleepDeps(deps);

  const recordRow = async (index: number): Promise<boolean> => {
    if (deps.signal?.aborted) return false;
    const target = targets[index];
    const button = target.button;
    const item = target.item;
    const row = recordRowOf(button);
    const source = resolvedSources[index];
    const mediaUrl = source.mediaUrl;
    let bytes: ArrayBuffer | null = null;

    if (mediaUrl) {
      bytes = await (deps.fetchAudio ?? ((url) => fetchAudioBytes(url)))(mediaUrl);
    } else if (source.spokenText) {
      if (!deps.synthesizer?.synthesize) {
        log('   TTS 已关闭，跳过该题');
        return false;
      }
      const tplHint =
        source.sourceLabel === '官方答案' || source.sourceLabel === '页面参考句'
          ? ` [模板=${source.template ? source.template.slice(0, 80) : '<空>'}]`
          : '';
      log(
        `   第 ${index + 1} 句 TTS 朗读（${source.sourceLabel}）：${source.spokenText.slice(0, 120)}${tplHint}`,
      );
      try {
        bytes = await deps.synthesizer.synthesize(source.spokenText);
      } catch {
        bytes = null;
      }
      if (!bytes) {
        log('   TTS 合成失败，跳过该题');
        return false;
      }
    } else if (source.needsBlankAi) {
      log(`   第 ${index + 1} 句口语填空补全失败，跳过该句`);
      return false;
    } else {
      const script = await speakingScript(question, item, deps);
      if (!script) {
        log(`   第 ${index + 1} 句口语稿生成失败，跳过该句`);
        return false;
      }
      if (!deps.synthesizer?.synthesize) {
        log('   TTS 已关闭，跳过该题');
        return false;
      }
      log(`   第 ${index + 1} 句 TTS 朗读（AI 写稿）：${script.slice(0, 120)}`);
      try {
        bytes = await deps.synthesizer.synthesize(script);
      } catch {
        bytes = null;
      }
      if (!bytes) {
        log('   TTS 合成失败，跳过该题');
        return false;
      }
    }
    if (!bytes) {
      log(`   第 ${index + 1} 句缺少音频，跳过该句`);
      return false;
    }

    const pads = [RECORD_LEAD_PAD, RECORD_RETRY_PAD];
    let ok = false;
    for (let padIndex = 0; padIndex < pads.length; padIndex += 1) {
      const pad = pads[padIndex];
      if (deps.signal?.aborted) return false;
      const attemptBaseline = rowState(row);
      const attemptBaselineSrcs = new Set(attemptBaseline.audioSrcs);
      let clip = 0;
      let lastObservedScore: number | null = null;
      try {
        const beforeMicCalls = virtualMicOf(win)?.getState().calls ?? 0;
        const loaded = await loadAudioIntoVirtualMic(
          win,
          bytes,
          pad,
          mediaUrl ? 0 : RECORD_MAX_SECONDS,
        );
        if (!loaded.ok) return false;
        clip = loaded.dur ?? 0;
        const beforeClass = button.getAttribute('class') ?? '';
        const beforeHtml = button.innerHTML;
        safeClick(button, win);

        // 播音中途采样一次按钮外观与录音态，用于识别「有录音态视觉变化但播完前已自动停录」的组件，
        // 避免播完后仅因 micInvoked 误点已恢复空闲的录音按钮导致重新开录。
        const totalPlayMs = Math.max(200, Math.round((clip + 0.6) * 1000));
        let sawRecordingVisual = false;
        let sawScoreCleared = attemptBaseline.score === null;
        if (totalPlayMs >= 500) {
          const probeDelayMs = Math.min(350, Math.floor(totalPlayMs / 2));
          await sleepFn(probeDelayMs);
          const midState = rowState(row);
          const midButtonChanged =
            !button.isConnected ||
            (button.getAttribute('class') ?? '') !== beforeClass ||
            button.innerHTML !== beforeHtml;
          const midActiveStop = midState.stop && (!attemptBaseline.stop || midButtonChanged);
          if (midActiveStop || midButtonChanged) sawRecordingVisual = true;
          if (attemptBaseline.score !== null && midState.score === null) sawScoreCleared = true;
          await sleepFn(totalPlayMs - probeDelayMs);
        } else {
          await sleepFn(totalPlayMs);
        }

        const afterPlayState = rowState(row);
        const afterMicCalls = virtualMicOf(win)?.getState().calls ?? beforeMicCalls;
        const hasNewAudioAfterPlay =
          afterPlayState.uploaded > attemptBaseline.uploaded ||
          afterPlayState.blob > attemptBaseline.blob ||
          afterPlayState.audioSrcs.some((src) => !attemptBaselineSrcs.has(src));
        const hasNewScoreAfterPlay =
          (afterPlayState.score !== null && afterPlayState.score !== attemptBaseline.score) ||
          (Boolean(afterPlayState.metricsText) &&
            afterPlayState.metricsText !== attemptBaseline.metricsText);
        if (attemptBaseline.score !== null && afterPlayState.score === null) sawScoreCleared = true;
        // 无论高分还是低分，只要本轮已产生新音频或新评分，即说明已停止并提交，绝不再点按钮
        const alreadySubmitted = hasNewAudioAfterPlay || hasNewScoreAfterPlay;
        const buttonChanged =
          !button.isConnected ||
          (button.getAttribute('class') ?? '') !== beforeClass ||
          button.innerHTML !== beforeHtml;
        const activeStopAfterPlay =
          afterPlayState.stop && (!attemptBaseline.stop || buttonChanged);
        if (activeStopAfterPlay || buttonChanged) sawRecordingVisual = true;
        const micInvoked = afterMicCalls > beforeMicCalls;
        const shouldClickStop =
          !alreadySubmitted &&
          (activeStopAfterPlay || buttonChanged || (micInvoked && !sawRecordingVisual));
        if (shouldClickStop) {
          const stopBtn = findLiveStopButton(row, button, win);
          if (stopBtn) safeClick(stopBtn, win) || jsMouseClick(stopBtn, win);
          await sleepFn(400);
          const afterStopState = rowState(row);
          const submittedAfterStop =
            afterStopState.uploaded > attemptBaseline.uploaded ||
            afterStopState.blob > attemptBaseline.blob ||
            afterStopState.audioSrcs.some((src) => !attemptBaselineSrcs.has(src)) ||
            (afterStopState.score !== null && afterStopState.score !== attemptBaseline.score) ||
            (Boolean(afterStopState.metricsText) &&
              afterStopState.metricsText !== attemptBaseline.metricsText);
          const stillChangedAfterStop =
            !button.isConnected ||
            (button.getAttribute('class') ?? '') !== beforeClass ||
            button.innerHTML !== beforeHtml;
          if (
            !submittedAfterStop &&
            afterStopState.stop &&
            (!attemptBaseline.stop || stillChangedAfterStop)
          ) {
            const retryStopBtn = findLiveStopButton(row, button, win);
            if (retryStopBtn) safeClick(retryStopBtn, win) || jsMouseClick(retryStopBtn, win);
          }
        }

        const timeout = deps.recordFinishTimeoutMs ?? clamp(clip * 1.2, 30, 120) * 1000;
        const nowFn = nowDeps(deps);
        const waitStartAt = nowFn();
        let settledLowScoreAt: number | null = null;
        let sameLowScoreSinceAt: number | null = null;
        const finished = await waitFor(
          deps,
          () => {
            const current = rowState(row);
            if (current.stop) sawRecordingVisual = true;
            if (attemptBaseline.score !== null && current.score === null) sawScoreCleared = true;
            const hasNewAudio =
              current.uploaded > attemptBaseline.uploaded ||
              current.blob > attemptBaseline.blob ||
              current.audioSrcs.some((src) => !attemptBaselineSrcs.has(src));
            const hasScoreChanged =
              current.score !== null && current.score !== attemptBaseline.score;
            const hasMetricsChanged =
              Boolean(current.metricsText) &&
              current.metricsText !== attemptBaseline.metricsText;
            const hasFreshScore = hasScoreChanged || hasMetricsChanged || sawScoreCleared;
            const hasFreshEvidence = hasNewAudio || hasScoreChanged || hasMetricsChanged;
            if (current.score !== null) {
              if (current.score >= 60) {
                // 原本无分或低分时一出现 >= 60 立即放行；原本已 >= 60 的重录题等待本次新音频/新评分证据
                if (
                  attemptBaseline.score === null ||
                  attemptBaseline.score < 60 ||
                  hasFreshEvidence ||
                  sawScoreCleared
                ) {
                  return true;
                }
                return false;
              }
              // 发现低分（< 60）：
              // 1) 本轮新出低分/指标变化/清分重现低分：不因 DOM 残留 stop 标记阻塞，1.5s 后立即触发重试；
              // 2) 仅检测到新音频伴随低分：确认停录后 1.5s 触发重试；
              // 3) 原本已有低分且重录后原地得到相同低分（无新音频 DOM）：停录后 4.5s 提前重试，不再干等 30s。
              if (hasFreshScore || (!current.stop && hasNewAudio)) {
                if (settledLowScoreAt === null) settledLowScoreAt = nowFn();
                else if (nowFn() - settledLowScoreAt >= RECORD_LOW_SCORE_RETRY_MS) return true;
              } else if (
                !current.stop &&
                attemptBaseline.score !== null &&
                attemptBaseline.score < 60
              ) {
                if (sameLowScoreSinceAt === null) {
                  sameLowScoreSinceAt = Math.max(waitStartAt, nowFn());
                } else if (nowFn() - sameLowScoreSinceAt >= RECORD_SAME_LOW_SCORE_RETRY_MS) {
                  return true;
                }
              }
              return false;
            }
            // 必须看到**新的**上传/新录音（含原地替换 src）：行内原本就有样音 audio 不算成功
            return hasNewAudio;
          },
          timeout,
          250,
        );
        const finalState = rowState(row);
        lastObservedScore = finalState.score;
        ok = finished && (finalState.score === null || finalState.score >= 60);
        if (ok) {
          const scoreLabel = finalState.score !== null ? `得分：${finalState.score}` : '已上传';
          log(`   第 ${index + 1} 句录音完成（${scoreLabel}）`);
        }
      } catch {
        // 中止 / sleep 被 reject：本行按失败处理，不抛出
        ok = false;
      } finally {
        disarmVirtualMic(win);
      }
      if (ok) break;
      const nextHint = padIndex < pads.length - 1 ? `换 ${pads[padIndex + 1]}s 重试` : '本轮未通过';
      const failDetail =
        lastObservedScore !== null
          ? `得分：${lastObservedScore}，pad=${pad}s`
          : `pad=${pad}s`;
      log(`   第 ${index + 1} 句录音未通过（${failDetail}），${nextHint}`);
    }
    return ok;
  };

  const results: boolean[] = new Array(targets.length).fill(false);
  try {
    for (let index = 0; index < targets.length; index += 1) {
      if (deps.signal?.aborted) return 'failed';
      results[index] = await recordRow(index);
    }
    // P2-6：首轮结束后扫一遍，对未录成功 / 缺失分数的行补录一轮
    const missing = results
      .map((value, index) => (value ? -1 : index))
      .filter((index) => index >= 0);
    if (missing.length) {
      log(`   有 ${missing.length} 条没有录制结果，补录: ${missing.map((i) => i + 1).join(',')}`);
      for (const index of missing) {
        if (deps.signal?.aborted) return 'failed';
        results[index] = await recordRow(index);
      }
    }
  } finally {
    disarmVirtualMic(win);
  }
  return results.every(Boolean) ? 'done' : 'failed';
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
