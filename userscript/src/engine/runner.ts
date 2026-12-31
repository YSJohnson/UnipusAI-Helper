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
  OfficialAnswerProvider,
  validateAnswerApiHost,
} from '../api/answerApi';
import {
  OpenAICompatibleClient,
  VocabularyStore,
  type ApiTestResult,
  type FetchModelsResult,
} from '../api/aiClient';
import { isAiConfigured, loadConfig, saveConfig, validateConfig } from '../core/config';
import { gmRequestArrayBuffer } from '../core/gm';
import { openIdFromToken, readLiveToken } from '../api/token';
import { extractConfigSecrets, Logger } from '../core/logger';
import { sleep } from '../core/py';
import { installVirtualMicHook, setBackgroundGuardEventAllowance, studyPageStatus } from '../browser/bootstrap';
import type { StudyPageStatus, StudyPageStatusOptions } from '../browser/bootstrap';
import {
  scanTasks,
  type ScanTasksOptions,
} from '../browser/courseCatalog';
import {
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
  openCatalogTask,
  PublishTaskScope,
  type OpenTaskResult,
} from '../browser/navigator';
import {
  classifyPage,
  findPublishIframe,
  findUnitTestIframe,
  hasDirectoryContainers,
  DIRECTORY_ROUTE_RE,
  directoryResourceId,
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
import { PublishQuestionParser } from '../solvers/v3Parser';
import type {
  CatalogTask,
  LogEntry,
  LogLevel,
  TaskOutcome,
  UserConfig,
  WorkbenchOperation,
} from '../types/models';
import {
  SessionStore,
  buildStudyPlan,
  partitionStudyTasks,
  studyCurrentSegment,
  studyHasPendingSubmit,
  studyRemainingSegmentMs,
  STUDY_CURRENT_TASK_ID,
  type SelectTasksMode,
  type StudyPlan,
} from './sessionStore';

export type RunnerStatus =
  | '就绪'
  | '正在扫描'
  | '正在处理'
  | '正在停止'
  | '已停止'
  | '需要检查'
  | '等待登录';

export interface AppSnapshot {
  /** 学习时长计划（含尚未落盘的实时进度）。 */
  study?: StudyPlan | null;
  studyRunning?: boolean;
  /** 「学习时长 + 提交」：当前段已挂满，正在作答并提交。 */
  studySubmitting?: boolean;
  /** 是否有可以继续的未完成学习时长进度。 */
  studyCanResume?: boolean;
  version: string;
  pageKind: PageKind;
  status: RunnerStatus;
  busy: boolean;
  operation: WorkbenchOperation;
  error: string;
  tasks: CatalogTask[];
  selectedIds: string[];
  excludeUngraded: boolean;
  excludeOutOfDate: boolean;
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
    onUnitTestFrame?: (frame: HTMLIFrameElement, doc: Document) => Promise<SolveV2Result | null>;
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
  /** `GET /models` 拉取模型清单（旧版 / 测试假实现可能未提供）。 */
  fetchModels?(overrides?: { base_url?: string; api_key?: string; timeout?: number }): Promise<FetchModelsResult>;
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
  /** 学习时长模式的轮询间隔（真实浏览器默认 1000ms）。 */
  studyTickMs?: number;
  /** 学习时长模式的落盘节流间隔（真实浏览器默认 5000ms）。 */
  studyFlushMs?: number;
  /** 单次 tick 允许计入的最长时间，超出视为休眠 / 冻结（默认 10000ms）。 */
  studyMaxDeltaMs?: number;
  /** 页面长时间 `waiting` 后自动跳过当前段的超时（默认 30000ms）。 */
  studyWaitTimeoutMs?: number;
  /** 保活最小间隔（默认 25000ms）。 */
  studyKeepAliveMinMs?: number;
  /** 保活最大间隔（默认 45000ms）。 */
  studyKeepAliveMaxMs?: number;
  /** 学习时长随机源（测试可注入固定序列）。 */
  studyRng?: () => number;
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
const DEFAULT_STUDY_TICK_MS = 1000;
const DEFAULT_STUDY_FLUSH_MS = 5000;
const DEFAULT_STUDY_MAX_DELTA_MS = 10_000;
const DEFAULT_STUDY_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_STUDY_KEEPALIVE_MIN_MS = 25_000;
const DEFAULT_STUDY_KEEPALIVE_MAX_MS = 45_000;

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
    return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '1.0.0-rc.2';
  } catch {
    return '1.0.0-rc.2';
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
  const clickable = (matcher: RegExp) => (element: Element): boolean => {
    if (!matcher.test(confirmButtonText(element))) return false;
    if (!isReallyVisible(element, win)) return false;
    if ((element as HTMLButtonElement).disabled) return false;
    return true;
  };
  const inDialog = clickable(/^(?:确定|确认|确认提交|确定提交|确认交卷)$/);
  const outsideDialog = clickable(/^确定$/);
  try {
    for (const scope of doc.querySelectorAll(CONFIRM_DIALOG_SCOPES)) {
      if (!isReallyVisible(scope, win)) continue;
      const button = [...scope.querySelectorAll(CONFIRM_BUTTON_SELECTOR)].find(inDialog);
      if (button) return button;
    }
    return [...doc.querySelectorAll(CONFIRM_BUTTON_SELECTOR)].find(outsideDialog) ?? null;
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
  private readonly _nowFn: () => number;
  private readonly _studyTickMs: number;
  private readonly _studyFlushMs: number;
  private readonly _studyMaxDeltaMs: number;
  private readonly _studyWaitTimeoutMs: number;
  private readonly _studyKeepAliveMinMs: number;
  private readonly _studyKeepAliveMaxMs: number;
  private readonly _studyRng: () => number;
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
  private _foreignDirectory = false;
  /** `notify()` 重入保护：日志写入会递归触发 notify。 */
  private _notifying = false;

  private _abort: AbortController | null = null;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _relayTimer: ReturnType<typeof setInterval> | null = null;
  private _relayBusy = false;
  private _retryNavigationPending = false;

  /** 尚未落盘的学习时长（按 tick 在内存累加，避免每 tick 写 GM 存储）。 */
  private _pendingStudyTaskId = '';
  private _pendingStudyMs = 0;
  private _lastStudyFlushAt = 0;
  /** 用户点了「跳过本题」：不污染 `_stopRequested`，交给计时循环自行善后。 */
  private _studySkipRequested = false;
  /** 计时循环是否正在运行（决定跳过请求是循环内处理还是直接续跑）。 */
  private _studyLoopActive = false;
  /** 「学习时长 + 提交」：当前是否处于作答提交阶段（不计时、不可跳过 / 暂停）。 */
  private _studySubmitting = false;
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
  private _bridgeConfirmOff: (() => void) | null = null;
  private _activeFrameWindow: Window | null = null;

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
    this._nowFn = options.now ?? (() => Date.now());
    this._studyTickMs = Math.max(1, Math.trunc(options.studyTickMs ?? DEFAULT_STUDY_TICK_MS));
    this._studyFlushMs = Math.max(0, Math.trunc(options.studyFlushMs ?? DEFAULT_STUDY_FLUSH_MS));
    this._studyMaxDeltaMs = Math.max(
      1,
      Math.trunc(options.studyMaxDeltaMs ?? DEFAULT_STUDY_MAX_DELTA_MS),
    );
    this._studyWaitTimeoutMs = Math.max(
      0,
      Math.trunc(options.studyWaitTimeoutMs ?? DEFAULT_STUDY_WAIT_TIMEOUT_MS),
    );
    this._studyKeepAliveMinMs = Math.max(
      0,
      Math.trunc(options.studyKeepAliveMinMs ?? DEFAULT_STUDY_KEEPALIVE_MIN_MS),
    );
    this._studyKeepAliveMaxMs = Math.max(
      this._studyKeepAliveMinMs,
      Math.trunc(options.studyKeepAliveMaxMs ?? DEFAULT_STUDY_KEEPALIVE_MAX_MS),
    );
    this._studyRng = options.studyRng ?? Math.random;
    this.version = options.version ?? defaultVersion();
    this._config = validateConfig(options.config ?? loadConfig());

    const sessionNow = options.now;
    this.tabId = resolveTabId(this._win, options.tabId);
    this._session =
      options.session ??
      new SessionStore({ now: sessionNow, autoLoad: true });
    if (!options.session) this._session.load();
    // 任务页的「排除不计分 / 排除超出学习日期」是会话态；回写到 config，保证设置页展示一致
    this._config.exclude_ungraded = this._session.state.excludeUngraded;
    this._config.exclude_out_of_date = this._session.state.excludeOutOfDate;

    this._logger =
      options.logger ??
      new Logger({
        config: this._config,
        debugMode: this._config.debug_mode,
        persist: options.persistLogs !== false,
        persistScope: this.tabId,
        now: sessionNow,
      });
    this._logger.setConfig(this._config);
    this._unsubscribeLogger = this._logger.subscribe(() => this.notify());

    this._answerCache =
      options.answerCache ?? new AnswerCache({ enabled: this._config.answer_api_cache });
    this._answerProvider = new OfficialAnswerProvider(this._config, {
      cache: this._answerCache,
      log: (message, level) => this._logger.log(message, level),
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

    this._pageKind = classifyPage(currentHref(this._win), this._doc);
    // v3 外壳及 v2 单元测试弹窗页尽早建立 message 监听，避免 iframe 启动日志或桥接丢失
    if (this._pageKind === 'player_v3_shell' || this._pageKind === 'player_v2') {
      this._ensureBridgeHost();
    }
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
    const frame =
      this._pageKind === 'player_v3_shell'
        ? findPublishIframe(this._doc)
        : this._pageKind === 'player_v2'
          ? findUnitTestIframe(this._doc)
          : null;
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
          if (child.v2 && (!snapshot.v2 || snapshot.v2.questions.length === 0)) {
            snapshot.v2 = child.v2;
          }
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
    return extractConfigSecrets(this._config);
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
      const href = currentHref(this._win);
      const next = classifyPage(href, this._doc);
      let changed = next !== this._pageKind;
      this._pageKind = next;
      const resource = next === 'ucloud_directory' ? directoryResourceId(href) : '';
      const wasForeign = this._foreignDirectory;
      this._foreignDirectory = false;
      if (this._differentDirectory(resource)) {
        // 同类目录之间的 SPA 跳转不会触发 onPageReady，先核对其他标签页的最新写入。
        this._session.load();
        if (this._differentDirectory(resource)) {
          this._foreignDirectory = this._ownedByOtherTab();
          if (!this._foreignDirectory) {
            const previousUrl = this._session.state.directoryUrl;
            if (this._operation === 'run') this.stop();
            this._session.clearDirectory(previousUrl);
            this._error = '';
            if (this._status !== '等待登录') this._status = '就绪';
          }
        }
        changed = changed || !wasForeign;
      }
      changed = changed || wasForeign !== this._foreignDirectory;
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

  private _differentDirectory(resource: string): boolean {
    if (!resource) return false;
    const saved = directoryResourceId(this._session.state.directoryUrl);
    return Boolean(saved && saved !== resource);
  }

  /**
   * 「等待登录」涓点恢复：检测到实时登录态或用户主动操作时回到「就绪」。
   */
  private _recoverFromWaitingLogin(userInitiated: boolean): boolean {
    if (this._status !== '等待登录' || this._pageKind === 'sso') return false;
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
    const state = this._foreignDirectory ? this._session.emptyDirectory() : this._session.state;
    const activeTask = state.tasks.find(
      (task) => String(task.id) === state.activeTaskId,
    );
    const study = this._studySnapshotPlan(state.study);
    const studyRunning = Boolean(state.running && state.study);
    return {
      version: this.version,
      study,
      studyRunning,
      studySubmitting: studyRunning && this._studySubmitting,
      studyCanResume: Boolean(
        !studyRunning &&
          study &&
          (studyHasPendingSubmit(study) ||
            (study.elapsedMs > 0 &&
              study.elapsedMs < study.totalMs &&
              study.currentIndex < study.segments.length)),
      ),
      pageKind: this._pageKind,
      status: this._status,
      busy: this._operation !== null,
      operation: this._operation,
      error: this._error,
      tasks: state.tasks.map((task) => ({ ...task, _element: null })),
      selectedIds: [...state.selectedIds],
      excludeUngraded: state.excludeUngraded,
      excludeOutOfDate: state.excludeOutOfDate,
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
  // 学习时长时间累积
  // ----------------------------------------------------------------------- //

  /** 快照用的学习时长计划：把内存里尚未落盘的时长叠加到当前分段上。 */
  private _studySnapshotPlan(plan: StudyPlan | null | undefined): StudyPlan | null {
    if (!plan) return null;
    const clone: StudyPlan = {
      ...plan,
      ids: [...plan.ids],
      segments: plan.segments.map((segment) => ({ ...segment })),
    };
    const pending = Math.max(0, Math.trunc(this._pendingStudyMs));
    if (pending <= 0) return clone;
    const segment = clone.segments[clone.currentIndex];
    if (!segment) return clone;
    const credit = Math.min(
      pending,
      Math.max(0, segment.targetMs - segment.elapsedMs),
      Math.max(0, clone.totalMs - clone.elapsedMs),
    );
    segment.elapsedMs += credit;
    clone.elapsedMs = Math.min(clone.totalMs, clone.elapsedMs + credit);
    return clone;
  }

  /** 把一段 tick 时长累加到内存（不写 GM 存储）。 */
  private _accumulateStudyTime(id: string, deltaMs: number): void {
    const delta = Math.max(0, Math.round(Number(deltaMs) || 0));
    if (delta <= 0) return;
    if (this._pendingStudyTaskId && this._pendingStudyTaskId !== id) {
      this._flushPendingStudyTime();
    }
    if (this._pendingStudyMs === 0) this._lastStudyFlushAt = this._nowFn();
    this._pendingStudyTaskId = id;
    this._pendingStudyMs += delta;
  }

  /** 把内存里的学习时长落盘，并返回本次落盘是否结束了当前段 / 整个计划。 */
  private _flushPendingStudyTime(): { segmentDone: boolean; planDone: boolean } {
    const pending = this._pendingStudyMs;
    const taskId = this._pendingStudyTaskId;
    this._pendingStudyMs = 0;
    this._pendingStudyTaskId = '';
    this._lastStudyFlushAt = this._nowFn();
    if (pending <= 0 || !taskId) return { segmentDone: false, planDone: false };
    return this._session.recordStudyTime(taskId, this.tabId, pending);
  }

  /** 本次保活的随机间隔（`[min, max)`）。 */
  private _nextStudyKeepAliveDelay(): number {
    const span = Math.max(0, this._studyKeepAliveMaxMs - this._studyKeepAliveMinMs);
    return this._studyKeepAliveMinMs + Math.round(this._studyRng() * span);
  }

  private _taskTitle(id: string): string {
    if (id === STUDY_CURRENT_TASK_ID) {
      return String(this._session.state.study?.currentTitle || '当前页面');
    }
    const task = this._session.state.tasks.find((item) => String(item.id) === id);
    return String(task?.l1_title || task?.display || id);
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
    if (this._foreignDirectory) return;
    const label = PAGE_LABELS[this._pageKind] ?? '页面';
    this._logger.info(`页面就绪：${label}`);

    if (this._pageKind === 'sso') {
      // 登录页：学习时长必须暂停计时（但保留 running / activeTaskId，登录后可续）
      if (this._session.running && this._session.state.study) {
        this._session.setStudyPaused(true);
        this._logger.warn('检测到登录页，学习时长已自动暂停，重新登录后可继续');
      }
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
        // 暂停中的学习时长计划绝不自动打开下一题：否则会在用户明确暂停后继续
        // 跳转页面。只把本页接成「处理中」占位，等用户点「继续计时」。
        if (this._session.state.study?.paused) {
          if (!this._ownedByOtherTab()) {
            this._claimOwnership();
            this._ensureRunOperation();
            this._status = '正在处理';
            this._logger.warn('学习时长当前处于暂停状态，点击「继续计时」恢复');
            this.notify();
          }
          return;
        }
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
      const studyPlan = this._session.state.study;
      if (this._session.running && studyPlan?.kind === 'current') {
        // 当前页计时在刷新 / 路由重载后恢复：重新抢回执行权并接着计时。
        // 暂停态同样进循环：`_studyCurrentTask` 的 `plan.paused` 分支只等待、
        // 不计时也不探测 DOM，用户点「继续计时」后无缝接上。
        if (!this._claimOwnership()) {
          this._logger.info('学习时长执行权在其他标签页，本页仅同步状态');
          this.notify();
          return;
        }
        this._ensureRunOperation();
        this._status = '正在处理';
        this.notify();
        setBackgroundGuardEventAllowance(this._win, false);
        await this._studyCurrentTask(STUDY_CURRENT_TASK_ID);
        return;
      }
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
          '批量会话正在运行，但当前任务标记为空' +
            (pending
              ? `；返回课程目录恢复并继续：${pending.l1_title || pending.display}`
              : '；且没有待处理任务，请返回目录重新扫描或检查已选任务'),
        );
        if (pending && directoryUrl) {
          this._logger.info('返回课程目录恢复批量任务');
          this._logger.debug(`返回课程目录地址：${directoryUrl}`);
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
          this._logger.info('即将返回课程目录并重新扫描');
          this._logger.debug(`返回课程目录地址：${url}`);
          this._navigate(url);
          this._status = '就绪';
          return { ok: true };
        }
      }

      // 其余页面（目录 / 播放器无 resource / DOM 已渲染目录容器）一律直接尝试扫描：
      // Python 不看 URL，只找 DOM；扫不到再回落老版章节页。
      const scanUrl = currentHref(this._win);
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
      const scanned = directoryResourceId(scanUrl);
      if (scanned && scanned !== directoryResourceId(currentHref(this._win))) {
        return { ok: false, error: '教材已切换，请重新扫描' };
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
        this._logger.warn(`当前页面已跳过（${this._skipReasonText(result.reason, result.outcome)}）`);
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
    if (this._pageKind === 'sso') {
      this.setStatus('等待登录');
      return { ok: false, error: '请先完成登录，登录后会继续当前任务' };
    }
    this._recoverFromWaitingLogin(true);
    if (this._operation || (this._session.running && this._session.state.study)) return { ok: false, error: '当前操作进行中' };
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

    const tasksById = new Map(this._session.tasks.map((task) => [String(task.id), task]));
    if (this._session.state.excludeOutOfDate) {
      const outOfDateIds = this._session.selectedIds.filter(
        (id) => tasksById.get(String(id))?.is_out_of_study_date === true,
      );
      if (outOfDateIds.length > 0) {
        this._session.setSelection(outOfDateIds, false);
        this._logger.info(`已跳过 ${outOfDateIds.length} 项超出学习日期的任务`);
      }
      if (!this._session.selectedIds.length) {
        this._session.releaseOwnership(this.tabId);
        const message = '已选任务均已超出学习日期';
        this._logger.warn(message);
        this.notify();
        return { ok: false, error: message };
      }
    }
    const doneIds: string[] = [];
    const uncompletedIds: string[] = [];
    for (const id of this._session.selectedIds) {
      const task = tasksById.get(String(id));
      if (task && task.status === 'done') {
        doneIds.push(String(id));
      } else {
        uncompletedIds.push(String(id));
      }
    }
    if (doneIds.length > 0 && uncompletedIds.length > 0) {
      this._session.setSelection(doneIds, false);
      this._logger.info(`已自动跳过 ${doneIds.length} 项已完成任务，从第 1 项未完成任务开始`);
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
      this._logger.info('返回课程目录继续执行');
      this._logger.debug(`返回课程目录地址：${directoryUrl}`);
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
    // 停止 / 跳转 / 关闭前先把内存里的学习时长落盘，否则本轮进度白跑
    this._flushPendingStudyTime();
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

  // ----------------------------------------------------------------------- //
  // 学习时长
  // ----------------------------------------------------------------------- //

  /**
   * 启动「学习时长」计划。
   *
   * - `currentPageOnly`：只挂当前播放器页面，不返回目录；
   * - 否则按目录已选题目切段，先回目录逐题打开，段内只计时不作答；
   * - `submit`：每段挂满后不直接换题，而是在当前页面作答并提交，提交完成后再
   *   推进到下一段（「学习时长 + 提交」模式）。
   */
  async startStudy(
    minutes: number,
    ids?: string[],
    options?: { muteMedia?: boolean; currentPageOnly?: boolean; submit?: boolean },
  ): Promise<RunnerActionResult> {
    if (this._disposed) return { ok: false, error: '工作台已关闭' };
    this.refreshPageKind();
    if (this._pageKind === 'sso') {
      this.setStatus('等待登录');
      return { ok: false, error: '请先完成登录，登录后可开始学习时长' };
    }
    this._recoverFromWaitingLogin(true);
    const state = this._session.load();
    if (this._operation || state.running) return { ok: false, error: '当前操作进行中' };
    const totalMs = Math.round(Number(minutes) * 60_000);
    if (!Number.isSafeInteger(totalMs) || totalMs < 1000) {
      const message = '请填写有效的学习时长（至少 1 分钟）';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    this._error = '';
    this._stopRequested = false;
    this._studySkipRequested = false;
    this._pendingStudyMs = 0;
    this._pendingStudyTaskId = '';
    this._studySubmitting = false;
    const muteMedia = options?.muteMedia !== false;
    const submitAfterSegment = options?.submit === true;

    if (options?.currentPageOnly) {
      if (!PLAYER_KINDS.has(this._pageKind)) {
        const message = '当前页面不支持「仅挂当前页」，请先进入题目播放器页面';
        this._logger.warn(message);
        return { ok: false, error: message };
      }
      const plan = buildStudyPlan({
        kind: 'current',
        ids: [STUDY_CURRENT_TASK_ID],
        totalMs,
        muteMedia,
        submitAfterSegment,
        currentTitle:
          String(this._doc?.title ?? '').trim() ||
          PAGE_LABELS[this._pageKind] ||
          '当前页面',
      });
      if (!this._claimOwnership()) {
        const message = '另一个标签页正在执行，请稍后重试';
        this._logger.warn(message);
        return { ok: false, error: message };
      }
      this._session.startCurrentStudy(plan);
      this._ensureRunOperation();
      this._status = '正在处理';
      this._logger.info(
        `开始学习时长（仅挂当前页）：共 ${Math.round(plan.totalMs / 60_000)} 分钟` +
          (submitAfterSegment ? '（挂满后自动作答提交）' : ''),
      );
      this.notify();
      setBackgroundGuardEventAllowance(this._win, false);
      await this._studyCurrentTask(STUDY_CURRENT_TASK_ID);
      return { ok: true };
    }

    const rawIds = ids?.length ? ids : state.selectedIds;
    const chosen = new Set(rawIds.map((value) => String(value)));
    let selectedTasks = state.tasks.filter((task) => chosen.has(String(task.id)));
    if (!selectedTasks.length) {
      const message = '请先选择至少一项任务';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    let effectiveRawIds = rawIds;
    if (state.excludeOutOfDate) {
      const skippedOutOfDate = selectedTasks.filter(
        (task) => task.is_out_of_study_date === true,
      );
      if (skippedOutOfDate.length > 0) {
        const dropped = new Set(skippedOutOfDate.map((task) => String(task.id)));
        effectiveRawIds = rawIds.filter((id) => !dropped.has(String(id)));
        selectedTasks = selectedTasks.filter((task) => !dropped.has(String(task.id)));
        this._logger.info(`学习时长已跳过 ${skippedOutOfDate.length} 项超出学习日期的任务`);
      }
      if (!selectedTasks.length) {
        const message = '已选任务均已超出学习日期';
        this._logger.warn(message);
        return { ok: false, error: message };
      }
    }
    const partition = partitionStudyTasks(state.tasks, effectiveRawIds);
    const queue = partition.effectiveIds;
    const directoryUrl = this._directoryUrl();
    if (!directoryUrl) {
      const message = '无法定位课程目录地址，请先扫描任务或从目录页开始';
      this._logger.error(message);
      this._status = '需要检查';
      this._error = message;
      this.notify();
      return { ok: false, error: message };
    }
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: queue,
      totalMs,
      muteMedia,
      submitAfterSegment,
      rng: this._studyRng,
    });
    if (!this._claimOwnership()) {
      const message = '另一个标签页正在执行，请稍后重试';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    this._session.startBatch(directoryUrl, plan);
    this._ensureRunOperation();
    this._status = '正在处理';
    if (partition.skippedElectiveCount > 0) {
      this._logger.info(
        `已自动跳过 ${partition.skippedElectiveCount} 项非必修任务（平台仅对必修任务计入学习时长）`,
      );
    } else if (partition.allElective) {
      this._logger.warn(
        `提醒：所选 ${queue.length} 项任务均为非必修，平台可能不计入学习时长`,
      );
    }
    const uniqueCount = new Set(plan.segments.map((segment) => segment.taskId)).size;
    const rounds = uniqueCount ? Math.max(1, Math.round(plan.segments.length / uniqueCount)) : 1;
    const hint =
      plan.segments.length > queue.length
        ? `（时长较长，分 ${rounds} 轮轮播）`
        : uniqueCount < queue.length
          ? `（题目较多，已均匀抽取 ${uniqueCount} 题）`
          : '';
    this._logger.info(
      `开始学习时长计划：共 ${Math.round(plan.totalMs / 60_000)} 分钟，` +
        `${plan.segments.length} 段${hint}` +
        (submitAfterSegment ? '，挂满后自动作答提交' : ''),
    );
    this.notify();
    if (this._pageKind === 'ucloud_directory') {
      await this._resumeFromDirectory();
    } else {
      this._logger.info('返回课程目录开始学习时长');
      this._logger.debug(`返回课程目录地址：${directoryUrl}`);
      this._navigate(directoryUrl);
    }
    return { ok: true };
  }

  /** 继续上次未完成的学习时长进度。 */
  async resumeStudy(): Promise<RunnerActionResult> {
    if (this._disposed) return { ok: false, error: '工作台已关闭' };
    const state = this._session.load();
    if (this._operation || state.running) return { ok: false, error: '当前操作进行中' };
    const plan = state.study;
    // 「学习时长 + 提交」：最后一段挂满但尚未提交完成时也允许继续（原地续提交）
    if (
      !plan ||
      (!studyHasPendingSubmit(plan) &&
        (plan.elapsedMs >= plan.totalMs || plan.currentIndex >= plan.segments.length))
    ) {
      return { ok: false, error: '没有可以继续的学习时长进度' };
    }
    this.refreshPageKind();
    if (this._pageKind === 'sso') {
      this.setStatus('等待登录');
      return { ok: false, error: '请先完成登录，登录后可继续学习时长' };
    }
    this._error = '';
    this._stopRequested = false;
    this._studySkipRequested = false;
    this._pendingStudyMs = 0;
    this._pendingStudyTaskId = '';
    this._studySubmitting = false;

    if (plan.kind === 'current') {
      if (!PLAYER_KINDS.has(this._pageKind)) {
        const message = '请先进入题目播放器页面再继续当前页计时';
        this._logger.warn(message);
        return { ok: false, error: message };
      }
      if (!this._claimOwnership()) {
        const message = '另一个标签页正在执行，请稍后重试';
        this._logger.warn(message);
        return { ok: false, error: message };
      }
      this._session.resumeStudyPlan();
      this._ensureRunOperation();
      this._status = '正在处理';
      this._logger.info('继续上次学习时长（仅挂当前页）');
      this.notify();
      setBackgroundGuardEventAllowance(this._win, false);
      await this._studyCurrentTask(STUDY_CURRENT_TASK_ID);
      return { ok: true };
    }

    const directoryUrl = state.directoryUrl || this._directoryUrl();
    if (!directoryUrl) {
      const message = '无法定位课程目录地址，请先扫描任务或从目录页开始';
      this._logger.error(message);
      return { ok: false, error: message };
    }
    if (!this._claimOwnership()) {
      const message = '另一个标签页正在执行，请稍后重试';
      this._logger.warn(message);
      return { ok: false, error: message };
    }
    this._session.resumeStudyPlan(directoryUrl);
    this._ensureRunOperation();
    this._status = '正在处理';
    this._logger.info(`继续上次学习时长：剩余 ${plan.segments.length - plan.currentIndex} 段`);
    this.notify();
    if (this._pageKind === 'ucloud_directory') {
      await this._resumeFromDirectory();
    } else {
      this._navigate(directoryUrl);
    }
    return { ok: true };
  }

  pauseStudy(paused: boolean): void {
    if (this._disposed) return;
    // 「学习时长 + 提交」：提交阶段不累计时长也不探测页面，暂停按钮不生效
    if (paused && this._studySubmitting) return;
    this._flushPendingStudyTime();
    this._session.setStudyPaused(paused);
    if (paused) this._logger.warn('学习时长已暂停');
    else this._logger.info('学习时长已继续');
    // 暂停时计时循环仍在原地等待（既不累计时间也不探测页面），所以「继续」
    // 只在本页已经没有循环在手时才需要重新接棒。
    if (
      !paused &&
      this._session.running &&
      this._session.state.study &&
      !this._studyLoopActive
    ) {
      this.refreshPageKind();
      const plan = this._session.state.study;
      if (plan.kind === 'current' && PLAYER_KINDS.has(this._pageKind)) {
        if (this._claimOwnership()) {
          this._ensureRunOperation();
          this._status = '正在处理';
          setBackgroundGuardEventAllowance(this._win, false);
          void this._studyCurrentTask(STUDY_CURRENT_TASK_ID);
        }
      } else if (plan.kind === 'batch' && this._pageKind === 'ucloud_directory') {
        void this._resumeFromDirectory();
      } else if (
        plan.kind === 'batch' &&
        PLAYER_KINDS.has(this._pageKind) &&
        this._session.state.activeTaskId
      ) {
        void this._runActiveBatchTask();
      }
    }
    this.notify();
  }

  /** 跳过当前分段，并把未用完的时长重新分摊给后续题目。 */
  skipStudyTask(): RunnerActionResult {
    if (this._disposed) return { ok: false, error: '工作台已关闭' };
    this._session.load();
    if (!this._session.running || !this._session.state.study) {
      return { ok: false, error: '学习时长计划未在运行' };
    }
    // 「学习时长 + 提交」：当前段已挂满进入提交阶段时不允许跳过（避免提交结果记错段）
    if (this._studySubmitting || studyHasPendingSubmit(this._session.state.study)) {
      return { ok: false, error: '当前题目已挂满，正在作答提交，无法跳过' };
    }
    const current = studyCurrentSegment(this._session.state.study);
    this._flushPendingStudyTime();
    const result = this._session.skipCurrentStudySegment();
    this._logger.warn(
      `已跳过当前题目，剩余 ${result.remainingSegments} 段，` +
        `重新分摊 ${Math.round(result.redistributedMs / 1000)} 秒`,
    );
    if (current) this._logger.log(`跳过：${this._taskTitle(current.taskId)}`, 'info');
    if (this._studyLoopActive) {
      // 计时循环下一轮会集中善后（flush → 续跑 / 收尾）
      this._studySkipRequested = true;
    } else if (!result.hasNext) {
      this._finishBatch('学习时长计划完成');
      return { ok: true };
    } else if (this._pageKind === 'ucloud_directory') {
      // 目录页上没有计时循环在手，直接接棒打开下一题
      void this._resumeFromDirectory();
    }
    this.notify();
    return { ok: true };
  }

  /** 清空已停止的学习时长计划。 */
  clearStudyPlan(): void {
    if (this._disposed || this._session.running) return;
    this._session.clearStudyPlan();
    this.notify();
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
        if (this._session.state.study && !signal?.aborted) {
          if (result === 'not_ready') {
            // 目录还没渲染完：暂停计划但保留进度，等用户加载后点「继续」
            this._session.setStudyPaused(true);
            const message = '课程目录未加载完成，已保留学习时长进度，请等待加载后点击继续';
            this._error = message;
            this._status = '需要检查';
            this._logger.error(message);
            this._stopHeartbeat();
            this._stopRelay();
            this._session.stop();
            this._operation = null;
            this._abort = null;
            this._stopRequested = false;
            setBackgroundGuardEventAllowance(this._win, true);
            this.notify();
            return;
          }
          // `locked` / `not_opened` / `skipped`：跳过该题并把时长分摊给后续题目
          const skipRes = this._session.skipCurrentStudySegment(taskId);
          this._logger.warn(
            '学习时长模式无法打开任务，已跳过并将剩余时长分摊给后续题目：' +
              (task.l1_title || task.display),
          );
          if (skipRes.hasNext) continue;
          this._finishBatch('学习时长计划中断：剩余题目均无法打开', 'error');
          return;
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
        if (result === 'locked') {
          this._session.markTaskFailed(taskId);
          this._logger.warn(`任务仍未解锁，请先完成前置学习任务，已保留勾选：${task.l1_title || task.display}`);
          continue;
        }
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
    if (state.study) {
      const segment = studyCurrentSegment(state.study);
      if (!segment) return null;
      return state.tasks.find((task) => String(task.id) === segment.taskId) ?? null;
    }
    const selected = new Set(state.selectedIds);
    const failed = new Set(state.failedIds);
    const candidates = state.tasks.filter((task) => {
      const id = String(task.id);
      return selected.has(id) && !failed.has(id);
    });
    if (!candidates.length) return null;
    return candidates.find((task) => task.status !== 'done') ?? candidates[0];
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
        // 学习时长计划的任务可能不在选中的列表里（`__current__` / 轮播段），
        // 只要它是当前分段的任务就仍算有效，避免接力看门狗与计时会话撞车。
        const studyExpected = state.study
          ? studyCurrentSegment(state.study)?.taskId === state.activeTaskId
          : false;
        const stillSelected =
          (Boolean(activeTask) && state.selectedIds.includes(state.activeTaskId)) ||
          studyExpected;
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
    const task = this._activeTask();
    if (!task) {
      this._logger.warn('批量会话中的当前任务已不存在，已清理运行态');
      this._session.setActiveTask('');
      this._session.stop();
      this.notify();
      return;
    }
    if (!this._session.state.study && !this._session.selectedIds.includes(String(task.id))) {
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
    if (this._session.state.study) {
      // 学习时长不计时作答：不能屏蔽后台事件以外的任何东西，但要先开后台守卫
      setBackgroundGuardEventAllowance(this._win, false);
      await this._studyCurrentTask(String(task.id));
      return;
    }
    // P1-3：任务执行期间屏蔽后台可见性事件；stop/批次结束/dispose 时恢复。
    setBackgroundGuardEventAllowance(this._win, false);

    const signal = this._abort?.signal;
    try {
      if (this._playerReadyDelayMs > 0) {
        this._logger.debug(`${this._playerReadyDelayMs} ms 后开始处理播放器任务…`);
        await this._sleepFn(this._playerReadyDelayMs);
      }
      // P0-3：批量任务的任务范围由 `_solveV3*` 根据 `iframe.src` 的 hash 锚点确定
      // （`_session.mode === 'batch'` → `_scopePlanFor`），无锚点则 fail closed。
      await this._executeAndRecord(task, signal);
    } catch (error) {
      if (!signal?.aborted) {
        this._logger.error(`处理任务异常：${task.l1_title || task.display}`, error);
        this._session.markTaskFailed(String(task.id));
        this._session.setActiveTask('');
      }
    } finally {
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

  /**
   * 在当前页面作答并提交，并把结果记入会话。
   *
   * `options.studySubmit`：来自「学习时长 + 提交」的提交阶段 —— 结果记到
   * `StudyPlan` 的分段上（`completeStudySubmit`），不重复累加进度、不做低分重做。
   */
  private async _executeAndRecord(
    task: CatalogTask,
    signal?: AbortSignal,
    options?: { studySubmit?: boolean },
  ): Promise<void> {
    const taskId = String(task.id);
    const studySubmit = options?.studySubmit === true;
    this._logger.info(
      `${studySubmit ? '开始作答提交' : '开始处理'}：${task.l1_title || task.display}`,
    );
    while (!signal?.aborted && !this._disposed) {
      const result = await this._solveCurrentPage(signal, {
        forceAutoSubmit: studySubmit,
      });
      if (signal?.aborted || this._stopRequested) return;

      if (result.outcome === 'rate_limited') {
        this._error = result.reason || '平台限制提交频率';
        this._stopRequested = true;
        this._finishBatch(
          studySubmit
            ? `${this._error}。学习时长已停止，稍后可点击「继续上次」恢复`
            : `${this._error}。批量任务已停止，已保留勾选，稍后点击「开始处理」继续`,
          'warning',
        );
        return;
      }

      if (result.outcome === 'done') {
        const types = result.question_types ?? [];
        // v3 作用域读到分时（含 `null`）绝不回退到整页读分：同源文档可能并列多个单元任务
        const v3Scoped = this._pageKind === 'player_v3_frame' || this._pageKind === 'player_v3_shell';
        const scopedScore = v3Scoped && result.score !== undefined;
        let score: number | null;
        if (typeof result.score === 'number' && Number.isFinite(result.score)) {
          score = result.score;
        } else if (scopedScore) {
          score = null;
        } else {
          score = readPageScore(this._analysisDoc());
        }
        // P1-6：录音 / 朗读类题目首次读不到分时轮询最多 15 × 2s。
        const recordFromTypes = types.some((type) =>
          ['RECORD', 'ORAL_ALOUD', 'MY_VOICE_TEXT'].includes(String(type).toUpperCase()),
        );
        const recordFromPage =
          types.length === 0 && this._pageHasRecordQuestion(this._analysisDoc());
        if (score === null && !scopedScore && (recordFromTypes || recordFromPage)) {
          score = await this._pollRecordScore(signal);
        }
        // #9.2：已过截止期的单元顶部大字是 `0分`，但下方仍有 `提交平均分：100` /
        // `客观题正确 (10/10)`。只信 0 分会把 100% 正确率判成异常并触发无效重做。
        if (!(scopedScore && score === null)) {
          score = this._effectiveScore(score, this._analysisDoc());
        }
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
        // 「学习时长 + 提交」不做低分重做：提交阶段结束即推进到下一段，异常只标红
        if (abnormal && retries < 3 && !studySubmit) {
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
          this._logger.info('返回课程目录重新进入该任务重做');
          this._logger.debug(`返回课程目录地址：${directoryUrl}`);
          this._operation = null;
          this._abort = null;
          this._retryNavigationPending = true;
          this._session.releaseOwnership(this.tabId);
          this._stopHeartbeat();
          this.notify();
          this._navigate(directoryUrl);
          return;
        }
        if (studySubmit) {
          this._session.completeStudySubmit(taskId, 'done', score, abnormal);
        } else {
          this._session.markTaskDone(taskId, score, abnormal);
        }
        const scoreText = typeof score === 'number' ? `，得分 ${score}` : '，本次未读到成绩';
        this._logger.log(
          `已完成：${task.l1_title || task.display}${scoreText}${abnormal ? '（红标：得分异常）' : ''}`,
          abnormal ? 'warning' : 'success',
        );
        this.notify();
        return;
      }

      if (result.outcome === 'already_done') {
        const v3Page =
          this._pageKind === 'player_v3_frame' || this._pageKind === 'player_v3_shell';
        // v3：只信作用域内得分（`null` 保持 `null`），不读整页以免取到其他单元任务的分
        const score = v3Page
          ? typeof result.score === 'number' && Number.isFinite(result.score)
            ? result.score
            : null
          : readPageScore(this._analysisDoc());
        if (studySubmit) {
          this._session.completeStudySubmit(taskId, 'done', score, false);
        } else {
          this._session.markTaskDone(taskId, score, false);
        }
        this._logger.success(`已跳过已作答任务：${task.l1_title || task.display}`);
        this.notify();
        return;
      }

      if (String(result.outcome).startsWith('skipped')) {
        if (studySubmit) {
          this._session.completeStudySubmit(taskId, 'skipped');
        } else {
          this._session.markTaskSkipped(taskId, String(result.outcome));
        }
        this._logger.warn(
          `已跳过：${task.l1_title || task.display}（${this._skipReasonText(result.reason, result.outcome)}）`,
        );
        this.notify();
        return;
      }

      if (studySubmit) {
        this._session.completeStudySubmit(taskId, 'failed');
      } else {
        this._session.markTaskFailed(taskId);
        this._session.setActiveTask('');
      }
      this._logger.error(
        `未确认完成，已保留勾选：${task.l1_title || task.display}${
          result.reason ? `（${result.reason}）` : ''
        }`,
      );
      this.notify();
      return;
    }
  }

  /**
   * 学习时长计时循环：轮询页面状态 → 累加有效停留时长 → 分段结束后续跑下一题。
   *
   * 计时只在 `ready` 状态下累计，并容忍三种异常：
   * - 页面长时间 `waiting`（加载超时）→ 跳过该段并重新分摊时长；
   * - 出现需要人工确认的危险弹窗 → 自动暂停并提示；
   * - 系统休眠 / 页面冻结造成的时间跳跃 → 只记录警告，不计入挂起时段。
   */
  private async _studyCurrentTask(id: string): Promise<void> {
    this._studyLoopActive = true;
    let last: number | null = null;
    let waitingSince: number | null = null;
    // 进入页面不要立刻保活：第一轮只做状态探测，等满一个随机间隔再动鼠标 / 滚动。
    let nextKeepAliveAt = this._nowFn() + this._nextStudyKeepAliveDelay();
    try {
      while (!this._disposed && !this._abort?.signal.aborted) {
        const state = this._session.load();
        const plan = state.study;
        if (!state.running || !plan || state.ownerTabId !== this.tabId) return;

        // 1) 用户手动「跳过本题」
        if (this._studySkipRequested) {
          this._studySkipRequested = false;
          this._flushPendingStudyTime();
          this._advanceStudyPlan();
          return;
        }

        // 2) 当前段已经记满（`recordStudyTime` 会清空 activeTaskId）
        if (!plan.paused && state.activeTaskId !== id) {
          this._flushPendingStudyTime();
          this._advanceStudyPlan();
          return;
        }

        // 3) 暂停：既不累计时间也不探测页面（避免误点弹窗）
        if (plan.paused) {
          this._flushPendingStudyTime();
          last = null;
          waitingSince = null;
          nextKeepAliveAt = 0;
          this.notify();
          await this._sleepFn(this._studyTickMs);
          continue;
        }

        // 4) 探测页面状态（v3 外壳通过桥接询问内容页）
        let status: StudyPageStatus = 'waiting';
        const kind = this.refreshPageKind();
        if (PLAYER_KINDS.has(kind)) {
          const now = this._nowFn();
          // 刚从暂停恢复（`nextKeepAliveAt` 被重置为 0）时也要先等一个间隔，
          // 避免「继续计时」的瞬间就滚动 / 移动鼠标。
          if (nextKeepAliveAt === 0) {
            nextKeepAliveAt = now + this._nextStudyKeepAliveDelay();
          }
          const keepAlive = now >= nextKeepAliveAt;
          const payload: StudyPageStatusOptions = {
            muteMedia: plan.muteMedia,
            keepAlive,
          };
          status = studyPageStatus(this._doc, payload);
          if (status === 'ready' && kind === 'player_v3_shell') {
            const frame = findPublishIframe(this._doc);
            status = 'waiting';
            if (frame?.contentWindow) {
              try {
                const remote = await this._ensureBridgeHost()?.call<StudyPageStatus>(
                  frame.contentWindow,
                  'studyPage',
                  payload,
                  { timeoutMs: 1600 },
                );
                status = remote ?? 'waiting';
              } catch {
                // 内容页尚未就绪：保持 waiting 等下一轮
              }
            }
          }
          if (status === 'ready' && keepAlive) {
            nextKeepAliveAt = this._nowFn() + this._nextStudyKeepAliveDelay();
          }
        }
        if (this._disposed || this._abort?.signal.aborted) return;

        // 5) 危险确认弹窗：暂停计时并提示用户处理
        if (status === 'confirm') {
          this._flushPendingStudyTime();
          last = null;
          waitingSince = null;
          this._session.setStudyPaused(true);
          this._logger.warn('页面出现确认弹窗，学习时长已自动暂停，请处理后点击继续计时');
          this.notify();
          await this._sleepFn(this._studyTickMs);
          continue;
        }

        const now = this._nowFn();
        if (status === 'ready') {
          if (this._pendingStudySubmit(plan, id)) {
            // 「学习时长 + 提交」：刷新 / 断点续挂待提交 → 在确认运行权、非暂停且页面就绪后原地续交
            if (this._playerReadyDelayMs > 0) {
              this._logger.debug(`${this._playerReadyDelayMs} ms 后开始作答提交…`);
              await this._sleepFn(this._playerReadyDelayMs);
              if (this._disposed || this._abort?.signal.aborted) return;
              const latest = this._session.load();
              if (
                !latest.running ||
                latest.ownerTabId !== this.tabId ||
                latest.study?.paused ||
                !this._pendingStudySubmit(latest.study, id)
              ) {
                continue;
              }
            }
            await this._submitAndAdvance(id);
            return;
          }
          waitingSince = null;
          if (last !== null) {
            const delta = now - last;
            if (delta > this._studyMaxDeltaMs) {
              // 休眠 / 冻结期间的时间不能算作学习时长
              this._logger.warn('检测到系统休眠或页面冻结，已跳过挂起时段');
            } else if (delta > 0) {
              this._accumulateStudyTime(id, delta);
            }
          }
          last = now;
          if (
            now - this._lastStudyFlushAt >= this._studyFlushMs ||
            studyRemainingSegmentMs(plan) - this._pendingStudyMs <= 0
          ) {
            const flushed = this._flushPendingStudyTime();
            if (flushed.segmentDone) {
              if (this._session.state.study?.submitAfterSegment) {
                // 「学习时长 + 提交」：挂满后留在当前页作答并提交，提交完再推进
                this._logger.success(`本题停留完成，开始作答并提交：${this._taskTitle(id)}`);
                await this._submitAndAdvance(id);
                return;
              }
              this._logger.success(`本题停留完成：${this._taskTitle(id)}`);
              this._advanceStudyPlan();
              return;
            }
          }
        } else {
          last = null;
          if (waitingSince === null) waitingSince = now;
          if (
            plan.kind === 'batch' &&
            waitingSince !== null &&
            now - waitingSince >= this._studyWaitTimeoutMs
          ) {
            this._flushPendingStudyTime();
            const skip = this._session.skipCurrentStudySegment();
            this._logger.warn('当前页面加载超时，已跳过并分摊剩余时长');
            if (!skip.hasNext) {
              this._finishBatch('学习时长计划中断：页面加载超时', 'error');
              return;
            }
            this._advanceStudyPlan();
            return;
          }
        }

        this.notify();
        await this._sleepFn(this._studyTickMs);
      }
    } finally {
      this._studyLoopActive = false;
      // 退出前把尚未落盘的时长写入会话（stop / dispose 前已 flush 时这里是空操作）
      this._flushPendingStudyTime();
    }
  }

  /** 「学习时长 + 提交」：当前分段是否已挂满、正等待（或正在）作答提交。 */
  private _pendingStudySubmit(plan: StudyPlan | null | undefined, id: string): boolean {
    if (!plan || !plan.submitAfterSegment) return false;
    const segment = studyCurrentSegment(plan);
    return Boolean(segment && segment.taskId === id && segment.submitState === 'pending');
  }

  /** 提交阶段收尾后：计划仍在运行就推进到下一段，否则保持已停止 / 已结束状态。 */
  private async _submitAndAdvance(id: string): Promise<void> {
    await this._submitStudyTask(id);
    if (this._disposed) return;
    if (!this._session.running || this._stopRequested || this._abort?.signal.aborted) return;
    this._advanceStudyPlan();
  }

  /**
   * 「学习时长 + 提交」：当前分段停留已挂满，在当前页面直接作答并提交。
   *
   * - 目录批量任务走 `_executeAndRecord(..., { studySubmit: true })`，结果记到
   *   `StudyPlan` 分段上（`completeStudySubmit`），不重复累加进度、不做低分重做；
   * - 「仅挂当前页」没有目录任务对象，直接在当前页跑一次作答流水线。
   *
   * 提交阶段不累计学习时长；完成后由调用方 `_advanceStudyPlan()` 推进到下一段。
   */
  private async _submitStudyTask(id: string): Promise<void> {
    const title = this._taskTitle(id);
    const signal = this._abort?.signal;
    const task = this._session.state.tasks.find((item) => String(item.id) === id) ?? null;
    this._studySubmitting = true;
    this.notify();
    try {
      if (task) {
        await this._executeAndRecord(task, signal, { studySubmit: true });
      } else {
        this._logger.info(`开始作答并提交当前页面：${title}`);
        const result = await this._solveCurrentPage(signal, { forceAutoSubmit: true });
        if (signal?.aborted || this._disposed) return;
        if (result.outcome === 'rate_limited') {
          this._error = result.reason || '平台限制提交频率';
          this._stopRequested = true;
          this._finishBatch(
            `${this._error}。学习时长已停止，稍后可点击「继续上次」恢复`,
            'warning',
          );
          return;
        }
        if (result.outcome === 'done') {
          this._session.completeStudySubmit(id, 'done', result.score ?? null, false);
          const suffix =
            typeof result.score === 'number' ? `，得分 ${result.score}` : '，本次未读到成绩';
          this._logger.success(`当前页面处理完成${suffix}`);
        } else if (result.outcome === 'already_done') {
          this._session.completeStudySubmit(id, 'done', result.score ?? null, false);
          this._logger.success('当前页面已提交（解析视图），无需重复处理');
        } else if (String(result.outcome).startsWith('skipped')) {
          this._session.completeStudySubmit(id, 'skipped');
          this._logger.warn(`当前页面已跳过（${this._skipReasonText(result.reason, result.outcome)}）`);
        } else {
          this._session.completeStudySubmit(id, 'failed');
          this._logger.error(`当前页面处理失败：${result.reason || '未确认提交完成'}`);
        }
        this.notify();
      }
    } catch (error) {
      if (!signal?.aborted && !this._disposed) {
        this._logger.error(`作答提交异常：${title}`, error);
        this._session.completeStudySubmit(id, 'failed');
        this.notify();
      }
    } finally {
      this._studySubmitting = false;
      this.notify();
    }
  }

  /** 当前段结束后：还有下一段就回目录继续，否则收尾。 */
  private _advanceStudyPlan(): void {
    if (!this._session.running) {
      this._operation = null;
      this._abort = null;
      this._stopHeartbeat();
      setBackgroundGuardEventAllowance(this._win, true);
      this.notify();
      return;
    }
    if (!this._nextBatchTask()) {
      this._finishBatch('学习时长计划完成');
      return;
    }
    this._continueAfterTask();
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

  setExcludeOutOfDate(enabled: boolean): RunnerActionResult {
    if (this._operation) {
      return { ok: false, error: '请先停止当前操作，再调整任务' };
    }
    this._session.setExcludeOutOfDate(enabled);
    this._config.exclude_out_of_date = Boolean(enabled);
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
      log: (message, level) => this._logger.log(message, level),
      document: this._doc,
      win: this._win,
      openId: liveOpenId(this._win),
    });
    this._accuracy = AccuracyController.fromConfigValue(next.target_accuracy);
    if (this._session.state.excludeUngraded !== next.exclude_ungraded) {
      this._session.setExcludeUngraded(next.exclude_ungraded);
    }
    if (this._session.state.excludeOutOfDate !== next.exclude_out_of_date) {
      this._session.setExcludeOutOfDate(next.exclude_out_of_date);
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

  /** 拉取 `/models` 模型清单（表单里尚未保存的地址 / 密钥用 `overrides` 传入）。 */
  async fetchApiModels(overrides?: {
    base_url?: string;
    api_key?: string;
  }): Promise<FetchModelsResult> {
    const client =
      this._aiClient ??
      new OpenAICompatibleClient({
        config: { ...this._config, ...overrides },
        log: (message, level) => this._logger.log(message, level),
      });
    let result: FetchModelsResult;
    try {
      result = client.fetchModels
        ? await client.fetchModels(overrides)
        : { ok: false, models: [], status: '当前版本不支持拉取模型清单' };
    } catch (error) {
      result = {
        ok: false,
        models: [],
        status: `拉取失败：接口连不上（${error instanceof Error ? error.name : 'Error'}）`,
        error: errorMessage(error),
      };
    }
    this._logger.log(`模型清单：${result.status}`, result.ok ? 'success' : 'warning');
    return result;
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
    // 页面卸载 / 跳转前先把内存里的学习时长落盘
    this._flushPendingStudyTime();
    this._stopHeartbeat();
    this._stopRelay();
    // P1-3：页面卸载/跳转前恢复原始事件监听（小程序/表单校验需要 blur）。
    setBackgroundGuardEventAllowance(this._win, true);
    if (this._session.mode === 'quick' && !this._session.state.study) {
      // 单页任务无需跨页续跑，关闭页面时直接清理运行态
      this._session.stop();
    } else {
      // 批量 / 学习时长保留 running / 勾选 / 进度，供新标签页或下次打开续跑
      this._session.releaseOwnership(this.tabId);
    }
    this._bridgeLogOff?.();
    this._bridgeLogOff = null;
    this._bridgeConfirmOff?.();
    this._bridgeConfirmOff = null;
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

  private async _solveCurrentPage(
    signal?: AbortSignal,
    options?: { forceAutoSubmit?: boolean },
  ): Promise<SolveTaskResult> {
    const forceAutoSubmit = options?.forceAutoSubmit === true;
    switch (this._pageKind) {
      case 'player_v2':
        return this._solveV2(signal, { forceAutoSubmit });
      case 'player_v3_shell':
        return this._solveV3Shell(signal, { forceAutoSubmit });
      case 'player_v3_frame':
      case 'player_v3_quiz_frame': {
        const doc = this._doc;
        if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
        return this._solveV3Document(doc, this._win, signal, { forceAutoSubmit });
      }
      default:
        return {
          outcome: 'error',
          reason: `当前页面（${PAGE_LABELS[this._pageKind] ?? this._pageKind}）不支持作答`,
        };
    }
  }

  private async _solveV2(
    signal?: AbortSignal,
    options?: { forceAutoSubmit?: boolean },
  ): Promise<SolveTaskResult> {
    const doc = this._doc;
    if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
    const forceAutoSubmit = options?.forceAutoSubmit === true;
    const autoSubmit = forceAutoSubmit ? true : this._config.auto_submit;
    const effectiveConfig = forceAutoSubmit
      ? { ...this._config, auto_submit: true }
      : { ...this._config };
    const orchestrator = this._createOrchestrator(doc, this._win, signal, forceAutoSubmit);
    const url = currentHref(this._win);
    const result = await orchestrator.solveV2Task({
      doc,
      win: this._win,
      url,
      urlCandidates: uniqueUrls([url]),
      openId: liveOpenId(this._win),
      signal,
      autoSubmit,
      retryHint: this._session.state.activeTaskRetryHint,
      onUnitTestFrame: async (frame) => {
        let frameWin: Window | null = null;
        try {
          frameWin = frame.contentWindow;
        } catch {
          frameWin = null;
        }
        if (!frameWin) return null;
        const host = this._ensureBridgeHost();
        if (!host) return null;
        this._logger.info('检测到单元测试试卷，正在连接…');
        const ready = await this._waitBridgeReady(frameWin, signal, 25000);
        if (!ready) {
          return { outcome: 'error', reason: '单元测试子页面通信桥未就绪' };
        }
        const callPromise = host.call<BridgeSolveResult>(
          frameWin,
          'solveUnitTest',
          {
            config: effectiveConfig,
            urlCandidates: uniqueUrls([url, frame.getAttribute('src') ?? '']),
            openId: liveOpenId(this._win),
            autoSubmit,
            retryHint: this._session.state.activeTaskRetryHint,
          },
          { timeoutMs: BRIDGE_SOLVE_TIMEOUT_MS, signal },
        );
        let detached = false;
        const readReceiptState = () => ({
          avg: readSubmittedAverageScore(doc),
          pageScore: readPageScore(doc),
          hasCompelet: Boolean(doc.querySelector('[class*="circleTabsBox"] a.selected.compelet')),
          submitInfo:
            doc.querySelector(
              '[class*="submit-bar-pc--submit-info"], [class*="objective-report-info"]',
            )?.textContent?.trim() ?? '',
        });
        const baseline = readReceiptState();
        const hasVerifiedReceipt = (): boolean => {
          const cur = readReceiptState();
          // 必须看到相对于进入试卷前的**新状态变化**（防止重做时沿用旧成绩/旧页签误判完成）
          if (cur.avg !== null && cur.avg !== baseline.avg) return true;
          if (cur.pageScore !== null && cur.pageScore > 0 && cur.pageScore !== baseline.pageScore) {
            return true;
          }
          if (cur.hasCompelet && !baseline.hasCompelet) return true;
          if (
            /(?:首次提交时间|最近提交时间|最后提交|提交次数)\s*[:：]/.test(cur.submitInfo) &&
            cur.submitInfo !== baseline.submitInfo
          ) {
            return true;
          }
          return false;
        };
        let callSettled = false;
        const trackedCall = callPromise.finally(() => {
          callSettled = true;
        });
        const detachWatcher = (async (): Promise<BridgeSolveResult | null> => {
          while (!callSettled && !this._disposed && !signal?.aborted) {
            await this._sleepFn(400);
            if (callSettled) return null;
            if (!frame.isConnected) {
              // 给 postMessage 回执或 DOM 成绩刷新留一个短暂窗口，仍无回执则按未完成处理。
              await this._sleepFn(300);
              if (callSettled) return null;
              detached = true;
              if (hasVerifiedReceipt()) {
                return {
                  ok: true,
                  outcome: 'done',
                  score: readSubmittedAverageScore(doc) ?? readPageScore(doc),
                  question_types: ['UNIT_TEST'],
                };
              }
              return {
                ok: false,
                outcome: 'error',
                reason: '单元测试弹窗已关闭，未确认提交完成',
                question_types: ['UNIT_TEST'],
              };
            }
          }
          return null;
        })();
        let res: BridgeSolveResult;
        try {
          res = await Promise.race([
            trackedCall,
            detachWatcher.then((r) => r ?? trackedCall),
          ]);
        } finally {
          callSettled = true;
        }
        if (detached) {
          this._logger.log(
            res?.outcome === 'done'
              ? '单元测试弹窗已关闭（已确认提交成绩/完成状态）'
              : '单元测试弹窗已关闭，但未检测到提交回执或成绩，保留未完成',
            res?.outcome === 'done' ? 'info' : 'warning',
          );
        }
        return {
          outcome: (res?.outcome as SolveTaskResult['outcome']) ?? (res?.ok ? 'done' : 'error'),
          score: res?.score ?? null,
          reason: res?.reason,
          question_types: res?.question_types ?? [],
        };
      },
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

  private async _solveV3Shell(
    signal?: AbortSignal,
    options?: { forceAutoSubmit?: boolean },
  ): Promise<SolveTaskResult> {
    const doc = this._doc;
    if (!doc) return { outcome: 'error', reason: '无法定位当前文档' };
    const forceAutoSubmit = options?.forceAutoSubmit === true;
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
        forceAutoSubmit,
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
        forceAutoSubmit,
      });
    }
    if (frameWin) {
      return this._solveV3ThroughBridge(frameWin, signal, {
        plan,
        urlCandidates,
        openId,
        forceAutoSubmit,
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
      forceAutoSubmit?: boolean;
    } = {},
  ): Promise<SolveTaskResult> {
    const host = this._ensureBridgeHost();
    if (!host) return { outcome: 'error', reason: '无法建立 iframe 通信桥' };
    const plan = extra.plan ?? this._scopePlanFor(null);
    const urlCandidates =
      extra.urlCandidates ?? this._v3UrlCandidates(null, frameWin);
    const forceAutoSubmit = extra.forceAutoSubmit === true;
    const autoSubmit = forceAutoSubmit ? true : this._config.auto_submit;
    const effectiveConfig = forceAutoSubmit
      ? { ...this._config, auto_submit: true }
      : { ...this._config };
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
      this._logger.debug('通过 FrameBridge 向内容 iframe 下发作答任务');
      const result = await host.call<BridgeSolveResult>(
        frameWin,
        'solvePublishTask',
        {
          config: effectiveConfig,
          autoSubmit,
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
    forceAutoSubmit = false,
  ): Promise<boolean> {
    const host = this._ensureBridgeHost();
    if (!host) return false;
    const plan = this._scopePlanFor(findPublishIframe(this._doc));
    const effectiveConfig = forceAutoSubmit
      ? { ...this._config, auto_submit: true }
      : { ...this._config };
    try {
      const result = await host.call<BridgeSolveResult>(
        frameWin,
        'solvePublishQuiz',
        {
          config: effectiveConfig,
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
      forceAutoSubmit?: boolean;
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
    const forceAutoSubmit = extra.forceAutoSubmit === true;
    const orchestrator = this._createOrchestrator(doc, win, signal, forceAutoSubmit);
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope,
      signal,
      autoSubmit: forceAutoSubmit ? true : this._config.auto_submit,
      retryHint: this._session.state.activeTaskRetryHint,
      onCrossOriginQuizFrame: (frameWin) =>
        this._solveQuizFrameThroughBridge(frameWin, signal, forceAutoSubmit),
      confirmInParent: () => this._confirmQuizInShell(),
      urlCandidates:
        extra.urlCandidates && extra.urlCandidates.length
          ? extra.urlCandidates
          : this._v3UrlCandidates(extra.frame ?? null),
      openId: extra.openId ?? liveOpenId(this._win),
    });
    const score =
      result.outcome === 'done'
        ? result.score !== undefined
          ? result.score
          : readPageScore(doc)
        : result.score ?? null;
    const analysis =
      result.analysis !== undefined
        ? result.analysis
        : result.outcome === 'done'
          ? readAnswerAnalysis(doc)
          : '';
    return {
      outcome: result.outcome,
      score,
      reason: result.reason,
      question_types: [],
      analysis,
    };
  }

  private _createOrchestrator(
    doc: Document | null,
    win: Window | null,
    signal?: AbortSignal,
    forceAutoSubmit = false,
  ): RunnerOrchestratorLike {
    const config = forceAutoSubmit
      ? { ...this._config, auto_submit: true }
      : { ...this._config };
    return this._orchestratorFactory({
      config,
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
      log: (message, level) => this._logger.log(message, level),
    }) as unknown as RunnerAiClient;
  }

  private _skipReasonText(reason?: string, outcome?: string): string {
    const trimmed = String(reason ?? '').trim();
    if (trimmed) return trimmed;
    switch (String(outcome ?? '').trim()) {
      case 'skipped_no_ai':
        return '未配置 AI 接口';
      case 'skipped_no_tts':
        return '未配置 TTS 语音合成';
      case 'skipped_record':
        return '已按设置跳过录音';
      case 'skipped_unsupported':
        return '暂不支持该题型';
      case 'skipped_upload':
        return '需手动上传附件';
      case 'skipped_ai_oral':
        return 'AI 口语对话需在平台内完成';
      case 'skipped_done':
      case 'already_done':
        return '已作答';
      default:
        return String(outcome ?? '已跳过');
    }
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
      const message = this._logger.debugMode ? `[子页面] ${payload.message}` : payload.message;
      this._logger.log(message, level);
    });
    this._bridgeConfirmOff = this._bridgeHost.registerHandler('confirmQuizInShell', () =>
      this._confirmQuizInShell(),
    );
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
      // 跨域父窗口（如 ucontent.unipus.cn 外壳）：通过 FrameBridge 请求顶层点击确认弹窗
      try {
        const clicked = await bridge.callParent<boolean>('confirmQuizInShell', undefined, {
          timeoutMs: 2500,
          signal,
        });
        if (clicked === true) return true;
      } catch {
        // 父窗口不支持或超时，继续由调用方轮询
      }
      return false;
    };
    const ensureNestedHost = (): FrameBridgeHost | null => {
      if (nestedHost) return nestedHost;
      if (!pageWin) return null;
      nestedHost = new FrameBridgeHost({ win: pageWin });
      nestedHost.registerHandler('confirmQuizInShell', () => confirmInParent());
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
      const hasScore = 'score' in result && result.score !== undefined;
      const hasAnalysis = 'analysis' in result && result.analysis !== undefined;
      return {
        outcome: result.outcome,
        reason: result.reason,
        score: hasScore
          ? result.score
          : result.outcome === 'done'
            ? readPageScore(pageDoc)
            : null,
        analysis: hasAnalysis
          ? result.analysis
          : result.outcome === 'done'
            ? readAnswerAnalysis(pageDoc)
            : '',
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
  bridge.registerHandler('studyPage', (payload) => {
    const record = asRecord(payload);
    const options: StudyPageStatusOptions = {
      muteMedia: record?.muteMedia === true,
      keepAlive: record?.keepAlive === true,
    };
    return studyPageStatus(pageDoc, options);
  });

  // 顶层「导出页面结构快照」：跨域外壳页通过 RPC 取子页面的 v3 结构与 sanitizedHtml
  bridge.registerHandler('dumpPageStructure', () =>
    capturePageStructureSnapshot({
      doc: pageDoc,
      win: pageWin,
      pageKind: classifyPage(currentHref(pageWin), pageDoc),
      logs: logger.snapshot(),
      secrets: extractConfigSecrets(workerConfig),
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
  bridge.registerHandler('solveUnitTest', async (payload) => {
    if (!pageDoc) throw new Error('子页面无法定位当前文档');
    const useConfig = buildConfig(payload);
    const record = asRecord(payload);
    const urlCandidates = (() => {
      const raw = record?.urlCandidates;
      if (!Array.isArray(raw)) return [] as string[];
      return uniqueUrls(raw.map((value) => (typeof value === 'string' ? value : '')));
    })();
    const openId = typeof record?.openId === 'string' ? record.openId.trim() : '';
    controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const orchestrator = new TaskOrchestrator({
      config: useConfig,
      doc: pageDoc,
      win: pageWin,
      log: (message, level = 'info') => logger.log(message, level),
      sleepFn: workerSleep,
      signal,
    });
    const result = await orchestrator.solveV2Task({
      doc: pageDoc,
      win: pageWin,
      url: currentHref(pageWin),
      urlCandidates,
      openId,
      signal,
      autoSubmit:
        typeof record?.autoSubmit === 'boolean'
          ? record.autoSubmit
          : useConfig.auto_submit !== false,
      retryHint: typeof record?.retryHint === 'string' ? record.retryHint : '',
    });
    return {
      ok: result.outcome === 'done',
      outcome: result.outcome,
      score: result.score ?? null,
      reason: result.reason,
      question_types: result.question_types ?? [],
    };
  });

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
