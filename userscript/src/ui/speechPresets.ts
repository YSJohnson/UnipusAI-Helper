/**
 * 工作台 STT / TTS 预设定义、严格域名反选匹配与切换补丁构建（纯逻辑，无 DOM 依赖）。
 */

import {
  ALIYUN_DEFAULT_ASR_MODEL,
  ALIYUN_DEFAULT_TTS_MODEL,
  ALIYUN_DEFAULT_TTS_VOICE,
  isLocalSpeechUrl,
} from '../api/speechApi';
import {
  ALIYUN_DASHSCOPE_API_BASE,
  resolvePresetSpeechKey,
  speechKeyTargetUrl,
} from '../core/speechOrigin';
import type { UserConfig } from '../types/models';

export interface SpeechPresetEntry {
  id: string;
  label: string;
  group: 'cloud' | 'local';
  patch: Partial<UserConfig>;
  note: string;
}

export const STT_PRESETS: readonly SpeechPresetEntry[] = [
  {
    id: 'cloud_tencent',
    label: '腾讯云 ASR',
    group: 'cloud',
    patch: { stt_enabled: true, stt_engine: 'tencent', stt_tencent_engine_type: '16k_en' },
    note: '已切换腾讯云 ASR（请填写 AppID / SecretId / SecretKey）',
  },
  {
    id: 'cloud_siliconflow',
    label: '硅基流动 SiliconFlow',
    group: 'cloud',
    patch: {
      stt_enabled: true,
      stt_engine: 'openai',
      stt_base_url: 'https://api.siliconflow.cn/v1',
      stt_model: 'FunAudioLLM/SenseVoiceSmall',
    },
    note: '已应用硅基流动 SenseVoice STT（请填写 STT Key）',
  },
  {
    id: 'cloud_openai',
    label: 'OpenAI',
    group: 'cloud',
    patch: {
      stt_enabled: true,
      stt_engine: 'openai',
      stt_base_url: 'https://api.openai.com/v1',
      stt_model: 'gpt-4o-mini-transcribe',
    },
    note: '已应用 OpenAI STT (gpt-4o-mini-transcribe，请填写 STT Key)',
  },
  {
    id: 'cloud_groq',
    label: 'Groq',
    group: 'cloud',
    patch: {
      stt_enabled: true,
      stt_engine: 'openai',
      stt_base_url: 'https://api.groq.com/openai/v1',
      stt_model: 'whisper-large-v3-turbo',
    },
    note: '已应用 Groq Whisper STT（请填写 STT Key）',
  },
  {
    id: 'cloud_custom',
    label: '自定义 OpenAI 兼容',
    group: 'cloud',
    patch: {
      stt_enabled: true,
      stt_engine: 'openai',
      stt_base_url: '',
      stt_api_key: '',
      stt_model: '',
    },
    note: '已切换自定义 OpenAI 兼容 STT，请填写地址、Key 与模型',
  },
  {
    id: 'cloud_aliyun',
    label: '阿里云百炼 ASR',
    group: 'cloud',
    patch: {
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_model: ALIYUN_DEFAULT_ASR_MODEL,
    },
    note: `已应用阿里云百炼 ASR (${ALIYUN_DEFAULT_ASR_MODEL})，请确认 STT Key 后点击保存`,
  },
  {
    id: 'local_whisper',
    label: '本地 Whisper',
    group: 'local',
    patch: {
      stt_enabled: true,
      stt_engine: 'local',
      stt_base_url: 'http://127.0.0.1:8000/v1',
      stt_api_key: '',
      stt_model: 'whisper-1',
    },
    note: '已应用本地 Whisper（免 Key，按需修改地址与模型）',
  },
  {
    id: 'local_whisper_cpp',
    label: '本地 whisper.cpp',
    group: 'local',
    patch: {
      stt_enabled: true,
      stt_engine: 'local',
      stt_base_url: 'http://127.0.0.1:8080/inference',
      stt_api_key: '',
      stt_model: '',
    },
    note: '已应用本地 whisper.cpp（免 Key，按需修改端口）',
  },
  {
    id: 'off',
    label: '关闭',
    group: 'cloud',
    patch: { stt_enabled: false },
    note: '已关闭 STT',
  },
];

export const TTS_PRESETS: readonly SpeechPresetEntry[] = [
  {
    id: 'cloud_siliconflow',
    label: '硅基流动 SiliconFlow',
    group: 'cloud',
    patch: {
      tts_engine: 'openai',
      tts_base_url: 'https://api.siliconflow.cn/v1',
      tts_model: 'FunAudioLLM/CosyVoice2-0.5B',
      tts_voice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
    },
    note: '已应用硅基流动 CosyVoice TTS（请填写 TTS Key）',
  },
  {
    id: 'cloud_openai',
    label: 'OpenAI',
    group: 'cloud',
    patch: {
      tts_engine: 'openai',
      tts_base_url: 'https://api.openai.com/v1',
      tts_model: 'gpt-4o-mini-tts',
      tts_voice: 'coral',
    },
    note: '已应用 OpenAI TTS (gpt-4o-mini-tts，请填写 TTS Key)',
  },
  {
    id: 'cloud_openai_custom',
    label: '自定义 OpenAI 兼容',
    group: 'cloud',
    patch: {
      tts_engine: 'openai',
      tts_base_url: '',
      tts_api_key: '',
      tts_model: 'tts-1',
      tts_voice: 'alloy',
    },
    note: '已切换自定义 OpenAI 兼容 TTS，请填写地址与 Key',
  },
  {
    id: 'cloud_custom',
    label: '自定义 HTTP',
    group: 'cloud',
    patch: { tts_engine: 'custom' },
    note: '已切换自定义 HTTP TTS（兼容阿里云 / 火山引擎网关）',
  },
  {
    id: 'cloud_aliyun',
    label: '阿里云百炼 TTS',
    group: 'cloud',
    patch: {
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_model: ALIYUN_DEFAULT_TTS_MODEL,
      tts_voice: ALIYUN_DEFAULT_TTS_VOICE,
    },
    note: `已应用阿里云百炼 TTS (${ALIYUN_DEFAULT_TTS_MODEL} / ${ALIYUN_DEFAULT_TTS_VOICE})，确认 Key 后点击保存生效`,
  },
  {
    id: 'local_openai',
    label: '本地 OpenAI 兼容',
    group: 'local',
    patch: {
      tts_engine: 'local',
      tts_base_url: 'http://127.0.0.1:8000/v1',
      tts_api_key: '',
      tts_model: 'tts-1',
      tts_voice: 'alloy',
    },
    note: '已应用本地 OpenAI 兼容 TTS（免 Key，按需修改地址）',
  },
  {
    id: 'local_kokoro',
    label: '本地 Kokoro',
    group: 'local',
    patch: {
      tts_engine: 'local',
      tts_base_url: 'http://127.0.0.1:8880/v1',
      tts_api_key: '',
      tts_model: 'kokoro',
      tts_voice: 'af_heart',
    },
    note: '已应用本地 Kokoro TTS（免 Key，按需修改地址与音色）',
  },
  {
    id: 'off',
    label: '关闭',
    group: 'cloud',
    patch: { tts_engine: 'off' },
    note: '已关闭 TTS',
  },
];

/** 严格解析 http/https URL 的 hostname（小写），杜绝 `.includes()` 对子路径/伪装域名误判。 */
function httpHostnameOf(rawUrl: unknown): string {
  const value = String(rawUrl ?? '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function matchSttPreset(config: Partial<UserConfig>): string {
  if (!config.stt_enabled) return 'off';
  const engine = String(config.stt_engine ?? 'openai').trim().toLowerCase();
  if (engine === 'tencent') return 'cloud_tencent';
  if (engine === 'aliyun') return 'cloud_aliyun';
  const sttUrl = String(config.stt_base_url ?? '');
  if (engine === 'local' || isLocalSpeechUrl(sttUrl)) {
    return sttUrl.toLowerCase().includes('/inference') ? 'local_whisper_cpp' : 'local_whisper';
  }
  const host = httpHostnameOf(sttUrl);
  if (host === 'api.openai.com') return 'cloud_openai';
  if (host === 'api.siliconflow.cn') return 'cloud_siliconflow';
  if (host === 'api.groq.com') return 'cloud_groq';
  return 'cloud_custom';
}

export function matchTtsPreset(config: Partial<UserConfig>): string {
  const engine = String(config.tts_engine ?? 'off').trim().toLowerCase();
  if (engine === 'off') return 'off';
  if (engine === 'custom') return 'cloud_custom';
  if (engine === 'aliyun') return 'cloud_aliyun';
  const ttsUrl = String(config.tts_base_url ?? '');
  if (engine === 'local' || isLocalSpeechUrl(ttsUrl)) {
    return String(config.tts_model ?? '').toLowerCase().includes('kokoro')
      ? 'local_kokoro'
      : 'local_openai';
  }
  const host = httpHostnameOf(ttsUrl);
  if (host === 'api.openai.com') return 'cloud_openai';
  if (host === 'api.siliconflow.cn') return 'cloud_siliconflow';
  return 'cloud_openai_custom';
}

export function buildSpeechPresetPatch(
  kind: 'stt' | 'tts',
  presetId: string,
  current: UserConfig,
  options: { mainKeyCandidate?: string } = {},
): {
  patch: Partial<UserConfig>;
  note: string;
  prevTarget: string;
  nextTarget: string;
  explicitKeyReset: boolean;
} | null {
  const list = kind === 'stt' ? STT_PRESETS : TTS_PRESETS;
  const item = list.find((entry) => entry.id === presetId);
  if (!item) return null;

  const patch: Partial<UserConfig> = { ...item.patch };
  const prevTarget = speechKeyTargetUrl(current, kind);
  const nextTarget = speechKeyTargetUrl({ ...current, ...patch }, kind);
  const keyField = kind === 'stt' ? 'stt_api_key' : 'tts_api_key';
  const explicitKeyReset = Object.prototype.hasOwnProperty.call(item.patch, keyField);

  if (presetId !== 'off' && !explicitKeyReset) {
    const mainCandidate = presetId === 'cloud_aliyun' ? (options.mainKeyCandidate ?? '') : '';
    patch[keyField] = resolvePresetSpeechKey({
      prevKey: current[keyField],
      prevTargetUrl: prevTarget,
      nextTargetUrl: nextTarget,
      mainKey: mainCandidate,
      mainBaseUrl: current.base_url,
    });
  }

  return { patch, note: item.note, prevTarget, nextTarget, explicitKeyReset };
}
