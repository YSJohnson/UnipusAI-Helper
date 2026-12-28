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
  findNextHeaderTab,
  findNextPageButton,
  findVisibleSubmitButton,
  generateQuestionsSignature,
  PublishTaskScope,
  resetSubmitMonitor,
  readMonitor,
  waitForSubmitComplete,
} from '../browser/navigator';
import {
  isReallyVisible,
  isLayoutAvailable,
  readPageScore,
  readPublishGroupScore,
  readPublishGroupsAnalysis,
  readPublishGroupsScore,
  readSubmittedAverageScore,
  resolveDocument,
  safeClick,
} from '../browser/domUtils';
import { dismissKnownPopups, withOpenCapture } from '../browser/bootstrap';
import {
  activateViewportVideoComponent,
  attrOf,
  ensureMediaElement,
  groupMediaWrappers,
  mediaSrcOf,
  playGroupMaterial,
  playMediaElement,
  playTaskMedia,
  type LazyVideoActivationResult,
  type MediaActivationContext,
  type MediaPlaybackOptions,
} from './mediaActivation';
import {
  bandContentBlocks,
  bandElementsInScope,
  completeSectionProgressPass,
  findScopeAnchor,
  layoutNearEndReached,
  scopeEndElement,
  sleepInterruptibly,
  stepScrollScopeForLazy,
  type ReadingProgressContext,
  type SectionProgressOptions,
  type SectionProgressResult,
} from './readingProgress';

export { activateViewportVideoComponent, type LazyVideoActivationResult };
import { findPublishIframe, findUnitTestIframe } from '../browser/playerDetect';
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
import * as slicedEditorContentModule from './slicedEditorContent';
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
import { answerScript, parseSpeakingDecision, recordingLimit, scriptTarget } from './speaking/intent';
import {
  completeBlankSpeakingLines,
  hasBlankPlaceholder,
  isPlainTextRecordQuestion,
  recordItemCountOf,
  validateRecordOfficialScripts,
} from './speaking/blankSpeaking';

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
  readonly enabled?: boolean;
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
  /** 可选纯文本拉取器（用于拉取视频内置 `.vtt`/`.srt` 字幕；测试可注入）。 */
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
  /** 检测到单元测试跨域 iframe（`#backlayer iframe` / `uexercise.unipus.cn`）时的委托回调。 */
  onUnitTestFrame?: (frame: HTMLIFrameElement, doc: Document) => Promise<SolveV2Result | null>;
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
  /** 阅读正文每批连续可见驻留目标时长（默认 62000ms，平台结算阈值约 60000ms；仅作用域有正文时生效）。 */
  readingDwellMs?: number;
  /** 阅读驻留轮询间隔（默认 1000ms，同时决定取消检查粒度上限）。 */
  readingPollMs?: number;
  /** 阅读结算后 finishNode / 平台上报确认窗口上限（默认 8000ms，观察到请求完成并静默可提前退出）。 */
  readingConfirmTimeoutMs?: number;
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
  /** 作用域内题组的得分（`null` 表示作用域内无分，不能回退到整页读分）。 */
  score?: number | null;
  /** 作用域内题组的答案解析。 */
  analysis?: string;
  /** 本地已执行进度动作但需由平台学习记录确认后才能标记任务完成。 */
  platformUnconfirmed?: boolean;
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

/** 从 `data-subtitle-array` 中提取官方字幕地址（仅接受明确的 WebVTT / SRT 项，不回退普通附件）。 */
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
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).fileUrl === 'string',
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
        const type = String(item.fileType ?? '').toLowerCase();
        const url = String(item.fileUrl ?? '').toLowerCase();
        return suffix === 'srt' || type.includes('srt') || /\.srt(?:$|[?#])/i.test(url);
      });
    return preferred ? String(preferred.fileUrl ?? '').trim() : '';
  } catch {
    return '';
  }
}

const SUBTITLE_TIMESTAMP_RE =
  /^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}(?:\s|$)/;

/**
 * 清洗 WebVTT / SRT 字幕为纯文本稿（去除时间轴、序号、头信息与标签）。
 * 严格校验字幕格式：拒绝 HTML 文档且要求至少存在 1 条合法时间轴（`-->`），
 * 仅提取时间轴之后的 cue 正文，防止 HTTP 200 的 HTML 提示页被误当字幕注入上下文。
 */
export function parseSubtitleText(raw: string): string {
  const source = String(raw ?? '').replace(/^\uFEFF/, '');
  const trimmedHead = source.trimStart();
  if (!trimmedHead) return '';
  if (
    /^(?:<!doctype\b|<html\b|<head\b|<body\b|<\?xml\b)/i.test(trimmedHead) ||
    /<(?:html|head|body|title|script|style)\b/i.test(source)
  ) {
    return '';
  }
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let inNote = false;
  let inCue = false;
  let timestampCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      inNote = false;
      inCue = false;
      continue;
    }
    if (inNote) continue;
    if (/^WEBVTT\b/i.test(trimmed)) continue;
    if (/^(?:NOTE|STYLE|REGION)\b/i.test(trimmed)) {
      inNote = true;
      inCue = false;
      continue;
    }
    if (/^(?:Kind|Language)\s*:/i.test(trimmed)) continue;
    if (SUBTITLE_TIMESTAMP_RE.test(trimmed)) {
      timestampCount += 1;
      inCue = true;
      continue;
    }
    if (!inCue) continue;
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
  if (timestampCount === 0) return '';
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function normalizeConfig(config: Partial<UserConfig> | UserConfig | undefined): UserConfig {
  return { ...DEFAULT_CONFIG, ...(config ?? {}) } as UserConfig;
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

function compactText(element: Element | null | undefined): string {
  return String(element?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

interface V2PageTurnSnapshot {
  progressWidth: string;
  directions: string;
  typeList: string;
  firstEl: Element | null;
  firstInput: Element | null;
  hasPrevBtn: boolean;
  hasSubmitBtn: boolean;
  questionIds: string;
  optionKey: string;
  stems: string[];
  hasTextInputType: boolean;
}

function stableQuestionIdOf(question: Question): string {
  const el = question.element as Element | null | undefined;
  if (!el) return '';
  for (const attrName of ['data-question-id', 'data-qid', 'data-id', 'data-q', 'data-item-id', 'id']) {
    const val = String(el.getAttribute(attrName) ?? '').trim();
    if (val) return `${attrName}=${val}`;
  }
  const nested = el.querySelector('[data-question-id], [data-qid], [data-q], [data-id], [data-item-id]');
  if (nested) {
    for (const attrName of ['data-question-id', 'data-qid', 'data-q', 'data-id', 'data-item-id']) {
      const val = String(nested.getAttribute(attrName) ?? '').trim();
      if (val) return `${attrName}=${val}`;
    }
  }
  return '';
}

function isMinorInlineInsertion(prev: string, next: string): boolean {
  if (!prev || !next || next.length <= prev.length) return false;
  const delta = next.length - prev.length;
  if (delta > 24) return false;
  let prefixLen = 0;
  while (prefixLen < prev.length && prev.charCodeAt(prefixLen) === next.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < prev.length - prefixLen &&
    prev.charCodeAt(prev.length - 1 - suffixLen) === next.charCodeAt(next.length - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }
  return prefixLen + suffixLen >= prev.length;
}

function captureV2PageSnapshot(
  doc: Document,
  questions: readonly Question[],
): V2PageTurnSnapshot {
  const progressEl = doc.querySelector('.comp-question-progress .percent') as HTMLElement | null;
  const progressWidth = String(progressEl?.style?.width ?? '').trim();
  const directions = extractDirectionsFromPage(doc);
  const typeNames = questions.map((question) => questionTypeName(question));
  const typeList = typeNames.join(',');
  const firstEl = (questions[0]?.element as Element | null) ?? null;
  const firstInput =
    firstEl?.querySelector?.('input, textarea') ??
    doc.querySelector('.layoutBody-container input, .layoutBody-container textarea') ??
    null;
  const hasPrevBtn = Array.from(doc.querySelectorAll('button, a')).some((node) => {
    if (!isReallyVisible(node, doc.defaultView)) return false;
    const label = compactText(node);
    return label === '上一题' || label === '上一页';
  });
  const hasSubmitBtn = Boolean(findVisibleSubmitButton(doc));
  const questionIds = questions.map((question) => stableQuestionIdOf(question)).filter(Boolean).join('|');
  const optionKey = questions
    .map((question) =>
      (question.options ?? [])
        .map(
          (option) =>
            `${String(option.letter ?? '').trim()}:${String(option.text ?? '').replace(/\s+/g, ' ').trim()}`,
        )
        .join('||'),
    )
    .join('###');
  const stems = questions.map((question) =>
    String(question.text ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  const hasTextInputType = typeNames.some((name) =>
    ['FILL_IN', 'BANKED_CLOZE', 'LISTENING_FILL_IN', 'TEXT', 'MY_VOICE_TEXT'].includes(name),
  );
  return {
    progressWidth,
    directions,
    typeList,
    firstEl,
    firstInput,
    hasPrevBtn,
    hasSubmitBtn,
    questionIds,
    optionKey,
    stems,
    hasTextInputType,
  };
}

function hasSubstantialPageTurn(
  prev: V2PageTurnSnapshot,
  now: V2PageTurnSnapshot,
): boolean {
  if (prev.progressWidth && now.progressWidth && prev.progressWidth !== now.progressWidth) {
    return true;
  }
  if (prev.firstEl && !prev.firstEl.isConnected) return true;
  if (prev.firstInput && !prev.firstInput.isConnected) return true;
  if (prev.typeList !== now.typeList) return true;
  if (prev.directions && now.directions && prev.directions !== now.directions) return true;
  if (prev.hasSubmitBtn !== now.hasSubmitBtn || prev.hasPrevBtn !== now.hasPrevBtn) return true;
  if (prev.questionIds && now.questionIds && prev.questionIds !== now.questionIds) return true;
  if (prev.optionKey !== now.optionKey) return true;
  if (prev.stems.length !== now.stems.length) return true;

  for (let index = 0; index < prev.stems.length; index += 1) {
    const prevStem = prev.stems[index] ?? '';
    const nowStem = now.stems[index] ?? '';
    if (prevStem === nowStem) continue;
    // 输入类题型在失焦时可能原地插入短校验角标（如 `saved`），原题干一字未改时不算翻页
    if (prev.hasTextInputType && isMinorInlineInsertion(prevStem, nowStem)) {
      continue;
    }
    return true;
  }
  return false;
}

function submitFailure(win: Window | null) {
  const code = readMonitor(win)?.rateLimitCode;
  return code
    ? { outcome: 'rate_limited', reason: `平台限制提交频率（${code}），请休息几分钟后再继续学习` } as const
    : { outcome: 'error', reason: '提交未被确认' } as const;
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
  private readonly _fetchText?: (url: string) => Promise<string>;
  private readonly _logHook?: (
    message: string,
    level?: 'info' | 'warning' | 'error' | 'success' | 'debug',
  ) => void;
  private readonly _solvesMedia: Required<MediaSolversLike>;
  private _providerPrepared = false;
  /** P2-9：同一 SPA 标签页切换任务节点时，材料上下文必须按页面隔离。 */
  private _aiContextKey = '';
  private _processedGroups = new Set<string>();
  private _processedVideos = new Set<string>();
  private _playedMediaElements = new Set<Element>();
  private _taskMediaUnplayed = 0;
  private _taskMediaAttempts = new Map<Element, number>();
  private _lastLazyActivationDiag = '';
  private _transcribedMediaUrls = new Set<string>();
  private _quizFrameHandled = false;
  private _activeQuizIframe: HTMLIFrameElement | null = null;
  private readonly _customV3Parser: boolean;
  private readonly _customV3Executor: boolean;
  lastQuizOutcome: 'done' | 'skipped_no_ai' | 'failed' | null = null;

  constructor(options: TaskOrchestratorOptions = {}) {
    this.config = normalizeConfig(options.config);
    this._doc = options.doc ?? null;
    this._win = options.win ?? null;
    this._signal = options.signal;
    this._retryHint = String(options.retryHint ?? '').trim();
    this._fetchText = options.fetchText;
    this._logHook = options.log;
    this.logger = options.logger ?? new Logger({ config: this.config });
    this.aiClient =
      options.aiClient !== undefined
        ? options.aiClient
        : isAiConfigured(this.config)
          ? (new OpenAICompatibleClient({
              config: this.config,
              log: (message, level) => this._log(message, level),
            }) as unknown as AiClientLike)
          : null;
    this.vocabStore = options.vocabStore ?? new VocabularyStore();
    if (!options.vocabStore) this.vocabStore.loadFromStorage();
    this.transcriber =
      options.transcriber !== undefined
        ? options.transcriber
        : new AudioTranscriber(this.config, { log: (message, level) => this._log(message, level) });
    this.synthesizer =
      options.synthesizer !== undefined
        ? options.synthesizer
        : new SpeechSynthesizer(this.config, { log: (message, level) => this._log(message, level) });
    this.answerProvider =
      options.answerProvider !== undefined
        ? options.answerProvider
        : new OfficialAnswerProvider(this.config, {
            log: (message, level) => this._log(message, level),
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
    this.v2Parser = options.v2Parser ?? new V2QuestionParser({ win: this._win, log: this._log });
    this.v2Executor =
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
      this.logger.log(message, level);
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
    ignoreSignatures?: ReadonlySet<string>,
    initialDelayMs = 0,
    prevSnapshot?: V2PageTurnSnapshot | null,
  ): Promise<boolean> {
    const timeout = Math.max(0, timeoutMs);
    const interval = Math.max(1, Math.trunc(pollMs));
    const maxAttempts = Math.max(1, Math.ceil(timeout / interval) + 1);
    const start = this.now();
    const ignored = new Set<string>(ignoreSignatures ?? []);
    if (prevSignature) ignored.add(prevSignature);
    if (initialDelayMs > 0) {
      if (this._stop(signal)) return false;
      try {
        await this.sleepFn(initialDelayMs);
      } catch {
        return false;
      }
    }
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this._stop(signal)) return false;
      const parsed = this.v2Parser.parseAll(doc);
      const signature = generateQuestionsSignature(parsed, doc);
      if (signature !== 'empty') {
        if (prevSnapshot) {
          const nowSnapshot = captureV2PageSnapshot(doc, parsed);
          if (hasSubstantialPageTurn(prevSnapshot, nowSnapshot)) return true;
        } else if (!ignored.has(signature)) {
          return true;
        }
      }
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
    let lastSnapshot: V2PageTurnSnapshot | null = null;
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

      // #8：已提交并停留在「答案解析 / 查看答题小结 / sequence=review / 首次提交时间」视图 → 不答题、不重做；
      // 若同任务内还有下一页或未完成圆点页签，跳过本页并切过去。
      const findNextUncompletedCircle = (): HTMLElement | null => {
        const links = [...doc.querySelectorAll('[class*="circleTabsBox"] a')];
        const selectedIdx = links.findIndex((el) => el.classList.contains('selected'));
        if (selectedIdx >= 0) {
          for (let i = selectedIdx + 1; i < links.length; i += 1) {
            if (links[i].classList.contains('discompelet')) return links[i] as HTMLElement;
          }
          return null;
        }
        return (links.find((el) => el.classList.contains('discompelet')) as HTMLElement) ?? null;
      };
      const switchSubpage = async (nextEl: HTMLElement): Promise<boolean> => {
        const preClickSignature = generateQuestionsSignature(questions, doc);
        const preClickUrl = win?.location?.href ?? '';
        safeClick(nextEl, win);
        const waitMs = Math.min(pageChangeTimeoutMs, 8000);
        const start = this.now();
        while (this.now() - start < waitMs && !this._stop(signal)) {
          if ((win?.location?.href ?? '') !== preClickUrl) {
            await this.sleepFn(250);
            return true;
          }
          const sig = generateQuestionsSignature(this.v2Parser.parseAll(doc), doc);
          if (sig !== preClickSignature && sig !== 'empty') return true;
          await this.sleepFn(Math.min(200, pageChangePollMs));
        }
        return false;
      };

      const isCurrentSubpageDone = (): boolean => {
        if (this.v2Parser.isSubmittedAnalysisView?.(doc)) return true;
        if (this._retryHint) return false;
        const submitInfoText =
          doc.querySelector(
            '[class*="submit-bar-pc--submit-info"], [class*="objective-report-info"], footer, [class*="submit-bar-pc--container"]',
          )?.textContent ?? '';
        if (/首次提交时间\s*[:：]/.test(submitInfoText)) return true;
        return Boolean(doc.querySelector('[class*="circleTabsBox"] a.selected.compelet'));
      };
      const skipDoneSubpage = async (): Promise<'continued' | SolveV2Result> => {
        const next =
          page < maxPages - 1
            ? findNextUncompletedCircle() ?? findNextPageButton(doc) ?? findNextHeaderTab(doc)
            : null;
        if (next) {
          this._log('当前子页已作答，自动跳过并翻到下一页');
          if (await switchSubpage(next)) return 'continued';
          this._log('已作答子页翻页未生效，停止并保留未完成', 'warning');
          return {
            outcome: 'error',
            reason: '切换页签未生效',
            pages,
            question_types: questionTypes,
          };
        }
        this._log('该页已提交（当前处于解析视图），自动跳过');
        return { outcome: 'already_done', pages, question_types: questionTypes };
      };

      if (isCurrentSubpageDone()) {
        const skipped = await skipDoneSubpage();
        if (skipped === 'continued') continue;
        return skipped;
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

      // 图文拖拽配对题（sequence-pc--sequence-container-*）：无文本身份标识且需视觉匹配，不误当纯视频提交。
      if (doc.querySelector('[class*="sequence-pc--sequence-container"]')) {
        const next =
          page < maxPages - 1 ? findNextPageButton(doc) ?? findNextUncompletedCircle() : null;
        if (next) {
          this._log('检测到图文拖拽配对题，暂不支持自动作答，跳过并切换下一题', 'warning');
          if (await switchSubpage(next)) continue;
        }
        this._log('检测到图文拖拽配对题，暂不支持自动作答，跳过处理', 'warning');
        return {
          outcome: 'skipped_unsupported',
          reason: '图文拖拽配对题暂不支持自动作答',
          pages,
          question_types: questionTypes,
        };
      }

      // 首屏没有任何题目时，先区分「纯展示页」与「容器尚未渲染」
      // iTest 单元测试页面若弹出了「加载成功！点击确定开始考试」，先点确定
      const loadSuccess = doc.querySelector('#load-success');
      if (loadSuccess && isReallyVisible(loadSuccess, win)) {
        const okBtn = loadSuccess.querySelector('#success-ok, .success-sure');
        if (okBtn) safeClick(okBtn, win);
      }

      // 首屏没有任何题目时，先区分「纯展示页」、「单元测试入口（开始做题）」与「容器尚未渲染」
      if (!questions.length && page === 0) {
        const findTodoButton = (): HTMLElement | undefined =>
          [...doc.querySelectorAll('[class*="utButtonStyle--toDoButton"], button')].find(
            (el) =>
              isReallyVisible(el, win) &&
              (el.matches('[class*="utButtonStyle--toDoButton"]') ||
                /^(?:开始做题|开始答题)$/.test((el.textContent ?? '').trim())),
          ) as HTMLElement | undefined;

        let probe = this.v2Parser.pageNeedsAnswer(doc);
        let incomplete = this.v2Parser.incomplete;
        let todoBtn = findTodoButton();
        let utFrame = findUnitTestIframe(doc);
        if (
          !todoBtn &&
          !utFrame &&
          !probe.needsAnswer &&
          probe.nonAnswerContainers === 0 &&
          readyTimeoutMs > 0
        ) {
          const start = this.now();
          while (this.now() - start < readyTimeoutMs && !this._stop(signal)) {
            await this.sleepFn(250);
            questions = this.v2Parser.parseAll(doc);
            incomplete = this.v2Parser.incomplete;
            probe = this.v2Parser.pageNeedsAnswer(doc);
            todoBtn = findTodoButton();
            utFrame = findUnitTestIframe(doc);
            if (
              questions.length ||
              todoBtn ||
              utFrame ||
              probe.needsAnswer ||
              probe.nonAnswerContainers > 0
            ) {
              break;
            }
          }
        }
        if (!questions.length && !utFrame && todoBtn) {
          this._log(
            `检测到单元测试入口（${(todoBtn.textContent ?? '').trim() || '开始做题'}），自动进入试卷…`,
          );
          await withOpenCapture(win, async (capture) => {
            if (capture) capture.redirectSameTab = true;
            safeClick(todoBtn!, win);
            const openWaitMs = Math.min(5000, Math.max(800, readyTimeoutMs));
            const openStart = this.now();
            while (this.now() - openStart < openWaitMs && !this._stop(signal)) {
              await this.sleepFn(200);
              utFrame = findUnitTestIframe(doc);
              if (utFrame) break;
              if (capture && capture.urls.length > 0) break;
              if (this.v2Parser.parseAll(doc).length > 0) break;
            }
            if (capture && capture.urls.length > 0) {
              this._log(`已捕获单元测试地址：${capture.urls[0].slice(0, 80)}`, 'debug');
            }
          });
          utFrame = utFrame ?? findUnitTestIframe(doc);
          questions = this.v2Parser.parseAll(doc);
          incomplete = this.v2Parser.incomplete;
          probe = this.v2Parser.pageNeedsAnswer(doc);
        }
        if (!questions.length && utFrame && options.onUnitTestFrame) {
          const delegated = await options.onUnitTestFrame(utFrame, doc);
          if (delegated) {
            return {
              ...delegated,
              pages: delegated.pages ?? Math.max(1, pages),
            };
          }
        }
        if (!questions.length) {
          if (!incomplete && probe.nonAnswerContainers > 0 && !probe.needsAnswer) {
            const nextSub =
              page < maxPages - 1
                ? findNextUncompletedCircle() ?? findNextPageButton(doc) ?? findNextHeaderTab(doc)
                : null;
            if (nextSub) {
              this._log(
                `该页无需作答，自动切换到下一页签：${(nextSub.textContent ?? '').trim() || '下一页'}`,
              );
              if (await switchSubpage(nextSub)) continue;
              this._log('存在下一页签但内容未变化，停止并保留未完成', 'warning');
              return {
                outcome: 'error',
                reason: '切换页签未生效',
                pages,
                question_types: questionTypes,
              };
            }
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
        // 首屏容器异步挂载后，重新检查「首次提交时间 / 已完成页签 / 图文拖拽配对」避免重做已提交页
        if (isCurrentSubpageDone()) {
          const skipped = await skipDoneSubpage();
          if (skipped === 'continued') continue;
          return skipped;
        }
        if (doc.querySelector('[class*="sequence-pc--sequence-container"]')) {
          const next =
            page < maxPages - 1 ? findNextUncompletedCircle() ?? findNextPageButton(doc) : null;
          if (next) {
            this._log('检测到图文拖拽配对题，暂不支持自动作答，跳过并切换下一题', 'warning');
            if (await switchSubpage(next)) continue;
          }
          this._log('检测到图文拖拽配对题，暂不支持自动作答，跳过处理', 'warning');
          return {
            outcome: 'skipped_unsupported',
            reason: '图文拖拽配对题暂不支持自动作答',
            pages,
            question_types: questionTypes,
          };
        }
      }

      const signature = generateQuestionsSignature(questions, doc);
      const currentSnapshot = captureV2PageSnapshot(doc, questions);
      if (
        lastSignature &&
        signature === lastSignature &&
        (!lastSnapshot || !hasSubstantialPageTurn(lastSnapshot, currentSnapshot))
      ) {
        this._log('翻页后题目未变化，停止并保留未完成', 'warning');
        return { outcome: 'error', reason: '翻页未生效' };
      }
      lastSignature = signature;
      lastSnapshot = currentSnapshot;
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
              return {
                ...submitFailure(win),
                pages,
                question_types: questionTypes,
              };
            }
            if (submitted === true) finalScore = readSubmittedAverageScore(doc) ?? readPageScore(doc);
          }
          const nextSubpage =
            page < maxPages - 1 ? findNextUncompletedCircle() ?? findNextHeaderTab(doc) : null;
          if (nextSubpage) {
            const preClickSignature = generateQuestionsSignature(this.v2Parser.parseAll(doc), doc);
            this._log(`切换到下一个子页/页签：${(nextSubpage.textContent ?? '').trim() || '下一页'}`);
            safeClick(nextSubpage, win);
            const changed = await this.waitForContentChange(
              doc,
              preClickSignature,
              pageChangeTimeoutMs,
              pageChangePollMs,
              signal,
            );
            if (changed) continue;
            if (this._stop(signal)) {
              return { outcome: 'error', reason: '已停止', pages, question_types: questionTypes };
            }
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
          if (this._stop(signal)) return { outcome: 'error', reason: '已停止', pages, question_types: questionTypes };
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
          !['SELF_CHECK', 'CHECKLIST', 'VOCABULARY_FLASHCARD', 'EVALUATION', 'DISCUSSION_BOARD'].includes(
            questionTypeName(question),
          ),
      );
      const official = providerNeeded
        ? await this._prepareProvider(doc, options.url, options.urlCandidates, options.openId)
        : null;
      const coverage = official ? this._officialCoverage(textQuestionsToAnswer) : null;
      if (official && coverage) {
        const aligned = answerApiAlign(official, textQuestionsToAnswer, null, {
          log: (message) => this._log(message, 'info'),
        });
        if (aligned) {
          const [index, converted] = aligned;
          answers = converted;
          exactOfficialMode = true;
          official.consume?.(index);
          this._log(`使用官方答案作答（${converted.length} 题）`, 'info');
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
        const groups = new Map<Element, Question[]>();
        for (const question of needsAiQuestions) {
          const root =
            question.group?.classList.contains('itest-ques-set')
              ? question.group
              : question.element?.closest('.question-abs-question') ??
                question.element?.closest('.layoutBody-container') ??
                question.element ??
                doc.body ??
                doc.documentElement;
          const group = groups.get(root) ?? [];
          group.push(question);
          groups.set(root, group);
        }

        const byQuestion = new Map<Question, string>();
        let transcriptPrefetched = false;
        let groupIndex = 0;
        for (const [questionRoot, groupQuestions] of groups) {
          if (this._stop(signal)) return null;
          groupIndex += 1;
          this.aiClient?.forceReset?.(`${contextKey}#question-group-${groupIndex}`);
          const audioRoot = questionRoot.querySelector('audio[src], audio source[src]')
            ? questionRoot
            : null;
          await this._preprocessItestAudio(groupQuestions, signal);
          const isItestGroup = groupQuestions.some((question) =>
            question.group?.classList.contains('itest-ques-set'),
          );
          if (!isItestGroup) {
            const preprocessed = await this._solvesMedia.preprocessAudioTranscriptIfNeeded({
              doc,
              win,
              audioRoot: audioRoot ?? undefined,
              aiClient: this.aiClient as never,
              transcriber: this.transcriber as never,
              skipTranscription:
                !audioRoot ||
                (options.skipTranscription ??
                  (groupQuestions.every((question) => RECORD_TYPES.has(questionTypeName(question))) ||
                    groupQuestions.some((question) => questionTypeName(question) === 'VIDEO'))),
              stopRequested: () => this._stop(signal),
              // 低分重做时禁用预取（onTranscript 会启动预取答案）。
              onTranscript:
                retryHint || transcriptPrefetched || !options.onTranscript
                  ? undefined
                  : (kind) => {
                      transcriptPrefetched = true;
                      options.onTranscript?.(kind);
                    },
              log: this._log,
              signal,
              parser: this.v2Parser,
            });
            if (!preprocessed) return null;
          }
          if (
            !retryHint &&
            !questionRoot.querySelector('textarea.question-textarea-content')
          ) {
            this._addPageContext(audioRoot ?? questionRoot);
          }
          const aiAnswers = await this._askV2Questions(groupQuestions, doc, options, signal);
          if (!aiAnswers) return null;
          groupQuestions.forEach((question, index) =>
            byQuestion.set(question, aiAnswers[index] ?? ''),
          );
        }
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

      // 先按 skip_record_mode 筛出本页实际要执行的录音/口语题，避免跳过录音时
      // 仍提前拉取官方答案、推进答案游标或调用 AI 批量补全。
      const activeRecordQuestions = recordQuestions.filter(
        (question) => !shouldSkipRecordQuestion(question, this.config.skip_record_mode),
      );
      const activeRecordSet = new Set<Question>(activeRecordQuestions);
      const allPlainRecordQuestions = recordQuestions.filter(isPlainTextRecordQuestion);
      const plainRecordQuestions = activeRecordQuestions.filter(isPlainTextRecordQuestion);
      const hasSkippedPlainRecord = allPlainRecordQuestions.length !== plainRecordQuestions.length;

      // 为实际要执行的无原声文本跟读/挖空口语题做带题型校验的官方答案对齐（混排页绝不误消费非录音题答案）
      let recordOfficialScripts: string[] = [];
      if (plainRecordQuestions.length && !hasSkippedPlainRecord) {
        const totalRecordItems = plainRecordQuestions.reduce(
          (sum, question) => sum + recordItemCountOf(question),
          0,
        );
        const recordProvider =
          official ??
          (await this._prepareProvider(doc, options.url, options.urlCandidates, options.openId));
        if (recordProvider?.active && !recordProvider.abandoned && totalRecordItems > 0) {
          try {
            const aligned = recordProvider.peekAligned(totalRecordItems);
            if (aligned) {
              const [idx, rows] = aligned;
              const validated = validateRecordOfficialScripts(rows, totalRecordItems, {
                hasTextQuestions: textQuestionsToAnswer.length > 0,
                textUsedOfficial: exactOfficialMode,
              });
              if (validated) {
                recordOfficialScripts = validated;
                recordProvider.consume?.(idx);
                this._log(`口语题命中官方答案（${validated.length} 句），优先按官方参考句合成朗读`);
              }
            }
          } catch {
            // 静默降级到页面参考句 / AI 补全
          }
        }
      }

      // 多道实际要执行的独立挖空口语小题共用词库且未命中官方答案时，先整页批量补全一次，避免词库短语重复选用
      const ttsReadyForV2 = Boolean(
        this.synthesizer &&
          typeof this.synthesizer.synthesize === 'function' &&
          this.synthesizer.enabled !== false,
      );
      if (
        !recordOfficialScripts.length &&
        plainRecordQuestions.length > 1 &&
        this._aiEnabled() &&
        ttsReadyForV2
      ) {
        const blankBatch: Array<{
          index: number;
          template: string;
          context: string;
          wordBank: string;
        }> = [];
        let cursor = 0;
        for (const question of plainRecordQuestions) {
          const items = question.record_items ?? [];
          if (!items.length) {
            cursor += 1;
            continue;
          }
          for (const item of items) {
            const template = String(item.text ?? item.prompt ?? '').trim();
            if (!String(item.url ?? '').trim() && hasBlankPlaceholder(template)) {
              blankBatch.push({
                index: cursor,
                template,
                context: String(item.context ?? ''),
                wordBank: String(item.word_bank ?? ''),
              });
            }
            cursor += 1;
          }
        }
        if (blankBatch.length > 1) {
          const completed = await completeBlankSpeakingLines(plainRecordQuestions[0], blankBatch, {
            aiClient: this.aiClient,
          });
          if (completed.size > 0) {
            const totalSlots = plainRecordQuestions.reduce(
              (sum, question) => sum + recordItemCountOf(question),
              0,
            );
            recordOfficialScripts = Array.from(
              { length: totalSlots },
              (_, idx) => completed.get(idx) ?? '',
            );
            this._log(`口语选词填空题已批量补全 ${completed.size}/${blankBatch.length} 句`);
          }
        }
      }

      // 录音/口语题：未被 skip_record_mode 跳过但执行失败 → 保留未完成
      let officialOffset = 0;
      for (const question of recordQuestions) {
        let scriptsForQuestion: string[] | undefined;
        if (
          recordOfficialScripts.length &&
          activeRecordSet.has(question) &&
          isPlainTextRecordQuestion(question)
        ) {
          const count = recordItemCountOf(question);
          scriptsForQuestion = recordOfficialScripts.slice(officialOffset, officialOffset + count);
          officialOffset += count;
        }
        const outcome = await this._solveSpeaking(question, signal, {
          officialScripts: scriptsForQuestion,
        });
        if (outcome === 'skipped_no_ai') {
          return { outcome: 'skipped_no_ai', pages, question_types: questionTypes };
        }
        if (outcome === 'skipped_no_tts') {
          return {
            outcome: 'skipped_no_tts',
            reason: '未配置 TTS，跳过语音合成题',
            pages,
            question_types: questionTypes,
          };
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
      const recordSubmitButton = recordQuestions.length > 0 && !sawSkippedRecord
        ? findVisibleSubmitButton(doc)
        : null;
      const rolePlayNeedsSubmit = recordSubmitButton !== null &&
        !this._isQuizButtonDisabled(recordSubmitButton) &&
        recordQuestions.some((question) => question.record_items?.some((item) => item.role_play === true));
      const needsRecordSubmit = recordSubmitButton !== null && (!selfSubmittingOnly || rolePlayNeedsSubmit);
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
        // 先让当前聚焦的输入框主动 blur，使失焦校验/DOM 微调在点击「下一页」前完成，
        // 再采样点击前签名与页面结构快照，杜绝点击瞬间 DOM 抖动触发假翻页覆写旧页。
        try {
          (doc.activeElement as HTMLElement | null)?.blur?.();
        } catch {
          // ignore
        }
        if (isLayoutAvailable(win)) {
          try {
            await this.sleepFn(50);
          } catch {
            return { outcome: 'error', reason: '已停止' };
          }
        }
        const preClickQuestions = this.v2Parser.parseAll(doc);
        const preClickSignature = generateQuestionsSignature(preClickQuestions, doc);
        const preClickSnapshot = captureV2PageSnapshot(doc, preClickQuestions);
        const ignoredSignatures = new Set<string>([signature, preClickSignature]);
        safeClick(next, win);
        const changed = await this.waitForContentChange(
          doc,
          preClickSignature,
          pageChangeTimeoutMs,
          pageChangePollMs,
          signal,
          ignoredSignatures,
          isLayoutAvailable(win) ? Math.min(200, pageChangePollMs) : 0,
          preClickSnapshot,
        );
        if (!changed) {
          if (this._stop(signal)) {
            return {
              outcome: 'error',
              reason: '已停止',
              pages,
              question_types: questionTypes,
              answered,
            };
          }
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
            return {
              ...submitFailure(win),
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
      } else if (selfSubmittingOnly && !needsRecordSubmit && !sawSkippedRecord) {
        this._log('本页录音已逐条上传/评分，无需点击提交');
      }

      const nextSubpage =
        page < maxPages - 1
          ? findNextUncompletedCircle() ?? findNextHeaderTab(doc)
          : null;
      if (nextSubpage) {
        const preClickSignature = generateQuestionsSignature(this.v2Parser.parseAll(doc), doc);
        this._log(`切换到下一个子页/页签：${(nextSubpage.textContent ?? '').trim() || '下一页'}`);
        safeClick(nextSubpage, win);
        const changed = await this.waitForContentChange(
          doc,
          preClickSignature,
          pageChangeTimeoutMs,
          pageChangePollMs,
          signal,
        );
        if (changed) continue;
        if (this._stop(signal)) {
          return {
            outcome: 'error',
            reason: '已停止',
            pages,
            question_types: questionTypes,
            answered,
          };
        }
        this._log('存在下一页签但内容未变化，停止并保留未完成', 'warning');
        return {
          outcome: 'error',
          reason: '切换页签未生效',
          pages,
          question_types: questionTypes,
          answered,
        };
      }

      // 闪卡 / 自评等自提交页没有翻页语义；提交完（或手动模式）即结束本任务。
      break;
    }

    if (answered === 0 && sawSkippedRecord) {
      return { outcome: 'skipped_record', reason: '录音题已跳过', pages, question_types: questionTypes };
    }
    this._log(
      `页面作答完成：${answered === 0 && questionTypes.every((type) => ['VIDEO', 'AUDIO'].includes(type)) ? '媒体内容已完成' : `${answered} 题`}${finalScore !== null ? `，得分 ${finalScore}` : ''}`,
      'info',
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
    extra: { officialScripts?: readonly string[] } = {},
  ): Promise<SpeakingOutcome> {
    if (shouldSkipRecordQuestion(question, this.config.skip_record_mode)) {
      this._log('按设置跳过录音题', 'warning');
      return 'skipped_record';
    }
    const outcome = await this._solvesMedia.solveRecordQuestion(question, {
      ...this._mediaDeps(),
      ...(extra.officialScripts?.length ? { officialScripts: extra.officialScripts } : {}),
      signal,
    });
    if (outcome !== 'done') {
      // #9.4：用户主动「停止处理」是 cancelled，不是 failed。
      const aborted = Boolean(signal?.aborted) || this._stop(signal);
      if (aborted) {
        this._log('已手动停止录音', 'warning');
      } else {
        const outcomeLabel =
          outcome === 'skipped_record'
            ? '已按设置跳过录音'
            : outcome === 'skipped_no_tts'
              ? '未配置 TTS 语音合成'
              : outcome === 'skipped_no_ai'
                ? '未配置 AI 接口'
                : outcome === 'failed'
                  ? '录制或上传未确认'
                  : String(outcome);
        this._log(`录音题未完成（${outcomeLabel}）`, outcome.startsWith('skipped') ? 'warning' : 'error');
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

  /** 逐条上传评分的录音页；角色扮演有可用提交按钮时仍需整页提交。 */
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

  private _addPageContext(doc: Element | Document): void {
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
        this._log(`已获取官方答案（${provider.itemCount ?? 0} 个大题）`, 'info');
        this._log(
          `官方答案接口已就绪：${provider.instance ?? ''}/${provider.node ?? ''}` +
            `（${provider.itemCount ?? 0} 个大题）`,
          'debug',
        );
      } else {
        const reason = String(provider.reason ?? '').trim() || '未知原因';
        this._log(`未匹配到官方答案，将使用 AI 作答（${reason}）`, 'info');
        this._log(`官方答案接口未命中：${reason}`, 'debug');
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

  private async _preprocessItestAudio(
    questions: readonly Question[],
    signal?: AbortSignal,
  ): Promise<void> {
    const itestQuestions = questions.filter((q) =>
      q.group?.classList?.contains('itest-ques-set'),
    );
    if (!itestQuestions.length) return;
    const transcriber = this.transcriber;
    if (
      !transcriber ||
      transcriber.enabled === false ||
      typeof transcriber.transcribe !== 'function'
    ) {
      this._log('未配置音视频转写，跳过单元测试听力转写', 'warning');
      return;
    }

    const bySet = new Map<Element, Question[]>();
    for (const q of itestQuestions) {
      if (!q.group) continue;
      const list = bySet.get(q.group) ?? [];
      list.push(q);
      bySet.set(q.group, list);
    }

    const cache = new Map<string, string>();
    const transcribeCached = async (rawUrl: string): Promise<string> => {
      const url = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
      if (cache.has(url)) return cache.get(url) ?? '';
      if (this._stop(signal)) return '';
      try {
        const text = String((await transcriber.transcribe(url, 'en')) ?? '').trim();
        cache.set(url, text);
        if (text) this.aiClient?.addAudioTranscriptIfNew?.(text);
        return text;
      } catch (error) {
        this._log(`单元测试听力转写失败：${String(error)}`, 'warning');
        cache.set(url, '');
        return '';
      }
    };

    this._log(`检测到 ${bySet.size} 组单元测试听力音频，开始逐组转写…`);
    for (const [quesSet, groupQuestions] of bySet) {
      if (this._stop(signal)) break;
      const rawRes = quesSet.querySelector('.itest-hear-reslist span')?.textContent?.trim() ?? '';
      if (!rawRes) continue;
      let items: string[] = [];
      try {
        const parsed = JSON.parse(rawRes);
        if (Array.isArray(parsed)) items = parsed.map((v) => String(v ?? '').trim());
      } catch {
        items = rawRes.match(/(?:https?:)?\/\/[^\s"'<>]+\.mp3/gi) ?? [];
      }
      const urls = items.filter(
        (item) =>
          /^(?:https?:)?\/\//i.test(item) && !/\/question_num\/question\.mp3$/i.test(item),
      );
      if (!urls.length) continue;

      const mainTranscript = await transcribeCached(urls[0]);
      if (groupQuestions.length > 1 && urls.length >= 1 + groupQuestions.length) {
        for (let i = 0; i < groupQuestions.length; i += 1) {
          const qTranscript = await transcribeCached(urls[1 + i]);
          const prefix = [
            mainTranscript ? `[听力原文]\n${mainTranscript}` : '',
            qTranscript ? `[听力问题]\n${qTranscript}` : '',
          ]
            .filter(Boolean)
            .join('\n\n');
          if (prefix) {
            groupQuestions[i].text = `${prefix}\n\n${groupQuestions[i].text}`;
          }
        }
      } else {
        const parts: string[] = mainTranscript ? [mainTranscript] : [];
        for (const extraUrl of urls.slice(1)) {
          const extraText = await transcribeCached(extraUrl);
          if (extraText) parts.push(extraText);
        }
        const combined = parts.join('\n');
        if (combined) {
          for (const q of groupQuestions) {
            q.text = `[听力原文]\n${combined}\n\n${q.text}`;
          }
        }
      }
    }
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
      '选项/匹配题只输出字母（如 1. B），填空题每空一个答案，文本题给完整段落。',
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
          (_, index) => `${start + index}. 答案`,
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

  /** 按锚点字符串定位任务起始节点（id / `data-marker-id` / `data-lexical-node-anchor`）。 */
  private _findScopeAnchor(doc: Document, anchor: string): Element | null {
    return findScopeAnchor(doc, anchor);
  }

  private _scopeEndElement(doc: Document, scope: PublishTaskScope): Element | null {
    return scopeEndElement(doc, scope);
  }

  private _stepScrollScopeForLazy(doc: Document, scope: PublishTaskScope, step: number): boolean {
    return stepScrollScopeForLazy(doc, scope, step, this._win);
  }

  private _bandElementsInScope(doc: Document, scope: PublishTaskScope, selector: string): Element[] {
    return bandElementsInScope(doc, scope, selector);
  }

  private _bandContentBlocks(doc: Document, scope: PublishTaskScope): Element[] {
    return bandContentBlocks(doc, scope);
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

  /** 拉取纯文本资源（例如视频内置 `.vtt`/`.srt` 字幕），优先走 GM 跨域请求。 */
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
      // 降级到原生 fetch（例如无 GM API 环境）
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

  private _mediaCtx(): MediaActivationContext {
    const self = this;
    return {
      get win() { return self._win; },
      playedMediaElements: self._playedMediaElements,
      taskMediaAttempts: self._taskMediaAttempts,
      get lastLazyActivationDiag() { return self._lastLazyActivationDiag; },
      set lastLazyActivationDiag(value: string) { self._lastLazyActivationDiag = value; },
      get taskMediaUnplayed() { return self._taskMediaUnplayed; },
      set taskMediaUnplayed(value: number) { self._taskMediaUnplayed = value; },
      log: (message, level) => self._log(message, level),
      stop: (signal) => self._stop(signal),
      sleepInterruptibly: (ms, signal) => self._sleepInterruptibly(ms, signal),
      now: () => self.now(),
      get playbackRate() { return Number(self.config.video_playback_rate) || 2; },
    };
  }

  private _readingCtx(): ReadingProgressContext {
    return {
      win: this._win,
      signal: this._signal,
      sleepFn: (ms) => this.sleepFn(ms),
      now: () => this.now(),
      stop: (signal) => this._stop(signal),
      log: (message, level) => this._log(message, level),
      playedMediaElementsSize: () => this._playedMediaElements.size,
      taskMediaUnplayed: () => this._taskMediaUnplayed,
      playTaskMedia: (doc, scope, signal, options) => this._playTaskMedia(doc, scope, signal, options),
    };
  }

  /** 若视频容器尚未挂载 `<video>`（如懒加载封面），按内层播放按钮优先级点击唤醒并跟踪替换后的容器。 */
  private _ensureMediaElement(
    wrapper: Element,
    isVideo: boolean,
    signal?: AbortSignal,
    timeoutMs = 8000,
  ): Promise<HTMLMediaElement | null> {
    return ensureMediaElement(this._mediaCtx(), wrapper, isVideo, signal, timeoutMs);
  }

  private _playTaskMedia(
    doc: Document,
    scope?: PublishTaskScope | null,
    signal?: AbortSignal,
    options: MediaPlaybackOptions = {},
  ): Promise<number | null> {
    return playTaskMedia(this._mediaCtx(), doc, scope, signal, options, {
      ensureElement: (wrapper, isVideo, sig, timeoutMs) => this._ensureMediaElement(wrapper, isVideo, sig, timeoutMs),
      playElement: (element, sig, opts, wrapper) => this._playMediaElement(element, sig, opts, wrapper),
    });
  }

  private _sleepInterruptibly(ms: number, signal?: AbortSignal): Promise<void> {
    return sleepInterruptibly(ms, (dur) => this.sleepFn(dur), signal, this._signal);
  }

  private _completeSectionProgressPass(
    doc: Document,
    scope: PublishTaskScope,
    signal?: AbortSignal,
    options: SectionProgressOptions = {},
  ): Promise<SectionProgressResult> {
    return completeSectionProgressPass(this._readingCtx(), doc, scope, signal, options);
  }

  private _playMediaElement(
    element: HTMLMediaElement,
    signal?: AbortSignal,
    options: MediaPlaybackOptions = {},
    wrapper?: Element | null,
  ): Promise<boolean> {
    return playMediaElement(this._mediaCtx(), element, signal, options, wrapper);
  }

  private _playGroupMaterial(
    element: HTMLMediaElement,
    signal?: AbortSignal,
    options: MediaPlaybackOptions = {},
    wrapper?: Element | null,
  ): Promise<boolean> {
    return playGroupMaterial(this._mediaCtx(), element, signal, options, wrapper);
  }

  private _groupMediaWrappers(
    groupEl: Element,
    scope?: PublishTaskScope | null,
    options: { includeBareAudio?: boolean } = {},
  ): Element[] {
    return groupMediaWrappers(groupEl, scope, options);
  }

  private _mediaSrc(wrapper: Element, isVideo: boolean): string {
    return mediaSrcOf(wrapper, isVideo);
  }

  /**
   * C-01：`_publish_prepare_media` 移植 —— 播放当前任务范围内的题组音视频并提取内置字幕/转写注入 AI 上下文。
   * 返回 `null` 表示成功，否则返回失败原因（调用方据此保留未完成）。
   */
  private async _prepareGroupMedia(
    groupEl: Element,
    options: {
      scope?: PublishTaskScope | null;
      skipTranscription?: boolean;
      optionalMedia?: boolean;
      includeBareAudio?: boolean;
      signal?: AbortSignal;
      mediaTimeoutMs?: number;
      mediaPollMs?: number;
    } = {},
  ): Promise<string | null> {
    const signal = options.signal;
    const nonBlocking = Boolean(options.skipTranscription || options.optionalMedia);
    for (const wrapper of this._groupMediaWrappers(groupEl, options.scope, { includeBareAudio: options.includeBareAudio })) {
      if (this._stop(signal)) return '已停止';
      const isVideo = attrOf(wrapper, 'data-lexical-node-type') === 'insert-video';
      // 试卷裸音频（includeBareAudio）预播被浏览器自动播放策略拦截时，直接转写音频 URL，不阻断整组听力。
      const allowTranscribeOnly = Boolean(options.includeBareAudio) && !isVideo;
      const media = await this._ensureMediaElement(wrapper, isVideo, signal);
      if (!media) {
        if (allowTranscribeOnly) {
          if (this._stop(signal)) return '已停止';
          this._log('   试卷音频未挂载播放器，直接尝试地址转写', 'warning');
        } else {
          if (nonBlocking) {
            if (this._stop(signal)) return '已停止';
            this._log('   预播音视频未加载，跳过预播继续作答', 'warning');
            continue;
          }
          this._log('   音视频播放器未加载，不提交', 'error');
          return '音视频播放器未加载';
        }
      } else if (!this._playedMediaElements.has(media)) {
        const inGroup = Boolean(wrapper.closest('[data-ipublish-question-group-type]'));
        const mediaOpts = {
          mediaTimeoutMs: options.mediaTimeoutMs,
          mediaPollMs: options.mediaPollMs,
        };
        const played = inGroup
          ? await this._playGroupMaterial(media, signal, mediaOpts, wrapper)
          : await this._playMediaElement(media, signal, mediaOpts, wrapper);
        if (!played) {
          if (this._stop(signal)) return '已停止';
          if (allowTranscribeOnly) {
            this._log('   试卷音频预播受限，直接转写音频地址继续作答', 'warning');
          } else if (nonBlocking) {
            this._log('   预播音视频未完成，跳过预播继续作答', 'warning');
            continue;
          } else {
            return '音视频播放失败';
          }
        } else {
          this._playedMediaElements.add(media);
        }
      }
      if (options.skipTranscription) continue;
      if (options.optionalMedia && (!media || !this._playedMediaElements.has(media))) continue;
      const url = this._mediaSrc(wrapper, isVideo);
      const cleanUrl = url.split('#')[0];
      // 优先读取视频节点内置官方字幕（data-subtitle-array 的 .vtt/.srt），免在线转写
      if (isVideo) {
        const subtitleUrl = extractSubtitleUrl(wrapper);
        const subtitleKey = cleanUrl || subtitleUrl;
        if (subtitleUrl && (!subtitleKey || !this._transcribedMediaUrls.has(subtitleKey))) {
          const rawSubtitle = await this._loadTextUrl(subtitleUrl);
          const subtitleText = parseSubtitleText(rawSubtitle);
          if (subtitleText.length >= 20) {
            if (subtitleKey) this._transcribedMediaUrls.add(subtitleKey);
            this._log(`   已读取视频内置字幕（${subtitleText.length} 字），跳过在线转写`);
            this.aiClient?.addVideoTranscriptIfNew?.(subtitleText);
            continue;
          }
        }
      }
      if (!url) {
        this._log('   未找到可下载的音视频材料，不提交', 'error');
        return '未找到可下载的音视频材料';
      }
      if (!cleanUrl || this._transcribedMediaUrls.has(cleanUrl)) continue;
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
    // 平台切片编辑器懒挂载补齐：必须在 scope capture / collectGroups 之前完成并等待 Lexical 提交
    if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
    const content = await slicedEditorContentModule.ensureFullSlicedEditorContent(doc, {
      signal,
      sleepFn: this.sleepFn,
      now: this.now,
      log: this._log,
    });
    if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
    if (!content.ok) {
      return { outcome: 'error', reason: `页面切片未补齐（${content.finalLoaded}/${content.totalNodes}）：${content.reason || '内容不完整'}` };
    }
    this._populateVocabulary(doc);

    const quizLinks = [
      ...doc.querySelectorAll('[data-lexical-node-type="quiz-paper-link"]'),
    ];
    const scope = this._scopeFor(doc, options);
    const scopedQuizLinks = scope
      ? scope.select(doc, quizLinks.map((element) => ({ element }))) ?? []
      : [];
    if (options.publishQuiz || (!scope && quizLinks.length) || scopedQuizLinks.length) {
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
    this._taskMediaUnplayed = 0;
    this._taskMediaAttempts.clear();
    this._transcribedMediaUrls.clear();
    const groupRenderTimeoutMs = Math.max(
      0,
      options.groupRenderTimeoutMs ?? (isLayoutAvailable(doc.defaultView) ? 3000 : 0),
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
      if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
      if (played === null) return { outcome: 'error', reason: '任务音视频未播完' };
      // 纯媒体任务：播放完（即使没有任何题组）也算完成
      mediaCompleted = played > 0;
    }

    let groups = this.v3Parser.collectGroups(doc);
    const scoped = scope.select<PublishGroupRef>(doc, groups);
    if (scoped === null) return { outcome: 'error', reason: '任务范围越界' };
    groups = scoped;
    const passages = this.v3Parser.collectPassages(groups);
    for (const passage of passages) this.aiClient?.addPassageIfNew?.(passage);

    // 作用域内的题组元素：用于只读当前单元任务的得分 / 解析（不读整页 / 其他单元）
    let scopedGroupElements = groups
      .filter((group) => group.kind !== 'skip')
      .map((group) => group.element);
    let headingFallbackUsed = false;
    const selectInScope = (d: Document, items: PublishGroupRef[]): PublishGroupRef[] | null => {
      const primary = scope.select<PublishGroupRef>(d, items);
      if (!primary || primary.length > 0 || !scope.startAnchor) return primary;
      const startEl = this._findScopeAnchor(d, scope.startAnchor);
      if (!startEl) return primary;
      const headingOf = (node: Element): Element | null => {
        if (node.matches && node.matches('h1, h2, h3, h4, h5, h6')) return node;
        return node.querySelector('h1, h2, h3, h4, h5, h6') || node.closest('h1, h2, h3, h4, h5, h6') || null;
      };
      const startHeading = headingOf(startEl);
      const rank = startHeading ? Number(startHeading.tagName[1]) : 4;
      const headings = Array.from(d.querySelectorAll('h1, h2, h3, h4, h5, h6')).filter(h =>
        !h.closest('[data-ipublish-question-group-type]') &&
        (startEl.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        !startEl.contains(h),
      );
      let realEnd: Element | null = null;
      for (const h of headings) {
        if (Number(h.tagName[1]) <= rank) { realEnd = h; break; }
      }
      const fallback = items.filter(g => {
        const el = g.element;
        if (!el) return false;
        if (!(startEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        if (realEnd) {
          if (realEnd === el || realEnd.contains(el)) return false;
          if (!(el.compareDocumentPosition(realEnd) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        }
        return true;
      });
      if (fallback.length) {
        if (!headingFallbackUsed) {
          headingFallbackUsed = true;
          this._log(`  任务锚点区间与原结束锚点不一致，按真实标题边界匹配到 ${fallback.length} 个题组`);
        }
        return fallback;
      }
      return primary;
    };

    const scopedOutcome = (): { score: number | null; analysis: string } => {
      const current = this.v3Parser.collectGroups(doc);
      const inScope = selectInScope(doc, current) ?? [];
      const elements = inScope
        .filter((group) => group.kind !== 'skip')
        .map((group) => group.element);
      if (elements.length) scopedGroupElements = elements;
      return {
        score: readPublishGroupsScore(scopedGroupElements),
        analysis: readPublishGroupsAnalysis(scopedGroupElements),
      };
    };

    let groupsProcessed = 0;
    let sawRejected = false;
    let skippedGroups = 0;
    let recordSkippedGroups = 0;
    let unparsedGroups = 0;
    let idleReveals = 0;
    let lazyScrollSteps = 0;
    const submittedKeys = new Set<string>();
    const maxGroups = Math.max(1, Math.min(80, options.maxGroups ?? 80));

    while (groupsProcessed < maxGroups && idleReveals < 25) {
      if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
      const currentGroups = this.v3Parser.collectGroups(doc);
      const selected = selectInScope(doc, currentGroups);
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
        let key = this.v3Parser.groupKey(group.element, group.type);
        if (this.v3Parser.groupSubmitted(group.element)) submittedKeys.add(key);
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
          this._log('按设置跳过录音题组', 'warning');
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

        try {
          group.element.scrollIntoView?.({ block: 'center' });
        } catch {
          // ignore
        }
        await this._revealGroup(group.element);
        // 口语题外壳会先于小题挂载，直接解析会把外壳当作无 ID 的整题。
        if (group.type === 'oral_personal_state_group' && !topLevelQuestionNodes(group.element).length) {
          const start = this.now();
          const id = group.element.id;
          while (!this._stop(signal) && this.now() - start < groupRenderTimeoutMs) {
            await this.sleepFn(50);
            if (!group.element.isConnected && id) {
              const live = doc.getElementById(id);
              if (live?.getAttribute('data-ipublish-question-group-type') === group.type) {
                group.element = live;
              }
            }
            if (topLevelQuestionNodes(group.element).length) break;
          }
          key = this.v3Parser.groupKey(group.element, group.type);
          if (this.v3Parser.groupSubmitted(group.element)) submittedKeys.add(key);
          if (this._processedGroups.has(key) || submittedKeys.has(key)) {
            this._processedGroups.add(key);
            continue;
          }
        }
        const isGroupSpinning = (el: Element): boolean =>
          Boolean(el.querySelector('.ant-spin-spinning')) ||
          Boolean(
            el
              .closest('.ant-spin-nested-loading')
              ?.querySelector(':scope > div > .ant-spin-spinning, :scope > .ant-spin-spinning'),
          );
        const fillNeedsHydration = (el: Element, parsed: readonly PublishQuestion[]): boolean => {
          if (group.kind !== 'fill') return false;
          if (!parsed.length) return true;
          const hasNativeInput = Boolean(el.querySelector('input:not([type="hidden"]), textarea'));
          const hasWordBankChips = Boolean(el.querySelector('[data-option-value]'));
          return !hasNativeInput && !hasWordBankChips;
        };
        if (this.v3Parser.groupSubmitted(group.element)) {
          submittedKeys.add(key);
          this._processedGroups.add(key);
          continue;
        }
        pending += 1;
        let questions = this.v3Parser.parseGroup(group);
        // C-24：滚动后题组仍在 ant-spin 加载或尚未水合出选项/输入控件时，按调用方超时短轮询等待
        const needsHydrationWait =
          groupRenderTimeoutMs > 0 &&
          (isGroupSpinning(group.element) ||
            !questions.length ||
            fillNeedsHydration(group.element, questions));
        if (needsHydrationWait) {
          const renderStart = this.now();
          let becameSubmitted = false;
          while (!this._stop(signal) && this.now() - renderStart < groupRenderTimeoutMs) {
            await this.sleepFn(80);
            const relocated = this.v3Parser
              .collectGroups(doc)
              .find(
                (candidate) =>
                  this.v3Parser.groupKey(candidate.element, candidate.type) === key,
              );
            if (relocated) group.element = relocated.element;
            if (this.v3Parser.groupSubmitted(group.element)) {
              becameSubmitted = true;
              break;
            }
            if (isGroupSpinning(group.element)) continue;
            questions = this.v3Parser.parseGroup(group);
            if (questions.length && !fillNeedsHydration(group.element, questions)) break;
          }
          if (becameSubmitted || this.v3Parser.groupSubmitted(group.element)) {
            submittedKeys.add(key);
            this._processedGroups.add(key);
            continue;
          }
        }
        if (!questions.length) {
          this._log(`题组没有解析出题目：${group.type}`, 'warning');
          this._log(
            `[v3-diag] unparsed ${group.type} inputs=${group.element.querySelectorAll('input:not([type="hidden"])').length} textareas=${group.element.querySelectorAll('textarea').length} editable=${group.element.querySelectorAll('[contenteditable="true"]').length} spinning=${isGroupSpinning(group.element)}`,
            'debug',
          );
          unparsedGroups += 1;
          this._processedGroups.add(key);
          continue;
        }
        // C-10：小题数不符（半解析）绝不提交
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
          this._log('按设置跳过录音题组', 'warning');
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
        let skippedRecordItems = false;
        const skipOfficialForKind = group.kind === 'record';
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
          // 仅当接口实际返回了非空 items 时才视为课程树已定位该题组，避免空结果阻断回退旧 provider
          if (groupAnswer && groupAnswer.items.length > 0) {
            groupResolvedInTree = true;
            for (const item of groupAnswer.items) {
              const values = childAnswers(item);
              if (!isObjectiveAnswers(values) && !isPairedTrueFalseAnswers(values)) continue;
              const converted = answerApiConvert(questions, values!);
              if (converted) {
                answers = converted;
                exactOfficialMode = true;
                this._log(`使用官方答案作答（${converted.length} 题）`, 'info');
                this._log(
                  `官方答案按题组 ID 命中：${groupAnswer.node}（${converted.length} 题），跳过 AI`,
                  'debug',
                );
                break;
              }
            }
          }
        }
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
          const ttsReady =
            this._customV3Executor ||
            Boolean(
              this.synthesizer &&
                typeof this.synthesizer.synthesize === 'function' &&
                this.synthesizer.enabled !== false,
            );
          const hasUploadedRecording = (question: PublishQuestion): boolean => {
            const node = question.element as Element | null | undefined;
            if (!node) return false;
            const samples = new Set(question.sample_audio ?? []);
            for (const audio of node.querySelectorAll('audio[src]')) {
              if (
                audio.closest(
                  '[class*="answer_sample-audio-wrapper"], [class*="sample-audio"], ' +
                    '[class*="q-oral-vocabulary-content_media"], [data-lexical-node-type="insert-audio"]',
                )
              ) {
                continue;
              }
              const src = String(audio.getAttribute('src') ?? '').trim();
              if (/^(?:https?:)?\/\//i.test(src) && !samples.has(src)) return true;
            }
            return false;
          };
          const groupNeedsTts =
            !vocabNoRecord &&
            questions.some((question) => {
              if (hasUploadedRecording(question)) return false;
              if (question.speaking_intent === 'answer') return true;
              const hasItemAudio = (question.record_items ?? []).some((item) =>
                Boolean(String(item.url ?? '').trim()),
              );
              const hasSampleAudio = (question.sample_audio ?? []).some((url) =>
                Boolean(String(url ?? '').trim()),
              );
              if (question.speaking_intent === 'read') return !hasItemAudio && !hasSampleAudio;
              return question.needs_speech_script === true && !hasItemAudio && !hasSampleAudio;
            });
          if (groupNeedsTts && !ttsReady) {
            this._log('当前口语题需要语音合成，但未配置 TTS，已跳过（未调用 AI）', 'warning');
            return {
              outcome: 'skipped_no_tts',
              reason: '未配置 TTS，跳过语音合成题',
              groups: groupsProcessed,
              rejected: sawRejected,
            };
          }
          answers = [];
          for (const question of questions) {
            // 词汇卡免录音时 `_executeRecordGroup` 会丢弃朗读稿，不必为每个词调 AI。
            if (vocabNoRecord || question.needs_speech_script !== true) {
              answers.push('');
              continue;
            }
            if (this._stop(signal)) return { outcome: 'error', reason: '已停止' };
            const classify = question.speaking_intent === 'unknown';
            const limit = recordingLimit(question.element ?? group.element, '') ?? recordingLimit(group.element, direction);
            let prompt =
              group.type === 'oral_sentence_scoop_group'
                ? this._buildOralScoopPrompt(question, direction)
                : this.promptBuilder.buildSpeakingScript(question, direction, scriptTarget(limit, 90), classify);
            if (classify) prompt += `\n【题目音频】${question.sample_audio?.length ? '有' : '未发现'}`;
            let script = await this.aiClient?.ask(this._withRetryHint(prompt, retryHint), {
              stopRequested: () => this._stop(signal),
              screenshot: (question as unknown as { screenshot?: string }).screenshot,
            });
            if (classify) {
              const decision = parseSpeakingDecision(script ?? '', question.text);
              if (!decision) return { outcome: 'error', reason: '无法确认录音意图', rejected: sawRejected };
              question.speaking_intent = decision.mode;
              question.needs_speech_script = decision.mode === 'answer';
              this._log(`口语意图 AI 判断：${decision.mode === 'read' ? '跟读' : '自主回答'}`);
              if (decision.mode === 'read') {
                answers.push('');
                continue;
              }
              script = decision.script;
            } else if (question.speaking_intent === 'answer') {
              script = answerScript(script ?? '', question.text);
            }
            if (!script || !String(script).trim()) {
              this._log('口语题 AI 未返回可朗读稿件，保留未完成', 'error');
              return { outcome: 'error', reason: 'AI 未返回口语稿', rejected: sawRejected };
            }
            answers.push(String(script).trim());
          }
          if (!vocabNoRecord && this.config.skip_record_mode === 'follow_aloud') {
            const active = questions.map((q) => !shouldSkipRecordQuestion(q, 'follow_aloud'));
            skippedRecordItems = active.includes(false);
            questions = questions.filter((_, index) => active[index]);
            answers = answers.filter((_, index) => active[index]);
            if (skippedRecordItems) recordSkippedGroups += 1;
            if (!questions.length) {
              this._processedGroups.add(key);
              continue;
            }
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

        if (this.accuracy.enabled && answers.length) {
          const applied = this.accuracy.applyToItems(
            questions.map((question, index) => [question, answers[index] ?? ''] as const),
            { enforceSubmitFloor: true },
          );
          answers = applied[0];
        }

        // 查官方答案 / 调 AI 期间题组可能已完成异步水合（切换为已提交或新挂载输入框）
        const refreshedBeforeExec = this.v3Parser
          .collectGroups(doc)
          .find(
            (candidate) =>
              this.v3Parser.groupKey(candidate.element, candidate.type) === key,
          );
        if (refreshedBeforeExec) group.element = refreshedBeforeExec.element;
        if (this.v3Parser.groupSubmitted(group.element)) {
          submittedKeys.add(key);
          this._processedGroups.add(key);
          continue;
        }
        if (
          group.kind === 'fill' &&
          questions.some((q) =>
            (q.inputs ?? []).some(
              (el) =>
                Boolean(el) &&
                typeof el === 'object' &&
                (el as Element).tagName !== 'INPUT' &&
                (el as Element).tagName !== 'TEXTAREA',
            ),
          ) &&
          group.element.querySelector('input:not([type="hidden"]), textarea')
        ) {
          const reparsed = this.v3Parser.parseGroup(group);
          if (reparsed.length === questions.length) questions = reparsed;
        }

        const ok = await this.v3Executor.executeGroup(group, questions, answers, {
          exactOfficialMode,
          signal,
        });
        if (!ok) {
          return { outcome: 'error', reason: '题组作答失败', rejected: sawRejected };
        }

        const autoSubmit = options.autoSubmit ?? this.config.auto_submit !== false;
        if (autoSubmit && !skippedRecordItems) {
          // C-23：提交前关闭已知弹窗，并按 key 重新定位可能被重渲染的题组
          const dismissed = dismissKnownPopups(doc);
          if (dismissed) this._log('提交前已关闭已知弹窗');
          const relocated = this.v3Parser
            .collectGroups(doc)
            .find(
              (candidate) =>
                this.v3Parser.groupKey(candidate.element, candidate.type) === key,
            );
          if (relocated) group.element = relocated.element;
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
                resolver: () => {
                  const refreshed = this.v3Parser.collectGroups(doc);
                  return (
                    refreshed.find(
                      (candidate) =>
                        this.v3Parser.groupKey(candidate.element, candidate.type) === key,
                    )?.element ?? null
                  );
                },
              },
            );
            if (status === 'rejected') {
              sawRejected = true;
              this._processedGroups.add(key);
              continue;
            }
            if (status === 'failed') {
              return { ...submitFailure(doc.defaultView), rejected: sawRejected };
            }
            if (group.kind === 'record') {
              const score = readPublishGroupScore(group.element);
              if (score !== null) this._log(`v3 录音题组评分：${score} 分`);
            }
          }
        }

        this._processedGroups.add(key);
        groupsProcessed += 1;
        madeProgress = true;
      }

      if (pending === 0) {
        if (scope.blockOnly) break;
        // 作用域内题组可能位于长说明文本下方且被虚拟化懒加载：先滚向未水合的 question-block，否则从起始锚点向下步进滚动
        if (selected.length === 0 && idleReveals < 3 && scope.startAnchor) {
          const lazyBlocks = (() => {
            try {
              const allBlocks = [...doc.querySelectorAll('[data-lexical-node-type="question-block"]')];
              const scopedBlocks = scope.select(doc, allBlocks) ?? [];
              return scopedBlocks.filter(
                (block) => !block.querySelector('[data-ipublish-question-group-type]'),
              );
            } catch {
              return [];
            }
          })();
          if (lazyBlocks.length > 0) {
            const targetBlock = lazyBlocks[Math.min(idleReveals, lazyBlocks.length - 1)];
            try {
              targetBlock.scrollIntoView({ block: 'center' });
            } catch {
              // ignore
            }
          } else {
            const anchorElement = this._findScopeAnchor(doc, scope.startAnchor);
            try {
              if (idleReveals === 0) {
                anchorElement?.scrollIntoView({ block: 'start' });
              } else {
                const win = doc.defaultView;
                const stepY = Math.max(450, Math.floor((win?.innerHeight ?? 800) * 0.85));
                let scroller: Element | null = null;
                for (let cur = anchorElement?.parentElement ?? null; cur; cur = cur.parentElement) {
                  try {
                    const oy = win?.getComputedStyle?.(cur)?.overflowY ?? '';
                    if (/(?:auto|scroll|overlay)/.test(oy) && cur.scrollHeight > cur.clientHeight + 20) {
                      scroller = cur;
                      break;
                    }
                  } catch {
                    // ignore
                  }
                }
                if (!scroller) {
                  const docScroller = doc.scrollingElement ?? doc.documentElement;
                  if (docScroller && docScroller.scrollHeight > docScroller.clientHeight + 20) {
                    scroller = docScroller;
                  }
                }
                if (scroller) {
                  scroller.scrollTop += stepY;
                } else {
                  win?.scrollBy?.(0, stepY);
                }
              }
            } catch {
              // ignore
            }
          }
        }
        const layout = isLayoutAvailable(doc.defaultView ?? this._win);
        if (!layout) {
          try { [...selected].at(-1)?.element.scrollIntoView({ block: 'end' }); } catch { /* ignore */ }
          const hasVisiblePendingJsdom = selected.some(
            (g) => g.kind !== 'skip' && !this._processedGroups.has(this.v3Parser.groupKey(g.element, g.type)) && !this.v3Parser.groupSubmitted(g.element),
          );
          if (!hasVisiblePendingJsdom && lazyScrollSteps < 6) {
            lazyScrollSteps += 1;
            for (let s = 0; s < 10; s += 1) {
              if (this._stop(signal)) break;
              const more = this._stepScrollScopeForLazy(doc, scope, s);
              await this.sleepFn(0);
              const mid = scope.select<PublishGroupRef>(doc, this.v3Parser.collectGroups(doc));
              if ((mid ?? []).some((g) => g.kind !== 'skip' && !this._processedGroups.has(this.v3Parser.groupKey(g.element, g.type))) || !more) break;
            }
          }
          await this.sleepFn(1200);
          const afterGroupsJsdom = selectInScope(doc, this.v3Parser.collectGroups(doc));
          if (afterGroupsJsdom === null) return { outcome: 'error', reason: '任务范围越界' };
          if (!afterGroupsJsdom.some((g) => g.kind !== 'skip' && !this._processedGroups.has(this.v3Parser.groupKey(g.element, g.type)))) break;
          idleReveals = madeProgress ? 0 : idleReveals + 1;
          continue;
        }
        const anchorElement = scope.startAnchor ? this._findScopeAnchor(doc, scope.startAnchor) : null;
        const hasVisiblePending = selected.some(
          (g) => g.kind !== 'skip' && !this._processedGroups.has(this.v3Parser.groupKey(g.element, g.type)) && !this.v3Parser.groupSubmitted(g.element),
        );
        if (!hasVisiblePending) {
          let foundFresh = false;
          try {
            for (let step = 0; step < 20; step++) {
              if (this._stop(signal)) break;
              const more = this._stepScrollScopeForLazy(doc, scope, step);
              await this.sleepFn(260);
              const mid = selectInScope(doc, this.v3Parser.collectGroups(doc)) ?? [];
              const fresh = mid.find(
                (g) =>
                  g.kind !== 'skip' &&
                  !this._processedGroups.has(this.v3Parser.groupKey(g.element, g.type)) &&
                  !this.v3Parser.groupSubmitted(g.element),
              );
              if (fresh) {
                this._log(`  区间内滚动触发懒加载，找到新题组（类型 ${fresh.type}）`, 'info');
                foundFresh = true;
                break;
              }
              const endEl = this._scopeEndElement(doc, scope);
              if (layout && endEl && layoutNearEndReached(endEl, doc.defaultView?.innerHeight || 800, step)) break;
              if (layout && !more && step >= 6) break;
            }
          } finally {
            // 不向文档插入外部哨兵节点，无需清理 DOM
          }
          if (foundFresh) continue;
        }
        if (anchorElement && layout) {
          try { anchorElement.scrollIntoView({ block: 'start' }); } catch { /* ignore */ }
        }
        await this.sleepFn(layout ? 300 : 0);
        const afterGroups = selectInScope(doc, this.v3Parser.collectGroups(doc));
        if (afterGroups === null) return { outcome: 'error', reason: '任务范围越界' };
        let hasUnprocessed = false;
        for (const group of afterGroups) {
          if (group.kind === 'skip') continue;
          const afterKey = this.v3Parser.groupKey(group.element, group.type);
          if (this.v3Parser.groupSubmitted(group.element)) {
            submittedKeys.add(afterKey);
            this._processedGroups.add(afterKey);
            continue;
          }
          if (!this._processedGroups.has(afterKey)) hasUnprocessed = true;
        }
        if (!hasUnprocessed) {
          if (
            selected.length === 0 &&
            submittedKeys.size === 0 &&
            idleReveals < 3 &&
            isLayoutAvailable(doc.defaultView)
          ) {
            idleReveals += 1;
            continue;
          }
          break;
        }
        idleReveals = madeProgress ? 0 : idleReveals + 1;
        continue;
      }
      if (madeProgress) idleReveals = 0;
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
      const layoutZero = isLayoutAvailable(doc.defaultView ?? this._win);
      const progressNeeded =
        uncompleted === 0 && recordSkippedGroups === 0;
      const progressPass = progressNeeded && scope.startAnchor
        ? await this._completeSectionProgressPass(doc, scope, signal, options)
        : { playedMedia: 0, mediaFailed: false, textBlocks: 0, readingBlocks: 0, readingFailed: false, finishNodeObserved: false };

      if (progressPass.readingFailed) {
        return {
          outcome: 'error',
          groups: 0,
          reason: this._stop(signal)
            ? '已停止'
            : '正文连续可见时间未达到设定的阅读时长，保留未完成',
          ...scopedOutcome(),
        };
      }

      if (progressNeeded && submittedKeys.size > 0 && recordSkippedGroups === 0) {
        this._log('当前任务题组均已提交，已补充执行区间阅读/媒体进度动作');
        if (progressPass.mediaFailed) {
          return {
            outcome: 'error',
            groups: 0,
            reason: '题组已提交，但区间内媒体未能完成播放，小节整体进度未确认',
            ...scopedOutcome(),
          };
        }
        return {
          outcome: 'already_done',
          groups: 0,
          platformUnconfirmed: true,
          reason: '题组均已提交，待平台学习记录确认小节整体进度',
          ...scopedOutcome(),
        };
      }
      if (progressNeeded && (mediaCompleted || progressPass.playedMedia > 0) && !progressPass.mediaFailed) {
        this._log('任务媒体已播放完成，返回平台学习记录确认整体进度');
        return {
          outcome: 'done',
          groups: 0,
          platformUnconfirmed: true,
          reason: '媒体已播放，待平台学习记录确认完成度',
          ...scopedOutcome(),
        };
      }
      if (progressNeeded && progressPass.mediaFailed) {
        return {
          outcome: 'error',
          groups: 0,
          reason: `区间内任务媒体（音视频）未能完成播放（未播放包装器 ${this._taskMediaUnplayed} 个），保留未完成`,
        };
      }
      if (uncompleted === 0 && recordSkippedGroups === 0) {
        const finalSelected = selectInScope(doc, this.v3Parser.collectGroups(doc)) ?? [];
        const types = [...new Set(finalSelected.map((g) => g.type))];
        if (finalSelected.length > 0 && finalSelected.every((g) => g.kind === 'skip')) {
          this._log(`本任务范围内仅含阅读/讨论等说明内容块（${types.join('、')}），已执行阅读进度动作，待平台确认`);
          return {
            outcome: 'done',
            groups: 0,
            platformUnconfirmed: true,
            reason: '阅读内容已执行进度动作，待平台学习记录确认完成度',
            ...scopedOutcome(),
          };
        }

        // Try same-origin child iframes when the scope is empty or has no processable groups
        if (layoutZero && scope.startAnchor && finalSelected.length === 0) {
          const startAnchorEl = this._findScopeAnchor(doc, scope.startAnchor);
          const bandEndEl = scope.endAnchor ? this._findScopeAnchor(doc, scope.endAnchor) : null;
          const stTop = startAnchorEl?.getBoundingClientRect?.().top ?? 0;
          const enTop = bandEndEl?.getBoundingClientRect?.().top;
          const inBand = (el: Element): boolean => {
            const r = el.getBoundingClientRect?.();
            if (!r) return false;
            if (r.top < stTop - 80) return false;
            if (enTop !== undefined && enTop !== null && enTop > stTop + 60 && r.top >= enTop - 20) return false;
            return true;
          };
          const bandFrames = Array.from(doc.querySelectorAll('iframe')).filter(inBand);
          const bandVideos = Array.from(doc.querySelectorAll('video')).filter(inBand);
          this._log(`  区间内视觉范围扫描：iframe ${bandFrames.length} 个，video ${bandVideos.length} 个`);
          const frames = bandFrames.slice(0, 4);
          let crossOriginCount = 0;
          let childFound = false;
          for (const frame of frames) {
            let childDoc: Document | null = null;
            try { childDoc = frame.contentDocument; } catch { childDoc = null; }
            if (!childDoc) { crossOriginCount++; continue; }
            try {
              const childGroups = this.v3Parser.collectGroups(childDoc).filter(g => g.kind !== 'skip');
              if (!childGroups.length) continue;
              childFound = true;
              this._log(`  任务内容位于内嵌 iframe（非 skip 题组 ${childGroups.length} 个），进入 iframe 作答`);
              const sub = await this.solveV3InDocument({
                ...options,
                doc: childDoc,
                win: childDoc.defaultView ?? undefined,
                scope: new PublishTaskScope({}),
                publishQuiz: false,
              });
              this._log(`  内嵌 iframe 作答结束：${sub.outcome}${sub.reason ? '（' + sub.reason + '）' : ''}`);
              if (sub.outcome === 'done' || sub.outcome === 'already_done') {
                return {
                  outcome: sub.outcome,
                  groups: sub.groups,
                  platformUnconfirmed: true,
                  reason: sub.reason,
                  ...scopedOutcome(),
                };
              }
            } catch (err) {
              this._log(`  内嵌 iframe 作答异常：${err instanceof Error ? err.message : String(err)}`, 'warning');
            }
          }

          if (!childFound) {
            const allGroups = this.v3Parser.collectGroups(doc);
            const afterStart = startAnchorEl
              ? allGroups.filter(g => g.element && !startAnchorEl.contains(g.element) && Boolean(startAnchorEl.compareDocumentPosition(g.element) & Node.DOCUMENT_POSITION_FOLLOWING))
              : allGroups;
            const afterNonSkip = afterStart.filter(g => g.kind !== 'skip');
            const counts: Record<string, number> = {};
            for (const g of allGroups) { const t = g.type || 'unknown'; counts[t] = (counts[t] || 0) + 1; }
            this._log(`  区间无题组诊断：页内全部题组 ${allGroups.length} 个 ${JSON.stringify(counts)}，start 之后题组 ${afterStart.length} 个（非 skip ${afterNonSkip.length} 个），不可读 iframe ${crossOriginCount} 个`);
          }
        }

        // 纯文本/技能说明节（不依赖 layoutZero）：区间内确有正文/媒体内容才进入平台进度确认路径
        if (scope.startAnchor && finalSelected.length === 0) {
          const bandTextBlocks = this._bandContentBlocks(doc, scope);
          const bandNonGroupMedia = this._bandElementsInScope(
            doc,
            scope,
            'video, audio, [data-lexical-node-type="insert-video"], [data-lexical-node-type="insert-audio"]',
          ).filter((el) => !el.closest('[data-ipublish-question-group-type]'));
          const nonGroupIframes = this._bandElementsInScope(doc, scope, 'iframe')
            .filter((f) => !f.closest('[data-ipublish-question-group-type]'));
          if (bandTextBlocks.length > 0 || bandNonGroupMedia.length > 0 || progressPass.playedMedia > 0) {
            if (nonGroupIframes.length > 0 && bandTextBlocks.length === 0 && progressPass.playedMedia === 0) {
              return {
                outcome: 'error',
                groups: 0,
                reason: `本节含 ${nonGroupIframes.length} 个内嵌活动/iframe 组件，未能在平台内确认完成`,
              };
            }
            this._log('区间内无未作答题组，已执行媒体播放/折叠展开/滚动阅读动作，交由平台学习记录确认完成度');
            return {
              outcome: 'done',
              groups: 0,
              platformUnconfirmed: true,
              reason: bandTextBlocks.length > 0
                ? '纯文本/说明区间已执行阅读进度动作，待平台学习记录确认'
                : '已执行区间阅读/媒体进度动作，待平台学习记录确认完成度',
              ...scopedOutcome(),
            };
          }
          if (layoutZero) {
            return {
              outcome: 'error',
              groups: 0,
              reason: '区间内仅定位到标题或未加载出可确认进度的正文/媒体/题组，保留未完成',
            };
          }
        } else if (layoutZero && scope.startAnchor && uncompleted === 0) {
          const bandTextBlocks = this._bandContentBlocks(doc, scope);
          if (bandTextBlocks.length > 0) {
            this._log('区间内无标准题组，已执行正文曝光与阅读进度动作，待平台学习记录确认');
            return {
              outcome: 'done',
              groups: 0,
              platformUnconfirmed: true,
              reason: '纯文本/说明区间已执行阅读进度动作，待平台学习记录确认',
              ...scopedOutcome(),
            };
          }
        }
      }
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
    // 题组完成后再补一次区间媒体/阅读进度动作，避免小节因题组外组件未达 100% 而卡在 50%
    const tailProgress = scope.startAnchor
      ? await this._completeSectionProgressPass(doc, scope, signal, options)
      : { playedMedia: 0, mediaFailed: false, textBlocks: 0, readingBlocks: 0, readingFailed: false, finishNodeObserved: false };
    if (tailProgress.readingFailed) {
      return {
        outcome: 'error',
        groups: groupsProcessed,
        reason: this._stop(signal)
          ? '已停止'
          : '题组外正文连续可见时间未达到设定的阅读时长，保留未完成',
        ...scopedOutcome(),
      };
    }
    return {
      outcome: 'done',
      groups: groupsProcessed,
      platformUnconfirmed: mediaCompleted || tailProgress.playedMedia > 0 || tailProgress.mediaFailed || tailProgress.textBlocks > 0 ? true : undefined,
      reason: tailProgress.mediaFailed ? '部分题组外媒体未能确认播放，待平台进度核验' : undefined,
      ...scopedOutcome(),
    };
  }

  // ----------------------------------------------------------------------- //
  // 单元测试
  // ----------------------------------------------------------------------- //

  private _quizIframes(doc: Document): HTMLIFrameElement[] {
    return [
      ...doc.querySelectorAll('iframe[src*="/learner/testing/"]'),
    ] as HTMLIFrameElement[];
  }

  private _quizIframe(doc: Document): HTMLIFrameElement | null {
    const all = this._quizIframes(doc);
    const docWin = doc.defaultView ?? this._win;
    return all.find((frame) => isReallyVisible(frame, docWin)) ?? all[0] ?? null;
  }

  /** 从测验链接或 URL 中拆分开提取「试卷标识」与「任务标识」，避免同 taskId 导致不同试卷串卷。 */
  private _extractQuizIdentifiers(raw: string): { paperIds: string[]; taskIds: string[] } {
    const text = String(raw ?? '').trim();
    const paperIds: string[] = [];
    const taskIds: string[] = [];
    if (!text) return { paperIds, taskIds };
    const pushPaper = (value: string) => {
      const normalized = value.trim().toLowerCase();
      if (normalized && !paperIds.includes(normalized)) paperIds.push(normalized);
    };
    const pushTask = (value: string) => {
      const normalized = value.trim().toLowerCase();
      if (normalized && !taskIds.includes(normalized)) taskIds.push(normalized);
    };
    const pathMatch = /\/learner\/testing\/(?:paper|exam|quiz|test)?\/?([a-z0-9_-]+)/i.exec(text);
    if (pathMatch?.[1] && !/^(?:index|paper|exam|quiz|test|html)$/i.test(pathMatch[1])) {
      pushPaper(pathMatch[1]);
    }
    try {
      const parsed = new URL(text, 'https://ucontent.unipus.cn');
      for (const key of [
        'paperId',
        'paper_id',
        'examId',
        'exam_id',
        'quizId',
        'quiz_id',
        'testId',
        'test_id',
      ]) {
        const value = parsed.searchParams.get(key);
        if (value) pushPaper(value);
      }
      for (const key of ['taskId', 'task_id', 'resourceId', 'resource_id']) {
        const value = parsed.searchParams.get(key);
        if (value) pushTask(value);
      }
      const segments = parsed.pathname.split('/').filter(Boolean);
      const last = segments.at(-1) ?? '';
      if (last && !/\.(?:html?|js|css)$/i.test(last) && !/^(?:testing|learner|paper|exam|quiz)$/i.test(last)) {
        pushPaper(last);
      }
    } catch {
      // 非完整 URL 时按纯试卷标识处理
      if (/^[a-z0-9_-]{1,64}$/i.test(text)) pushPaper(text);
    }
    return { paperIds, taskIds };
  }

  private _quizLinkIdentifiers(link: Element): {
    urls: string[];
    paperIds: string[];
    taskIds: string[];
  } {
    const urls: string[] = [];
    const paperIds: string[] = [];
    const taskIds: string[] = [];
    const pushUrl = (value: string) => {
      const trimmed = value.trim();
      if (trimmed && !urls.includes(trimmed)) urls.push(trimmed);
    };
    const pushPaper = (value: string) => {
      const normalized = value.trim().toLowerCase();
      if (normalized && !paperIds.includes(normalized)) paperIds.push(normalized);
    };
    const pushTask = (value: string) => {
      const normalized = value.trim().toLowerCase();
      if (normalized && !taskIds.includes(normalized)) taskIds.push(normalized);
    };
    const paperAttrs = ['data-paper-id', 'data-quiz-id', 'data-exam-id', 'data-test-id'];
    const taskAttrs = ['data-task-id', 'data-resource-id'];
    const urlAttrs = ['data-url', 'data-href', 'data-src', 'href', 'src'];
    const nodes: Element[] = [
      link,
      ...link.querySelectorAll(
        'a[href], [data-paper-id], [data-quiz-id], [data-exam-id], [data-test-id], [data-task-id], [data-resource-id], [data-url], [data-href]',
      ),
    ];
    for (const node of nodes) {
      for (const name of paperAttrs) {
        const val = attrOf(node, name);
        if (val) pushPaper(val);
      }
      for (const name of taskAttrs) {
        const val = attrOf(node, name);
        if (val) pushTask(val);
      }
      for (const name of urlAttrs) {
        const val = attrOf(node, name);
        if (!val) continue;
        if (val.includes('/learner/testing/')) pushUrl(val);
        const extracted = this._extractQuizIdentifiers(val);
        for (const id of extracted.paperIds) pushPaper(id);
        for (const id of extracted.taskIds) pushTask(id);
      }
    }
    return { urls, paperIds, taskIds };
  }

  /** 将测验 URL 规范化为完整可精确比较的键（origin + 去尾斜杠 pathname + 排序后的查询参数）。 */
  private _normalizeQuizUrl(raw: string, baseHref?: string): string {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    try {
      const parsed = new URL(text, baseHref || 'https://ipub.unipus.cn');
      const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
      const entries = [...parsed.searchParams.entries()].sort(
        ([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv),
      );
      const query = entries.length
        ? `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : '';
      return `${parsed.origin.toLowerCase()}${pathname}${query}`;
    } catch {
      return '';
    }
  }

  private _quizIframeOwnership(
    iframe: HTMLIFrameElement,
    link?: Element | null,
  ): 'owned' | 'conflict' | 'unknown' {
    const src = String(iframe.getAttribute('src') ?? '').trim();
    if (!link) return 'unknown';
    const baseHref = this._documentHref(iframe.ownerDocument) || 'https://ipub.unipus.cn';
    const { urls, paperIds, taskIds } = this._quizLinkIdentifiers(link);
    const frame = this._extractQuizIdentifiers(src);
    const normalizedSrc = this._normalizeQuizUrl(src, baseHref);

    if (urls.length || paperIds.length || taskIds.length) {
      // 1. 优先校验试卷标识：双方均有试卷标识且不一致时（即便 taskId 相同），立即判定 conflict 禁止复用
      if (paperIds.length && frame.paperIds.length) {
        const paperMatched = paperIds.some((id) => frame.paperIds.includes(id));
        if (!paperMatched) return 'conflict';
      }

      // 2. 规范化完整 URL 全等
      const urlMatched =
        Boolean(normalizedSrc) &&
        urls.some((u) => {
          const normalizedLinkUrl = this._normalizeQuizUrl(u, baseHref);
          return Boolean(normalizedLinkUrl) && normalizedSrc === normalizedLinkUrl;
        });
      if (urlMatched) return 'owned';

      // 3. 试卷标识显式一致（且若双方均有 taskId 时不冲突）
      if (paperIds.length && frame.paperIds.length) {
        const taskConflict =
          taskIds.length > 0 &&
          frame.taskIds.length > 0 &&
          !taskIds.some((id) => frame.taskIds.includes(id));
        return taskConflict ? 'conflict' : 'owned';
      }

      // 4. 仅当至少一方缺失试卷标识时，才允许在 URL 路径不冲突前提下按 taskId 判定归属
      if (taskIds.length && frame.taskIds.length) {
        const taskMatched = taskIds.some((id) => frame.taskIds.includes(id));
        if (!taskMatched) return 'conflict';
        if (urls.length && normalizedSrc) {
          const samePath = urls.some((u) => {
            try {
              const a = new URL(u, baseHref);
              const b = new URL(src, baseHref);
              return (
                a.origin.toLowerCase() === b.origin.toLowerCase() &&
                a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '')
              );
            } catch {
              return false;
            }
          });
          if (!samePath) return 'conflict';
        }
        return 'owned';
      }

      if (src) return 'conflict';
    }
    if (link.contains(iframe)) return 'owned';
    return 'unknown';
  }

  /**
   * 仅返回能够确认归属于当前任务对应测验的可见试卷 iframe；无法确认归属时返回 `null`。
   */
  private _findOwnedQuizIframe(
    doc: Document,
    options: {
      links?: readonly Element[];
      publishQuiz?: boolean;
    },
  ): HTMLIFrameElement | null {
    const docWin = doc.defaultView ?? this._win;
    const visible = this._quizIframes(doc).filter((frame) => isReallyVisible(frame, docWin));
    if (!visible.length) return null;
    const links = options.links ?? [];
    if (options.publishQuiz && !links.length) {
      return visible[0] ?? null;
    }
    if (links.length === 1) {
      for (const frame of visible) {
        if (this._quizIframeOwnership(frame, links[0]) === 'owned') {
          return frame;
        }
      }
    }
    return null;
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
    const preExistingFrames = new Map<HTMLIFrameElement, string>(
      this._quizIframes(doc).map((frame) => [
        frame,
        String(frame.getAttribute('src') ?? '').trim(),
      ]),
    );
    const ownedExisting = this._findOwnedQuizIframe(doc, {
      links: link ? [link] : [],
      publishQuiz: options.publishQuiz,
    });
    let iframe: HTMLIFrameElement | null = ownedExisting;

    const pickActivatedQuizIframe = (): HTMLIFrameElement | null => {
      const candidates = this._quizIframes(doc);
      // 1) 优先新挂载、src 发生变化或可明确绑定到当前测验链接的 iframe
      for (const frame of candidates) {
        const src = String(frame.getAttribute('src') ?? '').trim();
        const ownership = this._quizIframeOwnership(frame, link);
        if (ownership === 'conflict') continue;
        if (ownership === 'owned') return frame;
        if (!preExistingFrames.has(frame) || preExistingFrames.get(frame) !== src) {
          return frame;
        }
      }
      // 2) 无 scope 且文档仅有单一测验卡片、无 ID 冲突时，允许接管既有 iframe（兼容直接挂载单测）
      if (
        !options.scope &&
        link &&
        doc.querySelectorAll('[data-lexical-node-type="quiz-paper-link"]').length === 1
      ) {
        const fallback = candidates.find(
          (frame) => this._quizIframeOwnership(frame, link) !== 'conflict',
        );
        if (fallback) return fallback;
      }
      return null;
    };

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

      // 阶段 1：等待异步测试须知弹窗（acknowledge_btn__）或测试 iframe 两者之一出现，
      // 绝不在第 0ms 弹窗尚未渲染时提前跳出；见到 acknowledge 后点击它。
      const ackStart = this.now();
      const ackAttempts = Math.max(1, Math.ceil(ackTimeout / pollMs) + 1);
      let lastAckClickAt = -Infinity;
      let ackClicked = false;
      for (let attempt = 0; ; attempt += 1) {
        if (this._stop(signal)) return null;
        const foundIframe = pickActivatedQuizIframe();
        if (foundIframe) break;
        const acknowledge = doc.querySelector('[class*="acknowledge_btn__"]');
        if (acknowledge) {
          const now = this.now();
          if (!ackClicked || now - lastAckClickAt >= 500) {
            safeClick(acknowledge, docWin);
            ackClicked = true;
            lastAckClickAt = now;
          }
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

      // 阶段 2：等待 iframe 出现；若弹窗晚到则继续兜底点击 acknowledge / 封面。
      const iframeStart = this.now();
      const iframeAttempts = Math.max(1, Math.ceil(iframeTimeout / pollMs) + 1);
      for (let attempt = 0; ; attempt += 1) {
        if (this._stop(signal)) return null;
        iframe = pickActivatedQuizIframe();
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
        this._log('单元测试页面未按时加载，保留未完成', 'error');
        this._log(
          `单元测试 iframe 未在预期时间内出现（ackClicked=${ackClicked}），保留未完成`,
          'debug',
        );
        return null;
      }
    }
    this._activeQuizIframe = iframe;

    const readLiveFrameDoc = (): { doc: Document | null; win: Window | null } => {
      const liveIframe =
        iframe && iframe.isConnected
          ? iframe
          : pickActivatedQuizIframe() ?? this._quizIframe(doc) ?? iframe!;
      if (liveIframe) this._activeQuizIframe = liveIframe;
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
        this._log('单元测试 iframe 跨域，切换到 FrameBridge 通道', 'debug');
        try {
          const ok = await options.onCrossOriginQuizFrame(frameWin);
          if (ok) {
            this._quizFrameHandled = true;
            return null;
          }
        } catch (error) {
          this._log(
            `跨域单元测试连接失败：${error instanceof Error ? error.message : String(error)}`,
            'error',
          );
        }
        return null;
      }
      this._log('单元测试跨域页面无法连接，保留未完成', 'error');
      return null;
    };

    const initial = readLiveFrameDoc();
    if (!initial.doc) {
      return handleCrossOrigin(initial.win);
    }

    // 阶段 3：每次轮询重新读取 iframe.contentDocument（导航完成时会替换初始 about:blank 文档）。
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
                'input:not([type="hidden"]), textarea, [data-dig-empty-id], [role="radio"], [role="combobox"]',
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

  private _isQuizButtonDisabled(element: Element): boolean {
    if ((element as HTMLButtonElement).disabled) return true;
    if (element.getAttribute('aria-disabled') === 'true') return true;
    const cls = String(element.getAttribute('class') ?? '');
    return /(?:^|[\s_-])disabled(?:$|[\s_-])|(?:^|[\s_-])(?:is|btn|button)Disabled(?:$|[\s_-])|ant-btn-disabled/i.test(
      cls,
    );
  }

  private _findVisibleQuizButtons(
    root: Document | Element | null,
    matcher: RegExp,
    options: { excludeQuestionGroups?: boolean } = {},
  ): Element[] {
    if (!root) return [];
    const ownerDoc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
    const win = ownerDoc?.defaultView ?? this._win;
    try {
      const BTN_CONTAINER_SELECTOR =
        'button, [role="button"], a, [class*="i-button_default-container"], [class*="i-button_container"]';
      const raw = [
        ...root.querySelectorAll('button, [role="button"], a, span, div'),
      ].filter((element) => {
        if (!matcher.test(cleanSubmitText(element))) return false;
        if (
          options.excludeQuestionGroups &&
          element.closest('[data-ipublish-question-group-type]')
        ) {
          return false;
        }
        if (!isReallyVisible(element, win)) return false;
        if (this._isQuizButtonDisabled(element)) return false;
        const ancestorBtn = element.closest(BTN_CONTAINER_SELECTOR);
        if (ancestorBtn && ancestorBtn !== element && this._isQuizButtonDisabled(ancestorBtn)) {
          return false;
        }
        return true;
      });
      const result: Element[] = [];
      const seen = new Set<Element>();
      for (const element of raw) {
        const ancestorBtn = element.closest(BTN_CONTAINER_SELECTOR);
        if (
          ancestorBtn &&
          ancestorBtn !== element &&
          matcher.test(cleanSubmitText(ancestorBtn)) &&
          isReallyVisible(ancestorBtn, win) &&
          !this._isQuizButtonDisabled(ancestorBtn)
        ) {
          if (!seen.has(ancestorBtn)) {
            seen.add(ancestorBtn);
            result.push(ancestorBtn);
          }
          continue;
        }
        const tag = element.tagName.toLowerCase();
        const isContainer =
          tag === 'button' ||
          tag === 'a' ||
          element.getAttribute('role') === 'button' ||
          element.matches(BTN_CONTAINER_SELECTOR);
        if (!isContainer) {
          if (raw.some((other) => other !== element && element.contains(other))) continue;
        }
        if (!seen.has(element)) {
          seen.add(element);
          result.push(element);
        }
      }
      return result;
    } catch {
      return [];
    }
  }

  private _quizConfirmButton(doc: Document | null): Element | null {
    if (!doc) return null;
    const win = doc.defaultView ?? this._win;
    try {
      const dialogScopes = doc.querySelectorAll(
        '.ant-modal-footer, .ant-modal-confirm-btns, .ant-modal, [role="dialog"]',
      );
      for (const scope of dialogScopes) {
        if (!isReallyVisible(scope, win)) continue;
        const buttons = this._findVisibleQuizButtons(
          scope,
          /^(?:确定|确认|确认提交|确定提交|确认交卷)$/,
        );
        if (buttons.length) return buttons[0];
      }
      const fallback = this._findVisibleQuizButtons(doc, /^确定$/, {
        excludeQuestionGroups: true,
      });
      return fallback[0] ?? null;
    } catch {
      return null;
    }
  }

  private _extractQuizRound(text: string): number | null {
    let best: number | null = null;
    for (const match of String(text ?? '').matchAll(/第\s*(\d+)\s*轮/g)) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && (best === null || value > best)) best = value;
    }
    return best;
  }

  private _extractQuizResultTokens(text: string): string[] {
    const body = String(text ?? '');
    const patterns = [
      /(?:最终|本轮|本次)(?:得分|成绩)\s*[：:]?\s*\d+(?:\.\d+)?(?:\s*分)?/g,
      /共?答对\s*\d+\s*(?:\/\s*\d+\s*题?|题)/g,
      /(?:(?:最终|本轮|本次)?(?:答题)?正确率)\s*(?:[：:]\s*\d+(?:\.\d+)?\s*%?|\d+(?:\.\d+)?\s*%)/g,
    ];
    const excludedPrefix =
      /(?:要求|目标|需(?:要)?|至少|必须|达到|不低于|高于|超过|及格|合格|达标|标准|条件|及格线|合格线|最低|最高|平均|累计|历史|上一?轮|上一?次|上一?回|前一?轮|前一?次|往期)[ \t]*[：:，,]?[ \t]*$/;
    const excludedSuffix =
      /^[ \t]*(?:分|题)?[ \t]*(?:及以上|以上|及格|方可|即可|才可|才能|可通过|(?:为|算)?(?:合格|达标))/;
    const tokens: string[] = [];
    for (const pattern of patterns) {
      for (const match of body.matchAll(pattern)) {
        const index = match.index ?? 0;
        if (excludedPrefix.test(body.slice(0, index))) continue;
        if (excludedSuffix.test(body.slice(index + match[0].length))) continue;
        tokens.push(match[0].replace(/\s+/g, ' ').trim());
      }
    }
    return tokens;
  }

  private _extractQuizPostSubmitMarkers(text: string): string[] {
    const body = String(text ?? '');
    const keywords = [
      '最终得分',
      '本轮得分',
      '本次得分',
      '本轮成绩',
      '本次成绩',
      '再次作答',
      '重新挑战',
      '重新作答',
      '再答一次',
      '再测一次',
      '再来一轮',
      '进入下一轮',
      '继续挑战',
      '答案解析',
      '查看解析',
      '答题报告',
      '答题结果',
      '成绩提交',
    ];
    const markers: string[] = [];
    for (const keyword of keywords) {
      let from = 0;
      for (;;) {
        const idx = body.indexOf(keyword, from);
        if (idx < 0) break;
        markers.push(keyword);
        from = idx + keyword.length;
      }
    }
    return markers;
  }

  private _hasAddedCounts(before: readonly string[], after: readonly string[]): boolean {
    if (!after.length) return false;
    if (!before.length) return true;
    const counts = new Map<string, number>();
    for (const item of before) counts.set(item, (counts.get(item) ?? 0) + 1);
    for (const item of after) {
      const remaining = counts.get(item) ?? 0;
      if (remaining <= 0) return true;
      counts.set(item, remaining - 1);
    }
    return false;
  }

  private _hasFinalScoreText(text: string): boolean {
    const body = String(text ?? '');
    const match = /最终得分/.exec(body);
    if (!match) return false;
    const before = body.slice(0, match.index);
    const after = body.slice(match.index + match[0].length);
    if (/(?:要求|目标|至少|必须|不低于|及格)\s*$/.test(before)) return false;
    if (/^\s*(?:[：:]?\s*\d+(?:\.\d+)?\s*分?)?\s*(?:及以上|以上|及格|方可|达标)/.test(after)) {
      return false;
    }
    return true;
  }

  private _isQuizGraded(
    quizDoc: Document,
    snapshot: {
      preRound: number | null;
      preResultTokens: readonly string[];
      prePostMarkers: readonly string[];
      confirmClicked: boolean;
    },
  ): boolean {
    const bodyText = this._quizBodyText(quizDoc);
    if (this._hasFinalScoreText(bodyText)) return true;
    const curResultTokens = this._extractQuizResultTokens(bodyText);
    if (this._hasAddedCounts(snapshot.preResultTokens, curResultTokens)) return true;
    if (snapshot.preRound !== null) {
      const curRound = this._extractQuizRound(bodyText);
      if (curRound !== null && curRound > snapshot.preRound) return true;
    }
    const stillHasSubmit = this._findVisibleQuizButtons(quizDoc, /^提交$/, {
      excludeQuestionGroups: true,
    }).some((el) => {
      const win = quizDoc.defaultView ?? this._win;
      if (!isLayoutAvailable(win)) return true;
      try {
        const rect = el.getBoundingClientRect();
        const vw = win?.innerWidth ?? 0;
        if (vw > 0 && (rect.right <= 0 || rect.left >= vw)) return false;
      } catch {
        // ignore
      }
      return true;
    });
    if (stillHasSubmit) return false;
    const curPostMarkers = this._extractQuizPostSubmitMarkers(bodyText);
    return this._hasAddedCounts(snapshot.prePostMarkers, curPostMarkers);
  }

  /** 元素已在横向视口内时避免 `inline: 'center'` 滚偏横向轮播，直接复用 `safeClick`。 */
  private _clickQuizControl(el: Element, win: Window | null): boolean {
    if (isLayoutAvailable(win)) {
      try {
        const rect = el.getBoundingClientRect();
        const vw = win?.innerWidth ?? 0;
        if (vw > 0 && rect.width > 0 && rect.right > 0 && rect.left < vw) {
          return safeClick(el, win, { block: 'nearest', inline: 'nearest' });
        }
      } catch {
        // ignore
      }
    }
    return safeClick(el, win);
  }

  /** 横向轮播小测：仅当目标真正超出视口右缘/左缘时，点击视口内的「下一题 / 上一题」滑入。 */
  private async _slideQuizCarouselToGroup(
    quizDoc: Document,
    quizWin: Window | null,
    targetEl: Element,
    signal?: AbortSignal,
    options: { allowBack?: boolean } = {},
  ): Promise<void> {
    if (!isLayoutAvailable(quizWin)) return;
    let prevLeft: number | null = null;
    for (let step = 0; step < 6; step += 1) {
      if (this._stop(signal)) return;
      let offRight = false;
      let offLeft = false;
      let curLeft: number | null = null;
      const vw = quizWin?.innerWidth ?? 0;
      if (vw <= 0) return;
      try {
        const rect = targetEl.getBoundingClientRect();
        offRight = rect.width > 0 && rect.left >= Math.max(120, vw - 8);
        offLeft = Boolean(options.allowBack && rect.width > 0 && rect.right <= 8);
        curLeft = rect.left;
      } catch {
        break;
      }
      if (!offRight && !offLeft) break;
      if (prevLeft !== null && curLeft !== null && Math.abs(curLeft - prevLeft) < 1) break;
      prevLeft = curLeft;
      const navMatcher = offLeft ? /^上一题$/ : /^下一题$/;
      const navButtons = this._findVisibleQuizButtons(quizDoc, navMatcher);
      const inViewNav = navButtons.find((btn) => {
        try {
          const r = btn.getBoundingClientRect();
          return r.width > 0 && r.right > 0 && r.left < vw;
        } catch {
          return false;
        }
      });
      if (!inViewNav || !this._clickQuizControl(inViewNav, quizWin)) break;
      try {
        await this.sleepFn(350);
      } catch {
        return;
      }
    }
  }

  /** 仅用于 debug 级日志：输出测验页按钮摘要，避免污染默认用户日志。 */
  private _quizDiagnostic(liveDoc: Document): string {
    const win = liveDoc.defaultView ?? this._win;
    const btnLabels: string[] = [];
    try {
      const seen = new Set<string>();
      for (const el of liveDoc.querySelectorAll(
        'button, [role="button"], a, [class*="btn"], [class*="button"], [class*="submit"], [class*="confirm"]',
      )) {
        if (!isReallyVisible(el, win)) continue;
        const label = cleanSubmitText(el);
        if (!label || label.length > 20 || seen.has(label)) continue;
        seen.add(label);
        btnLabels.push(label);
        if (btnLabels.length >= 10) break;
      }
    } catch {
      // ignore
    }
    const tail = this._quizBodyText(liveDoc).replace(/\s+/g, ' ').trim().slice(-160);
    return `buttons=[${btnLabels.join(', ')}] tail="${tail}"`;
  }

  /** 多轮小测出分后若出现「成绩提交」按钮，点击并等待二次确认或「最终得分」落盘。 */
  private async _finalizeQuizScoreSubmit(
    quizDoc: Document,
    options: SolveQuizOptions,
    resolveLiveDoc: () => Document = () => quizDoc,
    isQuizFrameClosed?: () => boolean,
  ): Promise<boolean | null> {
    const initialDoc = resolveLiveDoc();
    const quizWin = initialDoc.defaultView ?? this._win;
    const signal = options.signal ?? this._signal;
    let scoreBtns = this._findVisibleQuizButtons(initialDoc, /^成绩提交$/);
    if (
      !scoreBtns.length &&
      isLayoutAvailable(quizWin) &&
      !this._hasFinalScoreText(this._quizBodyText(initialDoc)) &&
      /本轮得分|本次得分|继续挑战/.test(this._quizBodyText(initialDoc))
    ) {
      try {
        await this.sleepFn(350);
      } catch {
        return false;
      }
      scoreBtns = this._findVisibleQuizButtons(resolveLiveDoc(), /^成绩提交$/);
    }
    const scoreBtn = scoreBtns[0];
    if (!scoreBtn) return null;
    if (!this._clickQuizControl(scoreBtn, quizWin)) {
      this._log('「成绩提交」按钮点击失败，请手动确认最终成绩', 'error');
      return false;
    }
    this._log('已点击「成绩提交」，正在确认写入最终成绩...');
    const timeout = Math.max(200, Math.min(8000, options.confirmTimeoutMs ?? 8000));
    const pollMs = Math.max(20, Math.trunc(options.quizPollMs ?? 150));
    const maxAttempts = Math.max(1, Math.ceil(timeout / pollMs) + 1);
    const start = this.now();
    for (let attempt = 0; ; attempt += 1) {
      if (this._stop(signal)) return false;
      if (isQuizFrameClosed?.()) return true;
      const liveDoc = resolveLiveDoc();
      if (this._hasFinalScoreText(this._quizBodyText(liveDoc))) return true;
      let parentDoc: Document | null = null;
      try {
        parentDoc = liveDoc.defaultView?.parent?.document ?? null;
      } catch {
        parentDoc = null;
      }
      for (const candidate of [liveDoc, parentDoc, this._doc]) {
        const button = this._quizConfirmButton(candidate);
        if (!button) continue;
        safeClick(button, candidate?.defaultView ?? this._win);
        try {
          await this.sleepFn(Math.min(800, pollMs * 3));
        } catch {
          return true;
        }
        return true;
      }
      if (options.confirmInParent) {
        try {
          if (await options.confirmInParent()) {
            try {
              await this.sleepFn(Math.min(800, pollMs * 3));
            } catch {
              return true;
            }
            return true;
          }
        } catch {
          // ignore
        }
      }
      if (isQuizFrameClosed?.()) return true;
      if (this._hasFinalScoreText(this._quizBodyText(liveDoc))) return true;
      if (attempt >= maxAttempts || this.now() - start >= timeout) {
        this._log('「成绩提交」未能确认写入最终成绩，请手动检查', 'error');
        return false;
      }
      try {
        await this.sleepFn(pollMs);
      } catch {
        return false;
      }
    }
  }

  /** 提交后轮询确认弹窗或直接出分：quizDoc → parent.document → 外壳文档 → 外部回调。 */
  private async _confirmQuizSubmit(
    quizDoc: Document,
    options: SolveQuizOptions,
    snapshot?: {
      preRound: number | null;
      preResultTokens: readonly string[];
      prePostMarkers: readonly string[];
    },
    resolveLiveDoc: () => Document = () => quizDoc,
    isQuizFrameClosed?: () => boolean,
  ): Promise<{ confirmed: boolean; directGraded: boolean }> {
    const timeout = Math.max(0, options.confirmTimeoutMs ?? 10000);
    const pollMs = Math.max(20, Math.trunc(options.quizPollMs ?? 100));
    const maxAttempts = Math.max(1, Math.ceil(timeout / pollMs) + 1);
    const start = this.now();
    const gradedState = {
      preRound: snapshot?.preRound ?? null,
      preResultTokens: snapshot?.preResultTokens ?? [],
      prePostMarkers: snapshot?.prePostMarkers ?? [],
      confirmClicked: false,
    };
    for (let attempt = 0; ; attempt += 1) {
      if (isQuizFrameClosed?.()) {
        return { confirmed: true, directGraded: true };
      }
      const liveDoc = resolveLiveDoc();
      // 提交后直接出分（无确认弹窗）也算成功。
      if (this._isQuizGraded(liveDoc, gradedState)) {
        return { confirmed: true, directGraded: true };
      }
      let parentDoc: Document | null = null;
      try {
        parentDoc = liveDoc.defaultView?.parent?.document ?? null;
      } catch {
        parentDoc = null;
      }
      for (const candidate of [liveDoc, parentDoc, this._doc]) {
        const button = this._quizConfirmButton(candidate);
        if (!button) continue;
        safeClick(button, candidate?.defaultView ?? this._win);
        try {
          await this.sleepFn(pollMs);
        } catch {
          return { confirmed: true, directGraded: false };
        }
        return { confirmed: true, directGraded: false };
      }
      if (options.confirmInParent) {
        try {
          if (await options.confirmInParent()) {
            return { confirmed: true, directGraded: false };
          }
        } catch {
          // 父文档回调失败不阻断后续轮询
        }
      }
      if (attempt >= maxAttempts || this.now() - start >= timeout) {
        return { confirmed: false, directGraded: false };
      }
      try {
        await this.sleepFn(pollMs);
      } catch {
        return { confirmed: false, directGraded: false };
      }
    }
  }

  private _quizGroups(doc: Document, scope?: PublishTaskScope | null): PublishGroupRef[] {
    const groups = this.v3Parser.collectGroups(doc);
    if (!scope) return groups;
    return scope.select<PublishGroupRef>(doc, groups) ?? [];
  }

  /** 单元测试：预扫描 → 逐组作答 → `答题卡共计 N 题 N/N` 严格校验 → 提交。 */
  async solvePublishQuizInDocument(options: SolveQuizOptions = {}): Promise<boolean> {
    this.lastQuizOutcome = null;
    this._quizFrameHandled = false;
    this._activeQuizIframe = null;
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
    const ownedQuizIframe = this._findOwnedQuizIframe(doc, {
      links,
      publishQuiz: options.publishQuiz,
    });
    const hasOwnedQuizIframe = Boolean(ownedQuizIframe);
    if (!links.length && !options.publishQuiz && !hasOwnedQuizIframe) {
      this._log('当前任务没有单元测试链接');
      return false;
    }
    if (links.length > 1 && !hasOwnedQuizIframe) {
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
      Boolean(options.quizDocument) || (options.publishQuiz && !links.length && !hasOwnedQuizIframe);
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
    // ---- 预扫描：任何不支持/空位数不符 → 零 AI、零执行 ----
    const preScanPollMs = Math.max(80, Math.min(250, Math.trunc(options.quizPollMs ?? 200)));
    let totalQuestions = 0;
    for (const group of groups) {
      if (group.kind === 'skip') continue;
      if (!ALLOWED_QUIZ_KINDS.has(group.kind)) {
        this._log(`单元测试暂不支持题型：${group.type}`, 'warning');
        return false;
      }
      let questions = quizParser.parseGroup(group);
      if (group.kind !== 'link_match') {
        const countNodes = (): number => topLevelQuestionNodes(group.element).length;
        let nodes = countNodes();
        if (nodes && questions.length !== nodes) {
          try {
            group.element.scrollIntoView?.({ block: 'center' });
          } catch {
            // ignore
          }
          await this._revealGroup(group.element, quizExecutor);
          questions = quizParser.parseGroup(group);
          nodes = countNodes();
          if (nodes && questions.length !== nodes && isLayoutAvailable(quizWin)) {
            const waitStart = this.now();
            while (!this._stop(signal) && this.now() - waitStart < 3000) {
              try {
                await this.sleepFn(preScanPollMs);
              } catch {
                break;
              }
              try {
                group.element.scrollIntoView?.({ block: 'center' });
              } catch {
                // ignore
              }
              questions = quizParser.parseGroup(group);
              nodes = countNodes();
              if (!nodes || questions.length === nodes) break;
            }
          }
        }
        if (nodes && questions.length !== nodes) {
          const digEmpty = group.element.querySelectorAll('[data-dig-empty-id]').length;
          const rawInputs = group.element.querySelectorAll(
            'input:not([type="hidden"]), textarea',
          ).length;
          const opts = group.element.querySelectorAll('[data-option-value]').length;
          this._log(`题组小题数不符（${questions.length}/${nodes}），暂不作答`, 'warning');
          this._log(
            `小题数不符：${group.type}（${questions.length}/${nodes}，digEmpty=${digEmpty}, inputs=${rawInputs}, options=${opts}）`,
            'debug',
          );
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
      totalQuestions += questions.length;
    }

    let activePassages: string[] = [];
    const maxGroups = Math.max(1, Math.min(80, options.maxGroups ?? 80));
    let processed = 0;
    let executedQuestions = 0;
    const executedEntries: Array<{
      group: PublishGroupRef;
      questions: PublishQuestion[];
      answers: string[];
    }> = [];
    for (const group of groups) {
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
      const hasCarouselNext = this._findVisibleQuizButtons(quizDoc, /^下一题$/).length > 0;
      if (hasCarouselNext) {
        await this._slideQuizCarouselToGroup(quizDoc, quizWin, group.element, signal);
      } else {
        try {
          group.element.scrollIntoView?.({ block: 'center' });
        } catch {
          // ignore
        }
      }
      await this._revealGroup(group.element, quizExecutor);
      if (group.kind === 'link_match') {
        const ready = await quizParser.waitLinkNodes(
          group.element,
          options.linkNodeTimeoutMs ?? 12000,
          options.linkNodePollMs ?? 300,
          signal,
        );
        if (!ready) this._log('连线题节点文本未在超时内全部渲染，保留空节点占位继续', 'warning');
      }
      const questions = quizParser.parseGroup(group);
      if (!questions.length) continue;
      if (processed >= maxGroups) break;
      this.aiClient?.forceReset?.('单元测试题组');
      for (const passage of activePassages) this.aiClient?.addPassageIfNew?.(passage);
      const direction = quizParser.groupDirection(group.element);
      if (group.kind === 'dropdown') {
        await this._peekDropdownInto(questions, group.element, quizExecutor);
      }
      const mediaError = await this._prepareGroupMedia(group.element, {
        skipTranscription: false,
        signal,
      });
      if (mediaError) {
        this._log(mediaError, 'error');
        return false;
      }
      const prompt = this._withRetryHint(
        this.promptBuilder.buildGroupPrompt(questions, direction, group.type, group.kind, {
          materialCount: this._materialCount(retryHint),
        }),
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
      await this._slideQuizCarouselToGroup(quizDoc, quizWin, group.element, signal);
      const ok = await quizExecutor.executeGroup(group, questions, answers, { signal });
      if (!ok) return false;
      executedEntries.push({ group, questions, answers });
      executedQuestions += questions.length;
      processed += 1;
    }

    // 轮播小测偶发单题点击未落盘：若检测到已执行题组中存在未选漏题，用已缓存答案原位补答一次（零额外 AI 调用）
    if (executedEntries.length > 0) {
      const missing = executedEntries.filter(
        ({ group }) => group.element.isConnected && !quizParser.hasExistingAnswer(group.element, group.kind),
      );
      if (missing.length > 0) {
        this._log(`检测到单元测试有 ${missing.length} 组漏题，正在使用已生成答案补答...`, 'warning');
        for (const entry of missing) {
          if (this._stop(signal)) return false;
          await this._slideQuizCarouselToGroup(quizDoc, quizWin, entry.group.element, signal, {
            allowBack: true,
          });
          await quizExecutor.executeGroup(entry.group, entry.questions, entry.answers, { signal });
          if (isLayoutAvailable(quizWin)) {
            try {
              await this.sleepFn(250);
            } catch {
              return false;
            }
          }
        }
      }
    }

    // 主动触发 blur 促发 React 刷新末题答题卡计数，但保持严格的 `答题卡共计 N 题 N/N` 校验
    try {
      (quizDoc.activeElement as HTMLElement | null)?.blur?.();
    } catch {
      // ignore
    }
    const readStrictCard = (): { total: number; done: number; expected: number } | null => {
      const text = String(quizDoc.body?.innerText ?? quizDoc.body?.textContent ?? '');
      const card = /答题卡共计\s*(\d+)\s*题\s*(\d+)\s*\/\s*(\d+)/.exec(text);
      if (!card) return null;
      return { total: Number(card[1]), done: Number(card[2]), expected: Number(card[3]) };
    };
    const isCardComplete = (
      state: { total: number; done: number; expected: number } | null,
    ): boolean =>
      Boolean(state && state.total > 0 && state.total === state.done && state.done === state.expected);

    let cardState = readStrictCard();
    if (cardState && !isCardComplete(cardState) && isLayoutAvailable(quizWin)) {
      const waitPoll = Math.max(100, Math.min(300, Math.trunc(options.quizPollMs ?? 250)));
      const syncStart = this.now();
      while (!this._stop(signal) && this.now() - syncStart < 3000) {
        await this.sleepFn(waitPoll);
        cardState = readStrictCard();
        if (isCardComplete(cardState)) break;
      }
    }
    if (!cardState) {
      if (processed > 0 && totalQuestions > 0 && executedQuestions >= totalQuestions) {
        this._log(`未检测到答题卡汇总，已核对执行题数（${executedQuestions}/${totalQuestions}），继续提交`);
      } else {
        this._log('无法确认答题卡完成情况，不提交', 'error');
        this.lastQuizOutcome = 'failed';
        return false;
      }
    } else if (!isCardComplete(cardState)) {
      this._log(`答题卡未完成（${cardState.done}/${cardState.total}），不提交`, 'error');
      return false;
    }

    if (isLayoutAvailable(quizWin)) {
      try {
        await this.sleepFn(250);
      } catch {
        return false;
      }
    }
    const preSubmitText = this._quizBodyText(quizDoc);
    const preSnapshot = {
      preRound: this._extractQuizRound(preSubmitText),
      preResultTokens: this._extractQuizResultTokens(preSubmitText),
      prePostMarkers: this._extractQuizPostSubmitMarkers(preSubmitText),
    };
    const findEnabledSubmit = (): Element | undefined => {
      const outerSubmitCandidates = this._findVisibleQuizButtons(quizDoc, /^提交$/, {
        excludeQuestionGroups: true,
      });
      const submitCandidates = outerSubmitCandidates.length
        ? outerSubmitCandidates
        : this._findVisibleQuizButtons(quizDoc, /^提交$/);
      return submitCandidates.at(-1);
    };
    const readProblemProgress = (): { done: number; total: number } | null => {
      const m = /问题\s*(\d+)\s*\/\s*(\d+)/.exec(this._quizBodyText(quizDoc));
      return m ? { done: Number(m[1]), total: Number(m[2]) } : null;
    };
    let submit = findEnabledSubmit();
    // 轮播小测停在非末屏（如 问题 4/5）导致提交按钮置灰时，仅在存在进度推进或按钮解锁时沿视口内「下一题」前进
    if (!submit) {
      const vw = quizWin?.innerWidth ?? 0;
      for (let step = 0; step < 5; step += 1) {
        if (this._stop(signal)) return false;
        const nextButtons = this._findVisibleQuizButtons(quizDoc, /^下一题$/);
        const inViewNext =
          vw > 0 && isLayoutAvailable(quizWin)
            ? nextButtons.find((btn) => {
                try {
                  const r = btn.getBoundingClientRect();
                  return r.width > 0 && r.right > 0 && r.left < vw;
                } catch {
                  return false;
                }
              })
            : nextButtons[0];
        if (!inViewNext) break;
        const beforeProg = readProblemProgress();
        if (!beforeProg || beforeProg.done >= beforeProg.total) break;
        this._clickQuizControl(inViewNext, quizWin);
        try {
          await this.sleepFn(350);
        } catch {
          return false;
        }
        const lateMissing = executedEntries.filter(
          ({ group }) =>
            group.element.isConnected && !quizParser.hasExistingAnswer(group.element, group.kind),
        );
        for (const entry of lateMissing) {
          if (this._stop(signal)) return false;
          await quizExecutor.executeGroup(entry.group, entry.questions, entry.answers, { signal });
        }
        submit = findEnabledSubmit();
        if (submit) break;
        const afterProg = readProblemProgress();
        if (!afterProg || afterProg.done === beforeProg.done) break;
      }
    }
    if (!submit && isLayoutAvailable(quizWin)) {
      const waitSubmitStart = this.now();
      while (!this._stop(signal) && this.now() - waitSubmitStart < 2000) {
        try {
          await this.sleepFn(200);
        } catch {
          return false;
        }
        submit = findEnabledSubmit();
        if (submit) break;
      }
    }
    if (!submit) {
      this._log('未找到单元测试提交按钮', 'error');
      this._log(`[quiz-diag] no submit: ${this._quizDiagnostic(quizDoc)}`, 'debug');
      return false;
    }
    const activeQuizIframe =
      !directQuizDocument && !sameDocument ? (this._activeQuizIframe ?? ownedQuizIframe) : null;
    const resolveLiveQuizDoc = (): Document => {
      if (directQuizDocument || sameDocument) return quizDoc;
      if (activeQuizIframe?.isConnected) {
        try {
          const live = activeQuizIframe.contentDocument;
          if (live?.body) return live;
        } catch {
          // ignore
        }
      }
      try {
        if (quizDoc.defaultView && !quizDoc.defaultView.closed) {
          const live = quizDoc.defaultView.document;
          if (live?.body) return live;
        }
      } catch {
        // ignore
      }
      const liveIframe = this._findOwnedQuizIframe(doc, {
        links,
        publishQuiz: options.publishQuiz,
      });
      try {
        const live = liveIframe?.contentDocument ?? null;
        if (live?.body) return live;
      } catch {
        // ignore
      }
      return quizDoc;
    };
    // 仅当活跃测验 iframe 真正脱离 DOM 或窗口关闭时视为已关闭，不将瞬时不可见误判为完成
    const isQuizFrameClosed =
      directQuizDocument || sameDocument || !activeQuizIframe
        ? undefined
        : (): boolean => {
            if (!activeQuizIframe.isConnected) return true;
            try {
              if (!quizDoc.defaultView || quizDoc.defaultView.closed) return true;
            } catch {
              return true;
            }
            return false;
          };
    await this._slideQuizCarouselToGroup(quizDoc, quizWin, submit, signal);
    this._clickQuizControl(submit, quizWin);
    const confirmOutcome = await this._confirmQuizSubmit(
      quizDoc,
      options,
      preSnapshot,
      resolveLiveQuizDoc,
      isQuizFrameClosed,
    );
    const gradedSnapshot = {
      ...preSnapshot,
      confirmClicked: confirmOutcome.confirmed && !confirmOutcome.directGraded,
    };
    if (
      !confirmOutcome.confirmed &&
      !isQuizFrameClosed?.() &&
      !this._isQuizGraded(resolveLiveQuizDoc(), gradedSnapshot)
    ) {
      this._log('单元测试提交后未找到确认按钮，保留未完成', 'error');
      this._log(`[quiz-diag] no confirm: ${this._quizDiagnostic(resolveLiveQuizDoc())}`, 'debug');
      this.lastQuizOutcome = 'failed';
      return false;
    }

    const timeout = Math.max(100, options.quizTimeoutMs ?? 30000);
    const pollMs = Math.max(20, Math.trunc(options.quizPollMs ?? 100));
    const start = this.now();
    for (;;) {
      if (this._stop(signal)) return false;
      if (isQuizFrameClosed?.()) {
        this._log('单元测试提交后测验框已关闭，提交完成', 'success');
        this.lastQuizOutcome = 'done';
        return true;
      }
      const liveDoc = resolveLiveQuizDoc();
      if (this._isQuizGraded(liveDoc, gradedSnapshot)) {
        const finalized = await this._finalizeQuizScoreSubmit(
          liveDoc,
          options,
          resolveLiveQuizDoc,
          isQuizFrameClosed,
        );
        if (finalized === false) {
          this.lastQuizOutcome = 'failed';
          return false;
        }
        this._log('单元测试提交完成', 'success');
        this.lastQuizOutcome = 'done';
        return true;
      }
      if (this.now() - start >= timeout) {
        this._log('单元测试等待最终得分超时，保留未完成', 'error');
        this._log(`[quiz-diag] score timeout: ${this._quizDiagnostic(liveDoc)}`, 'debug');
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
