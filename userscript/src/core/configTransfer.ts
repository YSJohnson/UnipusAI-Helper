/**
 * 安全配置导出与增量导入脱敏逻辑（独立模块，最小化 `config.ts` / `workbench.ts` 改动面）。
 *
 * 约定：
 * - 导出默认剔除全部密钥/token、open_id、stt_tencent_app_id 与未知自定义字段，并清洗 URL 凭据与查询参数；
 * - 增量导入仅提取契约内显式给出的字段，未给出的凭据仅在同源目标下保留，跨源置空；
 * - 独立清理跨源主 Key 副本，防止主 API Key 被误复制到第三方语音服务。
 */

import type { UserConfig } from '../types/models';
import { DEFAULT_CONFIG, validateConfig } from './config';
import { CONFIG_SECRET_KEYS } from './logger';

// answerApi 与腾讯云 AppID 同等视为敏感导出标识字段
const EXTRA_SECRET_EXPORT_KEYS = ['answer_api_open_id', 'stt_tencent_app_id'] as const;

const URL_FIELDS_FOR_EXPORT = [
  'base_url',
  'stt_base_url',
  'tts_base_url',
  'tts_custom_url',
  'answer_api_host',
] as const;

const TENCENT_ASR_ORIGIN_BASE = 'https://asr.tencentcloudapi.com';

let cachedConfigFieldNames: Set<string> | null = null;
function getConfigFieldNames(): Set<string> {
  if (!cachedConfigFieldNames) {
    cachedConfigFieldNames = new Set<string>(Object.keys(DEFAULT_CONFIG));
  }
  return cachedConfigFieldNames;
}

function httpOriginOfLocal(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function sameHttpOriginLocal(a: unknown, b: unknown): boolean {
  const oa = httpOriginOfLocal(a);
  const ob = httpOriginOfLocal(b);
  return oa !== null && ob !== null && oa === ob;
}

/** 语音专用 Key 在本分支（BASE 引擎集合）下实际发往的目标基准地址。 */
function speechKeyTargetUrlLocal(config: UserConfig, kind: 'stt' | 'tts'): string {
  if (kind === 'stt') {
    if (config.stt_engine === 'tencent') return TENCENT_ASR_ORIGIN_BASE;
    return String(config.stt_base_url ?? '').trim();
  }
  if (config.tts_engine === 'custom') return String(config.tts_custom_url ?? '').trim();
  return String(config.tts_base_url ?? '').trim();
}

/** 移除 URL 内嵌 userinfo、查询参数与片段；不含敏感部分时原样保留字符串。 */
function sanitizeUrlForExport(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (!u.username && !u.password && !u.search && !u.hash) return value;
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    // 地址不能完整解析时，无法可靠区分用户名、密码和路径。
    return value.includes('@') ? '' : value.split(/[?#]/)[0];
  }
}

function sameTargetUrl(a: unknown, b: unknown): boolean {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();
  return sa === sb || sameHttpOriginLocal(sa, sb);
}

/** 各凭据字段对应的实际请求目标地址（用于判断同源保留或跨源清理）。 */
function secretCredentialTarget(config: UserConfig, secretKey: string): string {
  if (secretKey === 'api_key') return config.base_url;
  if (secretKey === 'stt_api_key') return speechKeyTargetUrlLocal(config, 'stt');
  if (secretKey === 'tts_api_key') return speechKeyTargetUrlLocal(config, 'tts');
  if (secretKey === 'answer_api_secret') return config.answer_api_host;
  return '';
}

/** 清理与主 `base_url` 跨源的语音密钥中的主 Key 副本。 */
export function clearCrossOriginMainKeyCopies(config: UserConfig): UserConfig {
  const mainKey = String(config.api_key ?? '').trim();
  const mainBase = String(config.base_url ?? '').trim();
  if (!mainKey || !mainBase) return config;
  let next: UserConfig | null = null;
  for (const [kind, keyField] of [
    ['stt', 'stt_api_key'],
    ['tts', 'tts_api_key'],
  ] as const) {
    const val = String(config[keyField] ?? '').trim();
    if (!val || val !== mainKey) continue;
    const target = speechKeyTargetUrlLocal(config, kind);
    if (target && !sameTargetUrl(mainBase, target)) {
      if (!next) next = { ...config };
      next[keyField] = '';
    }
  }
  return next ?? config;
}

/** 默认安全配置导出：去除全部密钥/token、open_id、AppID 与自定义字段，去除 URL 内嵌凭据与查询参数。 */
export function exportConfigJson(config: UserConfig): string {
  // validateConfig 只产出契约内已知字段，天然剔除自定义附加字段
  const safe: Record<string, unknown> = { ...validateConfig(config) };
  for (const key of CONFIG_SECRET_KEYS) delete safe[key];
  for (const key of EXTRA_SECRET_EXPORT_KEYS) delete safe[key];
  for (const field of URL_FIELDS_FOR_EXPORT) {
    safe[field] = sanitizeUrlForExport(safe[field]);
  }
  return JSON.stringify(safe, null, 2);
}

/** 向用户说明本次安全导出省略了哪些内容。 */
export function configExportOmissionSummary(config: UserConfig): string {
  const omitted = [...CONFIG_SECRET_KEYS, ...EXTRA_SECRET_EXPORT_KEYS].join('、');
  const base = `已省略密钥/token/标识字段（${omitted}）及自定义字段`;
  const cleanedUrls = URL_FIELDS_FOR_EXPORT.filter((field) => {
    const raw = String(config[field] ?? '').trim();
    return raw !== sanitizeUrlForExport(raw);
  });
  return cleanedUrls.length > 0
    ? `${base}；已移除 URL 内嵌凭据或查询参数（${cleanedUrls.join('、')}）`
    : `${base}；URL 中的内嵌凭据与查询参数已强制剔除`;
}

/**
 * 解析导入 JSON 为增量补丁（仅含 JSON 中显式给出的契约字段，避免部分配置重置默认非敏感字段）：
 * - 显式给出非空值 → 填入新值；显式给出空字符串 → 清空；
 * - 未给出的凭据字段 → 仅在同源目标下保留当前配置值，跨源显式置空防止带出；
 * - `answer_api_open_id` 同源保留/跨源置空，`stt_tencent_app_id` 与腾讯云凭据对齐保留；
 * - 合并后若语音 Key 与主 Key 相同且跨源，同步清理跨源主 Key 副本。
 */
export function parseImportConfigPatch(json: string, currentConfig: UserConfig): Partial<UserConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(json ?? ''));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`配置 JSON 解析失败：${message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置 JSON 根节点必须是对象');
  }
  const fieldNames = getConfigFieldNames();
  const rawRecord = parsed as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(rawRecord)) {
    if (fieldNames.has(key)) picked[key] = rawRecord[key];
  }
  const merged = validateConfig({ ...currentConfig, ...picked });
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(picked)) {
    patch[key] = merged[key as keyof UserConfig];
  }

  for (const secretKey of CONFIG_SECRET_KEYS) {
    if (Object.prototype.hasOwnProperty.call(picked, secretKey)) continue;
    const existing = String(currentConfig[secretKey] ?? '');
    // 腾讯云固定域名凭据与 U 校园平台登录 token_full 不随自定义 URL 跨源；其余按对应请求目标 origin 判断
    const isFixedPlatformCred =
      secretKey === 'stt_tencent_secret_id' ||
      secretKey === 'stt_tencent_secret_key' ||
      secretKey === 'token_full';
    const keep =
      isFixedPlatformCred ||
      sameTargetUrl(
        secretCredentialTarget(currentConfig, secretKey),
        secretCredentialTarget(merged, secretKey),
      );
    patch[secretKey] = keep ? existing : '';
  }
  if (!Object.prototype.hasOwnProperty.call(picked, 'answer_api_open_id')) {
    patch.answer_api_open_id = sameTargetUrl(currentConfig.answer_api_host, merged.answer_api_host)
      ? currentConfig.answer_api_open_id
      : '';
  }
  if (!Object.prototype.hasOwnProperty.call(picked, 'stt_tencent_app_id')) {
    patch.stt_tencent_app_id = String(currentConfig.stt_tencent_app_id ?? '');
  }

  const effective = validateConfig({ ...currentConfig, ...patch });
  const cleaned = clearCrossOriginMainKeyCopies(effective);
  if (cleaned !== effective) {
    if (cleaned.stt_api_key !== effective.stt_api_key) patch.stt_api_key = cleaned.stt_api_key;
    if (cleaned.tts_api_key !== effective.tts_api_key) patch.tts_api_key = cleaned.tts_api_key;
  }
  return patch as Partial<UserConfig>;
}

/** 无状态完整配置 JSON 导入（导入后清理跨源主 Key 副本）。 */
export function importConfigJson(json: string): UserConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(json ?? ''));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`配置 JSON 解析失败：${message}`);
  }
  return clearCrossOriginMainKeyCopies(validateConfig(parsed));
}
