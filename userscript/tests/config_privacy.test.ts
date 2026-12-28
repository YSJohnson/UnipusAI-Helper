// 纯离线 JSDOM 测试：安全配置导出与凭据同源保留导入语义（不触网、不使用真实凭据）。
// @ts-expect-error jsdom 不附带 TypeScript 声明（零新增依赖）
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_CONFIG,
  exportConfigJson,
  importConfigJson,
  parseImportConfigPatch,
  validateConfig,
} from '../src/core/config';
import { resetGmMemoryForTest } from '../src/core/gm';
import { CONFIG_SECRET_KEYS } from '../src/core/logger';
import { AppRunner } from '../src/engine/runner';
import type { UserConfig } from '../src/types/models';
import { WorkbenchUI } from '../src/ui/workbench';

function richConfig(): UserConfig {
  return validateConfig({
    ...DEFAULT_CONFIG,
    base_url: 'https://api.deepseek.com/v1',
    api_key: 'SYNTH_MAIN',
    token_full: 'secret-full-token-value',
    answer_api_host: '',
    answer_api_secret: 'secret-answer-api-secret',
    answer_api_open_id: 'aabbccdd00112233445566778899aabb',
    stt_enabled: true,
    stt_base_url: 'https://api.siliconflow.cn/v1',
    stt_api_key: 'sk-secret-stt-key-value',
    stt_tencent_secret_id: 'AKIDSECRETCLOUDEXAMPLE1',
    stt_tencent_secret_key: 'secret-tencent-key-value',
    tts_engine: 'openai',
    tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
    tts_api_key: 'sk-secret-tts-key-value',
    model: 'deepseek-chat',
    target_accuracy: '95',
    score_threshold: 88,
  });
}

const sample = richConfig();
const ALL_SECRET_VALUES = [...CONFIG_SECRET_KEYS.map((key) => sample[key]), sample.answer_api_open_id];

function makeApp(opts: Partial<UserConfig> = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
  });
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;
  const config = validateConfig({ ...richConfig(), ...opts });
  const runner = new AppRunner({
    win,
    doc,
    config,
    heartbeatMs: 0,
    relayPollMs: 0,
    playerReadyDelayMs: 0,
    persistLogs: false,
  });
  runner.updateConfig(config);
  const ui = new WorkbenchUI({
    win,
    doc,
    runner,
    storageKey: `unipus.test.p3.${Math.random()}`,
  });
  return { win, doc, runner, ui };
}

describe('safe config export & same-origin credential import', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });
  afterEach(() => {
    resetGmMemoryForTest();
  });

  it('exportConfigJson omits all CONFIG_SECRET_KEYS, open_id, custom fields and URL credentials/query', () => {
  const password = 'SYNTH_PASSWORD', param = 'SYNTH_PARAM';
    const base = richConfig();
    const withUrls: UserConfig = {
    ...base,
    stt_tencent_app_id: 'SYNTH_TENCENT_APP',
    base_url: `https://user:${password}@api.deepseek.com/v1?token=${param}`,
      stt_base_url: 'https://api.siliconflow.cn/v1?key=querysecret456',
    tts_custom_url: `https://user2:${password}@tts.example.com/tts?auth=abc`,
      answer_api_host: 'https://answer-api.example.com/api?sign=abc',
      tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
    };
  (withUrls as unknown as Record<string, unknown>).custom_api_key = 'SYNTH_EXTRA';
    const json = exportConfigJson(withUrls);

  for (const secret of [...ALL_SECRET_VALUES, password, param, 'querysecret456', 'SYNTH_EXTRA']) {
      expect(json).not.toContain(secret);
    }
    const obj = JSON.parse(json) as Record<string, unknown>;
    for (const k of CONFIG_SECRET_KEYS) expect(k in obj).toBe(false);
  expect('answer_api_open_id' in obj).toBe(false);
  expect('stt_tencent_app_id' in obj).toBe(false);
    expect('custom_api_key' in obj).toBe(false);

    expect(obj.base_url).toBe('https://api.deepseek.com/v1');
    expect(obj.stt_base_url).toBe('https://api.siliconflow.cn/v1');
    expect(obj.tts_custom_url).toBe('https://tts.example.com/tts');
    expect(obj.answer_api_host).toBe('https://answer-api.example.com/api');
    // 干净 URL 原样保留，非敏感配置可用
    expect(obj.tts_base_url).toBe('https://dashscope.aliyuncs.com/api/v1');
    expect(obj.model).toBe('deepseek-chat');
    expect(obj.target_accuracy).toBe('95');
    expect(obj.score_threshold).toBe(88);
  expect(obj.tts_voice).toBe(base.tts_voice);
});

it('never includes userinfo from scheme-relative or malformed endpoints', () => {
  const pass = 'SYNTH_URL_PASSWORD';
  for (const endpoint of [`//user:${pass}@example.test/path`, `https://name:${pass}@invalid host/`]) {
    const json = exportConfigJson({ ...richConfig(), tts_custom_url: endpoint });
    expect(json).not.toContain(pass);
  }
});

  it('UI export writes safe JSON to textarea and download, and tells user what was omitted', async () => {
    const ctx = makeApp();
    const shadow = uiShadow(ctx.ui);
    let capturedBlob: Blob | null = null;
    const urlApi = ctx.win.URL as unknown as Record<string, unknown>;
    Object.defineProperty(urlApi, 'createObjectURL', {
      configurable: true,
      value: (blob: Blob) => { capturedBlob = blob; return 'blob:mock'; },
    });
    Object.defineProperty(urlApi, 'revokeObjectURL', { configurable: true, value: () => undefined });
    const anchorClick = ctx.win.HTMLAnchorElement.prototype.click;
    ctx.win.HTMLAnchorElement.prototype.click = function noop() { /* 避免 jsdom 导航 */ };

    shadow.querySelector<HTMLElement>('[data-action="export-config"]')!.click();
    ctx.win.HTMLAnchorElement.prototype.click = anchorClick;
    expect(capturedBlob).not.toBeNull();
    const downloadedText = await new Promise<string>((resolve) => {
      const reader = new ctx.win.FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.readAsText(capturedBlob!);
    });
    const area = shadow.querySelector<HTMLTextAreaElement>('[data-role="import-json"]')!;
    const json = area.value;
    expect(json).not.toBe('');
    for (const secret of ALL_SECRET_VALUES) {
      expect(json).not.toContain(secret);
    }
    expect(downloadedText).toBe(json);
    const noteText = shadow.querySelector<HTMLElement>('[data-role="form-note"]')?.textContent
      ?? Array.from(shadow.querySelectorAll('.uph-form-note, [class*="note"]')).map((n) => n.textContent).join(' ');
    expect(noteText).toContain('省略');
    expect(noteText).toContain('api_key');
    ctx.ui.destroy();
    ctx.runner.dispose();
  });

  it('missing credentials in safe export preserve same-origin existing keys and drop cross-origin ones', () => {
    const cur = richConfig();
    // 同目标地址：缺失凭据保留现有凭据
    const safeSame = JSON.parse(exportConfigJson(cur)) as Record<string, unknown>;
    const patchSame = parseImportConfigPatch(JSON.stringify(safeSame), cur);
  expect(patchSame.api_key).toBe(cur.api_key);
    expect(patchSame.stt_api_key).toBe('sk-secret-stt-key-value');
    expect(patchSame.tts_api_key).toBe('sk-secret-tts-key-value');
    expect(patchSame.token_full).toBe('secret-full-token-value');

    // 跨源改地址：缺失凭据不带出到跨源目标，且无关键保留
    const crossSafe = JSON.parse(exportConfigJson({
      ...cur,
      base_url: 'https://api.openai.com/v1',
      stt_base_url: 'https://api.groq.com/openai/v1',
      tts_base_url: 'https://dashscope.aliyuncs.com/api/v1',
      answer_api_host: 'https://other-answer.example.com/api',
    })) as Record<string, unknown>;
    const patchCross = parseImportConfigPatch(JSON.stringify(crossSafe), cur);
    expect(patchCross.api_key).toBe('');
    expect(patchCross.stt_api_key).toBe('');
    expect(patchCross.tts_api_key).toBe('sk-secret-tts-key-value'); // TTS 目标未跨源
    expect(patchCross.token_full).toBe(cur.token_full); // U 校园登录 JWT 与第三方题库域名无关
    expect(patchCross.answer_api_secret).toBe(''); // 切换 answer_api_host 应清空 answer_api_secret
    expect(patchCross.model).toBe('deepseek-chat'); // 非敏感配置仍从导出值生效

    // 从已有 answer_api_host 切换到另一域名时，仅清空 answer_api_secret，保留 token_full；同源保留 answer_api_secret；显式空串可清空 token_full
    const withAnswerHost = validateConfig({
      ...cur,
      answer_api_host: 'https://answer-a.example.com/api',
    });
    const sameAnswerSafe = JSON.parse(exportConfigJson(withAnswerHost)) as Record<string, unknown>;
    const patchSameAnswer = parseImportConfigPatch(JSON.stringify(sameAnswerSafe), withAnswerHost);
    expect(patchSameAnswer.answer_api_secret).toBe(withAnswerHost.answer_api_secret);
    expect(patchSameAnswer.token_full).toBe(withAnswerHost.token_full);

    const switchedAnswerSafe = JSON.parse(exportConfigJson({
      ...withAnswerHost,
      answer_api_host: 'https://answer-b.example.com/api',
    })) as Record<string, unknown>;
    const patchSwitchedAnswer = parseImportConfigPatch(JSON.stringify(switchedAnswerSafe), withAnswerHost);
    expect(patchSwitchedAnswer.answer_api_secret).toBe('');
    expect(patchSwitchedAnswer.token_full).toBe(withAnswerHost.token_full);

    const explicitClearToken = parseImportConfigPatch(JSON.stringify({ token_full: '' }), withAnswerHost);
    expect(explicitClearToken.token_full).toBe('');
  });

  it('import semantics: explicit value fills, explicit empty clears, omitted preserves only same-origin; full legacy config compatible', () => {
    const ctx = makeApp();
    // 显式新值填入
    expect(ctx.ui.importConfigFromJson(JSON.stringify({ api_key: 'sk-explicit-new-key' }))).toBe(true);
    expect(ctx.runner.snapshot().config.api_key).toBe('sk-explicit-new-key');
    // 显式 "" 清空
    expect(ctx.ui.importConfigFromJson(JSON.stringify({ api_key: '' }))).toBe(true);
    expect(ctx.runner.snapshot().config.api_key).toBe('');

    // 恢复带凭据配置后导入安全导出（省略 api_key）→ 同源保留
    ctx.runner.updateConfig({ ...ctx.runner.snapshot().config, api_key: 'SYNTH_MAIN', base_url: 'https://api.deepseek.com/v1' });
    const safeJson = exportConfigJson(ctx.runner.snapshot().config);
    expect(ctx.ui.importConfigFromJson(safeJson)).toBe(true);
    expect(ctx.runner.snapshot().config.api_key).toBe('SYNTH_MAIN');

    // 原完整配置（含全部密钥与未知自定义字段）导入兼容：密钥写入、未知字段忽略
    const full = { ...JSON.parse(JSON.stringify(richConfig())), custom_extra: 'should-ignore' };
    full.api_key = 'sk-full-import-main';
    full.stt_api_key = 'sk-full-import-stt';
    full.tts_api_key = 'sk-full-import-tts';
    full.base_url = 'https://dashscope.aliyuncs.com/compatible-mode/v1'; // 与 api_key 同源避免干扰断言
    full.stt_base_url = 'https://api.siliconflow.cn/v1';
    expect(ctx.ui.importConfigFromJson(JSON.stringify(full))).toBe(true);
    const afterFull = ctx.runner.snapshot().config;
    expect(afterFull.api_key).toBe('sk-full-import-main');
    expect(afterFull.stt_api_key).toBe('sk-full-import-stt');
    expect(afterFull.tts_api_key).toBe('sk-full-import-tts');
    expect('custom_extra' in afterFull).toBe(false);


    ctx.ui.destroy();
    ctx.runner.dispose();
  });

  it('import rejects invalid JSON / invalid values without changing current config, and keeps partial non-secret fields from being reset', () => {
    const ctx = makeApp();
    const before = ctx.runner.snapshot().config;
    expect(ctx.ui.importConfigFromJson('{ bad json')).toBe(false);
    expect(ctx.ui.importConfigFromJson('[1,2,3]')).toBe(false);
    expect(ctx.ui.importConfigFromJson(JSON.stringify({ score_threshold: 150 }))).toBe(false);
    expect(ctx.runner.snapshot().config.api_key).toBe(before.api_key);
    expect(ctx.runner.snapshot().config.score_threshold).toBe(before.score_threshold);

    // 仅含 model 的部分 JSON 不会把未给出的非敏感字段重置成默认值
    expect(ctx.ui.importConfigFromJson(JSON.stringify({ model: 'only-model-changed' }))).toBe(true);
    const after = ctx.runner.snapshot().config;
    expect(after.model).toBe('only-model-changed');
    expect(after.score_threshold).toBe(before.score_threshold);
    expect(after.base_url).toBe(before.base_url);
    expect(after.api_key).toBe(before.api_key);

    ctx.ui.destroy();
    ctx.runner.dispose();
  });

  it('stateless importConfigJson still supports full config import and bad JSON error', () => {
    const cfg = richConfig();
    expect(importConfigJson(JSON.stringify(cfg))).toEqual(cfg);
    expect(() => importConfigJson('{bad')).toThrow('配置 JSON 解析失败');
  });

  it('keeps stt_tencent_app_id symmetric on import and clears cross-origin main key copies on importConfigJson', () => {
    const cur = validateConfig({
      ...richConfig(),
      stt_tencent_app_id: 'SYNTH_APP_ID_123',
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'SYNTH_SHARED_KEY_99',
    });
    const exported = JSON.parse(exportConfigJson(cur)) as Record<string, unknown>;
    expect('stt_tencent_app_id' in exported).toBe(false);

    // 省略时保留原 AppID，显式空串时清空
    const patchOmitted = parseImportConfigPatch(JSON.stringify(exported), cur);
    expect(patchOmitted.stt_tencent_app_id).toBe('SYNTH_APP_ID_123');
    const patchCleared = parseImportConfigPatch(JSON.stringify({ stt_tencent_app_id: '' }), cur);
    expect(patchCleared.stt_tencent_app_id).toBe('');

    // importConfigJson 清理跨源主 Key 副本，保留同源或独立语音 Key
    const importedCross = importConfigJson(
      JSON.stringify({
        base_url: 'https://api.deepseek.com/v1',
        api_key: 'SYNTH_SHARED_KEY_99',
        stt_base_url: 'https://api.siliconflow.cn/v1',
        stt_api_key: 'SYNTH_SHARED_KEY_99',
        tts_engine: 'openai',
        tts_base_url: 'https://api.deepseek.com/v1',
        tts_api_key: 'SYNTH_SHARED_KEY_99',
      }),
    );
    expect(importedCross.stt_api_key).toBe('');
    expect(importedCross.tts_api_key).toBe('SYNTH_SHARED_KEY_99');
  });
});

function uiShadow(ui: WorkbenchUI): ShadowRoot {
  return ui.shadowRoot!;
}
