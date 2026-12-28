/**
 * 语音密钥与接口来源（origin）绑定工具：
 * - 专用语音 Key 只发往其引擎的真实目标（custom TTS 为 tts_custom_url，而非残留 tts_base_url）；
 * - 地址/引擎换源且未同步更换 Key 时清空旧 Key；
 * - 主 api_key 仅在与目标同源（http/https origin 相同）时允许回退，且不回退跨源复制的主 Key。
 */

export const ALIYUN_DASHSCOPE_API_BASE = 'https://dashscope.aliyuncs.com/api/v1';
const TENCENT_ASR_BASE = 'https://asr.tencentcloudapi.com';

export interface SpeechTargetConfigLike {
  stt_engine?: string;
  stt_base_url?: string;
  tts_engine?: string;
  tts_base_url?: string;
  tts_custom_url?: string;
}

export function httpOriginOf(value: unknown): string | null {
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

export function sameHttpOrigin(a: unknown, b: unknown): boolean {
  const oa = httpOriginOf(a);
  const ob = httpOriginOf(b);
  return oa !== null && ob !== null && oa === ob;
}

/** 语音专用 Key 在运行期实际发往的目标基准地址（按当前引擎取真实 URL，不看非本引擎残留字段）。 */
export function speechKeyTargetUrl(config: SpeechTargetConfigLike, kind: 'stt' | 'tts'): string {
  if (kind === 'stt') {
    const engine = String(config.stt_engine ?? 'openai').trim().toLowerCase();
    if (engine === 'tencent') return TENCENT_ASR_BASE;
    const base = String(config.stt_base_url ?? '').trim();
    return engine === 'aliyun' ? (base || ALIYUN_DASHSCOPE_API_BASE) : base;
  }
  const engine = String(config.tts_engine ?? 'off').trim().toLowerCase();
  if (engine === 'custom') return String(config.tts_custom_url ?? '').trim();
  const base = String(config.tts_base_url ?? '').trim();
  return engine === 'aliyun' ? (base || ALIYUN_DASHSCOPE_API_BASE) : base;
}

/** 语音 Key 与主 Key 完全相同、但主接口 origin 与语音请求目标 origin 不同 → 判定为跨源复制污染。 */
export function isCrossOriginMainKeyCopy(
  speechKey: unknown,
  mainKey: unknown,
  speechTargetBaseUrl: unknown,
  mainBaseUrl: unknown,
): boolean {
  const sk = String(speechKey ?? '').trim();
  const mk = String(mainKey ?? '').trim();
  if (!sk || !mk || sk !== mk) return false;
  // 主接口地址为空时不存在「主接口跨源」对象，不能把用户显式填写的独立 Key 误判为主 Key 副本清掉。
  if (!httpOriginOf(mainBaseUrl)) return false;
  return !sameHttpOrigin(mainBaseUrl, speechTargetBaseUrl);
}

/** 解析语音请求实际使用的 Key：专用 Key 优先（但拒绝跨源主 Key 副本）；主 Key 仅在同源且允许时回退。 */
export function resolveSpeechApiKey(params: {
  dedicatedKey?: unknown;
  mainKey?: unknown;
  mainBaseUrl?: unknown;
  targetBaseUrl?: unknown;
}): string {
  const dedicated = String(params.dedicatedKey ?? '').trim();
  if (dedicated) {
    if (isCrossOriginMainKeyCopy(dedicated, params.mainKey, params.targetBaseUrl, params.mainBaseUrl)) return '';
    return dedicated;
  }
  const mainKey = String(params.mainKey ?? '').trim();
  if (!mainKey || !sameHttpOrigin(params.mainBaseUrl, params.targetBaseUrl)) return '';
  return mainKey;
}

/**
 * 目标地址/origin 变更时校验专用 Key：
 * - 目标相同或 origin 未变 → 保留；
 * - 换源但 Key 同步改成了新值 → 保留新 Key；
 * - 换源且沿用旧 Key → 返回空字符串。
 */
export function keyAfterBaseUrlChange(
  prevTargetUrl: unknown,
  nextTargetUrl: unknown,
  prevKey: unknown,
  nextKey: unknown,
): string {
  const key = String(nextKey ?? '').trim();
  if (!key) return '';
  const prevRaw = String(prevTargetUrl ?? '').trim();
  const nextRaw = String(nextTargetUrl ?? '').trim();
  if (prevRaw === nextRaw || sameHttpOrigin(prevTargetUrl, nextTargetUrl)) return key;
  if (key !== String(prevKey ?? '').trim()) return key;
  return '';
}

/** 预设切换：真实目标同源保留原专用 Key，否则使用调用方给定的可信主 Key 候选（默认空）。 */
export function resolvePresetSpeechKey(options: {
  prevKey: unknown;
  prevTargetUrl: unknown;
  nextTargetUrl: unknown;
  mainKey?: unknown;
  mainBaseUrl?: unknown;
}): string {
  const dedicated = String(options.prevKey ?? '').trim();
  if (dedicated && sameHttpOrigin(options.prevTargetUrl, options.nextTargetUrl)) return dedicated;
  const mainKey = String(options.mainKey ?? '').trim();
  if (!mainKey || !sameHttpOrigin(options.mainBaseUrl, options.nextTargetUrl)) return '';
  return mainKey;
}
