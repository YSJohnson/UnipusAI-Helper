/**
 * iframe 子端与本地 GM 配置的安全同步器。
 *
 * 核心不变量：
 * - 跨窗口 postMessage 永不携带密钥或完整 config，调用方 payload 永不覆盖本地凭据；
 * - 常规路径非凭据字段取子端内存（尊重 `worker.updateConfig`），凭据字段取本地 GM 存储；
 * - 初始非凭据基线签名取自 GM 已保存配置（而非调用方传入的 `options.config`），
 *   避免首次 `buildConfig()` 静默覆盖调用方显式传入的配置；
 * - 当 GM 非凭据配置在外部发生变更（如 `configChanged` 丢失）时，整体同步 GM 最新配置，
 *   防止「旧 base_url + 新 api_key」混用；
 * - 所有 GM 读取均受异常保护，瞬时读取失败时安全回退当前有效配置。
 */

import { CONFIG_STORAGE_KEY, loadConfig } from '../core/config';
import { gmGetValue } from '../core/gm';
import { CONFIG_SECRET_KEYS } from '../core/logger';
import type { UserConfig } from '../types/models';

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** 对配置非凭据字段生成递归键序稳定的签名字符串。 */
export function stableNonSecretSignature(config: UserConfig): string {
  const secretSet = new Set<string>(CONFIG_SECRET_KEYS);
  const keys = (Object.keys(config) as Array<keyof UserConfig>)
    .filter((k) => !secretSet.has(String(k)))
    .map((k) => String(k))
    .sort();
  return keys.map((k) => `${k}=${stableStringify(config[k as keyof UserConfig])}`).join('|');
}

/** 安全判断 GM 存储中是否确有已保存配置（读取异常返回 false）。 */
export function hasSavedGmConfig(
  getValue: <T>(key: string, fallback: T) => T = gmGetValue,
): boolean {
  try {
    const raw = getValue<unknown>(CONFIG_STORAGE_KEY, null);
    return raw !== null && raw !== undefined;
  } catch {
    return false;
  }
}

export interface WorkerConfigSyncDeps {
  loadConfig?: () => UserConfig;
  hasSavedGmConfig?: () => boolean;
  onApplyConfig?: (next: UserConfig) => void;
  onSetLoggerConfig?: (next: UserConfig) => void;
  onError?: (error: unknown) => void;
}

export interface WorkerConfigSync {
  getCurrent(): UserConfig;
  setLocal(next: UserConfig): void;
  buildConfig(): UserConfig;
  syncFromGm(): boolean;
}

export function createWorkerConfigSync(
  initialWorkerConfig: UserConfig,
  deps: WorkerConfigSyncDeps = {},
): WorkerConfigSync {
  const readGmConfig = deps.loadConfig ?? loadConfig;
  const checkHasSavedGm =
    deps.hasSavedGmConfig ?? (deps.loadConfig ? () => true : hasSavedGmConfig);
  let workerConfig = initialWorkerConfig;
  let lastSyncedGmNonSecretSig: string | null = null;

  // 初始基线签名必须来自 GM 已保存配置（而非内存 options.config），
  // 防止第一次 buildConfig() 误判「GM 已变化」而静默覆盖调用方传入的 options.config。
  if (checkHasSavedGm()) {
    try {
      lastSyncedGmNonSecretSig = stableNonSecretSignature(readGmConfig());
    } catch (error) {
      lastSyncedGmNonSecretSig = null;
      deps.onError?.(error);
    }
  }

  return {
    getCurrent(): UserConfig {
      return workerConfig;
    },

    setLocal(next: UserConfig): void {
      workerConfig = next;
    },

    buildConfig(): UserConfig {
      if (!checkHasSavedGm()) {
        deps.onSetLoggerConfig?.(workerConfig);
        return workerConfig;
      }
      let stored: UserConfig;
      try {
        stored = readGmConfig();
      } catch (error) {
        deps.onError?.(error);
        deps.onSetLoggerConfig?.(workerConfig);
        return workerConfig;
      }
      const storedSig = stableNonSecretSignature(stored);
      if (storedSig !== lastSyncedGmNonSecretSig) {
        workerConfig = stored;
        lastSyncedGmNonSecretSig = storedSig;
        deps.onApplyConfig?.(stored);
        deps.onSetLoggerConfig?.(workerConfig);
        return workerConfig;
      }
      const next = { ...workerConfig };
      for (const key of CONFIG_SECRET_KEYS) {
        next[key] = stored[key];
      }
      deps.onSetLoggerConfig?.(next);
      return next;
    },

    syncFromGm(): boolean {
      if (!checkHasSavedGm()) {
        deps.onSetLoggerConfig?.(workerConfig);
        return false;
      }
      try {
        const latest = readGmConfig();
        workerConfig = latest;
        lastSyncedGmNonSecretSig = stableNonSecretSignature(latest);
        deps.onApplyConfig?.(latest);
        deps.onSetLoggerConfig?.(latest);
        return true;
      } catch (error) {
        deps.onError?.(error);
        deps.onSetLoggerConfig?.(workerConfig);
        return false;
      }
    },
  };
}
