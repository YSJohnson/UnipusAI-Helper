// 语音 Key 跨源保护与主接口换源保留回归测试。
import { describe, expect, it } from 'vitest';

describe('key origin audit regressions', () => {
  it('loadConfig keeps explicit dedicated key equal to main key when main base_url is empty', async () => {
      const { CONFIG_STORAGE_KEY, loadConfig } = await import('../src/core/config');
      const { gmSetValue, resetGmMemoryForTest } = await import('../src/core/gm');
      resetGmMemoryForTest();
      try {
        gmSetValue(CONFIG_STORAGE_KEY, {
          base_url: '',
          api_key: 'sk-shared-key-123456',
          stt_engine: 'aliyun',
          stt_base_url: 'https://dashscope.aliyuncs.com/api/v1',
          stt_api_key: 'sk-shared-key-123456',
        });
        expect(loadConfig().stt_api_key).toBe('sk-shared-key-123456');
      } finally {
        resetGmMemoryForTest();
      }
    });

  it('saveConfig main base_url origin change preserves dedicated speech keys on unchanged speech targets', async () => {
      const { DEFAULT_CONFIG, loadConfig, saveConfig } = await import('../src/core/config');
      const { resetGmMemoryForTest } = await import('../src/core/gm');
      resetGmMemoryForTest();
      try {
        const prev = saveConfig({
          ...DEFAULT_CONFIG,
          base_url: 'https://api.deepseek.com/v1',
          api_key: 'sk-old-main-key',
          stt_enabled: true,
          stt_engine: 'aliyun',
          stt_base_url: 'https://dashscope.aliyuncs.com/api/v1',
          stt_api_key: 'sk-dedicated-dash-key',
        });
        expect(prev.stt_api_key).toBe('sk-dedicated-dash-key');
        const next = saveConfig({ ...prev, base_url: 'https://api.openai.com/v1' });
        expect(next.api_key).toBe('');
        expect(next.stt_api_key).toBe('sk-dedicated-dash-key');
        expect(loadConfig().stt_api_key).toBe('sk-dedicated-dash-key');
      } finally {
        resetGmMemoryForTest();
      }
    });
});
