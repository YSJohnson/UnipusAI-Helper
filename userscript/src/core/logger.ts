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
import type { LogEntry, LogLevel, UserConfig } from '../types/models';

export function logLevel(message: string): LogLevel {
  const text = String(message ?? '').toLowerCase();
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
const SECRET_KEYS = [
  'api_key',
  'token_full',
  'stt_api_key',
  'stt_tencent_secret_key',
  'tts_api_key',
] as const;

export interface LoggerOptions {
  maxEntries?: number;
  debugMode?: boolean;
  config?: Partial<UserConfig> | null;
  secrets?: string[];
  /**
   * 跨页持久化（`GM_getValue` / `GM_setValue`）：默认关闭，避免离线单测互相串扰；
   * `AppRunner` 显式开启，保证目录页 → 播放器页跳转后历史日志仍在。
   */
  persist?: boolean;
  /** 覆盖持久化键（测试用）。 */
  persistKey?: string;
  /** 覆盖持久化条数上限（默认 300）。 */
  persistLimit?: number;
}

/** GM 存储键：保留最近 300 条脱敏日志。 */
export const LOG_STORAGE_KEY = 'unipus.logs.v1';
export const LOG_PERSIST_LIMIT = 300;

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
  readonly persistLimit: number;
  private _entries: LogEntry[] = [];
  private _id = 0;
  private _secrets: string[] = [];
  private _subscribers = new Set<LogSubscriber>();

  constructor(options: LoggerOptions = {}) {
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 500));
    this.debugMode = Boolean(options.debugMode);
    this.persist = options.persist === true;
    this.persistKey = options.persistKey ?? LOG_STORAGE_KEY;
    this.persistLimit = Math.max(1, Math.trunc(options.persistLimit ?? LOG_PERSIST_LIMIT));
    if (options.secrets) this.setSecrets(options.secrets);
    if (options.config) this.setConfig(options.config);
    if (this.persist) this._loadPersisted();
  }

  get entries(): readonly LogEntry[] {
    return this._entries;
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

  /** 只有用户显式「清空」时才同时清内存与 GM 存储。 */
  clear(): void {
    this._entries = [];
    if (!this.persist) return;
    try {
      gmDeleteValue(this.persistKey);
    } catch {
      // 存储不可用不能阻塞 UI
    }
  }

  /** 从 GM 存储恢复历史日志（跨页跳转后仍保留）。 */
  private _loadPersisted(): void {
    let raw: unknown;
    try {
      raw = gmGetValue<unknown>(this.persistKey, []);
    } catch {
      return;
    }
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!Array.isArray(raw)) return;
    const entries: LogEntry[] = [];
    for (const item of raw) {
      const entry = normalizePersistedEntry(item);
      if (entry) entries.push(entry);
    }
    if (!entries.length) return;
    this._entries = entries.slice(-this.maxEntries);
    this._id = this._entries.reduce((max, entry) => Math.max(max, entry.id), 0);
  }

  /** 合并落盘（容错：存储异常绝不能影响主流程）。 */
  private _persistEntries(): void {
    if (!this.persist) return;
    try {
      gmSetValue(this.persistKey, this._entries.slice(-this.persistLimit));
    } catch {
      // ignore
    }
  }

  /** 用配置刷新脱敏 secrets 与 debug 开关。 */
  setConfig(config: Partial<UserConfig> | null | undefined): void {
    if (!config) return;
    if (typeof config.debug_mode === 'boolean') this.debugMode = config.debug_mode;
    const secrets = SECRET_KEYS.map((key) => String(config[key] ?? '').trim()).filter(Boolean);
    this.setSecrets(secrets);
  }

  setSecrets(secrets: readonly string[]): void {
    this._secrets = [...new Set(secrets.map((secret) => String(secret ?? '')).filter(Boolean))];
  }

  redact(message: string): string {
    let text = String(message ?? '');
    for (const secret of this._secrets) {
      text = text.split(secret).join('••••');
    }
    return text;
  }

  log(message: string, level?: LogLevel): LogEntry | null {
    const text = String(message ?? '').trim();
    if (!text) return null;
    if (SEPARATOR_RE.test(text)) return null;

    const resolved: LogLevel = level ?? logLevel(text);
    if (resolved === 'debug' && !this.debugMode) return null;

    const now = new Date();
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
