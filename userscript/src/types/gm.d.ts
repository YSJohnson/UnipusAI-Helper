/**
 * Tampermonkey / ScriptCat GM API 的最小声明集（全局脚本，无 import/export）。
 *
 * 这些符号在 Vitest/Node 下并不存在；`core/gm.ts` 会先做 `typeof` 探测再降级到内存实现。
 */

interface GmResponseDetails {
  status: number;
  statusText: string;
  readyState: number;
  responseHeaders?: string;
  finalUrl?: string;
  responseText?: string;
  response?: unknown;
}

interface GmRequestDetails {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  data?: string | FormData | Blob | ArrayBuffer | ArrayBufferView;
  timeout?: number;
  responseType?: 'text' | 'json' | 'arraybuffer' | 'blob' | 'document' | 'stream';
  anonymous?: boolean;
  fetch?: boolean;
  nocache?: boolean;
  revalidate?: boolean;
  onload?: (response: GmResponseDetails) => void;
  onerror?: (response: GmResponseDetails & { error?: string }) => void;
  ontimeout?: (response: GmResponseDetails) => void;
  onabort?: () => void;
  onprogress?: (response: unknown) => void;
  onreadystatechange?: (response: GmResponseDetails) => void;
}

interface GmRequestHandle {
  abort(): void;
}

declare function GM_xmlhttpRequest(details: GmRequestDetails): GmRequestHandle;

declare function GM_getValue<T = unknown>(key: string, defaultValue?: T): T;
declare function GM_setValue(key: string, value: unknown): void;
declare function GM_deleteValue(key: string): void;
declare function GM_listValues(): string[];
declare function GM_registerMenuCommand(
  name: string,
  callback: () => void,
  accessKey?: string,
): number | void;
declare function GM_addStyle(css: string): HTMLStyleElement;

declare const unsafeWindow:
  | (Window & typeof globalThis & Record<string, unknown>)
  | undefined;

declare const __APP_VERSION__: string;
