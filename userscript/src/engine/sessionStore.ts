/**
 * 面向油猴跨页 / 跨标签页跳转的持久化会话状态机。
 *
 * Python 侧 `WorkbenchController` 的 `_tasks/_selected/_completed/_operation`
 * 都只存在内存里；油猴在「目录 → 播放器 → 目录」跳转时会整页重载，因此这里
 * 把同一批状态写入 `GM_setValue('unipus.session.v1')`，并提供断点续跑语义：
 * - `markTaskDone` / `markTaskSkipped` → 取消勾选、completed++
 * - `markTaskFailed` → **保留勾选**，方便下一次继续
 */

import { gmGetValue, gmSetValue } from '../core/gm';
import { selectableTask } from '../core/taskGrading';
import type { CatalogTask } from '../types/models';

export const SESSION_STORAGE_KEY = 'unipus.session.v1';
/** 兼容别名。 */
export const SESSION_KEY = SESSION_STORAGE_KEY;

export const DEFAULT_SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export type SessionMode = 'batch' | 'quick' | null;
export type SessionState = PersistedSessionState;
/** 兼容任务单中的命名。 */
export type RunSessionState = PersistedSessionState;
export type SelectTasksMode = 'all' | 'required' | 'pending' | 'none';

export interface PersistedSessionState {
  tasks: CatalogTask[];
  selectedIds: string[];
  excludeUngraded: boolean;
  running: boolean;
  mode: SessionMode;
  study: StudyPlan | null;
  directoryUrl: string;
  activeTaskId: string;
  activeTaskRetries: number;
  activeTaskRetryHint: string;
  completedCount: number;
  totalCount: number;
  updatedAt: number;
  /** 跨页跳转后需要重新扫描目录（`null` = 无待处理扫描）。 */
  pendingScanUnitOnly: boolean | null;
  /** 当前批量会话的独占标签页（跨页 / 跨标签页并发保护）。 */
  ownerTabId: string;
  /** 独占标签页最近一次心跳时间戳（ms）。 */
  ownerHeartbeat: number;
  /**
   * 本批次已经失败过、但勾选仍保留的任务。
   * 目录页续跑时跳过这些 id，避免同一个失败任务被无限重开。
   */
  failedIds: string[];
}

export interface SessionStoreOptions {
  /** 存储键，默认 `unipus.session.v1`。 */
  storageKey?: string;
  /** 时间源（测试可注入）。 */
  now?: () => number;
  /** 是否在构造时自动 `load()`，默认 true。 */
  autoLoad?: boolean;
}

export interface StudySegment {
  taskId: string;
  targetMs: number;
  elapsedMs: number;
  /** 用户手动跳过 / 打开失败跳过（保留审计用）。 */
  skipped?: boolean;
  /**
   * 「学习时长 + 提交」：本段挂满后的提交阶段状态。
   * - `pending`：停留时长已挂满，正在（或等待）作答提交；
   * - `done` / `failed` / `skipped`：提交阶段已结束。
   */
  submitState?: 'pending' | 'done' | 'failed' | 'skipped';
}

/**
 * 「学习时长」计划：按题目切段，每段有自己的目标停留时长。
 *
 * 段式设计的三个关键约束：
 * - `segments.map(s => s.targetMs)` 之和恒等于 `totalMs`（跳过后重新分摊）；
 * - `currentIndex` 永远指向当前正在计时的段，等于已完成段数；
 * - `ids` 保留用户选择的题目 id（轮播 / 抽样后可能与段数不一致）。
 */
export interface StudyPlan {
  kind: 'batch' | 'current';
  ids: string[];
  segments: StudySegment[];
  currentIndex: number;
  totalMs: number;
  elapsedMs: number;
  paused: boolean;
  muteMedia: boolean;
  currentTitle?: string;
  /**
   * 「学习时长 + 提交」：每段停留时长挂满后，在当前页面直接作答并提交，
   * 提交阶段结束后才推进到下一段。默认 `false`（纯挂时长，不作答）。
   */
  submitAfterSegment?: boolean;
}

export interface BuildStudyPlanOptions {
  kind: 'batch' | 'current';
  ids: string[];
  totalMs: number;
  /** 默认 `true`（学习时长模式默认静音）。 */
  muteMedia?: boolean;
  /** `kind === 'current'` 时的页面标题。 */
  currentTitle?: string;
  /** 每段挂满后自动作答并提交（「学习时长 + 提交」模式）。 */
  submitAfterSegment?: boolean;
  /** 自然波动幅度，默认 0.18。 */
  jitterRatio?: number;
  /** 单题最短停留时长，默认 45s。 */
  minSegmentMs?: number;
  /** 单题最长停留时长，默认 12min。 */
  maxSegmentMs?: number;
  /** 随机源（测试可注入固定序列）。 */
  rng?: () => number;
}

const DEFAULT_STUDY_JITTER_RATIO = 0.18;
const DEFAULT_STUDY_MIN_SEGMENT_MS = 45_000;
const DEFAULT_STUDY_MAX_SEGMENT_MS = 12 * 60_000;
/** 轮播段数上限（防止 200+ 段让计时器与 UI 失控）。 */
const STUDY_MAX_SEGMENTS = 200;

export const STUDY_CURRENT_TASK_ID = '__current__';

/** 构造学习时长计划（含「题目太多 / 时长太长」两个护栏与自然波动分摊）。 */
export function buildStudyPlan(options: BuildStudyPlanOptions): StudyPlan {
  const rawTotal = Number(options?.totalMs);
  const totalMs = Math.max(1, Math.round(Number.isFinite(rawTotal) ? rawTotal : 0));
  const muteMedia = options?.muteMedia !== false;
  const submitAfterSegment = options?.submitAfterSegment === true;
  const submitFlag = submitAfterSegment ? { submitAfterSegment: true } : {};
  const rng = options?.rng ?? Math.random;

  if (options?.kind === 'current') {
    return {
      kind: 'current',
      ids: [STUDY_CURRENT_TASK_ID],
      segments: [{ taskId: STUDY_CURRENT_TASK_ID, targetMs: totalMs, elapsedMs: 0 }],
      currentIndex: 0,
      totalMs,
      elapsedMs: 0,
      paused: false,
      muteMedia,
      ...submitFlag,
      ...(options.currentTitle ? { currentTitle: options.currentTitle } : {}),
    };
  }

  const jitterRatio = Math.max(0, Math.min(1, Number(options?.jitterRatio ?? DEFAULT_STUDY_JITTER_RATIO)));
  const minSegmentMs = Math.max(1, Math.round(Number(options?.minSegmentMs ?? DEFAULT_STUDY_MIN_SEGMENT_MS)));
  const maxSegmentMs = Math.max(
    minSegmentMs,
    Math.round(Number(options?.maxSegmentMs ?? DEFAULT_STUDY_MAX_SEGMENT_MS)),
  );

  const source = Array.isArray(options?.ids) ? options.ids : [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of source) {
    const id = String(raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }

  // 护栏 1：题目很多但总时长很短 → 均匀抽样，避免每题不足 minSegmentMs
  let chosen = unique;
  if (chosen.length > 1 && totalMs >= minSegmentMs && totalMs / chosen.length < minSegmentMs) {
    const maxCount = Math.max(1, Math.floor(totalMs / minSegmentMs));
    const sampled: string[] = [];
    for (let i = 0; i < maxCount; i += 1) {
      const index = Math.min(chosen.length - 1, Math.floor((i * chosen.length) / maxCount));
      if (!sampled.includes(chosen[index])) sampled.push(chosen[index]);
    }
    chosen = sampled.length ? sampled : [chosen[0]];
  }

  // 护栏 2：题目很少但总时长很长 → 多轮轮播，避免单题超过 maxSegmentMs
  let order = [...chosen];
  if (chosen.length > 0 && totalMs / chosen.length > maxSegmentMs) {
    const rounds = Math.min(
      Math.ceil(totalMs / (chosen.length * maxSegmentMs)),
      Math.max(1, Math.floor(STUDY_MAX_SEGMENTS / chosen.length)),
    );
    const repeated: string[] = [];
    for (let round = 0; round < Math.max(1, rounds); round += 1) repeated.push(...chosen);
    order = repeated;
  }

  if (!order.length) {
    return {
      kind: 'batch',
      ids: [],
      segments: [],
      currentIndex: 0,
      totalMs,
      elapsedMs: 0,
      paused: false,
      muteMedia,
      ...submitFlag,
    };
  }

  // 自然波动：每段随机权重，最后把四舍五入残差压到末段，保证总和严格守恒
  const weights = order.map(() => Math.max(0.2, 1 + (rng() * 2 - 1) * jitterRatio));
  const sumW = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  const targets = weights.map((weight) =>
    Math.max(1, Math.round((totalMs * weight) / sumW)),
  );
  const lastIndex = targets.length - 1;
  targets[lastIndex] = Math.max(
    1,
    targets[lastIndex] + (totalMs - targets.reduce((sum, value) => sum + value, 0)),
  );
  // 极端输入（段数 ≥ 总毫秒）下前面被抬高时回填第一段，仍保持严格守恒
  const drift = totalMs - targets.reduce((sum, value) => sum + value, 0);
  if (drift !== 0 && targets.length > 1) targets[0] = Math.max(1, targets[0] + drift);

  return {
    kind: 'batch',
    ids: [...chosen],
    segments: order.map((taskId, index) => ({
      taskId,
      targetMs: targets[index],
      elapsedMs: 0,
    })),
    currentIndex: 0,
    totalMs,
    elapsedMs: 0,
    paused: false,
    muteMedia,
    ...submitFlag,
  };
}

/** 当前正在计时的分段（越界返回 `null`）。 */
export function studyCurrentSegment(plan: StudyPlan | null | undefined): StudySegment | null {
  if (!plan || !Array.isArray(plan.segments)) return null;
  const index = Math.max(0, Math.trunc(Number(plan.currentIndex) || 0));
  return plan.segments[index] ?? null;
}

/**
 * 「学习时长 + 提交」：当前分段是否已挂满、正等待（或正在）作答提交。
 *
 * 只要存在待提交分段，即使总时长已全部挂满（`currentIndex` 可能已是最后一段），
 * 计划仍然可以续跑，用于刷新 / 断点续挂后原地接着提交。
 */
export function studyHasPendingSubmit(plan: StudyPlan | null | undefined): boolean {
  if (!plan || !plan.submitAfterSegment) return false;
  const segment = studyCurrentSegment(plan);
  return segment?.submitState === 'pending';
}

/** 当前分段剩余时长（ms）。 */
export function studyRemainingSegmentMs(plan: StudyPlan | null | undefined): number {
  const segment = studyCurrentSegment(plan);
  if (!segment) return 0;
  return Math.max(0, segment.targetMs - segment.elapsedMs);
}

/**
 * 前 `count` 段的目标时长之和。
 *
 * 兼容旧版（只有 `ids` / `totalMs`）的计划：没有 `segments` 时退回均匀分摊公式。
 */
export function studyBoundary(plan: StudyPlan, count: number): number {
  const segments = Array.isArray(plan?.segments) ? plan.segments : [];
  if (!segments.length) {
    const ids = Array.isArray(plan?.ids) ? plan.ids.length : 0;
    return Math.round((plan.totalMs * count) / Math.max(1, ids));
  }
  const limit = Math.min(Math.max(0, Math.trunc(count)), segments.length);
  let sum = 0;
  for (let i = 0; i < limit; i += 1) sum += Math.max(0, segments[i].targetMs);
  return sum;
}

function defaultState(): PersistedSessionState {
  return {
    tasks: [],
    selectedIds: [],
    excludeUngraded: false,
    running: false,
    mode: null,
    study: null,
    directoryUrl: '',
    activeTaskId: '',
    activeTaskRetries: 0,
    activeTaskRetryHint: '',
    completedCount: 0,
    totalCount: 0,
    updatedAt: 0,
    pendingScanUnitOnly: null,
    ownerTabId: '',
    ownerHeartbeat: 0,
    failedIds: [],
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : fallback;
}

function normalizeTask(raw: unknown, index: number): CatalogTask | null {
  const record = asRecord(raw);
  if (!record) return null;
  const task = { ...record } as unknown as CatalogTask;
  if (!task.id) task.id = `task-${index}`;
  if (!task.section) task.section = '';
  if (!task.status) task.status = 'unknown';
  if (task._element === undefined) task._element = null;
  return task;
}

/** 把盘上的任意 `study` 数据归一化成当前 `StudyPlan`（兼容旧版无 `segments`）。 */
function normalizeStudyPlan(raw: unknown): StudyPlan | null {
  const record = asRecord(raw);
  if (!record) return null;
  const rawTotal = asNumber(record.totalMs);
  if (!(rawTotal > 0)) return null;
  const totalMs = Math.max(1, Math.round(rawTotal));
  const paused = asBoolean(record.paused);
  const kind: StudyPlan['kind'] = record.kind === 'current' ? 'current' : 'batch';
  const muteMedia = record.muteMedia === undefined ? true : asBoolean(record.muteMedia, true);
  const submitAfterSegment = record.submitAfterSegment === true;
  const submitFlag = submitAfterSegment ? { submitAfterSegment: true } : {};
  const currentTitle = typeof record.currentTitle === 'string' ? record.currentTitle : '';
  const ids = Array.isArray(record.ids)
    ? record.ids.filter((id): id is string => typeof id === 'string')
    : [];
  const elapsedMs = Math.min(totalMs, Math.max(0, Math.round(asNumber(record.elapsedMs))));

  const rawSegments = Array.isArray(record.segments) ? record.segments : null;
  if (rawSegments && rawSegments.length) {
    const segments: StudySegment[] = [];
    for (const item of rawSegments) {
      const segment = asRecord(item);
      if (!segment) continue;
      const taskId = asString(segment.taskId).trim();
      if (!taskId) continue;
      const targetMs = Math.max(0, Math.round(asNumber(segment.targetMs)));
      const normalized: StudySegment = {
        taskId,
        targetMs,
        elapsedMs: Math.min(targetMs, Math.max(0, Math.round(asNumber(segment.elapsedMs)))),
      };
      if (segment.skipped === true) normalized.skipped = true;
      const submitState = segment.submitState;
      if (
        submitState === 'pending' ||
        submitState === 'done' ||
        submitState === 'failed' ||
        submitState === 'skipped'
      ) {
        normalized.submitState = submitState;
      }
      segments.push(normalized);
    }
    if (!segments.length) return null;
    return {
      kind,
      ids: ids.length ? ids : [...new Set(segments.map((segment) => segment.taskId))],
      segments,
      currentIndex: Math.min(
        Math.max(0, Math.trunc(asNumber(record.currentIndex))),
        segments.length,
      ),
      totalMs,
      elapsedMs,
      paused,
      muteMedia,
      ...submitFlag,
      ...(currentTitle ? { currentTitle } : {}),
    };
  }

  if (!ids.length) return null;

  // 旧版 `{ ids, totalMs, elapsedMs, paused }`：用 `studyBoundary` 的差值重建均匀分段。
  const legacy = { ids, totalMs, elapsedMs, paused } as unknown as StudyPlan;
  const segments: StudySegment[] = [];
  for (let index = 0; index < ids.length; index += 1) {
    const boundary = studyBoundary(legacy, index + 1);
    const start = studyBoundary(legacy, index);
    const targetMs = Math.max(0, boundary - start);
    segments.push({
      taskId: ids[index],
      targetMs,
      elapsedMs: Math.min(targetMs, Math.max(0, elapsedMs - start)),
    });
  }
  let currentIndex = segments.findIndex((segment) => segment.elapsedMs < segment.targetMs);
  if (currentIndex < 0) currentIndex = segments.length;
  return {
    kind: 'batch',
    ids,
    segments,
    currentIndex,
    totalMs,
    elapsedMs,
    paused,
    muteMedia: true,
  };
}

function normalizeState(raw: unknown): PersistedSessionState {
  const record = asRecord(raw);
  if (!record) return defaultState();
  const rawTasks = Array.isArray(record.tasks) ? record.tasks : [];
  const tasks = rawTasks
    .map((task, index) => normalizeTask(task, index))
    .filter((task): task is CatalogTask => task !== null);
  const selectedIds = Array.isArray(record.selectedIds)
    ? [...new Set(record.selectedIds.filter((id): id is string => typeof id === 'string'))]
    : [];
  const mode = record.mode === 'batch' || record.mode === 'quick' ? record.mode : null;
  const study = normalizeStudyPlan(record.study);
  const pending =
    typeof record.pendingScanUnitOnly === 'boolean'
      ? record.pendingScanUnitOnly
      : null;
  const failedIds = Array.isArray(record.failedIds)
    ? [
        ...new Set(
          record.failedIds.filter((id): id is string => typeof id === 'string'),
        ),
      ]
    : [];
  return {
    tasks,
    selectedIds,
    excludeUngraded: asBoolean(record.excludeUngraded),
    running: asBoolean(record.running),
    mode,
    study,
    directoryUrl: asString(record.directoryUrl),
    activeTaskId: asString(record.activeTaskId),
    activeTaskRetries: Math.max(0, Math.trunc(asNumber(record.activeTaskRetries))),
    activeTaskRetryHint: asString(record.activeTaskRetryHint),
    completedCount: Math.max(0, Math.trunc(asNumber(record.completedCount))),
    totalCount: Math.max(0, Math.trunc(asNumber(record.totalCount))),
    updatedAt: Math.max(0, asNumber(record.updatedAt)),
    pendingScanUnitOnly: pending,
    ownerTabId: asString(record.ownerTabId),
    ownerHeartbeat: Math.max(0, asNumber(record.ownerHeartbeat)),
    failedIds,
  };
}

export class SessionStore {
  readonly storageKey: string;
  private readonly nowFn: () => number;
  private _state: PersistedSessionState;

  constructor(options: SessionStoreOptions = {}) {
    this.storageKey = options.storageKey ?? SESSION_STORAGE_KEY;
    this.nowFn = options.now ?? (() => Date.now());
    this._state = defaultState();
    if (options.autoLoad !== false) this.load();
  }

  get state(): PersistedSessionState {
    return this._state;
  }

  get snapshot(): PersistedSessionState {
    return this._state;
  }

  get tasks(): CatalogTask[] {
    return this._state.tasks;
  }

  get selectedIds(): string[] {
    return this._state.selectedIds;
  }

  get running(): boolean {
    return this._state.running;
  }

  get mode(): SessionMode {
    return this._state.mode;
  }

  /** 注入时钟的当前时间（ms）；接力看门狗用它判断 `updatedAt` 是否过期。 */
  get now(): number {
    return this.nowFn();
  }

  get stateValue(): PersistedSessionState {
    return this._state;
  }

  /**
   * 从 GM 存储读取并做结构校验；损坏 / 缺失时回退到空状态。
   *
   * P0-1：多标签页共用同一份 GM 存储时，盘上数据是唯一真值。这里在重建状态的
   * 同时**复用调用方仍持有的 task 对象引用**（按 id 对齐后原位覆盖字段），既有
   * 调用方看到的仍是最新数据，也避免 `_element` 这类运行时引用被盘上 `null` 抹掉。
   */
  load(): PersistedSessionState {
    const previous = new Map<string, CatalogTask>();
    for (const task of this._state.tasks) previous.set(String(task.id), task);
    const raw = gmGetValue<unknown>(this.storageKey, null);
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
    }
    const next = normalizeState(parsed);
    if (previous.size) {
      next.tasks = next.tasks.map((task) => {
        const existing = previous.get(String(task.id));
        if (!existing) return task;
        const element = existing._element ?? null;
        Object.assign(existing, task, { _element: element });
        return existing;
      });
    }
    this._state = next;
    return this._state;
  }

  /**
   * P0-1：所有写操作的唯一入口。
   *
   * 先 `load()` 以盘上数据为基线、再改自己负责的字段、最后整对象写回。没有
   * 这一步时，两个标签页各自持有内存副本会互相覆盖（进度回滚、done 被抹掉、
   * 同一任务被重复打开）。
   */
  private _mutate<T>(fn: (state: PersistedSessionState) => T): T {
    this.load();
    const result = fn(this._state);
    this.save();
    return result;
  }

  /** 写回 GM 存储；`_element` 是 DOM 引用，不参与序列化。 */
  save(): void {
    const updated = {
      ...this._state,
      tasks: this._state.tasks.map((task) => ({ ...task, _element: null })),
      updatedAt: this.nowFn(),
    };
    this._state.updatedAt = updated.updatedAt;
    gmSetValue(this.storageKey, updated);
  }

  emptyDirectory(): PersistedSessionState {
    return {
      ...defaultState(),
      excludeUngraded: this._state.excludeUngraded,
      pendingScanUnitOnly: this._state.pendingScanUnitOnly,
    };
  }

  clearDirectory(expectedUrl: string): void {
    this._mutate((state) => {
      if (state.directoryUrl === expectedUrl) Object.assign(state, this.emptyDirectory());
    });
  }

  /** 新扫描的目录从空选择开始，避免沿用上一份目录中的任务 ID。 */
  setTasks(tasks: readonly CatalogTask[]): PersistedSessionState {
    return this._mutate((state) => {
      state.failedIds = [];
      state.completedCount = 0;
      state.totalCount = 0;
      state.tasks = tasks.map((task, index) => {
        if (!task.id) task.id = `task-${index}`;
        return task;
      });
      state.selectedIds = [];
      return state;
    });
  }

  /** 勾选/取消勾选；勾选时只能选可作答项，取消勾选时任意 id 都接受。 */
  setSelection(ids: string[], selected: boolean): PersistedSessionState {
    if (!Array.isArray(ids)) return this._state;
    return this._mutate((state) => {
      const scope = new Set(ids.map((id) => String(id)));
      const valid = new Set(
        state.tasks
          .filter((task) => !selected || selectableTask(task, state.excludeUngraded))
          .map((task) => String(task.id)),
      );
      const current = new Set(state.selectedIds);
      for (const id of scope) {
        if (!valid.has(id)) continue;
        if (selected) current.add(id);
        else current.delete(id);
      }
      state.selectedIds = [...current];
      return state;
    });
  }

  /**
   * `select_tasks` 四种模式（§6.4）：
   * - `all`：范围内所有可作答项；
   * - `required`：范围内必修项；
   * - `pending`：范围内「必修且未完成」；
   * - `none`：只清空范围。
   */
  selectTasks(mode: SelectTasksMode, ids: string[]): PersistedSessionState {
    if (
      (mode !== 'all' && mode !== 'required' && mode !== 'pending' && mode !== 'none') ||
      !Array.isArray(ids)
    ) {
      return this._state;
    }
    return this._mutate((state) => {
      const scope = new Set(ids.map((id) => String(id)));
      const selected = new Set(state.selectedIds);
      for (const id of scope) selected.delete(id);
      if (mode !== 'none') {
        for (const task of state.tasks) {
          const id = String(task.id);
          if (!scope.has(id)) continue;
          if (!selectableTask(task, state.excludeUngraded)) continue;
          if (mode !== 'all' && !task.is_compulsory) continue;
          if (mode === 'pending' && task.status === 'done') continue;
          selected.add(id);
        }
      }
      state.selectedIds = [...selected];
      return state;
    });
  }

  setExcludeUngraded(enabled: boolean): PersistedSessionState {
    return this._mutate((state) => {
      state.excludeUngraded = Boolean(enabled);
      if (state.excludeUngraded) {
        const dropped = new Set(
          state.tasks
            .filter((task) => task.is_scored === false)
            .map((task) => String(task.id)),
        );
        state.selectedIds = state.selectedIds.filter((id) => !dropped.has(id));
      }
      return state;
    });
  }

  startBatch(directoryUrl: string, study: StudyPlan | null = null): PersistedSessionState {
    return this._mutate((state) => {
      state.running = true;
      state.mode = 'batch';
      state.study = study;
      state.directoryUrl = String(directoryUrl ?? '');
      state.activeTaskId = '';
      state.activeTaskRetries = 0;
      state.activeTaskRetryHint = '';
      state.completedCount = study ? study.currentIndex : 0;
      state.totalCount = study ? study.segments.length : state.selectedIds.length;
      state.pendingScanUnitOnly = null;
      state.failedIds = [];
      return state;
    });
  }

  /** 「仅挂当前页」学习时长：单段计划，不依赖目录页任务列表。 */
  startCurrentStudy(plan: StudyPlan): PersistedSessionState {
    return this._mutate((state) => {
      state.running = true;
      state.mode = 'quick';
      state.study = plan;
      state.activeTaskId = STUDY_CURRENT_TASK_ID;
      state.activeTaskRetries = 0;
      state.activeTaskRetryHint = '';
      state.completedCount = 0;
      state.totalCount = 1;
      state.pendingScanUnitOnly = null;
      state.failedIds = [];
      return state;
    });
  }

  startQuick(): PersistedSessionState {
    return this._mutate((state) => {
      state.running = true;
      state.mode = 'quick';
      state.study = null;
      state.activeTaskId = '';
      state.activeTaskRetries = 0;
      state.activeTaskRetryHint = '';
      state.completedCount = 0;
      state.totalCount = 0;
      state.pendingScanUnitOnly = null;
      return state;
    });
  }

  setStudyPaused(paused: boolean): void {
    this._mutate((state) => {
      if (state.study && state.running) state.study.paused = Boolean(paused);
      return state;
    });
  }

  /**
   * 把一段有效停留时长记入当前分段。
   *
   * 只接受「运行中 + 未暂停 + 本标签页持有执行权 + 任务匹配」的调用，防止双开
   * 或残留计时器把时长记到错误的题目上；当前段记满后自动推进到下一段。
   */
  recordStudyTime(
    id: string,
    owner: string,
    deltaMs: number,
  ): { segmentDone: boolean; planDone: boolean } {
    return this._mutate((state) => {
      const plan = state.study;
      if (!state.running || !plan || plan.paused || state.ownerTabId !== owner) {
        return { segmentDone: false, planDone: false };
      }
      if (plan.kind !== 'current' && state.activeTaskId !== id) {
        return { segmentDone: false, planDone: false };
      }
      const segment = plan.segments[plan.currentIndex];
      if (!segment) return { segmentDone: false, planDone: true };
      const delta = Math.max(0, Math.round(Number(deltaMs) || 0));
      const credited = Math.min(Math.max(0, segment.targetMs - segment.elapsedMs), delta);
      segment.elapsedMs += credited;
      plan.elapsedMs = Math.min(plan.totalMs, plan.elapsedMs + credited);
      if (segment.elapsedMs >= segment.targetMs) {
        if (plan.submitAfterSegment) {
          // 「学习时长 + 提交」：停留挂满后先不推进分段，标记待提交并由提交
          // 阶段收尾（`completeStudySubmit`）；期间刷新 / 断点续挂都能原地续提交。
          segment.submitState = 'pending';
          return { segmentDone: true, planDone: false };
        }
        plan.currentIndex += 1;
        state.completedCount = plan.currentIndex;
        state.activeTaskId = '';
        return {
          segmentDone: true,
          planDone: plan.currentIndex >= plan.segments.length || plan.elapsedMs >= plan.totalMs,
        };
      }
      return { segmentDone: false, planDone: false };
    });
  }

  /**
   * 「学习时长 + 提交」提交阶段收尾：记录分段提交结果并推进到下一段。
   *
   * 学习时长进度由 `StudyPlan` 驱动：只有提交阶段真正结束才 `currentIndex++` /
   * `completedCount++`，不重复累加，也不改动勾选（勾选只在用户手动操作时变）。
   */
  completeStudySubmit(
    taskId: string,
    outcome: 'done' | 'failed' | 'skipped',
    score?: number | null,
    abnormal = false,
  ): PersistedSessionState {
    const id = String(taskId ?? '');
    return this._mutate((state) => {
      const plan = state.study;
      const segment = plan
        ? plan.segments.find(
            (item, index) =>
              index >= plan.currentIndex &&
              item.taskId === id &&
              item.submitState === 'pending',
          )
        : undefined;
      if (plan && segment) {
        segment.submitState = outcome;
        if (plan.segments[plan.currentIndex] === segment) {
          plan.currentIndex += 1;
          state.completedCount = plan.currentIndex;
        }
      }
      const task = state.tasks.find((item) => String(item.id) === id);
      if (task) {
        if (outcome === 'done') {
          task.status = 'done';
          if (score !== undefined) {
            task.session_score = score;
            task.score_abnormal = Boolean(abnormal);
          } else if (abnormal) {
            task.score_abnormal = true;
          }
          state.failedIds = state.failedIds.filter((item) => item !== id);
        } else if (outcome === 'failed') {
          if (!state.failedIds.includes(id)) state.failedIds.push(id);
        } else if (outcome === 'skipped' && !task.skip_reason) {
          task.skip_reason = 'study_submit_skipped';
        }
      }
      if (state.activeTaskId === id || state.activeTaskId === STUDY_CURRENT_TASK_ID) {
        state.activeTaskId = '';
        state.activeTaskRetries = 0;
        state.activeTaskRetryHint = '';
      }
      return state;
    });
  }

  /**
   * 跳过当前分段，并把未用完的时长按比例重新分摊给后续分段。
   *
   * `dropTaskId` 用于「这个任务根本打不开」：把后续同 id 的轮播段一并移除，
   * 它们的目标时长也并入重新分摊池；移除的段总是 `elapsedMs === 0`，因此
   * 全部段的目标时长之和仍然严格等于 `totalMs`。
   */
  skipCurrentStudySegment(dropTaskId?: string): {
    hasNext: boolean;
    remainingSegments: number;
    redistributedMs: number;
  } {
    return this._mutate((state) => {
      const plan = state.study;
      if (!plan) return { hasNext: false, remainingSegments: 0, redistributedMs: 0 };
      let unspent = 0;
      const current = plan.segments[plan.currentIndex];
      if (current) {
        current.skipped = true;
        if (current.submitState === 'pending') current.submitState = 'skipped';
        unspent += Math.max(0, current.targetMs - current.elapsedMs);
        current.targetMs = current.elapsedMs;
        plan.currentIndex += 1;
      }
      const drop = String(dropTaskId ?? '');
      if (drop) {
        plan.segments = plan.segments.filter((segment, index) => {
          if (index < plan.currentIndex || segment.taskId !== drop) return true;
          unspent += Math.max(0, segment.targetMs - segment.elapsedMs);
          return false;
        });
      }
      const remaining = plan.segments.slice(plan.currentIndex);
      if (remaining.length > 0 && unspent > 0) {
        const weightTotal =
          remaining.reduce((sum, segment) => sum + Math.max(0, segment.targetMs), 0) ||
          remaining.length;
        let assigned = 0;
        for (let index = 0; index < remaining.length - 1; index += 1) {
          const weight = Math.max(0, remaining[index].targetMs) || 1;
          const add = Math.round((unspent * weight) / weightTotal);
          remaining[index].targetMs = Math.max(0, remaining[index].targetMs + add);
          assigned += add;
        }
        const lastRemaining = remaining[remaining.length - 1];
        lastRemaining.targetMs = Math.max(
          0,
          lastRemaining.targetMs + (unspent - assigned),
        );
      }
      state.activeTaskId = '';
      state.completedCount = plan.currentIndex;
      state.totalCount = plan.segments.length;
      return {
        hasNext: remaining.length > 0,
        remainingSegments: remaining.length,
        redistributedMs: unspent,
      };
    });
  }

  /** 从「已停止但还有剩余时长」的计划继续。 */
  resumeStudyPlan(directoryUrl?: string): boolean {
    return this._mutate((state) => {
      const plan = state.study;
      if (!plan) return false;
      // 「学习时长 + 提交」：最后一段挂满但尚未提交完成时也允许续跑，原地续提交
      if (
        (plan.elapsedMs >= plan.totalMs || plan.currentIndex >= plan.segments.length) &&
        !studyHasPendingSubmit(plan)
      ) {
        return false;
      }
      state.running = true;
      state.mode = plan.kind === 'current' ? 'quick' : 'batch';
      plan.paused = false;
      state.activeTaskId = plan.kind === 'current' ? STUDY_CURRENT_TASK_ID : '';
      state.completedCount = plan.currentIndex;
      state.totalCount = plan.segments.length;
      state.failedIds = [];
      if (directoryUrl) state.directoryUrl = String(directoryUrl);
      return true;
    });
  }

  /** 清空学习时长计划（运行中不清理，避免把正在计时的进度抹掉）。 */
  clearStudyPlan(): void {
    this._mutate((state) => {
      if (!state.running) state.study = null;
      return state;
    });
  }

  /** 记录「跳转后需要重新扫描目录」，供新页面加载时消费。 */
  requestPendingScan(unitOnly: boolean): PersistedSessionState {
    return this._mutate((state) => {
      state.pendingScanUnitOnly = Boolean(unitOnly);
      return state;
    });
  }

  /** 记录课程目录地址（返回目录续跑 / 重做跳转用）。 */
  setDirectoryUrl(url: string): PersistedSessionState {
    return this._mutate((state) => {
      state.directoryUrl = String(url ?? '');
      return state;
    });
  }

  stop(): PersistedSessionState {
    return this._mutate((state) => {
      state.running = false;
      state.mode = null;
      state.activeTaskId = '';
      state.activeTaskRetries = 0;
      state.activeTaskRetryHint = '';
      state.pendingScanUnitOnly = null;
      state.ownerTabId = '';
      state.ownerHeartbeat = 0;
      return state;
    });
  }

  /**
   * P0-4：把接力棒交给「即将跳转到的目录页」。
   *
   * 只清空执行权（`ownerTabId`），保留 `running` / `mode` / 勾选与进度，写回
   * `updatedAt` 供新页面判断会话新鲜度。播放器页在导航回目录前调用它，避免
   * 目录页 A 与跳回的 B 同时抢锁、各开一遍同一个任务。
   */
  handoff(tabId: string): PersistedSessionState {
    const id = String(tabId ?? '').trim();
    return this._mutate((state) => {
      // 已经由另一个标签页持锁时不动别人的锁，只写回自己的最新进度
      if (id && state.ownerTabId && state.ownerTabId !== id) return state;
      state.ownerTabId = '';
      state.ownerHeartbeat = 0;
      return state;
    });
  }

  /**
   * 抢占批量执行权：无主 / 自己是主 / 原主心跳过期时成功。
   * 这是跨标签页的最好努力锁（GM 存储没有原子 CAS，但足以避免日常双开）。
   */
  claimOwnership(tabId: string, ttlMs = 15000): boolean {
    const id = String(tabId ?? '').trim();
    if (!id) return false;
    const ttl = Math.max(1000, Math.trunc(ttlMs));
    return this._mutate((state) => {
      const now = this.nowFn();
      const owner = state.ownerTabId;
      const heartbeat = state.ownerHeartbeat;
      const stale = !owner || !heartbeat || now - heartbeat > ttl;
      if (owner && owner !== id && !stale) return false;
      state.ownerTabId = id;
      state.ownerHeartbeat = now;
      return true;
    });
  }

  /**
   * 刷新心跳；只有当前 owner 才能刷新（非 owner 不写盘，避免无意义地刷新 `updatedAt`）。
   */
  touchOwnership(tabId: string): boolean {
    const id = String(tabId ?? '').trim();
    if (!id) return false;
    this.load();
    if (this._state.ownerTabId !== id) return false;
    this._state.ownerHeartbeat = this.nowFn();
    this.save();
    return true;
  }

  /** 主动释放执行权（只释放自己的锁）。 */
  releaseOwnership(tabId: string): void {
    const id = String(tabId ?? '').trim();
    if (!id) return;
    this.load();
    if (this._state.ownerTabId !== id) return;
    this._state.ownerTabId = '';
    this._state.ownerHeartbeat = 0;
    this.save();
  }

  isOwnedBy(tabId: string, ttlMs = 15000): boolean {
    const id = String(tabId ?? '').trim();
    if (!id || this._state.ownerTabId !== id) return false;
    const heartbeat = this._state.ownerHeartbeat;
    return Boolean(heartbeat) && this.nowFn() - heartbeat <= Math.max(1000, ttlMs);
  }

  setActiveTask(
    taskId: string,
    retries = 0,
    retryHint = '',
  ): PersistedSessionState {
    return this._mutate((state) => {
      state.activeTaskId = String(taskId ?? '');
      state.activeTaskRetries = Math.max(0, Math.trunc(retries));
      state.activeTaskRetryHint = String(retryHint ?? '');
      return state;
    });
  }

  /**
   * 完成：取消勾选、status='done'、completed++。
   *
   * P1-9：**幂等**。同一个任务被重复标记（另一个标签页 / 重复接力）时，只要它
   * 已经不在勾选列表且状态已是 done，就不再递增 `completedCount`，杜绝 `12/10`。
   */
  markTaskDone(
    taskId: string,
    score?: number | null,
    abnormal?: boolean,
  ): PersistedSessionState {
    const id = String(taskId ?? '');
    return this._mutate((state) => {
      const task = state.tasks.find((item) => String(item.id) === id);
      if (!task) return state;
      const stillSelected = state.selectedIds.includes(id);
      if (!stillSelected && task.status === 'done') return state;
      state.selectedIds = state.selectedIds.filter((selected) => selected !== id);
      task.status = 'done';
      task.skip_reason = '';
      delete task._platform_status;
      delete task.upload_cached;
      delete task.upload_notes;
      delete task.upload_first_seen_text;
      delete task.upload_last_seen_text;
      if (score !== undefined) {
        task.session_score = score;
        task.score_abnormal = Boolean(abnormal);
      } else if (abnormal) {
        task.score_abnormal = true;
      }
      state.completedCount += 1;
      state.failedIds = state.failedIds.filter((item) => item !== id);
      if (state.activeTaskId === id) {
        state.activeTaskId = '';
        state.activeTaskRetries = 0;
        state.activeTaskRetryHint = '';
      }
      return state;
    });
  }

  /** 跳过：取消勾选、completed++，**不修改 status**（重复标记同样幂等）。 */
  markTaskSkipped(taskId: string, reason = ''): PersistedSessionState {
    const id = String(taskId ?? '');
    return this._mutate((state) => {
      const task = state.tasks.find((item) => String(item.id) === id);
      if (!task) return state;
      const stillSelected = state.selectedIds.includes(id);
      if (!stillSelected && (task.status === 'done' || Boolean(task.skip_reason))) {
        return state;
      }
      state.selectedIds = state.selectedIds.filter((selected) => selected !== id);
      if (task.status === 'needs_upload') {
        const restored = task._platform_status;
        task.status =
          restored === 'done' || restored === 'doing' || restored === 'todo' || restored === 'unknown'
            ? restored
            : 'unknown';
        delete task._platform_status;
      }
      delete task.upload_cached;
      delete task.upload_notes;
      delete task.upload_first_seen_text;
      delete task.upload_last_seen_text;
      task.skip_reason = String(reason ?? '');
      state.completedCount += 1;
      state.failedIds = state.failedIds.filter((item) => item !== id);
      if (state.activeTaskId === id) {
        state.activeTaskId = '';
        state.activeTaskRetries = 0;
        state.activeTaskRetryHint = '';
      }
      return state;
    });
  }

  /**
   * 待上传：助手无法完成、需用户手动上传录音/文件。
   *
   * 与「跳过」一样取消勾选、completed++，但不进入未确认（不记 failedIds），
   * 并写入独立的 `needs_upload` 状态与原因摘要。
   */
  markTaskNeedsUpload(
    taskId: string,
    notes: readonly string[] = [],
    entry?: {
      first_seen_text?: string;
      last_seen_text?: string;
    } | null,
  ): PersistedSessionState {
    const id = String(taskId ?? '');
    return this._mutate((state) => {
      const task = state.tasks.find((item) => String(item.id) === id);
      if (!task) return state;
      const stillSelected = state.selectedIds.includes(id);
      if (!stillSelected && task.status === 'needs_upload') return state;
      state.selectedIds = state.selectedIds.filter((selected) => selected !== id);
      task.status = 'needs_upload';
      task.status_text = '待上传';
      task.skip_reason = 'upload';
      task.upload_cached = false;
      const summary = notes.map((note) => String(note ?? '').trim()).filter(Boolean);
      if (summary.length) task.upload_notes = summary;
      else delete task.upload_notes;
      if (entry?.first_seen_text) task.upload_first_seen_text = entry.first_seen_text;
      if (entry?.last_seen_text) task.upload_last_seen_text = entry.last_seen_text;
      delete task._platform_status;
      state.completedCount += 1;
      state.failedIds = state.failedIds.filter((item) => item !== id);
      if (state.activeTaskId === id) {
        state.activeTaskId = '';
        state.activeTaskRetries = 0;
        state.activeTaskRetryHint = '';
      }
      return state;
    });
  }

  /** 清除待上传标记：把任务行恢复到合并缓存前的平台状态。 */
  restorePendingUploadMarks(): PersistedSessionState {
    return this._mutate((state) => {
      for (const task of state.tasks) {
        const marked =
          task.status === 'needs_upload' ||
          task.upload_cached === true ||
          task.skip_reason === 'upload';
        if (!marked) continue;
        const restored = task._platform_status;
        if (restored === 'done' || restored === 'doing' || restored === 'todo' || restored === 'unknown') {
          task.status = restored;
        } else if (task.status === 'needs_upload') {
          task.status = 'unknown';
        }
        if (task.status_text === '待上传（缓存）' || task.status_text === '待上传') {
          task.status_text = task.status === 'unknown' ? '待确认' : '';
        }
        if (task.skip_reason === 'upload') task.skip_reason = '';
        delete task._platform_status;
        delete task.upload_cached;
        delete task.upload_notes;
        delete task.upload_first_seen_text;
        delete task.upload_last_seen_text;
      }
      return state;
    });
  }

  /** 失败：**保留勾选**（断点续跑），不增加 completed；记入 failedIds 防止自动重开死循环。 */
  markTaskFailed(taskId: string): PersistedSessionState {
    const id = String(taskId ?? '');
    return this._mutate((state) => {
      if (!state.tasks.some((item) => String(item.id) === id)) return state;
      if (!state.failedIds.includes(id)) state.failedIds.push(id);
      // 勾选保持不变；仅刷新会话时间戳，供新页面判断会话是否仍然新鲜。
      return state;
    });
  }

  /** 手动重跑前清空失败记录（`startBatch` 会自动调用）。 */
  clearFailedIds(): PersistedSessionState {
    return this._mutate((state) => {
      state.failedIds = [];
      return state;
    });
  }

  /** 消费「跳转后重新扫描」标记。 */
  clearPendingScan(): PersistedSessionState {
    return this._mutate((state) => {
      state.pendingScanUnitOnly = null;
      return state;
    });
  }

  getNextSelectedTask(): CatalogTask | null {
    const selected = new Set(this._state.selectedIds);
    return this._state.tasks.find((task) => selected.has(String(task.id))) ?? null;
  }

  get failedIds(): string[] {
    return this._state.failedIds;
  }

  isSessionFresh(maxAgeMs = DEFAULT_SESSION_MAX_AGE_MS): boolean {
    if (!this._state.updatedAt) return false;
    const age = this.nowFn() - this._state.updatedAt;
    return age >= 0 && age <= Math.max(0, maxAgeMs);
  }
}
