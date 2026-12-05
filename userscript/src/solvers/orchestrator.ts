/**
 * 统一作答编排器（`TaskOrchestrator`）。
 *
 * 负责把 parser / executor / 官方答案 / AI / 准确率控分 / 音视频 / 口语串成
 * `solveV2Task`、`solveV3InDocument`、`solvePublishQuizInDocument` 三条流水线。
 *
 * 安全不变量：
 * - `parser.incomplete === true` → 立即 error，绝不答题/提交；
 * - 未确认提交成功（`waitForSubmitComplete === false`）→ error；
 * - 单元测试预扫描失败 → false，且零 AI 调用、零执行；
 * - 提交前必须校验 `答题卡共计 N 题 N/N`。
 */

import type { AnswerItem, Question, TaskOutcome, UserConfig } from '../types/models';
import {
  ANSWER_API_ITEM_KINDS,
  answerApiAlign,
  answerApiConvert,
  childAnswers,
  isObjectiveAnswers,
  isPairedTrueFalseAnswers,
  OfficialAnswerProvider,
} from '../api/answerApi';
import { OpenAICompatibleClient, PromptBuilder, VocabularyStore } from '../api/aiClient';
import { AudioTranscriber, SpeechSynthesizer } from '../api/speechApi';
import { effectiveScoreThreshold, parseTargetAccuracy, AccuracyController } from '../core/accuracyControl';
import {
  extractAnswerByNumber,
  extractSingleAnswer,
  isExpressionBankQuestion,
  parseBankedAnswer,
  parseNumberedMap,
} from '../core/answerParser';
import { DEFAULT_CONFIG, isAiConfigured } from '../core/config';
import { gmRequestPromise } from '../core/gm';
import { Logger } from '../core/logger';
import { sleep } from '../core/py';
import { shouldSkipPublishGroupFast, shouldSkipRecordQuestion } from '../core/recordSkip';
import {
  findNextPageButton,
  findVisibleSubmitButton,
  generateQuestionsSignature,
  PublishTaskScope,
  resetSubmitMonitor,
  waitForSubmitComplete,
} from '../browser/navigator';
import {
  cleanText,
  isReallyVisible,
  isLayoutAvailable,
  readPageScore,
  readSubmittedAverageScore,
  resolveDocument,
  safeClick,
} from '../browser/domUtils';
import { dismissKnownPopups } from '../browser/bootstrap';
import { findPublishIframe } from '../browser/playerDetect';
import { isValidOpenId, openIdFromToken, readLiveToken } from '../api/token';
import { questionAnswerCount, questionTypeName } from '../types/models';
import {
  extractDirectionsFromPage,
  extractReadingPassages,
  extractVocabPairsFromPage,
  V2QuestionParser,
} from './v2Parser';
import { V2AnswerExecutor } from './v2Executor';
import {
  GROUP_KINDS,
  PublishQuestionParser,
  topLevelQuestionNodes,
  type PublishGroupKind,
  type PublishGroupRef,
  type PublishQuestion,
} from './v3Parser';
import { preparePublishAnswers, PublishAnswerExecutor, type SubmitStatus } from './v3Executor';
import {
  preprocessAudioTranscriptIfNeeded as defaultPreprocessAudio,
  solveAudioQuestion as defaultSolveAudio,
  solveVideoQuestion as defaultSolveVideo,
} from './mediaSolvers';
import {
  solveRecordQuestion as defaultSolveRecord,
  type SpeakingDeps,
  type SpeakingOutcome,
} from './speakingSolvers';

export interface AnswerProviderLike {
  enabled?: boolean;
  active: boolean;
  abandoned?: boolean;
  reason?: string;
  instance?: string;
  node?: string;
  itemCount?: number;
  openId?: string;
  prepare?(url?: string, driver?: unknown, candidates?: readonly string[]): Promise<boolean>;
  answersFor(
    groupIndex: number | null | undefined,
    childCount: number,
    lookahead?: number,
  ): [number, string[][]] | null;
  peekAligned(childCount: number, lookahead?: number): [number, string[][]] | null;
  consume?(index: number): void;
  markFallback?(): void;
  abandon?(reason?: string): void;
  reset?(): void;
  setOpenId?(openId?: string | null): void;
  fetchGroupAnswers?(
    externalNodeId: string,
    urlCandidates?: readonly string[],
  ): Promise<{ node: string; items: AnswerItem[]; fromCache?: boolean } | null>;
}

export interface AiClientLike {
  enabled: boolean;
  ask(prompt: string, options?: Record<string, unknown>): Promise<string | null>;
  addPassageIfNew?(text: string): boolean;
  addAudioTranscriptIfNew?(text: string): boolean;
  addVideoTranscriptIfNew?(text: string): boolean;
  forceReset?(id: string): void;
  materialMessages?: unknown[];
  /** 已缓存材料份数（材料/音频转写），用于 `【注意】本章节共有 N 份材料`。 */
  accumulatedPassages?: { size: number };
}

export interface TranscriberLike {
  enabled?: boolean;
  transcribe(url: string, language?: string): Promise<string>;
}

export interface SynthesizerLike {
  synthesize(text: string, options?: { voice?: string; model?: string }): Promise<ArrayBuffer | null>;
}

export interface MediaSolversLike {
  solveVideoQuestion?: typeof defaultSolveVideo;
  solveAudioQuestion?: typeof defaultSolveAudio;
  solveRecordQuestion?: typeof defaultSolveRecord;
  preprocessAudioTranscriptIfNeeded?: typeof defaultPreprocessAudio;
}

export interface TaskOrchestratorOptions {
  config?: Partial<UserConfig> | UserConfig;
  logger?: Logger;
  log?: (message: string, level?: 'info' | 'warning' | 'error' | 'success' | 'debug') => void;
  aiClient?: AiClientLike | null;
  vocabStore?: VocabularyStore | null;
  transcriber?: TranscriberLike | null;
  synthesizer?: SynthesizerLike | null;
  answerProvider?: AnswerProviderLike | null;
  accuracy?: AccuracyController | null;
  v2Parser?: V2QuestionParser;
  v2Executor?: V2AnswerExecutor;
  v3Parser?: PublishQuestionParser;
  v3Executor?: PublishAnswerExecutor;
  media?: MediaSolversLike;
  promptBuilder?: PromptBuilder;
  doc?: Document | null;
  win?: Window | null;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** 可选文本拉取器（用于拉取视频内置 `.vtt` 字幕；测试可注入）。 */
  fetchText?: (url: string) => Promise<string>;
  /** 低分重做时平台给出的答案解析；非空时追加到 AI prompt 并禁用预取。 */
  retryHint?: string;
}

export interface SolveV2Options {
  doc?: Document | null;
  win?: Window | null;
  url?: string;
  /** 官方答案接口候选地址（外壳 / iframe src / referrer 等）。 */
  urlCandidates?: readonly string[];
  /** 父端（或顶层 window）解析出的 openId。 */
  openId?: string;
  signal?: AbortSignal;
  autoSubmit?: boolean;
  skipTranscription?: boolean;
  onTranscript?: (kind: 'audio') => void;
  maxPages?: number;
  submitTimeoutMs?: number;
  /** 首屏容器未渲染时的最长等待（真实浏览器默认 6000ms，测试可传 0）。 */
  readyTimeoutMs?: number;
  /** 外部传入的初始翻页签名（防死循环）。 */
  pageSignature?: string;
  /** 翻页后等待内容变化的上限 / 轮询间隔（真实浏览器默认 30000ms / 500ms）。 */
  pageChangeTimeoutMs?: number;
  pageChangePollMs?: number;
  /** 低分重做时平台给出的答案解析。 */
  retryHint?: string;
}

export interface SolveV2Result {
  outcome: TaskOutcome;
  score?: number | null;
  reason?: string;
  question_types?: string[];
  pages?: number;
  answered?: number;
}

export interface SolveV3Options {
  doc?: Document | null;
  win?: Window | null;
  scope?: PublishTaskScope | null;
  scopeAnchor?: string;
  publishQuiz?: boolean;
  autoSubmit?: boolean;
  signal?: AbortSignal;
  maxGroups?: number;
  /** 官方答案接口候选地址（外壳 / iframe src / referrer 等）。 */
  urlCandidates?: readonly string[];
  /** 父端（或顶层 window）解析出的 openId。 */
  openId?: string;
  /** 测试可注入的任务媒体播放器。 */
  playMedia?: () => Promise<void>;
  /** 已命中官方答案 / 用户显式指定时不转写题组内音视频。 */
  skipTranscription?: boolean;
  /** LINK_MATCH 节点渲染等待（真实浏览器 12000ms / 300ms）。 */
  linkNodeTimeoutMs?: number;
  linkNodePollMs?: number;
  /** 任务音视频播放等待上限 / 轮询间隔（默认 duration + 60s / 500ms）。 */
  mediaTimeoutMs?: number;
  mediaPollMs?: number;
  /** 空题组懒渲染等待上限（真实浏览器默认 3000ms，JSDOM 默认 0）。 */
  groupRenderTimeoutMs?: number;
  /** 跨域单元测试 iframe 桥接 / 父文档确认按钮点击。 */
  onCrossOriginQuizFrame?: (frameWin: Window) => Promise<boolean>;
  confirmInParent?: () => Promise<boolean>;
  /** 低分重做时平台给出的答案解析。 */
  retryHint?: string;
}

export interface SolveV3Result {
  outcome: TaskOutcome;
  groups?: number;
  reason?: string;
  rejected?: boolean;
  /**
   * 仅按当前任务范围内题组自带的「得分：N 分」汇总出的任务得分。
   * 字段存在（即使为 `null`）表示已按题组读分，调用方不得再回落到整页正则读分，
   * 否则会读到同一课本页上其它小节（例如之前低分）的分数。
   */
  score?: number | null;
}

export interface SolveQuizOptions {
  doc?: Document | null;
  win?: Window | null;
  scope?: PublishTaskScope | null;
  quizDocument?: Document | null;
  signal?: AbortSignal;
  maxGroups?: number;
  quizTimeoutMs?: number;
  /** acknowledge 按钮 / 测试 iframe / 题组渲染三阶段等待（默认 15s / 15s / 20s）。 */
  ackTimeoutMs?: number;
  iframeTimeoutMs?: number;
  groupsTimeoutMs?: number;
  /** 提交后寻找确认按钮的上限（默认 10000ms）。 */
  confirmTimeoutMs?: number;
  /** 三阶段轮询间隔（默认 100ms）。 */
  quizPollMs?: number;
  linkNodeTimeoutMs?: number;
  linkNodePollMs?: number;
  /** 跨域 iframe：通过 FrameBridgeHost 调子 iframe 的 `solvePublishQuiz`。 */
  onCrossOriginQuizFrame?: (frameWin: Window) => Promise<boolean>;
  /** 确认弹窗渲染在外壳文档时的点击回调（跨域场景）。 */
  confirmInParent?: () => Promise<boolean>;
  /** 当前文档已经是测试 iframe 内容（跨域桥接子页面直跑，不寻找 quiz-paper-link）。 */
  publishQuiz?: boolean;
  retryHint?: string;
}

const ALLOWED_QUIZ_KINDS: ReadonlySet<PublishGroupKind> = new Set([
  'choice',
  'true_false',
  'fill',
  'dropdown',
  'text',
  'sorting',
  'link_match',
]);

const SKIP_ANSWER_API_TYPES: ReadonlySet<string> = new Set([
  'VIDEO',
  'AUDIO',
  'VOCABULARY_FLASHCARD',
  'SELF_CHECK',
  'DISCUSSION_BOARD',
]);

const RECORD_TYPES: ReadonlySet<string> = new Set(['RECORD', 'ORAL_ALOUD']);

function attrOf(element: Element | null | undefined, name: string): string {
  return String(element?.getAttribute(name) ?? '').trim();
}

/**
 * 读取 v3 单个题组自带的得分（标题旁 `answer-container-new_scoreWrap` →
 * 「得分：」+ `scoreTotal` +「分」）。未提交 / 不计分题组返回 `null`。
 */
export function readGroupScore(element: Element | null | undefined): number | null {
  if (!element) return null;
  const parse = (text: string): number | null => {
    const hit = /(\d{1,3}(?:\.\d+)?)/.exec(String(text ?? ''));
    if (!hit) return null;
    const value = Number.parseFloat(hit[1]);
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  };
  const total = element.querySelector('[class*="scoreTotal"]');
  if (total) {
    const value = parse(String(total.textContent ?? ''));
    if (value !== null) return value;
  }
  const wrap = element.querySelector('[class*="scoreWrap"]');
  const source = String((wrap ?? element).textContent ?? '');
  const match = /得分\s*[：:]?\s*(\d{1,3}(?:\.\d+)?)/.exec(source);
  return match ? parse(match[1]) : null;
}

/** 判断是否处于真实浏览器（排除 JSDOM / happy-dom 单测环境），避免刚挂载 iframe 首帧未回流时把渲染等待预算清零。 */
function isRealBrowserEnv(win: Window | null | undefined): boolean {
  if (isLayoutAvailable(win)) return true;
  try {
    const ua = String(win?.navigator?.userAgent ?? '');
    if (ua && !/jsdom|happy-dom/i.test(ua)) return true;
  } catch {
    // ignore
  }
  return false;
}

/** 规范化按钮文字：去掉 antd 在两个汉字间插入的空格（「确 定」→「确定」）。 */
function compactText(element: Element | null | undefined): string {
  return String(element?.textContent ?? '').replace(/\s+/g, '');
}

/** 词典 / Word bank 行内生词朗读音频（如 `data-media-inline="true"`）不是任务或题组听力材料。 */
function isInlineWordAudio(element: Element | null | undefined): boolean {
  if (!element) return false;
  const wrapper =
    element.closest('[data-lexical-node-type="insert-audio"]') ?? element;
  return attrOf(wrapper, 'data-media-inline').toLowerCase() === 'true';
}

/** 从 `data-subtitle-array` 中提取官方字幕地址（优先 WebVTT / SRT）。 */
function extractSubtitleUrl(wrapper: Element): string {
  const raw =
    attrOf(wrapper, 'data-subtitle-array') ||
    attrOf(wrapper.querySelector('[data-subtitle-array]'), 'data-subtitle-array');
  if (!raw) return '';
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return '';
    const items = list.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && typeof (item as Record<string, unknown>).fileUrl === 'string',
    );
    if (!items.length) return '';
    const preferred =
      items.find((item) => {
        const suffix = String(item.suffix ?? '').toLowerCase();
        const type = String(item.fileType ?? '').toLowerCase();
        const url = String(item.fileUrl ?? '').toLowerCase();
        return suffix === 'vtt' || type.includes('vtt') || /\.vtt(?:$|[?#])/i.test(url);
      }) ??
      items.find((item) => {
        const suffix = String(item.suffix ?? '').toLowerCase();
        const url = String(item.fileUrl ?? '').toLowerCase();
        return suffix === 'srt' || /\.srt(?:$|[?#])/i.test(url);
      }) ??
      items[0];
    return String(preferred.fileUrl ?? '').trim();
  } catch {
    return '';
  }
}

/** 清洗 WebVTT / SRT 字幕为纯英文文稿（去除时间轴、序号与标签）。 */
export function parseSubtitleText(raw: string): string {
  const lines = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const out: string[] = [];
  let inNote = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      inNote = false;
      continue;
    }
    if (inNote) continue;
    if (/^WEBVTT\b/i.test(trimmed)) continue;
    if (/^(?:NOTE|STYLE|REGION)\b/i.test(trimmed)) {
      inNote = true;
      continue;
    }
    if (/^(?:Kind|Language)\s*:/i.test(trimmed)) continue;
    if (/^\d+$/.test(trimmed)) continue;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;
    if (out[out.length - 1] === cleaned) continue;
    out.push(cleaned);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function normalizeConfig(config: Partial<UserConfig> | UserConfig | undefined): UserConfig {
  return { ...DEFAULT_CONFIG, ...(config ?? {}) } as UserConfig;
}

function asElement(value: unknown): Element | null {
  return value && typeof value === 'object' && (value as Node).nodeType === 1
    ? (value as Element)
    : null;
}

/** 日志用：去掉 query（可能含 token），保留 origin/path 与截断后的 hash。 */
function maskUrlForLog(url: string): string {
  const text = String(url ?? '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    const hash = parsed.hash ? parsed.hash.slice(0, 96) : '';
    return `${parsed.origin}${parsed.pathname}${parsed.search ? '?…' : ''}${hash}`;
  } catch {
    return text.replace(/[?#].*$/, '').slice(0, 120);
  }
}

interface V2PageTurnSnapshot {
  progressWidth: string;
  directions: string;
  typeList: string;
  firstEl: Element | null;
  firstInput: Element | null;
  hasPrevBtn: boolean;
  hasSubmitBtn: boolean;
  stemKey: string;
}

export class TaskOrchestrator {
  readonly config: UserConfig;
  readonly logger: Logger;
  readonly aiClient: AiClientLike | null;
  readonly vocabStore: VocabularyStore;
  readonly transcriber: TranscriberLike | null;
  readonly synthesizer: SynthesizerLike | null;
  readonly answerProvider: AnswerProviderLike | null;
  readonly accuracy: AccuracyController;
  readonly v2Parser: V2QuestionParser;
  readonly v2Executor: V2AnswerExecutor;
  readonly v3Parser: PublishQuestionParser;
  readonly v3Executor: PublishAnswerExecutor;
  readonly promptBuilder: PromptBuilder;
  readonly media: Required<MediaSolversLike>;
  readonly sleepFn: (ms: number) => Promise<void>;
  readonly now: () => number;

  private readonly _doc: Document | null;
  private readonly _win: Window | null;
  private readonly _signal?: AbortSignal;
  private readonly _retryHint: string;
  private readonly _logHook?: (
    message: string,
    level?: 'info' | 'warning' | 'error' | 'success' | 'debug',
  ) => void;
  private readonly _solvesMedia: Required<MediaSolversLike>;
  private readonly _fetchText?: (url: string) => Promise<string>;
  private readonly _customV3Parser: boolean;
  private readonly _customV3Executor: boolean;
  private _providerPrepared = false;
  /** P2-9：同一 SPA 标签页切换任务节点时，材料上下文必须按页面隔离。 */
  private _aiContextKey = '';
  private _processedGroups = new Set<string>();
  private _processedVideos = new Set<string>();
  private _playedMediaElements = new Set<Element>();
  private _transcribedMediaUrls = new Set<string>();
  private _quizFrameHandled = false;
  lastQuizOutcome: 'done' | 'skipped_no_ai' | 'failed' | null = null;

  constructor(options: TaskOrchestratorOptions = {}) {
    this.config = normalizeConfig(options.config);
    this._doc = options.doc ?? null;
    this._win = options.win ?? null;
    this._signal = options.signal;
    this._retryHint = String(options.retryHint ?? '').trim();
    this._logHook = options.log;
    this._fetchText = options.fetchText;
    this.logger = options.logger ?? new Logger({ config: this.config });
    this.aiClient =
      options.aiClient !== undefined
        ? options.aiClient
        : isAiConfigured(this.config)
          ? (new OpenAICompatibleClient({
              config: this.config,
              log: (message: string) => this._log(message),
            }) as unknown as AiClientLike)
          : null;
    this.vocabStore = options.vocabStore ?? new VocabularyStore();
    if (!options.vocabStore) this.vocabStore.loadFromStorage();
    this.transcriber =
      options.transcriber !== undefined
        ? options.transcriber
        : new AudioTranscriber(this.config, { log: (message) => this._log(message) });
    this.synthesizer =
      options.synthesizer !== undefined
        ? options.synthesizer
        : new SpeechSynthesizer(this.config, { log: (message) => this._log(message) });
    this.answerProvider =
      options.answerProvider !== undefined
        ? options.answerProvider
        : new OfficialAnswerProvider(this.config, {
            log: (message) => this._log(message),
            document: this._doc,
            win: this._win,
            openId: openIdFromToken(readLiveToken(this._win as (Window & typeof globalThis) | null)) ?? '',
          });
    this.accuracy =
      options.accuracy ??
      AccuracyController.fromConfigValue(this.config.target_accuracy);
    this.sleepFn = options.sleepFn ?? ((ms: number) => (ms > 0 ? sleep(ms, options.signal) : Promise.resolve()));
    this.now = options.now ?? (() => Date.now());
    this.promptBuilder = options.promptBuilder ?? new PromptBuilder(this.vocabStore);
    this.v2Parser = options.v2Parser ?? new V2QuestionParser({ win: this._win, log: this._log });    this.v2Executor =
      options.v2Executor ??
      new V2AnswerExecutor({
        win: this._win,
        log: this._log,
        sleepFn: this.sleepFn,
        now: this.now,
        signal: this._signal,
      });
    this._customV3Parser = Boolean(options.v3Parser);
    this._customV3Executor = Boolean(options.v3Executor);
    this.v3Parser =
      options.v3Parser ??
      new PublishQuestionParser({
        win: this._win,
        log: this._log,
        sleepFn: this.sleepFn,
        now: this.now,
      });
    this.v3Executor =
      options.v3Executor ??
      new PublishAnswerExecutor({
        win: this._win,
        log: this._log,
        sleepFn: this.sleepFn,
        now: this.now,
        signal: this._signal,
        config: this.config,
        synthesizer: this.synthesizer,
      });
    this.media = {
      solveVideoQuestion: options.media?.solveVideoQuestion ?? defaultSolveVideo,
      solveAudioQuestion: options.media?.solveAudioQuestion ?? defaultSolveAudio,
      solveRecordQuestion: options.media?.solveRecordQuestion ?? defaultSolveRecord,
      preprocessAudioTranscriptIfNeeded:
        options.media?.preprocessAudioTranscriptIfNeeded ?? defaultPreprocessAudio,
    };
    this._solvesMedia = this.media;
  }

  get document(): Document | null {
    return resolveDocument(this._doc, this._win);
  }

  private _log = (message: string, level?: 'info' | 'warning' | 'error' | 'success' | 'debug'): void => {
    try {
      this._logHook?.(message, level);
    } catch {
      // ignore
    }
    try {
      if (level) this.logger.log(message, level);
      else this.logger.info(message);
    } catch {
      // ignore
    }
  };

  private _stop(signal?: AbortSignal): boolean {
    return Boolean((signal ?? this._signal)?.aborted);
  }

  private _sleepWith(signal?: AbortSignal): (ms: number) => Promise<void> {
    if (!(signal ?? this._signal)) return this.sleepFn;
    return async (ms: number) => {
      if ((signal ?? this._signal)?.aborted) throw new Error('已停止');
      await this.sleepFn(ms);
    };
  }

  /**
   * `_wait_for_content_change`：翻页后轮询 `parseAll + generateQuestionsSignature`，
   * 直到签名变化且不为 `empty`（Python 默认 30s / 0.5s）。
   */
  async waitForContentChange(
    doc: Document,
    prevSignature: string,
    timeoutMs = 30000,
    pollMs = 500,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const timeout = Math.max(0, timeoutMs);
    const interval = Math.max(1, Math.trunc(pollMs));
    const maxAttempts = Math.max(1, Math.ceil(timeout / interval) + 1);
    const start = this.now();
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this._stop(signal)) return false;
      const signature = generateQuestionsSignature(this.v2Parser.parseAll(doc), doc);
      if (signature !== prevSignature && signature !== 'empty') return true;
      if (this.now() - start >= timeout) return false;
      try {
        await this.sleepFn(interval);
      } catch {
        return false;
      }
    }
    return false;
  }

  private _retryHintFor(options: { retryHint?: string }): string {
    return String(options.retryHint ?? this._retryHint ?? '').trim();
  }

  /** 低分重做：把平台解析追加到 prompt，且不再复用预取材料。 */
  private _withRetryHint(prompt: string, hint: string): string {
    const clean = String(hint ?? '').trim();
    if (!clean) return prompt;
    return `${prompt}\n\n【平台答案解析】\n${clean.slice(0, 2000)}`;
  }

  /** `_score_is_abnormal`：按题型选择录音阈值或目标正确率派生阈值。 */
  isScoreAbnormal(score: number | null | undefined, questionTypes: readonly string[] = []): boolean {
    if (score === null || score === undefined || !Number.isFinite(Number(score))) return false;
    const [low, high] = parseTargetAccuracy(this.config.target_accuracy);
    const isRecordOrSubjective = questionTypes.some(
      (type) => type === 'RECORD' || type === 'ORAL_ALOUD' || type === 'MY_VOICE_TEXT',
    );
    const threshold = effectiveScoreThreshold(
      Number(this.config.score_threshold),
      [low, high],
      {
        isRecordOrSubjective,
        recordScoreThreshold: Number(this.config.record_score_threshold),
      },
    );
    return Number(score) < threshold;
  }

  // ----------------------------------------------------------------------- //
  // v2
  // ----------------------------------------------------------------------- //

  async solveV2Task(options: SolveV2Options = {}): Promise<SolveV2Result> {
    const doc = resolveDocument(options.doc ?? this._doc, options.win ?? this._win);
    if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
    const win = options.win ?? this._win ?? doc.defaultView;
    resetSubmitMonitor(win);
    const signal = options.signal ?? this._signal;
    const retryHint = this._retryHintFor(options);
    const pageChangeTimeoutMs = Math.max(0, options.pageChangeTimeoutMs ?? 30000);
    const pageChangePollMs = Math.max(1, Math.trunc(options.pageChangePollMs ?? 500));
    const maxPages = Math.max(1, Math.min(50, options.maxPages ?? 50));
    this._processedVideos.clear();
    const questionTypes: string[] = [];
    let pages = 0;
    let answered = 0;
    let lastSignature = String(options.pageSignature ?? '');
    let finalScore: number | null = null;
    let sawSkippedRecord = false;
    const readyTimeoutMs = Math.max(
      0,
      options.readyTimeoutMs ?? (isLayoutAvailable(doc.defaultView) ? 6000 : 0),
    );
    // #9.1 跨题材料上下文隔离：同一 SPA 标签页切换到别的任务节点（hash / elementId 变化）时，
    // 必须清掉上一节点累积的阅读材料 / 转写，否则 AI prompt 会被无关单元文章污染。
    const contextKey = this._documentHref(doc);
    if (contextKey && contextKey !== this._aiContextKey) {
      this._aiContextKey = contextKey;
      this.aiClient?.forceReset?.(contextKey);
    }

    for (let page = 0; page < maxPages; page += 1) {
      if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
      let questions = this.v2Parser.parseAll(doc);
      if (this.v2Parser.incomplete) {
        this._log('页面存在未解析的交互容器，安全中止且不提交', 'error');
        return { outcome: 'error', reason: '解析不完整' };
      }

      // #8：已提交并停留在「答案解析 / 查看答题小结」视图 → 不答题、不重做。
      if (this.v2Parser.isSubmittedAnalysisView?.(doc)) {
        this._log('该页已提交（当前处于解析视图），跳过');
        return { outcome: 'already_done', pages, question_types: questionTypes };
      }

      // #7：附件上传题明确不在适配范围内：不调 AI、不填文本、不点提交。
      // 用结构判定而不是题型名：`.question-multi-file-upload` 常常被解析成
      // MY_VOICE_TEXT（textarea 在附件区里），按题型名排除会漏掉真正的上传题。
      const uploadTask = questions.find((question) =>
        this.v2Parser.isAttachmentUploadQuestion?.(question),
      );
      if (uploadTask) {
        this._log('检测到附件上传题，不在适配范围内，跳过处理', 'warning');
        return {
          outcome: 'skipped_unsupported',
          reason: '附件上传题不在适配范围内',
          pages,
          question_types: questionTypes,
        };
      }

      // 首屏没有任何题目时，先区分「纯展示页」与「容器尚未渲染」
      if (!questions.length && page === 0) {
        let probe = this.v2Parser.pageNeedsAnswer(doc);
        let incomplete = this.v2Parser.incomplete;
        if (!probe.needsAnswer && probe.nonAnswerContainers === 0 && readyTimeoutMs > 0) {
          const start = this.now();
          while (this.now() - start < readyTimeoutMs && !this._stop(signal)) {
            await this.sleepFn(250);
            questions = this.v2Parser.parseAll(doc);
            incomplete = this.v2Parser.incomplete;
            probe = this.v2Parser.pageNeedsAnswer(doc);
            if (questions.length || probe.needsAnswer || probe.nonAnswerContainers > 0) break;
          }
        }
        if (!questions.length) {
          if (!incomplete && probe.nonAnswerContainers > 0 && !probe.needsAnswer) {
            this._log('该页无需作答（未检测到作答控件），跳过并继续');
            return { outcome: 'skipped_no_answer', pages, question_types: questionTypes };
          }
          this._log('未确认有可处理内容，保留任务为未完成', 'error');
          return {
            outcome: 'error',
            reason: '未确认有可处理内容，保留任务为未完成',
            pages,
            question_types: questionTypes,
          };
        }
        if (incomplete) {
          this._log('页面存在未解析的交互容器，安全中止且不提交', 'error');
          return { outcome: 'error', reason: '解析不完整' };
        }
      }

      const signature = generateQuestionsSignature(questions, doc);
      if (lastSignature && signature === lastSignature) {
        this._log('翻页后题目未变化，停止并保留未完成', 'warning');
        return { outcome: 'error', reason: '翻页未生效' };
      }
      lastSignature = signature;
      pages += 1;
      questionTypes.push(...questions.map((question) => questionTypeName(question)));
      this._populateVocabulary(doc);

      if (!questions.length) {
        break;
      }

      const answerable = questions.filter(
        (question) => !['VIDEO', 'AUDIO'].includes(questionTypeName(question)),
      );
      const recordQuestions = answerable.filter((question) =>
        RECORD_TYPES.has(questionTypeName(question)),
      );
      const textQuestions = answerable.filter(
        (question) => !RECORD_TYPES.has(questionTypeName(question)),
      );

      // 纯媒体页：播放完即完成（如有翻页按钮则继续翻页做后续题目）。
      if (!answerable.length) {
        let mediaDone = true;
        for (const question of questions) {
          if (questionTypeName(question) === 'VIDEO') {
            const outcome = await this._solvesMedia.solveVideoQuestion(question, this._mediaDeps());
            if (!outcome) {
              mediaDone = false;
            } else {
              const videoEl =
                question.element?.querySelector?.('video') ?? doc.querySelector('video');
              const rawSrc =
                String(videoEl?.getAttribute('src') ?? '') ||
                String((videoEl as unknown as { currentSrc?: unknown })?.currentSrc ?? '');
              const normalized = rawSrc.split('#')[0];
              if (normalized) this._processedVideos.add(normalized);
            }
          } else {
            const outcome = await this._solvesMedia.solveAudioQuestion(question, this._mediaDeps());
            if (!outcome) mediaDone = false;
          }
        }
        if (!mediaDone) return { outcome: 'error', reason: '音视频播放失败' };
        const next = page === maxPages - 1 ? null : findNextPageButton(doc);
        if (!next) {
          // 视频弹窗页 / 纯媒体页播完后平台仍需点「提 交」才计分：
          // 这里必须先提交，否则会出现「播放完成 → 0 题完成 → 0 分」。
          const autoSubmitMedia = options.autoSubmit ?? this.config.auto_submit !== false;
          if (autoSubmitMedia) {
            const submitted = await this._submitPageIfPresent(
              doc,
              win,
              signal,
              options.submitTimeoutMs,
            );
            if (submitted === false) {
              this._log('提交未被确认，保留任务为未完成', 'error');
              return {
                outcome: 'error',
                reason: '提交未被确认',
                pages,
                question_types: questionTypes,
              };
            }
            if (submitted === true) finalScore = readSubmittedAverageScore(doc) ?? readPageScore(doc);
          }
          break;
        }
        const preClickSignature = generateQuestionsSignature(this.v2Parser.parseAll(doc), doc);
        safeClick(next, win);
        const changed = await this.waitForContentChange(
          doc,
          preClickSignature,
          pageChangeTimeoutMs,
          pageChangePollMs,
          signal,
        );
        if (!changed) {
          this._log('存在下一页按钮但内容未变化，停止翻页', 'warning');
          return { outcome: 'error', reason: '翻页未生效', pages, question_types: questionTypes };
        }
        continue;
      }

      // P1-5：混合页（视频 + 题目）先播放视频并处理弹窗，再进入文字题作答。
      const hybridVideo = doc.querySelector('video');
      if (hybridVideo && answerable.length > 0) {
        const rawKey =
          String(hybridVideo.getAttribute('src') ?? '') ||
          String((hybridVideo as unknown as { currentSrc?: unknown }).currentSrc ?? '') ||
          'inline-video';
        const key = rawKey.split('#')[0] || 'inline-video';
        if (!this._processedVideos.has(key)) {
          this._processedVideos.add(key);
          this._log('检测到混合页视频，先播放视频并处理弹窗，再作答文字题');
          const played = await this._solvesMedia.solveVideoQuestion(
            {
              number: 0,
              text: '',
              q_type: 'VIDEO',
              element: hybridVideo.parentElement ?? doc.body,
            } as Question,
            this._mediaDeps(),
          );
          if (!played) {
            return {
              outcome: 'error',
              reason: '视频播放失败',
              pages,
              question_types: questionTypes,
            };
          }
        }
      }

      // 讨论区/口语题需要 AI 的场景提前阻断。
      const discussion = answerable.find(
        (question) => questionTypeName(question) === 'DISCUSSION_BOARD',
      );
      if (discussion && !this._aiEnabled()) {
        this._log('讨论区发帖需要 AI 作答，但未配置 AI 接口，跳过该任务', 'warning');
        return { outcome: 'skipped_no_ai', pages, question_types: questionTypes };
      }

      let answers: string[] = [];
      let exactOfficialMode = false;
      const textQuestionsToAnswer = textQuestions;
      const needsAiQuestions = textQuestionsToAnswer.filter((question) =>
        this._questionNeedsAi(question),
      );

      const providerNeeded = textQuestionsToAnswer.some(
        (question) =>
          !['SELF_CHECK', 'CHECKLIST', 'VOCABULARY_FLASHCARD', 'EVALUATION'].includes(
            questionTypeName(question),
          ),
      );
      const official = providerNeeded
        ? await this._prepareProvider(doc, options.url, options.urlCandidates, options.openId)
        : null;
      const coverage = official ? this._officialCoverage(textQuestionsToAnswer) : null;
      if (official && coverage) {
        const aligned = answerApiAlign(official, textQuestionsToAnswer, null);
        if (aligned) {
          const [index, converted] = aligned;
          answers = converted;
          exactOfficialMode = true;
          official.consume?.(index);
          this._log(`官方答案命中本页（${converted.length} 题），跳过转写与 AI`);
        } else {
          official.markFallback?.();
          official.abandon?.('本页题目无可用官方答案（主观题或结构不匹配）');
          this._log('官方答案与本页结构不匹配，回落 AI', 'warning');
        }
      } else if (official && coverage === false) {
        official.abandon?.('本页含接口未覆盖的题型');
        this._log('官方答案接口未覆盖本页题型，本任务后续改用 AI', 'warning');
      }

      const buildAiAnswers = async (): Promise<string[] | null> => {
        const preprocessed = await this._solvesMedia.preprocessAudioTranscriptIfNeeded({
          doc,
          win,
          aiClient: this.aiClient as never,
          transcriber: this.transcriber as never,
          skipTranscription:
            options.skipTranscription ??
            (questions.every((question) => RECORD_TYPES.has(questionTypeName(question))) ||
              questions.some((question) => questionTypeName(question) === 'VIDEO')),
          stopRequested: () => this._stop(signal),
          // 低分重做时禁用预取（onTranscript 会启动预取答案）。
          onTranscript: retryHint ? undefined : options.onTranscript,
          log: this._log,
          signal,
          parser: this.v2Parser,
        });
        if (!preprocessed) return null;
        if (!retryHint) this._addPageContext(doc);
        const aiAnswers = await this._askV2Questions(needsAiQuestions, doc, options, signal);
        if (!aiAnswers) return null;
        const byQuestion = new Map<Question, string>();
        needsAiQuestions.forEach((question, index) => byQuestion.set(question, aiAnswers[index] ?? ''));
        let result = textQuestionsToAnswer.map((question) => byQuestion.get(question) ?? '');
        if (this.accuracy.enabled && result.length) {
          const applied = this.accuracy.applyToItems(
            textQuestionsToAnswer.map((question, index) => [question, result[index]] as const),
            { enforceSubmitFloor: false },
          );
          result = applied[0];
        }
        return result;
      };

      if (!answers.length && !needsAiQuestions.length) {
        answers = textQuestionsToAnswer.map(() => '');
      } else if (!answers.length) {
        if (!this._aiEnabled() && needsAiQuestions.length) {
          this._log('未配置 AI 接口，跳过该任务', 'warning');
          return { outcome: 'skipped_no_ai', pages, question_types: questionTypes };
        }
        const aiAnswers = await buildAiAnswers();
        if (!aiAnswers) {
          this._log('音频转写或 AI 作答失败，安全中止且不答题', 'error');
          return { outcome: 'error', reason: 'AI 未返回答案' };
        }
        answers = aiAnswers;
      } else if (this.accuracy.enabled) {
        const applied = this.accuracy.applyToItems(
          textQuestionsToAnswer.map((question, index) => [question, answers[index]] as const),
          { enforceSubmitFloor: false },
        );
        answers = applied[0];
      }

      const fillTextQuestions = async (): Promise<number | null> => {
        for (let index = 0; index < textQuestionsToAnswer.length; index += 1) {
          if (this._stop(signal)) return null;
          const question = textQuestionsToAnswer[index];
          const ok = await this.v2Executor.execute(question, answers[index] ?? '', {
            exactOfficialMode,
            signal,
          });
          if (!ok) {
            this._log(`题目 ${question.number} 作答失败`, 'warning');
            return index;
          }
        }
        return textQuestionsToAnswer.length;
      };

      // 执行客观/文本题（官方路径 exactOfficialMode=true）。
      let filled = await fillTextQuestions();
      if (filled === null) return { outcome: 'error', reason: '已停止' };
      if (filled < textQuestionsToAnswer.length && exactOfficialMode) {
        // Python：官方答案仅写入 x/y 题时整页改回 AI 流程
        this._log(
          `官方答案写入未完全成功（${filled}/${textQuestionsToAnswer.length}），回落 AI 流程`,
          'warning',
        );
        official?.markFallback?.();
        answers = [];
        exactOfficialMode = false;
        if (!this._aiEnabled()) {
          this._log('官方答案未能完成本页且未配置 AI 接口，跳过该任务', 'warning');
          return { outcome: 'skipped_no_ai', pages, question_types: questionTypes };
        }
        const aiAnswers = await buildAiAnswers();
        if (!aiAnswers) {
          this._log('音频转写或 AI 作答失败，安全中止且不答题', 'error');
          return { outcome: 'error', reason: 'AI 未返回答案' };
        }
        answers = aiAnswers;
        filled = await fillTextQuestions();
        if (filled === null) return { outcome: 'error', reason: '已停止' };
      }
      if (filled < textQuestionsToAnswer.length) {
        const question = textQuestionsToAnswer[filled];
        this._log(`题目 ${question.number} 作答失败，保留未完成`, 'error');
        return { outcome: 'error', reason: `题目 ${question.number} 作答失败` };
      }
      answered += textQuestionsToAnswer.length;

      // 录音/口语题：未被 skip_record_mode 跳过但执行失败 → 保留未完成
      for (const question of recordQuestions) {
        const outcome = await this._solveSpeaking(question, signal);
        if (outcome === 'skipped_no_ai') {
          return { outcome: 'skipped_no_ai', pages, question_types: questionTypes };
        }
        if (outcome === 'skipped_record') {
          sawSkippedRecord = true;
          continue;
        }
        if (outcome !== 'done') {
          // #9.4：用户中止时是 cancelled（不是失败），且不再弹「设备/上传」类错误。
          if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
          this._log('录音题未完成，停止当前页', 'error');
          return {
            outcome: 'error',
            reason: '录音题未完成',
            pages,
            question_types: questionTypes,
          };
        }
        answered += 1;
      }

      const autoSubmit = options.autoSubmit ?? this.config.auto_submit !== false;
      const needsSubmit = textQuestionsToAnswer.some(
        (question) =>
          ![
            'SELF_CHECK',
            'CHECKLIST',
            'VOCABULARY_FLASHCARD',
            'DISCUSSION_BOARD',
          ].includes(questionTypeName(question)),
      );
      const selfSubmittingOnly = this._isSelfSubmittingRecordPage(
        textQuestionsToAnswer,
        recordQuestions,
      );
      const needsRecordSubmit = recordQuestions.length > 0 && !sawSkippedRecord &&
        !selfSubmittingOnly && Boolean(findVisibleSubmitButton(doc));
      const selfSubmittingPage =
        textQuestionsToAnswer.length > 0 &&
        textQuestionsToAnswer.every((question) =>
          ['SELF_CHECK', 'CHECKLIST', 'VOCABULARY_FLASHCARD', 'DISCUSSION_BOARD'].includes(
            questionTypeName(question),
          ),
        );

      // P0-3 / P0-4：先找「下一题」，翻页成功就 continue；只有末页才提交。
      // 对齐 Python `12678-12706`，绝不在第 1 页就点提交。
      if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
      const next = selfSubmittingPage ? null : findNextPageButton(doc);
      if (next) {
        const preClickSignature = generateQuestionsSignature(this.v2Parser.parseAll(doc), doc);
        safeClick(next, win);
        const changed = await this.waitForContentChange(
          doc,
          preClickSignature,
          pageChangeTimeoutMs,
          pageChangePollMs,
          signal,
        );
        if (!changed) {
          this._log('存在下一页按钮但内容未变化，停止翻页', 'warning');
          return {
            outcome: 'error',
            reason: '翻页未生效',
            pages,
            question_types: questionTypes,
            answered,
          };
        }
        continue;
      }

      if (autoSubmit && (needsSubmit || needsRecordSubmit)) {
        const button = findVisibleSubmitButton(doc);
        if (button) {
          safeClick(button, win);
          const completed = await waitForSubmitComplete({
            doc,
            win,
            signal,
            timeoutMs: options.submitTimeoutMs ?? 18000,
            logger: (message: string) => this._log(message),
            submitFn: () => {
              const target = findVisibleSubmitButton(doc);
              if (!target) return false;
              return safeClick(target, win);
            },
            sleepFn: this._sleepWith(signal),
            nowFn: this.now,
            pollMs: 50,
          });
          if (!completed) {
            this._log('提交未被确认，保留任务为未完成', 'error');
            return {
              outcome: 'error',
              reason: '提交未被确认',
              pages,
              question_types: questionTypes,
              answered,
            };
          }
          finalScore = readSubmittedAverageScore(doc) ?? readPageScore(doc);
        } else {
          this._log('未找到提交按钮，保留任务为未完成', 'error');
          return { outcome: 'error', reason: '未找到提交按钮', pages, question_types: questionTypes };
        }
      } else if (selfSubmittingOnly) {
        this._log('本页录音已逐条上传/评分，无需点击提交');
      }

      // 闪卡 / 自评等自提交页没有翻页语义；提交完（或手动模式）即结束本任务。
      break;
    }

    if (answered === 0 && sawSkippedRecord) {
      return { outcome: 'skipped_record', reason: '录音题已跳过', pages, question_types: questionTypes };
    }
    this._log(
      `v2 任务完成：${answered === 0 && questionTypes.every((type) => ['VIDEO', 'AUDIO'].includes(type)) ? '媒体内容已完成' : `${answered} 题`}${finalScore !== null ? `，得分 ${finalScore}` : ''}`,
      'success',
    );
    return {
      outcome: 'done',
      score: finalScore,
      pages,
      question_types: questionTypes,
      answered,
    };
  }

  /**
   * 纯媒体页 / 视频弹窗题播完后，若页面存在可见提交按钮则点击并等待提交确认。
   *
   * 返回 `null` 表示页面没有提交按钮（无需提交），`false` 表示提交未被确认。
   */
  private async _submitPageIfPresent(
    doc: Document,
    win: Window | null,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<boolean | null> {
    const button = findVisibleSubmitButton(doc);
    if (!button) return null;
    this._log('播放完成，点击提交');
    safeClick(button, win);
    const completed = await waitForSubmitComplete({
      doc,
      win,
      signal,
      timeoutMs: timeoutMs ?? 18000,
      logger: (message: string) => this._log(message),
      submitFn: () => {
        const target = findVisibleSubmitButton(doc);
        if (!target) return false;
        return safeClick(target, win);
      },
      sleepFn: this._sleepWith(signal),
      nowFn: this.now,
      pollMs: 50,
    });
    return completed;
  }
  private _mediaDeps(): SpeakingDeps & Record<string, unknown> {
    return {
      doc: this.document,
      win: this._win,
      config: this.config,
      aiClient: this.aiClient as never,
      synthesizer: this.synthesizer as never,
      log: this._log,
      now: this.now,
      sleepFn: this.sleepFn,
      signal: this._signal,
      transcriber: this.transcriber as never,
      parser: this.v2Parser,
      // #6：`video_playback_rate` 同时作用于 <audio>（上限 2x 由 mediaSolvers 兜底）。
      playbackRate: Number(this.config.video_playback_rate ?? 2),
      // #2：视频弹窗题优先用官方答案（只 peek，不推进游标），失败再走 AI。
      officialAnswer: (popup: { options: { letter?: string }[] }): string | null => {
        const provider = this.answerProvider;
        if (!provider?.active) return null;
        try {
          const aligned = provider.peekAligned(1);
          if (!aligned) return null;
          const raw = String(aligned[1]?.[0]?.[0] ?? '').toUpperCase();
          const valid = popup.options.map((option) => String(option.letter ?? '').toUpperCase());
          const hit = (raw.match(/[A-Z]/g) ?? []).find((letter) => valid.includes(letter));
          return hit ?? null;
        } catch {
          return null;
        }
      },
    } as SpeakingDeps & Record<string, unknown>;
  }

  private async _solveSpeaking(
    question: Question,
    signal?: AbortSignal,
    extra?: { officialScripts?: readonly string[]; pageMaterial?: string },
  ): Promise<SpeakingOutcome> {
    if (shouldSkipRecordQuestion(question, this.config.skip_record_mode)) {
      this._log('命中 skip_record_mode，跳过录音题', 'warning');
      return 'skipped_record';
    }
    const outcome = await this._solvesMedia.solveRecordQuestion(question, {
      ...this._mediaDeps(),
      ...(extra?.officialScripts?.length ? { officialScripts: extra.officialScripts } : {}),
      ...(extra?.pageMaterial ? { pageMaterial: extra.pageMaterial } : {}),
      signal,
    });
    if (outcome !== 'done') {
      // #9.4：用户主动「停止处理」是 cancelled，不是 failed。
      const aborted = Boolean(signal?.aborted) || this._stop(signal);
      if (aborted) {
        this._log('用户已停止，录音题中止（cancelled）', 'warning');
      } else {
        this._log(`录音题未完成（${outcome}）`, outcome === 'skipped_record' ? 'warning' : 'error');
      }
    }
    return outcome;
  }

  private _questionNeedsAi(question: Question): boolean {
    const name = questionTypeName(question);
    if (
      name === 'SELF_CHECK' ||
      name === 'CHECKLIST' ||
      name === 'VOCABULARY_FLASHCARD' ||
      name === 'EVALUATION'
    ) {
      return false;
    }
    if (RECORD_TYPES.has(name)) return false;
    return true;
  }

  /** 纯自提交录音页：vocab / role_play / ORAL_ALOUD，逐条上传评分，无需点「提交」。 */
  private _isSelfSubmittingRecordPage(
    textQuestions: readonly Question[],
    recordQuestions: readonly Question[],
  ): boolean {
    if (textQuestions.length || !recordQuestions.length) return false;
    return recordQuestions.every((question) => {
      const name = questionTypeName(question);
      if (!RECORD_TYPES.has(name)) return false;
      if (name === 'ORAL_ALOUD') return true;
      return (question.record_items ?? []).some(
        (item) => item.vocab === true || item.role_play === true,
      );
    });
  }

  private _populateVocabulary(doc: Document): void {
    let added = 0;
    for (const [english, chinese] of extractVocabPairsFromPage(doc)) {
      if (this.vocabStore.add(english, chinese)) added += 1;
    }
    if (added) this.vocabStore.saveToStorage();
  }

  private _addPageContext(doc: Document): void {
    const passage = extractReadingPassages(doc);
    if (passage) this.aiClient?.addPassageIfNew?.(passage);
  }

  private _aiEnabled(): boolean {
    if (this.aiClient) return this.aiClient.enabled !== false;
    return isAiConfigured(this.config);
  }

  private async _prepareProvider(
    doc: Document,
    url?: string,
    extraCandidates?: readonly string[],
    openId?: string,
  ): Promise<AnswerProviderLike | null> {
    const provider = this.answerProvider;
    if (!provider || provider.enabled === false) return null;
    if (this._providerPrepared) return provider.active ? provider : null;
    this._providerPrepared = true;
    const current = String(url ?? '') || this._documentHref(doc);
    const candidates = this._answerCandidates(doc, current, extraCandidates);
    this._applyProviderOpenId(provider, openId);
    if (typeof provider.prepare !== 'function') {
      return provider.active ? provider : null;
    }
    try {
      const ok = await provider.prepare(current, null, candidates);
      if (ok) {
        this._log(
          `官方答案接口已就绪：${provider.instance ?? ''}/${provider.node ?? ''}` +
            `（${provider.itemCount ?? 0} 个大题）`,
          'success',
        );
      } else {
        const reason = String(provider.reason ?? '').trim() || '未知原因';
        if (reason.includes('按题组 ID 匹配')) {
          this._log(`官方答案接口：${reason}`, 'info');
        } else {
          this._log(`官方答案接口未命中：${reason}`, 'warning');
        }
        if (this.config.debug_mode) {
          this._log(
            `官方答案候选地址（已脱敏）：${candidates.map(maskUrlForLog).join(' | ') || '(空)'}`,
            'debug',
          );
        }
      }
    } catch (error) {
      this._log(`官方答案接口异常：${error instanceof Error ? error.message : String(error)}`, 'warning');
      return null;
    }
    return provider.active ? provider : null;
  }

  private _documentHref(doc: Document): string {
    try {
      return String(doc.defaultView?.location?.href ?? '');
    } catch {
      return '';
    }
  }

  /**
   * 官方答案候选地址（去重保序）：请求 URL → 外部候选 → 当前文档 → 内容 iframe src → referrer。
   */
  private _answerCandidates(
    doc: Document,
    current: string,
    extraCandidates?: readonly string[],
  ): string[] {
    const out: string[] = [];
    const push = (value: unknown): void => {
      const text = typeof value === 'string' ? value.trim() : '';
      if (text && !out.includes(text)) out.push(text);
    };
    push(current);
    for (const candidate of extraCandidates ?? []) push(candidate);
    push(this._documentHref(doc));
    try {
      push(findPublishIframe(doc)?.getAttribute('src') ?? '');
    } catch {
      // ignore
    }
    try {
      push(doc.referrer);
    } catch {
      // ignore
    }
    return out;
  }

  /** 把父端下发的 openId（否则当前 window 的 live token）传给 provider。 */
  private _applyProviderOpenId(provider: AnswerProviderLike, openId?: string): string {
    let resolved = isValidOpenId(openId) ? String(openId).trim() : '';
    if (!resolved) {
      try {
        resolved =
          openIdFromToken(readLiveToken(this._win as (Window & typeof globalThis) | null)) ??
          '';
      } catch {
        resolved = '';
      }
    }
    if (!resolved) return '';
    if (typeof provider.setOpenId === 'function') {
      provider.setOpenId(resolved);
    } else if (!isValidOpenId(provider.openId)) {
      provider.openId = resolved;
    }
    return resolved;
  }

  private _officialCoverage(questions: readonly Question[]): boolean {
    if (!questions.length) return false;
    for (const question of questions) {
      const name = questionTypeName(question);
      if (SKIP_ANSWER_API_TYPES.has(name)) return false;
      if (RECORD_TYPES.has(name)) return false;
      if (!ANSWER_API_ITEM_KINDS.has(name === 'PARAGRAPH_MATCH' ? 'matching' : name.toLowerCase())) {
        // 官方答案支持集合按大写枚举；使用 answerApiAlign 内部集合做最终校验。
        if (
          ![
            'SINGLE_CHOICE',
            'MULTIPLE_CHOICE',
            'LISTENING_CHOICE',
            'VIDEO_CHOICE',
            'VOCABULARY_TEST',
            'TRUE_FALSE',
            'SORTING',
            'LINK_MATCH',
            'MATCHING',
            'PARAGRAPH_MATCH',
            'FILL_IN',
            'BANKED_CLOZE',
            'LISTENING_FILL_IN',
            'DROPDOWN_SELECT',
            'TEXT',
          ].includes(name)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private _questionAnswerCount(question: Question): number {
    return Math.max(1, questionAnswerCount(question) || 1);
  }

  /** C-29：本任务已积累的材料/音频转写份数（低分重做时禁用预取材料）。 */
  private _materialCount(retryHint = ''): number {
    if (retryHint) return 0;
    const passages = this.aiClient?.accumulatedPassages?.size;
    if (typeof passages === 'number' && Number.isFinite(passages)) return passages;
    return this.aiClient?.materialMessages?.length ?? 0;
  }

  private _parseQuestionAnswer(question: Question, answer: string): string {
    const name = questionTypeName(question);
    if (['SINGLE_CHOICE', 'MULTIPLE_CHOICE', 'TRUE_FALSE', 'SORTING'].includes(name)) {
      return (
        extractAnswerByNumber(answer, question.number) ||
        extractSingleAnswer(answer, question.number) ||
        String(answer ?? '').trim()
      );
    }
    // A-P0-2：多空 MATCHING / PARAGRAPH_MATCH / LINK_MATCH 必须保留完整答案（`1.C 2.A 3.H`），
    // 一旦走 `extractAnswerByNumber` 就会被截成第一空。
    if (['MATCHING', 'PARAGRAPH_MATCH', 'LINK_MATCH'].includes(name)) {
      if (this._questionAnswerCount(question) <= 1) {
        return (
          extractAnswerByNumber(answer, question.number) ||
          extractSingleAnswer(answer, question.number) ||
          String(answer ?? '').trim()
        );
      }
      return String(answer ?? '').trim();
    }
    if (name === 'TEXT' || name === 'MY_VOICE_TEXT') {
      const numbered = extractAnswerByNumber(answer, question.number);
      if (numbered) return numbered;
      const single = extractSingleAnswer(answer, question.number);
      return single || String(answer ?? '').trim();
    }
    const count = this._questionAnswerCount(question);
    if (count <= 1) {
      return (
        extractSingleAnswer(answer, question.number) ||
        extractAnswerByNumber(answer, question.number) ||
        String(answer ?? '').trim()
      );
    }
    if (
      ['FILL_IN', 'BANKED_CLOZE', 'LISTENING_FILL_IN', 'DROPDOWN_SELECT'].includes(name)
    ) {
      const direct = parseBankedAnswer(answer, count).map((value) => String(value ?? '').trim());
      if (direct.length === count && direct.every(Boolean)) return String(answer ?? '').trim();
    }
    return extractAnswerByNumber(answer, question.number) || String(answer ?? '').trim();
  }

  private async _askV2Questions(
    questions: readonly Question[],
    doc: Document,
    options: SolveV2Options,
    signal?: AbortSignal,
  ): Promise<string[] | null> {
    if (!this._aiEnabled()) return null;
    const directions = extractDirectionsFromPage(doc);
    const retryHint = this._retryHintFor(options);
    const answers: string[] = questions.map(() => '');
    // P1-7：任意 1 道填空题空位 > 8 且非表达库题就分批作答。
    const chunked = questions.filter((question) => {
      const name = questionTypeName(question);
      return (
        (name === 'FILL_IN' || name === 'BANKED_CLOZE' || name === 'LISTENING_FILL_IN') &&
        this._questionAnswerCount(question) > 8 &&
        !isExpressionBankQuestion(question)
      );
    });
    const batch = questions.filter((question) => !chunked.includes(question));
    if (batch.length) {
      if (this._stop(signal)) return null;
      const prompt = this._withRetryHint(
        this.promptBuilder.build(batch, directions, {
          // C-29：低分重做时禁用预取材料，避免旧答案污染重做；否则显示「共有 N 份材料」。
          materialCount: this._materialCount(retryHint),
        }),
        retryHint,
      );
      const answer = await this.aiClient?.ask(prompt, {
        stopRequested: () => this._stop(signal),
      });
      if (!answer) return null;
      this._assignBatchAnswers(batch, answer, answers, questions);
    }
    for (const question of chunked) {
      if (this._stop(signal)) return null;
      const index = questions.indexOf(question);
      answers[index] = (await this._chunkedFillAnswer(question, directions, retryHint)) ?? '';
    }

    const failures = questions
      .map((question, index) => ({ question, index }))
      .filter(({ index }) => !String(answers[index] ?? '').trim());
    if (failures.length && this._aiEnabled()) {
      const repaired = await this._repairQuestions(
        failures.map(({ question }) => question),
        answers,
        failures.map(({ index }) => index),
        directions,
        retryHint,
      );
      for (const [index, answer] of repaired) {
        if (answer) answers[index] = answer;
      }
    }
    return answers;
  }

  private _assignBatchAnswers(
    batch: readonly Question[],
    answer: string,
    answers: string[],
    allQuestions: readonly Question[],
  ): void {
    const fillLike = batch.filter((question) =>
      ['FILL_IN', 'BANKED_CLOZE', 'LISTENING_FILL_IN', 'DROPDOWN_SELECT'].includes(
        questionTypeName(question),
      ),
    );
    if (fillLike.length > 1) {
      const counts = fillLike.map((question) => this._questionAnswerCount(question));
      const total = counts.reduce((sum, count) => sum + count, 0);
      const map = parseNumberedMap(answer);
      const global: string[] = [];
      for (let index = 1; index <= total; index += 1) {
        global.push(String(map.get(index) ?? '').trim());
      }
      if (global.every(Boolean)) {
        let offset = 0;
        for (const question of fillLike) {
          const count = this._questionAnswerCount(question);
          const local = global.slice(offset, offset + count);
          offset += count;
          answers[allQuestions.indexOf(question)] = local
            .map((value, index) => `${index + 1}.${value}`)
            .join(' ');
        }
        for (const question of batch) {
          if (fillLike.includes(question)) continue;
          answers[allQuestions.indexOf(question)] = this._parseQuestionAnswer(question, answer);
        }
        return;
      }
    }
    batch.forEach((question) => {
      answers[allQuestions.indexOf(question)] = this._parseQuestionAnswer(question, answer);
    });
  }

  private async _repairQuestions(
    questions: readonly Question[],
    previous: readonly string[],
    indices: readonly number[],
    directions: string,
    retryHint = '',
  ): Promise<Array<[number, string]>> {
    if (!questions.length || !this.aiClient) return [];
    const prompt = [
      '【修正要求】以下题目上一次作答为空或格式不正确，请重新作答。',
      '选项/匹配题只输出字母（如 1.B），填空题每空一个答案，文本题给完整段落。',
      directions ? `【题目指示】${directions}` : '',
      ...questions.map((question, position) => {
        const index = indices[position] ?? 0;
        return [
          `${question.number}. ${question.text}`,
          ...(question.options ?? []).map((option) => `${option.letter}. ${option.text}`),
          `上一次答案：${String(previous[index] ?? '').slice(0, 200)}`,
        ].join('\n');
      }),
    ]
      .filter(Boolean)
      .join('\n\n');
    const answer = await this.aiClient.ask(this._withRetryHint(prompt, retryHint), {
      retryCount: 2,
    });
    if (!answer) return [];
    return questions.map((question, position) => {
      const index = indices[position] ?? 0;
      return [index, this._parseQuestionAnswer(question, answer)] as [number, string];
    });
  }

  /**
   * `_chunked_fill_answer`：按 8 空一批作答；`only once` 方向把已用答案传给下一批，
   * 无答案且跨度 > 2 时二分拆批重试，每批经 `applyToBlankList` 控分。
   */
  private async _chunkedFillAnswer(
    question: Question,
    directions: string,
    retryHint = '',
  ): Promise<string | null> {
    if (!this.aiClient) return null;
    const count = this._questionAnswerCount(question);
    if (!count) return null;
    const onlyOnce = /only\s+once|once\s+only/i.test(directions);
    const hints = (question.banked_blanks ?? []).map((blank) => String(blank.hint ?? ''));
    const bankedOptions = (question.banked_options ?? []).map((option) => String(option));
    const values: string[] = [];
    for (let start = 1; start <= count; start += 8) {
      const end = Math.min(count, start + 7);
      const chunk = await this._fillChunkRange(
        question,
        directions,
        start,
        end,
        onlyOnce ? values.filter(Boolean) : [],
        retryHint,
        onlyOnce,
      );
      if (!chunk) return null;
      const [adjusted] = this.accuracy.applyToBlankList(chunk, {
        hints: hints.slice(start - 1, end),
        bankedOptions,
        enforceSubmitFloor: false,
      });
      values.push(...adjusted);
    }
    return values.map((value, index) => `${index + 1}.${value}`).join(' ');
  }

  private async _fillChunkRange(
    question: Question,
    directions: string,
    start: number,
    end: number,
    usedAnswers: readonly string[],
    retryHint: string,
    shareUsed: boolean,
  ): Promise<string[] | null> {
    if (!this.aiClient) return null;
    const base = this.promptBuilder.build([question], directions);
    const lines = [
      base,
      `\n【本批要求】本批只包含第 ${start}-${end} 空，` +
        `请按整组空号作答，格式：${Array.from(
          { length: end - start + 1 },
          (_, index) => `${start + index}.答案`,
        ).join(' ')}`,
    ];
    if (usedAnswers.length) {
      lines.push(`【已使用答案】${usedAnswers.join(', ')}（这些答案只能使用一次，不要重复）`);
    }
    const answer = await this.aiClient.ask(this._withRetryHint(lines.join('\n'), retryHint), {
      retryCount: 1,
    });
    if (!answer) return null;
    const map = parseNumberedMap(answer);
    const values: string[] = [];
    let missing = false;
    for (let index = start; index <= end; index += 1) {
      const value = String(map.get(index) ?? '').trim();
      if (!value) missing = true;
      values.push(value);
    }
    if (!missing) return values;
    const span = end - start + 1;
    if (span <= 2) return null;
    // 无答案且跨度 > 2：二分拆批重试（`only once` 时左批结果继续传给右批）。
    const middle = start + Math.floor(span / 2) - 1;
    this._log(`填空分批第 ${start}-${end} 空未完整返回，拆分为 ${start}-${middle} / ${middle + 1}-${end} 重试`, 'warning');
    const left = await this._fillChunkRange(
      question,
      directions,
      start,
      middle,
      usedAnswers,
      retryHint,
      shareUsed,
    );
    const right = await this._fillChunkRange(
      question,
      directions,
      middle + 1,
      end,
      shareUsed
        ? [...usedAnswers, ...(left ?? [])].filter(Boolean)
        : usedAnswers,
      retryHint,
      shareUsed,
    );
    if (!left || !right) return null;
    return [...left, ...right];
  }

  // ----------------------------------------------------------------------- //
  // v3
  // ----------------------------------------------------------------------- //

  private _scopeFor(
    doc: Document,
    options: { scope?: PublishTaskScope | null; scopeAnchor?: string },
  ): PublishTaskScope | null {
    if (options.scope) return options.scope;
    try {
      if (options.scopeAnchor) return PublishTaskScope.capture(doc, options.scopeAnchor);
      return PublishTaskScope.captureVisible(doc);
    } catch (error) {
      this._log(
        `无法捕获 v3 任务范围：${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return null;
    }
  }

  private async _revealGroup(
    element: Element,
    executor: PublishAnswerExecutor = this.v3Executor,
  ): Promise<void> {
    const reveal = (executor as unknown as { revealGroup?: (el: Element) => Promise<number> })
      .revealGroup;
    if (typeof reveal !== 'function') return;
    try {
      await reveal.call(executor, element);
    } catch {
      // 展开失败不阻断后续解析/作答
    }
  }

  /** 拉取纯文本资源（例如视频内置 `.vtt` 字幕），优先走 GM 跨域请求。 */
  private async _loadTextUrl(url: string): Promise<string> {
    if (this._fetchText) {
      try {
        return String((await this._fetchText(url)) ?? '');
      } catch {
        return '';
      }
    }
    try {
      const response = await gmRequestPromise({
        method: 'GET',
        url,
        headers: { Referer: 'https://ucontent.unipus.cn/' },
        responseType: 'text',
        timeout: 15000,
      });
      if (response.status >= 200 && response.status < 300) {
        return String(response.text ?? '');
      }
    } catch {
      // 降级到原生 fetch（例如无 GM API 的环境）
    }
    if (typeof fetch === 'function') {
      try {
        const res = await fetch(url);
        if (res.ok) return await res.text();
      } catch {
        // ignore
      }
    }
    return '';
  }

  /** 若视频容器尚未挂载 `<video>`（如懒加载封面 `<img>`），滚动并点击封面触发挂载。 */
  private async _ensureMediaElement(
    wrapper: Element,
    isVideo: boolean,
    signal?: AbortSignal,
    timeoutMs = 8000,
  ): Promise<HTMLMediaElement | null> {
    const tag = isVideo ? 'video' : 'audio';
    const existing = wrapper.querySelector(tag) as HTMLMediaElement | null;
    if (existing) return existing;
    if (!isVideo) return null;
    const findPoster = (): Element | null =>
      wrapper.querySelector(
        '[class*="i-adaptive-video_container"], [class*="videoNodeView"], [class*="poster"], ' +
          '.vjs-big-play-button, [class*="play"], img, button',
      );
    const poster = findPoster();
    if (!poster) return null;
    const win = wrapper.ownerDocument.defaultView ?? this._win;
    try {
      wrapper.scrollIntoView?.({ block: 'center' });
    } catch {
      // ignore
    }
    safeClick(poster, win);
    const start = this.now();
    const pollMs = 200;
    const maxAttempts = Math.max(1, Math.ceil(timeoutMs / pollMs) + 1);
    let retriedClick = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this._stop(signal)) return null;
      const mounted = wrapper.querySelector('video') as HTMLMediaElement | null;
      if (mounted) return mounted;
      if (!retriedClick && this.now() - start >= 2500) {
        retriedClick = true;
        const again = findPoster();
        if (again) safeClick(again, win);
      }
      if (this.now() - start >= timeoutMs) break;
      try {
        await this.sleepFn(pollMs);
      } catch {
        return null;
      }
    }
    return wrapper.querySelector('video') as HTMLMediaElement | null;
  }

  /**
   * 题组前置材料试播（对齐 Python `play_material`）：播满 ≥ 3 秒或自然结束即暂停放行，
   * 避免含题组的视频听写任务在作答前干等整段数分钟视频放完。
   */
  private async _playMaterialBrief(
    wrapper: Element,
    element: HTMLMediaElement,
    signal?: AbortSignal,
    options: { mediaTimeoutMs?: number; mediaPollMs?: number } = {},
  ): Promise<boolean> {
    const pollMs = Math.max(20, Math.trunc(options.mediaPollMs ?? 250));
    const timeout = Math.max(1000, Math.min(options.mediaTimeoutMs ?? 20000, 60000));
    const win = wrapper.ownerDocument.defaultView ?? this._win;
    try {
      element.scrollIntoView?.({ block: 'center' });
    } catch {
      // ignore
    }
    let startTime = 0;
    try {
      startTime = Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
      element.muted = true;
      element.playbackRate = Number(this.config.video_playback_rate) || 2;
      const playing = element.play();
      if (playing && typeof (playing as Promise<void>).then === 'function') {
        (playing as Promise<void>).catch(() => {
          this._log('   题组媒体试播启动被拒，尝试点击播放器重试', 'warning');
        });
      }
    } catch {
      this._log('   题组媒体试播启动被拒，尝试点击播放器重试', 'warning');
    }
    const start = this.now();
    let clickedRetry = false;
    let attempts = 0;
    let ok = false;
    for (;;) {
      attempts += 1;
      if (this._stop(signal)) break;
      if ((element as unknown as { error?: unknown }).error) {
        this._log('   题组媒体播放出错，停止当前任务', 'error');
        break;
      }
      const current = Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
      const ended = (element as unknown as { ended?: unknown }).ended === true;
      const elapsed = current - startTime;
      if (ended || elapsed >= 3) {
        ok = true;
        break;
      }
      if (!clickedRetry && this.now() - start >= 2000 && elapsed <= 0.05) {
        clickedRetry = true;
        const trigger =
          wrapper.querySelector('[class*="i-adaptive-video_container"], [class*="play"], button') ??
          element;
        safeClick(trigger, win);
        try {
          element.muted = true;
          const retry = element.play();
          if (retry && typeof (retry as Promise<void>).then === 'function') {
            (retry as Promise<void>).catch(() => undefined);
          }
        } catch {
          // ignore
        }
      }
      if (
        attempts > 10000 ||
        this.now() - start >= timeout ||
        attempts * pollMs > timeout + pollMs
      ) {
        break;
      }
      try {
        await this.sleepFn(pollMs);
      } catch {
        break;
      }
    }
    try {
      element.pause();
    } catch {
      // ignore
    }
    return ok;
  }

  /**
   * `_publish_play_task_media`：播放纯媒体任务内的 `insert-video` / `insert-audio` 媒体，
   * 跳过已提交题组与 `Word bank` 行内生词音频，等到 `ended === true` 才算完成；
   * 若任务范围包含未提交的可作答题组，则题组外视频交由 `_prepareGroupMedia` 试播与读字幕。
   */
  private async _playTaskMedia(
    doc: Document,
    scope?: PublishTaskScope | null,
    signal?: AbortSignal,
    options: { mediaTimeoutMs?: number; mediaPollMs?: number } = {},
  ): Promise<number | null> {
    const scopedGroups = scope
      ? scope.select<PublishGroupRef>(doc, this.v3Parser.collectGroups(doc)) ?? []
      : this.v3Parser.collectGroups(doc);
    const hasPendingQuestionGroup = scopedGroups.some(
      (group) => group.kind !== 'skip' && !this.v3Parser.groupSubmitted(group.element),
    );
    const wrappers = [
      ...doc.querySelectorAll(
        '[data-lexical-node-type="insert-video"], [data-lexical-node-type="insert-audio"]',
      ),
    ];
    let played = 0;
    for (const wrapper of wrappers) {
      if (this._stop(signal)) return null;
      if (isInlineWordAudio(wrapper)) continue;
      const isVideo = attrOf(wrapper, 'data-lexical-node-type') === 'insert-video';
      const group = wrapper.closest('[data-ipublish-question-group-type]');
      if (group) {
        const key = this.v3Parser.groupKey(group);
        if (
          this._processedGroups.has(key) ||
          this.v3Parser.groupSubmitted(group) ||
          (scope &&
            (scope.select(doc, [{ element: group }] as PublishGroupRef[]) ?? []).length === 0)
        ) {
          continue;
        }
      } else {
        if (scope && (scope.select(doc, [wrapper]) ?? []).length === 0) {
          continue;
        }
        // 有未提交题组的任务（如视频听写填空）由题组 `_prepareGroupMedia` 统一试播并提取字幕
        if (hasPendingQuestionGroup) {
          continue;
        }
      }
      try {
        wrapper.scrollIntoView?.({ block: 'center' });
      } catch {
        // ignore
      }
      const element = await this._ensureMediaElement(wrapper, isVideo, signal);
      if (!element) continue;
      if (this._playedMediaElements.has(element)) continue;
      if (!(await this._playMediaElement(element, signal, options, wrapper))) return null;
      this._playedMediaElements.add(element);
      played += 1;
    }
    return played;
  }

  /**
   * 单个任务媒体元素：play → 轮询 ended → pause。
   * - 元数据异步加载出 `duration` 后动态扩展超时，避免长视频（2–5 分钟）在 60s 时被误杀；
   * - 监测 `paused` 与 `currentTime` 停滞并自动点击播放器控件 + 重试 `play()`。
   */
  private async _playMediaElement(
    element: HTMLMediaElement,
    signal?: AbortSignal,
    options: { mediaTimeoutMs?: number; mediaPollMs?: number } = {},
    wrapper?: Element | null,
  ): Promise<boolean> {
    const pollMs = Math.max(20, Math.trunc(options.mediaPollMs ?? 500));
    const rate = Math.max(0.5, Number(this.config.video_playback_rate) || 2);
    const win = (wrapper ?? element).ownerDocument?.defaultView ?? this._win;
    try {
      element.scrollIntoView?.({ block: 'center' });
    } catch {
      // ignore
    }
    const kickPlay = (clickTrigger = false): void => {
      if (clickTrigger && wrapper) {
        const trigger =
          wrapper.querySelector(
            '.vjs-big-play-button, [class*="playBtn"], [class*="play-btn"], ' +
              '[class*="i-adaptive-video_container"], [class*="play"], button',
          ) ?? element;
        safeClick(trigger, win);
      }
      try {
        element.muted = true;
        element.playbackRate = rate;
        const playing = element.play();
        if (playing && typeof (playing as Promise<void>).then === 'function') {
          (playing as Promise<void>).catch(() => {
            if (!clickTrigger) {
              this._log('   任务媒体播放启动被拒，进入停滞重试', 'warning');
            }
          });
        }
      } catch {
        if (!clickTrigger) {
          this._log('   任务媒体播放启动被拒，进入停滞重试', 'warning');
        }
      }
    };
    kickPlay(false);

    const hasExplicitTimeout = typeof options.mediaTimeoutMs === 'number';
    const computeTimeout = (): number => {
      if (hasExplicitTimeout) return Math.max(1000, options.mediaTimeoutMs!);
      const dur = Number((element as unknown as { duration?: unknown }).duration);
      if (Number.isFinite(dur) && dur > 0) {
        return Math.max(60000, Math.ceil((dur / rate) * 1000) + 90000);
      }
      return 120000;
    };
    const start = this.now();
    let lastCurrent = Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
    const startCurrentTime = lastCurrent;
    let lastProgressAt = start;
    let lastKickAt = start;
    let attempts = 0;
    let finished = false;
    for (;;) {
      attempts += 1;
      if (this._stop(signal)) return false;
      if ((element as unknown as { error?: unknown }).error) {
        this._log('   任务媒体播放出错，停止当前任务', 'error');
        return false;
      }
      const ended = (element as unknown as { ended?: unknown }).ended === true;
      const curTime = Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
      const dur = Number((element as unknown as { duration?: unknown }).duration);
      if (ended || (Number.isFinite(dur) && dur > 1 && curTime >= dur - 0.5)) {
        finished = true;
        break;
      }
      const now = this.now();
      if (curTime > lastCurrent + 0.05) {
        lastCurrent = curTime;
        lastProgressAt = now;
      } else if (now - lastProgressAt >= 2500 && now - lastKickAt >= 3000) {
        // 播放暂停或进度停滞时主动点击播放器并再次拉起 play()
        lastKickAt = now;
        kickPlay(true);
      }
      const timeout = computeTimeout();
      const stallLimit = hasExplicitTimeout ? timeout : 30000;
      const stalledTooLong =
        !hasExplicitTimeout &&
        isLayoutAvailable(win) &&
        now - lastProgressAt >= stallLimit &&
        curTime <= 0.1;
      if (
        attempts > 100000 ||
        now - start >= timeout ||
        attempts * pollMs > timeout + pollMs ||
        stalledTooLong
      ) {
        break;
      }
      try {
        await this.sleepFn(pollMs);
      } catch {
        return false;
      }
    }
    try {
      element.pause();
    } catch {
      // ignore
    }
    if (!finished) {
      const cur = Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
      const dur = Number((element as unknown as { duration?: unknown }).duration);
      const durText = Number.isFinite(dur) && dur > 0 ? dur.toFixed(1) : '未知';
      this._log(
        `   任务音视频未播完（进度 ${cur.toFixed(1)}s/${durText}s），停止当前任务`,
        'error',
      );
      return false;
    }
    return true;
  }

  /** 题组内（含当前任务范围内）的 `insert-audio` / `insert-video` 包装元素（排除行内生词发音）。 */
  private _groupMediaWrappers(groupEl: Element, scope?: PublishTaskScope | null): Element[] {
    const wrappers = [
      ...groupEl.querySelectorAll(
        '[data-lexical-node-type="insert-audio"], [data-lexical-node-type="insert-video"]',
      ),
    ].filter((wrapper) => !isInlineWordAudio(wrapper));
    const seen = new Set(wrappers);
    const externalCandidates: Element[] = [];
    for (const wrapper of groupEl.ownerDocument.querySelectorAll(
      '[data-lexical-node-type="insert-audio"], [data-lexical-node-type="insert-video"]',
    )) {
      if (seen.has(wrapper)) continue;
      if (isInlineWordAudio(wrapper)) continue;
      if (wrapper.closest('[data-ipublish-question-group-type]')) continue;
      externalCandidates.push(wrapper);
    }
    const scopedExternal = scope
      ? scope.select(groupEl.ownerDocument, externalCandidates) ?? []
      : externalCandidates;
    wrappers.push(...scopedExternal);
    return wrappers;
  }

  /** 媒体地址（视频优先 `[data-video-url]`，音频优先 `audio[src]`）。 */
  private _mediaSrc(wrapper: Element, isVideo: boolean): string {
    const explicitAttr = isVideo ? 'data-video-url' : 'data-audio-url';
    const explicit = attrOf(wrapper, explicitAttr) ||
      attrOf(wrapper.querySelector(`[${explicitAttr}]`), explicitAttr);
    const media = wrapper.querySelector(isVideo ? 'video' : 'audio');
    const direct = attrOf(media, 'src');
    const source = attrOf(media?.querySelector('source'), 'src');
    const candidates = isVideo
      ? [explicit, direct, source]
      : [direct, source, explicit];
    return candidates.find((value) => Boolean(value)) ?? '';
  }

  /**
   * C-01：`_publish_prepare_media` 移植 —— 播放题组内的音视频并转写注入 AI 上下文。
   * 返回 `null` 表示成功，否则返回失败原因（调用方据此保留未完成）。
   */
  private async _prepareGroupMedia(
    groupEl: Element,
    options: {
      scope?: PublishTaskScope | null;
      skipTranscription?: boolean;
      signal?: AbortSignal;
      mediaTimeoutMs?: number;
      mediaPollMs?: number;
    } = {},
  ): Promise<string | null> {
    const signal = options.signal;
    for (const wrapper of this._groupMediaWrappers(groupEl, options.scope)) {
      if (this._stop(signal)) return '已停止';
      const isVideo = attrOf(wrapper, 'data-lexical-node-type') === 'insert-video';
      const media = await this._ensureMediaElement(wrapper, isVideo, signal);
      if (!media) {
        this._log('   音视频播放器未加载，不提交', 'error');
        return '音视频播放器未加载';
      }
      if (!this._playedMediaElements.has(media)) {
        this._log(`   准备题组${isVideo ? '视频' : '音频'}材料（试播确认）...`);
        const played = await this._playMaterialBrief(wrapper, media, signal, {
          mediaTimeoutMs: options.mediaTimeoutMs,
          mediaPollMs: options.mediaPollMs,
        });
        if (!played) return '音视频播放失败';
        this._playedMediaElements.add(media);
      }
      if (options.skipTranscription) continue;
      const url = this._mediaSrc(wrapper, isVideo);
      if (!url) {
        this._log('   未找到可下载的音视频材料，不提交', 'error');
        return '未找到可下载的音视频材料';
      }
      const cleanUrl = url.split('#')[0];
      if (!cleanUrl || this._transcribedMediaUrls.has(cleanUrl)) continue;
      // 优先读取视频节点内置官方字幕（data-subtitle-array 的 .vtt/.srt），免 STT 且原文最准
      if (isVideo) {
        const subtitleUrl = extractSubtitleUrl(wrapper);
        if (subtitleUrl) {
          const rawSubtitle = await this._loadTextUrl(subtitleUrl);
          const subtitleText = parseSubtitleText(rawSubtitle);
          if (subtitleText.length >= 20) {
            this._transcribedMediaUrls.add(cleanUrl);
            this._log(`   已读取视频内置字幕（${subtitleText.length} 字），跳过在线转写`);
            this.aiClient?.addVideoTranscriptIfNew?.(subtitleText);
            continue;
          }
        }
      }
      const transcriber = this.transcriber;
      if (
        !transcriber ||
        transcriber.enabled === false ||
        typeof transcriber.transcribe !== 'function'
      ) {
        this._log('   未配置音视频转写，跳过材料转写', 'warning');
        continue;
      }
      const transcript = await transcriber.transcribe(cleanUrl, 'en');
      if (!String(transcript ?? '').trim() || this._stop(signal)) {
        this._log('   音视频转写失败，不提交', 'error');
        return '音视频转写失败';
      }
      this._transcribedMediaUrls.add(cleanUrl);
      const text = String(transcript).trim();
      if (isVideo) this.aiClient?.addVideoTranscriptIfNew?.(text);
      else this.aiClient?.addAudioTranscriptIfNew?.(text);
    }
    return null;
  }

  /**
   * C-09：下拉候选按空位全局偏移分配（一个小题有多个空时不会错位）。
   * 优先用小题自身范围的抓取结果，不足时回退到组级 `peeked[offset + i]`。
   */
  private async _peekDropdownInto(
    questions: readonly PublishQuestion[],
    groupEl: Element,
    executor: PublishAnswerExecutor = this.v3Executor,
  ): Promise<void> {
    const peek = (
      executor as unknown as {
        peekDropdownOptions?: (el: Element) => Promise<string[][]>;
      }
    ).peekDropdownOptions;
    if (!peek) return;
    const peeked = await peek.call(executor, groupEl);
    let offset = 0;
    for (const question of questions) {
      const blanks = question.banked_blanks ?? [];
      const count = Math.max(blanks.length, this._questionAnswerCount(question) || 1);
      const element = question.element as Element | null | undefined;
      let scoped: string[][] = [];
      if (element && element !== groupEl) {
        try {
          scoped = await peek.call(executor, element);
        } catch {
          scoped = [];
        }
      }
      const collected: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const options = scoped[index]?.length ? scoped[index] : peeked[offset + index] ?? [];
        if (blanks[index] && options.length) blanks[index].options = [...options];
        for (const option of options) {
          if (!collected.includes(option)) collected.push(option);
        }
      }
      offset += count;
      if (!question.banked_options?.length && collected.length) {
        question.banked_options = collected;
      }
    }
  }

  async solveV3InDocument(options: SolveV3Options = {}): Promise<SolveV3Result> {
    const doc = resolveDocument(options.doc ?? this._doc, options.win ?? this._win);
    if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
    const signal = options.signal ?? this._signal;
    const retryHint = this._retryHintFor(options);
    this._populateVocabulary(doc);

    const quizLinks = [
      ...doc.querySelectorAll('[data-lexical-node-type="quiz-paper-link"]'),
    ];
    const openQuizIframe = this._quizIframe(doc);
    const hasOpenQuizIframe = Boolean(
      openQuizIframe && isReallyVisible(openQuizIframe, doc.defaultView ?? this._win),
    );
    const scope = this._scopeFor(doc, options);
    const scopedQuizLinks = scope
      ? scope.select(doc, quizLinks.map((element) => ({ element }))) ?? []
      : [];
    if (
      options.publishQuiz ||
      hasOpenQuizIframe ||
      (!scope && quizLinks.length) ||
      scopedQuizLinks.length
    ) {
      const quiz = await this.solvePublishQuizInDocument({
        doc,
        win: options.win,
        scope,
        signal,
        publishQuiz: options.publishQuiz,
        retryHint,
        onCrossOriginQuizFrame: options.onCrossOriginQuizFrame,
        confirmInParent: options.confirmInParent,
      });
      if (!quiz) {
        if (this.lastQuizOutcome === 'skipped_no_ai') {
          return { outcome: 'skipped_no_ai', reason: '单元测试需要 AI' };
        }
        return { outcome: 'error', reason: '单元测试未完成' };
      }
      return { outcome: 'done', groups: 0 };
    }
    if (!scope) return { outcome: 'error', reason: '缺少任务范围' };
    this._processedGroups.clear();
    this._playedMediaElements.clear();
    this._transcribedMediaUrls.clear();
    const groupRenderTimeoutMs = Math.max(
      0,
      options.groupRenderTimeoutMs ?? (isRealBrowserEnv(doc.defaultView ?? this._win) ? 3000 : 0),
    );
    let mediaCompleted = false;
    if (options.playMedia) {
      await options.playMedia();
      mediaCompleted = true;
    } else {
      const played = await this._playTaskMedia(doc, scope, signal, {
        mediaTimeoutMs: options.mediaTimeoutMs,
        mediaPollMs: options.mediaPollMs,
      });
      if (played === null) return { outcome: 'error', reason: '任务音视频未播完' };
      // 纯媒体任务：播放完（即使没有任何题组）也算完成
      mediaCompleted = played > 0;
    }

    // 批量模式下（anchor 模式）外壳在标题 <h2> 出现时即放行，此时底下的 question-block
    // 往往还在异步加载或等待滚动进入视口才会挂载 [data-ipublish-question-group-type]。
    // 主动将锚点与区间内题块占位滚入视口，并在发现占位/加载态时轮询等待题组真正挂载。
    const scrollScopePlaceholders = (): number => {
      if (scope.startAnchor) {
        const anchorEl =
          doc.getElementById(scope.startAnchor) ??
          [...doc.querySelectorAll('[data-lexical-node-anchor]')].find(
            (el) => attrOf(el, 'data-lexical-node-anchor') === scope.startAnchor,
          );
        try {
          anchorEl?.scrollIntoView?.({ block: 'start' });
        } catch {
          // ignore
        }
      }
      const blocks = [...doc.querySelectorAll('[data-lexical-node-type="question-block"]')];
      const scopedBlocks = scope.select(
        doc,
        blocks.map((element) => ({ element })),
      );
      if (scopedBlocks?.length) {
        for (const item of scopedBlocks) {
          try {
            item.element.scrollIntoView?.({ block: 'center' });
          } catch {
            // ignore
          }
        }
      }
      return scopedBlocks?.length ?? 0;
    };

    let placeholderCount = scrollScopePlaceholders();
    let groups = this.v3Parser.collectGroups(doc);
    let scoped = scope.select<PublishGroupRef>(doc, groups);
    if (scoped === null) return { outcome: 'error', reason: '任务范围越界' };
    if (!scoped.length && groupRenderTimeoutMs > 0) {
      const hasLoading = (): boolean =>
        placeholderCount > 0 ||
        Boolean(
          doc.querySelector(
            '[data-lexical-node-status="loading"], .ant-spin-spinning',
          ),
        );
      let waitBudget = hasLoading()
        ? Math.max(groupRenderTimeoutMs, 10000)
        : Math.max(groupRenderTimeoutMs, 4000);
      const waitStart = this.now();
      while (!this._stop(signal) && this.now() - waitStart < waitBudget) {
        await this.sleepFn(250);
        placeholderCount = scrollScopePlaceholders();
        if (hasLoading()) waitBudget = Math.max(waitBudget, 10000);
        groups = this.v3Parser.collectGroups(doc);
        scoped = scope.select<PublishGroupRef>(doc, groups);
        if (scoped === null) return { outcome: 'error', reason: '任务范围越界' };
        if (scoped.length) break;
      }
    }
    groups = scoped;
    const passages = this.v3Parser.collectPassages(groups);
    for (const passage of passages) this.aiClient?.addPassageIfNew?.(passage);

    let groupsProcessed = 0;
    let sawRejected = false;
    let skippedGroups = 0;
    let recordSkippedGroups = 0;
    let unparsedGroups = 0;
    let idleReveals = 0;
    const retriedSubmitted = new Set<string>();
    // 已提交且得分达标、无需重做的题组数；点击「重新作答」后仍未恢复可作答的题组数
    let alreadyMetGroups = 0;
    let reopenFailedGroups = 0;
    // 记录点击「重新作答」前的旧得分，提交后防止立刻读到未刷新的旧分
    const reopenedPreviousScores = new Map<string, number>();
    const maxGroups = Math.max(1, Math.min(80, options.maxGroups ?? 80));

    while (groupsProcessed < maxGroups && idleReveals < 25) {
      if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
      const currentGroups = this.v3Parser.collectGroups(doc);
      const selected = scope.select<PublishGroupRef>(doc, currentGroups);
      if (selected === null) return { outcome: 'error', reason: '任务范围越界' };
      let answerIndex = -1;
      let pending = 0;
      let madeProgress = false;

      for (const group of selected) {
        // C-25：按声明的 `data-ipublish-question-group-type` 计数（Python 13188-13190），
        // 不在 `_kindFromQuestions` 反推结果上计数。
        const declaredKind = GROUP_KINDS[group.type];
        if (declaredKind && ANSWER_API_ITEM_KINDS.has(declaredKind)) answerIndex += 1;
        if (group.kind === 'skip') continue;
        const key = this.v3Parser.groupKey(group.element, group.type);
        if (this._processedGroups.has(key) || this.v3Parser.groupSubmitted(group.element)) {
          this._processedGroups.add(key);
          continue;
        }

        if (group.kind === 'upload') {
          this._log(`需要手动上传附件的题目组：${group.type}`, 'warning');
          skippedGroups += 1;
          this._processedGroups.add(key);
          continue;
        }
        if (group.kind === 'ai_oral') {
          this._log('AI 口语对话需要在平台内完成', 'warning');
          skippedGroups += 1;
          this._processedGroups.add(key);
          continue;
        }
        if (
          group.kind === 'record' &&
          shouldSkipPublishGroupFast(group.type, this.config.skip_record_mode) === true
        ) {
          this._log('命中 skip_record_mode，跳过录音题组', 'warning');
          recordSkippedGroups += 1;
          this._processedGroups.add(key);
          continue;
        }
        if (group.kind === 'unknown') {
          this._log(`暂不支持自动作答的题型：${group.type}`, 'warning');
          skippedGroups += 1;
          this._processedGroups.add(key);
          continue;
        }

        pending += 1;
        try {
          group.element.scrollIntoView?.({ block: 'center' });
        } catch {
          // ignore
        }
        await this._revealGroup(group.element);
        let questions = this.v3Parser.parseGroup(group);
        let effectiveKey = key;
        const groupId = group.element.id || attrOf(group.element, 'data-group-id');
        const relocateGroup = (): Element | null => {
          const candidates = this.v3Parser.collectGroups(doc);
          return (
            candidates.find(
              (candidate) =>
                this.v3Parser.groupKey(candidate.element, candidate.type) === effectiveKey,
            )?.element ??
            (groupId
              ? candidates.find(
                  (candidate) =>
                    candidate.type === group.type &&
                    (candidate.element.id || attrOf(candidate.element, 'data-group-id')) ===
                      groupId,
                )?.element ?? null
              : null)
          );
        };
        const needsLazyWait = (): boolean => {
          if (groupRenderTimeoutMs <= 0) return false;
          if (!questions.length) {
            return (
              !String((group.element as HTMLElement).textContent ?? '').trim() ||
              Boolean(
                group.element.querySelector('.ant-spin-spinning') ||
                  group.element.closest('[data-lexical-node-status="loading"]'),
              )
            );
          }
          if (group.kind === 'record') {
            const hasQuestionId = questions.some((question) =>
              Boolean(String(question.question_id ?? '').trim()),
            );
            const hasRecordControls = Boolean(
              group.element.querySelector(
                '[class*="i-record_record-wave-wrapper"], [class*="result_re-record-wrapper"], ' +
                  '[class*="i-oral-reply_oral-base-re-record-wrapper"], .button-record',
              ),
            );
            return !hasQuestionId && !hasRecordControls;
          }
          return false;
        };
        // C-24：滚动/切入章节后题组外框先挂载但小题卡片尚未懒渲染时，短轮询等待渲染就绪
        if (needsLazyWait()) {
          const renderStart = this.now();
          while (!this._stop(signal) && this.now() - renderStart < groupRenderTimeoutMs) {
            await this.sleepFn(50);
            if (!group.element.isConnected) {
              const relocated = relocateGroup();
              if (relocated) group.element = relocated;
            }
            questions = this.v3Parser.parseGroup(group);
            if (!needsLazyWait()) break;
          }
          effectiveKey = this.v3Parser.groupKey(group.element, group.type);
          if (
            effectiveKey !== key &&
            (this._processedGroups.has(effectiveKey) || this.v3Parser.groupSubmitted(group.element))
          ) {
            this._processedGroups.add(key);
            this._processedGroups.add(effectiveKey);
            continue;
          }
        }
        if (!questions.length) {
          this._log(`题组没有解析出题目：${group.type}`, 'warning');
          unparsedGroups += 1;
          this._processedGroups.add(effectiveKey);
          continue;
        }
        // C-10：小题数不符（半解析）绝不提交；只统计顶层小题节点，排除词库芯片与嵌套子项
        if (group.kind !== 'link_match') {
          const nodes = topLevelQuestionNodes(group.element);
          if (nodes.length && questions.length !== nodes.length) {
            this._log(
              `小题数不符：${group.type}（${questions.length}/${nodes.length}），不提交`,
              'error',
            );
            return {
              outcome: 'error',
              reason: '小题数不符',
              groups: groupsProcessed,
              rejected: sawRejected,
            };
          }
        }
        // C-12：全部小题都命中 skip_record_mode 的录音组直接跳过
        if (
          group.kind === 'record' &&
          questions.every((question) =>
            shouldSkipRecordQuestion(question, this.config.skip_record_mode),
          )
        ) {
          this._log('命中 skip_record_mode，跳过录音题组', 'warning');
          recordSkippedGroups += 1;
          this._processedGroups.add(key);
          continue;
        }
        const direction = this.v3Parser.groupDirection(group.element);
        if (group.kind === 'link_match') {
          const ready = await this.v3Parser.waitLinkNodes(
            group.element,
            options.linkNodeTimeoutMs ?? 12000,
            options.linkNodePollMs ?? 300,
            signal,
          );
          if (!ready) this._log('连线题节点文本未在超时内全部渲染，保留空节点占位继续', 'warning');
        }
        if (group.kind === 'dropdown') {
          await this._peekDropdownInto(questions, group.element);
        }

        let answers: string[] = [];
        let exactOfficialMode = false;
        const skipOfficialForKind =
          group.kind === 'record' || group.kind === 'discussion';
        // course-v3 书本内无缝切任务时，外层壳 URL 停留在最早打开的小节，
        // 必须优先按题组自身唯一 externalNodeId（group.element.id）查课程树获取专属官方答案，
        // 绝不能先用过时的外层 URL 对齐到其他小节的答案导致张冠李戴拿 0 分。
        const groupExternalId = !skipOfficialForKind
          ? String(group.element.id || attrOf(group.element, 'data-group-id') || '').trim()
          : '';
        let groupResolvedInTree = false;
        if (
          groupExternalId &&
          this.answerProvider &&
          this.answerProvider.enabled !== false &&
          !this.answerProvider.abandoned &&
          typeof this.answerProvider.fetchGroupAnswers === 'function'
        ) {
          this._applyProviderOpenId(this.answerProvider, options.openId);
          const urlCandidates = this._answerCandidates(
            doc,
            this._documentHref(doc),
            options.urlCandidates,
          );
          const groupAnswer = await this.answerProvider.fetchGroupAnswers(
            groupExternalId,
            urlCandidates,
          );
          if (groupAnswer) {
            groupResolvedInTree = true;
            for (const item of groupAnswer.items) {
              const values = childAnswers(item);
              if (!isObjectiveAnswers(values) && !isPairedTrueFalseAnswers(values)) continue;
              const converted = answerApiConvert(questions, values!);
              if (converted) {
                answers = converted;
                exactOfficialMode = true;
                this._log(
                  `官方答案按题组 ID 命中：${groupAnswer.node}（${converted.length} 题），跳过 AI`,
                  'success',
                );
                break;
              }
            }
          }
        }
        // 仅当课程树未识别该题组 ID（如旧版 v3 或测试桩）时，才回退到外层 URL 级 provider 对齐
        if (!answers.length && !groupResolvedInTree && !skipOfficialForKind) {
          const provider = await this._prepareProvider(
            doc,
            undefined,
            options.urlCandidates,
            options.openId,
          );
          if (provider && !provider.abandoned) {
            const aligned = answerApiAlign(provider, questions, answerIndex);
            if (aligned) {
              const [index, converted] = aligned;
              answers = converted;
              exactOfficialMode = true;
              provider.consume?.(index);
            } else {
              provider.markFallback?.();
            }
          }
        }

        if (!answers.length && group.kind === 'record') {
          // C-01：先播放题组内音视频（录音题一般无转写需要，但可能带材料）
          const mediaError = await this._prepareGroupMedia(group.element, {
            scope,
            skipTranscription: false,
            signal,
            mediaTimeoutMs: options.mediaTimeoutMs,
            mediaPollMs: options.mediaPollMs,
          });
          if (mediaError) {
            return { outcome: 'error', reason: mediaError, rejected: sawRejected };
          }
          // v3 录音组使用样音 + 虚拟麦克风；只有完全无样音的自由口语才需要 AI 写稿。
          // P2-3：词汇卡免录音（`vocab_record_enabled === false`）不需要任何音频稿，
          // 不能因为无样音 / 未配 AI 就被拦成 `skipped_no_ai`。
          const vocabNoRecord =
            group.type === 'vocabulary_group' && this.config.vocab_record_enabled === false;
          const needsScript =
            !vocabNoRecord &&
            questions.some((question) => question.needs_speech_script === true);
          if (needsScript && !this._aiEnabled()) {
            this._log('主观口语题需要 AI 写稿，但未配置 AI 接口，跳过该任务', 'warning');
            return { outcome: 'skipped_no_ai', groups: groupsProcessed, rejected: sawRejected };
          }
          answers = [];
          for (const question of questions) {
            // 词汇卡免录音时 `_executeRecordGroup` 会丢弃朗读稿，不必为每个词调 AI。
            if (vocabNoRecord || question.needs_speech_script !== true) {
              answers.push('');
              continue;
            }
            if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
            const prompt =
              group.type === 'oral_sentence_scoop_group'
                ? this._buildOralScoopPrompt(question, direction)
                : this.promptBuilder.buildSpeakingScript(question, direction);
            const script = await this.aiClient?.ask(this._withRetryHint(prompt, retryHint), {
              stopRequested: () => this._stop(signal),
              screenshot: (question as unknown as { screenshot?: string }).screenshot,
            });
            if (!script || !String(script).trim()) {
              this._log('口语题 AI 未返回可朗读稿件，保留未完成', 'error');
              return { outcome: 'error', reason: 'AI 未返回口语稿', rejected: sawRejected };
            }
            answers.push(String(script).trim());
          }
        } else if (!answers.length) {
          if (!this._aiEnabled()) {
            this._log('未配置 AI 接口，跳过该任务', 'warning');
            return { outcome: 'skipped_no_ai', groups: groupsProcessed, rejected: sawRejected };
          }
          // C-01：播放并转写题组内音视频，把转写注入 AI 上下文后再提问
          const mediaError = await this._prepareGroupMedia(group.element, {
            scope,
            skipTranscription: options.skipTranscription === true,
            signal,
            mediaTimeoutMs: options.mediaTimeoutMs,
            mediaPollMs: options.mediaPollMs,
          });
          if (mediaError) {
            return { outcome: 'error', reason: mediaError, rejected: sawRejected };
          }
          const prompt = this._withRetryHint(
            this.promptBuilder.buildGroupPrompt(
              questions,
              direction,
              group.type,
              group.kind,
              { materialCount: this._materialCount(retryHint) },
            ),
            retryHint,
          );
          const answer = await this.aiClient?.ask(prompt, {
            stopRequested: () => this._stop(signal),
          });
          if (!answer) return { outcome: 'error', reason: 'AI 未返回答案', rejected: sawRejected };
          const prepared = preparePublishAnswers(questions, answer);
          answers = prepared.map(([, value]) => value);
        } else if (group.kind !== 'record') {
          // 官方答案命中：只播放题组音视频，跳过转写
          const mediaError = await this._prepareGroupMedia(group.element, {
            scope,
            skipTranscription: true,
            signal,
            mediaTimeoutMs: options.mediaTimeoutMs,
            mediaPollMs: options.mediaPollMs,
          });
          if (mediaError) {
            return { outcome: 'error', reason: mediaError, rejected: sawRejected };
          }
        }

        if (this.accuracy.enabled && answers.length && group.kind !== 'discussion') {
          const applied = this.accuracy.applyToItems(
            questions.map((question, index) => [question, answers[index] ?? ''] as const),
            { enforceSubmitFloor: true },
          );
          answers = applied[0];
        }

        if (!group.element.isConnected) {
          const relocated = relocateGroup();
          if (relocated) {
            group.element = relocated;
            effectiveKey = this.v3Parser.groupKey(group.element, group.type);
          }
        }
        const liveQuestionNodes = [...group.element.querySelectorAll('[data-question-id]')].filter(
          (node) =>
            Boolean(attrOf(node, 'data-question-id')) &&
            !node.hasAttribute('data-option-value') &&
            !node.closest('[data-question-id]:not([data-option-value]) [data-question-id]'),
        );
        questions.forEach((question, index) => {
          const element = question.element as Element | null | undefined;
          const qid = String(question.question_id ?? '').trim();
          const needsRebind =
            !element ||
            !element.isConnected ||
            (group.kind === 'record' &&
              !qid &&
              liveQuestionNodes.length === questions.length &&
              element === group.element);
          if (!needsRebind) return;
          const matched =
            (qid
              ? liveQuestionNodes.find((node) => attrOf(node, 'data-question-id') === qid)
              : null) ??
            (liveQuestionNodes.length === questions.length ? liveQuestionNodes[index] : null);
          if (matched) {
            question.element = matched;
            const liveId = attrOf(matched, 'data-question-id');
            if (liveId) question.question_id = liveId;
          } else if (!element || !element.isConnected) {
            question.element = group.element;
          }
        });

        const ok = await this.v3Executor.executeGroup(group, questions, answers, {
          exactOfficialMode,
          signal,
        });
        if (!ok) {
          return { outcome: 'error', reason: '题组作答失败', rejected: sawRejected };
        }

        const autoSubmit = options.autoSubmit ?? this.config.auto_submit !== false;
        // discussion_group 在 executeGroup 内已点击「发布」并校验完成，没有外层题组「提交」按钮
        if (autoSubmit && group.kind !== 'discussion') {
          // C-23：提交前关闭已知弹窗，并按 key 重新定位可能被重渲染的题组
          const dismissed = dismissKnownPopups(doc);
          if (dismissed) this._log('提交前已关闭已知弹窗');
          const relocated = relocateGroup();
          if (relocated) group.element = relocated;
          const findSubmit = (
            this.v3Executor as unknown as {
              findSubmitButton?: (el: Element) => Element | null;
            }
          ).findSubmitButton;
          const waitGraded = (
            this.v3Executor as unknown as {
              submitAndWaitGraded?: (
                el: Element,
                doc?: Document | null,
                opts?: Record<string, unknown>,
              ) => Promise<SubmitStatus>;
            }
          ).submitAndWaitGraded;
          const button = findSubmit ? findSubmit.call(this.v3Executor, group.element) : null;
          // C-02：提交按钮缺失必须 fail closed，绝不静默地当已完成
          if (!button) {
            this._log('未找到题组提交按钮', 'error');
            return {
              outcome: 'error',
              reason: '未找到提交按钮',
              groups: groupsProcessed,
              rejected: sawRejected,
            };
          }
          if (waitGraded) {
            const status: SubmitStatus = await waitGraded.call(
              this.v3Executor,
              group.element,
              doc,
              {
                signal,
                resolver: () => relocateGroup(),
              },
            );
            if (status === 'rejected') {
              sawRejected = true;
              this._processedGroups.add(key);
              this._processedGroups.add(effectiveKey);
              continue;
            }
            if (status === 'failed') {
              return { outcome: 'error', reason: '提交未被确认', rejected: sawRejected };
            }
          }
        }

        this._processedGroups.add(key);
        this._processedGroups.add(effectiveKey);
        groupsProcessed += 1;
        madeProgress = true;
      }

      if (pending === 0) {
        // 若本任务尚未处理任何题组，但存在带「重新作答」按钮的低分已提交题组（例如低分重做），
        // 自动点击「重新作答」使其恢复为可作答状态，而不是直接报「未找到可处理的题目组」。
        if (groupsProcessed === 0) {
          const targetRange = parseTargetAccuracy(this.config.target_accuracy);
          let reopenedAny = false;
          for (const group of selected) {
            if (
              group.kind === 'skip' ||
              group.kind === 'unknown' ||
              group.kind === 'upload' ||
              group.kind === 'ai_oral' ||
              group.kind === 'discussion'
            ) {
              continue;
            }
            if (!this.v3Parser.groupSubmitted(group.element)) continue;
            const redoKey = this.v3Parser.groupKey(group.element, group.type);
            if (retriedSubmitted.has(redoKey)) continue;
            const findRedoIn = (root: Element): Element | null => {
              const direct = [
                ...root.querySelectorAll(
                  '[data-ipublish-event-type="question-submit"], button, [role="button"], [class*="submit"], [class*="btn"]',
                ),
              ].find((btn) => compactText(btn).includes('重新作答'));
              if (direct) return direct;
              return (
                [...root.querySelectorAll('span, div, a')].find(
                  (el) => el.children.length <= 2 && compactText(el) === '重新作答',
                ) ?? null
              );
            };
            const relocateSubmitted = (): Element =>
              this.v3Parser
                .collectGroups(doc)
                .find((item) => this.v3Parser.groupKey(item.element, item.type) === redoKey)
                ?.element ?? group.element;
            let liveGroupEl = group.element;
            let redoBtn = findRedoIn(liveGroupEl);
            // 批量刚进页时，已提交题组可能先出现「查看答案/已提交」或转圈态，
            // 「重新作答」按钮与得分延迟 1–3 秒才挂载。不能在第 0ms 静默跳过。
            if (
              (!redoBtn ||
                Boolean(liveGroupEl.querySelector('.ant-spin-spinning')) ||
                readGroupScore(liveGroupEl) === null) &&
              groupRenderTimeoutMs > 0
            ) {
              try {
                liveGroupEl.scrollIntoView?.({ block: 'center' });
              } catch {
                // ignore
              }
              const readyStart = this.now();
              const readyBudget = Math.max(groupRenderTimeoutMs, 6000);
              while (!this._stop(signal) && this.now() - readyStart < readyBudget) {
                if (redoBtn && !liveGroupEl.querySelector('.ant-spin-spinning')) break;
                await this.sleepFn(250);
                liveGroupEl = relocateSubmitted();
                if (!this.v3Parser.groupSubmitted(liveGroupEl)) {
                  this._processedGroups.delete(redoKey);
                  reopenedAny = true;
                  break;
                }
                redoBtn = findRedoIn(liveGroupEl);
              }
              if (reopenedAny && !this.v3Parser.groupSubmitted(liveGroupEl)) {
                group.element = liveGroupEl;
                continue;
              }
            }
            group.element = liveGroupEl;
            const minThreshold = effectiveScoreThreshold(
              this.config.score_threshold ?? 80,
              [targetRange[0], targetRange[1]],
              {
                isRecordOrSubjective: group.kind === 'record' || group.kind === 'text',
                recordScoreThreshold: this.config.record_score_threshold ?? 60,
              },
            );
            // 只读本题组自己的得分。分数已达标的题组一律不重做（即使处于低分重做流程），
            // 避免把已经 100 分的题组重置。
            const existingScore = readGroupScore(group.element);
            retriedSubmitted.add(redoKey);
            if (existingScore !== null && existingScore >= minThreshold) {
              this._log(
                `题组得分 ${existingScore} 已达目标阈值 ${minThreshold}，跳过重新作答：${group.type}`,
                'info',
              );
              alreadyMetGroups += 1;
              continue;
            }
            if (!redoBtn) {
              this._log(
                `题组已提交${existingScore !== null ? `（当前得分 ${existingScore}）` : ''}但未找到「重新作答」按钮，无法重做：${group.type}`,
                'warning',
              );
              continue;
            }
            this._log(
              `题组已提交${existingScore !== null ? `（当前得分 ${existingScore}）` : ''}，自动点击「重新作答」：${group.type}`,
              'info',
            );
            const docWin = doc.defaultView ?? this._win ?? null;
            const clickRedo = (target: Element): void => {
              try {
                target.scrollIntoView?.({ block: 'center' });
              } catch {
                // ignore
              }
              safeClick(target, docWin);
            };
            clickRedo(redoBtn);
            let reclicked = false;
            let reopened = false;
            const waitStart = this.now();
            const reopenBudget = Math.max(groupRenderTimeoutMs, 0) > 0 ? 8000 : 5000;
            while (!this._stop(signal) && this.now() - waitStart < reopenBudget) {
              await this.sleepFn(200);
              // 重做确认弹窗：antd 会把两个汉字渲染成「确 定」，必须去空格后再匹配
              const confirmBtn = [
                ...doc.querySelectorAll(
                  '.ant-modal-confirm-btns button, .ant-modal-footer button, ' +
                    '.ant-popover-buttons button, .ant-popconfirm-buttons button, [role="dialog"] button',
                ),
              ].find(
                (btn) =>
                  /^(?:确定|确认|重新作答|继续|确定重做|重做)$/.test(compactText(btn)) &&
                  !(btn as HTMLButtonElement).disabled,
              );
              if (confirmBtn) safeClick(confirmBtn, docWin);
              const latest =
                this.v3Parser
                  .collectGroups(doc)
                  .find((item) => this.v3Parser.groupKey(item.element, item.type) === redoKey)
                  ?.element ?? group.element;
              if (!this.v3Parser.groupSubmitted(latest)) {
                if (latest !== group.element) group.element = latest;
                reopened = true;
                break;
              }
              // 点击后 2.5s 仍无弹窗、仍是已提交状态：重新定位按钮再点一次
              if (!reclicked && !confirmBtn && this.now() - waitStart >= 2500) {
                reclicked = true;
                const again = findRedoIn(latest);
                if (again) clickRedo(again);
              }
            }
            if (reopened) {
              if (existingScore !== null) {
                reopenedPreviousScores.set(redoKey, existingScore);
              }
              this._processedGroups.delete(redoKey);
              reopenedAny = true;
            } else {
              reopenFailedGroups += 1;
              this._log(
                `点击「重新作答」后题组仍为已提交状态：${group.type}`,
                'warning',
              );
            }
          }
          if (reopenedAny) {
            idleReveals = 0;
            continue;
          }
        }
        const beforeCount = currentGroups.length;
        const last = [...selected].at(-1);
        try {
          last?.element.scrollIntoView({ block: 'end' });
        } catch {
          // ignore
        }
        await this.sleepFn(1200);
        const afterGroups = this.v3Parser.collectGroups(doc);
        if (afterGroups.length <= beforeCount) break;
        idleReveals = 0;
        continue;
      }
      if (!madeProgress) break;
      if (groupsProcessed >= maxGroups) break;
    }

    const uncompleted = skippedGroups + unparsedGroups;
    if (sawRejected) {
      return {
        outcome: 'rejected',
        groups: groupsProcessed,
        rejected: true,
        reason: uncompleted
          ? `另有 ${uncompleted} 个题目组未自动完成，保留未完成`
          : '部分题目组因正确率不足被平台拒绝提交',
      };
    }
    // 仅命中 skip_record_mode 的录音题组：Python 归为 `skipped_record`
    if (recordSkippedGroups > 0 && uncompleted === 0) {
      return {
        outcome: 'skipped_record',
        groups: groupsProcessed,
        rejected: false,
        reason: '录音题组已跳过',
      };
    }
    if (groupsProcessed === 0) {
      // 纯媒体任务（视频/音频播放完毕）算完成；否则绝不返回 done
      if (mediaCompleted && uncompleted === 0 && alreadyMetGroups === 0) {
        return { outcome: 'done', groups: 0 };
      }
      // 范围内题组都已提交且得分达标：视为已完成，而不是报「未找到可处理的题目组」
      if (alreadyMetGroups > 0 && reopenFailedGroups === 0 && uncompleted === 0) {
        this._log('当前任务题组均已提交且得分达标，无需重做', 'success');
        return {
          outcome: 'done',
          groups: 0,
          score: await this._scopedTaskScore(doc, scope, signal, 0),
        };
      }
      if (reopenFailedGroups > 0) {
        return {
          outcome: 'error',
          groups: 0,
          reason: '点击「重新作答」后题组未恢复为可作答状态',
        };
      }
      const currentScoped = scope.select<PublishGroupRef>(doc, this.v3Parser.collectGroups(doc)) ?? [];
      this._log(
        `当前任务未找到可处理题组（scope="${scope.title}", anchor=${scope.startAnchor || '(无)'}, scoped=${currentScoped.length}, placeholders=${placeholderCount}, wait=${groupRenderTimeoutMs}ms）`,
        'warning',
      );
      return {
        outcome: 'error',
        groups: 0,
        reason:
          '当前任务未找到可处理的题目组' +
          (uncompleted ? `（另有 ${uncompleted} 个题目组未自动完成）` : ''),
      };
    }
    if (uncompleted > 0) {
      return {
        outcome: 'error',
        groups: groupsProcessed,
        rejected: false,
        reason: `另有 ${uncompleted} 个题目组未自动完成，保留未完成`,
      };
    }
    return {
      outcome: 'done',
      groups: groupsProcessed,
      score: await this._scopedTaskScore(
        doc,
        scope,
        signal,
        groupRenderTimeoutMs,
        reopenedPreviousScores,
      ),
    };
  }

  /**
   * 只汇总当前任务范围内题组自带的得分（多题组取平均）。
   * 提交后分数可能延迟渲染（口语题 AI 评分更慢），真实浏览器中短轮询等待。
   * 重做场景下若读到的得分与重做前旧分完全一致，短等确认 DOM 已刷新为新分。
   * 范围内没有任何带分题组时返回 `null`（调用方不得再整页读分）。
   */
  private async _scopedTaskScore(
    doc: Document,
    scope: PublishTaskScope,
    signal: AbortSignal | undefined,
    waitMs: number,
    previousScores?: ReadonlyMap<string, number>,
  ): Promise<number | null> {
    const collect = (): {
      scores: number[];
      expected: number;
      hasRecord: boolean;
      staleCount: number;
    } => {
      const selected = scope.select<PublishGroupRef>(doc, this.v3Parser.collectGroups(doc)) ?? [];
      const scores: number[] = [];
      let expected = 0;
      let hasRecord = false;
      let staleCount = 0;
      for (const group of selected) {
        if (
          group.kind === 'skip' ||
          group.kind === 'unknown' ||
          group.kind === 'upload' ||
          group.kind === 'ai_oral' ||
          group.kind === 'discussion'
        ) {
          continue;
        }
        const score = readGroupScore(group.element);
        if (score !== null) {
          const key = this.v3Parser.groupKey(group.element, group.type);
          if (previousScores?.has(key) && previousScores.get(key) === score) {
            staleCount += 1;
          }
          scores.push(score);
          continue;
        }
        // 已提交且标注「计分」（非「不计分」）的题组应当会出现分数
        const tags = compactText(group.element.querySelector('[class*="titleTag"]'));
        const scored = tags ? tags.includes('计分') && !tags.includes('不计分') : true;
        if (scored && this.v3Parser.groupSubmitted(group.element)) {
          expected += 1;
          if (group.kind === 'record') hasRecord = true;
        }
      }
      return { scores, expected: expected + scores.length, hasRecord, staleCount };
    };
    let state = collect();
    if (waitMs > 0) {
      const budget = state.hasRecord ? 20000 : 4000;
      const staleBudget = 2500;
      const start = this.now();
      while (
        !this._stop(signal) &&
        ((state.scores.length < state.expected && this.now() - start < budget) ||
          (state.staleCount > 0 && this.now() - start < staleBudget))
      ) {
        await this.sleepFn(300);
        state = collect();
      }
    }
    if (!state.scores.length) return null;
    const average = state.scores.reduce((sum, value) => sum + value, 0) / state.scores.length;
    return Math.round(average * 10) / 10;
  }

  // ----------------------------------------------------------------------- //
  // 单元测试
  // ----------------------------------------------------------------------- //

  private _quizIframe(doc: Document): HTMLIFrameElement | null {
    return doc.querySelector('iframe[src*="/learner/testing/"]') as HTMLIFrameElement | null;
  }

  private _quizBodyText(doc: Document | null): string {
    if (!doc?.body) return '';
    return String(doc.body.innerText ?? doc.body.textContent ?? '');
  }

  /** 三阶段打开单元测试 iframe：acknowledge → iframe → 题组渲染（15s / 15s / 20s）。 */
  private async _openQuizDocument(
    doc: Document,
    link: Element | null,
    options: SolveQuizOptions,
  ): Promise<Document | null> {
    if (options.quizDocument) return options.quizDocument;
    const signal = options.signal ?? this._signal;
    const pollMs = Math.max(20, Math.trunc(options.quizPollMs ?? 100));
    const ackTimeout = Math.max(0, options.ackTimeoutMs ?? 15000);
    const iframeTimeout = Math.max(0, options.iframeTimeoutMs ?? 15000);
    const groupsTimeout = Math.max(0, options.groupsTimeoutMs ?? 20000);
    const docWin = doc.defaultView ?? this._win;
    const existingIframe = this._quizIframe(doc);
    const alreadyOpen = Boolean(existingIframe && isReallyVisible(existingIframe, docWin));
    let iframe: HTMLIFrameElement | null = alreadyOpen ? existingIframe : null;

    if (!iframe) {
      if (!link) return null;
      const clickCover = (): void => {
        const target = link.querySelector('[class*="coverContainer"]') ?? link;
        try {
          target.scrollIntoView?.({ block: 'center' });
        } catch {
          // ignore
        }
        safeClick(target, docWin);
      };
      clickCover();
      let coverClicks = 1;
      let lastCoverClickAt = this.now();

      // 阶段 1（对齐 Python WebDriverWait）：先等 acknowledge 弹窗或测试 iframe 两者之一出现，
      // 绝不在第 0ms 弹窗尚未渲染时提前跳出；见到 acknowledge 后点击它。
      // 批量刚进页时封面可能刚挂载尚未绑定点击事件，若 2.5s 无反应自动重试点击封面。
      const ackStart = this.now();
      const ackAttempts = Math.max(1, Math.ceil(ackTimeout / pollMs) + 1);
      let lastAckClickAt = -Infinity;
      let ackClicked = false;
      for (let attempt = 0; ; attempt += 1) {
        if (this._stop(signal)) return null;
        const foundIframe = this._quizIframe(doc);
        if (foundIframe) break;
        const acknowledge = doc.querySelector('[class*="acknowledge_btn__"]');
        if (acknowledge) {
          const now = this.now();
          if (!ackClicked || now - lastAckClickAt >= 500) {
            safeClick(acknowledge, docWin);
            ackClicked = true;
            lastAckClickAt = now;
          }
          // 已点击测试须知确认按钮，进入阶段 2 等待测试 iframe 挂载
          break;
        }
        if (!ackClicked && coverClicks < 5 && this.now() - lastCoverClickAt >= 2500) {
          clickCover();
          coverClicks += 1;
          lastCoverClickAt = this.now();
        }
        if (attempt >= ackAttempts || this.now() - ackStart >= ackTimeout) break;
        try {
          await this.sleepFn(pollMs);
        } catch {
          return null;
        }
      }

      // 阶段 2：等待 iframe 出现；若弹窗晚到或需二次确认，期间继续兜底点击 acknowledge / 封面。
      const iframeStart = this.now();
      const iframeAttempts = Math.max(1, Math.ceil(iframeTimeout / pollMs) + 1);
      for (let attempt = 0; ; attempt += 1) {
        if (this._stop(signal)) return null;
        iframe = this._quizIframe(doc);
        if (iframe) break;
        const acknowledge = doc.querySelector('[class*="acknowledge_btn__"]');
        if (acknowledge && this.now() - lastAckClickAt >= 500) {
          safeClick(acknowledge, docWin);
          ackClicked = true;
          lastAckClickAt = this.now();
        } else if (!ackClicked && coverClicks < 6 && this.now() - lastCoverClickAt >= 2500) {
          clickCover();
          coverClicks += 1;
          lastCoverClickAt = this.now();
        }
        if (attempt >= iframeAttempts || this.now() - iframeStart >= iframeTimeout) break;
        try {
          await this.sleepFn(pollMs);
        } catch {
          return null;
        }
      }
      if (!iframe) {
        this._log(
          `单元测试 iframe 未在预期时间内出现（ackClicked=${ackClicked}），保留未完成`,
          'error',
        );
        return null;
      }
    }

    const readLiveFrameDoc = (): { doc: Document | null; win: Window | null } => {
      const liveIframe = this._quizIframe(doc) ?? iframe!;
      let liveDoc: Document | null = null;
      let liveWin: Window | null = null;
      try {
        liveDoc = liveIframe.contentDocument;
      } catch {
        liveDoc = null;
      }
      try {
        liveWin = liveIframe.contentWindow;
      } catch {
        liveWin = null;
      }
      return { doc: liveDoc, win: liveWin };
    };

    const handleCrossOrigin = async (frameWin: Window | null): Promise<null> => {
      if (frameWin && options.onCrossOriginQuizFrame) {
        this._log('单元测试 iframe 跨域，切换到 FrameBridge 通道');
        try {
          const ok = await options.onCrossOriginQuizFrame(frameWin);
          if (ok) {
            this._quizFrameHandled = true;
            return null;
          }
        } catch (error) {
          this._log(
            `跨域单元测试桥接失败：${error instanceof Error ? error.message : String(error)}`,
            'error',
          );
        }
        return null;
      }
      this._log('单元测试 iframe 跨域且未提供桥接通路，保留未完成', 'error');
      return null;
    };

    const initial = readLiveFrameDoc();
    if (!initial.doc) {
      // 阶段 2b：跨域 iframe → 通过 FrameBridgeHost 调子 iframe 的 solvePublishQuiz。
      return handleCrossOrigin(initial.win);
    }

    // 阶段 3：等待题组渲染或已有成绩。
    // 关键：同源 iframe 刚挂载时 contentDocument 往往是初始空 about:blank，
    // 待 /learner/testing/ 加载完毕浏览器会替换为全新 Document 实例。
    // 每次轮询都必须重新读取 iframe.contentDocument，绝不能死守旧引用。
    let frameDoc: Document = initial.doc;
    const groupsStart = this.now();
    const groupAttempts = Math.max(1, Math.ceil(groupsTimeout / pollMs) + 1);
    let firstGroupSeenAt = -1;
    let lastGroupCount = 0;
    let stableCount = 0;
    for (let attempt = 0; ; attempt += 1) {
      if (this._stop(signal)) return frameDoc;
      const live = readLiveFrameDoc();
      if (!live.doc) {
        return handleCrossOrigin(live.win);
      }
      frameDoc = live.doc;
      const bodyText = this._quizBodyText(frameDoc);
      if (/最终得分|再次作答/.test(bodyText)) {
        return frameDoc;
      }
      const groupCount = frameDoc.querySelectorAll('[data-ipublish-question-group-type]').length;
      if (groupCount > 0) {
        const hasCard = /答题卡共计\s*\d+\s*题/.test(bodyText);
        if (!isLayoutAvailable(frameDoc.defaultView)) {
          return frameDoc;
        }
        const spinning = Boolean(frameDoc.querySelector('.ant-spin-spinning'));
        const firstGroup = frameDoc.querySelector(
          '[data-ipublish-question-group-type]:not([data-ipublish-question-group-type="rich_text_read_group"])',
        );
        const firstGroupReady =
          !spinning &&
          Boolean(
            firstGroup?.querySelector(
              '[data-option-value], [class*="strongItem"], [class*="answer_option"], ' +
                'input:not([type="hidden"]), textarea, span[data-dig-empty-id], [role="radio"], [role="combobox"]',
            ),
          );
        if (firstGroupSeenAt < 0) firstGroupSeenAt = this.now();
        if (groupCount === lastGroupCount) {
          stableCount += 1;
        } else {
          lastGroupCount = groupCount;
          stableCount = 1;
        }
        const settleElapsed = this.now() - firstGroupSeenAt;
        if ((hasCard && firstGroupReady && stableCount >= 2) || settleElapsed >= 4500) {
          return frameDoc;
        }
      }
      if (attempt >= groupAttempts || this.now() - groupsStart >= groupsTimeout) {
        if (groupCount > 0) return frameDoc;
        this._log('单元测试题组未在预期时间内渲染，继续按当前内容处理', 'warning');
        return frameDoc;
      }
      try {
        await this.sleepFn(pollMs);
      } catch {
        return frameDoc;
      }
    }
  }

  private _quizConfirmButton(doc: Document | null): Element | null {
    if (!doc) return null;
    try {
      return (
        [...doc.querySelectorAll('button, span, [role="button"]')].find((element) =>
          /^(?:确\s*定|确定)$/.test(cleanSubmitText(element)),
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  /** 提交后轮询确认弹窗：quizDoc → parent.document → 外壳文档 → 外部回调。 */
  private async _confirmQuizSubmit(
    quizDoc: Document,
    options: SolveQuizOptions,
  ): Promise<boolean> {
    const timeout = Math.max(0, options.confirmTimeoutMs ?? 10000);
    const pollMs = Math.max(20, Math.trunc(options.quizPollMs ?? 100));
    const maxAttempts = Math.max(1, Math.ceil(timeout / pollMs) + 1);
    const start = this.now();
    let parentDoc: Document | null = null;
    try {
      parentDoc = quizDoc.defaultView?.parent?.document ?? null;
    } catch {
      parentDoc = null;
    }
    for (let attempt = 0; ; attempt += 1) {
      // 提交后直接出分（无确认弹窗）也算成功。
      if (/最终得分/.test(this._quizBodyText(quizDoc))) return true;
      for (const candidate of [quizDoc, parentDoc, this._doc]) {
        const button = this._quizConfirmButton(candidate);
        if (!button) continue;
        safeClick(button, candidate?.defaultView ?? this._win);
        try {
          await this.sleepFn(pollMs);
        } catch {
          return true;
        }
        return true;
      }
      if (options.confirmInParent) {
        try {
          if (await options.confirmInParent()) return true;
        } catch {
          // 父文档回调失败不阻断后续轮询
        }
      }
      if (attempt >= maxAttempts || this.now() - start >= timeout) return false;
      try {
        await this.sleepFn(pollMs);
      } catch {
        return false;
      }
    }
  }

  private _quizGroups(doc: Document, scope?: PublishTaskScope | null): PublishGroupRef[] {
    const groups = this.v3Parser.collectGroups(doc);
    if (!scope) return groups;
    return scope.select<PublishGroupRef>(doc, groups) ?? [];
  }

  /** 单元测试：预扫描 → 逐组作答 → `答题卡共计 N 题 N/N` 校验 → 提交。 */
  async solvePublishQuizInDocument(options: SolveQuizOptions = {}): Promise<boolean> {
    this.lastQuizOutcome = null;
    this._quizFrameHandled = false;
    this._playedMediaElements.clear();
    this._transcribedMediaUrls.clear();
    const retryHint = this._retryHintFor(options);
    const doc = resolveDocument(options.doc ?? this._doc, options.win ?? this._win);
    if (!doc) {
      this.lastQuizOutcome = 'failed';
      return false;
    }
    const signal = options.signal ?? this._signal;
    const links = (() => {
      const all = [...doc.querySelectorAll('[data-lexical-node-type="quiz-paper-link"]')];
      if (!options.scope) return all;
      const scoped = options.scope.select(doc, all.map((element) => ({ element })));
      if (scoped === null) return [];
      return scoped.map((item) => item.element);
    })();
    const openQuizIframe = this._quizIframe(doc);
    const hasOpenQuizIframe = Boolean(
      openQuizIframe && isReallyVisible(openQuizIframe, doc.defaultView ?? this._win),
    );
    if (!links.length && !options.publishQuiz && !hasOpenQuizIframe) {
      this._log('当前任务没有单元测试链接');
      return false;
    }
    if (links.length > 1 && !hasOpenQuizIframe) {
      this._log('当前任务包含多个测试，请手动处理', 'warning');
      return false;
    }
    // AI 不可用：不得点击任何链接。
    if (!this._aiEnabled()) {
      this._log('单元测试需要 AI 作答，但未配置 AI 接口，跳过该任务', 'warning');
      this.lastQuizOutcome = 'skipped_no_ai';
      return false;
    }

    const directQuizDocument =
      Boolean(options.quizDocument) || (options.publishQuiz && !links.length && !hasOpenQuizIframe);
    const quizDoc = directQuizDocument
      ? (options.quizDocument ?? doc)
      : await this._openQuizDocument(doc, links[0] ?? null, options);
    if (!quizDoc) {
      if (this._quizFrameHandled) {
        this._log('跨域单元测试已由子 iframe 完成', 'success');
        this.lastQuizOutcome = 'done';
        return true;
      }
      this._log('无法进入单元测试 iframe，保留未完成', 'error');
      this.lastQuizOutcome = 'failed';
      return false;
    }
    const sameDocument = quizDoc === doc;
    const quizWin = quizDoc.defaultView ?? this._win;
    const quizParser =
      !sameDocument && !this._customV3Parser && quizDoc.defaultView
        ? new PublishQuestionParser({
            win: quizDoc.defaultView,
            doc: quizDoc,
            log: this._log,
            sleepFn: this.sleepFn,
            now: this.now,
          })
        : this.v3Parser;
    const quizExecutor =
      !sameDocument && !this._customV3Executor && quizDoc.defaultView
        ? new PublishAnswerExecutor({
            win: quizDoc.defaultView,
            doc: quizDoc,
            log: this._log,
            sleepFn: this.sleepFn,
            now: this.now,
            signal: this._signal,
            config: this.config,
            synthesizer: this.synthesizer,
          })
        : this.v3Executor;

    this._populateVocabulary(quizDoc);
    const bodyText = this._quizBodyText(quizDoc);
    if (/最终得分|再次作答/.test(bodyText)) {
      this._log('单元测试已有成绩，保留现状');
      return true;
    }

    // 独立单元测试 iframe 文档与外层课本 URL/锚点无关，绝不用外层章节 scope 过滤试卷题组
    const groups =
      directQuizDocument || !sameDocument
        ? quizParser.collectGroups(quizDoc)
        : this._quizGroups(quizDoc, options.scope);
    if (!groups.length) {
      this._log('单元测试未找到可解析的题组，保留未完成', 'error');
      this.lastQuizOutcome = 'failed';
      return false;
    }
    this._log(`已进入单元测试，共识别到 ${groups.length} 个题组，开始预扫描与作答…`);
    // ---- 预扫描：任何不支持/空位数不符 → 零 AI、零执行 ----
    for (const group of groups) {
      if (group.kind === 'skip') continue;
      if (!ALLOWED_QUIZ_KINDS.has(group.kind)) {
        this._log(`单元测试暂不支持题型：${group.type}`, 'warning');
        return false;
      }
      const questions = quizParser.parseGroup(group);
      if (group.kind !== 'link_match') {
        const nodes = topLevelQuestionNodes(group.element).length;
        if (nodes && questions.length !== nodes) {
          this._log(`小题数不符：${group.type}（${questions.length}/${nodes}）`, 'warning');
          return false;
        }
      }
      if (group.kind === 'fill') {
        for (const question of questions) {
          const blanks = question.banked_blanks?.length ?? 0;
          const inputs = question.actual_inputs ?? 0;
          if (blanks && inputs && blanks !== inputs) {
            this._log(`空位数不符：${group.type}（${blanks}/${inputs}）`, 'warning');
            return false;
          }
        }
      }
      if (quizParser.hasExistingAnswer(group.element, group.kind)) {
        this._log(`单元测试题组已有作答，停止：${group.type}`, 'warning');
        return false;
      }
    }

    let activePassages: string[] = [];
    const maxGroups = Math.max(1, Math.min(80, options.maxGroups ?? 80));
    let processed = 0;
    const answerableGroups: Array<{ group: PublishGroupRef; key: string; passages: string[] }> = [];

    const solveSingleQuizGroup = async (
      targetGroup: PublishGroupRef,
      groupKey: string,
      passages: readonly string[],
      groupIndex: number,
    ): Promise<boolean> => {
      const relocateQuizGroup = (): PublishGroupRef => {
        const live = quizParser
          .collectGroups(quizDoc)
          .find((item) => quizParser.groupKey(item.element, item.type) === groupKey);
        return live ?? targetGroup;
      };
      let currentGroup = targetGroup.element.isConnected ? targetGroup : relocateQuizGroup();
      try {
        currentGroup.element.scrollIntoView?.({ block: 'center' });
      } catch {
        // ignore
      }
      await this._revealGroup(currentGroup.element, quizExecutor);
      if (currentGroup.kind === 'link_match') {
        const ready = await quizParser.waitLinkNodes(
          currentGroup.element,
          options.linkNodeTimeoutMs ?? 12000,
          options.linkNodePollMs ?? 300,
          signal,
        );
        if (!ready) this._log('连线题节点文本未在超时内全部渲染，保留空节点占位继续', 'warning');
      }
      let questions = quizParser.parseGroup(currentGroup);
      if (!questions.length) return true;
      this.aiClient?.forceReset?.('单元测试题组');
      for (const passage of passages) this.aiClient?.addPassageIfNew?.(passage);
      const direction = quizParser.groupDirection(currentGroup.element);
      if (currentGroup.kind === 'dropdown') {
        await this._peekDropdownInto(questions, currentGroup.element, quizExecutor);
      }
      const mediaError = await this._prepareGroupMedia(currentGroup.element, {
        skipTranscription: false,
        signal,
      });
      if (mediaError) {
        this._log(mediaError, 'error');
        return false;
      }
      const prompt = this._withRetryHint(
        this.promptBuilder.buildGroupPrompt(
          questions,
          direction,
          currentGroup.type,
          currentGroup.kind,
          { materialCount: this._materialCount(retryHint) },
        ),
        retryHint,
      );
      const answer = await this.aiClient?.ask(prompt, {
        stopRequested: () => this._stop(signal),
      });
      if (!answer) return false;
      const prepared = preparePublishAnswers(questions, answer);
      let answers = prepared.map(([, value]) => value);
      if (this.accuracy.enabled) {
        const applied = this.accuracy.applyToItems(
          questions.map((question, index) => [question, answers[index] ?? ''] as const),
          { enforceSubmitFloor: true },
        );
        answers = applied[0];
      }
      let ok = await quizExecutor.executeGroup(currentGroup, questions, answers, { signal });
      if (!ok && !this._stop(signal)) {
        // 刚进单元测试时 React 可能正在重渲染首题，短等后重新定位题组并重试一次
        this._log(
          `单元测试第 ${groupIndex + 1} 题组（${currentGroup.type}）首次作答未生效，重定位重试…`,
          'warning',
        );
        try {
          await this.sleepFn(600);
        } catch {
          return false;
        }
        currentGroup = relocateQuizGroup();
        try {
          currentGroup.element.scrollIntoView?.({ block: 'center' });
        } catch {
          // ignore
        }
        questions = quizParser.parseGroup(currentGroup);
        if (questions.length) {
          ok = await quizExecutor.executeGroup(currentGroup, questions, answers, { signal });
        }
      }
      if (!ok) {
        this._log(
          `单元测试第 ${groupIndex + 1} 题组作答失败（${currentGroup.type}）`,
          'error',
        );
      }
      return ok;
    };

    for (let idx = 0; idx < groups.length; idx += 1) {
      const group = groups[idx];
      if (this._stop(signal)) return false;
      if (group.kind === 'skip') {
        if (group.type === 'translation_group') {
          activePassages = [];
        } else {
          const collected = quizParser.collectPassages([group]);
          if (collected.length) activePassages = collected;
        }
        continue;
      }
      if (!ALLOWED_QUIZ_KINDS.has(group.kind)) return false;
      if (group.type === 'translation_group') activePassages = [];
      if (processed >= maxGroups) break;
      const key = quizParser.groupKey(group.element, group.type);
      const groupPassages = [...activePassages];
      answerableGroups.push({ group, key, passages: groupPassages });
      const ok = await solveSingleQuizGroup(group, key, groupPassages, idx);
      if (!ok) return false;
      processed += 1;
    }

    // 主动同步所有已填文本框/聚焦元素的 blur/change 事件，促发 React 更新答题卡计数
    const flushQuizInputs = (): void => {
      try {
        (quizDoc.activeElement as HTMLElement | null)?.blur?.();
      } catch {
        // ignore
      }
      for (const field of quizDoc.querySelectorAll('textarea, input:not([type="hidden"])')) {
        const value = String((field as HTMLTextAreaElement).value ?? '').trim();
        if (!value) continue;
        try {
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));
          field.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        } catch {
          // ignore
        }
      }
    };

    const readQuizCard = (): { total: number; done: number; expected: number } | null => {
      const text = String(quizDoc.body?.innerText ?? quizDoc.body?.textContent ?? '');
      const strict = /答题卡共计\s*(\d+)\s*题\s*(\d+)\s*\/\s*(\d+)/.exec(text);
      if (strict) {
        return {
          total: Number(strict[1]),
          done: Number(strict[2]),
          expected: Number(strict[3]),
        };
      }
      const alt = /(?:答题卡|已答|已做|已完成)[^\d\n]{0,12}(\d+)\s*\/\s*(\d+)/.exec(text);
      if (alt) {
        const done = Number(alt[1]);
        const total = Number(alt[2]);
        return { total, done, expected: total };
      }
      return null;
    };

    flushQuizInputs();
    let cardState = readQuizCard();
    const isCardComplete = (state: { total: number; done: number; expected: number } | null): boolean =>
      Boolean(state && state.total > 0 && state.total === state.done && state.done === state.expected);

    // 真实浏览器中 React 更新最后一题的答题卡计数可能有 300–2000ms 延迟；短轮询等待同步
    if (cardState && !isCardComplete(cardState) && isRealBrowserEnv(quizWin)) {
      const waitPoll = Math.max(100, Math.min(300, Math.trunc(options.quizPollMs ?? 250)));
      const syncStart = this.now();
      let repairedMissing = false;
      while (!this._stop(signal) && this.now() - syncStart < 5000) {
        await this.sleepFn(waitPoll);
        cardState = readQuizCard();
        if (isCardComplete(cardState)) break;
        if (!repairedMissing && this.now() - syncStart >= 1500) {
          repairedMissing = true;
          const liveGroups = quizParser.collectGroups(quizDoc);
          let retriedAny = false;
          for (let i = 0; i < answerableGroups.length; i += 1) {
            const item = answerableGroups[i];
            const live =
              liveGroups.find((g) => quizParser.groupKey(g.element, g.type) === item.key) ??
              item.group;
            if (!quizParser.hasExistingAnswer(live.element, live.kind)) {
              this._log(
                `答题卡显示 ${cardState?.done}/${cardState?.total}，自动补答未生效题组：${live.type}`,
                'warning',
              );
              await solveSingleQuizGroup(live, item.key, item.passages, i);
              retriedAny = true;
            }
          }
          if (retriedAny) flushQuizInputs();
        }
      }
    }

    if (!cardState) {
      // 随堂小测验（如 Activating subject knowledge）可能没有右侧「答题卡共计 N 题」栏：
      // 仅当全部可作答题组都已执行且在 DOM 上均检出已有作答时才允许继续提交。
      const liveGroups = quizParser.collectGroups(quizDoc);
      const allAnsweredInDom =
        processed > 0 &&
        answerableGroups.length === processed &&
        answerableGroups.every((item) => {
          const live =
            liveGroups.find((g) => quizParser.groupKey(g.element, g.type) === item.key) ??
            item.group;
          return quizParser.hasExistingAnswer(live.element, live.kind);
        });
      if (!allAnsweredInDom) {
        this._log('无法确认答题卡完成情况，不提交', 'error');
        this.lastQuizOutcome = 'failed';
        return false;
      }
      this._log(`未检测到答题卡计数栏，但全部 ${processed} 个题组已确认作答，继续提交`, 'info');
    } else if (!isCardComplete(cardState)) {
      this._log(`答题卡未完成（${cardState.done}/${cardState.total}），不提交`, 'error');
      return false;
    }

    const submitCandidates = [...quizDoc.querySelectorAll('span, button, [role="button"]')].filter(
      (element) => cleanSubmitText(element) === '提交',
    );
    const submit = submitCandidates.at(-1);
    if (!submit) {
      this._log('未找到单元测试提交按钮', 'error');
      return false;
    }
    safeClick(submit, quizWin);
    const confirmed = await this._confirmQuizSubmit(quizDoc, options);
    if (!confirmed && !/最终得分/.test(this._quizBodyText(quizDoc))) {
      this._log('单元测试提交后未找到确认按钮，保留未完成', 'error');
      this.lastQuizOutcome = 'failed';
      return false;
    }

    const timeout = Math.max(100, options.quizTimeoutMs ?? 30000);
    const pollMs = Math.max(20, Math.trunc(options.quizPollMs ?? 100));
    const start = this.now();
    for (;;) {
      if (this._stop(signal)) return false;
      const text = this._quizBodyText(quizDoc);
      if (text.includes('最终得分')) {
        this._log('单元测试提交完成', 'success');
        this.lastQuizOutcome = 'done';
        return true;
      }
      if (this.now() - start >= timeout) {
        this._log('单元测试等待最终得分超时，保留未完成', 'error');
        return false;
      }
      await this.sleepFn(pollMs);
    }
  }

  private _buildOralScoopPrompt(question: PublishQuestion, direction = ''): string {
    const text = String(question.text ?? '').trim().slice(0, 900);
    return [
      '【口语逐句口述】请根据题目中的中文括注/要求，写出一句可以直接朗读的英文。',
      `【题目】${text}`,
      direction ? `【题目指示】${String(direction).trim().slice(0, 400)}` : '',
      '【输出要求】只输出英文句子，不要中文、不要引号、不要序号、不要 markdown。',
      '句子要短、口语化，句首大写，结尾带标点。',
    ]
      .filter(Boolean)
      .join('\n');
  }
}

function cleanSubmitText(element: Element): string {
  return String(element.textContent ?? '')
    .replace(/\s+/g, '')
    .trim();
}

// 让 `answerApiConvert` 对调用方可见（编排器外部也需要逐题型转换）。
export { answerApiConvert };
export type { OfficialAnswerProvider, PublishQuestion, PublishGroupRef };
