/**
 * DOM 交互工具：可见性、点击、React 受控输入、拖拽、最小 PDF、截图/得分读取。
 *
 * 所有函数都接受可选的 `win` / `doc`，默认取全局 `window` / `document`；
 * 在 JSDOM（无布局、无 `innerText`）下保持行为可预测，便于离线单测。
 *
 * 与 Python 侧对应关系：
 * - `setReactInputValue`      ← `WebDriverHelper.set_value_via_js`
 * - `readPageScore`           ← `PAGE_SCORE_JS`
 * - `readAnswerAnalysis`      ← `_read_answer_analysis`
 * - `buildMinimalPdfBytes`    ← `_create_my_voice_pdf` / `_wrap_pdf_text`
 */

import { base64Encode } from '../core/crypto';
import { gmRequestPromise } from '../core/gm';
import { pythonRound } from '../core/py';
import { sleep } from '../core/py';

export type AnyWindow = Window & typeof globalThis;

export function resolveWindow(win?: Window | null): AnyWindow | null {
  if (win) return win as AnyWindow;
  return typeof window !== 'undefined' ? (window as AnyWindow) : null;
}

export function resolveDocument(
  doc?: Document | null,
  win?: Window | null,
): Document | null {
  if (doc) return doc;
  const resolved = resolveWindow(win);
  return resolved ? resolved.document : null;
}

const MEDIA_AND_NOISE_TEXT_SELECTOR = 'audio, video, script, style, noscript, template';

function safeTextContent(el: Element): string {
  try {
    if (typeof el.querySelector === 'function' && el.querySelector(MEDIA_AND_NOISE_TEXT_SELECTOR)) {
      const clone = el.cloneNode(true) as Element;
      for (const noise of clone.querySelectorAll(MEDIA_AND_NOISE_TEXT_SELECTOR)) {
        noise.remove();
      }
      return clone.textContent ?? '';
    }
  } catch {
    // 兼容不含 querySelector / cloneNode 的轻量桩对象
  }
  return el.textContent ?? '';
}

/** 优先 `innerText`，回退时剥离 `<audio>`/`<video>`/`<script>` 等噪声节点，防止读出媒体回退文案。 */
export function elementText(el: Element | null | undefined): string {
  if (!el) return '';
  if (el.matches?.(MEDIA_AND_NOISE_TEXT_SELECTOR)) return '';
  const inner = (el as HTMLElement).innerText;
  if (typeof inner === 'string' && inner) return inner;
  return safeTextContent(el);
}

export function cleanText(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

const layoutSupportCache = new WeakMap<Window, boolean>();

/**
 * 判断当前 window 是否支持真实布局（getBoundingClientRect 返回非零尺寸）。
 *
 * JSDOM 默认所有 rect 都是 0，此时可见性只能退化为「样式 + hidden 属性」判断；
 * 真实浏览器仍以 `getClientRects().length > 0` 为准。
 */
export function isLayoutAvailable(win?: Window | null): boolean {
  const resolved = resolveWindow(win);
  if (!resolved) return false;
  // 只缓存 true：一次探测失败（iframe 隐藏 / 窗口最小化）不能永久禁用真实布局
  if (layoutSupportCache.get(resolved) === true) return true;
  let width = NaN;
  try {
    width = Number(resolved.innerWidth);
  } catch {
    width = NaN;
  }
  // 视口宽度为 0 时探测必定失败，此时直接返回 false 且不写入缓存
  if (Number.isFinite(width) && width === 0) return false;
  let supported = false;
  try {
    const doc = resolved.document;
    const probe = doc.createElement('div');
    probe.style.cssText =
      'position:absolute;left:0;top:0;width:10px;height:10px;visibility:hidden;';
    (doc.body ?? doc.documentElement).appendChild(probe);
    supported = probe.getBoundingClientRect().width > 0;
    probe.remove();
  } catch {
    supported = false;
  }
  if (supported) layoutSupportCache.set(resolved, true);
  return supported;
}

function styleOf(el: Element, win: AnyWindow | null): CSSStyleDeclaration | null {
  try {
    if (win && typeof win.getComputedStyle === 'function') {
      return win.getComputedStyle(el);
    }
    return el.ownerDocument?.defaultView?.getComputedStyle(el) ?? null;
  } catch {
    return null;
  }
}

/** 是否可见：`isConnected` + 自身/祖先 3 层样式 + 真实布局（JSDOM 兼容）。 */
export function isReallyVisible(el: Element | null | undefined, win?: Window | null): boolean {
  if (!el) return false;
  if (!el.isConnected) return false;
  const html = el as HTMLElement;
  if (html.hidden === true || el.hasAttribute('hidden')) return false;

  const resolved = resolveWindow(win ?? el.ownerDocument?.defaultView);
  let node: Element | null = el;
  let depth = 0;
  let selfDisplay = '';
  while (node && depth <= 3) {
    const style = styleOf(node, resolved);
    if (style) {
      const display = String(style.display ?? '');
      const visibility = String(style.visibility ?? '');
      if (depth === 0) selfDisplay = display;
      if (display === 'none') return false;
      if (visibility === 'hidden' || visibility === 'collapse') return false;
    }
    node = node.parentElement;
    depth += 1;
  }

  if (resolved && isLayoutAvailable(resolved)) {
    try {
      if (el.getClientRects().length > 0) return true;
      // Chromium/Edge 中 `display: contents` 元素自身无盒模型（getClientRects 为空），
      // 但其子元素正常参与布局渲染，需检查是否存在可见子节点。
      if (selfDisplay === 'contents') {
        for (const child of el.children) {
          if (isReallyVisible(child, resolved)) return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }
  return true;
}

function geometry(el: Element): { x: number; y: number } {
  try {
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  } catch {
    return { x: 0, y: 0 };
  }
}

function dispatchMouse(
  target: EventTarget,
  win: AnyWindow | null,
  type: string,
  point: { x: number; y: number },
): boolean {
  const Ctor =
    win && typeof (win as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent === 'function'
      ? (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
      : typeof MouseEvent === 'function'
        ? MouseEvent
        : null;
  let event: Event;
  try {
    if (!Ctor) throw new Error('no MouseEvent');
    event = new Ctor(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: win as unknown as Window,
      clientX: point.x,
      clientY: point.y,
      button: 0,
      buttons: type.endsWith('down') ? 1 : 0,
    });
  } catch {
    const doc = (target as Node).ownerDocument ?? (win ? win.document : null);
    const DocCtor = doc?.defaultView?.Event ?? (typeof Event === 'function' ? Event : null);
    if (!DocCtor) return false;
    event = new DocCtor(type, { bubbles: true, cancelable: true });
  }
  try {
    target.dispatchEvent(event);
    return true;
  } catch {
    return false;
  }
}

/** `scrollIntoView` + pointer/mouse 序列 + `el.click()`。 */
export function safeClick(
  el: Element | null | undefined,
  win?: Window | null,
  options?: { block?: ScrollLogicalPosition; inline?: ScrollLogicalPosition },
): boolean {
  if (!el) return false;
  const resolved = resolveWindow(win ?? el.ownerDocument?.defaultView);
  try {
    (el as HTMLElement).scrollIntoView?.({
      block: options?.block ?? 'center',
      inline: options?.inline ?? 'center',
    });
  } catch {
    // scrollIntoView 在部分环境下不支持 options
  }
  const point = geometry(el);
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
    dispatchMouse(el, resolved, type, point);
  }
  try {
    const htmlEl = el as HTMLElement;
    if (typeof htmlEl.click === 'function') {
      htmlEl.click();
      return true;
    }
    return dispatchMouse(el, resolved, 'click', point);
  } catch {
    return false;
  }
}

/** 完整派发 pointerdown/mousedown/pointerup/mouseup/click（不调用原生 click）。 */
export function jsMouseClick(el: Element | null | undefined, win?: Window | null): boolean {
  if (!el) return false;
  const resolved = resolveWindow(win ?? el.ownerDocument?.defaultView);
  const point = geometry(el);
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    dispatchMouse(el, resolved, type, point);
  }
  return true;
}

export interface ValueTrackerLike {
  setValue(value: string): void;
}

export interface TrackableInput extends HTMLInputElement {
  _valueTracker?: ValueTrackerLike | null;
}

function fireEvent(
  el: Element,
  win: AnyWindow | null,
  type: string,
  init: EventInit = {},
): boolean {
  const view = win ?? el.ownerDocument?.defaultView ?? null;
  try {
    const Ctor =
      view && typeof (view as unknown as { Event?: typeof Event }).Event === 'function'
        ? (view as unknown as { Event: typeof Event }).Event
        : typeof Event === 'function'
          ? Event
          : null;
    if (!Ctor) return false;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...init }));
    return true;
  } catch {
    return false;
  }
}

function fireInputEvent(
  el: Element,
  win: AnyWindow | null,
  value: string,
): boolean {
  const view = win ?? el.ownerDocument?.defaultView ?? null;
  try {
    const Ctor =
      view &&
      typeof (view as unknown as { InputEvent?: typeof InputEvent }).InputEvent === 'function'
        ? (view as unknown as { InputEvent: typeof InputEvent }).InputEvent
        : typeof InputEvent === 'function'
          ? InputEvent
          : null;
    if (!Ctor) return fireEvent(el, win, 'input');
    el.dispatchEvent(
      new Ctor('input', {
        bubbles: true,
        cancelable: true,
        inputType: value ? 'insertText' : 'deleteContentBackward',
        data: value || null,
      }),
    );
    return true;
  } catch {
    return fireEvent(el, win, 'input');
  }
}

/**
 * React 受控输入赋值：原生 setter + `_valueTracker` + InputEvent + compositionend
 * + change + blur。返回写入后的 `el.value`。
 */
export function setReactInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
  value: string,
  win?: Window | null,
): string {
  if (!el) return '';
  const resolved = resolveWindow(win ?? el.ownerDocument?.defaultView);
  const next = String(value ?? '');
  try {
    (el as HTMLElement).focus?.({ preventScroll: true });
  } catch {
    try {
      (el as HTMLElement).focus?.();
    } catch {
      // ignore
    }
  }

  const isNativeInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
  if (!isNativeInput) {
    try {
      (el as HTMLElement).textContent = next;
    } catch {
      // ignore
    }
    fireInputEvent(el, resolved, next);
    fireEvent(el, resolved, 'compositionend');
    fireEvent(el, resolved, 'change');
    fireEvent(el, resolved, 'blur');
    return String((el as HTMLElement).textContent ?? '');
  }

  const prev = el.value;
  // 取元素自身 realm 的原型：Tampermonkey 沙箱里的 `HTMLInputElement.prototype`
  // 与页面元素不同 realm，`desc.set.call` 会抛 `Illegal invocation`。
  let proto: object | null = Object.getPrototypeOf(el) as object | null;
  let desc: PropertyDescriptor | undefined;
  for (let depth = 0; proto && depth < 4; depth += 1) {
    desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc) break;
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  try {
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, next);
    } else {
      el.value = next;
    }
  } catch {
    try {
      el.value = next;
    } catch {
      // ignore
    }
  }

  const tracker = (el as TrackableInput)._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') {
    try {
      // 与 Python 侧保持一致：prev === value 时制造一个「假旧值」以触发 React 的 change。
      tracker.setValue(prev === next ? (next ? '' : ' ') : prev);
    } catch {
      // ignore
    }
  }

  fireInputEvent(el, resolved, next);
  try {
    const KeyboardEventCtor = resolved?.KeyboardEvent ?? KeyboardEvent;
    el.dispatchEvent(
      new KeyboardEventCtor('keydown', { bubbles: true, cancelable: true, key: 'a' }),
    );
    el.dispatchEvent(
      new KeyboardEventCtor('keyup', { bubbles: true, cancelable: true, key: 'a' }),
    );
  } catch {
    fireEvent(el, resolved, 'keydown');
    fireEvent(el, resolved, 'keyup');
  }
  fireEvent(el, resolved, 'compositionend');
  fireEvent(el, resolved, 'change');
  fireEvent(el, resolved, 'blur');
  return el.value;
}

/**
 * 读出文本框的字数上限，读不到返回 0。
 *
 * 取舍：先看 `maxlength`；平台还有 `data-count="0/1000"` 这类字数统计节点，
 * 它和输入框在同一 `question-inputbox` 里，所以向上找三层容器。
 * 超过上限时平台会把受控组件的 state 截回去，导致写入校验永远失败并卡住重试。
 */
export function textAnswerMaxLength(
  el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
): number {
  if (!el) return 0;
  const declared = Number(el.maxLength);
  if (Number.isFinite(declared) && declared > 0) return declared;
  let node: Element | null = el.parentElement;
  for (let depth = 0; node && depth < 4; depth += 1) {
    const raw = node.getAttribute('data-count');
    if (raw) {
      const match = /(\d+)\s*\/\s*(\d+)/.exec(raw);
      if (match) return Number(match[2]);
    }
    node = node.parentElement;
  }
  return 0;
}

/** 多次尝试写入并校验 `value.trim() === expected.trim()`。 */
export function fillTextInputVerified(
  el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
  value: string,
  win?: Window | null,
  retries = 3,
): boolean {
  if (!el) return false;
  const expected = String(value ?? '').trim();
  const attempts = Math.max(1, Math.trunc(retries));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const written = setReactInputValue(el, value, win);
    if (written.trim() === expected) return true;
  }
  return el.value.trim() === expected;
}

export interface DragOptions {
  win?: Window | null;
  steps?: number;
  usePointer?: boolean;
  delayMs?: number;
  signal?: AbortSignal;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
}

/** 分步拖拽（鼠标/指针），坐标线性插值；供排序与 React Flow 连线复用。 */
export async function simulateDrag(
  source: Element,
  target: Element,
  opts: DragOptions = {},
): Promise<boolean> {
  if (!source || !target) return false;
  const resolved = resolveWindow(opts.win ?? source.ownerDocument?.defaultView);
  const from = opts.from ?? geometry(source);
  const to = opts.to ?? geometry(target);
  const steps = Math.max(1, Math.trunc(opts.steps ?? 8));
  const usePointer = opts.usePointer !== false;
  const delay = Math.max(0, Math.trunc(opts.delayMs ?? 0));
  const doc = source.ownerDocument ?? resolved?.document ?? null;

  const send = (node: EventTarget, type: string, point: { x: number; y: number }) => {
    if (usePointer) dispatchMouse(node, resolved, `pointer${type}`, point);
    dispatchMouse(node, resolved, `mouse${type}`, point);
  };

  send(source, 'down', from);
  for (let step = 1; step <= steps; step += 1) {
    if (opts.signal?.aborted) return false;
    const ratio = step / steps;
    const point = {
      x: from.x + (to.x - from.x) * ratio,
      y: from.y + (to.y - from.y) * ratio,
    };
    if (doc) {
      if (usePointer) dispatchMouse(doc, resolved, 'pointermove', point);
      dispatchMouse(doc, resolved, 'mousemove', point);
    }
    if (delay > 0) {
      try {
        await sleep(delay, opts.signal);
      } catch {
        return false;
      }
    }
  }
  send(target, 'up', to);
  dispatchMouse(target, resolved, 'click', to);
  return true;
}

// --------------------------------------------------------------------------- //
// 最小 PDF
// --------------------------------------------------------------------------- //

function latin1Bytes(text: string): number[] {
  const out: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    out.push(code <= 0xff ? code : 0x3f); // 与 Python `encode('latin-1', 'replace')` 一致
  }
  return out;
}

/** `_wrap_pdf_text(text, 82)`。 */
export function wrapPdfText(text: string, width = 82): string[] {
  const words = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((word) => word.length > 0);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function asciiBytes(text: string): number[] {
  const out: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    out.push(text.charCodeAt(index) & 0xff);
  }
  return out;
}

/** 生成合法的最小 PDF（Helvetica 12pt，每行 82 字符、最多 24 行）。 */
export function buildMinimalPdfBytes(text: string): Uint8Array {
  let lines = wrapPdfText(text, 82).slice(0, 24);
  if (!lines.length) lines = ['My voice answer'];

  const textOps: string[] = ['BT', '/F1 12 Tf', '72 760 Td', '16 TL'];
  for (const line of lines) {
    const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    textOps.push(`(${escaped}) Tj`);
    textOps.push('T*');
  }
  textOps.push('ET');
  const stream = latin1Bytes(textOps.join('\n'));

  const objects: number[][] = [
    asciiBytes('<< /Type /Catalog /Pages 2 0 R >>'),
    asciiBytes('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    asciiBytes(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
        '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    ),
    asciiBytes('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    [
      ...asciiBytes(`<< /Length ${stream.length} >>\nstream\n`),
      ...stream,
      ...asciiBytes('\nendstream'),
    ],
  ];

  const content: number[] = [...asciiBytes('%PDF-1.4\n')];
  const offsets: number[] = [0];
  objects.forEach((object, position) => {
    offsets.push(content.length);
    content.push(...asciiBytes(`${position + 1} 0 obj\n`));
    content.push(...object);
    content.push(...asciiBytes('\nendobj\n'));
  });

  const xrefOffset = content.length;
  content.push(...asciiBytes(`xref\n0 ${objects.length + 1}\n`));
  content.push(...asciiBytes('0000000000 65535 f \n'));
  for (const offset of offsets.slice(1)) {
    content.push(...asciiBytes(`${String(offset).padStart(10, '0')} 00000 n \n`));
  }
  content.push(
    ...asciiBytes(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
        `startxref\n${xrefOffset}\n%%EOF\n`,
    ),
  );
  return new Uint8Array(content);
}

/** 通过 `DataTransfer` 把最小 PDF 写入 `input[type=file]` 并触发 input/change。 */
export function attachPdfToFileInput(
  input: HTMLInputElement | null | undefined,
  text: string,
  filename = `unipus_my_voice_${Date.now()}.pdf`,
): boolean {
  if (!input) return false;
  const win = resolveWindow(input.ownerDocument?.defaultView);
  const bytes = buildMinimalPdfBytes(text);
  const FileCtor =
    win && typeof (win as unknown as { File?: typeof File }).File === 'function'
      ? (win as unknown as { File: typeof File }).File
      : typeof File === 'function'
        ? File
        : null;
  if (!FileCtor) return false;

  let file: File;
  try {
    const blobPart = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    file = new FileCtor([blobPart], filename, { type: 'application/pdf' });
  } catch {
    return false;
  }

  let assigned = false;
  const DataTransferCtor =
    win &&
    typeof (win as unknown as { DataTransfer?: typeof DataTransfer }).DataTransfer ===
      'function'
      ? (win as unknown as { DataTransfer: typeof DataTransfer }).DataTransfer
      : typeof DataTransfer === 'function'
        ? DataTransfer
        : null;
  if (DataTransferCtor) {
    try {
      const transfer = new DataTransferCtor();
      transfer.items.add(file);
      input.files = transfer.files;
      assigned = true;
    } catch {
      assigned = false;
    }
  }
  if (!assigned) {
    try {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [file],
      });
      assigned = true;
    } catch {
      assigned = false;
    }
  }
  if (!assigned) return false;

  fireEvent(input, win, 'input');
  fireEvent(input, win, 'change');
  return true;
}

// --------------------------------------------------------------------------- //
// 图片 → data URL
// --------------------------------------------------------------------------- //

export interface ImageFetchResult {
  bytes: Uint8Array | ArrayBuffer;
  contentType?: string;
}

export type ImageFetcher = (
  url: string,
  headers: Record<string, string>,
) => Promise<ImageFetchResult>;

export const IMAGE_REFERER = 'https://ucontent.unipus.cn/';
export const MAX_IMAGE_DATA_URLS = 4;

function toBytes(value: Uint8Array | ArrayBuffer): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(value);
}

function detectImageMime(bytes: Uint8Array, contentType?: string): string {
  const declared = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (declared.startsWith('image/')) return declared;
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return 'image/png';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46
    ) {
      return 'image/gif';
    }
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  return 'image/png';
}

async function defaultImageFetcher(
  url: string,
  headers: Record<string, string>,
): Promise<ImageFetchResult> {
  const response = await gmRequestPromise({
    method: 'GET',
    url,
    headers,
    responseType: 'arraybuffer',
    timeout: 20000,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`);
  }
  const raw = response.response;
  // 跨 realm 安全：油猴扩展 realm 创建的 ArrayBuffer 用 `instanceof` 恒为 false
  if (ArrayBuffer.isView(raw)) {
    return {
      bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      contentType: response.headers,
    };
  }
  if (Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
    return { bytes: new Uint8Array(raw as ArrayBuffer), contentType: response.headers };
  }
  if (typeof raw === 'string') {
    return { bytes: new TextEncoder().encode(raw), contentType: response.headers };
  }
  throw new Error('image response is not binary');
}

function headerContentType(headers: string | undefined): string | undefined {
  if (!headers) return undefined;
  const match = /content-type\s*:\s*([^\r\n;]+)/i.exec(headers);
  return match ? match[1].trim() : undefined;
}

/**
 * 收集容器内图片并转换成 `data:image/...;base64,...`。
 *
 * 默认通过 `gmRequest`（带 `Referer: https://ucontent.unipus.cn/`）拉取二进制；
 * 最多 4 张，避免请求体超限。
 */
export async function extractImagesAsDataUrls(
  elements: Iterable<Element> | null | undefined,
  fetcher?: ImageFetcher,
): Promise<string[]> {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const container of elements ?? []) {
    if (!container || typeof container.querySelectorAll !== 'function') continue;
    const images = container.querySelectorAll('img[src], img[data-src]');
    for (const image of images) {
      const src =
        image.getAttribute('data-src') ??
        image.getAttribute('src') ??
        '';
      const url = src.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      urls.push(url);
      if (urls.length >= MAX_IMAGE_DATA_URLS) break;
    }
    if (urls.length >= MAX_IMAGE_DATA_URLS) break;
  }

  const out: string[] = [];
  for (const url of urls) {
    if (url.startsWith('data:image/')) {
      out.push(url);
      continue;
    }
    try {
      const result = fetcher
        ? await fetcher(url, { Referer: IMAGE_REFERER })
        : await defaultImageFetcher(url, { Referer: IMAGE_REFERER });
      const bytes = toBytes(result.bytes);
      const mime = detectImageMime(
        bytes,
        headerContentType(result.contentType) ?? result.contentType,
      );
      out.push(`data:${mime};base64,${base64Encode(bytes)}`);
    } catch {
      // 单张图片失败不影响其它图片
    }
  }
  return out;
}

// --------------------------------------------------------------------------- //
// 页面得分 / 答案解析
// --------------------------------------------------------------------------- //

const SCORE_IGNORE_SELECTOR =
  'nav, header, script, style, [class*="slider-menu"], [class*="pc-menu"], ' +
  '[class*="break-crumb"], [class*="breadcrumb"], [class*="pc-header"]';

function collectVisibleText(doc: Document, win?: Window | null): string {
  if (!doc.body) return '';
  const NodeFilterCtor = doc.defaultView?.NodeFilter ?? (typeof NodeFilter !== 'undefined' ? NodeFilter : null);
  if (!NodeFilterCtor) return cleanText(doc.body.textContent ?? '');
  const walker = doc.createTreeWalker(doc.body, NodeFilterCtor.SHOW_TEXT);
  const texts: string[] = [];
  let node: Node | null = walker.nextNode();
  while (node) {
    const parent = (node as Text).parentElement;
    if (
      parent &&
      isReallyVisible(parent, win) &&
      !parent.closest(SCORE_IGNORE_SELECTOR)
    ) {
      const text = (node.nodeValue ?? '').trim();
      if (text) texts.push(text);
    }
    node = walker.nextNode();
  }
  return cleanText(texts.join(' '));
}

/** `PAGE_SCORE_JS`：两段正则 + `.score_layout` 均分，结果 0..100，保留 1 位小数。 */
export function readPageScore(doc?: Document | null): number | null {
  const target = resolveDocument(doc);
  if (!target) return null;
  const body = collectVisibleText(target);

  const summary =
    body.match(
      /(?:最终得分|本次得分|得分|成绩|分数|总分)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)(?:\s*分)?(?![\u4e00-\u9fffA-Za-z0-9.])/,
    ) ??
    body.match(/(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*分(?![\u4e00-\u9fffA-Za-z0-9])/);
  if (summary) {
    const value = Number.parseFloat(summary[1]);
    if (Number.isFinite(value) && value >= 0 && value <= 100) {
      return pythonRound(value, 1);
    }
    return null;
  }

  const scores: number[] = [];
  for (const el of target.querySelectorAll('.score_layout')) {
    if (!isReallyVisible(el)) continue;
    const hit = cleanText(elementText(el)).match(/(\d{1,3}(?:\.\d+)?)/);
    if (hit) scores.push(Number.parseFloat(hit[1]));
  }
  if (!scores.length) return null;
  let value = scores[0];
  if (scores.length > 1) {
    value = Math.round((scores.reduce((sum, item) => sum + item, 0) / scores.length) * 10) / 10;
  }
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return pythonRound(value, 1);
}

/**
 * 已过截止期单元的真实完成度：平台顶部大字显示 `0分`，但下方仍有
 * `提交平均分：100` / `客观题正确 (10/10)`。读分与重做判定必须参考它，
 * 否则 100% 正确率会被误判成 0 分并触发无效重做。
 */
export function readSubmittedAverageScore(doc?: Document | null): number | null {
  const target = resolveDocument(doc);
  if (!target) return null;
  const body = collectVisibleText(target);
  const average = body.match(/提交平均分\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)/);
  if (average) {
    const value = Number.parseFloat(average[1]);
    if (Number.isFinite(value) && value >= 0 && value <= 100) return pythonRound(value, 1);
  }
  const objective = body.match(/客观题正确\s*[（(]?\s*(\d+)\s*\/\s*(\d+)/);
  if (objective) {
    const correct = Number(objective[1]);
    const total = Number(objective[2]);
    if (Number.isFinite(correct) && Number.isFinite(total) && total > 0) {
      return pythonRound(Math.min(100, (correct / total) * 100), 1);
    }
  }
  return null;
}
/** `_read_answer_analysis`：读取可见的正确答案/答案解析文本（≤1500 字）。 */
export function readAnswerAnalysis(doc?: Document | null): string {
  const target = resolveDocument(doc);
  if (!target) return '';
  const nodes = target.querySelectorAll(
    '[class*="analysis"], [class*="answer-detail"], [class*="correct-answer"], .answer-content',
  );
  const text = [...nodes]
    .filter((node) => isReallyVisible(node))
    .map((node) => elementText(node))
    .join('\n');
  const match = text.match(/(正确答案|参考答案|答案解析|整题解析)[\s\S]{0,1500}/);
  return match ? match[0].slice(0, 1500).trim() : '';
}

// --------------------------------------------------------------------------- //
// v3 作用域内的得分 / 答案解析（同一章节可能并列多个单元任务）
// --------------------------------------------------------------------------- //

const PUBLISH_TEXT_EXCLUDE_SELECTOR =
  '.editor-content, [class*="q-answer-and-analysis"]';

const PUBLISH_ANALYSIS_SELECTOR =
  '[class*="q-answer-and-analysis"], [class*="answersBlockView"], [class*="analysis"], ' +
  '[class*="answer-detail"], [class*="correct-answer"], .answer-content';

/** 遍历 `root` 下可见文本节点，跳过 `excludeSelector` 子树（题目正文 / 答案解析）。 */
function visibleTextExcluding(
  root: Element,
  excludeSelector: string,
  win?: Window | null,
): string {
  const doc = root.ownerDocument;
  const NodeFilterCtor =
    doc?.defaultView?.NodeFilter ?? (typeof NodeFilter !== 'undefined' ? NodeFilter : null);
  if (!doc || !NodeFilterCtor) {
    return cleanText(elementText(root));
  }
  const walker = doc.createTreeWalker(root, NodeFilterCtor.SHOW_TEXT);
  const texts: string[] = [];
  let node: Node | null = walker.nextNode();
  while (node) {
    const parent = (node as Text).parentElement;
    if (
      parent &&
      isReallyVisible(parent, win) &&
      !parent.closest(excludeSelector)
    ) {
      const text = (node.nodeValue ?? '').trim();
      if (text) texts.push(text);
    }
    node = walker.nextNode();
  }
  return cleanText(texts.join(' '));
}

function parseScopedScore(text: string): number | null {
  const hit = text.match(/(-?\d{1,3}(?:\.\d+)?)/);
  if (!hit) return null;
  const value = Number.parseFloat(hit[1]);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return pythonRound(value, 1);
}

/**
 * 单个 v3 题组（单元任务）的得分：优先 `[class*="scoreTotal"]`，
 * 回退到题头/标题文字里的「得分：xx」。找不到分返回 `null`。
 */
export function readPublishGroupScore(groupEl: Element): number | null {
  if (!groupEl) return null;
  const nodes = [...groupEl.querySelectorAll('[class*="scoreTotal"]')].filter(
    (node) => !node.closest(PUBLISH_TEXT_EXCLUDE_SELECTOR),
  );
  const ordered = [
    ...nodes.filter((node) => isReallyVisible(node)),
    ...nodes.filter((node) => !isReallyVisible(node)),
  ];
  for (const node of ordered) {
    const value = parseScopedScore(cleanText(elementText(node)));
    if (value !== null) return value;
  }

  const text = visibleTextExcluding(groupEl, PUBLISH_TEXT_EXCLUDE_SELECTOR);
  const summary = text.match(
    /(?:最终得分|本次得分|得分|成绩|分数|总分)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)(?:\s*分)?(?![\u4e00-\u9fffA-Za-z0-9.])/,
  );
  if (!summary) return null;
  const value = Number.parseFloat(summary[1]);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return pythonRound(value, 1);
}

/** 作用域内多个题组的得分：无分 `null`，单个取原值，多个取均值（1 位小数）。 */
export function readPublishGroupsScore(groups: readonly Element[]): number | null {
  const scores: number[] = [];
  for (const group of groups) {
    const score = readPublishGroupScore(group);
    if (score !== null) scores.push(score);
  }
  if (!scores.length) return null;
  if (scores.length === 1) return scores[0];
  return pythonRound(scores.reduce((sum, value) => sum + value, 0) / scores.length, 1);
}

/** 作用域内多个题组的答案解析（去重后拼接，≤1500 字）。 */
export function readPublishGroupsAnalysis(groups: readonly Element[]): string {
  const parts: string[] = [];
  for (const group of groups) {
    for (const node of group.querySelectorAll(PUBLISH_ANALYSIS_SELECTOR)) {
      if (!isReallyVisible(node)) continue;
      const raw = cleanText(elementText(node));
      if (!raw) continue;
      const v3Container = node.matches(
        '[class*="q-answer-and-analysis"], [class*="answersBlockView"]',
      );
      const match = raw.match(
        v3Container
          ? /(正确答案|参考答案|答案解析|整题解析|答案)[\s\S]{0,1500}/
          : /(正确答案|参考答案|答案解析|整题解析)[\s\S]{0,1500}/,
      );
      const text = (match ? match[0] : v3Container ? raw : '').trim();
      if (!text || parts.includes(text)) continue;
      parts.push(text);
    }
  }
  return parts.join('\n').slice(0, 1500).trim();
}

// --------------------------------------------------------------------------- //
// 轮询
// --------------------------------------------------------------------------- //

/**
 * 轮询直到 `check` 返回真值；超时或 abort 时 reject。
 */
export async function waitForCondition<T>(
  check: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs: number,
  intervalMs = 100,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = Math.max(0, Number(timeoutMs) || 0);
  const interval = Math.max(1, Math.trunc(intervalMs || 100));
  const start = Date.now();
  for (;;) {
    if (signal?.aborted) {
      throw new Error('等待条件已停止');
    }
    let value: T | null | undefined | false;
    try {
      value = await check();
    } catch (error) {
      if (signal?.aborted) throw error;
      value = false;
    }
    if (value) return value;
    if (Date.now() - start >= timeout) {
      throw new Error(`等待条件超时（${timeout}ms）`);
    }
    try {
      await sleep(interval, signal);
    } catch {
      throw new Error('等待条件已停止');
    }
  }
}
