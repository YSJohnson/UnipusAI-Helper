// 语音 STT/TTS 日志脱敏回归（抽自 diagnostic_privacy.test.ts 中语音脱敏用例）。
import { describe, expect, it } from 'vitest';
import { AudioTranscriber, SpeechSynthesizer, type SpeechTransport } from '../src/api/speechApi';

describe('日志脱敏：只保留计数、长度与失败类型', () => {
  it('AudioTranscriber 返回完整转写但 info 日志只记长度（全文仅进 debug），异常日志不泄露 URL/响应体', async () => {
      const okLogs: Array<{ message: string; level?: string }> = [];
      const okTransport: SpeechTransport = async (req) => {
        if (req.method === 'GET') {
          return { status: 200, text: '', response: new Uint8Array([1, 2, 3, 4]).buffer };
        }
        return {
          status: 200,
          text: JSON.stringify({ text: 'TRANSCRIPT_SECRET_SENTENCE' }),
          response: JSON.stringify({ text: 'TRANSCRIPT_SECRET_SENTENCE' }),
        };
      };
      const transcriber = new AudioTranscriber(
        {
          stt_enabled: true,
          stt_engine: 'openai',
          stt_base_url: 'https://stt.example.com/v1',
          stt_api_key: 'stt-secret-key',
          stt_model: 'whisper-1',
        },
        { transport: okTransport, log: (m, level) => okLogs.push({ message: m, level }) },
      );
      const result = await transcriber.transcribe('https://cdn.example.com/a.mp3?token=SIGNED_TOKEN_SECRET');

      expect(result).toBe('TRANSCRIPT_SECRET_SENTENCE');
      const nonDebugOk = okLogs.filter((entry) => entry.level !== 'debug').map((entry) => entry.message);
      expect(nonDebugOk.some((line) => line.includes('音频转写完成'))).toBe(true);
      expect(nonDebugOk.join('\n')).not.toContain('TRANSCRIPT_SECRET_SENTENCE');
      expect(okLogs.map((entry) => entry.message).join('\n')).not.toContain('SIGNED_TOKEN_SECRET');

      const failLogs: string[] = [];
      const failTransport: SpeechTransport = async () => {
        throw new Error('GET https://cdn.example.com/a.mp3?token=SIGNED_TOKEN_SECRET failed: RAW_BODY_SECRET');
      };
      const failTranscriber = new AudioTranscriber(
        {
          stt_enabled: true,
          stt_engine: 'openai',
          stt_base_url: 'https://stt.example.com/v1',
          stt_api_key: 'stt-secret-key',
          stt_model: 'whisper-1',
        },
        { transport: failTransport, log: (m) => failLogs.push(m) },
      );
      const failed = await failTranscriber.transcribe('https://cdn.example.com/a.mp3?token=SIGNED_TOKEN_SECRET');
      const failJoined = failLogs.join('\n');

      expect(failed).toBe('');
      expect(failLogs.length).toBeGreaterThan(0);
      expect(failJoined).toContain('识别失败');
      expect(failJoined).not.toContain('RAW_BODY_SECRET');
      expect(failJoined).not.toContain('SIGNED_TOKEN_SECRET');
      expect(failJoined).not.toContain('cdn.example.com');
    });

  it('SpeechSynthesizer 在 debug_mode 下也不输出录音稿、URL、原始响应体或异常 URL', async () => {
      const url = 'https://tts.example.com/say?X-Amz-Signature=SIGNED_URL_SECRET';
      const bodyLogs: string[] = [];
      const badBodyTransport: SpeechTransport = async () => ({
        status: 400,
        text: JSON.stringify({ error: { message: 'RAW_BODY_SECRET_DETAIL' } }),
      });
      const synth1 = new SpeechSynthesizer(
        { tts_engine: 'custom', tts_custom_url: url, tts_api_key: 'sk-tts-secret', debug_mode: true },
        { transport: badBodyTransport, log: (m) => bodyLogs.push(m) },
      );
      const out1 = await synth1.synthesize('TTS_SCRIPT_SECRET_SENTENCE');
      const bodyJoined = bodyLogs.join('\n');

      expect(out1).toBeNull();
      expect(bodyJoined).toContain('HTTP 400');
      expect(bodyJoined).not.toContain('TTS_SCRIPT_SECRET_SENTENCE');
      expect(bodyJoined).not.toContain('RAW_BODY_SECRET_DETAIL');
      expect(bodyJoined).not.toContain('SIGNED_URL_SECRET');
      expect(bodyJoined).not.toContain('tts.example.com');
      expect(bodyJoined).not.toContain('sk-tts-secret');

      const errLogs: string[] = [];
      const throwTransport: SpeechTransport = async () => {
        throw new Error('connect https://tts.example.com/say?X-Amz-Signature=SIGNED_URL_SECRET failed RAW_BODY_SECRET_DETAIL');
      };
      const synth2 = new SpeechSynthesizer(
        { tts_engine: 'custom', tts_custom_url: url, tts_api_key: 'sk-tts-secret', debug_mode: true },
        { transport: throwTransport, log: (m) => errLogs.push(m) },
      );
      const out2 = await synth2.synthesize('TTS_SCRIPT_SECRET_SENTENCE');
      const errJoined = errLogs.join('\n');

      expect(out2).toBeNull();
      expect(errLogs.length).toBeGreaterThan(0);
      expect(errJoined).not.toContain('TTS_SCRIPT_SECRET_SENTENCE');
      expect(errJoined).not.toContain('RAW_BODY_SECRET_DETAIL');
      expect(errJoined).not.toContain('SIGNED_URL_SECRET');
    });
});
