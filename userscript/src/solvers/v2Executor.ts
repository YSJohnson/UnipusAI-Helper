/**
 * v2 老播放器作答执行器（`AnswerExecutor` 的非媒体部分）。
 *
 * 安全不变量：
 * - 所有填空必须逐空写入并校验 `value`，任一失败即整体 false；
 * - 下拉必须通过真实弹层点击或 React `onChange` 才算成功，绝不「只改 DOM 文本」；
 * - 排序必须最终校验 DOM 顺序；
 * - My Voice 附件上传必须看到 `.media-status-done` / 成功 toast 才算完成。
 */

import type { BlankItem, LogLevel, Question } from '../types/models';
import { questionAnswerCount, questionTypeName } from '../types/models';
import {
  cleanDirectTextAnswer,
  extractAnswerByNumber,
  extractSingleAnswer,
  isExpressionBankQuestion,
  matchToOption,
  normalizeListeningBlankAnswer,
  parseBankedAnswer,
  parseChoiceLetters,
  parseLinkAnswer,
  parseMatchingLetters,
  parseParagraphLetters,
  parseSortingOrder,
  lettersFromOptionText,
  limitTextAnswer,
  stripGivenPrefix,
} from '../core/answerParser';
import { cleanText, elementText, fillTextInputVerified, isReallyVisible, resolveDocument, safeClick, simulateDrag, attachPdfToFileInput, jsMouseClick, setReactInputValue, textAnswerMaxLength } from '../browser/domUtils';
import { normalizeTrueFalse } from '../core/accuracyControl';
import { clamp, sleep } from '../core/py';
import { isPhraseMode } from '../types/models';
import { PublishAnswerExecutor } from './v3Executor';
import { optionSelected } from './v2Parser';

export const RECORD_LEAD_PAD = 0.8;
export const RECORD_RETRY_PAD = 1.3;
/** P2-5：My Voice 上传附件列表的真实作用域（与 Python 一致）。 */
const UPLOAD_MEDIA_LIST_SELECTOR =
  '.question-multi-file-upload .media-list, .unipus-upload .media-list';

export type SolverLogLike =
  | ((message: string, level?: LogLevel) => void)
  | { log(message: string, level?: LogLevel): unknown };

function loggerOf(
  log?: (message: string, level?: LogLevel) => void,
  logger?: SolverLogLike | null,
): (message: string, level?: LogLevel) => void {
  if (log) return log;
  if (typeof logger === 'function') return logger;
  if (logger && typeof logger.log === 'function') return (message, level) => logger.log(message, level);
  return () => undefined;
}

export interface V2ExecutorOptions {
  doc?: Document | null;
  logger?: SolverLogLike | null;
  win?: Window | null;
  log?: (message: string, level?: LogLevel) => void;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  /** 下拉弹层 / 上传等待上限（测试可缩短）。 */
  dropdownTimeoutMs?: number;
  uploadTimeoutMs?: number;
  discussionTimeoutMs?: number;
  flashcardMaxClicks?: number;
  /** 闪卡首张开始前的等待（Python `wait(2)` 起手；单测可传 0）。 */
  flashcardStartDelayMs?: number;
  /** 闪卡每次点击后的等待（Python `wait(0.5)`；单测可传 0）。 */
  flashcardStepDelayMs?: number;
  pdfFilename?: string;
}

export interface ExecuteOptions {
  exactOfficialMode?: boolean;
  signal?: AbortSignal;
  /** 默认 true；`_fillDropdownSelect` 等可单独关闭动画等待。 */
  waitForUi?: boolean;
}

type AnyInput = HTMLInputElement | HTMLTextAreaElement;

interface DiscussionAttempt {
  route: string;
  countBefore: number | null;
  confirmed: boolean;
}

const discussionAttempts = new WeakMap<Document, Map<string, DiscussionAttempt>>();

function isElement(value: unknown): value is Element {
  return Boolean(value) && typeof value === 'object' && (value as Node).nodeType === 1;
}

function asElement(value: unknown): Element | null {
  return isElement(value) ? value : null;
}

function inputValue(element: Element): string {
  if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
    const value = (element as AnyInput).value;
    return typeof value === 'string' ? value : '';
  }
  return String(element.textContent ?? '');
}

function isContentEditableElement(element: Element): boolean {
  const attrVal = element.getAttribute('contenteditable');
  return (
    attrVal === 'true' ||
    attrVal === '' ||
    Boolean((element as HTMLElement).isContentEditable)
  );
}

function isTextInput(element: Element): element is AnyInput {
  return (
    element.tagName === 'INPUT' ||
    element.tagName === 'TEXTAREA' ||
    isContentEditableElement(element)
  );
}

function classOf(element: Element | null | undefined): string {
  return element?.getAttribute('class') ?? '';
}

function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element) || element.textContent || '') : '';
}

function queryAll(root: ParentNode, selector: string, win?: Window | null): Element[] {
  try {
    return [...root.querySelectorAll(selector)].filter((element) => isReallyVisible(element, win));
  } catch {
    return [];
  }
}

function attr(element: Element | null | undefined, name: string): string {
  return String(element?.getAttribute(name) ?? '').trim();
}

function normalizeComparable(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 读取元素上的 React fiber（`__reactFiber$`）。 */
function reactFiberOf(element: Element): Record<string, unknown> | null {
  const record = element as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
      const fiber = record[key];
      if (fiber && typeof fiber === 'object') return fiber as Record<string, unknown>;
    }
  }
  return null;
}

interface FiberWalkOptions {
  maxDepth?: number;
  includeSelf?: boolean;
  includeChildren?: boolean;
}

function* walkFibers(element: Element, options: FiberWalkOptions = {}): Generator<Record<string, unknown>> {
  const maxDepth = options.maxDepth ?? 12;
  let fiber = reactFiberOf(element);
  let depth = 0;
  while (fiber && depth <= maxDepth) {
    yield fiber;
    fiber = (fiber.return as Record<string, unknown> | undefined) ?? null;
    depth += 1;
  }
  if (options.includeChildren) {
    for (const child of element.querySelectorAll('*')) {
      let childFiber = reactFiberOf(child);
      let childDepth = 0;
      while (childFiber && childDepth <= maxDepth) {
        yield childFiber;
        childFiber = (childFiber.return as Record<string, unknown> | undefined) ?? null;
        childDepth += 1;
      }
    }
  }
}

function functionProp(
  element: Element,
  propName: string,
  options: FiberWalkOptions = {},
): ((...args: unknown[]) => unknown) | null {
  for (const fiber of walkFibers(element, options)) {
    const props = fiber.memoizedProps as Record<string, unknown> | undefined;
    const candidate = props?.[propName];
    if (typeof candidate === 'function') {
      return candidate as (...args: unknown[]) => unknown;
    }
  }
  return null;
}

/** 在 React fiber 上调用 `onChange`，由调用方确认选中状态。 */
function triggerReactChange(element: Element, value: string): boolean {
  if (element.matches('.scoop-select-wrapper')) {
    for (const fiber of walkFibers(element, { includeChildren: true })) {
      const props = fiber.memoizedProps as Record<string, unknown> | undefined;
      if (typeof props?.onChange !== 'function' || !Array.isArray(props.options)) continue;
      const option = (props.options as Array<{ value: unknown; text?: string }>).find((item) => {
        const label = element.ownerDocument.createElement('div');
        label.innerHTML = String(item.text ?? '');
        return normalizeComparable(textOf(label)) === normalizeComparable(value);
      });
      if (!option) return false;
      try {
        props.onChange(option.value);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  const handler = functionProp(element, 'onChange', { includeChildren: true });
  if (!handler) return false;
  try {
    handler({
      target: { value },
      currentTarget: { value },
    });
    return true;
  } catch {
    try {
      handler(value);
      return true;
    } catch {
      return false;
    }
  }
}

const CHOICE_OPTION_SELECTOR =
  '.option.isNotReview, div.option, .option-wrap .option, .question-common-abs-choice .option, ' +
  '.answer_option, [class*="MultipleChoice--checkbox-item"], ul[class*="single-choice"] li label, ' +
  '[data-option-value]';

function optionElementsOf(question: Question, win?: Window | null): Element[] {
  const listed = (question.options ?? [])
    .map((option) => asElement(option.element))
    .filter((element): element is Element => Boolean(element));
  if (listed.length) return listed;
  const root = asElement(question.element);
  if (!root) return [];
  const raw = queryAll(root, CHOICE_OPTION_SELECTOR, win);
  return raw.filter(
    (element) => !raw.some((other) => other !== element && element.contains(other)),
  );
}

function optionLetter(option: Element, index: number): string {
  const listed = String(
    (option as unknown as { __letter?: unknown }).__letter ?? '',
  ).trim();
  if (/^[A-Za-z]$/.test(listed)) return listed.toUpperCase();
  const label = option.querySelector(
    '.caption, .option-label, .choice-label, span[class*="index"], [class*="optionIndex"], ' +
      '[class*="MultipleChoice--checkbox-opt"], span',
  );
  const raw = textOf(label).replace(/[.、)\]]/g, '').trim();
  if (/^[A-Za-z]$/.test(raw)) return raw.toUpperCase();
  const explicit = attr(option, 'data-option-value') || attr(option, 'data-letter');
  if (/^[A-Za-z]$/.test(explicit)) return explicit.toUpperCase();
  return String.fromCharCode(65 + index);
}

/** 排序项节点：优先取 `.sequence-reply-view-item-text`，按文档顺序返回。 */
function sortingItemElements(wrapper: Element): Element[] {
  const sequence = [...wrapper.querySelectorAll<Element>('.sequence-reply-view-item-text')];
  const items = sequence.length
    ? sequence
    : [...wrapper.querySelectorAll<Element>('.sortable-list-option')];
  return items.sort(compareDocumentOrder);
}

/**
 * 排序项字母：只看 DOM 现况。
 *
 * React 原地复用节点时 `__letter` / `question.options[].letter` 全是排序前的旧缓存，
 * 所以这里既不能读 `__letter`，也不能读解析结果。
 */
function liveLetterOf(element: Element, index: number): string {
  const label = element.querySelector(
    '.caption, .option-label, .choice-label, span[class*="index"], [class*="optionIndex"], span',
  );
  const raw = textOf(label).replace(/[.、)\]]/g, '').trim();
  if (/^[A-Za-z]$/.test(raw)) return raw.toUpperCase();
  const head = textOf(element).match(/^([A-Za-z])[.、)\]:：]/);
  if (head) return head[1].toUpperCase();
  const explicit = attr(element, 'data-option-value') || attr(element, 'data-letter');
  if (/^[A-Za-z]$/.test(explicit)) return explicit.toUpperCase();
  return String.fromCharCode(65 + index);
}

function optionText(option: Element, letter: string): string {
  const body = option.querySelector(
    '.component-htmlview.content, .html-view, .content, .option-content, .choice-text, p',
  );
  const text = textOf(body ?? option);
  if (!text) return '';
  // P2-7：只有「字母 + 标点」才算选项前缀，`"A big house"` 必须保留 `A`。
  const prefix = body
    ? new RegExp(`^${letter}\\s*[.、)\\]:：]\\s*`, 'i')
    : new RegExp(`^${letter}\\s*[.、)\\]:：]?\\s*`, 'i');
  return cleanText(text.replace(prefix, ''));
}

function inputList(question: Question, win?: Window | null): AnyInput[] {
  const listed = (question.inputs ?? [])
    .map((item) => asElement(item))
    .filter((element): element is AnyInput => element !== null && isTextInput(element));
  if (listed.length) return listed;
  const root = asElement(question.element);
  if (!root) return [];
  return queryAll(
    root,
    'input:not([type="hidden"]), textarea, [contenteditable="true"], [contenteditable=""]',
    win,
  ).filter((element): element is AnyInput => isTextInput(element));
}

function blankOf(question: Question, index: number): BlankItem {
  return (question.banked_blanks ?? [])[index] ?? {};
}

function answerValues(answer: string, count: number): string[] {
  const expected = Math.max(0, Math.trunc(count));
  if (!expected) return [];
  const values = parseBankedAnswer(answer, expected);
  return values.slice(0, expected).map((value) => String(value ?? ''));
}

function blankIds(question: Question): string[] {
  return (question.banked_blanks ?? []).map((blank) => String(blank?.id ?? ''));
}

function uniqueElements(elements: Iterable<Element>): Element[] {
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const element of elements) {
    if (!isElement(element) || seen.has(element)) continue;
    seen.add(element);
    out.push(element);
  }
  return out;
}

/** 文档顺序比较（排序题的 DOM 校验 / 拖动修正共用）。 */
function compareDocumentOrder(left: Element, right: Element): number {
  if (left === right) return 0;
  const position = left.compareDocumentPosition(right);
  if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

function ownText(element: Element): string {
  return cleanText(
    [...element.childNodes]
      .filter((node) => node.nodeType === 3)
      .map((node) => node.nodeValue ?? '')
      .join(' '),
  );
}

export class V2AnswerExecutor {
  readonly log: (message: string, level?: LogLevel) => void;
  readonly win: Window | null;
  readonly signal?: AbortSignal;
  private readonly _doc: Document | null;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _now: () => number;
  private readonly _dropdownTimeout: number;
  private readonly _uploadTimeout: number;
  private readonly _discussionTimeout: number;
  private readonly _flashcardMaxClicks: number;
  private readonly _flashcardStartDelayMs: number;
  private readonly _flashcardStepDelayMs: number;
  private readonly _pdfFilename?: string;
  constructor(options: V2ExecutorOptions = {}) {
    this.log = loggerOf(options.log, options.logger);
    this.win = options.win ?? null;
    this.signal = options.signal;
    this._doc = resolveDocument(options.doc, options.win);
    this._sleep = options.sleepFn ?? ((ms: number) => (ms > 0 ? sleep(ms) : Promise.resolve()));
    this._now = options.now ?? (() => Date.now());
    this._dropdownTimeout = Math.max(1, options.dropdownTimeoutMs ?? 5000);
    this._uploadTimeout = Math.max(1, options.uploadTimeoutMs ?? 20000);
    this._discussionTimeout = Math.max(1, options.discussionTimeoutMs ?? 3000);
    this._flashcardMaxClicks = Math.max(1, options.flashcardMaxClicks ?? 100);
    this._flashcardStartDelayMs = Math.max(0, options.flashcardStartDelayMs ?? 1500);
    this._flashcardStepDelayMs = Math.max(0, options.flashcardStepDelayMs ?? 450);
    this._pdfFilename = options.pdfFilename;
  }

  private _sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
    const active = signal ?? this.signal;
    if (active?.aborted) return Promise.reject(new Error('已停止'));
    return this._sleep(ms);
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
        await this._sleepMs(intervalMs, signal);
      } catch {
        return false;
      }
    }
  }

  /** 统一分发器。 */
  async execute(
    question: Question,
    answer: string,
    options: ExecuteOptions = {},
  ): Promise<boolean> {
    const signal = options.signal ?? this.signal;
    if (signal?.aborted) return false;
    const name = questionTypeName(question);
    const exact = Boolean(options.exactOfficialMode);
    switch (name) {
      case 'SINGLE_CHOICE':
      case 'LISTENING_CHOICE':
      case 'VIDEO_CHOICE':
      case 'VOCABULARY_TEST':
        return this._fillSingleChoice(question, answer, signal);
      case 'MULTIPLE_CHOICE':
        return this._fillMultipleChoice(question, answer, signal);
      case 'TRUE_FALSE':
        return this._fillTrueFalse(question, answer, signal);
      case 'FILL_IN':
        return this._fillFillIn(question, answer, signal);
      case 'BANKED_CLOZE':
        return this._fillBankedCloze(question, answer, { exactOfficialMode: exact, signal });
      case 'LISTENING_FILL_IN':
        return this._fillListeningFillIn(question, answer, signal, exact);
      case 'DROPDOWN_SELECT':
        return this._fillDropdownSelect(question, answer, { exactOfficialMode: exact, signal });
      case 'MATCHING':
        return this._fillMatching(question, answer, signal);
      case 'PARAGRAPH_MATCH':
        return this._fillParagraphMatch(question, answer, signal);
      case 'SORTING':
        return this._fillSorting(question, answer, signal);
      case 'LINK_MATCH':
        return this._fillLinkMatch(question, answer, signal);
      case 'TEXT':
        return this._fillText(question, answer, signal);
      case 'MY_VOICE_TEXT':
        return this._fillMyVoiceText(question, answer, signal);
      case 'DISCUSSION_BOARD':
        return this._fillDiscussionBoard(question, answer, signal);
      case 'SELF_CHECK':
      case 'CHECKLIST':
        return this._fillSelfCheckOrChecklist(question, signal);
      case 'VOCABULARY_FLASHCARD':
        return this._fillVocabularyFlashcard(question, signal);
      case 'EVALUATION':
        return this._fillEvaluation(question, signal);
      default:
        this.log(`  暂不支持执行题型：${name}`);
        return false;
    }
  }

  // ----------------------------------------------------------------------- //
  // 选择题
  // ----------------------------------------------------------------------- //

  _fillSingleChoice(question: Question, answer: string, signal?: AbortSignal): boolean {
    const options = optionElementsOf(question, this.win);
    if (!options.length) return false;
    const letters = options.map((option, index) => optionLetter(option, index));
    let target = parseChoiceLetters(answer, letters);
    if (!target.length) {
      target = lettersFromOptionText(answer, {
        ...question,
        options: options.map((option, index) => ({
          letter: letters[index],
          text: optionText(option, letters[index]),
        })),
      });
    }
    if (!target.length) return false;
    const letter = target[0];
    let index = letters.indexOf(letter);
    if (index < 0) index = letter.charCodeAt(0) - 65;
    if (index < 0 || index >= options.length) return false;
    const targetElement = options[index];
    if (optionSelected(targetElement)) return true;
    const clickTarget = targetElement.matches('.option.hear-row')
      ? (targetElement.querySelector('input[type="radio"], label') ?? targetElement)
      : targetElement;
    if (safeClick(clickTarget, this.win)) return true;
    return jsMouseClick(clickTarget, this.win);
  }

  _fillMultipleChoice(question: Question, answer: string, signal?: AbortSignal): boolean {
    const options = optionElementsOf(question, this.win);
    if (!options.length) return false;
    const letters = options.map((option, index) => optionLetter(option, index));
    let selected = parseChoiceLetters(answer, letters);
    if (!selected.length) {
      selected = lettersFromOptionText(answer, {
        ...question,
        options: options.map((option, index) => ({
          letter: letters[index],
          text: optionText(option, letters[index]),
        })),
      });
    }
    if (!selected.length) return false;
    const desired = new Set(selected);
    const matches = (): boolean =>
      options.every((option, index) => optionSelected(option) === desired.has(letters[index]));
    if (matches()) return true;

    const realCheckboxSelector =
      'input[type="checkbox"], .ant-checkbox-input, [role="checkbox"], .ant-checkbox-wrapper';
    const clickCheckboxOption = (option: Element, shouldSelect: boolean): boolean => {
      let ok = safeClick(option, this.win) || jsMouseClick(option, this.win);
      if (optionSelected(option) === shouldSelect) return ok;
      // 外层容器可能是仅包裹布局的 div，真正的 React/AntD 监听挂在内层 checkbox / label 上；
      // 逐个尝试并在选中态与目标一致时立即停止，防止重复点击反选。
      const subTargets = uniqueElements([
        ...queryAll(option, 'input[type="checkbox"], .ant-checkbox-input, [role="checkbox"]', this.win),
        ...queryAll(option, '.ant-checkbox-wrapper, label', this.win),
      ]).filter((node) => node !== option);
      for (const target of subTargets) {
        if (safeClick(target, this.win) || jsMouseClick(target, this.win)) {
          ok = true;
        }
        if (optionSelected(option) === shouldSelect) break;
      }
      return ok;
    };

    // P1-2：逐项点击、失败补 jsMouseClick，最后必须校验全部选项的真实选中态。
    let clicked = 0;
    let needed = 0;
    let stateChanged = false;
    let anyInteractiveCheckbox = false;
    for (let index = 0; index < options.length; index += 1) {
      if (signal?.aborted) return false;
      const option = options[index];
      const letter = letters[index];
      const shouldSelect = desired.has(letter);
      if (optionSelected(option) === shouldSelect) continue;
      needed += 1;
      if (
        option.matches(realCheckboxSelector) ||
        Boolean(option.querySelector(realCheckboxSelector))
      ) {
        anyInteractiveCheckbox = true;
      }
      const before = options.map((item) => optionSelected(item));
      const ok = clickCheckboxOption(option, shouldSelect);
      if (!ok) continue;
      clicked += 1;
      if (
        options.some((item, position) => optionSelected(item) !== before[position])
      ) {
        stateChanged = true;
      }
    }
    if (matches()) return true;
    // 仅无真实 checkbox 控件的静态 DOM 才沿用「全部点击发出即成功」契约；
    // 存在真实控件但点击后仍未达成目标选中态 → 必须失败，防止空交题触发反复重提。
    if (!stateChanged && !anyInteractiveCheckbox) return needed === 0 || clicked === needed;
    return false;
  }

  _fillTrueFalse(question: Question, answer: string, signal?: AbortSignal): boolean {
    const normalized = normalizeTrueFalse(answer);
    if (!normalized) return false;
    const root = asElement(question.element) ?? this._doc;
    if (!root) return false;

    // P2-12：先按 `question.options[].letter` 定位（Python `_fill_true_false` 同序），
    // 再看 `data-option-value`，最后才回退到可见文本正则（含 YES / NO）。
    for (const option of question.options ?? []) {
      const letter = String(option.letter ?? '').toUpperCase();
      if (letter !== normalized) continue;
      const element = asElement(option.element);
      if (!element) continue;
      return safeClick(element, this.win) || jsMouseClick(element, this.win);
    }

    const candidates = uniqueElements([
      ...optionElementsOf(question, this.win),
      ...queryAll(
        root,
        'div[class*="answer_option"], .option, .ant-radio-wrapper, input[type="radio"]',
        this.win,
      ),
    ]);
    const wantTrue = normalized === 'T';
    const valueMatches = (value: string): boolean =>
      wantTrue
        ? /^(?:TRUE|T|YES|Y|正确|对|是|√)$/.test(value)
        : /^(?:FALSE|F|NO|N|错误|错|否|×)$/.test(value);
    for (const candidate of candidates) {
      const value = attr(candidate, 'data-option-value').toUpperCase();
      if (value && valueMatches(value)) {
        if (safeClick(candidate, this.win)) return true;
        return jsMouseClick(candidate, this.win);
      }
    }
    for (const candidate of candidates) {
      const label = textOf(candidate).toUpperCase();
      const value = attr(candidate, 'data-option-value').toUpperCase();
      const combined = `${label} ${value}`;
      const isTrue =
        /\b(?:TRUE|T|YES|Y|正确|对)\b/.test(combined) || /^(?:TRUE|T|YES|Y|正确|对)$/.test(value);
      const isFalse =
        /\b(?:FALSE|F|NO|N|错误|错)\b/.test(combined) ||
        /^(?:FALSE|F|NO|N|错误|错)$/.test(value);
      if (wantTrue ? isTrue : isFalse) {
        if (safeClick(candidate, this.win)) return true;
        return jsMouseClick(candidate, this.win);
      }
    }
    return false;
  }

  // ----------------------------------------------------------------------- //
  // 填空族
  // ----------------------------------------------------------------------- //

  private _fillInputs(
    inputs: AnyInput[],
    values: readonly string[],
    signal?: AbortSignal,
  ): boolean {
    if (!inputs.length || values.length !== inputs.length) return false;
    let success = 0;
    for (let index = 0; index < inputs.length; index += 1) {
      if (signal?.aborted) return false;
      if (fillTextInputVerified(inputs[index], values[index], this.win)) success += 1;
    }
    if (success !== inputs.length) {
      this.log(`  填空写入成功 ${success}/${inputs.length}，保留未完成`);
      return false;
    }
    return true;
  }

  _fillFillIn(question: Question, answer: string, signal?: AbortSignal): boolean {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    const expected = Math.max(inputs.length, questionAnswerCount(question));
    if (expected !== inputs.length) return false;
    const values = answerValues(answer, expected);
    if (values.length !== expected || values.some((value) => !value.trim())) return false;
    const stripped = values.map((value, index) => {
      const hint = String(blankOf(question, index).hint ?? '');
      return stripGivenPrefix(hint, value);
    });
    return this._fillInputs(inputs, stripped, signal);
  }

  _fillBankedCloze(
    question: Question,
    answer: string,
    options: { exactOfficialMode?: boolean; signal?: AbortSignal } = {},
  ): boolean {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    const expected = Math.max(inputs.length, questionAnswerCount(question));
    if (expected !== inputs.length) return false;
    const values = answerValues(answer, expected);
    if (values.length !== expected || values.some((value) => !value.trim())) return false;
    const banked = (question.banked_options ?? []).map((option) => String(option));
    const expression = isExpressionBankQuestion(question);
    const phrase = isPhraseMode(question);
    const rewritten = values.map((value, index) => {
      let next = value;
      if (!options.exactOfficialMode) {
        const matched = expression
          ? matchToOption(value, banked, phrase, false)
          : matchToOption(value, banked, phrase, true);
        if (matched) next = matched;
      }
      return stripGivenPrefix(String(blankOf(question, index).hint ?? ''), next);
    });
    return this._fillInputs(inputs, rewritten, options.signal);
  }

  _fillListeningFillIn(
    question: Question,
    answer: string,
    signal?: AbortSignal,
    exactOfficialMode = false,
  ): boolean {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    const expected = Math.max(inputs.length, questionAnswerCount(question));
    if (expected !== inputs.length) return false;
    const values = answerValues(answer, expected);
    if (values.length !== expected || values.some((value) => !value.trim())) return false;
    const rewritten = values.map((value, index) => {
      const blank = blankOf(question, index);
      // 官方答案精确模式：只压缩空白 + 去除已给前缀，绝不二次裁剪原答案
      const normalized = exactOfficialMode
        ? String(value ?? '').replace(/\s+/g, ' ').trim()
        : normalizeListeningBlankAnswer(blank, value);
      return stripGivenPrefix(String(blank.hint ?? ''), normalized);
    });
    return this._fillInputs(inputs, rewritten, signal);
  }

  private _fillLetterInputs(
    question: Question,
    letters: readonly string[],
    signal?: AbortSignal,
  ): boolean {
    const inputs = inputList(question, this.win);
    // P0-2：半空的 PARAGRAPH_MATCH / MATCHING 绝不写入空串后静默提交
    if (
      !inputs.length ||
      letters.length !== inputs.length ||
      letters.some((letter) => !String(letter ?? '').trim())
    ) {
      return false;
    }
    return this._fillInputs(inputs, letters, signal);
  }

  _fillMatching(question: Question, answer: string, signal?: AbortSignal): boolean {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    const expected = Math.max(inputs.length, questionAnswerCount(question));
    if (expected !== inputs.length) return false;
    const valid =
      question.banked_options?.length
        ? question.banked_options.map((letter) => String(letter).toUpperCase())
        : 'ABCDEFGH'.split('');
    const letters = parseMatchingLetters(answer, expected, valid);
    if (!letters.length) return false;
    return this._fillLetterInputs(question, letters, signal);
  }

  _fillParagraphMatch(question: Question, answer: string, signal?: AbortSignal): boolean {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    const expected = Math.max(inputs.length, questionAnswerCount(question));
    if (expected !== inputs.length) return false;
    const valid =
      question.banked_options?.length
        ? question.banked_options.map((letter) => String(letter).toUpperCase())
        : 'ABCDEFGHIJKLMNO'.split('');
    const letters = parseParagraphLetters(answer, expected, valid);
    if (!letters.length) return false;
    return this._fillLetterInputs(question, letters, signal);
  }

  async _fillLinkMatch(
    question: Question,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const prompts = (question.link_items ?? []).filter((item) => item.side === 'right');
    const options = (question.link_items ?? []).filter((item) => item.side === 'left');
    if (!prompts.length || !options.length) return false;
    const pairs = parseLinkAnswer(answer, prompts.length, options.length);
    if (!pairs.length) return false;
    const root = asElement(question.element);
    if (!root) return false;
    if (!root.querySelector('.react-flow__node')) {
      this.log('未找到连线题可连接节点，无法连线', 'warning');
      this.log('v2 连线题没有 React Flow 节点，无法连线', 'debug');
      return false;
    }
    // P2-5：v2 若出现 React Flow 连线，复用 v3 的真实拖拽实现，不再写死 false。
    const executor = new PublishAnswerExecutor({
      win: this.win,
      log: this.log,
      signal: signal ?? this.signal,
      sleepFn: (ms: number) => this._sleep(ms),
    });
    return executor.answerLinkMatch({ element: root }, answer, signal);
  }

  // ----------------------------------------------------------------------- //
  // 下拉
  // ----------------------------------------------------------------------- //

  private _dropdownTriggers(question: Question): Element[] {
    const listed = uniqueElements(
      (question.inputs ?? [])
        .map((item) => asElement(item))
        .filter((element): element is Element => Boolean(element)),
    );
    if (listed.length) {
      return listed.filter(
        (element) => !listed.some((other) => other !== element && other.contains(element)),
      );
    }
    const root = asElement(question.element);
    if (!root) return [];
    const matched = uniqueElements(
      queryAll(
        root,
        '.scoop-select-wrapper, .ant-select, .ant-select-selector, .ant-dropdown-trigger, [role="combobox"], select',
        this.win,
      ),
    );
    return matched.filter(
      (element) => !matched.some((other) => other !== element && other.contains(element)),
    );
  }

  private _dropdownClickTarget(trigger: Element): Element {
    return (
      trigger.querySelector('.ant-dropdown-trigger, .ant-select-selector, [role="combobox"]') ??
      trigger
    );
  }

  private _normalizeImageSrc(raw: string): string {
    return String(raw ?? '')
      .trim()
      .replace(/#.*$/, '');
  }

  /**
   * 规范化图片 URL 用于等价比对：
   * - 保留所有标识图片资源的查询参数（如 `id`、`file`、`key` 等）并稳定排序；
   * - 仅剥离明确的云存储签名/过期/防缓存瞬态参数，绝不整段丢弃查询串。
   */
  private _canonicalImageSrc(raw: string): string {
    const normalized = this._normalizeImageSrc(raw);
    if (!normalized) return '';
    if (/^(?:data|blob):/i.test(normalized)) return normalized;
    const transientParams = new Set([
      'ossaccesskeyid',
      'expires',
      'signature',
      'security-token',
      'x-oss-expires',
      'x-oss-signature',
      'x-oss-access-key-id',
      'x-oss-security-token',
      'x-oss-credential',
      'x-oss-date',
      'x-amz-expires',
      'x-amz-signature',
      'x-amz-credential',
      'x-amz-date',
      'x-amz-security-token',
      'q-sign-algorithm',
      'q-ak',
      'q-sign-time',
      'q-key-time',
      'q-header-list',
      'q-url-param-list',
      'q-signature',
      'auth_key',
      'sign',
      'sig',
      'token',
      'timestamp',
      '_ts',
      'nonce',
    ]);
    try {
      const base =
        (this.win?.location?.href && /^https?:/i.test(this.win.location.href)
          ? this.win.location.href
          : null) ?? 'https://unipus.local/';
      const parsed = new URL(normalized, base);
      const kept: Array<[string, string]> = [];
      for (const [key, value] of parsed.searchParams.entries()) {
        if (transientParams.has(key.toLowerCase())) continue;
        kept.push([key, value]);
      }
      kept.sort((left, right) => {
        if (left[0] !== right[0]) return left[0].localeCompare(right[0]);
        return left[1].localeCompare(right[1]);
      });
      const query = kept.length ? `?${new URLSearchParams(kept).toString()}` : '';
      return `${parsed.origin}${parsed.pathname}${query}`;
    } catch {
      return normalized;
    }
  }

  private _sameImageSrc(left: string, right: string): boolean {
    const a = this._normalizeImageSrc(left);
    const b = this._normalizeImageSrc(right);
    if (!a || !b) return false;
    if (a === b) return true;
    return this._canonicalImageSrc(a) === this._canonicalImageSrc(b);
  }

  private _imageSrcList(root: Element): string[] {
    const out: string[] = [];
    for (const img of root.querySelectorAll('img')) {
      const src = this._normalizeImageSrc(
        img.getAttribute('src') || (img as HTMLImageElement).currentSrc || (img as HTMLImageElement).src || '',
      );
      if (src && !out.includes(src)) out.push(src);
    }
    return out;
  }

  /**
   * 读取下拉触发器当前已选中的图片列表：
   * `.scoop-select-wrapper` 内部带有 `visibility: hidden` 的测宽占位层（含全部候选 `<img>`），
   * 且弹层 `.ant-dropdown` 也可能挂载在 wrapper 内部；必须优先限定在 `.user-answer-text` /
   * `.ant-select-selection-item` 内读取，否则 `beforeImgs` 会被全部候选图污染导致误判。
   */
  private _triggerImageSrcList(trigger: Element): string[] {
    const selection = trigger.querySelector('.user-answer-text, .ant-select-selection-item');
    if (selection) return this._imageSrcList(selection);
    const out: string[] = [];
    for (const img of trigger.querySelectorAll('img')) {
      if (img.closest('.ant-dropdown, .ant-select-dropdown, [role="listbox"], [role="menu"]')) {
        continue;
      }
      if (!isReallyVisible(img, this.win)) continue;
      const src = this._normalizeImageSrc(
        img.getAttribute('src') || (img as HTMLImageElement).currentSrc || (img as HTMLImageElement).src || '',
      );
      if (src && !out.includes(src)) out.push(src);
    }
    return out;
  }

  private _isMediaOptionNode(option: Element): boolean {
    if (textOf(option)) return false;
    if (option.querySelector('img, svg, canvas')) return true;
    try {
      const style = this.win?.getComputedStyle?.(option as HTMLElement);
      if (style?.backgroundImage && style.backgroundImage !== 'none') return true;
    } catch {
      // 忽略样式读取失败
    }
    return false;
  }

  private _selectedText(trigger: Element): string {
    const selection = trigger.querySelector('.user-answer-text, .ant-select-selection-item');
    if (selection) return textOf(selection);
    if (trigger.tagName === 'SELECT') {
      const select = trigger as unknown as HTMLSelectElement;
      const option = select.options?.[select.selectedIndex] ?? null;
      return cleanText(option?.textContent ?? '');
    }
    return cleanText(trigger.textContent ?? '');
  }

  private _isDropdownPlaceholder(text: string): boolean {
    const normalized = normalizeComparable(text);
    return (
      !normalized ||
      /^(?:请选择|请作答|点击选择|pleaseselect|selectone|choose|---choose---|---|\.{3}|-+|--)$/.test(
        normalized,
      )
    );
  }

  private _resolveDropdownChoice(question: Question, blankIndex: number, value: string): string {
    const target = String(value ?? '').trim();
    const choices = (blankOf(question, blankIndex).options ?? []).map((choice) => String(choice));
    if (!choices.length) return target;
    // 对齐 Python `_resolve_dropdown_choice`（6859-6884）：先精确文本，再字母换算。
    // 选项文本本身就是字母（如 `['A','B']`）时，把答案当字母序号取下标会取到错误项。
    const exact = choices.find((choice) => choice === target);
    if (exact) return exact;
    const normalized = normalizeComparable(target);
    const byText = choices.find((choice) => normalizeComparable(choice) === normalized);
    if (byText) return byText;
    const letter = /^([A-Za-z])(?:[.、:：)）]\s*(.*))?$/.exec(target);
    if (letter) {
      // `B. /s/` 这类「字母 + 正文」优先按正文文本定位
      const body = String(letter[2] ?? '').trim();
      if (body) {
        const bodyNormalized = normalizeComparable(body);
        const byBody = choices.find(
          (choice) => normalizeComparable(choice) === bodyNormalized,
        );
        if (byBody) return byBody;
      }
      const index = letter[1].toUpperCase().charCodeAt(0) - 65;
      if (index >= 0 && index < choices.length) {
        return choices[index];
      }
    }
    return target;
  }

  private _visibleDropdownPopups(doc: Document, trigger?: Element): Element[] {
    const selector =
      '.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu, ' +
      '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item, ' +
      '[role="listbox"], [class*="dropdown"] li, [class*="dropdownContent"], ' +
      '[class*="dropdown"]';
    const scope = trigger ? trigger.closest('.scoop-select-wrapper') ?? trigger : null;
    const candidates = scope
      ? uniqueElements([
          ...queryAll(scope, selector, this.win),
          ...queryAll(doc, selector, this.win),
        ])
      : queryAll(doc, selector, this.win);
    const seen = new Set<Element>();
    const popups: Element[] = [];
    for (const candidate of candidates) {
      // 教材容器也可能带 dropdown 类名；跳过包含触发器本身的外层容器与退出动画节点。
      if (trigger && candidate.contains(trigger)) continue;
      const antWrapper = candidate.closest('.ant-select-dropdown, .ant-dropdown');
      const wrapper = antWrapper ?? candidate;
      if (trigger && wrapper.contains(trigger)) continue;
      if (seen.has(wrapper)) continue;
      if (antWrapper) {
        if (
          wrapper.matches('.ant-dropdown-hidden, .ant-select-dropdown-hidden, [class*="-leave"]')
        ) {
          continue;
        }
        if (!isReallyVisible(wrapper, this.win)) continue;
      }
      if (!this._dropdownOptionNodes(wrapper).length) continue;
      seen.add(wrapper);
      popups.push(wrapper);
    }
    return popups;
  }

  private _popupDistance(anchor: Element, popup: Element): number {
    try {
      const a = anchor.getBoundingClientRect();
      const b = popup.getBoundingClientRect();
      if (!a.width && !a.height && !b.width && !b.height) return 0;
      const ax = a.left + a.width / 2;
      const ay = a.bottom;
      const bx = b.left + b.width / 2;
      const by = b.top >= a.top ? b.top : b.bottom;
      return Math.hypot(ax - bx, ay - by);
    } catch {
      return 0;
    }
  }

  private _findDropdownPopup(trigger: Element, exclude?: ReadonlySet<Element>): Element | null {
    const popups = this._visibleDropdownPopups(trigger.ownerDocument, trigger);
    if (!popups.length) return null;
    const fresh = exclude?.size ? popups.filter((popup) => !exclude.has(popup)) : popups;
    const pool = fresh.length ? fresh : popups;
    if (pool.length === 1) return pool[0];
    const anchor = this._dropdownClickTarget(trigger);
    return [...pool].sort((left, right) => {
      const diff = this._popupDistance(anchor, left) - this._popupDistance(anchor, right);
      return diff;
    })[0];
  }

  private _dropdownOptionNodes(popup: Element): Element[] {
    const standard = queryAll(
      popup,
      '.ant-select-item-option, .ant-dropdown-menu-item, [role="option"], li[class*="option"], li',
      this.win,
    );
    if (standard.length) return standard;
    // 兜底：部分图片匹配下拉弹层用 <div><img></div> 列表而非 <li>
    const imgs = queryAll(popup, 'img', this.win);
    if (imgs.length < 2) return [];
    const seen = new Set<Element>();
    const items: Element[] = [];
    for (const img of imgs) {
      const item =
        img.closest('[class*="option"], [class*="item"], a, button') ?? img.parentElement;
      if (!item || item === popup || !popup.contains(item) || seen.has(item)) continue;
      seen.add(item);
      items.push(item);
    }
    return items.length >= 2 ? items : [];
  }

  async _fillDropdownSelect(
    question: Question,
    answer: string,
    options: { exactOfficialMode?: boolean; signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const triggers = this._dropdownTriggers(question);
    if (!triggers.length) return false;
    const expected = questionAnswerCount(question) || triggers.length;
    if (expected !== triggers.length) return false;
    const values = answerValues(answer, expected);
    if (values.length !== expected || values.some((value) => !value.trim())) return false;
    return this._fillDropdownAsync(question, triggers, values, options.signal);
  }

  private async _fillDropdownAsync(
    question: Question,
    triggers: Element[],
    values: readonly string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    for (let index = 0; index < triggers.length; index += 1) {
      if (signal?.aborted) return false;
      const trigger = triggers[index];
      const choice = this._resolveDropdownChoice(question, index, values[index]);
      if (!choice) return false;
      const initial = this._selectedText(trigger);
      if (
        !this._isDropdownPlaceholder(initial) &&
        normalizeComparable(initial) === normalizeComparable(choice)
      ) {
        continue;
      }

      if (trigger.tagName === 'SELECT') {
        if (this._selectNativeOption(trigger, choice)) continue;
        return false;
      }

      const beforeImgs = this._triggerImageSrcList(trigger);
      const beforePopups = new Set(this._visibleDropdownPopups(trigger.ownerDocument, trigger));
      const clickTarget = this._dropdownClickTarget(trigger);
      safeClick(clickTarget, this.win);
      const popup = await this._pollPopup(trigger, signal, beforePopups);
      let clickedMediaOption = false;
      if (popup) {
        let option = this._findDropdownOption(popup, choice);
        if (!option && /^[A-Za-z]$/.test(choice)) {
          const allNodes = this._dropdownOptionNodes(popup);
          const selectableNodes = allNodes.filter((node) => {
            const label = textOf(node);
            // 仅过滤纯占位文本项，保留无文本的图片选项
            return !label || !this._isDropdownPlaceholder(label);
          });
          option = selectableNodes[choice.toUpperCase().charCodeAt(0) - 65] ?? null;
        }
        if (option) {
          const optionText = normalizeComparable(textOf(option));
          const optionImgs = this._imageSrcList(option);
          const optionIds = this._optionIdentityTokens(option);
          const optionSvgs = this._svgSignatures(option);
          const isMediaOption = optionImgs.length > 0 || this._isMediaOptionNode(option);
          clickedMediaOption = isMediaOption;
          safeClick(option, this.win);
          const confirmed = await this._pollSelected(trigger, choice, signal, {
            beforeText: initial,
            beforeImgs,
            optionText,
            optionImgs,
            optionIds,
            optionSvgs,
            isMediaOption,
            popup,
          });
          if (confirmed) {
            // 轻等前一个弹层收起，避免连续操作多个下拉框时命中旧弹层
            await this._waitPopupClosed(popup, signal);
            continue;
          }
        }
      }

      if (clickedMediaOption) {
        this.log(`  下拉空 ${index + 1} 媒体选项未能确认与目标一致，保留未完成`);
        return false;
      }

      // 真实点击失败 → React `onChange` 回落（必须确认触发器选中文本或图片状态真实变化，禁止假成功）。
      if (triggerReactChange(trigger, choice)) {
        const applied =
          (await this._pollSelected(trigger, choice, signal)) ||
          (await this._pollReactChangeApplied(trigger, initial, beforeImgs, signal));
        if (applied) {
          this.log(`下拉空 ${index + 1} 通过 React onChange 同步`, 'debug');
          continue;
        }
        this.log(`下拉空 ${index + 1} React onChange 未改变占位文本`, 'debug');
      }
      this.log(`下拉空 ${index + 1} 未能确认选中，保留未完成`, 'warning');
      return false;
    }
    return true;
  }

  private async _pollPopup(
    trigger: Element,
    signal?: AbortSignal,
    exclude?: ReadonlySet<Element>,
  ): Promise<Element | null> {
    const start = this._now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const popup = this._findDropdownPopup(trigger, exclude);
      if (popup) return popup;
      if (signal?.aborted) return null;
      if (attempts > 2000 || this._now() - start >= this._dropdownTimeout) return null;
      try {
        await this._sleepMs(50, signal);
      } catch {
        return null;
      }
    }
  }

  private async _waitPopupClosed(popup: Element, signal?: AbortSignal): Promise<void> {
    const start = this._now();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (signal?.aborted) return;
      const hidden =
        !popup.isConnected ||
        popup.classList.contains('ant-dropdown-hidden') ||
        popup.classList.contains('ant-select-dropdown-hidden') ||
        !isReallyVisible(popup, this.win);
      if (hidden) return;
      if (this._now() - start >= 150) return;
      try {
        await this._sleepMs(40, signal);
      } catch {
        return;
      }
    }
  }

  private _hasImagesChanged(beforeImgs: readonly string[], afterImgs: readonly string[]): boolean {
    if (afterImgs.length !== beforeImgs.length) return afterImgs.length > 0;
    return afterImgs.some((src, idx) => !this._sameImageSrc(src, beforeImgs[idx] ?? ''));
  }

  private _optionIdentityTokens(el: Element): string[] {
    const attrs = ['data-option-value', 'data-value', 'data-option-id', 'data-key', 'aria-label', 'title'];
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (raw: string) => {
      const token = normalizeComparable(raw);
      if (!token || this._isDropdownPlaceholder(token) || seen.has(token)) return;
      seen.add(token);
      out.push(token);
    };
    const nodes: Element[] = [
      el,
      ...el.querySelectorAll(
        'img, .user-answer-text, .ant-select-selection-item, [class*="selectValue"], [class*="selected"]',
      ),
    ];
    for (const node of nodes) {
      for (const name of attrs) {
        push(String(node.getAttribute(name) ?? '').trim());
      }
      if (node.tagName === 'IMG') {
        push(String(node.getAttribute('alt') ?? '').trim());
      }
    }
    return out;
  }

  private _svgSignatures(el: Element): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const svg of el.querySelectorAll('svg')) {
      const useEl = svg.querySelector('use');
      const href = String(
        useEl?.getAttribute('href') ?? useEl?.getAttribute('xlink:href') ?? '',
      ).trim();
      const signature = href || String(svg.outerHTML ?? '').replace(/\s+/g, '');
      if (!signature || seen.has(signature)) continue;
      seen.add(signature);
      out.push(signature);
    }
    return out;
  }

  private async _pollSelected(
    trigger: Element,
    choice: string,
    signal?: AbortSignal,
    context?: {
      beforeText: string;
      beforeImgs: readonly string[];
      optionText?: string;
      optionImgs: readonly string[];
      optionIds?: readonly string[];
      optionSvgs?: readonly string[];
      isMediaOption: boolean;
      popup: Element;
    },
  ): Promise<boolean> {
    const start = this._now();
    let attempts = 0;
    const normalizedChoice = normalizeComparable(choice);
    for (;;) {
      attempts += 1;
      if (signal?.aborted) return false;
      const text = this._selectedText(trigger);
      const normalizedText = normalizeComparable(text);
      if (!context?.isMediaOption) {
        if (normalizedChoice && normalizedText === normalizedChoice) return true;
        if (
          normalizedChoice &&
          text &&
          !this._isDropdownPlaceholder(text) &&
          normalizedText.includes(normalizedChoice)
        ) {
          return true;
        }
      } else {
        const optionText = context.optionText ?? '';
        if (
          optionText &&
          (normalizedText === optionText ||
            (text && !this._isDropdownPlaceholder(text) && normalizedText.includes(optionText)))
        ) {
          return true;
        }
        if (!optionText && normalizedChoice && normalizedText === normalizedChoice) {
          return true;
        }
        const afterImgs = this._triggerImageSrcList(trigger);
        const popupClosed =
          !context.popup.isConnected ||
          context.popup.classList.contains('ant-dropdown-hidden') ||
          context.popup.classList.contains('ant-select-dropdown-hidden') ||
          !isReallyVisible(context.popup, this.win);
        if (context.optionImgs.length > 0) {
          if (afterImgs.length > 0) {
            const matchedOptionImg = context.optionImgs.some((optSrc) =>
              afterImgs.some((curSrc) => this._sameImageSrc(curSrc, optSrc)),
            );
            if (matchedOptionImg) {
              const triggerIds = this._optionIdentityTokens(trigger);
              const idConflicts =
                Boolean(context.optionIds?.length) &&
                triggerIds.length > 0 &&
                !context.optionIds!.some((id) => triggerIds.includes(id));
              if (!idConflicts) {
                const alreadyHadSameImg = context.optionImgs.some((optSrc) =>
                  context.beforeImgs.some((prevSrc) => this._sameImageSrc(prevSrc, optSrc)),
                );
                if (!alreadyHadSameImg || popupClosed || !this._isDropdownPlaceholder(text)) {
                  return true;
                }
              }
            }
          } else if (context.optionIds?.length) {
            const triggerIds = this._optionIdentityTokens(trigger);
            if (context.optionIds.some((id) => triggerIds.includes(id))) return true;
          }
        } else {
          if (context.optionIds?.length) {
            const triggerIds = this._optionIdentityTokens(trigger);
            if (context.optionIds.some((id) => triggerIds.includes(id))) return true;
          }
          if (context.optionSvgs?.length) {
            const afterSvgs = this._svgSignatures(trigger);
            if (context.optionSvgs.some((sig) => afterSvgs.includes(sig))) return true;
          }
        }
      }
      if (attempts > 2000 || this._now() - start >= 1000) return false;
      try {
        await this._sleepMs(50, signal);
      } catch {
        return false;
      }
    }
  }

  private async _pollReactChangeApplied(
    trigger: Element,
    beforeText: string,
    beforeImgs: readonly string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    const start = this._now();
    const limit = Math.min(400, this._dropdownTimeout);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (signal?.aborted) return false;
      const text = this._selectedText(trigger);
      if (text && !this._isDropdownPlaceholder(text)) return true;
      const afterImgs = this._triggerImageSrcList(trigger);
      if (this._hasImagesChanged(beforeImgs, afterImgs)) return true;
      if (
        beforeText &&
        this._isDropdownPlaceholder(beforeText) &&
        text !== beforeText &&
        Boolean(trigger.querySelector('img, svg, canvas'))
      ) {
        return true;
      }
      if (this._now() - start >= limit) return false;
      try {
        await this._sleepMs(40, signal);
      } catch {
        return false;
      }
    }
    return false;
  }

  private _selectNativeOption(trigger: Element, choice: string): boolean {
    const select = trigger as unknown as HTMLSelectElement;
    const options = [...select.options];
    const target = options.find(
      (option) => normalizeComparable(option.textContent ?? '') === normalizeComparable(choice),
    );
    if (!target) return false;
    select.value = target.value;
    trigger.dispatchEvent(new Event('input', { bubbles: true }));
    trigger.dispatchEvent(new Event('change', { bubbles: true }));
    return !this._isDropdownPlaceholder(this._selectedText(trigger));
  }

  private _findDropdownOption(popup: Element, choice: string): Element | null {
    const nodes = this._dropdownOptionNodes(popup);
    const normalized = normalizeComparable(choice);
    if (!normalized) return null;
    for (const node of nodes) {
      if (normalizeComparable(textOf(node)) === normalized) return node;
    }
    for (const node of nodes) {
      const attrVal =
        attr(node, 'data-value') ||
        attr(node, 'data-key') ||
        attr(node, 'data-option-value') ||
        attr(node.querySelector('img'), 'alt');
      if (attrVal && normalizeComparable(attrVal) === normalized) return node;
    }
    for (const node of nodes) {
      const text = normalizeComparable(textOf(node));
      if (text && (text.includes(normalized) || normalized.includes(text))) return node;
    }
    return null;
  }

  // ----------------------------------------------------------------------- //
  // 排序
  // ----------------------------------------------------------------------- //

  private _sortingWrapper(question: Question): Element | null {
    const root = asElement(question.element);
    return (
      asElement(question.group) ??
      root?.querySelector('.sortable-list-wrapper, .sequence-view') ??
      root ??
      null
    );
  }

  /**
   * 实时排序顺序：只读 DOM 现况。
   *
   * 真机实测 React 按下标 0..3 复用同一批 `.sequence-reply-view-item-text` 节点，仅原地更新
   * `dangerouslySetInnerHTML`，所以 `question.options[].letter` / `__letter` 全是排序前的旧
   * 缓存，读它们会把已排好的顺序看成「没变」而提前退出。
   */
  private _domSortingOrder(wrapper: Element): string[] {
    return sortingItemElements(wrapper).map((element, index) => liveLetterOf(element, index));
  }
  private _sortingPairs(
    wrapper: Element,
  ): Array<{ letter: string; item: Element; number: Element | null }> {
    return sortingItemElements(wrapper).map((element, index) => {
      const previous = element.previousElementSibling;
      const number =
        previous && previous.classList.contains('sortable-list-question-no') ? previous : null;
      return { letter: liveLetterOf(element, index), item: element, number };
    });
  }

  private _sortingTarget(question: Question, answer: string): string[] {
    const valid = (question.options ?? []).map((option, index) =>
      String(option.letter || String.fromCharCode(65 + index)).toUpperCase(),
    );
    return parseSortingOrder(answer, valid);
  }

  /** 先按 DOM 的当前真实顺序逐位修正，再把顺序校验交给 DOM 真值。 */
  private _sortingMoveTarget(
    current: readonly string[],
    target: readonly string[],
  ): { oldIndex: number; newIndex: number } | null {
    for (let position = 0; position < target.length; position += 1) {
      if (current[position] === target[position]) continue;
      const from = current.indexOf(target[position], position);
      if (from < 0 || from === position) return null;
      return { oldIndex: from, newIndex: position };
    }
    return null;
  }

  /** 在 wrapper 的 React fiber 上找 `onSortEnd`（排序页唯一的受控入口）。 */
  private _onSortEndHandler(wrapper: Element): ((event: unknown) => void) | null {
    for (const fiber of walkFibers(wrapper, { maxDepth: 12, includeChildren: true })) {
      const props = fiber.memoizedProps as Record<string, unknown> | undefined;
      const candidate = props?.onSortEnd;
      if (typeof candidate === 'function') return candidate as (event: unknown) => void;
    }
    return null;
  }

  /**
   * react-sortable-hoc 的 `onSortEnd({oldIndex, newIndex})` 是排序页唯一的受控入口。
   *
   * 每次只移动一项，`await sleep(80)` 让 React 重新渲染后再读 DOM 当前顺序：
   * 一次性同步循环调用会拿旧索引继续移动，最终顺序是乱的（实测 `C D A B` → `D C B A`）。
   */
  private async _trySortingViaReact(
    wrapper: Element,
    onSortEnd: (event: unknown) => void,
    target: readonly string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    // 最多 target.length 次有效移动；多留一倍余量防止某次点击被 React 忽略。
    for (let attempt = 0; attempt < target.length * 2; attempt += 1) {
      const current = this._domSortingOrder(wrapper);
      if (current.join('') === target.join('')) return true;
      const move = this._sortingMoveTarget(current, target);
      if (!move) return false;
      try {
        onSortEnd({ ...move, node: null });
      } catch {
        return false;
      }
      const before = current.join('');
      try {
        await this._sleepMs(80, signal);
      } catch {
        return false;
      }
      if (this._domSortingOrder(wrapper).join('') === before) {
        // React 没有重排（不是同一个 state）：退出，由调用方决定要不要放弃。
        return false;
      }
    }
    return this._domSortingOrder(wrapper).join('') === target.join('');
  }

  private async _fillSortingAsync(
    question: Question,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const wrapper = this._sortingWrapper(question);
    if (!wrapper) return false;
    const target = this._sortingTarget(question, answer);
    if (!target.length) return false;
    if (this._domSortingOrder(wrapper).join('') === target.join('')) return true;

    // 1) React fiber `onSortEnd`（逐次移动 + 重渲染等待）
    const onSortEnd = this._onSortEndHandler(wrapper);
    if (onSortEnd) {
      if (await this._trySortingViaReact(wrapper, onSortEnd, target, signal)) return true;
      // 受控排序页的顺序由 React state 决定：`appendChild` 只能伪造视觉顺序、不会更新 state，
      // 提交后仍是平台原顺序（真机实测 0 分），所以这里必须直接放弃而不是落入 Step 2/3。
      this.log('排序题未能调整到目标顺序，放弃作答', 'warning');
      this.log('排序题 React onSortEnd 未能达到目标顺序，放弃作答', 'debug');
      return false;
    }

    // 2) 拖拽（逐位修正）
    for (let index = 0; index < target.length; index += 1) {
      if (signal?.aborted) return false;
      const ordered = this._sortingPairs(wrapper);
      if (ordered.map((pair) => pair.letter).join('') === target.join('')) return true;
      const sourcePair = ordered.find((pair) => pair.letter === target[index]);
      const targetPair = ordered[index];
      if (!sourcePair || !targetPair) return false;
      try {
        await simulateDrag(sourcePair.item, targetPair.item, {
          win: this.win,
          steps: 8,
          usePointer: true,
        });
      } catch {
        // ignore
      }
      if (this._domSortingOrder(wrapper).join('') === target.join('')) return true;
    }

    // 3) DOM 重排 + 事件 + React onChange 同步
    const pairs = this._sortingPairs(wrapper);
    const byLetter = new Map(pairs.map((pair) => [pair.letter, pair]));
    if (!target.every((letter) => byLetter.has(letter))) return false;
    // `.sortable-list-wrapper` 的序号节点（`.sortable-list-question-no`）必须与选项成对移动
    target.forEach((letter, index) => {
      const pair = byLetter.get(letter);
      if (!pair) return;
      if (pair.number) {
        const strong = pair.number.querySelector('strong');
        if (strong) strong.textContent = String(index + 1);
        wrapper.appendChild(pair.number);
      }
      wrapper.appendChild(pair.item);
    });
    const order = target.join('');
    for (const option of pairs.map((pair) => pair.item)) {
      for (const type of ['input', 'change', 'mouseup', 'drop', 'dragend', 'sortupdate']) {
        try {
          option.dispatchEvent(new Event(type, { bubbles: true }));
        } catch {
          // ignore
        }
      }
    }
    try {
      wrapper.dispatchEvent(new Event('input', { bubbles: true }));
      wrapper.dispatchEvent(new Event('change', { bubbles: true }));
      wrapper.dispatchEvent(new Event('sortupdate', { bubbles: true }));
    } catch {
      // ignore
    }
    const onChange = functionProp(wrapper, 'onChange', { includeChildren: true });
    if (onChange) {
      try {
        onChange(order);
      } catch {
        try {
          onChange(target);
        } catch {
          // ignore
        }
      }
    }
    const verified = this._domSortingOrder(wrapper).join('') === target.join('');
    if (!verified) this.log('  排序题未能确认最终顺序，保留未完成');
    return verified;
  }

  _fillSorting(question: Question, answer: string, signal?: AbortSignal): Promise<boolean> {
    return this._fillSortingAsync(question, answer, signal);
  }

  // ----------------------------------------------------------------------- //
  // 文本
  // ----------------------------------------------------------------------- //

  _fillText(question: Question, answer: string, signal?: AbortSignal): boolean {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    let values: string[];
    if (inputs.length === 1) {
      const numbered = extractAnswerByNumber(answer, question.number);
      values = [cleanDirectTextAnswer(numbered || answer)];
    } else {
      values = answerValues(answer, inputs.length);
      if (values.every((value) => !value.trim())) {
        const numbered = extractSingleAnswer(answer, question.number);
        if (numbered) values = [cleanDirectTextAnswer(numbered)];
      }
    }
    if (values.length !== inputs.length || values.some((value) => !value.trim())) return false;
    values = values.map((value, index) => this._fitTextLimit(inputs[index], value));
    return this._fillInputs(inputs, values, signal);
  }

  /** 平台有字数上限时先截断，否则受控组件会截回原值、写入校验永远失败。 */
  private _fitTextLimit(input: AnyInput, value: string): string {
    const max = textAnswerMaxLength(input);
    if (!max || value.length <= max) return value;
    const fitted = limitTextAnswer(value, max);
    this.log(`  答案 ${value.length} 字超过平台上限 ${max}，已截断为 ${fitted.length} 字`);
    return fitted;
  }

  async _fillMyVoiceText(question: Question, answer: string, signal?: AbortSignal): Promise<boolean> {
    const inputs = inputList(question, this.win);
    if (!inputs.length) return false;
    const value = limitTextAnswer(cleanDirectTextAnswer(answer), 500);
    if (!value.trim()) return false;
    if (!fillTextInputVerified(inputs[0], value, this.win)) return false;
    return this._waitMyVoiceUpload(question, value, signal);
  }

  private async _waitMyVoiceUpload(
    question: Question,
    answerText: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    // P2-5：已有附件检测限定在上传容器内（与 Python `_my_voice_has_uploaded_file` 一致），
    // 不回退 `document.body`，避免页面上任意无关 `.media-list` 导致误跳上传。
    const root = asElement(question.element);
    if (!root) return true;
    const uploadedMedia = (): boolean =>
      Boolean(
        root.querySelector(UPLOAD_MEDIA_LIST_SELECTOR)?.children.length,
      );
    if (uploadedMedia()) return true;
    const fileInput = root.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) {
      // B-13：needs_upload 的 My Voice 必须真的找到上传控件，否则 fail closed
      if (question.needs_upload === true) {
        this.log('未找到附件上传控件，保留未完成', 'warning');
        this.log('My Voice 需要上传附件，但未找到 input[type=file]，保留未完成', 'debug');
        return false;
      }
      return true;
    }
    if (!attachPdfToFileInput(fileInput, answerText, this._pdfFilename)) {
      this.log('  My Voice 附件写入失败，保留未完成');
      return false;
    }

    const start = this._now();
    let sawUploading = false;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      if (signal?.aborted) return false;
      if (root.querySelector('.media-status-done')) return true;
      if (uploadedMedia()) return true;
      const notices = [...(root.ownerDocument?.querySelectorAll('.ant-message-notice') ?? [])].map((node) =>
        textOf(node),
      );
      if (notices.some((notice) => /上传失败/.test(notice))) return false;
      if (notices.some((notice) => /上传成功/.test(notice))) return true;
      if (
        root.querySelector(
          '.media-status-uploading, .ant-progress, .ant-spin-spinning, [class*="progress"]',
        )
      ) {
        sawUploading = true;
      }
      if (attempts > 10000 || this._now() - start >= this._uploadTimeout) {
        this.log(
          `  My Voice 附件上传${sawUploading ? '超时' : '未开始'}（${Math.round(
            (this._now() - start) / 1000,
          )}s），保留未完成`,
        );
        return false;
      }
      try {
        await this._sleepMs(100, signal);
      } catch {
        return false;
      }
    }
  }

  // ----------------------------------------------------------------------- //
  // 讨论区 / 自评 / 闪卡
  // ----------------------------------------------------------------------- //

  async _fillDiscussionBoard(
    question: Question,
    answer: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const root = asElement(question.element) ?? this._doc;
    if (!root) return false;
    const textarea =
      (asElement(question.inputs?.[0]) as HTMLTextAreaElement | null) ??
      root.querySelector<HTMLTextAreaElement>(
        // 新版 UAI BBS SDK：`.ds-discussion-bottom` + `textarea.uai-bbs-ant-input`
        '.ds-discussion-bottom textarea.uai-bbs-ant-input, textarea.uai-bbs-ant-input, ' +
          '.discussion-view textarea, .ds-discussion-bottom textarea, ' +
          'textarea[placeholder*="评论"], .ds-discussion-reply textarea',
      );
    if (!textarea) return false;
    const text = cleanDirectTextAnswer(answer).slice(0, 900);
    if (!text.trim()) return false;

    const doc = textarea.ownerDocument;
    const board = textarea.closest('.discussion-course-page-sdk, .discussion-view') ?? root;
    const editor = textarea.closest('.ds-discussion-bottom') ?? board;
    const route = doc.URL;
    const boardId = textarea.closest('[id^="uai-bbs-"]')?.id ?? '';
    const boardTitle = textOf(board.querySelector('.discussion-title, .ds-discussion-title')).slice(0, 120);
    const key = `${route}\u0000${boardId}\u0000${boardTitle}`;
    const attempts = discussionAttempts.get(doc) ?? new Map<string, DiscussionAttempt>();
    discussionAttempts.set(doc, attempts);
    const checkPublished = (attempt: DiscussionAttempt): boolean => {
      if (doc.URL !== attempt.route || !textarea.isConnected) return false;
      const count = this._commentCount(board);
      return attempt.countBefore !== null && count !== null
        ? count > attempt.countBefore
        : !textarea.value.trim();
    };
    const previous = attempts.get(key);
    if (previous) {
      previous.confirmed ||= checkPublished(previous);
      this.log(
        previous.confirmed
          ? '  讨论区本页已确认发布，跳过重复发帖'
          : '  讨论区上次发布尚未确认，保留未完成',
      );
      return previous.confirmed;
    }
    if (!fillTextInputVerified(textarea, text, this.win)) return false;

    const buttons = [
      ...queryAll(editor, 'button, a.btn', this.win),
      ...queryAll(board, '.ds-discussion-bottom-btns button', this.win),
    ];
    const labels = ['发布', '发布评论', '发表', '提交', '回复', '发送', 'submit', 'submitcomment', 'post'];
    const publish = buttons.find((button) =>
      labels.includes(normalizeComparable(textOf(button))),
    );
    if (!publish) {
      this.log('  未找到讨论区发布按钮，保留未完成');
      return false;
    }
    // 受控组件：填完内容后按钮要等 React 重新计算才解除 disabled（最多等 2s）。
    const enabled = await this._waitUntil(
      () => this._buttonEnabled(publish),
      2000,
      100,
      signal,
    );
    if (!enabled || signal?.aborted || doc.URL !== route || !textarea.isConnected) return false;
    const attempt: DiscussionAttempt = { route, countBefore: this._commentCount(board), confirmed: false };
    attempts.set(key, attempt);
    if (!safeClick(publish, this.win) && !jsMouseClick(publish, this.win)) {
      attempts.delete(key);
      return false;
    }
    attempt.confirmed = await this._waitUntil(() => checkPublished(attempt), this._discussionTimeout, 100, signal);
    if (!attempt.confirmed) this.log('  讨论区发布后未检测到页面确认，保留未完成');
    return attempt.confirmed;
  }

  private _commentCount(root: Document | Element): number | null {
    const counter = root.querySelector('.discussion-cloud-recordList-title');
    const text = counter ? textOf(counter) : root.textContent ?? '';
    const match = /全部评论\s*[（(]\s*(\d+)\s*条?\s*[）)]/.exec(text);
    return match ? Number(match[1]) : null;
  }

  /** 按钮是否已解除禁用（`disabled` 属性 / disabled 类 / `aria-disabled`）。 */
  private _buttonEnabled(button: Element): boolean {
    if ((button as HTMLButtonElement).disabled === true) return false;
    if (button.hasAttribute('disabled')) return false;
    if (String(button.getAttribute('aria-disabled') ?? '') === 'true') return false;
    return !/disabled/i.test(classOf(button));
  }

  /**
   * 量表评分 / 滑块自我评估（`.pc-question-evaluation`）。
   *
   * 主观自评题：无需 AI / 官方答案，每行选「中间偏高」的一档（5 档 → 第 4 档），
   * 点击后必须看到选中态变化，全部行选完才交给编排器点「提 交」。
   */
  async _fillEvaluation(question: Question, signal?: AbortSignal): Promise<boolean> {
    const root = asElement(question.element) ?? this._doc;
    if (!root) return false;
    const rows = queryAll(root, '.evaluation-slider-reply-wrapper', this.win);
    const scopes = rows.length ? rows : [root];
    let selected = 0;
    for (const row of scopes) {
      if (signal?.aborted) return false;
      const items = queryAll(
        row,
        '.evaluation-slider-reply-component-wrapper_option_item',
        this.win,
      );
      if (!items.length) continue;
      if (items.some((item) => optionSelected(item))) {
        selected += 1;
        continue;
      }
      const target = items[Math.max(0, items.length - 2)];
      const before = items.map((item) => classOf(item));
      // 真机：React onClick 用 `e.clientX / e.clientY` 反算滑块分值，原生 `el.click()` 坐标是 0
      // → 点了完全没反应。必须先滚入视口，再派发带中心坐标的 mousedown / mouseup / click。
      try {
        (target as HTMLElement).scrollIntoView?.({ block: 'center', inline: 'center' });
      } catch {
        // 环境不支持 scrollIntoView 的 options
      }
      if (!jsMouseClick(target, this.win)) {
        this.log('  量表评估点击事件派发失败，保留未完成');
        return false;
      }
      try {
        await this._sleepMs(80, signal);
      } catch {
        return false;
      }
      const index = items.indexOf(target);
      // 选中判定兼容平台只移除 `_unselected` 类名（不额外加 `_selected`）的写法。
      const clearedUnselected =
        /_unselected/i.test(before[index] ?? '') && !/_unselected/i.test(classOf(target));
      const changed = items.some((item, position) => classOf(item) !== before[position]);
      if (!optionSelected(target) && !clearedUnselected && !changed) {
        this.log('  量表评估点击后选中态未变化，保留未完成');
        return false;
      }
      selected += 1;
    }
    if (!selected) {
      this.log('  未找到量表评估的可选项，保留未完成');
      return false;
    }
    this.log(`  量表评估已选择 ${selected} 行`);
    return true;
  }

  _fillSelfCheckOrChecklist(question: Question, signal?: AbortSignal): boolean {
    const root = asElement(question.element) ?? this._doc;
    if (!root) return false;
    const exitBoxes = queryAll(root, '[class*="exit-ticket-pc--checked-div"]', this.win);
    if (exitBoxes.length) {
      for (const box of exitBoxes) {
        if (signal?.aborted) return false;
        const inner = (box.firstElementChild as HTMLElement | null) ?? (box as HTMLElement);
        if (inner.style?.cursor === 'auto') continue;
        const clicked = safeClick(inner, this.win) || jsMouseClick(inner, this.win);
        if (!clicked) return false;
      }
      return true;
    }
    const rows = queryAll(root, 'tbody tr.ant-table-row, tr.ant-table-row', this.win).filter(
      (row) => !classOf(row).includes('category-name'),
    );
    if (!rows.length) return false;
    for (const row of rows) {
      if (signal?.aborted) return false;
      const border = row.querySelector('.anticon-border, [aria-label="border"]');
      if (border) {
        const clicked = safeClick(border, this.win) || jsMouseClick(border, this.win);
        if (!clicked) return false;
        continue;
      }
      if (row.querySelector('.anticon-check, [aria-label="check"]')) continue;
      // 没有勾选图标的行（分节标题等）允许跳过。
    }
    return true;
  }

  async _fillVocabularyFlashcard(
    question: Question,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const initialRoot = asElement(question.element) ?? this._doc?.body ?? null;
    if (!initialRoot) return false;
    const activeScope = (): Element =>
      initialRoot.isConnected ? initialRoot : (this._doc?.body ?? initialRoot);
    let clicked = 0;
    // P1-9：首张卡片先等 React 渲染（Python `wait(2)`），之后每张 450ms，且校验卡片文本变化。
    if (this._flashcardStartDelayMs > 0) {
      try {
        await this._sleepMs(this._flashcardStartDelayMs, signal);
      } catch {
        return false;
      }
    }
    const readCardText = (): string => {
      const scope = activeScope();
      return textOf(
        scope.querySelector(
          '#question-vocabulary-base-id, [id*="question-vocabulary"], .voc-card, .vocabulary-card, .vocCard',
        ) ?? scope,
      ).slice(0, 120);
    };
    const isDisabledBtn = (element: Element): boolean =>
      Boolean((element as HTMLButtonElement).disabled) ||
      element.getAttribute('disabled') !== null ||
      classOf(element).includes('disabled');
    const findFlashcardNext = (scope: Element): Element | undefined => {
      const byClass = queryAll(
        scope,
        '.vocActions .next, .action.next, .next-btn, .vocabulary-actions .next, ' +
          'button.next, .flashcard-next, [class*="next"]:not([class*="disabled"])',
        this.win,
      ).find((element) => !isDisabledBtn(element));
      if (byClass) return byClass;
      return queryAll(scope, 'button, a', this.win).find((element) => {
        if (isDisabledBtn(element)) return false;
        const label = textOf(element).trim().toLowerCase();
        return label === 'next' || label === '下一词' || label === '下一个';
      });
    };
    let previousText = readCardText();
    for (let attempt = 0; attempt < this._flashcardMaxClicks; attempt += 1) {
      if (signal?.aborted) return false;
      const scope = activeScope();
      if (scope.querySelector('.action.next.disabled')) return true;
      const next = findFlashcardNext(scope);
      if (!next) {
        if (clicked > 0 || scope.querySelector('.action.next.disabled')) return true;
        // B-14：单张闪卡没有 next 按钮时，Python `FlashcardHandler.handle` 视为已完成
        this.log('  单词闪卡只有一张（未找到 next 按钮），视为已完成');
        return true;
      }
      if (!safeClick(next, this.win)) return false;
      clicked += 1;
      try {
        await this._sleepMs(this._flashcardStepDelayMs, signal);
      } catch {
        return false;
      }
      const currentText = readCardText();
      if (currentText && previousText && currentText !== previousText) {
        this.log(`  单词闪卡第 ${clicked} 张：${currentText.slice(0, 40)}`);
      }
      previousText = currentText || previousText;
    }
    this.log(`  单词闪卡点击 ${clicked} 次后仍未结束`);
    return false;
  }
}
