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
    if (name === 'TEXT' || name === 'DISCUSSION_BOARD') {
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
    if (questionTypeName(question) === 'TEXT' || questionTypeName(question) === 'DISCUSSION_BOARD') {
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

/** 覆盖 `Element.prototype` 的 PointerCapture API（React Flow 必需）。 */
export function installPointerCaptureStub(
  win?: Window | null,
): () => void {
  const page = win ?? (typeof window !== 'undefined' ? window : null);
  const ElementCtor =
    (page as unknown as { Element?: typeof Element } | null)?.Element ??
    (typeof Element !== 'undefined' ? Element : null);
  const Proto = ElementCtor?.prototype;
  if (!Proto) return () => undefined;
  const record = Proto as unknown as Record<string, unknown>;
  const originals = {
    set: record.setPointerCapture,
    release: record.releasePointerCapture,
    has: record.hasPointerCapture,
  };
  try {
    Object.defineProperty(Proto, 'setPointerCapture', {
      configurable: true,
      value: () => undefined,
    });
    Object.defineProperty(Proto, 'releasePointerCapture', {
      configurable: true,
      value: () => undefined,
    });
    Object.defineProperty(Proto, 'hasPointerCapture', {
      configurable: true,
      value: () => true,
    });
  } catch {
    // ignore
  }
  return () => {
    try {
      if (originals.set === undefined) delete record.setPointerCapture;
      else Object.defineProperty(Proto, 'setPointerCapture', { configurable: true, value: originals.set });
      if (originals.release === undefined) delete record.releasePointerCapture;
      else
        Object.defineProperty(Proto, 'releasePointerCapture', {
          configurable: true,
          value: originals.release,
        });
      if (originals.has === undefined) delete record.hasPointerCapture;
      else Object.defineProperty(Proto, 'hasPointerCapture', { configurable: true, value: originals.has });
    } catch {
      // ignore
    }
  };
}

function dispatchMouseAt(
  target: EventTarget,
  win: Window | null | undefined,
  type: string,
  point: { x: number; y: number },
  buttons: number,
): void {
  const Ctor =
    win && typeof (win as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent === 'function'
      ? (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent
      : typeof MouseEvent === 'function'
        ? MouseEvent
        : null;
  if (!Ctor) return;
  try {
    target.dispatchEvent(
      new Ctor(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win as unknown as Window,
        clientX: point.x,
        clientY: point.y,
        button: 0,
        buttons,
      }),
    );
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

  private _dropdownTriggers(groupEl: Element): Element[] {
    const blanks = [...groupEl.querySelectorAll('span[data-dig-empty-id]')];
    const out: Element[] = [];
    const seen = new Set<Element>();
    for (const blank of blanks) {
      const local = first(blank, DROPDOWN_TRIGGER_SELECTORS, this.win);
      const trigger = local ?? blank;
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
        return this._answerText(question, answer, options.signal, options.exactOfficialMode === true);
      case 'discussion':
        return this._answerDiscussion(groupRef, question, answer, options.signal);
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
    exactOfficialMode = false,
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
    let values: string[];
    if (exactOfficialMode && count === 1) {
      // 官方答案已按小题精确对齐，直接写入原文，避免答案正文中出现 `1.` / `1:` 时被题号正则拦腰截断
      values = [String(answer ?? '').trim()];
    } else {
      const numbered = extractAnswerByNumber(answer, question.number);
      if (count === 1) {
        values = [numbered || cleanDirectTextAnswer(answer)];
      } else {
        const source = numbered || answer;
        values = parseBankedAnswer(source, count).map((value) => cleanDirectTextAnswer(value));
        if (values.some((value) => !value.trim())) {
          values = parseBankedAnswer(answer, count).map((value) => cleanDirectTextAnswer(value));
        }
      }
    }
    if (values.length !== count || values.some((value) => !value.trim())) return false;
    for (let index = 0; index < fields.length; index += 1) {
      if (signal?.aborted) return false;
      if (!fillTextInputVerified(fields[index], values[index], this.win)) return false;
    }
    return true;
  }

  /**
   * v3 讨论板评论题（`discussion_group`）：
   * 1. 先滚入视口唤醒 `answer_discussion-container` 的懒加载组件；
   * 2. 同时兼容直挂 DOM 与内嵌同源 iframe 中的评论输入框和「发布」按钮；
   * 3. 填完内容后等待 React 解除按钮禁用并点击「发布」，以评论数增加或输入框清空作为确认。
   */
  private async _answerDiscussion(
    groupRef: PublishGroupRef,
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const scopeRoot =
      (question.element as Element | null | undefined) ?? groupRef.element;
    if (!scopeRoot) return false;

    const numbered = extractAnswerByNumber(answer, question.number);
    const text = cleanDirectTextAnswer(numbered || answer).slice(0, 1200).trim();
    if (!text) return false;

    try {
      (scopeRoot as HTMLElement).scrollIntoView?.({ block: 'center' });
    } catch {
      // ignore
    }

    const inputSelector =
      'textarea.uai-bbs-ant-input, textarea[placeholder*="评论"], textarea[placeholder*="讨论"], ' +
      'textarea[placeholder*="说点什么"], [class*="discussion"] textarea, textarea, ' +
      'input[type="text"][placeholder*="评论"], ' +
      '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], ' +
      '[role="textbox"][contenteditable]';
    const buttonSelector =
      'button.submit-btn, button.uai-bbs-ant-btn, .submit-btn, .uai-bbs-ant-btn, ' +
      'button.ant-btn, button, [role="button"], a.btn, [class*="publish"], [class*="submit"], [class*="send"]';
    const publishLabels = ['发布', '发表', '提交', '回复', '发送', 'submit', 'post'];
    const normalizeLabel = (el: Element): string =>
      textOf(el).replace(/\s+/g, '').toLowerCase();

    const collectRoots = (root: ParentNode): ParentNode[] => {
      const roots: ParentNode[] = [root];
      const visited = new Set<ParentNode>([root]);
      for (let idx = 0; idx < roots.length; idx += 1) {
        const cur = roots[idx];
        const children = [...cur.querySelectorAll('*')];
        for (const el of children) {
          const shadow = (el as HTMLElement).shadowRoot;
          if (shadow && !visited.has(shadow)) {
            visited.add(shadow);
            roots.push(shadow);
          }
        }
      }
      return roots;
    };

    const findInRoot = (
      root: ParentNode,
      win: Window | null,
    ): { input: Element; button: Element; container: ParentNode; win: Window | null } | null => {
      const subRoots = collectRoots(root);
      let input: Element | null = null;
      let matchedRoot: ParentNode = root;
      for (const sub of subRoots) {
        const inputs = queryAll(sub, inputSelector, win).filter((el) => {
          if (el.getAttribute('aria-readonly') === 'true') return false;
          if (el.getAttribute('contenteditable') === 'false') return false;
          if ((el as HTMLTextAreaElement).readOnly || (el as HTMLTextAreaElement).disabled) {
            return false;
          }
          // 排除只读题目题干编辑器
          if (el.closest('[class*="q-question-stem"]')) return false;
          return true;
        });
        if (inputs.length) {
          input = inputs[0];
          matchedRoot = sub;
          break;
        }
      }
      if (!input) return null;

      const findPublishButton = (searchRoot: ParentNode): Element | null => {
        const buttons = queryAll(searchRoot, buttonSelector, win);
        const exactBtn = buttons.find((btn) => publishLabels.includes(normalizeLabel(btn)));
        if (exactBtn) return exactBtn;
        const fuzzyBtn = buttons.find((btn) =>
          publishLabels.some((label) => normalizeLabel(btn).includes(label)),
        );
        if (fuzzyBtn) return fuzzyBtn;
        // 兼容普通 <div>/<span> 渲染的「发布」按钮
        const leafCandidates = queryAll(searchRoot, 'div, span, a', win).filter(
          (el) => el.children.length <= 2 && publishLabels.includes(normalizeLabel(el)),
        );
        return leafCandidates.at(-1) ?? null;
      };

      const button =
        findPublishButton(matchedRoot) ??
        (matchedRoot !== root ? findPublishButton(root) : null);
      if (!button) return null;
      return { input, button, container: matchedRoot, win };
    };

    const locate = (): {
      input: Element;
      button: Element;
      container: ParentNode;
      win: Window | null;
    } | null => {
      const direct =
        findInRoot(scopeRoot, this.win) ??
        (scopeRoot !== groupRef.element ? findInRoot(groupRef.element, this.win) : null);
      if (direct) return direct;
      for (const frame of groupRef.element.querySelectorAll('iframe')) {
        try {
          const frameDoc = (frame as HTMLIFrameElement).contentDocument;
          if (!frameDoc?.body) continue;
          const hit = findInRoot(frameDoc, frameDoc.defaultView ?? this.win);
          if (hit) return hit;
        } catch {
          // 跨域 iframe 无法直访
        }
      }
      return null;
    };

    let found = locate();
    if (!found) {
      const waitBudget = Math.min(8000, this._submitTimeout);
      const ready = await this._waitUntil(
        () => {
          try {
            (scopeRoot as HTMLElement).scrollIntoView?.({ block: 'center' });
          } catch {
            // ignore
          }
          found = locate();
          return found !== null;
        },
        waitBudget,
        250,
        signal,
      );
      if (!ready || !found) {
        const frameCount = groupRef.element.querySelectorAll('iframe').length;
        const taCount = groupRef.element.querySelectorAll('textarea, [contenteditable]').length;
        this.log(
          `  讨论板评论框或发布按钮未渲染（iframes=${frameCount}, editors=${taCount}），保留未完成`,
        );
        return false;
      }
    }

    const { input, button, container, win: targetWin } = found;
    const countRe = /全部评论\s*[（(]\s*(\d+)\s*条?\s*[）)]/g;
    const readCommentCount = (): number | null => {
      const textSource =
        container instanceof Document
          ? String(container.body?.innerText ?? container.body?.textContent ?? '')
          : String((container as HTMLElement).innerText ?? container.textContent ?? '');
      countRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      let last: number | null = null;
      while ((match = countRe.exec(textSource)) !== null) {
        last = Number(match[1]);
      }
      return last;
    };
    const readInputValue = (): string => {
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        return String((input as HTMLTextAreaElement).value ?? '');
      }
      return String(input.textContent ?? '');
    };
    const fillInput = (): boolean => {
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        return fillTextInputVerified(
          input as HTMLInputElement | HTMLTextAreaElement,
          text,
          targetWin,
        );
      }
      try {
        (input as HTMLElement).focus?.();
        input.textContent = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return String(input.textContent ?? '').trim().length > 0;
      } catch {
        return false;
      }
    };
    const buttonEnabled = (btn: Element): boolean => {
      if ((btn as HTMLButtonElement).disabled) return false;
      if (btn.getAttribute('aria-disabled') === 'true') return false;
      if (/\b(?:disabled|ant-btn-disabled|is-disabled)\b/i.test(String(btn.className ?? ''))) {
        return false;
      }
      return true;
    };

    const countBefore = readCommentCount();
    if (!fillInput()) {
      this.log('  讨论板评论内容写入失败');
      return false;
    }

    // 受控组件在输入后异步解除 disabled
    await this._waitUntil(() => buttonEnabled(button), 2000, 100, signal);
    if (!safeClick(button, targetWin) && !jsMouseClick(button, targetWin)) {
      this.log('  讨论板发布按钮点击失败');
      return false;
    }

    const confirmBudget = Math.min(6000, this._submitTimeout);
    const confirmed = await this._waitUntil(
      () => {
        const countAfter = readCommentCount();
        if (countBefore !== null && countAfter !== null && countAfter > countBefore) {
          return true;
        }
        if (!readInputValue().trim()) return true;
        const ownerDoc = input.ownerDocument;
        const toast = ownerDoc?.querySelector('.ant-message-success, .ant-message-notice-content');
        if (toast && /发布成功|发表成功|评论成功/.test(textOf(toast))) return true;
        return false;
      },
      confirmBudget,
      150,
      signal,
    );
    if (!confirmed) {
      this.log('  讨论板点击发布后未检测到评论数增加或输入框清空，保留未完成');
      return false;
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

  private async _answerDropdown(
    question: PublishQuestion,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const triggers = this._dropdownTriggers(question.element as Element);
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
      const beforeImgs = [...trigger.querySelectorAll('img')]
        .map((img) => String(img.getAttribute('src') || (img as HTMLImageElement).src || '').trim())
        .filter(Boolean);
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
            return Boolean(text && normalizedChoice && (text.includes(normalizedChoice) || normalizedChoice.includes(text)));
          });
        if (target) {
          const optionImgs = [...target.querySelectorAll('img')]
            .map((img) => String(img.getAttribute('src') || (img as HTMLImageElement).src || '').trim())
            .filter(Boolean);
          const isMediaOption = optionImgs.length > 0 || (!textOf(target) && Boolean(target.querySelector('img, svg, canvas')));
          safeClick(target, this.win);
          const selected = await this._waitUntil(
            () => {
              const curText = this._answeredTriggerText(trigger);
              if (
                normalizedChoice &&
                (normalizeDropdownText(curText) === normalizedChoice ||
                  (!isDropdownPlaceholder(curText) &&
                    normalizeDropdownText(curText).includes(normalizedChoice)))
              ) {
                return true;
              }
              if (isMediaOption) {
                const afterImgs = [...trigger.querySelectorAll('img')]
                  .map((img) => String(img.getAttribute('src') || (img as HTMLImageElement).src || '').trim())
                  .filter(Boolean);
                if (
                  optionImgs.some((src) => afterImgs.includes(src)) ||
                  afterImgs.length !== beforeImgs.length ||
                  afterImgs.some((src, idx) => src !== beforeImgs[idx])
                ) {
                  return true;
                }
                if (isDropdownPlaceholder(before) && curText !== before && Boolean(trigger.querySelector('img, svg, canvas'))) {
                  return true;
                }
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
    const prompts = this._reactFlowNodes(root, 'right');
    const options = this._reactFlowNodes(root, 'left');
    if (!prompts.length || !options.length) return false;
    const pairs = parseLinkAnswer(answer, prompts.length, options.length);
    if (!pairs.length) return false;
    const doc = root.ownerDocument;
    // P2-3：优先打桩在题目真实 realm（ownerDocument.defaultView）的 Element.prototype，
    // 避免 Tampermonkey 沙箱 window 与页面 realm 不同导致 React Flow 仍抛 NotFoundError。
    const win = doc?.defaultView ?? this.win ?? null;
    const restore = installPointerCaptureStub(win);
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
        const from = centerOf(sourceHandle);
        const to = centerOf(targetHandle);
        const beforeEdges = this._edgeCount(root);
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
        const added = await this._waitUntil(
          () => this._edgeCount(root) > beforeEdges,
          1500,
          50,
          signal,
        );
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

  private _recordButton(root: Element): Element | null {
    return first(root, RECORD_BUTTON_SELECTORS, this.win) ?? first(root, ['button'], this.win);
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
  ): Promise<boolean> {
    const win = this.win ?? groupEl.ownerDocument.defaultView ?? null;
    const sampleUrls = this._sampleAudioUrls(groupEl);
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
    const prep = this._prepSeconds(groupEl, question);
    const button =
      this._recordButton(question.element as Element) ?? this._recordButton(groupEl);
    if (!button) {
      this.log('  未找到录音开始/重录按钮，无法录音');
      return false;
    }
    const mic = virtualMicOf(win);
    if (!mic) {
      this.log('  虚拟麦克风钩子未就绪（__ucRec 不存在），无法注入录音');
      return false;
    }
    const beforeCalls = mic.calls;
    const beforeUploaded = new Set(
      [...groupEl.querySelectorAll('audio[src]')]
        .map((audio) => attr(audio, 'src'))
        .filter((src) => /^https?:\/\//i.test(src) && !sampleUrls.includes(src)),
    );

    try {
      // 合成语音可能较长：maxDur = 105s（Python 同步）。
      const loaded = await loadAudioIntoVirtualMic(win, bytes, prep + 0.8, synthesized ? 105 : 0);
      if (!loaded.ok) {
        this.log(`  虚拟麦克风加载音频失败：${loaded.error ?? '未知错误'}`);
        return false;
      }
      const clip = loaded.dur ?? 0;
      safeClick(button, win) || jsMouseClick(button, win);
      const started = await this._waitUntil(
        () => mic.calls > beforeCalls,
        (prep + 15) * 1000,
        100,
        signal,
      );
      if (!started) {
        this.log('  点击录音按钮后未检测到页面调用麦克风（getUserMedia）');
        return false;
      }
      await this._sleep(Math.max(0, clip + 1) * 1000);
      safeClick(button, win) || jsMouseClick(button, win);
      const timeout = clamp(clip, 30, 120) * 1000;
      return this._waitUntil(
        () =>
          [...groupEl.querySelectorAll('audio[src]')].some((audio) => {
            const src = attr(audio, 'src');
            return (
              /^https?:\/\//i.test(src) &&
              !src.startsWith('blob:') &&
              !sampleUrls.includes(src) &&
              !beforeUploaded.has(src)
            );
          }),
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
  ): Promise<boolean> {
    const nodes = [...groupEl.querySelectorAll('[data-question-id]')].filter(
      (node) =>
        Boolean(attr(node, 'data-question-id')) &&
        !node.hasAttribute('data-option-value') &&
        !node.closest('[data-question-id]:not([data-option-value]) [data-question-id]'),
    );
    if (!nodes.length) return true;
    let targetId = String(
      question.question_id ?? attr(question.element as Element | null, 'data-question-id'),
    ).trim();
    if (!targetId) {
      if (nodes.length === 1) {
        // 单题录音组在解析阶段若尚未挂载子节点，执行阶段补齐到唯一的有效题卡节点
        targetId = attr(nodes[0], 'data-question-id');
        question.element = nodes[0];
        if (targetId) question.question_id = targetId;
      } else {
        const refNode = nodes.find((node) => node === question.element);
        if (refNode) {
          targetId = attr(refNode, 'data-question-id');
          if (targetId) question.question_id = targetId;
        }
      }
    }
    if (!targetId) {
      this.log('  口语小题缺少 data-question-id 标识');
      return false;
    }
    const desiredIndex = nodes.findIndex((node) => attr(node, 'data-question-id') === targetId);
    if (desiredIndex >= 0) {
      try {
        nodes[desiredIndex].scrollIntoView?.({ block: 'center' });
      } catch {
        // ignore
      }
    }
    // 单题录音组无需切换「上一个/下一个」；若节点已挂载且本身可见或组内已有可见录音按钮则直接通过
    if (nodes.length === 1 && desiredIndex === 0 && nodes[0].isConnected) {
      if (
        isReallyVisible(nodes[0], this.win) ||
        Boolean(this._recordButton(nodes[0]) ?? this._recordButton(groupEl))
      ) {
        return true;
      }
    }
    let lastVisible: number[] = [];
    for (let attempt = 0; attempt <= nodes.length; attempt += 1) {
      if ((signal ?? this.signal)?.aborted) return false;
      const desired = nodes.findIndex(
        (node) => attr(node, 'data-question-id') === targetId,
      );
      if (desired < 0) return false;
      const visible = nodes
        .map((node, index) => ({ node, index }))
        .filter(({ node }) => isReallyVisible(node, this.win))
        .map(({ index }) => index);
      lastVisible = visible;
      if (visible.includes(desired)) return true;
      if (visible.length !== 1) {
        this.log(
          `  口语小题可见状态异常：nodes=${nodes.length}, desired=${desired}, visible=[${visible.join(',')}], connected=${nodes[desired].isConnected}`,
        );
        return false;
      }
      const label = visible[0] < desired ? '下一个' : '上一个';
      const button = queryAll(
        groupEl,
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
        () => isReallyVisible(nodes[desired], this.win),
        3000,
        100,
        signal,
      );
    }
    this.log(
      `  口语小题切换超时：nodes=${nodes.length}, desired=${desiredIndex}, visible=[${lastVisible.join(',')}]`,
    );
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
    const sampleUrls = this._sampleAudioUrls(groupRef.element);
    const vocabularyNoRecord =
      groupRef.type === 'vocabulary_group' && !this._vocabRecordEnabled;
    if (vocabularyNoRecord) {
      this.log('  词汇题已关闭录音：只逐个切换到每个单词，不点击录音按钮');
    }
    for (let index = 0; index < questions.length; index += 1) {
      if (signal?.aborted || this.signal?.aborted) return false;
      const question = questions[index];
      if (!(await this._selectRecordQuestion(groupRef.element, question, signal))) {
        this.log('  无法切换到目标口语小题，不提交');
        return false;
      }
      if (this._isRecordNodeUploaded(question.element as Element | null, sampleUrls)) {
        this.log('  本题已有上传录音，保留现有结果');
        continue;
      }
      if (vocabularyNoRecord) {
        // 不武装虚拟麦、不点录音：仅逐词切换，避免漏掉后面的单词
        await this._sleep(300);
        continue;
      }
      const ok = await this._answerRecord(question, groupRef.element, signal, prepared[index]?.[1]);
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
    try {
      (button as HTMLElement).scrollIntoView?.({ block: 'center' });
    } catch {
      // ignore
    }
    safeClick(button, this.win) || jsMouseClick(button, this.win);
    const timeout = Math.max(100, options.timeoutMs ?? this._submitTimeout);
    const start = this._now();
    let attempts = 0;
    let reclicked = false;
    for (;;) {
      attempts += 1;
      if (signal?.aborted) return 'failed';
      const current = resolveGroup();
      if (!current) return 'failed';
      button = this.findSubmitButton(current);
      if (
        this.buttonIsSubmitted(button) ||
        Boolean(
          current.querySelector(
            '[class*="answerPreview"], [class*="q-answer-and-analysis"], [class*="answerAnalysis"], [class*="scoreWrap"]',
          ),
        )
      ) {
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
      if (
        !reclicked &&
        button &&
        !(button as HTMLButtonElement).disabled &&
        this._now() - start >= 3000
      ) {
        reclicked = true;
        safeClick(button, this.win) || jsMouseClick(button, this.win);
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
