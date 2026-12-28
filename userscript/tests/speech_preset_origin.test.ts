// 纯离线 JSDOM 测试：STT/TTS 预设与手动改地址时的跨源密钥清理（不触网、不使用真实密钥）。
// @ts-expect-error jsdom 不附带 TypeScript 声明（零新增依赖）
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it } from 'vitest';

import { CONFIG_STORAGE_KEY, DEFAULT_CONFIG, saveConfig, validateConfig } from '../src/core/config';
import { gmSetValue, resetGmMemoryForTest } from '../src/core/gm';
import type { AppRunner, AppSnapshot, RunnerActionResult } from '../src/engine/runner';
import type { UserConfig } from '../src/types/models';
import { WorkbenchUI } from '../src/ui/workbench';

class FakeRunner {
  state: AppSnapshot;
  private readonly _listeners = new Set<(snapshot: AppSnapshot) => void>();

  constructor(config: UserConfig) {
    const normalized = saveConfig(validateConfig(config));
    this.state = {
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
      config: normalized,
      apiConfigured: true,
      apiTesting: false,
      apiStatus: '未检测',
      apiOk: false,
      apiFail: false,
      activeTaskId: '',
      activeTaskTitle: '',
    } as unknown as AppSnapshot;
  }

  snapshot(): AppSnapshot {
    return this.state;
  }

  subscribe(listener: (snapshot: AppSnapshot) => void): () => void {
    this._listeners.add(listener);
    listener(this.state);
    return () => {
      this._listeners.delete(listener);
    };
  }

  updateConfig(next: Partial<UserConfig>): RunnerActionResult {
    const saved = saveConfig({ ...this.state.config, ...next } as UserConfig, this.state.config);
    this.state = { ...this.state, config: saved };
    for (const listener of [...this._listeners]) listener(this.state);
    return { ok: true };
  }
}

function setup(configPartial: Partial<UserConfig> = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
  });
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;
  const config = validateConfig({ ...DEFAULT_CONFIG, ...configPartial });
  const runner = new FakeRunner(config);
  // 与真实 AppRunner 启动行为一致：GM 存储中存有当前配置
  gmSetValue(CONFIG_STORAGE_KEY, runner.snapshot().config);
  const ui = new WorkbenchUI({
    win,
    doc,
    runner: runner as unknown as AppRunner,
    storageKey: `unipus.test.panel.${Math.random()}`,
  });
  const root = ui.shadowRoot!;
  const field = (name: string): HTMLInputElement =>
    root.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
  const pickPreset = (role: 'stt-preset' | 'tts-preset', value: string): void => {
    const select = root.querySelector<HTMLSelectElement>(`[data-role="${role}"]`)!;
    select.value = value;
    select.dispatchEvent(new win.Event('change', { bubbles: true }));
  };
  const clickSave = (): void => {
    root.querySelector<HTMLButtonElement>('[data-action="save-config"]')!.click();
  };
  return { win, ui, root, runner, field, pickPreset, clickSave };
}

describe('speech preset & manual base_url origin binding', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });

  it('aliyun STT preset does not carry over cross-origin STT key or cross-origin main key', () => {
    const ctx = setup({
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-main-other-provider',
      stt_enabled: true,
      stt_engine: 'openai',
      stt_base_url: 'https://api.openai.com/v1',
      stt_api_key: 'sk-stt-openai-old',
    });
    ctx.pickPreset('stt-preset', 'cloud_aliyun');
    expect(ctx.field('stt_base_url').value).toBe('https://dashscope.aliyuncs.com/api/v1');
    expect(ctx.field('stt_api_key').value).toBe('');
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.stt_api_key).toBe('');
    ctx.ui.destroy();
  });

  it('aliyun TTS preset does not carry over cross-origin TTS key or cross-origin main key', () => {
    const ctx = setup({
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-main-other-provider',
      tts_engine: 'openai',
      tts_base_url: 'https://api.openai.com/v1',
      tts_api_key: 'sk-tts-openai-old',
    });
    ctx.pickPreset('tts-preset', 'cloud_aliyun');
    expect(ctx.field('tts_base_url').value).toBe('https://dashscope.aliyuncs.com/api/v1');
    expect(ctx.field('tts_api_key').value).toBe('');
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.tts_api_key).toBe('');
    ctx.ui.destroy();
  });

  it('aliyun presets keep legitimate same-origin main key and explicit same-origin dedicated keys', () => {
    const sameOriginMain = setup({
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      api_key: 'sk-dashscope-main',
      stt_api_key: '',
      tts_api_key: '',
      stt_base_url: '',
      tts_base_url: '',
    });
    sameOriginMain.pickPreset('stt-preset', 'cloud_aliyun');
    sameOriginMain.pickPreset('tts-preset', 'cloud_aliyun');
    expect(sameOriginMain.field('stt_api_key').value).toBe('sk-dashscope-main');
    expect(sameOriginMain.field('tts_api_key').value).toBe('sk-dashscope-main');
    sameOriginMain.clickSave();
    expect(sameOriginMain.runner.snapshot().config.stt_api_key).toBe('sk-dashscope-main');
    expect(sameOriginMain.runner.snapshot().config.tts_api_key).toBe('sk-dashscope-main');
    sameOriginMain.ui.destroy();

    const dedicated = setup({
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-main-other-provider',
      stt_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      stt_api_key: 'sk-explicit-dash-stt',
      tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      tts_api_key: 'sk-explicit-dash-tts',
    });
    dedicated.pickPreset('stt-preset', 'cloud_aliyun');
    dedicated.pickPreset('tts-preset', 'cloud_aliyun');
    expect(dedicated.field('stt_api_key').value).toBe('sk-explicit-dash-stt');
    expect(dedicated.field('tts_api_key').value).toBe('sk-explicit-dash-tts');
    dedicated.ui.destroy();
  });

  it('non-aliyun presets still clear cross-origin speech keys', () => {
    const ctx = setup({
      stt_base_url: 'https://api.openai.com/v1',
      stt_api_key: 'sk-openai-stt',
      tts_base_url: 'https://api.openai.com/v1',
      tts_api_key: 'sk-openai-tts',
    });
    ctx.pickPreset('stt-preset', 'cloud_siliconflow');
    ctx.pickPreset('tts-preset', 'cloud_openai');
    // cloud_openai is same origin as old tts_base_url -> preserved
    expect(ctx.field('tts_api_key').value).toBe('sk-openai-tts');
    ctx.pickPreset('stt-preset', 'cloud_groq');
    expect(ctx.field('stt_api_key').value).toBe('');
    ctx.ui.destroy();
    ctx.ui.destroy();
  });

  it('manual stt_base_url/tts_base_url origin change clears unchanged key on change and on save', () => {
    const ctx = setup({
      stt_base_url: 'https://api.openai.com/v1',
      stt_api_key: 'sk-openai-stt',
      tts_base_url: 'https://api.openai.com/v1',
      tts_api_key: 'sk-openai-tts',
    });
    // change 事件（失焦）立即清理旧 Key
    ctx.field('stt_base_url').value = 'https://api.groq.com/openai/v1';
    ctx.field('stt_base_url').dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ctx.field('stt_api_key').value).toBe('');

    // 仅触发 input 事件后直接保存：saveConfig 兜底仍需按换源清理未同步更换的 Key
    ctx.field('tts_base_url').value = 'https://api.siliconflow.cn/v1';
    ctx.field('tts_base_url').dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.tts_api_key).toBe('');
    ctx.ui.destroy();
  });

  it('manual same-origin path change keeps key, and new key typed alongside new origin is kept', () => {
    const ctx = setup({
      stt_base_url: 'https://api.openai.com/v1',
      stt_api_key: 'sk-openai-stt',
      tts_base_url: 'https://api.openai.com/v1',
      tts_api_key: 'sk-openai-tts',
    });
    ctx.field('stt_base_url').value = 'https://api.openai.com/v2';
    ctx.field('stt_base_url').dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ctx.field('stt_api_key').value).toBe('sk-openai-stt');

    ctx.field('tts_base_url').value = 'https://api.groq.com/openai/v1';
    ctx.field('tts_base_url').dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    ctx.field('tts_api_key').value = 'sk-new-groq-tts';
    ctx.field('tts_api_key').dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.tts_api_key).toBe('sk-new-groq-tts');
    ctx.ui.destroy();
  });

  it('cloud_custom preset compares against real tts_custom_url and clears cross-origin openai key', () => {
    const ctx = setup({
      tts_engine: 'openai',
      tts_base_url: 'https://api.openai.com/v1',
      tts_api_key: 'sk-openai-tts-key',
      tts_custom_url: 'https://custom-gw.example.com/tts',
    });
    ctx.pickPreset('tts-preset', 'cloud_custom');
    expect(ctx.field('tts_api_key').value).toBe('');
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.tts_engine).toBe('custom');
    ctx.ui.destroy();
  });

  it('cloud_custom preset keeps key when tts_custom_url target unchanged and re-applied from custom', () => {
    const ctx = setup({
      tts_engine: 'custom',
      tts_base_url: 'https://api.openai.com/v1',
      tts_custom_url: 'https://custom-gw.example.com/tts',
      tts_api_key: 'sk-custom-gw-key',
    });
    ctx.pickPreset('tts-preset', 'cloud_custom');
    expect(ctx.field('tts_api_key').value).toBe('sk-custom-gw-key');
    ctx.ui.destroy();
  });

  it('switching from custom back to openai preset ignores residual tts_base_url origin', () => {
    const ctx = setup({
      tts_engine: 'custom',
      tts_custom_url: 'https://custom-gw.example.com/tts',
      tts_api_key: 'sk-custom-gw-key',
      tts_base_url: 'https://api.openai.com/v1',
    });
    ctx.pickPreset('tts-preset', 'cloud_openai');
    expect(ctx.field('tts_base_url').value).toBe('https://api.openai.com/v1');
    expect(ctx.field('tts_api_key').value).toBe('');
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.tts_api_key).toBe('');
    ctx.ui.destroy();
  });

  it('manual tts_custom_url origin edit and manual engine switch away from custom clear key', () => {
    const ctx = setup({
      tts_engine: 'custom',
      tts_custom_url: 'https://custom-gw.example.com/tts',
      tts_api_key: 'sk-custom-gw-key',
      tts_base_url: 'https://api.openai.com/v1',
    });
    // Same-origin path edit keeps
    ctx.field('tts_custom_url').value = 'https://custom-gw.example.com/tts/v2';
    ctx.field('tts_custom_url').dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ctx.field('tts_api_key').value).toBe('sk-custom-gw-key');

    // Cross-origin edit clears
    ctx.field('tts_custom_url').value = 'https://other-gw.example.com/tts';
    ctx.field('tts_custom_url').dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ctx.field('tts_api_key').value).toBe('');

    // Re-enter key then switch engine custom -> openai via preset (residual tts_base_url is openai, must still clear)
    ctx.field('tts_api_key').value = 'sk-new-custom-key';
    ctx.pickPreset('tts-preset', 'cloud_openai');
    expect(ctx.field('tts_base_url').closest('.uph-field')?.hasAttribute('hidden')).toBe(false);
    expect(ctx.field('tts_custom_url').closest('.uph-field')?.hasAttribute('hidden')).toBe(true);
    expect(ctx.field('tts_api_key').value).toBe('');
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.tts_api_key).toBe('');
    ctx.ui.destroy();
  });

  it('manual main base_url edit without changing main key cannot be prefilled via same-origin aliyun preset', () => {
    const ctx = setup({
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-deepseek-main',
      stt_api_key: '',
      tts_api_key: '',
    });
    // 手改主 base_url 到百炼 origin，但保留原 DeepSeek Key 未变
    ctx.field('base_url').value = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    ctx.field('base_url').dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    ctx.pickPreset('stt-preset', 'cloud_aliyun');
    ctx.pickPreset('tts-preset', 'cloud_aliyun');
    expect(ctx.field('stt_api_key').value).toBe('');
    expect(ctx.field('tts_api_key').value).toBe('');
    ctx.clickSave();
    expect(ctx.runner.snapshot().config.stt_api_key).toBe('');
    expect(ctx.runner.snapshot().config.tts_api_key).toBe('');
    ctx.ui.destroy();
  });
});
