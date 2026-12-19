/**
 * 待上传任务清单的 GM 存储持久化。
 *
 * 扫描只会在当前会话里得到 `needs_upload`，刷新 / 重开后状态会丢失。这里把
 * 需要用户手动上传的任务按「课程资源 id | 单元 id | 分节 | 任务名 | 同名序号」
 * 持久化到 `GM_setValue`，下次扫描完成后再按平台状态合并回任务行；不会凭空
 * 展示未扫描单元。
 *
 * 只记录任务定位信息和原因摘要，不包含任何答案或题目内容。整份清单序列化为
 * 单个值一次写入，避免半截数据。
 */

import { gmGetValue, gmSetValue } from './gm';

export const PENDING_UPLOADS_STORAGE_KEY = 'unipus.pending_uploads.v1';
export const PENDING_UPLOADS_VERSION = 1;
export const PENDING_UPLOADS_TTL_SECONDS = 30 * 24 * 3600;
export const PENDING_UPLOADS_MAX_ENTRIES = 200;

const RESOURCE_RE = /\/app\/cmgt\/resource-detail\/(\d+)/;
const WHITESPACE_RE = /\s+/;

export interface PendingUploadEntry {
  resource: string;
  unit_id: string;
  section: string;
  title: string;
  occurrence: number;
  unit: string;
  display: string;
  notes: string[];
  reason: string;
  first_seen: number;
  first_seen_text: string;
  last_seen: number;
  last_seen_text: string;
}

interface PendingUploadPayload {
  version: number;
  entries: Record<string, PendingUploadEntry>;
}

export interface PendingUploadStoreOptions {
  storageKey?: string;
  ttlSeconds?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface PendingUploadTaskLike {
  l1_title?: unknown;
  l2_title?: unknown;
  title?: unknown;
  display?: unknown;
  section?: unknown;
  unit_label?: unknown;
  unit_name?: unknown;
  status?: unknown;
  _resource_id?: unknown;
  _unit_id?: unknown;
  _section_title?: unknown;
  _name_occurrence?: unknown;
  _directory_url?: unknown;
  _platform_status?: string;
  status_text?: string;
  skip_reason?: string;
  upload_cached?: boolean;
  upload_notes?: string[];
  upload_first_seen_text?: string;
  upload_last_seen_text?: string;
}

function clean(value: unknown): string {
  return String(value ?? '').replace(WHITESPACE_RE, ' ').trim();
}

function keyText(value: unknown): string {
  return clean(value).toLowerCase();
}

function timeText(stamp: unknown): string {
  const value = Number(stamp);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number) => String(part).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

export function resourceIdFromDirectoryUrl(url: unknown): string {
  const match = RESOURCE_RE.exec(String(url ?? ''));
  return match?.[1] ?? '';
}

export function taskResourceId(task: PendingUploadTaskLike): string {
  if (!task || typeof task !== 'object') return '';
  return (
    clean(task._resource_id) ||
    resourceIdFromDirectoryUrl(task._directory_url)
  );
}

export function taskSection(task: PendingUploadTaskLike): string {
  if (!task || typeof task !== 'object') return '';
  return clean(task._section_title || task.section || task.l2_title || '');
}

export function taskTitle(task: PendingUploadTaskLike): string {
  if (!task || typeof task !== 'object') return '';
  return clean(task.l1_title || task.title || task.display || '');
}

export function taskOccurrence(task: PendingUploadTaskLike): number {
  if (!task || typeof task !== 'object') return 0;
  const raw = Number(task._name_occurrence ?? 0);
  return Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
}

/** 任务定位键；缺少课程资源 id 时返回空串（不写入，避免不可合并的条目）。 */
export function pendingKey(task: PendingUploadTaskLike): string {
  const resource = taskResourceId(task);
  if (!resource) return '';
  return [
    resource,
    keyText(task._unit_id),
    keyText(taskSection(task)),
    keyText(taskTitle(task)),
    String(taskOccurrence(task)),
  ].join('|');
}

export function pendingNotesList(notes: unknown): string[] {
  if (typeof notes === 'string') {
    const text = notes.trim();
    return text ? [text] : [];
  }
  if (Array.isArray(notes)) {
    return notes.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function entryStamp(entry: unknown): number {
  if (!isRecord(entry)) return 0;
  for (const key of ['last_seen', 'first_seen', 'ts']) {
    const value = Number(entry[key] ?? 0);
    if (Number.isFinite(value) && value > 0) return Math.trunc(value);
  }
  return 0;
}

export class PendingUploadStore {
  readonly storageKey: string;
  readonly ttlSeconds: number;
  readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(options: PendingUploadStoreOptions = {}) {
    this.storageKey = options.storageKey ?? PENDING_UPLOADS_STORAGE_KEY;
    this.ttlSeconds = Math.max(0, Math.trunc(options.ttlSeconds ?? PENDING_UPLOADS_TTL_SECONDS));
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? PENDING_UPLOADS_MAX_ENTRIES));
    this.nowFn = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private _now(now?: number): number {
    const value = now === undefined ? this.nowFn() : now;
    return Math.trunc(Number(value) || 0);
  }

  private _readEntries(): Record<string, PendingUploadEntry> {
    let raw: unknown;
    try {
      raw = gmGetValue<unknown>(this.storageKey, null);
    } catch {
      return {};
    }
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return {};
      }
    }
    if (!isRecord(raw) || raw.version !== PENDING_UPLOADS_VERSION) return {};
    const entries = raw.entries;
    return isRecord(entries) ? (entries as Record<string, PendingUploadEntry>) : {};
  }

  /** 整份清单一次性写回单个 GM 键，等价于原子替换。 */
  private _writeEntries(entries: Record<string, PendingUploadEntry>): void {
    const payload: PendingUploadPayload = {
      version: PENDING_UPLOADS_VERSION,
      entries,
    };
    try {
      gmSetValue(this.storageKey, payload);
    } catch {
      // 存储不可用时静默降级，不影响主流程
    }
  }

  private _isExpired(entry: unknown, now: number): boolean {
    if (!isRecord(entry)) return true;
    const stamp = entryStamp(entry);
    if (!stamp) return true;
    return this.ttlSeconds > 0 && now - stamp > this.ttlSeconds;
  }

  private _prune(
    entries: Record<string, PendingUploadEntry>,
    now: number,
  ): Record<string, PendingUploadEntry> {
    const cleaned: Record<string, PendingUploadEntry> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (isRecord(value) && !this._isExpired(value, now)) {
        cleaned[key] = value as PendingUploadEntry;
      }
    }
    const keys = Object.keys(cleaned);
    if (keys.length > this.maxEntries) {
      keys.sort((a, b) => entryStamp(cleaned[a]) - entryStamp(cleaned[b]));
      const kept: Record<string, PendingUploadEntry> = {};
      for (const key of keys.slice(-this.maxEntries)) kept[key] = cleaned[key];
      return kept;
    }
    return cleaned;
  }

  entries(now?: number): Record<string, PendingUploadEntry> {
    const clock = this._now(now);
    const entries = this._readEntries();
    const cleaned = this._prune(entries, clock);
    if (JSON.stringify(cleaned) !== JSON.stringify(entries)) this._writeEntries(cleaned);
    return cleaned;
  }

  get(key: string, now?: number): PendingUploadEntry | null {
    if (!key) return null;
    const clock = this._now(now);
    const entries = this._readEntries();
    const entry = entries[key];
    if (!isRecord(entry)) return null;
    if (this._isExpired(entry, clock)) {
      delete entries[key];
      this._writeEntries(this._prune(entries, clock));
      return null;
    }
    return { ...entry };
  }

  mark(
    task: PendingUploadTaskLike,
    notes: unknown = null,
    now?: number,
  ): PendingUploadEntry | null {
    const key = pendingKey(task);
    if (!key) return null;
    const clock = this._now(now);
    const summary = pendingNotesList(notes);
    const entries = this._prune(this._readEntries(), clock);
    const previous = isRecord(entries[key]) ? entries[key] : null;
    const firstSeenRaw = Number(previous?.first_seen ?? 0);
    const firstSeen = Number.isFinite(firstSeenRaw) && firstSeenRaw > 0
      ? Math.trunc(firstSeenRaw)
      : clock;
    const entry: PendingUploadEntry = {
      resource: taskResourceId(task),
      unit_id: clean(task._unit_id),
      section: taskSection(task),
      title: taskTitle(task),
      occurrence: taskOccurrence(task),
      unit: clean(task.unit_label || task.unit_name || ''),
      display: clean(task.display || ''),
      notes: summary,
      reason: summary.join('；'),
      first_seen: firstSeen,
      first_seen_text: timeText(firstSeen),
      last_seen: clock,
      last_seen_text: timeText(clock),
    };
    entries[key] = entry;
    this._writeEntries(this._prune(entries, clock));
    return { ...entry };
  }

  remove(task: PendingUploadTaskLike): boolean {
    return this.removeKey(pendingKey(task));
  }

  removeKey(key: string, now?: number): boolean {
    if (!key) return false;
    const entries = this._readEntries();
    if (!(key in entries)) return false;
    delete entries[key];
    this._writeEntries(this._prune(entries, this._now(now)));
    return true;
  }

  clear(): boolean {
    this._writeEntries({});
    return true;
  }

  prune(now?: number): number {
    const clock = this._now(now);
    const entries = this._readEntries();
    const cleaned = this._prune(entries, clock);
    const removed = Math.max(0, Object.keys(entries).length - Object.keys(cleaned).length);
    if (JSON.stringify(cleaned) !== JSON.stringify(entries)) this._writeEntries(cleaned);
    return removed;
  }
}

let defaultStore: PendingUploadStore | null = null;

export function getDefaultPendingUploadStore(): PendingUploadStore {
  if (!defaultStore) defaultStore = new PendingUploadStore();
  return defaultStore;
}

export function resetDefaultPendingUploadStoreForTest(): void {
  defaultStore = null;
}

export function recordNeedsUpload(
  task: PendingUploadTaskLike,
  notes: unknown = null,
  store?: PendingUploadStore,
): PendingUploadEntry | null {
  try {
    return (store ?? getDefaultPendingUploadStore()).mark(task, notes);
  } catch {
    return null;
  }
}

export function forgetNeedsUpload(
  task: PendingUploadTaskLike,
  store?: PendingUploadStore,
): boolean {
  try {
    return (store ?? getDefaultPendingUploadStore()).remove(task);
  } catch {
    return false;
  }
}

/**
 * 把缓存命中的任务合并成待上传状态。
 *
 * 只处理本次扫描到的任务；平台行已完成的条目直接删除，其余未完成且缓存
 * 命中的任务标为 `needs_upload`，并保留平台原状态供清除时恢复。
 */
export function mergePendingUploads<T extends PendingUploadTaskLike>(
  tasks: readonly T[],
  store?: PendingUploadStore,
  now?: number,
): { hit: number; removed: number } {
  const target = store ?? getDefaultPendingUploadStore();
  let hit = 0;
  let removed = 0;
  for (const task of tasks ?? []) {
    if (!task || typeof task !== 'object') continue;
    const key = pendingKey(task);
    if (!key) continue;
    const platformStatus = String(task.status ?? '');
    if (platformStatus === 'done') {
      if (target.removeKey(key, now)) removed += 1;
      continue;
    }
    const entry = target.get(key, now);
    if (!entry) continue;
    if (String(entry.resource ?? '') !== taskResourceId(task)) continue;
    task._platform_status = platformStatus;
    task.status = 'needs_upload';
    task.status_text = '待上传（缓存）';
    task.skip_reason = 'upload';
    task.upload_cached = true;
    task.upload_first_seen_text = String(entry.first_seen_text ?? '');
    task.upload_last_seen_text = String(entry.last_seen_text ?? '');
    const notes = pendingNotesList(entry.notes);
    if (notes.length) task.upload_notes = notes;
    hit += 1;
  }
  return { hit, removed };
}
