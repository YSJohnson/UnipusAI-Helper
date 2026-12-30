/**
 * Apple HIG 风格 Shadow DOM 悬浮工作台（macOS / iOS 18 Frosted Vibrancy）。
 *
 * - 只在顶层窗口挂载（`win.self === win.top`），子 iframe 由 `attachIframeWorker`
 *   执行、通过 FrameBridge 把日志回传给这里；
 * - 所有文本都走 `textContent` / `createElement`，不拼 `innerHTML`；
 * - 面板位置、折叠、隐藏、当前 Tab 持久化到 `GM_getValue('unipus.panel.v1')`；
 * - 设置表单实时校验（目标正确率、分数阈值、答案接口 Host 等），保存后立即刷新
 *   runner 内的 AI 客户端 / 官方答案 Provider / 控分控制器；
 * - 任务页只有一枚英雄按钮（蓝色主行动 / 忙时红色停止），其余三枚是并排 Tinted 次级
 *   动作；任务列表是 iOS「Inset Grouped List」，设置页是分组白卡 + 绿色开关 + 披露行。
 */

import { DEFAULT_CONFIG, validateConfig } from '../core/config';
import { gmGetValue, gmRegisterMenuCommand, gmSetValue } from '../core/gm';
import { parseTargetAccuracy } from '../core/accuracyControl';
import { formatStudyWindowRange, studyDateLabel } from '../core/taskGrading';
import { validateAnswerApiHost } from '../api/answerApi';
import { isLocalSpeechUrl } from '../api/speechApi';
import type { ApiTestResult, FetchModelsResult } from '../api/aiClient';
import type {
  AppSnapshot,
  RunnerActionResult,
  SnapshotListener,
} from '../engine/runner';
import type { SelectTasksMode } from '../engine/sessionStore';
import {
  buildStudyPlan,
  partitionStudyTasks,
  studyHasPendingSubmit,
} from '../engine/sessionStore';
import type { PageStructureSnapshot } from '../browser/domSnapshot';
import type {
  CatalogTask,
  LogEntry,
  LogLevel,
  SttEngine,
  TtsEngine,
  UserConfig,
} from '../types/models';
import { WORKBENCH_STYLES } from './styles';

export type WorkbenchTab = 'tasks' | 'logs' | 'settings';
/** 英雄卡的工作模式：自动作答 / 学习时长。 */
export type WorkMode = 'solve' | 'study';

export interface PanelLayoutState {
  x: number;
  y: number;
  collapsed: boolean;
  hidden: boolean;
  darkMode: boolean;
  activeTab: WorkbenchTab;
  /** 当前工作模式（默认自动作答）。 */
  workMode: WorkMode;
  /** 学习时长预设分钟数（默认 30）。 */
  studyMinutes: number;
  /** 学习时长模式是否自动静音（默认 true）。 */
  studyMuteMedia: boolean;
  /** 「学习时长 + 提交」：每段挂满后自动作答并提交（默认 false）。 */
  studySubmit: boolean;
}

/** 「学习时长」预设芯片（分钟）。 */
const STUDY_PRESETS = [15, 30, 60, 120] as const;
const STUDY_MINUTES_MIN = 1;
const STUDY_MINUTES_MAX = 24 * 60;
const DEFAULT_STUDY_MINUTES = 30;

/** `MM:SS` / `H:MM:SS`（学习时长计时用）。 */
export function formatStudyClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** `X分Y秒` / `Y秒`（时长预览用）。 */
export function formatStudyChinese(ms: number): string {
  const totalSeconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`;
}

/** UI 只依赖 runner 的这些能力，测试可注入轻量假实现。 */
export interface WorkbenchRunner {
  snapshot(): AppSnapshot;
  subscribe(listener: SnapshotListener): () => void;
  scan(currentUnitOnly?: boolean): Promise<RunnerActionResult>;
  quickSolve(): Promise<RunnerActionResult>;
  startBatch(): Promise<RunnerActionResult>;
  startStudy?(
    minutes: number,
    ids?: string[],
    options?: { muteMedia?: boolean; currentPageOnly?: boolean; submit?: boolean },
  ): Promise<RunnerActionResult>;
  resumeStudy?(): Promise<RunnerActionResult>;
  pauseStudy?(paused: boolean): void;
  skipStudyTask?(): RunnerActionResult;
  clearStudyPlan?(): void;
  stop(): RunnerActionResult;
  setSelection(ids: string[], selected: boolean): RunnerActionResult;
  selectTasks(mode: SelectTasksMode, ids: string[]): RunnerActionResult;
  setExcludeUngraded(enabled: boolean): RunnerActionResult;
  setExcludeOutOfDate?(enabled: boolean): RunnerActionResult;
  updateConfig(partial: Partial<UserConfig>): RunnerActionResult;
  testApiConnection(): Promise<ApiTestResult>;
  /** `GET /models` 拉取模型清单（可选：旧版 runner / 假实现可能未提供）。 */
  fetchApiModels?(overrides?: { base_url?: string; api_key?: string }): Promise<FetchModelsResult>;
  clearAnswerCache(): boolean;
  clearLogs(): void;
  /** 导出当前页面结构快照（可选：旧版 runner / 测试假实现可能未提供）。 */
  exportPageStructure?(): Promise<PageStructureSnapshot | null> | PageStructureSnapshot | null;
}

/** 活动横幅（任务页 / 日志页共用同一套结构与渲染逻辑）。 */
interface ActivityBannerRefs {
  root: HTMLElement;
  dot: HTMLElement;
  title: HTMLElement;
  count: HTMLElement;
  track: HTMLElement;
  bar: HTMLElement;
}

export interface WorkbenchUIOptions {
  runner: WorkbenchRunner;
  win?: Window | null;
  doc?: Document | null;
  storageKey?: string;
}

export const PANEL_STORAGE_KEY = 'unipus.panel.v1';
export const PANEL_HOST_ID = 'unipus-ai-helper-host';
/** 仓库地址（标题旁的 GitHub 图标指向这里）。 */
export const REPO_URL = 'https://github.com/YSJohnson/UnipusAI-Helper';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** GitHub Octocat 官方 mark（16×16 viewBox，`currentColor` 填充）。 */
const GITHUB_ICON_PATH =
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8Z';

/** 展开 / 折叠态的面板最小尺寸（用于首次测量 `rect === 0` 时的位置钳制）。 */
const PANEL_EXPANDED_WIDTH = 410;
const PANEL_EXPANDED_HEIGHT = 320;
const PANEL_COLLAPSED_WIDTH = 180;
const PANEL_COLLAPSED_HEIGHT = 40;

const TAB_LABELS: Record<WorkbenchTab, string> = {
  tasks: '任务',
  logs: '日志',
  settings: '设置',
};

/** 单页可直接作答的播放器页面类型。 */
const PLAYER_PAGE_KINDS: ReadonlySet<string> = new Set([
  'player_v2',
  'player_v3_shell',
  'player_v3_frame',
  'player_v3_quiz_frame',
]);

/** 大模型 API 服务商预设（首位「自定义 OpenAI 兼容接口」由 UI 单独置于最前）。 */
const AI_PROVIDER_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  base_url: string;
  match: string;
}> = [
  { id: 'deepseek', label: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', match: 'api.deepseek.com' },
  { id: 'openai', label: 'OpenAI', base_url: 'https://api.openai.com/v1', match: 'api.openai.com' },
  { id: 'openrouter', label: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', match: 'openrouter.ai' },
  {
    id: 'aliyun',
    label: '阿里云百炼 DashScope',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    match: 'dashscope.aliyuncs.com',
  },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', base_url: 'https://api.siliconflow.cn/v1', match: 'api.siliconflow.cn' },
];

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function statusLabel(status: string): string {
  switch (status) {
    case 'doing':
      return '进行中';
    case 'todo':
      return '未完成';
    case 'done':
      return '已完成';
    default:
      return '未知';
  }
}

function scoringLabel(task: CatalogTask): { text: string; className: string } {
  // 轴线 2：计分 / 不计分 —— 暖金实心要点 vs 灰色虚线框，与必修徽标（轴线 1）互不干扰
  if (task.is_scored === true) return { text: '● 计分', className: 'is-scored' };
  if (task.is_scored === false) return { text: '不计分', className: 'is-ungraded' };
  return { text: '计分未知', className: 'is-unknown' };
}

/** 轴线 3 的状态字形前缀（已完成 ✓ / 进行中 ◐ / 未完成 ○ / 未知 ?）。 */
const STATUS_GLYPHS: Record<string, string> = {
  done: '✓',
  doing: '◐',
  todo: '○',
  unknown: '?',
};

/** 状态胶囊文案：`status_text` 已带字形前缀时不重复添加。 */
function statusPillText(task: CatalogTask, status: string): string {
  const glyph = STATUS_GLYPHS[status] ?? '?';
  const base = String(task.status_text || statusLabel(String(task.status ?? 'unknown'))).trim();
  return base.startsWith(glyph) ? base : `${glyph} ${base}`;
}

function taskTitle(task: CatalogTask): string {
  return String(task.l1_title || task.display || '未命名任务');
}

function taskSubtitle(task: CatalogTask, includeUnit = true): string {
  const parts = [
    includeUnit ? task.unit_label || task.unit_name || '' : '',
    task.section || task.l2_title || '',
  ]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean);
  return parts.join(' · ');
}

/** 单元分组键：优先 `_unit_id`，其次展示名，缺省归入未分组。 */
function unitKeyOf(task: CatalogTask): string {
  return String(
    task._unit_id || task.unit_label || task.unit_name || '__ungrouped__',
  ).trim();
}

/** 任务是否带有任何单元元信息（三项全空视为无单元）。 */
function hasUnitInfo(task: CatalogTask): boolean {
  return [task._unit_id, task.unit_label, task.unit_name].some(
    (value) => String(value ?? '').trim() !== '',
  );
}

/** 忽略空白差异的比较文本。 */
function normalizeUnitText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 任务列表里的单元分组（按扫描顺序保留）。 */
interface UnitGroup {
  key: string;
  title: string;
  subtitle: string;
  tasks: CatalogTask[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateFormConfig(config: UserConfig): string {
  try {
    parseTargetAccuracy(config.target_accuracy);
  } catch (error) {
    return errorText(error);
  }
  if (!Number.isFinite(config.max_tokens) || config.max_tokens <= 0) {
    return 'max_tokens 必须是大于 0 的整数';
  }
  if (
    !Number.isFinite(config.temperature) ||
    config.temperature < 0 ||
    config.temperature > 2
  ) {
    return 'temperature 必须在 0–2 之间';
  }
  if (
    !Number.isFinite(config.score_threshold) ||
    config.score_threshold < 0 ||
    config.score_threshold > 100
  ) {
    return '目标分数阈值必须在 0–100 之间';
  }
  if (
    !Number.isFinite(config.record_score_threshold) ||
    config.record_score_threshold < 0 ||
    config.record_score_threshold > 100
  ) {
    return '录音/口语阈值必须在 0–100 之间';
  }
  if (
    !Number.isFinite(config.answer_api_timeout) ||
    config.answer_api_timeout < 5 ||
    config.answer_api_timeout > 120
  ) {
    return '答案接口超时必须在 5–120 秒之间';
  }
  if (
    !Number.isFinite(config.video_playback_rate) ||
    config.video_playback_rate < 0.25 ||
    config.video_playback_rate > 4
  ) {
    return '视频倍速必须在 0.25–4 之间';
  }
  const host = String(config.answer_api_host ?? '').trim();
  if (host) {
    try {
      validateAnswerApiHost(host);
    } catch (error) {
      return `官方答案接口地址无效：${errorText(error)}`;
    }
  }
  for (const [key, label] of [
    ['base_url', '大模型 base_url'],
    ['stt_base_url', 'STT base_url'],
    ['tts_base_url', 'TTS base_url'],
    ['tts_custom_url', '自定义 TTS 地址'],
  ] as const) {
    const value = String(config[key] ?? '').trim();
    if (!value) continue;
    if (!/^https?:\/\//i.test(value)) {
      return `${label} 必须以 http:// 或 https:// 开头`;
    }
    try {
      void new URL(value);
    } catch {
      return `${label} 不是合法 URL`;
    }
  }
  try {
    validateConfig(config);
  } catch (error) {
    return errorText(error);
  }
  return '';
}

export class WorkbenchUI {
  private readonly _runner: WorkbenchRunner;
  private readonly _win: (Window & typeof globalThis) | null;
  private readonly _doc: Document | null;
  private readonly _storageKey: string;

  private _host: HTMLDivElement | null = null;
  private _shadow: ShadowRoot | null = null;
  private _panel: HTMLElement | null = null;
  private _layout: PanelLayoutState;
  private _snapshot: AppSnapshot | null = null;
  private _unsubscribe: (() => void) | null = null;
  private _mounted = false;
  private _menuRegistered = false;
  private _settingsDirty = false;
  private _settingsConfig: UserConfig | null = null;
  private _actionState = '';
  private _jumpToLatest: HTMLButtonElement | null = null;
  private _renderedLogs: LogEntry[] = [];
  private _visibleRows: CatalogTask[] = [];
  private _totalTasks = -1;
  private _taskRows = new Map<string, HTMLInputElement>();
  private _unitUpdates: Array<(selected: Set<string>, active: string, busy: boolean) => void> = [];
  private _selected = new Set<string>();
  private _activeId = '';
  private _tasksBusy = false;
  private _toastTimer: ReturnType<typeof setTimeout> | null = null;
  private _dragCleanup: (() => void) | null = null;

  /** 上一帧是否处于任务执行态（`run` / `quick`），用于自动切换 Tab。 */
  private _wasExecutingTask = false;
  /** 本次是否由自动跳转切到日志页（用户手动切 Tab 后立即失效）。 */
  private _autoSwitchedToLogs = false;

  private _query = '';
  private _statusFilter = 'all';
  /** 折叠的单元分组 key（跨重渲染保留）。 */
  private readonly _collapsedUnits = new Set<string>();
  private _logFilter: LogLevel | 'all' = 'all';

  private _fields = new Map<
    string,
    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  >();

  private _statusDot: HTMLElement | null = null;
  private _statusText: HTMLElement | null = null;
  /** 状态与进度之间的 `·` 分隔符（两者任一隐藏时一起隐藏）。 */
  private _statusSep: HTMLElement | null = null;
  private _progressText: HTMLElement | null = null;
  private _brandTitle: HTMLElement | null = null;
  /** 标题旁的版本微标签（`v0.1`），收起时隐藏以保持胶囊紧凑。 */
  private _versionBadge: HTMLElement | null = null;
  private _tabTaskCount: HTMLElement | null = null;
  private _stats = new Map<string, { tile: HTMLElement; value: HTMLElement }>();
  private _dirtyHint: HTMLElement | null = null;
  private _discardBtn: HTMLButtonElement | null = null;
  private _speechBadge: HTMLElement | null = null;
  /** 表单草稿态的语音开关与底层协议（由「STT 方案 / TTS 方案」统一下拉框驱动，保持配置结构兼容）。 */
  private _sttEnabled = false;
  private _sttEngine: SttEngine = 'openai';
  private _ttsEngine: TtsEngine = 'off';
  private _thresholdBadge: HTMLElement | null = null;
  private _advancedDetails: HTMLDetailsElement | null = null;
  private _collapseBtn: HTMLButtonElement | null = null;
  private _hideBtn: HTMLButtonElement | null = null;
  private _batchBtn: HTMLButtonElement | null = null;
  /** 英雄按钮里的文字 span（图标另存，不用 `textContent =` 覆盖，避免图标被清掉）。 */
  private _batchLabel: HTMLElement | null = null;
  private _batchIcon: Element | null = null;
  /** 任务页活动横幅。 */
  private _activity: ActivityBannerRefs | null = null;
  /** 日志页顶部的同步活动横幅（自动跳转到日志页后仍能看到实时进度）。 */
  private _logActivity: ActivityBannerRefs | null = null;
  private _taskList: HTMLElement | null = null;
  private _countLabel: HTMLElement | null = null;
  /** 英雄卡的「自动作答 / 学习时长」分段控件。 */
  private readonly _modeButtons: HTMLButtonElement[] = [];
  private _actions: HTMLElement | null = null;
  private _studyPanel: HTMLElement | null = null;
  private _studyPresets: HTMLElement | null = null;
  private _studyMinutesInput: HTMLInputElement | null = null;
  private _studyMeta: HTMLElement | null = null;
  private _studyMetaText: HTMLElement | null = null;
  private _studySelectAll: HTMLButtonElement | null = null;
  private _studyMute: HTMLInputElement | null = null;
  /** 「学习时长 + 提交」：每段挂满后自动作答并提交。 */
  private _studySubmit: HTMLInputElement | null = null;
  private _studyResume: HTMLElement | null = null;
  private _studyResumeText: HTMLElement | null = null;
  private _studyStart: HTMLButtonElement | null = null;
  private _studyStartLabel: HTMLElement | null = null;
  private _studyCurrent: HTMLButtonElement | null = null;
  private _studyActions: HTMLElement | null = null;
  private _studyRunActions: HTMLElement | null = null;
  private _studyPause: HTMLButtonElement | null = null;
  private _studySkip: HTMLButtonElement | null = null;
  private _logView: HTMLElement | null = null;
  private _apiStatus: HTMLElement | null = null;
  /** 「拉取模型清单」成功后出现的动态模型下拉框及其整行容器。 */
  private _modelList: HTMLSelectElement | null = null;
  private _modelListRow: HTMLElement | null = null;
  private _formError: HTMLElement | null = null;
  private _formNote: HTMLElement | null = null;
  private _importBox: HTMLElement | null = null;
  private _importArea: HTMLTextAreaElement | null = null;
  private _toast: HTMLElement | null = null;
  private _tabButtons = new Map<WorkbenchTab, HTMLButtonElement>();
  private _tabPanels = new Map<WorkbenchTab, HTMLElement>();

  constructor(options: WorkbenchUIOptions) {
    this._runner = options.runner;
    this._win = resolveWin(options.win);
    this._doc = resolveDoc(options.doc, this._win);
    this._storageKey = options.storageKey ?? PANEL_STORAGE_KEY;
    this._layout = this._loadLayout();

    const win = this._win;
    if (!win || !this._doc) return;
    // 严格只在顶层窗口挂载
    try {
      if (win.top !== win.self) return;
    } catch {
      return;
    }
    this._build();
    this._mounted = true;
    this._applyVisibility();
    this._collapseVisual();
    this._setTab(this._layout.activeTab, false);
    this._unsubscribe = this._runner.subscribe((snapshot) => this._render(snapshot));
    if (!this._snapshot) this._render(this._runner.snapshot());
    win.addEventListener('resize', this._onResize);
    this._clampPosition();
  }

  get mounted(): boolean {
    return this._mounted;
  }

  get host(): HTMLDivElement | null {
    return this._host;
  }

  get shadowRoot(): ShadowRoot | null {
    return this._shadow;
  }

  get layout(): PanelLayoutState {
    return { ...this._layout };
  }

  // ----------------------------------------------------------------------- //
  // 公开动作
  // ----------------------------------------------------------------------- //

  toggleVisible(): boolean {
    if (!this._mounted) return false;
    this._layout.hidden = !this._layout.hidden;
    this._applyVisibility();
    if (!this._layout.hidden && this._snapshot) this._render(this._snapshot);
    this._saveLayout();
    return !this._layout.hidden;
  }

  resetPosition(): void {
    if (!this._mounted) return;
    const fallback = this._defaultPosition();
    this._layout.x = fallback.x;
    this._layout.y = fallback.y;
    this._clampPosition();
    this._saveLayout();
    this._toastMessage('面板位置已重置', 'success');
  }

  setCollapsed(collapsed: boolean): void {
    if (!this._mounted) return;
    this._layout.collapsed = Boolean(collapsed);
    this._collapseVisual();
    if (!collapsed && this._snapshot) this._render(this._snapshot);
    this._saveLayout();
  }

  /** 注册油猴 / 脚本猫菜单命令（幂等；共 6 项高价值入口）。 */
  registerMenuCommands(): void {
    if (this._menuRegistered) return;
    this._menuRegistered = true;
    gmRegisterMenuCommand('显示 / 隐藏 U校园 AI 工作台', () => {
      this.toggleVisible();
    });
    gmRegisterMenuCommand('折叠 / 展开 U校园 AI 工作台', () => {
      this.setCollapsed(!this._layout.collapsed);
    });
    gmRegisterMenuCommand('重置工作台位置', () => {
      this.resetPosition();
    });
    gmRegisterMenuCommand('快速处理当前页', () => {
      void this._runner.quickSolve();
    });
    gmRegisterMenuCommand('清除官方答案缓存', () => {
      const cleared = this._runner.clearAnswerCache();
      this._toastMessage(cleared ? '官方答案缓存已清除' : '缓存清除失败', cleared ? 'success' : 'error');
    });
    gmRegisterMenuCommand('导出当前页面结构快照', () => {
      void this._exportStructure();
    });
  }

  exportConfigJson(): string {
    if (!this._mounted) return '';
    const config = this._collectSettings();
    const error = validateFormConfig(config);
    if (error) {
      this._showFormError(error);
      this._toastMessage(error, 'error');
      return '';
    }
    const normalized = validateConfig(config);
    const json = JSON.stringify(normalized, null, 2);
    if (this._importBox && this._importArea) {
      this._openAdvancedGroup();
      this._importBox.hidden = false;
      this._importArea.value = json;
      this._importArea.focus();
      try {
        this._importArea.select();
      } catch {
        // ignore
      }
    }
    this._downloadJson(json);
    this._toastMessage('已生成配置 JSON', 'success');
    return json;
  }

  importConfigFromJson(json: string): boolean {
    if (!this._mounted) return false;
    let imported: UserConfig;
    try {
      const parsed: unknown = JSON.parse(String(json ?? ''));
      imported = validateConfig(parsed);
    } catch (error) {
      const message = `配置 JSON 无效：${errorText(error)}`;
      this._showFormError(message);
      this._toastMessage(message, 'error');
      return false;
    }
    const message = validateFormConfig(imported);
    if (message) {
      this._showFormError(message);
      this._toastMessage(message, 'error');
      return false;
    }
    const result = this._runner.updateConfig(imported);
    if (!result.ok) {
      const error = result.error ?? '导入配置失败';
      this._showFormError(error);
      this._toastMessage(error, 'error');
      return false;
    }
    this._settingsDirty = false;
    this._syncDirtyHint();
    this._populateSettings(this._runner.snapshot().config);
    this._showFormError('');
    this._showFormNote('配置已导入并保存');
    if (this._importBox) this._importBox.hidden = true;
    this._toastMessage('配置已导入', 'success');
    return true;
  }

  destroy(): void {
    if (this._dragCleanup) {
      this._dragCleanup();
      this._dragCleanup = null;
    }
    this._win?.removeEventListener('resize', this._onResize);
    if (this._toastTimer !== null) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    this._unsubscribe?.();
    this._unsubscribe = null;
    this._host?.remove();
    this._host = null;
    this._shadow = null;
    this._panel = null;
    this._mounted = false;
  }

  // ----------------------------------------------------------------------- //
  // 构建 DOM
  // ----------------------------------------------------------------------- //

  private _el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const element = this._doc!.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  private _button(
    text: string,
    action: string,
    className = 'uph-btn',
  ): HTMLButtonElement {
    const button = this._el('button', className, text);
    button.type = 'button';
    button.dataset.action = action;
    return button;
  }

  private _build(): void {
    const doc = this._doc!;
    const existing = doc.getElementById(PANEL_HOST_ID);
    if (existing) existing.remove();

    const host = doc.createElement('div');
    host.id = PANEL_HOST_ID;
    host.toggleAttribute('data-dark', this._layout.darkMode);
    const shadow = host.attachShadow({ mode: 'open' });
    const style = doc.createElement('style');
    style.textContent = WORKBENCH_STYLES;
    shadow.appendChild(style);

    const panel = this._el('section', 'uph-panel');
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'UnipusAI-Helper 工作台');

    panel.appendChild(this._buildHeader());
    panel.appendChild(this._buildBody());

    const toast = this._el('div', 'uph-toast');
    toast.dataset.role = 'toast';
    panel.appendChild(toast);

    shadow.appendChild(panel);
    doc.documentElement.appendChild(host);

    this._host = host;
    this._shadow = shadow;
    this._panel = panel;
    this._toast = toast;

    panel.addEventListener('click', (event) => this._onClick(event));
    panel.addEventListener('input', (event) => this._onPanelsChange(event));
    panel.addEventListener('change', (event) => this._onPanelsChange(event));
    this._attachDrag();
  }

  private _buildHeader(): HTMLElement {
    const header = this._el('header', 'uph-header');
    header.dataset.role = 'drag-handle';

    const brand = this._el('div', 'uph-brand');
    brand.appendChild(this._brandIcon());
    this._brandTitle = this._el('span', 'uph-brand-title', 'UnipusAI-Helper');
    brand.appendChild(this._brandTitle);
    this._versionBadge = this._el('span', 'uph-version-badge', '');
    this._versionBadge.dataset.role = 'version-badge';
    this._versionBadge.hidden = true;
    brand.appendChild(this._versionBadge);
    brand.appendChild(this._repoLink());

    this._statusDot = this._el('span', 'uph-status-dot');
    this._statusDot.hidden = true;
    this._statusText = this._el('span', 'uph-status-text', '');
    this._statusText.hidden = true;
    this._statusSep = this._el('span', 'uph-brand-sep', '·');
    this._statusSep.hidden = true;
    this._progressText = this._el('span', 'uph-progress-text', '');
    this._progressText.hidden = true;
    const status = this._el('div', 'uph-header-status');
    status.append(
      this._statusDot,
      this._statusText,
      this._statusSep,
      this._progressText,
    );
    header.append(brand, status);

    const meta = this._el('div', 'uph-header-meta');
    const collapseBtn = this._button('−', 'collapse', 'uph-icon-btn is-collapse');
    collapseBtn.title = '折叠';
    collapseBtn.setAttribute('aria-label', '折叠工作台');
    this._collapseBtn = collapseBtn;
    const hideBtn = this._button('×', 'hide', 'uph-icon-btn is-hide');
    hideBtn.title = '隐藏工作台';
    hideBtn.setAttribute('aria-label', '隐藏工作台');
    this._hideBtn = hideBtn;
    meta.append(collapseBtn, hideBtn);
    header.appendChild(meta);

    return header;
  }

  /** 标题旁的 GitHub 徽标链接：图标 + 「Github仓库」（零 `innerHTML`）。 */
  private _repoLink(): HTMLAnchorElement {
    const link = this._el('a', 'uph-github-link');
    link.href = REPO_URL;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = '访问 GitHub 仓库';
    link.setAttribute('aria-label', 'GitHub 仓库');
    link.dataset.role = 'repo-link';
    link.appendChild(this._githubIcon());
    link.appendChild(this._el('span', 'uph-github-text', 'Github仓库'));
    return link;
  }

  private _githubIcon(): SVGSVGElement {
    const doc = this._doc!;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', GITHUB_ICON_PATH);
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
  }

  /**
   * 极简 SVG 图标工厂：全部走 `createElementNS`，零 `innerHTML`。
   * 默认线性（`fill: none` + `currentColor` 描边），单个 shape 可覆盖填充以做实心图标。
   */
  private _icon(
    shapes: Array<[string, Record<string, string>]>,
    className = 'uph-btn-icon',
    size = 12,
  ): SVGSVGElement {
    const doc = this._doc!;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (className) svg.setAttribute('class', className);
    for (const [tag, attrs] of shapes) {
      const node = doc.createElementNS(SVG_NS, tag);
      for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
      svg.appendChild(node);
    }
    return svg;
  }

  /** 顶部品牌 Squircle：黑曜石圆角底 + 纯白一笔 U✓ + 冰蓝点（B4）。 */
  private _brandIcon(): HTMLElement {
    const badge = this._el('span', 'uph-brand-icon');
    badge.dataset.role = 'brand-icon';
    badge.setAttribute('aria-hidden', 'true');
    badge.appendChild(
      this._icon(
        [
          [
            'path',
            {
              d: 'M5.5 7v6.2a4.8 4.8 0 0 0 4.8 4.8c2 0 3.7-1.2 4.4-3l3.8-8',
              'stroke-width': '2.8',
            },
          ],
          ['circle', { cx: '11.4', cy: '7.6', r: '1.8', fill: '#38BDF8', stroke: 'none' }],
        ],
        '',
        15,
      ),
    );
    return badge;
  }

  /** 实心小播放三角（空闲态主按钮）。 */
  private _iconPlay(): SVGSVGElement {
    return this._icon([
      ['path', { d: 'M8.5 5.2v13.6L20 12 8.5 5.2Z', fill: 'currentColor', stroke: 'none' }],
    ]);
  }

  /** 圆角小方块（忙时把播放三角换成 Stop）。 */
  private _iconStop(): SVGSVGElement {
    return this._icon([
      [
        'rect',
        {
          x: '5.5',
          y: '5.5',
          width: '13',
          height: '13',
          rx: '3',
          fill: 'currentColor',
          stroke: 'none',
        },
      ],
    ]);
  }

  private _iconZap(): SVGSVGElement {
    return this._icon([['path', { d: 'M13 2 3 14h7l-1 8 10-12h-7l1-8Z' }]]);
  }

  private _iconScan(): SVGSVGElement {
    return this._icon([
      ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
      ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
      ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
      ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }],
      ['path', { d: 'M7 12h10' }],
    ]);
  }

  private _iconLayers(): SVGSVGElement {
    return this._icon([
      ['path', { d: 'm12 2 9 5-9 5-9-5 9-5Z' }],
      ['path', { d: 'm3 12 9 5 9-5' }],
      ['path', { d: 'm3 17 9 5 9-5' }],
    ]);
  }

  private _iconCopy(): SVGSVGElement {
    return this._icon([
      ['rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }],
      ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
    ], 'uph-btn-icon', 11);
  }

  private _iconDownload(): SVGSVGElement {
    return this._icon([
      ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
      ['path', { d: 'm7 10 5 5 5-5' }],
      ['path', { d: 'M12 15V3' }],
    ], 'uph-btn-icon', 11);
  }

  private _iconCode(): SVGSVGElement {
    return this._icon([
      ['path', { d: 'm16 18 6-6-6-6' }],
      ['path', { d: 'm8 6-6 6 6 6' }],
    ], 'uph-btn-icon', 11);
  }

  private _iconTrash(): SVGSVGElement {
    return this._icon([
      ['path', { d: 'M3 6h18' }],
      ['path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
      ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }],
      ['path', { d: 'M10 11v6' }],
      ['path', { d: 'M14 11v6' }],
    ], 'uph-btn-icon', 11);
  }

  /** 图标 + 文字小按钮（文字在 span 里，`textContent` 与旧文案一致）。 */
  private _iconButton(
    text: string,
    action: string,
    className: string,
    icon: SVGSVGElement,
  ): HTMLButtonElement {
    const button = this._el('button', className);
    button.type = 'button';
    button.dataset.action = action;
    button.append(icon, this._el('span', 'uph-btn-label', text));
    return button;
  }

  /** 忙 / 闲切换时只换图标，文字始终留在 label span 里。 */
  private _setBatchIcon(stop: boolean): void {
    if (!this._batchIcon || this._batchBtn?.classList.contains('is-danger') === stop) return;
    const next = stop ? this._iconStop() : this._iconPlay();
    this._batchIcon.replaceWith(next);
    this._batchIcon = next;
  }

  private _buildBody(): HTMLElement {
    const body = this._el('div', 'uph-body');
    const tabs = this._el('nav', 'uph-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const tab of ['tasks', 'logs', 'settings'] as WorkbenchTab[]) {
      const button = this._el('button', 'uph-tab');
      button.type = 'button';
      button.dataset.tab = tab;
      button.setAttribute('role', 'tab');
      button.appendChild(this._el('span', 'uph-tab-label', TAB_LABELS[tab]));
      if (tab === 'tasks') {
        const count = this._el('span', 'uph-tab-count', '');
        count.dataset.role = 'tab-tasks-count';
        count.hidden = true;
        this._tabTaskCount = count;
        button.appendChild(count);
      }
      this._tabButtons.set(tab, button);
      tabs.appendChild(button);
    }
    body.appendChild(tabs);
    const tasksPanel = this._buildTasksPanel();
    const logsPanel = this._buildLogsPanel();
    const settingsPanel = this._buildSettingsPanel();
    this._tabPanels.set('tasks', tasksPanel);
    this._tabPanels.set('logs', logsPanel);
    this._tabPanels.set('settings', settingsPanel);
    body.append(tasksPanel, logsPanel, settingsPanel);
    return body;
  }

  private _buildTasksPanel(): HTMLElement {
    const panel = this._el('div', 'uph-tab-panel');
    panel.dataset.panel = 'tasks';

    // ---- 英雄卡：模式分段控件 + 整行主按钮 + 并排次级按钮 + 三指标条 ------ //
    const hero = this._el('div', 'uph-hero-card');
    hero.appendChild(this._buildModeSwitch());
    const actions = this._el('div', 'uph-actions');
    this._actions = actions;
    const batch = this._el('button', 'uph-btn');
    batch.type = 'button';
    batch.dataset.action = 'batch';
    const batchIcon = this._iconPlay();
    const batchLabel = this._el('span', 'uph-btn-label', '批量处理勾选');
    batch.append(batchIcon, batchLabel);
    this._batchBtn = batch;
    this._batchIcon = batchIcon;
    this._batchLabel = batchLabel;
    actions.append(
      batch,
      this._iconButton('处理当前页', 'quick', 'uph-btn', this._iconZap()),
      this._iconButton('扫描全部', 'scan', 'uph-btn', this._iconScan()),
      this._iconButton('扫描本单元', 'scan-unit', 'uph-btn', this._iconLayers()),
    );
    hero.append(actions, this._buildStudyPanel(), this._buildStatsStrip());
    panel.appendChild(hero);

    // ---- 活动横幅 ---------------------------------------------------------- //
    this._activity = this._createActivityBanner();
    panel.appendChild(this._activity.root);

    // ---- 筛选 / 快捷选择卡 -------------------------------------------------- //
    const filterCard = this._el('div', 'uph-filter-card');
    const filters = this._el('div', 'uph-filters');
    const search = this._el('input', 'uph-input');
    search.type = 'search';
    search.placeholder = '搜索任务 / 单元 / 章节';
    search.dataset.role = 'task-search';
    search.value = this._query;
    const statusSelect = this._el('select', 'uph-select');
    statusSelect.dataset.role = 'task-status-filter';
    for (const [value, label] of [
      ['all', '全部状态'],
      ['pending', '未完成'],
      ['doing', '进行中'],
      ['done', '已完成'],
      ['unknown', '未知'],
    ] as const) {
      const option = this._el('option', undefined, label);
      option.value = value;
      statusSelect.appendChild(option);
    }
    statusSelect.value = this._statusFilter;
    filters.append(search, statusSelect);
    filterCard.appendChild(filters);

    const quick = this._el('div', 'uph-quick-select');
    for (const [mode, label] of [
      ['pending', '未完成必修'],
      ['required', '全部必修'],
      ['all', '全选'],
      ['none', '清空'],
    ] as const) {
      const button = this._button(label, 'select', 'uph-btn is-ghost is-small');
      button.dataset.select = mode;
      quick.appendChild(button);
    }
    const excludeLabel = this._el('label', 'uph-check');
    const exclude = this._el('input');
    exclude.type = 'checkbox';
    exclude.dataset.role = 'exclude-ungraded';
    excludeLabel.append(exclude, this._el('span', undefined, '排除不计分'));
    quick.appendChild(excludeLabel);
    const excludeDateLabel = this._el('label', 'uph-check');
    excludeDateLabel.title = '超出学习日期（已截止或未开放）的任务不显示且不参与学习';
    const excludeDate = this._el('input');
    excludeDate.type = 'checkbox';
    excludeDate.dataset.role = 'exclude-out-of-date';
    excludeDateLabel.append(excludeDate, this._el('span', undefined, '排除超期'));
    quick.appendChild(excludeDateLabel);
    this._countLabel = this._el('span', 'uph-count', '已选 0 / 共 0');
    quick.appendChild(this._countLabel);
    filterCard.appendChild(quick);
    panel.appendChild(filterCard);

    this._taskList = this._el('div', 'uph-task-list');
    this._taskList.tabIndex = 0;
    panel.appendChild(this._taskList);
    return panel;
  }

  /** 英雄卡顶部的双模式分段控件（Apple Segmented Control）。 */
  private _buildModeSwitch(): HTMLElement {
    const bar = this._el('div', 'uph-mode-switch');
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '工作模式');
    for (const [mode, label] of [
      ['solve', '自动作答'],
      ['study', '学习时长'],
    ] as const) {
      const button = this._el('button', 'uph-mode-btn', label);
      button.type = 'button';
      button.dataset.workMode = mode;
      button.setAttribute('role', 'tab');
      button.classList.toggle('is-active', this._layout.workMode === mode);
      button.setAttribute('aria-selected', this._layout.workMode === mode ? 'true' : 'false');
      this._modeButtons.push(button);
      bar.appendChild(button);
    }
    return bar;
  }

  /** 学习时长面板：预设芯片 + 分钟输入 + 预览 + 上次进度 + 主/次按钮 + 运行中控制行。 */
  private _buildStudyPanel(): HTMLElement {
    const root = this._el('div', 'uph-study-panel');
    root.hidden = this._layout.workMode !== 'study';
    this._studyPanel = root;

    // ---- 预设芯片 + 自定义分钟数 ------------------------------------------ //
    const presets = this._el('div', 'uph-study-presets');
    this._studyPresets = presets;
    for (const minutes of STUDY_PRESETS) {
      const chip = this._el('button', 'uph-study-chip', `${minutes}分`);
      chip.type = 'button';
      chip.dataset.studyPreset = String(minutes);
      chip.classList.toggle('is-active', this._layout.studyMinutes === minutes);
      presets.appendChild(chip);
    }
    const inputWrap = this._el('label', 'uph-study-input-wrap');
    const minutes = this._el('input', 'uph-input');
    this._studyMinutesInput = minutes;
    minutes.type = 'number';
    minutes.min = String(STUDY_MINUTES_MIN);
    minutes.max = String(STUDY_MINUTES_MAX);
    minutes.step = '1';
    minutes.value = String(this._layout.studyMinutes);
    minutes.setAttribute('aria-label', '学习时长（分钟）');
    minutes.dataset.role = 'study-minutes';
    minutes.addEventListener('input', () => {
      const value = Math.round(minutes.valueAsNumber);
      if (Number.isFinite(value) && value > 0) {
        this._layout.studyMinutes = Math.min(
          STUDY_MINUTES_MAX,
          Math.max(STUDY_MINUTES_MIN, value),
        );
        this._saveLayout();
      }
      this._syncStudyPreview();
    });
    minutes.addEventListener('blur', () => {
      const clamped = this._liveStudyMinutes();
      if (clamped === null) return;
      // 失焦时把越界 / 小数输入回写成夹紧后的整数值（空 / 0 保持原样，交给校验提示）
      if (minutes.value.trim() !== String(clamped)) minutes.value = String(clamped);
    });
    inputWrap.append(minutes, this._el('span', 'uph-study-unit', '分钟'));
    presets.appendChild(inputWrap);
    root.appendChild(presets);

    // ---- 预览文案行（含一键全选） + 固定选项行（自动静音 / 挂满后提交） ---- //
    const meta = this._el('div', 'uph-study-meta');
    this._studyMeta = meta;
    const metaRow = this._el('div', 'uph-study-meta-row');
    this._studyMetaText = this._el('span', 'uph-study-meta-text', '');
    const selectAll = this._el(
      'button',
      'uph-btn is-ghost is-small uph-study-select-all',
      '一键全选',
    );
    selectAll.type = 'button';
    selectAll.dataset.action = 'study-select-all';
    selectAll.hidden = true;
    this._studySelectAll = selectAll;
    metaRow.append(this._studyMetaText, selectAll);

    const optionsRow = this._el('div', 'uph-study-options');
    const muteLabel = this._el('label', 'uph-check uph-study-mute');
    const mute = this._el('input');
    this._studyMute = mute;
    mute.type = 'checkbox';
    mute.dataset.role = 'study-mute';
    mute.checked = this._layout.studyMuteMedia;
    mute.addEventListener('change', () => {
      this._layout.studyMuteMedia = mute.checked;
      this._saveLayout();
    });
    muteLabel.append(mute, this._el('span', undefined, '自动静音'));
    const submitLabel = this._el('label', 'uph-check uph-study-submit');
    const submit = this._el('input');
    this._studySubmit = submit;
    submit.type = 'checkbox';
    submit.dataset.role = 'study-submit';
    submit.checked = this._layout.studySubmit;
    submit.addEventListener('change', () => {
      this._layout.studySubmit = submit.checked;
      this._saveLayout();
      this._syncStudyPreview();
    });
    submitLabel.append(submit, this._el('span', undefined, '挂满后提交'));
    optionsRow.append(muteLabel, submitLabel);
    meta.append(metaRow, optionsRow);
    root.appendChild(meta);

    // ---- 上次进度 --------------------------------------------------------- //
    const resume = this._el('div', 'uph-study-resume');
    resume.hidden = true;
    this._studyResume = resume;
    this._studyResumeText = this._el('span', 'uph-study-resume-text', '');
    const resumeBtn = this._button('继续上次', 'study-resume', 'uph-btn is-small is-primary');
    const clearBtn = this._button('×', 'study-clear', 'uph-btn is-small is-ghost');
    clearBtn.setAttribute('aria-label', '清除上次学习时长进度');
    resume.append(this._studyResumeText, resumeBtn, clearBtn);
    root.appendChild(resume);

    // ---- 主按钮 + 次级按钮 ------------------------------------------------ //
    const actions = this._el('div', 'uph-study-actions');
    this._studyActions = actions;
    const start = this._el('button', 'uph-btn is-primary is-hero');
    start.type = 'button';
    start.dataset.action = 'study-start';
    this._studyStartLabel = this._el('span', 'uph-btn-label', '开始学习时长');
    start.append(this._studyStartLabel);
    this._studyStart = start;
    const secondary = this._el('div', 'uph-study-secondary');
    const current = this._iconButton(
      '仅挂当前页',
      'study-current',
      'uph-btn',
      this._iconZap(),
    );
    current.hidden = true;
    this._studyCurrent = current;
    secondary.append(
      current,
      this._iconButton('扫描全部', 'scan', 'uph-btn', this._iconScan()),
      this._iconButton('扫描本单元', 'scan-unit', 'uph-btn', this._iconLayers()),
    );
    actions.append(start, secondary);
    root.appendChild(actions);

    // ---- 运行中控制行 ----------------------------------------------------- //
    const run = this._el('div', 'uph-study-run-actions');
    run.hidden = true;
    this._studyRunActions = run;
    const pause = this._el('button', 'uph-btn is-tinted', '暂停计时');
    pause.type = 'button';
    pause.dataset.action = 'study-pause';
    this._studyPause = pause;
    const skip = this._el('button', 'uph-btn', '跳过本题');
    skip.type = 'button';
    skip.dataset.action = 'study-skip';
    this._studySkip = skip;
    const stop = this._el('button', 'uph-btn is-danger', '停止处理');
    stop.type = 'button';
    stop.dataset.action = 'stop-running';
    run.append(pause, skip, stop);
    root.appendChild(run);

    return root;
  }

  /**
   * 分钟输入框的实时值：空 / 0 / 非数字都返回 `null`（不再回退到上次保存的分钟数），
   * 这样清空输入框时预览会提示无效、开始按钮同步禁用。
   * 输入框尚未创建（面板首次渲染前）时返回已持久化的分钟数。
   */
  private _liveStudyMinutes(): number | null {
    if (!this._studyMinutesInput) return this._layout.studyMinutes;
    const raw = this._studyMinutesInput.value.trim();
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(STUDY_MINUTES_MAX, Math.max(STUDY_MINUTES_MIN, Math.round(n)));
  }

  /** 预览文字（按 `buildStudyPlan` 的真实护栏结果计算）。 */
  private _studyPreviewText(snapshot: AppSnapshot, minutes: number): string {
    const selected = snapshot.selectedIds.length;
    if (!selected) {
      return snapshot.tasks.length
        ? '还没选择题目，可一键全选后开始学习时长'
        : '先扫描课程目录，再选择要挂时长的题目';
    }
    if (!(minutes > 0)) return '请填写有效的学习时长';
    const partition = partitionStudyTasks(snapshot.tasks, snapshot.selectedIds);
    const effective = partition.effectiveIds;
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: effective,
      totalMs: Math.round(minutes * 60_000),
      // 预览用均分（rng 固定），避免每次渲染数字乱跳
      jitterRatio: 0,
      rng: () => 0.5,
    });
    const segments = plan.segments.length;
    if (!segments) return '请选择要挂时长的题目';
    const unique = new Set(plan.segments.map((segment) => segment.taskId)).size;
    const per = formatStudyChinese(Math.round(plan.totalMs / segments));
    const skippedNote = partition.skippedElectiveCount
      ? `（跳过 ${partition.skippedElectiveCount} 项非必修）`
      : '';
    if (partition.allElective) {
      return `提醒：所选 ${effective.length} 题均为非必修，平台可能不计入时长`;
    }
    if (segments > effective.length) {
      const rounds = unique ? Math.max(1, Math.round(segments / unique)) : 1;
      return `时长较长，将分 ${rounds} 轮轮播（每段约 ${per}）${skippedNote}`;
    }
    if (segments < effective.length) {
      return `题目较多，将均匀抽取 ${unique} 题（每题约 ${per}）${skippedNote}`;
    }
    return `已选 ${effective.length} 题${skippedNote} · 每题约 ${per}（自然波动）`;
  }

  /** 输入变化时只重算预览文案（不重建列表）。 */
  private _syncStudyPreview(): void {
    const snapshot = this._snapshot ?? this._runner.snapshot();
    this._renderStudy(snapshot);
  }

  /**
   * 创建一枚活动横幅：标题 + 计数头部行、进度轨道。
   *
   * @param role 可选 `data-role`（日志页那枚用 `log-activity` 区分）。
   */
  private _createActivityBanner(role?: string): ActivityBannerRefs {
    const root = this._el('div', 'uph-activity');
    root.hidden = true;
    if (role) root.dataset.role = role;
    const head = this._el('div', 'uph-activity-head');
    const title = this._el('div', 'uph-activity-title');
    const dot = this._el('span', 'uph-activity-dot');
    title.appendChild(dot);
    const text = this._el('span', 'uph-activity-text', '');
    title.appendChild(text);
    const count = this._el('span', 'uph-activity-count', '');
    count.hidden = true;
    head.append(title, count);
    const track = this._el('div', 'uph-progress');
    const bar = this._el('div', 'uph-progress-bar');
    track.appendChild(bar);
    root.append(head, track);
    return { root, dot, title: text, count, track, bar };
  }

  /** 把同一份快照同步到任务页与日志页两枚横幅。 */
  private _renderActivity(snapshot: AppSnapshot): void {
    const plan = snapshot.study ?? null;
    const studyRunning = Boolean(snapshot.studyRunning && plan);
    const active = studyRunning || Boolean(snapshot.activeTaskTitle) || snapshot.busy;
    let text = snapshot.activeTaskTitle
      ? `正在处理：${snapshot.activeTaskTitle}`
      : `${snapshot.status}…`;
    const { completed, total } = snapshot.progress;
    let indeterminate = total <= 0 && snapshot.busy;
    let percent = total > 0 ? Math.min(100, (completed / total) * 100) : 0;
    let countText = total > 0 ? `${completed}/${total}` : '';
    if (studyRunning && plan) {
      const segment = plan.segments[plan.currentIndex] ?? null;
      const segmentRemaining = segment
        ? Math.max(0, segment.targetMs - segment.elapsedMs)
        : 0;
      const submitting = Boolean(snapshot.studySubmitting);
      const segmentPos =
        plan.kind === 'batch'
          ? ` · ${Math.min(plan.currentIndex + 1, plan.segments.length)}/${plan.segments.length}`
          : '';
      if (submitting) {
        text =
          '时长已满，正在作答提交：' +
          (snapshot.activeTaskTitle || plan.currentTitle || '当前题目');
        countText =
          `${formatStudyClock(plan.elapsedMs)} / ${formatStudyClock(plan.totalMs)}` +
          segmentPos;
      } else {
        text =
          (plan.paused ? '已暂停：' : '正在停留：') +
          (snapshot.activeTaskTitle || plan.currentTitle || '正在切换题目');
        countText =
          `${formatStudyClock(plan.elapsedMs)} / ${formatStudyClock(plan.totalMs)}` +
          ` · 本题剩 ${formatStudyClock(segmentRemaining)}` +
          segmentPos;
      }
      indeterminate = false;
      percent = Math.min(100, (plan.elapsedMs / Math.max(1, plan.totalMs)) * 100);
    }
    const paused = Boolean(studyRunning && plan?.paused);
    for (const banner of [this._activity, this._logActivity]) {
      if (!banner) continue;
      banner.root.hidden = !active;
      banner.title.textContent = text;
      banner.title.title = text;
      banner.count.textContent = countText;
      banner.count.hidden = !countText;
      banner.track.classList.toggle('is-indeterminate', indeterminate);
      banner.bar.style.width = indeterminate ? '35%' : `${percent}%`;
      banner.dot.classList.toggle('is-paused', paused);
    }
  }

  /** 3 个 KPI 指标（已选 / 待完成 / 已完成）。 */
  private _buildStatsStrip(): HTMLElement {
    const stats = this._el('div', 'uph-stats');
    stats.dataset.role = 'task-stats';
    for (const [role, label] of [
      ['selected', '已选'],
      ['pending', '待完成'],
      ['done', '已完成'],
    ] as const) {
      const tile = this._el('div', `uph-stat is-${role}`);
      tile.dataset.role = `stat-${role}`;
      const value = this._el('span', 'uph-stat-value', '0');
      const name = this._el('span', 'uph-stat-label', label);
      tile.append(value, name);
      this._stats.set(role, { tile, value });
      stats.appendChild(tile);
    }
    return stats;
  }

  private _buildLogsPanel(): HTMLElement {
    const panel = this._el('div', 'uph-tab-panel');
    panel.dataset.panel = 'logs';
    panel.hidden = true;

    // 日志页顶部的实时活动横幅（与任务页那枚完全同步）
    this._logActivity = this._createActivityBanner('log-activity');
    panel.appendChild(this._logActivity.root);

    const toolbar = this._el('div', 'uph-log-toolbar');
    const select = this._el('select', 'uph-select');
    select.dataset.role = 'log-filter';
    for (const [value, label] of [
      ['all', '全部级别'],
      ['success', '成功'],
      ['warning', '警告'],
      ['error', '错误'],
    ] as const) {
      const option = this._el('option', undefined, label);
      option.value = value;
      select.appendChild(option);
    }
    select.value = 'all';
    // 自动跳到日志页后可以就地停止，不必再切回任务页
    const stopRunning = this._iconButton(
      '停止处理',
      'stop-running',
      'uph-btn is-small is-danger',
      this._iconStop(),
    );
    stopRunning.hidden = true;
    toolbar.append(
      select,
      stopRunning,
      this._el('span', 'uph-spacer'),
      this._iconButton('复制', 'copy-logs', 'uph-btn is-small', this._iconCopy()),
      this._iconButton('导出', 'export-logs', 'uph-btn is-small', this._iconDownload()),
      this._iconButton('导出结构', 'export-structure', 'uph-btn is-small', this._iconCode()),
      this._iconButton(
        '清空',
        'clear-logs',
        'uph-btn is-small is-ghost',
        this._iconTrash(),
      ),
    );
    panel.appendChild(toolbar);

    const view = this._el('div', 'uph-log-view');
    this._logView = view;
    view.tabIndex = 0;
    view.dataset.role = 'log-view';
    const jump = this._button('↓ 回到最新', 'log-latest', 'uph-btn is-primary uph-log-latest');
    this._jumpToLatest = jump;
    jump.hidden = true;
    jump.title = '回到底部并自动跟随新日志';
    jump.addEventListener('click', () => {
      jump.hidden = true;
      view.scrollTop = view.scrollHeight;
      view.focus({ preventScroll: true });
    });
    view.addEventListener('scroll', () => {
      if (view.clientHeight) jump.hidden = view.scrollHeight - view.scrollTop - view.clientHeight <= 2;
    });
    panel.append(view, jump);
    return panel;
  }

  private _buildSettingsPanel(): HTMLElement {
    const panel = this._el('div', 'uph-tab-panel');
    panel.dataset.panel = 'settings';
    panel.hidden = true;

    const scroll = this._el('div', 'uph-settings');
    scroll.tabIndex = 0;
    this._formError = this._el('div', 'uph-form-error');
    this._formError.dataset.role = 'form-error';
    this._formError.hidden = true;
    this._formNote = this._el('div', 'uph-form-note');
    this._formNote.dataset.role = 'form-note';
    this._formNote.hidden = true;
    scroll.append(this._formError, this._formNote);

    // 大模型 API（白卡 + 内部「更多模型参数」披露行）
    const cap = this._sectionCap('大模型 API');
    const theme = this._el('label', 'uph-switch', '深色模式');
    const dark = this._el('input');
    dark.type = 'checkbox';
    dark.setAttribute('role', 'switch');
    dark.dataset.role = 'dark-mode';
    dark.checked = this._layout.darkMode;
    theme.appendChild(dark);
    cap.appendChild(theme);
    scroll.appendChild(cap);
    scroll.appendChild(this._buildApiGroup());

    // 常用作答策略（白卡）
    scroll.appendChild(this._sectionCap('常用作答策略'));
    scroll.appendChild(this._buildCommonGroup());

    // 进阶选项：4 个披露行共用一张白卡（0.5px 内缩细线分隔）
    scroll.appendChild(this._sectionCap('进阶选项'));
    const advanced = this._el('div', 'uph-group uph-group-stack');
    advanced.append(
      this._buildAnswerApiAdvancedGroup(),
      this._buildThresholdsVideoGroup(),
      this._buildSpeechGroup(),
      this._buildAdvancedGroup(),
    );
    scroll.appendChild(advanced);

    panel.appendChild(scroll);

    // 粘性底部操作栏（在滚动的 `.uph-settings` 之外）
    const footer = this._el('div', 'uph-settings-footer');
    this._dirtyHint = this._el('span', 'uph-dirty-hint', '有未保存更改');
    this._dirtyHint.dataset.role = 'dirty-hint';
    this._dirtyHint.hidden = true;
    this._discardBtn = this._button('放弃修改', 'discard-config', 'uph-btn');
    this._discardBtn.hidden = true;
    footer.append(
      this._dirtyHint,
      this._discardBtn,
      this._button('保存配置', 'save-config', 'uph-btn is-primary is-save'),
    );
    panel.appendChild(footer);
    return panel;
  }

  /** iOS 分组设置里的小节标题（大模型 API / 常用作答策略 / 进阶选项）。 */
  private _sectionCap(text: string): HTMLElement {
    return this._el('div', 'uph-section-cap', text);
  }

  private _group(group: string): HTMLElement {
    const container = this._el('div', 'uph-group');
    container.dataset.group = group;
    return container;
  }

  /** 原生 `<details>` 折叠卡（默认折叠，带标题 / 右侧徽标 / 旋转折角）。 */
  private _foldGroup(
    title: string,
    group: string,
    badgeText = '',
    className = 'uph-group is-collapsible',
  ): { details: HTMLDetailsElement; body: HTMLElement; badge: HTMLElement } {
    const details = this._el('details', className);
    details.dataset.group = group;
    const summary = this._el('summary', 'uph-group-summary');
    summary.appendChild(this._el('span', 'uph-group-title', title));
    const badge = this._el('span', 'uph-group-badge', badgeText);
    badge.hidden = !badgeText;
    summary.append(badge, this._el('span', 'uph-chevron', '›'));
    details.appendChild(summary);
    const body = this._el('div', 'uph-group-body');
    details.appendChild(body);
    return { details, body, badge };
  }

  private _field(
    group: HTMLElement,
    label: string,
    field: string,
    control: HTMLElement,
    options: { hint?: string; stacked?: boolean } = {},
  ): void {
    const row = this._el('div', `uph-field${options.stacked ? ' is-stacked' : ''}`);
    const labelEl = this._el('label', 'uph-field-label', label);
    labelEl.setAttribute('for', `uph-${field}`);
    const wrapper = this._el('div', 'uph-field-control');
    wrapper.appendChild(control);
    row.append(labelEl, wrapper);
    if (options.hint) {
      row.appendChild(this._el('div', 'uph-field-hint', options.hint));
    }
    group.appendChild(row);
  }

  private _textInput(
    field: string,
    type: 'text' | 'password' | 'number' | 'search' = 'text',
  ): HTMLInputElement {
    const input = this._el('input', 'uph-input');
    input.id = `uph-${field}`;
    input.type = type;
    input.dataset.field = field;
    if (type === 'number') input.step = 'any';
    this._fields.set(field, input);
    return input;
  }

  private _checkboxInput(field: string): HTMLInputElement {
    const input = this._el('input');
    input.id = `uph-${field}`;
    input.type = 'checkbox';
    input.dataset.field = field;
    this._fields.set(field, input);
    return input;
  }

  private _selectInput(
    field: string,
    options: ReadonlyArray<readonly [string, string]>,
  ): HTMLSelectElement {
    const select = this._el('select', 'uph-select');
    select.id = `uph-${field}`;
    select.dataset.field = field;
    for (const [value, label] of options) {
      const option = this._el('option', undefined, label);
      option.value = value;
      select.appendChild(option);
    }
    this._fields.set(field, select);
    return select;
  }

  private _secretRow(
    group: HTMLElement,
    label: string,
    field: string,
    hint?: string,
  ): void {
    const input = this._textInput(field, 'password');
    const toggle = this._button('显示', 'toggle-secret', 'uph-btn is-small is-ghost');
    toggle.dataset.target = field;
    const wrapper = this._el('div', 'uph-secret-row');
    wrapper.append(input, toggle);
    this._field(group, label, field, wrapper, hint ? { hint } : {});
  }

  private _textWithPlaceholder(
    field: string,
    placeholder: string,
    type: 'text' | 'number' = 'text',
  ): HTMLInputElement {
    const input = this._textInput(field, type);
    input.placeholder = placeholder;
    return input;
  }

  private _switchRow(
    group: HTMLElement,
    label: string,
    field: string,
    switchText: string,
    hint?: string,
  ): void {
    const input = this._checkboxInput(field);
    const wrapper = this._el('label', 'uph-switch');
    wrapper.append(input, this._el('span', undefined, switchText));
    this._field(group, label, field, wrapper, hint ? { hint } : {});
  }

  // ----------------------------------------------------------------------- //
  // Tier 1：常驻展开的核心配置
  // ----------------------------------------------------------------------- //

  private _buildApiGroup(): HTMLElement {
    const group = this._group('api');

    const presetSelect = this._el('select', 'uph-select');
    presetSelect.dataset.role = 'ai-preset';
    for (const [value, label] of [
      ['custom', '自定义 OpenAI 兼容接口'] as const,
      ...AI_PROVIDER_PRESETS.map((item) => [item.id, item.label] as const),
    ]) {
      const opt = this._el('option', undefined, label);
      opt.value = value;
      presetSelect.appendChild(opt);
    }
    const presetRow = this._el('div', 'uph-field');
    presetRow.appendChild(this._el('label', 'uph-field-label', '选择提供商'));
    const presetCtrl = this._el('div', 'uph-field-control');
    presetCtrl.appendChild(presetSelect);
    presetRow.appendChild(presetCtrl);
    group.appendChild(presetRow);

    this._field(
      group,
      '接口地址',
      'base_url',
      this._textWithPlaceholder('base_url', 'https://api.openai.com/v1'),
    );
    this._secretRow(group, 'API Key', 'api_key');
    this._field(
      group,
      '模型名称',
      'model',
      this._textWithPlaceholder('model', '填写模型 ID，或点击「拉取模型清单」选择'),
    );

    // 「拉取模型清单」成功后出现的动态下拉框（默认隐藏，避免误选旧服务商的模型）
    const modelList = this._el('select', 'uph-select');
    modelList.dataset.role = 'model-list';
    modelList.hidden = true;
    const modelListRow = this._el('div', 'uph-field');
    modelListRow.appendChild(this._el('label', 'uph-field-label', '可选模型'));
    const modelListCtrl = this._el('div', 'uph-field-control');
    modelListCtrl.appendChild(modelList);
    modelListRow.appendChild(modelListCtrl);
    modelListRow.hidden = true;
    this._modelList = modelList;
    this._modelListRow = modelListRow;
    group.appendChild(modelListRow);

    const statusRow = this._el('div', 'uph-field');
    statusRow.appendChild(this._el('label', 'uph-field-label', '接口状态'));
    const controls = this._el('div', 'uph-field-control');
    this._apiStatus = this._el('span', 'uph-api-status', '未检测');
    this._apiStatus.dataset.role = 'api-status';
    controls.append(
      this._apiStatus,
      this._button('测试接口', 'test-api', 'uph-btn is-small'),
      this._button('拉取模型清单', 'fetch-models', 'uph-btn is-small'),
    );
    statusRow.appendChild(controls);
    group.appendChild(statusRow);

    const more = this._foldGroup(
      '更多模型参数',
      'api-more',
      'Token · 温度 · 截图',
      'uph-sub-collapse',
    );
    this._field(
      more.body,
      '最大 Token',
      'max_tokens',
      this._textInput('max_tokens', 'number'),
    );
    this._field(
      more.body,
      '采样温度',
      'temperature',
      this._textInput('temperature', 'number'),
      { hint: '0–2，越高越发散' },
    );
    this._switchRow(more.body, '题目截图答题', 'screenshot', '截图辅助作答');
    group.appendChild(more.details);
    return group;
  }

  private _buildCommonGroup(): HTMLElement {
    const group = this._group('common');
    this._switchRow(
      group,
      '官方答案接口',
      'answer_api_enabled',
      '启用官方答案接口',
    );
    this._switchRow(
      group,
      '自动提交',
      'auto_submit',
      '作答完成后自动提交',
    );
    this._switchRow(
      group,
      '排除不计分',
      'exclude_ungraded',
      '扫描 / 批量时排除不计分任务',
    );
    this._switchRow(
      group,
      '排除超出学习日期',
      'exclude_out_of_date',
      '超出学习日期的任务不学习',
      '自动隐藏并跳过已过截止日期或尚未开放的单元任务',
    );
    this._switchRow(
      group,
      '词汇题录音',
      'vocab_record_enabled',
      '逐词跟读录音',
      '开启时逐词跟读录音；关闭时直接翻到最后一词（不录音）',
    );
    this._field(
      group,
      '跳过录音模式',
      'skip_record_mode',
      this._selectInput('skip_record_mode', [
        ['off', '关闭'],
        ['follow_aloud', '仅跟读'],
        ['all', '全部录音'],
      ]),
    );
    this._field(
      group,
      '目标正确率',
      'target_accuracy',
      this._textWithPlaceholder('target_accuracy', '100 或 80-90'),
      { hint: '0–100：低于目标的题会重做' },
    );
    return group;
  }

  // ----------------------------------------------------------------------- //
  // Tier 2：默认折叠的进阶配置
  // ----------------------------------------------------------------------- //

  private _buildAnswerApiAdvancedGroup(): HTMLElement {
    const folded = this._foldGroup(
      '官方答案进阶',
      'answer-api-advanced',
      '默认官方地址',
    );
    const body = folded.body;
    this._switchRow(body, '答案缓存', 'answer_api_cache', '启用答案缓存');
    this._field(
      body,
      '接口 Host',
      'answer_api_host',
      this._textWithPlaceholder('answer_api_host', '留空默认 https://ucontent.unipus.cn'),
    );
    this._secretRow(body, '签名 Secret', 'answer_api_secret');
    this._field(
      body,
      '自定义 open_id',
      'answer_api_open_id',
      this._textWithPlaceholder('answer_api_open_id', '留空自动读取登录态'),
    );
    this._field(
      body,
      '请求超时 (秒)',
      'answer_api_timeout',
      this._textInput('answer_api_timeout', 'number'),
    );
    const actions = this._el('div', 'uph-group-actions');
    actions.appendChild(
      this._button('清除答案缓存', 'clear-cache', 'uph-btn is-small is-danger'),
    );
    body.appendChild(actions);
    return folded.details;
  }

  private _buildThresholdsVideoGroup(): HTMLElement {
    const folded = this._foldGroup(
      '重做阈值与视频倍速',
      'thresholds-video',
      '',
    );
    this._thresholdBadge = folded.badge;
    this._field(
      folded.body,
      '目标分数阈值',
      'score_threshold',
      this._textInput('score_threshold', 'number'),
      { hint: '低于该分数会重做（0–100）' },
    );
    this._field(
      folded.body,
      '录音分数阈值',
      'record_score_threshold',
      this._textInput('record_score_threshold', 'number'),
    );
    this._field(
      folded.body,
      '视频播放倍速',
      'video_playback_rate',
      this._textInput('video_playback_rate', 'number'),
      { hint: '0.25–4 倍速' },
    );
    return folded.details;
  }

  private _buildSpeechGroup(): HTMLElement {
    const folded = this._foldGroup('语音识别与合成 (STT / TTS)', 'speech');
    this._speechBadge = folded.badge;
    const body = folded.body;

    const appendPlanOptions = (
      select: HTMLSelectElement,
      groups: ReadonlyArray<{ label: string; items: ReadonlyArray<readonly [string, string]> }>,
    ): void => {
      const offOpt = this._el('option', undefined, '关闭');
      offOpt.value = 'off';
      select.appendChild(offOpt);
      for (const group of groups) {
        const optgroup = this._el('optgroup');
        optgroup.label = group.label;
        for (const [value, label] of group.items) {
          const opt = this._el('option', undefined, label);
          opt.value = value;
          optgroup.appendChild(opt);
        }
        select.appendChild(optgroup);
      }
    };

    const sttPreset = this._el('select', 'uph-select');
    sttPreset.dataset.role = 'stt-preset';
    appendPlanOptions(sttPreset, [
      {
        label: '云端服务',
        items: [
          ['cloud_tencent', '腾讯云 ASR'],
          ['cloud_siliconflow', '硅基流动 SiliconFlow'],
          ['cloud_openai', 'OpenAI'],
          ['cloud_groq', 'Groq'],
          ['cloud_custom', '自定义 OpenAI 兼容'],
        ],
      },
      {
        label: '本地服务（免 Key）',
        items: [
          ['local_whisper', '本地 Whisper'],
          ['local_whisper_cpp', '本地 whisper.cpp'],
        ],
      },
    ]);
    const sttPresetRow = this._el('div', 'uph-field');
    sttPresetRow.appendChild(this._el('label', 'uph-field-label', 'STT 方案'));
    const sttPresetCtrl = this._el('div', 'uph-field-control');
    sttPresetCtrl.appendChild(sttPreset);
    sttPresetRow.appendChild(sttPresetCtrl);
    body.appendChild(sttPresetRow);

    this._field(
      body,
      'STT 地址',
      'stt_base_url',
      this._textWithPlaceholder('stt_base_url', 'https://api.example.com/v1'),
    );
    this._secretRow(body, 'STT Key', 'stt_api_key');
    this._field(
      body,
      'STT 模型',
      'stt_model',
      this._textWithPlaceholder('stt_model', 'whisper-1'),
    );
    this._field(
      body,
      '腾讯云 AppID',
      'stt_tencent_app_id',
      this._textWithPlaceholder('stt_tencent_app_id', '防盗链回退极速版时必填，如 1250000000'),
    );
    this._field(
      body,
      '腾讯云 SecretId',
      'stt_tencent_secret_id',
      this._textWithPlaceholder('stt_tencent_secret_id', 'AKID...'),
    );
    this._secretRow(body, '腾讯云 SecretKey', 'stt_tencent_secret_key');
    this._field(
      body,
      '腾讯云引擎',
      'stt_tencent_engine_type',
      this._textWithPlaceholder('stt_tencent_engine_type', '16k_en（英语）或 16k_zh'),
    );

    const ttsPreset = this._el('select', 'uph-select');
    ttsPreset.dataset.role = 'tts-preset';
    appendPlanOptions(ttsPreset, [
      {
        label: '云端服务',
        items: [
          ['cloud_siliconflow', '硅基流动 SiliconFlow'],
          ['cloud_openai', 'OpenAI'],
          ['cloud_openai_custom', '自定义 OpenAI 兼容'],
          ['cloud_custom', '自定义 HTTP'],
        ],
      },
      {
        label: '本地服务（免 Key）',
        items: [
          ['local_openai', '本地 OpenAI 兼容'],
          ['local_kokoro', '本地 Kokoro'],
        ],
      },
    ]);
    const ttsPresetRow = this._el('div', 'uph-field');
    ttsPresetRow.appendChild(this._el('label', 'uph-field-label', 'TTS 方案'));
    const ttsPresetCtrl = this._el('div', 'uph-field-control');
    ttsPresetCtrl.appendChild(ttsPreset);
    ttsPresetRow.appendChild(ttsPresetCtrl);
    body.appendChild(ttsPresetRow);

    this._field(
      body,
      'TTS 地址',
      'tts_base_url',
      this._textWithPlaceholder('tts_base_url', 'https://api.example.com/v1'),
    );
    this._field(
      body,
      '自定义 TTS 地址',
      'tts_custom_url',
      this._textWithPlaceholder('tts_custom_url', 'https://api.example.com/tts'),
    );
    this._secretRow(body, 'TTS Key', 'tts_api_key');
    this._field(
      body,
      'TTS 模型',
      'tts_model',
      this._textWithPlaceholder('tts_model', 'tts-1'),
    );
    this._field(
      body,
      'TTS 音色',
      'tts_voice',
      this._textWithPlaceholder('tts_voice', 'alloy'),
    );
    return folded.details;
  }

  private _buildAdvancedGroup(): HTMLElement {
    const folded = this._foldGroup(
      '调试与配置导入导出',
      'advanced',
      '调试 · 导入导出',
    );
    this._advancedDetails = folded.details;
    const body = folded.body;
    this._switchRow(body, '调试日志', 'debug_mode', '显示调试日志');

    const actions = this._el('div', 'uph-group-actions');
    actions.append(
      this._button('导出 JSON', 'export-config', 'uph-btn is-small'),
      this._button('导入 JSON', 'import-config', 'uph-btn is-small'),
      this._button('恢复默认', 'reset-config', 'uph-btn is-small is-danger'),
    );
    body.appendChild(actions);

    const importBox = this._el('div', 'uph-import-box');
    importBox.dataset.role = 'import-box';
    importBox.hidden = true;
    const area = this._el('textarea', 'uph-textarea');
    area.dataset.role = 'import-json';
    area.placeholder = '粘贴配置 JSON 后点击「应用导入」';
    this._importArea = area;
    const importActions = this._el('div', 'uph-group-actions');
    importActions.append(
      this._button('应用导入', 'apply-import', 'uph-btn is-primary is-small'),
      this._button('取消', 'cancel-import', 'uph-btn is-small is-ghost'),
    );
    importBox.append(area, importActions);
    this._importBox = importBox;
    body.appendChild(importBox);
    return folded.details;
  }

  // ----------------------------------------------------------------------- //
  // 渲染
  // ----------------------------------------------------------------------- //

  /** 只有真正执行任务（run / quick）才自动跳日志；扫描要留在任务页看结果。 */
  private _isExecutingTask(snapshot: AppSnapshot): boolean {
    return Boolean(
      snapshot.busy &&
        (snapshot.operation === 'run' || snapshot.operation === 'quick'),
    );
  }

  /**
   * 任务开始 → 自动跳到日志页；任务结束 → 自动回到任务页。
   * 两处跳转都不持久化，避免刷新 / 回课程目录后卡在日志页。
   */
  private _syncAutoTab(snapshot: AppSnapshot): void {
    const executing = !snapshot.studyRunning && this._isExecutingTask(snapshot);
    if (!this._wasExecutingTask && executing) {
      if (this._layout.activeTab !== 'logs') {
        this._setTab('logs', false);
        this._autoSwitchedToLogs = true;
      }
    } else if (this._wasExecutingTask && !executing) {
      if (this._autoSwitchedToLogs && this._layout.activeTab === 'logs') {
        this._setTab('tasks', false);
      }
      this._autoSwitchedToLogs = false;
    }
    this._wasExecutingTask = executing;
  }

  private _render(snapshot: AppSnapshot): void {
    if (!this._mounted) return;
    this._snapshot = snapshot;
    this._syncAutoTab(snapshot);
    if (this._layout.hidden) return;
    this._renderHeader(snapshot);
    if (this._layout.collapsed) return;
    this._renderActions(snapshot);
    const total = snapshot.tasks.length;
    const count = total ? String(total) : '';
    if (this._tabTaskCount && this._tabTaskCount.textContent !== count) {
      this._tabTaskCount.textContent = count;
      this._tabTaskCount.hidden = !total;
    }
    if (this._layout.activeTab === 'tasks') this._renderTasks(snapshot);
    this._renderStudy(snapshot);
    this._renderActivity(snapshot);
    if (this._layout.activeTab === 'logs') this._renderLogs(snapshot);
    const prev = this._settingsConfig;
    if (!this._settingsDirty && (!prev || Object.keys(snapshot.config).some(
      (key) => prev[key as keyof UserConfig] !== snapshot.config[key as keyof UserConfig],
    ))) {
      this._populateSettings(snapshot.config);
    }
    this._renderApiStatus(snapshot);
  }

  /**
   * 英雄卡的双模式渲染：分段控件高亮 + `.uph-actions` / `.uph-study-panel` 互斥。
   *
   * 学习时长运行中强制切到「学习时长」视图（不受持久化模式影响），否则用户会
   * 在作答按钮里找不到「停止计时」。
   */
  private _renderStudy(snapshot: AppSnapshot): void {
    const plan = snapshot.study ?? null;
    const running = Boolean(snapshot.studyRunning);
    const effective: WorkMode =
      this._layout.workMode === 'study' || running ? 'study' : 'solve';

    for (const button of this._modeButtons) {
      const active = button.dataset.workMode === effective;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      // 运行中（含学习时长暂停）锁定模式切换：中途换模式会丢掉「停止计时」入口
      button.disabled = Boolean(snapshot.busy || snapshot.studyRunning);
    }
    if (this._actions) this._actions.hidden = effective === 'study';
    if (!this._studyPanel) return;
    this._studyPanel.hidden = effective === 'solve';
    if (effective === 'solve') return;

    const minutes = this._liveStudyMinutes();
    const kind = String(snapshot.pageKind ?? '');
    const onPlayer = PLAYER_PAGE_KINDS.has(kind);
    const selected = snapshot.selectedIds.length;

    // 预设芯片高亮（自定义分钟数 / 无效输入时全部不高亮）
    if (this._studyPresets) {
      for (const chip of this._studyPresets.querySelectorAll<HTMLElement>('[data-study-preset]')) {
        chip.classList.toggle(
          'is-active',
          minutes !== null && Number(chip.dataset.studyPreset) === minutes,
        );
      }
    }
    if (this._studyMute) this._studyMute.checked = this._layout.studyMuteMedia;
    if (this._studySubmit) this._studySubmit.checked = this._layout.studySubmit;

    // 运行中只留一行紧凑控制
    const idle = !running;
    if (this._studyPresets) this._studyPresets.hidden = !idle;
    if (this._studyMeta) this._studyMeta.hidden = !idle;
    if (this._studyActions) this._studyActions.hidden = !idle;
    if (this._studyResume) this._studyResume.hidden = !idle || !snapshot.studyCanResume;
    if (this._studyRunActions) this._studyRunActions.hidden = idle;

    if (!idle) {
      const submitting = Boolean(snapshot.studySubmitting);
      if (this._studyPause) {
        this._studyPause.textContent = submitting
          ? '作答提交中…'
          : plan?.paused
            ? '继续计时'
            : '暂停计时';
        this._studyPause.disabled = submitting;
      }
      if (this._studySkip) {
        this._studySkip.hidden = plan?.kind === 'current' || submitting;
        this._studySkip.disabled = submitting;
      }
      return;
    }

    // 预览文案 / 一键全选
    if (this._studyMetaText) {
      const preview = this._studyPreviewText(snapshot, minutes ?? 0);
      this._studyMetaText.textContent =
        this._layout.studySubmit && minutes !== null && selected > 0
          ? `${preview} · 满后自动提交`
          : preview;
    }
    if (this._studySelectAll) {
      const showSelectAll = selected === 0 && snapshot.tasks.length > 0;
      this._studySelectAll.hidden = !showSelectAll;
      if (showSelectAll) {
        this._studySelectAll.textContent = `一键全选（${snapshot.tasks.length} 题）`;
      }
    }

    // 上次进度
    if (this._studyResumeText && snapshot.studyCanResume && plan) {
      const remaining = Math.max(0, plan.totalMs - plan.elapsedMs);
      const suffix =
        remaining <= 0 && studyHasPendingSubmit(plan)
          ? '（待作答提交）'
          : `（剩 ${formatStudyClock(remaining)}）`;
      this._studyResumeText.textContent =
        `上次进度 ${formatStudyClock(plan.elapsedMs)} / ${formatStudyClock(plan.totalMs)}${suffix}`;
    }

    // 主按钮：目录里勾了题就批量挂题，否则在播放器页上只能「仅挂当前页」
    // 分钟数无效（空 / 0）时禁用主按钮，不再静默回退到旧分钟数
    if (this._studyStart && this._studyStartLabel) {
      if (selected > 0) {
        const effectiveCount = partitionStudyTasks(snapshot.tasks, snapshot.selectedIds).effectiveIds.length;
        this._studyStartLabel.textContent =
          minutes === null
            ? '开始学习时长'
            : `开始学习时长（${minutes} 分钟 · ${effectiveCount} 题）`;
        this._studyStart.disabled =
          minutes === null ||
          snapshot.busy ||
          (kind !== 'ucloud_directory' && !onPlayer);
      } else if (onPlayer) {
        this._studyStartLabel.textContent =
          minutes === null ? '开始学习时长' : `仅挂当前页（${minutes} 分钟）`;
        this._studyStart.disabled = minutes === null || snapshot.busy;
      } else {
        this._studyStartLabel.textContent = '开始学习时长';
        this._studyStart.disabled = true;
      }
    }
    if (this._studyCurrent) this._studyCurrent.hidden = !(onPlayer && selected > 0);
    for (const button of this._studyPanel.querySelectorAll<HTMLButtonElement>(
      '[data-action="scan"], [data-action="scan-unit"], [data-action="study-current"]',
    )) {
      button.disabled =
        snapshot.busy ||
        (button.dataset.action === 'study-current' && minutes === null);
    }
  }

  private _renderHeader(snapshot: AppSnapshot): void {
    const text = snapshot.error
      ? `${snapshot.status} · ${snapshot.error}`
      : snapshot.status;
    // 空闲的「就绪」不占位：无错误且状态就是「就绪」时整行只留页面类型
    const showStatus =
      Boolean(snapshot.error) ||
      (Boolean(snapshot.status) && snapshot.status !== '就绪');
    if (this._statusText) {
      this._statusText.textContent = showStatus ? text : '';
      this._statusText.title = showStatus ? text : '';
      this._statusText.hidden = !showStatus;
    }
    if (this._statusDot) {
      this._statusDot.className = 'uph-status-dot';
      this._statusDot.hidden = !showStatus;
      if (snapshot.status === '需要检查') {
        this._statusDot.classList.add('is-error');
      } else if (snapshot.status === '等待登录') {
        this._statusDot.classList.add('is-warning');
      } else if (snapshot.status === '已停止') {
        this._statusDot.classList.add('is-idle');
      } else if (snapshot.busy || snapshot.status.startsWith('正在')) {
        this._statusDot.classList.add('is-busy');
      }
    }
    let progressLabel = '';
    if (this._progressText) {
      const plan = snapshot.study;
      if (snapshot.studyRunning && plan) {
        // 学习时长的头部进度只显示时间（折叠 / 收起时也看得到）
        progressLabel =
          `${formatStudyClock(plan.elapsedMs)}/${formatStudyClock(plan.totalMs)}`;
      } else {
        const { completed, total } = snapshot.progress;
        progressLabel = total > 0 ? `${completed}/${total}` : snapshot.busy ? '处理中' : '';
      }
      this._progressText.textContent = progressLabel;
      this._progressText.hidden = !progressLabel;
    }
    // 分隔符只在「状态」与「进度」同时可见时保留，避免尾部挂一个孤零零的 `·`
    if (this._statusSep) {
      this._statusSep.hidden = !(showStatus && Boolean(progressLabel));
    }
    if (this._brandTitle) {
      const version = String(snapshot.version ?? '').trim().replace(/^v/i, '');
      if (this._versionBadge) {
        this._versionBadge.textContent = version ? 'v' + version : '';
        this._versionBadge.hidden = !version;
      }
      this._brandTitle.title = version
        ? `UnipusAI-Helper v${version}`
        : 'UnipusAI-Helper';
    }
  }

  private _renderActions(snapshot: AppSnapshot): void {
    const panel = this._panel;
    if (!panel || !this._actions) return;
    const state = `${snapshot.busy}:${snapshot.studyRunning}:${snapshot.pageKind}:${snapshot.tasks.length > 0}`;
    if (this._actionState === state) return;
    this._actionState = state;
    const onPlayer = PLAYER_PAGE_KINDS.has(String(snapshot.pageKind ?? ''));
    const primary = onPlayer ? 'quick' : snapshot.tasks.length ? 'batch' : 'scan';
    const tinted = onPlayer ? 'batch' : 'quick';
    this._setBatchIcon(snapshot.busy);
    if (this._batchLabel) this._batchLabel.textContent = snapshot.busy ? '停止处理' : '批量处理勾选';
    for (const button of this._actions.querySelectorAll<HTMLButtonElement>('[data-action]')) {
      const action = button.dataset.action;
      const stop = snapshot.busy && action === 'batch';
      const hero = !snapshot.busy && action === primary;
      button.disabled = snapshot.busy && !stop;
      button.classList.toggle('is-danger', stop);
      button.classList.toggle('is-primary', hero);
      button.classList.toggle('is-hero', stop || hero);
      button.classList.toggle('is-tinted', !snapshot.busy && action === tinted);
    }

    // 日志页工具栏与学习时长运行控制行的「停止处理」都随忙碌态 / 学习时长显隐
    // （学习时长（含暂停）运行中必须始终能一键停下，即使 `busy` 已回落）。
    const stopVisible = Boolean(snapshot.busy || snapshot.studyRunning);
    for (const button of panel.querySelectorAll<HTMLButtonElement>(
      '[data-action="stop-running"]',
    )) {
      button.hidden = !stopVisible;
    }

    panel
      .querySelectorAll<HTMLButtonElement>('[data-select]')
      .forEach((button) => {
        button.disabled = snapshot.busy;
      });
  }

  private _visibleTasks(snapshot: AppSnapshot): CatalogTask[] {
    const query = this._query.trim().toLowerCase();
    return snapshot.tasks.filter((task) => {
      if (snapshot.excludeUngraded && task.is_scored === false) return false;
      if (snapshot.excludeOutOfDate && task.is_out_of_study_date === true) return false;
      const status = String(task.status ?? 'unknown');
      if (this._statusFilter === 'pending' && status !== 'todo') return false;
      if (this._statusFilter === 'doing' && status !== 'doing') return false;
      if (this._statusFilter === 'done' && status !== 'done') return false;
      if (this._statusFilter === 'unknown' && status !== 'unknown') return false;
      if (!query) return true;
      const haystack = [
        task.l1_title,
        task.l2_title,
        task.display,
        task.unit_label,
        task.unit_name,
        task.section,
      ]
        .map((part) => String(part ?? '').toLowerCase())
        .join(' ');
      return haystack.includes(query);
    });
  }

  private _renderTasks(snapshot: AppSnapshot): void {
    if (!this._taskList) return;
    const total = snapshot.tasks.length;
    if (this._countLabel && (total !== this._totalTasks || snapshot.selectedIds.length !== this._selected.size)) {
      this._countLabel.textContent = `已选 ${snapshot.selectedIds.length} / 共 ${snapshot.tasks.length}`;
    }
    this._renderStats(snapshot);
    const excludeInput = this._panel?.querySelector<HTMLInputElement>(
      '[data-role="exclude-ungraded"]',
    );
    if (excludeInput) excludeInput.checked = snapshot.excludeUngraded;
    const excludeDateInput = this._panel?.querySelector<HTMLInputElement>(
      '[data-role="exclude-out-of-date"]',
    );
    if (excludeDateInput) excludeDateInput.checked = Boolean(snapshot.excludeOutOfDate);

    const visible = this._visibleTasks(snapshot);
    const selected = new Set(snapshot.selectedIds);
    const active = snapshot.operation === 'run' ? snapshot.activeTaskId : '';
    const rebuild = this._totalTasks < 0 || (!visible.length && total !== this._totalTasks) ||
      visible.length !== this._visibleRows.length || visible.some((t, i) => {
        const prev = this._visibleRows[i];
        return t.id !== prev.id || t._unit_id !== prev._unit_id || t.unit_label !== prev.unit_label ||
          t.unit_name !== prev.unit_name || t.l1_title !== prev.l1_title || t.display !== prev.display ||
          t.section !== prev.section || t.l2_title !== prev.l2_title || t.is_compulsory !== prev.is_compulsory ||
          t.is_scored !== prev.is_scored || t.is_out_of_study_date !== prev.is_out_of_study_date;
      });
    this._totalTasks = total;
    if (rebuild) {
      this._visibleRows = visible.map((task) => ({ ...task }));
      this._taskRows.clear();
      this._unitUpdates = [];
      this._buildTaskList(this._visibleRows, total > 0);
    }
    for (const [i, task] of visible.entries()) {
      const id = String(task.id);
      const input = this._taskRows.get(id)!;
      const prev = this._visibleRows[i];
      if (task.status !== prev.status || task.status_text !== prev.status_text ||
          (task.session_score ?? task.score) !== (prev.session_score ?? prev.score) ||
          task.score_abnormal !== prev.score_abnormal) {
        const row = input.parentElement!;
        row.classList.remove(`is-${this._rowStatus(prev)}`);
        const status = this._rowStatus(task);
        row.classList.add(`is-${status}`);
        const side = this._buildTaskSide(task, status);
        side.classList.add('is-updated');
        row.lastElementChild!.replaceWith(side);
        // 分组与列表共享这份副本，刷新单元计数时也要看到最新状态。
        prev.status = task.status;
        prev.status_text = task.status_text;
        prev.session_score = task.session_score;
        prev.score = task.score;
        prev.score_abnormal = task.score_abnormal;
      }
      const checked = selected.has(id);
      if (rebuild || checked !== this._selected.has(id)) {
        input.checked = checked;
        input.parentElement!.classList.toggle('is-selected', checked);
      }
      if (rebuild || this._tasksBusy !== snapshot.busy) input.disabled = snapshot.busy;
      if (rebuild || (id === active) !== (id === this._activeId)) {
        input.parentElement!.classList.toggle('is-active', id === active);
      }
    }
    this._activeId = active;
    this._tasksBusy = snapshot.busy;
    this._selected = selected;
    for (const update of this._unitUpdates) update(selected, active, snapshot.busy);
  }

  private _buildTaskList(visible: CatalogTask[], filtered: boolean): void {
    const groups = this._groupByUnit(visible);
    const list = this._taskList!;
    const scrollTop = list.scrollTop;
    list.classList.toggle('is-grouped', Boolean(groups));
    if (!visible.length) {
      list.replaceChildren(this._emptyState(filtered));
      return;
    }
    list.replaceChildren(...(groups
      ? groups.map((group) => this._buildUnitGroup(group))
      : visible.map((task) => this._buildTaskRow(task, false))));
    list.scrollTop = scrollTop;
  }

  /**
   * 按单元分组（保留扫描顺序）。
   * 全部可见任务都没有单元信息时返回 `null`，保持原有的扁平列表。
   */
  private _groupByUnit(visible: CatalogTask[]): UnitGroup[] | null {
    if (!visible.some(hasUnitInfo)) return null;
    const groups = new Map<string, UnitGroup>();
    for (const task of visible) {
      const key = unitKeyOf(task);
      const label = normalizeUnitText(task.unit_label);
      const name = normalizeUnitText(task.unit_name);
      const subtitle = label && name && label !== name ? name : '';
      const group = groups.get(key);
      if (group) {
        if (!group.subtitle && subtitle) group.subtitle = subtitle;
        group.tasks.push(task);
        continue;
      }
      groups.set(key, {
        key,
        title: label || name || '未分组',
        subtitle,
        tasks: [task],
      });
    }
    return [...groups.values()];
  }

  /** 单个单元折叠卡片：全选勾选框 + 折叠按钮 + 进度摘要 + 任务行。 */
  private _buildUnitGroup(group: UnitGroup): HTMLElement {
    const wrapper = this._el('div', 'uph-unit-group');
    wrapper.dataset.unitGroup = group.key;

    const header = this._el('div', 'uph-unit-header');

    // 左：整单元全选勾选框（Apple 圆形，半选显示白色横杠）
    const checkbox = this._el('input', 'uph-unit-check');
    checkbox.type = 'checkbox';
    checkbox.dataset.unitCheck = group.key;
    checkbox.setAttribute('aria-label', `${group.title} 全选`);
    // 勾选不应触发折叠 / 展开
    checkbox.addEventListener('click', (event) => event.stopPropagation());
    header.appendChild(checkbox);

    // 中：折叠切换 + 单元标题 + 可选副标题
    const toggle = this._el('button', 'uph-unit-toggle');
    toggle.type = 'button';
    toggle.dataset.action = 'toggle-unit';
    toggle.dataset.unitKey = group.key;
    const chevron = this._el('span', 'uph-unit-chevron', '›');
    chevron.setAttribute('aria-hidden', 'true');
    const titleEl = this._el('span', 'uph-unit-title', group.title);
    titleEl.title = group.title;
    toggle.append(chevron, titleEl);
    if (group.subtitle) {
      const subEl = this._el('span', 'uph-unit-subtitle', group.subtitle);
      subEl.title = group.subtitle;
      toggle.appendChild(subEl);
    }
    header.appendChild(toggle);

    // 右：紧凑的进度 / 计数摘要
    const meta = this._el('span', 'uph-unit-meta');
    const total = group.tasks.length;
    header.appendChild(meta);
    wrapper.appendChild(header);

    const items = this._el('div', 'uph-unit-items');
    items.append(...group.tasks.map((task) => this._buildTaskRow(task, true)));
    wrapper.appendChild(items);
    const ids = group.tasks.map((task) => String(task.id));
    let lastCount = -1;
    let lastDone = -1;
    this._unitUpdates.push((selected, active, busy) => {
      const count = ids.reduce((n, id) => n + Number(selected.has(id)), 0);
      const doneCount = group.tasks.reduce((n, task) => n + Number(task.status === 'done'), 0);
      if (count !== lastCount || doneCount !== lastDone) {
        checkbox.checked = count === total;
        checkbox.indeterminate = count > 0 && count < total;
        meta.textContent = count ? `已选 ${count}/${total}` : `${doneCount}/${total}`;
        meta.className = `uph-unit-meta ${count ? 'is-selected' : doneCount === total ? 'is-done' : 'is-muted'}`;
        lastCount = count;
        lastDone = doneCount;
      }
      if (checkbox.disabled !== busy) checkbox.disabled = busy;
      const collapsed = this._collapsedUnits.has(group.key) && !this._query.trim() && !ids.includes(active);
      if (items.hidden !== collapsed || !toggle.hasAttribute('aria-expanded')) {
        toggle.setAttribute('aria-expanded', String(!collapsed));
        wrapper.classList.toggle('is-collapsed', collapsed);
        items.hidden = collapsed;
      }
    });
    return wrapper;
  }

  private _rowStatus(task: CatalogTask): string {
    const rawStatus = String(task.status ?? 'unknown');
    return rawStatus === 'todo' || rawStatus === 'doing' || rawStatus === 'done' ? rawStatus : 'unknown';
  }

  /** 单条任务行（`inUnit` 时省略重复的单元名）。 */
  private _buildTaskRow(task: CatalogTask, inUnit: boolean): HTMLElement {
    const id = String(task.id);
    const status = this._rowStatus(task);
    const row = this._el('label', `uph-task is-${status}`);
    row.dataset.taskId = id;
    // 选修 + 不计分：整行降权，让必修 / 计分任务更快跳出来
    if (!task.is_compulsory && task.is_scored === false) {
      row.classList.add('is-low-priority');
    }

    const checkbox = this._el('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.taskCheck = id;
    this._taskRows.set(id, checkbox);
    row.appendChild(checkbox);

    // 主列：①②两条轴线各自占一行，位置 / 形状 / 色系完全不重叠
    const main = this._el('div', 'uph-task-main');

    // 轴线 1：必修（蓝底实心）/ 选修（灰色描边）紧贴标题左侧
    const head = this._el('div', 'uph-task-head');
    head.appendChild(
      this._el(
        'span',
        `uph-req-badge ${task.is_compulsory ? 'is-required' : 'is-elective'}`,
        task.is_compulsory ? '必修' : '选修',
      ),
    );
    const titleText = taskTitle(task);
    const title = this._el('div', 'uph-task-title', titleText);
    title.title = titleText;
    head.appendChild(title);
    main.appendChild(head);

    // 轴线 2：计分（暖金）/ 不计分（灰色虚线）作为副标题行的前导胶囊
    const metaRow = this._el('div', 'uph-task-meta-row');
    const scoring = scoringLabel(task);
    metaRow.appendChild(
      this._el('span', `uph-task-scoring ${scoring.className}`, scoring.text),
    );
    const dateTag = studyDateLabel(task);
    if (dateTag) {
      const dateBadge = this._el('span', 'uph-task-scoring is-expired', dateTag);
      dateBadge.title = `单元学习日期：${formatStudyWindowRange(task.study_start_time, task.study_end_time)}`;
      metaRow.appendChild(dateBadge);
    }
    const subText = taskSubtitle(task, !inUnit);
    if (subText) {
      const subEl = this._el('div', 'uph-task-sub', subText);
      subEl.title = subText;
      metaRow.appendChild(subEl);
    }
    main.appendChild(metaRow);
    row.appendChild(main);

    // 轴线 3：右列只剩进度 / 得分，零竞争标签
    row.appendChild(this._buildTaskSide(task, status));
    return row;
  }

  /** 右列执行状态胶囊（得分优先，其次进度；字形前缀 + 专属色系）。 */
  private _buildTaskSide(task: CatalogTask, status: string): HTMLElement {
    const side = this._el('div', 'uph-task-side');
    const score = task.session_score ?? task.score;
    if (typeof score === 'number' && Number.isFinite(score)) {
      const abnormal = Boolean(task.score_abnormal);
      const scoreEl = this._el(
        'span',
        `uph-task-status ${abnormal ? 'is-abnormal' : 'is-score'}`,
        `${abnormal ? '⚠' : '✓'} ${score} 分`,
      );
      scoreEl.title = abnormal ? '得分异常（低于目标正确率）' : '得分';
      side.appendChild(scoreEl);
      return side;
    }
    side.appendChild(
      this._el(
        'span',
        `uph-task-status is-${status}`,
        statusPillText(task, status),
      ),
    );
    return side;
  }

  /** 3 个 KPI 指标的实时计数（全部任务，不受筛选影响）。 */
  private _renderStats(snapshot: AppSnapshot): void {
    let pending = 0;
    let done = 0;
    for (const task of snapshot.tasks) {
      const status = String(task.status ?? 'unknown');
      if (status === 'done') done += 1;
      else if (status === 'todo' || status === 'doing') pending += 1;
    }
    const counts: Record<string, number> = {
      selected: snapshot.selectedIds.length,
      pending,
      done,
    };
    for (const [role, count] of Object.entries(counts)) {
      const entry = this._stats.get(role);
      if (!entry) continue;
      if (entry.value.textContent !== String(count)) {
        const next = this._el('span', 'uph-stat-value', String(count));
        entry.value.replaceWith(next);
        entry.value = next;
      }
      entry.tile.classList.toggle('is-empty', count <= 0);
    }
  }

  /** 空状态：居中标题 + 一句话操作提示（就在纯白卡内部）。 */
  private _emptyState(filtered: boolean): HTMLElement {
    const empty = this._el('div', 'uph-empty');
    empty.appendChild(
      this._el('div', 'uph-empty-title', filtered ? '没有符合条件的任务' : '暂无任务'),
    );
    empty.appendChild(
      this._el(
        'div',
        'uph-empty-hint',
        '点击上方「扫描全部」获取课程目录，或在题目页直接点「处理当前页」',
      ),
    );
    return empty;
  }

  private _renderLogs(snapshot: AppSnapshot): void {
    if (!this._logView || !this._jumpToLatest) return;
    const logs = snapshot.logs.filter(
      (entry) => this._logFilter === 'all' || entry.level === this._logFilter,
    );
    const view = this._logView;
    if (!logs.length) {
      this._jumpToLatest.hidden = true;
      if (!view.firstChild || this._renderedLogs.length) {
        view.replaceChildren(this._el('div', 'uph-empty', '暂无日志'));
      }
      this._renderedLogs = [];
      return;
    }
    // 复用滚动窗口的重叠部分；切换课程后日志 ID 可能相同。
    const old = this._renderedLogs;
    const start = old.findIndex((entry) => entry.id === logs[0].id);
    let keep = 0;
    while (start >= 0 && keep < logs.length && start + keep < old.length) {
      const a = old[start + keep];
      const b = logs[keep];
      if (a.id !== b.id || a.level !== b.level || a.time !== b.time || a.message !== b.message) break;
      keep++;
    }
    if (keep === old.length && keep === logs.length) return;
    const follow = this._jumpToLatest.hidden;
    let previousTop = view.scrollTop;
    if (!follow && keep && start > 0) {
      // 日志达到上限后从头部淘汰，按实际行高保留当前阅读位置。
      previousTop -= (view.children[start] as HTMLElement).offsetTop - (view.firstElementChild as HTMLElement).offsetTop;
    }
    if (!keep) view.replaceChildren();
    else {
      for (let i = 0; i < start; i++) view.firstChild!.remove();
      while (view.childElementCount > keep) view.lastChild!.remove();
    }
    const added = logs.slice(keep);
    view.append(...added.map((entry) => this._logLine(entry)));
    this._renderedLogs = old.slice(start, start + keep).concat(added.map((entry) => ({ ...entry })));
    view.scrollTop = follow ? view.scrollHeight : Math.max(0, previousTop);
  }

  private _logLine(entry: LogEntry): HTMLElement {
    const line = this._el('div', 'uph-log-line');
    line.dataset.level = entry.level;
    line.appendChild(this._el('span', 'uph-log-time', entry.time || ''));
    const message = this._el('span', 'uph-log-msg', entry.message);
    line.appendChild(message);
    return line;
  }

  private _renderApiStatus(snapshot: AppSnapshot): void {
    if (!this._apiStatus) return;
    this._apiStatus.textContent = snapshot.apiStatus || '未检测';
    this._apiStatus.className = 'uph-api-status';
    if (snapshot.apiTesting) this._apiStatus.classList.add('is-testing');
    else if (snapshot.apiOk) this._apiStatus.classList.add('is-ok');
    else if (snapshot.apiFail) this._apiStatus.classList.add('is-fail');
    const testBtn = this._apiStatus.parentElement?.querySelector<HTMLButtonElement>('[data-action="test-api"]');
    if (testBtn) testBtn.disabled = snapshot.apiTesting;
  }

  // ----------------------------------------------------------------------- //
  // 设置表单
  // ----------------------------------------------------------------------- //

  private _fieldValue(field: string): string {
    const input = this._fields.get(field);
    return input ? String(input.value ?? '') : '';
  }

  private _populateSettings(config: UserConfig): void {
    this._settingsConfig = { ...config };
    this._fillSettings(config);
  }

  private _fillSettings(config: UserConfig, fields: Iterable<string> = this._fields.keys()): void {
    this._sttEnabled = Boolean(config.stt_enabled);
    this._sttEngine = (config.stt_engine ?? 'openai') as SttEngine;
    this._ttsEngine = (config.tts_engine ?? 'off') as TtsEngine;
    for (const field of fields) {
      const input = this._fields.get(field);
      if (!input) continue;
      const raw = config[field as keyof UserConfig];
      if (input.type === 'checkbox') (input as HTMLInputElement).checked = Boolean(raw);
      else input.value = String(raw ?? '');
    }
    this._renderGroupBadges(config);
    this._syncSpeechFieldVisibility();
    this._syncPresetSelections(config);
  }

  private _matchAiProvider(baseUrl: string | undefined): string {
    const url = String(baseUrl ?? '').toLowerCase();
    return AI_PROVIDER_PRESETS.find((item) => url.includes(item.match))?.id ?? 'custom';
  }

  private _syncPresetSelections(config: UserConfig): void {
    const root = this._shadow;
    if (!root) return;
    const aiSelect = root.querySelector<HTMLSelectElement>('[data-role="ai-preset"]');
    if (aiSelect) {
      aiSelect.value = this._matchAiProvider(config.base_url);
    }
    const sttSelect = root.querySelector<HTMLSelectElement>('[data-role="stt-preset"]');
    if (sttSelect) {
      const sttUrl = String(config.stt_base_url ?? '').toLowerCase();
      sttSelect.value = !config.stt_enabled
        ? 'off'
        : config.stt_engine === 'tencent'
          ? 'cloud_tencent'
          : config.stt_engine === 'local' || isLocalSpeechUrl(sttUrl)
            ? sttUrl.includes('/inference')
              ? 'local_whisper_cpp'
              : 'local_whisper'
            : sttUrl.includes('api.openai.com')
              ? 'cloud_openai'
              : sttUrl.includes('api.siliconflow.cn')
                ? 'cloud_siliconflow'
                : sttUrl.includes('api.groq.com')
                  ? 'cloud_groq'
                  : 'cloud_custom';
    }
    const ttsSelect = root.querySelector<HTMLSelectElement>('[data-role="tts-preset"]');
    if (ttsSelect) {
      const ttsUrl = String(config.tts_base_url ?? '').toLowerCase();
      const ttsModel = String(config.tts_model ?? '').toLowerCase();
      ttsSelect.value =
        config.tts_engine === 'off'
          ? 'off'
          : config.tts_engine === 'custom'
            ? 'cloud_custom'
            : config.tts_engine === 'local' || isLocalSpeechUrl(ttsUrl)
              ? ttsModel.includes('kokoro')
                ? 'local_kokoro'
                : 'local_openai'
              : ttsUrl.includes('api.openai.com')
                ? 'cloud_openai'
                : ttsUrl.includes('api.siliconflow.cn')
                  ? 'cloud_siliconflow'
                  : 'cloud_openai_custom';
    }
  }

  private _setFieldRowVisible(field: string, visible: boolean): void {
    const row = this._fields.get(field)?.closest('.uph-field') as HTMLElement | null;
    if (row) row.hidden = !visible;
  }

  private _setFieldPlaceholder(field: string, placeholder: string): void {
    const input = this._fields.get(field);
    if (input && input.tagName.toLowerCase() === 'input') {
      (input as HTMLInputElement).placeholder = placeholder;
    }
  }

  private _syncSpeechFieldVisibility(): void {
    const sttOn = this._sttEnabled;
    const isTencent = sttOn && this._sttEngine === 'tencent';
    const isSttOpenaiLike = sttOn && !isTencent;
    const isSttLocal = isSttOpenaiLike && this._sttEngine === 'local';
    for (const f of ['stt_base_url', 'stt_api_key', 'stt_model']) {
      this._setFieldRowVisible(f, isSttOpenaiLike);
    }
    for (const f of [
      'stt_tencent_app_id',
      'stt_tencent_secret_id',
      'stt_tencent_secret_key',
      'stt_tencent_engine_type',
    ]) {
      this._setFieldRowVisible(f, isTencent);
    }
    this._setFieldPlaceholder(
      'stt_base_url',
      isSttLocal ? 'http://127.0.0.1:8000/v1' : 'https://api.example.com/v1',
    );
    this._setFieldPlaceholder('stt_api_key', isSttLocal ? '可留空' : '');
    this._setFieldPlaceholder('stt_model', isSttLocal ? '可留空' : 'whisper-1');

    const isTtsLocal = this._ttsEngine === 'local';
    const isTtsBase = this._ttsEngine === 'openai' || isTtsLocal;
    const isTtsCustom = this._ttsEngine === 'custom';
    const hasTts = isTtsBase || isTtsCustom;
    this._setFieldRowVisible('tts_base_url', isTtsBase);
    this._setFieldRowVisible('tts_custom_url', isTtsCustom);
    for (const f of ['tts_api_key', 'tts_model', 'tts_voice']) {
      this._setFieldRowVisible(f, hasTts);
    }
    this._setFieldPlaceholder(
      'tts_base_url',
      isTtsLocal ? 'http://127.0.0.1:8880/v1' : 'https://api.example.com/v1',
    );
    this._setFieldPlaceholder('tts_api_key', isTtsLocal || isTtsCustom ? '可留空' : '');
  }

  /** 披露行右侧的实时摘要文案（闭合状态也能一眼看出当前配置）。 */
  private _renderGroupBadges(config: UserConfig): void {
    if (this._thresholdBadge) {
      const score = Number(config.score_threshold);
      const rate = Number(config.video_playback_rate);
      const parts = [
        Number.isFinite(score) ? `${score} 分` : '',
        Number.isFinite(rate) ? `${rate}×` : '',
      ].filter(Boolean);
      this._thresholdBadge.textContent = parts.join(' · ');
      this._thresholdBadge.hidden = !parts.length;
    }
    if (!this._speechBadge) return;
    const stt = Boolean(config.stt_enabled);
    const tts = String(config.tts_engine ?? 'off') !== 'off';
    let text = 'STT 关 · TTS 关';
    if (stt && tts) text = '已启用';
    else if (stt) text = '仅 STT';
    else if (tts) text = '仅 TTS';
    this._speechBadge.textContent = text;
    this._speechBadge.hidden = false;
    this._speechBadge.classList.toggle('is-on', stt || tts);
  }

  /** 未保存更改提示（粘性底部操作栏）。 */
  private _syncDirtyHint(): void {
    if (this._discardBtn) this._discardBtn.hidden = !this._settingsDirty;
    if (!this._dirtyHint) return;
    this._dirtyHint.hidden = !this._settingsDirty;
    this._dirtyHint.classList.toggle('is-dirty', this._settingsDirty);
  }

  /** 展开进阶折叠卡（导出 / 导入配置时自动调用）。 */
  private _openAdvancedGroup(): void {
    if (this._advancedDetails) this._advancedDetails.open = true;
  }

  private _collectSettings(): UserConfig {
    const base = this._snapshot?.config ?? DEFAULT_CONFIG;
    const config = { ...base } as unknown as Record<string, unknown>;
    config.stt_enabled = this._sttEnabled;
    config.stt_engine = this._sttEngine;
    config.tts_engine = this._ttsEngine;
    for (const [field, input] of this._fields) {
      const tag = input.tagName.toLowerCase();
      const current = config[field];
      if (tag === 'input') {
        const element = input as HTMLInputElement;
        if (element.type === 'checkbox') {
          config[field] = element.checked;
          continue;
        }
        const value = element.value.trim();
        if (element.type === 'number') {
          config[field] = value === '' ? current : Number(value);
        } else {
          config[field] = value;
        }
        continue;
      }
      config[field] = input.value;
    }
    return config as unknown as UserConfig;
  }

  private _saveSettings(): void {
    const config = this._collectSettings();
    const error = validateFormConfig(config);
    if (error) {
      this._showFormError(error);
      this._toastMessage(error, 'error');
      return;
    }
    const result = this._runner.updateConfig(config);
    if (!result.ok) {
      const message = result.error ?? '保存配置失败';
      this._showFormError(message);
      this._toastMessage(message, 'error');
      return;
    }
    this._settingsDirty = false;
    this._syncDirtyHint();
    this._showFormError('');
    this._showFormNote('配置已保存并即时生效');
    this._populateSettings(this._runner.snapshot().config);
    this._toastMessage('配置已保存', 'success');
  }

  private _resetSettings(): void {
    const result = this._runner.updateConfig({ ...DEFAULT_CONFIG });
    if (!result.ok) {
      this._showFormError(result.error ?? '恢复默认配置失败');
      this._toastMessage(result.error ?? '恢复默认配置失败', 'error');
      return;
    }
    this._settingsDirty = false;
    this._syncDirtyHint();
    this._populateSettings(this._runner.snapshot().config);
    this._showFormError('');
    this._showFormNote('已恢复默认配置');
    this._toastMessage('已恢复默认配置', 'success');
  }

  private _applyConfigPatch(patch: Partial<UserConfig>, note: string): void {
    this._fillSettings({ ...this._collectSettings(), ...patch }, Object.keys(patch));
    this._showFormError('');
    this._showFormNote(note);
  }

  private _originChanged(prevUrl: string | undefined, nextUrl: string | undefined): boolean {
    const normalize = (raw: string | undefined): string => {
      const value = String(raw ?? '').trim();
      if (!value) return '';
      try {
        return new URL(value).origin.toLowerCase();
      } catch {
        return value.toLowerCase();
      }
    };
    const prevOrigin = normalize(prevUrl);
    const nextOrigin = normalize(nextUrl);
    return !prevOrigin || !nextOrigin || prevOrigin !== nextOrigin;
  }

  private _applyAiPreset(preset: string): void {
    if (preset === 'custom') {
      const current = this._collectSettings();
      if (this._matchAiProvider(current.base_url) !== 'custom') {
        this._resetModelList();
        this._applyConfigPatch(
          { base_url: '', api_key: '', model: '' },
          '已切换为自定义 OpenAI 兼容接口，请填写接口地址、API Key 和模型名',
        );
        this._fields.get('base_url')?.focus();
      }
      return;
    }
    const item = AI_PROVIDER_PRESETS.find((entry) => entry.id === preset);
    if (!item) return;
    const current = this._collectSettings();
    const patch: Partial<UserConfig> = { base_url: item.base_url };
    if (this._originChanged(current.base_url, item.base_url)) {
      // 换服务商时旧密钥与旧模型 ID 都不能沿用，避免请求打到新域名时串号
      patch.api_key = '';
      patch.model = '';
      this._resetModelList();
    }
    this._applyConfigPatch(
      patch,
      `已填入 ${item.label} 接口地址，请填写 API Key 后点击「拉取模型清单」或手动输入模型名`,
    );
  }

  private _applySttPreset(preset: string): void {
    const map: Record<string, { patch: Partial<UserConfig>; note: string }> = {
      local_whisper: {
        patch: {
          stt_enabled: true,
          stt_engine: 'local',
          stt_base_url: 'http://127.0.0.1:8000/v1',
          stt_api_key: '',
          stt_model: 'whisper-1',
        },
        note: '已应用本地 Whisper（免 Key，按需修改地址与模型）',
      },
      local_whisper_cpp: {
        patch: {
          stt_enabled: true,
          stt_engine: 'local',
          stt_base_url: 'http://127.0.0.1:8080/inference',
          stt_api_key: '',
          stt_model: '',
        },
        note: '已应用本地 whisper.cpp（免 Key，按需修改端口）',
      },
      cloud_tencent: {
        patch: { stt_enabled: true, stt_engine: 'tencent', stt_tencent_engine_type: '16k_en' },
        note: '已切换腾讯云 ASR（请填写 AppID / SecretId / SecretKey）',
      },
      cloud_siliconflow: {
        patch: { stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://api.siliconflow.cn/v1', stt_model: 'FunAudioLLM/SenseVoiceSmall' },
        note: '已应用硅基流动 SenseVoice STT（请填写 STT Key）',
      },
      cloud_openai: {
        patch: { stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://api.openai.com/v1', stt_model: 'gpt-4o-mini-transcribe' },
        note: '已应用 OpenAI STT (gpt-4o-mini-transcribe，请填写 STT Key)',
      },
      cloud_groq: {
        patch: { stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://api.groq.com/openai/v1', stt_model: 'whisper-large-v3-turbo' },
        note: '已应用 Groq Whisper STT（请填写 STT Key）',
      },
      cloud_custom: {
        patch: { stt_enabled: true, stt_engine: 'openai', stt_base_url: '', stt_api_key: '', stt_model: '' },
        note: '已切换自定义 OpenAI 兼容 STT，请填写地址、Key 与模型',
      },
      off: {
        patch: { stt_enabled: false },
        note: '已关闭 STT',
      },
    };
    const item = map[preset];
    if (!item) return;
    const current = this._collectSettings();
    const patch: Partial<UserConfig> = { ...item.patch };
    if (
      patch.stt_api_key === undefined &&
      ((patch.stt_base_url !== undefined &&
        this._originChanged(current.stt_base_url, patch.stt_base_url)) ||
        (patch.stt_engine && patch.stt_engine !== current.stt_engine))
    ) {
      patch.stt_api_key = '';
    }
    this._applyConfigPatch(patch, item.note);
    if (preset === 'cloud_custom') {
      this._fields.get('stt_base_url')?.focus();
    }
  }

  private _applyTtsPreset(preset: string): void {
    const map: Record<string, { patch: Partial<UserConfig>; note: string }> = {
      local_openai: {
        patch: {
          tts_engine: 'local',
          tts_base_url: 'http://127.0.0.1:8000/v1',
          tts_api_key: '',
          tts_model: 'tts-1',
          tts_voice: 'alloy',
        },
        note: '已应用本地 OpenAI 兼容 TTS（免 Key，按需修改地址）',
      },
      local_kokoro: {
        patch: {
          tts_engine: 'local',
          tts_base_url: 'http://127.0.0.1:8880/v1',
          tts_api_key: '',
          tts_model: 'kokoro',
          tts_voice: 'af_heart',
        },
        note: '已应用本地 Kokoro TTS（免 Key，按需修改地址与音色）',
      },
      cloud_openai: {
        patch: { tts_engine: 'openai', tts_base_url: 'https://api.openai.com/v1', tts_model: 'gpt-4o-mini-tts', tts_voice: 'coral' },
        note: '已应用 OpenAI TTS (gpt-4o-mini-tts，请填写 TTS Key)',
      },
      cloud_siliconflow: {
        patch: { tts_engine: 'openai', tts_base_url: 'https://api.siliconflow.cn/v1', tts_model: 'FunAudioLLM/CosyVoice2-0.5B', tts_voice: 'FunAudioLLM/CosyVoice2-0.5B:alex' },
        note: '已应用硅基流动 CosyVoice TTS（请填写 TTS Key）',
      },
      cloud_openai_custom: {
        patch: { tts_engine: 'openai', tts_base_url: '', tts_api_key: '', tts_model: 'tts-1', tts_voice: 'alloy' },
        note: '已切换自定义 OpenAI 兼容 TTS，请填写地址与 Key',
      },
      cloud_custom: {
        patch: { tts_engine: 'custom' },
        note: '已切换自定义 HTTP TTS（兼容阿里云 / 火山引擎网关）',
      },
      off: {
        patch: { tts_engine: 'off' },
        note: '已关闭 TTS',
      },
    };
    const item = map[preset];
    if (!item) return;
    const current = this._collectSettings();
    const patch: Partial<UserConfig> = { ...item.patch };
    if (
      patch.tts_api_key === undefined &&
      ((patch.tts_base_url !== undefined &&
        this._originChanged(current.tts_base_url, patch.tts_base_url)) ||
        (patch.tts_engine && patch.tts_engine !== current.tts_engine))
    ) {
      patch.tts_api_key = '';
    }
    this._applyConfigPatch(patch, item.note);
    if (preset === 'cloud_openai_custom') {
      this._fields.get('tts_base_url')?.focus();
    }
  }

  private _showFormError(message: string): void {
    if (!this._formError) return;
    this._formError.textContent = String(message ?? '');
    this._formError.hidden = !message;
    if (message && this._formNote) this._formNote.hidden = true;
  }

  private _showFormNote(message: string): void {
    if (!this._formNote) return;
    this._formNote.textContent = String(message ?? '');
    this._formNote.hidden = !message;
    if (message && this._formError) this._formError.hidden = true;
  }

  // ----------------------------------------------------------------------- //
  // 事件
  // ----------------------------------------------------------------------- //

  private _onClick(event: Event): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const tabButton = target.closest<HTMLElement>('[data-tab]');
    if (tabButton) {
      const tab = tabButton.dataset.tab as WorkbenchTab | undefined;
      if (tab === 'tasks' || tab === 'logs' || tab === 'settings') {
        // 用户手动切页后不再自动把页面拽回任务页
        this._autoSwitchedToLogs = false;
        this._setTab(tab);
      }
      return;
    }

    const selectButton = target.closest<HTMLElement>('[data-select]');
    if (selectButton && this._snapshot) {
      const mode = selectButton.dataset.select as SelectTasksMode | undefined;
      if (mode === 'all' || mode === 'required' || mode === 'pending' || mode === 'none') {
        const ids = this._visibleTasks(this._snapshot).map((task) => String(task.id));
        this._runSync(() => this._runner.selectTasks(mode, ids));
      }
      return;
    }

    // 双模式分段控件
    const modeButton = target.closest<HTMLElement>('[data-work-mode]');
    if (modeButton) {
      // 运行中（含学习时长暂停）锁定切换：既看快照也看按钮实际的 disabled 态
      if (
        this._snapshot?.busy ||
        this._snapshot?.studyRunning ||
        (modeButton as HTMLButtonElement).disabled
      ) {
        return;
      }
      const mode = modeButton.dataset.workMode;
      if (mode === 'solve' || mode === 'study') {
        this._layout.workMode = mode;
        this._saveLayout();
        this._render(this._runner.snapshot());
      }
      return;
    }

    // 学习时长预设芯片
    const preset = target.closest<HTMLElement>('[data-study-preset]');
    if (preset) {
      const minutes = Number(preset.dataset.studyPreset);
      if (Number.isFinite(minutes) && minutes > 0) {
        this._layout.studyMinutes = Math.min(
          STUDY_MINUTES_MAX,
          Math.max(STUDY_MINUTES_MIN, Math.round(minutes)),
        );
        if (this._studyMinutesInput) {
          this._studyMinutesInput.value = String(this._layout.studyMinutes);
        }
        this._saveLayout();
        this._render(this._runner.snapshot());
      }
      return;
    }

    const actionEl = target.closest<HTMLElement>('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    switch (action) {
      case 'collapse':
        this.setCollapsed(!this._layout.collapsed);
        break;
      case 'hide':
        this.toggleVisible();
        break;
      case 'scan':
        void this._runAsync(() => this._runner.scan(false));
        break;
      case 'scan-unit':
        void this._runAsync(() => this._runner.scan(true));
        break;
      case 'toggle-unit': {
        const key = (actionEl as HTMLElement).dataset.unitKey ?? '';
        if (!key || !this._snapshot) break;
        if (this._collapsedUnits.has(key)) this._collapsedUnits.delete(key);
        else this._collapsedUnits.add(key);
        this._renderTasks(this._snapshot);
        break;
      }
      case 'quick':
        void this._runAsync(() => this._runner.quickSolve());
        break;
      case 'batch':
        if (this._snapshot?.busy) {
          this._runSync(() => this._runner.stop());
        } else {
          void this._runAsync(() => this._runner.startBatch());
        }
        break;
      case 'stop-running':
        this._runSync(() => this._runner.stop());
        break;
      case 'study-start': {
        const snapshot = this._snapshot;
        const runner = this._runner;
        if (!snapshot || !runner.startStudy) break;
        const minutes = this._liveStudyMinutes();
        if (minutes === null) break;
        const muteMedia = this._layout.studyMuteMedia;
        const submit = this._layout.studySubmit;
        // 未勾选「挂满后提交」时保持旧调用形态 `{ muteMedia }`，不改变既有行为
        const options = submit ? { muteMedia, submit: true } : { muteMedia };
        if (snapshot.selectedIds.length > 0) {
          const ids = [...snapshot.selectedIds];
          void this._runAsync(() => runner.startStudy!(minutes, ids, options));
        } else if (PLAYER_PAGE_KINDS.has(String(snapshot.pageKind ?? ''))) {
          void this._runAsync(() =>
            runner.startStudy!(minutes, [], { ...options, currentPageOnly: true }),
          );
        }
        break;
      }
      case 'study-current': {
        const runner = this._runner;
        if (!runner.startStudy) break;
        const minutes = this._liveStudyMinutes();
        if (minutes === null) break;
        const muteMedia = this._layout.studyMuteMedia;
        const submit = this._layout.studySubmit;
        const options = submit ? { muteMedia, submit: true } : { muteMedia };
        void this._runAsync(() =>
          runner.startStudy!(minutes, [], { ...options, currentPageOnly: true }),
        );
        break;
      }
      case 'study-resume':
        if (this._runner.resumeStudy) {
          void this._runAsync(() => this._runner.resumeStudy!());
        }
        break;
      case 'study-clear':
        this._runner.clearStudyPlan?.();
        this._render(this._runner.snapshot());
        break;
      case 'study-pause': {
        const plan = this._snapshot?.study;
        this._runner.pauseStudy?.(!plan?.paused);
        this._render(this._runner.snapshot());
        break;
      }
      case 'study-skip': {
        const runner = this._runner;
        if (!runner.skipStudyTask) break;
        this._runSync(() => runner.skipStudyTask!());
        break;
      }
      case 'study-select-all': {
        const snapshot = this._snapshot;
        if (!snapshot) break;
        const ids = snapshot.tasks.map((task) => String(task.id));
        this._runSync(() => this._runner.selectTasks('all', ids));
        break;
      }
      case 'copy-logs':
        void this._copyLogs();
        break;
      case 'export-logs':
        this._exportLogs();
        break;
      case 'export-structure':
        void this._exportStructure();
        break;
      case 'clear-logs':
        this._runner.clearLogs();
        this._render(this._runner.snapshot());
        this._toastMessage('日志已清空', 'success');
        break;
      case 'discard-config':
        this._settingsDirty = false;
        this._syncDirtyHint();
        this._resetModelList();
        this._populateSettings(this._runner.snapshot().config);
        this._showFormError('');
        this._showFormNote('');
        if (this._importArea) this._importArea.value = '';
        if (this._importBox) this._importBox.hidden = true;
        this._toast?.classList.remove('is-visible');
        break;
      case 'save-config':
        this._saveSettings();
        break;
      case 'export-config':
        this.exportConfigJson();
        break;
      case 'import-config':
        if (this._importBox) {
          this._importBox.hidden = !this._importBox.hidden;
          if (!this._importBox.hidden) {
            this._openAdvancedGroup();
            this._importArea?.focus();
          }
        }
        break;
      case 'apply-import':
        if (this._importArea) this.importConfigFromJson(this._importArea.value);
        break;
      case 'cancel-import':
        if (this._importBox) this._importBox.hidden = true;
        break;
      case 'reset-config':
        this._resetSettings();
        break;
      case 'test-api':
        void this._testApi();
        break;
      case 'fetch-models':
        void this._fetchModels();
        break;
      case 'clear-cache': {
        const cleared = this._runner.clearAnswerCache();
        this._toastMessage(
          cleared ? '答案缓存已清除' : '答案缓存未启用',
          cleared ? 'success' : 'error',
        );
        break;
      }
      case 'toggle-secret': {
        const field = (actionEl as HTMLElement).dataset.target;
        const input = field ? this._fields.get(field) : null;
        if (input && input.tagName.toLowerCase() === 'input') {
          const element = input as HTMLInputElement;
          element.type = element.type === 'password' ? 'text' : 'password';
          actionEl.textContent = element.type === 'password' ? '显示' : '隐藏';
        }
        break;
      }
      default:
        break;
    }
  }

  private _onPanelsChange(event: Event): void {
    const target = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!target || !this._snapshot) return;
    if (target.dataset.role === 'dark-mode') {
      if (event.type === 'change') {
        this._layout.darkMode = (target as HTMLInputElement).checked;
        this._host?.toggleAttribute('data-dark', this._layout.darkMode);
        this._saveLayout();
      }
      return;
    }
    if (!this._settingsDirty && target.closest('[data-panel="settings"]')) {
      this._settingsDirty = true;
      this._syncDirtyHint();
    }
    const taskCheck = target.dataset.taskCheck;
    if (taskCheck) {
      const checked = Boolean((target as HTMLInputElement).checked);
      this._runSync(() => this._runner.setSelection([taskCheck], checked));
      return;
    }
    const unitCheck = target.dataset.unitCheck;
    if (unitCheck) {
      const checked = Boolean((target as HTMLInputElement).checked);
      const ids = this._visibleTasks(this._snapshot)
        .filter((task) => unitKeyOf(task) === unitCheck)
        .map((task) => String(task.id));
      if (ids.length) {
        this._runSync(() => this._runner.setSelection(ids, checked));
      }
      return;
    }
    const role = target.dataset.role;
    if (target.tagName === 'SELECT' && event.type === 'input' && target.closest('[data-panel="settings"]')) return;
    if (role === 'task-search') {
      this._query = target.value;
      this._renderTasks(this._snapshot);
      return;
    }
    if (role === 'task-status-filter') {
      this._statusFilter = target.value;
      this._renderTasks(this._snapshot);
      return;
    }
    if (role === 'exclude-ungraded') {
      const checked = Boolean((target as HTMLInputElement).checked);
      this._runSync(() => this._runner.setExcludeUngraded(checked));
      return;
    }
    if (role === 'exclude-out-of-date') {
      const checked = Boolean((target as HTMLInputElement).checked);
      this._runSync(() => this._runner.setExcludeOutOfDate?.(checked) ?? { ok: true });
      return;
    }
    if (role === 'model-list') {
      if (target.value) this._applyConfigPatch({ model: target.value }, `已选择模型 ${target.value}`);
      return;
    }
    if (role === 'ai-preset') {
      this._applyAiPreset(target.value);
      return;
    }
    if (role === 'stt-preset') {
      if (target.value) this._applySttPreset(target.value);
      return;
    }
    if (role === 'tts-preset') {
      if (target.value) this._applyTtsPreset(target.value);
      return;
    }
    if (role === 'log-filter') {
      this._logFilter = (target.value as LogLevel | 'all') ?? 'all';
      if (this._jumpToLatest) this._jumpToLatest.hidden = true;
      this._logView?.replaceChildren();
      this._renderedLogs = [];
      this._renderLogs(this._snapshot);
    }
  }

  private _setTab(tab: WorkbenchTab, persist = true): void {
    this._layout.activeTab = tab;
    for (const [key, button] of this._tabButtons) {
      const active = key === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    }
    for (const [key, panel] of this._tabPanels) {
      panel.hidden = key !== tab;
    }
    // 自动切页由当前渲染周期接着更新，手动切页则补齐后台积累的变化。
    if (persist && this._snapshot) {
      if (tab === 'logs') this._renderLogs(this._snapshot);
      if (tab === 'tasks') this._renderTasks(this._snapshot);
    }
    if (persist) this._saveLayout();
  }

  private async _runAsync(
    action: () => Promise<RunnerActionResult>,
  ): Promise<void> {
    try {
      const result = await action();
      if (result && !result.ok && result.error) {
        this._toastMessage(result.error, 'error');
      }
    } catch (error) {
      this._toastMessage(errorText(error), 'error');
    }
    this._render(this._runner.snapshot());
  }

  private _runSync(action: () => RunnerActionResult): void {
    try {
      const result = action();
      if (result && !result.ok && result.error) {
        this._toastMessage(result.error, 'error');
      }
    } catch (error) {
      this._toastMessage(errorText(error), 'error');
    }
    this._render(this._runner.snapshot());
  }

  private async _testApi(): Promise<void> {
    if (this._apiStatus) {
      this._apiStatus.textContent = '检测中…';
      this._apiStatus.className = 'uph-api-status is-testing';
    }
    const button = this._panel?.querySelector<HTMLButtonElement>('[data-action="test-api"]');
    if (button) button.disabled = true;
    try {
      const result = await this._runner.testApiConnection();
      this._renderApiStatus(this._runner.snapshot());
      if (result.apiOk) this._toastMessage(result.apiStatus || '接口正常', 'success');
      else if (result.apiFail) this._toastMessage(result.apiStatus || '接口异常', 'error');
      else this._toastMessage(result.apiStatus || '未配置 API', 'error');
    } catch (error) {
      this._toastMessage(errorText(error), 'error');
    } finally {
      if (button) button.disabled = false;
      this._renderApiStatus(this._runner.snapshot());
    }
  }

  /** 用表单里当前填写的地址 / 密钥拉取 `/models`，成功后解锁模型下拉框。 */
  private async _fetchModels(): Promise<void> {
    const button = this._panel?.querySelector<HTMLButtonElement>('[data-action="fetch-models"]');
    const baseUrl = this._fieldValue('base_url').trim();
    if (!baseUrl) {
      this._toastMessage('请先填写接口地址', 'error');
      return;
    }
    const label = button?.textContent ?? '拉取模型清单';
    if (button) {
      button.disabled = true;
      button.textContent = '拉取中…';
    }
    try {
      const result = await this._runner.fetchApiModels?.({
        base_url: baseUrl,
        api_key: this._fieldValue('api_key'),
      });
      if (!result) {
        this._resetModelList();
        this._toastMessage('当前版本不支持拉取模型清单', 'error');
        return;
      }
      if (result.ok && result.models.length) {
        this._fillModelList(result.models);
        this._toastMessage(`已拉取 ${result.models.length} 个模型，请从下拉列表选择`, 'success');
        return;
      }
      this._resetModelList();
      this._toastMessage(result.status || '拉取模型清单失败', 'error');
    } catch (error) {
      this._resetModelList();
      this._toastMessage(errorText(error), 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = label;
      }
    }
  }

  /** 填充模型下拉框：首项为提示行，当前 `model` 命中列表时直接选中。 */
  private _fillModelList(models: readonly string[]): void {
    const select = this._modelList;
    if (!select) return;
    select.textContent = '';
    const head = this._el('option', undefined, `选择已拉取的模型（共 ${models.length} 个）...`);
    head.value = '';
    select.appendChild(head);
    for (const id of models) {
      const option = this._el('option', undefined, id);
      option.value = id;
      select.appendChild(option);
    }
    const current = this._fieldValue('model');
    select.value = models.includes(current) ? current : '';
    select.hidden = false;
    if (this._modelListRow) this._modelListRow.hidden = false;
  }

  /** 失败或切换服务商时收起模型下拉框，避免误选上一个服务商的模型。 */
  private _resetModelList(): void {
    const select = this._modelList;
    if (select) {
      select.textContent = '';
      select.hidden = true;
    }
    if (this._modelListRow) this._modelListRow.hidden = true;
  }

  private async _copyLogs(): Promise<void> {
    if (!this._snapshot) return;
    const logs = this._snapshot.logs.filter(
      (entry) => this._logFilter === 'all' || entry.level === this._logFilter,
    );
    const text = logs
      .map((entry) => `${entry.time} ${entry.message}`)
      .join('\n');
    try {
      const clipboard = this._win?.navigator?.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('当前环境不支持剪贴板');
      }
      await clipboard.writeText(text);
      this._toastMessage(`已复制 ${logs.length} 条日志`, 'success');
    } catch {
      this._toastMessage('复制失败，请手动选择日志文本', 'error');
    }
  }

  /** 导出当前保留的全部脱敏日志（UTF-8 文本）。 */
  private _exportLogs(): void {
    if (!this._snapshot) return;
    const logs = this._snapshot.logs;
    if (!logs.length) {
      this._toastMessage('暂无可导出的日志', 'error');
      return;
    }
    const fallbackDate = this._stampDate();
    const text = logs
      .map(
        (entry) =>
          `[${entry.date || fallbackDate} ${entry.time}] [${String(entry.level).toUpperCase()}] ${entry.message}`,
      )
      .join('\n');
    const ok = this._downloadFile(
      `${text}\n`,
      `unipus-logs-${this._stampCompact()}.txt`,
      'text/plain;charset=utf-8',
    );
    if (!ok) {
      this._toastMessage('导出失败，请手动选择日志文本', 'error');
      return;
    }
    this._toastMessage(`已导出 ${logs.length} 条日志`, 'success');
  }

  /** 导出当前页面结构快照（诊断 JSON）。 */
  private async _exportStructure(): Promise<void> {
    const exporter = this._runner.exportPageStructure;
    if (typeof exporter !== 'function') {
      this._toastMessage('当前运行器不支持导出页面结构', 'error');
      return;
    }
    try {
      const snapshot = await exporter.call(this._runner);
      if (!snapshot) {
        this._toastMessage('页面结构快照为空', 'error');
        return;
      }
      const json = JSON.stringify(snapshot, null, 2);
      const ok = this._downloadFile(
        json,
        `unipus-page-structure-${this._stampCompact()}.json`,
        'application/json;charset=utf-8',
      );
      if (!ok) {
        this._toastMessage('导出失败：当前环境不支持文件下载', 'error');
        return;
      }
      this._toastMessage('已导出页面结构快照', 'success');
    } catch (error) {
      this._toastMessage(`导出页面结构失败：${errorText(error)}`, 'error');
    }
  }

  private _stampDate(now = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  /** `YYYYMMDD-HHMMSS`（用于文件名）。 */
  private _stampCompact(now = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${date}-${time}`;
  }

  private _downloadFile(text: string, filename: string, mime: string): boolean {
    try {
      const urlApi = this._win?.URL ?? (typeof URL !== 'undefined' ? URL : null);
      const BlobCtor = this._win?.Blob ?? (typeof Blob !== 'undefined' ? Blob : null);
      if (!urlApi || typeof urlApi.createObjectURL !== 'function' || !BlobCtor) {
        return false;
      }
      const doc = this._doc;
      if (!doc) return false;
      const blob = new BlobCtor([text], { type: mime });
      const url = urlApi.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      doc.body?.appendChild(anchor);
      anchor.click();
      anchor.remove();
      urlApi.revokeObjectURL(url);
      return true;
    } catch {
      return false;
    }
  }

  // ----------------------------------------------------------------------- //
  // 拖拽 / 布局持久化
  // ----------------------------------------------------------------------- //

  private _loadLayout(): PanelLayoutState {
    const fallback = this._defaultPosition();
    const raw = gmGetValue<unknown>(this._storageKey, null);
    let record: Record<string, unknown> | null = null;
    if (isRecord(raw)) record = raw;
    else if (typeof raw === 'string') {
      try {
        const parsed: unknown = JSON.parse(raw);
        record = isRecord(parsed) ? parsed : null;
      } catch {
        record = null;
      }
    }
    const number = (value: unknown, fallbackValue: number): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : fallbackValue;
    const tab = record?.activeTab;
    const activeTab: WorkbenchTab =
      tab === 'logs' || tab === 'settings' || tab === 'tasks' ? tab : 'tasks';
    const workMode: WorkMode = record?.workMode === 'study' ? 'study' : 'solve';
    const minutes = number(record?.studyMinutes, DEFAULT_STUDY_MINUTES);
    const studyMinutes = Math.min(
      STUDY_MINUTES_MAX,
      Math.max(STUDY_MINUTES_MIN, Math.round(minutes)),
    );
    return {
      x: number(record?.x, fallback.x),
      y: number(record?.y, fallback.y),
      collapsed: record?.collapsed === true,
      hidden: record?.hidden === true,
      darkMode: record?.darkMode === true,
      activeTab,
      workMode,
      studyMinutes,
      studyMuteMedia: record?.studyMuteMedia !== false,
      studySubmit: record?.studySubmit === true,
    };
  }

  private _saveLayout(): void {
    gmSetValue(this._storageKey, {
      x: Math.round(this._layout.x),
      y: Math.round(this._layout.y),
      collapsed: this._layout.collapsed,
      hidden: this._layout.hidden,
      darkMode: this._layout.darkMode,
      activeTab: this._layout.activeTab,
      workMode: this._layout.workMode,
      studyMinutes: this._layout.studyMinutes,
      studyMuteMedia: this._layout.studyMuteMedia,
      studySubmit: this._layout.studySubmit,
    });
  }

  private _defaultPosition(): { x: number; y: number } {
    const viewportWidth = this._win?.innerWidth || 1024;
    const viewportHeight = this._win?.innerHeight || 768;
    // 展开态固定 400px / 折叠态 180px：估算右边缘，避免初始位置就超出视口。
    const panelWidth = Math.max(PANEL_EXPANDED_WIDTH, PANEL_COLLAPSED_WIDTH);
    const panelHeight = PANEL_EXPANDED_HEIGHT;
    return {
      x: Math.max(8, viewportWidth - panelWidth - 12),
      y: Math.max(8, Math.min(72, viewportHeight - panelHeight - 12)),
    };
  }

  private _applyVisibility(): void {
    if (!this._host) return;
    this._host.style.display = this._layout.hidden ? 'none' : '';
  }

  private _applyPosition(): void {
    if (!this._host) return;
    this._host.style.left = `${Math.round(this._layout.x)}px`;
    this._host.style.top = `${Math.round(this._layout.y)}px`;
  }

  private _collapseVisual(): void {
    if (!this._panel) return;
    this._panel.classList.toggle('is-collapsed', this._layout.collapsed);
    if (this._collapseBtn) {
      this._collapseBtn.textContent = this._layout.collapsed ? '+' : '−';
      this._collapseBtn.title = this._layout.collapsed ? '展开' : '折叠';
      this._collapseBtn.setAttribute(
        'aria-label',
        this._layout.collapsed ? '展开工作台' : '折叠工作台',
      );
    }
    if (this._hideBtn) {
      this._hideBtn.hidden = this._layout.collapsed;
    }
    // 展开 / 折叠会改变面板宽度：立刻重新钳制，保证面板完整留在可视窗口内。
    this._clampPosition();
  }

  private _measure(): { width: number; height: number } {
    const collapsed = Boolean(this._layout?.collapsed);
    const rect = this._host?.getBoundingClientRect();
    // 首次挂载 / `DOMContentLoaded` 时 `rect` 可能是 0：按展开 / 折叠的最小宽度
    // 估算，否则靠右保存的坐标会把面板右半边顶出视口。
    const width = Math.max(
      Number(rect?.width) || 0,
      collapsed ? PANEL_COLLAPSED_WIDTH : PANEL_EXPANDED_WIDTH,
    );
    const height = Math.max(
      Number(rect?.height) || 0,
      collapsed ? PANEL_COLLAPSED_HEIGHT : PANEL_EXPANDED_HEIGHT,
    );
    return {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
  }

  private _clampPosition(size = this._measure()): void {
    const { width, height } = size;
    const viewportWidth =
      this._win?.innerWidth || this._doc?.documentElement?.clientWidth || 1024;
    const viewportHeight =
      this._win?.innerHeight || this._doc?.documentElement?.clientHeight || 768;
    const maxX = Math.max(8, viewportWidth - width - 12);
    const maxY = Math.max(8, viewportHeight - height - 12);
    this._layout.x = Math.min(Math.max(8, this._layout.x), maxX);
    this._layout.y = Math.min(Math.max(8, this._layout.y), maxY);
    if (!this._dragCleanup) this._applyPosition();
  }

  private _onResize = (): void => {
    this._clampPosition();
    this._saveLayout();
  };

  private _attachDrag(): void {
    const panel = this._panel;
    const header = panel?.querySelector<HTMLElement>('[data-role="drag-handle"]');
    const win = this._win;
    if (!panel || !header || !win) return;

    const onPointerDown = (event: Event): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, input, select, textarea, a')) return;
      if (this._dragCleanup) return;
      const size = this._measure();
      const pointer = event as MouseEvent;
      const startX = Number(pointer.clientX) || 0;
      const startY = Number(pointer.clientY) || 0;
      const originX = this._layout.x;
      const originY = this._layout.y;
      let moved = false;
      let frame = 0;
      const paint = (): void => {
        frame = 0;
        if (this._host) this._host.style.transform =
          `translate3d(${this._layout.x - originX}px, ${this._layout.y - originY}px, 0)`;
      };

      const onMove = (moveEvent: Event): void => {
        const move = moveEvent as MouseEvent;
        const dx = (Number(move.clientX) || 0) - startX;
        const dy = (Number(move.clientY) || 0) - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        moved = true;
        this._layout.x = originX + dx;
        this._layout.y = originY + dy;
        this._clampPosition(size);
        if (!frame) frame = win.requestAnimationFrame(paint);
        move.preventDefault?.();
      };

      const cleanup = (): void => {
        win.removeEventListener('pointermove', onMove);
        win.removeEventListener('pointerup', onUp);
        win.removeEventListener('pointercancel', onUp);
        if (frame) win.cancelAnimationFrame(frame);
        this._dragCleanup = null;
        if (moved) {
          this._host?.style.removeProperty('transform');
          this._applyPosition();
          this._saveLayout();
        }
      };
      const onUp = (): void => {
        cleanup();
      };

      win.addEventListener('pointermove', onMove);
      win.addEventListener('pointerup', onUp);
      win.addEventListener('pointercancel', onUp);
      this._dragCleanup = cleanup;
      pointer.preventDefault?.();
    };

    header.addEventListener('pointerdown', onPointerDown);
  }

  // ----------------------------------------------------------------------- //
  // 面板内表单 / 日志筛选的即时联动
  // ----------------------------------------------------------------------- //

  private _toastMessage(
    message: string,
    variant: 'success' | 'error' = 'success',
  ): void {
    if (!this._toast) return;
    this._toast.textContent = String(message ?? '');
    this._toast.className = `uph-toast is-visible${variant === 'error' ? ' is-error' : ' is-success'}`;
    if (this._toastTimer !== null) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      if (this._toast) this._toast.className = 'uph-toast';
      this._toastTimer = null;
    }, 2400);
  }

  private _downloadJson(json: string): void {
    this._downloadFile(json, 'unipus-ai-helper-config.json', 'application/json;charset=utf-8');
  }

  /** 供调试 / 单测直接触发内部渲染（不改变状态）。 */
  refresh(): void {
    if (this._mounted) this._render(this._runner.snapshot());
  }
}
