// @ts-expect-error jsdom does not ship type declarations.
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_CHANNEL, FrameBridgeHost, FrameBridgeChild, type BridgeMessage } from '../src/browser/frameBridge';
import { AppRunner, attachIframeWorker, type OrchestratorFactory } from '../src/engine/runner';
import { DEFAULT_CONFIG, saveConfig } from '../src/core/config';
import { resetGmMemoryForTest } from '../src/core/gm';

const shell = 'https://ucontent.unipus.cn';
const content = 'https://ipub.unipus.cn';
const windows: (Window & typeof globalThis)[] = [];
function page(url: string, html = '') {
  const win = new JSDOM(`<body>${html}</body>`, { url }).window as unknown as Window & typeof globalThis;
  windows.push(win);
  return win;
}
afterEach(() => {
  for (const win of windows.splice(0)) win.close();
  resetGmMemoryForTest();
});

function receive(win: Window & typeof globalThis, source: Window | null, origin: string, data: BridgeMessage) {
  const event = new win.MessageEvent('message', { data, origin });
  Object.defineProperty(event, 'source', { value: source });
  win.dispatchEvent(event);
}

describe('FrameBridge privacy', () => {
  it('binds each reply and notification to its target window and exact origin', async () => {
    const parent = page(shell), child = page(content), sibling = page(content);
    const host = new FrameBridgeHost({ win: parent });
    const log = vi.fn();
    host.onNotification('logEvent', log);
    const send = vi.fn();
    child.postMessage = send;
    const result = host.call(child, 'ping', null, 500);
    const [req, origin] = send.mock.calls[0];
    const reply = { ...req, kind: 'response', ok: true, result: 'ignored' };
    const note = { ...req, kind: 'notification', action: 'logEvent', payload: 'ignored' };
    for (const [source, from] of [[null, content], [sibling, content], [child, shell]] as const) {
      receive(parent, source, from, reply);
      receive(parent, source, from, note);
    }
    receive(parent, child, content, { ...reply, result: 'valid' });
    receive(parent, child, content, { ...note, payload: 'valid' });
    await expect(result).resolves.toBe('valid');
    expect(origin).toBe(content);
    expect(log.mock.calls).toEqual([['valid']]);
    host.dispose();
  });

  it('never dispatches requests to an unknown or unrelated origin, even with a matching iframe id', async () => {
    const parent = page(shell, '<iframe id="ipublish-pc-book-easy-iframe"></iframe>');
    const frame = parent.document.querySelector('iframe')!;
    const send = vi.fn();
    const target = { postMessage: send, close() {}, get location(): never { throw new Error('cross origin'); } } as unknown as Window;
    Object.defineProperty(frame, 'contentWindow', { value: target });
    const host = new FrameBridgeHost({ win: parent });
    for (const src of ['', 'https://ipub.unipus.cn.example.org/', 'https://other.unipus.cn/', 'http://ipub.unipus.cn/', 'https://ipub.unipus.cn:8080/']) {
      frame.setAttribute('src', src);
      await expect(host.call(target, 'ping', null, 15)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
    frame.src = `${content}/learner`;
    const promise = host.call(target, 'ping', null, 500);
    const [req, origin] = send.mock.calls[0];
    receive(parent, target, content, { ...req, kind: 'response', ok: true, result: 1 });
    await expect(promise).resolves.toBe(1);
    expect(origin).toBe(content);
    host.dispose();
  });

  it('requires the actual approved parent and pins replies and logs to that parent origin', async () => {
    const parent = page(shell), child = page(content);
    const bridge = new FrameBridgeChild({ win: child, parent });
    const handler = vi.fn(() => 'ok');
    bridge.registerHandler('ping', handler);
    const send = vi.fn();
    parent.postMessage = send;
    const req: BridgeMessage = { channel: BRIDGE_CHANNEL, kind: 'request', action: 'ping', requestId: 'a' };
    bridge.notifyParent('logEvent', 'too early');
    receive(child, null, shell, req);
    receive(child, child, shell, req);
    receive(child, parent, 'https://unrelated.unipus.cn', req);
    receive(child, parent, shell, req);
    await Promise.resolve();
    bridge.notifyParent('logEvent', 'safe');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map(([m, origin]) => [m.kind, origin])).toEqual([['response', shell], ['notification', shell]]);
    bridge.dispose();
  });

  it('uses local credentials after updates and never accepts replacement config from a message', async () => {
    const marker = 'SYNTH_QUERY';
    const parent = page(`${shell}/publishpc_default/pc.html?token=${marker}#/course-v3:abc?password=${marker}`,
      `<iframe id="ipublish-pc-book-easy-iframe" src="${content}/learner?appUserId=SYNTH_ID"></iframe>`);
    const child = page(`${content}/learner?token=SYNTH_CHILD`, '<div id="g1" data-ipublish-question-group-type="single_choice_group"></div>');
    const frame = parent.document.querySelector('iframe')!;
    Object.defineProperties(frame, { contentWindow: { value: child }, contentDocument: { value: null } });
    const wire: Array<[BridgeMessage, string]> = [];
    for (const [to, from] of [[parent, child], [child, parent]]) {
      to.postMessage = ((message: BridgeMessage, target: string) => {
        wire.push([message, target]);
        receive(to, from, from.location.origin, message);
      }) as typeof to.postMessage;
    }
    const seen: string[] = [];
    const config = saveConfig({ ...DEFAULT_CONFIG, base_url: 'https://api.example.test', model: 'model', api_key: 'SYNTH_INITIAL' });
    const worker = attachIframeWorker(child, child.document, {
      parent, sleepFn: async () => undefined,
      orchestratorFactory: ((ctx: Parameters<OrchestratorFactory>[0]) => {
        seen.push(ctx.config.api_key);
        return {
          solveV3InDocument: async () => ({ outcome: 'done', groups: 1 }),
          solvePublishQuizInDocument: async () => {
            if (seen.length === 3) throw new Error(`provider failure ${ctx.config.api_key}`);
            return true;
          },
        };
      }) as unknown as OrchestratorFactory,
    });
    const host = new FrameBridgeHost({ win: parent });
    const runner = new AppRunner({ win: parent, doc: parent.document, config, bridgeHost: host, heartbeatMs: 0, relayPollMs: 0, playerReadyDelayMs: 0, iframeWaitMs: 0, bridgeReadyTimeoutMs: 0, bridgePingTimeoutMs: 50 });
    try {
      expect(runner.updateConfig({ api_key: 'SYNTH_LOCAL' }).ok).toBe(true);
      const result = await runner.quickSolve();
      expect(result.ok, result.error).toBe(true);
      expect(seen).toEqual(['SYNTH_LOCAL']);
      expect(wire.some(([m]) => m.action === 'configChanged')).toBe(true);
      expect(wire.some(([m]) => m.action === 'solvePublishTask')).toBe(true);
      expect(JSON.stringify(wire)).not.toMatch(/SYNTH_|api_key|"config"|\*/);
      expect(JSON.stringify(wire)).toContain('course-v3:abc');
      saveConfig({ ...config, api_key: 'SYNTH_NEW' });
      const injected = { config: { ...config, api_key: 'SYNTH_INVALID' } };
      await host.call(child, 'configChanged', injected, 500);
      await host.call(child, 'solvePublishQuiz', injected, 500);
      expect(seen.at(-1)).toBe('SYNTH_NEW');
      wire.length = 0;
      await expect(host.call(child, 'solvePublishQuiz', null, 500)).rejects.toThrow(/provider failure/);
      expect(JSON.stringify(wire)).not.toContain('SYNTH_NEW');
      await expect(host.call(child, 'loadMicAudio', {}, 20)).rejects.toThrow(/timeout/);
    } finally {
      runner.dispose();
      worker.dispose();
    }
  });
});


describe('FrameBridge missed configChanged consistency', () => {
  it('syncs base_url and api_key from GM together when non-secret GM changed without notification', async () => {
    const parent = page(`${shell}/publishpc_default/pc.html#/course-v3:abc`);
    const child = page(`${content}/learner/course-v3/abc`);
    for (const [to, from] of [[parent, child], [child, parent]]) {
      to.postMessage = ((message: BridgeMessage, _target: string) => {
        receive(to, from, from.location.origin, message);
      }) as typeof to.postMessage;
    }
    const seen: Array<{ base: string; key: string; threshold: number }> = [];
    const initial = saveConfig({
      ...DEFAULT_CONFIG,
      base_url: 'https://api.openai.com/v1',
      api_key: 'OLD_OPENAI_KEY',
    });
    const worker = attachIframeWorker(child, child.document, {
      parent, sleepFn: async () => undefined,
      orchestratorFactory: ((ctx: Parameters<OrchestratorFactory>[0]) => {
        seen.push({ base: ctx.config.base_url, key: ctx.config.api_key, threshold: ctx.config.score_threshold });
        return { solvePublishQuizInDocument: async () => true };
      }) as unknown as OrchestratorFactory,
    });
    const host = new FrameBridgeHost({ win: parent });
    try {
      // 直接写 GM 修改非凭据 base_url + 凭据 api_key，但不发 configChanged（模拟通知丢失）
      const { loadConfig } = await import('../src/core/config');
      const updated = saveConfig({
        ...loadConfig(),
        base_url: 'https://dashscope.aliyuncs.com/api/v1',
        api_key: 'NEW_DASHSCOPE_KEY',
      });
      expect(updated.api_key).toBe('NEW_DASHSCOPE_KEY');
      const r1 = await host.call<{ ok: boolean }>(child, 'solvePublishQuiz', null, 2000);
      expect(r1.ok).toBe(true);
      expect(seen.at(-1)).toMatchObject({ base: 'https://dashscope.aliyuncs.com/api/v1', key: 'NEW_DASHSCOPE_KEY' });

      // GM 未变化时，worker.updateConfig 的非凭据内存覆盖仍应生效，凭据仍取 GM
      worker.updateConfig({ ...initial, base_url: 'https://dashscope.aliyuncs.com/api/v1', score_threshold: 66 });
      // 上面传入了 initial 的 api_key='OLD_OPENAI_KEY'（属于非 GM 凭据），buildConfig 会从 GM 取凭据 NEW_DASHSCOPE_KEY
      const r2 = await host.call<{ ok: boolean }>(child, 'solvePublishQuiz', null, 2000);
      expect(r2.ok).toBe(true);
      expect(seen.at(-1)).toMatchObject({ base: 'https://dashscope.aliyuncs.com/api/v1', key: 'NEW_DASHSCOPE_KEY', threshold: 66 });
    } finally {
      host.dispose();
      worker.dispose();
    }
  });
});

describe('workerConfigSync and FrameBridge bug regressions', () => {
  it('initializes baseline signature from GM so options.config is preserved on first buildConfig and falls back on GM error', async () => {
    const { createWorkerConfigSync, stableNonSecretSignature } = await import('../src/engine/workerConfigSync');
    const a = { ...DEFAULT_CONFIG, nested: { b: 2, a: 1 } } as unknown as typeof DEFAULT_CONFIG;
    const b = { ...DEFAULT_CONFIG, nested: { a: 1, b: 2 } } as unknown as typeof DEFAULT_CONFIG;
    expect(stableNonSecretSignature(a)).toBe(stableNonSecretSignature(b));

    let gmState = { ...DEFAULT_CONFIG, score_threshold: 88, api_key: 'SYNTH_GM_KEY_1' };
    let shouldThrow = false;
    const sync = createWorkerConfigSync(
      { ...DEFAULT_CONFIG, score_threshold: 72, api_key: 'SYNTH_OPT_KEY' },
      {
        hasSavedGmConfig: () => true,
        loadConfig: () => {
          if (shouldThrow) throw new Error('gm read failed');
          return gmState;
        },
      },
    );
    // 第一次 buildConfig 不得被 GM 非凭据覆盖（仍保持 options.config 的 72，仅凭据取 GM）
    const first = sync.buildConfig();
    expect(first.score_threshold).toBe(72);
    expect(first.api_key).toBe('SYNTH_GM_KEY_1');

    // GM 读取瞬时异常时安全回退当前有效配置不崩溃
    shouldThrow = true;
    const fallback = sync.buildConfig();
    expect(fallback.score_threshold).toBe(72);
    expect(sync.syncFromGm()).toBe(false);

    // 恢复后若 GM 非凭据确实改变，才整体同步 GM 最新值
    shouldThrow = false;
    gmState = { ...DEFAULT_CONFIG, base_url: 'https://new.example.test', score_threshold: 95, api_key: 'SYNTH_GM_KEY_2' };
    const synced = sync.buildConfig();
    expect(synced.base_url).toBe('https://new.example.test');
    expect(synced.score_threshold).toBe(95);
    expect(synced.api_key).toBe('SYNTH_GM_KEY_2');
  });

  it('respects custom allowOrigin, prefers handshaked peers origin and redacts message fields in successful responses', async () => {
    const customParent = 'https://custom-host.example';
    const customChild = 'https://custom-frame.example';
    const parent = page(`${customParent}/shell`, '<iframe id="f"></iframe>');
    const child = page(`${customChild}/frame`);
    const frame = parent.document.querySelector('iframe')!;
    frame.setAttribute('src', `${customChild}/frame`);
    Object.defineProperty(frame, 'contentWindow', { value: child });

    for (const [to, from] of [[parent, child], [child, parent]]) {
      to.postMessage = ((message: BridgeMessage, origin: string) => {
        if (origin !== from.location.origin && origin !== customParent && origin !== customChild) return;
        receive(to, from, from.location.origin, message);
      }) as typeof to.postMessage;
    }

    const host = new FrameBridgeHost({ win: parent, allowOrigin: customChild });
    const bridgeChild = new FrameBridgeChild({
      win: child,
      parent,
      allowOrigin: customParent,
      redactError: (msg) => msg.replace(/SYNTH_SECRET_99/g, '••••'),
    });
    const rawResult = { ok: true, reason: 'ok with SYNTH_SECRET_99', message: 'SYNTH_SECRET_99', score: 90 };
    bridgeChild.registerHandler('ping', () => rawResult);

    try {
      const res1 = await host.call<typeof rawResult>(child, 'ping', null, 500);
      expect(res1).toEqual({ ok: true, reason: 'ok with ••••', message: '••••', score: 90 });
      expect(rawResult.reason).toContain('SYNTH_SECRET_99');

      // 动态移除 src 后，已建立 peers 绑定的可信 origin 仍应生效
      frame.removeAttribute('src');
      const res2 = await host.call<typeof rawResult>(child, 'ping', null, 500);
      expect(res2.score).toBe(90);

      // 'null' origin 始终被拒绝
      const nullHost = new FrameBridgeHost({ win: parent, allowOrigin: () => true, targetOrigin: 'null' });
      await expect(nullHost.call(child, 'ping', null, 20)).rejects.toThrow(/origin rejected/);
      nullHost.dispose();
    } finally {
      host.dispose();
      bridgeChild.dispose();
    }
  });

  it('prefers fresh allowed iframe src origin over stale peers cache and does not pollute peers before handshake', async () => {
    const firstOrigin = 'https://ipub.unipus.cn';
    const nextOrigin = 'https://ipublish.unipus.cn';
    const parent = page(shell, '<iframe id="f1"></iframe><iframe id="f2"></iframe>');
    const [frame1, frame2] = parent.document.querySelectorAll('iframe');
    const send1 = vi.fn();
    const target1 = {
      postMessage: send1,
      close() {},
      get location(): never { throw new Error('cross origin'); },
    } as unknown as Window;
    Object.defineProperty(frame1, 'contentWindow', { value: target1 });

    const send2 = vi.fn();
    const target2 = {
      postMessage: send2,
      close() {},
      get location(): never { throw new Error('cross origin'); },
    } as unknown as Window;
    Object.defineProperty(frame2, 'contentWindow', { value: target2 });

    const host = new FrameBridgeHost({ win: parent });
    const log = vi.fn();
    host.onNotification('logEvent', log);
    try {
      // 1) 完成首次握手后，peers 绑定 firstOrigin
      frame1.setAttribute('src', `${firstOrigin}/old`);
      const p1 = host.call(target1, 'ping', null, 500);
      const [req1, origin1] = send1.mock.calls[0];
      expect(origin1).toBe(firstOrigin);
      receive(parent, target1, firstOrigin, { ...req1, kind: 'response', ok: true, result: 'old-ok' });
      await expect(p1).resolves.toBe('old-ok');

      // 2) iframe 导航到新的允许域名后，应使用新 src 域名而非旧 peers 缓存
      frame1.setAttribute('src', `${nextOrigin}/new`);
      const p2 = host.call(target1, 'ping', null, 500);
      const [req2, origin2] = send1.mock.calls[1];
      expect(origin2).toBe(nextOrigin);
      receive(parent, target1, nextOrigin, { ...req2, kind: 'response', ok: true, result: 'new-ok' });
      await expect(p2).resolves.toBe('new-ok');

      // 3) 握手超时或 postMessage 抛错不会污染 peers 表
      frame2.setAttribute('src', `${firstOrigin}/unverified`);
      await expect(host.call(target2, 'ping', null, 15)).rejects.toThrow(/timeout/);
      receive(parent, target2, firstOrigin, {
        channel: BRIDGE_CHANNEL,
        kind: 'notification',
        action: 'logEvent',
        payload: 'should-ignore',
      });
      expect(log).not.toHaveBeenCalled();

      frame2.removeAttribute('src');
      await expect(host.call(target2, 'ping', null, 15)).rejects.toThrow(/origin rejected/);
    } finally {
      host.dispose();
    }
  });

  it('forwards forceAutoSubmit boolean without secrets through quiz bridge and nested worker frames', async () => {
    const parent = page(`${shell}/publishpc_default/pc.html#/course-v3:abc`, `<iframe id="ipublish-pc-book-easy-iframe" src="${content}/learner"></iframe>`);
    const child = page(`${content}/learner`, `<iframe id="nested-quiz" src="https://ipublish.unipus.cn/quiz"></iframe>`);
    const grandchild = page('https://ipublish.unipus.cn/quiz');

    const outerFrame = parent.document.querySelector('iframe')!;
    Object.defineProperties(outerFrame, { contentWindow: { value: child }, contentDocument: { value: null } });
    const innerFrame = child.document.querySelector('iframe')!;
    Object.defineProperties(innerFrame, { contentWindow: { value: grandchild }, contentDocument: { value: null } });

    const wire: Array<{ from: string; to: string; message: BridgeMessage }> = [];
    parent.postMessage = ((message: BridgeMessage) => {
      wire.push({ from: 'child', to: 'parent', message });
      receive(parent, child, child.location.origin, message);
    }) as typeof parent.postMessage;
    child.postMessage = ((message: BridgeMessage) => {
      const fromWin = message.kind === 'request' ? parent : grandchild;
      const fromLabel = message.kind === 'request' ? 'parent' : 'grandchild';
      wire.push({ from: fromLabel, to: 'child', message });
      receive(child, fromWin, fromWin.location.origin, message);
    }) as typeof child.postMessage;
    grandchild.postMessage = ((message: BridgeMessage) => {
      wire.push({ from: 'child', to: 'grandchild', message });
      receive(grandchild, child, child.location.origin, message);
    }) as typeof grandchild.postMessage;

    const config = saveConfig({
      ...DEFAULT_CONFIG,
      base_url: 'https://api.example.test',
      model: 'model',
      api_key: 'SYNTH_QUIZ_KEY',
      auto_submit: false,
    });

    const childAutoSubmits: boolean[] = [];
    const grandchildAutoSubmits: boolean[] = [];
    const childWorker = attachIframeWorker(child, child.document, {
      parent,
      sleepFn: async () => undefined,
      orchestratorFactory: ((ctx: Parameters<OrchestratorFactory>[0]) => {
        childAutoSubmits.push(ctx.config.auto_submit);
        return {
          solvePublishQuizInDocument: async (opts: { onCrossOriginQuizFrame?: (w: Window) => Promise<boolean> }) =>
            Boolean(await opts.onCrossOriginQuizFrame?.(grandchild)),
        };
      }) as unknown as OrchestratorFactory,
    });
    const grandchildWorker = attachIframeWorker(grandchild, grandchild.document, {
      parent: child,
      sleepFn: async () => undefined,
      orchestratorFactory: ((ctx: Parameters<OrchestratorFactory>[0]) => {
        grandchildAutoSubmits.push(ctx.config.auto_submit);
        return {
          solvePublishQuizInDocument: async () => true,
        };
      }) as unknown as OrchestratorFactory,
    });

    const host = new FrameBridgeHost({ win: parent });
    const runner = new AppRunner({
      win: parent,
      doc: parent.document,
      config,
      bridgeHost: host,
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
      iframeWaitMs: 0,
      bridgeReadyTimeoutMs: 0,
      bridgePingTimeoutMs: 50,
    });
    try {
      const invokeQuizBridge = runner as unknown as {
        _solveQuizFrameThroughBridge: (w: Window, signal?: AbortSignal, forceAutoSubmit?: boolean) => Promise<boolean>;
      };
      const ok = await invokeQuizBridge._solveQuizFrameThroughBridge(child, undefined, true);
      expect(ok).toBe(true);

      const quizReqs = wire.filter((entry) => entry.message.kind === 'request' && entry.message.action === 'solvePublishQuiz');
      expect(quizReqs).toHaveLength(2);
      for (const req of quizReqs) {
        const payload = req.message.payload as Record<string, unknown>;
        expect(payload.autoSubmit).toBe(true);
        expect('config' in payload).toBe(false);
      }
      expect(JSON.stringify(wire)).not.toContain('SYNTH_QUIZ_KEY');
      expect(JSON.stringify(wire)).not.toContain('"config"');

      expect(childAutoSubmits).toEqual([true]);
      expect(grandchildAutoSubmits).toEqual([true]);
      const { loadConfig } = await import('../src/core/config');
      expect(loadConfig().auto_submit).toBe(false);
    } finally {
      runner.dispose();
      childWorker.dispose();
      grandchildWorker.dispose();
      host.dispose();
    }
  });
});
