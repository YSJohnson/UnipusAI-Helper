/**
 * `unipus_helper/task_grading.py` 的 1:1 移植：
 * 学习记录树 → 计分标记 / 分数 / 进度索引 → 任务状态升格。
 *
 * 索引键使用 `JSON.stringify([unitId, parents, name])`，与 Python 的
 * `(unit_id, parent_path, name)` 元组一一对应；同名同路径重复出现时值为 `null`
 * （歧义即未知，绝不猜测）。
 */

import type {
  CatalogTask,
  GradingNode,
  GradingRecord,
  UnitGradingResult,
  UnitInfo,
  UnitStudyWindow,
} from '../types/models';
import { pythonRound, truncInt } from './py';

export function cleanText(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function pathParts(section: unknown): string[] {
  return String(section ?? '')
    .split('/')
    .map((part) => cleanText(part))
    .filter(Boolean);
}

export function gradingKey(
  unitId: string,
  parents: readonly string[],
  name: string,
): string {
  return JSON.stringify([unitId, parents, name]);
}

export function taskGradingKey(unitId: string, section: unknown, name: unknown): string {
  return gradingKey(unitId, pathParts(section), cleanText(name));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isLeafNode(node: unknown): boolean {
  if (!isPlainObject(node)) return false;
  if (node.role === 'unit' || node.role === 'section' || node.role === 'node') return false;
  const children = node.children;
  return !(Array.isArray(children) && children.length > 0);
}

function nodeName(node: Record<string, unknown>): string {
  const caption = String(node.caption ?? '').trim();
  const name = String(node.name ?? '').trim();
  return `${caption} ${name}`.trim();
}

function isScoreNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

/** `_aggregate_leaf_children`：加权均分 > 计分子项均分 > 全部均分。 */
export function aggregateLeafChildren(children: readonly unknown[]): GradingRecord | null {
  if (!children.length || !children.every(isLeafNode)) return null;
  const records = children as Array<Record<string, unknown>>;
  const flags = records.map((child) => child.scoreTaskFlag);

  let scored: boolean | null;
  if (flags.some((flag) => flag === true)) scored = true;
  else if (flags.every((flag) => flag === false)) scored = false;
  else scored = null;

  let weightedSum = 0;
  let weightTotal = 0;
  const simpleScores: number[] = [];
  const scoredScores: number[] = [];
  for (const child of records) {
    if (!isScoreNumber(child.score)) continue;
    const value = child.score;
    simpleScores.push(value);
    if (child.scoreTaskFlag === true) {
      scoredScores.push(value);
      const weight = child.taskQuesTotalScore;
      if (typeof weight === 'number' && Number.isFinite(weight) && weight > 0) {
        weightedSum += value * weight;
        weightTotal += weight;
      }
    }
  }

  let score: number | null;
  if (weightTotal > 0) {
    score = pythonRound(weightedSum / weightTotal, 1);
  } else if (scoredScores.length) {
    score = pythonRound(
      scoredScores.reduce((sum, value) => sum + value, 0) / scoredScores.length,
      1,
    );
  } else if (simpleScores.length) {
    score = pythonRound(
      simpleScores.reduce((sum, value) => sum + value, 0) / simpleScores.length,
      1,
    );
  } else {
    score = null;
  }

  const progresses = records.map((child) => child.finishProgress);
  const numeric = progresses.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );
  let progress: number | null;
  if (numeric.length === records.length && numeric.every((value) => value >= 100)) {
    progress = 100;
  } else if (numeric.some((value) => value > 0)) {
    // 注意：分母是 children.length，不是 numeric.length
    const average = numeric.reduce((sum, value) => sum + value, 0) / records.length;
    progress = Math.max(1, Math.min(99, truncInt(pythonRound(average))));
  } else if (numeric.some((value) => value === 0)) {
    progress = 0;
  } else {
    progress = null;
  }

  return { scored, score, progress };
}

/** `build_record_index`。 */
export function buildRecordIndex(
  units: readonly UnitInfo[] | null | undefined,
): Map<string, GradingRecord | null> {
  const candidates = new Map<string, GradingRecord[]>();
  const containerCandidates = new Map<string, GradingRecord[]>();

  const visit = (node: unknown, unitId: string, parents: string[]): void => {
    if (!isPlainObject(node)) return;
    const name = nodeName(node);
    const children = node.children;
    if (Array.isArray(children) && children.length) {
      if (node.role === 'node' && name) {
        const record = aggregateLeafChildren(children);
        if (record) {
          const key = gradingKey(
            unitId,
            parents.map((part) => cleanText(part)),
            cleanText(name),
          );
          const list = containerCandidates.get(key) ?? [];
          list.push(record);
          containerCandidates.set(key, list);
        }
      }
      for (const child of children) {
        visit(child, unitId, name ? [...parents, name] : parents);
      }
      return;
    }
    if (node.role === 'unit' || node.role === 'section' || node.role === 'node') return;
    if (!name) return;
    const key = gradingKey(
      unitId,
      parents.map((part) => cleanText(part)),
      cleanText(name),
    );
    const rawProgress = node.finishProgress;
    const record: GradingRecord = {
      scored: typeof node.scoreTaskFlag === 'boolean' ? (node.scoreTaskFlag as boolean) : null,
      score: isScoreNumber(node.score) ? pythonRound(node.score, 1) : null,
      progress:
        typeof rawProgress === 'number' && Number.isFinite(rawProgress)
          ? truncInt(rawProgress)
          : null,
    };
    const list = candidates.get(key) ?? [];
    list.push(record);
    candidates.set(key, list);
  };

  for (const unit of units ?? []) {
    const unitId = unit?.unit_id;
    if (!unitId) continue;
    for (const root of unit.tree ?? []) {
      if (isPlainObject(root) && root.nodeId === unitId && root.role === 'unit') {
        for (const child of Array.isArray(root.children) ? root.children : []) {
          visit(child, unitId, []);
        }
        break;
      }
    }
  }

  const merged = new Map<string, GradingRecord | null>();
  for (const [key, records] of candidates) {
    merged.set(key, records.length === 1 ? records[0] : null);
  }
  for (const [key, records] of containerCandidates) {
    if (!merged.has(key)) merged.set(key, records.length === 1 ? records[0] : null);
  }
  return merged;
}

/** `build_grading_index`：只保留能明确判定的 scored。 */
export function buildGradingIndex(
  units: readonly UnitInfo[] | null | undefined,
): Map<string, boolean | null> {
  const index = new Map<string, boolean | null>();
  for (const [key, record] of buildRecordIndex(units)) {
    if (record !== null) index.set(key, record.scored);
  }
  return index;
}

/** `build_unit_names`：只认 `role === 'unit'` 的根节点名称。 */
export function buildUnitNames(
  units: readonly UnitInfo[] | null | undefined,
): Map<string, string> {
  const names = new Map<string, string>();
  for (const unit of units ?? []) {
    const unitId = unit?.unit_id;
    if (!unitId) continue;
    for (const root of unit.tree ?? []) {
      if (isPlainObject(root) && root.nodeId === unitId && root.role === 'unit') {
        const label = String(root.name || root.caption || '').trim();
        if (label) names.set(unitId, label.replace(/\s+/g, ' '));
        break;
      }
    }
  }
  return names;
}

function taskKeys(tasks: readonly CatalogTask[]): string[] {
  return tasks.map((task) => taskGradingKey(String(task._unit_id ?? ''), task.section ?? '', task.l1_title ?? ''));
}

const PLACEHOLDER_STATUS_RE = /^(?:已锁定|加载中\.{0,3}|loading\.{0,3}|locked)$/i;

/** `assign_task_records`：写计分/分数/进度，并把占位状态升格。 */
export function assignTaskRecords(
  tasks: CatalogTask[],
  index: ReadonlyMap<string, GradingRecord | null>,
): void {
  const keys = taskKeys(tasks);
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);

  tasks.forEach((task, position) => {
    const key = keys[position];
    const record = task._unit_id && counts.get(key) === 1 ? (index.get(key) ?? null) : null;
    task.is_scored = record ? record.scored : null;
    task.score = record ? record.score : null;
    task.progress = record ? record.progress : null;
    if (
      task.status === 'unknown' &&
      typeof task.progress === 'number' &&
      Number.isInteger(task.progress)
    ) {
      const statusText = String(task.status_text ?? '').trim();
      const isPlaceholder = !statusText || PLACEHOLDER_STATUS_RE.test(statusText);
      if (task.progress >= 100) {
        task.status = 'done';
        if (isPlaceholder) task.status_text = '已完成';
      } else if (task.progress > 0) {
        task.status = 'doing';
        if (isPlaceholder) task.status_text = '进行中';
      }
    }
  });
}

/** `assign_task_scoring`：只写 `is_scored`。 */
export function assignTaskScoring(
  tasks: CatalogTask[],
  index: ReadonlyMap<string, boolean | null>,
): void {
  const keys = taskKeys(tasks);
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  tasks.forEach((task, position) => {
    const key = keys[position];
    task.is_scored = task._unit_id && counts.get(key) === 1 ? (index.get(key) ?? null) : null;
  });
}

/** `score_text`：`%g` 语义（80.0 → "80"，85.5 → "85.5"）。 */
export function scoreText(score: unknown): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '';
  if (Number.isInteger(score)) return String(score);
  return String(Number(score.toPrecision(6)));
}

export function gradingText(scored: boolean | null | undefined): string {
  if (scored === true) return '计分';
  if (scored === false) return '不计分';
  return '计分未知';
}

/** `is_scored === null` / `is_out_of_study_date === null` 仍然可选（未知不排除）。 */
export function selectableTask(
  task: Pick<CatalogTask, 'is_scored' | 'is_out_of_study_date'>,
  excludeUngraded = false,
  excludeOutOfDate = false,
): boolean {
  if (excludeUngraded && task.is_scored === false) return false;
  if (excludeOutOfDate && task.is_out_of_study_date === true) return false;
  return true;
}

function asTimestampMs(value: unknown): number | null {
  let numeric: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    numeric = value;
  } else if (typeof value === 'string' && /^\d{10,16}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) numeric = parsed;
  }
  if (numeric === null) return null;
  // 兼容 10 位秒级时间戳，统一归一化为毫秒时间戳
  return numeric >= 1e9 && numeric < 1e12 ? numeric * 1000 : numeric;
}

/** 判定当前时间是否超出 `[startTime, endTime]` 学习日期窗口（两侧均为 `null` 表示无限制）。 */
export function isOutOfStudyWindow(
  startTime: number | null | undefined,
  endTime: number | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (typeof endTime === 'number' && Number.isFinite(endTime) && endTime > 0 && nowMs > endTime) {
    return true;
  }
  if (
    typeof startTime === 'number' &&
    Number.isFinite(startTime) &&
    startTime > 0 &&
    nowMs < startTime
  ) {
    return true;
  }
  return false;
}

/** 超出学习日期任务的短标签（`已截止` / `未开放` / 空串）。 */
export function studyDateLabel(
  task: Pick<CatalogTask, 'study_start_time' | 'study_end_time' | 'is_out_of_study_date'>,
  nowMs = Date.now(),
): string {
  if (task.is_out_of_study_date !== true) return '';
  if (
    typeof task.study_start_time === 'number' &&
    Number.isFinite(task.study_start_time) &&
    task.study_start_time > 0 &&
    nowMs < task.study_start_time
  ) {
    return '未开放';
  }
  return '已截止';
}

function formatDateYmd(ms: number): string {
  const date = new Date(ms);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}/${m}/${d}`;
}

/** 格式化学习日期窗口用于提示文案。 */
export function formatStudyWindowRange(
  startTime: number | null | undefined,
  endTime: number | null | undefined,
): string {
  const hasStart = typeof startTime === 'number' && Number.isFinite(startTime) && startTime > 0;
  const hasEnd = typeof endTime === 'number' && Number.isFinite(endTime) && endTime > 0;
  if (hasStart && hasEnd) return `${formatDateYmd(startTime)} - ${formatDateYmd(endTime)}`;
  if (hasEnd) return `截止 ${formatDateYmd(endTime)}`;
  if (hasStart) return `${formatDateYmd(startTime)} 起`;
  return '无限制';
}

/** 将各单元学习日期窗口写入任务列表（未命中或接口失败时标为 `null`，不误排除）。 */
export function assignTaskStudyDates(
  tasks: CatalogTask[],
  windows: ReadonlyMap<string, UnitStudyWindow> | null | undefined,
  nowMs = Date.now(),
): void {
  const map = windows && windows.size > 0 ? windows : null;
  for (const task of tasks) {
    const unitId = String(task._unit_id ?? '').trim();
    const win = unitId && map ? map.get(unitId) : undefined;
    if (!win) {
      task.study_start_time = null;
      task.study_end_time = null;
      task.is_out_of_study_date = null;
      continue;
    }
    task.study_start_time = win.study_start_time;
    task.study_end_time = win.study_end_time;
    task.is_out_of_study_date = isOutOfStudyWindow(
      win.study_start_time,
      win.study_end_time,
      nowMs,
    );
  }
}

export interface StudyWindowFetchResult {
  windows: Map<string, UnitStudyWindow>;
  ok: boolean;
}

/**
 * 读取课程学习策略中的各单元学习日期（`studyStartTime` / `studyEndTime`）。
 *
 * 1. `GET /api/cmgt/course/getCourseResourceInfoById/${resourceId}` 获取 `strategyId`；
 * 2. `POST /api/tla/courseStudyStrategy/detail` 获取 `courseUnitStrategyList`。
 * 单元起止均为 `null` 时回退到课程级 `courseStudyStrategy` 起止时间。
 */
export async function fetchUnitStudyWindows(
  resourceId: string,
  options: GradingFetchOptions = {},
): Promise<StudyWindowFetchResult> {
  const empty: StudyWindowFetchResult = { windows: new Map(), ok: false };
  const origin =
    options.origin ??
    (typeof location !== 'undefined' && location ? location.origin : '');
  if (!ALLOWED_GRADING_ORIGINS.has(origin) || !/^\d+$/.test(String(resourceId ?? ''))) {
    return empty;
  }

  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return empty;

  const legacy = readStorageJson(storage, '__token');
  const portal = readStorageJson(storage, 'PORTAL_STATE_PERSISTENT');
  const tokenInfo = isPlainObject(portal.tokenInfo) ? portal.tokenInfo : {};
  const jwt = legacy.jwt || portal.Authorization || tokenInfo.jwt;
  const authHeader: Record<string, string> = typeof jwt === 'string' && jwt ? { Authorization: jwt } : {};

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 12000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const requestJson = async (
    path: string,
    init?: { method?: string; body?: string },
  ): Promise<Record<string, unknown>> => {
    const response = await fetchImpl(path, {
      method: init?.method ?? 'GET',
      headers: init?.body
        ? { ...authHeader, 'Content-Type': 'application/json' }
        : authHeader,
      body: init?.body,
      credentials: 'same-origin',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as unknown;
    if (!isPlainObject(body) || body.code !== 1 || body.success === false || !body.value) {
      throw new Error('strategy unavailable');
    }
    return isPlainObject(body.value) ? body.value : {};
  };

  try {
    const info = await requestJson(
      `/api/cmgt/course/getCourseResourceInfoById/${encodeURIComponent(String(resourceId))}`,
    );
    const courseResource = isPlainObject(info.courseResource) ? info.courseResource : {};
    const strategyId = courseResource.strategyId;
    if (strategyId === null || strategyId === undefined || strategyId === '') {
      return empty;
    }
    const detail = await requestJson('/api/tla/courseStudyStrategy/detail', {
      method: 'POST',
      body: JSON.stringify({ id: strategyId, courseResourceId: String(resourceId) }),
    });
    const strategy = isPlainObject(detail.courseStudyStrategy)
      ? detail.courseStudyStrategy
      : {};
    const courseStart = asTimestampMs(strategy.studyStartTime);
    const courseEnd = asTimestampMs(strategy.studyEndTime);
    const list = Array.isArray(detail.courseUnitStrategyList)
      ? detail.courseUnitStrategyList
      : [];
    const windows = new Map<string, UnitStudyWindow>();
    for (const raw of list) {
      if (!isPlainObject(raw)) continue;
      const unitId = String(raw.unitId ?? '').trim();
      if (!unitId) continue;
      const unitStart = asTimestampMs(raw.studyStartTime);
      const unitEnd = asTimestampMs(raw.studyEndTime);
      const hasUnitRange = unitStart !== null || unitEnd !== null;
      windows.set(unitId, {
        unit_id: unitId,
        study_start_time: hasUnitRange ? unitStart : courseStart,
        study_end_time: hasUnitRange ? unitEnd : courseEnd,
      });
    }
    return { windows, ok: true };
  } catch (error) {
    options.log?.(
      `单元学习日期读取失败：${error instanceof Error ? error.message : String(error)}`,
    );
    return empty;
  } finally {
    clearTimeout(timer);
  }
}

export function taskScoring(
  index: ReadonlyMap<string, boolean | null> | ReadonlyMap<string, GradingRecord | null>,
  unitId: string,
  section: unknown,
  name: unknown,
): boolean | null | GradingRecord | undefined {
  return index.get(taskGradingKey(unitId, section, name));
}

export interface GradingFetchOptions {
  fetchImpl?: typeof fetch;
  origin?: string;
  storage?: Storage | null;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export interface GradingFetchResult {
  units: UnitGradingResult[];
  failed: number;
}

/** 允许读取学习记录计分标记的同源 U 校园域名（uai 与 ucloud 同域族）。 */
export const ALLOWED_GRADING_ORIGINS = new Set([
  'https://ucloud.unipus.cn',
  'https://uai.unipus.cn',
]);

function readStorageJson(storage: Storage | null, key: string): Record<string, unknown> {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(key) || '{}') as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 页面上下文版 `READ_GRADING_JS`：读取学习记录树。
 *
 * 与 Selenium 版本的唯一差异是返回值（Promise 而不是 `arguments[last]`）。
 * 所有依赖（fetch / origin / localStorage）均可注入，方便离线单测。
 */
export async function fetchUnitGradingRecords(
  resourceId: string,
  unitIds: readonly string[],
  options: GradingFetchOptions = {},
): Promise<GradingFetchResult> {
  const units = unitIds.map((unit) => String(unit ?? '').trim()).filter(Boolean);
  const origin =
    options.origin ??
    (typeof location !== 'undefined' && location ? location.origin : '');
  if (!ALLOWED_GRADING_ORIGINS.has(origin) || !/^\d+$/.test(String(resourceId ?? ''))) {
    return { units: [], failed: units.length };
  }

  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return { units: [], failed: units.length };

  const legacy = readStorageJson(storage, '__token');
  const portal = readStorageJson(storage, 'PORTAL_STATE_PERSISTENT');
  const tokenInfo = isPlainObject(portal.tokenInfo) ? portal.tokenInfo : {};
  const jwt = legacy.jwt || portal.Authorization || tokenInfo.jwt;
  const headers: Record<string, string> = typeof jwt === 'string' && jwt ? { Authorization: jwt } : {};

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 12000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const get = async (path: string): Promise<Record<string, unknown>> => {
    const response = await fetchImpl(path, {
      headers,
      credentials: 'same-origin',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('records unavailable');
    const body = (await response.json()) as unknown;
    if (!isPlainObject(body) || body.code !== 1 || body.success === false || !body.value) {
      throw new Error('records unavailable');
    }
    return isPlainObject(body.value) ? body.value : {};
  };

  try {
    const account = await get('/api/account/user/info');
    const user = isPlainObject(account.userInfo) ? account.userInfo : {};
    const appUserId = user.appUserId;
    const ssoId = user.ssoId;
    if (!appUserId || !ssoId) throw new Error('no user');

    const results = await Promise.all(
      units.map(async (unitId): Promise<UnitGradingResult | null> => {
        try {
          const query = new URLSearchParams({
            id: String(resourceId),
            nodeId: unitId,
            appUserId: String(appUserId),
            ssoId: String(ssoId),
          });
          const value = await get(
            `/api/tla/learningDetail/studyRecord/unitTaskSituation?${query.toString()}`,
          );
          if (!Array.isArray(value.list)) throw new Error('no tree');
          return { unit_id: unitId, tree: value.list as GradingNode[] };
        } catch {
          return null;
        }
      }),
    );
    return {
      units: results.filter((item): item is UnitGradingResult => item !== null),
      failed: results.filter((item) => item === null).length,
    };
  } catch (error) {
    options.log?.(
      `学习记录读取失败：${error instanceof Error ? error.message : String(error)}`,
    );
    return { units: [], failed: units.length };
  } finally {
    clearTimeout(timer);
  }
}

/** 仅供测试/调试：把索引还原成可读数组。 */
export function snapshotRecordIndex(
  index: ReadonlyMap<string, GradingRecord | null>,
): Array<{ key: string; record: GradingRecord | null }> {
  return [...index].map(([key, record]) => ({ key, record }));
}

export interface UnlinkedStudyRecordGroup {
  unit_id: string;
  unit_name: string;
  module: string;
  count: number;
  items: string[];
}

/** 找出学习记录里未完成且计分/必修、但网页目录无对应入口的任务，按单元与顶层模块聚合。 */
export function findUnlinkedStudyRecords(
  units: readonly UnitInfo[] | null | undefined,
  tasks: readonly CatalogTask[] | null | undefined,
  unitNames?: ReadonlyMap<string, string> | null,
): UnlinkedStudyRecordGroup[] {
  if (!units?.length || !tasks?.length) return [];
  const scannedUnits = new Set(
    tasks.map((task) => String(task._unit_id ?? '')).filter(Boolean),
  );
  if (!scannedUnits.size) return [];

  const linkedKeys = new Set(
    tasks
      .filter((task) => Boolean(task._unit_id))
      .map((task) =>
        taskGradingKey(String(task._unit_id ?? ''), task.section ?? '', task.l1_title ?? ''),
      ),
  );
  const unitLabels = new Map<string, string>();
  for (const task of tasks) {
    const uid = String(task._unit_id ?? '');
    const label = String(task.unit_label ?? '').trim();
    if (uid && label && !unitLabels.has(uid)) unitLabels.set(uid, label);
  }

  const grouped = new Map<string, { unitId: string; module: string; items: string[] }>();

  const visit = (
    node: unknown,
    unitId: string,
    parents: string[],
    topModule: string,
  ): void => {
    if (!isPlainObject(node)) return;
    const name = nodeName(node);
    const key = gradingKey(
      unitId,
      parents.map((part) => cleanText(part)),
      cleanText(name),
    );
    if (name && linkedKeys.has(key)) return;
    const moduleName = topModule || name;
    const children = node.children;
    if (Array.isArray(children) && children.length) {
      const nextParents = name ? [...parents, name] : parents;
      for (const child of children) visit(child, unitId, nextParents, moduleName);
      return;
    }
    if (!isLeafNode(node) || !name) return;
    const isImportant =
      node.scoreTaskFlag === true || node.required === true || node.isRequired === true;
    const progress = node.finishProgress;
    const isDone =
      typeof progress === 'number' && Number.isFinite(progress) && progress >= 100;
    if (!isImportant || isDone) return;

    const resolvedModule = moduleName || name;
    const groupKey = `${unitId}\u0000${resolvedModule}`;
    let bucket = grouped.get(groupKey);
    if (!bucket) {
      bucket = { unitId, module: resolvedModule, items: [] };
      grouped.set(groupKey, bucket);
    }
    bucket.items.push(name);
  };

  for (const unit of units) {
    const unitId = String(unit?.unit_id ?? '');
    if (!unitId || !scannedUnits.has(unitId)) continue;
    for (const root of unit.tree ?? []) {
      if (isPlainObject(root) && root.nodeId === unitId && root.role === 'unit') {
        for (const child of Array.isArray(root.children) ? root.children : []) {
          visit(child, unitId, [], '');
        }
        break;
      }
    }
  }

  return [...grouped.values()].map((bucket) => ({
    unit_id: bucket.unitId,
    unit_name: unitLabels.get(bucket.unitId) || unitNames?.get(bucket.unitId) || bucket.unitId,
    module: bucket.module,
    count: bucket.items.length,
    items: bucket.items,
  }));
}

export function formatUnlinkedStudyRecordWarnings(
  groups: readonly UnlinkedStudyRecordGroup[] | null | undefined,
  sampleLimit = 2,
): string[] {
  const warnings: string[] = [];
  for (const group of groups ?? []) {
    const items = group.items ?? [];
    let sample = items.slice(0, sampleLimit).join('、');
    if (items.length > sampleLimit) sample += ' 等';
    const samplePart = sample ? `（${sample}）` : '';
    warnings.push(
      `[警告] ${group.unit_name} 学习记录中有 ${group.count} 项「${group.module}」` +
        `必修/计分任务未完成${samplePart}，「教程目录」中无对应入口，` +
        '请前往对应模块（如手机端 App）单独完成',
    );
  }
  return warnings;
}
