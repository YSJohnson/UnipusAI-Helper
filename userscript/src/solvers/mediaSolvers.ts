/**
 * 音视频学习处理器（`VideoHandler` / `AudioHandler` / 音频转写预处理）。
 *
 * 全部行为都通过注入的 `doc` / `win` / `now` / `sleepFn` 驱动，可在 JSDOM + 假时钟下
 * 精确验证「只有 ended 才算完成」「停滞 90s 中止」「30s 无进度失败」等契约。
 */

import type { LogLevel, OptionItem, Question } from '../types/models';
import { isReallyVisible, resolveDocument, safeClick, jsMouseClick, cleanText, elementText } from '../browser/domUtils';
import { V2QuestionParser } from './v2Parser';
import { md5Hex, sleep } from '../core/py';

export const STALL_ABORT_SECONDS = 90;
export const AUDIO_STALL_SECONDS = 30;
export const POPUP_PAUSE_CAP_SECONDS = 300;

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

export interface MediaSolverDeps {
  doc?: Document | null;
  logger?: SolverLogLike | null;
  win?: Window | null;
  log?: (message: string, level?: LogLevel) => void;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** 测试用：缩短视频/音频最大等待。 */
  maxWaitSeconds?: number;
  stallAbortSeconds?: number;
  audioStallSeconds?: number;
  /** 音频倍速（来自 `video_playback_rate`，上限 2x，避免平台判为异常）。 */
  playbackRate?: number;
}

export interface VideoTranscriptDeps {
  transcriber?:
    | {
        enabled?: boolean;
        transcribe(url: string, language?: string): Promise<string>;
      }
    | null;
  aiClient?: {
    addVideoTranscriptIfNew?(text: string): boolean;
    ask?(prompt: string): Promise<string | null>;
    enabled?: boolean;
  } | null;
  enableStt?: boolean;
  /** 视频播完后等待仍在进行的转写任务的最长时间（ms，默认 30000）。 */
  sttWaitTimeoutMs?: number;
  /** 官方答案接口：视频弹窗题优先用它作答。 */
  officialAnswer?: (popup: PopupQuestion) => string | null | Promise<string | null>;
}

export interface PopupAnswerDeps {
  logger?: SolverLogLike | null;
  aiClient?: { ask?(prompt: string): Promise<string | null>; enabled?: boolean } | null;
  transcript?: string;
  log?: (message: string, level?: LogLevel) => void;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** 测试用：处理一条弹窗题的最长等待。 */
  popupSubmitTimeoutMs?: number;
  /** 官方答案接口：命中时优先于 AI 与关键词匹配。 */
  officialAnswer?: (popup: PopupQuestion) => string | null | Promise<string | null>;
}

export interface PopupQuestion {
  element: Element;
  text: string;
  options: OptionItem[];
  key: string;
}

const VIDEO_POPUP_SELECTORS = [
  '.video-box .popupBox .questionReplyBox',
  '.popupBox .question-common-abs-choice',
  '.questionReplyBox .question-common-abs-choice',
  '.video-popup .question-common-abs-choice',
  '.popupBox',
];

const POPUP_OPTION_SELECTOR = '.option, .option-wrap .option, [class*="option"]';
const POPUP_SUBMIT_SELECTOR =
  '.submit-btn, .confirm-btn, .ok-btn, button[type="submit"], .popup-submit, .questionReplyBox .submit, button';

function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element) || element.textContent || '') : '';
}

function queryAll(
  root: ParentNode,
  selector: string,
  win?: Window | null,
): Element[] {
  try {
    return [...root.querySelectorAll(selector)].filter((element) =>
      isReallyVisible(element, win),
    );
  } catch {
    return [];
  }
}

function optionText(option: Element): string {
  const body = option.querySelector(
    '.content, .option-content, .text, .choice-text, .component-htmlview, p',
  );
  return textOf(body ?? option);
}

function optionLetter(option: Element, index: number): string {
  const label = option.querySelector('.caption, .index, .option-label, .choice-label');
  const raw = textOf(label).replace(/[.、)\]]/g, '').trim();
  if (/^[A-Za-z]$/.test(raw)) return raw.toUpperCase();
  return String.fromCharCode(65 + index);
}

function optionSelected(option: Element): boolean {
  const cls = `${option.getAttribute('class') ?? ''} ${option.firstElementChild?.getAttribute('class') ?? ''}`;
  return /\b(?:selected|checked|is-selected|is-checked)\b/i.test(cls) &&
    !/unselected|deselected|not_selected|unchecked/i.test(cls);
}

/**
 * `_detect_popup_question`：找到可见且选项 ≥ 2 的视频弹窗题。
 * 通过 `seen` 做 md5 去重，调用方复用同一个 Set 即可避免重复作答。
 */
export function detectPopupQuestion(
  doc?: Document | null,
  win?: Window | null,
  seen?: Set<string>,
): PopupQuestion | null {
  const target = resolveDocument(doc, win);
  if (!target) return null;
  for (const selector of VIDEO_POPUP_SELECTORS) {
    for (const element of queryAll(target, selector, win)) {
      const optionEls = queryAll(element, POPUP_OPTION_SELECTOR, win).filter(
        (option) =>
          option !== element &&
          (option.matches('.option') || option.closest('.option-wrap, .popupBox, .questionReplyBox')),
      );
      if (optionEls.length < 2) continue;
      const options = dedupeOptions(optionEls);
      if (options.length < 2) continue;
      const text = textOf(element).slice(0, 800);
      const key = md5Hex(text.slice(0, 200)).slice(0, 16);
      if (seen?.has(key)) continue;
      return { element, text, options, key };
    }
  }
  return null;
}

function dedupeOptions(elements: Element[]): OptionItem[] {
  const seen = new Set<Element>();
  const out: OptionItem[] = [];
  for (const element of elements) {
    if (seen.has(element)) continue;
    // 只保留最内层 option
    if (elements.some((other) => other !== element && element.contains(other))) continue;
    seen.add(element);
    out.push({
      letter: optionLetter(element, out.length),
      text: optionText(element),
      element,
      is_selected: optionSelected(element),
    });
  }
  return out;
}

function tokens(text: string): string[] {
  return [...String(text ?? '').toLowerCase().matchAll(/[a-z']{4,}/g)].map((match) => match[0]);
}

/** `_keyword_match`：转写词频 ×2 + 长词命中 + 题干预命中 ×3。 */
export function keywordMatchPopup(popup: PopupQuestion, transcript: string): string {
  if (!popup.options.length) return '';
  const lowerTranscript = String(transcript ?? '').toLowerCase();
  const transcriptTokens = tokens(transcript);
  const frequencies = new Map<string, number>();
  for (const token of transcriptTokens) {
    frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
  }
  const promptTokens = new Set(tokens(popup.text));

  let bestLetter = '';
  let bestScore = 0;
  for (const option of popup.options) {
    const optionTokens = tokens(option.text);
    let score = 0;
    for (const token of optionTokens) {
      score += (frequencies.get(token) ?? 0) * 2;
      if (token.length >= 7 && lowerTranscript.includes(token)) score += 1;
      if (promptTokens.has(token)) score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLetter = option.letter;
    }
  }
  return bestScore > 0 ? bestLetter : popup.options[0]?.letter ?? '';
}

function parsePopupLetters(answer: string, valid: readonly string[]): string[] {
  const text = String(answer ?? '').trim().toUpperCase();
  const found: string[] = [];
  for (const char of text.match(/[A-Z]/g) ?? []) {
    if (valid.includes(char) && !found.includes(char)) found.push(char);
  }
  if (found.length) return found;
  const exact = text.replace(/^[\d\s.、):：\]]+/, '');
  if (valid.includes(exact)) return [exact];
  return [];
}

/** 处理一条弹窗题：AI → 关键词 → 回退首项；点击提交并等待弹窗消失。 */
export async function answerPopupQuestion(
  popup: PopupQuestion,
  deps: PopupAnswerDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? ((ms: number) => sleep(ms, deps.signal));
  const valid = popup.options.map((option) => option.letter);
  let letter = '';

  const transcript = String(deps.transcript ?? '');
  // 0) 官方答案接口（本页有对应客观题答案时最优）
  if (deps.officialAnswer) {
    try {
      const official = await deps.officialAnswer(popup);
      const letters = parsePopupLetters(official ?? '', valid);
      if (letters.length) {
        letter = letters[0];
        log(`   弹窗题使用官方答案：${letter}`);
      }
    } catch (error) {
      log(`   弹窗题官方答案查询失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 1) AI：没有转写也要问（否定题靠题干语义，关键词匹配必错）
  const ai = deps.aiClient;
  if (!letter && ai && ai.enabled !== false && typeof ai.ask === 'function') {
    const prompt = [
      '【视频弹窗题】请根据视频内容与题干选择答案，只返回一个选项字母。',
      '注意题干中的 NOT / EXCEPT / INCORRECT / 不正确 等否定词：必须选择不符合的那一项。',
      `【题目】${popup.text}`,
      ...popup.options.map((option) => `${option.letter}. ${option.text}`),
      ...(transcript ? ['【视频转写】', transcript.slice(0, 12000)] : []),
    ].join('\n');
    try {
      const answer = await ai.ask(prompt);
      const letters = parsePopupLetters(answer ?? '', valid);
      if (letters.length) {
        letter = letters[0];
        log(`   弹窗题使用 AI 作答：${letter}`);
      } else {
        log('   弹窗题 AI 未返回有效选项字母');
      }
    } catch (error) {
      log(`   弹窗题 AI 作答失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 2) 关键词匹配仅作最后兜底
  if (!letter) {
    letter = keywordMatchPopup(popup, transcript);
    if (letter) log(`   弹窗题降级为关键词匹配：${letter}`);
  }
  if (!letter) letter = popup.options[0]?.letter ?? '';

  const target = popup.options.find((option) => option.letter === letter) ?? popup.options[0];
  if (!target?.element) return false;
  safeClick(target.element, target.element.ownerDocument.defaultView ?? null);
  const submit = queryAll(popup.element, POPUP_SUBMIT_SELECTOR)
    .filter((element) => /submit|confirm|ok|提交|确定|继续/i.test(textOf(element) || element.tagName))
    .at(-1);
  if (submit) {
    safeClick(submit, submit.ownerDocument.defaultView ?? null) ||
      jsMouseClick(submit, submit.ownerDocument.defaultView ?? null);
  }

  const timeout = Math.max(100, deps.popupSubmitTimeoutMs ?? 3000);
  const start = now();
  for (;;) {
    if (deps.signal?.aborted) return false;
    if (now() - start >= timeout) return true;
    const stillThere = detectPopupQuestion(popup.element.ownerDocument, null, new Set()) !== null;
    if (!stillThere) return true;
    // 至少等一次，给页面提交留出时间。
    if (now() === start) {
      try {
        await sleepFn(100);
      } catch {
        return false;
      }
      continue;
    }
    try {
      await sleepFn(100);
    } catch {
      return false;
    }
    break;
  }
  return true;
}

function videoElementOf(question: Question): HTMLVideoElement | null {
  const root = question.element;
  const video =
    (root?.querySelector?.('video') as HTMLVideoElement | null) ??
    (root?.ownerDocument?.querySelector('video') as HTMLVideoElement | null) ??
    null;
  return video;
}

function setMediaProps(
  media: HTMLMediaElement,
  options: { muted?: boolean; playbackRate?: number; currentTime?: number; loop?: boolean },
): void {
  try {
    if (options.loop !== undefined) media.loop = options.loop;
    if (options.muted !== undefined) media.muted = options.muted;
    if (options.playbackRate !== undefined) media.playbackRate = options.playbackRate;
    if (options.currentTime !== undefined) media.currentTime = options.currentTime;
  } catch {
    // 某些属性在只读实现里会抛错，忽略。
  }
}

async function playMedia(media: HTMLMediaElement): Promise<boolean> {
  try {
    const result = media.play();
    if (result && typeof (result as Promise<void>).then === 'function') {
      await (result as Promise<void>);
    }
    return true;
  } catch {
    return false;
  }
}

function mediaValue(media: HTMLMediaElement, name: string): number {
  const value = (media as unknown as Record<string, unknown>)[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function mediaEnded(media: HTMLMediaElement): boolean {
  return (media as unknown as { ended?: unknown }).ended === true;
}

/** P1-3：与 Python `_check_video_completed()` 对齐的完成标记。 */
const MEDIA_COMPLETED_SELECTOR =
  '.video-completed, .watched, .finished, [class*="completed"], [class*="finished"]';

function hasCompletedMark(root: Element | Document | null | undefined): boolean {
  if (!root) return false;
  try {
    return Boolean(root.querySelector?.(MEDIA_COMPLETED_SELECTOR));
  } catch {
    return false;
  }
}

/**
 * `VideoHandler.handle`：播放到 `ended === true`，期间处理弹窗、停滞自愈与转写。
 */
export async function solveVideoQuestion(
  question: Question,
  deps: MediaSolverDeps & VideoTranscriptDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? ((ms: number) => sleep(ms, deps.signal));
  const video = videoElementOf(question);
  if (!video) {
    // P1-3：已完成态可能把 `<video>` 换成占位图，先查完成标记再判失败。
    const root = (question.element as Element | null) ?? null;
    if (hasCompletedMark(root) || hasCompletedMark(root?.ownerDocument ?? null)) {
      log('   视频已标记为完成，跳过');
      return true;
    }
    log('   未找到 <video>，视频任务失败');
    return false;
  }

  const videoRoot =
    video.closest('[class*="video"], .question-common-abs-reply') ??
    video.parentElement ??
    null;
  const questionRoot = (question.element as Element | null) ?? null;
  if (
    mediaEnded(video) ||
    hasCompletedMark(videoRoot) ||
    hasCompletedMark(questionRoot)
  ) {
    log('   视频已标记为完成，跳过');
    return true;
  }

  const doc = video.ownerDocument;
  const win = deps.win ?? doc.defaultView ?? null;
  const rate = 2.0;
  setMediaProps(video, { muted: true, playbackRate: rate });
  // P2-4：首次 `play()` 被拒（自动播放策略 / `AbortError`）不上抛，
  // 降级为 warning 后进入下方停滞自愈循环（每 3s 重试，直到 `ended` 或 `stallAbortMs`）。
  if (await playMedia(video)) {
    log('   开始播放视频（静音 2x）');
  } else {
    log('   视频首次播放被拒绝，进入停滞自愈重试');
  }

  const videoSrc =
    String((video as unknown as { currentSrc?: unknown }).currentSrc ?? '') ||
    String(video.getAttribute('src') ?? '') ||
    String(video.querySelector('source[src]')?.getAttribute('src') ?? '');
  let videoTranscript = '';
  let transcribeSettled = true;
  let transcribePromise: Promise<void> | null = null;
  const enableStt =
    deps.enableStt !== false && Boolean(deps.transcriber) && deps.transcriber?.enabled !== false;
  if (enableStt && deps.transcriber && videoSrc) {
    transcribeSettled = false;
    transcribePromise = deps.transcriber
      .transcribe(videoSrc, 'en')
      .then((transcript) => {
        if (transcript.trim()) {
          videoTranscript = transcript;
          deps.aiClient?.addVideoTranscriptIfNew?.(transcript);
          log(`   视频转写完成（${transcript.length} 字符）`);
        }
      })
      .catch((error) => {
        log(`   视频转写失败：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        transcribeSettled = true;
      });
  }

  const stallAbortMs = Math.max(1000, (deps.stallAbortSeconds ?? STALL_ABORT_SECONDS) * 1000);
  const popupCapMs = POPUP_PAUSE_CAP_SECONDS * 1000;
  const fixedMaxWaitMs =
    typeof deps.maxWaitSeconds === 'number'
      ? Math.max(1000, deps.maxWaitSeconds * 1000)
      : null;
  let loggedDuration = 0;
  // 混合页会在 `<video>` 元数据加载前就开始播放：这里每轮按实时 duration 重算总上限，
  // 避免沿用初始 60s 兜底把仍在播放的长视频误判为超时（与 `_playMediaElement` 同口径）。
  const computeMaxWaitMs = (): number => {
    if (fixedMaxWaitMs !== null) return fixedMaxWaitMs;
    const duration = mediaValue(video, 'duration');
    const observedRate = mediaValue(video, 'playbackRate');
    const effectiveRate = Math.min(4, Math.max(0.25, observedRate || rate));
    if (Number.isFinite(duration) && duration > 0) {
      if (Math.abs(duration - loggedDuration) > 1) {
        loggedDuration = duration;
        log(
          `   视频时长 ${Math.round(duration)}s，按 ${effectiveRate}x 预计 ` +
            `${Math.round(duration / effectiveRate)}s 播完`,
        );
      }
      return Math.max(60000, (duration / effectiveRate) * 1000 + 90000);
    }
    // 元数据未就绪：卡死的情况会被 90s 停滞判定先收口，仍在推进则继续等待。
    return Math.max(60000, stallAbortMs + 60000);
  };

  const start = now();
  let popupTotal = 0;
  let popupActiveStart: number | null = null;
  let current = mediaValue(video, 'currentTime');
  let lastChange = now();
  let lastPopupAttempt = 0;
  const seenPopups = new Set<string>();

  for (;;) {
    if (deps.signal?.aborted) return false;
    if (mediaEnded(video)) {
      if (transcribePromise && !transcribeSettled) {
        const sttWaitMs = Math.max(0, deps.sttWaitTimeoutMs ?? 30000);
        if (sttWaitMs > 0) {
          log('   视频播放完成，等待视频转写结果…');
          await Promise.race([transcribePromise, sleepFn(sttWaitMs).catch(() => undefined)]);
        }
        if (!transcribeSettled) {
          log('   等待视频转写超时，跳过转写继续后续步骤');
        }
      }
      log('   视频播放完成');
      return true;
    }
    const tick = now();
    const nextCurrent = mediaValue(video, 'currentTime');
    if (Math.abs(nextCurrent - current) > 0.01) {
      current = nextCurrent;
      lastChange = tick;
    }

    const popup = detectPopupQuestion(doc, win, seenPopups);
    if (popup && tick - lastPopupAttempt >= 500) {
      lastPopupAttempt = tick;
      popupActiveStart = tick;
      seenPopups.add(popup.key);
      log(`   检测到视频弹窗题：${popup.text.slice(0, 60)}`);
      try {
        await answerPopupQuestion(popup, {
          aiClient: deps.aiClient,
          transcript: videoTranscript,
          log,
          now,
          sleepFn,
          signal: deps.signal,
          popupSubmitTimeoutMs: 1500,
          officialAnswer: deps.officialAnswer,
        });
      } finally {
        if (popupActiveStart !== null) popupTotal += now() - popupActiveStart;
        popupActiveStart = null;
      }
      setMediaProps(video, { muted: true, playbackRate: rate });
      await playMedia(video);
      lastChange = now();
    }

    if (popupActiveStart !== null && tick - popupActiveStart > popupCapMs) {
      log('   视频弹窗处理累计超过 300s，放弃当前任务');
      return false;
    }

    const stalledMs = tick - lastChange;
    if (stalledMs >= 3000) {
      if (!popup) {
        log('   视频停滞 3s，重新尝试播放');
        setMediaProps(video, { muted: true, playbackRate: rate });
        await playMedia(video);
      }
      if (stalledMs >= stallAbortMs) {
        log(`   视频连续 ${Math.round(stallAbortMs / 1000)}s 无进度，放弃当前任务`);
        return false;
      }
    }

    const effectiveElapsed = tick - start - popupTotal;
    if (effectiveElapsed >= computeMaxWaitMs()) {
      log('   等待视频播放完成超时');
      return false;
    }
    try {
      await sleepFn(500);
    } catch {
      return false;
    }
  }
}

function audioElementsOf(question: Question): HTMLAudioElement[] {
  const root = question.element;
  if (!root) return [];
  // `<audio>` 经常被 CSS 隐藏（真正的控件在别的容器里），不能按可见性过滤。
  return [...root.querySelectorAll('audio[src], audio')].filter(
    (element): element is HTMLAudioElement => element.tagName === 'AUDIO',
  );
}

function syncAudioPlayerSettings(audio: HTMLAudioElement, rate: number): void {
  const record = audio as unknown as Record<string, unknown>;
  const key = Object.keys(record).find(
    (name) => name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'),
  );
  if (!key) return;
  type AudioPlayer = {
    state?: { speed?: number; muted?: boolean };
    speed?: (rate: number) => void;
    mute?: (muted: boolean) => void;
  };
  type Fiber = { stateNode?: AudioPlayer; return?: Fiber };
  let fiber = record[key] as Fiber | undefined;
  for (let depth = 0; fiber && depth < 12; depth += 1, fiber = fiber.return) {
    const player = fiber.stateNode;
    if (
      typeof player?.state?.speed !== 'number' ||
      typeof player.state.muted !== 'boolean' ||
      typeof player.speed !== 'function' ||
      typeof player.mute !== 'function'
    ) continue;
    // 同步播放器公开接口的受控状态，避免 componentDidUpdate 覆盖原生属性。
    try {
      if (player.state.speed !== rate) player.speed(rate);
      if (player.state.muted !== true) player.mute(true);
    } catch {
      // 组件不可用时仍由原生音频属性和轮询维持播放。
    }
    return;
  }
}

/** `AudioHandler.handle`：逐条播放，`ended && currentTime > 0` 才算完成。 */
export async function solveAudioQuestion(
  question: Question,
  deps: MediaSolverDeps = {},
): Promise<boolean> {
  const log = loggerOf(deps.log, deps.logger);
  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? ((ms: number) => sleep(ms, deps.signal));
  const audios = audioElementsOf(question);
  if (!audios.length) {
    log('   未找到 <audio>，音频任务失败');
    return false;
  }
  const stallSeconds = Math.max(1, deps.audioStallSeconds ?? AUDIO_STALL_SECONDS);
  // `video_playback_rate` 同样适用于 <audio>；上限 2x，超过容易被平台判为异常。
  const rate = Math.min(2, Math.max(0.25, Number(deps.playbackRate ?? 2) || 2));
  const hrefAtStart = (() => {
    try {
      return String(audios[0].ownerDocument?.defaultView?.location?.href ?? '');
    } catch {
      return '';
    }
  })();
  let completed = 0;
  for (const audio of audios) {
    if (deps.signal?.aborted) return false;
    const duration = mediaValue(audio, 'duration');
    const existing = mediaValue(audio, 'currentTime');
    // 平台可能已经听了一部分：只要不是「没开始 / 已到末尾」，绝不归零重来。
    const resume = existing > 1 && (duration <= 0 || existing < duration - 2);
    syncAudioPlayerSettings(audio, rate);
    setMediaProps(audio, {
      loop: false,
      muted: true,
      playbackRate: rate,
      ...(resume ? {} : { currentTime: 0 }),
    });
    log(
      `   开始播放音频（静音 ${rate}x${duration > 0 ? `，时长 ${Math.round(duration)}s` : ''}` +
        `${resume ? `，从 ${Math.round(existing)}s 续播` : ''}）`,
    );
    if (!(await playMedia(audio))) {
      log('   音频播放失败');
      return false;
    }
    const start = now();
    let lastTime = mediaValue(audio, 'currentTime');
    let lastProgress = now();
    for (;;) {
      if (deps.signal?.aborted) return false;
      // 切页 / SPA 换节点：立刻优雅中止，不要傻等 30s 再报「无进度」。
      if (!(audio as unknown as { isConnected?: unknown }).isConnected) {
        log('   音频元素已随页面切换卸载，停止当前任务');
        return false;
      }
      const hrefNow = (() => {
        try {
          return String(audio.ownerDocument?.defaultView?.location?.href ?? '');
        } catch {
          return hrefAtStart;
        }
      })();
      if (hrefAtStart && hrefNow && hrefNow !== hrefAtStart) {
        log('   页面已切换，停止当前音频任务');
        return false;
      }
      if ((audio as unknown as { error?: unknown }).error) {
        log('   音频播放出错');
        return false;
      }
      // 设置变化时同时恢复组件状态和原生属性。
      if (audio.muted !== true || Math.abs(mediaValue(audio, 'playbackRate') - rate) > 0.01) {
        syncAudioPlayerSettings(audio, rate);
        setMediaProps(audio, { muted: true, playbackRate: rate });
      }
      const tick = now();
      const current = mediaValue(audio, 'currentTime');
      if (mediaEnded(audio) && current > 0) {
        completed += 1;
        break;
      }
      if (Math.abs(current - lastTime) > 0.01) {
        lastTime = current;
        lastProgress = tick;
      }
      if (tick - lastProgress >= stallSeconds * 1000) {
        log(`   音频 ${Math.round(stallSeconds)}s 无进度，任务失败`);
        return false;
      }
      if (deps.maxWaitSeconds && tick - start >= deps.maxWaitSeconds * 1000) {
        log('   音频播放超时，任务失败');
        return false;
      }
      try {
        await sleepFn(250);
      } catch {
        return false;
      }
    }
  }
  return completed === audios.length && completed > 0;
}

// --------------------------------------------------------------------------- //
// 音频转写预处理
// --------------------------------------------------------------------------- //

export interface AudioTranscriptState {
  processedTabs: Set<string>;
  processedContext: unknown;
}

export interface PreprocessAudioOptions {
  doc?: Document | null;
  win?: Window | null;
  audioRoot?: Element;
  aiClient?: { addAudioTranscriptIfNew(text: string): boolean; materialMessages?: unknown[] } | null;
  transcriber?: {
    enabled?: boolean;
    transcribe(url: string, language?: string): Promise<string>;
  } | null;
  state?: AudioTranscriptState;
  skipTranscription?: boolean;
  /** 官方答案已覆盖本页：转写整段跳过（不下载、不调用 ASR）。 */
  officialAnswerCovered?: boolean;
  stopRequested?: () => boolean;
  onTranscript?: (kind: 'audio') => void;
  log?: (message: string, level?: LogLevel) => void;
  logger?: SolverLogLike | null;
  signal?: AbortSignal;
  parser?: V2QuestionParser;
}

function extractAudioUrls(root: Element | Document): string[] {
  const urls: string[] = [];
  for (const element of root.querySelectorAll('audio, audio source')) {
    const src = String(element.getAttribute('src') ?? '').trim();
    if (!src || /\/question_num\/question\.mp3(?:[?#]|$)/i.test(src)) continue;
    const key = src.split('#')[0];
    if (key && !urls.includes(key)) urls.push(key);
  }
  return urls;
}

const RECORD_BUTTON_SELECTOR = [
  '.record-icon.button-record',
  '.button-record',
  '.oral-record-btn',
  '.record-btn',
  '.record-button',
  '[class*="record"][class*="btn"]',
  '[class*="sentencesToRead--record-circle-player"]',
].join(', ');

function hasRecords(root: Element | Document, win?: Window | null): boolean {
  return queryAll(root, RECORD_BUTTON_SELECTOR, win).length > 0;
}

function hasAudioOnPage(root: Element | Document, win?: Window | null): boolean {
  if (
    queryAll(root, 'audio[src], audio', win).some(
      (audio) => audio.getAttribute('src') || audio.querySelector('source[src]'),
    )
  ) {
    return true;
  }
  // 自定义音频播放器（如 audio--audio-player / audio-material--audio-material）会把原生 <audio> 隐藏（0x0 宽高）
  if (
    audioElementsWithSrc(root).some(
      (element) =>
        !element.closest('.paragraphPlayerContainer, .record-button-wrap, [class*="sentencesToRead--"]'),
    )
  ) {
    return true;
  }
  if (
    root.querySelector(
      '.audio-material-wrapper, .question-audio, [class*="audio-material--"], [class*="audio--audio-player"]',
    )
  ) {
    return audioElementsWithSrc(root).length > 0;
  }
  const direction = textOf(
    root.querySelector('.layout-direction-container, .abs-direction, [class*="pclayout--direction"]'),
  );
  if (/\b(?:listen|audio|hear|talk|conversation)\b/i.test(direction)) {
    return audioElementsWithSrc(root).length > 0;
  }
  return false;
}

function audioElementsWithSrc(root: Element | Document): Element[] {
  return [...root.querySelectorAll('audio, audio source')].filter((element) =>
    String(element.getAttribute('src') ?? '').trim(),
  );
}

/**
 * `_preprocess_audio_if_needed`：9 步短路。
 *
 * 返回 false 表示「转写失败 / 无有效音频」，调用方必须中止本页答题；
 * 返回 true 表示无需转写或已成功注入，可继续。
 */
export async function preprocessAudioTranscriptIfNeeded(
  options: PreprocessAudioOptions = {},
): Promise<boolean> {
  const log = loggerOf(options.log, options.logger);
  const doc = resolveDocument(options.doc, options.win);
  const stop = options.stopRequested;
  if (stop?.()) return false;
  if (!doc) {
    log('   无法定位当前文档，跳过音频转写');
    return false;
  }
  const parser = options.parser ?? new V2QuestionParser({ win: options.win, log });
  const audioRoot = options.audioRoot ?? doc;

  // 1. 视频优先
  if (audioRoot.querySelector('video')) return true;
  // 2. 官方答案已覆盖 / 无需作答
  if (options.officialAnswerCovered) {
    log('官方答案已覆盖本页，跳过音频转写', 'debug');
    return true;
  }
  if (options.skipTranscription) {
    log('该页不需要作答，跳过音频转写', 'debug');
    return true;
  }
  // 3. 录音 / 纯音频页
  if (hasRecords(audioRoot, options.win) || (!options.audioRoot && parser.isAudioOnlyPage(doc))) return true;
  // 4. 无音频
  if (!hasAudioOnPage(audioRoot, options.win)) return true;
  // 5. 提取 URL
  const urls = extractAudioUrls(audioRoot);
  if (!urls.length) {
    if (options.audioRoot) return true;
    log('   未找到有效音频URL，停止当前任务');
    return false;
  }
  // 6. 去重 / 上下文失效
  const state = options.state ?? { processedTabs: new Set<string>(), processedContext: null };
  const contextIdentity =
    options.aiClient && 'materialMessages' in options.aiClient
      ? options.aiClient.materialMessages
      : undefined;
  if (contextIdentity !== undefined && state.processedContext !== contextIdentity) {
    state.processedTabs.clear();
    state.processedContext = contextIdentity;
  }
  const pending = urls.filter((url) => !state.processedTabs.has(url.split('#')[0]));
  if (!pending.length) return true;

  const transcriber = options.transcriber;
  if (!transcriber || transcriber.enabled === false) {
    log('未启用音频转写，跳过听力转写', 'warning');
    return true;
  }

  for (let index = 0; index < pending.length; index += 1) {
    if (stop?.() || options.signal?.aborted) return false;
    const url = pending[index];
    log(`正在转写听力音频（${index + 1}/${pending.length}）…`, 'info');
    let transcript = '';
    try {
      transcript = await transcriber.transcribe(url, 'en');
    } catch (error) {
      log(`音频转写异常：${error instanceof Error ? error.message : String(error)}`, 'error');
      return false;
    }
    if (stop?.() || options.signal?.aborted) return false;
    if (!String(transcript ?? '').trim()) {
      // 失败即阻断，且不写入去重集合，允许下一次重试。
      log('音频转写为空', 'warning');
      return false;
    }
    options.aiClient?.addAudioTranscriptIfNew(transcript);
    state.processedTabs.add(url.split('#')[0]);
    log(`音频转写已写入上下文（${transcript.length} 字）`, 'debug');
  }

  if (options.onTranscript) {
    try {
      options.onTranscript('audio');
    } catch (error) {
      log(`   预取答案启动失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return true;
}
