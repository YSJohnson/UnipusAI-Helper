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
import { readMonitor } from '../browser/navigator';
import { getGmAdapter } from '../core/gm';
import { normalizeTrueFalse } from '../core/accuracyControl';
import { clamp, sleep } from '../core/py';
import {
  SUBMITTED_KEYWORDS,
  isDropdownPlaceholder,
  normalizeDropdownText,
  topLevelQuestionNodes,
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
import { recordingLimit } from './speaking/intent';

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
  readonly enabled?: boolean;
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

/** evaluation_group 的星级/单选项是否已选（AntD Rate 选中星级会落在 `li` 上）。 */
function isEvaluationOptionSelected(optionEl: Element): boolean {
  if (attr(optionEl, 'aria-checked') === 'true') return true;
  if (isSelectedElement(optionEl)) return true;
  const row = optionEl.closest('li');
  if (!row) return false;
  const cls = row.getAttribute('class') ?? '';
  return /ant-rate-star-full|rc-rate-star-full|star-full/i.test(cls) && !/star-zero/i.test(cls);
}

/** 去掉 evaluation 答案里误带的题号前缀（例如 `1. 5` / `1.5` → `5`）。 */
function stripEvaluationQuestionPrefix(
  answer: unknown,
  validLetters: readonly string[],
  question: PublishQuestion,
): string {
  const text = String(answer ?? '').trim();
  const prefixed = /^\d+\s*[.)）、:：]\s*(.+)$/.exec(text);
  if (!prefixed) return text;
  const rest = prefixed[1].trim();
  if (!rest) return text;
  if (/^\d+$/.test(rest)) return rest;
  if (validLetters.some((letter) => letter.toUpperCase() === rest.toUpperCase())) return rest;
  const lowered = rest.toLowerCase().replace(/\s+/g, ' ');
  const matchesOption = (question.options ?? []).some((option) => {
    const body = String(option.text ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    return Boolean(body) && (body === lowered || body.includes(lowered) || lowered.includes(body));
  });
  return matchesOption ? rest : text;
}

/** evaluation 答案写成选项正文 / 端点标签时反查字母（不限最短长度）。 */
function evaluationTextLetters(
  answer: unknown,
  question: PublishQuestion,
): string[] {
  const text = String(answer ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  if (!text) return [];
  const hits: string[] = [];
  for (const option of question.options ?? []) {
    const body = String(option.text ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    if (!body) continue;
    if (body === text || body.includes(text) || text.includes(body)) {
      hits.push(String(option.letter).toUpperCase());
    }
  }
  return [...new Set(hits)];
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
    const typeName = questionTypeName(question);
    if (typeName === 'TEXT') {
      out.push([question, cleanDirectTextAnswer(local.join(' '))]);
      continue;
    }
    // 单选/多选/判断/评价题只有一个作答值，绝不能加 `1.` 前缀（`5` → `1.5` 会被误解析）
    const singleValue =
      count === 1 &&
      (typeName === 'SINGLE_CHOICE' ||
        typeName === 'MULTIPLE_CHOICE' ||
        typeName === 'TRUE_FALSE' ||
        question.is_evaluation === true);
    if (singleValue) {
      out.push([question, String(local[0] ?? '').trim()]);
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

function linkHandlePoint(handle: Element, win: Window | null): { x: number; y: number } {
  const point = centerOf(handle);
  if (!win) return point;
  const hit = handle.ownerDocument.elementFromPoint?.(point.x, point.y);
  if (
    point.x >= 0 && point.x < win.innerWidth &&
    point.y >= 0 && point.y < win.innerHeight &&
    (hit === undefined || handle.contains(hit))
  ) {
    return point;
  }
  try {
    handle.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
  } catch {
    // 某些环境不支持滚动选项，仍按当前坐标尝试。
  }
  return centerOf(handle);
}

function readLinkEdges(root: Element): Array<[string, string] | null> {
  return [...root.querySelectorAll('.react-flow__edge')].map((edge) => {
    const source = attr(edge, 'data-source');
    const target = attr(edge, 'data-target');
    if (source && target) return [source, target];
    const label = /^Edge from (.+) to (.+)$/.exec(attr(edge, 'aria-label'));
    return label ? [label[1], label[2]] : null;
  });
}

function sleepDeps(deps: PublishExecutorOptions): (ms: number) => Promise<void> {
  return deps.sleepFn ?? ((ms: number) => (ms > 0 ? sleep(ms, deps.signal) : Promise.resolve()));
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
        return this._answerFill(question, answer, options.signal, groupRef);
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
    const evaluation = question.is_evaluation === true;
    const rawAnswer = evaluation
      ? stripEvaluationQuestionPrefix(answer, valid, question)
      : String(answer ?? '');
    let letters = parseChoiceLetters(rawAnswer, valid);
    if (!letters.length) {
      // C-15：答案写成了选项正文时反查字母
      letters = lettersFromOptionText(rawAnswer, question);
    }
    if (!letters.length) {
      const exact = String(rawAnswer ?? '').trim().toUpperCase();
      if (/^\d+$/.test(exact)) {
        const index = Number(exact) - 1;
        if (index >= 0 && index < valid.length) letters = [valid[index]];
      } else {
        const hit = valid.find((letter) => exact === letter);
        if (hit) letters = [hit];
      }
    }
    // evaluation_group：星级/端点标签（`Very good` / `5 (Very good)`）也要能反查
    if (!letters.length && evaluation) {
      letters = evaluationTextLetters(rawAnswer, question);
    }
    if (!letters.length) return false;
    const multiple = questionTypeName(question) === 'MULTIPLE_CHOICE';
    // C-15：单选题绝不静默地只点第一个字母（`AB` → false）
    if (!multiple && letters.length !== 1) return false;

    if (question.is_evaluation || options.some((option) => attr(option.element, 'role') === 'radio')) {
      const targetIndex = options.findIndex((option) => option.letter === letters[0]);
      const target = targetIndex >= 0 ? options[targetIndex] : undefined;
      const targetElement = target?.element;
      if (!targetElement) return false;
      // AntD Rate 默认 `allowClear`: 重复点已选星级会取消选择，此时直接算成功
      const selected = options.map(
        (option) => Boolean(option.element) && isEvaluationOptionSelected(option.element as Element),
      );
      if (
        selected[targetIndex] &&
        (targetIndex === options.length - 1 || !selected[targetIndex + 1])
      ) {
        return true;
      }
      try {
        safeClick(targetElement, this.win);
      } catch {
        // 忽略点击异常，下面统一走确认/回退流程
      }
      if (
        await this._waitUntil(() => isEvaluationOptionSelected(targetElement), 300, 50, signal)
      ) {
        return true;
      }
      const inner = targetElement.querySelector(
        '.ant-rate-star-second, .rc-rate-star-second',
      );
      // 点击后 DOM 可能慢一拍才反映选中：回退点击前再确认一次，避免把已选星级取消
      if (isEvaluationOptionSelected(targetElement)) return true;
      jsMouseClick(inner ?? targetElement, this.win);
      return this._waitUntil(
        () => isEvaluationOptionSelected(targetElement),
        1200,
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

  private _blankTextWithoutIndex(blank: Element): string {
    const clone = blank.cloneNode(true) as Element;
    for (const noise of clone.querySelectorAll(
      '[class*="digEmptyIndexIcon"], svg, input, textarea',
    )) {
      noise.remove();
    }
    const text = cleanText(clone.textContent ?? '');
    if (!text || /^\(\s*\d+\s*\)$/.test(text) || /^_+$/.test(text)) return '';
    return text;
  }

  private _findWordBankChip(
    root: Element,
    value: string,
    usedChips: Set<Element>,
  ): Element | null {
    const chips = [...root.querySelectorAll('[data-option-value]')];
    if (!chips.length) return null;
    const target = cleanText(value);
    const targetLower = target.toLowerCase();
    const pick = (candidates: Element[]): Element | null =>
      candidates.find((chip) => !usedChips.has(chip)) ?? candidates[0] ?? null;

    // 1. 精确匹配 data-option-value 或正文（大小写不敏感）
    const exact = chips.filter((chip) => {
      const val = cleanText(attr(chip, 'data-option-value')).toLowerCase();
      const body = textOf(chip).toLowerCase();
      return val === targetLower || body === targetLower;
    });
    if (exact.length) return pick(exact);

    // 2. 单字母（A/B/C...）按选项下标或前缀字母匹配
    if (/^[A-Za-z]$/.test(target)) {
      const upper = target.toUpperCase();
      const byLetterPrefix = chips.filter((chip) =>
        new RegExp(`^${upper}\\s*[.、:：)）\\]]`, 'i').test(textOf(chip)),
      );
      if (byLetterPrefix.length) return pick(byLetterPrefix);
      const idx = upper.charCodeAt(0) - 65;
      if (idx >= 0 && idx < chips.length) return chips[idx];
    }

    // 3. 词干/正文包含兜底
    const partial = chips.filter((chip) => {
      const val = cleanText(attr(chip, 'data-option-value')).toLowerCase();
      const body = textOf(chip).toLowerCase();
      return (
        (val.length >= 2 && (val.includes(targetLower) || targetLower.includes(val))) ||
        (body.length >= 2 && (body.includes(targetLower) || targetLower.includes(body)))
      );
    });
    return partial.length ? pick(partial) : null;
  }

  private async _answerFillByWordBank(
    groupEl: Element,
    blanks: readonly Element[],
    values: readonly string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    const chips = [...groupEl.querySelectorAll('[data-option-value]')];
    if (!chips.length) return false;
    const usedChips = new Set<Element>();
    for (let index = 0; index < blanks.length; index += 1) {
      if (signal?.aborted) return false;
      const blank = blanks[index];
      const value = values[index];
      const existing = this._blankTextWithoutIndex(blank);
      if (existing && existing.toLowerCase() === value.toLowerCase()) continue;
      const chip = this._findWordBankChip(groupEl, value, usedChips);
      if (!chip) {
        this.log(`  v3 选词填空第 ${index + 1} 空未找到匹配词库项：${value}`);
        return false;
      }
      const beforeText = existing;
      safeClick(blank, this.win) || jsMouseClick(blank, this.win);
      safeClick(chip, this.win) || jsMouseClick(chip, this.win);
      const targetLower = value.toLowerCase();
      const chipValLower = cleanText(attr(chip, 'data-option-value')).toLowerCase();
      const confirmed = await this._waitUntil(
        () => {
          const cur = this._blankTextWithoutIndex(blank).toLowerCase();
          if (cur && (cur === targetLower || (chipValLower && cur === chipValLower) || cur !== beforeText.toLowerCase())) {
            return true;
          }
          return isSelectedElement(chip);
        },
        800,
        50,
        signal,
      );
      if (!confirmed) {
        this.log(`  v3 选词填空第 ${index + 1} 空点击词库项后未能确认填入`);
        return false;
      }
      usedChips.add(chip);
    }
    return true;
  }

  private async _answerFill(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
    groupRef?: PublishGroupRef,
  ): Promise<boolean> {
    const blanks = question.banked_blanks ?? [];
    const count = Math.max(blanks.length, questionAnswerCount(question));
    if (!count) return false;
    const values = parseBankedAnswer(answer, count).map((value) => cleanText(value));
    if (values.length !== count || values.some((value) => !value)) {
      this.log(`  v3 填空题答案切分数量不匹配（${values.filter(Boolean).length}/${count}）`);
      return false;
    }

    const inputElements = (question.inputs ?? []).filter(
      (item): item is Element =>
        Boolean(item) && typeof item === 'object' && (item as Node).nodeType === 1,
    );
    const fields = inputElements.map((item) => nativeInput(item));
    if (fields.length === count && fields.every((field) => Boolean(field))) {
      for (let index = 0; index < fields.length; index += 1) {
        if (signal?.aborted) return false;
        if (!fillTextInputVerified(fields[index], values[index], this.win)) {
          this.log(`  v3 填空题第 ${index + 1} 空写入校验失败`);
          return false;
        }
      }
      return true;
    }

    // 兜底：无原生输入框的选词填空（点击空位 + 点击词库芯片）
    if (groupRef && inputElements.length === count) {
      const chipFilled = await this._answerFillByWordBank(
        groupRef.element,
        inputElements,
        values,
        signal,
      );
      if (chipFilled) return true;
    }

    const validFields = fields.filter(Boolean).length;
    this.log(`  v3 填空题未能定位有效输入框（${validFields}/${count}）`);
    return false;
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
    const rawDeclared = declared
      .map((element) => nativeInput(element))
      .filter((field): field is HTMLInputElement | HTMLTextAreaElement => Boolean(field));
    const filteredDeclared = rawDeclared.filter(
      (field) => attr(field, 'placeholder') !== '请输入',
    );
    const declaredFields = filteredDeclared.length ? filteredDeclared : rawDeclared;

    const rawFallback = declaredFields.length
      ? []
      : inputFields(question.element as Element, this.win);
    const filteredFallback = rawFallback.filter(
      (field) => attr(field, 'placeholder') !== '请输入',
    );
    const nativeFields = declaredFields.length
      ? declaredFields
      : filteredFallback.length
        ? filteredFallback
        : rawFallback;
    const editableFields = nativeFields.length
      ? []
      : declared.filter(
          (el) =>
            el.getAttribute('contenteditable') === 'true' &&
            el.getAttribute('aria-readonly') !== 'true',
        );
    const fields: Array<Element> = nativeFields.length ? nativeFields : editableFields;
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
      const targetField = fields[index];
      if (targetField.tagName === 'INPUT' || targetField.tagName === 'TEXTAREA') {
        if (
          !fillTextInputVerified(
            targetField as HTMLInputElement | HTMLTextAreaElement,
            values[index],
            this.win,
          )
        ) {
          return false;
        }
      } else {
        const written = setReactInputValue(
          targetField as unknown as HTMLInputElement,
          values[index],
          this.win,
        );
        if (cleanText(written) !== cleanText(values[index])) return false;
      }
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
    // 与 `_parseLinkMatch`（queryAllRaw）和 Python `LINK_ONCE_JS` 对齐：
    // 不做 `isReallyVisible` 过滤，避免长画布/未测量节点被剔除导致 prompts/options 缺失或下标错位。
    return [...root.querySelectorAll('.react-flow__node')].filter((node) => {
      const handle = node.querySelector('.react-flow__handle');
      return attr(handle, 'data-handlepos') === side;
    });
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
    if (!prompts.length || !options.length) {
      this.log(`  v3 连线题节点缺失（prompts=${prompts.length}, options=${options.length}）`);
      return false;
    }
    const pairs = parseLinkAnswer(answer, prompts.length, options.length);
    if (!pairs.length) {
      this.log(`  v3 连线题答案解析为空（prompts=${prompts.length}, options=${options.length}）`);
      return false;
    }
    const doc = root.ownerDocument;
    // P2-3：优先打桩在页面真实 realm（`unsafeWindow` / `ownerDocument.defaultView`），
    // 避免 Tampermonkey 沙箱 window 与页面 realm 不同导致 React Flow 仍抛 NotFoundError。
    const win = resolveRealWindow(this.win, doc);
    const restore = installPointerCaptureStub(win, doc);
    const confirmedPairs: Array<(edges: ReturnType<typeof readLinkEdges>) => boolean> = [];
    try {
      for (const [promptIndex, letter] of pairs) {
        if ((signal ?? this.signal)?.aborted) return false;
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
        const sourceId = attr(source, 'data-id') || attr(sourceHandle, 'data-nodeid');
        const targetId = attr(target, 'data-id') || attr(targetHandle, 'data-nodeid');
        const matchesPair = (edges: ReturnType<typeof readLinkEdges>): boolean =>
          edges.some((edge) => edge?.[0] === sourceId && edge[1] === targetId);
        const before = readLinkEdges(root);
        if (matchesPair(before)) {
          confirmedPairs.push(matchesPair);
          continue;
        }
        // 旧播放器的边可能不暴露端点，保留这类画布的数量兜底。
        const unidentifiableCount = (edges: ReturnType<typeof readLinkEdges>): number =>
          sourceId && targetId ? edges.filter((edge) => edge === null).length : edges.length;
        const beforeUnidentifiable = unidentifiableCount(before);
        let connected = false;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const retry = attempt > 0;
          if (retry) await this._sleep(250);
          if ((signal ?? this.signal)?.aborted) return false;
          const from = linkHandlePoint(sourceHandle, win);
          const targetBeforeScroll = centerOf(targetHandle);
          if (retry) dispatchPointerAt(sourceHandle, win, 'pointerdown', from, 1);
          dispatchMouseAt(sourceHandle, win, 'mousedown', from, 1);
          for (let step = 1; step <= 12; step += 1) {
            const ratio = step / 12;
            const point = {
              x: from.x + (targetBeforeScroll.x - from.x) * ratio,
              y: from.y + (targetBeforeScroll.y - from.y) * ratio,
            };
            if (retry) dispatchPointerAt(doc, win, 'pointermove', point, 1);
            dispatchMouseAt(sourceHandle, win, 'mousemove', point, 1);
          }
          const to = linkHandlePoint(targetHandle, win);
          if (retry) dispatchPointerAt(targetHandle, win, 'pointermove', to, 1);
          dispatchMouseAt(targetHandle, win, 'mousemove', to, 1);
          if (retry) dispatchPointerAt(targetHandle, win, 'pointerup', to, 0);
          dispatchMouseAt(targetHandle, win, 'mouseup', to, 0);

          connected = await this._waitUntil(() => {
            const edges = readLinkEdges(root);
            return matchesPair(edges) || unidentifiableCount(edges) > beforeUnidentifiable;
          }, 1500, 50, signal);
          if (connected) break;
        }
        if (!connected) {
          this.log('  v3 连线未确认目标配对');
          return false;
        }
        if (matchesPair(readLinkEdges(root))) confirmedPairs.push(matchesPair);
      }
      const edges = readLinkEdges(root);
      return edges.length >= prompts.length && confirmedPairs.every((matches) => matches(edges));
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
    for (const box of groupEl.querySelectorAll('[class*="i-record-count-down_title-wrapper"]')) {
      const compact = textOf(box).replace(/\s+/g, '');
      const match = /准备时长(\d{2}):(\d{2})/.exec(compact);
      if (match) return Number(match[1]) * 60 + Number(match[2]);
    }
    return 0;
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
    const answer = question.speaking_intent === 'answer';
    if (question.speaking_intent === 'unknown' || (answer && !scriptAnswer?.trim())) {
      this.log(
        `  v3 录音题意图或口语稿缺失（intent=${String(question.speaking_intent ?? '')}，scriptLen=${String(scriptAnswer ?? '').trim().length}）`,
      );
      return false;
    }
    const audioUrls = answer ? [] : (itemUrls.length || question.speaking_intent === 'read' ? itemUrls : sampleUrls);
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
    if (!initialButton) {
      this.log('  v3 录音题未找到录音按钮');
      return false;
    }
    const mic = virtualMicOf(win);
    if (!mic) {
      this.log('  v3 录音题虚拟麦克风不可用');
      return false;
    }
    const beforeCalls = mic.calls;
    const beforeUploaded = new Set(
      [...liveGroup.querySelectorAll('audio[src]')]
        .map((audio) => attr(audio, 'src'))
        .filter((src) => /^https?:\/\//i.test(src) && !sampleUrls.includes(src)),
    );

    try {
      const limit = recordingLimit(liveNode ?? liveGroup, '') ?? recordingLimit(liveGroup, question.directions ?? '');
      const maxSeconds = answer && limit ? Math.max(1, Math.min(105, limit - 1.8)) : 105;
      const loaded = await loadAudioIntoVirtualMic(win, bytes, prep + 0.8, synthesized ? maxSeconds : 0);
      if (!loaded.ok) {
        this.log(`  v3 虚拟麦克风加载音频失败：${loaded.error ?? '未知原因'}`);
        return false;
      }
      const clip = loaded.dur ?? 0;
      const source = synthesized ? (scriptAnswer ? `AI 写稿 + TTS（${scriptAnswer.split(/\s+/).length} 词）` : '原文朗读 + TTS') : '原声';
      this.log(`  v3 录音来源：${source}，音频 ${(loaded.srcDur ?? clip - prep - 0.8).toFixed(1)} 秒${limit ? `，录音上限 ${limit} 秒` : ''}`);
      liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
      liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
      const startButton =
        (initialButton.isConnected ? initialButton : this._recordButton(liveNode)) ??
        initialButton;
      const clickRecordTrigger = (btn: Element): void => {
        // 模拟真实鼠标点中图标中心：避开无 .click() 的内层 <svg>，优先命中有冒泡点击能力的 button / img / 外层容器
        const inner = btn.querySelector('button, img, [class*="recording-wrapper"]');
        const target = inner && isReallyVisible(inner, win) ? inner : btn;
        safeClick(target, win) || jsMouseClick(target, win);
      };
      clickRecordTrigger(startButton);
      let fallbackClicked = false;
      const clickAt = this._now();
      const started = await this._waitUntil(
        () => {
          if (mic.calls > beforeCalls) return true;
          if (!fallbackClicked && this._now() - clickAt >= 1500) {
            fallbackClicked = true;
            liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
            liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
            const area =
              liveNode?.querySelector('[class*="i-oral-reply_oral-block-view-oral"]') ??
              liveGroup.querySelector('[class*="i-oral-reply_oral-block-view-oral"]');
            const labelEl = area?.querySelector('[class*="text-record"]');
            const labelText = textOf(labelEl ?? area);
            if (area && /点击开始|开始录音|点击录音/.test(labelText)) {
              const alt = labelEl && isReallyVisible(labelEl, win) ? labelEl : area;
              safeClick(alt, win) || jsMouseClick(alt, win);
            }
          }
          return false;
        },
        (prep + 15) * 1000,
        100,
        signal,
      );
      if (!started) {
        const recordView =
          liveNode?.querySelector('[class*="record-view"], [class*="oral-block-view"]') ?? liveNode;
        const uiState = textOf(recordView).slice(0, 80);
        const doc = liveGroup.ownerDocument;
        const noticeText = doc
          ? [...doc.querySelectorAll('.ant-message-notice, .ant-modal-body, [role="alert"]')]
              .filter((el) => isReallyVisible(el, win))
              .map((el) => textOf(el))
              .filter(Boolean)
              .join(' | ')
              .slice(0, 100)
          : '';
        this.log(
          `  v3 点击录音后未触发麦克风调用（等待 ${prep + 15}s 超时，calls=${mic.calls}/${beforeCalls}，btn=${startButton.tagName.toLowerCase()}.${String(startButton.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''}，状态="${uiState}"${noticeText ? `，提示="${noticeText}"` : ''}）`,
        );
        return false;
      }
      if (mic.ctx?.state === 'suspended') {
        this.log('  v3 警告：AudioContext 处于 suspended，尝试再次 resume（建议保持页面有一次用户点击交互）');
        try {
          void mic.ctx.resume();
        } catch {
          // ignore
        }
      }
      await this._sleep(Math.max(0, clip + 1) * 1000);
      liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
      liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
      const stopButton =
        this._recordButton(liveNode) ?? (initialButton.isConnected ? initialButton : null);
      if (!stopButton) {
        this.log('  v3 录音结束时未找到停止按钮');
        return false;
      }
      clickRecordTrigger(stopButton);
      const stopAt = this._now();
      let stopRetries = 0;
      const timeout = clamp(clip, 30, 120) * 1000;
      const uploaded = await this._waitUntil(
        () => {
          liveGroup = this._resolveLiveRecordGroup(liveGroup, sig, targetId);
          const hasAudio = [...liveGroup.querySelectorAll('audio[src]')].some((audio) => {
            const src = attr(audio, 'src');
            return (
              /^https?:\/\//i.test(src) &&
              !src.startsWith('blob:') &&
              !sampleUrls.includes(src) &&
              !beforeUploaded.has(src)
            );
          });
          if (hasAudio) return true;
          // 停录点击偶发未生效（仍停在录音中/点击结束）：在 3.5s / 8s 各补点一次停止触发区
          const elapsed = this._now() - stopAt;
          if ((stopRetries === 0 && elapsed >= 3500) || (stopRetries === 1 && elapsed >= 8000)) {
            stopRetries += 1;
            liveNode = this._resolveLiveRecordNode(liveGroup, question) ?? liveNode;
            const area =
              liveNode?.querySelector('[class*="i-oral-reply_oral-block-view-oral"]') ??
              liveGroup.querySelector('[class*="i-oral-reply_oral-block-view-oral"]');
            const areaText = textOf(area ?? liveNode);
            if (/点击结束|结束录音|停止录音|录音中|完成录音/.test(areaText)) {
              const retryBtn = this._recordButton(liveNode);
              if (retryBtn) {
                // 优先直接点外层 wave-wrapper / 内部 img，避免点到无监听器的兄弟文案 div「点击结束」
                if (stopRetries === 1) {
                  safeClick(retryBtn, win) || jsMouseClick(retryBtn, win);
                } else {
                  clickRecordTrigger(retryBtn);
                }
              } else if (area) {
                safeClick(area, win) || jsMouseClick(area, win);
              }
            }
          }
          return false;
        },
        Math.min(timeout, this._recordTimeout),
        250,
        signal,
      );
      if (!uploaded) {
        const audios = [...liveGroup.querySelectorAll('audio[src]')].map((a) =>
          attr(a, 'src').slice(0, 48),
        );
        const recordView =
          liveNode?.querySelector('[class*="record-view"], [class*="oral-block-view"]') ?? liveNode;
        const uiState = textOf(recordView).slice(0, 80);
        this.log(
          `  v3 录音停止后等待音频上传超时（audio数=${audios.length}，ctx=${mic.ctx?.state ?? 'none'}，状态="${uiState}"，样例=[${audios.slice(0, 2).join(', ')}]）`,
        );
      }
      return uploaded;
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
    const findNodes = (root: Element): Element[] => topLevelQuestionNodes(root);
    let nodes = findNodes(liveGroup);
    if (!nodes.length) return true;
    if (!targetId) return false;
    if (nodes.length === 1 && attr(nodes[0], 'data-question-id') === targetId) {
      try {
        (nodes[0] as HTMLElement).scrollIntoView?.({ block: 'center', inline: 'nearest' });
      } catch {
        // ignore
      }
      question.element = nodes[0];
      return true;
    }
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
      if (nodes.length === 1 && desired === 0) {
        question.element = nodes[0];
        return true;
      }
      let visible = nodes
        .map((node, index) => ({ node, index }))
        .filter(({ node }) => isReallyVisible(node, this.win))
        .map(({ index }) => index);
      if (!visible.length) {
        try {
          (liveGroup as HTMLElement).scrollIntoView?.({ block: 'center', inline: 'nearest' });
        } catch {
          // ignore
        }
        visible = nodes
          .map((node, index) => ({ node, index }))
          .filter(
            ({ node }) => isReallyVisible(node, this.win) || Boolean(this._recordButton(node)),
          )
          .map(({ index }) => index);
      }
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
    const visible =
      first(groupEl, ['[data-ipublish-event-type="question-submit"]'], this.win) ??
      queryAll(groupEl, 'button, [role="button"]', this.win).find((button) =>
        /^(?:\s*提交|\s*submit)/i.test(textOf(button)),
      ) ??
      null;
    if (visible) return visible;
    try {
      return (
        groupEl.querySelector('[data-ipublish-event-type="question-submit"]') ??
        [...groupEl.querySelectorAll('button, [role="button"]')].find((button) =>
          /^(?:\s*提交|\s*submit)/i.test(textOf(button)),
        ) ??
        null
      );
    } catch {
      return null;
    }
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
    const monitor = readMonitor(groupEl.ownerDocument.defaultView);
    monitor?.reset();
    safeClick(button, this.win) || jsMouseClick(button, this.win);
    const timeout = Math.max(100, options.timeoutMs ?? this._submitTimeout);
    const start = this._now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      if (signal?.aborted) return 'failed';
      if (monitor?.rateLimitCode) return 'failed';
      const current = resolveGroup();
      if (!current) return 'failed';
      button = this.findSubmitButton(current);
      if (!monitor?.inFlight && (this.buttonIsSubmitted(button) || current.querySelector('[class*="answerPreview"]'))) {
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
