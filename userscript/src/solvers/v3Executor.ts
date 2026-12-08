/**
 * v3 ipublish 作答执行器（`PublishAnswerExecutor`）。
 *
 * 关键差异（相对 v2）：
 * - 空位是 `span[data-dig-empty-id]`，内容输入走原生 setter + `_valueTracker`；
 * - 单元测试提交前必须校验 `答题卡共计 N 题 N/N`；
 * - 60% 拒绝必须识别为 `rejected`，组保持未提交；
 * - React Flow 连线需要 PointerCapture 打桩 + 12 步 mousemove；
 * - 录音先播样音 ≥ 3s，再按「准备时长 + 0.8s」垫静音注入。
 */

import type { Question, UserConfig } from '../types/models';
import { questionAnswerCount, questionTypeName } from '../types/models';
import type { PublishTaskScope } from '../browser/navigator';
import {
  capitalizeSentenceStartIfNeeded,
  cleanDirectTextAnswer,
  extractAnswerByNumber,
  lettersFromOptionText,
  parseBankedAnswer,
  parseChoiceLetters,
  parseLinkAnswer,
  parseNumberedMap,
  parseSortingOrder,
} from '../core/answerParser';
import {
  cleanText,
  elementText,
  fillTextInputVerified,
  isReallyVisible,
  jsMouseClick,
  resolveDocument,
  safeClick,
  setReactInputValue,
  simulateDrag,
} from '../browser/domUtils';
import { getGmAdapter } from '../core/gm';
import { normalizeTrueFalse } from '../core/accuracyControl';
import { clamp, sleep } from '../core/py';
import {
  SUBMITTED_KEYWORDS,
  isDropdownPlaceholder,
  normalizeDropdownText,
  type PublishGroupKind,
  type PublishGroupRef,
  type PublishQuestion,
} from './v3Parser';
import {
  disarmVirtualMic,
  fetchAudioBytes,
  loadAudioIntoVirtualMic,
  virtualMicOf,
} from './speakingSolvers';

export type SolverLogLike =
  | ((message: string) => void)
  | { log(message: string): unknown };

export interface PublishExecutorOptions {
  doc?: Document | null;
  logger?: SolverLogLike | null;
  win?: Window | null;
  log?: (message: string) => void;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  fetchAudio?: (url: string) => Promise<ArrayBuffer | null>;
  /** 无样音自由口语的 TTS 合成器（返回音频字节）。 */
  synthesizer?: SpeechSynthesizerLike | null;
  dropdownTimeoutMs?: number;
  submitTimeoutMs?: number;
  recordTimeoutMs?: number;
  samplePlaySeconds?: number;
  /** 用于读取 `vocab_record_enabled` 等作答策略开关。 */
  config?: Partial<UserConfig>;
}

/** 与 `api/speechApi.SpeechSynthesizer.synthesize` 对齐的最小结构。 */
export interface SpeechSynthesizerLike {
  synthesize(
    text: string,
    options?: { voice?: string; model?: string },
  ): Promise<ArrayBuffer | null>;
}

export interface ExecuteGroupOptions {
  exactOfficialMode?: boolean;
  signal?: AbortSignal;
}

export type SubmitStatus = 'graded' | 'rejected' | 'failed';

const REJECTION_PATTERN = /正确率未达到|正确率不足|正确率未达|未达到\s*60\s*%|未达到60%/;
/** 60% 拒绝提示的常见容器（先查候选集合，再回退轻量全扫）。 */
const REJECTION_CANDIDATE_SELECTOR =
  '.ant-message-notice-content, .ant-message-notice, .ant-modal-confirm, [class*="toast"], [role="alert"]';
const RECORD_BUTTON_SELECTORS = [
  '[class*="i-record_record-wave-wrapper"]',
  '[class*="result_re-record-wrapper"]',
  '[class*="i-oral-reply_oral-base-re-record-wrapper"]',
  '.record-icon.button-record',
  '.button-record',
];
const SAMPLE_AUDIO_SELECTORS = [
  '[class*="answer_sample-audio-wrapper"] audio',
  '[class*="q-oral-vocabulary-content_media"] audio',
];
const DROPDOWN_TRIGGER_SELECTORS = [
  '[class*="selectTrigger"]',
  '[class*="digEmptySelectView"]',
  '[role="combobox"]',
  '[class*="select"]',
  'select',
];
const DROPDOWN_POPUP_SELECTORS = [
  '[class*="digEmptySelectView_dropdownContent"]',
  '[class*="digEmptySelectView_dropdown"]',
  '[role="listbox"]',
  '[class*="dropdown"]',
];
const DROPDOWN_OPTION_SELECTORS = [
  '[class*="optionItem"]',
  '[role="option"]',
  '[class*="option"]',
  'li',
];

function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element) || element.textContent || '') : '';
}

function attr(element: Element | null | undefined, name: string): string {
  return String(element?.getAttribute(name) ?? '').trim();
}

function queryAll(root: ParentNode, selector: string, win?: Window | null): Element[] {
  try {
    return [...root.querySelectorAll(selector)].filter((element) =>
      isReallyVisible(element, win),
    );
  } catch {
    return [];
  }
}

function first(root: ParentNode | null, selectors: readonly string[], win?: Window | null): Element | null {
  if (!root) return null;
  for (const selector of selectors) {
    for (const element of queryAll(root, selector, win)) return element;
  }
  return null;
}

function inputFields(root: Element, win?: Window | null): Array<HTMLInputElement | HTMLTextAreaElement> {
  return queryAll(root, 'input:not([type="hidden"]), textarea', win).filter(
    (element): element is HTMLInputElement | HTMLTextAreaElement =>
      element.tagName === 'INPUT' || element.tagName === 'TEXTAREA',
  );
}

function isSelectedElement(element: Element): boolean {
  if (attr(element, 'aria-checked') === 'true' || attr(element, 'aria-selected') === 'true') return true;
  const cls = `${element.getAttribute('class') ?? ''} ${element.firstElementChild?.getAttribute('class') ?? ''}`;
  return /\b(?:selected|checked|is-selected|is-checked)\b/i.test(cls) &&
    !/unselected|deselected|not_selected|unchecked/i.test(cls);
}

function nativeInput(element: Element): HTMLInputElement | HTMLTextAreaElement | null {
  if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
    return element as HTMLInputElement | HTMLTextAreaElement;
  }
  const inside = element.querySelector('input:not([type="hidden"]), textarea');
  if (inside) return inside as HTMLInputElement | HTMLTextAreaElement;
  let sibling = element.nextElementSibling;
  for (let depth = 0; sibling && depth < 2; depth += 1) {
    if (sibling.tagName === 'INPUT' || sibling.tagName === 'TEXTAREA') {
      return sibling as HTMLInputElement | HTMLTextAreaElement;
    }
    const nested = sibling.querySelector('input:not([type="hidden"]), textarea');
    if (nested) return nested as HTMLInputElement | HTMLTextAreaElement;
    sibling = sibling.nextElementSibling;
  }
  return null;
}

/**
 * C-20：下拉空位里若有可写的原生 `<input>`/`<textarea>`（没有弹层触发器），
 * 退回直接写值，避免无弹层的自定义下拉永远无法作答。
 */
function inlineDropdownInput(
  trigger: Element,
): HTMLInputElement | HTMLTextAreaElement | null {
  if (trigger.tagName === 'SELECT') return null;
  if (
    trigger.matches(
      '[class*="select"], [class*="combobox"], [class*="digEmptySelectView"], [role="combobox"]',
    )
  ) {
    return null;
  }
  for (const candidate of [trigger, ...trigger.querySelectorAll('input, textarea')]) {
    if (candidate.tagName !== 'INPUT' && candidate.tagName !== 'TEXTAREA') continue;
    const input = candidate as HTMLInputElement | HTMLTextAreaElement;
    if (String((input as HTMLInputElement).type ?? '').toLowerCase() === 'hidden') continue;
    if (input.disabled || input.readOnly) continue;
    if (
      candidate.closest(
        '[class*="selectTrigger"], [class*="digEmptySelectView"], [role="combobox"], [class*="select"]',
      )
    ) {
      continue;
    }
    return input;
  }
  return null;
}

/** 多题填空题答案切片 + 句首大写修正（`test_publish_quiz.py` 契约）。 */
export function preparePublishAnswers(
  questions: readonly PublishQuestion[],
  answer: string,
): Array<[PublishQuestion, string]> {
  if (!questions.length) return [];
  const counts = questions.map((question) => Math.max(1, questionAnswerCount(question) || 1));
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (questions.length === 1) {
    const only = questions[0];
    const name = questionTypeName(only);
    if (name === 'TEXT') {
      return [[only, cleanDirectTextAnswer(answer)]];
    }
    // C-18：单题填空题也必须做句首大写 + 空号规范化（Python 13610-13645），
    // 不能直接返回原始字符串。
    if (name === 'FILL_IN' || name === 'BANKED_CLOZE' || name === 'LISTENING_FILL_IN') {
      const count = counts[0];
      const values = parseBankedAnswer(answer, count).map((value) => String(value ?? '').trim());
      if (!values.length || !values.some(Boolean)) {
        return [[only, String(answer ?? '').trim()]];
      }
      const capitalized = capitalizeSentenceStartIfNeeded(only.text ?? '', values);
      return [
        [
          only,
          capitalized
            .map((value, blankIndex) => (value ? `${blankIndex + 1}.${value}` : ''))
            .filter(Boolean)
            .join(' '),
        ],
      ];
    }
    return [[only, String(answer ?? '').trim()]];
  }

  const map = parseNumberedMap(answer);
  const complete: string[] = [];
  for (let index = 1; index <= total; index += 1) {
    complete.push(String(map.get(index) ?? '').trim());
  }
  let values = complete;
  if (values.some((value) => !value)) {
    values = parseBankedAnswer(answer, total).map((value) => String(value ?? '').trim());
  }
  if (values.some((value) => !value)) {
    const lines = String(answer ?? '')
      .split(/\r?\n/)
      .map((line) => cleanDirectTextAnswer(line))
      .filter(Boolean);
    if (lines.length >= total) values = lines.slice(0, total);
  }

  const out: Array<[PublishQuestion, string]> = [];
  let offset = 0;
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    const count = counts[index];
    const local = values.slice(offset, offset + count);
    offset += count;
    const capitalized = capitalizeSentenceStartIfNeeded(question.text, local);
    if (questionTypeName(question) === 'TEXT') {
      out.push([question, cleanDirectTextAnswer(local.join(' '))]);
      continue;
    }
    out.push([
      question,
      capitalized
        .map((value, blankIndex) => `${blankIndex + 1}.${value}`)
        .join(' '),
    ]);
  }
  return out;
}

/** 优先解析与 `doc` 同域的真实页面 `Window`（Tampermonkey 下避开沙箱 `WindowProxy`）。 */
function resolveRealWindow(
  win?: Window | null,
  doc?: Document | null,
): Window | null {
  const targetDoc = doc ?? win?.document ?? null;
  try {
    const pageWin = getGmAdapter().pageWindow();
    if (pageWin && (!targetDoc || pageWin.document === targetDoc)) {
      return pageWin;
    }
  } catch {
    // ignore
  }
  return targetDoc?.defaultView ?? win ?? null;
}

/** 覆盖 `Element.prototype` 的 PointerCapture API（React Flow 必需）。 */
export function installPointerCaptureStub(
  win?: Window | null,
  doc?: Document | null,
): () => void {
  const protos = new Set<Record<string, unknown>>();
  for (const candidate of [
    resolveRealWindow(win, doc),
    doc?.defaultView ?? null,
    win ?? null,
    typeof window !== 'undefined' ? window : null,
  ]) {
    const ElCtor = (candidate as unknown as { Element?: typeof Element } | null)?.Element;
    if (ElCtor?.prototype) {
      protos.add(ElCtor.prototype as unknown as Record<string, unknown>);
    }
  }
  if (!protos.size && typeof Element !== 'undefined' && Element.prototype) {
    protos.add(Element.prototype as unknown as Record<string, unknown>);
  }
  if (!protos.size) return () => undefined;

  const saved: Array<{
    proto: Record<string, unknown>;
    set: unknown;
    release: unknown;
    has: unknown;
  }> = [];
  for (const proto of protos) {
    const entry = {
      proto,
      set: proto.setPointerCapture,
      release: proto.releasePointerCapture,
      has: proto.hasPointerCapture,
    };
    try {
      Object.defineProperty(proto, 'setPointerCapture', {
        configurable: true,
        value: () => undefined,
      });
      Object.defineProperty(proto, 'releasePointerCapture', {
        configurable: true,
        value: () => undefined,
      });
      Object.defineProperty(proto, 'hasPointerCapture', {
        configurable: true,
        value: () => true,
      });
      saved.push(entry);
    } catch {
      // ignore
    }
  }
  return () => {
    for (const { proto, set, release, has } of saved) {
      try {
        if (set === undefined) delete proto.setPointerCapture;
        else Object.defineProperty(proto, 'setPointerCapture', { configurable: true, value: set });
        if (release === undefined) delete proto.releasePointerCapture;
        else
          Object.defineProperty(proto, 'releasePointerCapture', {
            configurable: true,
            value: release,
          });
        if (has === undefined) delete proto.hasPointerCapture;
        else Object.defineProperty(proto, 'hasPointerCapture', { configurable: true, value: has });
      } catch {
        // ignore
      }
    }
  };
}

function buildMouseOrPointerEvent<T extends Event>(
  Ctor: (new (type: string, init?: MouseEventInit) => T) | null,
  type: string,
  baseInit: MouseEventInit & Record<string, unknown>,
  realWin: Window | null,
): T | null {
  if (!Ctor) return null;
  if (realWin) {
    try {
      return new Ctor(type, { ...baseInit, view: realWin });
    } catch {
      // Tampermonkey 沙箱 `WindowProxy` 传给 `view` 会抛 TypeError，去掉 `view` 重试。
    }
  }
  try {
    return new Ctor(type, baseInit);
  } catch {
    return null;
  }
}

function dispatchMouseAt(
  target: EventTarget,
  win: Window | null | undefined,
  type: string,
  point: { x: number; y: number },
  buttons: number,
): void {
  const doc = (target as Node).ownerDocument ?? null;
  const realWin = resolveRealWindow(win, doc);
  const Ctor =
    (realWin as unknown as { MouseEvent?: typeof MouseEvent } | null)?.MouseEvent ??
    (win as unknown as { MouseEvent?: typeof MouseEvent } | null)?.MouseEvent ??
    (typeof MouseEvent === 'function' ? MouseEvent : null);
  const event = buildMouseOrPointerEvent(
    Ctor,
    type,
    {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: point.x,
      clientY: point.y,
      button: 0,
      buttons,
    },
    realWin,
  );
  if (!event) return;
  try {
    target.dispatchEvent(event);
  } catch {
    // ignore
  }
}

function dispatchPointerAt(
  target: EventTarget,
  win: Window | null | undefined,
  type: string,
  point: { x: number; y: number },
  buttons: number,
): void {
  const doc = (target as Node).ownerDocument ?? null;
  const realWin = resolveRealWindow(win, doc);
  const Ctor =
    (realWin as unknown as { PointerEvent?: typeof PointerEvent } | null)?.PointerEvent ??
    (win as unknown as { PointerEvent?: typeof PointerEvent } | null)?.PointerEvent ??
    (typeof PointerEvent === 'function' ? PointerEvent : null);
  const event = buildMouseOrPointerEvent(
    Ctor as (new (type: string, init?: MouseEventInit) => Event) | null,
    type,
    {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: point.x,
      clientY: point.y,
      button: 0,
      buttons,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    },
    realWin,
  );
  if (!event) return;
  try {
    target.dispatchEvent(event);
  } catch {
    // ignore
  }
}

function centerOf(element: Element): { x: number; y: number } {
  try {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  } catch {
    return { x: 0, y: 0 };
  }
}

function sleepDeps(deps: PublishExecutorOptions): (ms: number) => Promise<void> {
  return deps.sleepFn ?? ((ms: number) => (ms > 0 ? sleep(ms, deps.signal) : Promise.resolve()));
}

/** 正文阅读节点选择器（与已合入的 Python #115 对齐，补全 collapsible-block 与普通列表）。 */
export const PUBLISH_READ_NODE_SELECTOR = [
  '.editor-content [data-lexical-node-type="base-paragraph"]',
  '.editor-content [data-lexical-node-type="highlight-block"]',
  '.editor-content [data-lexical-node-type="collapsible-block"]',
  '.editor-content ul.editor-unordered-list > li',
  '.editor-content ol.editor-ordered-list > li',
  '.editor-content > ul:not(.editor-unordered-list)',
  '.editor-content > ol:not(.editor-ordered-list)',
].join(', ');

/** 静态阅读/讨论区内的文本节点允许计入已阅读，其余题组内部文案不计入纯阅读。 */
export const PUBLISH_READ_SKIP_GROUP_TYPES: ReadonlySet<string> = new Set([
  'rich_text_read_group',
  'discussion_group',
]);

const JINGDU_CLOSE_TEXTS = ['关闭精读模式', '退出精读'] as const;
const JINGDU_OVERLAY_SELECTOR =
  '[role="dialog"], .ant-modal-wrap, .ant-drawer-open, .ipublish-modal';
const JINGDU_FALLBACK_CLOSE_SELECTOR =
  'button.ant-modal-close, button.ant-drawer-close, [aria-label="Close"], [aria-label="关闭"], [title="关闭"]';

export interface CompleteReadingOptions {
  signal?: AbortSignal;
  jingduOpenWaitMs?: number;
  jingduPollMs?: number;
  jingduCloseWaitMs?: number;
  readNodeDwellMs?: number;
}

export class PublishAnswerExecutor {
  readonly log: (message: string) => void;
  readonly win: Window | null;
  readonly signal?: AbortSignal;
  last_rejection = '';
  private readonly _doc: Document | null;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _now: () => number;
  private readonly _fetchAudio: (url: string) => Promise<ArrayBuffer | null>;
  private readonly _synthesizer: SpeechSynthesizerLike | null;
  private readonly _dropdownTimeout: number;
  private readonly _submitTimeout: number;
  private readonly _recordTimeout: number;
  private readonly _samplePlaySeconds: number;
  private readonly _vocabRecordEnabled: boolean;

  constructor(options: PublishExecutorOptions = {}) {
    const logger = options.logger;
    if (options.log) this.log = options.log;
    else if (typeof logger === 'function') this.log = logger;
    else if (logger && typeof logger.log === 'function') {
      this.log = (message) => logger.log(message);
    } else this.log = () => undefined;
    this.win = options.win ?? null;
    this.signal = options.signal;
    this._doc = resolveDocument(options.doc, options.win);
    this._sleep = sleepDeps(options);
    this._now = options.now ?? (() => Date.now());
    this._fetchAudio = options.fetchAudio ?? ((url) => fetchAudioBytes(url));
    this._synthesizer = options.synthesizer ?? null;
    this._dropdownTimeout = Math.max(50, options.dropdownTimeoutMs ?? 5000);
    this._submitTimeout = Math.max(100, options.submitTimeoutMs ?? 20000);
    this._recordTimeout = Math.max(100, options.recordTimeoutMs ?? 120000);
    this._samplePlaySeconds = Math.max(0, options.samplePlaySeconds ?? 3);
    this._vocabRecordEnabled = options.config?.vocab_record_enabled !== false;
  }

  private async _waitUntil(
    check: () => boolean,
    timeoutMs: number,
    intervalMs = 100,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const start = this._now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      if ((signal ?? this.signal)?.aborted) return false;
      if (check()) return true;
      if (attempts > 10000 || this._now() - start >= timeoutMs) return false;
      try {
        await this._sleep(intervalMs);
      } catch {
        return false;
      }
    }
  }

  /** 展开组内/祖先所有隐藏的折叠内容。 */
  async revealGroup(groupEl: Element): Promise<number> {
    const win = this.win ?? groupEl.ownerDocument.defaultView ?? null;
    const candidates: Element[] = [];
    for (let node: Element | null = groupEl; node; node = node.parentElement) {
      for (const content of node.querySelectorAll(
        '[data-lexical-node-type="collapsible-content"]',
      )) {
        candidates.push(content);
      }
      if (node.matches('[data-lexical-node-type="collapsible-content"]')) candidates.push(node);
    }
    let revealed = 0;
    for (const content of new Set(candidates)) {
      const hidden =
        content.hasAttribute('hidden') ||
        /none|hidden/i.test((content as HTMLElement).style?.display ?? '') ||
        /hidden/i.test((content as HTMLElement).style?.contentVisibility ?? '') ||
        !isReallyVisible(content, win);
      if (!hidden) continue;
      const head =
        content.previousElementSibling?.querySelector(
          '[data-lexical-node-type="collapsible-head"], summary',
        ) ??
        content.previousElementSibling ??
        content.parentElement?.querySelector(
          '[data-lexical-node-type="collapsible-head"], summary',
        );
      if (!head) continue;
      safeClick(head, win);
      if (await this._waitUntil(() => isReallyVisible(content, win), 1200, 100)) {
        revealed += 1;
      }
    }
    return revealed;
  }

  // ----------------------------------------------------------------------- //
  // 下拉候选抓取
  // ----------------------------------------------------------------------- //

  private _resolveDropdownTrigger(item: Element): Element {
    if (item.tagName === 'SELECT') return item;
    if (item.matches(DROPDOWN_TRIGGER_SELECTORS.join(', '))) return item;
    return first(item, DROPDOWN_TRIGGER_SELECTORS, this.win) ?? item;
  }

  private _dropdownTriggers(groupEl: Element): Element[] {
    const blanks = [...groupEl.querySelectorAll('[data-dig-empty-id]')].filter(
      (el) => !el.closest('[data-dig-empty-id] [data-dig-empty-id]'),
    );
    const out: Element[] = [];
    const seen = new Set<Element>();
    for (const blank of blanks) {
      const trigger = this._resolveDropdownTrigger(blank);
      if (!seen.has(trigger)) {
        seen.add(trigger);
        out.push(trigger);
      }
    }
    if (out.length) return out;
    for (const element of queryAll(groupEl, DROPDOWN_TRIGGER_SELECTORS.join(', '), this.win)) {
      if (seen.has(element)) continue;
      seen.add(element);
      out.push(element);
    }
    return out;
  }

  private _findPopup(trigger: Element): Element | null {
    const doc = trigger.ownerDocument;
    for (const selector of DROPDOWN_POPUP_SELECTORS) {
      for (const popup of queryAll(doc, selector, this.win)) {
        const options = queryAll(popup, DROPDOWN_OPTION_SELECTORS.join(', '), this.win);
        if (options.length) return popup;
      }
    }
    // 允许弹层渲染在 trigger 自身内部（JSDOM 夹具常见）
    const local = trigger.querySelector(DROPDOWN_POPUP_SELECTORS.join(', '));
    return local ?? null;
  }

  private _popupOptions(popup: Element): string[] {
    const options = queryAll(popup, DROPDOWN_OPTION_SELECTORS.join(', '), this.win);
    const texts: string[] = [];
    const seen = new Set<string>();
    for (const option of options) {
      if (options.some((other) => other !== option && option.contains(other))) continue;
      const text = textOf(option);
      if (!text || isDropdownPlaceholder(text)) continue;
      const key = normalizeDropdownText(text);
      if (seen.has(key)) continue;
      seen.add(key);
      texts.push(text);
      if (texts.length >= 20) break;
    }
    return texts;
  }

  /** 逐个打开下拉空位抓候选（每空 ≤20），然后关闭。 */
  async peekDropdownOptions(groupEl: Element): Promise<string[][]> {
    const triggers = this._dropdownTriggers(groupEl);
    const result: string[][] = [];
    for (const trigger of triggers) {
      if (this.signal?.aborted) break;
      if (trigger.tagName === 'SELECT') {
        result.push(
          [...(trigger as unknown as HTMLSelectElement).options]
            .map((option) => cleanText(option.textContent ?? ''))
            .filter((text) => text && !isDropdownPlaceholder(text))
            .slice(0, 20),
        );
        continue;
      }
      safeClick(trigger, this.win);
      const popup = await this._waitUntil(
        () => this._findPopup(trigger) !== null,
        this._dropdownTimeout,
        100,
      )
        ? this._findPopup(trigger)
        : null;
      result.push(popup ? this._popupOptions(popup) : []);
      // 关闭：ESC + 再次点击 trigger
      try {
        const doc = trigger.ownerDocument;
        doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } catch {
        // ignore
      }
      safeClick(trigger, this.win);
    }
    return result;
  }

  // ----------------------------------------------------------------------- //
  // 执行入口
  // ----------------------------------------------------------------------- //

  async executeGroup(
    groupRef: PublishGroupRef,
    questions: readonly PublishQuestion[],
    answers: readonly string[] | string,
    options: ExecuteGroupOptions = {},
  ): Promise<boolean> {
    if (!questions.length) return true;
    await this.revealGroup(groupRef.element);
    let prepared: Array<[PublishQuestion, string]>;
    if (typeof answers === 'string') {
      prepared = preparePublishAnswers(questions, answers);
    } else if (answers.length === questions.length) {
      prepared = questions.map((question, index) => [
        question,
        String(answers[index] ?? ''),
      ]);
    } else if (answers.length === 1 && questions.length > 1) {
      // 兼容「整组一个 AI 答案文本」的调用方式；切片不足时逐题校验会失败。
      prepared = preparePublishAnswers(questions, String(answers[0] ?? ''));
    } else {
      return false;
    }

    if (groupRef.kind === 'record') {
      return this._executeRecordGroup(groupRef, prepared, options.signal);
    }

    for (const [question, answer] of prepared) {
      if (this.signal?.aborted || options.signal?.aborted) return false;
      const ok = await this._executeQuestion(groupRef, question, answer, options);
      if (!ok) {
        this.log(`  v3 题组作答失败：${question.text.slice(0, 80)}`);
        return false;
      }
    }
    return true;
  }

  private async _executeQuestion(
    groupRef: PublishGroupRef,
    question: PublishQuestion,
    answer: string,
    options: ExecuteGroupOptions,
  ): Promise<boolean> {
    switch (groupRef.kind) {
      case 'choice':
        return this._answerChoice(question, answer, options.signal);
      case 'true_false':
        return this._answerTrueFalse(question, answer, options.signal);
      case 'fill':
        return this._answerFill(question, answer, options.signal);
      case 'dropdown':
        return this._answerDropdown(question, answer, options.signal);
      case 'text':
        return this._answerText(question, answer, options.signal);
      case 'sorting':
        return this._answerSorting(question, answer, options.signal);
      case 'link_match':
        return this.answerLinkMatch(question, answer, options.signal);
      default:
        return false;
    }
  }

  private _optionLetters(question: PublishQuestion): string[] {
    return (question.options ?? []).map((option, index) =>
      String(option.letter || String.fromCharCode(65 + index)).toUpperCase(),
    );
  }

  private async _answerChoice(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const options = question.options ?? [];
    if (!options.length) return false;
    const valid = this._optionLetters(question);
    let letters = parseChoiceLetters(answer, valid);
    if (!letters.length) {
      // C-15：答案写成了选项正文时反查字母
      letters = lettersFromOptionText(answer, question);
    }
    if (!letters.length) {
      const exact = String(answer ?? '').trim().toUpperCase();
      if (/^\d+$/.test(exact)) {
        const index = Number(exact) - 1;
        if (index >= 0 && index < valid.length) letters = [valid[index]];
      } else {
        const hit = valid.find((letter) => exact === letter);
        if (hit) letters = [hit];
      }
    }
    if (!letters.length) return false;
    const multiple = questionTypeName(question) === 'MULTIPLE_CHOICE';
    // C-15：单选题绝不静默地只点第一个字母（`AB` → false）
    if (!multiple && letters.length !== 1) return false;

    if (question.is_evaluation || options.some((option) => attr(option.element, 'role') === 'radio')) {
      const target = options.find((option) => option.letter === letters[0]);
      const targetElement = target?.element;
      if (!targetElement) return false;
      safeClick(targetElement, this.win) || jsMouseClick(targetElement, this.win);
      return this._waitUntil(
        () => attr(targetElement, 'aria-checked') === 'true' || isSelectedElement(targetElement),
        1500,
        50,
        signal,
      );
    }

    if (!multiple) {
      const target = options.find((option) => option.letter === letters[0]);
      const targetElement = target?.element;
      if (!targetElement) return false;
      if (isSelectedElement(targetElement)) return true;
      safeClick(targetElement, this.win);
      return true;
    }
    const desired = new Set(letters);
    let clicked = 0;
    for (const option of options) {
      if (signal?.aborted) return false;
      const should = desired.has(option.letter);
      const element = option.element;
      if (!element) continue;
      if (isSelectedElement(element) === should) continue;
      if (safeClick(element, this.win)) clicked += 1;
    }
    return (
      clicked > 0 ||
      options.every(
        (option) => Boolean(option.element) && isSelectedElement(option.element as Element) === desired.has(option.letter),
      )
    );
  }

  private _answerTrueFalse(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): boolean {
    const normalized = normalizeTrueFalse(answer);
    if (!normalized) return false;
    const options = question.options ?? [];
    let target =
      options.find((option) => option.letter === normalized) ??
      options.find((option) => {
        const text = option.text.toUpperCase();
        return normalized === 'T'
          ? /^(TRUE|T|正确|对)$/.test(text)
          : /^(FALSE|F|错误|错)$/.test(text);
      });
    if (!target?.element) {
      const root = question.element;
      if (!root) return false;
      const candidates = [...root.querySelectorAll('[data-option-value], [class*="answer_option"]')];
      const element = candidates.find((candidate) => {
        const text = textOf(candidate).toUpperCase();
        return normalized === 'T'
          ? /^(TRUE|T|正确|对)$/.test(text) || attr(candidate, 'data-option-value').toUpperCase() === 'T'
          : /^(FALSE|F|错误|错)$/.test(text) || attr(candidate, 'data-option-value').toUpperCase() === 'F';
      });
      if (!element) return false;
      safeClick(element, this.win);
      return true;
    }
    if (isSelectedElement(target.element)) return true;
    void signal;
    safeClick(target.element, this.win) || jsMouseClick(target.element, this.win);
    return true;
  }

  private _answerFill(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): boolean {
    const blanks = question.banked_blanks ?? [];
    const count = Math.max(blanks.length, questionAnswerCount(question));
    if (!count) return false;
    const values = parseBankedAnswer(answer, count).map((value) => cleanText(value));
    if (values.length !== count || values.some((value) => !value)) return false;

    const fields = (question.inputs ?? []).map((item) =>
      item && typeof item === 'object' && (item as Node).nodeType === 1
        ? nativeInput(item as Element)
        : null,
    );
    if (fields.length !== count || fields.some((field) => !field)) return false;
    for (let index = 0; index < fields.length; index += 1) {
      if (signal?.aborted) return false;
      if (!fillTextInputVerified(fields[index], values[index], this.win)) return false;
    }
    return true;
  }

  /**
   * C-19：优先用 `question.inputs`（解析时已按小题定位），
   * 先按题号抽取答案，避免多题编号回复整段倒进一个文本框。
   */
  private _answerText(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): boolean {
    const declared = (question.inputs ?? []).filter(
      (item): item is Element =>
        Boolean(item) && typeof item === 'object' && (item as Node).nodeType === 1,
    );
    const declaredFields = declared
      .map((element) => nativeInput(element))
      .filter(
        (field): field is HTMLInputElement | HTMLTextAreaElement =>
          Boolean(field) && attr(field, 'placeholder') !== '请输入',
      );
    const fields = declaredFields.length
      ? declaredFields
      : inputFields(question.element as Element, this.win).filter(
          (field) => attr(field, 'placeholder') !== '请输入',
        );
    if (!fields.length) return false;
    const count = fields.length;
    const numbered = extractAnswerByNumber(answer, question.number);
    let values: string[];
    if (count === 1) {
      values = [numbered || cleanDirectTextAnswer(answer)];
    } else {
      const source = numbered || answer;
      values = parseBankedAnswer(source, count).map((value) => cleanDirectTextAnswer(value));
      if (values.some((value) => !value.trim())) {
        values = parseBankedAnswer(answer, count).map((value) => cleanDirectTextAnswer(value));
      }
    }
    if (values.length !== count || values.some((value) => !value.trim())) return false;
    for (let index = 0; index < fields.length; index += 1) {
      if (signal?.aborted) return false;
      if (!fillTextInputVerified(fields[index], values[index], this.win)) return false;
    }
    return true;
  }

  // ----------------------------------------------------------------------- //
  // 下拉
  // ----------------------------------------------------------------------- //

  private _answeredTriggerText(trigger: Element): string {
    const selection = trigger.querySelector(
      '[class*="selection-item"], [class*="digEmptySelectView_content"], [class*="selectValue"], .user-answer-text',
    );
    if (selection) return textOf(selection);
    if (trigger.tagName === 'SELECT') {
      const select = trigger as unknown as HTMLSelectElement;
      return cleanText(select.options?.[select.selectedIndex]?.textContent ?? '');
    }
    return textOf(trigger);
  }

  private _elementImageTokens(el: Element): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const img of el.querySelectorAll('img')) {
      for (const candidate of [
        String(img.getAttribute('src') ?? '').trim(),
        String((img as HTMLImageElement).src ?? '').trim(),
      ]) {
        if (!candidate || seen.has(candidate)) continue;
        seen.add(candidate);
        out.push(candidate);
      }
    }
    return out;
  }

  private _optionIdentityTokens(el: Element): string[] {
    const attrs = ['data-option-value', 'data-value', 'data-option-id', 'data-key', 'aria-label', 'title'];
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (raw: string) => {
      const token = normalizeDropdownText(raw);
      if (!token || isDropdownPlaceholder(token) || seen.has(token)) return;
      seen.add(token);
      out.push(token);
    };
    const nodes: Element[] = [
      el,
      ...el.querySelectorAll(
        'img, [class*="selection-item"], [class*="digEmptySelectView_content"], [class*="selectValue"], .user-answer-text',
      ),
    ];
    for (const node of nodes) {
      for (const name of attrs) {
        push(attr(node, name));
      }
      if (node.tagName === 'IMG') {
        push(attr(node, 'alt'));
      }
    }
    return out;
  }

  private _svgSignatures(el: Element): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const svg of el.querySelectorAll('svg')) {
      const useEl = svg.querySelector('use');
      const href =
        String(useEl?.getAttribute('href') ?? useEl?.getAttribute('xlink:href') ?? '').trim();
      const signature = href || String(svg.outerHTML ?? '').replace(/\s+/g, '');
      if (!signature || seen.has(signature)) continue;
      seen.add(signature);
      out.push(signature);
    }
    return out;
  }

  private async _answerDropdown(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const parsedInputs = (question.inputs ?? []).filter(
      (item): item is Element =>
        Boolean(item) && typeof item === 'object' && (item as Node).nodeType === 1,
    );
    const triggers = parsedInputs.length
      ? parsedInputs.map((item) => this._resolveDropdownTrigger(item))
      : this._dropdownTriggers(question.element as Element);
    const count = questionAnswerCount(question) || triggers.length;
    const values = parseBankedAnswer(answer, count).map((value) => cleanText(value));
    if (
      !triggers.length ||
      triggers.length !== count ||
      values.length !== count ||
      values.some((value) => !value)
    ) {
      return false;
    }
    for (let index = 0; index < triggers.length; index += 1) {
      if (signal?.aborted) return false;
      const trigger = triggers[index];
      const candidates = (question.banked_blanks ?? [])[index]?.options ?? [];
      const choice = this._resolveChoice(values[index], candidates);
      if (!choice) return false;

      if (trigger.tagName === 'SELECT') {
        if (!this._selectNative(trigger, choice)) return false;
        continue;
      }

      const before = this._answeredTriggerText(trigger);
      if (!isDropdownPlaceholder(before) && normalizeDropdownText(before) === normalizeDropdownText(choice)) {
        continue;
      }
      const clickTarget =
        trigger.querySelector('.ant-dropdown-trigger, .ant-select-selector, [role="combobox"]') ??
        trigger;
      safeClick(clickTarget, this.win);
      const popupReady = await this._waitUntil(
        () => this._findPopup(trigger) !== null,
        this._dropdownTimeout,
        100,
        signal,
      );
      const popup = popupReady ? this._findPopup(trigger) : null;
      let clickedMediaOption = false;
      if (popup) {
        const options = queryAll(popup, DROPDOWN_OPTION_SELECTORS.join(', '), this.win);
        const normalizedChoice = normalizeDropdownText(choice);
        const target =
          options.find(
            (option) =>
              normalizedChoice && normalizeDropdownText(textOf(option)) === normalizedChoice,
          ) ??
          (/^[A-Za-z]$/.test(choice)
            ? options.filter((option) => {
                const label = textOf(option);
                return !label || !isDropdownPlaceholder(label);
              })[choice.toUpperCase().charCodeAt(0) - 65] ?? null
            : null) ??
          options.find((option) => {
            const text = normalizeDropdownText(textOf(option));
            return Boolean(
              text &&
                normalizedChoice &&
                (text.includes(normalizedChoice) || normalizedChoice.includes(text)),
            );
          });
        if (target) {
          const optionText = normalizeDropdownText(textOf(target));
          const optionImgs = this._elementImageTokens(target);
          const optionIds = this._optionIdentityTokens(target);
          const optionSvgs = this._svgSignatures(target);
          const isMediaOption =
            optionImgs.length > 0 || (!optionText && Boolean(target.querySelector('img, svg, canvas')));
          clickedMediaOption = isMediaOption;
          safeClick(target, this.win);
          const selected = await this._waitUntil(
            () => {
              const curText = this._answeredTriggerText(trigger);
              const normalizedCur = normalizeDropdownText(curText);
              if (!isMediaOption) {
                return Boolean(
                  normalizedChoice &&
                    (normalizedCur === normalizedChoice ||
                      (!isDropdownPlaceholder(curText) &&
                        normalizedCur.includes(normalizedChoice))),
                );
              }
              if (
                optionText &&
                (normalizedCur === optionText ||
                  (!isDropdownPlaceholder(curText) && normalizedCur.includes(optionText)))
              ) {
                return true;
              }
              if (!optionText && normalizedChoice && normalizedCur === normalizedChoice) {
                return true;
              }
              if (optionImgs.length > 0) {
                const afterImgs = this._elementImageTokens(trigger);
                if (afterImgs.length > 0) {
                  return optionImgs.some((src) => afterImgs.includes(src));
                }
                if (optionIds.length > 0) {
                  const triggerIds = this._optionIdentityTokens(trigger);
                  return optionIds.some((id) => triggerIds.includes(id));
                }
                return false;
              }
              if (optionIds.length > 0) {
                const triggerIds = this._optionIdentityTokens(trigger);
                if (optionIds.some((id) => triggerIds.includes(id))) return true;
              }
              if (optionSvgs.length > 0) {
                const afterSvgs = this._svgSignatures(trigger);
                if (optionSvgs.some((sig) => afterSvgs.includes(sig))) return true;
              }
              return false;
            },
            1200,
            50,
            signal,
          );
          if (selected) continue;
        }
      }

      if (clickedMediaOption) {
        this.log(`  下拉空 ${index + 1} 媒体选项未能确认与目标一致`);
        return false;
      }

      // React onChange 回落（只认 onChange，不认 DOM 改写）。
      const inline = inlineDropdownInput(trigger);
      if (inline && fillTextInputVerified(inline, choice, this.win)) {
        this.log(`  下拉空 ${index + 1} 无弹层，直接写入输入框`);
        continue;
      }
      // P1-7：给 React 传 `{ target: { value } }` 对 antd Select 通常只是 no-op，UI 仍是
      // 「点击选择」。必须校验触发器文本不再是占位符，否则不能计成功（禁止假成功）。
      if (this._callReactOnChange(trigger, choice)) {
        const applied = await this._waitUntil(
          () => !isDropdownPlaceholder(this._answeredTriggerText(trigger)),
          Math.min(800, this._dropdownTimeout),
          50,
          signal,
        );
        if (applied) {
          this.log(`  下拉空 ${index + 1} 通过 React onChange 同步`);
          continue;
        }
        this.log(`  下拉空 ${index + 1} React onChange 未改变占位文本`);
      }
      this.log(`  下拉空 ${index + 1} 未能确认选中`);
      return false;
    }
    return true;
  }

  private _resolveChoice(value: string, candidates: readonly string[]): string {
    const target = String(value ?? '').trim();
    const list = candidates.map((candidate) => String(candidate));
    if (!list.length) return target;
    // 对齐 Python `_resolve_dropdown_choice`：先精确文本，再字母换算（选项文本本身是字母时不按下标取）。
    const exact = list.find((candidate) => candidate === target);
    if (exact) return exact;
    const normalized = normalizeDropdownText(target);
    const byText = list.find((candidate) => normalizeDropdownText(candidate) === normalized);
    if (byText) return byText;
    const letter = /^([A-Za-z])(?:[.、:：)）]\s*(.*))?$/.exec(target);
    if (letter) {
      // `B. /s/` 这类「字母 + 正文」优先按正文文本定位
      const body = String(letter[2] ?? '').trim();
      if (body) {
        const bodyNormalized = normalizeDropdownText(body);
        const byBody = list.find(
          (candidate) => normalizeDropdownText(candidate) === bodyNormalized,
        );
        if (byBody) return byBody;
      }
      const index = letter[1].toUpperCase().charCodeAt(0) - 65;
      if (index >= 0 && index < list.length) return list[index];
    }
    return target;
  }

  private _selectNative(trigger: Element, choice: string): boolean {
    const select = trigger as unknown as HTMLSelectElement;
    const option = [...(select.options ?? [])].find(
      (candidate) => normalizeDropdownText(candidate.textContent ?? '') === normalizeDropdownText(choice),
    );
    if (!option) return false;
    select.value = option.value;
    trigger.dispatchEvent(new Event('input', { bubbles: true }));
    trigger.dispatchEvent(new Event('change', { bubbles: true }));
    return !isDropdownPlaceholder(this._answeredTriggerText(trigger));
  }

  private _callReactOnChange(element: Element, value: string): boolean {
    const record = element as unknown as Record<string, unknown>;
    let fiber: Record<string, unknown> | null = null;
    for (const key of Object.keys(record)) {
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        fiber = record[key] as Record<string, unknown>;
        break;
      }
    }
    let depth = 0;
    while (fiber && depth < 12) {
      const props = fiber.memoizedProps as Record<string, unknown> | undefined;
      const onChange = props?.onChange;
      if (typeof onChange === 'function') {
        try {
          (onChange as (event: unknown) => void)({ target: { value }, currentTarget: { value } });
          return true;
        } catch {
          try {
            (onChange as (value: string) => void)(value);
            return true;
          } catch {
            return false;
          }
        }
      }
      fiber = (fiber.return as Record<string, unknown> | undefined) ?? null;
      depth += 1;
    }
    return false;
  }

  // ----------------------------------------------------------------------- //
  // 排序 / 连线
  // ----------------------------------------------------------------------- //

  private _sortRows(question: PublishQuestion): Element[] {
    const listed = question.sort_rows?.map((row) => row.element) ?? [];
    const rows = listed.length
      ? listed
      : queryAll(question.element as Element, '[data-optionid][data-index]', this.win);
    return [...rows].sort(
      (left, right) => Number(attr(left, 'data-index')) - Number(attr(right, 'data-index')),
    );
  }

  private async _answerSorting(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const rows = this._sortRows(question);
    if (rows.length < 2) return false;
    const letters = (question.options ?? []).map((option, index) =>
      String(option.letter || String.fromCharCode(65 + index)).toUpperCase(),
    );
    const targetLetters = parseSortingOrder(answer, letters);
    if (!targetLetters.length) return false;
    const idByLetter = new Map<string, string>();
    rows.forEach((row, index) => idByLetter.set(letters[index], attr(row, 'data-optionid')));
    const targetIds = targetLetters.map((letter) => idByLetter.get(letter) ?? '');
    if (targetIds.some((id) => !id)) return false;

    const doc = (question.element as Element).ownerDocument;
    const win = this.win ?? doc.defaultView ?? null;
    for (let position = 0; position < targetIds.length; position += 1) {
      if (signal?.aborted) return false;
      const current = this._sortRows(question);
      if (attr(current[position], 'data-optionid') === targetIds[position]) continue;
      const sourceIndex = current.findIndex(
        (row) => attr(row, 'data-optionid') === targetIds[position],
      );
      if (sourceIndex < 0) return false;
      const source = current[sourceIndex];
      const target = current[position];
      const handle =
        source.querySelector('[class*="q-drag_dragBox"]') ??
        source.querySelector('[class*="drag"]') ??
        source;
      const from = centerOf(handle);
      const to = centerOf(target);
      dispatchMouseAt(handle, win, 'mousedown', from, 1);
      for (let step = 1; step <= 12; step += 1) {
        const ratio = step / 12;
        const point = {
          x: from.x + (to.x - from.x) * ratio,
          y: from.y + (to.y - from.y) * ratio,
        };
        dispatchMouseAt(doc, win, 'mousemove', point, 1);
        dispatchMouseAt(target, win, 'mousemove', point, 1);
      }
      dispatchMouseAt(target, win, 'mouseup', to, 0);
      // 分步拖拽的兜底 DOM 重排（React 页面也会在拖拽后更新 data-index）
      const container = source.parentElement;
      if (container) {
        container.insertBefore(source, target);
      }
      source.setAttribute('data-index', String(position));
      target.setAttribute('data-index', String(sourceIndex));
      await this._sleep(20);
    }
    const finalRows = this._sortRows(question);
    const finalIds = finalRows.map((row) => attr(row, 'data-optionid'));
    const verified = finalIds.join('|') === targetIds.join('|');
    if (!verified) this.log('  v3 排序未能确认最终顺序');
    return verified;
  }

  private _reactFlowNodes(root: Element, side: 'left' | 'right'): Element[] {
    return queryAll(root, '.react-flow__node', this.win).filter((node) => {
      const handle = node.querySelector('.react-flow__handle');
      return attr(handle, 'data-handlepos') === side;
    });
  }

  private _edgeCount(root: Element): number {
    try {
      return root.querySelectorAll('.react-flow__edge').length;
    } catch {
      return 0;
    }
  }

  /** React Flow 连线作答（v2 / v3 共用；`question` 只需带 `element`）。 */
  async answerLinkMatch(
    question: { element?: Element | null },
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const root = question.element as Element | null;
    if (!root) return false;
    try {
      (root as HTMLElement).scrollIntoView?.({ block: 'center', inline: 'nearest' });
    } catch {
      // ignore
    }
    const prompts = this._reactFlowNodes(root, 'right');
    const options = this._reactFlowNodes(root, 'left');
    if (!prompts.length || !options.length) return false;
    const pairs = parseLinkAnswer(answer, prompts.length, options.length);
    if (!pairs.length) return false;
    const doc = root.ownerDocument;
    // P2-3：优先打桩在页面真实 realm（`unsafeWindow` / `ownerDocument.defaultView`），
    // 避免 Tampermonkey 沙箱 window 与页面 realm 不同导致 React Flow 仍抛 NotFoundError。
    const win = resolveRealWindow(this.win, doc);
    const restore = installPointerCaptureStub(win, doc);
    try {
      for (const [promptIndex, letter] of pairs) {
        if (signal?.aborted) return false;
        const source = prompts[promptIndex];
        const target = options[letter.charCodeAt(0) - 65];
        if (!source || !target) return false;
        const sourceHandle =
          source.querySelector('.react-flow__handle-right, .react-flow__handle[data-handlepos="right"]') ??
          source.querySelector('.react-flow__handle') ??
          source;
        const targetHandle =
          target.querySelector('.react-flow__handle-left, .react-flow__handle[data-handlepos="left"]') ??
          target.querySelector('.react-flow__handle') ??
          target;
        const beforeEdges = this._edgeCount(root);
        let added = false;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (signal?.aborted) return false;
          if (attempt > 0) {
            await this._sleep(250);
            try {
              (sourceHandle as HTMLElement).scrollIntoView?.({
                block: 'center',
                inline: 'nearest',
              });
            } catch {
              // ignore
            }
          }
          const from = centerOf(sourceHandle);
          const to = centerOf(targetHandle);
          if (attempt === 0) {
            dispatchMouseAt(sourceHandle, win, 'mousedown', from, 1);
            for (let step = 1; step <= 12; step += 1) {
              const ratio = step / 12;
              const point = {
                x: from.x + (to.x - from.x) * ratio,
                y: from.y + (to.y - from.y) * ratio,
              };
              dispatchMouseAt(sourceHandle, win, 'mousemove', point, 1);
            }
            dispatchMouseAt(targetHandle, win, 'mousemove', to, 1);
            dispatchMouseAt(targetHandle, win, 'mouseup', to, 0);
          } else {
            dispatchPointerAt(sourceHandle, win, 'pointerdown', from, 1);
            dispatchMouseAt(sourceHandle, win, 'mousedown', from, 1);
            const moveTarget = (doc ?? sourceHandle) as EventTarget;
            for (let step = 1; step <= 12; step += 1) {
              const ratio = step / 12;
              const point = {
                x: from.x + (to.x - from.x) * ratio,
                y: from.y + (to.y - from.y) * ratio,
              };
              dispatchPointerAt(moveTarget, win, 'pointermove', point, 1);
              dispatchMouseAt(sourceHandle, win, 'mousemove', point, 1);
            }
            dispatchPointerAt(targetHandle, win, 'pointermove', to, 1);
            dispatchMouseAt(targetHandle, win, 'mousemove', to, 1);
            dispatchPointerAt(targetHandle, win, 'pointerup', to, 0);
            dispatchMouseAt(targetHandle, win, 'mouseup', to, 0);
          }
          added = await this._waitUntil(
            () => this._edgeCount(root) > beforeEdges,
            1500,
            50,
            signal,
          );
          if (added) break;
        }
        if (!added) {
          this.log('  v3 连线未产生新的 edge');
          return false;
        }
      }
      return this._edgeCount(root) >= prompts.length;
    } finally {
      restore();
    }
  }

  // ----------------------------------------------------------------------- //
  // 录音
  // ----------------------------------------------------------------------- //

  private _sampleAudioUrls(groupEl: Element): string[] {
    const urls: string[] = [];
    for (const selector of SAMPLE_AUDIO_SELECTORS) {
      for (const audio of groupEl.querySelectorAll(selector)) {
        const src = attr(audio, 'src');
        if (src && !urls.includes(src)) urls.push(src);
      }
    }
    return urls;
  }

  private _prepSeconds(groupEl: Element, question: PublishQuestion): number {
    if (typeof question.prep_seconds === 'number' && question.prep_seconds > 0) {
      return question.prep_seconds;
    }
    const text = textOf(groupEl.querySelector('[class*="i-record-count-down_title-wrapper"]'));
    const match = /准备时长\s*(\d{2})\s*:\s*(\d{2})/.exec(text);
    return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
  }

  private _recordButton(root: Element | null): Element | null {
    if (!root) return null;
    return first(root, RECORD_BUTTON_SELECTORS, this.win) ?? first(root, ['button'], this.win);
  }

  private _recordGroupSignature(groupEl: Element): {
    type: string;
    groupId: string;
    qids: string[];
  } {
    const type = attr(groupEl, 'data-ipublish-question-group-type');
    const groupId = groupEl.id || attr(groupEl, 'data-group-id');
    const qids = [...groupEl.querySelectorAll('[data-question-id]')]
      .filter((node) => !node.hasAttribute('data-option-value'))
      .map((node) => attr(node, 'data-question-id'))
      .filter(Boolean);
    return { type, groupId, qids };
  }

  private _resolveLiveRecordGroup(
    groupEl: Element,
    sig?: { type: string; groupId: string; qids: string[] },
    targetId?: string,
  ): Element {
    if (groupEl.isConnected) return groupEl;
    const doc = resolveDocument(this._doc, this.win) ?? groupEl.ownerDocument;
    if (!doc) return groupEl;
    const groups = [...doc.querySelectorAll('[data-ipublish-question-group-type]')];
    if (targetId) {
      const byTarget = groups.find((group) =>
        [...group.querySelectorAll('[data-question-id]')].some(
          (node) =>
            !node.hasAttribute('data-option-value') &&
            attr(node, 'data-question-id') === targetId,
        ),
      );
      if (byTarget) return byTarget;
    }
    if (sig?.groupId) {
      const byId = groups.find(
        (group) =>
          (group.id || attr(group, 'data-group-id')) === sig.groupId &&
          (!sig.type || attr(group, 'data-ipublish-question-group-type') === sig.type),
      );
      if (byId) return byId;
    }
    if (sig?.qids.length) {
      const wanted = new Set(sig.qids);
      const byQid = groups.find((group) =>
        [...group.querySelectorAll('[data-question-id]')].some(
          (node) =>
            !node.hasAttribute('data-option-value') &&
            wanted.has(attr(node, 'data-question-id')),
        ),
      );
      if (byQid) return byQid;
    }
    return groupEl;
  }

  private _resolveLiveRecordNode(groupEl: Element, question: PublishQuestion): Element | null {
    const current = question.element as Element | null;
    const targetId = String(
      question.question_id ?? (current ? attr(current, 'data-question-id') : ''),
    ).trim();
    if (targetId) {
      const matched = [...groupEl.querySelectorAll('[data-question-id]')].find(
        (node) =>
          !node.hasAttribute('data-option-value') &&
          attr(node, 'data-question-id') === targetId,
      );
      if (matched) {
        question.element = matched;
        return matched;
      }
    }
    return current?.isConnected ? current : null;
  }

  private async _playSample(urls: readonly string[], signal?: AbortSignal): Promise<void> {
    if (!urls.length || this._samplePlaySeconds <= 0) return;
    const doc = this._doc ?? this.win?.document ?? null;
    if (!doc) return;
    const audio = doc.createElement('audio');
    audio.src = urls[0];
    try {
      audio.muted = true;
      (audio as HTMLAudioElement & { muted: boolean }).muted = true;
      const playing = (audio as HTMLAudioElement).play();
      if (playing && typeof (playing as Promise<void>).then === 'function') {
        await (playing as Promise<void>);
      }
    } catch {
      return;
    }
    const start = this._now();
    await this._waitUntil(
      () => {
        const current = Number((audio as unknown as { currentTime?: unknown }).currentTime ?? 0);
        const ended = (audio as unknown as { ended?: unknown }).ended === true;
        return ended || current >= this._samplePlaySeconds;
      },
      Math.max(1000, this._samplePlaySeconds * 2000),
      100,
      signal,
    );
    try {
      (audio as HTMLAudioElement).pause();
    } catch {
      // ignore
    }
  }

  private async _answerRecord(
    question: PublishQuestion,
    groupEl: Element,
    signal?: AbortSignal,
    scriptAnswer?: string,
    groupSig?: { type: string; groupId: string; qids: string[] },
  ): Promise<boolean> {
    const targetId = String(
      question.question_id ?? attr(question.element as Element | null, 'data-question-id'),
    ).trim();
    const sig = groupSig ?? this._recordGroupSignature(groupEl);
    let liveGroup = this._resolveLiveRecordGroup(groupEl, sig, targetId);
    let liveNode =
      this._resolveLiveRecordNode(liveGroup, question) ?? (question.element as Element | null);
    const win = this.win ?? liveGroup.ownerDocument.defaultView ?? null;
    const sampleUrls = this._sampleAudioUrls(liveGroup);
    const itemUrls = (question.record_items ?? [])
      .map((item) => String(item.url ?? ''))
      .filter(Boolean);
    const audioUrls = itemUrls.length ? itemUrls : sampleUrls;
    await this._playSample(audioUrls, signal);

    const sampleBytes = audioUrls.length ? await this._fetchAudio(audioUrls[0]) : null;
    // P0-8：无样音的自由口语（自我介绍 / 逐句口述）→ AI 写稿 + TTS 注入虚拟麦克风。
    let bytes = sampleBytes;
    let synthesized = false;
    if (!bytes) {
      const script = String(scriptAnswer ?? '').trim() || String(question.text ?? '').trim();
      if (!this._synthesizer) {
        this.log('  v3 录音题缺少样音且未配置 TTS，无法注入虚拟麦克风');
        return false;
      }
      if (!script) {
        this.log('  v3 录音题缺少样音且没有可朗读文本，无法合成语音');
        return false;
      }
      try {
        bytes = await this._synthesizer.synthesize(script);
      } catch (error) {
        this.log(
          `  v3 口语稿语音合成失败：${error instanceof Error ? error.message : String(error)}`,
        );
        bytes = null;
      }
      if (!bytes) {
        this.log('  v3 口语稿语音合成未返回音频，无法注入虚拟麦克风');
        return false;
      }
      synthesized = true;
    }
    liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
    liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
    const prep = this._prepSeconds(liveGroup, question);
    const initialButton = this._recordButton(liveNode);
    if (!initialButton) return false;
    const mic = virtualMicOf(win);
    if (!mic) return false;
    const beforeCalls = mic.calls;
    const beforeUploaded = new Set(
      [...liveGroup.querySelectorAll('audio[src]')]
        .map((audio) => attr(audio, 'src'))
        .filter((src) => /^https?:\/\//i.test(src) && !sampleUrls.includes(src)),
    );

    try {
      // 合成语音可能较长：maxDur = 105s（Python 同步）。
      const loaded = await loadAudioIntoVirtualMic(win, bytes, prep + 0.8, synthesized ? 105 : 0);
      if (!loaded.ok) return false;
      const clip = loaded.dur ?? 0;
      liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
      liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
      const startButton =
        (initialButton.isConnected ? initialButton : this._recordButton(liveNode)) ??
        initialButton;
      safeClick(startButton, win) || jsMouseClick(startButton, win);
      const started = await this._waitUntil(
        () => mic.calls > beforeCalls,
        (prep + 15) * 1000,
        100,
        signal,
      );
      if (!started) return false;
      await this._sleep(Math.max(0, clip + 1) * 1000);
      liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
      liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
      const stopButton =
        this._recordButton(liveNode) ?? (initialButton.isConnected ? initialButton : null);
      if (!stopButton) return false;
      safeClick(stopButton, win) || jsMouseClick(stopButton, win);
      const timeout = clamp(clip, 30, 120) * 1000;
      return this._waitUntil(
        () => {
          liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
          return [...liveGroup.querySelectorAll('audio[src]')].some((audio) => {
            const src = attr(audio, 'src');
            return (
              /^https?:\/\//i.test(src) &&
              !src.startsWith('blob:') &&
              !sampleUrls.includes(src) &&
              !beforeUploaded.has(src)
            );
          });
        },
        Math.min(timeout, this._recordTimeout),
        250,
        signal,
      );
    } finally {
      disarmVirtualMic(win);
    }
  }

  /**
   * 1:1 移植 Python `_publish_select_record_question`：按 `data-question-id` 定位目标
   * 小题，根据当前唯一可见的节点决定点「下一个」还是「上一个」，每轮验证目标可见。
   */
  private async _selectRecordQuestion(
    groupEl: Element,
    question: PublishQuestion,
    signal?: AbortSignal,
    groupSig?: { type: string; groupId: string; qids: string[] },
  ): Promise<boolean> {
    const targetId = String(
      question.question_id ?? attr(question.element as Element | null, 'data-question-id'),
    ).trim();
    const sig = groupSig ?? this._recordGroupSignature(groupEl);
    let liveGroup = this._resolveLiveRecordGroup(groupEl, sig, targetId);
    const findNodes = (root: Element): Element[] =>
      [...root.querySelectorAll('[data-question-id]')].filter(
        (node) => !node.hasAttribute('data-option-value'),
      );
    let nodes = findNodes(liveGroup);
    if (!nodes.length) return true;
    if (!targetId) return false;
    let maxAttempts = Math.max(2, nodes.length + 1);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if ((signal ?? this.signal)?.aborted) return false;
      liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
      nodes = findNodes(liveGroup);
      maxAttempts = Math.max(maxAttempts, nodes.length + 1);
      const desired = nodes.findIndex(
        (node) => attr(node, 'data-question-id') === targetId,
      );
      if (desired < 0) return false;
      const visible = nodes
        .map((node, index) => ({ node, index }))
        .filter(({ node }) => isReallyVisible(node, this.win))
        .map(({ index }) => index);
      if (visible.includes(desired)) {
        question.element = nodes[desired];
        return true;
      }
      if (visible.length !== 1) return false;
      const label = visible[0] < desired ? '下一个' : '上一个';
      const button = queryAll(
        liveGroup,
        '[class*="q-oral-header_handle-btn"]',
        this.win,
      ).find(
        (handle) =>
          textOf(handle).includes(label) &&
          !(handle.getAttribute('class') ?? '').toLowerCase().includes('disabled') &&
          !handle.hasAttribute('disabled'),
      );
      if (!button || !(safeClick(button, this.win) || jsMouseClick(button, this.win))) {
        return false;
      }
      await this._sleep(300);
      await this._waitUntil(
        () => {
          liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
          const fresh = findNodes(liveGroup).find(
            (node) => attr(node, 'data-question-id') === targetId,
          );
          if (!fresh || !isReallyVisible(fresh, this.win)) return false;
          question.element = fresh;
          return true;
        },
        3000,
        100,
        signal,
      );
    }
    return false;
  }

  /** 本题节点是否已经上传过非样音的 http 录音（重做时避免重复消耗次数）。 */
  private _isRecordNodeUploaded(
    node: Element | null,
    sampleUrls: readonly string[],
  ): boolean {
    if (!node) return false;
    for (const audio of node.querySelectorAll('audio[src]')) {
      if (
        audio.closest(
          '[class*="answer_sample-audio-wrapper"], [class*="sample-audio"], ' +
            '[class*="q-oral-vocabulary-content_media"], [data-lexical-node-type="insert-audio"]',
        )
      ) {
        continue;
      }
      const src = attr(audio, 'src');
      if (/^https?:\/\//i.test(src) && !sampleUrls.includes(src)) return true;
    }
    return false;
  }

  private async _executeRecordGroup(
    groupRef: PublishGroupRef,
    prepared: Array<[PublishQuestion, string]>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const questions = prepared.map(([question]) => question);
    const sig = this._recordGroupSignature(groupRef.element);
    const sampleUrls = this._sampleAudioUrls(groupRef.element);
    const vocabularyNoRecord =
      groupRef.type === 'vocabulary_group' && !this._vocabRecordEnabled;
    if (vocabularyNoRecord) {
      this.log('  词汇题已关闭录音：只逐个切换到每个单词，不点击录音按钮');
    }
    for (let index = 0; index < questions.length; index += 1) {
      if (signal?.aborted || this.signal?.aborted) return false;
      const question = questions[index];
      const targetId = String(question.question_id ?? '').trim();
      groupRef.element = this._resolveLiveRecordGroup(groupRef.element, sig, targetId);
      if (!(await this._selectRecordQuestion(groupRef.element, question, signal, sig))) {
        this.log('  无法切换到目标口语小题，不提交');
        return false;
      }
      groupRef.element = this._resolveLiveRecordGroup(groupRef.element, sig, targetId);
      const liveNode = this._resolveLiveRecordNode(groupRef.element, question);
      if (this._isRecordNodeUploaded(liveNode, sampleUrls)) {
        this.log('  本题已有上传录音，保留现有结果');
        continue;
      }
      if (vocabularyNoRecord) {
        // 不武装虚拟麦、不点录音：仅逐词切换，避免漏掉后面的单词
        await this._sleep(300);
        continue;
      }
      const ok = await this._answerRecord(
        question,
        groupRef.element,
        signal,
        prepared[index]?.[1],
        sig,
      );
      if (!ok) return false;
    }
    return true;
  }

  // ----------------------------------------------------------------------- //
  // 提交
  // ----------------------------------------------------------------------- //

  findSubmitButton(groupEl: Element): Element | null {
    return (
      first(groupEl, ['[data-ipublish-event-type="question-submit"]'], this.win) ??
      queryAll(groupEl, 'button, [role="button"]', this.win).find((button) =>
        /^(?:\s*提交|\s*submit)/i.test(textOf(button)),
      ) ??
      null
    );
  }

  buttonIsSubmitted(btn: Element | null): boolean {
    if (!btn) return false;
    const text = textOf(btn);
    return SUBMITTED_KEYWORDS.some((keyword) => text.includes(keyword));
  }

  findRejectionMessage(
    doc?: Document | null,
    parentDocs: readonly (Document | null | undefined)[] = [],
  ): string {
    const target = resolveDocument(doc ?? this._doc, this.win);
    const docs: Document[] = [];
    const push = (candidate: Document | null | undefined): void => {
      if (!candidate || !candidate.body || docs.includes(candidate)) return;
      docs.push(candidate);
    };
    push(target);
    for (const candidate of parentDocs) push(candidate);
    if (target) {
      try {
        // P1-7：执行器在 ipub iframe 内跑时，60% 拒绝 toast 常渲染在外壳文档（顶层）。
        push(target.defaultView?.parent?.document ?? null);
      } catch {
        // 跳域父文档不可读
      }
    }
    for (const current of docs) {
      const found = this._rejectionInDocument(current);
      if (found) return found;
    }
    return '';
  }

  /** 先查 toast/modal 候选（P2-7 限定集合），未命中再做轻量回退扫描。 */
  private _rejectionInDocument(doc: Document): string {
    const win = doc.defaultView ?? this.win;
    try {
      for (const element of doc.querySelectorAll(REJECTION_CANDIDATE_SELECTOR)) {
        if (!isReallyVisible(element, win)) continue;
        const text = textOf(element);
        if (!text || text.length > 120) continue;
        if (REJECTION_PATTERN.test(text)) return text;
      }
    } catch {
      // 跳域 / 文档已卸载
    }
    const body = doc.body;
    if (!body) return '';
    try {
      for (const element of body.querySelectorAll('*')) {
        if (element.children.length > 2) continue;
        if (!isReallyVisible(element, win)) continue;
        const text = textOf(element);
        if (!text || text.length > 120) continue;
        if (REJECTION_PATTERN.test(text)) return text;
      }
    } catch {
      // ignore
    }
    return '';
  }

  // ----------------------------------------------------------------------- //
  // 正文阅读与精读模式（Reading in detail / collapsible-block / 列表节点）
  // ----------------------------------------------------------------------- //

  private async _delay(ms: number, signal?: AbortSignal): Promise<boolean> {
    if ((signal ?? this.signal)?.aborted) return false;
    if (ms <= 0) return true;
    try {
      await this._sleep(ms);
    } catch {
      return false;
    }
    return !((signal ?? this.signal)?.aborted);
  }

  private _visibleJingduOverlays(doc: Document, win: Window | null): Element[] {
    return [...doc.querySelectorAll(JINGDU_OVERLAY_SELECTOR)].filter((el) =>
      isReallyVisible(el, win),
    );
  }

  private _findJingduCloseText(doc: Document, win: Window | null): Element | null {
    for (const selector of ['button, [role="button"]', 'a, span, div']) {
      const hit = [...doc.querySelectorAll(selector)].find(
        (el) =>
          isReallyVisible(el, win) &&
          (JINGDU_CLOSE_TEXTS as readonly string[]).includes(cleanText(elementText(el))),
      );
      if (hit) return hit;
    }
    return null;
  }

  private _findJingduFallbackClose(
    doc: Document,
    win: Window | null,
    preOverlays: number,
  ): Element | null {
    const explicit = [...doc.querySelectorAll('button, [role="button"], a, span, div')].find(
      (el) => {
        if (!isReallyVisible(el, win)) return false;
        const label = `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`;
        return label.includes('关闭精读') || label.includes('退出精读');
      },
    );
    if (explicit) return explicit;
    const overlays = this._visibleJingduOverlays(doc, win);
    for (let index = overlays.length - 1; index >= preOverlays; index -= 1) {
      const btn = [...overlays[index].querySelectorAll(JINGDU_FALLBACK_CLOSE_SELECTOR)].find(
        (el) => isReallyVisible(el, win),
      );
      if (btn) return btn;
    }
    return null;
  }

  private _findJingduOpenButton(group: Element, win: Window | null): Element | null {
    const byAttr = group.querySelector('[data-marker-progress-node="jingdukewen"]');
    if (byAttr && isReallyVisible(byAttr, win)) return byAttr;
    for (const selector of ['button, [role="button"]', 'div, span']) {
      const hit = [...group.querySelectorAll(selector)].find(
        (el) => isReallyVisible(el, win) && cleanText(elementText(el)) === '打开精读模式',
      );
      if (hit) return hit;
    }
    return null;
  }

  private _verifyJingduClosed(
    doc: Document,
    win: Window | null,
    group: Element,
    preOverlays: number,
  ): boolean {
    if (this._findJingduCloseText(doc, win)) return false;
    if (this._visibleJingduOverlays(doc, win).length > preOverlays) return false;
    const btn = this._findJingduOpenButton(group, win);
    if (!btn) return false;
    const text = cleanText(elementText(btn));
    if (JINGDU_CLOSE_TEXTS.some((token) => text.includes(token))) return false;
    try {
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && typeof doc.elementFromPoint === 'function') {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const vw = win?.innerWidth ?? 0;
        const vh = win?.innerHeight ?? 0;
        if (cx < 0 || cy < 0 || (vw > 0 && cx > vw) || (vh > 0 && cy > vh)) {
          return false;
        }
        const topEl = doc.elementFromPoint(cx, cy);
        return Boolean(topEl && (topEl === btn || btn.contains(topEl) || topEl.contains(btn)));
      }
    } catch {
      return false;
    }
    return true;
  }

  private async _closeJingduMode(
    doc: Document,
    win: Window | null,
    group: Element,
    preOverlays: number,
    options: CompleteReadingOptions = {},
  ): Promise<boolean | null> {
    const signal = options.signal ?? this.signal;
    const closeWaitMs = Math.max(0, options.jingduCloseWaitMs ?? 500);
    let primaryClicked = false;
    for (const step of ['find_text', 'find_fallback'] as const) {
      if (signal?.aborted) return null;
      const btn =
        step === 'find_text'
          ? this._findJingduCloseText(doc, win)
          : this._findJingduFallbackClose(doc, win, preOverlays);
      if (btn && safeClick(btn, win)) {
        if (step === 'find_text') primaryClicked = true;
        if (!(await this._delay(closeWaitMs, signal))) return null;
      } else if (step === 'find_fallback') {
        if (!primaryClicked) return false;
        if (!(await this._delay(closeWaitMs, signal))) return null;
      }
      if (this._verifyJingduClosed(doc, win, group, preOverlays)) return true;
    }
    return false;
  }

  /**
   * 在 scoped `rich_text_read_group` 内完成「打开精读模式」→ 关闭并校验遮罩消失。
   * 收到停止信号或关闭遮罩校验失败时返回 `null`（绝不虚报完成，阻断后续题组误操作）。
   */
  async completeJingduMode(
    doc: Document,
    scope: PublishTaskScope,
    options: CompleteReadingOptions = {},
  ): Promise<number | null> {
    const win = resolveRealWindow(this.win, doc);
    const signal = options.signal ?? this.signal;
    const openWaitMs = Math.max(0, options.jingduOpenWaitMs ?? 2500);
    const pollMs = Math.max(0, options.jingduPollMs ?? 400);
    const rawGroups = [
      ...doc.querySelectorAll('[data-ipublish-question-group-type="rich_text_read_group"]'),
    ];
    const scoped = scope.select(
      doc,
      rawGroups.map((element) => ({ element })),
    );
    if (!scoped?.length) return 0;

    let completed = 0;
    for (const { element: group } of scoped) {
      if (signal?.aborted) return null;
      try {
        (group as HTMLElement).scrollIntoView?.({ block: 'center' });
      } catch {
        // ignore
      }
      let openBtn: Element | null = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (signal?.aborted) return null;
        openBtn = this._findJingduOpenButton(group, win);
        if (openBtn) break;
        if (attempt < 3 && !(await this._delay(pollMs, signal))) return null;
      }
      if (!openBtn) continue;

      const preOverlays = this._visibleJingduOverlays(doc, win).length;
      if (!safeClick(openBtn, win)) continue;
      if (!(await this._delay(openWaitMs, signal))) return null;

      const closed = await this._closeJingduMode(doc, win, group, preOverlays, options);
      if (closed === null) return null;
      if (!closed) {
        this.log(
          '警告：已点击「打开精读模式」，但未能确认精读遮罩已关闭，中止当前任务以避免误操作',
        );
        return null;
      }
      this.log('已点击「打开精读模式」完成精读课文');
      completed += 1;
    }
    return completed;
  }

  /**
   * 完成当前作用域内的精读模式与正文阅读节点（段落/高亮块/折叠块/列表）。
   * 返回已完成的节点总数；若精读遮罩关闭失败或收到停止信号则返回 `null`。
   */
  async completeReadingTask(
    doc: Document,
    scope: PublishTaskScope,
    options: CompleteReadingOptions = {},
  ): Promise<number | null> {
    const signal = options.signal ?? this.signal;
    const jingduDone = await this.completeJingduMode(doc, scope, options);
    if (jingduDone === null || signal?.aborted) return null;

    const nodes = [...doc.querySelectorAll(PUBLISH_READ_NODE_SELECTOR)];
    if (!nodes.length) return jingduDone;
    const scoped = scope.select(
      doc,
      nodes.map((element) => ({ element })),
    );
    if (!scoped?.length) return jingduDone;

    const dwellMs = Math.max(0, options.readNodeDwellMs ?? 3000);
    let count = 0;
    for (const { element: node } of scoped) {
      if (signal?.aborted) return null;
      if (cleanText(elementText(node)).length < 2) continue;
      const group = node.closest('[data-ipublish-question-group-type]');
      if (group) {
        const groupType = (group.getAttribute('data-ipublish-question-group-type') ?? '').trim();
        if (groupType && !PUBLISH_READ_SKIP_GROUP_TYPES.has(groupType)) continue;
      }
      try {
        (node as HTMLElement).scrollIntoView?.({ block: 'center' });
      } catch {
        // ignore
      }
      if (!(await this._delay(dwellMs, signal))) return null;
      count += 1;
    }
    return jingduDone + count;
  }

  async submitAndWaitGraded(
    groupEl: Element,
    doc?: Document | null,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      resolver?: () => Element | null;
    } = {},
  ): Promise<SubmitStatus> {
    const signal = options.signal ?? this.signal;
    const targetDoc = resolveDocument(doc ?? this._doc, this.win);
    const resolveGroup = (): Element | null => {
      try {
        const current = options.resolver ? options.resolver() : groupEl;
        if (current && current.isConnected) return current;
        return groupEl.isConnected ? groupEl : null;
      } catch {
        return groupEl.isConnected ? groupEl : null;
      }
    };
    const initial = resolveGroup();
    if (!initial) return 'failed';
    let button = this.findSubmitButton(initial);
    if (this.buttonIsSubmitted(button)) return 'graded';
    if (!button) {
      this.log('  v3 未找到题组提交按钮');
      return 'failed';
    }
    this.last_rejection = '';
    safeClick(button, this.win) || jsMouseClick(button, this.win);
    const timeout = Math.max(100, options.timeoutMs ?? this._submitTimeout);
    const start = this._now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      if (signal?.aborted) return 'failed';
      const current = resolveGroup();
      if (!current) return 'failed';
      button = this.findSubmitButton(current);
      if (this.buttonIsSubmitted(button) || current.querySelector('[class*="answerPreview"]')) {
        return 'graded';
      }
      if (targetDoc) {
        const rejection = this.findRejectionMessage(targetDoc);
        if (rejection) {
          this.last_rejection = rejection;
          this.log(`  v3 题组被平台拒绝：${rejection}`);
          return 'rejected';
        }
      }
      if (attempts > 10000 || this._now() - start >= timeout) {
        this.log('  v3 提交等待评分超时');
        return 'failed';
      }
      try {
        await this._sleep(500);
      } catch {
        return 'failed';
      }
    }
  }
}

/** 便捷入口：单题执行（不负责提交）。 */
export async function executePublishQuestion(
  groupRef: PublishGroupRef,
  question: PublishQuestion,
  answer: string,
  options: ExecuteGroupOptions & PublishExecutorOptions = {},
): Promise<boolean> {
  const executor = new PublishAnswerExecutor(options);
  return executor.executeGroup(groupRef, [question], [answer], options);
}

/** 兼容导出：给编排器判断「组内是否全部填完」。 */
export function publishAnswersComplete(
  questions: readonly PublishQuestion[],
  answers: ReadonlyArray<readonly string[]>,
): boolean {
  if (questions.length !== answers.length) return false;
  return questions.every((question, index) => {
    const count = Math.max(1, questionAnswerCount(question) || 1);
    return answers[index].length >= count && answers[index].every((value) => String(value ?? '').trim());
  });
}

export type { PublishGroupKind };
