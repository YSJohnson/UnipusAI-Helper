import { beforeEach, describe, expect, it } from 'vitest';
import {
  AudioTranscriber,
  SpeechSynthesizer,
  type SpeechTransport,
} from '../src/api/speechApi';
import {
  ALIYUN_DASHSCOPE_API_BASE,
  CONFIG_STORAGE_KEY,
  loadConfig,
  saveConfig,
  validateConfig,
} from '../src/core/config';
import { gmGetValue, gmSetValue, resetGmMemoryForTest } from '../src/core/gm';

function makeRawRiffWav(opts: { fmtLen?: number; blockAlign?: number; bitsPerSample?: number; data: number[] }): ArrayBuffer {
  const fmtLen = opts.fmtLen ?? 16;
  const blockAlign = opts.blockAlign ?? 2;
  const data = Uint8Array.from(opts.data);
  const fmtPad = fmtLen % 2;
  const dataPad = data.length % 2;
  const dataHeaderOffset = 20 + fmtLen + fmtPad;
  const total = dataHeaderOffset + 8 + data.length + dataPad;
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  const write = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, total - 8, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, fmtLen, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 24000, true);
  view.setUint32(28, 24000 * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, opts.bitsPerSample ?? 16, true);
  write(dataHeaderOffset, 'data');
  view.setUint32(dataHeaderOffset + 4, data.length, true);
  new Uint8Array(buf).set(data, dataHeaderOffset + 8);
  return buf;
}

function makeWavPcm18(samples: number, sampleRate = 24000, value = 777): ArrayBuffer {
  const fmtLen = 18;
  const headerSize = 20 + fmtLen + 8;
  const buf = new ArrayBuffer(headerSize + samples * 2);
  const view = new DataView(buf);
  const write = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, headerSize + samples * 2 - 8, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, fmtLen, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint16(36, 0, true);
  write(20 + fmtLen, 'data');
  view.setUint32(24 + fmtLen, samples * 2, true);
  for (let i = 0; i < samples; i += 1) view.setInt16(headerSize + i * 2, value, true);
  return buf;
}

function makeWavPcm(seconds: number, sampleRate = 24000, value = 1000, placeholderSize = false): ArrayBuffer {
  const samples = Math.floor(seconds * sampleRate);
  const buf = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buf);
  const write = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, placeholderSize ? 0x7fffff9b : 36 + samples * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, placeholderSize ? 0x7fffff9b : samples * 2, true);
  for (let i = 0; i < samples; i += 1) view.setInt16(44 + i * 2, value, true);
  return buf;
}

describe('Aliyun DashScope speech integration', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });

  it('synthesizes TTS chunks via multimodal-generation, downloads OSS audio and merges WAV', async () => {
    const calls: Array<{ url: string; method: string; body?: any; headers: Record<string, string> }> = [];
    const transport: SpeechTransport = async (req) => {
      calls.push({
        url: req.url,
        method: req.method,
        body: req.data ? JSON.parse(String(req.data)) : undefined,
        headers: req.headers,
      });
      if (req.method === 'POST') {
        const id = calls.length;
        return {
          status: 200,
          text: JSON.stringify({ output: { audio: { url: `http://oss-cn-beijing.aliyuncs.com/a${id}.wav` } } }),
        };
      }
      return { status: 200, text: '', response: makeWavPcm(1, 24000, req.url.includes('a1') ? 123 : -456, true) };
    };

    const synth = new SpeechSynthesizer(
      {
        tts_engine: 'aliyun',
        tts_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        tts_api_key: 'sk-test-key',
        base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        tts_model: 'qwen3-tts-flash',
        tts_voice: 'xunanchuan _v3.1',
        api_key: 'sk-test-key',
      },
      { transport },
    );

    const longText = `${'Hello world, this is a long oral script sentence. '.repeat(14)}`;
    const result = await synth.synthesize(longText);
    expect(result).not.toBeNull();
    expect(calls.length).toBeGreaterThanOrEqual(4); // 2+ TTS posts + 2+ downloads
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts[0].url).toBe('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
    expect(posts[0].headers.Authorization).toBe('Bearer sk-test-key');
    expect(posts[0].body.input.voice).toBe('Cherry'); // invalid spaced voice normalized
    expect(posts[0].body.input.language_type).toBe('English');
    // downloads must not carry Authorization header and must use https
    const gets = calls.filter((c) => c.method === 'GET');
    expect(gets.every((g) => g.url.startsWith('https://oss'))).toBe(true);
    expect(gets.every((g) => !g.headers.Authorization)).toBe(true);

    // verify merged WAV header & data length = sum of chunks
    const buf = result!;
    const view = new DataView(buf);
    expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(buf.byteLength - 8);
    expect(view.getUint32(40, true)).toBe((gets.length) * 24000 * 2);
    expect(view.getInt16(44, true)).toBe(123);
  });

  it('transcribes via Aliyun ASR with format param and SSE disabled header', async () => {
    const transport: SpeechTransport = async (req) => {
      if (req.method === 'GET') {
        const wav = new Uint8Array(makeWavPcm(0.5));
        // build fake RIFF wav download
        return { status: 200, text: '', response: wav.buffer };
      }
      expect(req.headers['X-DashScope-SSE']).toBe('disable');
      const body = JSON.parse(String(req.data));
      expect(body.parameters.format).toBe('wav');
      expect(body.input.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,')).toBe(true);
      return {
        status: 200,
        text: JSON.stringify({ sentence: { text: 'last only' }, output: { text: 'Full transcript here.' } }),
      };
    };
    const tr = new AudioTranscriber(
      { stt_enabled: true, stt_engine: 'aliyun', stt_base_url: '', stt_api_key: '', api_key: 'sk-k', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', stt_model: 'qwen-audio-3.1-asr-flash' },
      { transport },
    );
    expect(tr.enabled).toBe(true);
    const text = await tr.transcribe('https://ucontent.cdn.unipus.cn/audio/abc.wav');
    expect(text).toBe('Full transcript here.');
  });

  it('loadConfig keeps explicitly configured aliyun engines, models and voices', () => {
    gmSetValue(CONFIG_STORAGE_KEY, {
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-main',
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_model: 'qwen-audio-3.1-asr-flash',
      stt_api_key: 'sk-explicit-stt',
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_model: 'qwen3-tts-flash',
      tts_voice: 'Cherry',
      tts_api_key: 'sk-explicit-tts',
    });
    const cfg = loadConfig();
    expect(cfg.stt_engine).toBe('aliyun');
    expect(cfg.stt_model).toBe('qwen-audio-3.1-asr-flash');
    expect(cfg.tts_engine).toBe('aliyun');
    expect(cfg.tts_model).toBe('qwen3-tts-flash');
    expect(cfg.tts_voice).toBe('Cherry');
    expect(cfg.stt_api_key).toBe('sk-explicit-stt');
    expect(cfg.tts_api_key).toBe('sk-explicit-tts');
  });

  it('loadConfig does not force explicit openai speech engines to aliyun for dashscope base urls', () => {
    gmSetValue(CONFIG_STORAGE_KEY, {
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      api_key: 'sk-test-dash-main',
      stt_enabled: true,
      stt_engine: 'openai',
      stt_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      stt_model: 'custom-asr-model',
      tts_engine: 'openai',
      tts_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      tts_model: 'custom-tts-model',
      tts_voice: 'alloy',
    });
    const cfg = loadConfig();
    expect(cfg.stt_engine).toBe('openai');
    expect(cfg.tts_engine).toBe('openai');
    expect(cfg.stt_model).toBe('custom-asr-model');
    expect(cfg.tts_model).toBe('custom-tts-model');
    expect(cfg.tts_voice).toBe('alloy');
  });

  it('loadConfig cleans historical cross-origin main key copies already stored', () => {
    gmSetValue(CONFIG_STORAGE_KEY, {
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-test-deepseek-main',
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_api_key: 'sk-test-deepseek-main',
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_api_key: 'sk-test-deepseek-main',
    });
    const cfg = loadConfig();
    expect(cfg.stt_api_key).toBe('');
    expect(cfg.tts_api_key).toBe('');
    const stored = gmGetValue<Record<string, unknown>>(CONFIG_STORAGE_KEY, {});
    expect(stored.stt_api_key).toBe('');
    expect(stored.tts_api_key).toBe('');

    // Explicit dedicated speech keys (different from main key) are preserved
    gmSetValue(CONFIG_STORAGE_KEY, {
      ...cfg,
      stt_api_key: 'sk-dedicated-stt',
      tts_api_key: 'sk-dedicated-tts',
    });
    const kept = loadConfig();
    expect(kept.stt_api_key).toBe('sk-dedicated-stt');
    expect(kept.tts_api_key).toBe('sk-dedicated-tts');
  });

  it('saveConfig clears speech key on origin change unless a new key is provided, keeps same-origin', () => {
    const base = saveConfig(validateConfig({
      stt_enabled: true,
      stt_base_url: 'https://api.openai.com/v1',
      stt_api_key: 'sk-test-openai-stt',
      tts_base_url: 'https://api.openai.com/v1',
      tts_api_key: 'sk-test-openai-tts',
    }));
    // Same origin different path: keep
    const sameOrigin = saveConfig({ ...base, stt_base_url: 'https://api.openai.com/v1/' });
    expect(sameOrigin.stt_api_key).toBe('sk-test-openai-stt');

    // Cross-origin address change without key change: clear STT only, leave TTS untouched
    const crossStt = saveConfig({ ...sameOrigin, stt_base_url: 'https://api.groq.com/openai/v1' });
    expect(crossStt.stt_api_key).toBe('');
    expect(crossStt.tts_api_key).toBe('sk-test-openai-tts');

    // Cross-origin address change with a new explicit key: keep new key
    const withNewKey = saveConfig({
      ...crossStt,
      stt_base_url: 'https://api.groq.com/openai/v1',
      stt_api_key: 'sk-groq-new-key',
    });
    expect(withNewKey.stt_api_key).toBe('sk-groq-new-key');
  });

  it('runtime aliyun STT/TTS fallback to main api_key only when main base_url is same origin', async () => {
    const sttCalls: Array<{ url: string; auth?: string }> = [];
    const sttTransport: SpeechTransport = async (req) => {
      sttCalls.push({ url: req.url, auth: req.headers.Authorization });
      return { status: 200, text: '', response: makeWavPcm(0.2) };
    };
    const crossStt = new AudioTranscriber({
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_api_key: '',
      api_key: 'sk-test-deepseek-main',
      base_url: 'https://api.deepseek.com/v1',
    }, { transport: sttTransport });
    expect(crossStt.enabled).toBe(false);
    await expect(crossStt.transcribe('https://ucontent.cdn.unipus.cn/audio/x.wav')).resolves.toBe('');
    expect(sttCalls).toHaveLength(0);

    const ttsCalls: string[] = [];
    const ttsTransport: SpeechTransport = async (req) => {
      ttsCalls.push(`${req.method} ${req.headers.Authorization ?? ''}`);
      return { status: 200, text: '{}' };
    };
    const crossTts = new SpeechSynthesizer({
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_api_key: '',
      api_key: 'sk-test-deepseek-main',
      base_url: 'https://api.deepseek.com/v1',
    }, { transport: ttsTransport });
    await expect(crossTts.synthesize('Hello world')).resolves.toBeNull();
    expect(ttsCalls).toHaveLength(0);

    // Same-origin main key: allowed to fall back and is sent to DashScope
    const sameSttAuths: string[] = [];
    const sameStt = new AudioTranscriber({
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: '',
      stt_api_key: '',
      api_key: 'sk-test-dash-main',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }, {
      transport: async (req) => {
        if (req.method === 'GET') return { status: 200, text: '', response: makeWavPcm(0.2) };
        sameSttAuths.push(String(req.headers.Authorization ?? ''));
        return { status: 200, text: JSON.stringify({ output: { text: 'ok' } }) };
      },
    });
    expect(sameStt.enabled).toBe(true);
    await expect(sameStt.transcribe('https://ucontent.cdn.unipus.cn/audio/x.wav')).resolves.toBe('ok');
    expect(sameSttAuths).toEqual(['Bearer sk-test-dash-main']);

    // Same-origin main key allowed for TTS too
    const ttsAuths: string[] = [];
    const sameTts = new SpeechSynthesizer({
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_api_key: '',
      api_key: 'sk-test-dash-main',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }, {
      transport: async (req) => {
        if (req.method === 'POST') {
          ttsAuths.push(String(req.headers.Authorization ?? ''));
          return { status: 200, text: JSON.stringify({ output: { audio: { url: 'https://oss-cn-beijing.aliyuncs.com/chunk1.wav' } } }) };
        }
        return { status: 200, text: '', response: makeWavPcm(0.2) };
      },
    });
    expect(await sameTts.synthesize('Hello')).not.toBeNull();
    expect(ttsAuths).toEqual(['Bearer sk-test-dash-main']);

    // Explicit dedicated TTS key takes precedence over main key
    ttsAuths.length = 0;
    const dedicatedTts = new SpeechSynthesizer({
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_api_key: 'sk-explicit-tts',
      api_key: 'sk-test-dash-main',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }, {
      transport: async (req) => {
        if (req.method === 'POST') {
          ttsAuths.push(String(req.headers.Authorization ?? ''));
          return { status: 200, text: JSON.stringify({ output: { audio: { url: 'https://oss-cn-beijing.aliyuncs.com/chunk1.wav' } } }) };
        }
        return { status: 200, text: '', response: makeWavPcm(0.2) };
      },
    });
    expect(await dedicatedTts.synthesize('Hello')).not.toBeNull();
    expect(ttsAuths).toEqual(['Bearer sk-explicit-tts']);
  });

  it('resolveSpeechApiKey rejects dedicated key that is a cross-origin copy of main key', async () => {
    const { resolveSpeechApiKey } = await import('../src/core/speechOrigin');
    const target = 'https://dashscope.aliyuncs.com/api/v1';
    // 跨源复制主 Key 到专用字段 → 拒绝
    expect(resolveSpeechApiKey({
      dedicatedKey: 'sk-shared-key', mainKey: 'sk-shared-key',
      mainBaseUrl: 'https://api.deepseek.com/v1', targetBaseUrl: target,
    })).toBe('');
    // 同源相同 → 放行
    expect(resolveSpeechApiKey({
      dedicatedKey: 'sk-shared-key', mainKey: 'sk-shared-key',
      mainBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', targetBaseUrl: target,
    })).toBe('sk-shared-key');
    // 显式独立专用 Key（不同值）跨源仍按专用 Key 放行
    expect(resolveSpeechApiKey({
      dedicatedKey: 'sk-dedicated-only', mainKey: 'sk-main-other',
      mainBaseUrl: 'https://api.deepseek.com/v1', targetBaseUrl: target,
    })).toBe('sk-dedicated-only');
    // 未明确主接口来源时不回退
    expect(resolveSpeechApiKey({
      dedicatedKey: '', mainKey: 'sk-main-dash', mainBaseUrl: '', targetBaseUrl: target,
    })).toBe('');

    // 运行时同样拦截 dedicated===main 跨源副本（不依赖 loadConfig 预清理）
    const ttsAuths: string[] = [];
    const synth = new SpeechSynthesizer({
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_api_key: 'sk-copied-cross',
      api_key: 'sk-copied-cross',
      base_url: 'https://api.deepseek.com/v1',
    }, {
      transport: async (req) => {
        ttsAuths.push(String(req.headers.Authorization ?? ''));
        return { status: 200, text: '{}' };
      },
    });
    await expect(synth.synthesize('Hello')).resolves.toBeNull();
    expect(ttsAuths).toHaveLength(0);
  });

  it('saveConfig(config, previous) uses provided previous and real custom target instead of GM or residual tts_base_url', () => {
    const prev = validateConfig({
      tts_engine: 'custom',
      tts_custom_url: 'https://gw-a.example.com/tts',
      tts_api_key: 'sk-gw-a-key',
      tts_base_url: 'https://api.openai.com/v1',
    });
    // GM 中放另一套配置，确保传入 previous 时以 previous 为准
    gmSetValue(CONFIG_STORAGE_KEY, { ...prev, tts_base_url: 'https://other-gm.example.com/v1' });

    // 从 custom 切到 openai：prev 真实目标是 gw-a，不是残留的 tts_base_url
    const switched = saveConfig({ ...prev, tts_engine: 'openai' }, prev);
    expect(switched.tts_api_key).toBe('');

    // custom 换 custom URL origin 且未换 Key → 清
    const gwChanged = saveConfig({ ...prev, tts_custom_url: 'https://gw-b.example.com/tts' }, prev);
    expect(gwChanged.tts_api_key).toBe('');

    // custom 换 custom URL origin 且同时换 Key → 保留新 Key
    const gwChangedNewKey = saveConfig({
      ...prev, tts_custom_url: 'https://gw-b.example.com/tts', tts_api_key: 'sk-new-b-key',
    }, prev);
    expect(gwChangedNewKey.tts_api_key).toBe('sk-new-b-key');

    // custom 同源不同路径 → 保留
    const gwSameOrigin = saveConfig({ ...prev, tts_custom_url: 'https://gw-a.example.com/tts/v2' }, prev);
    expect(gwSameOrigin.tts_api_key).toBe('sk-gw-a-key');
  });

  it('saveConfig(previous) blocks unchanged main key fallback after manual main base_url origin change', async () => {
    const prev = validateConfig({
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-old-main-key',
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_api_key: '',
      tts_engine: 'aliyun',
      tts_base_url: ALIYUN_DASHSCOPE_API_BASE,
      tts_api_key: 'sk-old-main-key',
    });
    // 手改主 base_url 到百炼 origin，主 Key 沿用旧值未改
    const next = saveConfig({
      ...prev,
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }, prev);
    expect(next.tts_api_key).toBe('');
    // 刷新或再次保存不能恢复旧主密钥的语音回退权限。
    const reloaded = loadConfig();
    expect(new AudioTranscriber(reloaded).enabled).toBe(false);
    expect(saveConfig(reloaded).api_key).toBe('');

    // 运行期回退也被阻断
    const sttCalls: string[] = [];
    const tr = new AudioTranscriber(next, {
      transport: async (req) => {
        sttCalls.push(String(req.headers.Authorization ?? ''));
        return { status: 200, text: '', response: makeWavPcm(0.2) };
      },
    });
    expect(tr.enabled).toBe(false);
    await expect(tr.transcribe('https://ucontent.cdn.unipus.cn/audio/x.wav')).resolves.toBe('');
    expect(sttCalls).toHaveLength(0);

    const ttsCalls: string[] = [];
    const synth = new SpeechSynthesizer(next, {
      transport: async (req) => {
        ttsCalls.push(String(req.headers.Authorization ?? ''));
        return { status: 200, text: '{}' };
      },
    });
    await expect(synth.synthesize('Hello')).resolves.toBeNull();
    expect(ttsCalls).toHaveLength(0);

    // 若同时更换了主 Key 为新百炼 Key → 同源回退正常放行
    const fixed = saveConfig({
      ...next,
      api_key: 'sk-brand-new-dash-key',
    }, next);
    const fixedTr = new AudioTranscriber(fixed, {
      transport: async (req) => {
        if (req.method === 'GET') return { status: 200, text: '', response: makeWavPcm(0.2) };
        sttCalls.push(String(req.headers.Authorization ?? ''));
        return { status: 200, text: JSON.stringify({ output: { text: 'ok' } }) };
      },
    });
    expect(fixedTr.enabled).toBe(true);
    await expect(fixedTr.transcribe('https://ucontent.cdn.unipus.cn/audio/y.wav')).resolves.toBe('ok');
    expect(sttCalls).toEqual(['Bearer sk-brand-new-dash-key']);
  });

  it('aliyun ASR converts non-mp3/wav via injected decoder and fails closed on failure or empty output', async () => {
    const mp4Bytes = new ArrayBuffer(64);
    new DataView(mp4Bytes).setUint32(4, 0x66747970, false); // 'ftyp' -> mp4/m4a
    const convertedWav = makeWavPcm(0.2, 16000, 42);
    const config = {
      stt_enabled: true,
      stt_engine: 'aliyun' as const,
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_api_key: 'sk-test-stt',
      stt_model: 'qwen-audio-3.0-asr-flash',
    };

    // 1) 注入解码器抛错：直接失败返回 ''，绝不把原 m4a/mp4 字节以 audio/wav MIME 发出去
    let postCount = 0;
    let decoderArgBytes = -1;
    const failTr = new AudioTranscriber(config, {
      decodeMp4ToWav: async (buf) => { decoderArgBytes = buf.byteLength; throw new Error('mock decode failure'); },
      transport: async (req) => {
        if (req.method === 'POST') { postCount += 1; return { status: 200, text: '{"output":{"text":"should not"}}' }; }
        return { status: 200, text: '', response: mp4Bytes.slice(0) };
      },
    });
    await expect(failTr.transcribe('https://ucontent.cdn.unipus.cn/a.m4a')).resolves.toBe('');
    expect(decoderArgBytes).toBe(64); // 证明走了注入解码器
    expect(postCount).toBe(0);

    // 2) 注入解码器返回空 ArrayBuffer：同样不发 POST
    postCount = 0;
    const emptyTr = new AudioTranscriber(config, {
      decodeMp4ToWav: async () => new ArrayBuffer(0),
      transport: async (req) => {
        if (req.method === 'POST') { postCount += 1; return { status: 200, text: '{}' }; }
        return { status: 200, text: '', response: mp4Bytes.slice(0) };
      },
    });
    await expect(emptyTr.transcribe('https://ucontent.cdn.unipus.cn/a.mp4')).resolves.toBe('');
    expect(postCount).toBe(0);

    // 3) 正向：注入解码器成功 → format=wav、data:audio/wav 且内容为转换后的 WAV
    let postedData = '';
    let postedFormat = '';
    const okTr = new AudioTranscriber(config, {
      decodeMp4ToWav: async () => convertedWav.slice(0),
      transport: async (req) => {
        if (req.method === 'GET') return { status: 200, text: '', response: mp4Bytes.slice(0) };
        const body = JSON.parse(String(req.data));
        postedFormat = body.parameters.format;
        postedData = body.input.messages[0].content[0].input_audio.data;
        return { status: 200, text: JSON.stringify({ output: { text: 'converted ok' } }) };
      },
    });
    await expect(okTr.transcribe('https://ucontent.cdn.unipus.cn/a.m4a')).resolves.toBe('converted ok');
    expect(postedFormat).toBe('wav');
    expect(postedData.startsWith('data:audio/wav;base64,')).toBe(true);
    const b64 = postedData.slice('data:audio/wav;base64,'.length);
    const decoded = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(Array.from(decoded)).toEqual(Array.from(new Uint8Array(convertedWav)));
  });

  it('aliyun TTS rejects non-WAV, truncated or fmt-mismatched chunks without caching first chunk', async () => {
    const longText = 'Sentence number one for chunking test. '.repeat(40); // >550 chars -> multi chunk
    const makeTransport = (mode: 'mp3chunk' | 'fmtmismatch' | 'ok' | 'truncatedchunk') => {
      let postIdx = 0;
      return (async (req: { method: string; url: string }) => {
        if (req.method === 'POST') {
          postIdx += 1;
          return { status: 200, text: JSON.stringify({ output: { audio: { url: `https://oss-cn-beijing.aliyuncs.com/chunk${postIdx}.wav` } } }) };
        }
        const isSecond = req.url.includes('chunk2');
        if (mode === 'ok' || !isSecond) return { status: 200, text: '', response: makeWavPcm(0.5, 24000, 111) };
        if (mode === 'mp3chunk') return { status: 200, text: '', response: new Uint8Array(64).fill(0x49).buffer };
        if (mode === 'fmtmismatch') return { status: 200, text: '', response: makeWavPcm(0.5, 16000, 222) };
        return { status: 200, text: '', response: makeWavPcm(0.5).slice(0, 100) };
      }) as SpeechTransport;
    };

    for (const mode of ['mp3chunk', 'fmtmismatch', 'truncatedchunk'] as const) {
      const synth = new SpeechSynthesizer(
        { tts_engine: 'aliyun', tts_api_key: 'sk-test-tts' },
        { transport: makeTransport(mode) },
      );
      await expect(synth.synthesize(longText)).resolves.toBeNull();
      expect(synth.size).toBe(0); // 失败结果绝不能进缓存
    }

    // 同一实例失败后再成功：第一次不得污染缓存
    let bad = true;
    const synth = new SpeechSynthesizer(
      { tts_engine: 'aliyun', tts_api_key: 'sk-test-tts' },
      {
        transport: async (req) => {
          if (req.method === 'POST') {
            return { status: 200, text: JSON.stringify({ output: { audio: { url: `https://oss-cn-beijing.aliyuncs.com/${bad ? 'bad' : 'good'}-${Math.random()}.wav` } } }) };
          }
          if (bad && !req.url.includes('good-')) {
            return { status: 200, text: '', response: makeWavPcm(0.5).slice(0, 80) }; // 截断 data
          }
          return { status: 200, text: '', response: makeWavPcm(0.5, 24000, 999, true) };
        },
      },
    );
    await expect(synth.synthesize(longText)).resolves.toBeNull();
    expect(synth.size).toBe(0);
    bad = false;
    const recovered = await synth.synthesize(longText);
    expect(recovered).not.toBeNull();
    expect(synth.size).toBe(1);
  });

  it('aliyun TTS rejects invalid/truncated/empty single-segment WAV and preserves 18-byte fmt layout', async () => {
    const synthWithBytes = (bytes: ArrayBuffer) => new SpeechSynthesizer(
      { tts_engine: 'aliyun', tts_api_key: 'sk-test-tts' },
      {
        transport: async (req) => {
          if (req.method === 'POST') {
            return { status: 200, text: JSON.stringify({ output: { audio: { url: 'https://oss-cn-beijing.aliyuncs.com/single.wav' } } }) };
          }
          return { status: 200, text: '', response: bytes };
        },
      },
    );

    // 单段非 WAV（如 MP3 字节）→ null 且不缓存
    const nonWav = synthWithBytes(new Uint8Array(128).fill(0x55).buffer);
    await expect(nonWav.synthesize('Hello single')).resolves.toBeNull();
    expect(nonWav.size).toBe(0);

    // 单段截断 WAV（声明的 data 长度大于实际剩余）→ null 且不缓存
    const truncated = synthWithBytes(makeWavPcm(1).slice(0, 120));
    await expect(truncated.synthesize('Hello single')).resolves.toBeNull();
    expect(truncated.size).toBe(0);

    // 单段空 data WAV → null
    const emptyWav = makeWavPcm(0.01).slice(0, 44);
    const emptySynth = synthWithBytes(emptyWav);
    await expect(emptySynth.synthesize('Hello single')).resolves.toBeNull();
    expect(emptySynth.size).toBe(0);

    // 18 字节 fmt 块兼容：合并后 data 偏移 = 20+fmtLen+8 = 46，尾部样本不丢、RIFF 长度正确
    const w18 = makeWavPcm18(10, 24000, 777);
    const ok18 = synthWithBytes(w18);
    const out = await ok18.synthesize('Hello fmt18');
    expect(out).not.toBeNull();
    const view = new DataView(out!);
    expect(out!.byteLength).toBe(46 + 10 * 2);
    expect(view.getUint32(4, true)).toBe(out!.byteLength - 8);
    expect(view.getUint32(24 + 18, true)).toBe(10 * 2);
    expect(view.getInt16(46 + 9 * 2, true)).toBe(777);
  });

  it('aliyun ASR rejects 1-byte/truncated converter WAV and corrupt original WAV, keeps placeholder WAV', async () => {
    const mp4Buf = new ArrayBuffer(64);
    new DataView(mp4Buf).setUint32(4, 0x66747970, false);
    const cfg = {
      stt_enabled: true,
      stt_engine: 'aliyun' as const,
      stt_api_key: 'sk-test-stt',
      stt_base_url: ALIYUN_DASHSCOPE_API_BASE,
      stt_model: 'qwen-audio-3.0-asr-flash',
    };

    // 1) 解码器返回 1 字节或截断 WAV：一律拒绝、不发 POST
    const halfFrameWav = makeRawRiffWav({ data: [1, 2, 3] }); // PCM16 blockAlign=2，3 字节为半帧
    for (const badOut of [
      new Uint8Array([7]).buffer,
      makeWavPcm(0.5).slice(0, 120),
      halfFrameWav,
    ]) {
      let posts = 0;
      const tr = new AudioTranscriber(cfg, {
        decodeMp4ToWav: async () => badOut,
        transport: async (req) => {
          if (req.method === 'POST') { posts += 1; return { status: 200, text: '{"output":{"text":"bad"}}' }; }
          return { status: 200, text: '', response: mp4Buf.slice(0) };
        },
      });
      await expect(tr.transcribe('https://ucontent.cdn.unipus.cn/a.mp4')).resolves.toBe('');
      expect(posts).toBe(0);
    }

    // 2) 原始 wav：头 4 字节是 RIFF 但非 WAVE、或 data 声明长度超实际（截断）→ 拒绝、不发 POST
    const badWaveTag = makeRawRiffWav({ data: [1, 2, 3, 4] });
    new DataView(badWaveTag).setUint8(8, 88); // 'X' 破坏 WAVE 标识，保留 RIFF
    for (const corrupt of [badWaveTag, makeWavPcm(0.5).slice(0, 120)]) {
      let posts = 0;
      const tr = new AudioTranscriber(cfg, {
        transport: async (req) => {
          if (req.method === 'POST') { posts += 1; return { status: 200, text: '{}' }; }
          return { status: 200, text: '', response: corrupt };
        },
      });
      await expect(tr.transcribe('https://ucontent.cdn.unipus.cn/corrupt.wav')).resolves.toBe('');
      expect(posts).toBe(0);
    }

    // 3) 已知占位头 WAV 原样通过
    let wavPostFormat = '';
    const okTr = new AudioTranscriber(cfg, {
      transport: async (req) => {
        if (req.method === 'GET') return { status: 200, text: '', response: makeWavPcm(0.5, 24000, 5, true) };
        wavPostFormat = JSON.parse(String(req.data)).parameters.format;
        return { status: 200, text: JSON.stringify({ output: { text: 'placeholder ok' } }) };
      },
    });
    await expect(okTr.transcribe('https://ucontent.cdn.unipus.cn/stream.wav')).resolves.toBe('placeholder ok');
    expect(wavPostFormat).toBe('wav');
  });

  it('aliyun TTS rejects PCM half-frames and handles odd fmt / odd data RIFF word padding', async () => {
    const withBytes = (bytes: ArrayBuffer | ArrayBuffer[]) => {
      let i = 0;
      const arr = Array.isArray(bytes) ? bytes : [bytes];
      const byUrl = new Map<string, ArrayBuffer>();
      return new SpeechSynthesizer(
        { tts_engine: 'aliyun', tts_api_key: 'sk-test-tts' },
        {
          transport: async (req) => {
            if (req.method === 'POST') {
              const chosen = arr[Math.min(i, arr.length - 1)];
              i += 1;
              const u = `https://oss-cn-beijing.aliyuncs.com/${i}.wav`;
              byUrl.set(u, chosen);
              return { status: 200, text: JSON.stringify({ output: { audio: { url: u } } }) };
            }
            return { status: 200, text: '', response: byUrl.get(req.url)! };
          },
        },
      );
    };
    // 1) PCM16 半帧（3 字节数据）：单段与多段都拒绝且不缓存
    const halfFrame = makeRawRiffWav({ data: [1, 2, 3] });
    const singleBad = withBytes(halfFrame);
    await expect(singleBad.synthesize('Half frame')).resolves.toBeNull();
    expect(singleBad.size).toBe(0);

    const longText = 'Sentence for frame alignment. '.repeat(40);
    const multiHalf = withBytes([makeWavPcm(0.5), halfFrame]);
    await expect(multiHalf.synthesize(longText)).resolves.toBeNull();
    expect(multiHalf.size).toBe(0);

    // 2) 奇数 fmt 长度（17 字节）+ PCM16 数据：按 RIFF 对齐补 1 字节 pad 后再放 data 头，样本不丢
    const oddFmt = makeRawRiffWav({ fmtLen: 17, data: [10, 0, 20, 0, 30, 0, 40, 0] });
    const outOddFmt = await withBytes(oddFmt).synthesize('Odd fmt');
    expect(outOddFmt).not.toBeNull();
    const v1 = new DataView(outOddFmt!);
    expect(outOddFmt!.byteLength).toBe(46 + 8);
    expect(v1.getUint32(4, true)).toBe(outOddFmt!.byteLength - 8);
    expect(v1.getUint32(16, true)).toBe(17);
    expect(String.fromCharCode(v1.getUint8(38), v1.getUint8(39), v1.getUint8(40), v1.getUint8(41))).toBe('data');
    expect(v1.getUint32(42, true)).toBe(8);
    expect(v1.getUint8(37)).toBe(0); // fmt 后对齐填充字节
    expect(v1.getInt16(46, true)).toBe(10);
    expect(v1.getInt16(52, true)).toBe(40);

    // 3) 8-bit 单声道（blockAlign=1）奇数 data（5 字节）多段拼接：段内跳过尾部 pad，合并后写正确长度与尾部对齐
    const oddData = makeRawRiffWav({ blockAlign: 1, bitsPerSample: 8, data: [1, 2, 3, 4, 5] });
    const outOddData = await withBytes(oddData).synthesize(longText);
    expect(outOddData).not.toBeNull();
    const v2 = new DataView(outOddData!);
    const dataSize = v2.getUint32(40, true);
    expect(dataSize > 0 && dataSize % 5 === 0).toBe(true);
    expect(outOddData!.byteLength).toBe(44 + dataSize + (dataSize % 2));
    expect(v2.getUint32(4, true)).toBe(outOddData!.byteLength - 8);
    expect(Array.from(new Uint8Array(outOddData!, 44, dataSize))).toEqual(
      Array.from({ length: dataSize }, (_, k) => (k % 5) + 1),
    );
  });
});


describe('aliyun speech static audit regressions', () => {
  it('downsamplePcmWavTo16kMono rejects WAV data with partial frame', async () => {
    const { downsamplePcmWavTo16kMono } = await import('../src/api/speechApi');
    const base = makeWav16kMonoForAudit(2);
    const ab = new Uint8Array(base.byteLength + 1);
    ab.set(new Uint8Array(base), 0);
    const v = new DataView(ab.buffer);
    v.setUint32(4, 36 + 2 * 16000 * 2 + 1, true);
    v.setUint32(40, 2 * 16000 * 2 + 1, true);
    expect(downsamplePcmWavTo16kMono(ab.buffer)).toBeNull();
  });

  it('aliyun STT replaces legacy default model, strips query in base url and parses choices content fallback', async () => {
    const { AudioTranscriber } = await import('../src/api/speechApi');
    const { DEFAULT_CONFIG } = await import('../src/core/config');
    const wav = makeWav16kMonoForAudit(1);
    const posts: Array<{ url: string; body: { model?: string } }> = [];
    const transport: SpeechTransport = async (req) => {
      if (req.method === 'GET' || String(req.url).includes('cdn.example')) {
        return { status: 200, response: wav, text: '' };
      }
      posts.push({ url: String(req.url), body: JSON.parse(String(req.data)) as { model?: string } });
      if (posts.length === 1) {
        return { status: 200, response: '', text: JSON.stringify({ output: { choices: [{ message: { content: [{ text: 'Hello ' }, 'world'] } }] } }) };
      }
      return { status: 200, response: '', text: JSON.stringify({ output: { text: 'ok-text' } }) };
    };
    const mk = (model: string) => new AudioTranscriber({
      ...DEFAULT_CONFIG,
      stt_enabled: true,
      stt_engine: 'aliyun',
      stt_model: model,
      stt_api_key: 'sk-aliyun-test',
      stt_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1?foo=bar#frag',
    }, { transport });
    expect(await mk('whisper-1').transcribe('https://cdn.example/a.wav')).toBe('Hello world');
    expect(posts[0].url).toBe('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
    expect(posts[0].body.model).toBe('qwen-audio-3.0-asr-flash');
    expect(await mk('qwen-audio-custom-model').transcribe('https://cdn.example/a2.wav')).toBe('ok-text');
    expect(posts[1].body.model).toBe('qwen-audio-custom-model');
  });

  it('aliyun TTS replaces legacy default models and never splits surrogate pairs on 550-char boundary', async () => {
    const { SpeechSynthesizer } = await import('../src/api/speechApi');
    const { DEFAULT_CONFIG } = await import('../src/core/config');
    const wav = makeWav16kMonoForAudit(1);
    const receivedTexts: string[] = [];
    const models: string[] = [];
    const transport: SpeechTransport = async (req) => {
      if (String(req.url).startsWith('https://cdn.example/tts')) {
        return { status: 200, response: wav, text: '' };
      }
      const body = JSON.parse(String(req.data)) as { model?: string; input?: { text?: unknown } };
      receivedTexts.push(String(body.input?.text ?? ''));
      models.push(String(body.model ?? ''));
      return { status: 200, text: JSON.stringify({ output: { audio: { url: 'https://cdn.example/tts.wav' } } }) };
    };
    const text = 'a'.repeat(549) + '😀' + 'b'.repeat(40);
    const mk = (model: string) => new SpeechSynthesizer({
      ...DEFAULT_CONFIG,
      tts_engine: 'aliyun',
      tts_model: model,
      tts_voice: 'alloy',
      tts_api_key: 'sk-aliyun-test',
      tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
    }, { transport });
    const out = await mk('tts-1').synthesize(text);
    expect(out).not.toBeNull();
    expect(models).toEqual(receivedTexts.map(() => 'qwen3-tts-flash'));
    expect(receivedTexts.length).toBeGreaterThan(1);
    expect(receivedTexts.every((s) => s.length <= 550)).toBe(true);
    expect(receivedTexts.join('')).toBe(text);
    // custom aliyun model preserved & gpt-4o-mini-tts replaced
    await mk('gpt-4o-mini-tts').synthesize('short hello');
    expect(models[models.length - 1]).toBe('qwen3-tts-flash');
    await mk('qwen3-tts-custom-x').synthesize('short hello again');
    expect(models[models.length - 1]).toBe('qwen3-tts-custom-x');
  });

  it('aliyun TTS does not retry non-retryable protocol errors and stops dequeuing chunks after failure', async () => {
    const { SpeechSynthesizer } = await import('../src/api/speechApi');
    const { DEFAULT_CONFIG } = await import('../src/core/config');
    let posts = 0;
    const transportNoUrl: SpeechTransport = async () => {
      posts += 1;
      return { status: 200, text: JSON.stringify({ output: {} }) };
    };
    const cfg = {
      ...DEFAULT_CONFIG,
      tts_engine: 'aliyun' as const,
      tts_model: 'qwen3-tts-flash',
      tts_voice: 'Cherry',
      tts_api_key: 'sk-aliyun-test',
    };
    const s1 = new SpeechSynthesizer(cfg, { transport: transportNoUrl });
    expect(await s1.synthesize('short text')).toBeNull();
    expect(posts).toBe(1);

    posts = 0;
    const transport400: SpeechTransport = async () => {
      posts += 1;
      return { status: 400, text: JSON.stringify({ message: 'bad request' }) };
    };
    const longText = 'word '.repeat(1500); // > 5 chunks of 550 chars
    const s2 = new SpeechSynthesizer(cfg, { transport: transport400 });
    expect(await s2.synthesize(longText)).toBeNull();
    expect(posts).toBeLessThanOrEqual(3);
    expect(posts).toBeGreaterThanOrEqual(1);
  });
});

function makeWav16kMonoForAudit(seconds: number): ArrayBuffer {
  const frames = 16000 * seconds;
  const dataLen = frames * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const putStr = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  putStr(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); putStr(8, 'WAVE');
  putStr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  putStr(36, 'data'); v.setUint32(40, dataLen, true);
  for (let i = 0; i < frames; i++) v.setInt16(44 + i * 2, 1000, true);
  return buf;
}
