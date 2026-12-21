/**
 * 成品包（`dist/unipus-ai-helper.user.js`）离线冒烟测试。
 *
 * 与单元测试不同，这里直接执行**构建产物**本身，模拟真实 Tampermonkey /
 * ScriptCat 环境：注入 GM_* 全局函数（其中 `GM_xmlhttpRequest` 刻意返回
 * `undefined`，模拟 ScriptCat / 部分油猴实现），验证：
 * - UserScript Header 元数据完整（含 `@match` / `@grant` / `@connect`，且无 `@noframes`）；
 * - 构建产物语法合法；
 * - 页面级钩子（提交监控 / 后台守卫 / 虚拟麦克风 / open 捕获）全部装在**独立的
 *   `unsafeWindow`** 上（模拟真实 TM/ScriptCat 沙箱隔离，P0-1）；
 * - 顶层窗口挂载工作台、注册 6 个菜单、GM 请求在返回 `undefined` 时仍能成功完成；
 * - 子 iframe 只跑执行器，不重复挂载悬浮窗；
 * - SPA 路由变化后 `pageKind` 自动刷新。
 *
 * 运行前需先构建：`npm --prefix userscript run build`。
 */

// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM, ResourceLoader, VirtualConsole } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { version } from '../package.json';
import { AppRunner } from '../src/engine/runner';
import { installRouteWatcher } from '../src/engine/routeWatcher';
import { resetGmMemoryForTest, setGmAdapterForTest } from '../src/core/gm';

const BUNDLE_PATH = path.resolve(__dirname, '../../dist/unipus-ai-helper.user.js');
const BUNDLE_CODE = readFileSync(BUNDLE_PATH, 'utf8');
const READABLE_BUNDLE_PATH = path.resolve(__dirname, '../../dist/unipus-ai-helper.readable.user.js');
const READABLE_BUNDLE_CODE = readFileSync(READABLE_BUNDLE_PATH, 'utf8');

const TOP_URL = 'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824';
const IFRAME_URL = 'https://ipub.unipus.cn/book/1';

const REQUIRED_MATCH_HOSTS = [
  'ucloud.unipus.cn',
  'ucontent.unipus.cn',
  'uai.unipus.cn',
  'ipub.unipus.cn',
];

const REQUIRED_GRANTS = [
  'GM_xmlhttpRequest',
  'GM_getValue',
  'GM_setValue',
  'GM_deleteValue',
  'GM_registerMenuCommand',
  'unsafeWindow',
];

const EXPECTED_MENUS = [
  '显示 / 隐藏 U校园 AI 工作台',
  '折叠 / 展开 U校园 AI 工作台',
  '重置工作台位置',
  '快速处理当前页',
  '清除官方答案缓存',
  '导出当前页面结构快照',
];

interface GmCapture {
  menus: Map<string, () => void>;
  requests: Array<Record<string, unknown>>;
  store: Map<string, unknown>;
}

interface BrowserHarness {
  dom: InstanceType<typeof JSDOM>;
  // jsdom 的 Window 与 DOM lib 不完全兼容，这里统一放宽类型便于注入 GM_* 与调试句柄
  win: any;
  /** 与沙箱 `win` 完全独立的页面真实窗口（expando 互不可见）。 */
  unsafe: any;
  errors: unknown[];
  capture: GmCapture;
  dispose(): void;
}

const CHAT_COMPLETION_BODY = JSON.stringify({
  id: 'chatcmpl-smoke',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-4o-mini',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'pong' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

/**
 * 模拟 Tampermonkey / ScriptCat 的页面真实窗口：与沙箱 `window` **不同的对象**。
 *
 * - 写入（`__ucRec` / `__unipusSubmitMonitor` / ...）只落到本对象的 expando 上，
 *   不会污染沙箱 `win`，也不会被沙箱代码误读；
 * - 读取回退到真实 `win`（`document` / `location` / `navigator` …）；
 * - 函数属性统一绑定到 `win`，避免 `this` 漂移。
 */
function createUnsafeWindow(win: any): any {
  const expando: Record<string | symbol, unknown> = Object.create(null);
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop in expando) return expando[prop];
        const value = win[prop];
        return typeof value === 'function' ? value.bind(win) : value;
      },
      set(_target, prop, value) {
        expando[prop] = value;
        return true;
      },
      has(_target, prop) {
        return prop in expando || prop in win;
      },
      defineProperty(_target, prop, descriptor) {
        if ('value' in descriptor) {
          expando[prop] = descriptor.value;
        } else {
          Object.defineProperty(expando, prop, descriptor);
        }
        return true;
      },
      deleteProperty(_target, prop) {
        delete expando[prop];
        return true;
      },
    },
  );
}

/** 模拟 ScriptCat：`GM_xmlhttpRequest` 返回 `undefined`，但请求确实已发出。 */
function injectGmGlobals(win: BrowserHarness['win'], capture: GmCapture): void {
  win.GM_getValue = (key: string, fallback: unknown): unknown =>
    capture.store.has(key) ? capture.store.get(key) : fallback;
  win.GM_setValue = (key: string, value: unknown): void => {
    capture.store.set(key, JSON.parse(JSON.stringify(value ?? null)));
  };
  win.GM_deleteValue = (key: string): void => {
    capture.store.delete(key);
  };
  win.GM_listValues = (): string[] => [...capture.store.keys()];
  win.GM_registerMenuCommand = (name: string, callback: () => void): number => {
    capture.menus.set(name, callback);
    return capture.menus.size;
  };
  win.GM_addStyle = (css: string): HTMLStyleElement => {
    const style = win.document.createElement('style');
    style.textContent = css;
    return style;
  };
  win.GM_xmlhttpRequest = (details: Record<string, any>): undefined => {
    capture.requests.push(details);
    setTimeout(() => {
      try {
        details.onload?.({
          status: 200,
          statusText: 'OK',
          readyState: 4,
          finalUrl: details.url,
          responseHeaders: 'content-type: application/json',
          response: CHAT_COMPLETION_BODY,
          responseText: CHAT_COMPLETION_BODY,
        });
      } catch (error) {
        capture.requests.push({ callbackError: String(error) });
      }
    }, 0);
    // 关键：ScriptCat / 部分油猴实现不返回 handle
    return undefined;
  };
  // P0-1：真实 TM 沙箱下 `unsafeWindow !== window`，必须用独立对象才能发现装错窗口。
  win.unsafeWindow = createUnsafeWindow(win);
}

class StubResourceLoader extends ResourceLoader {
  fetch(): Promise<Buffer> {
    return Promise.resolve(
      Buffer.from(
        '<!doctype html><html><head><title>v3 quiz</title></head><body><div id="app">v3</div></body></html>',
        'utf8',
      ),
    );
  }
}

function createHarness(url: string, options: { resources?: boolean } = {}): BrowserHarness {
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error: unknown) => errors.push(error));

  const dom = new JSDOM(
    '<!doctype html><html><head><title>UnipusAI-Helper smoke</title></head><body></body></html>',
    {
      url,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
      virtualConsole,
      resources: options.resources ? new StubResourceLoader() : undefined,
    },
  );

  const win = dom.window as unknown as BrowserHarness['win'];
  const capture: GmCapture = { menus: new Map(), requests: [], store: new Map() };
  injectGmGlobals(win, capture);
  win.addEventListener('error', (event: unknown) => {
    errors.push(event);
  });

  return {
    dom,
    win,
    unsafe: win.unsafeWindow,
    errors,
    capture,
    dispose(): void {
      try {
        dom.window.close();
      } catch {
        // ignore
      }
    },
  };
}

/** 在目标窗口内执行构建产物（`@run-at document-start` 等价时机）。 */
function runBundle(win: BrowserHarness['win']): void {
  win.eval(BUNDLE_CODE);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${message}`);
}

function headerUrls(keyword: string): string[] {
  const pattern = new RegExp(`^// @${keyword}\\s+(\\S+)\\s*$`, 'gm');
  return [...BUNDLE_CODE.matchAll(pattern)].map((match) => match[1]);
}

describe('dist/unipus-ai-helper.user.js · UserScript Header', () => {
  it('contains the full metadata block', () => {
    expect(BUNDLE_CODE.startsWith('// ==UserScript==')).toBe(true);
    expect(BUNDLE_CODE).toContain('// ==/UserScript==');
    expect(BUNDLE_CODE).toMatch(/^\/\/ @name\s+\S+/m);
    expect(BUNDLE_CODE.match(/^\/\/ @version\s+(\S+)\s*$/m)?.[1]).toBe(version);
    expect(BUNDLE_CODE).toMatch(/^\/\/ @run-at\s+document-start\s*$/m);
    // 油猴脚本列表中的图标由内联 SVG Data URI 的 @icon 提供，避免外部图标失效导致列表留空。
    const icons = headerUrls('icon');
    expect(icons).toHaveLength(1);
    expect(icons[0]).toMatch(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/);
    const decodedSvg = Buffer.from(icons[0].slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
    expect(decodedSvg).toContain('<svg');
    expect(decodedSvg).toContain('</svg>');
  });

  it('matches every required host', () => {
    const matches = headerUrls('match');
    expect(matches.length).toBeGreaterThan(0);
    for (const host of REQUIRED_MATCH_HOSTS) {
      expect(matches.some((pattern) => pattern.includes(host))).toBe(true);
    }
  });

  it('grants the GM APIs it relies on and connects everywhere', () => {
    const grants = headerUrls('grant');
    for (const grant of REQUIRED_GRANTS) {
      expect(grants).toContain(grant);
    }
    expect(headerUrls('connect')).toContain('*');
    // AI 快捷预设的服务商域名必须可直连（`@connect` 缺失会被油猴拦截）
    for (const host of ['api.deepseek.com', 'api.openai.com', 'openrouter.ai', 'api.siliconflow.cn']) {
      expect(headerUrls('connect')).toContain(host);
    }
    // P2-2：工作台样式走 Shadow DOM `<style>`，源码零调用 `GM_addStyle` → 不再声明
    expect(grants).not.toContain('GM_addStyle');
  });

  it('does not disable frames (v3 ipub iframe must be injected)', () => {
    expect(/^\/\/ @noframes\s*$/m.test(BUNDLE_CODE)).toBe(false);
  });
});

describe('dist/unipus-ai-helper.user.js · 语法合法性', () => {
  it('compiles without syntax errors', () => {
    expect(() => new Script(BUNDLE_CODE, { filename: 'unipus-ai-helper.user.js' })).not.toThrow();
    expect(() => new Function(BUNDLE_CODE)).not.toThrow();
  });
});

describe('dist/unipus-ai-helper.readable.user.js · 第三方脚本站分发包', () => {
  it('has valid metadata without external update/download URLs and stays under 2 MiB', () => {
    expect(READABLE_BUNDLE_CODE.startsWith('// ==UserScript==')).toBe(true);
    expect(READABLE_BUNDLE_CODE).toContain('// ==/UserScript==');
    expect(READABLE_BUNDLE_CODE.match(/^\/\/ @version\s+(\S+)\s*$/m)?.[1]).toBe(version);
    expect(READABLE_BUNDLE_CODE).toMatch(/^\/\/ @license\s+AGPL-3\.0-or-later\s*$/m);
    expect(/^\/\/ @downloadURL\b/m.test(READABLE_BUNDLE_CODE)).toBe(false);
    expect(/^\/\/ @updateURL\b/m.test(READABLE_BUNDLE_CODE)).toBe(false);
    // Greasy Fork 要求未压缩可读源码且单文件不超过 2 MiB
    expect(READABLE_BUNDLE_CODE.split('\n').length).toBeGreaterThan(200);
    expect(Buffer.byteLength(READABLE_BUNDLE_CODE, 'utf8')).toBeLessThan(2 * 1024 * 1024);
  });

  it('compiles without syntax errors', () => {
    expect(
      () => new Script(READABLE_BUNDLE_CODE, { filename: 'unipus-ai-helper.readable.user.js' }),
    ).not.toThrow();
  });
});

describe('dist/unipus-ai-helper.user.js · 顶层窗口', () => {
  it('keeps one workbench ready message across same-tab reloads', async () => {
    const first = createHarness(TOP_URL);
    const next = createHarness(TOP_URL);
    try {
      runBundle(first.win);
      await waitFor(() => Boolean(first.unsafe.__unipusHelper), '首次挂载');
      next.unsafe.name = first.unsafe.name;
      next.capture.store = first.capture.store;
      first.unsafe.__unipusHelper.runner.logger.info('before reload');
      runBundle(next.win);
      await waitFor(() => Boolean(next.unsafe.__unipusHelper), '刷新后挂载');
      const messages = next.unsafe.__unipusHelper.logs().map((entry: { message: string }) => entry.message);
      expect(messages).toContain('before reload');
      expect(messages.filter((text: string) => text.endsWith('工作台已就绪'))).toHaveLength(1);
    } finally {
      first.dispose();
      next.dispose();
    }
  });

  it('boots at document-start, mounts the workbench and survives undefined GM requests', async () => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
    const harness = createHarness(TOP_URL);
    const { win, unsafe, capture, errors } = harness;
    try {
      // 先确认夹具真的是“沙箱≠页面窗口”
      expect(unsafe).not.toBe(win);
      expect(() => runBundle(win)).not.toThrow();

      // P0-1：document-start 钩子必须同步装到页面真实窗口（unsafeWindow）上
      expect(unsafe.__ucRec).toBeTruthy();
      expect(unsafe.__unipusSubmitMonitor).toBeTruthy();
      expect(unsafe.__ucBgGuard).toBeTruthy();
      expect(unsafe.__unipusOpenCapture).toBeTruthy();
      // … 且绝不残留在沙箱 window 上
      expect(win.__ucRec).toBeUndefined();
      expect(win.__unipusSubmitMonitor).toBeUndefined();
      expect(win.__ucBgGuard).toBeUndefined();
      expect(win.__unipusOpenCapture).toBeUndefined();

      await waitFor(() => Boolean(unsafe.__unipusHelper), '顶层 runner 初始化');
      expect(unsafe.__unipusHelper?.mode).toBe('top');

      await waitFor(
        () => Boolean(win.document.getElementById('unipus-ai-helper-host')),
        '悬浮工作台挂载',
      );
      const host = win.document.getElementById('unipus-ai-helper-host')!;
      expect(host).toBeTruthy();
      expect(host.shadowRoot).toBeTruthy();

      // 6 个 GM 菜单命令
      expect(capture.menus.size).toBe(EXPECTED_MENUS.length);
      expect([...capture.menus.keys()]).toEqual(EXPECTED_MENUS);

      // 配置 mock AI 参数后，GM_xmlhttpRequest 返回 undefined 仍能完成请求
      const runner = unsafe.__unipusHelper!.runner!;
      const updated = runner.updateConfig({
        base_url: 'https://api.example.com/v1',
        api_key: 'sk-smoke-test',
        model: 'gpt-4o-mini',
      });
      expect(updated.ok).toBe(true);

      const result = await runner.testApiConnection();
      expect(result.apiOk).toBe(true);
      expect(result.apiFail).toBe(false);
      expect(capture.requests.length).toBeGreaterThan(0);
      const request = capture.requests[0];
      expect(String(request.url)).toBe('https://api.example.com/v1/chat/completions');
      expect(request.callbackError).toBeUndefined();

      expect(errors).toEqual([]);
    } finally {
      harness.dispose();
    }
  });
});

describe('dist/unipus-ai-helper.user.js · 子 iframe', () => {
  it('runs as iframe worker inside ipub v3 frame without mounting a second panel', async () => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
    const parent = createHarness(TOP_URL, { resources: true });
    try {
      const frame = parent.win.document.createElement('iframe');
      frame.setAttribute('src', IFRAME_URL);
      parent.win.document.body.appendChild(frame);

      await waitFor(
        () => {
          const child = frame.contentWindow as unknown as BrowserHarness['win'] | null;
          return Boolean(child && child.document.readyState === 'complete');
        },
        '子 iframe 文档加载',
      );

      const childWin = frame.contentWindow as unknown as BrowserHarness['win'];
      expect(childWin.location.href).toBe(IFRAME_URL);
      expect(childWin.self).not.toBe(childWin.top);

      const childCapture: GmCapture = { menus: new Map(), requests: [], store: new Map() };
      injectGmGlobals(childWin, childCapture);
      const childErrors: unknown[] = [];
      childWin.addEventListener('error', (event: unknown) => childErrors.push(event));

      expect(() => runBundle(childWin)).not.toThrow();
      await waitFor(() => Boolean(childWin.unsafeWindow.__unipusHelper), '子页面执行器初始化');

      expect(childWin.unsafeWindow.__unipusHelper?.mode).toBe('iframe');
      expect(childWin.document.getElementById('unipus-ai-helper-host')).toBeNull();
      expect(childCapture.menus.size).toBe(0);
      expect(childErrors).toEqual([]);
    } finally {
      parent.dispose();
    }
  });
});

describe('AppRunner · SPA 路由变化', () => {
  it('refreshes pageKind after history.pushState from /home into a course directory', async () => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucloud.unipus.cn/home',
    });
    const win = dom.window as unknown as BrowserHarness['win'];
    const capture: GmCapture = { menus: new Map(), requests: [], store: new Map() };
    injectGmGlobals(win, capture);

    const runner = new AppRunner({ win, doc: dom.window.document });
    const watcher = installRouteWatcher(win, runner);
    try {
      expect(runner.pageKind).toBe('ucloud_home');

      win.history.pushState({}, '', '/app/cmgt/resource-detail/999');

      expect(runner.pageKind).toBe('ucloud_directory');
      expect(runner.snapshot().pageKind).toBe('ucloud_directory');
    } finally {
      watcher.dispose();
      runner.dispose();
      dom.window.close();
    }
  });

  it('rechecks after the route change so an async-mounted player still resumes', async () => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucontent.unipus.cn/',
    });
    const win = dom.window as unknown as BrowserHarness['win'];
    const capture: GmCapture = { menus: new Map(), requests: [], store: new Map() };
    injectGmGlobals(win, capture);

    const runner = new AppRunner({ win, doc: dom.window.document });
    const watcher = installRouteWatcher(win, runner, {
      recheckIntervalMs: 10,
      recheckAttempts: 30,
    });
    const onReady = vi.spyOn(runner, 'onPageReady').mockResolvedValue(undefined);
    try {
      expect(runner.pageKind).toBe('other');
      win.history.pushState({}, '', '/index.html#/home');
      // 路由已变，但播放器 iframe 还没挂载 → 事件瞬间识别不出可运行页面
      expect(onReady).toHaveBeenCalledTimes(0);

      // 模拟播放器异步挂载
      const frame = win.document.createElement('iframe');
      frame.id = 'ipublish-pc-book-easy-iframe';
      win.document.body.appendChild(frame);

      const deadline = Date.now() + 2000;
      while (onReady.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(runner.pageKind).toBe('player_v3_shell');
      expect(onReady).toHaveBeenCalledTimes(1);
    } finally {
      watcher.dispose();
      runner.dispose();
      dom.window.close();
    }
  });
});
