// 试卷听力音频与阿里云 ASR：DOM 直链优先、material 直链兜底；大体积 WAV 降采样；识别失败日志带安全摘要（纯离线）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import {
  AudioTranscriber,
  downsamplePcmWavTo16kMono,
  type SpeechTransport,
} from '../src/api/speechApi';
import { extractQuizGroupAudioUrlGroups, transcribeQuizGroupAudio } from '../src/solvers/quizAudio';
import type { UserConfig } from '../src/types/models';

const DOM_AUDIO = 'https://ipub.cdn.unipus.cn/af/7ab/msoj/Part%201%20News%20report.mp3';
const MATERIAL_AUDIO = 'https://bucket-125000.cos.ap-beijing.myqcloud.com/answer/abc/Part%201.mp3';

function wavBytes(rate: number, channels: number, seconds: number, bits = 16, format = 1): ArrayBuffer {
  const frames = Math.round(rate * seconds);
  const bytesPerSample = bits / 8;
  const blockAlign = bytesPerSample * channels;
  const dataLen = frames * blockAlign;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) v.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  v.setUint32(4, 36 + dataLen, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, format, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bits, true);
  text(36, 'data');
  v.setUint32(40, dataLen, true);
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < channels; c += 1) {
      const offset = 44 + (f * channels + c) * bytesPerSample;
      if (bits === 16) v.setInt16(offset, c === 0 ? 4000 : 0, true);
      else if (bits === 8) v.setUint8(offset, 188);
      else v.setInt32(offset, 4000, true);
    }
  }
  return buf;
}

function headerOf(bytes: ArrayBuffer) {
  const v = new DataView(bytes);
  return {
    riff: String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3)),
    wave: String.fromCharCode(v.getUint8(8), v.getUint8(9), v.getUint8(10), v.getUint8(11)),
    format: v.getUint16(20, true),
    channels: v.getUint16(22, true),
    sampleRate: v.getUint32(24, true),
    blockAlign: v.getUint16(32, true),
    bits: v.getUint16(34, true),
    dataLen: v.getUint32(40, true),
  };
}

const aliyunConfig: Partial<UserConfig> = {
  stt_enabled: true,
  stt_engine: 'aliyun',
  stt_base_url: '',
  stt_api_key: 'sk-k',
  api_key: 'sk-k',
  base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
};

describe('downsamplePcmWavTo16kMono', () => {
  it('converts 44.1k stereo 16-bit to 16k mono 16-bit with channels averaged', () => {
    const source = wavBytes(44100, 2, 20);
    expect(source.byteLength).toBeGreaterThan(3_000_000);
    const out = downsamplePcmWavTo16kMono(source);
    expect(out).not.toBeNull();
    const head = headerOf(out!);
    expect(head).toMatchObject({ riff: 'RIFF', wave: 'WAVE', format: 1, channels: 1, sampleRate: 16000, bits: 16, blockAlign: 2 });
    expect(head.dataLen).toBe(20 * 16000 * 2);
    expect(out!.byteLength).toBe(44 + head.dataLen);
    const v = new DataView(out!);
    // 左声道 4000、右声道 0 → 混音 2000；时长 20 秒内任意位置的样本都应保持该幅度
    for (const frame of [0, 8000, 100_000, 20 * 16000 - 1]) {
      expect(Math.abs(v.getInt16(44 + frame * 2, true) - 2000)).toBeLessThanOrEqual(1);
    }
  });

  it('returns null for compliant 16k mono, avoids upsampling 8kHz, and rejects non-PCM or non-WAVE data', () => {
    expect(downsamplePcmWavTo16kMono(wavBytes(16000, 1, 1))).toBeNull();

    const eight = downsamplePcmWavTo16kMono(wavBytes(8000, 1, 1, 8));
    expect(eight).not.toBeNull();
    expect(headerOf(eight!)).toMatchObject({ sampleRate: 8000, channels: 1, bits: 16, dataLen: 16000 });

    const stereo16 = downsamplePcmWavTo16kMono(wavBytes(16000, 2, 1, 16));
    expect(stereo16).not.toBeNull();
    expect(headerOf(stereo16!)).toMatchObject({ sampleRate: 16000, channels: 1, bits: 16, dataLen: 32000 });

    expect(downsamplePcmWavTo16kMono(wavBytes(44100, 2, 1, 16, 6))).toBeNull(); // a-law 等压缩格式
    expect(downsamplePcmWavTo16kMono(new Uint8Array([1, 2, 3, 4]).buffer)).toBeNull();
    expect(downsamplePcmWavTo16kMono(wavBytes(44100, 2, 0.01))).toBeNull(); // 不足 0.1 秒
  });
});

describe('aliyun ASR request body', () => {
  it('uploads a large WAV as 16k mono 16-bit instead of the original 44.1k stereo payload', async () => {
    let posted: { format: unknown; bytes: ArrayBuffer } | null = null;
    const transport: SpeechTransport = async (req) => {
      if (req.method === 'GET') return { status: 200, text: '', response: wavBytes(44100, 2, 20) };
      const body = JSON.parse(String(req.data)) as {
        parameters: { format: unknown };
        input: { messages: Array<{ content: Array<{ input_audio: { data: string } }> }> };
      };
      const data = body.input.messages[0].content[0].input_audio.data;
      const decoded = new Uint8Array(Buffer.from(data.split(',')[1], 'base64'));
      posted = { format: body.parameters.format, bytes: decoded.buffer as ArrayBuffer };
      return { status: 200, text: JSON.stringify({ output: { text: 'news report transcript' } }) };
    };
    const tr = new AudioTranscriber(aliyunConfig, { transport });
    const text = await tr.transcribe('https://ipub.cdn.unipus.cn/x/Part%203%20Passage.wav', 'en');

    expect(text).toBe('news report transcript');
    expect(posted).not.toBeNull();
    expect(posted!.format).toBe('wav');
    expect(headerOf(posted!.bytes)).toMatchObject({ sampleRate: 16000, channels: 1, bits: 16 });
    expect(posted!.bytes.byteLength).toBeLessThan(1_000_000);
  });

  it('leaves small compliant WAV/MP3 payloads untouched', async () => {
    const sizes: number[] = [];
    const transport: SpeechTransport = async (req) => {
      if (req.method === 'GET') return { status: 200, text: '', response: wavBytes(16000, 1, 2) };
      const body = JSON.parse(String(req.data));
      sizes.push(Buffer.from(body.input.messages[0].content[0].input_audio.data.split(',')[1], 'base64').byteLength);
      return { status: 200, text: JSON.stringify({ output: { text: 'ok' } }) };
    };
    expect(await new AudioTranscriber(aliyunConfig, { transport }).transcribe('https://ipub.cdn.unipus.cn/x/a.wav', 'en')).toBe('ok');
    expect(sizes).toEqual([44 + 2 * 16000 * 2]);
  });
});

describe('ASR failure diagnostics', () => {
  const transcribeWith = async (transport: SpeechTransport): Promise<string> => {
    const logs: string[] = [];
    const tr = new AudioTranscriber(aliyunConfig, { transport, log: (m) => logs.push(m) });
    const text = await tr.transcribe('https://ipub.cdn.unipus.cn/x/secret-name-audio.wav', 'en');
    expect(text).toBe('');
    return logs.join('\n');
  };

  it('reports the HTTP status of a failed download without the URL', async () => {
    const log = await transcribeWith(async () => ({ status: 404, text: '' }));
    expect(log).toContain('HTTP 404');
    expect(log).toContain('音频下载失败');
    expect(log).not.toContain('http');
  });

  it('classifies a rejected upload by HTTP status and category instead of echoing the response body', async () => {
    const log = await transcribeWith(async (req) =>
      req.method === 'GET'
        ? { status: 200, text: '', response: wavBytes(16000, 1, 1) }
        : {
            status: 400,
            text: JSON.stringify({ message: 'audio too large: size=25000000; see https://dashscope.example/x?token=ABCDEFGHijklmnopqrstuvwxyz' }),
          });
    expect(log).toContain('HTTP 400');
    expect(log).toContain('大小或时长超限');
    expect(log).toContain('上传体积');
    expect(log).not.toContain('https://');
    expect(log).not.toContain('ABCDEFGHijklmnop');
    expect(log).not.toContain('25000000');
  });

  it('reports transport exceptions by type and safe summary', async () => {
    const log = await transcribeWith(async () => {
      throw new Error('Timeout https://bucket.cos.ap-beijing.myqcloud.com/answer/abcdef/file.wav?sign=ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    });
    expect(log).toContain('Error');
    expect(log).toContain('超时');
    expect(log).not.toContain('Timeout https');
    expect(log).not.toContain('https://');
    expect(log).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  });
});

function domOf(html: string) {
  const d = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: 'https://ipub.unipus.cn/learner/testing/exam/x' });
  return { win: d.window as unknown as Window & typeof globalThis, doc: d.window.document as Document };
}

function attachMaterialFiber(el: Element): void {
  const mat = JSON.stringify({ root: { children: [{ type: 'insert-audio', version: 1, mediaFile: { fileUrl: MATERIAL_AUDIO } }] } });
  (el as unknown as Record<string, unknown>)['__reactFiber$mat'] = {
    memoizedProps: { questionId: 'q1' },
    return: { memoizedProps: { questionConfig: { json: { groupType: 'single_choice_group', material: mat } } }, return: null },
  };
}

describe('quiz group audio selection', () => {
  const attrOf = (el: Element | null | undefined, name: string): string => String(el?.getAttribute(name) ?? '').trim();
  const isInlineWordAudio = (el: Element | null | undefined): boolean =>
    Boolean(el && attrOf(el.closest('[data-lexical-node-type="insert-audio"]') ?? el, 'data-media-inline').toLowerCase() === 'true');

  const runTranscribe = (
    group: Element,
    transcribe: ReturnType<typeof vi.fn>,
    sleeps: number[] = [],
    onSleep?: (count: number) => void,
  ) =>
    transcribeQuizGroupAudio(group, {
      transcriber: { enabled: true, transcribe },
      aiClient: { addAudioTranscriptIfNew: vi.fn(() => true) },
      transcribedMediaUrls: new Set<string>(),
      log: () => undefined,
      shouldStop: () => false,
      attrOf,
      isInlineWordAudio,
      sleepFn: async (ms: number) => {
        sleeps.push(ms);
        onSleep?.(sleeps.length);
      },
    });

  it('prefers the DOM <audio> URL and skips the material URL once it succeeds', async () => {
    const { doc } = domOf(`<div id="g"><audio src="${DOM_AUDIO}"></audio><div data-question-id="q1"></div></div>`);
    attachMaterialFiber(doc.querySelector('[data-question-id="q1"]')!);
    const transcribe = vi.fn(async () => 'transcript');
    const done = await runTranscribe(doc.getElementById('g')!, transcribe);
    expect(done).toBe(true);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(DOM_AUDIO, 'en', undefined);
  });

  it('uses the material URL only when no DOM <audio> ever mounts', async () => {
    const { doc } = domOf(`<div id="g"><div data-question-id="q1"></div></div>`);
    attachMaterialFiber(doc.querySelector('[data-question-id="q1"]')!);
    const transcribe = vi.fn(async () => 'transcript');
    const sleeps: number[] = [];
    await runTranscribe(doc.getElementById('g')!, transcribe, sleeps);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(MATERIAL_AUDIO, 'en', undefined);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.length).toBeLessThanOrEqual(20);
  });

  it('waits (bounded) for the player <audio> to mount instead of hitting the unauthorized material host', async () => {
    const { doc } = domOf(`<div id="g"><div data-question-id="q1"></div></div>`);
    const group = doc.getElementById('g')!;
    attachMaterialFiber(doc.querySelector('[data-question-id="q1"]')!);
    const transcribe = vi.fn(async () => 'transcript');
    const sleeps: number[] = [];
    await runTranscribe(group, transcribe, sleeps, (count) => {
      if (count === 3) {
        const audio = doc.createElement('audio');
        audio.setAttribute('src', DOM_AUDIO);
        group.prepend(audio);
      }
    });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(DOM_AUDIO, 'en', undefined);
    expect(sleeps).toHaveLength(3);
    expect(extractQuizGroupAudioUrlGroups(group, { attrOf, isInlineWordAudio }).dom).toEqual([DOM_AUDIO]);
  });
});
