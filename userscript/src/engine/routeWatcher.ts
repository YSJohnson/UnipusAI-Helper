/**
 * SPA 路由变化感知。
 *
 * `ucloud.unipus.cn` 是 React SPA：用户从 `/home` 点课程卡片进入
 * `/app/cmgt/resource-detail/{id}` 时不会整页刷新，只触发
 * `history.pushState` / `replaceState` / `popstate` / `hashchange`。
 * 若不感知，工作台会一直拿着旧的 `pageKind` 做判断（例如认为当前还是首页，
 * 拒绝扫描任务）。
 *
 * 这里只做「轻度包装」：保留原生行为与返回值，幂等安装，`pagehide` 时还原。
 *
 * 注意：SPA 切路由时播放器 DOM 往往要过几百 ms 才挂载完，只在事件瞬间比较一次
 * `pageKind` 会永久漏掉 `onPageReady()`。因此每次路由事件后还会在接下来几秒内
 * 轮询复检，一旦识别出目录/播放器页就补调一次。
 */

import type { AppRunner } from './runner';
import { shouldRunPageReady } from './runner';

type AnyWindow = Window & typeof globalThis;

interface RoutedFunction {
  __unipusRouted?: boolean;
}

/** 路由事件后的复检节奏：500ms × 12 = 6s。 */
export const ROUTE_RECHECK_INTERVAL_MS = 500;
export const ROUTE_RECHECK_ATTEMPTS = 12;

/**
 * 轻度包装 `history.pushState` / `replaceState`，返回幂等的还原函数。
 */
export function patchHistoryMethod(
  history: History,
  name: 'pushState' | 'replaceState',
  onChange: () => void,
): () => void {
  const record = history as unknown as Record<string, unknown>;
  const original = record[name];
  if (typeof original !== 'function') return () => undefined;
  const originalFn = original as (...args: unknown[]) => unknown;
  if ((originalFn as unknown as RoutedFunction).__unipusRouted) {
    return () => undefined;
  }
  const wrapper = function routeHook(this: History, ...args: unknown[]): unknown {
    const result = originalFn.apply(this, args);
    try {
      onChange();
    } catch {
      // 路由感知失败不能影响页面自身导航
    }
    return result;
  };
  (wrapper as unknown as RoutedFunction).__unipusRouted = true;
  try {
    record[name] = wrapper;
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      record[name] = originalFn;
    } catch {
      // ignore
    }
  };
}

export interface RouteWatcher {
  dispose(): void;
  /** 手动触发一次路由检查（测试用）。 */
  check(): void;
}

export interface RouteWatcherOptions {
  recheckIntervalMs?: number;
  recheckAttempts?: number;
}

/**
 * 监听路由变化：刷新 `pageKind`，必要时补调 `onPageReady()`（例如从 `/home`
 * SPA 切入 `/app/cmgt/resource-detail/...` 时恢复断点续跑）。
 */
export function installRouteWatcher(
  win: AnyWindow,
  runner: AppRunner,
  options: RouteWatcherOptions = {},
): RouteWatcher {
  const cleanups: Array<() => void> = [];
  const intervalMs = Math.max(50, Math.trunc(options.recheckIntervalMs ?? ROUTE_RECHECK_INTERVAL_MS));
  const attempts = Math.max(0, Math.trunc(options.recheckAttempts ?? ROUTE_RECHECK_ATTEMPTS));
  let handling = false;
  let recheckTimer: ReturnType<typeof setInterval> | null = null;
  let recheckLeft = 0;
  const currentRouteKey = (kind: string): string => {
    let href = '';
    try {
      href = String(win.location?.href ?? '');
    } catch {
      href = '';
    }
    return `${kind}|${href}`;
  };

  /** 已经处理过的 `pageKind|href`，避免同一路由重复触发，同时支持同类型切页与往返复用。 */
  let handledKey: string = currentRouteKey(runner.pageKind);

  const stopRecheck = (): void => {
    if (recheckTimer !== null) {
      clearInterval(recheckTimer);
      recheckTimer = null;
    }
    recheckLeft = 0;
  };

  const syncRoute = (): boolean => {
    const kind = runner.refreshPageKind();
    const key = currentRouteKey(kind);
    if (!shouldRunPageReady(kind)) {
      handledKey = key;
      return false;
    }
    if (key !== handledKey) {
      handledKey = key;
      void runner.onPageReady();
      return true;
    }
    return false;
  };

  const recheckTick = (): void => {
    try {
      if (syncRoute()) {
        stopRecheck();
        return;
      }
    } catch {
      // 路由感知失败不能影响主流程
    }
    recheckLeft -= 1;
    if (recheckLeft <= 0) stopRecheck();
  };

  const startRecheck = (): void => {
    if (attempts <= 0) return;
    if (recheckTimer !== null) {
      recheckLeft = attempts;
      return;
    }
    recheckLeft = attempts;
    try {
      recheckTimer = setInterval(recheckTick, intervalMs);
    } catch {
      recheckTimer = null;
    }
  };

  const check = (): void => {
    if (handling) return;
    handling = true;
    try {
      syncRoute();
    } catch {
      // 路由感知失败不能影响主流程
    } finally {
      handling = false;
    }
    // 播放器/目录 DOM 可能晚几百 ms 才挂载：事件后继续复检一段时间
    startRecheck();
  };

  for (const event of ['popstate', 'hashchange'] as const) {
    try {
      win.addEventListener(event, check);
      cleanups.push(() => {
        try {
          win.removeEventListener(event, check);
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  }

  try {
    const history = win.history;
    if (history) {
      cleanups.push(patchHistoryMethod(history, 'pushState', check));
      cleanups.push(patchHistoryMethod(history, 'replaceState', check));
    }
  } catch {
    // ignore
  }

  return {
    check,
    dispose(): void {
      stopRecheck();
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      cleanups.length = 0;
    },
  };
}
