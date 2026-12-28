/**
 * 浏览器侧语音能力：
 * - `AudioTranscriber`：下载页面音频 → 上传到 OpenAI 兼容 `/audio/transcriptions`；
 * - `SpeechSynthesizer`：OpenAI 兼容 `/audio/speech` 或自定义 TTS URL。
 *
 * 两者都通过可注入的 transport 工作，Vitest 下无需网络；未配置/失败时返回
 * 空字符串 / null（保留 Python「失败即阻断」的调用方语义）。
 */

import type { LogLevel, UserConfig } from '../types/models';
import { gmRequest } from '../core/gm';
import { ALIYUN_DASHSCOPE_API_BASE, resolveSpeechApiKey } from '../core/speechOrigin';
import {
  WAV_DOWNSAMPLE_MIN_BYTES,
  concatWavBuffers,
  detectAliyunAudioFormat,
  downsamplePcmWavTo16kMono,
  makePcmFmtBytes,
  parseWavChunks,
  writeWavHeader,
} from './wavCodec';

export { parseWavChunks, downsamplePcmWavTo16kMono, concatWavBuffers };

export const ALIYUN_DEFAULT_ASR_MODEL = 'qwen-audio-3.0-asr-flash';
export const ALIYUN_DEFAULT_TTS_MODEL = 'qwen3-tts-flash';
export const ALIYUN_DEFAULT_TTS_VOICE = 'Cherry';

export interface SpeechTransportRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  data?: string | FormData | ArrayBuffer | Blob;
  responseType?: 'text' | 'arraybuffer';
  timeout?: number;
  signal?: AbortSignal;
}

export interface SpeechTransportResponse {
  status: number;
  text: string;
  response?: unknown;
  finalUrl?: string;
  headers?: string | Record<string, string>;
}

export type SpeechTransport = (
  request: SpeechTransportRequest,
) => Promise<SpeechTransportResponse>;

export interface SpeechDeps {
  transport?: SpeechTransport;
  log?: (message: string, level?: LogLevel) => void;
  cache?: Map<string, string>;
  sleepFn?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  decodeMp4ToWav?: (mp4Buffer: ArrayBuffer) => Promise<ArrayBuffer>;
}

export interface SynthDeps {
  transport?: SpeechTransport;
  log?: (message: string, level?: LogLevel) => void;
  cache?: Map<string, ArrayBuffer>;
}

const AUDIO_REFERER = 'https://ucontent.unipus.cn/';

function createAbortError(message = 'The operation was aborted.'): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isRetryableHttpStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

class RetryableSpeechError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'RetryableSpeechError';
    this.retryable = retryable;
  }
}

function sleepWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
  sleepFn?: (delay: number) => Promise<void>,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  if (!sleepFn) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(createAbortError());
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  if (!signal) return sleepFn(ms);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    sleepFn(ms).then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function defaultSpeechTransport(): SpeechTransport {
  return (request) => {
    const signal = request.signal;
    if (signal?.aborted) return Promise.reject(createAbortError());
    return new Promise<SpeechTransportResponse>((resolve, reject) => {
      let settled = false;
      let handle: GmRequestHandle | void | undefined;
      const cleanup = (): void => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finishResolve = (value: SpeechTransportResponse): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (reason: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };
      const onAbort = (): void => {
        try {
          handle?.abort?.();
        } catch {
          // 宿主适配器 abort 异常不影响 reject
        }
        finishReject(createAbortError());
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        handle = gmRequest({
          method: request.method,
          url: request.url,
          headers: request.headers,
          data: request.data,
          timeout: Math.max(1, Math.round((request.timeout ?? 60) * 1000)),
          responseType: request.responseType ?? 'text',
          onload: (response) => {
            const raw = response.response;
            const text =
              typeof response.responseText === 'string'
                ? response.responseText
                : typeof raw === 'string'
                  ? raw
                  : raw === undefined || raw === null
                    ? ''
                    : safeJsonStringify(raw);
            finishResolve({
              status: Number(response.status) || 0,
              text,
              response: raw,
              finalUrl: response.finalUrl,
              headers: response.responseHeaders,
            });
          },
          onerror: (response) => {
            const detail =
              (response && typeof response === 'object' && 'error' in response
                ? String((response as { error?: unknown }).error ?? '')
                : '') || 'network error';
            finishReject(new Error(`GM request failed: ${detail}`));
          },
          ontimeout: () => finishReject(new Error('GM request timeout')),
          onabort: () => finishReject(createAbortError('GM request aborted')),
        });
      } catch (error) {
        finishReject(error instanceof Error ? error : new Error(String(error)));
      }
    });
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

/** 判断 URL 主机名是否指向本机回环或局域网地址（供免 API Key 与错误引导判定）。 */
export function isLocalSpeechUrl(value: unknown): boolean {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      /^127(?:\.\d{1,3}){3}$/.test(host) ||
      /^10(?:\.\d{1,3}){3}$/.test(host) ||
      /^192\.168(?:\.\d{1,3}){2}$/.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * 解析 STT 请求地址：基于 `URL.pathname` 判断是否已包含转写端点，
 * 避免对带 `?` 查询参数的本地地址误拼路径。
 */
export function resolveSttEndpoint(rawBaseUrl: unknown): string {
  const trimmed = String(rawBaseUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/\/(?:audio\/transcriptions|inference|transcribe|asr)$/i.test(cleanPath)) {
      parsed.pathname = cleanPath || '/';
      return parsed.toString();
    }
    parsed.pathname = `${cleanPath}/audio/transcriptions`;
    return parsed.toString();
  } catch {
    const base = baseUrlOf(trimmed);
    return /\/(?:audio\/transcriptions|inference|transcribe|asr)$/i.test(base)
      ? base
      : `${base}/audio/transcriptions`;
  }
}

/**
 * 解析 TTS 请求地址：基于 `URL.pathname` 判断是否已包含 `/audio/speech`，
 * 兼容带 `?` 查询参数的本地地址。
 */
export function resolveTtsEndpoint(rawBaseUrl: unknown): string {
  const trimmed = String(rawBaseUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/\/audio\/speech$/i.test(cleanPath)) {
      parsed.pathname = cleanPath || '/';
      return parsed.toString();
    }
    parsed.pathname = `${cleanPath}/audio/speech`;
    return parsed.toString();
  } catch {
    const base = baseUrlOf(trimmed);
    return /\/audio\/speech$/i.test(base) ? base : `${base}/audio/speech`;
  }
}

const OPENAI_AUDIO_FORMATS: Record<string, { filename: string; mime: string }> = {
  wav: { filename: 'audio.wav', mime: 'audio/wav' },
  mp3: { filename: 'audio.mp3', mime: 'audio/mpeg' },
  m4a: { filename: 'audio.m4a', mime: 'audio/mp4' },
  ogg: { filename: 'audio.ogg', mime: 'audio/ogg' },
  opus: { filename: 'audio.ogg', mime: 'audio/ogg' },
  aac: { filename: 'audio.aac', mime: 'audio/aac' },
  flac: { filename: 'audio.flac', mime: 'audio/flac' },
  webm: { filename: 'audio.webm', mime: 'audio/webm' },
};

/** 按音频 URL 后缀推断 OpenAI / 本地 STT 上传文件名与 MIME（独立于腾讯云格式白名单）。 */
export function inferAudioUploadMeta(url: string): { filename: string; mime: string } {
  let pathPart = String(url ?? '');
  try {
    pathPart = new URL(pathPart).pathname;
  } catch {
    pathPart = pathPart.split(/[?#]/)[0];
  }
  const match = pathPart.match(/\.([a-z0-9]+)$/i);
  const ext = match ? match[1].toLowerCase() : '';
  return OPENAI_AUDIO_FORMATS[ext] ?? { filename: 'audio.mp3', mime: 'audio/mpeg' };
}

/** 从响应头字符串或键值对象中提取小写的 `Content-Type` 媒体类型。 */
export function extractContentType(headers: SpeechTransportResponse['headers']): string {
  if (!headers) return '';
  if (typeof headers === 'string') {
    const match = headers.match(/^content-type\s*:\s*([^\r\n;]+)/im);
    return match ? match[1].trim().toLowerCase() : '';
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'content-type' && typeof value === 'string') {
      return value.split(';')[0].trim().toLowerCase();
    }
  }
  return '';
}

function isNonAudioContentType(contentType: string): boolean {
  return (
    contentType === 'application/json' ||
    contentType.endsWith('+json') ||
    contentType.startsWith('text/')
  );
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

function pickErrorMessage(value: unknown, depth = 0): string {
  if (depth > 5) return '';
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['message', 'detail']) {
    if (typeof record[key] === 'string' && String(record[key]).trim()) {
      return String(record[key]).trim();
    }
  }
  return pickErrorMessage(record.error, depth + 1);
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
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    const slice = arr.subarray(i, Math.min(arr.length, i + step));
    binary += String.fromCharCode.apply(null, slice as unknown as number[]);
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

// --------------------------------------------------------------------------- //
// 阿里云百炼（DashScope）原生多模态接口：TTS 返回 audio.url，ASR 收 base64 Data URI
// --------------------------------------------------------------------------- //

function dashscopeGenerationUrl(rawBase: unknown): string {
  const cleaned = String(rawBase ?? '').trim().split(/[?#]/)[0];
  const raw = baseUrlOf(cleaned) || ALIYUN_DASHSCOPE_API_BASE;
  const root = raw
    .replace(/\/services\/aigc\/multimodal-generation\/generation$/i, '')
    .replace(/\/compatible-mode\/v1$/i, '')
    .replace(/\/api\/v1$/i, '');
  return `${root}/api/v1/services/aigc/multimodal-generation/generation`;
}

/** 阿里云语音 Key：专用 Key 优先；主 api_key 仅在主 base_url 与实际请求目标同源时回退。 */
function resolveAliyunApiKey(
  dedicatedKey: unknown,
  mainKey: unknown,
  mainBaseUrl: unknown,
  configuredBaseUrl: unknown,
): string {
  return resolveSpeechApiKey({
    dedicatedKey,
    mainKey,
    mainBaseUrl,
    targetBaseUrl: dashscopeGenerationUrl(configuredBaseUrl),
  });
}

/**
 * 识别失败原因归类：只输出固定类别、HTTP 状态码与上传体积，绝不带入异常原文
 * （异常文本可能含签名 URL、响应体等），在满足隐私要求的同时仍能定位失败环节。
 */
function classifySpeechError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const labels: string[] = [];
  const status = raw.match(/HTTP\s*(\d{3})/i);
  if (status) labels.push(`HTTP ${status[1]}`);
  const size = raw.match(/音频=(\d+)KB/);
  if (size) labels.push(`上传体积 ${size[1]}KB`);
  const rules: Array<[RegExp, string]> = [
    [/too large|size|exceed|limit|超过|过大|大小|时长/i, '大小或时长超限'],
    [/format|unsupported|decode|格式|不支持|无效|损坏|过短/i, '格式不支持或数据无效'],
    [/timeout|timed out|超时/i, '超时'],
    [/429|rate.?limit|throttl|quota|限流|配额|繁忙/i, '限流或配额'],
    [/401|403|unauthori[sz]ed|forbidden|api.?key|认证|授权|密钥/i, '认证或授权失败'],
    [/failed to fetch|network|ECONN|ENOTFOUND|offline|网络|连接/i, '网络或连接失败'],
    [/下载|download/i, '音频下载失败'],
  ];
  for (const [pattern, label] of rules) {
    if (labels.length >= 3) break;
    if (pattern.test(raw)) labels.push(label);
  }
  return labels.join('，');
}

export function detectAliyunLanguageType(text: string): 'Chinese' | 'English' {
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinChars = (text.match(/[A-Za-z]/g) ?? []).length;
  if (cjkCount === 0) return 'English';
  if (latinChars === 0) return 'Chinese';
  return cjkCount >= 2 && cjkCount * 2 >= latinChars ? 'Chinese' : 'English';
}

export function splitTextForAliyunTts(text: string, maxChars = 550): string[] {
  if (text.length <= maxChars) return [text];
  // 英文句末需跟空白，中文句末标点与换行可直接切分
  const sentences = text.split(/(?<=[.!?])\s+|(?<=[。！？\n])/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      let start = 0;
      while (start < sentence.length) {
        let end = Math.min(start + maxChars, sentence.length);
        if (end < sentence.length) {
          const tailCode = sentence.charCodeAt(end - 1);
          if (tailCode >= 0xd800 && tailCode <= 0xdbff && end - 1 > start) end -= 1;
        }
        chunks.push(sentence.slice(start, end));
        start = end;
      }
      continue;
    }
    const sep = current && !/[。！？\n]$/.test(current) ? ' ' : '';
    if (current && current.length + sep.length + sentence.length > maxChars) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current}${sep}${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [text.slice(0, maxChars)];
}

async function runWithRetryAndConcurrency<T, R>(
  items: readonly T[],
  options: {
    concurrency: number;
    maxAttempts: number;
    retryDelayMs: (attempt: number) => number;
    signal?: AbortSignal;
    sleepFn?: (ms: number) => Promise<void>;
    task: (item: T, signal: AbortSignal) => Promise<R>;
  },
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (!items.length) return results;

  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort(options.signal?.reason ?? createAbortError());
  };
  if (options.signal) {
    if (options.signal.aborted) {
      throw createAbortError();
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let nextIdx = 0;
  let firstError: unknown;
  let hasError = false;

  const runItem = async (item: T): Promise<R> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < options.maxAttempts; attempt += 1) {
      if (controller.signal.aborted) throw createAbortError();
      try {
        return await options.task(item, controller.signal);
      } catch (err) {
        lastErr = err;
        // AbortError 绝不重试；仅非 AbortError 且非明确不可重试的错误才重试
        if (isAbortError(err) || controller.signal.aborted) throw err;
        const retryable = err instanceof RetryableSpeechError ? err.retryable : true;
        if (!retryable || attempt === options.maxAttempts - 1) throw err;
        await sleepWithSignal(options.retryDelayMs(attempt), controller.signal, options.sleepFn);
      }
    }
    throw lastErr;
  };

  const worker = async (): Promise<void> => {
    while (!hasError && !controller.signal.aborted && nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      try {
        results[idx] = await runItem(items[idx]);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
          controller.abort(err);
        }
        return;
      }
    }
  };

  try {
    const workerCount = Math.min(Math.max(1, options.concurrency), items.length);
    await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    if (hasError) throw firstError;
    if (options.signal?.aborted) throw createAbortError();
    return results;
  } finally {
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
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
    // 拷贝缓冲避免 decodeAudioData 失败时将调用方原 ArrayBuffer detach 为 0 字节
    decoded = await audioCtx.decodeAudioData(mp4Buffer.slice(0));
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

  const dataLen = samples.length * 2;
  const wavBuffer = new ArrayBuffer(44 + dataLen);
  const dataOffset = writeWavHeader(wavBuffer, makePcmFmtBytes(targetRate, 1, 16), dataLen);
  const view = new DataView(wavBuffer);

  let offset = dataOffset;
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
  private readonly _log: (message: string, level?: LogLevel) => void;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _pollIntervalMs: number;
  private readonly _maxPollAttempts: number;
  private readonly _decodeMp4ToWav: (mp4Buffer: ArrayBuffer) => Promise<ArrayBuffer>;
  private _lastDownloadStatus = 0;

  constructor(config: Partial<UserConfig>, deps: SpeechDeps = {}) {
    this._config = config;
    this._transport = deps.transport ?? defaultSpeechTransport();
    this._log = deps.log ?? (() => undefined);
    this.transcriptCache = deps.cache ?? new Map<string, string>();
    this._sleep = deps.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._pollIntervalMs = deps.pollIntervalMs ?? 2000;
    this._maxPollAttempts = deps.maxPollAttempts ?? 90;
    this._decodeMp4ToWav = deps.decodeMp4ToWav ?? mp4BufferToWav16k;

    const engine = String(config.stt_engine || 'openai').trim().toLowerCase();
    const base = baseUrlOf(config.stt_base_url);
    if (engine === 'tencent') {
      this.enabled = Boolean(
        config.stt_enabled &&
          String(config.stt_tencent_secret_id ?? '').trim() &&
          String(config.stt_tencent_secret_key ?? '').trim(),
      );
    } else if (engine === 'aliyun') {
      this.enabled = Boolean(
        config.stt_enabled &&
          resolveAliyunApiKey(
            config.stt_api_key,
            config.api_key,
            config.base_url,
            config.stt_base_url,
          ),
      );
    } else if (engine === 'local' || isLocalSpeechUrl(base)) {
      this.enabled = Boolean(config.stt_enabled && base);
    } else {
      this.enabled = Boolean(
        config.stt_enabled &&
          base &&
          resolveSpeechApiKey({
            dedicatedKey: config.stt_api_key,
            mainKey: config.api_key,
            mainBaseUrl: config.base_url,
            targetBaseUrl: resolveSttEndpoint(config.stt_base_url),
          }) &&
          String(config.stt_model ?? '').trim(),
      );
    }
  }

  clearCache(): void {
    this.transcriptCache.clear();
  }

  private _cacheKey(audioUrl: string): string {
    let raw = String(audioUrl ?? '').trim();
    if (raw.startsWith('//')) raw = `https:${raw}`;
    return raw.split('#')[0];
  }

  private async _download(url: string, signal?: AbortSignal): Promise<ArrayBuffer | null> {
    this._lastDownloadStatus = 0;
    const response = await this._transport({
      url,
      method: 'GET',
      headers: { Referer: AUDIO_REFERER },
      responseType: 'arraybuffer',
      timeout: 30,
      signal,
    });
    this._lastDownloadStatus = response.status;
    if (response.status < 200 || response.status >= 300) return null;
    return toArrayBuffer(response.response);
  }

  private _buildFormData(
    bytes: ArrayBuffer,
    language: string,
    filename = 'audio.mp3',
    mime = 'audio/mpeg',
  ): FormData {
    if (typeof FormData === 'undefined') {
      throw new Error('当前环境不支持 multipart/form-data');
    }
    const form = new FormData();
    const model = String(this._config.stt_model ?? '').trim();
    if (model) form.append('model', model);
    form.append('language', language || 'en');
    if ((this._config.stt_engine ?? 'openai') === 'local') {
      form.append('response_format', 'json');
    }
    const blob =
      typeof Blob !== 'undefined'
        ? new Blob([bytes], { type: mime })
        : (bytes as unknown as Blob);
    form.append('file', blob, filename);
    return form;
  }

  /** 未启用/失败 → `''`（调用方据此阻断提交），成功 → 文本并写缓存。 */
  async transcribe(audioUrl: string, language = 'en', signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      this._log('       识别已取消');
      return '';
    }
    const key = this._cacheKey(audioUrl);
    if (key && this.transcriptCache.has(key)) {
      this._log('音频转写命中缓存', 'debug');
      return this.transcriptCache.get(key) ?? '';
    }
    if (!this.enabled) {
      this._log('未启用音频转写（请检查 STT 配置）', 'warning');
      return '';
    }

    try {
      const engine = String(this._config.stt_engine || 'openai').trim().toLowerCase();
      const text =
        engine === 'tencent'
          ? await this._transcribeTencent(key, language, signal)
          : engine === 'aliyun'
            ? await this._transcribeAliyun(key, signal)
            : await this._transcribeOpenAI(key, language, signal);

      if (!text) {
        this._log('音频转写结果为空', 'warning');
        return '';
      }
      if (key) this.transcriptCache.set(key, text);
      this._log(`音频转写完成（${text.length} 字）`, 'info');
      this._log(`音频识别结果：${text}`, 'debug');
      return text;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        this._log('音频识别已取消', 'info');
        return '';
      }
      // 带上可排查的原因归类（HTTP 状态 / 接口返回原因的类别），不输出异常原文
      const kind = error instanceof Error ? error.name : typeof error;
      const reason = classifySpeechError(error);
      this._log(`音频识别失败（${kind}${reason ? `：${reason}` : ''}）`, 'error');
      return '';
    }
  }

  private async _transcribeAliyun(key: string, signal?: AbortSignal): Promise<string> {
    const apiKey = resolveAliyunApiKey(
      this._config.stt_api_key,
      this._config.api_key,
      this._config.base_url,
      this._config.stt_base_url,
    );
    if (!apiKey) throw new Error('阿里云 STT 缺少 API Key');
    let bytes = await this._download(key, signal);
    if (!bytes || bytes.byteLength < 4) {
      const status = this._lastDownloadStatus;
      throw new Error(`下载音频过短或失败${status ? `（HTTP ${status}）` : '（传输失败或超时）'}`);
    }
    let format = detectAliyunAudioFormat(key, bytes);
    if (format !== 'mp3' && format !== 'wav') {
      const originalFormat = format;
      try {
        bytes = await this._decodeMp4ToWav(bytes);
      } catch (convErr) {
        // 失败即阻断：不沿用原格式字节（可能已被解码器分离/截断），也不伪造 audio/wav MIME
        throw new Error(`音频转 WAV 失败（原格式 ${originalFormat}）：${convErr instanceof Error ? convErr.message : String(convErr)}`);
      }
      format = 'wav';
    }
    // 长音频直接上传会被接口拒绝，先降采样为 16k 单声道 16bit；
    // PCM 用纯 JS 处理，非 PCM 压缩格式再交给 WebAudio 解码兜底。
    if (format === 'wav' && bytes.byteLength > WAV_DOWNSAMPLE_MIN_BYTES) {
      const slim = downsamplePcmWavTo16kMono(bytes);
      if (slim) {
        bytes = slim;
        this._log(`       音频已降采样为 16k 单声道（约 ${Math.round(bytes.byteLength / 1024)} KB）`);
      } else {
        try {
          const decoded = await this._decodeMp4ToWav(bytes);
          if (decoded && decoded.byteLength > 44 && decoded.byteLength < bytes.byteLength) {
            bytes = decoded;
            this._log(`       音频已转码为 16k 单声道（约 ${Math.round(bytes.byteLength / 1024)} KB）`);
          }
        } catch { /* 解码不可用时保持原字节 */ }
      }
    }
    // 转换结果与原始 wav 统一做结构校验（兼容已知流式占位头；拒绝过短/非 WAVE/截断/半帧）
    if (format === 'wav' && !parseWavChunks(bytes)) {
      throw new Error('阿里云 ASR WAV 数据无效、过短或已截断');
    }
    const audioMime = format === 'mp3' ? 'audio/mpeg' : 'audio/wav';
    const rawModel = String(this._config.stt_model ?? '').trim();
    const model = ['', 'whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe'].includes(rawModel)
      ? ALIYUN_DEFAULT_ASR_MODEL
      : rawModel;
    const body = {
      model,
      input: {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: { data: `data:${audioMime};base64,${bytesToBase64(bytes)}` },
              },
            ],
          },
        ],
      },
      parameters: { format },
    };
    const response = await this._transport({
      url: dashscopeGenerationUrl(this._config.stt_base_url),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(apiKey),
        'X-DashScope-SSE': 'disable',
      },
      data: JSON.stringify(body),
      responseType: 'text',
      timeout: 120,
      signal,
    });
    if (response.status < 200 || response.status >= 300) {
      const rawError = decodeErrorText(response);
      const summary = errorSummaryFromText(rawError);
      throw new Error(`阿里云 ASR HTTP ${response.status}（音频=${Math.round(bytes.byteLength / 1024)}KB）${summary ? `：${summary}` : ''}`);
    }
    const payload = JSON.parse(response.text || '{}') as {
      text?: unknown;
      output?: {
        text?: unknown;
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      sentence?: { text?: unknown };
      message?: unknown;
    };
    const raw = payload.output?.text ?? payload.text ?? payload.sentence?.text;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    const content = payload.output?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      const joined = content
        .map((item) =>
          typeof item === 'string'
            ? item
            : item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
              ? String((item as { text: string }).text)
              : '',
        )
        .join('');
      if (joined.trim()) return joined.trim();
    }
    return typeof raw === 'string' ? raw.trim() : '';
  }

  private async _transcribeOpenAI(key: string, language: string, signal?: AbortSignal): Promise<string> {
    const endpoint = resolveSttEndpoint(this._config.stt_base_url);
    if (!endpoint) return '';
    const engine = String(this._config.stt_engine ?? 'openai').trim().toLowerCase();
    const isLocal = engine === 'local' || isLocalSpeechUrl(endpoint);
    const dedicatedKey = String(this._config.stt_api_key ?? '').trim();
    const apiKey = isLocal
      ? (dedicatedKey
          ? resolveSpeechApiKey({
              dedicatedKey,
              mainKey: this._config.api_key,
              mainBaseUrl: this._config.base_url,
              targetBaseUrl: endpoint,
            })
          : '')
      : resolveSpeechApiKey({
          dedicatedKey,
          mainKey: this._config.api_key,
          mainBaseUrl: this._config.base_url,
          targetBaseUrl: endpoint,
        });
    if (!isLocal && !apiKey) {
      this._log('识别失败（认证或授权失败：STT Key 未配置或与主接口跨源）', 'error');
      return '';
    }
    let bytes = await this._download(key, signal);
    if (!bytes) {
      this._log('下载音频失败', 'error');
      return '';
    }
    let filename = 'audio.mp3';
    let mime = 'audio/mpeg';
    if (isMp4Url(key)) {
      try {
        bytes = await this._decodeMp4ToWav(bytes);
        filename = 'audio.wav';
        mime = 'audio/wav';
      } catch {
        filename = 'audio.mp4';
        mime = 'video/mp4';
      }
    } else {
      ({ filename, mime } = inferAudioUploadMeta(key));
    }

    const form = this._buildFormData(bytes, language, filename, mime);
    let response: SpeechTransportResponse;
    try {
      response = await this._transport({
        url: endpoint,
        method: 'POST',
        headers: authHeaders(apiKey),
        data: form,
        timeout: 120,
        signal,
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      const kind = error instanceof Error ? error.name : typeof error;
      const reason = classifySpeechError(error);
      const localHint = isLocalSpeechUrl(endpoint)
        ? '（请检查本地 STT 服务是否已启动且端口可访问）'
        : '';
      this._log(`识别失败（${kind}${reason ? `：${reason}` : ''}）${localHint}`, 'error');
      return '';
    }
    if (response.status < 200 || response.status >= 300) {
      this._log(`识别失败（HTTP ${response.status}）`, 'error');
      return '';
    }
    const rawText = String(response.text ?? '').trim();
    if (!rawText) return '';
    try {
      const payload = JSON.parse(rawText) as {
        text?: unknown;
        transcription?: unknown;
        result?: unknown;
        data?: { text?: unknown };
      };
      const raw =
        typeof payload === 'string'
          ? payload
          : payload?.text ?? payload?.transcription ?? payload?.result ?? payload?.data?.text;
      return typeof raw === 'string' ? raw.trim() : '';
    } catch {
      if (!/^[<{[]/.test(rawText)) return rawText;
      this._log('识别失败（响应不是 JSON）', 'error');
      return '';
    }
  }

  private async _callTencentCommonASR(
    action: string,
    payloadObj: Record<string, unknown>,
    secretId: string,
    secretKey: string,
    signal?: AbortSignal,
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
      signal,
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
    signal?: AbortSignal,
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
      signal,
    );
    const taskId = createData.TaskId;
    if (taskId === undefined || taskId === null) {
      throw new Error('CreateRecTask 未返回 TaskId');
    }

    for (let attempt = 0; attempt < this._maxPollAttempts; attempt += 1) {
      if (this._pollIntervalMs > 0) {
        await sleepWithSignal(this._pollIntervalMs, signal, this._sleep);
      }
      const statusData = await this._callTencentCommonASR(
        'DescribeTaskStatus',
        { TaskId: taskId },
        secretId,
        secretKey,
        signal,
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
    signal?: AbortSignal,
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
      signal,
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

  private async _transcribeTencent(mediaUrl: string, language: string, signal?: AbortSignal): Promise<string> {
    const appId = String(this._config.stt_tencent_app_id ?? '').trim();
    const secretId = String(this._config.stt_tencent_secret_id ?? '').trim();
    const secretKey = String(this._config.stt_tencent_secret_key ?? '').trim();
    const engineType =
      String(this._config.stt_tencent_engine_type ?? '').trim() ||
      (language.toLowerCase().startsWith('zh') ? '16k_zh' : '16k_en');

    if (isMp4Url(mediaUrl)) {
      try {
        this._log('正在使用腾讯云识别视频音轨…', 'info');
        this._log('使用腾讯云 CreateRecTask 识别 MP4 视频...', 'debug');
        return await this._transcribeTencentByUrl(mediaUrl, engineType, secretId, secretKey, signal);
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || !appId) throw err;
        const kind = err instanceof Error ? err.name : typeof err;
        const reason = classifySpeechError(err);
        this._log('视频直连识别失败，改用本地提取音轨重试', 'warning');
        this._log(
          `URL 直连识别失败（${kind}${reason ? `：${reason}` : ''}），回退本地抽音轨 + 极速版`,
          'debug',
        );
        const mp4Bytes = await this._download(mediaUrl, signal);
        if (!mp4Bytes) {
          this._log('下载视频失败', 'error');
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
          signal,
        );
      }
    }

    if (appId) {
      const audioBytes = await this._download(mediaUrl, signal);
      if (!audioBytes) {
        this._log('下载音频失败', 'error');
        return '';
      }
      return await this._transcribeTencentFlash(
        audioBytes,
        inferFlashVoiceFormat(mediaUrl),
        engineType,
        appId,
        secretId,
        secretKey,
        signal,
      );
    }

    return await this._transcribeTencentByUrl(mediaUrl, engineType, secretId, secretKey, signal);
  }
}

export interface SpeechSynthesizeOptions {
  voice?: string;
  model?: string;
  signal?: AbortSignal;
}

export class SpeechSynthesizer {
  static readonly CACHE_LIMIT = 16;
  readonly cache: Map<string, ArrayBuffer>;
  private readonly _config: Partial<UserConfig>;
  private readonly _transport: SpeechTransport;
  private readonly _log: (message: string, level?: LogLevel) => void;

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
    const engine = String(this._config.tts_engine ?? 'off').trim().toLowerCase();
    if (engine === 'custom') {
      return Boolean(String(this._config.tts_custom_url ?? '').trim());
    }
    if (engine === 'local') {
      return Boolean(baseUrlOf(this._config.tts_base_url));
    }
    if (engine === 'aliyun') {
      return Boolean(
        resolveAliyunApiKey(
          this._config.tts_api_key,
          this._config.api_key,
          this._config.base_url,
          this._config.tts_base_url,
        ),
      );
    }
    if (engine === 'openai') {
      const base = baseUrlOf(this._config.tts_base_url);
      if (!base) return false;
      if (isLocalSpeechUrl(base)) return true;
      return Boolean(
        resolveSpeechApiKey({
          dedicatedKey: this._config.tts_api_key,
          mainKey: this._config.api_key,
          mainBaseUrl: this._config.base_url,
          targetBaseUrl: resolveTtsEndpoint(this._config.tts_base_url),
        }),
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

  private async _synthesizeAliyunChunk(
    chunk: string,
    params: { url: string; apiKey: string; model: string; voice: string; languageType: 'Chinese' | 'English' },
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    const response = await this._transport({
      url: params.url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(params.apiKey),
      },
      data: JSON.stringify({
        model: params.model,
        input: { text: chunk, voice: params.voice, language_type: params.languageType },
      }),
      responseType: 'text',
      timeout: 120,
      signal,
    });
    if (response.status < 200 || response.status >= 300) {
      const rawError = decodeErrorText(response);
      const summary = errorSummaryFromText(rawError);
      throw new RetryableSpeechError(
        `阿里云 TTS HTTP ${response.status}${summary ? `：${summary}` : ''}`,
        isRetryableHttpStatus(response.status),
      );
    }
    let payload: {
      output?: { audio?: { url?: unknown } };
      message?: unknown;
    };
    try {
      payload = JSON.parse(response.text || '{}');
    } catch {
      throw new RetryableSpeechError('阿里云 TTS 响应解析失败', false);
    }
    const audioUrlRaw = String(payload.output?.audio?.url ?? '').trim();
    if (!audioUrlRaw) {
      throw new RetryableSpeechError(
        `阿里云 TTS 未返回音频地址${payload.message ? `：${String(payload.message)}` : ''}`,
        false,
      );
    }
    let parsedAudioUrl: URL;
    try {
      parsedAudioUrl = new URL(audioUrlRaw);
    } catch {
      throw new RetryableSpeechError('阿里云 TTS 返回的音频地址无效', false);
    }
    if (parsedAudioUrl.protocol !== 'http:' && parsedAudioUrl.protocol !== 'https:') {
      throw new RetryableSpeechError('阿里云 TTS 返回的音频地址协议不受支持', false);
    }
    const audioUrl = audioUrlRaw.replace(/^http:\/\//i, 'https://');
    const audioResp = await this._transport({
      url: audioUrl,
      method: 'GET',
      headers: {},
      responseType: 'arraybuffer',
      timeout: 120,
      signal,
    });
    if (audioResp.status < 200 || audioResp.status >= 300) {
      throw new RetryableSpeechError(
        `下载 TTS 音频失败（HTTP ${audioResp.status}）`,
        isRetryableHttpStatus(audioResp.status),
      );
    }
    const buffer = toArrayBuffer(audioResp.response);
    if (!buffer || buffer.byteLength === 0) throw new Error('TTS 音频下载为空');
    return buffer;
  }

  private async _synthesizeAliyun(
    text: string,
    model: string,
    voice: string,
    signal?: AbortSignal,
  ): Promise<ArrayBuffer> {
    const url = dashscopeGenerationUrl(this._config.tts_base_url);
    const apiKey = resolveSpeechApiKey({
      dedicatedKey: this._config.tts_api_key,
      mainKey: this._config.api_key,
      mainBaseUrl: this._config.base_url,
      targetBaseUrl: url,
    });
    if (!apiKey) throw new Error('阿里云 TTS 缺少 API Key');
    const languageType = detectAliyunLanguageType(text);
    const chunks = splitTextForAliyunTts(text);

    // 并发 3 路合成并保序拼接；任一 worker 不可重试失败或重试耗尽时立即中断其余在途请求
    const buffers = await runWithRetryAndConcurrency(chunks, {
      concurrency: 3,
      maxAttempts: 3,
      retryDelayMs: (attempt) => 400 * (attempt + 1),
      signal,
      task: (chunk, chunkSignal) =>
        this._synthesizeAliyunChunk(chunk, { url, apiKey, model, voice, languageType }, chunkSignal),
    });

    const merged = concatWavBuffers(buffers);
    this._log(`       阿里云 TTS 合成成功（${chunks.length} 段，音色 ${voice}）`);
    return merged;
  }

  /** 未配置/失败 → `null`。 */
  async synthesize(text: string, options: SpeechSynthesizeOptions = {}): Promise<ArrayBuffer | null> {
    const signal = options.signal;
    if (signal?.aborted) {
      this._log('       TTS 合成已取消');
      return null;
    }
    const value = String(text ?? '').trim();
    if (!value) return null;
    const engine = String(this._config.tts_engine ?? 'off').trim().toLowerCase();
    if (engine === 'off') {
      this._log('TTS 已关闭，跳过合成', 'warning');
      return null;
    }

    const rawModel = String(options.model ?? this._config.tts_model ?? '').trim();
    const rawVoice = String(options.voice ?? this._config.tts_voice ?? '').trim();
    const model =
      engine === 'aliyun'
        ? (['', 'tts-1', 'gpt-4o-mini-tts'].includes(rawModel) ? ALIYUN_DEFAULT_TTS_MODEL : rawModel)
        : (rawModel || 'tts-1');
    const voice =
      engine === 'aliyun' && (!rawVoice || rawVoice === 'alloy' || /\s/.test(rawVoice))
        ? ALIYUN_DEFAULT_TTS_VOICE
        : rawVoice || (engine === 'aliyun' ? ALIYUN_DEFAULT_TTS_VOICE : 'alloy');
    const key = this._cacheKey(value, voice, model);
    const cached = this.cache.get(key);
    if (cached) return cached;

    if (engine === 'aliyun') {
      try {
        const buffer = await this._synthesizeAliyun(value, model, voice, signal);
        this._remember(key, buffer);
        return buffer;
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          this._log('       TTS 合成已取消');
          return null;
        }
        const kind = error instanceof Error ? error.name : typeof error;
        const reason = classifySpeechError(error);
        this._log(`       TTS 合成失败（${reason || `类型=${kind}`}）`);
        return null;
      }
    }

    let url = '';
    let body: Record<string, unknown> | null = null;
    let apiKey = '';
    const dedicatedKey = String(this._config.tts_api_key ?? '').trim();
    if (engine === 'custom') {
      url = String(this._config.tts_custom_url ?? '').trim();
      if (!url) {
        this._log('自定义 TTS 地址为空，跳过合成', 'warning');
        return null;
      }
      // 仅检查跨源复制的主 Key 污染；无专用 Key 时保持 custom 网关不带 Authorization 的既有行为
      apiKey = dedicatedKey
        ? resolveSpeechApiKey({
            dedicatedKey,
            mainKey: this._config.api_key,
            mainBaseUrl: this._config.base_url,
            targetBaseUrl: url,
          })
        : '';
      body = { text: value, voice, model };
    } else if (engine === 'openai' || engine === 'local') {
      const base = baseUrlOf(this._config.tts_base_url);
      if (!base) {
        this._log(`${engine === 'local' ? '本地' : 'OpenAI'} TTS 未配置地址，跳过合成`, 'warning');
        return null;
      }
      url = resolveTtsEndpoint(this._config.tts_base_url);
      const isLocal = engine === 'local' || isLocalSpeechUrl(base);
      if (!isLocal) {
        if (!dedicatedKey) {
          this._log('OpenAI TTS 未配置接口地址或密钥，跳过合成', 'warning');
          return null;
        }
        apiKey = resolveSpeechApiKey({
          dedicatedKey,
          mainKey: this._config.api_key,
          mainBaseUrl: this._config.base_url,
          targetBaseUrl: url,
        });
        if (!apiKey) {
          this._log('OpenAI TTS API Key 与主接口跨源冲突，跳过合成', 'warning');
          return null;
        }
      } else {
        apiKey = dedicatedKey
          ? resolveSpeechApiKey({
              dedicatedKey,
              mainKey: this._config.api_key,
              mainBaseUrl: this._config.base_url,
              targetBaseUrl: url,
            })
          : '';
      }
      body = { model, input: value, voice, response_format: 'mp3' };
    } else {
      this._log(`未知 TTS 引擎：${engine}`, 'warning');
      return null;
    }

    const debugMode = Boolean(this._config.debug_mode);
    if (debugMode) {
      this._log(
        `TTS 请求：model=${model}，voice=${voice}，文本长度=${value.length}`,
        'debug',
      );
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...authHeaders(apiKey),
      };
      const response = await this._transport({
        url,
        method: 'POST',
        headers,
        data: JSON.stringify(body),
        responseType: 'arraybuffer',
        timeout: 120,
        signal,
      });
      if (response.status < 200 || response.status >= 300) {
        const rawError = decodeErrorText(response);
        this._log(
          `TTS 合成失败（HTTP ${response.status}，响应长度=${rawError.length}）`,
          'error',
        );
        return null;
      }
      const contentType = extractContentType(response.headers);
      if (isNonAudioContentType(contentType)) {
        const rawError = decodeErrorText(response);
        this._log(
          `TTS 返回非音频内容（${contentType}，响应长度=${rawError.length}）`,
          'error',
        );
        return null;
      }
      const buffer = toArrayBuffer(response.response);
      if (!buffer || buffer.byteLength === 0) {
        this._log('TTS 返回空音频', 'error');
        return null;
      }
      this._remember(key, buffer);
      return buffer;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        this._log('TTS 合成已取消', 'info');
        return null;
      }
      const kind = error instanceof Error ? error.name : typeof error;
      const reason = classifySpeechError(error);
      const localHint = isLocalSpeechUrl(url)
        ? '（请检查本地 TTS 服务是否已启动且端口可访问）'
        : '';
      this._log(`TTS 合成失败（${reason || `类型=${kind}`}）${localHint}`, 'error');
      return null;
    }
  }
}
