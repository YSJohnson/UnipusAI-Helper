/**
 * 油猴 / 脚本猫唯一总入口。
 *
 * 执行顺序：
 * 1. 模块顶层（`@run-at document-start`）立即安装 document-start 钩子；
 * 2. DOMContentLoaded 后同步登录态、启动弹窗清理；
 * 3. 子 iframe → 只启动 `attachIframeWorker`（执行器 + 日志回传）；
 *    顶层窗口 → 启动 `AppRunner` + 挂载 `WorkbenchUI` + 注册 GM 菜单 + `onPageReady`；
 * 4. 暴露只读的 `window.__unipusHelper` 调试句柄。
 */

import { syncAuthState } from './api/token';
// 弹窗清理器已由 `bootstrapDocumentStart()` 在 document-start 幂等安装，
// 这里不再重复调用 `startPopupWatcher()`（P1-2：否则会挂两份定时器）。
import { bootstrapDocumentStart } from './browser/bootstrap';
import { loadConfig } from './core/config';
import { getPageWindow } from './core/gm';
import type { AppSnapshot } from './engine/runner';
import { AppRunner, attachIframeWorker } from './engine/runner';
import type { IframeWorkerHandle } from './engine/runner';
import { installRouteWatcher } from './engine/routeWatcher';
import { installMediaFastSkipWatcher } from './solvers/mediaSolvers';
import { WorkbenchUI } from './ui/workbench';
import type { LogEntry } from './types/models';

interface HelperDebugHandle {
  readonly version: string;
  readonly mode: 'top' | 'iframe';
  readonly runner?: AppRunner;
  readonly ui?: WorkbenchUI;
  readonly worker?: IframeWorkerHandle;
  readonly snapshot?: () => AppSnapshot;
  readonly logs?: () => readonly LogEntry[];
}

declare global {
  interface Window {
    __unipusHelper?: HelperDebugHandle;
    __unipusHelperInitialized?: boolean;
  }
}

const VERSION = (() => {
  try {
    return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.1.3';
  } catch {
    return '0.1.3';
  }
})();

// @run-at document-start：必须在模块顶层同步执行（顶层与 iframe 都幂等）
// P0-1：显式传页面真实窗口（`unsafeWindow`），否则钩子会装到沙箱 `window` 上，
// 页面侧（submit 监控 / 后台守卫 / 虚拟麦克风）恒读不到。
bootstrapDocumentStart(getPageWindow());

function resolveDocument(win: Window | null): Document | null {
  try {
    return win?.document ?? (typeof document !== 'undefined' ? document : null);
  } catch {
    return null;
  }
}

function installDebugHandle(win: Window, handle: HelperDebugHandle): void {
  const frozen = Object.freeze(handle);
  try {
    Object.defineProperty(win, '__unipusHelper', {
      configurable: true,
      enumerable: false,
      get: () => frozen,
    });
  } catch {
    win.__unipusHelper = frozen;
  }
}

function init(): void {
  const win = getPageWindow();
  const doc = resolveDocument(win);
  if (!win || !doc) return;
  if (win.__unipusHelperInitialized) return;
  win.__unipusHelperInitialized = true;

  const config = loadConfig();
  let auth: ReturnType<typeof syncAuthState> | null = null;
  try {
    auth = syncAuthState(win, config.token_full);
  } catch {
    auth = null;
  }

  let isTop = true;
  try {
    isTop = win.self === win.top;
  } catch {
    isTop = false;
  }

  if (!isTop) {
    const worker = attachIframeWorker(win, doc, { config });
    const fastSkipWatcher = installMediaFastSkipWatcher(
      doc,
      () => Boolean(loadConfig().media_fast_skip),
      { log: (message) => worker.logger.info(message) },
    );
    worker.logger.info(
      `UnipusAI-Helper v${VERSION} 子页面执行器已就绪（${worker.pageKind}）`,
    );
    installDebugHandle(win, {
      version: VERSION,
      mode: 'iframe',
      worker,
      logs: () => worker.logger.entries,
    });
    win.addEventListener(
      'pagehide',
      () => {
        fastSkipWatcher.dispose();
        worker.dispose();
      },
      { once: true },
    );
    return;
  }

  const runner = new AppRunner({ win, doc, config, version: VERSION });
  const fastSkipWatcher = installMediaFastSkipWatcher(
    doc,
    () => Boolean(runner.config.media_fast_skip),
    { log: (message) => runner.logger.info(message) },
  );
  const ui = new WorkbenchUI({ runner, win, doc });
  ui.registerMenuCommands();
  // SPA 路由感知：ucloud.unipus.cn 是 React 应用，跨页不整页刷新
  const routeWatcher = installRouteWatcher(win as Window & typeof globalThis, runner);
  if (!auth?.jwt) runner.setStatus('等待登录');
  runner.logger.info(`UnipusAI-Helper v${VERSION} 工作台已就绪`);
  void runner.onPageReady();

  installDebugHandle(win, {
    version: VERSION,
    mode: 'top',
    runner,
    ui,
    snapshot: () => runner.snapshot(),
    logs: () => runner.logger.entries,
  });

  win.addEventListener(
    'pagehide',
    () => {
      fastSkipWatcher.dispose();
      routeWatcher.dispose();
      ui.destroy();
      runner.dispose();
    },
    { once: true },
  );
}

function scheduleBoot(): void {
  const win = getPageWindow();
  const doc = resolveDocument(win);
  if (!doc) return;
  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', () => init(), { once: true });
  } else {
    init();
  }
}

scheduleBoot();
