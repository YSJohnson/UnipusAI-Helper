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

function defaultState(): PersistedSessionState {
  return {
    tasks: [],
    selectedIds: [],
    excludeUngraded: false,
    running: false,
    mode: null,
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

  /**
   * 替换任务列表并执行默认勾选（§6.4）：
   * 未完成 + 必修 + `selectableTask`。
   */
  setTasks(tasks: readonly CatalogTask[]): PersistedSessionState {
    return this._mutate((state) => {
      state.failedIds = [];
      state.completedCount = 0;
      state.totalCount = 0;
      state.tasks = tasks.map((task, index) => {
        if (!task.id) task.id = `task-${index}`;
        return task;
      });
      state.selectedIds = state.tasks
        .filter(
          (task) =>
            Boolean(task.is_compulsory) &&
            task.status !== 'done' &&
            selectableTask(task, state.excludeUngraded),
        )
        .map((task) => String(task.id));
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

  startBatch(directoryUrl: string): PersistedSessionState {
    return this._mutate((state) => {
      state.running = true;
      state.mode = 'batch';
      state.directoryUrl = String(directoryUrl ?? '');
      state.activeTaskId = '';
      state.activeTaskRetries = 0;
      state.activeTaskRetryHint = '';
      state.completedCount = 0;
      state.totalCount = state.selectedIds.length;
      state.pendingScanUnitOnly = null;
      state.failedIds = [];
      return state;
    });
  }

  startQuick(): PersistedSessionState {
    return this._mutate((state) => {
      state.running = true;
      state.mode = 'quick';
      state.activeTaskId = '';
      state.activeTaskRetries = 0;
      state.activeTaskRetryHint = '';
      state.completedCount = 0;
      state.totalCount = 0;
      state.pendingScanUnitOnly = null;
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

  private _syncDoneStatusText(task: CatalogTask): void {
    const current = String(task.status_text ?? '').trim();
    if (!current || /^(?:未完成|未开始|进行中|待完成|未作答|未知)$/.test(current)) {
      task.status_text = '已完成';
    }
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
    const hasNumericScore =
      typeof score === 'number' && Number.isFinite(score);
    return this._mutate((state) => {
      const task = state.tasks.find((item) => String(item.id) === id);
      if (!task) return state;
      const stillSelected = state.selectedIds.includes(id);
      if (!stillSelected && task.status === 'done') {
        this._syncDoneStatusText(task);
        // 幂等保护：不重复递增 completedCount，也不允许迟到的低分上报回滚已拿到的高分（P1-9）；
        // 但重做后若拿到更高成绩（如 40 → 100），仍同步回任务列表。
        if (hasNumericScore) {
          const prev =
            typeof task.session_score === 'number' && Number.isFinite(task.session_score)
              ? task.session_score
              : typeof task.score === 'number' && Number.isFinite(task.score)
                ? task.score
                : null;
          if (prev === null || score > prev) {
            task.session_score = score;
            task.score = score;
            task.score_abnormal = Boolean(abnormal);
          }
        }
        return state;
      }
      state.selectedIds = state.selectedIds.filter((selected) => selected !== id);
      task.status = 'done';
      this._syncDoneStatusText(task);
      if (hasNumericScore) {
        task.session_score = score;
        task.score = score;
        task.score_abnormal = Boolean(abnormal);
      } else if (score !== undefined) {
        if (task.session_score === undefined) task.session_score = score;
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

  /**
   * 同步更新指定任务的最新成绩与完成状态（专供「处理当前页」重做或单页作答后回写面板）。
   * 不递增批处理 `completedCount`，确保重做拿到新分数后任务列表立刻刷新。
   */
  updateTaskScore(
    taskId: string,
    score: number,
    abnormal = false,
  ): PersistedSessionState {
    const id = String(taskId ?? '');
    if (!Number.isFinite(score)) return this._state;
    return this._mutate((state) => {
      const task = state.tasks.find((item) => String(item.id) === id);
      if (!task) return state;
      task.status = 'done';
      this._syncDoneStatusText(task);
      task.session_score = score;
      task.score = score;
      task.score_abnormal = Boolean(abnormal);
      state.selectedIds = state.selectedIds.filter((selected) => selected !== id);
      state.failedIds = state.failedIds.filter((item) => item !== id);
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
