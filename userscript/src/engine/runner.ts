/**
 * 顶层运行时控制器 + iframe 子端工作器。
 *
 * 设计要点：
 * - 目录页 / 播放器页在真实油猴环境中是**两次整页加载**，因此所有跨页状态都写入
 *   `SessionStore`（`GM_getValue` / `GM_setValue`），并通过 `ownerTabId` + 心跳
 *   避免两个标签页同时跑同一批任务；
 * - 播放器页只负责「执行当前 activeTask」：v2 直接调用编排器，v3 优先同源直跑，
 *   跨域时走 `FrameBridgeHost` RPC，并转发 iframe 内的实时日志；
 * - 一个批次结束后把 `session.stop()`，失败任务保留勾选（`failedIds` 防止自动重开
 *   死循环），用户再次点击「开始处理」即可断点续跑。
 */

import { AccuracyController, effectiveScoreThreshold } from '../core/accuracyControl';
import {
  AnswerCache,
  buildV2TargetHash,
  fetchCourseNodeIndex,
  findV2TaskNode,
  OfficialAnswerProvider,
  parsePlayerUrl,
  validateAnswerApiHost,
  type CourseNodeIndex,
} from '../api/answerApi';
import {
  OpenAICompatibleClient,
  VocabularyStore,
  type ApiTestResult,
} from '../api/aiClient';
import { isAiConfigured, loadConfig, saveConfig, validateConfig } from '../core/config';
import { gmRequestArrayBuffer } from '../core/gm';
import { openIdFromToken, readLiveToken } from '../api/token';
import { Logger } from '../core/logger';
import { sleep } from '../core/py';
import { installVirtualMicHook, setBackgroundGuardEventAllowance } from '../browser/bootstrap';
import {
  scanTasks,
  type ScanTasksOptions,
} from '../browser/courseCatalog';
import {
  elementText,
  readAnswerAnalysis,
  readPageScore,
  readSubmittedAverageScore,
  safeClick,
  isReallyVisible,
} from '../browser/domUtils';
import {
  BRIDGE_CHANNEL,
  FrameBridgeChild,
  FrameBridgeHost,
} from '../browser/frameBridge';
import {
  generateQuestionsSignature,
  openCatalogTask,
  PublishTaskScope,
  type OpenTaskResult,
} from '../browser/navigator';
import {
  classifyPage,
  findPublishIframe,
  hasDirectoryContainers,
  DIRECTORY_ROUTE_RE,
  playerDirectoryTarget,
  type PageKind,
} from '../browser/playerDetect';
import {
  capturePageStructureSnapshot,
  type PageStructureSnapshot,
} from '../browser/domSnapshot';
import {
  TaskOrchestrator,
  type AiClientLike,
  type SolveV2Result,
  type SolveV3Result,
} from '../solvers/orchestrator';
import { V2QuestionParser } from '../solvers/v2Parser';
import { PublishQuestionParser } from '../solvers/v3Parser';
import type {
  CatalogTask,
  LogEntry,
  LogLevel,
  TaskOutcome,
  UserConfig,
  WorkbenchOperation,
} from '../types/models';
import { SessionStore, type SelectTasksMode } from './sessionStore';

export type RunnerStatus =
  | '就绪'
  | '正在扫描'
  | '正在处理'
  | '正在停止'
  | '已停止'
  | '需要检查'
  | '等待登录';

export interface AppSnapshot {
  version: string;
  pageKind: PageKind;
  status: RunnerStatus;
  busy: boolean;
  operation: WorkbenchOperation;
  error: string;
  tasks: CatalogTask[];
  selectedIds: string[];
  excludeUngraded: boolean;
  progress: { completed: number; total: number };
  logs: LogEntry[];
  config: UserConfig;
  apiConfigured: boolean;
  apiTesting: boolean;
  apiStatus: string;
  apiOk: boolean;
  apiFail: boolean;
  activeTaskId: string;
  activeTaskTitle: string;
}

export type SnapshotListener = (snapshot: AppSnapshot) => void;

export interface RunnerActionResult {
  ok: boolean;
  error?: string;
  tasks?: CatalogTask[];
}

export interface RunnerOrchestratorContext {
  config: UserConfig;
  logger: Logger;
  doc: Document | null;
  win: Window | null;
  signal?: AbortSignal;
  /** 顶层 runner 复用的 AI 客户端（更新配置时即时替换）。 */
  aiClient?: RunnerAiClient | null;
  /** 顶层 runner 复用的官方答案 Provider。 */
  answerProvider?: OfficialAnswerProvider | null;
  /** 顶层 runner 复用的控分控制器。 */
  accuracy?: AccuracyController | null;
  /** 跨页持久化的 Vocabulary 词库（低分重做 / v3 回填共用）。 */
  vocabStore?: VocabularyStore | null;
  /** 低分重做时平台给出的答案解析（追加到 AI prompt）。 */
  retryHint?: string;
}

/** 编排器的结构子集：默认实现是 `TaskOrchestrator`，测试可注入假实现。 */
export interface RunnerOrchestratorLike {
  solveV2Task(options: {
    doc?: Document | null;
    win?: Window | null;
    url?: string;
    urlCandidates?: readonly string[];
    openId?: string;
    signal?: AbortSignal;
    autoSubmit?: boolean;
    retryHint?: string;
  }): Promise<SolveV2Result>;
  solveV3InDocument(options: {
    doc?: Document | null;
    win?: Window | null;
    scope?: PublishTaskScope | null;
    urlCandidates?: readonly string[];
    openId?: string;
    signal?: AbortSignal;
    autoSubmit?: boolean;
    publishQuiz?: boolean;
    retryHint?: string;
    onCrossOriginQuizFrame?: (frameWin: Window) => Promise<boolean>;
    confirmInParent?: () => Promise<boolean>;
  }): Promise<SolveV3Result>;
  solvePublishQuizInDocument(options: {
    doc?: Document | null;
    win?: Window | null;
    scope?: PublishTaskScope | null;
    quizDocument?: Document | null;
    publishQuiz?: boolean;
    retryHint?: string;
    signal?: AbortSignal;
    onCrossOriginQuizFrame?: (frameWin: Window) => Promise<boolean>;
    confirmInParent?: () => Promise<boolean>;
  }): Promise<boolean>;
  isScoreAbnormal(score: number | null | undefined, questionTypes?: readonly string[]): boolean;
}

export type OrchestratorFactory = (
  context: RunnerOrchestratorContext,
) => RunnerOrchestratorLike;

/** 顶层工作台需要的客户端能力（测试可注入假实现）。 */
export interface RunnerAiClient extends AiClientLike {
  testConnection(timeout?: number): Promise<ApiTestResult>;
}

export interface AppRunnerOptions {
  win?: Window | null;
  doc?: Document | null;
  version?: string;
  config?: UserConfig;
  logger?: Logger;
  /** 是否开启日志跨页持久化（默认 true；注入自定义 logger 时无效）。 */
  persistLogs?: boolean;
  session?: SessionStore;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  scanFn?: (options: ScanTasksOptions) => Promise<CatalogTask[]>;
  openTaskFn?: (task: CatalogTask, context: RunnerOrchestratorContext) => Promise<OpenTaskResult>;
  navigate?: (url: string) => void;
  orchestratorFactory?: OrchestratorFactory;
  aiClient?: RunnerAiClient | null;
  aiClientFactory?: (config: UserConfig, logger: Logger) => RunnerAiClient | null;
  answerCache?: AnswerCache;
  bridgeHost?: FrameBridgeHost | null;
  /** 空字符串表示自动生成并持久化到 `win.name`。 */
  tabId?: string;
  playerReadyDelayMs?: number;
  heartbeatMs?: number;
  ownershipTtlMs?: number;
  relayPollMs?: number;
  /** 接力看门狗：`activeTaskId` 超过该时长无进展就重新接力（`0` = 关闭）。 */
  relayWatchdogMs?: number;
  /** 录音/朗读题分数轮询次数（真实浏览器默认 15 次）。 */
  scorePollAttempts?: number;
  /** 录音/朗读题分数轮询间隔（真实浏览器默认 2000ms）。 */
  scorePollIntervalMs?: number;
  /** v3 外壳等待内容 iframe 挂载的最长时间（真实浏览器默认 30000ms）。 */
  iframeWaitMs?: number;
  /** v3 外壳等待内容 iframe 的轮询间隔（默认 300ms）。 */
  iframePollMs?: number;
  /** iframe 通信桥 `ping` 握手的整体超时（真实浏览器默认 20000ms）。 */
  bridgeReadyTimeoutMs?: number;
  /** 单次 `ping` 的超时（默认 1200ms）。 */
  bridgePingTimeoutMs?: number;
  /** `ping` 重试间隔（默认 400ms）。 */
  bridgePingPollMs?: number;
}

interface SolveTaskResult {
  outcome: TaskOutcome;
  score?: number | null;
  reason?: string;
  question_types?: string[];
  analysis?: string;
}

interface BridgeSolveResult {
  outcome?: TaskOutcome;
  score?: number | null;
  reason?: string;
  question_types?: string[];
  analysis?: string;
  ok?: boolean;
}

export interface IframeWorkerOptions {
  parent?: Window | null;
  config?: UserConfig;
  logger?: Logger;
  orchestratorFactory?: OrchestratorFactory;
  /** 等待任务锚点渲染的轮询间隔（测试可注入无延迟 sleep）。 */
  sleepFn?: (ms: number) => Promise<void>;
}

export interface IframeWorkerHandle {
  bridge: FrameBridgeChild;
  logger: Logger;
  pageKind: PageKind;
  /** P2-8：顶层配置变更后同步到 iframe 子端。 */
  updateConfig(config: UserConfig): void;
  dispose(): void;
}

const TAB_NAME_PREFIX = '__unipus_tab_id__:';
const TAB_INSTANCE_KEY = '__unipusTabInstanceId';
const DEFAULT_READY_DELAY_MS = 1200;
const DEFAULT_HEARTBEAT_MS = 5000;
const DEFAULT_OWNERSHIP_TTL_MS = 15000;
const DEFAULT_RELAY_POLL_MS = 2000;
const DEFAULT_RELAY_WATCHDOG_MS = 90000;
const DEFAULT_IFRAME_WAIT_MS = 30_000;
const DEFAULT_IFRAME_POLL_MS = 300;
const DEFAULT_BRIDGE_READY_TIMEOUT_MS = 20_000;
const DEFAULT_BRIDGE_PING_TIMEOUT_MS = 1200;
const DEFAULT_BRIDGE_PING_POLL_MS = 400;
const BRIDGE_SOLVE_TIMEOUT_MS = 30 * 60 * 1000;
/** 页面结构快照跨 iframe 调用超时（软失败，不阻塞导出）。 */
const BRIDGE_DUMP_STRUCTURE_TIMEOUT_MS = 5000;

const PAGE_LABELS: Record<PageKind, string> = {
  sso: '单点登录页',
  ucloud_home: 'U 校园云平台',
  ucloud_directory: '课程目录',
  player_v2: 'v2 播放器',
  player_v3_shell: 'v3 播放器外壳',
  player_v3_frame: 'v3 内容页',
  player_v3_quiz_frame: 'v3 单元测试页',
  other: '其他页面',
};

const PLAYER_KINDS: ReadonlySet<PageKind> = new Set([
  'player_v2',
  'player_v3_shell',
  'player_v3_frame',
  'player_v3_quiz_frame',
]);

/** U 校园 AI 版（uai）与 U 云（ucloud）共用同一套目录路由。 */
const UAI_ORIGIN = 'https://uai.unipus.cn';
const UCLOUD_ORIGIN = 'https://ucloud.unipus.cn';

function originOf(url?: string | null): string {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

/** 播放器 URL 上的 `sourceCallBackUrl`（含嵌套），取不到或非 uai 目录时返回空串。 */
function sourceCallbackUrl(url?: string | null): string {
  let current = String(url ?? '').trim();
  for (let depth = 0; depth < 4 && current; depth += 1) {
    let parsed: URL;
    try {
      parsed = new URL(current, UCLOUD_ORIGIN);
    } catch {
      return '';
    }
    const callback = (parsed.searchParams.get('sourceCallBackUrl') ?? '').trim();
    if (!callback) return '';
    if (originOf(callback) === UAI_ORIGIN) return callback;
    current = callback;
  }
  return '';
}

/**
 * 生成回跳目录 URL：候选 URL 中只要出现 `https://uai.unipus.cn` 就优先回 uai 目录，
 * 否则默认走 ucloud 目录（两者路由完全一致）。
 */
function directoryUrlForResource(
  resource: string,
  ...candidates: Array<string | null | undefined>
): string {
  for (const candidate of candidates) {
    if (originOf(candidate) === UAI_ORIGIN) {
      return `${UAI_ORIGIN}/app/cmgt/resource-detail/${resource}`;
    }
  }
  return `${UCLOUD_ORIGIN}/app/cmgt/resource-detail/${resource}`;
}

/** SPA 路由切入该类型页面后，是否需要补调 `onPageReady()`。 */
export function shouldRunPageReady(kind: PageKind): boolean {
  return kind === 'ucloud_directory' || kind === 'sso' || PLAYER_KINDS.has(kind);
}

function defaultVersion(): string {
  try {
    return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.1.1';
  } catch {
    return '0.1.1';
  }
}

function resolveWin(win?: Window | null): (Window & typeof globalThis) | null {
  if (win) return win as Window & typeof globalThis;
  return typeof window !== 'undefined' ? (window as Window & typeof globalThis) : null;
}

function resolveDoc(doc: Document | null | undefined, win: Window | null): Document | null {
  if (doc) return doc;
  try {
    return win?.document ?? null;
  } catch {
    return null;
  }
}

function currentHref(win: Window | null): string {
  try {
    return String(win?.location?.href ?? '');
  } catch {
    return '';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLogEntry(value: unknown): value is LogEntry {
  const record = asRecord(value);
  return Boolean(
    record &&
      typeof record.message === 'string' &&
      typeof record.level === 'string' &&
      typeof record.time === 'string',
  );
}

function newTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 每个浏览上下文一份 `tabId`。
 *
 * 不能用 `sessionStorage`：Chrome 的 `window.open` 会把 opener 的 sessionStorage
 * **复制**给新标签页，两个标签页会拿到同一个 tabId → 独占锁失效。
 * `window.name` 不会被 `window.open` 复制，但同标签页跳转/刷新会保留，能作为
 * 「同一标签页唯一 id」的载体。
 *
 * P2-5：站点自己可能已占用 `window.name`（如 `window.open(url, 'ipub')` 的命名
 * 窗口、玩家页命名上下文）。直接覆写会破坏站点的同名窗口复用，于是只在
 * `win.name` 为空或已带本前缀时复用/写入，否则改用实例 ID（记录在 window 上，
 * 同一浏览上下文内稳定）。
 */
function resolveTabId(win: Window | null, provided?: string): string {
  if (provided) return provided;
  let name = '';
  try {
    name = String(win?.name ?? '');
  } catch {
    name = '';
  }
  if (name.startsWith(TAB_NAME_PREFIX)) {
    const existing = name.slice(TAB_NAME_PREFIX.length).trim();
    if (existing) return existing;
  }
  const created = newTabId();
  if (!name.trim()) {
    try {
      if (win) win.name = `${TAB_NAME_PREFIX}${created}`;
    } catch {
      // `window.name` 不可写时仅本页内存生效
    }
    return created;
  }
  return instanceTabId(win);
}

/** 站点已占用 `window.name` 时的实例 ID：`performance.timeOrigin` + 随机后缀。 */
function instanceTabId(win: Window | null): string {
  const holder = win as unknown as Record<string, unknown> | null;
  if (holder) {
    const existing = holder[TAB_INSTANCE_KEY];
    if (typeof existing === 'string' && existing) return existing;
  }
  let origin = '';
  try {
    const timeOrigin = Number(win?.performance?.timeOrigin ?? 0);
    if (Number.isFinite(timeOrigin) && timeOrigin > 0) {
      origin = Math.trunc(timeOrigin).toString(36);
    }
  } catch {
    origin = '';
  }
  const created = `tab-inst-${origin || Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
  try {
    if (holder) holder[TAB_INSTANCE_KEY] = created;
  } catch {
    // 不可写时仅本次调用生效
  }
  return created;
}

function scopePayload(scope: PublishTaskScope): Record<string, unknown> {
  return {
    documentUrl: scope.documentUrl,
    startAnchor: scope.startAnchor,
    endAnchor: scope.endAnchor,
    title: scope.title,
    blockOnly: scope.blockOnly,
  };
}

function scopeFromPayload(
  payload: unknown,
  doc: Document,
  win: Window | null,
): PublishTaskScope | null {
  const record = asRecord(payload);
  if (!record) return null;
  const hasAnchor =
    typeof record.startAnchor === 'string' && record.startAnchor.trim().length > 0;
  if (!hasAnchor) return null;
  return new PublishTaskScope({
    documentUrl: String(record.documentUrl ?? ''),
    startAnchor: String(record.startAnchor ?? ''),
    endAnchor: String(record.endAnchor ?? ''),
    title: String(record.title ?? ''),
    blockOnly: Boolean(record.blockOnly),
  });
}

/** 单元测试确认弹窗的「确 定 / 确定」查找范围（优先弹窗底部 / 对话框）。 */
const CONFIRM_DIALOG_SCOPES = '.ant-modal-footer, .ant-modal-confirm-btns, [role="dialog"]';
const CONFIRM_BUTTON_SELECTOR = 'button, [role="button"], span';

function confirmButtonText(element: Element): string {
  return String(element.textContent ?? '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * P1-6：找一个**真的可点**的「确 定」：必须可见、未禁用，并优先在对话框内查找。
 * `safeClick` 对 `display:none` 的元素也会返回 `true`，不校验可见性会让上层误以为
 * 确认已经完成，最终只能卡死在「单元测试未完成」。
 */
function findVisibleConfirmButton(doc: Document): Element | null {
  const win = doc.defaultView ?? null;
  const clickable = (element: Element): boolean => {
    if (!/^确定$/.test(confirmButtonText(element))) return false;
    if (!isReallyVisible(element, win)) return false;
    if ((element as HTMLButtonElement).disabled) return false;
    return true;
  };
  try {
    for (const scope of doc.querySelectorAll(CONFIRM_DIALOG_SCOPES)) {
      if (!isReallyVisible(scope, win)) continue;
      const button = [...scope.querySelectorAll(CONFIRM_BUTTON_SELECTOR)].find(clickable);
      if (button) return button;
    }
    return [...doc.querySelectorAll(CONFIRM_BUTTON_SELECTOR)].find(clickable) ?? null;
  } catch {
    return null;
  }
}

interface ScopePlan {
  /** 批处理用正文锚点；`quickSolve` 用视口。 */
  mode: 'anchor' | 'visible';
  anchor: string;
  taskName: string;
}

const SCOPE_READY_TIMEOUT_MS = 10_000;
const SCOPE_READY_POLL_MS = 250;

/** 从带 hash 的 URL 提取锚点（不带上 `#` 与 query）。 */
function hashAnchorOf(url: string): string {
  const text = String(url ?? '');
  const index = text.indexOf('#');
  if (index < 0) return '';
  const raw = text.slice(index + 1).split('?')[0];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function anchorOfFrame(frame: Element | null | undefined): string {
  const src = String(frame?.getAttribute?.('src') ?? '');
  return hashAnchorOf(src);
}

function sameBookUnit(current: CatalogTask | null, next: CatalogTask | null): boolean {
  if (!current || !next) return true;
  const curId = normalizeTaskTitle(current._unit_id ?? '');
  const nextId = normalizeTaskTitle(next._unit_id ?? '');
  if (curId && nextId) return curId === nextId;
  const curLabel = normalizeTaskTitle(current.unit_label ?? '');
  const nextLabel = normalizeTaskTitle(next.unit_label ?? '');
  if (curLabel && nextLabel) return curLabel === nextLabel;
  return true;
}

function normalizeTaskTitle(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('en-US');
}

/** 视口范围：必须能在当前文档里选中至少一个题组，否则报错。 */
function captureVisibleTaskScope(doc: Document, win: Window | null): PublishTaskScope {
  const scope = PublishTaskScope.captureVisible(doc);
  const groups = new PublishQuestionParser({ win }).collectGroups(doc);
  const selected = scope.select(doc, groups);
  if (!selected || !selected.length) {
    throw new Error('当前可见题块尚未加载出题目组');
  }
  return scope;
}

/** 按锚点构建范围；无锚点时仅允许旧版章节页的文档级范围。 */
function captureAnchorTaskScope(
  doc: Document,
  plan: ScopePlan,
): PublishTaskScope {
  const scope = PublishTaskScope.capture(doc, plan.anchor || undefined);
  if (plan.anchor && !scope.startAnchor) {
    throw new Error('新版任务没有明确的正文锚点');
  }
  if (plan.taskName && scope.title) {
    if (normalizeTaskTitle(plan.taskName) !== normalizeTaskTitle(scope.title)) {
      throw new Error(`打开的任务“${scope.title}”与勾选的“${plan.taskName}”不一致`);
    }
  }
  return scope;
}

function buildTaskScope(doc: Document, win: Window | null, plan: ScopePlan): PublishTaskScope {
  if (plan.mode === 'visible') return captureVisibleTaskScope(doc, win);
  return captureAnchorTaskScope(doc, plan);
}

function isRetryableScopeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('与勾选的')) return false;
  if (message.includes('没有明确的正文锚点')) return false;
  return true;
}

/**
 * 带重试地确认任务范围（Python `_publish_prepare_scope` 的浏览器版）。
 *
 * 锚点缺失属于确定性错误 → 立即失败关闭；元素尚未渲染 → 最多等 10s。
 */
async function resolveTaskScope(
  doc: Document,
  win: Window | null,
  plan: ScopePlan,
  options: { sleepFn: (ms: number) => Promise<void>; timeoutMs?: number; now?: () => number },
): Promise<PublishTaskScope> {
  let lastError: unknown = null;
  try {
    return buildTaskScope(doc, win, plan);
  } catch (error) {
    lastError = error;
    if (!isRetryableScopeError(error)) throw error;
  }
  const now = options.now ?? Date.now;
  const timeoutMs = Math.max(0, options.timeoutMs ?? SCOPE_READY_TIMEOUT_MS);
  const start = now();
  while (now() - start < timeoutMs) {
    await options.sleepFn(SCOPE_READY_POLL_MS);
    try {
      return buildTaskScope(doc, win, plan);
    } catch (error) {
      lastError = error;
      if (!isRetryableScopeError(error)) throw error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError ?? '无法确认当前任务范围'));
}

/** 顶层 window 解析出的 live openId（拿不到时返回空字符串）。 */
function liveOpenId(win: Window | null): string {
  try {
    return openIdFromToken(readLiveToken(win as (Window & typeof globalThis) | null)) ?? '';
  } catch {
    return '';
  }
}

function uniqueUrls(values: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function safeFrameHref(win: Window | null): string {
  try {
    return String(win?.location?.href ?? '');
  } catch {
    return '';
  }
}

/** 诊断/兼容入口：文档级范围（不做无锚点合成）。 */
function captureTaskScope(doc: Document, win: Window | null): PublishTaskScope {
  void win;
  return PublishTaskScope.capture(doc);
}

function defaultOrchestrator(context: RunnerOrchestratorContext): RunnerOrchestratorLike {
  return new TaskOrchestrator({
    config: context.config,
    logger: context.logger,
    doc: context.doc,
    win: context.win,
    signal: context.signal,
    aiClient: context.aiClient,
    answerProvider: context.answerProvider,
    accuracy: context.accuracy,
    vocabStore: context.vocabStore ?? undefined,
    retryHint: context.retryHint,
  });
}

// --------------------------------------------------------------------------- //
// 顶层运行时
// --------------------------------------------------------------------------- //

export class AppRunner {
  readonly version: string;
  readonly tabId: string;

  private readonly _win: (Window & typeof globalThis) | null;
  private readonly _doc: Document | null;
  private readonly _sleepFn: (ms: number) => Promise<void>;
  private readonly _scanFn: (options: ScanTasksOptions) => Promise<CatalogTask[]>;
  private readonly _openTaskFn: (
    task: CatalogTask,
    context: RunnerOrchestratorContext,
  ) => Promise<OpenTaskResult>;
  private readonly _navigateFn: ((url: string) => void) | null;
  private readonly _orchestratorFactory: OrchestratorFactory;
  private readonly _aiClientFactory: ((config: UserConfig, logger: Logger) => RunnerAiClient | null) | null;
  private readonly _aiClientOverride: RunnerAiClient | null | undefined;
  private readonly _playerReadyDelayMs: number;
  private readonly _heartbeatMs: number;
  private readonly _ownershipTtlMs: number;
  private readonly _relayPollMs: number;
  private readonly _relayWatchdogMs: number;
  private readonly _scorePollAttempts: number;
  private readonly _scorePollIntervalMs: number;
  private readonly _iframeWaitMs: number;
  private readonly _iframePollMs: number;
  private readonly _bridgeReadyTimeoutMs: number;
  private readonly _bridgePingTimeoutMs: number;
  private readonly _bridgePingPollMs: number;
  private readonly _bridgeHostOption: FrameBridgeHost | null | undefined;
  private readonly _session: SessionStore;
  private readonly _logger: Logger;
  private readonly _unsubscribeLogger: () => void;
  private readonly _listeners = new Set<SnapshotListener>();

  private _config: UserConfig;
  private _apiTesting = false;
  private _apiStatus: string;
  private _apiOk = false;
  private _apiFail = false;
  private _status: RunnerStatus = '就绪';
  private _operation: WorkbenchOperation = null;
  private _error = '';
  private _pageKind: PageKind;
  private _disposed = false;
  private _stopRequested = false;
  /** `refreshPageKind()` 重入保护：`snapshot()` 会反向调用它。 */
  private _refreshingPageKind = false;
  /** `notify()` 重入保护：日志写入会递归触发 notify。 */
  private _notifying = false;

  private _abort: AbortController | null = null;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _relayTimer: ReturnType<typeof setInterval> | null = null;
  private _relayBusy = false;
  private _retryNavigationPending = false;
  /** #5：`onPageReady` 幂等键（pageKind + href + activeTaskId），防止路由复检重复拉起同一任务。 */
  private _pageReadyKey = '';
  private _pageReadyBusy = false;

  private _aiClient: RunnerAiClient | null;
  private _answerCache: AnswerCache;
  private _answerProvider: OfficialAnswerProvider;
  private _accuracy: AccuracyController;
  private readonly _vocabStore: VocabularyStore;

  private _bridgeHost: FrameBridgeHost | null = null;
  private _bridgeLogOff: (() => void) | null = null;
  private _activeFrameWindow: Window | null = null;
  private _courseIndexCache = new Map<string, CourseNodeIndex | null>();

  constructor(options: AppRunnerOptions = {}) {
    this._win = resolveWin(options.win);
    this._doc = resolveDoc(options.doc, this._win);
    this._sleepFn =
      options.sleepFn ??
      ((ms: number) => (ms > 0 ? sleep(ms) : Promise.resolve()));
    this._scanFn = options.scanFn ?? ((scanOptions) => scanTasks(scanOptions));
    this._openTaskFn =
      options.openTaskFn ??
      ((task, context) =>
        openCatalogTask(task, {
          doc: context.doc,
          win: context.win,
          signal: context.signal,
          logger: context.logger,
        }));
    this._navigateFn = options.navigate ?? null;
    this._orchestratorFactory = options.orchestratorFactory ?? defaultOrchestrator;
    this._aiClientFactory = options.aiClientFactory ?? null;
    this._aiClientOverride = options.aiClient;
    this._playerReadyDelayMs = Math.max(0, Math.trunc(options.playerReadyDelayMs ?? DEFAULT_READY_DELAY_MS));
    this._heartbeatMs = Math.max(0, Math.trunc(options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS));
    this._ownershipTtlMs = Math.max(1000, Math.trunc(options.ownershipTtlMs ?? DEFAULT_OWNERSHIP_TTL_MS));
    this._relayPollMs = Math.max(0, Math.trunc(options.relayPollMs ?? DEFAULT_RELAY_POLL_MS));
    this._relayWatchdogMs = Math.max(
      0,
      Math.trunc(options.relayWatchdogMs ?? DEFAULT_RELAY_WATCHDOG_MS),
    );
    this._scorePollAttempts = Math.max(0, Math.trunc(options.scorePollAttempts ?? 15));
    this._scorePollIntervalMs = Math.max(0, Math.trunc(options.scorePollIntervalMs ?? 2000));
    this._iframeWaitMs = Math.max(
      0,
      Math.trunc(options.iframeWaitMs ?? DEFAULT_IFRAME_WAIT_MS),
    );
    this._iframePollMs = Math.max(1, Math.trunc(options.iframePollMs ?? DEFAULT_IFRAME_POLL_MS));
    this._bridgeReadyTimeoutMs = Math.max(
      0,
      Math.trunc(options.bridgeReadyTimeoutMs ?? DEFAULT_BRIDGE_READY_TIMEOUT_MS),
    );
    this._bridgePingTimeoutMs = Math.max(
      1,
      Math.trunc(options.bridgePingTimeoutMs ?? DEFAULT_BRIDGE_PING_TIMEOUT_MS),
    );
    this._bridgePingPollMs = Math.max(
      1,
      Math.trunc(options.bridgePingPollMs ?? DEFAULT_BRIDGE_PING_POLL_MS),
    );
    this._bridgeHostOption = options.bridgeHost;
    this.version = options.version ?? defaultVersion();
    this._config = validateConfig(options.config ?? loadConfig());

    const sessionNow = options.now;
    this._session =
      options.session ??
      new SessionStore({ now: sessionNow, autoLoad: true });
    if (!options.session) this._session.load();
    // 任务页的「排除不计分」是会话态；把它回写到 config，保证设置页展示一致
    this._config.exclude_ungraded = this._session.state.excludeUngraded;

    this._logger =
      options.logger ??
      new Logger({
        config: this._config,
        debugMode: this._config.debug_mode,
        persist: options.persistLogs !== false,
        secrets: [
          this._config.api_key,
          this._config.token_full,
          this._config.stt_api_key,
          this._config.tts_api_key,
          this._config.answer_api_secret,
        ],
      });
    this._logger.setConfig(this._config);
    this._unsubscribeLogger = this._logger.subscribe(() => this.notify());

    this._answerCache =
      options.answerCache ?? new AnswerCache({ enabled: this._config.answer_api_cache });
    this._answerProvider = new OfficialAnswerProvider(this._config, {
      cache: this._answerCache,
      log: (message) => this._logger.log(message),
      document: this._doc,
      win: this._win,
      openId: liveOpenId(this._win),
    });
    this._accuracy = AccuracyController.fromConfigValue(this._config.target_accuracy);
    this._vocabStore = new VocabularyStore();
    this._vocabStore.loadFromStorage();
    this._aiClient =
      this._aiClientOverride !== undefined
        ? this._aiClientOverride
        : this._createAiClient(this._config);
    this._apiStatus =
      this._aiClient && isAiConfigured(this._config) ? '未检测' : '未配置 API';

    this.tabId = resolveTabId(this._win, options.tabId);
    this._pageKind = classifyPage(currentHref(this._win), this._doc);
    // v3 外壳尽早建立 message 监听，避免 iframe 启动日志在首次任务前丢失
    if (this._pageKind === 'player_v3_shell') this._ensureBridgeHost();
  }

  // ----------------------------------------------------------------------- //
  // 订阅 / 快照
  // ----------------------------------------------------------------------- //

  get logger(): Logger {
    return this._logger;
  }

  get session(): SessionStore {
    return this._session;
  }

  get config(): UserConfig {
    return { ...this._config };
  }

  get pageKind(): PageKind {
    return this._pageKind;
  }

  /**
   * 导出当前页面结构快照（脱敏诊断对象）。
   *
   * v3 跨域外壳页：先采集外壳自身，再通过 `FrameBridgeHost` 调子 iframe 的
   * `dumpPageStructure` handler，合并子页面的 `v3` 结构与 `sanitizedHtml`；
   * 桥不可用（子页面未挂工作器 / 超时）时退回同源 `contentDocument`。
   */
  async exportPageStructure(): Promise<PageStructureSnapshot> {
    const secrets = this._snapshotSecrets();
    const snapshot = capturePageStructureSnapshot({
      doc: this._doc,
      win: this._win,
      pageKind: this._pageKind,
      logs: this._logger.snapshot(),
      officialAnswer: this._officialAnswerSnapshot(),
      secrets,
    });
    if (this._pageKind !== 'player_v3_shell') return snapshot;

    const frame = findPublishIframe(this._doc);
    if (!frame) return snapshot;

    let frameWin: Window | null = null;
    try {
      frameWin = frame.contentWindow;
    } catch {
      frameWin = null;
    }
    const host = this._ensureBridgeHost();
    if (host && frameWin) {
      try {
        const child = await host.call<Partial<PageStructureSnapshot> | null>(
          frameWin,
          'dumpPageStructure',
          null,
          { timeoutMs: BRIDGE_DUMP_STRUCTURE_TIMEOUT_MS },
        );
        if (child && typeof child === 'object') {
          if (child.v3) snapshot.v3 = child.v3;
          if (child.sanitizedHtml) snapshot.sanitizedHtml = child.sanitizedHtml;
          if (!snapshot.v2 && child.v2) snapshot.v2 = child.v2;
          return snapshot;
        }
      } catch (error) {
        this._logger.warn(
          `子页面结构快照获取失败（可能跨域或未挂载），仅导出外壳：${errorMessage(error)}`,
        );
      }
    }

    // 同源 iframe 兜底：直接读 contentDocument
    try {
      const frameDoc = frame.contentDocument;
      if (frameDoc) {
        const child = capturePageStructureSnapshot({
          doc: frameDoc,
          win: frameWin,
          pageKind: 'player_v3_frame',
          logs: [],
          secrets,
        });
        if (child.v3) snapshot.v3 = child.v3;
        if (child.sanitizedHtml) snapshot.sanitizedHtml = child.sanitizedHtml;
        if (!snapshot.v2 && child.v2) snapshot.v2 = child.v2;
      }
    } catch {
      // 跨域时只能保留外壳快照
    }
    return snapshot;
  }

  private _snapshotSecrets(): string[] {
    return [
      this._config.api_key,
      this._config.token_full,
      this._config.stt_api_key,
      this._config.tts_api_key,
      this._config.answer_api_secret,
    ]
      .map((secret) => String(secret ?? '').trim())
      .filter(Boolean);
  }

  private _officialAnswerSnapshot(): Record<string, unknown> | null {
    const provider = this._answerProvider as unknown as {
      snapshot?: () => Record<string, unknown>;
    } | null;
    if (!provider || typeof provider.snapshot !== 'function') return null;
    try {
      return provider.snapshot();
    } catch {
      return null;
    }
  }

  /**
   * 重新识别当前页面类型（React SPA 下 URL 变了但不会整页刷新）。
   *
   * - 切入 v3 外壳时立即建立 FrameBridge message 监听；
   * - 类型变化或登录态恢复时通知订阅者刷新 UI；
   * - 所有公开入口（`snapshot` / `scan` / `startBatch` / `quickSolve` /
   *   `onPageReady`）都会先调用它，避免用旧的 `pageKind` 做判断。
   */
  refreshPageKind(): PageKind {
    if (this._disposed) return this._pageKind;
    if (this._refreshingPageKind) return this._pageKind;
    this._refreshingPageKind = true;
    try {
      const next = classifyPage(currentHref(this._win), this._doc);
      const changed = next !== this._pageKind;
      this._pageKind = next;
      if (next === 'player_v3_shell') this._ensureBridgeHost();
      const recovered = this._recoverFromWaitingLogin(false);
      if ((changed || recovered) && !this._notifying) this.notify();
    } catch {
      // 路由识别失败不能影响主流程
    } finally {
      this._refreshingPageKind = false;
    }
    return this._pageKind;
  }

  /**
   * 「等待登录」涓点恢复：检测到实时登录态或用户主动操作时回到「就绪」。
   */
  private _recoverFromWaitingLogin(userInitiated: boolean): boolean {
    if (this._status !== '等待登录') return false;
    if (!userInitiated) {
      let token = '';
      try {
        token = readLiveToken(this._win);
      } catch {
        token = '';
      }
      if (!token) return false;
    }
    this._status = '就绪';
    this._error = '';
    this._logger.info('检测到登录态已就绪，已自动恢复工作台状态');
    return true;
  }

  snapshot(): AppSnapshot {
    this.refreshPageKind();
    const state = this._session.state;
    const activeTask = state.tasks.find(
      (task) => String(task.id) === state.activeTaskId,
    );
    return {
      version: this.version,
      pageKind: this._pageKind,
      status: this._status,
      busy: this._operation !== null,
      operation: this._operation,
      error: this._error,
      tasks: state.tasks.map((task) => ({ ...task, _element: null })),
      selectedIds: [...state.selectedIds],
      excludeUngraded: state.excludeUngraded,
      progress: {
        completed: state.completedCount,
        total: state.totalCount,
      },
      logs: this._logger.snapshot(),
      config: { ...this._config },
      apiConfigured: isAiConfigured(this._config),
      apiTesting: this._apiTesting,
      apiStatus: this._apiStatus,
      apiOk: this._apiOk,
      apiFail: this._apiFail,
      activeTaskId: state.activeTaskId,
      activeTaskTitle: activeTask ? String(activeTask.l1_title || activeTask.display || '') : '',
    };
  }

  subscribe(listener: SnapshotListener): () => void {
    this._listeners.add(listener);
    try {
      listener(this.snapshot());
    } catch {
      // 订阅者异常不能影响主流程
    }
    return () => {
      this._listeners.delete(listener);
    };
  }

  private notify(): void {
    if (this._disposed) return;
    if (this._notifying) return;
    this._notifying = true;
    try {
      const snapshot = this.snapshot();
      for (const listener of [...this._listeners]) {
        try {
          listener(snapshot);
        } catch {
          // ignore
        }
      }
    } finally {
      this._notifying = false;
    }
  }

  setStatus(status: RunnerStatus, error = ''): void {
    this._status = status;
    this._error = String(error ?? '');
    this.notify();
  }

  // ----------------------------------------------------------------------- //
  // 页面生命周期
  // ----------------------------------------------------------------------- //

  /**
   * 当前页面加载完成后由 `index.ts` / 路由复检调用；负责跨页扫描 / 批量接力。
   *
   * #5：同一页面（pageKind + href + activeTaskId）只处理一次。`ucontent` 播放器
   * 加载时的 hash 重定向会让 `init()` 与 `routeWatcher` 各触发一次，不幂等就会
   * 打印两次「工作台已就绪」并重复调度同一个播放器任务。
   */
  async onPageReady(): Promise<void> {
    if (this._disposed) return;
    this._session.load();
    this.refreshPageKind();
    const readyKey = `${this._pageKind}|${currentHref(this._win)}|${String(
      this._session.state.activeTaskId ?? '',
    )}`;
    if (this._pageReadyBusy || readyKey === this._pageReadyKey) {
      this._logger.log(`页面就绪已处理，跳过重复初始化（${readyKey}）`, 'debug');
      return;
    }
    this._pageReadyBusy = true;
    this._pageReadyKey = readyKey;
    try {
      await this._handlePageReady();
    } finally {
      this._pageReadyBusy = false;
    }
  }

  private async _handlePageReady(): Promise<void> {
    if (this._disposed) return;
    this._session.load();
    this.refreshPageKind();
    const label = PAGE_LABELS[this._pageKind] ?? '页面';
    this._logger.info(`页面就绪：${label}`);

    if (this._pageKind === 'sso') {
      this.setStatus('等待登录');
      return;
    }

    if (this._session.running && !this._session.isSessionFresh()) {
      this._logger.warn('上次批量会话已过期，已重置运行态');
      this._session.stop();
    }

    if (this._pageKind === 'ucloud_directory') {
      const pending = this._session.state.pendingScanUnitOnly;
      if (pending !== null) {
        this._logger.info(`从播放器返回目录，自动执行${pending ? '本单元' : '全部'}扫描`);
        // P1-10：必须等扫描真正结束（成功或用户明确停止）才算消费掉标记；
        // 扫描被“批量处理进行中”/页面未渲染拦下时保留标记，下次刷新可自动补扫。
        const result = await this.scan(Boolean(pending));
        if (result.ok || result.error === '已停止') {
          this._session.clearPendingScan();
        } else {
          this._session.requestPendingScan(Boolean(pending));
        }
      }
      if (this._session.running && this._session.mode === 'batch') {
        // P0-4：跳回目录的播放器标签页与原目录页可能同时存在。若执行权已在别的
        // 标签页手上，本页只渲染最新状态，不抢锁、不启重复接力。
        if (this._ownedByOtherTab()) {
          this._logger.info('检测到其他标签页持有批量执行权，本页仅同步状态');
          this.notify();
          return;
        }
        await this._resumeFromDirectory();
      }
      return;
    }

    if (PLAYER_KINDS.has(this._pageKind)) {
      if (this._session.running && this._session.mode === 'batch') {
        const state = this._session.state;
        if (state.activeTaskId) {
          await this._runActiveBatchTask();
          return;
        }
        // 批量会话运行中却缺少当前任务标记：以前这里会静默停住，现在明确告警并自动
        // 返回课程目录重新扫描/接力，避免「就绪 0/N」永久卡死。
        const pending = this._nextBatchTask();
        const directoryUrl = state.directoryUrl;
        this._logger.warn(
          '批量会话正在运行，但当前任务标记（activeTaskId）为空' +
            (pending
              ? `；返回课程目录恢复并继续：${pending.l1_title || pending.display}`
              : '；且没有待处理任务，请返回目录重新扫描或检查已选任务'),
        );
        if (pending && directoryUrl) {
          this._logger.info(`返回课程目录恢复批量任务：${directoryUrl}`);
          this._navigate(directoryUrl);
        }
      }
      return;
    }
  }

  // ----------------------------------------------------------------------- //
  // 扫描
  // ----------------------------------------------------------------------- //

  async scan(currentUnitOnly = false): Promise<RunnerActionResult> {
    if (this._disposed) return { ok: false, error: '工作台已关闭' };
    this.refreshPageKind();
    // P0-1 / P1-10：先用盘上状态判断，否则会拿陈旧内存快照误清其他标签页的会话。
    this._session.load();
    this._recoverFromWaitingLogin(true);
    if (this._operation === 'run' || this._ownedByOtherTab()) {
      this._logger.warn('批量处理进行中，请先停止后再重新扫描');
      return { ok: false, error: '批量处理进行中' };
    }
    if (this._session.running) {
      // P1-10：`running=true` 但本页没在跑、也没有活跃标签页持锁 → 上次浏览器
      // 被杀 / 标签页被关留下的陈旧运行态。直接清理，否则用户会永久被拦。
      this._logger.warn('检测到上次批量会话残留的运行态（无活跃标签页持有执行权），已自动清理后继续扫描');
      this._session.stop();
    }
    const operation: WorkbenchOperation = currentUnitOnly ? 'scan_unit' : 'scan';
    if (!this._begin(operation)) {
      return { ok: false, error: '当前操作进行中' };
    }
    const signal = this._abort?.signal;
    let finishedInPlayer = false;
    try {
      if (this._pageKind === 'sso') {
        throw new Error('当前页面需要先登录，请完成登录后再扫描课程目录');
      }

      // 播放器页且能解析出教材 id 时，先跳回课程目录再扫（Python 同逻辑）
      if (PLAYER_KINDS.has(this._pageKind)) {
        const href = currentHref(this._win);
        const [resource] = playerDirectoryTarget(href);
        if (resource) {
          this._session.requestPendingScan(currentUnitOnly);
          const url = directoryUrlForResource(
            resource,
            this._session.state.directoryUrl,
            sourceCallbackUrl(href),
          );
          this._logger.info(`即将返回课程目录并重新扫描：${url}`);
          this._navigate(url);
          this._status = '就绪';
          return { ok: true };
        }
      }

      // 其余页面（目录 / 播放器无 resource / DOM 已渲染目录容器）一律直接尝试扫描：
      // Python 不看 URL，只找 DOM；扫不到再回落老版章节页。
      const tasks = await this._scanFn({
        currentUnitOnly,
        doc: this._doc,
        win: this._win,
        signal,
        logger: this._logger,
      });
      if (signal?.aborted) {
        this._logger.warn('扫描已停止');
        return { ok: false, error: '已停止' };
      }
      if (!tasks.length) {
        const pageLabel = PAGE_LABELS[this._pageKind] ?? this._pageKind;
        const currentUrl = currentHref(this._win) || '(空)';
        const message =
          `没有找到课程任务，请先确认课程目录已加载完成` +
          `（当前页面：${currentUrl}，页面类型：${pageLabel}）`;
        this._error = message;
        this._status = '需要检查';
        this._logger.error(message);
        return { ok: false, error: message };
      }
      this._session.setTasks(tasks);
      this._session.setDirectoryUrl(currentHref(this._win));
      this._session.setActiveTask('');
      this._logger.success(`扫描完成，共发现 ${tasks.length} 项任务`);
      this._status = '就绪';
      return { ok: true, tasks: tasks.map((task) => ({ ...task })) };
    } catch (error) {
      if (signal?.aborted) {
        this._status = '已停止';
        this._logger.warn('扫描已停止');
        return { ok: false, error: '已停止' };
      }
      const message = errorMessage(error);
      this._error = message;
      this._status = '需要检查';
      this._logger.error('扫描课程任务失败', error);
      return { ok: false, error: message };
    } finally {
      this._finishOperation();
    }
  }

  // ----------------------------------------------------------------------- //
  // 单页处理
  // ----------------------------------------------------------------------- //

  async quickSolve(): Promise<RunnerActionResult> {
    if (this._disposed) return { ok: false, error: '工作台已关闭' };
    this.refreshPageKind();
    this._recoverFromWaitingLogin(true);
    if (!PLAYER_KINDS.has(this._pageKind)) {
      const message = '当前页面不支持「处理当前页」，请进入播放器 / 内容页后再试';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    if (this._session.running) {
      const message = '批量处理进行中，请先停止后再单独处理当前页';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    if (!this._begin('quick')) {
      return { ok: false, error: '当前操作进行中' };
    }
    const signal = this._abort?.signal;
    this._session.startQuick();
    // P1-3：单页作答期间屏蔽后台可见性事件，结束时恢复。
    setBackgroundGuardEventAllowance(this._win, false);
    this._logger.info('开始处理当前页面…');
    try {
      const result = await this._solveCurrentPage(signal);
      if (signal?.aborted) {
        this._status = '已停止';
        this._logger.warn('已停止当前页面处理');
        return { ok: false, error: '已停止' };
      }
      if (result.outcome === 'done') {
        const suffix =
          typeof result.score === 'number' ? `，得分 ${result.score}` : '，本次未读到成绩';
        this._logger.success(`当前页面处理完成${suffix}`);
        this._status = '就绪';
        return { ok: true };
      }
      if (result.outcome === 'already_done') {
        // #8：已提交并停留在解析视图，既不该重做也不该报错。
        this._logger.success('当前页面已提交（解析视图），无需重复处理');
        this._status = '就绪';
        return { ok: true };
      }
      if (String(result.outcome).startsWith('skipped')) {
        this._logger.warn(`当前页面已跳过（${result.reason || result.outcome}）`);
        this._status = '就绪';
        return { ok: true, error: result.reason };
      }
      const message = result.reason || '当前页面未处理完成';
      this._error = message;
      this._status = '需要检查';
      this._logger.error(`当前页面处理失败：${message}`);
      return { ok: false, error: message };
    } catch (error) {
      if (signal?.aborted) {
        this._status = '已停止';
        return { ok: false, error: '已停止' };
      }
      const message = errorMessage(error);
      this._error = message;
      this._status = '需要检查';
      this._logger.error('处理当前页面异常', error);
      return { ok: false, error: message };
    } finally {
      this._session.stop();
      setBackgroundGuardEventAllowance(this._win, true);
      this._finishOperation();
    }
  }

  // ----------------------------------------------------------------------- //
  // 批量处理
  // ----------------------------------------------------------------------- //

  async startBatch(): Promise<RunnerActionResult> {
    if (this._disposed) return { ok: false, error: '工作台已关闭' };
    this.refreshPageKind();
    this._recoverFromWaitingLogin(true);
    if (this._operation) return { ok: false, error: '当前操作进行中' };
    if (!this._session.selectedIds.length) {
      const message = '请先选择至少一项任务';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    if (!this._claimOwnership()) {
      const message = '另一个标签页正在执行批量任务，请等待其完成或关闭该标签页';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    const directoryUrl = this._directoryUrl();
    if (!directoryUrl) {
      this._session.releaseOwnership(this.tabId);
      const message = '无法定位课程目录地址，请先扫描任务或从目录页开始';
      this._logger.error(message);
      this._status = '需要检查';
      this._error = message;
      this.notify();
      return { ok: false, error: message };
    }

    this._session.startBatch(directoryUrl);
    this._ensureRunOperation();
    this._status = '正在处理';
    this._error = '';
    this._logger.info(`开始批量处理，已选 ${this._session.selectedIds.length} 项任务`);
    this.notify();

    if (this._pageKind === 'ucloud_directory') {
      await this._resumeFromDirectory();
    } else {
      this._logger.info(`返回课程目录继续执行：${directoryUrl}`);
      this._navigate(directoryUrl);
    }
    return { ok: true };
  }

  stop(): RunnerActionResult {
    if (this._disposed) return { ok: true };
    this._stopRequested = true;
    if (this._operation) {
      this._status = '正在停止';
      this.notify();
    }
    try {
      this._abort?.abort();
    } catch {
      // ignore
    }
    const frame = this._activeFrameWindow;
    if (this._bridgeHost && frame) {
      void this._bridgeHost
        .call(frame, 'stop', null, 1200)
        .catch(() => undefined);
    }
    this._session.stop();
    this._stopHeartbeat();
    this._stopRelay();
    // P1-3：恢复页面自身的 blur / visibilitychange 监听。
    setBackgroundGuardEventAllowance(this._win, true);
    this._operation = null;
    this._abort = null;
    this._status = '已停止';
    this._logger.warn('已请求停止当前操作');
    this.notify();
    return { ok: true };
  }

  private _ensureRunOperation(): void {
    if (!this._operation) {
      this._operation = 'run';
      this._abort = new AbortController();
    }
    this._startHeartbeat();
  }

  private async _resumeFromDirectory(): Promise<void> {
    if (this._disposed || !this._session.running) return;
    if (this._relayBusy) return;
    if (!this._claimOwnership()) {
      this._logger.warn('另一个标签页正在执行批量任务，本页暂不自动续跑');
      if (!this._operation) this._operation = 'run';
      this._status = '正在处理';
      this._startRelay();
      this.notify();
      return;
    }
    this._ensureRunOperation();
    if (this._operation !== 'run') this._operation = 'run';
    this._status = '正在处理';
    this.notify();

    this._relayBusy = true;
    try {
      const signal = this._abort?.signal;
      let opened = false;
      while (!this._disposed && !signal?.aborted) {
        const task = this._nextBatchTask();
        if (!task) break;
        const taskId = String(task.id);
        // 低分重做：返回目录重新点击同一任务时保留 retries / retryHint。
        const state = this._session.state;
        const keepRetry =
          state.activeTaskId === taskId && state.activeTaskRetries > 0;
        this._session.setActiveTask(
          taskId,
          keepRetry ? state.activeTaskRetries : 0,
          keepRetry ? state.activeTaskRetryHint : '',
        );
        this._logger.info(`准备处理：${task.l1_title || task.display}`);
        let result: OpenTaskResult = 'skipped';
        try {
          result = await this._openTaskFn(task, {
            config: this._config,
            logger: this._logger,
            doc: this._doc,
            win: this._win,
            signal,
          });
        } catch (error) {
          this._logger.error(`打开任务异常：${task.l1_title || task.display}`, error);
        }
        // 同标签页跳转时浏览器先触发 `pagehide` → `dispose()`：会话必须原样交接给
        // 新加载的任务页，绝不能清空 `activeTaskId` 或标记失败。
        if (this._disposed) return;
        if (result === 'opened') {
          opened = true;
          this._logger.info(`已打开任务：${task.l1_title || task.display}`);
          break;
        }
        if (result === 'not_ready') {
          // 目录还没渲染完：绝不能取消勾选，交给用户等页面加载后重试
          this._session.setActiveTask('');
          const message =
            '课程目录未加载完成，已保留已选任务，请等待页面加载后重试';
          this._error = message;
          this._status = '需要检查';
          this._logger.error(message);
          this._stopHeartbeat();
          this._stopRelay();
          this._session.stop();
          this._operation = null;
          this._abort = null;
          this._stopRequested = false;
          this.notify();
          return;
        }
        // 其余结果（`not_opened` / `skipped`）遇到中止标记时先判断是否页面卸载
        if (signal?.aborted || this._stopRequested) {
          // 页面卸载跳往任务页：保留 `activeTaskId`，交给新页面接力
          if (this._disposed) return;
          // 只有用户显式「停止」（`_disposed === false`）才走已停止收尾
          this._session.setActiveTask('');
          break;
        }
        this._session.setActiveTask('');
        if (result === 'not_opened') {
          // 点击已执行但页面没动（弹窗被拦 / 节点已卸载）：记失败保留勾选并继续下一个，
          // 绝不把 activeTaskId 留在会话里，否则接力轮询会永久卡死。
          this._session.markTaskFailed(taskId);
          this._logger.warn(
            `点击后页面没有打开任务，已记失败并继续下一个：${task.l1_title || task.display}`,
          );
          continue;
        }
        this._session.markTaskSkipped(taskId, 'open_failed');
        this._logger.warn(`打开任务失败，已跳过：${task.l1_title || task.display}`);
      }

      if (signal?.aborted || this._stopRequested) {
        this._operation = null;
        this._status = '已停止';
        this.notify();
        return;
      }
      if (!opened) {
        this._finishBatch('全部已选任务处理完成');
        return;
      }
      // 任务可能在同标签页跳转，也可能在新标签页打开：交还执行权，
      // 让真正加载播放器的那个标签页抢占；目录页仅保留轮询接力。
      this._session.releaseOwnership(this.tabId);
      this._stopHeartbeat();
      this._startRelay();
      this.notify();
    } finally {
      this._relayBusy = false;
    }
  }

  private _nextBatchTask(): CatalogTask | null {
    const state = this._session.state;
    const selected = new Set(state.selectedIds);
    const failed = new Set(state.failedIds);
    return (
      state.tasks.find((task) => {
        const id = String(task.id);
        return selected.has(id) && !failed.has(id);
      }) ?? null
    );
  }

  /** 当前锁是否被**其他**活跃标签页持有。 */
  private _ownedByOtherTab(): boolean {
    const owner = this._session.state.ownerTabId;
    if (!owner || owner === this.tabId) return false;
    return this._session.isOwnedBy(owner, this._ownershipTtlMs);
  }

  private _startRelay(): void {
    if (this._relayTimer !== null || this._relayPollMs <= 0) return;
    this._relayTimer = setInterval(() => {
      if (this._disposed) {
        this._stopRelay();
        return;
      }
      // P0-1：每次 tick 第一件事就是以 GM 存储为基线重读。内存快照可能已被其他
      // 标签页改过（完成/停止/抢锁），拿它判断会重复打开同一任务并覆盖写回。
      this._session.load();
      if (!this._session.running || this._session.mode !== 'batch') {
        this._stopRelay();
        this._stopHeartbeat();
        if (this._status === '正在处理') {
          this._status = '就绪';
          this._error = '';
        }
        this.notify();
        return;
      }
      if (this._ownedByOtherTab()) {
        // 另一个活跃标签页持有执行权：本页彻底退出接力，绝不抢锁。
        this._logger.info('执行权已交给其他标签页，本页停止接力');
        this._stopRelay();
        this._stopHeartbeat();
        this.notify();
        return;
      }
      if (this._relayBusy || this._operation !== 'run') return;
      const state = this._session.state;
      if (state.activeTaskId) {
        const activeTask = state.tasks.find(
          (task) => String(task.id) === state.activeTaskId,
        );
        const stillSelected =
          Boolean(activeTask) && state.selectedIds.includes(state.activeTaskId);
        if (stillSelected && !state.failedIds.includes(state.activeTaskId)) {
          // 看门狗：activeTaskId 长时间无进展且没有其他活跃标签页持有时清空重试
          const stale =
            this._relayWatchdogMs > 0 &&
            this._session.now - state.updatedAt > this._relayWatchdogMs;
          if (!stale) {
            // 任务仍在另一个标签页执行中
            return;
          }
          this._logger.warn('当前任务长时间无进展，重新尝试打开');
          this._session.setActiveTask('');
        }
      }
      if (!this._claimOwnership()) return;
      void this._resumeFromDirectory();
    }, this._relayPollMs);
  }

  private _stopRelay(): void {
    if (this._relayTimer !== null) {
      clearInterval(this._relayTimer);
      this._relayTimer = null;
    }
  }

  private async _runActiveBatchTask(): Promise<void> {
    let task = this._activeTask();
    if (!task) {
      this._logger.warn('批量会话中的当前任务已不存在，已清理运行态');
      this._session.setActiveTask('');
      this._session.stop();
      this.notify();
      return;
    }
    if (!this._session.selectedIds.includes(String(task.id))) {
      this._logger.warn('当前任务已完成或未勾选，跳过并继续下一项');
      this._session.setActiveTask('');
      this._ensureRunOperation();
      this._continueAfterTask();
      return;
    }
    let owned = this._claimOwnership();
    if (!owned) {
      // 新标签页可能在目录页释放执行权之前就已经加载完成，短暂重试即可接力
      for (let attempt = 0; attempt < 4 && !owned; attempt += 1) {
        await this._sleepFn(250);
        if (this._disposed) return;
        owned = this._claimOwnership();
      }
    }
    if (!owned) {
      // P1-1：抢锁失败不能静默停在「就绪」。再轮询 2 次（锁可能刚好被释放），
      // 仍然失败则明确提示用户，而不是把批量永久停在后台。
      for (let attempt = 0; attempt < 2 && !owned; attempt += 1) {
        await this._sleepFn(250);
        if (this._disposed) return;
        this._session.load();
        if (!this._session.running) {
          this._status = '就绪';
          this._stopHeartbeat();
          this._logger.info('批量会话已由其他标签页结束，本页同步为就绪');
          this.notify();
          return;
        }
        owned = this._claimOwnership();
      }
    }
    if (!owned) {
      const reason = this._ownedByOtherTab()
        ? `另一个标签页（${this._session.state.ownerTabId || '未知'}）正在执行该批量任务，本页不重复执行`
        : '未能取得批量执行权，本页不重复执行';
      this._logger.warn(`${reason}；若该标签页已关闭，请回到课程目录点击「开始处理」重新接力`);
      this._error = reason;
      this._status = '需要检查';
      this._stopHeartbeat();
      this.notify();
      return;
    }
    this._ensureRunOperation();
    this._status = '正在处理';
    this.notify();
    // P1-3：任务执行期间屏蔽后台可见性事件；stop/批次结束/dispose 时恢复。
    setBackgroundGuardEventAllowance(this._win, false);

    const signal = this._abort?.signal;
    let finishedInPlayer = false;
    try {
      if (this._playerReadyDelayMs > 0) {
        this._logger.info(`${this._playerReadyDelayMs} ms 后开始处理播放器任务…`);
        await this._sleepFn(this._playerReadyDelayMs);
      }
      // P0-3：批量任务的任务范围由 `_solveV3*` 根据 `iframe.src` 的 hash 锚点确定
      // （`_session.mode === 'batch'` → `_scopePlanFor`），无锚点则 fail closed。
      while (task && !signal?.aborted && !this._stopRequested && !this._disposed) {
        try {
          await this._executeAndRecord(task, signal);
        } catch (error) {
          if (!signal?.aborted) {
            this._logger.error(`处理任务异常：${task.l1_title || task.display}`, error);
            this._session.markTaskFailed(String(task.id));
            this._session.setActiveTask('');
          }
        }
        if (
          signal?.aborted ||
          this._stopRequested ||
          this._disposed ||
          this._retryNavigationPending ||
          !this._session.running
        ) {
          break;
        }
        if (this._pageKind !== 'player_v2') break;
        const next = this._nextBatchTask();
        if (!next) {
          this._finishBatch('全部已选任务处理完成');
          finishedInPlayer = true;
          break;
        }
        const switched = await this._switchV2TaskInPlayer(task, next, signal);
        if (!switched) break;
        this._session.setActiveTask(String(next.id));
        this._logger.info(`播放器内切换至下一项：${next.l1_title || next.display}`);
        this.notify();
        const settleMs = Math.min(400, this._playerReadyDelayMs);
        if (settleMs > 0) await this._sleepFn(settleMs);
        task = next;
      }
    } finally {
      if (finishedInPlayer) return;
      if (signal?.aborted || this._stopRequested) {
        this._operation = null;
        this._status = '已停止';
        this._stopHeartbeat();
        this.notify();
        return;
      }
      if (this._retryNavigationPending) {
        // 低分重做已经主动跳回目录，不能再触发一次 `_continueAfterTask` 导航。
        this._retryNavigationPending = false;
        return;
      }
      this._continueAfterTask();
    }
  }

  private async _executeAndRecord(
    task: CatalogTask,
    signal?: AbortSignal,
  ): Promise<void> {
    const taskId = String(task.id);
    this._logger.info(`开始处理：${task.l1_title || task.display}`);
    while (!signal?.aborted && !this._disposed) {
      const result = await this._solveCurrentPage(signal);
      if (signal?.aborted || this._stopRequested) return;

      if (result.outcome === 'done') {
        const types = result.question_types ?? [];
        let score =
          typeof result.score === 'number' && Number.isFinite(result.score)
            ? result.score
            : readPageScore(this._analysisDoc());
        // P1-6：录音 / 朗读类题目首次读不到分时轮询最多 15 × 2s。
        const recordFromTypes = types.some((type) =>
          ['RECORD', 'ORAL_ALOUD', 'MY_VOICE_TEXT'].includes(String(type).toUpperCase()),
        );
        const recordFromPage =
          types.length === 0 && this._pageHasRecordQuestion(this._analysisDoc());
        if (score === null && (recordFromTypes || recordFromPage)) {
          score = await this._pollRecordScore(signal);
        }
        // #9.2：已过截止期的单元顶部大字是 `0分`，但下方仍有 `提交平均分：100` /
        // `客观题正确 (10/10)`。只信 0 分会把 100% 正确率判成异常并触发无效重做。
        score = this._effectiveScore(score, this._analysisDoc());
        const nonGradedTypes = new Set([
          'VIDEO',
          'AUDIO',
          'VOCABULARY_FLASHCARD',
          'DISCUSSION_BOARD',
          'SELF_CHECK',
        ]);
        const skipScoreCheck =
          task.is_scored === false ||
          (task.is_scored !== true &&
            types.length > 0 &&
            types.every((type) => nonGradedTypes.has(type)));
        const abnormal = skipScoreCheck ? false : this._isScoreAbnormal(score, types);
        const retries = this._session.state.activeTaskRetries;
        if (abnormal && retries < 3) {
          const hint =
            result.analysis || readAnswerAnalysis(this._analysisDoc());
          // P0-7：写回重做次数 + 平台答案解析，并返回课程目录重新点击任务，
          // 不再原地 continue 重跑成绩页。
          this._session.setActiveTask(taskId, retries + 1, hint);
          this._logger.warn(
            `得分 ${score ?? '未知'} 低于目标，读取答案解析后重做（第 ${retries + 1}/3 次）`,
          );
          if (hint) this._logger.info(`重做参考：${hint.slice(0, 160)}`);
          const directoryUrl = this._session.state.directoryUrl || this._directoryUrl();
          if (!directoryUrl) {
            this._logger.warn('无法定位课程目录，无法返回重做；按当前成绩记录异常');
            this._session.markTaskDone(taskId, score, abnormal);
            this._logger.log(
              `已完成：${task.l1_title || task.display}，得分 ${score}（红标：得分异常）`,
              'warning',
            );
            this.notify();
            return;
          }
          this._logger.info(`返回课程目录重新进入该任务重做：${directoryUrl}`);
          this._operation = null;
          this._abort = null;
          this._retryNavigationPending = true;
          this._session.releaseOwnership(this.tabId);
          this._stopHeartbeat();
          this.notify();
          this._navigate(directoryUrl);
          return;
        }
        this._session.markTaskDone(taskId, score, abnormal);
        const scoreText = typeof score === 'number' ? `，得分 ${score}` : '，本次未读到成绩';
        this._logger.log(
          `已完成：${task.l1_title || task.display}${scoreText}${abnormal ? '（红标：得分异常）' : ''}`,
          abnormal ? 'warning' : 'success',
        );
        this.notify();
        return;
      }

      if (result.outcome === 'already_done') {
        const existingScore =
          typeof result.score === 'number' && Number.isFinite(result.score)
            ? result.score
            : readPageScore(this._analysisDoc());
        this._session.markTaskDone(taskId, existingScore, false);
        this._logger.log(
          `已完成（原页面已提交）：${task.l1_title || task.display}${typeof existingScore === 'number' ? `，得分 ${existingScore}` : ''}`,
          'success',
        );
        this.notify();
        return;
      }

      if (String(result.outcome).startsWith('skipped')) {
        this._session.markTaskSkipped(taskId, String(result.outcome));
        this._logger.warn(
          `已跳过：${task.l1_title || task.display}（${result.reason || result.outcome}）`,
        );
        this.notify();
        return;
      }

      this._session.markTaskFailed(taskId);
      this._session.setActiveTask('');
      this._logger.error(
        `未确认完成，已保留勾选：${task.l1_title || task.display}${
          result.reason ? `（${result.reason}）` : ''
        }`,
      );
      this.notify();
      return;
    }
  }

  private _continueAfterTask(): void {
    if (!this._session.running) {
      this._operation = null;
      this._status = '已停止';
      this._stopHeartbeat();
      this.notify();
      return;
    }
    const next = this._nextBatchTask();
    if (!next) {
      this._finishBatch('全部已选任务处理完成');
      return;
    }
    const directoryUrl = this._session.state.directoryUrl || this._directoryUrl();
    if (!directoryUrl) {
      this._stopRequested = true;
      this._finishBatch('无法定位课程目录，批量处理已结束', 'error');
      return;
    }
    this._logger.info(`返回课程目录继续下一项：${next.l1_title || next.display}`);
    this._operation = null;
    this._abort = null;
    // P0-4：导航前明确交接执行权（保留 running / 勾选 / 进度），否则跳回的目录页
    // 与原目录页会同时抢锁、各打开一遍同一个任务。
    this._session.handoff(this.tabId);
    this._stopHeartbeat();
    setBackgroundGuardEventAllowance(this._win, true);
    this.notify();
    this._navigate(directoryUrl);
  }

  private _finishBatch(
    message: string,
    level: 'success' | 'warning' | 'error' = 'success',
  ): void {
    this._stopHeartbeat();
    this._stopRelay();
    // P1-3：批次结束恢复页面自身的 blur / visibilitychange 监听。
    setBackgroundGuardEventAllowance(this._win, true);
    const failedCount = this._session.failedIds.length;
    this._session.stop();
    this._operation = null;
    this._abort = null;
    this._status = this._stopRequested ? '已停止' : '就绪';
    this._stopRequested = false;
    this._logger.log(message, level);
    if (failedCount) {
      this._logger.warn(
        `${failedCount} 项任务未确认完成，勾选已保留；再次点击「开始处理」即可续跑`,
      );
    }
    this.notify();
  }

  // ----------------------------------------------------------------------- //
  // 任务选择
  // ----------------------------------------------------------------------- //

  setSelection(ids: string[], selected: boolean): RunnerActionResult {
    if (this._operation) {
      return { ok: false, error: '请先停止当前操作，再调整任务' };
    }
    this._session.setSelection(ids, selected);
    this.notify();
    return { ok: true };
  }

  selectTasks(mode: SelectTasksMode, ids: string[]): RunnerActionResult {
    if (this._operation) {
      return { ok: false, error: '请先停止当前操作，再调整任务' };
    }
    this._session.selectTasks(mode, ids);
    this.notify();
    return { ok: true };
  }

  setExcludeUngraded(enabled: boolean): RunnerActionResult {
    if (this._operation) {
      return { ok: false, error: '请先停止当前操作，再调整任务' };
    }
    this._session.setExcludeUngraded(enabled);
    this._config.exclude_ungraded = Boolean(enabled);
    try {
      saveConfig(this._config);
    } catch {
      // 存储失败不影响本次会话
    }
    this.notify();
    return { ok: true };
  }

  // ----------------------------------------------------------------------- //
  // 配置 / 接口 / 缓存
  // ----------------------------------------------------------------------- //

  updateConfig(partial: Partial<UserConfig>): RunnerActionResult {
    let next: UserConfig;
    try {
      next = validateConfig({ ...this._config, ...partial });
      if (next.answer_api_host) validateAnswerApiHost(next.answer_api_host);
    } catch (error) {
      const message = errorMessage(error);
      this._logger.error('配置校验失败', error);
      this.notify();
      return { ok: false, error: message };
    }
    try {
      saveConfig(next);
    } catch (error) {
      const message = errorMessage(error);
      this._logger.error('配置保存失败', error);
      this.notify();
      return { ok: false, error: message };
    }

    const cacheToggled = next.answer_api_cache !== this._config.answer_api_cache;
    this._config = next;
    this._logger.setConfig(next);
    this._aiClient =
      this._aiClientOverride !== undefined
        ? this._aiClientOverride
        : this._createAiClient(next);
    if (cacheToggled) {
      this._answerCache = new AnswerCache({ enabled: next.answer_api_cache });
    }
    this._answerProvider = new OfficialAnswerProvider(next, {
      cache: this._answerCache,
      log: (message) => this._logger.log(message),
      document: this._doc,
      win: this._win,
      openId: liveOpenId(this._win),
    });
    this._accuracy = AccuracyController.fromConfigValue(next.target_accuracy);
    if (this._session.state.excludeUngraded !== next.exclude_ungraded) {
      this._session.setExcludeUngraded(next.exclude_ungraded);
    }
    this._notifyIframeConfig(next);
    if (!isAiConfigured(next)) {
      this._apiStatus = '未配置 API';
      this._apiOk = false;
      this._apiFail = false;
    } else if (this._apiStatus === '未配置 API') {
      this._apiStatus = '未检测';
      this._apiOk = false;
      this._apiFail = false;
    }
    this._logger.success('配置已保存并即时生效');
    this.notify();
    return { ok: true };
  }

  async testApiConnection(): Promise<ApiTestResult> {
    if (this._apiTesting) {
      return {
        ok: false,
        apiOk: this._apiOk,
        apiFail: this._apiFail,
        apiStatus: '检测中…',
        error: '正在检测接口，请稍候',
      };
    }
    const client = this._aiClient;
    if (!client || !isAiConfigured(this._config)) {
      this._apiStatus = '未配置 API';
      this._apiOk = false;
      this._apiFail = false;
      this._logger.info('模型接口检测：未配置 API，跳过检测');
      this.notify();
      return { ok: true, apiOk: false, apiFail: false, apiStatus: this._apiStatus };
    }

    this._apiTesting = true;
    this._apiStatus = '检测中…';
    this._apiOk = false;
    this._apiFail = false;
    this.notify();
    try {
      const result = await client.testConnection(15);
      this._apiStatus = result.apiStatus;
      this._apiOk = result.apiOk;
      this._apiFail = result.apiFail;
      this._logger.log(
        `模型接口检测：${result.apiStatus}`,
        result.apiOk ? 'success' : result.apiFail ? 'warning' : 'info',
      );
      return result;
    } catch (error) {
      this._apiStatus = `接口连不上 · ${error instanceof Error ? error.name : 'Error'}`;
      this._apiOk = false;
      this._apiFail = true;
      this._logger.error('模型接口检测异常', error);
      return {
        ok: false,
        apiOk: false,
        apiFail: true,
        apiStatus: this._apiStatus,
        error: errorMessage(error),
      };
    } finally {
      this._apiTesting = false;
      this.notify();
    }
  }

  clearAnswerCache(): boolean {
    let cleared = this._answerCache.clear();
    if (!cleared) {
      // 缓存被关闭时也允许清空底层存储（用户手动清理场景）
      const storageKey = this._answerCache.storageKey;
      cleared = new AnswerCache({ enabled: true, storageKey }).clear();
    }
    this._logger.log(
      cleared ? '已清除官方答案缓存' : '答案缓存为空或不可用',
      cleared ? 'success' : 'info',
    );
    this.notify();
    return cleared;
  }

  clearLogs(): void {
    this._logger.clear();
    this.notify();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._stopRequested = true;
    try {
      this._abort?.abort();
    } catch {
      // ignore
    }
    this._stopHeartbeat();
    this._stopRelay();
    // P1-3：页面卸载/跳转前恢复原始事件监听（小程序/表单校验需要 blur）。
    setBackgroundGuardEventAllowance(this._win, true);
    if (this._session.mode === 'quick') {
      // 单页任务无需跨页续跑，关闭页面时直接清理运行态
      this._session.stop();
    } else {
      // 批量任务保留 running / 勾选，供新标签页或下次打开续跑
      this._session.releaseOwnership(this.tabId);
    }
    this._bridgeLogOff?.();
    this._bridgeLogOff = null;
    this._bridgeHost?.dispose();
    this._bridgeHost = null;
    this._unsubscribeLogger();
    this._listeners.clear();
    this._operation = null;
    this._abort = null;
  }

  // ----------------------------------------------------------------------- //
  // 内部执行
  // ----------------------------------------------------------------------- //

  private _begin(operation: WorkbenchOperation): boolean {
    if (this._disposed) return false;
    if (this._operation) {
      this._logger.warn('当前操作进行中，请先停止或等待完成');
      return false;
    }
    this._operation = operation;
    this._error = '';
    this._status =
      operation === 'scan' || operation === 'scan_unit' ? '正在扫描' : '正在处理';
    this._stopRequested = false;
    this._abort = new AbortController();
    this.notify();
    return true;
  }

  private _finishOperation(): void {
    const stopped = this._stopRequested;
    this._operation = null;
    this._abort = null;
    this._stopRequested = false;
    if (this._status !== '需要检查') {
      this._status = stopped ? '已停止' : '就绪';
    }
    this.notify();
  }

  private _activeTask(): CatalogTask | null {
    const state = this._session.state;
    return state.tasks.find((task) => String(task.id) === state.activeTaskId) ?? null;
  }

  private _directoryUrl(): string {
    const href = currentHref(this._win);
    // 目录 URL（resource-detail / course-detail / 带额外路径段）或当前页已渲染目录容器
    if (href && (DIRECTORY_ROUTE_RE.test(href) || hasDirectoryContainers(this._doc))) {
      return href;
    }
    const stored = this._session.state.directoryUrl;
    const [resource] = playerDirectoryTarget(href);
    if (resource) {
      return directoryUrlForResource(resource, stored, sourceCallbackUrl(href));
    }
    if (stored) return stored;
    const taskUrl = this._session.state.tasks.find((task) => task._directory_url)?._directory_url;
    return typeof taskUrl === 'string' ? taskUrl : '';
  }

  private _navigate(url: string): void {
    const target = String(url ?? '').trim();
    if (!target) return;
    try {
      if (this._navigateFn) {
        this._navigateFn(target);
        return;
      }
      this._win?.location?.assign(target);
    } catch (error) {
      this._logger.error(`页面跳转失败：${target}`, error);
      this._error = errorMessage(error);
      this._status = '需要检查';
    }
  }

  private _claimOwnership(): boolean {
    return this._session.claimOwnership(this.tabId, this._ownershipTtlMs);
  }

  private _startHeartbeat(): void {
    if (this._heartbeatMs <= 0 || this._heartbeatTimer !== null) return;
    this._heartbeatTimer = setInterval(() => {
      if (this._disposed) {
        this._stopHeartbeat();
        return;
      }
      if (!this._session.running && !this._operation) {
        this._stopHeartbeat();
        return;
      }
      if (!this._session.touchOwnership(this.tabId)) {
        this._logger.warn('批量执行权已转移到其他标签页，本页停止自动续跑');
        this._stopHeartbeat();
      }
    }, this._heartbeatMs);
  }

  private _stopHeartbeat(): void {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  private async _solveCurrentPage(signal?: AbortSignal): Promise<SolveTaskResult> {
    switch (this._pageKind) {
      case 'player_v2':
        return this._solveV2(signal);
      case 'player_v3_shell':
        return this._solveV3Shell(signal);
      case 'player_v3_frame':
      case 'player_v3_quiz_frame': {
        const doc = this._doc;
        if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
        return this._solveV3Document(doc, this._win, signal);
      }      default:
        return {
          outcome: 'error',
          reason: `当前页面（${PAGE_LABELS[this._pageKind] ?? this._pageKind}）不支持作答`,
        };
    }
  }

  private async _solveV2(signal?: AbortSignal): Promise<SolveTaskResult> {
    const doc = this._doc;
    if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
    const orchestrator = this._createOrchestrator(doc, this._win, signal);
    const url = currentHref(this._win);
    const result = await orchestrator.solveV2Task({
      doc,
      win: this._win,
      url,
      urlCandidates: uniqueUrls([url]),
      openId: liveOpenId(this._win),
      signal,
      autoSubmit: this._config.auto_submit,
      retryHint: this._session.state.activeTaskRetryHint,
    });
    const score =
      result.outcome === 'done'
        ? this._effectiveScore(result.score ?? readPageScore(doc), doc)
        : result.score ?? null;
    return {
      outcome: result.outcome,
      score,
      reason: result.reason,
      question_types: result.question_types ?? [],
      analysis: result.outcome === 'done' ? readAnswerAnalysis(doc) : '',
    };
  }

  /**
   * 任务范围计划：批处理走 iframe.src 锚点（fail closed），
   * 仅「快速处理当前页」允许用视口。
   */
  private _scopePlanFor(frame: Element | null): ScopePlan {
    if (this._session.mode !== 'batch') {
      return { mode: 'visible', anchor: '', taskName: '' };
    }
    const task = this._activeTask();
    const taskName = task ? String(task.l1_title || task.display || '') : '';
    // 批处理只用内容 iframe 的 src hash 作为锚点（外壳 URL 的 hash 是 SPA 路由）
    return { mode: 'anchor', anchor: anchorOfFrame(frame), taskName };
  }

  private _v3UrlCandidates(frame: Element | null, frameWin?: Window | null): string[] {
    return uniqueUrls([
      currentHref(this._win),
      String(frame?.getAttribute?.('src') ?? ''),
      safeFrameHref(frameWin ?? null),
    ]);
  }

  /** 新版任务在 `/course-v3:` 下必须有锚点，否则报错不执行。 */
  private _assertAnchorPlan(plan: ScopePlan, frameSrc = ''): string {
    const route = currentHref(this._win);
    if (plan.mode !== 'anchor') return '';
    if (plan.anchor) return '';
    if (/\/course-v3:/.test(route) || /\/course-v3:/.test(frameSrc)) {
      return '新版任务没有明确的正文锚点';
    }
    return '';
  }

  private async _getCourseNodeIndex(instance: string): Promise<CourseNodeIndex | null> {
    if (!instance || !instance.startsWith('course-v2:')) {
      return null;
    }
    const cached = this._courseIndexCache.get(instance);
    if (cached) return cached;
    try {
      const configuredHost = String(this._config.answer_api_host ?? '').trim();
      const configuredSecret = String(this._config.answer_api_secret ?? '').trim();
      const configuredOpenId = String(this._config.answer_api_open_id ?? '').trim();
      const openId = liveOpenId(this._win) || configuredOpenId || undefined;
      const index = await fetchCourseNodeIndex(instance, openId, {
        host: configuredHost || undefined,
        secret: configuredSecret || undefined,
        timeout: 10,
      });
      if (index) {
        this._courseIndexCache.set(instance, index);
      }
      return index;
    } catch {
      return null;
    }
  }

  /**
   * 尝试在当前已打开的 v2 播放器内直接切换到下一项任务（不退回课程目录页）：
   * 1. 若当前停在「答题小结」且下一项紧邻当前任务，优先点击右下角「继续学习」离开小结直达下一项；
   * 2. 同单元优先点击顶部未激活的精确同名 Tab（覆盖白条子 Tab 与蓝条大 Tab，如 `Exercise 2` / `Passage`）；
   * 3. 否则通过 `course-v2` 课程树唯一定位目标叶子节点，直接改写 `location.hash` 触发 SPA 切页；
   * 4. 等待路由与页面内容真正切换完成（绝不对未卸载的旧「答题小结」误判成功），任何不确定均 fail closed 返回 `false` 回退目录。
   */
  private async _switchV2TaskInPlayer(
    currentTask: CatalogTask,
    nextTask: CatalogTask,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this._disposed || signal?.aborted) return false;
    const win = this._win;
    const doc = this._doc;
    if (!win || !doc) return false;

    const nextTitle = String(nextTask.l1_title || nextTask.display || '').trim();
    if (!nextTitle) return false;

    const parser = new V2QuestionParser({ win });
    const parseSnapshot = (): { sig: string; pureMediaOnly: boolean } => {
      try {
        const questions = parser.parseAll(doc);
        const sig = generateQuestionsSignature(questions, doc);
        const pureMediaOnly =
          questions.length > 0 &&
          questions.every((q) => {
            const name = String(q.q_type ?? '').toUpperCase();
            return name === 'VIDEO' || name === 'AUDIO';
          });
        return { sig, pureMediaOnly };
      } catch {
        return { sig: 'empty', pureMediaOnly: false };
      }
    };
    const readMediaSnapshot = (): { el: Element | null; src: string } => {
      const el = doc.querySelector('.layoutBody-container video, .layoutBody-container audio');
      const src =
        String(el?.getAttribute('src') ?? '') ||
        String((el as HTMLMediaElement | null)?.currentSrc ?? '');
      return { el, src };
    };
    const findContinueLearningButton = (): Element | null => {
      const raw = [
        ...doc.querySelectorAll('button, a, [role="button"], [class*="btn"], [class*="button"], span, div'),
      ].filter((el) => {
        if (!isReallyVisible(el, win)) return false;
        if (el.closest('#unipus-ai-workbench, .unipus-ai-workbench')) return false;
        const label = elementText(el).replace(/\s+/g, '');
        return label === '继续学习';
      });
      if (!raw.length) return null;
      const innermost = raw.filter(
        (el) => !raw.some((other) => other !== el && el.contains(other)),
      );
      const picked = innermost[innermost.length - 1];
      if (!picked) return null;
      const clickable = picked.closest('button, a, [role="button"], [class*="btn"], [class*="button"]');
      return clickable && !clickable.closest('#unipus-ai-workbench, .unipus-ai-workbench')
        ? clickable
        : picked;
    };
    const isSummaryView = (): boolean => {
      if (parser.isSubmittedAnalysisView?.(doc)) return true;
      const bodyText = elementText(doc.body);
      return Boolean(
        findContinueLearningButton() && (bodyText.includes('答题小结') || bodyText.includes('答题情况')),
      );
    };
    const readActiveTabLabels = (): string[] =>
      [
        ...doc.querySelectorAll(
          '[role="tab"][aria-selected="true"], .ant-tabs-tab-active, [class*="tab"][class*="active"], [class*="header"] [class*="active"]',
        ),
      ]
        .filter(
          (el) =>
            !el.closest('#unipus-ai-workbench, .unipus-ai-workbench') &&
            !el.closest('.layoutBody-container') &&
            isReallyVisible(el, win),
        )
        .map((el) => elementText(el))
        .filter(Boolean);
    const findVisibleDisplayContainer = (): Element | null => {
      const selectors = [
        '.layoutBody-container',
        '.component-htmlview',
        '.question-common-course-page',
        '.layout-container',
      ];
      for (const selector of selectors) {
        const hit = [...doc.querySelectorAll(selector)].find((el) => isReallyVisible(el, win));
        if (hit) return hit;
      }
      return null;
    };
    const readPageFingerprint = (): string => {
      const activeTabs = readActiveTabLabels().slice(0, 4).join('|');
      const direction = elementText(doc.querySelector('.direction-box, .directions')).slice(0, 120);
      const bodySample = elementText(findVisibleDisplayContainer() ?? doc.body).slice(0, 240);
      const media = readMediaSnapshot().src;
      const summaryFlag = isSummaryView() ? 'summary' : 'quiz';
      return `${summaryFlag}::${activeTabs}::${direction}::${bodySample}::${media}`;
    };

    const initialHref = currentHref(win);
    let prevHref = initialHref;
    let prevParsed = parseSnapshot();
    let prevSig = prevParsed.sig;
    let prevFingerprint = readPageFingerprint();
    let prevSummary = isSummaryView();
    let { el: prevMediaEl, src: prevMediaSrc } = readMediaSnapshot();

    const refreshBaseline = (): void => {
      prevHref = currentHref(win);
      prevParsed = parseSnapshot();
      prevSig = prevParsed.sig;
      prevFingerprint = readPageFingerprint();
      prevSummary = isSummaryView();
      const media = readMediaSnapshot();
      prevMediaEl = media.el;
      prevMediaSrc = media.src;
    };

    const nowMs = (): number => this._session.now;
    const isLoading = (): boolean =>
      [...doc.querySelectorAll('.ant-spin-spinning, [aria-busy="true"], #root-loading')].some(
        (el) => isReallyVisible(el, win),
      );
    const hasDisplayContainer = (): boolean => Boolean(findVisibleDisplayContainer());

    type SwitchSettleOutcome = 'settled' | 'no_response' | 'timeout';

    /**
     * 等待 SPA 路由与题面真实完成切换，绝不对未卸载的旧「答题小结」误判成功；
     * 若持续 1.5s 以上页面既未出现 loading 也无任何 DOM/指纹变化，则快速判定无响应并止损。
     */
    const waitSwitchSettled = async (
      expectedNodeId: string,
      timeoutMs: number,
      allowSameUrlChange = false,
      countUrlChangeAsActivity = true,
    ): Promise<SwitchSettleOutcome> => {
      const realEnv = this._playerReadyDelayMs > 0;
      const pollMs = realEnv ? 200 : 20;
      const settleDelayMs = realEnv ? 300 : 0;
      const noResponseMs = realEnv ? Math.min(timeoutMs, 1500) : 0;
      if (settleDelayMs > 0) await this._sleepFn(settleDelayMs);
      const start = nowMs();
      const deadline = start + timeoutMs;
      let emptyDisplaySince = -1;
      let sawActivity = false;
      let iterations = 0;

      while (!this._disposed && !signal?.aborted) {
        iterations += 1;
        if (iterations > 500) break;
        const now = nowMs();
        const nowHref = currentHref(win);
        const urlChanged = nowHref !== prevHref;
        const hashMatched = !expectedNodeId || nowHref.includes(expectedNodeId);
        const loading = isLoading();
        const nowParsed = parseSnapshot();
        const nowSig = nowParsed.sig;
        const nowFingerprint = readPageFingerprint();
        const nowSummary = isSummaryView();
        const { el: nowMediaEl, src: nowMediaSrc } = readMediaSnapshot();
        const prevMediaDetached = Boolean(prevMediaEl) && prevMediaEl?.isConnected === false;
        const staleSameMedia =
          Boolean(prevMediaEl) &&
          prevMediaEl?.isConnected === true &&
          nowMediaEl === prevMediaEl &&
          Boolean(prevMediaSrc) &&
          nowMediaSrc === prevMediaSrc;
        if (
          loading ||
          (countUrlChangeAsActivity && urlChanged) ||
          nowFingerprint !== prevFingerprint ||
          nowSig !== prevSig ||
          nowSummary !== prevSummary ||
          prevMediaDetached
        ) {
          sawActivity = true;
        }
        // 若仍在同一张旧「答题小结」页面上，绝不能放行（即使 hash 文本被改写）
        const stillOnSameSummary = prevSummary && nowSummary && nowFingerprint === prevFingerprint;
        // 仅在纯媒体页或题面未变化时拦截未卸载旧媒体；共享同一音视频但右侧题目已换（Exercise 1 -> Exercise 2）应放行
        const blockedByStaleMedia = staleSameMedia && (nowParsed.pureMediaOnly || nowSig === prevSig);
        const contentChanged =
          !stillOnSameSummary && nowSig !== prevSig && nowSig !== 'empty' && !blockedByStaleMedia;
        const fingerprintChanged =
          !stillOnSameSummary &&
          (urlChanged || allowSameUrlChange || (prevSummary && !nowSummary)) &&
          nowFingerprint !== prevFingerprint &&
          !blockedByStaleMedia;
        const displayReady = !loading && hasDisplayContainer();

        if (!loading && hashMatched && !stillOnSameSummary) {
          if (contentChanged) {
            return 'settled';
          }
          if (fingerprintChanged && (displayReady || (prevSummary && !nowSummary))) {
            return 'settled';
          }
          // 若上一题是纯展示页（非旧答题小结），或新页已切换到纯展示页（内容指纹确实变化且稳定出现展示容器）
          if (urlChanged && displayReady && nowSig === 'empty' && nowFingerprint !== prevFingerprint) {
            if (prevSig === 'empty') {
              if (!realEnv || now - start >= 400) return 'settled';
            } else {
              if (emptyDisplaySince < 0) emptyDisplaySince = now;
              if (!realEnv || now - emptyDisplaySince >= 800) return 'settled';
            }
          } else {
            emptyDisplaySince = -1;
          }
        } else {
          emptyDisplaySince = -1;
        }
        if (noResponseMs > 0 && !sawActivity && now - start >= noResponseMs) {
          return 'no_response';
        }
        if (now >= deadline) break;
        await this._sleepFn(pollMs);
      }
      return sawActivity ? 'timeout' : 'no_response';
    };

    const findTopTabByLabel = (label: string): Element | null => {
      const targetNorm = normalizeTaskTitle(label);
      if (!targetNorm) return null;
      const rawTabs = [
        ...doc.querySelectorAll(
          '[role="tab"], .ant-tabs-tab, [class*="tab-item"], [class*="tabItem"], ' +
            '[class*="sub-tab"], [class*="tab"] li, [class*="tab"] a, [class*="tab"] span, ' +
            '[class*="tab"] div, [class*="tab"] button, [class*="header"] button, ' +
            '[class*="header"] li, [class*="header"] a, [class*="header"] span, ' +
            '[class*="header"] div, nav a, nav li, nav span, nav div',
        ),
      ].filter((el) => {
        if (!isReallyVisible(el, win)) return false;
        if (el.closest('#unipus-ai-workbench, .unipus-ai-workbench')) return false;
        if (el.closest('.layoutBody-container')) return false;
        // 排除右侧边栏目录里的同名项（顶部 Tab 一般位于视口上方）
        try {
          const rect = el.getBoundingClientRect();
          if (rect.top > 260 && (rect.width > 0 || rect.height > 0)) return false;
        } catch {
          // JSDOM 忽略布局异常
        }
        if (normalizeTaskTitle(elementText(el)) !== targetNorm) return false;
        const cls = String(el.getAttribute('class') ?? '').toLowerCase();
        const active =
          el.getAttribute('aria-selected') === 'true' ||
          /\b(?:active|selected|current)\b/.test(cls) ||
          cls.includes('tab-active');
        return !active;
      });
      // 同一 Tab 内外层嵌套时先去重，再优先返回可点击项
      const innermost = rawTabs.filter(
        (el) => !rawTabs.some((other) => other !== el && el.contains(other)),
      );
      if (innermost.length !== 1) return null;
      const picked = innermost[0];
      const clickable = picked.closest('[role="tab"], .ant-tabs-tab, li, a, button');
      if (
        clickable &&
        !clickable.closest('#unipus-ai-workbench, .unipus-ai-workbench') &&
        normalizeTaskTitle(elementText(clickable)) === targetNorm
      ) {
        return clickable;
      }
      return picked;
    };

    const waitMs = this._playerReadyDelayMs > 0 ? 8000 : 1200;
    const sameUnit = sameBookUnit(currentTask, nextTask);
    const curSection = normalizeTaskTitle(currentTask.section || currentTask._section_title || '');
    const nextSection = normalizeTaskTitle(nextTask.section || nextTask._section_title || '');
    const sameSection =
      sameUnit && (!curSection || !nextSection || curSection === nextSection);

    // 预先解析一次 course-v2 课程树目标节点，供所有策略共享校验
    let instance = '';
    let curNodeId = '';
    let courseIndex: CourseNodeIndex | null = null;
    let matched: ReturnType<typeof findV2TaskNode> = null;
    let indexFetchFailed = false;
    try {
      [instance, curNodeId] = parsePlayerUrl(prevHref);
      if (instance && instance.startsWith('course-v2:')) {
        courseIndex = await this._getCourseNodeIndex(instance);
        if (!courseIndex) {
          indexFetchFailed = true;
        } else {
          matched = findV2TaskNode(courseIndex, {
            title: nextTitle,
            section: String(nextTask.section || nextTask._section_title || ''),
            unitId: String(nextTask._unit_id ?? ''),
            unitLabel: String(nextTask.unit_label ?? ''),
            unitIndex: typeof nextTask._unit_idx === 'number' ? nextTask._unit_idx : undefined,
            currentNodeId: curNodeId,
            sameUnit,
            occurrence:
              typeof nextTask._name_occurrence === 'number' ? nextTask._name_occurrence : undefined,
          });
        }
      }
    } catch {
      courseIndex = null;
    }

    const leaves = courseIndex?.leafNodes ?? [];
    const curLeafIdx = curNodeId ? leaves.findIndex((node) => node.nodeId === curNodeId) : -1;
    const isNextSequentialLeaf = Boolean(
      matched && curLeafIdx >= 0 && leaves[curLeafIdx + 1]?.nodeId === matched.nodeId,
    );
    const allTasks = this._session.tasks;
    const curTaskIdx = allTasks.findIndex((item) => String(item.id) === String(currentTask.id));
    const nextTaskIdx = allTasks.findIndex((item) => String(item.id) === String(nextTask.id));
    const isAdjacentInCatalog =
      sameUnit && curTaskIdx >= 0 && nextTaskIdx === curTaskIdx + 1;

    // 策略 1：当前停在「答题小结」且存在右下角「继续学习」按钮时，优先走平台原生「继续学习」
    const continueBtn = findContinueLearningButton();
    if (continueBtn && (isNextSequentialLeaf || (!matched && isAdjacentInCatalog))) {
      this._logger.info(`答题小结页点击「继续学习」进入下一项：${nextTitle}`);
      if (safeClick(continueBtn, win)) {
        const leftSummary =
          (await waitSwitchSettled('', Math.min(waitMs, 5000), true, true)) === 'settled';
        if (leftSummary) {
          const landedHref = currentHref(win);
          const activeLabels = readActiveTabLabels().map((label) => normalizeTaskTitle(label));
          const hitByNode = Boolean(matched?.nodeId && landedHref.includes(matched.nodeId));
          const hitByTab = activeLabels.includes(normalizeTaskTitle(nextTitle));
          if (hitByNode || hitByTab || !matched) {
            return true;
          }
          // 已成功离开「答题小结」但落到中间项，刷新基线后继续走精准定位
          refreshBaseline();
        }
      }
    }

    // 策略 2：同单元顶部 Tab 点击（覆盖同小节白条子 Tab 与同模块蓝条大 Tab，如 Exercise 2 / Passage）
    if (sameUnit) {
      const directTab = findTopTabByLabel(nextTitle);
      if (directTab && (sameSection || matched?.nodeId || isAdjacentInCatalog)) {
        if (safeClick(directTab, win)) {
          if ((await waitSwitchSettled('', Math.min(waitMs, 4000), true, true)) === 'settled') {
            const landedHref = currentHref(win);
            if (!matched?.nodeId || landedHref.includes(matched.nodeId) || landedHref === prevHref) {
              return true;
            }
            refreshBaseline();
          }
        }
      }
      // 跨一级蓝条大 Tab（例如 Conversation 1 -> Conversation 2 / Listening skill -> Interview）
      const nextSecParts = String(nextTask.section || nextTask._section_title || '')
        .split('/')
        .map((part) => part.trim())
        .filter(Boolean);
      const curSecParts = String(currentTask.section || currentTask._section_title || '')
        .split('/')
        .map((part) => part.trim())
        .filter(Boolean);
      const nextLeafSec = nextSecParts[nextSecParts.length - 1] ?? '';
      const curLeafSec = curSecParts[curSecParts.length - 1] ?? '';
      if (
        nextLeafSec &&
        normalizeTaskTitle(nextLeafSec) !== normalizeTaskTitle(curLeafSec) &&
        normalizeTaskTitle(nextLeafSec) !== normalizeTaskTitle(nextTitle)
      ) {
        const groupTab = findTopTabByLabel(nextLeafSec);
        if (groupTab && safeClick(groupTab, win)) {
          const switchedGroup =
            (await waitSwitchSettled('', Math.min(waitMs, 4000), true, true)) === 'settled';
          if (switchedGroup) {
            const landedHref = currentHref(win);
            const activeLabels = readActiveTabLabels().map((label) => normalizeTaskTitle(label));
            if (
              (matched?.nodeId && landedHref.includes(matched.nodeId)) ||
              activeLabels.includes(normalizeTaskTitle(nextTitle))
            ) {
              return true;
            }
            refreshBaseline();
            const subTab = findTopTabByLabel(nextTitle);
            if (subTab && safeClick(subTab, win)) {
              if ((await waitSwitchSettled('', Math.min(waitMs, 4000), true, true)) === 'settled') {
                return true;
              }
            }
          }
        }
      }
    }

    // 策略 3：通过 course-v2 课程树精准定位目标叶子节点并改写 SPA hash 路由
    let failReason = '当前页 URL 未包含 course-v2 路由';
    if (instance && instance.startsWith('course-v2:')) {
      if (indexFetchFailed || !courseIndex) {
        failReason = `课程树拉取失败（${instance}）`;
      } else if (!matched || !matched.nodeId) {
        failReason = `课程树未唯一匹配「${nextTitle}」（section=${nextTask.section || '无'}）`;
      } else if (matched.nodeId === curNodeId) {
        failReason = `目标节点与当前节点相同（${curNodeId}）`;
      } else {
        const currentNode = curNodeId ? courseIndex.nodeById?.get(curNodeId) ?? null : null;
        const targetHash = buildV2TargetHash(prevHref, instance, currentNode, matched);
        const alreadyNavigatedToTarget =
          Boolean(targetHash) &&
          win.location.hash === targetHash &&
          currentHref(win) !== initialHref;
        if (!targetHash || (targetHash === win.location.hash && !alreadyNavigatedToTarget)) {
          failReason = `目标 hash 无变化（${targetHash || '空'}）`;
        } else {
          if (!alreadyNavigatedToTarget) {
            win.location.hash = targetHash;
          }
          const settleOutcome = await waitSwitchSettled(
            matched.nodeId,
            waitMs,
            alreadyNavigatedToTarget,
            false,
          );
          if (settleOutcome === 'settled') {
            return true;
          }
          failReason =
            settleOutcome === 'no_response'
              ? `路由已切至 ${matched.nodeId} 但页面未响应 hash 变更（已快速回退）`
              : `路由已切至 ${matched.nodeId} 但等待新题面超时`;
        }
      }
    }

    this._logger.info(`播放器内直切未生效（${failReason}），将回退课程目录`);
    return false;
  }

  private async _solveV3Shell(signal?: AbortSignal): Promise<SolveTaskResult> {
    const doc = this._doc;
    if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
    // P0-2：真实 U 校园 v3 外壳是 SPA，内容 iframe 常在外壳就绪后 2–5s 才插入。
    // 必须等它挂载并完成初始文档加载，否则会拿空外壳文档去跑作答。
    const frame = await this._waitPublishIframe(signal);
    if (!frame) {
      if (!this._shellHasGroups(doc)) {
        const reason = 'v3 内容 iframe 未加载完成';
        this._logger.error(`无法确认当前任务范围：${reason}`);
        return { outcome: 'error', reason };
      }
      // 外壳文档本身就带题组（老版章节页 / 脚本 @match 覆盖的内容页）
      return this._solveV3Document(doc, this._win, signal, {
        plan: this._scopePlanFor(null),
      });
    }
    const plan = this._scopePlanFor(frame);
    const planError = this._assertAnchorPlan(
      plan,
      String(frame.getAttribute('src') ?? ''),
    );
    if (planError) {
      this._logger.error(`无法确认当前任务范围：${planError}`);
      return { outcome: 'error', reason: planError };
    }
    let frameDoc: Document | null = null;
    let frameWin: Window | null = null;
    try {
      frameDoc = frame.contentDocument;
      frameWin = frame.contentWindow;
    } catch {
      frameDoc = null;
      frameWin = null;
    }
    const urlCandidates = this._v3UrlCandidates(frame, frameWin);
    const openId = liveOpenId(this._win);
    if (frameDoc && this._isFrameDocReady(frameDoc)) {
      return this._solveV3Document(frameDoc, frameWin, signal, {
        frame,
        plan,
        urlCandidates,
        openId,
      });
    }
    if (frameWin) {
      return this._solveV3ThroughBridge(frameWin, signal, {
        plan,
        urlCandidates,
        openId,
      });
    }
    this._logger.warn('无法读取 v3 内容 iframe，也未拿到可通信窗口');
    return { outcome: 'error', reason: 'v3 内容 iframe 未加载完成' };
  }

  /** 外壳 / 同源 iframe 文档是否已可读（`body` 已建立且不再是 `loading`）。 */
  private _isFrameDocReady(doc: Document): boolean {
    return Boolean(doc.body) && doc.readyState !== 'loading';
  }

  private _shellHasGroups(doc: Document): boolean {
    try {
      return Boolean(doc.querySelector('[data-ipublish-question-group-type]'));
    } catch {
      return false;
    }
  }

  /**
   * P0-2：轮询等待 `findPublishIframe` 出现并完成初始加载。
   *
   * 同源可读 `contentDocument` 时额外要求 `body` 已建立且 `readyState !== 'loading'`；
   * 跳域（contentDocument 恒 `null`）交给 `_waitBridgeReady` 握手判断。
   */
  private async _waitPublishIframe(
    signal?: AbortSignal,
    timeoutMs = this._iframeWaitMs,
  ): Promise<HTMLIFrameElement | null> {
    const started = Date.now();
    for (;;) {
      const frame = findPublishIframe(this._doc);
      if (frame && this._frameDocLooksReady(frame)) return frame;
      if (this._disposed || signal?.aborted) return null;
      if (Date.now() - started >= timeoutMs) {
        if (frame) {
          this._logger.warn('v3 内容 iframe 已挂载但文档仍在加载，已放弃等待');
        } else {
          this._logger.warn(`等待 v3 内容 iframe 超时（${timeoutMs} ms）`);
        }
        return null;
      }
      await this._sleepFn(this._iframePollMs);
    }
  }

  private _frameDocLooksReady(frame: HTMLIFrameElement): boolean {
    // P1-2：`src` 未写入 / 指向 `about:blank` 时，浏览器先给一个同源的初始
    // `about:blank` 文档（`readyState === 'complete'`、空 `body`），旧逻辑会把它
    // 当“已就绪”直接交给作答，导致空文档 0 题组 / 锚点缺失报错。
    const src = String(frame.getAttribute('src') ?? '')
      .trim()
      .toLowerCase();
    if (!src || src === 'about:blank') return false;
    let frameDoc: Document | null = null;
    try {
      frameDoc = frame.contentDocument;
    } catch {
      frameDoc = null;
    }
    // 跳域后 `contentDocument` 恒为 null：交给 `_waitBridgeReady` 握手判断
    if (!frameDoc) return true;
    const readyState = String(frameDoc.readyState ?? '').toLowerCase();
    if (readyState === 'loading' || readyState === 'uninitialized' || !frameDoc.body) {
      return false;
    }
    if (String(frameDoc.URL ?? '').toLowerCase() === 'about:blank') {
      // 仍是初始 about:blank：只有已经注入内容（同源快速渲染 / 离线夹具）才放行，
      // 真实浏览器的空 about:blank（`body.children.length === 0`）继续等。
      return frameDoc.body.children.length > 0;
    }
    return true;
  }

  /**
   * P0-3：等子 iframe 的 `FrameBridgeChild` 真正注册完成。
   *
   * 子端在 `DOMContentLoaded` 才 `registerHandler`；父端若直接发第一条
   * `solvePublishTask`，消息会被静默丢弃 →host.call 卡到 30 分钟超时。
   */
  private async _waitBridgeReady(
    frameWin: Window,
    signal?: AbortSignal,
    timeoutMs = this._bridgeReadyTimeoutMs,
  ): Promise<boolean> {
    const host = this._ensureBridgeHost();
    if (!host) return false;
    const started = Date.now();
    for (;;) {
      if (this._disposed || signal?.aborted) return false;
      try {
        await host.call(frameWin, 'ping', null, {
          timeoutMs: this._bridgePingTimeoutMs,
          signal,
        });
        return true;
      } catch {
        // 子页面尚未注册 handler：继续轮询
      }
      if (this._disposed || signal?.aborted) return false;
      if (Date.now() - started >= timeoutMs) return false;
      await this._sleepFn(this._bridgePingPollMs);
    }
  }

  private async _solveV3ThroughBridge(
    frameWin: Window,
    signal?: AbortSignal,
    extra: {
      plan?: ScopePlan;
      urlCandidates?: readonly string[];
      openId?: string;
    } = {},
  ): Promise<SolveTaskResult> {
    const host = this._ensureBridgeHost();
    if (!host) return { outcome: 'error', reason: '无法建立 iframe 通信桥' };
    const plan = extra.plan ?? this._scopePlanFor(null);
    const urlCandidates =
      extra.urlCandidates ?? this._v3UrlCandidates(null, frameWin);
    this._activeFrameWindow = frameWin;
    try {
      // P0-3：先握手。子 iframe 的 FrameBridgeChild 在 DOMContentLoaded 才注册，
      // 直接下发第一条消息会被丢弃并卡到 30 分钟超时。
      const ready = await this._waitBridgeReady(frameWin, signal);
      if (!ready) {
        const reason = '内容 iframe 通信桥未就绪';
        this._logger.error(`无法与内容 iframe 通信：${reason}`);
        return { outcome: 'error', reason };
      }
      this._logger.info('通过 FrameBridge 向内容 iframe 下发作答任务');
      const result = await host.call<BridgeSolveResult>(
        frameWin,
        'solvePublishTask',
        {
          config: { ...this._config },
          autoSubmit: this._config.auto_submit,
          publishQuiz: false,
          scopeMode: plan.mode,
          scopeAnchor: plan.anchor,
          taskName: plan.taskName,
          urlCandidates,
          openId: extra.openId ?? liveOpenId(this._win),
          retryHint: this._session.state.activeTaskRetryHint,
        },
        { timeoutMs: BRIDGE_SOLVE_TIMEOUT_MS, signal },
      );
      return {
        outcome: result.outcome ?? 'error',
        score: result.score ?? null,
        reason: result.reason,
        question_types: result.question_types ?? [],
        analysis: result.analysis,
      };
    } finally {
      this._activeFrameWindow = null;
    }
  }

  /** 跨域单元测试 iframe：复用已注册的 `solvePublishQuiz` bridge handler。 */
  private async _solveQuizFrameThroughBridge(
    frameWin: Window,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const host = this._ensureBridgeHost();
    if (!host) return false;
    const plan = this._scopePlanFor(findPublishIframe(this._doc));
    try {
      const result = await host.call<BridgeSolveResult>(
        frameWin,
        'solvePublishQuiz',
        {
          config: { ...this._config },
          scopeMode: plan.mode,
          scopeAnchor: plan.anchor,
          taskName: plan.taskName,
          urlCandidates: this._v3UrlCandidates(null, frameWin),
          openId: liveOpenId(this._win),
          retryHint: this._session.state.activeTaskRetryHint,
        },
        { timeoutMs: BRIDGE_SOLVE_TIMEOUT_MS, signal },
      );
      return result?.ok === true || result?.outcome === 'done';
    } catch (error) {
      this._logger.warn(`跨域单元测试子页面调用失败：${errorMessage(error)}`);
      return false;
    }
  }

  /** 单元测试确认弹窗渲染在外壳 / 父文档时，在顶层点击「确 定」。 */
  private async _confirmQuizInShell(): Promise<boolean> {
    const docs: Document[] = [];
    if (this._doc) docs.push(this._doc);
    const frame = findPublishIframe(this._doc);
    if (frame) {
      try {
        if (frame.contentDocument) docs.push(frame.contentDocument);
      } catch {
        // 跨域时只能看外壳文档
      }
    }
    for (const doc of docs) {
      try {
        const button = findVisibleConfirmButton(doc);
        if (button && safeClick(button, this._win)) return true;
      } catch {
        // 忽略跨域文档访问失败
      }
    }
    return false;
  }

  private async _solveV3Document(
    doc: Document,
    win: Window | null,
    signal?: AbortSignal,
    extra: {
      frame?: Element | null;
      plan?: ScopePlan;
      urlCandidates?: readonly string[];
      openId?: string;
    } = {},
  ): Promise<SolveTaskResult> {
    const plan = extra.plan ?? this._scopePlanFor(extra.frame ?? null);
    const planError = this._assertAnchorPlan(
      plan,
      String(extra.frame?.getAttribute?.('src') ?? ''),
    );
    if (planError) {
      this._logger.error(`无法确认当前任务范围：${planError}`);
      return { outcome: 'error', reason: planError };
    }
    let scope: PublishTaskScope;
    try {
      scope = await resolveTaskScope(doc, win, plan, { sleepFn: this._sleepFn });
    } catch (error) {
      const message = errorMessage(error);
      this._logger.error(`无法确认当前任务范围：${message}`);
      return { outcome: 'error', reason: message };
    }
    const orchestrator = this._createOrchestrator(doc, win, signal);
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope,
      signal,
      autoSubmit: this._config.auto_submit,
      retryHint: this._session.state.activeTaskRetryHint,
      onCrossOriginQuizFrame: (frameWin) =>
        this._solveQuizFrameThroughBridge(frameWin, signal),
      confirmInParent: () => this._confirmQuizInShell(),
      urlCandidates:
        extra.urlCandidates && extra.urlCandidates.length
          ? extra.urlCandidates
          : this._v3UrlCandidates(extra.frame ?? null),
      openId: extra.openId ?? liveOpenId(this._win),
    });
    const score = result.outcome === 'done' ? readPageScore(doc) : null;
    return {
      outcome: result.outcome,
      score,
      reason: result.reason,
      question_types: [],
      analysis: result.outcome === 'done' ? readAnswerAnalysis(doc) : '',
    };
  }

  private _createOrchestrator(
    doc: Document | null,
    win: Window | null,
    signal?: AbortSignal,
  ): RunnerOrchestratorLike {
    return this._orchestratorFactory({
      config: { ...this._config },
      logger: this._logger,
      doc,
      win,
      signal,
      aiClient: this._aiClient,
      answerProvider: this._answerProvider,
      accuracy: this._accuracy,
      vocabStore: this._vocabStore,
      retryHint: this._session.state.activeTaskRetryHint,
    });
  }

  private _createAiClient(config: UserConfig): RunnerAiClient | null {
    if (this._aiClientFactory) return this._aiClientFactory(config, this._logger);
    if (!isAiConfigured(config)) return null;
    return new OpenAICompatibleClient({
      config,
      log: (message) => this._logger.log(message),
    }) as unknown as RunnerAiClient;
  }
  /**
   * #9.2：过期单元顶部大字 `0分`，实际 `提交平均分` / `客观题正确率` 仍是满分。
   * 只在读到的分数为 0 / 缺失且页面另有更高完成度证据时采用后者，真 0 分不受影响。
   */
  private _effectiveScore(score: number | null, doc: Document | null): number | null {
    const current = score !== null && Number.isFinite(Number(score)) ? Number(score) : null;
    if (current !== null && current > 0) return score;
    const evidence = readSubmittedAverageScore(doc);
    if (evidence === null) return score;
    return current === null || evidence > current ? evidence : score;
  }

  private _isScoreAbnormal(score: number | null, types: readonly string[]): boolean {
    if (score === null || score === undefined || !Number.isFinite(Number(score))) {
      return false;
    }
    const isRecordOrSubjective = types.some(
      (type) => type === 'RECORD' || type === 'ORAL_ALOUD' || type === 'MY_VOICE_TEXT',
    );
    const threshold = effectiveScoreThreshold(
      Number(this._config.score_threshold),
      this._accuracy.targetRange,
      {
        isRecordOrSubjective,
        recordScoreThreshold: Number(this._config.record_score_threshold),
      },
    );
    return Number(score) < threshold;
  }

  /** v3 结果不带题型时，用页面特征兜底判断是否录音 / 朗读任务。 */
  private _pageHasRecordQuestion(doc: Document | null): boolean {
    if (!doc) return false;
    try {
      return Boolean(
        doc.querySelector(
          '.p-oral-aloud, .oral-study-sentence, .vocabulary-wrapper, ' +
            '[data-ipublish-question-type="record"], [class*="i-record_record"], ' +
            '[class*="oral-personal-state"], [class*="oral-sentence-scoop"]',
        ),
      );
    } catch {
      return false;
    }
  }

  /** 录音 / 朗读题分数延迟出现：最多 15 次 × 2s（可通过 options 注入短值时仍为异步）。 */
  private async _pollRecordScore(signal?: AbortSignal): Promise<number | null> {
    for (let attempt = 0; attempt < this._scorePollAttempts; attempt += 1) {
      if (signal?.aborted || this._disposed) return null;
      if (this._scorePollIntervalMs > 0) {
        try {
          await this._sleepFn(this._scorePollIntervalMs);
        } catch {
          return null;
        }
      }
      const score = readPageScore(this._analysisDoc());
      if (score !== null) return score;
    }
    return null;
  }

  private _analysisDoc(): Document | null {
    if (this._pageKind === 'player_v3_shell') {
      const frame = findPublishIframe(this._doc);
      if (frame) {
        try {
          const frameDoc = frame.contentDocument;
          if (frameDoc) return frameDoc;
        } catch {
          // 跨域时只能退回外壳文档
        }
      }
    }
    return this._doc;
  }

  /** P2-8：配置变更后尝试推送给当前活跃 iframe（否则推给内容 iframe）。 */
  private _notifyIframeConfig(next: UserConfig): void {
    let host = this._bridgeHost;
    if (!host && this._pageKind === 'player_v3_shell') host = this._ensureBridgeHost();
    if (!host) return;
    let target: Window | null = this._activeFrameWindow;
    if (!target) {
      try {
        target = findPublishIframe(this._doc)?.contentWindow ?? null;
      } catch {
        target = null;
      }
    }
    if (!target) return;
    void host
      .call(target, 'configChanged', { config: { ...next } }, 1500)
      .catch(() => undefined);
  }

  private _ensureBridgeHost(): FrameBridgeHost | null {
    if (this._bridgeHost) return this._bridgeHost;
    if (this._bridgeHostOption) {
      this._bridgeHost = this._bridgeHostOption;
    } else if (this._win) {
      this._bridgeHost = new FrameBridgeHost({ win: this._win });
    } else {
      return null;
    }
    this._bridgeLogOff = this._bridgeHost.onNotification('logEvent', (payload) => {
      if (!isLogEntry(payload)) return;
      const level: LogLevel = payload.level;
      this._logger.log(`[子页面] ${payload.message}`, level);
    });
    return this._bridgeHost;
  }
}

// --------------------------------------------------------------------------- //
// iframe 子端工作器
// --------------------------------------------------------------------------- //

const workerHandles = new WeakMap<Window, IframeWorkerHandle>();

/** 子 iframe 的 RPC 动作（`solvePublishTask` / `stop` / `loadMicAudio` …）。 */
export function attachIframeWorker(
  win?: Window | null,
  doc?: Document | null,
  options: IframeWorkerOptions = {},
): IframeWorkerHandle {
  const pageWin = resolveWin(win);
  const pageDoc = resolveDoc(doc, pageWin);
  if (pageWin) {
    const existing = workerHandles.get(pageWin);
    if (existing) {
      // 重复挂载：把最新配置同步给已存在的 worker，避免沿用旧 config
      if (options.config) existing.updateConfig(options.config);
      return existing;
    }
  }

  const config = validateConfig(options.config ?? loadConfig());
  let workerConfig = config;
  const logger =
    options.logger ??
    new Logger({
      config,
      debugMode: config.debug_mode,
      secrets: [
        config.api_key,
        config.token_full,
        config.stt_api_key,
        config.tts_api_key,
        config.answer_api_secret,
      ],
    });
  logger.setConfig(config);

  const bridge = new FrameBridgeChild({
    win: pageWin,
    parent: options.parent ?? pageWin?.parent ?? null,
  });
  const orchestratorFactory = options.orchestratorFactory ?? defaultOrchestrator;
  const workerVocabStore = new VocabularyStore();
  workerVocabStore.loadFromStorage();
  let controller = new AbortController();
  let nestedHost: FrameBridgeHost | null = null;

  const unsubscribeLog = logger.subscribe((entry) => {
    bridge.notifyParent('logEvent', entry);
  });

  const pageKind = classifyPage(currentHref(pageWin), pageDoc);
  const workerSleep = options.sleepFn ?? ((ms: number) => sleep(ms));
  const handle: IframeWorkerHandle = {
    bridge,
    logger,
    pageKind,
    updateConfig(nextConfig: UserConfig): void {
      try {
        const incoming = validateConfig(nextConfig);
        workerConfig = incoming;
        logger.setConfig(incoming);
        handle.pageKind = classifyPage(currentHref(pageWin), pageDoc);
      } catch (error) {
        logger.warn(`子页面配置刷新失败：${errorMessage(error)}`);
      }
    },
    dispose(): void {
      try {
        controller.abort();
      } catch {
        // ignore
      }
      unsubscribeLog();
      bridge.dispose();
      nestedHost?.dispose();
      nestedHost = null;
      if (pageWin) workerHandles.delete(pageWin);
    },
  };

  const buildConfig = (payload: unknown): UserConfig => {
    const record = asRecord(payload);
    if (record && record.config !== undefined) {
      try {
        const incoming = validateConfig(record.config);
        workerConfig = incoming;
        logger.setConfig(incoming);
        return incoming;
      } catch (error) {
        throw new Error(`子页面收到的配置不合法：${errorMessage(error)}`);
      }
    }
    return workerConfig;
  };

  const resolveScope = async (payload: unknown): Promise<PublishTaskScope | null> => {
    if (!pageDoc) return null;
    const record = asRecord(payload);
    const provided = scopeFromPayload(record?.scope, pageDoc, pageWin);
    if (provided) return provided;
    const mode = String(record?.scopeMode ?? '').trim();
    const anchor = String(record?.scopeAnchor ?? '').trim();
    const taskName = String(record?.taskName ?? '').trim();
    if (mode === 'visible') {
      return resolveTaskScope(
        pageDoc,
        pageWin,
        { mode: 'visible', anchor: '', taskName },
        { sleepFn: workerSleep },
      );
    }
    if (anchor) {
      return resolveTaskScope(
        pageDoc,
        pageWin,
        { mode: 'anchor', anchor, taskName },
        { sleepFn: workerSleep },
      );
    }
    if (mode === 'anchor' && /\/course-v3:/.test(currentHref(pageWin))) {
      throw new Error('新版任务没有明确的正文锚点');
    }
    // 兼容旧版章节页：文档级范围（读取自身 hash 锚点）
    return captureTaskScope(pageDoc, pageWin);
  };

  const runSolve = async (
    payload: unknown,
    quiz: boolean,
  ): Promise<BridgeSolveResult> => {
    if (!pageDoc) throw new Error('子页面无法定位当前文档');
    const useConfig = buildConfig(payload);
    const record = asRecord(payload);
    const scope = quiz ? null : await resolveScope(payload);
    if (!quiz && !scope) throw new Error('无法捕获当前任务范围');
    const urlCandidates = (() => {
      const raw = record?.urlCandidates;
      if (!Array.isArray(raw)) return [] as string[];
      return uniqueUrls(raw.map((value) => (typeof value === 'string' ? value : '')));
    })();
    const openId = typeof record?.openId === 'string' ? record.openId.trim() : '';
    controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const ensureNestedHost = (): FrameBridgeHost | null => {
      if (nestedHost) return nestedHost;
      if (!pageWin) return null;
      nestedHost = new FrameBridgeHost({ win: pageWin });
      return nestedHost;
    };
    const onCrossOriginQuizFrame = async (frameWin: Window): Promise<boolean> => {
      const host = ensureNestedHost();
      if (!host) return false;
      try {
        const result = await host.call<BridgeSolveResult>(
          frameWin,
          'solvePublishQuiz',
          {
            config: { ...useConfig },
            scopeMode: 'visible',
            scopeAnchor: '',
            taskName: '',
            urlCandidates,
            openId,
            retryHint:
              typeof record?.retryHint === 'string' ? record.retryHint : '',
          },
          { timeoutMs: BRIDGE_SOLVE_TIMEOUT_MS, signal },
        );
        return result?.ok === true || result?.outcome === 'done';
      } catch (error) {
        logger.warn(`跨域单元测试子页面调用失败：${errorMessage(error)}`);
        return false;
      }
    };
    const confirmInParent = async (): Promise<boolean> => {
      const docs: Document[] = [];
      if (pageDoc) docs.push(pageDoc);
      try {
        const parentDoc = pageWin?.parent?.document;
        if (parentDoc) docs.push(parentDoc);
      } catch {
        // 跨域父文档不可读
      }
      for (const doc of docs) {
        try {
          const button = findVisibleConfirmButton(doc);
          if (button && safeClick(button, pageWin)) return true;
        } catch {
          // ignore
        }
      }
      return false;
    };
    try {
      const orchestrator = orchestratorFactory({
        config: useConfig,
        logger,
        doc: pageDoc,
        win: pageWin,
        signal,
        vocabStore: workerVocabStore,
        retryHint:
          typeof record?.retryHint === 'string' ? record.retryHint : '',
      });
      if (quiz) {
        const ok = await orchestrator.solvePublishQuizInDocument({
          doc: pageDoc,
          win: pageWin,
          scope: scope ?? undefined,
          quizDocument: pageDoc,
          publishQuiz: true,
          signal,
          onCrossOriginQuizFrame,
          confirmInParent,
          retryHint:
            typeof record?.retryHint === 'string' ? record.retryHint : '',
        });
        return {
          ok,
          outcome: ok ? 'done' : 'error',
          score: readPageScore(pageDoc),
          analysis: ok ? readAnswerAnalysis(pageDoc) : '',
        };
      }
      const autoSubmit =
        typeof record?.autoSubmit === 'boolean'
          ? record.autoSubmit
          : useConfig.auto_submit;
      const result = await orchestrator.solveV3InDocument({
        doc: pageDoc,
        win: pageWin,
        scope,
        signal,
        autoSubmit,
        publishQuiz: Boolean(record?.publishQuiz),
        retryHint: typeof record?.retryHint === 'string' ? record.retryHint : '',
        onCrossOriginQuizFrame,
        confirmInParent,
        urlCandidates: urlCandidates.length
          ? urlCandidates
          : uniqueUrls([currentHref(pageWin)]),
        openId,
      });
      return {
        outcome: result.outcome,
        reason: result.reason,
        score: result.outcome === 'done' ? readPageScore(pageDoc) : null,
        analysis: result.outcome === 'done' ? readAnswerAnalysis(pageDoc) : '',
      };
    } catch (error) {
      logger.error('子页面作答异常', error);
      throw error;
    }
  };

  bridge.registerHandler('ping', () => {
    handle.pageKind = classifyPage(currentHref(pageWin), pageDoc);
    return {
      pong: true,
      url: currentHref(pageWin),
      pageKind: handle.pageKind,
      ready: true,
    };
  });

  bridge.registerHandler('captureScope', () => {
    if (!pageDoc) throw new Error('无法定位当前文档');
    return scopePayload(captureTaskScope(pageDoc, pageWin));
  });

  // 顶层「导出页面结构快照」：跨域外壳页通过 RPC 取子页面的 v3 结构与 sanitizedHtml
  bridge.registerHandler('dumpPageStructure', () =>
    capturePageStructureSnapshot({
      doc: pageDoc,
      win: pageWin,
      pageKind: classifyPage(currentHref(pageWin), pageDoc),
      logs: logger.snapshot(),
      secrets: [
        workerConfig.api_key,
        workerConfig.token_full,
        workerConfig.stt_api_key,
        workerConfig.tts_api_key,
        workerConfig.answer_api_secret,
      ].filter(Boolean),
    }),
  );

  bridge.registerHandler('configChanged', (payload) => {
    const record = asRecord(payload);
    if (record?.config !== undefined) {
      handle.updateConfig(record.config as UserConfig);
    }
    return { ok: true };
  });

  bridge.registerHandler('solvePublishTask', (payload) => runSolve(payload, false));
  bridge.registerHandler('solvePublishQuiz', (payload) => runSolve(payload, true));

  bridge.registerHandler('stop', () => {
    try {
      controller.abort();
    } catch {
      // ignore
    }
    controller = new AbortController();
    logger.warn('收到顶层停止指令');
    return { ok: true };
  });

  bridge.registerHandler('loadMicAudio', async (payload) => {
    const record = asRecord(payload);
    const url = typeof record?.url === 'string' ? record.url.trim() : '';
    if (!url) throw new Error('loadMicAudio 缺少音频地址');
    const controllerHook = installVirtualMicHook(pageWin);
    if (!controllerHook) throw new Error('当前页面不支持虚拟麦克风');
    const data = await gmRequestArrayBuffer(url, {
      timeout: typeof record?.timeout === 'number' ? record.timeout : undefined,
    });
    const pad = typeof record?.pad === 'number' ? record.pad : undefined;
    const maxDur = typeof record?.maxDur === 'number' ? record.maxDur : undefined;
    return controllerHook.loadAudioBytes(data, pad, maxDur);
  });

  if (pageWin) workerHandles.set(pageWin, handle);
  return handle;
}

export { BRIDGE_CHANNEL };
