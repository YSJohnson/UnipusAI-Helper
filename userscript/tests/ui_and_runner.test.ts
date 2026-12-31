// 运行时调度器 / Shadow DOM 工作台 / iframe 工作器回归测试（纯离线 JSDOM）。
// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiTestResult, FetchModelsResult } from '../src/api/aiClient';
import { DEFAULT_CONFIG, validateConfig } from '../src/core/config';
import {
  getGmAdapter,
  resetGmMemoryForTest,
  setGmAdapterForTest,
  type GmAdapter,
} from '../src/core/gm';
import {
  LOG_PERSIST_MAX_AGE_MS,
  LOG_PERSIST_MAX_SCOPES,
  LOG_STORAGE_KEY,
  Logger,
} from '../src/core/logger';
import {
  capturePageStructureSnapshot,
  type PageStructureSnapshot,
} from '../src/browser/domSnapshot';
import { base64UrlEncode, utf8Encode } from '../src/core/crypto';
import { AnswerCache } from '../src/api/answerApi';
import { BRIDGE_CHANNEL, FrameBridgeHost } from '../src/browser/frameBridge';
import type { OpenTaskResult } from '../src/browser/navigator';
import type {
  AppSnapshot,
  RunnerActionResult,
  RunnerOrchestratorLike,
} from '../src/engine/runner';
import { AppRunner, attachIframeWorker } from '../src/engine/runner';
import { installRouteWatcher } from '../src/engine/routeWatcher';
import { installBackgroundGuard } from '../src/browser/bootstrap';
import {
  SESSION_STORAGE_KEY,
  SessionStore,
  buildStudyPlan,
  STUDY_CURRENT_TASK_ID,
  type SelectTasksMode,
  type StudyPlan,
} from '../src/engine/sessionStore';
import { PANEL_HOST_ID, PANEL_STORAGE_KEY, WorkbenchUI } from '../src/ui/workbench';
import type { WorkbenchRunner } from '../src/ui/workbench';
import type { CatalogTask, UserConfig } from '../src/types/models';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

interface TestWindow {
  win: Window & typeof globalThis;
  doc: Document;
  dom: JSDOM;
}

function createWindow(
  html = '<!doctype html><html><body></body></html>',
  url = 'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
): TestWindow {
  const dom = new JSDOM(html, { url });
  const win = dom.window as unknown as Window & typeof globalThis;
  return { win, doc: win.document, dom };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface CapturedDownload {
  filename: string;
  text: string;
  mime: string;
}

/** 模拟 `URL.createObjectURL` + `<a download>`（零新增依赖）。 */
function stubDownloads(
  win: Window & typeof globalThis,
  sink: CapturedDownload[],
): void {
  class FakeBlob {
    readonly parts: string[];
    readonly type: string;
    constructor(parts: Array<string | ArrayBuffer>, options: { type?: string } = {}) {
      this.parts = parts.map((part) => String(part));
      this.type = options.type ?? '';
    }
  }
  let current: FakeBlob | null = null;
  const urlApi = win.URL as unknown as Record<string, unknown>;
  Object.defineProperty(urlApi, 'createObjectURL', {
    configurable: true,
    value: (blob: FakeBlob) => {
      current = blob;
      return 'blob:mock';
    },
  });
  Object.defineProperty(urlApi, 'revokeObjectURL', {
    configurable: true,
    value: () => undefined,
  });
  Object.defineProperty(win, 'Blob', { configurable: true, value: FakeBlob });
  const proto = win.HTMLAnchorElement.prototype as unknown as { click(): void };
  proto.click = function click(this: HTMLAnchorElement) {
    sink.push({
      filename: this.download,
      text: current?.parts.join('') ?? '',
      mime: current?.type ?? '',
    });
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeTask(partial: Partial<CatalogTask> = {}): CatalogTask {
  return {
    id: 'task-0',
    l1_idx: 0,
    l2_idx: -1,
    l1_title: 'Task',
    l2_title: '',
    display: 'Task',
    is_l2: false,
    is_compulsory: true,
    section: 'Section',
    status: 'todo',
    ...partial,
  };
}

function makeConfig(partial: Partial<UserConfig> = {}): UserConfig {
  return {
    ...DEFAULT_CONFIG,
    base_url: 'https://api.test/v1',
    api_key: 'sk-test',
    model: 'test-model',
    ...partial,
  };
}

function makeSnapshot(partial: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    version: '0.1',
    pageKind: 'ucloud_directory',
    status: '就绪',
    busy: false,
    operation: null,
    error: '',
    tasks: [],
    selectedIds: [],
    excludeUngraded: false,
    excludeOutOfDate: false,
    progress: { completed: 0, total: 0 },
    logs: [],
    config: makeConfig(),
    apiConfigured: true,
    apiTesting: false,
    apiStatus: '未检测',
    apiOk: false,
    apiFail: false,
    activeTaskId: '',
    activeTaskTitle: '',
    ...partial,
  };
}

function makeStudyPlan(partial: Partial<StudyPlan> = {}): StudyPlan {
  return {
    kind: 'batch',
    ids: ['task-0', 'task-1'],
    segments: [
      { taskId: 'task-0', targetMs: 600_000, elapsedMs: 240_000 },
      { taskId: 'task-1', targetMs: 600_000, elapsedMs: 0 },
    ],
    currentIndex: 0,
    totalMs: 1_200_000,
    elapsedMs: 240_000,
    paused: false,
    muteMedia: true,
    ...partial,
  };
}

/** JSDOM 构造后 `readyState` 是 `loading`，学习时长探测需要显式宣告「已就绪」。 */
function markDocumentReady(doc: Document): void {
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'complete' });
}

function linkWindows(host: TestWindow, child: TestWindow): void {
  const dispatch = (
    target: TestWindow,
    data: unknown,
    origin: string,
    source: Window,
  ): void => {
    const event = new target.win.MessageEvent('message', { data, origin });
    Object.defineProperty(event, 'source', { value: source });
    target.win.dispatchEvent(event);
  };
  const hostOrigin = host.win.location.origin;
  const childOrigin = child.win.location.origin;
  child.win.postMessage = ((data: unknown) => {
    dispatch(child, data, hostOrigin, host.win);
  }) as typeof child.win.postMessage;
  host.win.postMessage = ((data: unknown) => {
    dispatch(host, data, childOrigin, child.win);
  }) as typeof host.win.postMessage;
}

type V2Result = Awaited<ReturnType<RunnerOrchestratorLike['solveV2Task']>>;
type V3Result = Awaited<ReturnType<RunnerOrchestratorLike['solveV3InDocument']>>;

type V2CallOptions = Parameters<RunnerOrchestratorLike['solveV2Task']>[0];
type V3CallOptions = Parameters<RunnerOrchestratorLike['solveV3InDocument']>[0];

interface FakeOrchestratorOptions {
  v2?: V2Result[];
  v3?: V3Result[];
  threshold?: number;
  onCall?: (kind: 'v2' | 'v3') => void;
}

class FakeOrchestrator implements RunnerOrchestratorLike {
  v2Calls = 0;
  v3Calls = 0;
  quitCalls = 0;
  readonly v2Options: V2CallOptions[] = [];
  readonly v3Options: V3CallOptions[] = [];
  private readonly _v2: V2Result[];
  private readonly _v3: V3Result[];
  private readonly _threshold: number;
  private readonly _onCall?: FakeOrchestratorOptions['onCall'];

  constructor(options: FakeOrchestratorOptions = {}) {
    this._v2 = options.v2 ? [...options.v2] : [];
    this._v3 = options.v3 ? [...options.v3] : [];
    this._threshold = options.threshold ?? 80;
    this._onCall = options.onCall;
  }

  async solveV2Task(options: V2CallOptions = {}): Promise<V2Result> {
    this.v2Calls += 1;
    this.v2Options.push(options);
    this._onCall?.('v2');
    return (
      this._v2.shift() ?? {
        outcome: 'done',
        score: 95,
        question_types: ['SINGLE_CHOICE'],
      }
    );
  }

  async solveV3InDocument(options: V3CallOptions = {}): Promise<V3Result> {
    this.v3Calls += 1;
    this.v3Options.push(options);
    this._onCall?.('v3');
    return this._v3.shift() ?? { outcome: 'done', groups: 1 };
  }

  async solvePublishQuizInDocument(): Promise<boolean> {
    this.quitCalls += 1;
    return true;
  }

  isScoreAbnormal(score: number | null | undefined): boolean {
    return typeof score === 'number' && score < this._threshold;
  }
}

// --------------------------------------------------------------------------- //
// 假 WorkbenchRunner
// --------------------------------------------------------------------------- //

class FakeRunner implements WorkbenchRunner {
  state: AppSnapshot;
  readonly listeners = new Set<(snapshot: AppSnapshot) => void>();
  readonly calls = {
    scan: [] as boolean[],
    quick: 0,
    startBatch: 0,
    stop: 0,
    selectTasks: [] as Array<{ mode: SelectTasksMode; ids: string[] }>,
    setSelection: [] as Array<{ ids: string[]; selected: boolean }>,
    exclude: [] as boolean[],
    updateConfig: [] as Array<Partial<UserConfig>>,
    apiTests: 0,
    clearCache: 0,
    fetchModels: [] as Array<{ base_url?: string; api_key?: string }>,
    clearLogs: 0,
    startStudy: [] as Array<{
      minutes: number;
      ids: string[];
      options?: { muteMedia?: boolean; currentPageOnly?: boolean; submit?: boolean };
    }>,
    resumeStudy: 0,
    pauseStudy: [] as boolean[],
    skipStudy: 0,
    clearStudy: 0,
  };
  private _apiResolve: ((result: ApiTestResult) => void) | null = null;
  failNextUpdate = '';
  /** 「拉取模型清单」的假返回（默认成功返回两个模型）。 */
  fetchModelsResult: FetchModelsResult = {
    ok: true,
    models: ['model-a', 'model-b'],
    status: '已拉取 2 个模型',
  };

  constructor(state: AppSnapshot) {
    this.state = state;
  }

  snapshot(): AppSnapshot {
    return this.state;
  }

  subscribe(listener: (snapshot: AppSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  emit(): void {
    for (const listener of [...this.listeners]) listener(this.snapshot());
  }

  async scan(currentUnitOnly = false): Promise<RunnerActionResult> {
    this.calls.scan.push(currentUnitOnly);
    return { ok: true };
  }

  async quickSolve(): Promise<RunnerActionResult> {
    this.calls.quick += 1;
    return { ok: true };
  }

  async startBatch(): Promise<RunnerActionResult> {
    this.calls.startBatch += 1;
    this.state.busy = true;
    this.state.operation = 'run';
    this.emit();
    return { ok: true };
  }

  async startStudy(
    minutes: number,
    ids: string[] = [],
    options?: { muteMedia?: boolean; currentPageOnly?: boolean; submit?: boolean },
  ): Promise<RunnerActionResult> {
    this.calls.startStudy.push({
      minutes,
      ids: [...ids],
      ...(options ? { options: { ...options } } : {}),
    });
    return { ok: true };
  }

  async resumeStudy(): Promise<RunnerActionResult> {
    this.calls.resumeStudy += 1;
    return { ok: true };
  }

  pauseStudy(paused: boolean): void {
    this.calls.pauseStudy.push(paused);
    if (this.state.study) this.state.study = { ...this.state.study, paused };
    this.emit();
  }

  skipStudyTask(): RunnerActionResult {
    this.calls.skipStudy += 1;
    return { ok: true };
  }

  clearStudyPlan(): void {
    this.calls.clearStudy += 1;
    this.state.study = null;
    this.state.studyCanResume = false;
    this.emit();
  }

  stop(): RunnerActionResult {
    this.calls.stop += 1;
    this.state.busy = false;
    this.state.operation = null;
    this.state.status = '已停止';
    this.emit();
    return { ok: true };
  }

  setSelection(ids: string[], selected: boolean): RunnerActionResult {
    this.calls.setSelection.push({ ids: [...ids], selected });
    const set = new Set(this.state.selectedIds);
    for (const id of ids) {
      const task = this.state.tasks.find((item) => String(item.id) === id);
      if (selected) {
        if (
          task &&
          !(this.state.excludeUngraded && task.is_scored === false)
        ) {
          set.add(id);
        }
      } else {
        set.delete(id);
      }
    }
    this.state.selectedIds = [...set];
    this.emit();
    return { ok: true };
  }

  selectTasks(mode: SelectTasksMode, ids: string[]): RunnerActionResult {
    this.calls.selectTasks.push({ mode, ids: [...ids] });
    const scope = new Set(ids);
    const selected = new Set(this.state.selectedIds);
    for (const id of scope) selected.delete(id);
    if (mode !== 'none') {
      for (const task of this.state.tasks) {
        const id = String(task.id);
        if (!scope.has(id)) continue;
        if (this.state.excludeUngraded && task.is_scored === false) continue;
        if (mode !== 'all' && !task.is_compulsory) continue;
        if (mode === 'pending' && task.status === 'done') continue;
        selected.add(id);
      }
    }
    this.state.selectedIds = [...selected];
    this.emit();
    return { ok: true };
  }

  setExcludeUngraded(enabled: boolean): RunnerActionResult {
    this.calls.exclude.push(enabled);
    this.state.excludeUngraded = enabled;
    if (enabled) {
      const dropped = new Set(
        this.state.tasks
          .filter((task) => task.is_scored === false)
          .map((task) => String(task.id)),
      );
      this.state.selectedIds = this.state.selectedIds.filter(
        (id) => !dropped.has(id),
      );
    }
    this.emit();
    return { ok: true };
  }

  setExcludeOutOfDate(enabled: boolean): RunnerActionResult {
    this.state.excludeOutOfDate = enabled;
    if (enabled) {
      const dropped = new Set(
        this.state.tasks
          .filter((task) => task.is_out_of_study_date === true)
          .map((task) => String(task.id)),
      );
      this.state.selectedIds = this.state.selectedIds.filter(
        (id) => !dropped.has(id),
      );
    }
    this.emit();
    return { ok: true };
  }

  updateConfig(partial: Partial<UserConfig>): RunnerActionResult {
    this.calls.updateConfig.push({ ...partial });
    if (this.failNextUpdate) {
      const error = this.failNextUpdate;
      this.failNextUpdate = '';
      return { ok: false, error };
    }
    this.state.config = validateConfig({ ...this.state.config, ...partial });
    this.emit();
    return { ok: true };
  }

  testApiConnection(): Promise<ApiTestResult> {
    this.calls.apiTests += 1;
    this.state.apiTesting = true;
    this.state.apiStatus = '检测中…';
    this.emit();
    return new Promise((resolve) => {
      this._apiResolve = (result) => {
        this.state.apiTesting = false;
        this.state.apiOk = result.apiOk;
        this.state.apiFail = result.apiFail;
        this.state.apiStatus = result.apiStatus;
        this.emit();
        resolve(result);
      };
    });
  }

  async fetchApiModels(overrides?: {
    base_url?: string;
    api_key?: string;
  }): Promise<FetchModelsResult> {
    this.calls.fetchModels.push({ ...(overrides ?? {}) });
    return this.fetchModelsResult;
  }

  finishApiTest(result: ApiTestResult): void {
    this._apiResolve?.(result);
    this._apiResolve = null;
  }

  clearAnswerCache(): boolean {
    this.calls.clearCache += 1;
    return true;
  }

  clearLogs(): void {
    this.calls.clearLogs += 1;
    this.state.logs = [];
    this.emit();
  }

  /** 由测试注入：模拟 `AppRunner.exportPageStructure()`。 */
  structureSnapshot: (() => PageStructureSnapshot | null) | null = null;

  exportPageStructure(): PageStructureSnapshot | null {
    return this.structureSnapshot ? this.structureSnapshot() : null;
  }
}

// --------------------------------------------------------------------------- //
// 假 GM 适配器（菜单 / 存储）
// --------------------------------------------------------------------------- //

class FakeGmAdapter implements GmAdapter {
  readonly store = new Map<string, unknown>();
  readonly menus = new Map<string, () => void>();

  getValue<T>(key: string, fallback: T): T {
    return this.store.has(key) ? (this.store.get(key) as T) : fallback;
  }

  setValue(key: string, value: unknown): void {
    this.store.set(key, value);
  }

  deleteValue(key: string): void {
    this.store.delete(key);
  }

  listValues(): string[] {
    return [...this.store.keys()];
  }

  registerMenuCommand(name: string, callback: () => void): unknown {
    this.menus.set(name, callback);
    return this.menus.size;
  }

  request(_details: GmRequestDetails): GmRequestHandle {
    return { abort: () => undefined };
  }

  pageWindow(): (Window & typeof globalThis) | null {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// WorkbenchUI
// --------------------------------------------------------------------------- //

describe('WorkbenchUI', () => {
  let ctx: TestWindow;

  beforeEach(() => {
    resetGmMemoryForTest();
    setGmAdapterForTest(null);
    ctx = createWindow();
  });

  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  function makeTasks(): CatalogTask[] {
    return [
      makeTask({
        id: 'task-0',
        l1_title: 'Alpha 必修',
        unit_label: 'Unit 1',
        status: 'todo',
        is_compulsory: true,
        is_scored: true,
      }),
      makeTask({
        id: 'task-1',
        l1_title: 'Beta 选修',
        unit_label: 'Unit 1',
        status: 'done',
        is_compulsory: false,
        is_scored: true,
        score: 88,
      }),
      makeTask({
        id: 'task-2',
        l1_title: 'Gamma 不计分',
        unit_label: 'Unit 2',
        status: 'todo',
        is_compulsory: true,
        is_scored: false,
      }),
    ];
  }

  function mount(tasks = makeTasks()): { ui: WorkbenchUI; runner: FakeRunner; shadow: ShadowRoot } {
    const runner = new FakeRunner(
      makeSnapshot({
        tasks,
        selectedIds: ['task-0'],
        apiConfigured: true,
        apiStatus: '未检测',
        logs: [
          { id: 1, time: '10:00:00', message: '第一条日志', level: 'info' },
          { id: 2, time: '10:00:01', message: '成功了', level: 'success' },
          { id: 3, time: '10:00:02', message: '出错了', level: 'error' },
        ],
      }),
    );
    const ui = new WorkbenchUI({ runner, win: ctx.win, doc: ctx.doc });
    const host = ctx.doc.getElementById(PANEL_HOST_ID);
    return { ui, runner, shadow: host!.shadowRoot! };
  }

  it('mounts into an open shadow root with isolated styles', () => {
    const { ui, runner, shadow } = mount();
    const host = ctx.doc.getElementById(PANEL_HOST_ID);
    expect(host).toBeTruthy();
    expect(host!.shadowRoot).toBe(shadow);
    expect(shadow.querySelector('style')?.textContent).toContain(':host');
    expect(shadow.querySelector('.uph-panel')).toBeTruthy();
    expect(shadow.querySelectorAll('.uph-tab')).toHaveLength(3);
    // 宿主不会把工作台文本泄漏到页面 body
    expect(ctx.doc.body.textContent).not.toContain('UnipusAI-Helper');
    expect(ctx.doc.querySelector('#unipus-ai-helper-host')).toBe(host);
    expect(runner.listeners.size).toBe(1);
    // 双模式分段控件取代了旧的 <details class="uph-study"> 折叠卡
    expect(shadow.querySelector('.uph-study')).toBeNull();
    const modeSwitch = shadow.querySelector<HTMLElement>('.uph-mode-switch')!;
    expect(modeSwitch).toBeTruthy();
    expect(modeSwitch.closest('.uph-hero-card')).toBeTruthy();
    expect(modeSwitch.getAttribute('role')).toBe('tablist');
    const solveMode = shadow.querySelector<HTMLButtonElement>('[data-work-mode="solve"]')!;
    const studyMode = shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!;
    expect(solveMode.textContent).toBe('自动作答');
    expect(studyMode.textContent).toBe('学习时长');
    expect(solveMode.classList.contains('is-active')).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-actions')!.hidden).toBe(false);
    expect(shadow.querySelector<HTMLElement>('.uph-study-panel')!.hidden).toBe(true);
    const minutes = shadow.querySelector<HTMLInputElement>('[data-role="study-minutes"]')!;
    expect(minutes).toBeTruthy();
    expect(minutes.value).toBe('30');
    expect(minutes.closest('.uph-hero-card')).toBeTruthy();
    expect(
      [...shadow.querySelectorAll<HTMLElement>('[data-study-preset]')].map(
        (chip) => chip.dataset.studyPreset,
      ),
    ).toEqual(['15', '30', '60', '120']);
    // 旧的 <select data-role="study-scope"> 已彻底移除
    expect(shadow.querySelector('[data-role="study-scope"]')).toBeNull();
    ui.destroy();
    expect(ctx.doc.getElementById(PANEL_HOST_ID)).toBeNull();
  });

  it('switches the hero card between 自动作答 and 学习时长 modes', () => {
    const adapter = new FakeGmAdapter();
    setGmAdapterForTest(adapter);
    const { ui, shadow } = mount();
    const actions = shadow.querySelector<HTMLElement>('.uph-actions')!;
    const panel = shadow.querySelector<HTMLElement>('.uph-study-panel')!;
    const solveMode = shadow.querySelector<HTMLButtonElement>('[data-work-mode="solve"]')!;
    const studyMode = shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!;

    expect(actions.hidden).toBe(false);
    expect(panel.hidden).toBe(true);
    expect(solveMode.getAttribute('aria-selected')).toBe('true');

    studyMode.click();
    expect(ui.layout.workMode).toBe('study');
    expect(solveMode.classList.contains('is-active')).toBe(false);
    expect(studyMode.classList.contains('is-active')).toBe(true);
    expect(studyMode.getAttribute('aria-selected')).toBe('true');
    expect(actions.hidden).toBe(true);
    expect(panel.hidden).toBe(false);
    // 三指标条在两种模式下都保留
    expect(shadow.querySelector('.uph-stats')).toBeTruthy();
    expect((adapter.store.get(PANEL_STORAGE_KEY) as { workMode?: string }).workMode).toBe('study');

    solveMode.click();
    expect(ui.layout.workMode).toBe('solve');
    expect(actions.hidden).toBe(false);
    expect(panel.hidden).toBe(true);
    ui.destroy();
  });

  it('applies study presets and keeps a compact custom minute input', () => {
    const adapter = new FakeGmAdapter();
    setGmAdapterForTest(adapter);
    const { ui, shadow } = mount();
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();
    const minutes = shadow.querySelector<HTMLInputElement>('[data-role="study-minutes"]')!;
    expect(minutes.value).toBe('30');
    const chips = [...shadow.querySelectorAll<HTMLButtonElement>('[data-study-preset]')];
    expect(chips.map((chip) => chip.textContent)).toEqual(['15分', '30分', '60分', '120分']);
    expect(chips.find((chip) => chip.dataset.studyPreset === '30')!.classList.contains('is-active'))
      .toBe(true);

    chips.find((chip) => chip.dataset.studyPreset === '60')!.click();
    expect(ui.layout.studyMinutes).toBe(60);
    expect(minutes.value).toBe('60');
    expect(chips.find((chip) => chip.dataset.studyPreset === '60')!.classList.contains('is-active'))
      .toBe(true);

    minutes.value = '45';
    minutes.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(ui.layout.studyMinutes).toBe(45);
    expect(chips.every((chip) => !chip.classList.contains('is-active'))).toBe(true);

    const stored = adapter.store.get(PANEL_STORAGE_KEY) as {
      studyMinutes?: number;
      studyMuteMedia?: boolean;
    };
    expect(stored.studyMinutes).toBe(45);
    expect(stored.studyMuteMedia).toBe(true);

    const mute = shadow.querySelector<HTMLInputElement>('[data-role="study-mute"]')!;
    mute.checked = false;
    mute.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ui.layout.studyMuteMedia).toBe(false);
    ui.destroy();
  });

  it('offers 一键全选 plus an exact per-task preview in study mode', () => {
    const { ui, runner, shadow } = mount();
    runner.state.selectedIds = [];
    runner.emit();
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();

    const selectAll = shadow.querySelector<HTMLButtonElement>('[data-action="study-select-all"]')!;
    expect(selectAll.hidden).toBe(false);
    expect(selectAll.textContent).toBe(`一键全选（${runner.state.tasks.length} 题）`);
    expect(shadow.querySelector<HTMLElement>('.uph-study-meta-text')!.textContent).toBe(
      '还没选择题目，可一键全选后开始学习时长',
    );

    selectAll.click();
    expect(runner.calls.selectTasks.at(-1)?.mode).toBe('all');
    expect(runner.state.selectedIds).toHaveLength(runner.state.tasks.length);
    expect(shadow.querySelector<HTMLButtonElement>('[data-action="study-select-all"]')!.hidden)
      .toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-study-meta-text')!.textContent).toBe(
      '时长较长，将分 2 轮轮播（每段约 7分30秒）（跳过 1 项非必修）',
    );

    const primary = shadow.querySelector<HTMLButtonElement>('[data-action="study-start"]')!;
    expect(primary.querySelector('.uph-btn-label')!.textContent).toBe(
      '开始学习时长（30 分钟 · 2 题）',
    );
    expect(primary.disabled).toBe(false);
    primary.click();
    expect(runner.calls.startStudy.at(-1)?.minutes).toBe(30);
    expect(runner.calls.startStudy.at(-1)?.ids).toEqual(['task-0', 'task-1', 'task-2']);
    expect(runner.calls.startStudy.at(-1)?.options).toEqual({ muteMedia: true });
    ui.destroy();
  });

  it('offers 挂满后提交 in study mode and passes submit to the runner', () => {
    const adapter = new FakeGmAdapter();
    setGmAdapterForTest(adapter);
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();

    const submit = shadow.querySelector<HTMLInputElement>('[data-role="study-submit"]')!;
    expect(submit).toBeTruthy();
    expect(submit.checked).toBe(false);
    expect(submit.closest('.uph-study-meta')).toBeTruthy();

    // 默认不勾选：调用形态保持 `{ muteMedia }`，不改变旧行为
    shadow.querySelector<HTMLButtonElement>('[data-action="study-start"]')!.click();
    expect(runner.calls.startStudy.at(-1)?.options).toEqual({ muteMedia: true });

    submit.checked = true;
    submit.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ui.layout.studySubmit).toBe(true);
    expect((adapter.store.get(PANEL_STORAGE_KEY) as { studySubmit?: boolean }).studySubmit).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-study-meta-text')!.textContent).toContain(
      '满后自动提交',
    );

    shadow.querySelector<HTMLButtonElement>('[data-action="study-start"]')!.click();
    expect(runner.calls.startStudy.at(-1)?.options).toEqual({ muteMedia: true, submit: true });

    // 仅挂当前页同样带上 submit
    runner.state.selectedIds = [];
    runner.state.pageKind = 'player_v2';
    runner.emit();
    shadow.querySelector<HTMLButtonElement>('[data-action="study-start"]')!.click();
    expect(runner.calls.startStudy.at(-1)?.options).toEqual({
      muteMedia: true,
      submit: true,
      currentPageOnly: true,
    });

    // 运行中的提交阶段：横幅显示作答提交，暂停 / 跳过禁用
    runner.state.study = makeStudyPlan({ submitAfterSegment: true });
    runner.state.studyRunning = true;
    runner.state.studySubmitting = true;
    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.state.activeTaskTitle = 'Unit 1 Reading';
    runner.emit();
    const banner = shadow.querySelector<HTMLElement>('[data-panel="tasks"] .uph-activity')!;
    expect(banner.querySelector('.uph-activity-text')!.textContent).toBe(
      '时长已满，正在作答提交：Unit 1 Reading',
    );
    const pause = shadow.querySelector<HTMLButtonElement>('[data-action="study-pause"]')!;
    const skip = shadow.querySelector<HTMLButtonElement>('[data-action="study-skip"]')!;
    expect(pause.disabled).toBe(true);
    expect(pause.textContent).toBe('作答提交中…');
    expect(skip.hidden).toBe(true);

    // 最后一段挂满但待提交停止后：上次进度提示「待作答提交」而非「剩 00:00」
    runner.state.study = makeStudyPlan({
      kind: 'batch',
      ids: ['task-0'],
      totalMs: 60_000,
      elapsedMs: 60_000,
      submitAfterSegment: true,
      segments: [{ taskId: 'task-0', targetMs: 60_000, elapsedMs: 60_000, submitState: 'pending' }],
    });
    runner.state.studyRunning = false;
    runner.state.studySubmitting = false;
    runner.state.studyCanResume = true;
    runner.state.busy = false;
    runner.state.operation = null;
    runner.emit();
    expect(shadow.querySelector<HTMLElement>('.uph-study-resume-text')!.textContent).toBe(
      '上次进度 01:00 / 01:00（待作答提交）',
    );
    ui.destroy();
  });

  it('renders the study banner with clock progress and an amber paused dot', () => {
    const { ui, runner, shadow } = mount();
    const plan = makeStudyPlan();
    runner.state.study = plan;
    runner.state.studyRunning = true;
    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.state.activeTaskTitle = 'Unit 1 Reading';
    runner.emit();

    const banner = shadow.querySelector<HTMLElement>('[data-panel="tasks"] .uph-activity')!;
    expect(banner.hidden).toBe(false);
    expect(banner.querySelector('.uph-activity-text')!.textContent).toBe(
      '正在停留：Unit 1 Reading',
    );
    expect(banner.querySelector('.uph-activity-count')!.textContent).toBe(
      '04:00 / 20:00 · 本题剩 06:00 · 1/2',
    );
    expect(banner.querySelector<HTMLElement>('.uph-progress-bar')!.style.width).toBe('20%');
    expect(banner.querySelector('.uph-activity-dot')!.classList.contains('is-paused')).toBe(false);

    // 头部只看时间（折叠也能看到）
    const headerProgress = shadow.querySelector<HTMLElement>('.uph-progress-text')!;
    expect(headerProgress.hidden).toBe(false);
    expect(headerProgress.textContent).toBe('04:00/20:00');

    // 运行态强制显示学习时长面板，并隐藏空闲设置
    expect(shadow.querySelector<HTMLElement>('.uph-actions')!.hidden).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-study-panel')!.hidden).toBe(false);
    expect(shadow.querySelector<HTMLElement>('.uph-study-presets')!.hidden).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-study-actions')!.hidden).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-study-run-actions')!.hidden).toBe(false);
    expect(
      shadow.querySelector<HTMLButtonElement>('[data-action="study-pause"]')!.textContent,
    ).toBe('暂停计时');

    // 暂停：琥珀点 + 前缀 + 按钮文案
    plan.paused = true;
    runner.emit();
    expect(banner.querySelector('.uph-activity-text')!.textContent).toBe(
      '已暂停：Unit 1 Reading',
    );
    expect(banner.querySelector('.uph-activity-dot')!.classList.contains('is-paused')).toBe(true);
    expect(
      shadow.querySelector<HTMLButtonElement>('[data-action="study-pause"]')!.textContent,
    ).toBe('继续计时');

    shadow.querySelector<HTMLButtonElement>('[data-action="study-pause"]')!.click();
    expect(runner.calls.pauseStudy).toEqual([false]);
    shadow.querySelector<HTMLButtonElement>('[data-action="study-skip"]')!.click();
    expect(runner.calls.skipStudy).toBe(1);
    ui.destroy();
  });

  it('shows the resume strip only when a stopped plan has remaining time', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();
    const strip = shadow.querySelector<HTMLElement>('.uph-study-resume')!;
    expect(strip.hidden).toBe(true);

    runner.state.study = makeStudyPlan({
      segments: [
        { taskId: 'task-0', targetMs: 600_000, elapsedMs: 240_000 },
        { taskId: 'task-1', targetMs: 600_000, elapsedMs: 0 },
      ],
      elapsedMs: 240_000,
    });
    runner.state.studyRunning = false;
    runner.state.studyCanResume = true;
    runner.emit();

    expect(strip.hidden).toBe(false);
    expect(strip.querySelector('.uph-study-resume-text')!.textContent).toBe(
      '上次进度 04:00 / 20:00（剩 16:00）',
    );
    strip.querySelector<HTMLButtonElement>('[data-action="study-resume"]')!.click();
    expect(runner.calls.resumeStudy).toBe(1);

    runner.state.studyCanResume = true;
    strip.querySelector<HTMLButtonElement>('[data-action="study-clear"]')!.click();
    expect(runner.calls.clearStudy).toBe(1);
    expect(strip.hidden).toBe(true);
    ui.destroy();
  });

  it('starts a current-page-only study plan from a player page without selection', () => {
    const { ui, runner, shadow } = mount();
    runner.state.pageKind = 'player_v2';
    runner.state.selectedIds = [];
    runner.emit();
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();

    const primary = shadow.querySelector<HTMLButtonElement>('[data-action="study-start"]')!;
    expect(primary.querySelector('.uph-btn-label')!.textContent).toBe('仅挂当前页（30 分钟）');
    expect(primary.disabled).toBe(false);
    primary.click();
    expect(runner.calls.startStudy.at(-1)).toEqual({
      minutes: 30,
      ids: [],
      options: { muteMedia: true, currentPageOnly: true },
    });

    // 播放器页 + 有勾选：主按钮批量、次级多出「仅挂当前页」
    runner.state.selectedIds = ['task-0', 'task-1'];
    runner.emit();
    expect(primary.querySelector('.uph-btn-label')!.textContent).toBe(
      '开始学习时长（30 分钟 · 1 题）',
    );
    const current = shadow.querySelector<HTMLButtonElement>('[data-action="study-current"]')!;
    expect(current.hidden).toBe(false);
    current.click();
    expect(runner.calls.startStudy.at(-1)).toEqual({
      minutes: 30,
      ids: [],
      options: { muteMedia: true, currentPageOnly: true },
    });

    // 目录页 + 无勾选：主按钮不可用
    runner.state.pageKind = 'ucloud_directory';
    runner.state.selectedIds = [];
    runner.emit();
    expect(primary.querySelector('.uph-btn-label')!.textContent).toBe('开始学习时长');
    expect(primary.disabled).toBe(true);
    expect(shadow.querySelector<HTMLButtonElement>('[data-action="study-current"]')!.hidden).toBe(
      true,
    );
    ui.destroy();
  });

  it('locks the dual-mode switch while busy or while a study session runs', () => {
    const { ui, runner, shadow } = mount();
    const solveMode = shadow.querySelector<HTMLButtonElement>('[data-work-mode="solve"]')!;
    const studyMode = shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!;
    expect(solveMode.disabled).toBe(false);
    expect(studyMode.disabled).toBe(false);

    // 作答 / 扫描忙碌期间锁定
    runner.state.busy = true;
    runner.emit();
    expect(solveMode.disabled).toBe(true);
    expect(studyMode.disabled).toBe(true);
    // 绕过 disabled 直接派发点击也必须被忽略
    studyMode.dispatchEvent(new ctx.win.MouseEvent('click', { bubbles: true }));
    expect(ui.layout.workMode).toBe('solve');
    expect(shadow.querySelector<HTMLElement>('.uph-study-panel')!.hidden).toBe(true);

    // 学习时长运行中（`busy` 已回落）同样锁定
    runner.state.busy = false;
    runner.state.operation = null;
    runner.state.study = makeStudyPlan();
    runner.state.studyRunning = true;
    runner.emit();
    expect(studyMode.disabled).toBe(true);
    expect(solveMode.disabled).toBe(true);
    solveMode.dispatchEvent(new ctx.win.MouseEvent('click', { bubbles: true }));
    expect(ui.layout.workMode).toBe('solve');

    // 会话结束后恢复可切换
    runner.state.studyRunning = false;
    runner.emit();
    expect(solveMode.disabled).toBe(false);
    expect(studyMode.disabled).toBe(false);
    studyMode.click();
    expect(ui.layout.workMode).toBe('study');
    ui.destroy();
  });

  it('disables the study start button when the minutes input is cleared or zeroed', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();
    const minutes = shadow.querySelector<HTMLInputElement>('[data-role="study-minutes"]')!;
    const primary = shadow.querySelector<HTMLButtonElement>('[data-action="study-start"]')!;
    const meta = shadow.querySelector<HTMLElement>('.uph-study-meta-text')!;
    expect(primary.disabled).toBe(false);

    const type = (value: string): void => {
      minutes.value = value;
      minutes.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
      runner.emit();
    };

    // 清空：不回退到上次保存的 30 分钟，而是判定无效
    type('');
    expect(primary.disabled).toBe(true);
    expect(meta.textContent).toBe('请填写有效的学习时长');
    expect(primary.querySelector('.uph-btn-label')!.textContent).toBe('开始学习时长');
    expect(
      [...shadow.querySelectorAll<HTMLElement>('[data-study-preset]')].every(
        (chip) => !chip.classList.contains('is-active'),
      ),
    ).toBe(true);
    const callsBefore = runner.calls.startStudy.length;
    primary.click();
    expect(runner.calls.startStudy).toHaveLength(callsBefore);

    // 0 同样无效
    type('0');
    expect(primary.disabled).toBe(true);
    expect(meta.textContent).toBe('请填写有效的学习时长');

    // 恢复合法值后重新可用
    type('45');
    expect(primary.disabled).toBe(false);
    expect(meta.textContent).not.toBe('请填写有效的学习时长');
    expect(meta.textContent).toContain('轮播');
    expect(primary.querySelector('.uph-btn-label')!.textContent).toBe(
      '开始学习时长（45 分钟 · 1 题）',
    );

    // 失焦时把越界输入回写成夹紧后的整数（24 小时 = 1440 分）
    type('5000');
    minutes.dispatchEvent(new ctx.win.Event('blur', { bubbles: true }));
    expect(minutes.value).toBe('1440');
    ui.destroy();
  });

  it('keeps the stop button visible while a paused study session is active', () => {
    const { ui, runner, shadow } = mount();
    const run = shadow.querySelector<HTMLElement>('.uph-study-run-actions')!;
    const stop = run.querySelector<HTMLButtonElement>('[data-action="stop-running"]')!;
    expect(run.hidden).toBe(true);
    expect(stop.hidden).toBe(true);

    // 学习时长暂停中、`busy` 已回落：停止入口仍然要在
    runner.state.study = makeStudyPlan({ paused: true });
    runner.state.studyRunning = true;
    runner.state.busy = false;
    runner.emit();
    expect(run.hidden).toBe(false);
    expect(stop.hidden).toBe(false);
    stop.click();
    expect(runner.calls.stop).toBe(1);

    // 会话结束（无 busy）后隐藏停止入口，并回到自动作答视图
    runner.state.studyRunning = false;
    runner.emit();
    expect(stop.hidden).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.uph-study-panel')!.hidden).toBe(true);
    ui.destroy();
  });

  it('shows repo title + GitHub link and hides the idle 就绪 status', () => {
    const { ui, runner, shadow } = mount();
    // 1. 旧的「U」字母 logo 已移除
    expect(shadow.querySelector('.uph-logo')).toBeNull();

    // 2. 标题与 GitHub 徽标同处品牌行
    const brand = shadow.querySelector<HTMLElement>('.uph-brand')!;
    expect(brand).toBeTruthy();
    expect(shadow.querySelector('.uph-brand-sub')).toBeNull();
    expect(shadow.querySelector('.uph-brand-text')).toBeNull();
    const title = shadow.querySelector<HTMLElement>('.uph-brand-title')!;
    expect(title.textContent).toBe('UnipusAI-Helper');
    expect(title.parentElement).toBe(brand);
    const link = shadow.querySelector<HTMLAnchorElement>('[data-role="repo-link"]')!;
    expect(link).toBeTruthy();
    expect(link.tagName).toBe('A');
    expect(link.parentElement).toBe(brand);
    expect(link.getAttribute('href')).toBe(
      'https://github.com/YSJohnson/UnipusAI-Helper',
    );
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.querySelector('svg')).toBeTruthy();
    expect(link.querySelector('svg path')).toBeTruthy();
    // 徽标同时带图标与「Github仓库」文案
    expect(link.textContent).toBe('Github仓库');
    expect(link.querySelector('.uph-github-text')?.textContent).toBe('Github仓库');
    // 拥挤的页面类型胶囊已移除（页面类型仅由页面自身提示）
    expect(shadow.querySelector('[data-role="page-kind"]')).toBeNull();

    // 2b. 版本微标签：贴着标题、同一行、显示 v0.1；版本为空时隐藏
    const versionBadge = shadow.querySelector<HTMLElement>('[data-role="version-badge"]')!;
    expect(versionBadge).toBeTruthy();
    expect(versionBadge.parentElement).toBe(brand);
    expect(versionBadge.classList.contains('uph-version-badge')).toBe(true);
    expect(versionBadge.textContent).toBe('v0.1');
    expect(versionBadge.hidden).toBe(false);
    // 单行顺序：标题 → 版本标签 → GitHub 徽标
    expect(title.nextElementSibling).toBe(versionBadge);
    expect(versionBadge.nextElementSibling).toBe(link);

    // 3. 空闲「就绪」不再显示：圆点 / 文本 / 分隔符全部隐藏
    const statusText = shadow.querySelector<HTMLElement>('.uph-status-text')!;
    const statusDot = shadow.querySelector<HTMLElement>('.uph-status-dot')!;
    const sep = shadow.querySelector<HTMLElement>('.uph-brand-sep')!;
    expect(statusText.parentElement).toBe(shadow.querySelector('.uph-header-status'));
    expect(brand.contains(statusText)).toBe(false);
    expect(runner.snapshot().status).toBe('就绪');
    expect(statusText.hidden).toBe(true);
    expect(statusDot.hidden).toBe(true);
    expect(sep.hidden).toBe(true);
    expect(statusText.textContent).toBe('');

    // 4. 非空闲状态重新显示圆点 / 文本 / 分隔符
    runner.state.status = '正在处理';
    runner.state.busy = true;
    runner.emit();
    expect(statusText.hidden).toBe(false);
    expect(statusDot.hidden).toBe(false);
    expect(sep.hidden).toBe(false);
    expect(statusText.textContent).toBe('正在处理');
    expect(statusDot.classList.contains('is-busy')).toBe(true);

    // 错误也会强制显示状态
    runner.state.status = '就绪';
    runner.state.busy = false;
    runner.state.error = '网络异常';
    runner.emit();
    expect(statusText.hidden).toBe(false);
    expect(statusText.textContent).toContain('网络异常');

    // 5. 版本为空时版本标签隐藏（不占位、不报错）
    runner.state.version = '';
    runner.emit();
    expect(versionBadge.hidden).toBe(true);
    expect(versionBadge.textContent).toBe('');
    runner.state.version = '0.1';
    runner.emit();
    expect(versionBadge.hidden).toBe(false);
    expect(versionBadge.textContent).toBe('v0.1');
    ui.destroy();
  });

  it('defaults to light and remembers theme independently of configuration', () => {
    const adapter = new FakeGmAdapter();
    adapter.store.set(PANEL_STORAGE_KEY, { activeTab: 'settings' });
    setGmAdapterForTest(adapter);
    const { ui, runner, shadow } = mount();
    const toggle = shadow.querySelector<HTMLInputElement>('[data-role="dark-mode"]')!;
    expect(toggle.checked).toBe(false);
    expect(ui.host!.hasAttribute('data-dark')).toBe(false);
    toggle.click();
    expect(ui.host!.hasAttribute('data-dark')).toBe(true);
    expect(shadow.querySelector<HTMLElement>('[data-role="dirty-hint"]')!.hidden).toBe(true);
    expect(runner.calls.updateConfig).toHaveLength(0);
    ui.destroy();
    const next = mount();
    const restored = next.shadow.querySelector<HTMLInputElement>('[data-role="dark-mode"]')!;
    expect(restored.checked).toBe(true);
    expect(next.ui.host!.hasAttribute('data-dark')).toBe(true);
    restored.click();
    expect(adapter.store.get(PANEL_STORAGE_KEY)).toMatchObject({ darkMode: false });
    next.ui.destroy();
  });

  it('discards unsaved fields and validation errors without writing settings', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    const discard = shadow.querySelector<HTMLButtonElement>('[data-action="discard-config"]')!;
    const model = shadow.querySelector<HTMLInputElement>('[data-field="model"]')!;
    const url = shadow.querySelector<HTMLInputElement>('[data-field="base_url"]')!;
    const error = shadow.querySelector<HTMLElement>('[data-role="form-error"]')!;
    expect(discard.hidden).toBe(true);
    model.value = 'draft';
    url.value = 'invalid';
    url.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    shadow.querySelector<HTMLInputElement>('[data-role="dark-mode"]')!.click();
    expect(model.value).toBe('draft');
    expect(discard.hidden).toBe(false);
    shadow.querySelector<HTMLElement>('[data-action="save-config"]')!.click();
    expect(error.hidden).toBe(false);
    discard.click();
    expect(discard.hidden).toBe(true);
    expect(error.hidden).toBe(true);
    expect(shadow.querySelector('.uph-toast.is-visible')).toBeNull();
    expect(model.value).toBe(runner.state.config.model);
    expect(url.value).toBe(runner.state.config.base_url);
    expect(ui.layout.darkMode).toBe(true);
    expect(runner.calls.updateConfig).toHaveLength(0);
    ui.destroy();
  });

  it('switches between the three tabs and persists the active tab', () => {
    const { ui, shadow } = mount();
    const tasksPanel = shadow.querySelector<HTMLElement>('[data-panel="tasks"]')!;
    const logsPanel = shadow.querySelector<HTMLElement>('[data-panel="logs"]')!;
    const settingsPanel = shadow.querySelector<HTMLElement>('[data-panel="settings"]')!;
    expect(tasksPanel.hidden).toBe(false);

    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    expect(logsPanel.hidden).toBe(false);
    expect(tasksPanel.hidden).toBe(true);
    expect(
      (ctx.win as unknown as { GM_getValue?: unknown }).GM_getValue,
    ).toBeUndefined();
    expect(ui.layout.activeTab).toBe('logs');

    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    expect(settingsPanel.hidden).toBe(false);
    expect(ui.layout.activeTab).toBe('settings');
    ui.destroy();
  });

  it('searches tasks, filters by status and links the exclude-ungraded checkbox', () => {
    const { ui, runner, shadow } = mount();
    const list = shadow.querySelector<HTMLElement>('.uph-task-list')!;
    expect(list.querySelectorAll('.uph-task')).toHaveLength(3);

    const search = shadow.querySelector<HTMLInputElement>('[data-role="task-search"]')!;
    search.value = 'beta';
    search.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(list.querySelectorAll('.uph-task')).toHaveLength(1);
    expect(list.textContent).toContain('Beta 选修');

    search.value = '';
    search.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    const filter = shadow.querySelector<HTMLSelectElement>('[data-role="task-status-filter"]')!;
    filter.value = 'done';
    filter.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(list.querySelectorAll('.uph-task')).toHaveLength(1);
    expect(list.textContent).toContain('Beta 选修');

    filter.value = 'all';
    filter.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    const exclude = shadow.querySelector<HTMLInputElement>('[data-role="exclude-ungraded"]')!;
    exclude.checked = true;
    exclude.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(runner.calls.exclude).toEqual([true]);
    expect(runner.state.selectedIds).not.toContain('task-2');
    expect(list.querySelectorAll('.uph-task')).toHaveLength(2);
    const gamma = list.querySelector<HTMLElement>('[data-task-id="task-2"]');
    expect(gamma).toBeNull();
    ui.destroy();
  });

  it('supports bulk quick-select actions scoped to the visible filter', () => {
    const { ui, runner, shadow } = mount();
    const search = shadow.querySelector<HTMLInputElement>('[data-role="task-search"]')!;
    search.value = 'unit 1';
    search.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

    shadow.querySelector<HTMLElement>('[data-select="pending"]')!.click();
    expect(runner.calls.selectTasks.at(-1)).toEqual({
      mode: 'pending',
      ids: ['task-0', 'task-1'],
    });

    shadow.querySelector<HTMLElement>('[data-select="all"]')!.click();
    expect(runner.calls.selectTasks.at(-1)?.mode).toBe('all');
    shadow.querySelector<HTMLElement>('[data-select="none"]')!.click();
    expect(runner.calls.selectTasks.at(-1)?.mode).toBe('none');
    expect(shadow.querySelector('.uph-count')?.textContent).toContain('共 3');
    ui.destroy();
  });

  it('groups tasks by unit in scan order without repeating the unit name per row', () => {
    const tasks = [
      makeTask({
        id: 'task-0',
        l1_title: 'Alpha 必修',
        _unit_id: 'u1',
        unit_label: 'Unit 1',
        section: 'Section A',
        status: 'todo',
        is_compulsory: true,
        is_scored: true,
      }),
      makeTask({
        id: 'task-1',
        l1_title: 'Beta 选修',
        _unit_id: 'u1',
        unit_label: 'Unit 1',
        section: 'Section B',
        status: 'done',
        is_compulsory: false,
        is_scored: true,
      }),
      makeTask({
        id: 'task-2',
        l1_title: 'Gamma 必修',
        _unit_id: 'u2',
        unit_label: 'Unit 2',
        unit_name: 'The digital age',
        section: 'Section C',
        status: 'todo',
        is_compulsory: true,
        is_scored: true,
      }),
    ];
    const { ui, shadow } = mount(tasks);
    const list = shadow.querySelector<HTMLElement>('.uph-task-list')!;
    expect(list.classList.contains('is-grouped')).toBe(true);

    const groups = [...list.querySelectorAll<HTMLElement>('[data-unit-group]')];
    expect(groups.map((group) => group.dataset.unitGroup)).toEqual(['u1', 'u2']);
    expect(
      groups.map((group) => group.querySelector('.uph-unit-title')?.textContent),
    ).toEqual(['Unit 1', 'Unit 2']);
    // 只有 unit_label 与 unit_name 不一致时才显示单元副标题
    expect(groups[0].querySelector('.uph-unit-subtitle')).toBeNull();
    expect(
      groups[1].querySelector('.uph-unit-subtitle')?.textContent,
    ).toBe('The digital age');

    const unitOneRows = [...groups[0].querySelectorAll<HTMLElement>('.uph-task')];
    expect(unitOneRows.map((row) => row.dataset.taskId)).toEqual([
      'task-0',
      'task-1',
    ]);
    expect(
      unitOneRows.map((row) => row.querySelector('.uph-task-sub')?.textContent),
    ).toEqual(['Section A', 'Section B']);
    expect(
      unitOneRows.map((row) => row.querySelector('.uph-req-badge')?.textContent),
    ).toEqual(['必修', '选修']);
    expect(groups[0].textContent).not.toContain('Unit 1 · Section A');

    // 右侧紧凑摘要：部分已选显示进度，未选中回退为完成度
    expect(groups[0].querySelector('.uph-unit-meta')?.textContent).toBe('已选 1/2');
    expect(
      groups[0].querySelector('.uph-unit-meta')?.classList.contains('is-selected'),
    ).toBe(true);
    expect(groups[1].querySelector('.uph-unit-meta')?.textContent).toBe('0/1');
    ui.destroy();
  });

  it('toggles a whole unit from its aggregate checkbox and respects excludeUngraded', () => {
    const tasks = [
      makeTask({ id: 'task-0', _unit_id: 'u1', unit_label: 'Unit 1', is_scored: true }),
      makeTask({ id: 'task-1', _unit_id: 'u1', unit_label: 'Unit 1', is_scored: true }),
      makeTask({ id: 'task-2', _unit_id: 'u2', unit_label: 'Unit 2', is_scored: true }),
      makeTask({ id: 'task-3', _unit_id: 'u2', unit_label: 'Unit 2', is_scored: false }),
    ];
    const { ui, runner, shadow } = mount(tasks);
    const checkFor = (key: string): HTMLInputElement =>
      shadow.querySelector<HTMLInputElement>(`[data-unit-check="${key}"]`)!;
    const dispatchChange = (input: HTMLInputElement): void => {
      input.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    };

    // 默认只选中 task-0 → 单元 1 半选
    expect(checkFor('u1').checked).toBe(false);
    expect(checkFor('u1').indeterminate).toBe(true);

    const first = checkFor('u1');
    first.checked = true;
    dispatchChange(first);
    expect(runner.calls.setSelection.at(-1)).toEqual({
      ids: ['task-0', 'task-1'],
      selected: true,
    });
    expect(checkFor('u1').checked).toBe(true);
    expect(checkFor('u1').indeterminate).toBe(false);

    const uncheck = checkFor('u1');
    uncheck.checked = false;
    dispatchChange(uncheck);
    expect(runner.calls.setSelection.at(-1)).toEqual({
      ids: ['task-0', 'task-1'],
      selected: false,
    });

    // 未排除不计分时整单元包含 task-3
    const unitTwo = checkFor('u2');
    unitTwo.checked = true;
    dispatchChange(unitTwo);
    expect(runner.calls.setSelection.at(-1)).toEqual({
      ids: ['task-2', 'task-3'],
      selected: true,
    });

    const clearUnitTwo = checkFor('u2');
    clearUnitTwo.checked = false;
    dispatchChange(clearUnitTwo);

    // 排除不计分后，整单元只作用于计分任务
    const exclude = shadow.querySelector<HTMLInputElement>(
      '[data-role="exclude-ungraded"]',
    )!;
    exclude.checked = true;
    exclude.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(runner.state.excludeUngraded).toBe(true);
    const filteredUnitTwo = checkFor('u2');
    filteredUnitTwo.checked = true;
    dispatchChange(filteredUnitTwo);
    expect(runner.calls.setSelection.at(-1)).toEqual({
      ids: ['task-2'],
      selected: true,
    });
    ui.destroy();
  });

  it('collapses a unit and keeps that state across snapshot re-renders', () => {
    const tasks = [
      makeTask({ id: 'task-0', _unit_id: 'u1', unit_label: 'Unit 1', is_scored: true }),
      makeTask({ id: 'task-1', _unit_id: 'u1', unit_label: 'Unit 1', is_scored: true }),
      makeTask({ id: 'task-2', _unit_id: 'u2', unit_label: 'Unit 2', is_scored: true }),
    ];
    const { ui, runner, shadow } = mount(tasks);
    const itemsOf = (key: string): HTMLElement =>
      shadow.querySelector<HTMLElement>(
        `[data-unit-group="${key}"] .uph-unit-items`,
      )!;
    const toggleFor = (key: string): HTMLElement =>
      shadow.querySelector<HTMLElement>(
        `[data-action="toggle-unit"][data-unit-key="${key}"]`,
      )!;

    expect(itemsOf('u1').hidden).toBe(false);
    toggleFor('u1').click();
    expect(itemsOf('u1').hidden).toBe(true);
    expect(itemsOf('u2').hidden).toBe(false);

    // 快照重渲染后仍然保持收起
    runner.state.selectedIds = ['task-1'];
    runner.emit();
    expect(itemsOf('u1').hidden).toBe(true);
    expect(itemsOf('u1').querySelectorAll('.uph-task')).toHaveLength(2);

    // 搜索时自动展开匹配单元
    const search = shadow.querySelector<HTMLInputElement>(
      '[data-role="task-search"]',
    )!;
    search.value = 'task';
    search.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(itemsOf('u1').hidden).toBe(false);

    // 清空搜索后回到收起状态
    search.value = '';
    search.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(itemsOf('u1').hidden).toBe(true);

    toggleFor('u1').click();
    expect(itemsOf('u1').hidden).toBe(false);

    // 点击单元勾选框不会误触发折叠
    const unitCheck = shadow.querySelector<HTMLInputElement>('[data-unit-check="u2"]')!;
    unitCheck.click();
    expect(itemsOf('u2').hidden).toBe(false);
    expect(itemsOf('u1').hidden).toBe(false);
    ui.destroy();
  });

  it('keeps unit-less task lists flat and buckets unlabelled tasks under 未分组', () => {
    const flat = mount([
      makeTask({ id: 'task-0' }),
      makeTask({ id: 'task-1', status: 'done', is_compulsory: false }),
    ]);
    const flatList = flat.shadow.querySelector<HTMLElement>('.uph-task-list')!;
    expect(flatList.classList.contains('is-grouped')).toBe(false);
    expect(flatList.querySelectorAll('[data-unit-group]')).toHaveLength(0);
    expect(flatList.querySelectorAll('.uph-unit-header')).toHaveLength(0);
    expect(flatList.querySelectorAll('.uph-task')).toHaveLength(2);
    expect(
      flatList.querySelector('[data-task-id="task-0"] .uph-task-sub')?.textContent,
    ).toBe('Section');
    flat.ui.destroy();

    // 混合场景：无单元信息的任务落入 __ungrouped__ 分组，而不是生成破头
    ctx = createWindow();
    const mixed = mount([
      makeTask({ id: 'task-0', _unit_id: 'u1', unit_label: 'Unit 1' }),
      makeTask({ id: 'task-1' }),
    ]);
    const list = mixed.shadow.querySelector<HTMLElement>('.uph-task-list')!;
    const groups = [...list.querySelectorAll<HTMLElement>('[data-unit-group]')];
    expect(groups.map((group) => group.dataset.unitGroup)).toEqual([
      'u1',
      '__ungrouped__',
    ]);
    expect(groups[1].querySelector('.uph-unit-title')?.textContent).toBe('未分组');
    expect(groups[1].querySelectorAll('.uph-task')).toHaveLength(1);
    mixed.ui.destroy();
  });

  it('validates settings, shows Chinese errors and saves valid configs', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    const accuracy = shadow.querySelector<HTMLInputElement>('[data-field="target_accuracy"]')!;
    const host = shadow.querySelector<HTMLInputElement>('[data-field="answer_api_host"]')!;
    const model = shadow.querySelector<HTMLInputElement>('[data-field="model"]')!;
    const error = shadow.querySelector<HTMLElement>('[data-role="form-error"]')!;
    const save = shadow.querySelector<HTMLElement>('[data-action="save-config"]')!;

    accuracy.value = 'not-a-number';
    save.click();
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain('目标正确率');
    expect(runner.calls.updateConfig).toHaveLength(0);

    accuracy.value = '90';
    host.value = 'http://evil.example';
    save.click();
    expect(error.textContent).toContain('https://');
    expect(runner.calls.updateConfig).toHaveLength(0);

    host.value = '';
    model.value = 'gpt-test';
    save.click();
    expect(runner.calls.updateConfig).toHaveLength(1);
    expect(runner.calls.updateConfig[0].model).toBe('gpt-test');
    expect(runner.state.config.model).toBe('gpt-test');
    expect(shadow.querySelector<HTMLElement>('[data-role="form-note"]')!.hidden).toBe(false);
    ui.destroy();
  });

  it('exposes and saves the vocabulary recording switch', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    const toggle = shadow.querySelector<HTMLInputElement>(
      '[data-field="vocab_record_enabled"]',
    )!;
    expect(toggle).toBeTruthy();
    expect(toggle.type).toBe('checkbox');
    expect(toggle.checked).toBe(true);
    const field = toggle.closest('.uph-field')!;
    expect(field.textContent).toContain('词汇题录音');
    expect(field.textContent).toContain('关闭时直接翻到最后一词（不录音）');

    toggle.checked = false;
    toggle.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    shadow.querySelector<HTMLElement>('[data-action="save-config"]')!.click();
    expect(runner.calls.updateConfig).toHaveLength(1);
    expect(runner.calls.updateConfig[0].vocab_record_enabled).toBe(false);
    expect(runner.state.config.vocab_record_enabled).toBe(false);
    ui.destroy();
  });

  it('exports and imports configuration JSON', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    shadow.querySelector<HTMLInputElement>('[data-field="model"]')!.value = 'exported-model';
    shadow.querySelector<HTMLElement>('[data-action="export-config"]')!.click();

    const area = shadow.querySelector<HTMLTextAreaElement>('[data-role="import-json"]')!;
    const importBox = shadow.querySelector<HTMLElement>('[data-role="import-box"]')!;
    expect(importBox.hidden).toBe(false);
    const exported = JSON.parse(area.value) as UserConfig;
    expect(exported.model).toBe('exported-model');

    area.value = JSON.stringify({ ...exported, model: 'imported-model' });
    shadow.querySelector<HTMLElement>('[data-action="apply-import"]')!.click();
    expect(runner.calls.updateConfig.at(-1)?.model).toBe('imported-model');
    expect(importBox.hidden).toBe(true);

    shadow.querySelector<HTMLElement>('[data-action="import-config"]')!.click();
    area.value = '{ bad json';
    shadow.querySelector<HTMLElement>('[data-action="apply-import"]')!.click();
    expect(shadow.querySelector<HTMLElement>('[data-role="form-error"]')!.textContent).toContain(
      '配置 JSON 无效',
    );
    ui.destroy();
  });

  it('updates the API test status through the button lifecycle', async () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    const status = shadow.querySelector<HTMLElement>('[data-role="api-status"]')!;
    shadow.querySelector<HTMLElement>('[data-action="test-api"]')!.click();
    expect(runner.calls.apiTests).toBe(1);
    await Promise.resolve();
    expect(status.textContent).toBe('检测中…');

    runner.finishApiTest({
      ok: true,
      apiOk: true,
      apiFail: false,
      apiStatus: '接口正常 · 0.1 s',
    });
    await flushMicrotasks();
    expect(status.textContent).toContain('接口正常');
    expect(status.className).toContain('is-ok');
    ui.destroy();
  });

  it('keeps task focus and unit controls across selection and refreshes same-ID metadata', () => {
    const { ui, runner, shadow } = mount();
    const check = shadow.querySelector<HTMLInputElement>('[data-task-check="task-1"]')!;
    const first = shadow.querySelector('.uph-task');
    const unit = shadow.querySelector<HTMLInputElement>('.uph-unit-check')!;
    check.focus();
    check.click();
    expect(shadow.activeElement).toBe(check);
    expect(shadow.querySelector('.uph-task')).toBe(first);
    expect(unit.isConnected && unit.checked && !unit.indeterminate).toBe(true);
    expect(shadow.querySelector('.uph-unit-meta')?.textContent).toBe('已选 2/2');
    runner.state.tasks[0].l1_title = 'Updated';
    runner.state.tasks[0].is_compulsory = false;
    runner.emit();
    expect(shadow.querySelector('.uph-task-title')?.textContent).toBe('Updated');
    expect(shadow.querySelector('.uph-req-badge')?.textContent).toBe('选修');
    ui.destroy();
  });

  it('patches results and completion counts without remounting the list', () => {
    const { ui, runner, shadow } = mount();
    const first = shadow.querySelector('.uph-task')!;
    runner.state.selectedIds = [];
    Object.assign(runner.state.tasks[0], { status: 'done', session_score: 82, score_abnormal: true });
    runner.emit();
    expect(first.classList.contains('is-done')).toBe(true);
    expect(first.querySelector('.is-abnormal')?.textContent).toContain('82');
    expect(shadow.querySelector('.uph-unit-meta')?.textContent).toBe('2/2');
    delete runner.state.tasks[0].session_score;
    runner.emit();
    expect(shadow.querySelector('.uph-task')).toBe(first);
    expect(first.querySelector('.uph-task-status')?.textContent).toContain('已完成');
    runner.state.tasks[0].session_score = 82;
    runner.emit();
    expect(first.querySelector('.is-abnormal')?.textContent).toContain('82');
    ui.destroy();
  });

  it('refreshes deferred tasks on tab return, unhide and automatic batch completion', () => {
    const { ui, runner, shadow } = mount();
    const rows = () => shadow.querySelectorAll('.uph-task');
    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    runner.state.tasks.pop();
    runner.emit();
    expect(rows()).toHaveLength(3);
    expect(shadow.querySelector('.uph-tab-count')?.textContent).toBe('2');
    shadow.querySelector<HTMLElement>('[data-tab="tasks"]')!.click();
    expect(rows()).toHaveLength(2);
    ui.toggleVisible();
    runner.state.tasks.pop();
    runner.emit();
    expect(rows()).toHaveLength(2);
    ui.toggleVisible();
    expect(rows()).toHaveLength(1);
    Object.assign(runner.state, { busy: true, operation: 'run' });
    runner.state.tasks[0].session_score = 93;
    runner.emit();
    expect(shadow.querySelector('.uph-task-status')?.textContent).not.toContain('93');
    Object.assign(runner.state, { busy: false, operation: null });
    runner.emit();
    expect(shadow.querySelector('.uph-task-status')?.textContent).toContain('93');
    ui.destroy();
  });

  it('defers hidden logs, retains overlapping lines and refreshes replaced entries', () => {
    const { ui, runner, shadow } = mount();
    const lines = () => [...shadow.querySelectorAll('.uph-log-line')];
    expect(lines()).toHaveLength(0);
    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    const retained = lines()[1];
    const logs = runner.state.logs;
    logs.shift();
    logs.push({ id: 4, level: 'info', time: '10:00:03', message: '新增' });
    runner.emit();
    expect(lines()[0]).toBe(retained);
    expect(lines()[2].textContent).toContain('新增');
    ui.setCollapsed(true);
    logs[1] = { ...logs[1], message: '替换' };
    runner.emit();
    expect(lines()[1].textContent).not.toContain('替换');
    ui.setCollapsed(false);
    expect(lines()[1].textContent).toContain('替换');
    ui.destroy();
  });

  it('follows the log tail until the reader scrolls up and resumes at the bottom', () => {
    const { ui, runner, shadow } = mount();
    const view = shadow.querySelector<HTMLElement>('.uph-log-view')!;
    const jump = shadow.querySelector<HTMLButtonElement>('[data-action="log-latest"]')!;
    let top = 0;
    Object.defineProperties(view, {
      clientHeight: { value: 40 },
      scrollHeight: { get: () => view.childElementCount * 20 },
      scrollTop: { get: () => top, set: (n: number) => { top = Math.min(n, view.scrollHeight - 40); } },
    });
    const scroll = (n: number) => {
      view.scrollTop = n;
      view.dispatchEvent(new ctx.win.Event('scroll'));
    };
    const append = (id: number) => {
      runner.state.logs.push({ id, time: '10:00:03', message: `log ${id}`, level: 'info' });
      runner.emit();
    };
    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    expect(top).toBe(20);
    scroll(0);
    append(4);
    expect(top).toBe(0);
    expect(jump.hidden).toBe(false);
    jump.click();
    expect(top).toBe(40);
    expect(jump.hidden).toBe(true);
    append(5);
    expect(top).toBe(60);
    scroll(10);
    scroll(60);
    append(6);
    expect(top).toBe(80);
    scroll(10);
    runner.clearLogs();
    expect(jump.hidden).toBe(true);
    ui.destroy();
  });

  it('copies and clears filtered logs', async () => {
    let copied = '';
    Object.defineProperty(ctx.win.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text; } },
    });
    const { ui, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    const filter = shadow.querySelector<HTMLSelectElement>('[data-role="log-filter"]')!;
    filter.value = 'error';
    filter.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(shadow.querySelectorAll('.uph-log-line')).toHaveLength(1);

    shadow.querySelector<HTMLElement>('[data-action="copy-logs"]')!.click();
    await flushMicrotasks();
    expect(copied).toContain('出错了');
    expect(copied).not.toContain('第一条日志');

    shadow.querySelector<HTMLElement>('[data-action="clear-logs"]')!.click();
    expect(shadow.querySelectorAll('.uph-log-line')).toHaveLength(0);
    ui.destroy();
  });

  it('exports all retained logs as a timestamped UTF-8 text file', async () => {
    const { ui, shadow } = mount();
    const files: CapturedDownload[] = [];
    stubDownloads(ctx.win, files);
    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    expect(shadow.querySelector('[data-action="export-logs"]')).toBeTruthy();
    shadow.querySelector<HTMLElement>('[data-action="export-logs"]')!.click();
    await flushMicrotasks();

    expect(files).toHaveLength(1);
    expect(files[0].filename).toMatch(/^unipus-logs-\d{8}-\d{6}\.txt$/);
    expect(files[0].mime).toContain('text/plain');
    const lines = files[0].text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\[\d{4}-\d{2}-\d{2} 10:00:00\] \[INFO\] 第一条日志$/);
    expect(lines[1]).toMatch(/^\[\d{4}-\d{2}-\d{2} 10:00:01\] \[SUCCESS\] 成功了$/);
    expect(lines[2]).toMatch(/^\[\d{4}-\d{2}-\d{2} 10:00:02\] \[ERROR\] 出错了$/);
    expect(shadow.querySelector('.uph-toast')!.textContent).toContain('已导出 3 条日志');
    ui.destroy();
  });

  it('warns instead of downloading when there are no logs to export', async () => {
    const { ui, runner, shadow } = mount();
    const files: CapturedDownload[] = [];
    stubDownloads(ctx.win, files);
    runner.state.logs = [];
    runner.emit();
    shadow.querySelector<HTMLElement>('[data-tab="logs"]')!.click();
    shadow.querySelector<HTMLElement>('[data-action="export-logs"]')!.click();
    await flushMicrotasks();
    expect(files).toHaveLength(0);
    expect(shadow.querySelector('.uph-toast')!.textContent).toContain('暂无可导出的日志');
    ui.destroy();
  });

  it('redacts credential material from v2 and v3 structure snapshots', () => {
    const apiSecret = 'sk-live-snapshot-secret-123';
    const tencentSecretId = 'AKID-tencent-secret-456';
    const ticket = 'ST-private-ticket-789';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.sigValueXYZ';
    const fixtures = [
      {
        pageKind: 'player_v2',
        url: 'https://ucloud.unipus.cn/app?ticket=' + ticket,
        html:
          '<div class="layout-container"><div class="question-common-abs-directions">' +
          '<a href="https://cdn.unipus.cn/a.mp3?sign=' + ticket + '" data-auth="' + apiSecret + '">' +
          'Bearer ' + jwt + '</a></div></div>',
      },
      {
        pageKind: 'player_v3_frame',
        url: 'https://ipub.unipus.cn/learner/course-v3/abc?ticket=' + ticket,
        html:
          '<div id="' + apiSecret + '" data-ipublish-question-group-type="single_choice_group">' +
          '<div data-question-id="' + tencentSecretId + '"><p>Bearer ' + jwt + '</p>' +
          '<iframe src="https://bbs.unipus.cn/embed?ticket=' + ticket + '"></iframe></div></div>',
      },
    ];

    for (const fixture of fixtures) {
      const page = createWindow(fixture.html, fixture.url);
      page.doc.title = 'diagnostic ' + apiSecret + ' ' + jwt;
      const snapshot = capturePageStructureSnapshot({
        doc: page.doc,
        win: page.win,
        pageKind: fixture.pageKind,
        secrets: [apiSecret, tencentSecretId],
        logs: [{ id: 1, time: '10:00:00', message: 'token ' + apiSecret, level: 'info' }],
        officialAnswer: { k: 'runtime-decrypt-key', reason: 'failure ' + apiSecret },
      });
      const serialized = JSON.stringify(snapshot);

      expect(serialized).not.toContain(apiSecret);
      expect(serialized).not.toContain(tencentSecretId);
      expect(serialized).not.toContain(ticket);
      expect(serialized).not.toContain(jwt);
      expect(serialized).not.toContain('runtime-decrypt-key');
      expect(snapshot.officialAnswer?.k).toBe('<redacted>');
      expect(snapshot.recentLogs[0].message).not.toContain(apiSecret);
      expect(snapshot.sanitizedHtml).not.toContain(apiSecret);
      expect(snapshot.sanitizedHtml).not.toContain(tencentSecretId);
      page.dom.window.close();
    }
  });

  it('exports a sanitized page structure snapshot', async () => {
    const { ui, runner, shadow } = mount();
    // 页面里存在工作台宿主 / 脚本 / base64 与内联事件：快照必须全部清洗
    const page = ctx.doc.createElement('div');
    page.className = 'page-body';
    page.innerHTML =
      '<svg class="icon"><path d="M0 0"></path></svg>' +
      '<img src="data:image/png;base64,AAAA" onclick="leak()">' +
      '<p>' +
      'x'.repeat(2000) +
      '</p>';
    ctx.doc.body.appendChild(page);
    const script = ctx.doc.createElement('script');
    script.textContent = 'window.leak = 1;';
    ctx.doc.body.appendChild(script);

    const files: CapturedDownload[] = [];
    stubDownloads(ctx.win, files);
    runner.structureSnapshot = () =>
      capturePageStructureSnapshot({
        doc: ctx.doc,
        win: ctx.win,
        pageKind: 'player_v2',
        logs: runner.state.logs,
      });

    expect(shadow.querySelector('[data-action="export-structure"]')).toBeTruthy();
    shadow.querySelector<HTMLElement>('[data-action="export-structure"]')!.click();
    await flushMicrotasks();

    expect(files).toHaveLength(1);
    expect(files[0].filename).toMatch(/^unipus-page-structure-\d{8}-\d{6}\.json$/);
    const snapshot = JSON.parse(files[0].text) as {
      pageKind: string;
      recentLogs: Array<{ message: string }>;
      sanitizedHtml: string;
    };
    expect(snapshot.pageKind).toBe('player_v2');
    expect(snapshot.recentLogs.map((entry) => entry.message)).toContain('第一条日志');
    expect(snapshot.sanitizedHtml).toContain('page-body');
    expect(snapshot.sanitizedHtml).not.toContain('#unipus-ai-helper-host');
    expect(snapshot.sanitizedHtml).not.toContain('<script');
    expect(snapshot.sanitizedHtml).not.toContain('base64,AAAA');
    expect(snapshot.sanitizedHtml).toContain('<data-uri>');
    expect(snapshot.sanitizedHtml).not.toContain('onclick');
    // svg 只保留外层标签，路径被丢掉
    expect(snapshot.sanitizedHtml).toContain('<svg');
    expect(snapshot.sanitizedHtml).not.toContain('<path');
    expect(shadow.querySelector('.uph-toast')!.textContent).toContain('已导出页面结构快照');
    ui.destroy();
  });

  it('persists collapsed / position / hidden state and resets position', () => {
    expect(PANEL_STORAGE_KEY).toBe('unipus.panel.v1');
    const { ui, shadow } = mount();
    const host = ctx.doc.getElementById(PANEL_HOST_ID)!;
    const header = shadow.querySelector<HTMLElement>('[data-role="drag-handle"]')!;
    const defaultX = ui.layout.x;
    const frame = vi.fn((_paint: FrameRequestCallback) => 1);
    ctx.win.requestAnimationFrame = frame;

    header.dispatchEvent(
      new ctx.win.MouseEvent('pointerdown', {
        bubbles: true,
        clientX: 200,
        clientY: 100,
      }),
    );
    ctx.win.dispatchEvent(
      new ctx.win.MouseEvent('pointermove', { clientX: 120, clientY: 60 }),
    );
    ctx.win.dispatchEvent(new ctx.win.MouseEvent('pointermove', { clientX: 110, clientY: 60 }));
    expect(frame).toHaveBeenCalledTimes(1);
    frame.mock.calls[0][0](0);
    expect(host.style.transform).toContain('-90px');
    ctx.win.dispatchEvent(new ctx.win.MouseEvent('pointerup'));
    expect(host.style.transform).toBe('');
    expect(host.style.left).toBe(`${ui.layout.x}px`);
    expect(ui.layout.x).toBeLessThan(defaultX);

    shadow.querySelector<HTMLElement>('[data-action="collapse"]')!.click();
    expect(shadow.querySelector('.uph-panel')!.classList.contains('is-collapsed')).toBe(true);

    shadow.querySelector<HTMLElement>('[data-action="hide"]')!.click();
    expect(host.style.display).toBe('none');
    expect(ui.toggleVisible()).toBe(true);
    expect(host.style.display).toBe('');

    const stored = new Map<string, unknown>();
    const adapter = new FakeGmAdapter();
    setGmAdapterForTest(adapter);
    ui.resetPosition();
    const saved = adapter.store.get(PANEL_STORAGE_KEY) as Record<string, unknown>;
    expect(saved).toMatchObject({
      collapsed: true,
      hidden: false,
      activeTab: 'tasks',
    });
    expect(saved.x).toBeTypeOf('number');
    expect(saved.y).toBeTypeOf('number');
    expect(stored.size).toBe(0);

    // 重新挂载后恢复折叠态
    const runnerAgain = new FakeRunner(makeSnapshot());
    const uiAgain = new WorkbenchUI({
      runner: runnerAgain,
      win: ctx.win,
      doc: ctx.doc,
    });
    expect(ctx.doc.getElementById(PANEL_HOST_ID)!.shadowRoot!.querySelector('.uph-panel')!
      .classList.contains('is-collapsed')).toBe(true);
    uiAgain.destroy();
    ui.destroy();
  });

  it('offers a stop button while scanning or quick-solving (P1)', () => {
    const { ui, runner, shadow } = mount();
    const batchBtn = shadow.querySelector<HTMLButtonElement>('[data-action="batch"]')!;
    expect(batchBtn.textContent).toBe('批量处理勾选');
    expect(batchBtn.disabled).toBe(false);

    for (const operation of ['scan', 'scan_unit', 'quick'] as const) {
      runner.state.busy = true;
      runner.state.operation = operation;
      runner.emit();
      // run 以外（扫描 / 单页处理）也必须能随时停止，否则长任务只能刷新页面
      expect(batchBtn.textContent, operation).toBe('停止处理');
      expect(batchBtn.disabled).toBe(false);
      expect(batchBtn.classList.contains('is-danger')).toBe(true);
      // 其余操作按钮仍然禁用，避免并发起第二个操作
      expect(
        shadow.querySelector<HTMLButtonElement>('[data-action="scan"]')!.disabled,
      ).toBe(true);
      const before = runner.calls.stop;
      batchBtn.click();
      expect(runner.calls.stop).toBe(before + 1);
      expect(runner.state.busy).toBe(false);
      expect(batchBtn.textContent).toBe('批量处理勾选');
    }

    // 空闲时同一个按钮回到「开始处理」并触发 startBatch
    batchBtn.click();
    expect(runner.calls.startBatch).toBe(1);
    ui.destroy();
  });

  it('renders brand + action icons purely via createElementNS (no innerHTML)', () => {
    // 挂载全过程不允许写 innerHTML：所有 SVG 都由 createElementNS 构建
    const innerHTMLSpy = vi.spyOn(ctx.win.Element.prototype, 'innerHTML', 'set');
    const { ui, runner, shadow } = mount();
    expect(innerHTMLSpy).not.toHaveBeenCalled();
    innerHTMLSpy.mockRestore();

    // 1. 品牌 Squircle：在标题之前，20×20 渐变圆角方块 + 白色 U 线框
    const brandIcon = shadow.querySelector<HTMLElement>('.uph-brand-icon')!;
    const title = shadow.querySelector<HTMLElement>('.uph-brand-title')!;
    expect(brandIcon).toBeTruthy();
    expect(brandIcon.nextElementSibling).toBe(title);
    const brandSvg = brandIcon.querySelector('svg')!;
    expect(brandSvg.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(brandSvg.getAttribute('aria-hidden')).toBe('true');
    expect(brandSvg.getAttribute('focusable')).toBe('false');
    expect(brandSvg.querySelector('path')).toBeTruthy();

    // 2. 任务页 4 枚按钮：图标 + 文本 span，textContent 仍是原中文文案
    const actionButtons = [
      ...shadow.querySelectorAll<HTMLButtonElement>('.uph-actions .uph-btn'),
    ];
    expect(actionButtons.map((button) => button.textContent)).toEqual([
      '批量处理勾选',
      '处理当前页',
      '扫描全部',
      '扫描本单元',
    ]);
    for (const button of actionButtons) {
      const svg = button.querySelector('svg.uph-btn-icon')!;
      expect(svg).toBeTruthy();
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.getAttribute('focusable')).toBe('false');
      expect(svg.getAttribute('stroke')).toBe('currentColor');
      // 图标永远是按钮的第一个子节点，文字在独立的 span 里
      expect(button.firstElementChild).toBe(svg);
      expect(button.querySelector('.uph-btn-label')?.textContent).toBe(button.textContent);
    }

    // 3. 忙 / 闲切换：播放三角 ↔ Stop 方块，图标仍在、文字正确
    const batch = shadow.querySelector<HTMLButtonElement>('[data-action="batch"]')!;
    expect(batch.querySelector('path[fill="currentColor"]')).toBeTruthy();
    runner.state.busy = true;
    runner.emit();
    expect(batch.textContent).toBe('停止处理');
    expect(batch.querySelector('svg.uph-btn-icon')).toBeTruthy();
    expect(batch.querySelector('rect[fill="currentColor"]')).toBeTruthy();
    expect(batch.querySelector('path')).toBeNull();
    runner.state.busy = false;
    runner.emit();
    expect(batch.textContent).toBe('批量处理勾选');
    expect(batch.querySelector('path[fill="currentColor"]')).toBeTruthy();
    expect(batch.querySelector('rect')).toBeNull();

    // 4. 日志页工具栏 5 枚小图标，文案保持不变
    const logButtons = [
      ...shadow.querySelectorAll<HTMLButtonElement>(
        '[data-panel="logs"] .uph-log-toolbar .uph-btn',
      ),
    ];
    expect(logButtons.map((button) => button.textContent)).toEqual([
      '停止处理',
      '复制',
      '导出',
      '导出结构',
      '清空',
    ]);
    for (const button of logButtons) {
      expect(button.querySelector('svg.uph-btn-icon')).toBeTruthy();
    }
    ui.destroy();
  });

  it('locks one panel height and lets all three tabs flex-fill', () => {
    const { ui, shadow } = mount();
    const css = shadow.querySelector('style')!.textContent!;

    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matched = css.match(new RegExp(`${escaped} \\{([^}]*)\\}`));
      expect(matched, selector).toBeTruthy();
      return matched![1];
    };

    // 统一外框高度 + 折叠态显式复位
    const panel = rule('.uph-panel');
    expect(panel).toContain('height: min(76vh, 636px)');
    expect(panel).toContain('min-height: min(56vh, 480px)');
    expect(panel).toContain('max-height: min(84vh, 720px)');
    const collapsed = rule('.uph-panel.is-collapsed');
    expect(collapsed).toContain('height: auto');
    expect(collapsed).toContain('min-height: 0');
    expect(collapsed).toContain('max-height: none');

    // 三页主体都 flex 撑满，不再各自写死高度
    const logView = rule('.uph-log-view');
    expect(logView).toContain('flex: 1 1 auto');
    expect(logView).toContain('min-height: 180px');
    expect(logView).not.toContain('330px');
    expect(logView).not.toContain('max-height');
    expect(rule('.uph-task-list')).not.toContain('max-height');
    expect(rule('.uph-settings')).not.toContain('max-height');

    // 鸿蒙字体排在 Segoe UI 之前
    const host = rule(':host');
    expect(host).toContain('"HarmonyOS Sans SC"');
    expect(host.indexOf('"HarmonyOS Sans SC"')).toBeLessThan(host.indexOf('"Segoe UI"'));
    ui.destroy();
  });

  it('auto-switches to Logs while a batch runs and returns to Tasks when it ends', () => {
    const adapter = new FakeGmAdapter();
    setGmAdapterForTest(adapter);
    const { ui, runner, shadow } = mount();
    const tasksPanel = shadow.querySelector<HTMLElement>('[data-panel="tasks"]')!;
    const logsPanel = shadow.querySelector<HTMLElement>('[data-panel="logs"]')!;
    const stopBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="stop-running"]',
    )!;
    expect(stopBtn.textContent).toBe('停止处理');
    expect(stopBtn.hidden).toBe(true);

    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.emit();
    expect(ui.layout.activeTab).toBe('logs');
    expect(logsPanel.hidden).toBe(false);
    expect(tasksPanel.hidden).toBe(true);
    // 自动跳转后可以就地停止
    expect(stopBtn.hidden).toBe(false);
    // 自动跳转不写回 GM 存储，刷新 / 回目录不会卡在日志页
    const stored = adapter.store.get(PANEL_STORAGE_KEY) as
      | { activeTab?: string }
      | undefined;
    expect(stored?.activeTab ?? 'tasks').toBe('tasks');

    runner.state.busy = false;
    runner.state.operation = null;
    runner.emit();
    expect(ui.layout.activeTab).toBe('tasks');
    expect(tasksPanel.hidden).toBe(false);
    expect(logsPanel.hidden).toBe(true);
    expect(stopBtn.hidden).toBe(true);
    ui.destroy();
  });

  it('mirrors the live activity banner onto the Logs tab while busy', () => {
    const { ui, runner, shadow } = mount();
    const logsBanner = () =>
      shadow.querySelector<HTMLElement>(
        '[data-panel="logs"] [data-role="log-activity"]',
      )!;
    const tasksBanner = () =>
      shadow.querySelector<HTMLElement>('[data-panel="tasks"] .uph-activity')!;
    const read = (banner: HTMLElement) => {
      const count = banner.querySelector<HTMLElement>('.uph-activity-count')!;
      const track = banner.querySelector<HTMLElement>('.uph-progress')!;
      const bar = banner.querySelector<HTMLElement>('.uph-progress-bar')!;
      return {
        hidden: banner.hidden,
        text: banner.querySelector('.uph-activity-text')!.textContent,
        count: count.hidden ? null : count.textContent,
        indeterminate: track.classList.contains('is-indeterminate'),
        width: bar.style.width,
      };
    };

    // 两枚横幅都存在；空闲态都隐藏
    expect(logsBanner()).toBeTruthy();
    expect(tasksBanner()).toBeTruthy();
    expect(read(logsBanner()).hidden).toBe(true);
    expect(read(tasksBanner()).hidden).toBe(true);

    // 忙碌 + 有总数：任务名 + 进度比 + 确定进度条宽度
    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.state.status = '正在处理';
    runner.state.activeTaskTitle = 'Unit 1 Alpha';
    runner.state.progress = { completed: 2, total: 5 };
    runner.emit();

    const busy = {
      hidden: false,
      text: '正在处理：Unit 1 Alpha',
      count: '2/5',
      indeterminate: false,
      width: '40%',
    };
    expect(read(logsBanner())).toEqual(busy);
    expect(read(tasksBanner())).toEqual(busy);

    // 忙碌但无总数：切换为不确定滑动光条并隐藏计数
    runner.state.activeTaskTitle = '';
    runner.state.progress = { completed: 0, total: 0 };
    runner.emit();

    const indeterminate = {
      hidden: false,
      text: '正在处理…',
      count: null,
      indeterminate: true,
      width: '35%',
    };
    expect(read(logsBanner())).toEqual(indeterminate);
    expect(read(tasksBanner())).toEqual(indeterminate);

    // 空闲态自动隐藏
    runner.state.busy = false;
    runner.state.operation = null;
    runner.state.status = '就绪';
    runner.state.progress = { completed: 0, total: 0 };
    runner.emit();
    expect(read(logsBanner()).hidden).toBe(true);
    expect(read(tasksBanner()).hidden).toBe(true);
    ui.destroy();
  });

  it('auto-switches to Logs for a quick solve as well', () => {
    const { ui, runner, shadow } = mount();
    const tasksPanel = shadow.querySelector<HTMLElement>('[data-panel="tasks"]')!;
    const logsPanel = shadow.querySelector<HTMLElement>('[data-panel="logs"]')!;

    shadow.querySelector<HTMLElement>('[data-action="quick"]')!.click();
    runner.state.busy = true;
    runner.state.operation = 'quick';
    runner.emit();
    expect(ui.layout.activeTab).toBe('logs');
    expect(logsPanel.hidden).toBe(false);

    runner.state.busy = false;
    runner.state.operation = null;
    runner.emit();
    expect(ui.layout.activeTab).toBe('tasks');
    expect(tasksPanel.hidden).toBe(false);
    ui.destroy();
  });

  it('keeps the Tasks tab while scanning so results stay visible', () => {
    const { ui, runner, shadow } = mount();
    const tasksPanel = shadow.querySelector<HTMLElement>('[data-panel="tasks"]')!;
    const stopBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="stop-running"]',
    )!;
    for (const operation of ['scan', 'scan_unit'] as const) {
      runner.state.busy = true;
      runner.state.operation = operation;
      runner.emit();
      expect(ui.layout.activeTab, operation).toBe('tasks');
      expect(tasksPanel.hidden).toBe(false);
      expect(stopBtn.hidden).toBe(false);
      runner.state.busy = false;
      runner.state.operation = null;
      runner.emit();
      expect(ui.layout.activeTab, operation).toBe('tasks');
    }
    ui.destroy();
  });

  it('does not yank the user back after a manual tab switch mid-run', () => {
    const { ui, runner, shadow } = mount();

    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.emit();
    expect(ui.layout.activeTab).toBe('logs');

    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    expect(ui.layout.activeTab).toBe('settings');

    runner.state.busy = false;
    runner.state.operation = null;
    runner.emit();
    expect(ui.layout.activeTab).toBe('settings');
    ui.destroy();
  });

  it('stops the running task from the Logs toolbar', () => {
    const { ui, runner, shadow } = mount();
    const stopBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="stop-running"]',
    )!;

    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.emit();
    expect(stopBtn.hidden).toBe(false);

    stopBtn.click();
    expect(runner.calls.stop).toBe(1);
    expect(runner.state.busy).toBe(false);
    expect(stopBtn.hidden).toBe(true);
    ui.destroy();
  });

  it('keeps 必修/选修, 计分 and 完成状态 as three orthogonal visual axes', () => {
    const tasks = [
      makeTask({
        id: 'task-0',
        l1_title: 'Scored required',
        is_compulsory: true,
        is_scored: true,
        status: 'done',
        score: 100,
      }),
      makeTask({
        id: 'task-1',
        l1_title: 'Doing elective',
        is_compulsory: false,
        is_scored: true,
        status: 'doing',
      }),
      makeTask({
        id: 'task-2',
        l1_title: 'Ungraded elective',
        is_compulsory: false,
        is_scored: false,
        status: 'todo',
      }),
      makeTask({
        id: 'task-3',
        l1_title: 'Abnormal required',
        is_compulsory: true,
        is_scored: false,
        status: 'done',
        score: 55,
        score_abnormal: true,
      }),
      makeTask({
        id: 'task-4',
        l1_title: 'Unknown state',
        is_compulsory: true,
        status: 'unknown',
      }),
    ];
    const { ui, shadow } = mount(tasks);
    const row = (id: string): HTMLElement =>
      shadow.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!;
    const reqBadge = (id: string): HTMLElement =>
      row(id).querySelector<HTMLElement>('.uph-req-badge')!;
    const scoring = (id: string): HTMLElement =>
      row(id).querySelector<HTMLElement>('.uph-task-scoring')!;
    const side = (id: string): HTMLElement =>
      row(id).querySelector<HTMLElement>('.uph-task-side .uph-task-status')!;

    // 轴线 1：必修 = 实心蓝；选修 = 空心灰
    expect(reqBadge('task-0').textContent).toBe('必修');
    expect(reqBadge('task-0').classList.contains('is-required')).toBe(true);
    expect(reqBadge('task-1').textContent).toBe('选修');
    expect(reqBadge('task-1').classList.contains('is-elective')).toBe(true);
    // 选修 + 不计分 → 整行降权
    expect(row('task-2').classList.contains('is-low-priority')).toBe(true);
    expect(row('task-0').classList.contains('is-low-priority')).toBe(false);

    // 轴线 2：计分 = 暖金要点；不计分 = 灰虚线框
    expect(scoring('task-0').textContent).toBe('● 计分');
    expect(scoring('task-0').classList.contains('is-scored')).toBe(true);
    expect(scoring('task-2').textContent).toBe('不计分');
    expect(scoring('task-2').classList.contains('is-ungraded')).toBe(true);
    expect(scoring('task-4').textContent).toBe('计分未知');
    expect(scoring('task-4').classList.contains('is-unknown')).toBe(true);
    // 计分胶囊已搬到第 2 行，右列不再重复计分文案
    expect(
      row('task-0').querySelector('.uph-task-meta-row .uph-task-scoring'),
    ).toBeTruthy();
    expect(row('task-0').querySelector('.uph-task-side .uph-task-scoring')).toBeNull();

    // 轴线 3：右列只用字形前缀 + 专属色
    expect(side('task-0').textContent).toBe('✓ 100 分');
    expect(side('task-0').classList.contains('is-score')).toBe(true);
    expect(side('task-1').textContent).toBe('◐ 进行中');
    expect(side('task-1').classList.contains('is-doing')).toBe(true);
    expect(side('task-2').textContent).toBe('○ 未完成');
    expect(side('task-2').classList.contains('is-todo')).toBe(true);
    expect(side('task-3').textContent).toBe('⚠ 55 分');
    expect(side('task-3').classList.contains('is-abnormal')).toBe(true);
    expect(side('task-4').textContent).toBe('? 未知');
    expect(side('task-4').classList.contains('is-unknown')).toBe(true);
    ui.destroy();
  });

  it('registers the six GM menu commands', async () => {
    const adapter = new FakeGmAdapter();
    setGmAdapterForTest(adapter);
    const runner = new FakeRunner(makeSnapshot());
    const ui = new WorkbenchUI({ runner, win: ctx.win, doc: ctx.doc });
    ui.registerMenuCommands();
    expect(adapter.menus.size).toBe(6);
    expect([...adapter.menus.keys()]).toEqual([
      '显示 / 隐藏 U校园 AI 工作台',
      '折叠 / 展开 U校园 AI 工作台',
      '重置工作台位置',
      '快速处理当前页',
      '清除官方答案缓存',
      '导出当前页面结构快照',
    ]);

    // 快速处理当前页 → runner.quickSolve()
    adapter.menus.get('快速处理当前页')?.();
    expect(runner.calls.quick).toBe(1);

    // 清除官方答案缓存 → runner.clearAnswerCache()
    adapter.menus.get('清除官方答案缓存')?.();
    expect(runner.calls.clearCache).toBe(1);

    const wasCollapsed = ui.layout.collapsed;
    adapter.menus.get('折叠 / 展开 U校园 AI 工作台')?.();
    expect(ui.layout.collapsed).toBe(!wasCollapsed);

    const wasHidden = ui.layout.hidden;
    adapter.menus.get('显示 / 隐藏 U校园 AI 工作台')?.();
    expect(ui.layout.hidden).toBe(!wasHidden);

    // 导出当前页面结构快照 → runner.exportPageStructure() + 文件下载
    const downloads: CapturedDownload[] = [];
    stubDownloads(ctx.win, downloads);
    runner.structureSnapshot = () =>
      capturePageStructureSnapshot({ doc: ctx.doc, win: ctx.win, pageKind: 'player_v2' });
    adapter.menus.get('导出当前页面结构快照')?.();
    await flushMicrotasks();
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toMatch(/^unipus-page-structure-\d{8}-\d{6}\.json$/);
    ui.destroy();
  });

  it('clamps the panel inside a narrow viewport after expanding', () => {
    // 展开宽度固定 410px：innerWidth=1000 时最大 x = 1000 - 410 - 12 = 578
    const narrow = createWindow();
    Object.defineProperty(narrow.win, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(narrow.win, 'innerHeight', { configurable: true, value: 800 });
    const adapter = new FakeGmAdapter();
    adapter.store.set(PANEL_STORAGE_KEY, {
      x: 920,
      y: 40,
      collapsed: false,
      hidden: false,
      activeTab: 'tasks',
    });
    setGmAdapterForTest(adapter);

    const runner = new FakeRunner(makeSnapshot());
    const ui = new WorkbenchUI({ runner, win: narrow.win, doc: narrow.doc });
    const host = narrow.doc.getElementById(PANEL_HOST_ID)!;
    expect(ui.layout.x).toBe(578);
    expect(host.style.left).toBe('578px');

    // 折叠后宽度变小，再展开回到 410px：仍然不越界
    ui.setCollapsed(true);
    expect(ui.layout.x).toBeLessThanOrEqual(1000 - 180 - 12);
    ui.setCollapsed(false);
    expect(ui.layout.x).toBe(578);

    // 重置位置也不会超出右边缘
    ui.resetPosition();
    expect(ui.layout.x).toBeLessThanOrEqual(578);
    expect(ui.layout.x).toBeGreaterThanOrEqual(8);
    ui.destroy();
  });

  it('renders a tiered settings layout and drops the legacy token_full field', () => {
    const { ui, runner, shadow } = mount();
    shadow.querySelector<HTMLElement>('[data-tab="settings"]')!.click();

    // token_full 不再出现在 UI，但保存其它字段时必须原样保留已有值
    expect(shadow.querySelector('[data-field="token_full"]')).toBeNull();
    runner.state.config = { ...runner.state.config, token_full: 'legacy-token' };
    runner.emit();

    const model = shadow.querySelector<HTMLInputElement>('[data-field="model"]')!;
    const dirtyHint = shadow.querySelector<HTMLElement>('[data-role="dirty-hint"]')!;
    expect(dirtyHint.hidden).toBe(true);
    model.value = 'gpt-hierarchy';
    model.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(dirtyHint.hidden).toBe(false);
    expect(dirtyHint.textContent).toBe('有未保存更改');

    shadow.querySelector<HTMLElement>('[data-action="save-config"]')!.click();
    expect(runner.calls.updateConfig.at(-1)?.model).toBe('gpt-hierarchy');
    expect(runner.calls.updateConfig.at(-1)?.token_full).toBe('legacy-token');
    expect(dirtyHint.hidden).toBe(true);

    // Tier 1：常驻展开
    for (const group of ['api', 'common']) {
      const el = shadow.querySelector<HTMLElement>(`[data-group="${group}"]`)!;
      expect(el, group).toBeTruthy();
      expect(el.tagName, group).not.toBe('DETAILS');
      expect(el.hidden, group).toBe(false);
    }
    // Tier 2：全部是默认折叠的 <details>
    for (const group of [
      'api-more',
      'answer-api-advanced',
      'thresholds-video',
      'speech',
      'advanced',
    ]) {
      const el = shadow.querySelector<HTMLDetailsElement>(`[data-group="${group}"]`)!;
      expect(el, group).toBeTruthy();
      expect(el.tagName, group).toBe('DETAILS');
      expect(el.open, group).toBe(false);
    }

    // 保存按钮位于粘性底栏，而不是滚动列表里
    const scroll = shadow.querySelector<HTMLElement>('.uph-settings')!;
    const saveBtn = shadow.querySelector<HTMLElement>('[data-action="save-config"]')!;
    expect(scroll.contains(saveBtn)).toBe(false);
    expect(shadow.querySelector('.uph-settings-footer')!.contains(saveBtn)).toBe(true);

    // 导出 / 导入配置时自动展开「调试与配置导入导出」折叠卡
    shadow.querySelector<HTMLElement>('[data-action="import-config"]')!.click();
    expect(shadow.querySelector<HTMLDetailsElement>('[data-group="advanced"]')!.open).toBe(true);
    expect(shadow.querySelector<HTMLElement>('[data-role="import-box"]')!.hidden).toBe(false);

    ui.destroy();
  });

  it('gives the tasks page a page-aware single hero action', () => {
    const { ui, runner, shadow } = mount();
    const actionButtons = (): HTMLButtonElement[] => [
      ...shadow.querySelectorAll<HTMLButtonElement>(
        '[data-action="scan"], [data-action="scan-unit"], [data-action="quick"], [data-action="batch"]',
      ),
    ];
    const primaryActions = (): string[] =>
      actionButtons()
        .filter((button) => button.classList.contains('is-primary'))
        .map((button) => String(button.dataset.action));

    // 头部不再渲染页面类型胶囊（拥挤）+ 任务 Tab 数量徽标
    expect(shadow.querySelector('[data-role="page-kind"]')).toBeNull();
    expect(shadow.querySelector<HTMLElement>('[data-tab="tasks"]')!.textContent).toContain('3');

    // 3 个 KPI 指标：已选 1 / 待完成 2 / 已完成 1
    expect(shadow.querySelector('[data-role="stat-selected"]')!.textContent).toContain('1');
    expect(shadow.querySelector('[data-role="stat-pending"]')!.textContent).toContain('2');
    expect(shadow.querySelector('[data-role="stat-done"]')!.textContent).toContain('1');

    // 目录页已有任务 → 主按钮是「开始处理」，且全场只有一个主按钮
    expect(primaryActions()).toEqual(['batch']);

    // 目录页 0 任务 → 「扫描全部」晋升主按钮
    runner.state.tasks = [];
    runner.state.selectedIds = [];
    runner.emit();
    expect(primaryActions()).toEqual(['scan']);

    // 播放器页 → 「处理当前页」是唯一主按钮
    runner.state.tasks = makeTasks();
    runner.state.selectedIds = ['task-0'];
    runner.state.pageKind = 'player_v2';
    runner.emit();
    expect(primaryActions()).toEqual(['quick']);
    expect(shadow.querySelector('[data-role="page-kind"]')).toBeNull();

    // 忙碌时没有任何主按钮：batch 变红并承担「停止处理」
    runner.state.busy = true;
    runner.state.operation = 'run';
    runner.emit();
    expect(primaryActions()).toEqual([]);
    const batch = shadow.querySelector<HTMLButtonElement>('[data-action="batch"]')!;
    expect(batch.textContent).toBe('停止处理');
    expect(batch.classList.contains('is-danger')).toBe(true);
    expect(batch.classList.contains('is-hero')).toBe(true);
    ui.destroy();
  });

  it('does not mount inside a child iframe', () => {
    const frame = ctx.doc.createElement('iframe');
    ctx.doc.body.appendChild(frame);
    const childWin = frame.contentWindow as Window & typeof globalThis;
    const childDoc = childWin.document;
    expect(childWin.self).not.toBe(childWin.top);
    const runner = new FakeRunner(makeSnapshot());
    const ui = new WorkbenchUI({ runner, win: childWin, doc: childDoc });
    expect(ui.mounted).toBe(false);
    expect(childDoc.getElementById(PANEL_HOST_ID)).toBeNull();
  });
});

// --------------------------------------------------------------------------- //
// Logger 跨页持久化
// --------------------------------------------------------------------------- //

describe('Logger persistence', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  it('restores history across Logger instances only when persist: true', () => {
    const first = new Logger({ persist: true });
    first.info('页面一');
    first.success('页面一跳转');

    const second = new Logger({ persist: true });
    expect(second.entries.map((entry) => entry.message)).toEqual(['页面一', '页面一跳转']);
    // id 继续递增，避免面板 key 冲突
    expect(second.entries.map((entry) => entry.id)).toEqual([1, 2]);

    second.warn('页面二');
    const third = new Logger({ persist: true });
    expect(third.entries.map((entry) => entry.message)).toEqual([
      '页面一',
      '页面一跳转',
      '页面二',
    ]);
    expect(third.entries.map((entry) => entry.id)).toEqual([1, 2, 3]);
    expect(third.entries[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // 默认（persist: false）不读存储，保证离线单测隔离
    expect(new Logger().size).toBe(0);
  });

  it('keeps the latest 300 persisted entries and clears them with clear()', () => {
    const writer = new Logger({ persist: true });
    for (let index = 1; index <= 320; index += 1) writer.info(`m-${index}`);

    const reader = new Logger({ persist: true });
    expect(reader.size).toBe(300);
    expect(reader.entries[0].message).toBe('m-21');
    expect(reader.entries[299].message).toBe('m-320');

    reader.clear();
    expect(reader.size).toBe(0);
    expect(getGmAdapter().getValue(LOG_STORAGE_KEY, null)).toBeNull();
    expect(new Logger({ persist: true }).size).toBe(0);
  });

  it('carries AppRunner logs across page loads unless persistLogs is false', () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://uai.unipus.cn/pc.html#/course-v2:abc',
    );
    const options = {
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    };
    const first = new AppRunner(options);
    first.logger.info('跨页持久化标记');
    first.dispose();

    const second = new AppRunner(options);
    expect(second.snapshot().logs.some((entry) => entry.message === '跨页持久化标记')).toBe(true);
    second.dispose();

    const isolated = new AppRunner({ ...options, persistLogs: false });
    expect(isolated.snapshot().logs.some((entry) => entry.message === '跨页持久化标记')).toBe(
      false,
    );
    isolated.dispose();

    // 注入自定义 logger 时不接管持久化
    const custom = new Logger();
    const injected = new AppRunner({ ...options, logger: custom });
    expect(injected.logger).toBe(custom);
    expect(custom.entries.some((entry) => entry.message === '跨页持久化标记')).toBe(false);
    injected.dispose();
    dom.window.close();
  });

  it('isolates AppRunner logs per tab across subdomain navigation vs reopened tabs', () => {
    const dir = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    const sameTabPlayer = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/course/1',
    );
    const reopened = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );

    const dirRunner = new AppRunner({
      win: dir.win,
      doc: dir.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    dirRunner.logger.info('目录页日志');
    // 同标签页跨子域跳转后保留 window.name（同一 tabId）
    sameTabPlayer.win.name = dir.win.name;
    dirRunner.dispose();

    const playerRunner = new AppRunner({
      win: sameTabPlayer.win,
      doc: sameTabPlayer.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    expect(playerRunner.snapshot().logs.some((entry) => entry.message === '目录页日志')).toBe(true);
    playerRunner.dispose();

    // 关闭标签页再新开标签页：全新 window.name / tabId，不再带出旧日志
    const reopenedRunner = new AppRunner({
      win: reopened.win,
      doc: reopened.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    expect(reopenedRunner.tabId).not.toBe(dirRunner.tabId);
    expect(reopenedRunner.snapshot().logs.some((entry) => entry.message === '目录页日志')).toBe(false);
    reopenedRunner.dispose();

    dir.dom.window.close();
    sameTabPlayer.dom.window.close();
    reopened.dom.window.close();
  });

  it('expires old persisted logs, drops legacy global arrays, isolates clear(), and caps scopes', () => {
    // 1) 升级前遗留的旧版无作用域数组不会在新标签页复活，且会被自动清理
    getGmAdapter().setValue(LOG_STORAGE_KEY, [
      { id: 1, time: '10:00:00', message: '陈年旧日志', level: 'info' },
    ]);
    const page = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    const runner = new AppRunner({
      win: page.win,
      doc: page.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    expect(runner.snapshot().logs.some((entry) => entry.message === '陈年旧日志')).toBe(false);
    expect(getGmAdapter().getValue(LOG_STORAGE_KEY, null)).toBeNull();
    runner.dispose();
    page.dom.window.close();

    // 2) 超过 persistMaxAgeMs 自动过期清理
    let clock = 1_700_000_000_000;
    const writer = new Logger({ persist: true, persistScope: 'tab-ttl', now: () => clock });
    writer.info('快过期的日志');
    clock += LOG_PERSIST_MAX_AGE_MS + 1;
    const expiredReader = new Logger({ persist: true, persistScope: 'tab-ttl', now: () => clock });
    expect(expiredReader.size).toBe(0);
    expect(getGmAdapter().getValue(LOG_STORAGE_KEY, null)).toBeNull();

    // 3) 多标签页并存互不串扰，clear() 只清空当前标签页，超出上限淘汰最旧槽位
    const totalScopes = LOG_PERSIST_MAX_SCOPES + 2;
    for (let i = 0; i < totalScopes; i += 1) {
      clock += 1000;
      const scoped = new Logger({ persist: true, persistScope: `tab-${i}`, now: () => clock });
      scoped.info(`log-${i}`);
    }
    const stored = getGmAdapter().getValue<{
      version: number;
      scopes: Record<string, unknown>;
    }>(LOG_STORAGE_KEY, { version: 2, scopes: {} });
    const keptKeys = Object.keys(stored.scopes);
    expect(keptKeys).toHaveLength(LOG_PERSIST_MAX_SCOPES);
    expect(keptKeys).not.toContain('tab-0');
    expect(keptKeys).not.toContain('tab-1');
    expect(keptKeys).toContain(`tab-${totalScopes - 1}`);

    const tabA = new Logger({ persist: true, persistScope: `tab-${totalScopes - 2}`, now: () => clock });
    const tabB = new Logger({ persist: true, persistScope: `tab-${totalScopes - 1}`, now: () => clock });
    tabA.clear();
    expect(new Logger({ persist: true, persistScope: `tab-${totalScopes - 2}`, now: () => clock }).size).toBe(0);
    expect(new Logger({ persist: true, persistScope: `tab-${totalScopes - 1}`, now: () => clock }).entries[0]?.message).toBe(
      `log-${totalScopes - 1}`,
    );
    expect(tabB.size).toBe(1);
  });
});

// --------------------------------------------------------------------------- //
// AppRunner
// --------------------------------------------------------------------------- //

describe('AppRunner', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  it('refreshes pageKind on SPA route changes before acting', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/home',
    );
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    expect(runner.pageKind).toBe('ucloud_home');

    // React SPA：不整页刷新，只改 history
    win.history.pushState({}, '', '/app/cmgt/resource-detail/999');

    expect(runner.refreshPageKind()).toBe('ucloud_directory');
    expect(runner.snapshot().pageKind).toBe('ucloud_directory');
    runner.dispose();
    dom.window.close();
  });

  it('recovers from the 等待登录 status once a live token shows up', () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
    );
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    runner.setStatus('等待登录');

    // 仍未登录：保持等待
    runner.refreshPageKind();
    expect(runner.snapshot().status).toBe('等待登录');

    win.localStorage.setItem('__token', JSON.stringify({ jwt: 'jwt-live' }));
    runner.refreshPageKind();
    expect(runner.snapshot().status).toBe('就绪');
    runner.dispose();
    dom.window.close();
  });

  it('keeps the login screen in 等待登录 even when an old token remains in storage', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body><form><input id="username"><input id="password"></form></body></html>',
      'https://sso.unipus.cn/sso/login?service=x',
    );
    win.localStorage.setItem('__token', JSON.stringify({ jwt: 'stale-token' }));
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    await runner.onPageReady();
    runner.refreshPageKind();

    expect(runner.snapshot().pageKind).toBe('sso');
    expect(runner.snapshot().status).toBe('等待登录');
    runner.dispose();
    dom.window.close();
  });

  it('keeps the active batch task while an SSO redirect is open', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body><form><input id="username"><input id="password"></form></body></html>',
      'https://sso.unipus.cn/sso/login?service=x',
    );
    const session = new SessionStore();
    session.setTasks([makeTask({ id: 'task-0', is_compulsory: true, status: 'todo' })]);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/123');
    session.setActiveTask('task-0');
    const runner = new AppRunner({
      win,
      doc,
      session,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    await runner.onPageReady();

    expect(runner.snapshot().pageKind).toBe('sso');
    expect(runner.snapshot().status).toBe('等待登录');
    expect(session.state.running).toBe(true);
    expect(session.state.activeTaskId).toBe('task-0');
    runner.dispose();
    dom.window.close();
  });

  it('toggles the background guard while a current-page study session runs', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const guard = installBackgroundGuard(win)!;
    expect(guard).toBeTruthy();
    guard.allowEvents = true;
    let clock = 1_000_000;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      now: () => clock,
      sleepFn: async () => {
        clock += 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const pending = runner.startStudy(1, [], { currentPageOnly: true });
    // 进入计时循环前就必须屏蔽后台事件（否则 Tab 切后台会被节流）
    expect(guard.allowEvents).toBe(false);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(guard.allowEvents).toBe(true);
    const snapshot = runner.snapshot();
    expect(snapshot.study?.kind).toBe('current');
    expect(snapshot.study?.elapsedMs).toBe(60_000);
    expect(snapshot.studyRunning).toBe(false);
    expect(snapshot.studyCanResume).toBe(false);
    expect(snapshot.logs.some((entry) => entry.message.includes('仅挂当前页'))).toBe(true);
    runner.dispose();
    dom.window.close();
  });

  it('ignores the credit of a sleep / freeze gap in study mode', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    let clock = 5_000_000;
    let ticks = 0;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      now: () => clock,
      sleepFn: async () => {
        ticks += 1;
        clock += ticks === 5 ? 200_000 : 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      studyMaxDeltaMs: 5000,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await runner.startStudy(1, [], { currentPageOnly: true });
    expect(result.ok).toBe(true);
    // 要有 60 次 1s 的有效停留；若 200s 跳变被计入只需 6 次
    expect(ticks).toBeGreaterThanOrEqual(60);
    expect(runner.snapshot().study?.elapsedMs).toBe(60_000);
    expect(
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('检测到系统休眠或页面冻结')),
    ).toBe(true);
    runner.dispose();
    dom.window.close();
  });

  it('keeps study time in memory and flushes it on pause / stop', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    let clock = 9_000_000;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      now: () => clock,
      // 让出一整个宏任务，否则计时循环会在同一个微任务链里直接跑完
      sleepFn: () => new Promise<void>((resolve) => setTimeout(() => { clock += 1000; resolve(); }, 0)),
      studyTickMs: 1,
      // 大到永不自动落盘：只能靠暂停 / 停止 / 卸载触发的显式 flush
      studyFlushMs: 600_000,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const pending = runner.startStudy(10, [], { currentPageOnly: true });
    await waitForCondition(() => (runner.snapshot().study?.elapsedMs ?? 0) >= 3000);
    expect(runner.snapshot().study?.elapsedMs).toBeGreaterThan(0);
    expect(new SessionStore().state.study?.elapsedMs ?? 0).toBe(0);

    runner.pauseStudy(true);
    const paused = new SessionStore().state.study!;
    expect(paused.paused).toBe(true);
    expect(paused.elapsedMs).toBeGreaterThan(0);

    runner.pauseStudy(false);
    await waitForCondition(() => (runner.snapshot().study?.elapsedMs ?? 0) > paused.elapsedMs);
    runner.stop();
    const stopped = new SessionStore().state.study!;
    expect(stopped.elapsedMs).toBeGreaterThan(paused.elapsedMs);
    expect(new SessionStore().running).toBe(false);
    expect(runner.snapshot().studyCanResume).toBe(true);
    await pending;
    runner.dispose();
    dom.window.close();
  });

  it('flushes pending study time before dispose', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    let clock = 12_000_000;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      now: () => clock,
      // 让出一整个宏任务，否则计时循环会在同一个微任务链里直接跑完
      sleepFn: () => new Promise<void>((resolve) => setTimeout(() => { clock += 1000; resolve(); }, 0)),
      studyTickMs: 1,
      studyFlushMs: 600_000,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const pending = runner.startStudy(10, [], { currentPageOnly: true });
    await waitForCondition(() => (runner.snapshot().study?.elapsedMs ?? 0) >= 3000);
    expect(new SessionStore().state.study?.elapsedMs ?? 0).toBe(0);

    runner.dispose();
    const persisted = new SessionStore();
    expect(persisted.state.study?.elapsedMs).toBeGreaterThan(0);
    expect(persisted.state.study?.kind).toBe('current');
    // 当前页计划会在页面重载 / 关闭后保留，可以点「继续上次」
    expect(persisted.running).toBe(true);
    await pending;
    dom.window.close();
  });

  it('skips an unopenable task in study mode and redistributes its time', async () => {
    const { win, doc, dom } = createWindow();
    const session = new SessionStore();
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Locked', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Openable', status: 'todo' }),
    ]);
    const opened: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return String(task.id) === 'task-0' ? 'locked' : 'opened';
      },
      studyRng: () => 0.5,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await runner.startStudy(3, ['task-0', 'task-1'], { muteMedia: false });
    expect(result.ok).toBe(true);
    expect(opened).toEqual(['task-0', 'task-1']);
    const plan = session.load().study!;
    expect(plan.currentIndex).toBe(1);
    expect(plan.segments).toHaveLength(2);
    expect(plan.segments[0].skipped).toBe(true);
    expect(plan.segments[0].targetMs).toBe(0);
    expect(plan.segments[1].targetMs).toBe(180_000);
    expect(plan.muteMedia).toBe(false);
    expect(session.state.activeTaskId).toBe('task-1');
    expect(session.state.failedIds).toEqual([]);
    expect(
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('学习时长模式无法打开任务')),
    ).toBe(true);
    runner.stop();
    runner.dispose();
    dom.window.close();
  });

  it('skipStudyTask redistributes the current segment and opens the next task', async () => {
    const { win, doc, dom } = createWindow();
    const session = new SessionStore();
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'First', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Second', status: 'todo' }),
    ]);
    const opened: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return 'opened';
      },
      studyRng: () => 0.5,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    await runner.startStudy(3, ['task-0', 'task-1']);
    expect(opened).toEqual(['task-0']);
    expect(session.load().study?.segments[0].targetMs).toBe(90_000);

    const skipped = runner.skipStudyTask();
    expect(skipped.ok).toBe(true);
    await waitForCondition(() => opened.includes('task-1'));
    expect(opened).toEqual(['task-0', 'task-1']);
    const after = session.load().study!;
    expect(after.currentIndex).toBe(1);
    expect(after.segments[0].targetMs).toBe(0);
    expect(after.segments[1].targetMs).toBe(180_000);
    expect(session.state.activeTaskId).toBe('task-1');
    runner.stop();
    runner.dispose();
    dom.window.close();
  });

  it('resumes a stopped current-page plan from the player page', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const session = new SessionStore();
    session.startCurrentStudy(
      buildStudyPlan({ kind: 'current', ids: [], totalMs: 60_000 }),
    );
    session.claimOwnership('tab-a');
    session.recordStudyTime(STUDY_CURRENT_TASK_ID, 'tab-a', 30_000);
    session.stop();
    expect(session.state.study?.elapsedMs).toBe(30_000);

    let clock = 20_000_000;
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      now: () => clock,
      sleepFn: async () => {
        clock += 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await runner.resumeStudy();
    expect(result.ok).toBe(true);
    expect(session.state.study?.elapsedMs).toBe(60_000);
    expect(session.running).toBe(false);
    runner.dispose();
    dom.window.close();
  });

  it('refuses current-page-only study outside player pages', async () => {
    const { win, doc, dom } = createWindow();
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await runner.startStudy(5, [], { currentPageOnly: true });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('仅挂当前页');
    expect(runner.session.running).toBe(false);
    runner.dispose();
    dom.window.close();
  });

  it('submits the current page right after study time is filled (study + submit)', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 100, question_types: ['SINGLE_CHOICE'] }],
    });
    let clock = 1_000_000;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      now: () => clock,
      sleepFn: async () => {
        clock += 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await runner.startStudy(1, [], { currentPageOnly: true, submit: true });
    expect(result.ok).toBe(true);
    const snapshot = runner.snapshot();
    // 停留挂满后才作答：提交一次，且自动提交打开
    expect(orchestrator.v2Calls).toBe(1);
    expect(orchestrator.v2Options[0].autoSubmit).toBe(true);
    expect(snapshot.study?.submitAfterSegment).toBe(true);
    expect(snapshot.study?.elapsedMs).toBe(60_000);
    expect(snapshot.study?.segments[0].submitState).toBe('done');
    expect(snapshot.study?.currentIndex).toBe(1);
    expect(snapshot.studyRunning).toBe(false);
    expect(snapshot.studySubmitting).toBe(false);
    expect(snapshot.progress).toEqual({ completed: 1, total: 1 });
    const logs = snapshot.logs.map((entry) => entry.message);
    expect(logs.some((message) => message.includes('本题停留完成，开始作答并提交'))).toBe(true);
    expect(logs.some((message) => message.includes('当前页面处理完成，得分 100'))).toBe(true);
    expect(logs.some((message) => message.includes('学习时长计划完成'))).toBe(true);
    runner.dispose();
    dom.window.close();
  });

  it('submits each task after its segment fills in batch study + submit mode', async () => {
    const { win, doc, dom } = createWindow();
    const session = new SessionStore();
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'First', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Second', status: 'todo' }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    const opened: string[] = [];
    const visited: string[] = [];
    const directoryRunner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-dir',
      config: makeConfig(),
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return 'opened';
      },
      navigate: (url) => visited.push(url),
      studyRng: () => 0.5,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await directoryRunner.startStudy(3, ['task-0', 'task-1'], { submit: true });
    expect(result.ok).toBe(true);
    expect(opened).toEqual(['task-0']);
    expect(session.state.study?.submitAfterSegment).toBe(true);
    expect(session.state.activeTaskId).toBe('task-0');
    // 题目已打开但还没挂满：此时绝不能提前作答提交
    expect(session.state.study?.segments[0].submitState).toBeUndefined();

    // 任务页加载：挂满 task-0 的分段后当场作答并提交，再回目录接力 task-1
    const player = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(player.doc);
    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 100, question_types: ['SINGLE_CHOICE'] }],
    });
    let clock = 2_000_000;
    const playerRunner = new AppRunner({
      win: player.win,
      doc: player.doc,
      session,
      tabId: 'tab-player',
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      navigate: (url) => visited.push(url),
      now: () => clock,
      sleepFn: async () => {
        clock += 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    await playerRunner.onPageReady();
    expect(orchestrator.v2Calls).toBe(1);
    expect(orchestrator.v2Options[0].autoSubmit).toBe(true);
    const state = session.load();
    expect(state.study?.segments[0].submitState).toBe('done');
    expect(state.study?.currentIndex).toBe(1);
    expect(state.study?.segments[1].submitState).toBeUndefined();
    expect(state.completedCount).toBe(1);
    expect(state.totalCount).toBe(2);
    expect(state.tasks.find((task) => task.id === 'task-0')?.status).toBe('done');
    expect(state.tasks.find((task) => task.id === 'task-0')?.session_score).toBe(100);
    // 学习时长进度不靠勾选计数：提交后勾选保持原样
    expect(state.selectedIds).toEqual(['task-0', 'task-1']);
    expect(state.running).toBe(true);
    expect(visited).toHaveLength(1);
    expect(visited[0]).toContain('/app/cmgt/resource-detail/');
    expect(
      playerRunner
        .snapshot()
        .logs.some((entry) => entry.message.includes('返回课程目录继续下一项')),
    ).toBe(true);
    playerRunner.dispose();
    directoryRunner.dispose();
    dom.window.close();
    player.dom.window.close();
  });

  it('resumes a pending study submit after refresh without re-dwelling or double submitting', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const session = new SessionStore();
    session.setTasks([makeTask({ id: 'task-0', l1_title: 'Pending', status: 'todo' })]);
    session.startBatch(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
      buildStudyPlan({
        kind: 'batch',
        ids: ['task-0'],
        totalMs: 60_000,
        submitAfterSegment: true,
      }),
    );
    session.setActiveTask('task-0');
    session.claimOwnership('tab-a');
    const recorded = session.recordStudyTime('task-0', 'tab-a', 60_000);
    expect(recorded.segmentDone).toBe(true);
    expect(session.state.study?.segments[0].submitState).toBe('pending');
    expect(session.state.study?.currentIndex).toBe(0);

    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 95, question_types: ['SINGLE_CHOICE'] }],
    });
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      // 待提交恢复不应再进入计时循环
      sleepFn: async () => {
        throw new Error('pending submit should not dwell again');
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    await runner.onPageReady();
    expect(orchestrator.v2Calls).toBe(1);
    const after = session.load();
    expect(after.study?.segments[0].submitState).toBe('done');
    expect(after.study?.currentIndex).toBe(1);
    expect(after.study?.elapsedMs).toBe(60_000);
    expect(after.completedCount).toBe(1);
    expect(after.tasks.find((task) => task.id === 'task-0')?.status).toBe('done');
    expect(
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('学习时长计划完成')),
    ).toBe(true);
    runner.dispose();
    dom.window.close();
  });

  it('keeps a paused pending study submit paused after reload and submits only after unpause', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const session = new SessionStore();
    session.setTasks([makeTask({ id: 'task-0', l1_title: 'Paused Pending', status: 'todo' })]);
    session.startBatch(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
      buildStudyPlan({
        kind: 'batch',
        ids: ['task-0'],
        totalMs: 60_000,
        submitAfterSegment: true,
      }),
    );
    session.setActiveTask('task-0');
    session.claimOwnership('tab-a');
    session.recordStudyTime('task-0', 'tab-a', 60_000);
    session.setStudyPaused(true);

    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 92, question_types: ['SINGLE_CHOICE'] }],
    });
    let pausedTicks = 0;
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      sleepFn: () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            pausedTicks += 1;
            resolve();
          }, 0),
        ),
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const readyPromise = runner.onPageReady();
    await new Promise((resolve) => setTimeout(resolve, 15));
    // 暂停态绝不能绕过检查直接提交
    expect(pausedTicks).toBeGreaterThan(0);
    expect(orchestrator.v2Calls).toBe(0);
    expect(session.load().study?.segments[0].submitState).toBe('pending');

    runner.pauseStudy(false);
    await readyPromise;
    expect(orchestrator.v2Calls).toBe(1);
    expect(session.load().study?.segments[0].submitState).toBe('done');
    expect(session.load().study?.currentIndex).toBe(1);
    runner.dispose();
    dom.window.close();
  });

  it('waits for playerReadyDelayMs before resuming a pending study submit', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const session = new SessionStore();
    session.setTasks([makeTask({ id: 'task-0', l1_title: 'Ready Delay', status: 'todo' })]);
    session.startBatch(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
      buildStudyPlan({
        kind: 'batch',
        ids: ['task-0'],
        totalMs: 60_000,
        submitAfterSegment: true,
      }),
    );
    session.setActiveTask('task-0');
    session.claimOwnership('tab-a');
    session.recordStudyTime('task-0', 'tab-a', 60_000);

    const delays: number[] = [];
    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 100, question_types: ['SINGLE_CHOICE'] }],
    });
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 450,
    });

    await runner.onPageReady();
    expect(delays).toEqual([450]);
    expect(orchestrator.v2Calls).toBe(1);
    expect(session.load().study?.segments[0].submitState).toBe('done');
    runner.dispose();
    dom.window.close();
  });

  it('forces autoSubmit=true for study + submit even when config.auto_submit is false', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 100, question_types: ['SINGLE_CHOICE'] }],
    });
    const receivedConfigs: boolean[] = [];
    let clock = 1_000_000;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig({ auto_submit: false }),
      orchestratorFactory: (ctx) => {
        receivedConfigs.push(ctx.config.auto_submit);
        return orchestrator;
      },
      now: () => clock,
      sleepFn: async () => {
        clock += 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await runner.startStudy(1, [], { currentPageOnly: true, submit: true });
    expect(result.ok).toBe(true);
    expect(orchestrator.v2Calls).toBe(1);
    expect(orchestrator.v2Options[0].autoSubmit).toBe(true);
    expect(receivedConfigs).toEqual([true]);
    runner.dispose();
    dom.window.close();
  });

  it('auto-pauses a study plan on the SSO page and keeps its progress', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body><form><input id="username"><input id="password"></form></body></html>',
      'https://sso.unipus.cn/sso/login?service=x',
    );
    const session = new SessionStore();
    session.setTasks([
      makeTask({ id: 'task-0', status: 'todo' }),
      makeTask({ id: 'task-1', status: 'todo' }),
    ]);
    session.startBatch(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/123',
      buildStudyPlan({ kind: 'batch', ids: ['task-0', 'task-1'], totalMs: 180_000 }),
    );
    session.setActiveTask('task-0');
    session.claimOwnership('tab-a');
    session.recordStudyTime('task-0', 'tab-a', 30_000);

    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();

    const state = session.load();
    expect(runner.snapshot().pageKind).toBe('sso');
    expect(runner.snapshot().status).toBe('等待登录');
    expect(state.running).toBe(true);
    expect(state.study?.paused).toBe(true);
    expect(state.activeTaskId).toBe('task-0');
    expect(state.study?.elapsedMs).toBe(30_000);
    expect(
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('学习时长已自动暂停')),
    ).toBe(true);
    runner.dispose();
    dom.window.close();
  });

  it('keeps an SSO-paused current-page plan paused after a player reload and resumes on unpause', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const session = new SessionStore();
    session.startCurrentStudy(
      buildStudyPlan({ kind: 'current', ids: [], totalMs: 60_000 }),
    );
    session.claimOwnership('tab-a');
    session.recordStudyTime(STUDY_CURRENT_TASK_ID, 'tab-a', 30_000);
    session.setStudyPaused(true);
    let clock = 40_000_000;
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      now: () => clock,
      // 让出一整个宏任务，否则暂停循环会卡在微任务链里饿死测试的定时器
      sleepFn: () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            clock += 1000;
            resolve();
          }, 0),
        ),
      studyTickMs: 1,
      studyFlushMs: 600_000,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    // 暂停态：页面就绪只接管执行权，不计时也不推进进度
    void runner.onPageReady();
    await waitForCondition(() => runner.snapshot().status === '正在处理');
    await flushMicrotasks();
    expect(runner.snapshot().study?.paused).toBe(true);
    expect(runner.snapshot().study?.elapsedMs).toBe(30_000);
    expect(session.load().study?.elapsedMs).toBe(30_000);

    // 点「继续计时」后无缝接上，直到计划完成
    runner.pauseStudy(false);
    await waitForCondition(
      () => (runner.snapshot().study?.elapsedMs ?? 0) >= 60_000,
      5000,
    );
    expect(session.load().study?.elapsedMs).toBe(60_000);
    expect(session.load().running).toBe(false);
    runner.dispose();
    dom.window.close();
  });

  it('waits on the directory page while the batch study plan is paused', async () => {
    const { win, doc, dom } = createWindow();
    const session = new SessionStore();
    session.setTasks([
      makeTask({ id: 'task-0', status: 'todo' }),
      makeTask({ id: 'task-1', status: 'todo' }),
    ]);
    session.startBatch(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
      buildStudyPlan({
        kind: 'batch',
        ids: ['task-0', 'task-1'],
        totalMs: 180_000,
        jitterRatio: 0,
      }),
    );
    session.setActiveTask('task-0');
    session.claimOwnership('tab-a');
    // 第一段记满 → 切片推进，activeTaskId 清空（等待打开 task-1）
    session.recordStudyTime('task-0', 'tab-a', 200_000);
    session.setStudyPaused(true);

    const opened: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-a',
      config: makeConfig(),
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return 'opened';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    await runner.onPageReady();
    // 暂停中没有自动打开下一题
    expect(opened).toEqual([]);
    expect(session.load().study?.paused).toBe(true);
    expect(session.load().running).toBe(true);
    expect(runner.snapshot().status).toBe('正在处理');
    expect(
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('学习时长当前处于暂停状态')),
    ).toBe(true);

    // 点「继续计时」后从目录接力打开下一题
    runner.pauseStudy(false);
    await waitForCondition(() => opened.includes('task-1'));
    expect(opened).toEqual(['task-1']);
    expect(session.load().study?.paused).toBe(false);
    runner.dispose();
    dom.window.close();
  });

  it('does not keep-alive on the first study tick before the random delay elapses', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    markDocumentReady(doc);
    const start = 50_000_000;
    let clock = start;
    const movedAt: number[] = [];
    doc.body.addEventListener('mousemove', () => movedAt.push(clock));
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      now: () => clock,
      sleepFn: async () => {
        clock += 1000;
      },
      studyTickMs: 1,
      studyFlushMs: 0,
      studyKeepAliveMinMs: 5000,
      studyKeepAliveMaxMs: 5000,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    const result = await runner.startStudy(1, [], { currentPageOnly: true });
    expect(result.ok).toBe(true);
    // 第一轮不能就推动页面：首次保活必须满 5s 之后
    expect(movedAt.length).toBeGreaterThan(0);
    expect(movedAt).not.toContain(start);
    expect(Math.min(...movedAt) - start).toBeGreaterThanOrEqual(5000);
    runner.dispose();
    dom.window.close();
  });

  it('keeps the same book across units and clears the workbench on a same-kind SPA book switch', async () => {
    const { win, doc } = createWindow();
    const runner = new AppRunner({ win, doc, scanFn: async () => [makeTask()] });
    const ui = new WorkbenchUI({ runner, win, doc });
    const watcher = installRouteWatcher(win, runner, { recheckAttempts: 0 });
    await runner.scan();
    runner.setSelection(['task-0'], true);
    runner.setExcludeUngraded(true);
    win.history.pushState({}, '', '/app/cmgt/resource-detail/20000980824/unit2?tab=1#section');
    expect(runner.snapshot().selectedIds).toEqual(['task-0']);
    expect(ui.shadowRoot!.querySelectorAll('.uph-task')).toHaveLength(1);
    win.history.replaceState({}, '', '/app/cmgt/course-detail/book-b');
    expect(ui.shadowRoot!.querySelectorAll('.uph-task')).toHaveLength(0);
    expect(new SessionStore().state).toMatchObject({
      tasks: [], selectedIds: [], activeTaskId: '', directoryUrl: '', excludeUngraded: true,
      completedCount: 0, totalCount: 0,
    });
    watcher.dispose();
    ui.destroy();
    runner.dispose();
  });

  it('hides another book without interrupting its owning tab', async () => {
    const { win, doc } = createWindow();
    const session = new SessionStore();
    session.setTasks([makeTask()]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/other');
    session.claimOwnership('other-tab');
    const runner = new AppRunner({ win, doc, tabId: 'this-tab' });
    await runner.onPageReady();
    expect(runner.snapshot().tasks).toEqual([]);
    expect(new SessionStore().state).toMatchObject({ running: true, ownerTabId: 'other-tab', selectedIds: ['task-0'] });
    runner.dispose();
  });

  it('drops the previous book on reload and ignores late results from a different directory', async () => {
    const { win, doc } = createWindow();
    const session = new SessionStore();
    session.setTasks([makeTask()]);
    session.setDirectoryUrl('https://uai.unipus.cn/app/cmgt/resource-detail/book-a');
    const runner = new AppRunner({ win, doc, session, scanFn: async () => {
      win.history.pushState({}, '', '/app/cmgt/resource-detail/book-c');
      return [makeTask()];
    } });
    expect(runner.snapshot().tasks).toEqual([]);
    expect((await runner.scan(true)).ok).toBe(false);
    expect(new SessionStore().tasks).toEqual([]);
    runner.dispose();
  });

  it('scans the directory and stores tasks with an empty selection', async () => {
    const { win, doc } = createWindow();
    const tasks = [
      makeTask({ id: 'task-0', l1_title: 'Required todo', is_compulsory: true, status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Required done', is_compulsory: true, status: 'done' }),
      makeTask({ id: 'task-2', l1_title: 'Optional todo', is_compulsory: false, status: 'todo' }),
    ];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      scanFn: async () => tasks,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const snapshots: AppSnapshot[] = [];
    runner.subscribe((snapshot) => snapshots.push(snapshot));

    const result = await runner.scan();
    expect(result.ok).toBe(true);
    expect(result.tasks).toHaveLength(3);
    const snapshot = runner.snapshot();
    expect(snapshot.tasks).toHaveLength(3);
    expect(snapshot.selectedIds).toEqual([]);
    expect(snapshot.status).toBe('就绪');
    expect(snapshot.operation).toBeNull();
    expect(snapshots.length).toBeGreaterThan(1);

    const persisted = new SessionStore();
    expect(persisted.tasks).toHaveLength(3);
    expect(persisted.state.directoryUrl).toContain('/resource-detail/');
    runner.dispose();
  });

  it('requests a cross-page scan from the player and consumes it on the directory page', async () => {
    const player = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    const visited: string[] = [];
    const playerRunner = new AppRunner({
      win: player.win,
      doc: player.doc,
      config: makeConfig(),
      navigate: (url) => visited.push(url),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await playerRunner.scan(true);
    expect(result.ok).toBe(true);
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/555']);
    const pending = new SessionStore();
    expect(pending.state.pendingScanUnitOnly).toBe(true);
    playerRunner.dispose();

    const directory = createWindow();
    const scanCalls: Array<{ currentUnitOnly?: boolean }> = [];
    const directoryRunner = new AppRunner({
      win: directory.win,
      doc: directory.doc,
      config: makeConfig(),
      scanFn: async (options) => {
        scanCalls.push({ currentUnitOnly: options.currentUnitOnly });
        return [makeTask({ id: 'task-0', status: 'todo' })];
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await directoryRunner.onPageReady();
    expect(scanCalls).toEqual([{ currentUnitOnly: true }]);
    expect(directoryRunner.snapshot().tasks).toHaveLength(1);
    expect(new SessionStore().state.pendingScanUnitOnly).toBeNull();
    directoryRunner.dispose();
  });

  it('attempts a directory scan when the player URL lacks courseResourceId', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html#/course-v2:abc',
    );
    const visited: string[] = [];
    const scanCalls: boolean[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      scanFn: async (options) => {
        scanCalls.push(Boolean(options.currentUnitOnly));
        return [];
      },
      navigate: (url) => visited.push(url),
      heartbeatMs: 0,
      relayPollMs: 0,
    });
    const result = await runner.scan(true);
    // P0-1：不再用 URL 正则硬拦，直接尝试扫描（与 Python 一致）
    expect(scanCalls).toEqual([true]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('没有找到课程任务');
    expect(result.error).toContain('course-v2:abc');
    expect(visited).toEqual([]);
    expect(runner.snapshot().status).toBe('需要检查');
    runner.dispose();
  });

  it('scans an uai.unipus.cn directory page without a false login error', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body><div class="unitTabScrollContainer"></div></body></html>',
      'https://uai.unipus.cn/course/123',
    );
    const scanCalls: boolean[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      scanFn: async (options) => {
        scanCalls.push(Boolean(options.currentUnitOnly));
        return [makeTask({ id: 'task-0', status: 'todo', is_compulsory: true })];
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    expect(runner.pageKind).toBe('ucloud_directory');
    const result = await runner.scan();
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.tasks).toHaveLength(1);
    expect(scanCalls).toEqual([false]);
    expect(runner.snapshot().status).toBe('就绪');
    runner.dispose();
  });

  it('scans an ucloud course-detail directory page', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/course-detail/20000980824',
    );
    const scanCalls: boolean[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      scanFn: async (options) => {
        scanCalls.push(Boolean(options.currentUnitOnly));
        return [makeTask({ id: 'task-0', status: 'todo', is_compulsory: true })];
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await runner.scan();
    expect(runner.pageKind).toBe('ucloud_directory');
    expect(scanCalls).toEqual([false]);
    expect(result.ok).toBe(true);
    expect(result.tasks).toHaveLength(1);
    expect(runner.snapshot().selectedIds).toEqual([]);
    runner.dispose();
  });

  it('quick-solves a v2 player page without navigating away', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 96, question_types: ['SINGLE_CHOICE'] }],
    });
    const visited: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => orchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await runner.quickSolve();
    expect(result.ok).toBe(true);
    expect(orchestrator.v2Calls).toBe(1);
    expect(visited).toEqual([]);
    expect(runner.snapshot().status).toBe('就绪');
    expect(runner.snapshot().logs.some((entry) => entry.message.includes('当前页面处理完成'))).toBe(
      true,
    );

    const directory = createWindow();
    const other = new AppRunner({
      win: directory.win,
      doc: directory.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
    });
    const failure = await other.quickSolve();
    expect(failure.ok).toBe(false);
    expect(failure.error).toContain('不支持');
    other.dispose();
    runner.dispose();
  });

  it('uses the submitted average in single-page v2 completion logs', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body><div>0分</div><div>提交平均分：100</div></body></html>',
      'https://ucontent.unipus.cn/pc.html#/course-v2:abc',
    );
    const runner = new AppRunner({
      win, doc, config: makeConfig(),
      orchestratorFactory: () => new FakeOrchestrator({
        v2: [{ outcome: 'done', score: 0, question_types: ['VIDEO'] }],
      }),
      heartbeatMs: 0, relayPollMs: 0, playerReadyDelayMs: 0,
    });
    try {
      expect((await runner.quickSolve()).ok).toBe(true);
      expect(runner.snapshot().logs.some((entry) => entry.message.includes('当前页面处理完成，得分 100'))).toBe(true);
    } finally {
      runner.dispose();
    }
  });

  it('exports the child v3 structure through FrameBridge for cross-origin shells', async () => {
    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe><div class="shell-only">shell</div></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html?token=secret-token',
    );
    const child = createWindow(
      '<!doctype html><html><body>' +
        '<div id="g1" data-ipublish-question-group-type="single_choice_group">' +
        '<div data-question-id="q1">child-group</div>' +
        '<script>childLeak()</script>' +
        '</div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => child.win,
    });
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: () => new FakeOrchestrator(),
    });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    runner.logger.info('快照前的日志');
    const snapshot = await runner.exportPageStructure();

    expect(snapshot.pageKind).toBe('player_v3_shell');
    // URL query 已被脱敏
    expect(snapshot.url).toContain('https://ucontent.unipus.cn');
    expect(snapshot.url).not.toContain('secret-token');
    // 子页面 v3 结构与清洗后的 HTML 已合并进来
    expect(snapshot.v3?.groups).toHaveLength(1);
    expect(snapshot.v3?.groups[0]).toMatchObject({
      type: 'single_choice_group',
      kind: 'choice',
      questionCount: 1,
    });
    expect(snapshot.sanitizedHtml).toContain('child-group');
    expect(snapshot.sanitizedHtml).not.toContain('<script');
    expect(snapshot.recentLogs.some((entry) => entry.message === '快照前的日志')).toBe(true);

    runner.dispose();
    worker.dispose();
    host.dom.window.close();
    child.dom.window.close();
  });

  it('quick-solves a v3 shell through FrameBridge and forwards child logs', async () => {
    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html',
    );
    const child = createWindow(
      '<!doctype html><html><body><div id="g1" data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const openId = 'a'.repeat(32);
    const jwt = `${base64UrlEncode(utf8Encode(JSON.stringify({ alg: 'none', typ: 'JWT' })))}.${base64UrlEncode(
      utf8Encode(JSON.stringify({ openId })),
    )}.sig`;
    host.win.localStorage.setItem('__token', JSON.stringify({ jwt }));
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => child.win,
    });

    const childOrchestrator = new FakeOrchestrator({
      v3: [
        { outcome: 'done', groups: 1 },
        { outcome: 'done', groups: 1 },
      ],
    });
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: (context) => {
        context.logger.info('子页面开始作答');
        return childOrchestrator;
      },
    });
    const hostBridge = new FrameBridgeHost({ win: host.win });
    const notifications: string[] = [];
    hostBridge.onNotification('logEvent', (payload) => {
      const record = payload as { message?: string } | null;
      if (record?.message) notifications.push(record.message);
    });

    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await runner.quickSolve();
    expect(result.ok).toBe(true);
    expect(childOrchestrator.v3Calls).toBe(1);
    expect(notifications).toContain('子页面开始作答');
    const logs = runner.snapshot().logs.map((entry) => entry.message);
    expect(logs.some((message) => message.includes('子页面开始作答'))).toBe(true);
    // 默认精简模式不暴露内部 FrameBridge 与 [子页面] 前缀；开启 debug_mode 后恢复详细日志
    expect(logs.some((message) => message.includes('FrameBridge'))).toBe(false);
    expect(logs.some((message) => message.startsWith('[子页面]'))).toBe(false);

    expect(runner.updateConfig({ debug_mode: true }).ok).toBe(true);
    await runner.quickSolve();
    const debugLogs = runner.snapshot().logs;
    expect(
      debugLogs.some((entry) => entry.level === 'debug' && entry.message.includes('FrameBridge')),
    ).toBe(true);
    expect(debugLogs.some((entry) => entry.message.startsWith('[子页面] 子页面开始作答'))).toBe(true);

    // P0-2：外壳 URL / iframe.src / openId 必须经 bridge 下发给子 iframe
    const options = childOrchestrator.v3Options[0];
    expect(options.urlCandidates).toEqual(
      expect.arrayContaining([
        'https://ucontent.unipus.cn/publishpc_default/pc.html',
        'https://ipub.unipus.cn/learner/course-v3/abc',
      ]),
    );
    expect(options.openId).toBe(openId);

    runner.dispose();
    hostBridge.dispose();
    worker.dispose();
  });

  it('captures the batch scope from the iframe src anchor', async () => {
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Unit 1', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();

    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc#u1"></iframe></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc/courseware/u1/6629e3aae0010bf',
    );
    const child = createWindow(
      '<!doctype html><html><body>' +
        '<h2 id="u1">Unit 1</h2>' +
        '<div id="g1" data-ipublish-question-group-type="single_choice_group"></div>' +
        '<h2 id="u2">Unit 2</h2>' +
        '<div id="g2" data-ipublish-question-group-type="single_choice_group"></div>' +
        '</body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => child.win,
    });
    const orchestrator = new FakeOrchestrator({ v3: [{ outcome: 'done', groups: 1 }] });
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: () => orchestrator,
    });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: () => undefined,
      orchestratorFactory: () => orchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();
    expect(orchestrator.v3Calls).toBe(1);
    const options = orchestrator.v3Options[0];
    expect(options.scope?.startAnchor).toBe('u1');
    expect(options.scope?.endAnchor).toBe('u2');
    expect(options.scope?.title).toBe('Unit 1');
    expect(options.urlCandidates).toContain(
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc/courseware/u1/6629e3aae0010bf',
    );
    runner.dispose();
    worker.dispose();
  });

  it('fails closed when a course-v3 batch task has no anchor', async () => {
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Unit 1', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();

    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc/courseware/u1/6629e3aae0010bf',
    );
    const child = createWindow(
      '<!doctype html><html><body><div id="g1" data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => child.win,
    });
    const orchestrator = new FakeOrchestrator();
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: () => orchestrator,
    });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: () => undefined,
      orchestratorFactory: () => orchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();
    expect(orchestrator.v3Calls).toBe(0);
    const snapshot = runner.snapshot();
    expect(snapshot.selectedIds).toContain('task-0');
    expect(session.failedIds).toContain('task-0');
    expect(snapshot.logs.map((entry) => entry.message).join('\n')).toContain(
      '新版任务没有明确的正文锚点',
    );
    runner.dispose();
    worker.dispose();
  });

  it('navigates back to the directory for low-score retries and injects the analysis hint on re-entry', async () => {
    let now = 1000;
    const session = new SessionStore({ now: () => now });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Low score', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();
    now += 1;

    const { win, doc } = createWindow(
      '<!doctype html><html><body><div class="analysis">正确答案 A</div></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    const visited: string[] = [];
    const low = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 60, question_types: ['SINGLE_CHOICE'] }],
    });
    const first = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => low,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await first.onPageReady();

    // P0-7：只执行一次，然后带着 retries/hint 回到课程目录，不原地重跑成绩页。
    expect(low.v2Calls).toBe(1);
    expect(session.state.activeTaskId).toBe('task-0');
    expect(session.state.activeTaskRetries).toBe(1);
    expect(session.state.activeTaskRetryHint).toContain('正确答案 A');
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/1']);
    expect(
      first.snapshot().logs.some((entry) => entry.message.includes('重做参考：正确答案 A')),
    ).toBe(true);
    first.dispose();

    // 模拟目录页重新点击任务后的新播放器页面：新 orchestration 必须收到 retryHint。
    const contexts: Array<{ retryHint?: string }> = [];
    const high = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 92, question_types: ['SINGLE_CHOICE'] }],
    });
    const second = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: (url) => visited.push(url),
      orchestratorFactory: (context) => {
        contexts.push({ retryHint: context.retryHint });
        return high;
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await second.onPageReady();

    expect(high.v2Calls).toBe(1);
    expect(contexts.at(-1)?.retryHint).toContain('正确答案 A');
    expect(high.v2Options.at(-1)?.retryHint).toContain('正确答案 A');
    const task = second.snapshot().tasks.find((item) => item.id === 'task-0')!;
    expect(task.status).toBe('done');
    expect(task.session_score).toBe(92);
    expect(task.score_abnormal).toBeFalsy();
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/1']);
    second.dispose();
  });

  it('records the abnormal red mark after three low-score retries', async () => {
    let now = 1000;
    const session = new SessionStore({ now: () => now });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Low score', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();
    now += 1;

    const { win, doc } = createWindow(
      '<!doctype html><html><body><div class="analysis">正确答案 A</div></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    const visited: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const orchestrator = new FakeOrchestrator({
        v2: [{ outcome: 'done', score: 60 + attempt, question_types: ['SINGLE_CHOICE'] }],
      });
      const runner = new AppRunner({
        win,
        doc,
        config: makeConfig(),
        session,
        tabId: 'tab-a',
        navigate: (url) => visited.push(url),
        orchestratorFactory: () => orchestrator,
        heartbeatMs: 0,
        relayPollMs: 0,
        playerReadyDelayMs: 0,
      });
      await runner.onPageReady();
      expect(session.state.activeTaskRetries).toBe(attempt + 1);
      runner.dispose();
    }
    expect(visited).toHaveLength(3);

    const finalOrchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: 63, question_types: ['SINGLE_CHOICE'] }],
    });
    const finalRunner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => finalOrchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await finalRunner.onPageReady();

    const task = finalRunner.snapshot().tasks[0];
    expect(task.status).toBe('done');
    expect(task.score_abnormal).toBe(true);
    expect(task.session_score).toBe(63);
    const messages = finalRunner.snapshot().logs.map((entry) => entry.message);
    expect(messages.some((message) => message.includes('红标'))).toBe(true);
    expect(visited).toHaveLength(3);
    expect(finalRunner.snapshot().status).toBe('就绪');
    finalRunner.dispose();
  });

  it('polls delayed record scores before judging retry', async () => {
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Record', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();

    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    let polls = 0;
    const sleepFn = async (): Promise<void> => {
      polls += 1;
      if (polls >= 3) {
        const score = doc.createElement('div');
        score.textContent = '得分：95';
        doc.body.appendChild(score);
      }
    };
    const orchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'done', score: null, question_types: ['RECORD'] }],
    });
    const visited: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      sleepFn,
      scorePollAttempts: 5,
      scorePollIntervalMs: 10,
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => orchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();

    expect(polls).toBe(3);
    const task = runner.snapshot().tasks[0];
    expect(task.status).toBe('done');
    expect(task.session_score).toBe(95);
    expect(task.score_abnormal).toBeFalsy();
    expect(visited).toEqual([]);
    runner.dispose();
  });

  it('persists vocabulary across AppRunner instances', async () => {
    const gm = new FakeGmAdapter();
    setGmAdapterForTest(gm);
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc',
    );
    const first = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session: new SessionStore({ now: () => 1000 }),
      tabId: 'tab-a',
      navigate: () => undefined,
      orchestratorFactory: (context) => {
        context.vocabStore?.add('apple', '苹果');
        context.vocabStore?.saveToStorage();
        return new FakeOrchestrator({
          v2: [{ outcome: 'done', score: 95, question_types: ['SINGLE_CHOICE'] }],
        });
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await first.quickSolve();
    expect(gm.store.get('unipus.vocab.v1')).toBeTruthy();
    first.dispose();

    let restored: string | null = null;
    const second = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session: new SessionStore({ now: () => 2000 }),
      tabId: 'tab-b',
      navigate: () => undefined,
      orchestratorFactory: (context) => {
        restored = context.vocabStore?.lookup('苹果') ?? null;
        return new FakeOrchestrator({
          v2: [{ outcome: 'done', score: 95, question_types: ['SINGLE_CHOICE'] }],
        });
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await second.quickSolve();
    expect(restored).toBe('apple');
    second.dispose();
  });

  it('stops on a rate limit and reopens the same task on manual restart', async () => {
    const session = new SessionStore({ now: () => 1000 });
    const url = 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1';
    const ids = ['task-0', 'task-1'];
    session.setTasks(ids.map((id) => makeTask({ id, status: 'todo' })));
    session.setSelection(ids, true);
    session.startBatch(url);
    session.setActiveTask('task-0', 0, '');
    session.save();
    const { win, doc } = createWindow('', 'https://ucontent.unipus.cn/pc.html?courseResourceId=1#/course-v2:abc');
    const navigate = vi.fn();
    const options = { config: makeConfig(), session, tabId: 'tab-a', heartbeatMs: 0, relayPollMs: 0, playerReadyDelayMs: 0 };
    const runner = new AppRunner({
      ...options, win, doc, navigate,
      orchestratorFactory: () => new FakeOrchestrator({
        v2: [{ outcome: 'rate_limited', reason: '平台限制提交频率（600002）' }],
      }),
    });
    await runner.onPageReady();
    expect(navigate).not.toHaveBeenCalled();
    expect(session.running).toBe(false);
    expect(runner.snapshot()).toMatchObject({ selectedIds: ids, activeTaskId: '', operation: null, status: '已停止' });
    expect(runner.snapshot().logs.some((entry) => entry.message.includes('600002'))).toBe(true);
    expect((await runner.startBatch()).ok).toBe(true);
    expect(navigate).toHaveBeenCalledWith(url);
    runner.dispose();
    const directory = createWindow(undefined, url);
    const opened: string[] = [];
    const resumed = new AppRunner({
      ...options, win: directory.win, doc: directory.doc,
      openTaskFn: async (task) => { opened.push(String(task.id)); return 'opened'; },
    });
    await resumed.onPageReady();
    expect(opened).toEqual(['task-0']);
    resumed.dispose();
  });

  it('keeps failed tasks selected, skips them on resume and opens the next task', async () => {
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Will fail', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Next task', status: 'todo' }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();

    const player = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=1#/course-v2:abc',
    );
    const failingOrchestrator = new FakeOrchestrator({
      v2: [{ outcome: 'error', reason: '解析不完整' }],
    });
    const visited: string[] = [];
    const playerRunner = new AppRunner({
      win: player.win,
      doc: player.doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => failingOrchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await playerRunner.onPageReady();

    expect(failingOrchestrator.v2Calls).toBe(1);
    const failedState = playerRunner.snapshot();
    expect(failedState.selectedIds).toContain('task-0');
    expect(failedState.tasks.find((task) => task.id === 'task-0')!.status).toBe('todo');
    expect(session.failedIds).toContain('task-0');
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/1']);
    playerRunner.dispose();

    const directory = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    const opened: string[] = [];
    const directoryRunner = new AppRunner({
      win: directory.win,
      doc: directory.doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return 'opened';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await directoryRunner.onPageReady();
    expect(opened).toEqual(['task-1']);
    expect(directoryRunner.snapshot().activeTaskId).toBe('task-1');
    expect(directoryRunner.snapshot().operation).toBe('run');
    directoryRunner.stop();
    directoryRunner.dispose();
  });

  it('keeps retry count and hint when reopening the same task from the directory', async () => {
    const { win, doc } = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([makeTask({ id: 'task-0', l1_title: 'Low score', status: 'todo' })]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 2, '【平台】正确答案 A');
    session.save();

    const attempted: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        attempted.push(String(task.id));
        return 'opened';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();

    expect(attempted).toEqual(['task-0']);
    expect(session.state.activeTaskId).toBe('task-0');
    expect(session.state.activeTaskRetries).toBe(2);
    expect(session.state.activeTaskRetryHint).toBe('【平台】正确答案 A');
    runner.dispose();
  });

  it('keeps selections when the directory is not ready yet', async () => {
    const { win, doc } = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Quiz', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Understanding the text', status: 'todo' }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.save();

    const attempted: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        attempted.push(String(task.id));
        return 'not_ready';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();

    const snapshot = runner.snapshot();
    expect(attempted).toEqual(['task-0']);
    expect(snapshot.status).toBe('需要检查');
    expect(snapshot.error).toContain('课程目录未加载完成');
    // 绝不取消勾选：用户已选任务全部保留，也没有 skip_reason
    expect(snapshot.selectedIds.sort()).toEqual(['task-0', 'task-1']);
    expect(snapshot.tasks.map((task) => task.status)).toEqual(['todo', 'todo']);
    expect(snapshot.tasks.every((task) => !task.skip_reason)).toBe(true);
    expect(snapshot.progress.completed).toBe(0);
    expect(session.running).toBe(false);
    expect(
      snapshot.logs.some((entry) => entry.message.includes('课程目录未加载完成')),
    ).toBe(true);
    runner.dispose();
  });

  it('records open failures and keeps trying without deadlocking', async () => {
    const { win, doc } = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Quiz', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Understanding the text', status: 'todo' }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.save();

    const attempted: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        attempted.push(String(task.id));
        return 'not_opened';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();

    const snapshot = runner.snapshot();
    // 卡死的任务不能被无限重试，但也不能阻断后续任务
    expect(attempted).toEqual(['task-0', 'task-1']);
    expect(snapshot.selectedIds.sort()).toEqual(['task-0', 'task-1']);
    expect(session.failedIds.sort()).toEqual(['task-0', 'task-1']);
    expect(session.state.activeTaskId).toBe('');
    expect(session.running).toBe(false);
    expect(snapshot.operation).toBe(null);
    expect(snapshot.status).not.toBe('正在处理');
    expect(
      snapshot.logs.some((entry) => entry.message.includes('页面没有打开任务')),
    ).toBe(true);
    runner.dispose();
  });

  it('keeps the active task when the same-tab navigation disposes the runner', async () => {
    const { win, doc } = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Quotation', status: 'todo' }),
      makeTask({ id: 'task-1', l1_title: 'Next task', status: 'todo' }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.save();

    const holder: { runner: AppRunner | null } = { runner: null };
    const opened: string[] = [];
    holder.runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        // 模拟同标签页跳转：浏览器先触发 pagehide → runner.dispose()
        holder.runner?.dispose();
        return 'not_opened';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await holder.runner.onPageReady();

    expect(opened).toEqual(['task-0']);
    // 会话必须原样交接给新页面：activeTaskId 绝不能被清空
    expect(session.state.activeTaskId).toBe('task-0');
    expect(session.running).toBe(true);
    expect(session.failedIds).toEqual([]);
    expect(session.state.tasks.map((task) => task.status)).toEqual(['todo', 'todo']);

    // 新加载的播放器页立刻自动接力
    const player = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=1#/course-v2:abc',
    );
    const orchestrator = new FakeOrchestrator();
    const playerSession = new SessionStore({ now: () => 1000 });
    expect(playerSession.state.activeTaskId).toBe('task-0');
    const visited: string[] = [];
    const playerRunner = new AppRunner({
      win: player.win,
      doc: player.doc,
      config: makeConfig(),
      session: playerSession,
      tabId: 'tab-a',
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => orchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await playerRunner.onPageReady();
    expect(orchestrator.v2Calls).toBe(1);
    expect(playerSession.state.tasks.find((task) => task.id === 'task-0')!.status).toBe(
      'done',
    );
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/1']);
    playerRunner.dispose();
  });

  it('warns instead of stalling when a batch player page lacks an active task id', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=1#/course-v2:abc',
    );
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([makeTask({ id: 'task-0', l1_title: 'Quotation', status: 'todo' })]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.save();
    expect(session.state.activeTaskId).toBe('');

    const orchestrator = new FakeOrchestrator();
    const visited: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: (url) => visited.push(url),
      orchestratorFactory: () => orchestrator,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();

    expect(orchestrator.v2Calls).toBe(0);
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/1']);
    expect(
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('当前任务标记为空')),
    ).toBe(true);
    runner.dispose();
  });

  it('clears a stuck active task once the relay watchdog expires', async () => {
    const { win, doc, dom } = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    let now = 1000;
    const session = new SessionStore({ now: () => now });
    session.setTasks([makeTask({ id: 'task-0', status: 'todo' })]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.save();

    let opens = 0;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      now: () => now,
      openTaskFn: async (): Promise<OpenTaskResult> => {
        opens += 1;
        return 'opened';
      },
      heartbeatMs: 0,
      relayPollMs: 5,
      relayWatchdogMs: 1000,
      playerReadyDelayMs: 0,
    });
    await runner.startBatch();
    expect(opens).toBe(1);
    expect(session.state.activeTaskId).toBe('task-0');

    // 模拟播放器页卡死：activeTaskId 一直不前进
    now = 60000;
    const deadline = Date.now() + 3000;
    while (opens < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(opens).toBe(2);
    expect(
      runner.snapshot().logs.some((entry) => entry.message.includes('长时间无进展')),
    ).toBe(true);
    runner.stop();
    runner.dispose();
    dom.window.close();
  });

  it('derives tab ids from window.name instead of cloned sessionStorage', () => {
    const first = createWindow();
    const second = createWindow();
    // 模拟 `window.open`：新标签页的 sessionStorage 被 opener 复制
    first.win.sessionStorage.setItem('unipus.tabId.v1', 'tab-cloned');
    second.win.sessionStorage.setItem('unipus.tabId.v1', 'tab-cloned');
    const a = new AppRunner({
      win: first.win,
      doc: first.doc,
      config: makeConfig(),
      relayPollMs: 0,
    });
    const b = new AppRunner({
      win: second.win,
      doc: second.doc,
      config: makeConfig(),
      relayPollMs: 0,
    });
    expect(a.tabId).not.toBe(b.tabId);
    expect(first.win.name.startsWith('__unipus_tab_id__:')).toBe(true);

    // 同标签页刷新/跳转：window.name 保留 → tabId 保持不变
    const refreshed = new AppRunner({
      win: first.win,
      doc: first.doc,
      config: makeConfig(),
      relayPollMs: 0,
    });
    expect(refreshed.tabId).toBe(a.tabId);
    a.dispose();
    b.dispose();
    refreshed.dispose();
  });

  it('starts a batch from the directory, claims ownership and can stop it', async () => {
    const { win, doc } = createWindow();
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', status: 'todo', is_compulsory: true }),
      makeTask({ id: 'task-1', status: 'todo', is_compulsory: true }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    session.save();
    const opened: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return 'opened';
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await runner.startBatch();
    expect(result.ok).toBe(true);
    expect(opened).toEqual(['task-0']);
    expect(session.running).toBe(true);
    expect(session.mode).toBe('batch');
    expect(runner.snapshot().operation).toBe('run');
    // 打开任务后交还执行权，允许新标签页接手
    expect(session.state.ownerTabId).toBe('');

    runner.stop();
    expect(session.running).toBe(false);
    expect(runner.snapshot().status).toBe('已停止');
    runner.dispose();
  });

  it('prevents two tabs from claiming the same batch', async () => {
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([makeTask({ id: 'task-0', status: 'todo' })]);
    session.save();
    expect(session.claimOwnership('tab-a', 15000)).toBe(true);
    expect(session.claimOwnership('tab-b', 15000)).toBe(false);
    expect(session.touchOwnership('tab-b')).toBe(false);
    expect(session.touchOwnership('tab-a')).toBe(true);
    session.releaseOwnership('tab-a');
    expect(session.claimOwnership('tab-b', 15000)).toBe(true);
  });

  it('updates config, tests the AI endpoint and clears the answer cache', async () => {
    const { win, doc } = createWindow();
    const cache = new AnswerCache();
    cache.put('instance-a', 'node-b', { k: '20250101', items: [{ content: 'x' }] });
    const testConnection = vi.fn(async (): Promise<ApiTestResult> => ({
      ok: true,
      apiOk: true,
      apiFail: false,
      apiStatus: '接口正常 · 0.2 s',
    }));
    const client = {
      enabled: true,
      ask: async () => 'answer',
      testConnection,
    };
    const factory = vi.fn(() => client);
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      answerCache: cache,
      aiClientFactory: factory,
      heartbeatMs: 0,
      relayPollMs: 0,
    });

    const invalid = runner.updateConfig({ target_accuracy: 'oops' });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain('目标正确率');
    expect(runner.snapshot().config.target_accuracy).toBe(DEFAULT_CONFIG.target_accuracy);

    const updated = runner.updateConfig({ model: 'new-model' });
    expect(updated.ok).toBe(true);
    expect(runner.snapshot().config.model).toBe('new-model');
    expect(factory).toHaveBeenCalled();

    const apiResult = await runner.testApiConnection();
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(apiResult.apiOk).toBe(true);
    expect(runner.snapshot().apiOk).toBe(true);
    expect(runner.snapshot().apiStatus).toContain('接口正常');
    expect(runner.snapshot().apiTesting).toBe(false);

    expect(runner.clearAnswerCache()).toBe(true);
    expect(cache.get('instance-a', 'node-b', { k: '20250101' })).toBeNull();
    runner.dispose();
  });

  it('delegates selection / exclude-ungraded to the persisted session', async () => {
    const { win, doc } = createWindow();
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', status: 'todo', is_compulsory: true, is_scored: true }),
      makeTask({ id: 'task-1', status: 'todo', is_compulsory: true, is_scored: false }),
      makeTask({ id: 'task-2', status: 'todo', is_compulsory: false, is_scored: true }),
    ]);
    session.save();
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      heartbeatMs: 0,
      relayPollMs: 0,
    });
    expect(runner.snapshot().selectedIds).toEqual([]);
    runner.selectTasks('pending', ['task-0', 'task-1', 'task-2']);
    expect(runner.snapshot().selectedIds).toEqual(['task-0', 'task-1']);

    runner.setSelection(['task-2'], true);
    expect(runner.snapshot().selectedIds).toContain('task-2');
    runner.setExcludeUngraded(true);
    expect(runner.snapshot().excludeUngraded).toBe(true);
    expect(runner.snapshot().selectedIds).not.toContain('task-1');

    runner.selectTasks('none', ['task-0', 'task-1', 'task-2']);
    expect(runner.snapshot().selectedIds).toEqual([]);
    runner.selectTasks('required', ['task-0', 'task-1', 'task-2']);
    expect(runner.snapshot().selectedIds).toEqual(['task-0']);
    runner.dispose();
  });

  /** P0-1：把一个目录页跑到「打开任务 + 交还执行权 + 起接力」的状态。 */
  async function startDirectoryRelay(): Promise<{
    runner: AppRunner;
    session: SessionStore;
    opened: string[];
  }> {
    const { win, doc } = createWindow();
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([makeTask({ id: 'task-0', status: 'todo' })]);
    session.setSelection(['task-0'], true);
    const opened: string[] = [];
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      openTaskFn: async (task): Promise<OpenTaskResult> => {
        opened.push(String(task.id));
        return 'opened';
      },
      navigate: () => undefined,
      sleepFn: async () => undefined,
      heartbeatMs: 0,
      relayPollMs: 5,
      relayWatchdogMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.startBatch();
    return { runner, session, opened };
  }

  it('stops the relay once another tab claims the batch lock (P0-1)', async () => {
    const { runner, session, opened } = await startDirectoryRelay();
    expect(opened).toEqual(['task-0']);
    // 打开任务后交还执行权，目录页只是接力方
    expect(session.state.ownerTabId).toBe('');

    const loadSpy = vi.spyOn(session, 'load');
    const other = new SessionStore({ now: () => 1000 });
    expect(other.claimOwnership('tab-b', 15000)).toBe(true);

    await waitForCondition(() =>
      runner
        .snapshot()
        .logs.some((entry) => entry.message.includes('执行权已交给其他标签页')),
    );
    expect(loadSpy).toHaveBeenCalled();
    // 接力定时器必须真的停掉：停止后不再有 tick（不再 load 共享状态）
    const callsAfterStop = loadSpy.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(loadSpy.mock.calls.length).toBe(callsAfterStop);
    expect(opened).toEqual(['task-0']);
    runner.dispose();
  });

  it('stops the relay and syncs the status when the session ends elsewhere (P0-1)', async () => {
    const { runner, session, opened } = await startDirectoryRelay();
    expect(runner.snapshot().status).toBe('正在处理');

    const loadSpy = vi.spyOn(session, 'load');
    new SessionStore({ now: () => 1000 }).stop();

    await waitForCondition(() => runner.snapshot().status === '就绪');
    expect(runner.snapshot().status).toBe('就绪');
    const callsAfterStop = loadSpy.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(loadSpy.mock.calls.length).toBe(callsAfterStop);
    expect(opened).toEqual(['task-0']);
    runner.dispose();
  });

  it('waits for a late-mounted v3 content iframe before solving (P0-2)', async () => {
    const host = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc/courseware/u1/6629e3aa',
    );
    const child = createWindow(
      '<!doctype html><html><body>' +
        '<h2 id="u1">Unit 1</h2>' +
        '<div id="g1" data-ipublish-question-group-type="single_choice_group"></div>' +
        '</body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);

    let sleeps = 0;
    const mountFrame = (): void => {
      const frame = host.doc.createElement('iframe');
      frame.id = 'ipublish-pc-book-easy-iframe';
      frame.setAttribute('src', 'https://ipub.unipus.cn/learner/course-v3/abc#u1');
      Object.defineProperty(frame, 'contentDocument', {
        configurable: true,
        get: () => child.doc,
      });
      Object.defineProperty(frame, 'contentWindow', {
        configurable: true,
        get: () => child.win,
      });
      host.doc.body.appendChild(frame);
    };

    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Unit 1', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();

    const orchestrator = new FakeOrchestrator({ v3: [{ outcome: 'done', groups: 1 }] });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: () => undefined,
      orchestratorFactory: () => orchestrator,
      sleepFn: async () => {
        sleeps += 1;
        if (sleeps === 2) mountFrame();
      },
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 2000,
      iframePollMs: 1,
    });
    await runner.onPageReady();

    expect(sleeps).toBeGreaterThanOrEqual(2);
    expect(orchestrator.v3Calls).toBe(1);
    expect(orchestrator.v3Options[0].scope?.startAnchor).toBe('u1');
    runner.dispose();
  });

  it('fails closed instead of solving an empty v3 shell document (P0-2)', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body><div id="shell-root"></div></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc/courseware/u1/6629e3aa',
    );
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([
      makeTask({ id: 'task-0', l1_title: 'Unit 1', status: 'todo', is_scored: true }),
    ]);
    session.setSelection(['task-0'], true);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.setActiveTask('task-0', 0, '');
    session.save();

    const orchestrator = new FakeOrchestrator();
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      navigate: () => undefined,
      orchestratorFactory: () => orchestrator,
      sleepFn: async () => undefined,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 0,
      iframePollMs: 1,
    });
    await runner.onPageReady();

    // 外壳文档没有题组 → 绝不能拿它去跑 solveV3InDocument
    expect(orchestrator.v3Calls).toBe(0);
    expect(session.failedIds).toContain('task-0');
    expect(
      runner
        .snapshot()
        .logs.map((entry) => entry.message)
        .join('\n'),
    ).toContain('v3 内容 iframe 未加载完成');
    runner.dispose();
  });

  it('pings the content frame bridge before the first solvePublishTask (P0-3)', async () => {
    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html',
    );
    const child = createWindow(
      '<!doctype html><html><body><div id="g1" data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
    Object.defineProperty(frame, 'contentWindow', { configurable: true, get: () => child.win });

    // 模拟子 iframe 的 FrameBridgeChild 还没注册：前两条 ping 被直接丢弃
    const linked = child.win.postMessage.bind(child.win);
    const actions: string[] = [];
    let dropped = 0;
    child.win.postMessage = ((data: unknown) => {
      const parsed = (data ?? {}) as { action?: unknown };
      const action = String(parsed.action ?? '');
      actions.push(action);
      if (action === 'ping' && dropped < 2) {
        dropped += 1;
        return;
      }
      linked(data as never, '*' as never);
    }) as typeof child.win.postMessage;

    const orchestrator = new FakeOrchestrator({ v3: [{ outcome: 'done', groups: 1 }] });
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: () => orchestrator,
    });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      sleepFn: async () => undefined,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 0,
      bridgeReadyTimeoutMs: 2000,
      bridgePingTimeoutMs: 5,
      bridgePingPollMs: 1,
    });
    const result = await runner.quickSolve();
    expect(result.ok).toBe(true);
    expect(dropped).toBe(2);
    expect(actions.filter((action) => action === 'ping')).toHaveLength(3);
    expect(actions.filter((action) => action === 'solvePublishTask')).toHaveLength(1);
    expect(actions.indexOf('solvePublishTask')).toBeGreaterThan(actions.lastIndexOf('ping'));
    expect(orchestrator.v3Calls).toBe(1);
    runner.dispose();
    worker.dispose();
  });

  it('fails fast when the content frame bridge never answers ping (P0-3)', async () => {
    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html',
    );
    const child = createWindow(
      '<!doctype html><html><body><div id="g1" data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
    Object.defineProperty(frame, 'contentWindow', { configurable: true, get: () => child.win });

    const actions: string[] = [];
    child.win.postMessage = ((data: unknown) => {
      const parsed = (data ?? {}) as { action?: unknown };
      actions.push(String(parsed.action ?? ''));
    }) as typeof child.win.postMessage;

    const orchestrator = new FakeOrchestrator();
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      sleepFn: async () => undefined,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 0,
      bridgeReadyTimeoutMs: 15,
      bridgePingTimeoutMs: 3,
      bridgePingPollMs: 1,
    });
    const result = await runner.quickSolve();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('内容 iframe 通信桥未就绪');
    expect(actions).not.toContain('solvePublishTask');
    expect(orchestrator.v3Calls).toBe(0);
    runner.dispose();
  });

  it('re-scans after a crashed batch left running=true without an active owner (P1-10)', async () => {
    const { win, doc } = createWindow();
    const session = new SessionStore({ now: () => 1000 });
    session.setTasks([makeTask({ id: 'task-0', status: 'todo' })]);
    session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    session.save();
    expect(session.running).toBe(true);

    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      session,
      tabId: 'tab-a',
      scanFn: async () => [makeTask({ id: 'task-0', status: 'todo' })],
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const result = await runner.scan();
    expect(result.ok).toBe(true);
    expect(session.running).toBe(false);

    // 另一个标签页持有新鲜锁时仍必须拒绝，且不能清掉对方的会话
    const other = new SessionStore({ now: () => 1000 });
    expect(other.claimOwnership('tab-b', 15000)).toBe(true);
    const blocked = await runner.scan();
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('批量处理进行中');
    expect(new SessionStore({ now: () => 1000 }).state.ownerTabId).toBe('tab-b');
    runner.dispose();
  });

  it('clicks only the visible enabled confirm button in the shell (P1-6)', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body>' +
        '<div data-ipublish-question-group-type="single_choice_group" id="g1"></div>' +
        '<div role="dialog">' +
        '<button id="hidden" style="display:none">确定</button>' +
        '<button id="disabled" disabled>确定</button>' +
        '<button id="ok">确 定</button>' +
        '</div>' +
        '</body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc',
    );
    const clicked: string[] = [];
    for (const id of ['hidden', 'disabled', 'ok']) {
      doc.getElementById(id)!.addEventListener('click', () => clicked.push(id));
    }
    let confirmResult: boolean | null = null;
    const orchestrator = {
      async solveV2Task() {
        return { outcome: 'done' as const };
      },
      async solveV3InDocument(options: V3CallOptions) {
        confirmResult = (await options.confirmInParent?.()) ?? null;
        return { outcome: 'done' as const, groups: 1 };
      },
      async solvePublishQuizInDocument() {
        return true;
      },
      isScoreAbnormal() {
        return false;
      },
    } as unknown as RunnerOrchestratorLike;

    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
      sleepFn: async () => undefined,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 0,
      iframePollMs: 1,
    });
    const result = await runner.quickSolve();
    expect(result.ok).toBe(true);
    expect(confirmResult).toBe(true);
    expect(clicked).toEqual(['ok']);
    runner.dispose();
  });

  it('never overwrites a window.name the site already uses (P2-5)', () => {
    const { win, doc } = createWindow(undefined, 'https://ipub.unipus.cn/learner/course-v3/abc');
    win.name = 'ipub';
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
    });
    expect(win.name).toBe('ipub');
    expect(runner.tabId).not.toBe('');
    expect(runner.tabId.startsWith('__unipus_tab_id__:')).toBe(false);

    // 同一浏览上下文 → 复用同一个实例 ID
    const again = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
    });
    expect(again.tabId).toBe(runner.tabId);
    runner.dispose();
    again.dispose();
  });
});

// --------------------------------------------------------------------------- //
// attachIframeWorker
// --------------------------------------------------------------------------- //

describe('attachIframeWorker', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  it('answers RPC calls and forwards logs to the top window', async () => {
    const host = createWindow(undefined, 'https://ucontent.unipus.cn/publishpc_default/pc.html');
    const child = createWindow(
      '<!doctype html><html><body><div data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const orchestrator = new FakeOrchestrator({ v3: [{ outcome: 'done', groups: 2 }] });
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      orchestratorFactory: () => orchestrator,
    });
    const bridge = new FrameBridgeHost({ win: host.win });
    const logs: string[] = [];
    bridge.onNotification('logEvent', (payload) => {
      const record = payload as { message?: string } | null;
      if (record?.message) logs.push(record.message);
    });

    const ping = await bridge.call<{ pong: boolean; pageKind: string }>(
      child.win,
      'ping',
      null,
      1000,
    );
    expect(ping.pong).toBe(true);
    expect(ping.pageKind).toBe('player_v3_frame');

    const scope = await bridge.call<{ documentUrl: string }>(
      child.win,
      'captureScope',
      null,
      1000,
    );
    expect(scope.documentUrl).toContain('ipub.unipus.cn');

    worker.logger.info('来自 iframe 的日志');
    expect(logs).toContain('来自 iframe 的日志');

    const solved = await bridge.call<{ outcome: string; score: number | null }>(
      child.win,
      'solvePublishTask',
      { config: makeConfig(), autoSubmit: true },
      2000,
    );
    expect(solved.outcome).toBe('done');
    expect(orchestrator.v3Calls).toBe(1);

    const quiz = await bridge.call<{ ok: boolean }>(
      child.win,
      'solvePublishQuiz',
      { config: makeConfig() },
      2000,
    );
    expect(quiz.ok).toBe(true);
    expect(orchestrator.quitCalls).toBe(1);

    const stopped = await bridge.call<{ ok: boolean }>(child.win, 'stop', null, 1000);
    expect(stopped.ok).toBe(true);

    bridge.dispose();
    worker.dispose();
  });

  it('updates the iframe worker config from the top window and on ping', async () => {
    const host = createWindow(
      '<!doctype html><html><body><iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html',
    );
    const child = createWindow(
      '<!doctype html><html><body><div id="g1" data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => child.win,
    });
    const seenConfigs: UserConfig[] = [];
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: (context) => {
        seenConfigs.push(context.config);
        return new FakeOrchestrator({ v3: [{ outcome: 'done', groups: 1 }] });
      },
    });
    const bridge = new FrameBridgeHost({ win: host.win });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      bridgeHost: bridge,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    expect(runner.updateConfig({ score_threshold: 91 }).ok).toBe(true);
    await flushMicrotasks();

    const ping = await bridge.call<{ pageKind: string }>(child.win, 'ping', null, 1000);
    expect(ping.pageKind).toBe('player_v3_frame');

    const solved = await bridge.call<{ outcome: string }>(
      child.win,
      'solvePublishTask',
      { autoSubmit: false },
      2000,
    );
    expect(solved.outcome).toBe('done');
    expect(seenConfigs.at(-1)?.score_threshold).toBe(91);

    worker.updateConfig(makeConfig({ score_threshold: 92 }));
    await bridge.call(child.win, 'solvePublishTask', { autoSubmit: false }, 2000);
    expect(seenConfigs.at(-1)?.score_threshold).toBe(92);

    runner.dispose();
    bridge.dispose();
    worker.dispose();
  });

  it('is idempotent per window', () => {
    const { win, doc } = createWindow(undefined, 'https://ipub.unipus.cn/learner/index.html');
    const first = attachIframeWorker(win, doc, { config: makeConfig() });
    const second = attachIframeWorker(win, doc, { config: makeConfig() });
    expect(second).toBe(first);
    first.dispose();
  });
});

// --------------------------------------------------------------------------- //
// 会话持久化辅助
// --------------------------------------------------------------------------- //

describe('SessionStore cross-page ownership', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });

  afterEach(() => {
    resetGmMemoryForTest();
  });

  it('persists owner heartbeat and failure ids across loads', () => {
    let now = 100;
    const store = new SessionStore({ now: () => now });
    store.setTasks([
      makeTask({ id: 'task-0', status: 'todo' }),
      makeTask({ id: 'task-1', status: 'todo' }),
    ]);
    store.setSelection(['task-0', 'task-1'], true);
    store.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    expect(store.claimOwnership('tab-a', 1000)).toBe(true);
    store.markTaskFailed('task-0');
    store.save();

    const loaded = new SessionStore({ now: () => now });
    expect(loaded.state.ownerTabId).toBe('tab-a');
    expect(loaded.state.ownerHeartbeat).toBe(100);
    expect(loaded.failedIds).toEqual(['task-0']);
    expect(loaded.selectedIds).toContain('task-0');

    now = 2000;
    expect(loaded.isOwnedBy('tab-a', 1000)).toBe(false);
    expect(loaded.claimOwnership('tab-b', 1000)).toBe(true);
    expect(loaded.state.ownerTabId).toBe('tab-b');
    expect(SESSION_STORAGE_KEY).toBe('unipus.session.v1');
  });
});

// --------------------------------------------------------------------------- //
// AppRunner · v3 内容 iframe 就绪判定（round-5 P1-2）
// --------------------------------------------------------------------------- //

describe('AppRunner · v3 content iframe readiness', () => {
  interface WaitIframeHost {
    _waitPublishIframe(
      signal?: AbortSignal,
      timeoutMs?: number,
    ): Promise<HTMLIFrameElement | null>;
  }

  function waitIframe(
    runner: AppRunner,
    timeoutMs: number,
  ): Promise<HTMLIFrameElement | null> {
    const host = runner as unknown as WaitIframeHost;
    return host._waitPublishIframe(undefined, timeoutMs);
  }

  it('keeps polling an empty src / about:blank content iframe (P1-2)', async () => {
    const host = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc',
    );
    const child = createWindow(
      '<!doctype html><html><body>' +
        '<div id="g1" data-ipublish-question-group-type="single_choice_group"></div>' +
        '</body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    const frame = host.doc.createElement('iframe');
    frame.id = 'ipublish-pc-book-easy-iframe';
    host.doc.body.appendChild(frame);
    // 初始同源 about:blank：空 body，不能算“已就绪”
    expect(frame.contentDocument?.URL ?? 'about:blank').toBe('about:blank');
    expect(frame.contentDocument?.body.children.length ?? 0).toBe(0);

    let polls = 0;
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 2000,
      iframePollMs: 1,
      sleepFn: async () => {
        polls += 1;
        if (polls === 2) {
          // 先写入一个 still-blank 的 src
          frame.setAttribute('src', 'about:blank');
        }
        if (polls === 4) {
          frame.setAttribute('src', 'https://ipub.unipus.cn/learner/course-v3/abc#u1');
          Object.defineProperty(frame, 'contentDocument', {
            configurable: true,
            get: () => child.doc,
          });
          Object.defineProperty(frame, 'contentWindow', {
            configurable: true,
            get: () => child.win,
          });
        }
      },
    });

    await expect(waitIframe(runner, 2000)).resolves.toBe(frame);
    expect(polls).toBeGreaterThanOrEqual(4);
    expect(frame.getAttribute('src')).toBe(
      'https://ipub.unipus.cn/learner/course-v3/abc#u1',
    );
    runner.dispose();
  });

  it('gives up on a frame that never gets a real src (P1-2)', async () => {
    const host = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc',
    );
    const frame = host.doc.createElement('iframe');
    frame.id = 'ipublish-pc-book-easy-iframe';
    host.doc.body.appendChild(frame);

    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 0,
      iframePollMs: 1,
      sleepFn: async () => undefined,
    });
    await expect(waitIframe(runner, 0)).resolves.toBeNull();
    expect(
      runner.snapshot().logs.some((entry) => entry.message.includes('v3 内容 iframe')),
    ).toBe(true);
    runner.dispose();
  });

  it('accepts a same-origin blank doc that already has injected content (P1-2 compat)', async () => {
    const host = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc',
    );
    // 同源初始 about:blank 文档（JSDOM `createHTMLDocument` 的 readyState 是 loading，
    // 这里直接用 src-less iframe 的真实 about:blank 文档作为夹具）
    const template = host.doc.createElement('iframe');
    host.doc.body.appendChild(template);
    const blank = template.contentDocument!;
    blank.body.innerHTML =
      '<div data-ipublish-question-group-type="single_choice_group"></div>';
    expect(blank.URL).toBe('about:blank');
    expect(blank.body.children.length).toBe(1);

    const frame = host.doc.createElement('iframe');
    frame.id = 'ipublish-pc-book-easy-iframe';
    frame.setAttribute('src', 'https://ipub.unipus.cn/learner/course-v3/abc#u1');
    Object.defineProperty(frame, 'contentDocument', {
      configurable: true,
      get: () => blank,
    });
    host.doc.body.appendChild(frame);

    let polls = 0;
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 2000,
      iframePollMs: 1,
      sleepFn: async () => {
        polls += 1;
      },
    });
    await expect(waitIframe(runner, 2000)).resolves.toBe(frame);
    expect(polls).toBe(0);
    runner.dispose();
  });

  it('applies the trimmed AI/STT/TTS presets and toggles engine-specific fields', () => {
    const { win, doc } = createWindow('<!doctype html><html><body></body></html>');
    const runner = new FakeRunner(
      makeSnapshot({ config: makeConfig({ base_url: 'https://api.deepseek.com/v1', model: 'old-model' }) }),
    );
    const ui = new WorkbenchUI({ win, doc, runner: runner as unknown as AppRunner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;

    const apiGroup = shadow.querySelector<HTMLElement>('[data-group="api"]')!;
    const firstApiField = apiGroup.querySelector<HTMLElement>('.uph-field')!;
    const aiPreset = shadow.querySelector<HTMLSelectElement>('[data-role="ai-preset"]')!;
    expect(firstApiField.querySelector('[data-role="ai-preset"]')).toBe(aiPreset);
    expect(firstApiField.querySelector('.uph-field-label')?.textContent).toBe('选择提供商');
    expect([...aiPreset.options].map((option) => option.value)).toEqual([
      'custom',
      'deepseek',
      'openai',
      'openrouter',
      'aliyun',
      'siliconflow',
    ]);
    expect(aiPreset.options[0].textContent).toBe('自定义 OpenAI 兼容接口');
    aiPreset.value = 'aliyun';
    aiPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    const field = (name: string) => shadow.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
    expect(field('base_url').value).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
    // 预设只填接口地址：不写死模型，且换服务商时清掉旧模型 ID
    expect(field('model').value).toBe('');
    expect(aiPreset.value).toBe('aliyun');
    expect(shadow.querySelector<HTMLInputElement>('[data-field="model"]')!.placeholder).toBe(
      '填写模型 ID，或点击「拉取模型清单」选择',
    );

    const sttPreset = shadow.querySelector<HTMLSelectElement>('[data-role="stt-preset"]')!;
    expect([...sttPreset.options].map((option) => option.value)).toEqual([
      'off',
      'cloud_tencent',
      'cloud_siliconflow',
      'cloud_openai',
      'cloud_groq',
      'cloud_custom',
      'local_whisper',
      'local_whisper_cpp',
    ]);
    // 不再重复渲染冗余的 stt_enabled / stt_engine / tts_engine 表单行
    expect(shadow.querySelector('[data-field="stt_enabled"]')).toBeNull();
    expect(shadow.querySelector('[data-field="stt_engine"]')).toBeNull();
    expect(shadow.querySelector('[data-field="tts_engine"]')).toBeNull();
    // 默认关闭态：所有 STT / TTS 明细输入行均折叠隐藏
    expect(shadow.querySelector('[data-field="stt_base_url"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(true);
    expect(shadow.querySelector('[data-field="tts_base_url"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(true);

    sttPreset.value = 'cloud_tencent';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(sttPreset.value).toBe('cloud_tencent');
    expect(shadow.querySelector('[data-field="stt_tencent_app_id"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(false);
    expect(shadow.querySelector('[data-field="stt_base_url"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(true);

    sttPreset.value = 'cloud_siliconflow';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(field('stt_base_url').value).toBe('https://api.siliconflow.cn/v1');
    expect(sttPreset.value).toBe('cloud_siliconflow');
    expect(shadow.querySelector('[data-field="stt_base_url"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(false);
    expect(shadow.querySelector('[data-field="stt_tencent_app_id"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(true);

    sttPreset.value = 'off';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(sttPreset.value).toBe('off');
    expect(shadow.querySelector('[data-field="stt_base_url"]')!.closest<HTMLElement>('.uph-field')!.hidden).toBe(true);

    const ttsPreset = shadow.querySelector<HTMLSelectElement>('[data-role="tts-preset"]')!;
    expect([...ttsPreset.options].map((option) => option.value)).toEqual([
      'off',
      'cloud_siliconflow',
      'cloud_openai',
      'cloud_openai_custom',
      'cloud_custom',
      'local_openai',
      'local_kokoro',
    ]);
    ttsPreset.value = 'cloud_openai';
    ttsPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(runner.calls.updateConfig).toHaveLength(0);
    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    expect(runner.calls.updateConfig).toHaveLength(1);
    expect(runner.snapshot().config.stt_enabled).toBe(false);
    expect(runner.snapshot().config.tts_engine).toBe('openai');
    expect(runner.snapshot().config.tts_model).toBe('gpt-4o-mini-tts');
    expect(runner.snapshot().config.tts_voice).toBe('coral');
    expect(ttsPreset.value).toBe('cloud_openai');
    ui.destroy();
  });

  it('syncs the OpenRouter preset and custom provider to the AI provider dropdown', async () => {
    const { win, doc } = createWindow('<!doctype html><html><body></body></html>');
    const runner = new FakeRunner(
      makeSnapshot({ config: makeConfig({ base_url: 'https://openrouter.ai/api/v1', model: 'x' }) }),
    );
    const ui = new WorkbenchUI({ win, doc, runner: runner as unknown as AppRunner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
    const aiPreset = shadow.querySelector<HTMLSelectElement>('[data-role="ai-preset"]')!;
    expect(aiPreset.value).toBe('openrouter');

    const field = (name: string) => shadow.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
    const discard = shadow.querySelector<HTMLButtonElement>('[data-action="discard-config"]')!;
    field('model').value = 'saved-model';
    field('model').dispatchEvent(new win.Event('input', { bubbles: true }));
    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    const saved = { ...runner.snapshot().config };
    expect(saved.model).toBe('saved-model');

    // 拉取过模型后切回「自定义 OpenAI 兼容接口」：清空地址/密钥/模型并收起模型下拉框
    shadow.querySelector<HTMLButtonElement>('[data-action="fetch-models"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    const modelList = shadow.querySelector<HTMLSelectElement>('[data-role="model-list"]')!;
    expect(modelList.hidden).toBe(false);

    for (const preset of ['custom', 'openai']) {
      aiPreset.value = preset;
      aiPreset.dispatchEvent(new win.Event('input', { bubbles: true }));
      aiPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
      expect(aiPreset.value).toBe(preset);
      expect(field('base_url').value).toBe(preset === 'custom' ? '' : 'https://api.openai.com/v1');
      expect(field('api_key').value).toBe('');
      expect(field('model').value).toBe('');
      expect(modelList.hidden).toBe(true);
      runner.emit();
      expect(discard.hidden).toBe(false);
      expect(runner.snapshot().config).toEqual(saved);
      discard.click();
      expect(discard.hidden).toBe(true);
      expect(aiPreset.value).toBe('openrouter');
      for (const key of ['base_url', 'api_key', 'model'] as const) {
        expect(field(key).value).toBe(saved[key]);
      }
    }
    expect(runner.calls.updateConfig).toHaveLength(1);

    // 已经处于自定义中转地址时，再次选「自定义」或刷新回显不会清掉已填内容
    runner.updateConfig({ base_url: 'https://relay.example.com/v1', api_key: 'sk-relay', model: 'my-model' });
    aiPreset.value = 'custom';
    aiPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(aiPreset.value).toBe('custom');
    expect(runner.snapshot().config.base_url).toBe('https://relay.example.com/v1');
    expect(runner.snapshot().config.api_key).toBe('sk-relay');
    expect(runner.snapshot().config.model).toBe('my-model');
    ui.destroy();
  });

  it('fills the model dropdown from 拉取模型清单 and applies the picked model', async () => {
    const { win, doc } = createWindow('<!doctype html><html><body></body></html>');
    const runner = new FakeRunner(makeSnapshot({ config: makeConfig({ model: '' }) }));
    const ui = new WorkbenchUI({ win, doc, runner: runner as unknown as AppRunner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();

    const modelList = shadow.querySelector<HTMLSelectElement>('[data-role="model-list"]')!;
    expect(modelList.hidden).toBe(true);
    shadow.querySelector<HTMLButtonElement>('[data-action="fetch-models"]')!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(runner.calls.fetchModels).toEqual([{ base_url: 'https://api.test/v1', api_key: 'sk-test' }]);
    expect(modelList.hidden).toBe(false);
    expect(modelList.closest<HTMLElement>('.uph-field')!.hidden).toBe(false);
    expect([...modelList.options].map((option) => option.value)).toEqual(['', 'model-a', 'model-b']);
    expect(modelList.options[0].textContent).toBe('选择已拉取的模型（共 2 个）...');
    expect(modelList.value).toBe('');
    expect(shadow.querySelector('.uph-toast')!.textContent).toContain('已拉取 2 个模型');

    modelList.value = 'model-b';
    modelList.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(shadow.querySelector<HTMLInputElement>('[data-field="model"]')!.value).toBe('model-b');
    expect(runner.snapshot().config.model).toBe('');
    expect(shadow.querySelector('[data-role="form-note"]')!.textContent).toContain('已选择模型 model-b');
    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    expect(runner.snapshot().config.model).toBe('model-b');
    ui.destroy();
  });

  it('hides the model dropdown when 拉取模型清单 fails or the address is empty', async () => {
    const { win, doc } = createWindow('<!doctype html><html><body></body></html>');
    const runner = new FakeRunner(makeSnapshot({ config: makeConfig({ base_url: '' }) }));
    const ui = new WorkbenchUI({ win, doc, runner: runner as unknown as AppRunner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();

    shadow.querySelector<HTMLButtonElement>('[data-action="fetch-models"]')!.click();
    await Promise.resolve();
    expect(runner.calls.fetchModels).toEqual([]);
    expect(shadow.querySelector('.uph-toast')!.textContent).toContain('请先填写接口地址');

    const address = shadow.querySelector<HTMLInputElement>('[data-field="base_url"]')!;
    address.value = 'https://api.openai.com/v1';
    address.dispatchEvent(new win.Event('input', { bubbles: true }));
    runner.fetchModelsResult = {
      ok: false,
      models: [],
      status: '拉取失败：接口不支持 /models（HTTP 404），请手动填写模型名',
    };
    shadow.querySelector<HTMLButtonElement>('[data-action="fetch-models"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(runner.calls.fetchModels).toHaveLength(1);
    const modelList = shadow.querySelector<HTMLSelectElement>('[data-role="model-list"]')!;
    expect(modelList.hidden).toBe(true);
    expect(modelList.options).toHaveLength(0);
    expect(shadow.querySelector('.uph-toast')!.textContent).toContain('拉取失败：接口不支持 /models');
    ui.destroy();
  });

  it('clears previous API keys when switching AI/STT/TTS presets to a different service origin', async () => {
    const { win, doc } = createWindow();
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig({
        base_url: 'https://api.deepseek.com/v1',
        api_key: 'sk-old-ai-secret',
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: 'sk-old-stt-secret',
        tts_engine: 'openai',
        tts_base_url: 'https://api.openai.com/v1',
        tts_api_key: 'sk-old-tts-secret',
      }),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const ui = new WorkbenchUI({ win, doc, runner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    const settingsBtn = shadow.querySelector<HTMLButtonElement>('[data-tab="settings"]')!;
    settingsBtn.click();

    const aiPreset = shadow.querySelector<HTMLSelectElement>('[data-role="ai-preset"]')!;
    aiPreset.value = 'openai';
    aiPreset.dispatchEvent(new win.Event('change', { bubbles: true }));

    const sttPreset = shadow.querySelector<HTMLSelectElement>('[data-role="stt-preset"]')!;
    sttPreset.value = 'cloud_siliconflow';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));

    const ttsPreset = shadow.querySelector<HTMLSelectElement>('[data-role="tts-preset"]')!;
    ttsPreset.value = 'cloud_siliconflow';
    ttsPreset.dispatchEvent(new win.Event('change', { bubbles: true }));

    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    const nextCfg = runner.snapshot().config;
    expect(nextCfg.base_url).toBe('https://api.openai.com/v1');
    expect(nextCfg.api_key).toBe('');
    expect(nextCfg.stt_base_url).toBe('https://api.siliconflow.cn/v1');
    expect(nextCfg.stt_api_key).toBe('');
    expect(nextCfg.tts_base_url).toBe('https://api.siliconflow.cn/v1');
    expect(nextCfg.tts_api_key).toBe('');

    // 模拟真实请求发送：新域名绝不能收到旧密钥
    const sentHeaders: Array<{ url: string; auth: string }> = [];
    const { OpenAICompatibleClient } = await import('../src/api/aiClient');
    const { AudioTranscriber, SpeechSynthesizer } = await import('../src/api/speechApi');

    const aiClient = new OpenAICompatibleClient({
      config: nextCfg,
      transport: async (req) => {
        sentHeaders.push({ url: req.url, auth: String(req.headers?.Authorization ?? '') });
        return { ok: true, status: 200, text: '{}', json: {} };
      },
    });
    await aiClient.ask('hello');

    const transcriber = new AudioTranscriber(nextCfg, {
      transport: async (req) => {
        sentHeaders.push({ url: req.url, auth: String(req.headers?.Authorization ?? '') });
        if (req.url.endsWith('.mp3')) {
          return { status: 200, text: '', arrayBuffer: new ArrayBuffer(16) };
        }
        return { status: 200, text: '{"text":"ok"}' };
      },
    });
    await transcriber.transcribe('https://cdn.test/a.mp3', 'en');

    const synthesizer = new SpeechSynthesizer(nextCfg, {
      transport: async (req) => {
        sentHeaders.push({ url: req.url, auth: String(req.headers?.Authorization ?? '') });
        return { status: 200, text: '', arrayBuffer: new ArrayBuffer(16) };
      },
    });
    await synthesizer.synthesize('hello');

    for (const entry of sentHeaders) {
      expect(entry.auth).not.toContain('sk-old-ai-secret');
      expect(entry.auth).not.toContain('sk-old-stt-secret');
      expect(entry.auth).not.toContain('sk-old-tts-secret');
    }
    ui.destroy();
  });

  it('clears previous AI/STT/TTS keys even when URL inputs were cleared before picking a preset', () => {
    const { win, doc } = createWindow();
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig({
        base_url: 'https://api.deepseek.com/v1',
        api_key: 'sk-old-ai',
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: 'sk-old-stt',
        tts_engine: 'openai',
        tts_base_url: 'https://api.openai.com/v1',
        tts_api_key: 'sk-old-tts',
      }),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const ui = new WorkbenchUI({ win, doc, runner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();

    for (const field of ['base_url', 'stt_base_url', 'tts_base_url']) {
      const input = shadow.querySelector<HTMLInputElement>(`[data-field="${field}"]`)!;
      input.value = '';
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
    }

    const aiPreset = shadow.querySelector<HTMLSelectElement>('[data-role="ai-preset"]')!;
    aiPreset.value = 'openai';
    aiPreset.dispatchEvent(new win.Event('change', { bubbles: true }));

    const sttPreset = shadow.querySelector<HTMLSelectElement>('[data-role="stt-preset"]')!;
    sttPreset.value = 'cloud_groq';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));

    const ttsPreset = shadow.querySelector<HTMLSelectElement>('[data-role="tts-preset"]')!;
    ttsPreset.value = 'cloud_siliconflow';
    ttsPreset.dispatchEvent(new win.Event('change', { bubbles: true }));

    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    const cfg = runner.snapshot().config;
    expect(cfg.api_key).toBe('');
    expect(cfg.stt_api_key).toBe('');
    expect(cfg.tts_api_key).toBe('');
    ui.destroy();
  });

  it('applies local STT/TTS presets, clears cloud keys, toggles speech fields and syncs Kokoro by model name only', () => {
    const { win, doc } = createWindow();
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig({
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: 'sk-old-stt',
        tts_engine: 'openai',
        tts_base_url: 'https://api.openai.com/v1',
        tts_api_key: 'sk-old-tts',
      }),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const ui = new WorkbenchUI({ win, doc, runner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();

    const field = (name: string) => shadow.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
    const rowHidden = (name: string) =>
      shadow.querySelector(`[data-field="${name}"]`)!.closest<HTMLElement>('.uph-field')!.hidden;
    const sttPreset = shadow.querySelector<HTMLSelectElement>('[data-role="stt-preset"]')!;
    const ttsPreset = shadow.querySelector<HTMLSelectElement>('[data-role="tts-preset"]')!;

    // 云端模式下 Key 不应提示「可留空」
    expect(field('stt_api_key').placeholder).toBe('');
    expect(field('stt_model').placeholder).toBe('whisper-1');
    expect(field('tts_api_key').placeholder).toBe('');

    // 切换本地 whisper.cpp 预设并验证旧密钥被清空且占位提示动态切为本地模式
    sttPreset.value = 'local_whisper_cpp';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(field('stt_base_url').value).toBe('http://127.0.0.1:8080/inference');
    expect(field('stt_api_key').value).toBe('');
    expect(field('stt_api_key').placeholder).toBe('可留空');
    expect(field('stt_model').value).toBe('');
    expect(field('stt_model').placeholder).toBe('可留空');
    expect(sttPreset.value).toBe('local_whisper_cpp');
    expect(rowHidden('stt_base_url')).toBe(false);
    expect(rowHidden('stt_tencent_app_id')).toBe(true);

    // 切换本地 Kokoro TTS 预设并保存
    ttsPreset.value = 'local_kokoro';
    ttsPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(field('tts_base_url').value).toBe('http://127.0.0.1:8880/v1');
    expect(field('tts_api_key').value).toBe('');
    expect(field('tts_api_key').placeholder).toBe('可留空');
    expect(field('tts_model').value).toBe('kokoro');
    expect(field('tts_voice').value).toBe('af_heart');
    expect(rowHidden('tts_base_url')).toBe(false);
    expect(rowHidden('tts_custom_url')).toBe(true);
    expect(rowHidden('tts_api_key')).toBe(false);
    expect(rowHidden('tts_model')).toBe(false);
    expect(rowHidden('tts_voice')).toBe(false);

    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    expect(runner.snapshot().config.stt_enabled).toBe(true);
    expect(runner.snapshot().config.stt_engine).toBe('local');
    expect(runner.snapshot().config.stt_api_key).toBe('');
    expect(runner.snapshot().config.tts_engine).toBe('local');
    expect(runner.snapshot().config.tts_api_key).toBe('');

    // 自定义 HTTP TTS：统一走 cloud_custom，显示 custom_url 与 key/model/voice，隐藏 base_url
    ttsPreset.value = 'cloud_custom';
    ttsPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(ttsPreset.value).toBe('cloud_custom');
    expect(field('tts_api_key').placeholder).toBe('可留空');
    expect(rowHidden('tts_base_url')).toBe(true);
    expect(rowHidden('tts_custom_url')).toBe(false);
    expect(rowHidden('tts_api_key')).toBe(false);
    expect(rowHidden('tts_model')).toBe(false);
    expect(rowHidden('tts_voice')).toBe(false);
    shadow.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
    expect(runner.snapshot().config.tts_engine).toBe('custom');
    ui.destroy();

    // 回显校验：端口 :8880 但模型名非 kokoro 应回显 local_openai；仅模型名含 kokoro 才回显 local_kokoro
    const portOnlyRunner = new FakeRunner(
      makeSnapshot({
        config: makeConfig({
          stt_enabled: true,
          stt_engine: 'local',
          stt_base_url: 'http://127.0.0.1:8000/v1',
          tts_engine: 'local',
          tts_base_url: 'http://127.0.0.1:8880/v1',
          tts_model: 'tts-1',
        }),
      }),
    );
    const ui2 = new WorkbenchUI({ win, doc, runner: portOnlyRunner as unknown as AppRunner });
    const shadow2 = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow2.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
    expect(shadow2.querySelector<HTMLSelectElement>('[data-role="stt-preset"]')!.value).toBe('local_whisper');
    expect(shadow2.querySelector<HTMLSelectElement>('[data-role="tts-preset"]')!.value).toBe('local_openai');
    ui2.destroy();

    const kokoroByModelRunner = new FakeRunner(
      makeSnapshot({
        config: makeConfig({
          tts_engine: 'local',
          tts_base_url: 'http://127.0.0.1:9000/v1',
          tts_model: 'kokoro-v1',
        }),
      }),
    );
    const ui3 = new WorkbenchUI({ win, doc, runner: kokoroByModelRunner as unknown as AppRunner });
    const shadow3 = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow3.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
    expect(shadow3.querySelector<HTMLSelectElement>('[data-role="tts-preset"]')!.value).toBe('local_kokoro');
    ui3.destroy();
  });

  it('auto-skips non-compulsory tasks in study mode when mixed, and warns when all selected are non-compulsory (#194)', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    const session = new SessionStore({ autoLoad: false });
    const tasks = [
      makeTask({ id: 'task-0', l1_title: '必修一', is_compulsory: true }),
      makeTask({ id: 'task-1', l1_title: '选修一', is_compulsory: false }),
      makeTask({ id: 'task-2', l1_title: '必修二', is_compulsory: true }),
    ];
    session.setTasks(tasks);
    session.setSelection(['task-0', 'task-1', 'task-2'], true);
    const runner = new AppRunner({
      win,
      doc,
      session,
      tabId: 'tab-study-194',
      config: makeConfig(),
      openTaskFn: async () => 'opened',
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });

    // 1) 混合勾选：自动跳过非必修 task-1，仅安排必修 task-0 和 task-2
    const mixed = await runner.startStudy(20, ['task-0', 'task-1', 'task-2']);
    expect(mixed.ok).toBe(true);
    expect(runner.snapshot().study?.ids).toEqual(['task-0', 'task-2']);
    expect(
      runner.snapshot().logs.some((entry) => entry.message.includes('已自动跳过 1 项非必修任务')),
    ).toBe(true);
    runner.stop();

    // 2) 全选非必修：保留可执行，但输出 warning 提醒并在面板预览区提示
    const electiveOnly = await runner.startStudy(10, ['task-1']);
    expect(electiveOnly.ok).toBe(true);
    expect(runner.snapshot().study?.ids).toEqual(['task-1']);
    expect(
      runner.snapshot().logs.some(
        (entry) => entry.level === 'warning' && entry.message.includes('均为非必修'),
      ),
    ).toBe(true);
    runner.stop();

    // UI 预览区全选非必修提醒
    const previewRunner = new FakeRunner(
      makeSnapshot({ tasks, selectedIds: ['task-1'] }),
    );
    const ui = new WorkbenchUI({ win, doc, runner: previewRunner as unknown as AppRunner });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-work-mode="study"]')!.click();
    expect(shadow.querySelector<HTMLElement>('.uph-study-meta-text')!.textContent).toContain(
      '均为非必修，平台可能不计入时长',
    );
    ui.destroy();
    runner.dispose();
  });

  it('skips already-done tasks when starting batch with mixed done and uncompleted selections', async () => {
    const host = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    const opened: string[] = [];
    const session = new SessionStore();
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      session,
      tabId: 'tab-skip-done',
      heartbeatMs: 0,
      relayPollMs: 0,
      openTaskFn: async (task) => {
        opened.push(String(task.id));
        return 'opened';
      },
    });
    session.setTasks([
      {
        id: 't1',
        l1_title: '1-1 Learning objectives',
        status: 'done',
        display: '1-1 Learning objectives',
        is_compulsory: true,
        _unit_idx: 0,
        l1_idx: 0,
        l2_idx: -1,
        l2_title: '',
        is_l2: false,
        section: '',
      },
      {
        id: 't2',
        l1_title: '1-2 Sharing',
        status: 'doing',
        display: '1-2 Sharing',
        is_compulsory: true,
        _unit_idx: 0,
        l1_idx: 1,
        l2_idx: -1,
        l2_title: '',
        is_l2: false,
        section: '',
      },
    ]);
    session.setSelection(['t1', 't2'], true);
    const res = await runner.startBatch();
    expect(res).toEqual({ ok: true });
    expect(opened).toEqual(['t2']);
    expect(session.selectedIds).toEqual(['t2']);
    runner.dispose();
  });
  it('keeps unit-test task incomplete (error) when #backlayer iframe is removed mid-answering without submit receipt or score', async () => {
    const { win, doc } = createWindow(
      `<!doctype html><html><body>
        <div id="backlayer"><iframe id="iframe" src="https://uexercise.unipus.cn/uexercise/api/v2/enter_unit_test?exerciseId=453"></iframe></div>
      </body></html>`,
      'https://ucontent.unipus.cn/_pc_default/pc.html?cid=1#/course-v1:Unipus+nhce_3+2021_08/courseware/u1/u1g68',
    );
    const frame = doc.getElementById('iframe') as HTMLIFrameElement;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      sleepFn: async () => undefined,
    });
    // 模拟已建立的 bridge host：ping 成功，但 solveUnitTest 挂起期间用户手动关闭弹窗移除 iframe
    (runner as unknown as { _bridgeHost: unknown })._bridgeHost = {
      call: vi.fn(async (_targetWin: Window, command: string) => {
        if (command === 'ping') return { pong: true };
        doc.getElementById('backlayer')!.remove();
        expect(frame.isConnected).toBe(false);
        return await new Promise(() => {});
      }),
      dispose: () => {},
    };
    const res = await (
      runner as unknown as {
        _solveCurrentPage(): Promise<{ outcome: string; reason?: string }>;
      }
    )._solveCurrentPage();
    expect(res.outcome).toBe('error');
    expect(res.reason).toContain('未确认提交完成');
    expect(
      runner.logger.entries.some((entry) =>
        entry.message.includes('未检测到提交回执或成绩'),
      ),
    ).toBe(true);
    runner.dispose();
  });

  it('keeps unit-test task incomplete when parent page already had prior score/completion and popup closes unchanged', async () => {
    const { win, doc } = createWindow(
      `<!doctype html><html><body>
        <div class="circleTabsBox"><a class="selected compelet">1</a></div>
        <div class="submit-bar-pc--submit-info">首次提交时间：12-06 10:00:00</div>
        <div class="question-common-course-page"><span class="score">85分</span></div>
        <div id="backlayer"><iframe id="iframe" src="https://uexercise.unipus.cn/uexercise/api/v2/enter_unit_test?exerciseId=453"></iframe></div>
      </body></html>`,
      'https://ucontent.unipus.cn/_pc_default/pc.html?cid=1#/course-v1:Unipus+nhce_3+2021_08/courseware/u1/u1g68',
    );
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      sleepFn: async () => undefined,
    });
    (
      runner as unknown as {
        _session: { state: { activeTaskRetryHint: string } };
      }
    )._session.state.activeTaskRetryHint = 'retry';
    (runner as unknown as { _bridgeHost: unknown })._bridgeHost = {
      call: vi.fn(async (_targetWin: Window, command: string) => {
        if (command === 'ping') return { pong: true };
        doc.getElementById('backlayer')!.remove();
        return await new Promise(() => {});
      }),
      dispose: () => {},
    };
    const res = await (
      runner as unknown as {
        _solveCurrentPage(): Promise<{ outcome: string; reason?: string }>;
      }
    )._solveCurrentPage();
    expect(res.outcome).toBe('error');
    expect(res.reason).toContain('未确认提交完成');
    runner.dispose();
  });

  it('stops detachWatcher polling once bridge returns receipt while #backlayer iframe stays connected', async () => {
    const { win, doc } = createWindow(
      `<!doctype html><html><body>
        <div id="backlayer"><iframe id="iframe" src="https://uexercise.unipus.cn/uexercise/api/v2/enter_unit_test?exerciseId=453"></iframe></div>
      </body></html>`,
      'https://ucontent.unipus.cn/_pc_default/pc.html?cid=1#/course-v1:Unipus+nhce_3+2021_08/courseware/u1/u1g68',
    );
    let sleepCalls = 0;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      sleepFn: async () => {
        sleepCalls += 1;
        await Promise.resolve();
      },
    });
    (runner as unknown as { _bridgeHost: unknown })._bridgeHost = {
      call: vi.fn(async (_targetWin: Window, command: string) => {
        if (command === 'ping') return { pong: true };
        return { ok: true, outcome: 'done', score: 95, question_types: ['SINGLE_CHOICE'] };
      }),
      dispose: () => {},
    };
    const res = await (
      runner as unknown as {
        _solveCurrentPage(): Promise<{ outcome: string; score?: number | null }>;
      }
    )._solveCurrentPage();
    expect(res.outcome).toBe('done');
    expect(res.score).toBe(95);
    const countAtReturn = sleepCalls;
    await Promise.resolve();
    await Promise.resolve();
    expect(sleepCalls).toBe(countAtReturn);
    runner.dispose();
  });

  it('verifies unit-test redo receipt when 最近提交时间 updates even with identical score', async () => {
    const { win, doc } = createWindow(
      `<!doctype html><html><body>
        <div class="circleTabsBox"><a class="selected compelet">1</a></div>
        <div class="submit-bar-pc--submit-info">首次提交时间：12-06 10:00:00 最近提交时间：12-06 10:05:00</div>
        <div class="question-common-course-page"><span class="score">90分</span></div>
        <div id="backlayer"><iframe id="iframe" src="https://uexercise.unipus.cn/uexercise/api/v2/enter_unit_test?exerciseId=453"></iframe></div>
      </body></html>`,
      'https://ucontent.unipus.cn/_pc_default/pc.html?cid=1#/course-v1:Unipus+nhce_3+2021_08/courseware/u1/u1g68',
    );
    let pollStep = 0;
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      sleepFn: async () => {
        pollStep += 1;
        if (pollStep === 1) {
          doc.querySelector('.submit-bar-pc--submit-info')!.textContent =
            '首次提交时间：12-06 10:00:00 最近提交时间：12-08 15:30:00';
          doc.getElementById('backlayer')?.remove();
        }
      },
    });
    (
      runner as unknown as {
        _session: { state: { activeTaskRetryHint: string } };
      }
    )._session.state.activeTaskRetryHint = 'retry';
    (runner as unknown as { _bridgeHost: unknown })._bridgeHost = {
      call: vi.fn(async (_targetWin: Window, command: string) => {
        if (command === 'ping') return { pong: true };
        return await new Promise(() => {});
      }),
      dispose: () => {},
    };
    const res = await (
      runner as unknown as {
        _solveCurrentPage(): Promise<{ outcome: string; score?: number | null }>;
      }
    )._solveCurrentPage();
    expect(res.outcome).toBe('done');
    expect(res.score).toBe(90);
    runner.dispose();
  });
});

// --------------------------------------------------------------------------- //
// Issue #175：v3 作用域得分不得回退到整页读分
// --------------------------------------------------------------------------- //

describe('Issue #175 · v3 scoped score preservation', () => {
  const CHAPTER_WITH_OTHER_UNIT_SCORE =
    '<div class="q-header_score"><span>得分：100 分</span></div>';

  it('attachIframeWorker preserves the scoped score (including null) and analysis', async () => {
    const host = createWindow(undefined, 'https://ucontent.unipus.cn/publishpc_default/pc.html');
    const child = createWindow(
      '<!doctype html><html><body>' +
        CHAPTER_WITH_OTHER_UNIT_SCORE +
        '<div class="analysis">正确答案：A</div>' +
        '<div data-ipublish-question-group-type="single_choice_group"></div>' +
        '</body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    linkWindows(host, child);
    const orchestrator = new FakeOrchestrator({
      v3: [
        { outcome: 'done', groups: 1, score: 89.6, analysis: '正确答案：B' },
        { outcome: 'done', groups: 1, score: null },
      ],
    });
    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: () => orchestrator,
    });
    const bridge = new FrameBridgeHost({ win: host.win });

    const scoped = await bridge.call<{ outcome: string; score: number | null; analysis: string }>(
      child.win,
      'solvePublishTask',
      { autoSubmit: false },
      2000,
    );
    expect(scoped.outcome).toBe('done');
    expect(scoped.score).toBe(89.6);
    expect(scoped.analysis).toBe('正确答案：B');

    const unscored = await bridge.call<{ outcome: string; score: number | null }>(
      child.win,
      'solvePublishTask',
      { autoSubmit: false },
      2000,
    );
    expect(unscored.outcome).toBe('done');
    expect(unscored.score).toBeNull();

    bridge.dispose();
    worker.dispose();
  });

  it('AppRunner keeps v3 scoped scores (89.6 / null) instead of whole-chapter readPageScore', async () => {
    const runOnce = async (score: number | null): Promise<{
      session_score: number | null | undefined;
      status: string;
    }> => {
      const host = createWindow(
        '<!doctype html><html><body></body></html>',
        'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc/courseware/u1/6629e3aa',
      );
      const child = createWindow(
        '<!doctype html><html><body>' +
          CHAPTER_WITH_OTHER_UNIT_SCORE +
          '<h2 id="u1">Unit 1</h2>' +
          '<div id="g1" data-ipublish-question-group-type="single_choice_group"></div>' +
          '</body></html>',
        'https://ipub.unipus.cn/learner/course-v3/abc',
      );
      linkWindows(host, child);
      const frame = host.doc.createElement('iframe');
      frame.id = 'ipublish-pc-book-easy-iframe';
      frame.setAttribute('src', 'https://ipub.unipus.cn/learner/course-v3/abc#u1');
      Object.defineProperty(frame, 'contentDocument', {
        configurable: true,
        get: () => child.doc,
      });
      Object.defineProperty(frame, 'contentWindow', {
        configurable: true,
        get: () => child.win,
      });
      host.doc.body.appendChild(frame);

      const session = new SessionStore({ now: () => 1000 });
      session.setTasks([
        makeTask({ id: 'task-0', l1_title: 'Unit 1', status: 'todo', is_scored: true }),
      ]);
      session.setSelection(['task-0'], true);
      session.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
      session.setActiveTask('task-0', 0, '');
      session.save();

      const orchestrator = new FakeOrchestrator({
        v3: [{ outcome: 'done', groups: 1, score }],
      });
      const runner = new AppRunner({
        win: host.win,
        doc: host.doc,
        config: makeConfig(),
        session,
        tabId: 'tab-a',
        navigate: () => undefined,
        orchestratorFactory: () => orchestrator,
        sleepFn: async () => undefined,
        heartbeatMs: 0,
        relayPollMs: 0,
        playerReadyDelayMs: 0,
        iframeWaitMs: 1000,
        iframePollMs: 1,
      });
      await runner.onPageReady();
      expect(orchestrator.v3Calls).toBe(1);
      const task = runner.snapshot().tasks[0];
      const result = { session_score: task.session_score, status: task.status };
      runner.dispose();
      return result;
    };

    expect(await runOnce(89.6)).toEqual({ session_score: 89.6, status: 'done' });
    expect(await runOnce(null)).toEqual({ session_score: null, status: 'done' });
  });
});

describe('FrameBridge cross-origin confirmQuizInShell RPC (#210)', () => {
  it('clicks top-shell confirm modal via child_request and rejects spoofed message sources', async () => {
    const host = createWindow(
      '<!doctype html><html><body>' +
        '<iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/learner/course-v3/abc"></iframe>' +
        '<div class="ant-modal" role="dialog"><div class="ant-modal-footer"><button id="shell-confirm">确 定</button></div></div>' +
        '</body></html>',
      'https://ucontent.unipus.cn/publishpc_default/pc.html',
    );
    const child = createWindow(
      '<!doctype html><html><body><div id="g1" data-ipublish-question-group-type="single_choice_group"></div></body></html>',
      'https://ipub.unipus.cn/learner/course-v3/abc',
    );
    const stranger = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://other.unipus.cn/page',
    );
    linkWindows(host, child);
    const frame = host.doc.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
    Object.defineProperty(frame, 'contentWindow', { configurable: true, get: () => child.win });
    const crossParent = Object.create(host.win);
    Object.defineProperty(crossParent, 'document', {
      configurable: true,
      get() {
        throw new Error('SecurityError: cross-origin');
      },
    });
    Object.defineProperty(child.win, 'parent', {
      configurable: true,
      get: () => crossParent,
    });

    let shellConfirmClicks = 0;
    host.doc.getElementById('shell-confirm')!.addEventListener('click', () => {
      shellConfirmClicks += 1;
    });

    let confirmResult = false;
    const childOrchestrator: FakeOrchestrator = new FakeOrchestrator();
    childOrchestrator.solveV3InDocument = async (options) => {
      childOrchestrator.v3Calls += 1;
      // 伪造非已知子窗口向 host 发送 confirmQuizInShell，必须被拒绝
      host.win.dispatchEvent(
        new host.win.MessageEvent('message', {
          origin: 'https://other.unipus.cn',
          source: stranger.win as unknown as MessageEventSource,
          data: {
            channel: BRIDGE_CHANNEL,
            kind: 'child_request',
            requestId: 'spoof-1',
            action: 'confirmQuizInShell',
          },
        }),
      );
      await Promise.resolve();
      expect(shellConfirmClicks).toBe(0);
      confirmResult = (await options?.confirmInParent?.()) === true;
      return { outcome: 'done', groups: 1 };
    };

    const worker = attachIframeWorker(child.win, child.doc, {
      parent: host.win,
      config: makeConfig(),
      sleepFn: async () => undefined,
      orchestratorFactory: () => childOrchestrator,
    });
    const runner = new AppRunner({
      win: host.win,
      doc: host.doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    try {
      const res = await runner.quickSolve();
      expect(res.ok).toBe(true);
      expect(confirmResult).toBe(true);
      expect(shellConfirmClicks).toBe(1);
    } finally {
      runner.dispose();
      worker.dispose();
      host.dom.window.close();
      child.dom.window.close();
      stranger.dom.window.close();
    }
  });
});

describe('excludeOutOfDate workbench toggle and runner guards', () => {
  it('hides expired tasks in Workbench when exclude-out-of-date checkbox is toggled and renders expired badge otherwise', () => {
    resetGmMemoryForTest();
    setGmAdapterForTest(null);
    const { win, doc, dom } = createWindow();
    const runner = new FakeRunner(makeSnapshot({
      tasks: [
        { id: 't0', l1_idx: 0, l2_idx: -1, l1_title: 'Unit 1 Expired', l2_title: '', display: 'Unit 1 Expired', is_l2: false, is_compulsory: true, unit_label: 'Unit 1', section: '', status: 'todo', is_scored: true, is_out_of_study_date: true, study_start_time: 1_700_000_000_000, study_end_time: 1_750_000_000_000 },
        { id: 't1', l1_idx: 1, l2_idx: -1, l1_title: 'Unit 3 Active', l2_title: '', display: 'Unit 3 Active', is_l2: false, is_compulsory: true, unit_label: 'Unit 3', section: '', status: 'todo', is_scored: true, is_out_of_study_date: false, study_start_time: 1_700_000_000_000, study_end_time: 1_900_000_000_000 },
      ],
      selectedIds: ['t0', 't1'],
    }));
    const wb = new WorkbenchUI({ runner, win, doc });
    try {
      const root = wb.shadowRoot!;
      expect(root.querySelectorAll('.uph-task').length).toBe(2);
      expect(root.querySelector('.uph-task-scoring.is-expired')?.textContent).toBe('已截止');

      const toggle = root.querySelector<HTMLInputElement>('[data-role="exclude-out-of-date"]')!;
      toggle.checked = true;
      toggle.dispatchEvent(new win.Event('change', { bubbles: true }));

      expect(runner.state.excludeOutOfDate).toBe(true);
      expect(runner.state.selectedIds).toEqual(['t1']);
      expect(root.querySelectorAll('.uph-task').length).toBe(1);
    } finally {
      wb.destroy();
      dom.window.close();
      resetGmMemoryForTest();
    }
  });

  it('AppRunner blocks batch and study runs when excludeOutOfDate is enabled and only expired tasks are selected', async () => {
    resetGmMemoryForTest();
    setGmAdapterForTest(null);
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://uai.unipus.cn/app/cmgt/resource-detail/20001373330',
    );
    const runner = new AppRunner({
      win,
      doc,
      config: makeConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    try {
      runner.session.setDirectoryUrl('https://uai.unipus.cn/app/cmgt/resource-detail/20001373330');
      runner.session.setTasks([
        { id: 't0', l1_idx: 0, l2_idx: -1, l1_title: 'Expired', l2_title: '', display: 'Expired', is_l2: false, is_compulsory: true, section: '', status: 'todo', is_scored: true, is_out_of_study_date: true },
        { id: 't1', l1_idx: 1, l2_idx: -1, l1_title: 'Active', l2_title: '', display: 'Active', is_l2: false, is_compulsory: true, section: '', status: 'todo', is_scored: true, is_out_of_study_date: false },
      ]);
      runner.setExcludeOutOfDate(true);
      expect(runner.snapshot().excludeOutOfDate).toBe(true);
      expect(runner.config.exclude_out_of_date).toBe(true);
      // 模拟手工传参直接调用 startStudy 传入超期任务
      const studyRes = await runner.startStudy(5, ['t0']);
      expect(studyRes.ok).toBe(false);
      expect(studyRes.error).toContain('超出学习日期');
    } finally {
      runner.dispose();
      dom.window.close();
      resetGmMemoryForTest();
    }
  });
});
