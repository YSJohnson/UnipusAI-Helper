/**
 * `@run-at document-start` 页面上下文安装器。
 *
 * 与 Python 侧对应关系：
 * - `installBackgroundGuard`  ← `BACKGROUND_GUARD_JS`（反后台节流）
 * - `installVirtualMicHook`   ← `RECORD_MIC_BOOTSTRAP_JS`（虚拟麦克风）
 * - `installSubmitNetworkHook`← `_install_submit_network_hook`（提交网络监控）
 * - `dismissKnownPopups`      ← `PopupWatcher` / `dismiss_rules_popup`
 *
 * 所有安装器都是幂等的；重复调用不会重复包装 fetch / getUserMedia。
 */

import { getPageWindow } from '../core/gm';
import { isReallyVisible, resolveWindow, type AnyWindow } from './domUtils';
import { elementText } from './domUtils';

// --------------------------------------------------------------------------- //
// 类型声明
// --------------------------------------------------------------------------- //

export interface BackgroundGuard {
  installed: boolean;
  rafFallbackActive: boolean;
  allowEvents: boolean;
}

export interface SubmitMonitor {
  reqCount: number;
  inFlight: number;
  gradingPending: boolean;
  submitSucceeded: boolean;
  lastError: string;
  reset(): void;
}

export interface VirtualMicState {
  armed: boolean;
  hasBuffer: boolean;
  calls: number;
  dur: number;
  srcDur: number;
  pad: number;
  maxDur: number;
  queued: number;
}

/**
 * `window.open` 捕获器（目录任务点击专用）。
 *
 * 目录页的任务处理器通常在 `onClick` 里 `window.open(url)`，浏览器会把这种
 * 「异步点击上下文」里的 `window.open` 当弹窗直接拦截 → 点击后页面毫无反应。
 * 工作台在点击前后短暂开启本捕获器，把 URL 改成同标签页 `location.assign`。
 */
export interface OpenCaptureState {
  /** 关闭时 100% 透传原生 `window.open`。 */
  active: boolean;
  /** 被拦截 `window.open` 的原始 URL（按调用顺序）。 */
  urls: string[];
  /** `true`（默认）= 直接同标签页跳转；`false` = 先试原生，弹窗被拦截时再兜底。 */
  redirectSameTab: boolean;
}

export interface VirtualMicController {
  armed: boolean;
  buf: AudioBuffer | null;
  ctx: AudioContext | null;
  pad: number;
  calls: number;
  dur: number;
  srcDur: number;
  maxDur: number;
  rolePlayQueue: AudioBuffer[];
  ctxOf(): AudioContext;
  stream(): MediaStream;
  loadAudioBytes(
    data: ArrayBuffer | Uint8Array,
    pad?: number,
    maxDur?: number,
  ): Promise<{
    ok: boolean;
    dur?: number;
    srcDur?: number;
    sr?: number;
    pad?: number;
    maxDur?: number;
    reused?: boolean;
    error?: string;
  }>;
  arm(flag: boolean): VirtualMicState;
  decodeAudioBytes?(data: ArrayBuffer | Uint8Array): Promise<AudioBuffer | null>;
  pushRolePlayBuffers(buffers: AudioBuffer[]): VirtualMicState;
  clearRolePlayQueue(): VirtualMicState;
  playNextRolePlay?(): boolean;
  playBuffered?(): boolean;
  getState(): VirtualMicState;
}

interface PageWindowExtensions {
  __ucRec?: VirtualMicController;
  __ucBgGuard?: BackgroundGuard;
  __unipusBgGuardInstalled?: boolean;
  __unipusSubmitMonitor?: SubmitMonitor;
  __unipusSubmitHookInstalled?: boolean;
  __unipusOpenCapture?: OpenCaptureState;
  __unipusOpenCaptureInstalled?: boolean;
  __unipusPopupWatcherStop?: (() => void) | null;
  __unipusBootstrapped?: boolean;
  __unipusBootstrapStop?: () => void;
}

type ExtendedWindow = AnyWindow & PageWindowExtensions;

const BG_GUARD_EVENT_TYPES = new Set(['visibilitychange', 'webkitvisibilitychange']);
/**
 * P1-3：`blur` 不能直接丢弃注册。U 校园自身（React 16 表单校验、失焦保存、
 * 播放器失焦暂停）在 `document` / `window` 上做 blur 委托，从 document-start 起
 * 一律丢掉会让这些功能永久失效。这里改成「注册但条件过滤」：仅在
 * `allowEvents === false` + 真实用户事件（`isTrusted`）+ 目标是 window 时吞掉，
 * 程序派发的 `blur` 与 `allowEvents === true` 时都能正常到达业务监听器。
 */
const BG_GUARD_GATED_EVENT_TYPES = new Set(['blur']);
const SUBMIT_URL_RE = /(?:submit|grade\/content)(?:[/?#]|$)/i;

/**
 * P0-1：`@grant` 非空时脚本运行在 TM/ScriptCat 沙箱里，`window` 是沙箱代理对象，
 * 页面侧（`unsafeWindow`）读不到沙箱上的 expando。因此：
 * - 显式传入 `win` 时优先用它；
 * - 未传入时**先取页面真实窗口**（`getPageWindow()` → `unsafeWindow`），再回退沙箱 `window`。
 */
function pageWindow(win?: Window | null): ExtendedWindow | null {
  const resolved = win ?? getPageWindow() ?? resolveWindow(null);
  return resolved as ExtendedWindow | null;
}

function defineGetter(target: object | null, prop: string, value: unknown): void {
  if (!target) return;
  try {
    Object.defineProperty(target, prop, {
      configurable: true,
      get: () => value,
    });
  } catch {
    // ignore
  }
}

// --------------------------------------------------------------------------- //
// 后台可见性守卫
// --------------------------------------------------------------------------- //

/**
 * 覆写 `document.hidden/visibilityState/hasFocus`，拦截后台事件，并为
 * `requestAnimationFrame` 增加 80ms 定时器兜底。
 */
/**
 * 安装 `window.open` 可控拦截钩子（幂等）。
 *
 * - `active === false`：完全透传原生 `window.open`（返回值、异常都不改）；
 * - `active === true`：记录 URL；`redirectSameTab` 为 `true` 或原生返回 `null`
 *   （被 Chrome/Edge 弹窗拦截）时，改用 `location.assign(url)` 在当前标签页打开。
 */
export function installOpenCapture(win?: Window | null): OpenCaptureState | null {
  const page = pageWindow(win);
  if (!page) return null;
  if (page.__unipusOpenCapture && page.__unipusOpenCaptureInstalled) {
    return page.__unipusOpenCapture;
  }
  const state: OpenCaptureState = { active: false, urls: [], redirectSameTab: true };
  type OpenFn = (
    url?: string | URL,
    target?: string,
    features?: string,
  ) => Window | null;
  const record = page as unknown as { open?: OpenFn };
  const nativeOpen =
    typeof record.open === 'function' ? record.open.bind(page) : null;

  const navigate = (url: string): void => {
    let target = url;
    try {
      target = new URL(url, page.location?.href ?? '').href;
    } catch {
      target = url;
    }
    try {
      page.location.assign(target);
      return;
    } catch {
      // ignore
    }
    try {
      page.location.href = target;
    } catch {
      // ignore
    }
  };

  const patched: OpenFn = function openPatched(url, target, features) {
    const raw = String(url ?? '').trim();
    if (!state.active) {
      return nativeOpen ? nativeOpen(url, target, features) : null;
    }
    // P1-4：空 URL / `about:blank` 是站点「先开窗再 document.write」的常见写法。
    // 返回 `null` 会让业务脚本直接抛 `TypeError`，必须原样透传给原生实现。
    if (!raw || raw === 'about:blank') {
      return nativeOpen ? nativeOpen(url, target, features) : null;
    }
    state.urls.push(raw);
    // 捕获到真实任务 URL 后立即失活，避免误吞后续非任务弹窗（音频上传、试卷预览）。
    state.active = false;
    if (!state.redirectSameTab && nativeOpen) {
      let handle: Window | null = null;
      try {
        handle = nativeOpen(url, target, features);
      } catch {
        handle = null;
      }
      if (handle) return handle;
    }
    navigate(raw);
    return null;
  };

  try {
    record.open = patched;
  } catch {
    return null;
  }
  page.__unipusOpenCapture = state;
  page.__unipusOpenCaptureInstalled = true;
  return state;
}

/**
 * 在 `fn` 执行期间短暂开启 `window.open` 捕获，结束后（含异常）一定关闭。
 */
export async function withOpenCapture<T>(
  win: Window | null | undefined,
  fn: (capture: OpenCaptureState | null) => Promise<T>,
): Promise<T> {
  const capture = installOpenCapture(win ?? null);
  if (capture) {
    capture.urls.length = 0;
    capture.active = true;
  }
  try {
    return await fn(capture);
  } finally {
    if (capture) capture.active = false;
  }
}

export function installBackgroundGuard(win?: Window | null): BackgroundGuard | null {
  const page = pageWindow(win);
  if (!page) return null;
  if (page.__unipusBgGuardInstalled && page.__ucBgGuard) return page.__ucBgGuard;

  const guard: BackgroundGuard = {
    installed: true,
    rafFallbackActive: false,
    allowEvents: false,
  };
  page.__ucBgGuard = guard;
  page.__unipusBgGuardInstalled = true;

  const doc = page.document;
  defineGetter(doc, 'hidden', false);
  defineGetter(doc, 'webkitHidden', false);
  defineGetter(doc, 'visibilityState', 'visible');
  defineGetter(doc, 'webkitVisibilityState', 'visible');
  try {
    Object.defineProperty(doc, 'hasFocus', {
      configurable: true,
      writable: true,
      value: () => true,
    });
  } catch {
    try {
      (doc as Document & { hasFocus: () => boolean }).hasFocus = () => true;
    } catch {
      // ignore
    }
  }

  const wrapAddEventListener = (target: EventTarget): void => {
    if (typeof target.addEventListener !== 'function') return;
    const original = target.addEventListener.bind(target);
    const originalRemove =
      typeof target.removeEventListener === 'function'
        ? target.removeEventListener.bind(target)
        : null;
    /** 同一 (target, type, listener) 复用同一个包装函数，保证 remove 能对应上。 */
    const gated = new Map<string, Map<EventListenerOrEventListenerObject, EventListener>>();
    const gatedWrapper = (
      type: string,
      listener: EventListenerOrEventListenerObject,
    ): EventListener => {
      let byListener = gated.get(type);
      if (!byListener) {
        byListener = new Map();
        gated.set(type, byListener);
      }
      const existing = byListener.get(listener);
      if (existing) return existing;
      const wrapper: EventListener = (event) => {
        if (!guard.allowEvents && event.isTrusted && event.target === page) return;
        if (typeof listener === 'function') {
          (listener as EventListener).call(target, event);
        } else if (listener && typeof listener.handleEvent === 'function') {
          listener.handleEvent(event);
        }
      };
      byListener.set(listener, wrapper);
      return wrapper;
    };
    const wrapped = function addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void {
      const name = String(type ?? '').toLowerCase();
      if (BG_GUARD_EVENT_TYPES.has(name) && !guard.allowEvents) {
        const internal =
          typeof options === 'object' &&
          options !== null &&
          Boolean((options as AddEventListenerOptions & { unipusInternal?: boolean }).unipusInternal);
        if (!internal) return;
      }
      if (
        listener &&
        BG_GUARD_GATED_EVENT_TYPES.has(name) &&
        !guard.allowEvents
      ) {
        original(type, gatedWrapper(name, listener), options);
        return;
      }
      original(type, listener, options);
    };
    try {
      Object.defineProperty(target, 'addEventListener', {
        configurable: true,
        writable: true,
        value: wrapped,
      });
      if (originalRemove) {
        Object.defineProperty(target, 'removeEventListener', {
          configurable: true,
          writable: true,
          value: function removeEventListener(
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            options?: boolean | EventListenerOptions,
          ): void {
            const name = String(type ?? '').toLowerCase();
            const wrapper = listener ? gated.get(name)?.get(listener) : undefined;
            originalRemove(type, wrapper ?? listener, options);
          },
        });
      }
    } catch {
      try {
        (target as unknown as { addEventListener: typeof wrapped }).addEventListener = wrapped;
      } catch {
        // ignore
      }
    }
  };
  wrapAddEventListener(page);
  wrapAddEventListener(doc);

  const origSetTimeout = page.setTimeout.bind(page);
  const origClearTimeout = page.clearTimeout.bind(page);
  const origRaf =
    typeof page.requestAnimationFrame === 'function'
      ? page.requestAnimationFrame.bind(page)
      : null;
  const origCancelRaf =
    typeof page.cancelAnimationFrame === 'function'
      ? page.cancelAnimationFrame.bind(page)
      : null;
  const now = (): number =>
    typeof page.performance?.now === 'function' ? page.performance.now() : Date.now();

  interface RafEntry {
    rafId: number | null;
    timerId: number | null;
  }
  const pending = new Map<number, RafEntry>();
  let nextId = 1;
  let probePending = false;
  let lastProbe = 0;
  let probeRafId: number | null = null;
  let probeTimerId: number | null = null;

  const runEntry = (id: number, callback: FrameRequestCallback, time: number): void => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.rafId !== null && origCancelRaf) {
      try {
        origCancelRaf(entry.rafId);
      } catch {
        // ignore
      }
    }
    if (entry.timerId !== null) {
      try {
        origClearTimeout(entry.timerId);
      } catch {
        // ignore
      }
    }
    if (typeof callback === 'function') callback(time);
  };

  const maybeProbeNative = (): void => {
    if (!origRaf || probePending) return;
    const stamp = Date.now();
    if (stamp - lastProbe < 2000) return;
    lastProbe = stamp;
    probePending = true;
    let settled = false;
    probeTimerId = origSetTimeout(() => {
      if (settled) return;
      settled = true;
      probePending = false;
      probeTimerId = null;
      if (probeRafId !== null && origCancelRaf) {
        try {
          origCancelRaf(probeRafId);
        } catch {
          // ignore
        }
      }
      probeRafId = null;
    }, 50);
    probeRafId = origRaf(() => {
      if (settled) return;
      settled = true;
      if (probeTimerId !== null) {
        try {
          origClearTimeout(probeTimerId);
        } catch {
          // ignore
        }
        probeTimerId = null;
      }
      probePending = false;
      probeRafId = null;
      guard.rafFallbackActive = false;
    });
  };

  const requestAnimationFrame = (callback: FrameRequestCallback): number => {
    const id = nextId;
    nextId += 1;
    const entry: RafEntry = { rafId: null, timerId: null };
    pending.set(id, entry);
    if (guard.rafFallbackActive || !origRaf) {
      if (origRaf) maybeProbeNative();
      entry.timerId = origSetTimeout(() => runEntry(id, callback, now()), 16);
      return id;
    }
    entry.timerId = origSetTimeout(() => {
      guard.rafFallbackActive = true;
      lastProbe = Date.now();
      runEntry(id, callback, now());
    }, 80);
    entry.rafId = origRaf((timestamp) => runEntry(id, callback, timestamp));
    return id;
  };

  const cancelAnimationFrame = (id: number): void => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.rafId !== null && origCancelRaf) {
      try {
        origCancelRaf(entry.rafId);
      } catch {
        // ignore
      }
    }
    if (entry.timerId !== null) {
      try {
        origClearTimeout(entry.timerId);
      } catch {
        // ignore
      }
    }
  };

  try {
    Object.defineProperty(page, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: requestAnimationFrame,
    });
    Object.defineProperty(page, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: cancelAnimationFrame,
    });
  } catch {
    try {
      page.requestAnimationFrame = requestAnimationFrame;
      page.cancelAnimationFrame = cancelAnimationFrame;
    } catch {
      // ignore
    }
  }

  // AudioContext 被浏览器挂起时自动 resume。
  const wrapAudioContext = (name: 'AudioContext' | 'webkitAudioContext'): void => {
    const holder = page as unknown as Record<string, unknown>;
    const Original = holder[name];
    if (typeof Original !== 'function') return;
    if ((Original as { __ucBgWrapped?: boolean }).__ucBgWrapped) return;
    const Wrapped = function AudioContextWrapper(this: unknown, ...args: unknown[]) {
      const ctx = new (Original as new (...rest: unknown[]) => AudioContext)(...args);
      try {
        if (ctx && typeof ctx.addEventListener === 'function' && typeof ctx.resume === 'function') {
          let lastResume = 0;
          ctx.addEventListener('statechange', () => {
            if (ctx.state === 'suspended') {
              const stamp = Date.now();
              if (stamp - lastResume >= 200) {
                lastResume = stamp;
                try {
                  const result = ctx.resume();
                  if (result && typeof result.catch === 'function') result.catch(() => {});
                } catch {
                  // ignore
                }
              }
            }
          });
        }
      } catch {
        // ignore
      }
      return ctx;
    } as unknown as typeof AudioContext & { __ucBgWrapped?: boolean };
    (Wrapped as unknown as { prototype: object }).prototype = (
      Original as { prototype: object }
    ).prototype;
    try {
      Object.setPrototypeOf(Wrapped, Original);
    } catch {
      // ignore
    }
    Wrapped.__ucBgWrapped = true;
    holder[name] = Wrapped;
  };
  wrapAudioContext('AudioContext');
  wrapAudioContext('webkitAudioContext');

  return guard;
}

/** 内部面板需要监听可见性事件时，临时打开白名单。 */
export function setBackgroundGuardEventAllowance(
  win: Window | null | undefined,
  allowed: boolean,
): void {
  // 先查传入窗口，取不到再回退页面真实窗口（沙箱/页面窗口不一致时的兜底）
  const page = pageWindow(win) ?? pageWindow(getPageWindow());
  if (!page?.__ucBgGuard) return;
  page.__ucBgGuard.allowEvents = Boolean(allowed);
}

// --------------------------------------------------------------------------- //
// 虚拟麦克风
// --------------------------------------------------------------------------- //

function audioBufferOf(value: unknown): AudioBuffer | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as AudioBuffer;
  if (typeof candidate.duration !== 'number') return null;
  if (typeof candidate.getChannelData !== 'function') return null;
  return candidate;
}

/** 在页面上下文安装虚拟麦克风控制器（幂等）。 */
export function installVirtualMicHook(win?: Window | null): VirtualMicController | null {
  const page = pageWindow(win);
  if (!page) return null;
  if (page.__ucRec) return page.__ucRec;

  const nav = page.navigator as Navigator & { mediaDevices?: MediaDevices };
  let mediaDevices = nav.mediaDevices;
  if (!mediaDevices) {
    const stub = {} as MediaDevices;
    try {
      Object.defineProperty(nav, 'mediaDevices', { configurable: true, value: stub });
    } catch {
      try {
        (nav as unknown as { mediaDevices: MediaDevices }).mediaDevices = stub;
      } catch {
        return null;
      }
    }
    mediaDevices = nav.mediaDevices ?? stub;
  }

  const nativeGetUserMedia =
    typeof mediaDevices.getUserMedia === 'function'
      ? mediaDevices.getUserMedia.bind(mediaDevices)
      : null;
  const nativeGetDisplayMedia =
    typeof mediaDevices.getDisplayMedia === 'function'
      ? mediaDevices.getDisplayMedia.bind(mediaDevices)
      : null;

  let persistentDest: MediaStreamAudioDestinationNode | null = null;
  let activeRolePlaySource: AudioBufferSourceNode | null = null;
  const activeDests = new Set<MediaStreamAudioDestinationNode>();
  const gainPairs: Array<{ micGain: GainNode; virtualGain: GainNode }> = [];
  const syncGainPairs = (): void => {
    for (const pair of gainPairs) {
      try {
        pair.micGain.gain.value = api.armed ? 0 : 1;
        pair.virtualGain.gain.value = api.armed ? 1 : 0;
      } catch {
        // ignore
      }
    }
  };
  const buildPaddedSource = (
    ctx: AudioContext,
    selected: AudioBuffer,
    padSeconds: number,
    maxSeconds: number,
  ): { source: AudioBufferSourceNode; duration: number } => {
    const sampleRate = selected.sampleRate;
    let sourceFrames = selected.length;
    const maxFrames = maxSeconds > 0 ? Math.round(maxSeconds * sampleRate) : 0;
    if (maxFrames > 0 && sourceFrames > maxFrames) sourceFrames = maxFrames;
    const padFrames = Math.round(padSeconds * sampleRate);
    const frames = sourceFrames + padFrames;
    const channels = Math.max(1, selected.numberOfChannels || 1);
    const buffer = ctx.createBuffer(channels, Math.max(1, frames), sampleRate);
    const fade = Math.min(Math.round(0.25 * sampleRate), Math.floor(sourceFrames / 4));
    for (let channel = 0; channel < channels; channel += 1) {
      const src = selected.getChannelData(Math.min(channel, selected.numberOfChannels - 1));
      const dst = buffer.getChannelData(channel);
      dst.set(src.subarray(0, sourceFrames), padFrames);
      for (let index = 0; index < fade; index += 1) {
        dst[frames - 1 - index] *= index / fade;
      }
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    return { source, duration: buffer.duration };
  };
  const ensurePersistentDest = (): MediaStreamAudioDestinationNode => {
    const tracks =
      persistentDest && typeof persistentDest.stream?.getAudioTracks === 'function'
        ? persistentDest.stream.getAudioTracks()
        : [];
    if (
      !persistentDest ||
      (tracks.length > 0 && tracks.every((track) => track.readyState === 'ended'))
    ) {
      persistentDest = api.ctxOf().createMediaStreamDestination();
    }
    return persistentDest;
  };
  const connectActiveDests = (source: AudioNode): void => {
    if (persistentDest) {
      try {
        source.connect(persistentDest);
      } catch {
        // ignore
      }
    }
    for (const activeDest of activeDests) {
      if (activeDest === persistentDest) continue;
      try {
        source.connect(activeDest);
      } catch {
        // ignore
      }
    }
  };

  const exportFn = (
    globalThis as unknown as {
      exportFunction?: <F extends (...args: never[]) => unknown>(
        fn: F,
        targetScope: object,
        options?: { defineAs?: string },
      ) => F;
    }
  ).exportFunction;

  const exportCallback = <F extends (...args: never[]) => unknown>(fn: F): F => {
    if (typeof exportFn !== 'function') return fn;
    try {
      return exportFn(fn, page);
    } catch {
      return fn;
    }
  };

  const defineMediaMethod = <K extends 'getUserMedia' | 'getDisplayMedia'>(
    name: K,
    impl: MediaDevices[K],
  ): void => {
    if (typeof exportFn === 'function') {
      try {
        exportFn(impl as (...args: never[]) => unknown, mediaDevices, { defineAs: name });
        return;
      } catch (error) {
        try {
          console.warn(
            `[UnipusAI-Helper] exportFunction(${name}) 失败，回退直接赋值:`,
            error instanceof Error ? error.message : String(error),
          );
        } catch {
          // ignore
        }
      }
    }
    try {
      Object.defineProperty(mediaDevices, name, {
        configurable: true,
        writable: true,
        value: impl,
      });
      if (mediaDevices[name] === impl) return;
    } catch {
      // ignore
    }
    try {
      mediaDevices[name] = impl;
    } catch {
      // ignore
    }
  };

  const decodePageAudio = async (data: ArrayBuffer | Uint8Array): Promise<AudioBuffer> => {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
    const ctx = api.ctxOf();
    const PageUint8Array =
      (page as unknown as { Uint8Array?: typeof Uint8Array }).Uint8Array ?? Uint8Array;
    const pageBytes = new PageUint8Array(bytes.byteLength);
    pageBytes.set(bytes);
    const arrayBuffer = pageBytes.buffer.slice(
      pageBytes.byteOffset,
      pageBytes.byteOffset + pageBytes.byteLength,
    ) as ArrayBuffer;
    return await new Promise<AudioBuffer>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('音频解码超时'));
      }, 15000);
      const done = (buffer: AudioBuffer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(buffer);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      try {
        // 优先用单参数 Promise 调用，避免 Firefox Xray 拦截跨 realm 回调函数
        const maybePromise = ctx.decodeAudioData(arrayBuffer);
        if (maybePromise && typeof (maybePromise as Promise<AudioBuffer>).then === 'function') {
          (maybePromise as Promise<AudioBuffer>).then(done, fail);
          return;
        }
      } catch {
        // 部分旧实现要求传回调，回退至回调形式
      }
      try {
        const safeDone = exportCallback(done);
        const safeFail = exportCallback(fail);
        const maybe = ctx.decodeAudioData(arrayBuffer, safeDone, safeFail);
        if (maybe && typeof (maybe as Promise<AudioBuffer>).then === 'function') {
          (maybe as Promise<AudioBuffer>).then(done, fail);
        }
      } catch (error) {
        fail(error);
      }
    });
  };

  const api: VirtualMicController = {
    armed: false,
    buf: null,
    ctx: null,
    pad: 0.8,
    calls: 0,
    dur: 0,
    srcDur: 0,
    maxDur: 0,
    rolePlayQueue: [],
    ctxOf(): AudioContext {
      if (api.ctx) {
        try {
          void api.ctx.resume();
        } catch {
          // ignore
        }
        return api.ctx;
      }
      const holder = page as unknown as Record<string, unknown>;
      const Ctor = holder.AudioContext ?? holder.webkitAudioContext;
      if (typeof Ctor !== 'function') {
        throw new Error('AudioContext 不可用');
      }
      const ctx = new (Ctor as new () => AudioContext)();
      api.ctx = ctx;
      try {
        void ctx.resume();
      } catch {
        // ignore
      }
      return ctx;
    },
    stream(): MediaStream {
      const ctx = api.ctxOf();
      const selected =
        api.rolePlayQueue.length > 0
          ? (api.rolePlayQueue.shift() ?? null)
          : api.buf;
      if (!selected) {
        return ctx.createMediaStreamDestination().stream;
      }

      const { source, duration } = buildPaddedSource(
        ctx,
        selected,
        Number(api.pad) || 0,
        api.maxDur,
      );
      const destination = ctx.createMediaStreamDestination();
      const destTracks =
        typeof destination.stream?.getAudioTracks === 'function'
          ? destination.stream.getAudioTracks()
          : [];
      let destCleaned = false;
      const cleanupDest = (): void => {
        if (destCleaned) return;
        destCleaned = true;
        activeDests.delete(destination);
      };
      let liveDestTracks = destTracks.length;
      for (const track of destTracks) {
        if (track && typeof track.stop === 'function') {
          const origStop = track.stop.bind(track);
          let trackStopped = false;
          const stopWrapper = (): void => {
            if (!trackStopped) {
              trackStopped = true;
              liveDestTracks -= 1;
              if (liveDestTracks <= 0) cleanupDest();
            }
            origStop();
          };
          try {
            track.stop = exportCallback(stopWrapper);
          } catch {
            track.stop = stopWrapper;
          }
        }
      }
      source.connect(destination);
      connectActiveDests(source);
      if (destTracks.length > 0) {
        activeDests.add(destination);
      }
      source.start();
      api.calls += 1;
      api.dur = duration;
      return destination.stream;
    },
    async loadAudioBytes(
      data: ArrayBuffer | Uint8Array,
      pad = 0.8,
      maxDur = 0,
    ): Promise<{
      ok: boolean;
      dur?: number;
      srcDur?: number;
      sr?: number;
      pad?: number;
      maxDur?: number;
      reused?: boolean;
      error?: string;
    }> {
      const padSeconds = typeof pad === 'number' ? pad : 0.8;
      const maxSeconds = typeof maxDur === 'number' ? maxDur : 0;
      api.pad = padSeconds;
      api.maxDur = maxSeconds;
      const bytes =
        data instanceof Uint8Array
          ? data
          : new Uint8Array(data as ArrayBuffer);
      if (!bytes.byteLength) {
        return {
          ok: true,
          dur: api.dur,
          srcDur: api.srcDur,
          pad: padSeconds,
          maxDur: maxSeconds,
          reused: true,
        };
      }
      try {
        const decoded = await decodePageAudio(bytes);
        api.buf = decoded;
        api.srcDur = decoded.duration;
        const usable = maxSeconds > 0 ? Math.min(decoded.duration, maxSeconds) : decoded.duration;
        api.dur = usable + padSeconds;
        return {
          ok: true,
          dur: api.dur,
          srcDur: api.srcDur,
          sr: decoded.sampleRate,
          pad: padSeconds,
          maxDur: maxSeconds,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async decodeAudioBytes(data: ArrayBuffer | Uint8Array): Promise<AudioBuffer | null> {
      try {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
        if (!bytes.byteLength) return null;
        return await decodePageAudio(bytes);
      } catch {
        return null;
      }
    },
    arm(flag: boolean): VirtualMicState {
      api.armed = Boolean(flag);
      syncGainPairs();
      return api.getState();
    },
    pushRolePlayBuffers(buffers: AudioBuffer[]): VirtualMicState {
      for (const buffer of buffers ?? []) {
        const audio = audioBufferOf(buffer);
        if (audio) api.rolePlayQueue.push(audio);
      }
      return api.getState();
    },
    clearRolePlayQueue(): VirtualMicState {
      api.rolePlayQueue.length = 0;
      if (activeRolePlaySource) {
        try {
          activeRolePlaySource.stop();
        } catch {
          // ignore
        }
        activeRolePlaySource = null;
      }
      return api.getState();
    },
    playNextRolePlay(): boolean {
      const selected = api.rolePlayQueue.shift() ?? null;
      if (!selected) return false;
      const ctx = api.ctxOf();
      ensurePersistentDest();
      const padSeconds = Number(api.pad) || 0;
      const sampleRate = selected.sampleRate;
      const sourceFrames = selected.length;
      const padFrames = Math.round(padSeconds * sampleRate);
      const frames = sourceFrames + padFrames;
      const channels = Math.max(1, selected.numberOfChannels || 1);
      const buffer = ctx.createBuffer(channels, Math.max(1, frames), sampleRate);
      for (let channel = 0; channel < channels; channel += 1) {
        const src = selected.getChannelData(Math.min(channel, selected.numberOfChannels - 1));
        buffer.getChannelData(channel).set(src.subarray(0, sourceFrames), padFrames);
      }
      if (activeRolePlaySource) {
        try {
          activeRolePlaySource.stop();
        } catch {
          // ignore
        }
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      connectActiveDests(source);
      activeRolePlaySource = source;
      source.start();
      api.dur = buffer.duration;
      return true;
    },
    playBuffered(): boolean {
      const selected = api.buf;
      if (!selected) return false;
      const ctx = api.ctxOf();
      ensurePersistentDest();
      const { source, duration } = buildPaddedSource(
        ctx,
        selected,
        Number(api.pad) || 0,
        api.maxDur,
      );
      connectActiveDests(source);
      source.start();
      api.calls += 1;
      api.dur = duration;
      return true;
    },
    getState(): VirtualMicState {
      return {
        armed: api.armed,
        hasBuffer: Boolean(api.buf),
        calls: api.calls,
        dur: api.dur,
        srcDur: api.srcDur,
        pad: api.pad,
        maxDur: api.maxDur,
        queued: api.rolePlayQueue.length,
      };
    },
  };

  const PagePromise = (page as unknown as { Promise?: PromiseConstructor }).Promise ?? Promise;

  const getUserMedia = function getUserMedia(
    this: MediaDevices,
    ...args: unknown[]
  ): Promise<MediaStream> {
    if (api.armed) {
      try {
        if (api.buf || api.rolePlayQueue.length > 0) {
          return PagePromise.resolve(api.stream());
        }
        api.calls += 1;
        return PagePromise.resolve(ensurePersistentDest().stream);
      } catch (error) {
        return PagePromise.reject(error);
      }
    }
    if (nativeGetUserMedia) {
      return (nativeGetUserMedia as (...rest: unknown[]) => Promise<MediaStream>)(...args);
    }
    return PagePromise.reject(new Error('getUserMedia is not available'));
  };
  defineMediaMethod(
    'getUserMedia',
    getUserMedia as typeof navigator.mediaDevices.getUserMedia,
  );
  try {
    const mdProto = (page as unknown as { MediaDevices?: { prototype?: Record<string, unknown> } })
      .MediaDevices?.prototype;
    if (mdProto && typeof mdProto.getUserMedia === 'function') {
      if (typeof exportFn === 'function') {
        try {
          exportFn(getUserMedia as (...args: never[]) => unknown, mdProto, {
            defineAs: 'getUserMedia',
          });
        } catch {
          mdProto.getUserMedia = getUserMedia;
        }
      } else {
        Object.defineProperty(mdProto, 'getUserMedia', {
          configurable: true,
          writable: true,
          value: getUserMedia,
        });
      }
    }
  } catch {
    // ignore
  }
  for (const legacyKey of ['getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia']) {
    try {
      const holder = nav as unknown as Record<string, unknown>;
      const origLegacy = holder[legacyKey];
      if (typeof origLegacy !== 'function') continue;
      const boundOrig = origLegacy.bind(nav) as (
        constraints: MediaStreamConstraints,
        onSuccess?: (stream: MediaStream) => void,
        onError?: (err: unknown) => void,
      ) => void;
      const legacyWrapper = function legacyGetUserMedia(
        constraints: MediaStreamConstraints,
        onSuccess?: (stream: MediaStream) => void,
        onError?: (err: unknown) => void,
      ): void {
        if (!api.armed) {
          boundOrig(constraints, onSuccess, onError);
          return;
        }
        getUserMedia.call(mediaDevices, constraints).then(
          (stream) => {
            try {
              onSuccess?.(stream);
            } catch {
              // ignore
            }
          },
          (err) => {
            try {
              onError?.(err);
            } catch {
              // ignore
            }
          },
        );
      };
      if (typeof exportFn === 'function') {
        try {
          exportFn(legacyWrapper as (...args: never[]) => unknown, nav as object, {
            defineAs: legacyKey,
          });
          continue;
        } catch {
          // 回退直接赋值
        }
      }
      holder[legacyKey] = legacyWrapper;
    } catch {
      // ignore
    }
  }

  const getDisplayMedia = function getDisplayMedia(
    this: MediaDevices,
    ...args: unknown[]
  ): Promise<MediaStream> {
    if (api.armed) {
      try {
        return PagePromise.resolve(api.ctxOf().createMediaStreamDestination().stream);
      } catch (error) {
        return PagePromise.reject(error);
      }
    }
    if (nativeGetDisplayMedia) {
      return (nativeGetDisplayMedia as (...rest: unknown[]) => Promise<MediaStream>)(...args);
    }
    return PagePromise.reject(new Error('getDisplayMedia is not available'));
  };
  defineMediaMethod(
    'getDisplayMedia',
    getDisplayMedia as typeof navigator.mediaDevices.getDisplayMedia,
  );

  const hookedWindows = new WeakSet<Window>();
  const hookWindowMedia = (targetWin: Window | null | undefined): void => {
    if (!targetWin || hookedWindows.has(targetWin)) return;
    hookedWindows.add(targetWin);
    try {
      const targetNav = targetWin.navigator as Navigator & { mediaDevices?: MediaDevices };
      const targetMd = targetNav?.mediaDevices;
      if (targetMd) {
        try {
          Object.defineProperty(targetMd, 'getUserMedia', {
            configurable: true,
            writable: true,
            value: getUserMedia,
          });
        } catch {
          try {
            targetMd.getUserMedia = getUserMedia as typeof navigator.mediaDevices.getUserMedia;
          } catch {
            // ignore
          }
        }
      }
      const mdProto = (
        targetWin as unknown as { MediaDevices?: { prototype?: Record<string, unknown> } }
      ).MediaDevices?.prototype;
      if (mdProto && typeof mdProto.getUserMedia === 'function') {
        try {
          Object.defineProperty(mdProto, 'getUserMedia', {
            configurable: true,
            writable: true,
            value: getUserMedia,
          });
        } catch {
          // ignore
        }
      }
    } catch {
      // cross-origin iframe
    }
  };

  page.__ucRec = api;
  hookedWindows.add(page);
  try {
    const AudioCtxCtor = (
      page as unknown as {
        AudioContext?: { prototype?: AudioContext };
        webkitAudioContext?: { prototype?: AudioContext };
      }
    );
    const protos = [AudioCtxCtor.AudioContext?.prototype, AudioCtxCtor.webkitAudioContext?.prototype].filter(
      (proto, idx, arr): proto is AudioContext =>
        Boolean(proto && typeof proto.createMediaStreamSource === 'function' && arr.indexOf(proto) === idx),
    );
    for (const proto of protos) {
      const origCreate = proto.createMediaStreamSource;
      const wrappedCreate = function createMediaStreamSource(
        this: AudioContext,
        stream: MediaStream,
      ): MediaStreamAudioSourceNode {
        const node = origCreate.call(this, stream);
        if (persistentDest && stream === persistentDest.stream) {
          return node;
        }
        try {
          const origConnect = node.connect.bind(node);
          let routed = false;
          const wrappedConnect = function connect(
            this: MediaStreamAudioSourceNode,
            destination: AudioNode | AudioParam,
            outputIndex?: number,
            inputIndex?: number,
          ): AudioNode | void {
            if (!routed && destination && typeof (destination as AudioNode).context === 'object') {
              routed = true;
              try {
                const targetCtx = this.context as AudioContext;
                const micGain = targetCtx.createGain();
                const virtualGain = targetCtx.createGain();
                micGain.gain.value = api.armed ? 0 : 1;
                virtualGain.gain.value = api.armed ? 1 : 0;
                gainPairs.push({ micGain, virtualGain });
                const vStream = ensurePersistentDest().stream;
                const vNode = origCreate.call(targetCtx, vStream);
                origConnect(micGain);
                vNode.connect(virtualGain);
                if (typeof inputIndex === 'number') {
                  micGain.connect(destination as AudioNode, 0, inputIndex);
                  virtualGain.connect(destination as AudioNode, 0, inputIndex);
                } else {
                  micGain.connect(destination as AudioNode);
                  virtualGain.connect(destination as AudioNode);
                }
                return destination as AudioNode;
              } catch {
                // fallback to original connect
              }
            }
            return (origConnect as (...a: unknown[]) => AudioNode)(
              destination,
              outputIndex,
              inputIndex,
            );
          };
          Object.defineProperty(node, 'connect', {
            configurable: true,
            writable: true,
            value: wrappedConnect,
          });
        } catch {
          // ignore
        }
        return node;
      };
      try {
        Object.defineProperty(proto, 'createMediaStreamSource', {
          configurable: true,
          writable: true,
          value: wrappedCreate,
        });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  try {
    const scanIframes = (): void => {
      try {
        const frames = page.document?.querySelectorAll?.('iframe') ?? [];
        for (const frame of frames) {
          try {
            const cw = (frame as HTMLIFrameElement).contentWindow;
            if (cw) hookWindowMedia(cw);
          } catch {
            // cross-origin
          }
        }
      } catch {
        // ignore
      }
    };
    scanIframes();
    const Observer = (page as unknown as { MutationObserver?: typeof MutationObserver })
      .MutationObserver ?? (typeof MutationObserver === 'function' ? MutationObserver : null);
    if (Observer && page.document) {
      const observer = new Observer((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if ((node as Element)?.nodeName === 'IFRAME') {
              const iframe = node as HTMLIFrameElement;
              try {
                if (iframe.contentWindow) hookWindowMedia(iframe.contentWindow);
              } catch {
                // ignore
              }
              iframe.addEventListener?.('load', () => {
                try {
                  if (iframe.contentWindow) hookWindowMedia(iframe.contentWindow);
                } catch {
                  // ignore
                }
              });
            }
          }
        }
      });
      observer.observe(page.document, { childList: true, subtree: true });
    }
  } catch {
    // ignore
  }
  try {
    const resumeCtx = (): void => {
      try {
        if (api.ctx && api.ctx.state === 'suspended') {
          void api.ctx.resume();
        }
      } catch {
        // ignore
      }
    };
    const safeResume = exportCallback(resumeCtx);
    page.document?.addEventListener?.('pointerdown', safeResume, { capture: true, passive: true });
    page.document?.addEventListener?.('keydown', safeResume, { capture: true, passive: true });
  } catch {
    // ignore
  }
  return api;
}

// --------------------------------------------------------------------------- //
// 提交网络监控
// --------------------------------------------------------------------------- //

interface InspectableXhr extends XMLHttpRequest {
  __unipusHookUrl?: string;
}

function inspectSubmitResponse(
  state: SubmitMonitor,
  url: string,
  status: number,
  bodyText: string,
): void {
  const target = String(url ?? '');
  const body = String(bodyText ?? '');
  if (status >= 400) {
    state.lastError = `HTTP ${status}`;
    state.gradingPending = false;
    state.submitSucceeded = false;
    return;
  }
  if (/\/submit(?:[/?#]|$)/i.test(target)) {
    try {
      const result = JSON.parse(body) as {
        code?: unknown;
        success?: unknown;
        msg?: unknown;
        message?: unknown;
      };
      const code = Number(result.code);
      if (result.code !== undefined && Number.isFinite(code)) {
        const okCode = code === 0 || (code === 200 && result.success !== false);
        state.gradingPending = false;
        state.submitSucceeded = okCode;
        state.lastError = okCode
          ? ''
          : `提交失败（${code}）：${String(result.msg ?? result.message ?? '平台拒绝提交').slice(0, 160)}`;
        return;
      }
      if (result.success === true) {
        state.gradingPending = false;
        state.submitSucceeded = true;
        state.lastError = '';
        return;
      }
    } catch {
      // 非 JSON 响应继续按评测状态检查。
    }
  }
  if (/icorrectId/i.test(body) || /\\?"GradeStatus\\?"\s*:\s*0/.test(body)) {
    state.gradingPending = true;
    return;
  }
  if (/\\?"GradeStatus\\?"\s*:\s*1/.test(body)) {
    state.gradingPending = false;
    return;
  }
  if (/\/grade\/content/i.test(target) && /"code"\s*:\s*10/.test(body)) {
    state.gradingPending = true;
  }
}

/** 包装页面 `fetch` / `XMLHttpRequest` 监控提交与评测请求（幂等）。 */
export function installSubmitNetworkHook(win?: Window | null): SubmitMonitor | null {
  const page = pageWindow(win);
  if (!page) return null;
  if (page.__unipusSubmitMonitor) {
    page.__unipusSubmitMonitor.reset();
    return page.__unipusSubmitMonitor;
  }

  let generation = 0;
  const state: SubmitMonitor = {
    reqCount: 0,
    inFlight: 0,
    gradingPending: false,
    submitSucceeded: false,
    lastError: '',
    reset(): void {
      generation += 1;
      state.reqCount = 0;
      state.inFlight = 0;
      state.gradingPending = false;
      state.submitSucceeded = false;
      state.lastError = '';
    },
  };
  page.__unipusSubmitMonitor = state;

  const isTarget = (url: unknown): boolean => SUBMIT_URL_RE.test(String(url ?? ''));

  if (typeof page.fetch === 'function') {
    const originalFetch = page.fetch;
    const wrappedFetch = function fetchHook(
      this: unknown,
      ...args: Parameters<typeof fetch>
    ): ReturnType<typeof fetch> {
      const raw = args[0];
      const url = String(
        raw && typeof raw === 'object' && 'url' in raw
          ? (raw as Request).url
          : raw ?? '',
      );
      if (!isTarget(url)) {
        return originalFetch.apply(this, args) as ReturnType<typeof fetch>;
      }
      state.reqCount += 1;
      state.inFlight += 1;
      const requestGeneration = generation;
      const finish = (): void => {
        if (requestGeneration === generation) state.inFlight = Math.max(0, state.inFlight - 1);
      };
      return originalFetch.apply(this, args).then(
        (response) => {
          try {
            response
              .clone()
              .text()
              .then((text) => {
                if (requestGeneration === generation) inspectSubmitResponse(state, url, response.status, text);
              })
              .catch(() => {})
              .finally(finish);
          } catch {
            finish();
          }
          return response;
        },
        (error: unknown) => {
          finish();
          if (requestGeneration === generation) {
            state.lastError = String(
              (error as { message?: unknown } | null)?.message ?? error ?? 'fetch error',
            ).slice(0, 80);
          }
          throw error;
        },
      ) as ReturnType<typeof fetch>;
    };
    try {
      page.fetch = wrappedFetch as typeof fetch;
    } catch {
      // ignore
    }
  }

  const XhrCtor = page.XMLHttpRequest as typeof XMLHttpRequest | undefined;
  if (XhrCtor && XhrCtor.prototype) {
    const proto = XhrCtor.prototype as InspectableXhr;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    proto.open = function openHook(
      this: InspectableXhr,
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null,
    ): void {
      this.__unipusHookUrl = String(url ?? '');
      return originalOpen.call(this, method, url, async ?? true, username, password);
    } as typeof proto.open;
    proto.send = function sendHook(
      this: InspectableXhr,
      body?: Document | XMLHttpRequestBodyInit | null,
    ): void {
      const url = this.__unipusHookUrl ?? '';
      if (isTarget(url)) {
        state.reqCount += 1;
        state.inFlight += 1;
        const requestGeneration = generation;
        this.addEventListener('loadend', () => {
          if (requestGeneration !== generation) return;
          state.inFlight = Math.max(0, state.inFlight - 1);
          let responseText = '';
          try {
            responseText = typeof this.responseText === 'string' ? this.responseText : '';
          } catch {
            responseText = '';
          }
          inspectSubmitResponse(state, url, this.status, responseText);
        });
      }
      return originalSend.call(this, body ?? null);
    } as typeof proto.send;
    page.__unipusSubmitHookInstalled = true;
  }

  state.reset();
  return state;
}

// --------------------------------------------------------------------------- //
// 弹窗清理
// --------------------------------------------------------------------------- //

const RULE_POPUP_LABELS = new Set(['我知道了', '知道了', '确定']);

function compactText(el: Element): string {
  return elementText(el).replace(/\s+/g, '');
}

function clickIfVisible(el: Element, win: Window | null): boolean {
  if (!isReallyVisible(el, win)) return false;
  try {
    (el as HTMLElement).click();
    return true;
  } catch {
    return false;
  }
}

function dismissRulesPopup(doc: Document, win: Window | null): number {
  let clicked = 0;
  const modals = doc.querySelectorAll(
    '.ipublish-modal, [role="dialog"], [class*="modal"], [class*="dialog"]',
  );
  for (const modal of modals) {
    if (!isReallyVisible(modal, win)) continue;
    if (!compactText(modal).includes('单元学习规则')) continue;
    const buttons = modal.querySelectorAll(
      'button, [role="button"], [class*="btn"], a, span, div',
    );
    for (const button of buttons) {
      if (!isReallyVisible(button, win)) continue;
      if ((button as HTMLButtonElement).disabled) continue;
      if (!RULE_POPUP_LABELS.has(compactText(button))) continue;
      if (clickIfVisible(button, win)) clicked += 1;
      break;
    }
    if (clicked) break;
  }
  return clicked;
}

/**
 * 确认型主按钮的安全过滤（P1-2）：所在弹窗正文命中提交/交卷/放弃/字数不足时
 * 绝不自动点击，即使它长得和其他提示框里的「确定」一模一样。
 *
 * `SAFE_MODAL_TEXT_RE` 只放过「提交已经发生」的回执类文案（含截止期提示里的
 * “本次提交得分不计入学习成绩”）；只要弹窗里同时出现重新 / 重做 / 放弃 / 离开，
 * 仍然按危险处理。
 */
const CONFIRM_PRIMARY_SELECTOR = '.ant-modal-confirm-btns .ant-btn-primary';
const DANGEROUS_MODAL_TEXT_RE = /提交|交卷|重做|重新作答|重新答题|放弃|离开|确定要|字数不足|未作答|没有作答/;
const SAFE_MODAL_TEXT_RE = /提交成功|已提交|本次提交得分不计入|得分不计入学习成绩/;
/** 「长时间未操作」确认框：只有它允许自动点「确定」。 */
const IDLE_CONFIRM_TEXT_RE =
  /由于你长时间未操作\s*，?\s*请点确定继续使用|长时间未操作.*确定|学习时长已暂停/;
/** 可以安全点掉的信息型弹窗正文关键词。 */
const SAFE_INFO_MODAL_TEXT_RE = /学习|浏览|播放|停留|继续使用|规则/;
/** 弹窗「继续」按钮允许的文案。 */
const CONFIRM_LABEL_RE = /^(我知道了|确定|确认|继续学习)$/;
const STUDY_MODAL_SELECTOR = '.ant-modal, [role="dialog"], .know-box, .session-dialog';
const STUDY_BUTTON_SELECTOR = 'button, [role="button"], .iKnow, a.btn, .btn, a';
const STUDY_MASK_SELECTOR = '.ant-spin-spinning, .el-loading-mask, [class*="loading-mask"]';

function isDangerousConfirmPrimary(button: Element): boolean {
  const modal = button.closest(
    '.ant-modal-confirm, .ant-modal, [role="dialog"], .know-box, .session-dialog',
  );
  if (!modal) return false;
  const body = compactText(modal);
  if (SAFE_MODAL_TEXT_RE.test(body) && !/重新|重做|放弃|离开/.test(body)) return false;
  return DANGEROUS_MODAL_TEXT_RE.test(body);
}

/**
 * 点击已知弹窗按钮（v2 提示框 + v3「本单元学习规则」）。返回点击数量。
 *
 * 与 Python `_click_known_buttons` 对齐：每个 selector 只取第一个可见命中，
 * 命中即 `return 1`（每 1.5s 最多点一个），绝不一口气点掉全部确认弹窗。
 * 「由于你长时间未操作，请点确定继续使用」是唯一的例外，它按容器文案精确放行。
 */
export function dismissKnownPopups(doc?: Document | null): number {
  const target = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!target) return 0;
  const win = target.defaultView ?? null;
  // 长时间未操作确认框：容器文案命中且不是危险确认才点。
  for (const button of target.querySelectorAll('button, [role="button"], a.btn, .btn, a')) {
    if (!isReallyVisible(button, win) || compactText(button) !== '确定') continue;
    if (isDangerousConfirmPrimary(button)) continue;
    let container: Element | null = button.parentElement;
    while (container && container !== target.body) {
      if (IDLE_CONFIRM_TEXT_RE.test(compactText(container)) && isReallyVisible(container, win)) {
        if (clickIfVisible(button, win)) return 1;
        break;
      }
      container = container.parentElement;
    }
  }
  for (const selector of [
    '.know-box .iKnow',
    CONFIRM_PRIMARY_SELECTOR,
    '.system-info-cloud-ok-button',
  ]) {
    for (const button of target.querySelectorAll(selector)) {
      if (!isReallyVisible(button, win)) continue;
      if (isDangerousConfirmPrimary(button)) {
        continue;
      }
      if (clickIfVisible(button, win)) return 1;
    }
  }
  return dismissRulesPopup(target, win) ? 1 : 0;
}

export type StudyPageStatus = 'waiting' | 'ready' | 'confirm';

export interface StudyPageStatusOptions {
  /** 强制静音媒体，避免「学习时长」模式外放。 */
  muteMedia?: boolean;
  /** 温和保活：只派发 mousemove / 轻微滚动，绝不点击任何元素。 */
  keepAlive?: boolean;
}

/** 保活滚动方向（±48px 交替，避免页面被单向推走）。 */
let studyKeepAliveScrollFlip = false;

/** 找一个可见的、文案命中的弹窗按钮。 */
function findStudyModalButton(modal: Element, win: Window | null): Element | null {
  for (const element of modal.querySelectorAll(STUDY_BUTTON_SELECTOR)) {
    if (!CONFIRM_LABEL_RE.test(compactText(element))) continue;
    if (!isReallyVisible(element, win)) continue;
    return element;
  }
  return null;
}

/** 让视频 / 音频自动播放；被浏览器拒绝时先静音再重试一次。 */
function resumeMediaPlayback(element: HTMLMediaElement, muteMedia: boolean): void {
  try {
    if (muteMedia) element.muted = true;
  } catch {
    // 某些伪元素不允许写 muted
  }
  if (!element.paused || element.ended) return;
  try {
    const promise = element.play();
    if (promise && typeof promise.catch === 'function') {
      void promise.catch(() => {
        try {
          element.muted = true;
          const retry = element.play();
          if (retry && typeof retry.catch === 'function') retry.catch(() => {});
        } catch {
          // 忽略二次失败
        }
      });
    }
  } catch {
    try {
      element.muted = true;
    } catch {
      // ignore
    }
  }
}

/** 温和保活：只派发鼠标移动 + 轻微滚动，不产生任何点击。 */
function nudgeStudyDocument(doc: Document): void {
  try {
    const win = doc.defaultView ?? null;
    const body = doc.body;
    if (!body) return;
    try {
      const MouseCtor =
        win?.MouseEvent ?? (typeof MouseEvent !== 'undefined' ? MouseEvent : null);
      if (MouseCtor) {
        body.dispatchEvent(
          new MouseCtor('mousemove', { bubbles: true, clientX: 120, clientY: 160 }),
        );
      } else {
        body.dispatchEvent(new Event('mousemove', { bubbles: true }));
      }
    } catch {
      body.dispatchEvent(new Event('mousemove', { bubbles: true }));
    }
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const scrollHeight = Number(scrolling?.scrollHeight ?? 0);
    const viewHeight = Number(win?.innerHeight ?? 0);
    if (scrollHeight > viewHeight + 4 && win && typeof win.scrollBy === 'function') {
      studyKeepAliveScrollFlip = !studyKeepAliveScrollFlip;
      win.scrollBy(0, studyKeepAliveScrollFlip ? 48 : -48);
    }
  } catch {
    // 保活失败绝不能中断计时
  }
}

/**
 * 学习时长模式的页面状态探测。
 *
 * - `waiting`：文档仍在加载 / SPA 全屏遮罩未消失；
 * - `confirm`：出现需要人工确认的弹窗（提交、放弃、重做…），必须暂停计时；
 * - `ready`：可以正常计时（顺手把安全的提示框点掉并让媒体自动播放）。
 */
export function studyPageStatus(
  doc: Document | null,
  options: StudyPageStatusOptions = {},
): StudyPageStatus {
  if (!doc?.body || doc.readyState === 'loading') return 'waiting';
  const win = doc.defaultView ?? null;

  // 1) SPA 全屏加载遮罩（最小测试 DOM 没有遮罩，不会误判）
  for (const mask of doc.querySelectorAll(STUDY_MASK_SELECTOR)) {
    if (isReallyVisible(mask, win)) return 'waiting';
  }

  // 2) 可见弹窗：安全提示框顺手点掉，危险确认框交回人工
  for (const modal of doc.querySelectorAll(STUDY_MODAL_SELECTOR)) {
    if (!isReallyVisible(modal, win)) continue;
    const body = compactText(modal);
    const button = findStudyModalButton(modal, win);
    const dangerous = isDangerousConfirmPrimary(button ?? modal);
    if (button && IDLE_CONFIRM_TEXT_RE.test(body) && !dangerous) {
      clickIfVisible(button, win);
      continue;
    }
    if (dangerous) return 'confirm';
    if (button && SAFE_INFO_MODAL_TEXT_RE.test(body) && clickIfVisible(button, win)) {
      continue;
    }
  }

  // 3) 媒体自动播放（只处理第一枚可播放的 video / audio）
  for (const element of doc.querySelectorAll('video, audio')) {
    const media = element as HTMLMediaElement;
    // `<video>` 必须真实可见（隐藏的视频不计入学习时长，也不该被唤醒）；
    // `<audio>` 常被播放器以 `display:none` 挂在后台只出声，只要它有可播放源就算合格。
    const playableAudio =
      element.tagName === 'AUDIO' &&
      Boolean(media.currentSrc || media.src || element.querySelector('source[src]'));
    if (!isReallyVisible(element, win) && !playableAudio) continue;
    resumeMediaPlayback(media, options.muteMedia === true);
    break;
  }

  // 4) 温和保活（绝不点击）
  if (options.keepAlive === true) nudgeStudyDocument(doc);

  return 'ready';
}

/**
 * 周期性清理弹窗；返回停止函数。
 *
 * P1-2：幂等。`bootstrapDocumentStart()` 与 `index.ts` 都可能调用它，以前会挂
 * 两份 `setInterval`（实际点击频率翻倍），现在共用同一个定时器 / 停止函数。
 * P2-6：只遍历 `window` + 一级 `window.frames`（与 Python 一致），不递归。
 */
export function startPopupWatcher(win?: Window | null, intervalMs = 1500): () => void {
  const page = pageWindow(win);
  if (!page) return () => {};
  const existing = page.__unipusPopupWatcherStop;
  if (typeof existing === 'function') return existing;
  const interval = Math.max(100, Math.trunc(intervalMs || 1500));
  let stopped = false;

  const collectDocuments = (): Document[] => {
    const docs: Document[] = [];
    const push = (current: Window | null | undefined): void => {
      if (!current) return;
      try {
        const doc = current.document;
        if (doc && !docs.includes(doc)) docs.push(doc);
      } catch {
        // 跳域 frame 不可读
      }
    };
    push(page);
    let frames: Window[] = [];
    try {
      frames = Array.from(page.frames ?? []);
    } catch {
      frames = [];
    }
    for (const frame of frames) push(frame);
    return docs;
  };

  const tick = (): void => {
    if (stopped) return;
    for (const doc of collectDocuments()) {
      try {
        if (dismissKnownPopups(doc) > 0) break;
      } catch {
        // ignore
      }
    }
  };

  tick();
  const timer = setInterval(tick, interval);
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (page.__unipusPopupWatcherStop === stop) page.__unipusPopupWatcherStop = null;
  };
  page.__unipusPopupWatcherStop = stop;
  return stop;
}

// --------------------------------------------------------------------------- //
// 汇总入口
// --------------------------------------------------------------------------- //

export interface BootstrapHandle {
  installed: boolean;
  win: ExtendedWindow | null;
  stop(): void;
}

/** document-start 汇总入口（幂等）。 */
export function bootstrapDocumentStart(win?: Window | null): BootstrapHandle {
  // P0-1：默认落到页面真实窗口（`unsafeWindow`），页面侧才能读到这些钩子。
  const page: ExtendedWindow | null = pageWindow(win);
  if (!page) {
    return { installed: false, win: null, stop: () => {} };
  }
  if (page.__unipusBootstrapped) {
    return {
      installed: false,
      win: page,
      stop: () => page?.__unipusBootstrapStop?.(),
    };
  }

  installBackgroundGuard(page);
  installVirtualMicHook(page);
  installOpenCapture(page);
  installSubmitNetworkHook(page);
  const stopWatcher = startPopupWatcher(page);
  const stop = (): void => {
    stopWatcher();
    if (page) page.__unipusBootstrapStop = undefined;
  };
  page.__unipusBootstrapStop = stop;
  page.__unipusBootstrapped = true;
  return { installed: true, win: page, stop };
}
