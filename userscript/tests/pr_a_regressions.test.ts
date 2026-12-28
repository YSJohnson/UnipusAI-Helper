// 语音链路全面回归测试：WAV 编解码与 RIFF/WAVE 校验、AbortSignal 与并发早停、decodeAudioData 防 detach、
// 中文分句/混排语言判定、大小写 engine/跨源 Key、TTS 错误归类与音频 URL 协议校验、工作台预设与隐私日志。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AudioTranscriber,
  SpeechSynthesizer,
  detectAliyunLanguageType,
  mp4BufferToWav16k,
  splitTextForAliyunTts,
  type SpeechTransport,
} from '../src/api/speechApi';
import {
  detectAliyunAudioFormat,
  downsamplePcmWavTo16kMono,
  makePcmFmtBytes,
  parseWavChunks,
  writeWavHeader,
} from '../src/api/wavCodec';
import { CONFIG_STORAGE_KEY, DEFAULT_CONFIG, loadConfig, saveConfig, validateConfig } from '../src/core/config';
import { gmSetValue, resetGmMemoryForTest, setGmAdapterForTest, type GmAdapter } from '../src/core/gm';
import { speechKeyTargetUrl } from '../src/core/speechOrigin';
import type { AppRunner, AppSnapshot, RunnerActionResult } from '../src/engine/runner';
import { matchSttPreset, matchTtsPreset } from '../src/ui/speechPresets';
import { WorkbenchUI, validateFormConfig } from '../src/ui/workbench';
import type { UserConfig } from '../src/types/models';

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    target[offset + i] = text.charCodeAt(i);
  }
}

function makeStandardWav(sampleRate: number, channels: number, frames: number, bits = 16, format = 1): ArrayBuffer {
  const bytesPerSample = bits / 8;
  const blockAlign = channels * bytesPerSample;
  const dataLen = frames * blockAlign;
  const fmt = new Uint8Array(16);
  const fmtView = new DataView(fmt.buffer);
  fmtView.setUint16(0, format, true);
  fmtView.setUint16(2, channels, true);
  fmtView.setUint32(4, sampleRate, true);
  fmtView.setUint32(8, sampleRate * blockAlign, true);
  fmtView.setUint16(12, blockAlign, true);
  fmtView.setUint16(14, bits, true);
  const out = new ArrayBuffer(44 + dataLen);
  const offset = writeWavHeader(out, fmt, dataLen);
  const view = new DataView(out);
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < channels; c += 1) {
      const at = offset + (i * channels + c) * bytesPerSample;
      if (format === 3 && bits === 32) {
        view.setFloat32(at, 0.25, true);
      } else if (bits === 16) {
        view.setInt16(at, c === 0 ? (i % 2 === 0 ? 1000 : 5000) : (i % 2 === 0 ? 1000 : 5000), true);
      }
    }
  }
  return out;
}

function makeExtensibleWav(options: {
  subFormatCode: number;
  tailOverride?: number[];
  validBits: number;
  bits?: number;
  frames?: number;
}): ArrayBuffer {
  const bits = options.bits ?? 16;
  const frames = options.frames ?? 1600;
  const blockAlign = bits / 8;
  const dataLen = frames * blockAlign;
  const fmt = new Uint8Array(40);
  const fmtView = new DataView(fmt.buffer);
  fmtView.setUint16(0, 0xfffe, true);
  fmtView.setUint16(2, 1, true);
  fmtView.setUint32(4, 16000, true);
  fmtView.setUint32(8, 16000 * blockAlign, true);
  fmtView.setUint16(12, blockAlign, true);
  fmtView.setUint16(14, bits, true);
  fmtView.setUint16(16, 22, true);
  fmtView.setUint16(18, options.validBits, true);
  fmtView.setUint32(20, 4, true);
  fmtView.setUint16(24, options.subFormatCode, true);
  const tail = options.tailOverride ?? [
    0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00,
    0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
  ];
  fmt.set(tail, 26);
  const out = new ArrayBuffer(20 + fmt.length + 8 + dataLen);
  writeWavHeader(out, fmt, dataLen);
  return out;
}

describe('wavCodec regressions', () => {
  it('detectAliyunAudioFormat never throws RangeError on 0-byte or 1-byte buffers', () => {
    expect(detectAliyunAudioFormat('https://a.example/file', new ArrayBuffer(0))).toBe('mp3');
    expect(detectAliyunAudioFormat('https://a.example/file.wav', new Uint8Array([0xff]).buffer)).toBe('wav');
    expect(detectAliyunAudioFormat('https://a.example/file', new Uint8Array([0xff, 0xfb]).buffer)).toBe('mp3');
  });

  it('detectAliyunAudioFormat requires WAVE signature after RIFF and does not misclassify WebP or AVI as wav', () => {
    const webp = new Uint8Array(12);
    writeAscii(webp, 0, 'RIFF');
    writeAscii(webp, 8, 'WEBP');
    expect(detectAliyunAudioFormat('https://a.example/file', webp.buffer)).not.toBe('wav');

    const avi = new Uint8Array(12);
    writeAscii(avi, 0, 'RIFF');
    writeAscii(avi, 8, 'AVI ');
    expect(detectAliyunAudioFormat('https://a.example/file', avi.buffer)).not.toBe('wav');

    const shortRiff = new Uint8Array(8);
    writeAscii(shortRiff, 0, 'RIFF');
    expect(detectAliyunAudioFormat('https://a.example/file', shortRiff.buffer)).not.toBe('wav');

    const wav = makeStandardWav(16000, 1, 160);
    expect(detectAliyunAudioFormat('https://a.example/file', wav)).toBe('wav');
  });

  it('parses WAV with data chunk placed before fmt chunk', () => {
    const fmt = makePcmFmtBytes(24000, 1, 16);
    const dataLen = 4800 * 2;
    const out = new ArrayBuffer(12 + 8 + dataLen + 8 + fmt.length);
    const bytes = new Uint8Array(out);
    const view = new DataView(out);
    writeAscii(bytes, 0, 'RIFF');
    view.setUint32(4, out.byteLength - 8, true);
    writeAscii(bytes, 8, 'WAVE');
    writeAscii(bytes, 12, 'data');
    view.setUint32(16, dataLen, true);
    const fmtOffset = 20 + dataLen;
    writeAscii(bytes, fmtOffset, 'fmt ');
    view.setUint32(fmtOffset + 4, fmt.length, true);
    bytes.set(fmt, fmtOffset + 8);

    const parsed = parseWavChunks(out);
    expect(parsed).not.toBeNull();
    expect(parsed!.dataBytes.length).toBe(dataLen);
    expect(parsed!.fmtBytes.length).toBe(16);

    const downsampled = downsamplePcmWavTo16kMono(out);
    expect(downsampled).not.toBeNull();
    expect(new DataView(downsampled!).getUint32(24, true)).toBe(16000);
  });

  it('validates WAVE_FORMAT_EXTENSIBLE SubFormat GUID and validBitsPerSample', () => {
    expect(parseWavChunks(makeExtensibleWav({ subFormatCode: 1, validBits: 16 }))).not.toBeNull();
    expect(parseWavChunks(makeExtensibleWav({ subFormatCode: 3, validBits: 16 }))).toBeNull();
    expect(parseWavChunks(makeExtensibleWav({ subFormatCode: 1, validBits: 24, bits: 16 }))).toBeNull();
    expect(parseWavChunks(makeExtensibleWav({ subFormatCode: 1, validBits: 0, bits: 16 }))).toBeNull();
    expect(
      parseWavChunks(
        makeExtensibleWav({
          subFormatCode: 1,
          validBits: 16,
          tailOverride: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
        }),
      ),
    ).toBeNull();
  });

  it('truncates streaming placeholder data chunk before trailing LIST/INFO metadata', () => {
    const fmt = makePcmFmtBytes(16000, 1, 16);
    const pcmLen = 1600 * 2;
    const listBody = new Uint8Array(12);
    writeAscii(listBody, 0, 'INFO');
    writeAscii(listBody, 4, 'ISFT');
    new DataView(listBody.buffer).setUint32(8, 0, true);
    const out = new ArrayBuffer(44 + pcmLen + 8 + listBody.length);
    const bytes = new Uint8Array(out);
    const view = new DataView(out);
    writeAscii(bytes, 0, 'RIFF');
    view.setUint32(4, 0xffffffff, true);
    writeAscii(bytes, 8, 'WAVE');
    writeAscii(bytes, 12, 'fmt ');
    view.setUint32(16, 16, true);
    bytes.set(fmt, 20);
    writeAscii(bytes, 36, 'data');
    view.setUint32(40, 0xffffffff, true);
    const listOffset = 44 + pcmLen;
    writeAscii(bytes, listOffset, 'LIST');
    view.setUint32(listOffset + 4, listBody.length, true);
    bytes.set(listBody, listOffset + 8);

    const parsed = parseWavChunks(out);
    expect(parsed).not.toBeNull();
    expect(parsed!.dataBytes.length).toBe(pcmLen);
  });

  it('rejects IEEE float partial frames and conflicting multiple fmt chunks', () => {
    const floatWav = makeStandardWav(16000, 1, 100, 32, 3);
    expect(parseWavChunks(floatWav)).not.toBeNull();
    const partial = new Uint8Array(floatWav.byteLength + 2);
    partial.set(new Uint8Array(floatWav), 0);
    const pView = new DataView(partial.buffer);
    pView.setUint32(4, partial.byteLength - 8, true);
    pView.setUint32(40, 100 * 4 + 2, true);
    expect(parseWavChunks(partial.buffer)).toBeNull();

    const base = makeStandardWav(16000, 1, 100, 16, 1);
    const extraFmt = makePcmFmtBytes(24000, 1, 16);
    const dup = new ArrayBuffer(base.byteLength + 8 + extraFmt.length);
    const dupBytes = new Uint8Array(dup);
    dupBytes.set(new Uint8Array(base), 0);
    writeAscii(dupBytes, base.byteLength, 'fmt ');
    new DataView(dup).setUint32(base.byteLength + 4, extraFmt.length, true);
    dupBytes.set(extraFmt, base.byteLength + 8);
    new DataView(dup).setUint32(4, dup.byteLength - 8, true);
    expect(parseWavChunks(dup)).toBeNull();
  });

  it('mixes 16kHz stereo down to mono without half=1 averaging blur', () => {
    const stereo = makeStandardWav(16000, 2, 1600, 16, 1);
    const out = downsamplePcmWavTo16kMono(stereo);
    expect(out).not.toBeNull();
    const view = new DataView(out!);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getInt16(44, true)).toBe(1000);
    expect(view.getInt16(46, true)).toBe(5000);
  });
});

describe('speechApi AbortSignal, concurrency, detach, splitting and language detection', () => {
  it('mp4BufferToWav16k slices input buffer so decodeAudioData failure never detaches caller buffer', async () => {
    const g = globalThis as unknown as {
      AudioContext?: unknown;
      OfflineAudioContext?: unknown;
    };
    const prevAudio = g.AudioContext;
    const prevOffline = g.OfflineAudioContext;
    class FakeAudioContext {
      async decodeAudioData(buf: ArrayBuffer): Promise<AudioBuffer> {
        structuredClone(buf, { transfer: [buf] });
        throw new Error('decode failed');
      }
      async close(): Promise<void> {}
    }
    class FakeOfflineAudioContext {}
    g.AudioContext = FakeAudioContext;
    g.OfflineAudioContext = FakeOfflineAudioContext;
    try {
      const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
      await expect(mp4BufferToWav16k(original)).rejects.toThrow('decode failed');
      expect(original.byteLength).toBe(8);
    } finally {
      g.AudioContext = prevAudio;
      g.OfflineAudioContext = prevOffline;
    }
  });

  it('splitTextForAliyunTts splits Chinese punctuation without whitespace', () => {
    const text = '第一句很长的内容。第二句也是完整句子！第三句用于测试问号？第四句继续。';
    expect(splitTextForAliyunTts(text, 20)).toEqual([
      '第一句很长的内容。第二句也是完整句子！',
      '第三句用于测试问号？第四句继续。',
    ]);
    const tight = splitTextForAliyunTts(text, 12);
    expect(tight).toEqual([
      '第一句很长的内容。',
      '第二句也是完整句子！',
      '第三句用于测试问号？',
      '第四句继续。',
    ]);
    expect(tight.join('')).toBe(text);
  });

  it('detectAliyunLanguageType handles mixed Chinese/English robustly', () => {
    expect(detectAliyunLanguageType('Hello world')).toBe('English');
    expect(detectAliyunLanguageType('你好，欢迎使用语音合成。')).toBe('Chinese');
    expect(detectAliyunLanguageType('Please listen to the passage (听力) and answer.')).toBe('English');
    expect(detectAliyunLanguageType('请阅读下面关于 AI 的说明并完成题目。')).toBe('Chinese');
  });

  it('SpeechSynthesizer aborts in-flight sibling workers on fatal failure and treats GET 429/408 as retryable', async () => {
    const wav = makeStandardWav(16000, 1, 1600, 16, 1);
    const abortedSignals: boolean[] = [];
    let postCount = 0;
    const text = `${'sentence '.repeat(70)}end. ${'another '.repeat(80)}end. ${'third '.repeat(80)}end.`;
    const synthFailFast = new SpeechSynthesizer(
      {
        tts_engine: 'aliyun',
        tts_api_key: 'sk-test-ali',
        tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      },
      {
        transport: async (req) => {
          postCount += 1;
          if (postCount === 1) {
            return { status: 401, text: JSON.stringify({ message: 'unauthorized' }) };
          }
          return await new Promise((resolve) => {
            req.signal?.addEventListener('abort', () => {
              abortedSignals.push(true);
              resolve({ status: 500, text: '' });
            }, { once: true });
          });
        },
      },
    );
    expect(await synthFailFast.synthesize(text)).toBeNull();
    expect(abortedSignals.length).toBeGreaterThanOrEqual(1);

    let getAttempts = 0;
    const synthRetryGet = new SpeechSynthesizer(
      {
        tts_engine: 'aliyun',
        tts_api_key: 'sk-test-ali',
        tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      },
      {
        transport: async (req) => {
          if (req.method === 'POST') {
            return { status: 200, text: JSON.stringify({ output: { audio: { url: 'https://oss.example/a.wav' } } }) };
          }
          getAttempts += 1;
          if (getAttempts === 1) return { status: 429, text: '' };
          if (getAttempts === 2) return { status: 408, text: '' };
          return { status: 200, text: '', response: wav };
        },
      },
    );
    expect(await synthRetryGet.synthesize('Hello retry')).not.toBeNull();
    expect(getAttempts).toBe(3);
  });

  it('default gmRequest transport cancels handle when AbortSignal fires and does not retry AbortError', async () => {
    const abortSpy = vi.fn();
    const adapter: GmAdapter = {
      getValue: (_k, f) => f,
      setValue: () => undefined,
      deleteValue: () => undefined,
      listValues: () => [],
      registerMenuCommand: () => undefined,
      pageWindow: () => null,
      request: () => ({ abort: abortSpy }),
    };
    setGmAdapterForTest(adapter);
    try {
      const controller = new AbortController();
      const tr = new AudioTranscriber({
        stt_enabled: true,
        stt_engine: 'aliyun',
        stt_api_key: 'sk-test-ali',
        stt_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      });
      const pending = tr.transcribe('https://ipub.cdn.unipus.cn/a.mp3', 'en', controller.signal);
      controller.abort();
      await expect(pending).resolves.toBe('');
      expect(abortSpy).toHaveBeenCalledTimes(1);
    } finally {
      setGmAdapterForTest(null);
    }
  });

  it('blocks cross-origin main key copy on OpenAI/custom paths at runtime and redacts Tencent fallback logs', async () => {
    const logs: string[] = [];
    const calls: string[] = [];
    const tr = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'openai',
        base_url: 'https://api.deepseek.com/v1',
        api_key: 'sk-shared-secret',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: 'sk-shared-secret',
        stt_model: 'whisper-1',
      },
      {
        log: (m) => logs.push(m),
        transport: async (req) => {
          calls.push(req.url);
          return { status: 200, text: '' };
        },
      },
    );
    expect(await tr.transcribe('https://ipub.cdn.unipus.cn/a.mp3')).toBe('');
    expect(calls).toHaveLength(0);

    const synth = new SpeechSynthesizer(
      {
        tts_engine: 'openai',
        base_url: 'https://api.deepseek.com/v1',
        api_key: 'sk-shared-secret',
        tts_base_url: 'https://api.openai.com/v1',
        tts_api_key: 'sk-shared-secret',
      },
      {
        transport: async (req) => {
          calls.push(req.url);
          return { status: 200, text: '' };
        },
      },
    );
    expect(await synth.synthesize('hello')).toBeNull();
    expect(calls).toHaveLength(0);

    // 腾讯云 URL 直连失败回退日志不泄露 err.message 原文
    const tcLogs: string[] = [];
    const tcTransport: SpeechTransport = async (req) => {
      if (req.headers['X-TC-Action'] === 'CreateRecTask') {
        throw new Error('SECRET_TOKEN_XYZ https://leak.example/foo');
      }
      return { status: 404, text: '' };
    };
    const tcTr = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'tencent',
        stt_tencent_app_id: '123',
        stt_tencent_secret_id: 'id',
        stt_tencent_secret_key: 'key',
      },
      { log: (m) => tcLogs.push(m), transport: tcTransport },
    );
    await tcTr.transcribe('https://cdn.example/video.mp4');
    expect(tcLogs.join('\n')).not.toContain('SECRET_TOKEN_XYZ');
    expect(tcLogs.join('\n')).not.toContain('leak.example');
  });

  it('normalizes uppercase AudioTranscriber engine and aligns OpenAI constructor key rules with runtime', async () => {
    const wav = makeStandardWav(16000, 1, 160);
    const aliyunUrls: string[] = [];
    const aliyunTr = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'ALIYUN' as unknown as UserConfig['stt_engine'],
        stt_base_url: 'https://dashscope.aliyuncs.com/api/v1',
        stt_api_key: 'sk-ali-upper',
      },
      {
        transport: async (req) => {
          if (req.method === 'GET') return { status: 200, text: '', response: wav };
          aliyunUrls.push(req.url);
          return { status: 200, text: JSON.stringify({ output: { text: 'ali-ok' } }) };
        },
      },
    );
    expect(aliyunTr.enabled).toBe(true);
    expect(await aliyunTr.transcribe('https://cdn.example/a.wav')).toBe('ali-ok');
    expect(aliyunUrls[0]).toBe('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');

    const crossOpenAiTr = new AudioTranscriber({
      stt_enabled: true,
      stt_engine: 'OpenAI' as unknown as UserConfig['stt_engine'],
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-shared-cross',
      stt_base_url: 'https://api.openai.com/v1',
      stt_api_key: 'sk-shared-cross',
      stt_model: 'whisper-1',
    });
    expect(crossOpenAiTr.enabled).toBe(false);

    const openaiAuths: string[] = [];
    const openaiUrls: string[] = [];
    const sameOpenAiTr = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'OpenAI' as unknown as UserConfig['stt_engine'],
        base_url: 'https://api.openai.com/v1',
        api_key: 'sk-main-same-origin',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: '',
        stt_model: 'whisper-1',
      },
      {
        transport: async (req) => {
          if (req.method === 'GET') return { status: 200, text: '', response: wav };
          openaiUrls.push(req.url);
          openaiAuths.push(req.headers.Authorization ?? '');
          return { status: 200, text: JSON.stringify({ text: 'oai-ok' }) };
        },
      },
    );
    expect(sameOpenAiTr.enabled).toBe(true);
    expect(await sameOpenAiTr.transcribe('https://cdn.example/b.wav')).toBe('oai-ok');
    expect(openaiUrls[0]).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(openaiAuths).toEqual(['Bearer sk-main-same-origin']);
  });

  it('logs classified speech error details for Aliyun TTS HTTP 429/401 without leaking URL or body', async () => {
    for (const { status, expectedLabel } of [
      { status: 429, expectedLabel: '限流或配额' },
      { status: 401, expectedLabel: '认证或授权失败' },
    ]) {
      const logs: string[] = [];
      const synth = new SpeechSynthesizer(
        {
          tts_engine: 'aliyun',
          tts_api_key: 'sk-test-ali',
          tts_base_url: 'https://dashscope.aliyuncs.com/api/v1?secret=QUERY_SECRET',
        },
        {
          log: (m) => logs.push(m),
          transport: async () => ({
            status,
            text: JSON.stringify({ message: 'RAW_RESPONSE_SECRET https://leak.example/token' }),
          }),
        },
      );
      expect(await synth.synthesize('Hello classify')).toBeNull();
      const joined = logs.join('\n');
      expect(joined).toContain(`HTTP ${status}`);
      expect(joined).toContain(expectedLabel);
      expect(joined).not.toContain('类型=RetryableSpeechError');
      expect(joined).not.toContain('RAW_RESPONSE_SECRET');
      expect(joined).not.toContain('QUERY_SECRET');
      expect(joined).not.toContain('leak.example');
    }
  });

  it('rejects non-http(s) Aliyun TTS audio.url values without issuing a second GET request', async () => {
    for (const badUrl of [
      'file:///etc/passwd',
      'data:audio/wav;base64,UklGRg==',
      'javascript:alert(1)',
    ]) {
      const methods: string[] = [];
      const logs: string[] = [];
      const synth = new SpeechSynthesizer(
        {
          tts_engine: 'aliyun',
          tts_api_key: 'sk-test-ali',
          tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
        },
        {
          log: (m) => logs.push(m),
          transport: async (req) => {
            methods.push(req.method);
            return {
              status: 200,
              text: JSON.stringify({ output: { audio: { url: badUrl } } }),
            };
          },
        },
      );
      expect(await synth.synthesize('Hello protocol')).toBeNull();
      expect(methods).toEqual(['POST']);
      expect(logs.join('\n')).not.toContain(badUrl);
    }
  });
});

describe('speechOrigin & config regressions', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });

  it('normalizes uppercase/mixed-case engine names in speechKeyTargetUrl', () => {
    expect(speechKeyTargetUrl({ stt_engine: 'ALIYUN' }, 'stt')).toBe('https://dashscope.aliyuncs.com/api/v1');
    expect(speechKeyTargetUrl({ stt_engine: 'Tencent' }, 'stt')).toBe('https://asr.tencentcloudapi.com');
    expect(speechKeyTargetUrl({ tts_engine: ' CUSTOM ', tts_custom_url: 'https://gw.example/tts' }, 'tts')).toBe(
      'https://gw.example/tts',
    );
  });

  it('preserves same-origin speech key on main base_url change and clears cross-origin copy when tts_engine=off', () => {
    const prev = saveConfig({
      ...DEFAULT_CONFIG,
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      api_key: 'sk-same-key',
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      stt_api_key: 'sk-same-key',
    });
    const next = saveConfig({ ...prev, base_url: 'https://api.openai.com/v1' }, prev);
    expect(next.api_key).toBe('');
    expect(next.stt_api_key).toBe('sk-same-key');

    gmSetValue(CONFIG_STORAGE_KEY, {
      ...DEFAULT_CONFIG,
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-main-leak',
      tts_engine: 'off',
      tts_custom_url: 'https://other.example/tts',
      tts_api_key: 'sk-main-leak',
    });
    expect(loadConfig().tts_api_key).toBe('');
  });
});

describe('speechPresets & workbench regressions', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });

  it('matches OpenAI/SiliconFlow/Groq strictly by hostname, never subpath or fake suffix', () => {
    expect(matchSttPreset({ stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://proxy.example/api.openai.com/v1' })).toBe('cloud_custom');
    expect(matchSttPreset({ stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://api.openai.com.evil.example/v1' })).toBe('cloud_custom');
    expect(matchSttPreset({ stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://api.openai.com/v1' })).toBe('cloud_openai');
    expect(matchTtsPreset({ tts_engine: 'openai', tts_base_url: 'https://evil.example/?next=api.siliconflow.cn' })).toBe('cloud_openai_custom');
    expect(matchTtsPreset({ tts_engine: 'openai', tts_base_url: 'https://api.siliconflow.cn/v1' })).toBe('cloud_siliconflow');
  });

  it('validateFormConfig rejects userinfo, query strings and empty custom TTS URL', () => {
    expect(validateFormConfig({ ...DEFAULT_CONFIG, base_url: 'https://user:pass@api.openai.com/v1' })).toContain('用户名或密码');
    expect(validateFormConfig({ ...DEFAULT_CONFIG, stt_base_url: 'https://dashscope.aliyuncs.com/api/v1?foo=bar' })).toContain('查询参数');
    expect(validateFormConfig({ ...DEFAULT_CONFIG, tts_engine: 'custom', tts_custom_url: '' })).toContain('自定义 TTS 地址');
    expect(validateFormConfig({ ...DEFAULT_CONFIG, tts_engine: 'custom', tts_custom_url: 'https://gw.example/tts' })).toBe('');
  });

  it('restores unsaved typed key when accidentally switching cloud_aliyun -> cloud_tencent -> cloud_aliyun', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    });
    const win = dom.window as unknown as Window & typeof globalThis;
    const config = validateConfig({
      ...DEFAULT_CONFIG,
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      stt_api_key: '',
    });
    const snapshot = {
      version: 'test',
      pageKind: 'ucloud_directory',
      status: '就绪',
      busy: false,
      operation: null,
      error: '',
      tasks: [],
      selectedIds: [],
      excludeUngraded: false,
      progress: { completed: 0, total: 0 },
      logs: [],
      config,
      apiConfigured: false,
      apiTesting: false,
      apiStatus: '未检测',
      apiOk: false,
      apiFail: false,
      activeTaskId: '',
      activeTaskTitle: '',
    } as unknown as AppSnapshot;
    const runner = {
      snapshot: () => snapshot,
      subscribe: (listener: (s: AppSnapshot) => void) => {
        listener(snapshot);
        return () => undefined;
      },
      updateConfig: (): RunnerActionResult => ({ ok: true }),
    };
    const ui = new WorkbenchUI({
      win,
      doc: win.document,
      runner: runner as unknown as AppRunner,
      storageKey: `unipus.test.draft.${Math.random()}`,
    });
    const root = ui.shadowRoot!;
    const keyInput = root.querySelector<HTMLInputElement>('[data-field="stt_api_key"]')!;
    const sttPreset = root.querySelector<HTMLSelectElement>('[data-role="stt-preset"]')!;

    keyInput.value = 'sk-unsaved-aliyun-draft';
    keyInput.dispatchEvent(new win.Event('input', { bubbles: true }));

    sttPreset.value = 'cloud_tencent';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(keyInput.value).toBe('');

    sttPreset.value = 'cloud_aliyun';
    sttPreset.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(keyInput.value).toBe('sk-unsaved-aliyun-draft');
    ui.destroy();
  });
});
