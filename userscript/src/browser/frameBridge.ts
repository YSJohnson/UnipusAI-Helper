/**
 * `ucontent.unipus.cn`（顶层 v3 外壳）与 `ipub.unipus.cn`（跨域内容 iframe）
 * 之间的双向 postMessage RPC 桥。
 *
 * 协议：
 * - `kind: 'request'`  host → child，带 `requestId`
 * - `kind: 'response'` child → host，回传 `ok/result/error`
 * - `kind: 'notification'` child → host，实时日志/进度
 *
 * 所有消息都带 `channel`，并严格校验 `event.origin` 必须属于 `https://*.unipus.cn`。
 */

export const BRIDGE_CHANNEL = 'UNIPUS_AI_HELPER_BRIDGE_V1';

export type OriginMatcher = string | RegExp | ((origin: string) => boolean);

export interface BridgeMessage {
  channel: string;
  kind: 'request' | 'response' | 'notification' | 'child_request' | 'child_response';
  requestId?: string;
  action?: string;
  payload?: unknown;
  ok?: boolean;
  result?: unknown;
  error?: string;
}

export interface FrameBridgeHostOptions {
  win?: Window | null;
  allowOrigin?: OriginMatcher;
  /** postMessage 的 targetOrigin，默认 `*`（来源由接收端校验）。 */
  targetOrigin?: string;
  defaultTimeoutMs?: number;
}

export interface FrameBridgeChildOptions {
  win?: Window | null;
  parent?: Window | null;
  allowOrigin?: OriginMatcher;
  targetOrigin?: string;
}

export type BridgeHandler = (payload: unknown) => unknown | Promise<unknown>;
export type NotificationHandler = (payload: unknown) => void;

/** 默认允许 `https://unipus.cn` 与任意 `https://*.unipus.cn`。 */
export function isUnipusOrigin(origin: string): boolean {
  return /^https:\/\/(?:[a-z0-9-]+\.)*unipus\.cn$/i.test(String(origin ?? ''));
}

export function createOriginMatcher(matcher?: OriginMatcher): (origin: string) => boolean {
  if (matcher === undefined) return isUnipusOrigin;
  if (typeof matcher === 'string') {
    return (origin: string) => origin === matcher;
  }
  if (matcher instanceof RegExp) {
    return (origin: string) => {
      matcher.lastIndex = 0;
      return matcher.test(origin);
    };
  }
  return (origin: string) => {
    try {
      return Boolean(matcher(origin));
    } catch {
      return false;
    }
  };
}

function resolveWindow(win?: Window | null): Window | null {
  if (win) return win;
  return typeof window !== 'undefined' ? window : null;
}

let requestCounter = 0;

function nextRequestId(): string {
  requestCounter += 1;
  return `${Date.now().toString(36)}-${requestCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function isBridgeMessage(data: unknown): data is BridgeMessage {
  if (!data || typeof data !== 'object') return false;
  const message = data as Partial<BridgeMessage>;
  return (
    message.channel === BRIDGE_CHANNEL &&
    (message.kind === 'request' ||
      message.kind === 'response' ||
      message.kind === 'notification' ||
      message.kind === 'child_request' ||
      message.kind === 'child_response')
  );
}

interface PendingCall {
  action: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class FrameBridgeHost {
  private readonly win: Window | null;
  private readonly allowOrigin: (origin: string) => boolean;
  private readonly targetOrigin: string;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<string, PendingCall>();
  private readonly notifications = new Map<string, Set<NotificationHandler>>();
  private readonly handlers = new Map<string, BridgeHandler>();
  private readonly knownChildren = new WeakSet<Window>();
  private hasKnownChildren = false;
  private disposed = false;
  private readonly listener: (event: MessageEvent) => void;

  constructor(options: FrameBridgeHostOptions = {}) {
    this.win = resolveWindow(options.win);
    this.allowOrigin = createOriginMatcher(options.allowOrigin);
    this.targetOrigin = options.targetOrigin ?? '*';
    this.defaultTimeoutMs = Math.max(1, options.defaultTimeoutMs ?? 15000);
    this.listener = (event: MessageEvent) => this.handleMessage(event);
    this.win?.addEventListener('message', this.listener as EventListener);
  }

  private handleMessage(event: MessageEvent): void {
    if (this.disposed) return;
    if (!this.allowOrigin(String(event.origin ?? ''))) return;
    const data = event.data;
    if (!isBridgeMessage(data)) return;

    if (data.kind === 'response' && data.requestId) {
      const pending = this.pending.get(data.requestId);
      if (!pending) return;
      this.pending.delete(data.requestId);
      this.cleanup(pending);
      if (data.ok) {
        pending.resolve(data.result);
      } else {
        pending.reject(new Error(String(data.error ?? `Bridge call failed: ${pending.action}`)));
      }
      return;
    }

    if (data.kind === 'notification') {
      const handlers = this.notifications.get(String(data.action ?? ''));
      if (!handlers) return;
      for (const handler of [...handlers]) {
        try {
          handler(data.payload);
        } catch {
          // 通知处理器异常不能影响其它订阅者
        }
      }
      return;
    }

    if (data.kind === 'child_request') {
      void this.handleChildRequest(event, data);
    }
  }

  private async handleChildRequest(event: MessageEvent, data: BridgeMessage): Promise<void> {
    const source = (event.source ?? null) as Window | null;
    if (!source) return;
    if (this.hasKnownChildren && !this.knownChildren.has(source)) return;
    const action = String(data.action ?? '');
    const handler = this.handlers.get(action);
    if (!handler) return;
    const replyOrigin =
      event.origin && event.origin !== 'null' ? event.origin : this.targetOrigin;
    const reply = (message: BridgeMessage): void => {
      try {
        source.postMessage(message, replyOrigin);
      } catch {
        // ignore
      }
    };
    try {
      const result = await handler(data.payload);
      reply({
        channel: BRIDGE_CHANNEL,
        kind: 'child_response',
        requestId: data.requestId,
        action,
        ok: true,
        result,
      });
    } catch (error) {
      reply({
        channel: BRIDGE_CHANNEL,
        kind: 'child_response',
        requestId: data.requestId,
        action,
        ok: false,
        error: errorMessage(error),
      });
    }
  }

  private cleanup(pending: PendingCall): void {
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
  }

  private rejectAll(error: Error): void {
    for (const [requestId, pending] of [...this.pending]) {
      this.pending.delete(requestId);
      this.cleanup(pending);
      pending.reject(error);
    }
  }

  /**
   * 发送 RPC 请求并等待响应。
   *
   * `timeoutMsOrOptions` 可传毫秒数或 `{ timeoutMs, signal }`；最后一个参数也可传
   * `AbortSignal`（兼容 `call(target, action, payload, timeoutMs, signal)`）。
   */
  call<T>(
    targetWindow: Window,
    action: string,
    payload?: unknown,
    timeoutMsOrOptions?: number | { timeoutMs?: number; signal?: AbortSignal },
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Bridge disposed'));
    const looksLikeSignal =
      typeof timeoutMsOrOptions === 'object' &&
      timeoutMsOrOptions !== null &&
      typeof (timeoutMsOrOptions as AbortSignal).aborted === 'boolean';
    const options = looksLikeSignal
      ? { timeoutMs: undefined, signal: timeoutMsOrOptions as AbortSignal }
      : typeof timeoutMsOrOptions === 'object' && timeoutMsOrOptions !== null
        ? timeoutMsOrOptions
        : { timeoutMs: timeoutMsOrOptions, signal };
    const timeoutMs = Math.max(1, options.timeoutMs ?? this.defaultTimeoutMs);
    const abortSignal = options.signal;

    return new Promise<T>((resolve, reject) => {
      if (abortSignal?.aborted) {
        reject(new Error(`Bridge call aborted: ${action}`));
        return;
      }
      const requestId = nextRequestId();
      const pending: PendingCall = {
        action,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        signal: abortSignal,
      };
      if (abortSignal) {
        pending.onAbort = () => {
          if (!this.pending.has(requestId)) return;
          this.pending.delete(requestId);
          this.cleanup(pending);
          reject(new Error(`Bridge call aborted: ${action}`));
        };
        abortSignal.addEventListener('abort', pending.onAbort, { once: true });
      }
      pending.timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.pending.delete(requestId);
        this.cleanup(pending);
        reject(new Error(`Bridge call timeout: ${action}`));
      }, timeoutMs);
      this.pending.set(requestId, pending);

      const message: BridgeMessage = {
        channel: BRIDGE_CHANNEL,
        kind: 'request',
        requestId,
        action,
        payload,
      };
      try {
        this.knownChildren.add(targetWindow);
        this.hasKnownChildren = true;
        targetWindow.postMessage(message, this.targetOrigin);
      } catch (error) {
        this.pending.delete(requestId);
        this.cleanup(pending);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** 订阅 iframe 上报的实时日志/进度；返回取消订阅函数。 */
  onNotification(action: string, handler: NotificationHandler): () => void {
    const key = String(action ?? '');
    let handlers = this.notifications.get(key);
    if (!handlers) {
      handlers = new Set();
      this.notifications.set(key, handlers);
    }
    handlers.add(handler);
    const target = handlers;
    return () => {
      target.delete(handler);
      if (target.size === 0 && this.notifications.get(key) === target) {
        this.notifications.delete(key);
      }
    };
  }

  /** 注册供已知子 iframe 回调的宿主机命令处理器（如 `confirmQuizInShell`）。 */
  registerHandler(action: string, handler: BridgeHandler): () => void {
    const key = String(action ?? '');
    this.handlers.set(key, handler);
    return () => {
      if (this.handlers.get(key) === handler) this.handlers.delete(key);
    };
  }

  /** 移除 message 监听、清理所有挂起请求与订阅。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.win?.removeEventListener('message', this.listener as EventListener);
    this.rejectAll(new Error('Bridge disposed'));
    this.notifications.clear();
    this.handlers.clear();
  }
}

export class FrameBridgeChild {
  private readonly win: Window | null;
  private readonly parent: Window | null;
  private readonly allowOrigin: (origin: string) => boolean;
  private readonly targetOrigin: string;
  private readonly handlers = new Map<string, BridgeHandler>();
  private readonly pendingParent = new Map<string, PendingCall>();
  private disposed = false;
  private readonly listener: (event: MessageEvent) => void;

  constructor(options: FrameBridgeChildOptions = {}) {
    this.win = resolveWindow(options.win);
    const parent = options.parent ?? this.win?.parent ?? null;
    this.parent = parent && parent !== this.win ? parent : options.parent ?? null;
    this.allowOrigin = createOriginMatcher(options.allowOrigin);
    this.targetOrigin = options.targetOrigin ?? '*';
    this.listener = (event: MessageEvent) => {
      void this.handleMessage(event);
    };
    this.win?.addEventListener('message', this.listener as EventListener);
  }

  private async handleMessage(event: MessageEvent): Promise<void> {
    if (this.disposed) return;
    if (!this.allowOrigin(String(event.origin ?? ''))) return;
    const data = event.data;
    if (!isBridgeMessage(data)) return;

    const source = (event.source ?? null) as Window | null;
    if (source && this.parent && source !== this.parent) return;

    if (data.kind === 'child_response' && data.requestId) {
      const pending = this.pendingParent.get(data.requestId);
      if (!pending || (data.action && data.action !== pending.action)) return;
      this.pendingParent.delete(data.requestId);
      this.cleanupPending(pending);
      if (data.ok) pending.resolve(data.result);
      else pending.reject(new Error(String(data.error ?? `Parent call failed: ${pending.action}`)));
      return;
    }

    if (data.kind !== 'request') return;

    const action = String(data.action ?? '');
    const handler = this.handlers.get(action);
    if (!handler) return;
    const reply = (message: BridgeMessage): void => {
      const target = source ?? this.parent;
      if (!target) return;
      try {
        target.postMessage(message, this.targetOrigin);
      } catch {
        // ignore
      }
    };

    try {
      const result = await handler(data.payload);
      reply({
        channel: BRIDGE_CHANNEL,
        kind: 'response',
        requestId: data.requestId,
        action,
        ok: true,
        result,
      });
    } catch (error) {
      reply({
        channel: BRIDGE_CHANNEL,
        kind: 'response',
        requestId: data.requestId,
        action,
        ok: false,
        error: errorMessage(error),
      });
    }
  }

  /** 注册命令处理器（`ping` / `captureScope` / `solvePublishTask` …）。 */
  registerHandler(action: string, handler: BridgeHandler): () => void {
    const key = String(action ?? '');
    this.handlers.set(key, handler);
    return () => {
      if (this.handlers.get(key) === handler) this.handlers.delete(key);
    };
  }

  /** 向父窗口推送日志/状态。 */
  notifyParent(action: string, payload?: unknown): void {
    if (this.disposed) return;
    const target = this.parent;
    if (!target) return;
    const message: BridgeMessage = {
      channel: BRIDGE_CHANNEL,
      kind: 'notification',
      action: String(action ?? ''),
      payload,
    };
    try {
      target.postMessage(message, this.targetOrigin);
    } catch {
      // ignore
    }
  }

  private cleanupPending(pending: PendingCall): void {
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
  }

  /** 向父窗口发起 RPC 请求（如请求顶层外壳点击跨域确认弹窗）。 */
  callParent<T>(
    action: string,
    payload?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Bridge disposed'));
    const target = this.parent;
    if (!target) return Promise.reject(new Error('No parent window'));
    const timeoutMs = Math.max(1, options?.timeoutMs ?? 5000);
    const abortSignal = options?.signal;
    return new Promise<T>((resolve, reject) => {
      if (abortSignal?.aborted) {
        reject(new Error(`Parent call aborted: ${action}`));
        return;
      }
      const requestId = nextRequestId();
      const pending: PendingCall = {
        action,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        signal: abortSignal,
      };
      if (abortSignal) {
        pending.onAbort = () => {
          if (!this.pendingParent.has(requestId)) return;
          this.pendingParent.delete(requestId);
          this.cleanupPending(pending);
          reject(new Error(`Parent call aborted: ${action}`));
        };
        abortSignal.addEventListener('abort', pending.onAbort, { once: true });
      }
      pending.timer = setTimeout(() => {
        if (!this.pendingParent.has(requestId)) return;
        this.pendingParent.delete(requestId);
        this.cleanupPending(pending);
        reject(new Error(`Parent call timeout: ${action}`));
      }, timeoutMs);
      this.pendingParent.set(requestId, pending);
      try {
        target.postMessage(
          {
            channel: BRIDGE_CHANNEL,
            kind: 'child_request',
            requestId,
            action: String(action ?? ''),
            payload,
          } satisfies BridgeMessage,
          this.targetOrigin,
        );
      } catch (error) {
        this.pendingParent.delete(requestId);
        this.cleanupPending(pending);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** 移除 message 监听并清空所有处理器。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.win?.removeEventListener('message', this.listener as EventListener);
    for (const [requestId, pending] of [...this.pendingParent]) {
      this.pendingParent.delete(requestId);
      this.cleanupPending(pending);
      pending.reject(new Error('Bridge disposed'));
    }
    this.handlers.clear();
  }
}
