/**
 * 浏览器侧语音能力：
 * - `AudioTranscriber`：下载页面音频 → 上传到 OpenAI 兼容 `/audio/transcriptions`；
 * - `SpeechSynthesizer`：OpenAI 兼容 `/audio/speech` 或自定义 TTS URL。
 *
 * 两者都通过可注入的 transport 工作，Vitest 下无需网络；未配置/失败时返回
 * 空字符串 / null（保留 Python「失败即阻断」的调用方语义）。
 */

import type { UserConfig } from '../types/models';
import { gmRequestPromise } from '../core/gm';

export interface SpeechTransportRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  data?: string | FormData | ArrayBuffer | Blob;
  responseType?: 'text' | 'arraybuffer';
  timeout?: number;
}

export interface SpeechTransportResponse {
  status: number;
  text: string;
  response?: unknown;
  finalUrl?: string;
}

export type SpeechTransport = (
  request: SpeechTransportRequest,
) => Promise<SpeechTransportResponse>;

export interface SpeechDeps {
  transport?: SpeechTransport;
  log?: (message: string) => void;
  cache?: Map<string, string>;
}

export interface SynthDeps {
  transport?: SpeechTransport;
  log?: (message: string) => void;
  cache?: Map<string, ArrayBuffer>;
}

const AUDIO_REFERER = 'https://ucontent.unipus.cn/';

function defaultSpeechTransport(): SpeechTransport {
  return async (request) => {
    const response = await gmRequestPromise({
      method: request.method,
      url: request.url,
      headers: request.headers,
      data: request.data,
      timeout: Math.max(1, Math.round((request.timeout ?? 60) * 1000)),
      responseType: request.responseType ?? 'text',
    });
    return {
      status: response.status,
      text: response.text,
      response: response.response,
      finalUrl: response.finalUrl,
    };
  };
}

function toArrayBuffer(value: unknown): ArrayBuffer | null {
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  if (value && Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    return value as ArrayBuffer;
  }
  return null;
}

function baseUrlOf(value: unknown): string {
  return String(value ?? '').replace(/\/+$/, '');
}

function authHeaders(apiKey: unknown): Record<string, string> {
  const key = String(apiKey ?? '').trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

export class AudioTranscriber {
  readonly transcriptCache: Map<string, string>;
  readonly enabled: boolean;
  private readonly _config: Partial<UserConfig>;
  private readonly _transport: SpeechTransport;
  private readonly _log: (message: string) => void;

  constructor(config: Partial<UserConfig>, deps: SpeechDeps = {}) {
    this._config = config;
    this._transport = deps.transport ?? defaultSpeechTransport();
    this._log = deps.log ?? (() => undefined);
    this.transcriptCache = deps.cache ?? new Map<string, string>();
    this.enabled = Boolean(
      config.stt_enabled &&
        baseUrlOf(config.stt_base_url) &&
        String(config.stt_api_key ?? '').trim() &&
        String(config.stt_model ?? '').trim(),
    );
  }

  clearCache(): void {
    this.transcriptCache.clear();
  }

  private _cacheKey(audioUrl: string): string {
    return String(audioUrl ?? '').split('#')[0];
  }

  private async _download(url: string): Promise<ArrayBuffer | null> {
    const response = await this._transport({
      url,
      method: 'GET',
      headers: { Referer: AUDIO_REFERER },
      responseType: 'arraybuffer',
      timeout: 30,
    });
    if (response.status < 200 || response.status >= 300) return null;
    return toArrayBuffer(response.response);
  }

  private _buildFormData(bytes: ArrayBuffer, language: string): FormData {
    if (typeof FormData === 'undefined') {
      throw new Error('当前环境不支持 multipart/form-data');
    }
    const form = new FormData();
    form.append('model', String(this._config.stt_model ?? 'whisper-1'));
    form.append('language', language || 'en');
    const blob =
      typeof Blob !== 'undefined'
        ? new Blob([bytes], { type: 'audio/mpeg' })
        : (bytes as unknown as Blob);
    form.append('file', blob, 'audio.mp3');
    return form;
  }

  /** 未启用/失败 → `''`（调用方据此阻断提交），成功 → 文本并写缓存。 */
  async transcribe(audioUrl: string, language = 'en'): Promise<string> {
    const key = this._cacheKey(audioUrl);
    if (key && this.transcriptCache.has(key)) {
      this._log('       使用缓存的识别结果');
      return this.transcriptCache.get(key) ?? '';
    }
    if (!this.enabled) {
      this._log('       未启用在线音频转写（stt_enabled / stt_base_url / stt_api_key 未配置）');
      return '';
    }

    try {
      const bytes = await this._download(key);
      if (!bytes) {
        this._log('       下载音频失败');
        return '';
      }
      const form = this._buildFormData(bytes, language);
      const response = await this._transport({
        url: `${baseUrlOf(this._config.stt_base_url)}/audio/transcriptions`,
        method: 'POST',
        headers: authHeaders(this._config.stt_api_key),
        data: form,
        timeout: 120,
      });
      if (response.status < 200 || response.status >= 300) {
        this._log(`       识别失败（HTTP ${response.status}）`);
        return '';
      }
      let text = '';
      try {
        const payload = JSON.parse(response.text) as { text?: unknown; transcription?: unknown };
        const raw = payload.text ?? payload.transcription;
        text = typeof raw === 'string' ? raw.trim() : '';
      } catch {
        this._log('       识别失败（响应不是 JSON）');
        return '';
      }
      if (!text) {
        this._log('       音频转写为空');
        return '';
      }
      if (key) this.transcriptCache.set(key, text);
      this._log(`       识别成功 (${text.length} 字符)`);
      this._log(`       音频识别结果${text}`);
      return text;
    } catch (error) {
      this._log(`       识别失败：${error instanceof Error ? error.message : String(error)}`);
      return '';
    }
  }
}

export interface SpeechSynthesizeOptions {
  voice?: string;
  model?: string;
}

export class SpeechSynthesizer {
  static readonly CACHE_LIMIT = 16;
  readonly cache: Map<string, ArrayBuffer>;
  private readonly _config: Partial<UserConfig>;
  private readonly _transport: SpeechTransport;
  private readonly _log: (message: string) => void;

  constructor(config: Partial<UserConfig>, deps: SynthDeps = {}) {
    this._config = config;
    this._transport = deps.transport ?? defaultSpeechTransport();
    this._log = deps.log ?? (() => undefined);
    this.cache = deps.cache ?? new Map<string, ArrayBuffer>();
  }

  get size(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private _cacheKey(text: string, voice: string, model: string): string {
    return `${String(this._config.tts_engine ?? 'off')}|${model}|${voice}|${text}`;
  }

  private _remember(key: string, buffer: ArrayBuffer): void {
    if (!this.cache.has(key) && this.cache.size >= SpeechSynthesizer.CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, buffer);
  }

  /** 未配置/失败 → `null`。 */
  async synthesize(text: string, options: SpeechSynthesizeOptions = {}): Promise<ArrayBuffer | null> {
    const value = String(text ?? '').trim();
    if (!value) return null;
    const engine = String(this._config.tts_engine ?? 'off');
    if (engine === 'off') {
      this._log('       TTS 已关闭，跳过合成');
      return null;
    }

    const model = String(options.model ?? this._config.tts_model ?? 'tts-1');
    const voice = String(options.voice ?? this._config.tts_voice ?? 'alloy');
    const key = this._cacheKey(value, voice, model);
    const cached = this.cache.get(key);
    if (cached) return cached;

    let url = '';
    let body: Record<string, unknown> | null = null;
    if (engine === 'custom') {
      url = String(this._config.tts_custom_url ?? '').trim();
      if (!url) {
        this._log('       自定义 TTS 地址为空，跳过合成');
        return null;
      }
      body = { text: value, voice, model };
    } else if (engine === 'openai') {
      const base = baseUrlOf(this._config.tts_base_url);
      if (!base || !String(this._config.tts_api_key ?? '').trim()) {
        this._log('       OpenAI TTS 未配置 base_url / api_key，跳过合成');
        return null;
      }
      url = `${base}/audio/speech`;
      body = { model, input: value, voice, response_format: 'mp3' };
    } else {
      this._log(`       未知 TTS 引擎：${engine}`);
      return null;
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...authHeaders(this._config.tts_api_key),
      };
      const response = await this._transport({
        url,
        method: 'POST',
        headers,
        data: JSON.stringify(body),
        responseType: 'arraybuffer',
        timeout: 120,
      });
      if (response.status < 200 || response.status >= 300) {
        this._log(`       TTS 合成失败（HTTP ${response.status}）`);
        return null;
      }
      const buffer = toArrayBuffer(response.response);
      if (!buffer || buffer.byteLength === 0) {
        this._log('       TTS 返回空音频');
        return null;
      }
      this._remember(key, buffer);
      return buffer;
    } catch (error) {
      this._log(`       TTS 合成失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}
