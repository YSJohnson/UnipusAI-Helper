/**
 * 日志分级 + 环形缓冲 + 自动脱敏。
 *
 * 与 `workbench_controller.py` 对齐：
 * - 最多 500 条；
 * - 纯分隔线（`=*- ` 等）直接丢弃；
 * - `api_key` / `token_full` / `stt_api_key` / `tts_api_key` 自动替换为 `••••`；
 * - 日志级别按 §6.1 的中英文关键词表判定。
 */

import { gmDeleteValue, gmGetValue, gmSetValue } from './gm';
import { isSensitiveLogKey, redactLogText } from './redaction';
import type { LogEntry, LogLevel, UserConfig } from '../types/models';

export { isSensitiveLogKey, redactLogText };

export function logLevel(message: string): LogLevel {
  const text = String(message ?? '').toLowerCase();
  if (/^\s*\[debug\]/i.test(text)) return 'debug';
  // 正常重试或自动回退（如首次失败后重试、直连失败后回退）归为 warning，避免被误标成红色 error
  const isRecoverable =
    /(重试|回退|改用)/.test(text) &&
    !/(停止|放弃|中止|保留未完成|不提交|已达到最大重试|任务失败|处理失败|调用失败)/.test(text);
  if (isRecoverable) return 'warning';
  if (/失败|异常|错误|阻断/.test(text) || /\b(error|exception|traceback|fatal)\b/.test(text)) {
    return 'error';
  }
  if (
    /警告|重试|超时|跳过|未找到|未能|没有找到|请手动/.test(text) ||
    /(未|没有).{0,6}(完成|成功|提交|就绪)/.test(text) ||
    /\b(warning|warn|retry|timeout|skipped)\b/.test(text)
  ) {
    return 'warning';
  }
  if (/成功|完成|就绪|已提交/.test(text)) return 'success';
  return 'info';
}

const SEPARATOR_RE = /^[\s=*\-–—_]+$/;
export const CONFIG_SECRET_KEYS = [
  'api_key',
  'token_full',
  'answer_api_secret',
  'stt_api_key',
  'stt_tencent_secret_id',
  'stt_tencent_secret_key',
  'tts_api_key',
] as const;

export function extractConfigSecrets(config: Partial<UserConfig> | null | undefined): string[] {
  if (!config) return [];
  return [
    ...new Set(
      CONFIG_SECRET_KEYS.map((key) => String(config[key] ?? '').trim()).filter(Boolean),
    ),
  ];
}

export interface LoggerOptions {
  maxEntries?: number;
  debugMode?: boolean;
  config?: Partial<UserConfig> | null;
  secrets?: string[];
  /**
   * 跨页持久化（`GM_getValue` / `GM_setValue`）：默认关闭，避免离线单测互相串扰；
   * `AppRunner` 显式开启，保证同标签页内目录 ↔ 播放器跳转后历史日志仍在。
   */
  persist?: boolean;
  /** 覆盖持久化键（测试用）。 */
  persistKey?: string;
  /** 日志持久化作用域（通常为 `tabId`，用于隔离不同标签页并避免关闭重开后复活陈年日志）。 */
  persistScope?: string;
  /** 覆盖持久化条数上限（默认 300）。 */
  persistLimit?: number;
  /** 持久化日志过期时间（ms，默认 6 小时；`0` 表示不过期）。 */
  persistMaxAgeMs?: number;
  /** 时间源（测试可注入）。 */
  now?: () => number;
}

/** GM 存储键：按标签页作用域保留最近 300 条脱敏日志（默认 6 小时过期）。 */
export const LOG_STORAGE_KEY = 'unipus.logs.v1';
export const LOG_PERSIST_LIMIT = 300;
export const LOG_PERSIST_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const LOG_PERSIST_MAX_SCOPES = 5;

const DEFAULT_PERSIST_SCOPE = '_default';

interface PersistedLogBucket {
  updatedAt: number;
  entries: LogEntry[];
}

interface PersistedLogStore {
  version: 2;
  scopes: Record<string, PersistedLogBucket>;
}

export type LogSubscriber = (entry: LogEntry) => void;

export function formatLogTime(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** `YYYY-MM-DD`（导出日志时展示完整时间戳）。 */
export function formatLogDate(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const LOG_LEVELS: ReadonlySet<string> = new Set(['debug', 'info', 'success', 'warning', 'error']);

/** 防御性校验 GM 存储里的历史日志（可能是旧版本 / 被手动改坏的数据）。 */
function normalizePersistedEntry(raw: unknown): LogEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const message = String(record.message ?? '').trim();
  if (!message) return null;
  const level = String(record.level ?? 'info');
  const id = Number(record.id);
  return {
    id: Number.isFinite(id) && id > 0 ? Math.trunc(id) : 0,
    time: String(record.time ?? ''),
    message,
    level: (LOG_LEVELS.has(level) ? level : 'info') as LogLevel,
    ...(record.date ? { date: String(record.date) } : {}),
  };
}

export class Logger {
  readonly maxEntries: number;
  debugMode: boolean;
  readonly persist: boolean;
  readonly persistKey: string;
  readonly persistScope: string;
  readonly persistLimit: number;
  readonly persistMaxAgeMs: number;
  private readonly _hasExplicitScope: boolean;
  private readonly _now: () => number;
  private _entries: LogEntry[] = [];
  private _id = 0;
  private _configSecrets: string[] = [];
  private _extraSecrets: string[] = [];
  private _secrets: string[] = [];
  private _subscribers = new Set<LogSubscriber>();

  constructor(options: LoggerOptions = {}) {
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 500));
    this.debugMode = Boolean(options.debugMode);
    this.persist = options.persist === true;
    this.persistKey = options.persistKey ?? LOG_STORAGE_KEY;
    const rawScope = String(options.persistScope ?? '').trim();
    this._hasExplicitScope = Boolean(rawScope);
    this.persistScope = rawScope || DEFAULT_PERSIST_SCOPE;
    this.persistLimit = Math.max(1, Math.trunc(options.persistLimit ?? LOG_PERSIST_LIMIT));
    const rawMaxAge = options.persistMaxAgeMs;
    this.persistMaxAgeMs =
      typeof rawMaxAge === 'number' && Number.isFinite(rawMaxAge) && rawMaxAge >= 0
        ? Math.trunc(rawMaxAge)
        : LOG_PERSIST_MAX_AGE_MS;
    this._now = options.now ?? (() => Date.now());
    if (options.secrets) this.setSecrets(options.secrets);
    if (options.config) this.setConfig(options.config);
    if (this.persist) this._loadPersisted();
  }

  get entries(): readonly LogEntry[] {
    return this._entries.map((entry) => ({ ...entry }));
  }

  get size(): number {
    return this._entries.length;
  }

  subscribe(callback: LogSubscriber): () => void {
    this._subscribers.add(callback);
    return () => {
      this._subscribers.delete(callback);
    };
  }

  /** 只有用户显式「清空」时才同时清内存与当前作用域的 GM 存储。 */
  clear(): void {
    this._entries = [];
    if (!this.persist) return;
    const { store } = this._readPersistedStore();
    delete store.scopes[this.persistScope];
    this._writePersistedStore(store);
  }

  /** 读取并清理过期槽位；带显式标签页作用域时丢弃升级前遗留的无作用域旧数组。 */
  private _readPersistedStore(): { store: PersistedLogStore; dirty: boolean } {
    const empty: PersistedLogStore = { version: 2, scopes: {} };
    let raw: unknown;
    try {
      raw = gmGetValue<unknown>(this.persistKey, null);
    } catch {
      return { store: empty, dirty: false };
    }
    if (raw === null || raw === undefined) return { store: empty, dirty: false };
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return { store: empty, dirty: true };
      }
    }
    if (Array.isArray(raw)) {
      if (this._hasExplicitScope) return { store: empty, dirty: true };
      const entries = raw
        .map((item) => normalizePersistedEntry(item))
        .filter((item): item is LogEntry => item !== null)
        .slice(-this.persistLimit);
      if (entries.length) {
        empty.scopes[this.persistScope] = { updatedAt: this._now(), entries };
      }
      return { store: empty, dirty: false };
    }
    if (!raw || typeof raw !== 'object') return { store: empty, dirty: true };
    const record = raw as Record<string, unknown>;
    const rawScopes = record.scopes;
    if (record.version !== 2 || !rawScopes || typeof rawScopes !== 'object' || Array.isArray(rawScopes)) {
      return { store: empty, dirty: true };
    }
    const now = this._now();
    let dirty = false;
    for (const [scopeKey, rawBucket] of Object.entries(rawScopes as Record<string, unknown>)) {
      if (!scopeKey || !rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) {
        dirty = true;
        continue;
      }
      const bucket = rawBucket as Record<string, unknown>;
      const updatedAt = Number(bucket.updatedAt);
      if (!Number.isFinite(updatedAt) || updatedAt < 0) {
        dirty = true;
        continue;
      }
      if (this.persistMaxAgeMs > 0 && now - updatedAt > this.persistMaxAgeMs) {
        dirty = true;
        continue;
      }
      if (!Array.isArray(bucket.entries)) {
        dirty = true;
        continue;
      }
      const entries: LogEntry[] = [];
      for (const item of bucket.entries) {
        const entry = normalizePersistedEntry(item);
        if (entry) entries.push(entry);
        else dirty = true;
      }
      if (!entries.length) {
        dirty = true;
        continue;
      }
      empty.scopes[scopeKey] = {
        updatedAt,
        entries: entries.slice(-this.persistLimit),
      };
    }
    return { store: empty, dirty };
  }

  private _writePersistedStore(store: PersistedLogStore): void {
    try {
      if (!Object.keys(store.scopes).length) {
        gmDeleteValue(this.persistKey);
      } else {
        gmSetValue(this.persistKey, store);
      }
    } catch {
      // 存储不可用不能阻塞 UI
    }
  }

  /** 从 GM 存储恢复当前作用域的历史日志（同标签页跨页跳转保留，关闭重开不再串用）。 */
  private _loadPersisted(): void {
    const { store, dirty } = this._readPersistedStore();
    let sanitizedChanged = false;
    for (const bucket of Object.values(store.scopes)) {
      bucket.entries = bucket.entries.map((entry) => {
        const message = this.redact(entry.message);
        if (message !== entry.message) sanitizedChanged = true;
        return { ...entry, message };
      });
    }
    if (dirty || sanitizedChanged) this._writePersistedStore(store);
    const bucket = store.scopes[this.persistScope];
    if (!bucket || !bucket.entries.length) return;
    this._entries = bucket.entries.slice(-this.maxEntries);
    this._id = this._entries.reduce((max, entry) => Math.max(max, entry.id), 0);
  }

  /** 合并落盘并按时间淘汰最旧的多余标签页槽位（容错：存储异常绝不能影响主流程）。 */
  private _persistEntries(): void {
    if (!this.persist) return;
    const { store } = this._readPersistedStore();
    // 条目在入队、加载历史与密钥更新时已完成脱敏，避免每次 log() 对 300 条历史全量重跑正则。
    const entries = this._entries.slice(-this.persistLimit).map((entry) => ({ ...entry }));
    if (entries.length) {
      store.scopes[this.persistScope] = { updatedAt: this._now(), entries };
    } else {
      delete store.scopes[this.persistScope];
    }
    const keys = Object.keys(store.scopes);
    if (keys.length > LOG_PERSIST_MAX_SCOPES) {
      const others = keys
        .filter((key) => key !== this.persistScope)
        .sort((a, b) => store.scopes[a].updatedAt - store.scopes[b].updatedAt);
      for (const key of others) {
        if (Object.keys(store.scopes).length <= LOG_PERSIST_MAX_SCOPES) break;
        delete store.scopes[key];
      }
    }
    this._writePersistedStore(store);
  }

  private _rebuildSecrets(): void {
    const next = [...new Set([...this._configSecrets, ...this._extraSecrets])].sort(
      (a, b) => b.length - a.length,
    );
    const changed =
      next.length !== this._secrets.length ||
      next.some((value, index) => value !== this._secrets[index]);
    this._secrets = next;
    if (changed && this._entries.length) {
      this._entries = this._entries.map((entry) => ({
        ...entry,
        message: this.redact(entry.message),
      }));
    }
  }

  /** 用配置刷新脱敏 secrets 与 debug 开关，同时保留外部注入的额外密钥。 */
  setConfig(config: Partial<UserConfig> | null | undefined): void {
    if (!config) return;
    if (typeof config.debug_mode === 'boolean') this.debugMode = config.debug_mode;
    this._configSecrets = extractConfigSecrets(config);
    this._rebuildSecrets();
  }

  setSecrets(secrets: readonly string[]): void {
    this._extraSecrets = [
      ...new Set(secrets.map((secret) => String(secret ?? '').trim()).filter(Boolean)),
    ];
    this._rebuildSecrets();
  }

  redact(message: string): string {
    return redactLogText(message, this._secrets);
  }

  log(message: string, level?: LogLevel): LogEntry | null {
    const text = String(message ?? '').trim();
    if (!text) return null;
    if (SEPARATOR_RE.test(text)) return null;

    const resolved: LogLevel = level ?? logLevel(text);
    if (resolved === 'debug' && !this.debugMode) return null;

    const now = new Date(this._now());
    const entry: LogEntry = {
      id: (this._id += 1),
      time: formatLogTime(now),
      date: formatLogDate(now),
      message: this.redact(text),
      level: resolved,
    };
    this._entries.push(entry);
    if (this._entries.length > this.maxEntries) {
      this._entries.splice(0, this._entries.length - this.maxEntries);
    }
    this._persistEntries();
    for (const subscriber of [...this._subscribers]) {
      try {
        subscriber(entry);
      } catch {
        // 订阅者异常不能影响主流程
      }
    }
    return entry;
  }

  debug(message: string): LogEntry | null {
    return this.log(message, 'debug');
  }

  info(message: string): LogEntry | null {
    return this.log(message, 'info');
  }

  success(message: string): LogEntry | null {
    return this.log(message, 'success');
  }

  warn(message: string): LogEntry | null {
    return this.log(message, 'warning');
  }

  error(message: string, error?: unknown): LogEntry | null {
    const suffix =
      error === undefined
        ? ''
        : error instanceof Error
          ? `: ${error.name}: ${error.message}`
          : `: ${String(error)}`;
    return this.log(`${message}${suffix}`, 'error');
  }

  /** 返回副本，避免面板渲染时被后台日志改动。 */
  snapshot(): LogEntry[] {
    return this._entries.map((entry) => ({ ...entry }));
  }
}
