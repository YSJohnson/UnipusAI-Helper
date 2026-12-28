/**
 * 配置契约：字段与 Python `Config` 对齐 + 浏览器原生增强字段。
 * 存取走 `gm.ts` 抽象层，Vitest 下自动使用内存存储。
 */

import type { SttEngine, TtsEngine, UserConfig } from '../types/models';
import { parseTargetAccuracy } from './accuracyControl';
import { gmGetValue, gmSetValue } from './gm';
import { truthy } from './py';
import { normalizeSkipRecordMode } from './recordSkip';
import {
  isCrossOriginMainKeyCopy,
  keyAfterBaseUrlChange,
  ALIYUN_DASHSCOPE_API_BASE,
  speechKeyTargetUrl,
} from './speechOrigin';

export const CONFIG_STORAGE_KEY = 'unipus.config.v1';

export const DEFAULT_CONFIG: UserConfig = {
  api_key: '',
  base_url: '',
  model: '',
  max_tokens: 32768,
  temperature: 0.3,
  record_score_threshold: 70,
  score_threshold: 80,
  target_accuracy: '100',
  skip_record_mode: 'off',
  token_full: '',
  debug_mode: false,
  screenshot: false,
  answer_api_enabled: true,
  answer_api_cache: true,
  answer_api_host: '',
  answer_api_secret: '',
  answer_api_open_id: '',
  answer_api_timeout: 30,

  stt_enabled: false,
  stt_engine: 'openai',
  stt_base_url: '',
  stt_api_key: '',
  stt_model: 'whisper-1',
  stt_tencent_app_id: '',
  stt_tencent_secret_id: '',
  stt_tencent_secret_key: '',
  stt_tencent_engine_type: '16k_en',
  tts_engine: 'off',
  tts_base_url: '',
  tts_api_key: '',
  tts_model: 'tts-1',
  tts_voice: 'alloy',
  tts_custom_url: '',
  auto_submit: true,
  video_playback_rate: 2,
  exclude_ungraded: false,
  vocab_record_enabled: true,
};

export { ALIYUN_DASHSCOPE_API_BASE };

const STT_ENGINES: readonly SttEngine[] = ['openai', 'local', 'tencent', 'aliyun'];
const TTS_ENGINES: readonly TtsEngine[] = ['openai', 'local', 'custom', 'off', 'aliyun'];

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback: string): string {
  if (value === null || value === undefined) return fallback;
  return String(value).trim();
}

function asNumber(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function asScore(value: unknown, fallback: number, key: string): number {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new Error(`${key} 必须是 0–100 之间的分数`);
  }
  return num;
}

/**
 * 归一化并校验配置。非法值会抛中文错误（与 Python `ValueError` 文案一致），
 * 调用方（`loadConfig`）可选择降级到默认值。
 */
export function validateConfig(raw: unknown): UserConfig {
  const data = asRecord(raw);

  const targetAccuracy = parseTargetAccuracy(data.target_accuracy ?? DEFAULT_CONFIG.target_accuracy)[2];
  const skipMode = normalizeSkipRecordMode(data.skip_record_mode ?? DEFAULT_CONFIG.skip_record_mode);

  const sttEngineRaw = asString(data.stt_engine, DEFAULT_CONFIG.stt_engine).toLowerCase();
  const sttEngine = (STT_ENGINES as readonly string[]).includes(sttEngineRaw)
    ? (sttEngineRaw as SttEngine)
    : DEFAULT_CONFIG.stt_engine;

  const ttsEngineRaw = asString(data.tts_engine, DEFAULT_CONFIG.tts_engine).toLowerCase();
  const ttsEngine = (TTS_ENGINES as readonly string[]).includes(ttsEngineRaw)
    ? (ttsEngineRaw as TtsEngine)
    : DEFAULT_CONFIG.tts_engine;

  const timeoutRaw = asNumber(data.answer_api_timeout, DEFAULT_CONFIG.answer_api_timeout);
  const answerApiTimeout = Math.min(120, Math.max(5, timeoutRaw || DEFAULT_CONFIG.answer_api_timeout));

  const maxTokensRaw = asNumber(data.max_tokens, DEFAULT_CONFIG.max_tokens);
  const maxTokens = maxTokensRaw > 0 ? Math.trunc(maxTokensRaw) : DEFAULT_CONFIG.max_tokens;

  const playbackRaw = asNumber(data.video_playback_rate, DEFAULT_CONFIG.video_playback_rate);
  const playbackRate = Math.min(4, Math.max(0.25, playbackRaw > 0 ? playbackRaw : DEFAULT_CONFIG.video_playback_rate));

  return {
    api_key: asString(data.api_key, DEFAULT_CONFIG.api_key),
    base_url: asString(data.base_url, DEFAULT_CONFIG.base_url),
    model: asString(data.model, DEFAULT_CONFIG.model),
    max_tokens: maxTokens,
    temperature: Math.min(2, Math.max(0, asNumber(data.temperature, DEFAULT_CONFIG.temperature))),
    record_score_threshold: asScore(
      data.record_score_threshold,
      DEFAULT_CONFIG.record_score_threshold,
      'record_score_threshold',
    ),
    score_threshold: asScore(data.score_threshold, DEFAULT_CONFIG.score_threshold, 'score_threshold'),
    target_accuracy: targetAccuracy,
    skip_record_mode: skipMode,
    token_full: asString(data.token_full, DEFAULT_CONFIG.token_full),
    debug_mode: truthy(data.debug_mode ?? DEFAULT_CONFIG.debug_mode, DEFAULT_CONFIG.debug_mode),
    screenshot: truthy(data.screenshot ?? DEFAULT_CONFIG.screenshot, DEFAULT_CONFIG.screenshot),
    answer_api_enabled: truthy(
      data.answer_api_enabled ?? DEFAULT_CONFIG.answer_api_enabled,
      DEFAULT_CONFIG.answer_api_enabled,
    ),
    answer_api_cache: truthy(
      data.answer_api_cache ?? DEFAULT_CONFIG.answer_api_cache,
      DEFAULT_CONFIG.answer_api_cache,
    ),
    answer_api_host: asString(data.answer_api_host, DEFAULT_CONFIG.answer_api_host),
    answer_api_secret: asString(data.answer_api_secret, DEFAULT_CONFIG.answer_api_secret),
    answer_api_open_id: asString(data.answer_api_open_id, DEFAULT_CONFIG.answer_api_open_id),
    answer_api_timeout: answerApiTimeout,

    stt_enabled: truthy(data.stt_enabled ?? DEFAULT_CONFIG.stt_enabled, DEFAULT_CONFIG.stt_enabled),
    stt_engine: sttEngine,
    stt_base_url: asString(data.stt_base_url, DEFAULT_CONFIG.stt_base_url),
    stt_api_key: asString(data.stt_api_key, DEFAULT_CONFIG.stt_api_key),
    stt_model: asString(data.stt_model, DEFAULT_CONFIG.stt_model),
    stt_tencent_app_id: asString(data.stt_tencent_app_id, DEFAULT_CONFIG.stt_tencent_app_id),
    stt_tencent_secret_id: asString(data.stt_tencent_secret_id, DEFAULT_CONFIG.stt_tencent_secret_id),
    stt_tencent_secret_key: asString(data.stt_tencent_secret_key, DEFAULT_CONFIG.stt_tencent_secret_key),
    stt_tencent_engine_type:
      asString(data.stt_tencent_engine_type, DEFAULT_CONFIG.stt_tencent_engine_type) ||
      DEFAULT_CONFIG.stt_tencent_engine_type,
    tts_engine: ttsEngine,
    tts_base_url: asString(data.tts_base_url, DEFAULT_CONFIG.tts_base_url),
    tts_api_key: asString(data.tts_api_key, DEFAULT_CONFIG.tts_api_key),
    tts_model: asString(data.tts_model, DEFAULT_CONFIG.tts_model),
    tts_voice: asString(data.tts_voice, DEFAULT_CONFIG.tts_voice),
    tts_custom_url: asString(data.tts_custom_url, DEFAULT_CONFIG.tts_custom_url),
    auto_submit: truthy(data.auto_submit ?? DEFAULT_CONFIG.auto_submit, DEFAULT_CONFIG.auto_submit),
    video_playback_rate: playbackRate,
    exclude_ungraded: truthy(
      data.exclude_ungraded ?? DEFAULT_CONFIG.exclude_ungraded,
      DEFAULT_CONFIG.exclude_ungraded,
    ),
    vocab_record_enabled: truthy(
      data.vocab_record_enabled ?? DEFAULT_CONFIG.vocab_record_enabled,
      DEFAULT_CONFIG.vocab_record_enabled,
    ),
  };
}

export function cloneConfig(config: UserConfig = DEFAULT_CONFIG): UserConfig {
  return { ...config };
}

/**
 * 清理旧迁移已写入存储的跨源主 Key 副本：语音 Key 与主 Key 完全相同，
 * 但主接口 origin 与语音请求目标 origin 不一致。显式独立 Key（与主 Key 不同）不受影响。
 */
function clearCrossOriginCopiedSpeechKeys(
  config: UserConfig,
  mainBaseUrlOverride?: unknown,
): { next: UserConfig; changed: boolean } {
  const next = { ...config };
  const mainBaseUrl = mainBaseUrlOverride !== undefined ? mainBaseUrlOverride : next.base_url;
  let changed = false;
  if (
    next.stt_engine !== 'tencent' &&
    isCrossOriginMainKeyCopy(next.stt_api_key, next.api_key, speechKeyTargetUrl(next, 'stt'), mainBaseUrl)
  ) {
    next.stt_api_key = '';
    changed = true;
  }
  const ttsOffCustomUrl = next.tts_engine === 'off' ? String(next.tts_custom_url ?? '').trim() : '';
  const ttsTarget = ttsOffCustomUrl || speechKeyTargetUrl(next, 'tts');
  if (
    (next.tts_engine !== 'off' || Boolean(ttsOffCustomUrl)) &&
    isCrossOriginMainKeyCopy(next.tts_api_key, next.api_key, ttsTarget, mainBaseUrl)
  ) {
    next.tts_api_key = '';
    changed = true;
  }
  return { next, changed };
}

function readStoredRawConfig(): Record<string, unknown> {
  try {
    const raw = gmGetValue<unknown>(CONFIG_STORAGE_KEY, null);
    if (raw === null || raw === undefined) return {};
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return asRecord(parsed);
  } catch {
    return {};
  }
}

/** 读取配置；存储内容损坏/非法时静默回落到默认值（不阻断启动）。 */
export function loadConfig(): UserConfig {
  const raw = gmGetValue<unknown>(CONFIG_STORAGE_KEY, null);
  if (raw === null || raw === undefined) return cloneConfig();
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const validated = validateConfig(asRecord(parsed));
    const cleaned = clearCrossOriginCopiedSpeechKeys(validated);
    if (cleaned.changed) {
      try {
        gmSetValue(CONFIG_STORAGE_KEY, cleaned.next);
      } catch {
        // 持久化失败时仍在本次会话返回已清理配置
      }
    }
    return cleaned.next;
  } catch {
    return cloneConfig();
  }
}

export function saveConfig(config: UserConfig, previous?: UserConfig): UserConfig {
  let normalized = validateConfig(config);
  const prev = previous ? asRecord(previous) : readStoredRawConfig();
  if (Object.keys(prev).length > 0) {
    normalized = {
      ...normalized,
      stt_api_key: keyAfterBaseUrlChange(
        speechKeyTargetUrl(prev, 'stt'),
        speechKeyTargetUrl(normalized, 'stt'),
        prev.stt_api_key,
        normalized.stt_api_key,
      ),
      tts_api_key: keyAfterBaseUrlChange(
        speechKeyTargetUrl(prev, 'tts'),
        speechKeyTargetUrl(normalized, 'tts'),
        prev.tts_api_key,
        normalized.tts_api_key,
      ),
    };
    // 主接口换源也必须在保存前移除沿用的旧密钥，防止刷新后按新地址误判为同源；
    // 语音 Key 是否清理交由 clearCrossOriginCopiedSpeechKeys 按语音自身真实目标与旧主接口来源判定。
    const mainKey = normalized.api_key;
    if (mainKey && !keyAfterBaseUrlChange(prev.base_url, normalized.base_url, prev.api_key, mainKey)) {
      normalized = clearCrossOriginCopiedSpeechKeys(normalized, prev.base_url).next;
      normalized.api_key = '';
    }
  }
  normalized = clearCrossOriginCopiedSpeechKeys(normalized).next;
  gmSetValue(CONFIG_STORAGE_KEY, normalized);
  return normalized;
}

/** 与 Python `Config.ai_configured` 一致：三者 trim 后均非空。 */
export function isAiConfigured(config: Partial<UserConfig> | null | undefined): boolean {
  if (!config) return false;
  return Boolean(
    String(config.base_url ?? '').trim() &&
      String(config.api_key ?? '').trim() &&
      String(config.model ?? '').trim(),
  );
}

export function exportConfigJson(config: UserConfig): string {
  return JSON.stringify(validateConfig(config), null, 2);
}

export function importConfigJson(json: string): UserConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(json ?? ''));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`配置 JSON 解析失败：${message}`);
  }
  return validateConfig(parsed);
}
