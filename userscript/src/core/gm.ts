/**
 * GM API 抽象层。
 *
 * 目标：
 * 1. Tampermonkey / ScriptCat 下直接使用原生 GM_*；
 * 2. Vitest / JSDOM / 普通网页下自动降级到「内存存储 + fetch」，核心逻辑无需分支；
 * 3. 单测可注入 `setGmAdapterForTest()` 精确模拟存储与网络。
 */

export interface GmHttpResponse {
  status: number;
  statusText: string;
  text: string;
  response?: unknown;
  finalUrl?: string;
  headers?: string;
}

export interface GmAdapter {
  getValue<T>(key: string, fallback: T): T;
  setValue(key: string, value: unknown): void;
  deleteValue(key: string): void;
  listValues(): string[];
  registerMenuCommand(name: string, callback: () => void): unknown;
  /**
   * ScriptCat / 部分油猴实现里 `GM_xmlhttpRequest` 会返回 `undefined`（请求仍已发出），
   * 因此返回值必须是可选的；只有同步抛错才代表请求未能启动。
   */
  request(details: GmRequestDetails): GmRequestHandle | void | undefined;
  pageWindow(): (Window & typeof globalThis) | null;
}

export class GmHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = 'GmHttpError';
    this.status = status;
    this.body = body;
  }
}

function hasGm(): boolean {
  return typeof GM_xmlhttpRequest === 'function';
}

function hasGmStorage(): boolean {
  return (
    typeof GM_getValue === 'function' &&
    typeof GM_setValue === 'function' &&
    typeof GM_deleteValue === 'function'
  );
}

const memoryStore = new Map<string, unknown>();

function memoryGet<T>(key: string, fallback: T): T {
  return memoryStore.has(key) ? (memoryStore.get(key) as T) : fallback;
}

function cloneForStorage(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

const defaultAdapter: GmAdapter = {
  getValue<T>(key: string, fallback: T): T {
    if (hasGmStorage()) {
      try {
        return GM_getValue<T>(key, fallback);
      } catch {
        return fallback;
      }
    }
    return memoryGet(key, fallback);
  },
  setValue(key: string, value: unknown): void {
    if (hasGmStorage()) {
      GM_setValue(key, value);
      return;
    }
    memoryStore.set(key, cloneForStorage(value));
  },
  deleteValue(key: string): void {
    if (hasGmStorage()) {
      GM_deleteValue(key);
      return;
    }
    memoryStore.delete(key);
  },
  listValues(): string[] {
    if (hasGmStorage()) {
      try {
        return GM_listValues() ?? [];
      } catch {
        return [];
      }
    }
    return [...memoryStore.keys()];
  },
  registerMenuCommand(name: string, callback: () => void): unknown {
    if (typeof GM_registerMenuCommand === 'function') {
      try {
        return GM_registerMenuCommand(name, callback);
      } catch {
        return undefined;
      }
    }
    return undefined;
  },
  request(details: GmRequestDetails): GmRequestHandle | void | undefined {
    if (hasGm()) return GM_xmlhttpRequest(details);
    return fetchFallback(details);
  },
  pageWindow(): (Window & typeof globalThis) | null {
    if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow;
    if (typeof window !== 'undefined') return window;
    return null;
  },
};

let activeAdapter: GmAdapter | null = null;

/** 注入测试适配器（传 `null` 恢复默认 GM/内存实现）。 */
export function setGmAdapterForTest(adapter: GmAdapter | null): void {
  activeAdapter = adapter;
}

export function getGmAdapter(): GmAdapter {
  return activeAdapter ?? defaultAdapter;
}

/** 清空默认内存存储（仅用于单测隔离）。 */
export function resetGmMemoryForTest(): void {
  memoryStore.clear();
}

export function gmGetValue<T>(key: string, fallback: T): T {
  try {
    return getGmAdapter().getValue<T>(key, fallback);
  } catch {
    return fallback;
  }
}

export function gmSetValue(key: string, value: unknown): void {
  getGmAdapter().setValue(key, value);
}

export function gmDeleteValue(key: string): void {
  getGmAdapter().deleteValue(key);
}

export function gmListValues(): string[] {
  try {
    return getGmAdapter().listValues();
  } catch {
    return [];
  }
}

export function gmRegisterMenuCommand(name: string, callback: () => void): unknown {
  try {
    return getGmAdapter().registerMenuCommand(name, callback);
  } catch {
    return undefined;
  }
}

export function getPageWindow(): (Window & typeof globalThis) | null {
  try {
    return getGmAdapter().pageWindow();
  } catch {
    return typeof window !== 'undefined' ? window : null;
  }
}

/**
 * 发起 GM 请求；非油猴环境下自动降级到 `fetch`。
 *
 * 返回值可能为 `undefined`（ScriptCat / 部分实现不返回 handle），调用方不应据此判断失败。
 */
export function gmRequest(details: GmRequestDetails): GmRequestHandle | void | undefined {
  return getGmAdapter().request(details);
}

/** Promise 化的 GM 请求。非 2xx 响应不会 reject（调用方自行判断状态码）。 */
export function gmRequestPromise(details: GmRequestDetails): Promise<GmHttpResponse> {
  return new Promise<GmHttpResponse>((resolve, reject) => {
    try {
      gmRequest({
        ...details,
        onload: (response) => {
          const raw = response.response;
          const text =
            typeof response.responseText === 'string'
              ? response.responseText
              : typeof raw === 'string'
                ? raw
                : raw === undefined || raw === null
                  ? ''
                  : safeStringify(raw);
          resolve({
            status: Number(response.status) || 0,
            statusText: response.statusText ?? '',
            text,
            response: raw,
            finalUrl: response.finalUrl,
            headers: response.responseHeaders,
          });
        },
        onerror: (response) => {
          const detail =
            (response && typeof response === 'object' && 'error' in response
              ? String((response as { error?: unknown }).error ?? '')
              : '') || 'network error';
          reject(new Error(`GM request failed: ${detail}`));
        },
        ontimeout: () => reject(new Error('GM request timeout')),
        onabort: () => reject(new Error('GM request aborted')),
      });
    } catch (error) {
      // 只有同步抛错才代表请求未能启动；返回 `undefined` 属于正常实现差异。
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** 直接调用 GM 请求并返回 ArrayBuffer（供音频下载使用）。 */
export async function gmRequestArrayBuffer(
  url: string,
  options: { headers?: Record<string, string>; timeout?: number } = {},
): Promise<ArrayBuffer> {
  const response = await gmRequestPromise({
    method: 'GET',
    url,
    headers: options.headers,
    timeout: options.timeout,
    responseType: 'arraybuffer',
  });
  if (response.status < 200 || response.status >= 300) {
    throw new GmHttpError(response.status, response.text);
  }
  const raw = response.response;
  if (ArrayBuffer.isView(raw)) {
    return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  }
  if (raw && Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
    return raw as ArrayBuffer;
  }
  if (typeof raw === 'string') return new TextEncoder().encode(raw).buffer;
  throw new Error('GM response is not binary');
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function fetchFallback(details: GmRequestDetails): GmRequestHandle {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (details.timeout && details.timeout > 0) {
    timer = setTimeout(() => controller.abort(), details.timeout);
  }

  const method = (details.method ?? 'GET').toUpperCase();
  const init: RequestInit = {
    method,
    headers: details.headers,
    body:
      method === 'GET' || method === 'HEAD'
        ? undefined
        : (details.data as BodyInit | undefined),
    signal: controller.signal,
  };

  void (async () => {
    try {
      const response = await fetch(details.url, init);
      const responseType = details.responseType ?? 'text';
      let payload: unknown;
      let text = '';
      if (responseType === 'arraybuffer') {
        payload = await response.arrayBuffer();
        text = '';
      } else if (responseType === 'blob') {
        payload = await response.blob();
        text = '';
      } else {
        text = await response.text();
        payload = text;
      }
      const result: GmResponseDetails = {
        status: response.status,
        statusText: response.statusText,
        readyState: 4,
        finalUrl: response.url,
        response: payload,
        responseText: text,
      };
      details.onload?.(result);
    } catch (error) {
      if (controller.signal.aborted) {
        details.ontimeout?.({ status: 0, statusText: 'timeout', readyState: 4 });
      } else {
        details.onerror?.({
          status: 0,
          statusText: 'error',
          readyState: 4,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();

  return {
    abort(): void {
      if (timer !== null) clearTimeout(timer);
      controller.abort();
    },
  };
}
