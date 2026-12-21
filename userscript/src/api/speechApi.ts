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
  sleepFn?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  decodeMp4ToWav?: (mp4Buffer: ArrayBuffer) => Promise<ArrayBuffer>;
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

function decodeErrorText(response: SpeechTransportResponse): string {
  const rawText = String(response.text ?? '').trim();
  if (rawText) return rawText;
  const buffer = toArrayBuffer(response.response);
  if (!buffer || buffer.byteLength === 0) return '';
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer).trim();
  } catch {
    return '';
  }
}

function pickErrorMessage(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['message', 'detail']) {
    if (typeof record[key] === 'string' && String(record[key]).trim()) {
      return String(record[key]).trim();
    }
  }
  return pickErrorMessage(record.error);
}

function errorSummaryFromText(raw: string, limit = 160): string {
  if (!raw) return '';
  let text = raw;
  try {
    const picked = pickErrorMessage(JSON.parse(raw));
    if (picked) text = picked;
  } catch {
    // 保持纯文本退回
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, limit);
}

const TENCENT_ASR_HOST = 'asr.tencentcloudapi.com';
const TENCENT_FLASH_HOST = 'asr.cloud.tencent.com';
const TENCENT_ASR_VERSION = '2019-06-14';
const TENCENT_FLASH_FORMATS = new Set([
  'wav',
  'pcm',
  'ogg-opus',
  'speex',
  'silk',
  'mp3',
  'm4a',
  'aac',
  'amr',
]);

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持 Web Crypto API (crypto.subtle)');
  return subtle;
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

function bytesToBase64(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary);
}

async function sha256Hex(message: string): Promise<string> {
  const digest = await getSubtleCrypto().digest('SHA-256', new TextEncoder().encode(message));
  return bytesToHex(digest);
}

async function hmacBytes(
  algorithm: 'SHA-1' | 'SHA-256',
  key: string | Uint8Array,
  message: string,
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const rawKey = typeof key === 'string' ? enc.encode(key) : key;
  const cryptoKey = await getSubtleCrypto().importKey(
    'raw',
    rawKey as unknown as BufferSource,
    { name: 'HMAC', hash: algorithm },
    false,
    ['sign'],
  );
  const sig = await getSubtleCrypto().sign('HMAC', cryptoKey, enc.encode(message));
  return new Uint8Array(sig);
}

async function buildTencentTC3Auth(params: {
  secretId: string;
  secretKey: string;
  host: string;
  service: string;
  payload: string;
  timestamp: number;
}): Promise<string> {
  const { secretId, secretKey, host, service, payload, timestamp } = params;
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const credScope = `${date}/${service}/tc3_request`;
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`;
  const signedHeaders = 'content-type;host';
  const hashedPayload = await sha256Hex(payload);
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');
  const kDate = await hmacBytes('SHA-256', `TC3${secretKey}`, date);
  const kService = await hmacBytes('SHA-256', kDate, service);
  const kSigning = await hmacBytes('SHA-256', kService, 'tc3_request');
  const signature = bytesToHex(await hmacBytes('SHA-256', kSigning, stringToSign));
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function isMp4Url(url: string): boolean {
  return /\.mp4(?:$|[?#])/i.test(url);
}

function inferFlashVoiceFormat(url: string): string {
  const match = url.match(/\.([a-z0-9-]+)(?:$|[?#])/i);
  const ext = match ? match[1].toLowerCase() : '';
  if (ext === 'opus') return 'ogg-opus';
  return TENCENT_FLASH_FORMATS.has(ext) ? ext : 'mp3';
}

function cleanTencentRecResult(raw: unknown): string {
  return String(raw ?? '')
    .replace(/^\[\d+:\d+\.\d+,\d+:\d+\.\d+\]\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 浏览器原生抽取 MP4 音轨并重采样为 16kHz 单声道 16-bit PCM WAV。
 */
export async function mp4BufferToWav16k(mp4Buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const win = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
    OfflineAudioContext?: typeof OfflineAudioContext;
  };
  const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
  const OfflineCtx = win.OfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) {
    throw new Error('当前浏览器不支持 Web Audio API 抽取 MP4 音轨');
  }

  const audioCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(mp4Buffer);
  } finally {
    await audioCtx.close().catch(() => undefined);
  }

  const targetRate = 16000;
  const targetLength = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offlineCtx = new OfflineCtx(1, targetLength, targetRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0);

  const rendered = await offlineCtx.startRendering();
  const samples = rendered.getChannelData(0);

  const wavBuffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(wavBuffer);
  const writeAscii = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1, offset += 2) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return wavBuffer;
}

export class AudioTranscriber {
  readonly transcriptCache: Map<string, string>;
  readonly enabled: boolean;
  private readonly _config: Partial<UserConfig>;
  private readonly _transport: SpeechTransport;
  private readonly _log: (message: string) => void;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _pollIntervalMs: number;
  private readonly _maxPollAttempts: number;
  private readonly _decodeMp4ToWav: (mp4Buffer: ArrayBuffer) => Promise<ArrayBuffer>;

  constructor(config: Partial<UserConfig>, deps: SpeechDeps = {}) {
    this._config = config;
    this._transport = deps.transport ?? defaultSpeechTransport();
    this._log = deps.log ?? (() => undefined);
    this.transcriptCache = deps.cache ?? new Map<string, string>();
    this._sleep = deps.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._pollIntervalMs = deps.pollIntervalMs ?? 2000;
    this._maxPollAttempts = deps.maxPollAttempts ?? 90;
    this._decodeMp4ToWav = deps.decodeMp4ToWav ?? mp4BufferToWav16k;

    const engine = config.stt_engine ?? 'openai';
    if (engine === 'tencent') {
      this.enabled = Boolean(
        config.stt_enabled &&
          String(config.stt_tencent_secret_id ?? '').trim() &&
          String(config.stt_tencent_secret_key ?? '').trim(),
      );
    } else {
      this.enabled = Boolean(
        config.stt_enabled &&
          baseUrlOf(config.stt_base_url) &&
          String(config.stt_api_key ?? '').trim() &&
          String(config.stt_model ?? '').trim(),
      );
    }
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
      this._log('       未启用在线音频转写（请检查 STT 配置）');
      return '';
    }

    try {
      const text =
        (this._config.stt_engine ?? 'openai') === 'tencent'
          ? await this._transcribeTencent(key, language)
          : await this._transcribeOpenAI(key, language);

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

  private async _transcribeOpenAI(key: string, language: string): Promise<string> {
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
    try {
      const payload = JSON.parse(response.text) as { text?: unknown; transcription?: unknown };
      const raw = payload.text ?? payload.transcription;
      return typeof raw === 'string' ? raw.trim() : '';
    } catch {
      this._log('       识别失败（响应不是 JSON）');
      return '';
    }
  }

  private async _callTencentCommonASR(
    action: string,
    payloadObj: Record<string, unknown>,
    secretId: string,
    secretKey: string,
  ): Promise<Record<string, unknown>> {
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify(payloadObj);
    const authorization = await buildTencentTC3Auth({
      secretId,
      secretKey,
      host: TENCENT_ASR_HOST,
      service: 'asr',
      payload,
      timestamp,
    });
    const response = await this._transport({
      url: `https://${TENCENT_ASR_HOST}`,
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json; charset=utf-8',
        Host: TENCENT_ASR_HOST,
        'X-TC-Action': action,
        'X-TC-Timestamp': String(timestamp),
        'X-TC-Version': TENCENT_ASR_VERSION,
      },
      data: payload,
      timeout: 30,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status}`);
    }
    const parsed = JSON.parse(response.text) as {
      Response?: {
        Error?: { Code?: string; Message?: string };
        Data?: Record<string, unknown>;
      };
    };
    const resp = parsed.Response;
    if (!resp) throw new Error('腾讯云 ASR 响应格式异常');
    if (resp.Error) {
      throw new Error(`${resp.Error.Code ?? 'Error'}: ${resp.Error.Message ?? '未知错误'}`);
    }
    return resp.Data ?? {};
  }

  private async _transcribeTencentByUrl(
    mediaUrl: string,
    engineType: string,
    secretId: string,
    secretKey: string,
  ): Promise<string> {
    const createData = await this._callTencentCommonASR(
      'CreateRecTask',
      {
        EngineModelType: engineType,
        ChannelNum: 1,
        ResTextFormat: 0,
        SourceType: 0,
        Url: mediaUrl,
      },
      secretId,
      secretKey,
    );
    const taskId = createData.TaskId;
    if (taskId === undefined || taskId === null) {
      throw new Error('CreateRecTask 未返回 TaskId');
    }

    for (let attempt = 0; attempt < this._maxPollAttempts; attempt += 1) {
      if (this._pollIntervalMs > 0) await this._sleep(this._pollIntervalMs);
      const statusData = await this._callTencentCommonASR(
        'DescribeTaskStatus',
        { TaskId: taskId },
        secretId,
        secretKey,
      );
      const status = Number(statusData.Status);
      if (status === 2) {
        return cleanTencentRecResult(statusData.Result);
      }
      if (status === 3) {
        throw new Error(String(statusData.ErrorMsg ?? '录音文件识别失败'));
      }
    }
    throw new Error('腾讯云录音文件识别轮询超时');
  }

  private async _transcribeTencentFlash(
    audioBuffer: ArrayBuffer,
    voiceFormat: string,
    engineType: string,
    appId: string,
    secretId: string,
    secretKey: string,
  ): Promise<string> {
    const path = `/asr/flash/v1/${appId}`;
    const queryParams: Record<string, string> = {
      engine_type: engineType,
      secretid: secretId,
      timestamp: String(Math.floor(Date.now() / 1000)),
      voice_format: voiceFormat,
      word_info: '0',
    };
    const queryString = Object.keys(queryParams)
      .sort()
      .map((k) => `${k}=${encodeURIComponent(queryParams[k])}`)
      .join('&');
    const signStr = `POST${TENCENT_FLASH_HOST}${path}?${queryString}`;
    const authorization = bytesToBase64(await hmacBytes('SHA-1', secretKey, signStr));

    const response = await this._transport({
      url: `https://${TENCENT_FLASH_HOST}${path}?${queryString}`,
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/octet-stream',
      },
      data: audioBuffer,
      timeout: 120,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`极速版 ASR HTTP ${response.status}`);
    }
    const payload = JSON.parse(response.text) as {
      code?: number;
      message?: string;
      flash_result?: Array<{ text?: string }>;
    };
    if (payload.code !== 0) {
      throw new Error(`极速版 ASR 错误 (${payload.code}): ${payload.message ?? '未知错误'}`);
    }
    return (payload.flash_result ?? [])
      .map((item) => String(item.text ?? '').trim())
      .filter(Boolean)
      .join(' ')
      .trim();
  }

  private async _transcribeTencent(mediaUrl: string, language: string): Promise<string> {
    const appId = String(this._config.stt_tencent_app_id ?? '').trim();
    const secretId = String(this._config.stt_tencent_secret_id ?? '').trim();
    const secretKey = String(this._config.stt_tencent_secret_key ?? '').trim();
    const engineType =
      String(this._config.stt_tencent_engine_type ?? '').trim() ||
      (language.toLowerCase().startsWith('zh') ? '16k_zh' : '16k_en');

    if (isMp4Url(mediaUrl)) {
      try {
        this._log('       使用腾讯云 CreateRecTask 识别 MP4 视频...');
        return await this._transcribeTencentByUrl(mediaUrl, engineType, secretId, secretKey);
      } catch (err) {
        if (!appId) throw err;
        this._log(
          `       URL 直连识别失败（${err instanceof Error ? err.message : String(err)}），回退本地抽音轨 + 极速版`,
        );
        const mp4Bytes = await this._download(mediaUrl);
        if (!mp4Bytes) {
          this._log('       下载 MP4 失败');
          return '';
        }
        const wavBytes = await this._decodeMp4ToWav(mp4Bytes);
        return await this._transcribeTencentFlash(
          wavBytes,
          'wav',
          engineType,
          appId,
          secretId,
          secretKey,
        );
      }
    }

    if (appId) {
      const audioBytes = await this._download(mediaUrl);
      if (!audioBytes) {
        this._log('       下载音频失败');
        return '';
      }
      return await this._transcribeTencentFlash(
        audioBytes,
        inferFlashVoiceFormat(mediaUrl),
        engineType,
        appId,
        secretId,
        secretKey,
      );
    }

    return await this._transcribeTencentByUrl(mediaUrl, engineType, secretId, secretKey);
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

  get enabled(): boolean {
    const engine = String(this._config.tts_engine ?? 'off');
    if (engine === 'custom') {
      return Boolean(String(this._config.tts_custom_url ?? '').trim());
    }
    if (engine === 'openai') {
      return Boolean(
        baseUrlOf(this._config.tts_base_url) && String(this._config.tts_api_key ?? '').trim(),
      );
    }
    return false;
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

    const debugMode = Boolean(this._config.debug_mode);
    if (debugMode) {
      const preview = value.replace(/\s+/g, ' ').slice(0, 120);
      this._log(
        `       [DEBUG] TTS 请求：url=${url}，model=${model}，voice=${voice}，文本="${preview}"`,
      );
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
        const rawError = decodeErrorText(response);
        const summary = errorSummaryFromText(rawError);
        this._log(
          `       TTS 合成失败（HTTP ${response.status}${summary ? `：${summary}` : ''}）`,
        );
        if (debugMode) {
          const detail = (rawError || '(无响应体)').replace(/\s+/g, ' ').slice(0, 300);
          this._log(
            `       [DEBUG] TTS 失败详情：url=${url}，HTTP ${response.status}，响应=${detail}`,
          );
        }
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
      const msg = error instanceof Error ? error.message : String(error);
      this._log(`       TTS 合成失败：${msg}`);
      if (debugMode) {
        this._log(`       [DEBUG] TTS 失败详情：url=${url}，异常=${msg.slice(0, 200)}`);
      }
      return null;
    }
  }
}
