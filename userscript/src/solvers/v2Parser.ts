/**
 * v2 老播放器题面解析器（`QuestionParser` + 23 策略链的 1:1 移植）。
 *
 * 设计要点：
 * - 所有入口都接受注入的 `Document`，默认取全局 `document`；
 * - JSDOM 下无真实布局，可见性退化为「样式 + hidden」判断（见 `isReallyVisible`）；
 * - `incomplete` 是安全不变量：只要发现了无法解析的可交互容器就置位，
 *   编排器必须据此在答题/提交前中止。
 */

import type { BlankItem, LinkItem, OptionItem, Question, RecordItem } from '../types/models';
import { QuestionType } from '../types/models';
import {
  cleanText,
  elementText,
  isReallyVisible,
  jsMouseClick,
  resolveDocument,
  safeClick,
} from '../browser/domUtils';
import { looksLikeGivenPrefix } from '../core/answerParser';
import { extractFiberRecordAudioUrl } from './speaking/blankSpeaking';

export interface SelectedCssOptions {
  /** 接受 `active` token（用于 tab 之类的 UI，不用于选项）。 */
  includeActive?: boolean;
  /** 接受 `sele` token。 */
  includeSeleToken?: boolean;
  /** 接受末词为 `select` 的 token（需排除控件词）。 */
  includeSelectToken?: boolean;
}

const SELECTED_EXCLUDE = new Set([
  'unselected',
  'deselected',
  'not_selected',
  'non_selected',
  'inactive',
  'unchecked',
  'selectable',
  'noselect',
]);

const CONTROL_WORDS = new Set([
  'ant',
  'el',
  'mui',
  'rc',
  'scoop',
  'dropdown',
  'wrapper',
  'selector',
  'menu',
  'trigger',
  'box',
  'input',
  'control',
  'container',
  'list',
]);

function cssTokens(className: string): string[] {
  return String(className ?? '')
    .split(/\s+/)
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * `_is_selected_css_classes`：严格 token 边界 + 排除列表。
 *
 * `is-selected` / `option--selected` 这类连字符 token 会按 `-`/`_`/`--` 再拆一层判断，
 * 但 `unselected` / `not_selected` 等必须绝不命中。
 */
export function isSelectedCssClasses(
  className: string,
  opts: SelectedCssOptions = {},
): boolean {
  for (const token of cssTokens(className)) {
    if (SELECTED_EXCLUDE.has(token) || SELECTED_EXCLUDE.has(token.replace(/-/g, '_'))) continue;
    const parts = token.split(/[-_]+/).filter(Boolean);
    if (!parts.length) continue;
    if (parts.length === 1) {
      const word = parts[0];
      if (word === 'selected' || word === 'checked' || word === 'is-checked') return true;
      if (word === 'is-selected') return true;
      if (opts.includeActive && word === 'active') return true;
      if (opts.includeSeleToken && word === 'sele') return true;
      if (opts.includeSelectToken && word === 'select') return true;
      continue;
    }
    // 任一位置出现 selected / checked 即视为选中；但排除词已经在上方被整体跳过。
    if (parts.includes('selected') || parts.includes('checked')) return true;
    if (opts.includeActive && parts.includes('active')) return true;
    if (opts.includeSeleToken && parts.includes('sele')) return true;
    if (opts.includeSelectToken && parts[parts.length - 1] === 'select') {
      if (!parts.some((part) => CONTROL_WORDS.has(part))) return true;
    }
  }
  return false;
}

// --------------------------------------------------------------------------- //
// 通用 DOM helper
// --------------------------------------------------------------------------- //

function classOf(element: Element | null | undefined): string {
  return element?.getAttribute('class') ?? '';
}

function matchesAny(element: Element, selector: string): boolean {
  try {
    return element.matches(selector);
  } catch {
    return false;
  }
}

function queryAll(
  root: Element | Document,
  selector: string,
  win?: Window | null,
): Element[] {
  try {
    return [...root.querySelectorAll(selector)].filter((element) =>
      isReallyVisible(element, win),
    );
  } catch {
    return [];
  }
}

function queryAllRaw(root: Element | Document, selector: string): Element[] {
  try {
    return [...root.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

function first<T extends Element>(root: ParentNode, selectors: readonly string[]): T | null {
  for (const selector of selectors) {
    try {
      const hit = root.querySelector(selector);
      if (hit) return hit as T;
    } catch {
      // ignore bad selector
    }
  }
  return null;
}

function attr(element: Element | null | undefined, name: string): string {
  return String(element?.getAttribute(name) ?? '').trim();
}

function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element)) : '';
}

function linesOf(element: Element | null | undefined): string[] {
  if (!element) return [];
  return elementText(element)
    .split(/\r?\n/)
    .map((line) => cleanText(line))
    .filter(Boolean);
}

/**
 * 参考音频 URL 发现（对齐 Python `RECORD_ITEMS_JS.audioOf`）：
 * - `.audio-replay` 里的「我的录音」绝不能当成原声；
 * - 只接受 http(s) / data URL；
 * - 优先 `.question-audio` 内的原声，最后回退 `.question-audio.audio-origin[title]`。
 */
function audioUrlOf(root: Element | null | undefined): string {
  if (!root) return '';
  const seen = new Set<Element>();
  const usable: Array<{ element: Element; src: string }> = [];
  for (const node of queryAllRaw(root, 'audio[src], audio[data-src], source[src]')) {
    if (seen.has(node)) continue;
    seen.add(node);
    if (node.closest('.audio-replay')) continue;
    const src = attr(node, 'src') || attr(node, 'data-src') || attr(node, 'title');
    if (!/^(https?:|data:)/i.test(src)) continue;
    usable.push({ element: node, src });
  }
  const origin = usable.find((item) => Boolean(item.element.closest('.question-audio')));
  if (origin) return origin.src;
  if (usable.length) return usable[0].src;
  const originNode = root.querySelector('.question-audio.audio-origin[title]');
  const title = attr(originNode, 'title');
  if (/^(https?:|data:)/i.test(title)) return title;
  return '';
}

/** 字数统计（`0/1000`）绝不能进题干。 */
const WORD_COUNTER_PATTERN = /\b\d{1,5}\s*\/\s*\d{1,5}\b/g;

/** Python `re.sub(r'^\d+[\s.、)]+', '', question_text)`：去掉题号前缀。 */
function stripQuestionNumbering(text: string): string {
  const clean = cleanText(text);
  const stripped = cleanText(clean.replace(/^\d+[\s.、)）\]]+/, ''));
  return stripped || clean;
}

function stripLetter(text: string): string {
  return cleanText(text).replace(/^[A-Za-z][.、)\]:：]\s*/, '').trim();
}

function optionLetterOf(option: Element, index: number): string {
  const label = first(option, [
    '.caption',
    '.option-label',
    '.choice-label',
    'span[class*="index"]',
    '[class*="optionIndex"]',
    '[class*="MultipleChoice--checkbox-opt"]',
  ]);
  const raw = textOf(label).replace(/[.、)\]]/g, '').trim();
  if (/^[A-Za-z]$/.test(raw)) return raw.toUpperCase();
  const explicit = attr(option, 'data-option-value') || attr(option, 'data-letter');
  if (/^[A-Za-z]$/.test(explicit)) return explicit.toUpperCase();
  return String.fromCharCode(65 + index);
}

/**
 * 选项正文：只有「字母 + 标点」前缀才剥掉。
 *
 * P2-7：`.content` 里的 `"A big house"` 是正文的一部分，不能被当成选项字母 `A` 剥成
 * `"big house"`；只有回退到整个元素文本（含 caption）时才允许 `A ` 这种无标点前缀。
 */
function optionTextOf(option: Element, letter: string): string {
  const body = first(option, [
    '.component-htmlview.content',
    'div.html-view[class*="content"]',
    '.html-view',
    '.content',
    '.option-content',
    '.choice-text',
    'p',
  ]);
  const text = textOf(body ?? option);
  if (!text) return '';
  const prefix = body
    ? new RegExp(`^${letter}\\s*[.、)\\]:：]\\s*`, 'i')
    : new RegExp(`^${letter}\\s*[.、)\\]:：]?\\s*`, 'i');
  return cleanText(text.replace(prefix, ''));
}

/** 选中态唯一真源（解析器与执行器共用）：token 安全 class + aria + 后代探针。 */
export function optionSelected(option: Element): boolean {
  const own = classOf(option);
  if (isSelectedCssClasses(own)) return true;
  if (attr(option, 'aria-checked') === 'true' || attr(option, 'aria-selected') === 'true') {
    return true;
  }
  if (option.closest('[aria-checked="true"], [aria-selected="true"]')) return true;
  const checked = option.querySelector('input:checked, [aria-checked="true"]');
  if (checked) return true;
  for (const descendant of queryAllRaw(
    option,
    '[class*="selected" i], [class*="checked" i], [class*="active" i]',
  )) {
    if (isSelectedCssClasses(classOf(descendant))) return true;
  }
  return false;
}

const CHOICE_OPTION_SELECTOR =
  '.option.isNotReview, div.option, .option-wrap .option, .question-common-abs-choice .option, ' +
  '.answer_option, [class*="MultipleChoice--checkbox-item"], ul[class*="single-choice"] li label, ' +
  '[data-option-value]';

function extractOptions(root: Element, win?: Window | null): OptionItem[] {
  let raw = queryAllRaw(root, CHOICE_OPTION_SELECTOR);
  if (raw.length < 2 && isMultipleChoice(root, '', '')) {
    const antWrappers = queryAllRaw(root, '.ant-checkbox-wrapper');
    if (antWrappers.length >= 2) {
      raw = antWrappers;
    } else {
      const roleCheckboxes = queryAllRaw(root, '[role="checkbox"]');
      if (roleCheckboxes.length >= 2) {
        raw = roleCheckboxes;
      }
    }
  }
  const seen = new Set<Element>();
  const options: OptionItem[] = [];
  for (const element of raw) {
    if (seen.has(element)) continue;
    // 只保留最内层 option（避免 .option-wrap .option 与 .option 重复）
    if (raw.some((other) => other !== element && element.contains(other))) continue;
    seen.add(element);
    if (!isReallyVisible(element, win)) continue;
    const letter = optionLetterOf(element, options.length);
    const text = optionTextOf(element, letter);
    if (!text && !letter) continue;
    (element as unknown as { __letter?: string }).__letter = letter;
    options.push({
      letter,
      text,
      element,
      is_selected: optionSelected(element),
    });
  }
  return options;
}

function containerText(root: Element, limit = 6000): string {
  return textOf(root).slice(0, limit);
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fa5]/.test(text);
}

function directionTextOf(doc: Document): string {
  return extractDirectionsFromPage(doc);
}

const LISTENING_KEYWORDS = [
  'listen',
  'audio',
  'hear',
  'conversation',
  'passage',
  'news',
] as const;

/** Python `_is_video_choice_page`：`['watch', 'video', 'clip']` 子串匹配。 */
const VIDEO_KEYWORDS = ['watch', 'video', 'clip'] as const;

/** Python `ListeningFillInStrategy.can_parse` 的媒体提示词（含 `view`）。 */
const LISTENING_FILL_KEYWORDS = [...LISTENING_KEYWORDS, 'talk', 'watch', 'video', 'clip', 'view'] as const;

function includesAny(text: string, keywords: readonly string[]): boolean {
  const lower = String(text ?? '').toLowerCase();
  return keywords.some((keyword) => lower.includes(keyword));
}

/** Python `_is_multiple_choice`（1102-1119）的 1:1 移植。 */
function isMultipleChoice(container: Element, directions: string, title: string): boolean {
  const cls = classOf(container).toLowerCase();
  if (cls.includes('multiplechoice') || cls.includes('multiple-choice')) return true;
  if (
    container.querySelector(
      'input[type="checkbox"], [role="checkbox"], .ant-checkbox-wrapper, .ant-checkbox-group, ' +
        '.multipleChoice, [class*="MultipleChoice"], [class*="multiple-choice"]',
    )
  ) {
    return true;
  }
  const titles = [...container.querySelectorAll('.ques-title')].map((node) => textOf(node));
  const instructions = [directions, title, ...titles].filter(Boolean).join(' ');
  if (/多选/.test(instructions)) return true;
  if (/choose (?:the )?true statements|which statements are true/i.test(instructions)) return true;
  if (
    /(?:choose|select|check|tick|mark)\s+(?:all|two|three|four|five|six|seven|eight|nine|ten|[2-9]|multiple|more than one)\b/i.test(
      instructions,
    )
  ) {
    return true;
  }
  return false;
}

function isListeningDirection(text: string): boolean {
  return includesAny(text, LISTENING_KEYWORDS);
}

function isVideoDirection(text: string): boolean {
  return includesAny(text, VIDEO_KEYWORDS);
}

function isChoiceDirection(text: string): boolean {
  return /\b(?:choose|answer|decide|best answer|true or false|statements)\b/i.test(text);
}

// --------------------------------------------------------------------------- //
// 页面级上下文
// --------------------------------------------------------------------------- //

/**
 * `_extract_directions_from_page` / `MatchingStrategy._page_direction`：
 * 按序尝试四组方向容器（对齐 Python 4102-4114），空文本继续往下找。
 */
export function extractDirectionsFromPage(doc: Document): string {
  const tiers: readonly string[] = [
    '.layout-direction-container .component-htmlview',
    '.layout-direction-container',
    '.abs-direction .content',
    '.abs-direction',
    '.direction-container',
    '[class*="pclayout--direction-con"]',
    '[class*="pclayout--directionPanel"]',
  ];
  for (const selector of tiers) {
    const hits = queryAllRaw(doc, selector);
    const texts = hits.map((hit) => textOf(hit)).filter(Boolean);
    if (texts.length) return cleanText(texts.join(' '));
  }
  return '';
}

/** 阅读材料：`.layout-material-container` / `.material-container` 内的富文本块。 */
export function extractReadingPassages(doc: Document): string {
  const selectors = [
    '.layout-material-container .component-htmlview',
    '.layout-material-container p',
    '.material-container .component-htmlview',
    '.question-common-abs-scoop .component-htmlview',
    '.has-material .component-htmlview',
  ];
  const seen = new Set<Element>();
  const parts: string[] = [];
  for (const selector of selectors) {
    for (const node of queryAllRaw(doc, selector)) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (node.closest('.question-common-abs-reply, .layout-reply-container')) continue;
      const text = textOf(node);
      if (text.length >= 20) parts.push(text);
    }
    if (parts.length) break;
  }
  return cleanText(parts.join('\n')).slice(0, 12000);
}

function decodeAudioName(src: string): string {
  try {
    const url = new URL(src, 'https://ucontent.unipus.cn/');
    const name = url.searchParams.get('name');
    if (name) {
      return decodeURIComponent(name)
        .replace(/\.(wav|mp3|m4a|ogg|flac)$/i, '')
        .replace(/[_+]+/g, ' ')
        .trim();
    }
  } catch {
    // ignore
  }
  const match = /(?:^|[?&])name=([^&#]+)/i.exec(src);
  if (match) {
    try {
      return decodeURIComponent(match[1])
        .replace(/\.(wav|mp3|m4a|ogg|flac)$/i, '')
        .replace(/[_+]+/g, ' ')
        .trim();
    } catch {
      return match[1];
    }
  }
  return '';
}

/** `VOCAB_PAIRS_JS`：Vocabulary 页 → `[英文, 中文]` 列表。 */
export function extractVocabPairsFromPage(doc: Document): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  const rows = queryAllRaw(
    doc,
    '.vocabulary-list li, .vocabulary-item, .vocabulary-row, .record-button-wrap, ' +
      '.vocabulary-wrapper .swiper-slide',
  );
  for (const row of rows) {
    const audio = audioUrlOf(row);
    let english = decodeAudioName(audio);
    const lines = linesOf(row);
    if (!english) {
      english =
        lines.find((line) => /[A-Za-z]{2}/.test(line) && !hasCjk(line) && line.length <= 80) ?? '';
    }
    const chinese =
      lines.find((line) => hasCjk(line) && line.length <= 60) ??
      textOf(row.querySelector('.explanations, .explanation, .chinese, .meaning'));
    const cleanedEnglish = cleanText(english)
      .replace(/\.(wav|mp3|m4a|ogg|flac)$/i, '')
      .trim();
    const cleanedChinese = cleanText(chinese).slice(0, 60);
    if (!cleanedEnglish || !cleanedChinese) continue;
    const key = `${cleanedEnglish}\u0000${cleanedChinese}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([cleanedEnglish, cleanedChinese]);
  }
  return pairs;
}

/**
 * `MatchingStrategy._leading_text`：返回空位前文本、紧贴的首字母 hint、后文前 90 字。
 *
 * P2-6：只沿 `.fe-scoop` 的前/后兄弟节点走，遇到块级祖先（P/DIV/TD/TH/LI/TR/TABLE/
 * SECTION）立即停止。这样 `<td>Name</td><td><span class="fe-scoop"><input></span></td>`
 * 不会把左邻单元格的 `Name` 误当成给定前缀 hint。
 */
export function extractLeadingText(
  inp: Element,
  container?: Element | null,
): { leading: string; hint: string; trailing: string } {
  void container;
  if (!inp) return { leading: '', hint: '', trailing: '' };
  const anchor = inp.closest('.fe-scoop') ?? inp;
  const BLOCK_TAGS = /^(?:P|DIV|TD|TH|LI|TR|TABLE|SECTION)$/;

  const before: string[] = [];
  let previous: Node | null = anchor.previousSibling;
  for (let guard = 0; guard < 12 && previous; guard += 1) {
    if (previous.nodeType === 1) {
      const element = previous as Element;
      if (element.querySelector?.('.fe-scoop')) break;
    }
    before.unshift(previous.textContent ?? '');
    if (previous.nodeType === 1 && BLOCK_TAGS.test((previous as Element).tagName)) break;
    previous = previous.previousSibling;
  }

  const after: string[] = [];
  let next: Node | null = anchor.nextSibling;
  for (let guard = 0; guard < 8 && next; guard += 1) {
    if (next.nodeType === 1) {
      const element = next as Element;
      if (element.querySelector?.('.fe-scoop')) break;
    }
    after.push(next.textContent ?? '');
    if (next.nodeType === 1 && BLOCK_TAGS.test((next as Element).tagName)) break;
    next = next.nextSibling;
  }

  const rawBefore = before.join('');
  let leadingRaw = cleanText(rawBefore);
  let leading = leadingRaw;
  let hint = '';
  const tail = /([A-Za-z]{1,4})$/.exec(leadingRaw);
  if (tail && !/\s$/.test(rawBefore) && !hasCjk(tail[1])) {
    hint = tail[1];
    leading = leadingRaw.slice(0, leadingRaw.length - hint.length).trimEnd();
  }
  leading = leading.slice(-180);
  return {
    leading,
    hint,
    trailing: cleanText(after.join('')).slice(0, 90),
  };
}

/**
 * `MatchingStrategy._clean_statement`（Python 4175-4190）：
 * 去掉重复的选项字母前缀、只保留最后一个题号片段、截尾 200 字。
 */
export function cleanMatchingStatement(segment: string): string {
  let text = cleanText(segment);
  if (!text) return '';
  text = text.replace(/^(?:[A-H]\s*){2,}/, '').trim();
  // 用 lookahead 切片，保留最后一个「1. / 2、/ 3)」之后的正文。
  const parts = text
    .split(/(?=(?<!\d)\d{1,2}\s*[.、)）]\s*)/)
    .map((part) => cleanText(part))
    .filter(Boolean);
  if (parts.length) text = parts[parts.length - 1];
  text = text.replace(/^\d{1,2}\s*[.、)）]\s*/, '').trim();
  return text.slice(-200);
}

const CLOZE_DROPDOWN_PLACEHOLDER = '点击选择';

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = cleanText(value);
    if (!text || text === CLOZE_DROPDOWN_PLACEHOLDER || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/** `DropdownSelectStrategy._cloze_material`：把「点击选择」占位换成 ` ____ `。 */
export function clozeMaterial(container: Element): string {
  try {
    const clone = container.cloneNode(true) as Element;
    const doc = container.ownerDocument;
    const NodeFilterCtor =
      doc.defaultView?.NodeFilter ?? (typeof NodeFilter !== 'undefined' ? NodeFilter : null);
    if (NodeFilterCtor) {
      const walker = doc.createTreeWalker(clone, NodeFilterCtor.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        if ((node.nodeValue ?? '').trim() === CLOZE_DROPDOWN_PLACEHOLDER) {
          node.nodeValue = ' ____ ';
        }
        node = walker.nextNode();
      }
    } else {
      clone.textContent = (clone.textContent ?? '').split(CLOZE_DROPDOWN_PLACEHOLDER).join(' ____ ');
    }
    return cleanText(clone.textContent ?? '');
  } catch {
    return '';
  }
}

function replaceTriggerWithBlank(root: Element, trigger: Element): string {
  try {
    const clone = root.cloneNode(true) as Element;
    const label = textOf(trigger);
    const doc = root.ownerDocument;
    const NodeFilterCtor =
      doc.defaultView?.NodeFilter ?? (typeof NodeFilter !== 'undefined' ? NodeFilter : null);
    if (NodeFilterCtor) {
      const walker = doc.createTreeWalker(clone, NodeFilterCtor.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        const value = cleanText(node.nodeValue);
        if (value === CLOZE_DROPDOWN_PLACEHOLDER || (label && value === label)) {
          node.nodeValue = ' ____ ';
          break;
        }
        node = walker.nextNode();
      }
    }
    return cleanText(clone.textContent ?? '');
  } catch {
    return '';
  }
}

/**
 * `DropdownSelectStrategy._peek_dropdown_options`：没有静态候选时点开弹层读一次。
 *
 * 解析器是同步的，这里只能做同步尽力而为：点击 trigger → 读已渲染的可见候选 →
 * Escape（必要时二次点击）关闭。测试 / 同步渲染的组件可以完整验证这条路径。
 */
export function peekDropdownOptions(trigger: Element, win?: Window | null): string[] {
  if (!trigger) return [];
  const doc = trigger.ownerDocument;
  const clickTarget =
    trigger.querySelector('.ant-dropdown-trigger, .ant-select-selector, [role="combobox"]') ??
    trigger;
  const optionNodes = (): Element[] =>
    queryAll(
      doc,
      '.ant-select-item-option, .ant-dropdown-menu-item, [role="option"], li[class*="option"]',
      win,
    );
  const read = (): string[] => dedupeStrings(optionNodes().map((node) => textOf(node)));
  try {
    const existing = read();
    if (existing.length) return existing;
    const beforeCount = optionNodes().length;
    if (!safeClick(clickTarget, win)) jsMouseClick(clickTarget, win);
    const nodesAfter = optionNodes();
    const options = dedupeStrings(nodesAfter.map((node) => textOf(node)));
    try {
      const view = doc.defaultView;
      const KeyboardEventCtor = view?.KeyboardEvent ?? KeyboardEvent;
      if (typeof KeyboardEventCtor === 'function') {
        clickTarget.dispatchEvent(
          new KeyboardEventCtor('keydown', {
            key: 'Escape',
            code: 'Escape',
            bubbles: true,
          }),
        );
      }
    } catch {
      // Escape 只用于关闭弹层，失败不影响候选读取
    }
    // Ant Design Dropdown 等组件可能不响应派发在 trigger 上的 Escape；若本次打开了新弹层且仍可见，再点一次收起
    if (nodesAfter.length > beforeCount && optionNodes().length > beforeCount) {
      if (!safeClick(clickTarget, win)) jsMouseClick(clickTarget, win);
    }
    return options;
  } catch {
    return [];
  }
}

// --------------------------------------------------------------------------- //
// Parser
// --------------------------------------------------------------------------- //

export type SolverLogLike =
  | ((message: string) => void)
  | { log(message: string): unknown };

function loggerOf(
  log?: (message: string) => void,
  logger?: SolverLogLike | null,
): (message: string) => void {
  if (log) return log;
  if (typeof logger === 'function') return logger;
  if (logger && typeof logger.log === 'function') return (message) => logger.log(message);
  return () => undefined;
}

export interface V2ParserOptions {
  log?: (message: string) => void;
  logger?: SolverLogLike | null;
  doc?: Document | null;
  win?: Window | null;
  signal?: AbortSignal;
}

type ParseResult = Question | Question[] | null;

const FILL_INPUT_FAMILIES: readonly string[] = [
  'input.fill-blank--bc-input-DelG1',
  '.fe-scoop input:not([type="hidden"])',
  '.comp-abs-input input',
  '.blankinput',
  'input[type="text"]',
  'input:not([type])',
];

const FILL_INPUT_SELECTOR = FILL_INPUT_FAMILIES.join(', ');

const FILL_TEXTAREA_SELECTOR = [
  'textarea.question-textarea-content',
  'textarea.question-inputbox-input',
  'textarea.scoopFill_textarea',
  'textarea',
].join(', ');

const RECORD_BUTTON_SELECTOR = [
  '.record-icon.button-record',
  '.button-record',
  '.oral-record-btn',
  '.record-btn',
  '.record-button',
  '[class*="record"][class*="btn"]',
].join(', ');

const VIDEO_CONTROL_SELECTOR = [
  'textarea',
  'input:not([type="hidden"]):not([type="range"])',
  'select',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '.question-inputbox',
  '.question-inputbox [contenteditable="true"]',
  '.question-common-abs-reply [contenteditable="true"]',
  '.layout-reply-container [contenteditable="true"]',
  '.fe-scoop',
  '.scoop-select-wrapper',
  '.question-common-abs-choice',
  '.question-common-abs-banked-cloze',
  '.question-common-abs-fill',
  '.question-common-abs-dropdown',
  '.option',
  '.option-wrap',
  '.option-wrapper',
  '.answer_option',
  '[data-option-value]',
  '.banked-options',
  '.ant-radio-wrapper',
  '.ant-checkbox-wrapper',
  'ul[class*="single-choice"]',
  '[class*="MultipleChoice--"]',
  '[class*="sequence-pc--sequence-container"]',
  '[class*="sequence-pc-card--item"]',
  '.oral-paragraph-container',
  '.oral-study-sentence',
].join(', ');

const AUDIO_ONLY_ACK_SELECTOR = [
  'video',
  'textarea',
  'input:not([type="hidden"])',
  '.fe-scoop',
  '.question-common-abs-choice',
  '.option',
  '.option-wrap',
  '.ant-radio-wrapper',
  '.ant-checkbox-wrapper',
  '.oral-paragraph-container',
  '.oral-study-sentence',
].join(', ');

const INTERACTIVE_SELECTOR = [
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '[role="radio"]',
  '[role="checkbox"]',
].join(', ');

/** Python `ANSWER_WIDGET_SELECTORS`：判断页面是否真的存在可见作答控件。 */
export const ANSWER_WIDGET_SELECTORS: readonly string[] = [
  '.question-common-abs-choice',
  '.option-wrapper .option',
  '.option-wrap',
  '.banked-options',
  '.fe-scoop',
  '.question-common-abs-scoop',
  '.comp-abs-input input',
  '.question-inputbox',
  '.question-common-abs-reply',
  '.question-common-abs-textmatch .input-wrapper',
  '.record-icon.button-record',
  '.button-record',
  '.blank-item',
  '[class*="cloze"]',
  '[class*="fill-blank"]',
  'input[type="text"]',
  'input[type="radio"]',
  'input[type="checkbox"]',
  '.ant-radio-wrapper',
  '.ant-checkbox-wrapper',
  '[role="radio"]',
  '[role="checkbox"]',
  '[class*="MultipleChoice--"]',
  'textarea',
  'select',
  '[contenteditable="true"]',
  // 量表评分 / 滑块自我评估（无原生 input，只能按容器识别）
  '.pc-question-evaluation',
  '.evaluation-slider-reply-component-wrapper_option_item',
];

/** 仍在加载的骨架屏 / 转圈：命中则绝不能当成「纯展示页」跳过。 */
const LOADING_INDICATOR_SELECTOR =
  '.ant-spin-spinning, [aria-busy="true"], #root-loading';

/** 纯展示（导语 / 名言 / 阅读）页可能用的内容容器。 */
const DISPLAY_CONTAINER_SELECTOR =
  '.layoutBody-container, .layout-container, .question-common-course-page, .component-htmlview, ' +
  '[class*="pclayout--main-"], [class*="pclayout--flowLayoutScroll"], .html-view';

function isInteractionVisible(element: Element, win?: Window | null): boolean {
  if (!isReallyVisible(element, win)) return false;
  if (element.closest('.popupBox, .questionReplyBox, .video-popup')) return false;
  return true;
}

function sortInputs(inputs: Element[]): Element[] {
  // P2-1：`data-scoop-index` 缺失 / 空串必须记为 `NaN`（`Number('')` 是 0，会把
  // 未带索引的空强行排到最前），保持 DOM 顺序兜底（与 Python 一致）。
  const scoopIndex = (element: Element | null): number => {
    const raw = element?.getAttribute('data-scoop-index');
    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    if (!text) return Number.NaN;
    const value = Number(text);
    return Number.isFinite(value) ? value : Number.NaN;
  };
  return [...inputs].sort((left, right) => {
    const leftScoop = left.closest('[data-scoop-index]');
    const rightScoop = right.closest('[data-scoop-index]');
    const leftIndex = scoopIndex(leftScoop);
    const rightIndex = scoopIndex(rightScoop);
    if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex) && leftIndex !== rightIndex) {
      return leftIndex - rightIndex;
    }
    return 0;
  });
}

/** 空位在文档顺序上的下一个空位边界（下一个 input / `.fe-scoop` / `[data-scoop-index]`）。 */
function nextBlankBoundary(inp: Element, block: Element): Element | null {
  let candidates: Element[] = [];
  try {
    candidates = [...block.querySelectorAll('input, .fe-scoop, [data-scoop-index]')].filter(
      (candidate) =>
        candidate !== inp &&
        !candidate.contains(inp) &&
        Boolean(inp.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
  } catch {
    return null;
  }
  if (!candidates.length) return null;
  // 取最外层那个（`.fe-scoop` 优先于它内部的 input，`[data-scoop-index]` 优先于 scoop）
  return (
    candidates.find(
      (candidate) =>
        !candidates.some((other) => other !== candidate && other.contains(candidate)),
    ) ?? candidates[0]
  );
}

export function blankContext(inp: Element): { left: string; right: string; sentence: string } {
  const block = inp.closest('td, p, li, div') ?? inp.parentElement;
  if (!block) return { left: '', right: '', sentence: '' };
  const before: string[] = [];
  const after: string[] = [];
  // P1-8：`closest('div')` 经常是整段甚至整个 `.layoutBody-container`，若不限边界，
  // `right_context` 会跨过后面的空位，把后续空的中文括注错配给当前空。
  const boundary = nextBlankBoundary(inp, block);
  const doc = block.ownerDocument;
  const NodeFilterCtor =
    doc.defaultView?.NodeFilter ?? (typeof NodeFilter !== 'undefined' ? NodeFilter : null);
  if (NodeFilterCtor) {
    try {
      const walker = doc.createTreeWalker(block, NodeFilterCtor.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        const text = node.nodeValue ?? '';
        if (text.trim()) {
          let position = 0;
          try {
            position = inp.compareDocumentPosition(node);
          } catch {
            position = 0;
          }
          if (position & Node.DOCUMENT_POSITION_PRECEDING) {
            before.push(text);
          } else {
            if (boundary) {
              let reached = false;
              try {
                reached =
                  boundary === node ||
                  boundary.contains(node) ||
                  Boolean(
                    boundary.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
                  );
              } catch {
                reached = false;
              }
              if (reached) break;
            }
            after.push(text);
          }
        }
        node = walker.nextNode();
      }
    } catch {
      // ignore
    }
  }
  const left = cleanText(before.join(' ')).slice(-180);
  const right = cleanText(after.join(' ')).slice(0, 90);
  const sentence = cleanText(`${textOf(block).replace(/_{2,}/g, ' ____ ')}`);
  return { left, right, sentence };
}

function rowLabel(inp: Element): string {
  const row = inp.closest('tr');
  if (!row) return '';
  const cell = row.querySelector('td, th');
  const text = textOf(cell);
  const sentence = textOf(inp.closest('td, p, div'));
  if (!text || text === sentence) return '';
  return text;
}

export class V2QuestionParser {
  incomplete = false;
  lastError = '';
  readonly log: (message: string) => void;
  readonly win: Window | null;
  readonly doc: Document | null;
  readonly signal?: AbortSignal;
  /** B-12：每个 dropdown trigger 只同步 peek 一次，避免反复点击弹层。 */
  private readonly _peekedDropdownTriggers = new WeakSet<Element>();

  constructor(options: V2ParserOptions = {}) {
    this.log = loggerOf(options.log, options.logger);
    this.win = options.win ?? null;
    this.doc = options.doc ?? null;
    this.signal = options.signal;
  }

  private _doc(doc?: Document | null): Document | null {
    return doc ?? this.doc ?? resolveDocument(null, this.win);
  }

  private _markIncomplete(message: string): void {
    this.incomplete = true;
    this.lastError = message;
    this.log(`  解析不完整：${message}`);
  }

  private _visible(root: Element | Document, selector: string): Element[] {
    return queryAll(root, selector, this.win);
  }

  /** §3.0 的 15 步容器发现，命中即返回该层结果。 */
  findContainers(doc?: Document | null): Element[] {
    const target = this._doc(doc);
    if (!target) return [];
    const containers: Element[][] = [];

    // 1. 角色扮演
    containers.push([
      ...queryAll(target, '.layoutBody-container', this.win).filter((element) =>
        element.querySelector('.role-play-wrapper'),
      ),
      ...queryAll(target, '[class*="role-play--role-play-container"]', this.win),
    ]);
    // 2. 词汇跟读
    containers.push(queryAll(target, '.vocabulary-wrapper', this.win));
    // 3. 段落朗读
    containers.push(
      queryAll(target, '.p-oral-aloud', this.win).filter((element) =>
        element.querySelector('.p-oral-aloud-button'),
      ),
    );
    // 4. 视频配音
    containers.push(queryAll(target, '.question-video-dub-pc', this.win));
    // 5. 录音题容器
    containers.push(this._findRecordContainers(target));
    // 6. 自评清单（got it + table + border icon，或新版 exit-ticket-pc）—— 必须带边框图标，否则会把
    //    普通表格 / 排序题提前吞进 tier 6，导致 tier 11 永远不可达。
    containers.push([
      ...queryAll(target, '.layoutBody-container', this.win).filter((element) =>
        this._looksLikeSelfCheck(element),
      ),
      ...queryAll(target, '[data-btntype="exitTicket"]', this.win),
    ]);
    // 7. 量表评分 / 滑块自我评估（`.pc-question-evaluation`）
    containers.push(queryAll(target, '.pc-question-evaluation', this.win));
    // 8. 阅读问答
    containers.push(this._findReadingQuestionContainers(target));
    // 8. 排序
    containers.push(
      queryAll(target, '.question-common-abs-reply', this.win).filter((element) =>
        element.querySelector('.sequence-view, .sortable-list-wrapper'),
      ),
    );
    // 9. 独立选择题（全页 `.question-common-abs-reply > .question-common-abs-choice` ≥ 2，
    //    对齐 Python `1422-1440`；单个 reply 内嵌多 choice 时退回 choice 列表）
    const allChoiceNodes = queryAll(
      target,
      '.question-common-abs-reply > .question-common-abs-choice, ' +
        '.question-common-abs-reply > .question-common-abs-banked-cloze',
      this.win,
    );
    if (allChoiceNodes.length >= 2) {
      const parentReplies: Element[] = [];
      for (const choice of allChoiceNodes) {
        const parent = choice.parentElement;
        if (
          parent &&
          matchesAny(parent, '.question-common-abs-reply') &&
          !parentReplies.includes(parent)
        ) {
          parentReplies.push(parent);
        }
      }
      containers.push(parentReplies.length >= 2 ? parentReplies : allChoiceNodes);
    }
    // 10. 选词填空：优先带材料 + 回复的外层容器，空了才放宽
    const bankedTier = (selector: string): Element[] =>
      queryAll(target, selector, this.win).filter(
        (element) =>
          Boolean(element.querySelector('.option-wrapper .option, .banked-options .option')) &&
          Boolean(element.querySelector('.fe-scoop, .comp-abs-input input')),
      );
    let tier10 = bankedTier('.layoutBody-container.has-material.has-reply');
    if (!tier10.length) tier10 = bankedTier('.layoutBody-container');
    containers.push(tier10);
    // 11. vocabulary self-check ticket
    containers.push(
      queryAll(target, '.layoutBody-container, .ticket-view', this.win).filter(
        (element) =>
          element.querySelector('.ticket-view table, .ant-table-tbody') &&
          /got it/i.test(textOf(element)),
      ),
    );
    // 12. 纯视频（必须排除所有可见作答控件，包括新版多选/单选/复选框；
    //     注意 `.video-js` / `.question-video-player` 内部控条节点不应误算作题目控件）
    const pageWidgets = queryAll(target, VIDEO_CONTROL_SELECTOR, this.win).filter(
      (widget) =>
        !widget.closest(
          '.popupBox, .questionReplyBox, .video-popup, .video-js, .vjs-control-bar, ' +
            '.question-video-player, header, nav, .headerbar',
        ),
    );
    const videoTier =
      pageWidgets.length > 0
        ? []
        : queryAll(
            target,
            '.layoutBody-container, .question-video-point-read, .video-box, .video-js, ' +
              '.question-video-player',
            this.win,
          ).filter((element) => Boolean(element.querySelector('video, .video-js, .question-video-player')));
    // 只保留最外层容器（`.video-box` 嵌在 `.layoutBody-container` 时不要重复解析）
    containers.push(
      videoTier.filter(
        (element) =>
          !videoTier.some((other) => other !== element && other.contains(element)),
      ),
    );
    // 13. layout-container 含可见作答控件（含「点击选择」自定义 dropdown trigger；
    //     若内含多道独立 CSS Modules 子题块，则让位给 Tier 16 按题拆分）
    containers.push(
      queryAll(target, '.layout-container', this.win).filter(
        (element) =>
          queryAll(element, '[class*="questions--question"]', this.win).length < 2 &&
          (pageWidgets.some((widget) => element.contains(widget)) ||
            this._hasClozeDropdownPlaceholder(element)),
      ),
    );
    // 14. 兜底容器（当整页其他区存在可见作答控件时，纯视频壳不应抢占 Tier 14 导致后续 Tier 16 被屏蔽）
    const tier14 = queryAll(
      target,
      '.layoutBody-container, .layout-reply-container, .reply-wrap',
      this.win,
    );
    containers.push(
      pageWidgets.length > 0
        ? tier14.filter((element) => pageWidgets.some((widget) => element.contains(widget)))
        : tier14,
    );
    // 15. reply 内含 textarea / fe-scoop input
    containers.push(
      queryAll(target, '.question-common-abs-reply', this.win).filter(
        (element) => element.querySelector('textarea, .fe-scoop input'),
      ),
    );
    // 16. CSS Modules 题面容器（如 `questions--question-*` / `questions--questionDefault-*` / `pclayout--main-*` 内含 textarea、填空 input 或单选/多选）
    const cssModuleContainers = queryAll(
      target,
      '[class*="questions--question"], .questions, [class*="pclayout--main-"]',
      this.win,
    ).filter((element) => {
      if (element.querySelector(FILL_TEXTAREA_SELECTOR)) return true;
      if (
        element.querySelector(
          'input[type="radio"], input[type="checkbox"], [role="checkbox"], [role="radio"], ' +
            '.ant-checkbox-wrapper, .ant-radio-wrapper, ul[class*="single-choice"], [class*="MultipleChoice--"]',
        )
      ) {
        return true;
      }
      const inputs = queryAll(element, FILL_INPUT_SELECTOR, this.win);
      return inputs.some((inp) => !inp.closest('.video-js, .popupBox'));
    });
    containers.push(
      cssModuleContainers.filter(
        (element) =>
          !cssModuleContainers.some((other) => other !== element && element.contains(other)),
      ),
    );
    // 16b. 独立挂载的 CSS Modules 多选 / AntD 复选组兜底（排除单项 option 节点，保留最外层容器）
    const standaloneMultipleChoice = queryAll(
      target,
      '[class*="MultipleChoice--"], .ant-checkbox-group',
      this.win,
    ).filter(
      (element) =>
        !/checkbox-item|checkbox-opt/i.test(classOf(element)) &&
        queryAll(
          element,
          '[class*="MultipleChoice--checkbox-item"], .ant-checkbox-wrapper, [role="checkbox"]',
          this.win,
        ).length >= 2,
    );
    containers.push(
      standaloneMultipleChoice.filter(
        (element) =>
          !standaloneMultipleChoice.some((other) => other !== element && other.contains(element)),
      ),
    );

    // 17. 独立挂载的单词闪卡容器（如 `#main-top` 内的 `.vocaluarContaner`）
    containers.push(
      queryAll(
        target,
        '.vocaluarContaner, .vocContainer, .vocabulary-flashcard, .flashcard-container',
        this.win,
      ),
    );

    // 18. iTest 单元测试（uexercise.unipus.cn / `.itest-section`）
    containers.push(
      queryAll(target, '.itest-section .itest-ques-set .css-danxuan.row', this.win),
    );

    for (const tier of containers) {
      const unique: Element[] = [];
      const seen = new Set<Element>();
      for (const element of tier) {
        if (seen.has(element)) continue;
        seen.add(element);
        unique.push(element);
      }
      if (unique.length) return unique;
    }
    return [];
  }

  private _findRecordContainers(doc: Document): Element[] {
    const out: Element[] = [];
    const seen = new Set<Element>();
    for (const button of queryAll(doc, RECORD_BUTTON_SELECTOR, this.win)) {
      let node: Element | null = button.closest(
        '.oral-study-sentence, .oral-paragraph-container, .p-oral-personal-state, .dialog-follow-question-wrapper, .question-video-dub-pc .question-common-abs-reply > .item',
      ) ?? button;
      let depth = 0;
      while (node && depth < 10) {
        const cls = classOf(node);
        if (
          /oral-study-sentence|oral-paragraph-container|p-oral-personal-state|record-button-group|dialog-follow-question-wrapper|layoutBody-container|question-video-dub-pc/.test(
            cls,
          ) ||
          cls.includes('question-')
        ) {
          if (!seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
          break;
        }
        node = node.parentElement;
        depth += 1;
      }
    }
    return out;
  }

  private _looksLikeSelfCheck(element: Element): boolean {
    return (
      Boolean(element.querySelector('.ticket-view table, .ant-table-tbody')) &&
      /got it/i.test(textOf(element)) &&
      Boolean(element.querySelector('.anticon-border, [aria-label="border"]'))
    );
  }

  /** 「点击选择」文本向上 4 层找自定义 dropdown trigger（含 `div[tabindex]`）。 */
  private _hasClozeDropdownPlaceholder(container: Element): boolean {
    for (const node of queryAllRaw(container, 'span, div, p')) {
      if (!textOf(node).includes(CLOZE_DROPDOWN_PLACEHOLDER)) continue;
      let current: Element | null = node;
      let depth = 0;
      while (current && depth < 4) {
        if (
          matchesAny(current, '.scoop-select-wrapper, [role="combobox"], .ant-select') ||
          current.tagName === 'SELECT' ||
          (current as HTMLElement).hasAttribute('tabindex')
        ) {
          return true;
        }
        current = current.parentElement;
        depth += 1;
      }
    }
    return false;
  }

  private _findReadingQuestionContainers(doc: Document): Element[] {
    const directions = extractDirectionsFromPage(doc).toLowerCase();
    if (!/answer|question|according to|translate/.test(directions)) return [];
    for (const body of queryAll(
      doc,
      '.layoutBody-container.has-material.has-reply, .layoutBody-container.has-reply',
      this.win,
    )) {
      if (body.querySelector('.fe-scoop')) continue;
      if (body.querySelector('.option-wrapper, .banked-options')) continue;
      // 对齐 Python `_find_reading_question_containers`：返回**每个**独立的
      // `.question-common-abs-reply`（而不是外层 `.layoutBody-container`），
      // 否则 8 道阅读问答会被当成 1 道题共享同一份题干。
      const replies = [...body.querySelectorAll('.question-common-abs-reply')].filter(
        (reply) =>
          isReallyVisible(reply, this.win) && Boolean(reply.querySelector('.question-inputbox')),
      );
      if (replies.length >= 2) return replies;
    }
    return [];
  }

  // ------------------------------------------------------------------------- //
  // 策略链
  // ------------------------------------------------------------------------- //

  private _parseRolePlay(container: Element): ParseResult {
    const cssRoot = matchesAny(container, '[class*="role-play--role-play-container"]')
      ? container
      : container.querySelector('[class*="role-play--role-play-container"]');
    if (cssRoot && !container.querySelector('.role-play-wrapper')) {
      const players = cssRoot.querySelector('[class*="role-play--players-container"]');
      if (players) {
        const items: RecordItem[] = [];
        for (const row of queryAllRaw(players, 'li[class*="role-play--item"]')) {
          const role = textOf(row.querySelector('.js-role, [class*="role-play--role-"]'));
          const line =
            textOf(row.querySelector('.js-text, [class*="role-play--text"]')) || textOf(row);
          items.push({
            text: role ? `${role}: ${line}` : line,
            lines: [line].filter(Boolean),
            url: audioUrlOf(row),
            role_play: true,
          });
        }
        return {
          number: 0,
          text: textOf(cssRoot).slice(0, 900) || '角色扮演',
          q_type: QuestionType.RECORD,
          element: container,
          group: players,
          record_items: items,
          needs_speech_script: false,
          blank_count: 1,
        };
      }
      const roleItems = queryAllRaw(cssRoot, 'li[class*="role-play--roleLi"]');
      if (roleItems.length) {
        const options: OptionItem[] = roleItems.map((li, index) => {
          const radio = li.querySelector('input[type="radio"]');
          const name =
            textOf(li.querySelector('[class*="role-play--roleName"]')) ||
            attr(radio, 'value') ||
            textOf(li);
          return {
            letter: String.fromCharCode(65 + index),
            text: name,
            element: radio ?? li,
            is_selected: Boolean((radio as HTMLInputElement | null)?.checked),
          };
        });
        const directions = directionTextOf(container.ownerDocument);
        const stepTip = textOf(cssRoot.querySelector('[class*="role-play--chooseRoleTip"]'));
        return {
          number: 0,
          text: [directions, stepTip].filter(Boolean).join('\n') || 'Choose a role',
          q_type: QuestionType.SINGLE_CHOICE,
          element: container,
          options,
          blank_count: 1,
        };
      }
    }

    const wrapper = matchesAny(container, '.role-play-wrapper')
      ? container
      : container.querySelector('.role-play-wrapper');
    if (!wrapper) return null;
    const items: RecordItem[] = [];
    for (const row of queryAllRaw(
      wrapper,
      '.role-play-quiz .list-item-review, .role-reply .list-item-review',
    )) {
      items.push({
        text: textOf(row.querySelector('.component-htmlview')) || textOf(row),
        lines: linesOf(row).slice(0, 4),
        url: audioUrlOf(row),
        role_play: true,
      });
    }
    if (!items.length) {
      // Step 1（尚未选角色）时 `.list-item-review` 尚未挂载；补占位项确保
      // skip_record_mode / 自提交判定 / 官方答案对齐均能识别为角色扮演题。
      items.push({
        text: '角色扮演',
        role_play: true,
      });
    }
    return {
      number: 0,
      text: textOf(container).slice(0, 900) || '角色扮演',
      q_type: QuestionType.RECORD,
      element: container,
      group: wrapper,
      record_items: items,
      needs_speech_script: false,
      blank_count: 1,
    };
  }

  private _parseParagraphMatching(container: Element): ParseResult {
    const inputs = this._visible(container, '.question-common-abs-textmatch .input-wrapper input.textbox');
    if (inputs.length < 2) return null;
    const statements: BlankItem[] = inputs.map((inp, index) => ({
      index,
      statement:
        textOf(inp.closest('.input-wrapper')?.querySelector('.component-htmlview')) ||
        textOf(inp.closest('.input-wrapper')),
    }));
    const letters: string[] = [];
    const material =
      container.querySelector('.layout-material-container') ??
      container.ownerDocument.querySelector('.layout-material-container');
    if (material) {
      for (const item of material.querySelectorAll('ol > li')) {
        const letter = String.fromCharCode(65 + letters.length);
        letters.push(letter);
        statements.push({ index: statements.length, statement: textOf(item) });
      }
    }
    const passage = cleanText(
      [...(material?.querySelectorAll('.component-htmlview > p') ?? [])]
        .map((node) => textOf(node))
        .join('\n'),
    );
    return {
      number: 0,
      text: cleanText(
        `${passage}\n${letters.map((letter, index) => `${letter}. ${statements[inputs.length + index]?.statement ?? ''}`).join('\n')}`,
      ).slice(0, 12000),
      q_type: QuestionType.PARAGRAPH_MATCH,
      element: container,
      inputs,
      blank_count: inputs.length,
      banked_blanks: statements.slice(0, inputs.length),
      banked_options: letters,
      directions: directionTextOf(container.ownerDocument),
    };
  }

  private _parseVocabularyReadAloud(container: Element): ParseResult {
    const wrapper = matchesAny(container, '.vocabulary-wrapper')
      ? container
      : container.querySelector('.vocabulary-wrapper');
    if (!wrapper) return null;
    const cards = queryAllRaw(
      wrapper,
      '.swiper-slide-active, .swiper-vocabulary-slide, .swiper-slide',
    ).filter((card) => !card.classList.contains('swiper-slide-duplicate'));
    const ratioSpans = wrapper.querySelectorAll('.progressBar .ratio span');
    const vocabIndex =
      ratioSpans.length >= 2 ? Number.parseInt(textOf(ratioSpans[0]), 10) || 0 : 0;
    const vocabTotal =
      ratioSpans.length >= 2
        ? Number.parseInt(textOf(ratioSpans[1]).replace(/[^0-9]/g, ''), 10) || 0
        : 0;
    const slideCount = wrapper.querySelectorAll(
      '.swiper-slide:not(.swiper-slide-duplicate)',
    ).length;
    const items: RecordItem[] = cards.map((card) => ({
      text: cleanText(
        `${textOf(card.querySelector('.vocWord .component-htmlview'))} ${textOf(
          card.querySelector('.explanations'),
        )}`,
      ),
      url: audioUrlOf(card.querySelector('.soundWrap') ?? card),
      vocab: true,
      group_type: 'vocabulary_group',
    }));
    if (!items.length) {
      items.push({ text: textOf(wrapper), vocab: true, group_type: 'vocabulary_group' });
    }
    // 卡片总数/当前进度全部落在第一张（求解器只读 record_items[0]）
    items[0].vocab_index = vocabIndex;
    items[0].vocab_total = vocabTotal;
    items[0].slideCount = slideCount;
    return {
      number: 0,
      text: textOf(wrapper).slice(0, 900) || '词汇跟读',
      q_type: QuestionType.RECORD,
      element: container,
      group: wrapper,
      record_items: items,
      needs_speech_script: false,
      blank_count: 1,
    };
  }

  private _parseOralAloud(container: Element): ParseResult {
    const root = matchesAny(container, '.p-oral-aloud')
      ? container
      : container.querySelector('.p-oral-aloud');
    if (!root || !root.querySelector('.p-oral-aloud-button')) return null;
    const sentences = queryAllRaw(root, '.p-oral-aloud-sentence .component-htmlview')
      .map((node) => textOf(node))
      .filter((text) => text.length > 40);
    return {
      number: 0,
      text: cleanText(sentences.join(' ')).slice(0, 900) || textOf(root).slice(0, 900),
      q_type: QuestionType.ORAL_ALOUD,
      element: container,
      group: root,
      record_items: sentences.length
        ? sentences.map((text) => ({ text }))
        : [{ text: textOf(root) }],
      needs_speech_script: false,
      blank_count: 1,
    };
  }

  private _parseVideoDub(container: Element): ParseResult {
    const root = matchesAny(container, '.question-video-dub-pc')
      ? container
      : container.querySelector('.question-video-dub-pc');
    if (!root) return null;
    const items: RecordItem[] = [...root.querySelectorAll('.question-common-abs-reply > .item')].map(
      (item, index) => ({
        text: textOf(item.querySelector('.component-htmlview')) || textOf(item),
        url: audioUrlOf(item),
        lines: linesOf(item).slice(0, 4),
        row_index: index,
      }),
    );
    return {
      number: 0,
      text: textOf(root).slice(0, 900) || '视频配音',
      q_type: QuestionType.RECORD,
      element: container,
      group: root,
      record_items: items.length ? items : [{ text: textOf(root), row_index: 0 }],
      // B-4：只有「既无原声又无台词」才需要 AI 写稿
      needs_speech_script: (items.length ? items : [{ text: textOf(root) }]).some(
        (item) => !String(item.url ?? '').trim() && !String(item.text ?? '').trim(),
      ),
      blank_count: 1,
    };
  }

  private _parseVideo(container: Element): ParseResult {
    if (!container.querySelector('video, .video-js, .video-box, .question-video-player')) return null;
    const controls = [...container.querySelectorAll(VIDEO_CONTROL_SELECTOR)].filter(
      (element) =>
        isInteractionVisible(element, this.win) &&
        !element.closest('.popupBox, .questionReplyBox, .video-popup, .video-js, .question-video-player') &&
        element.tagName !== 'VIDEO',
    );
    if (controls.length) return null;
    const video = container.querySelector('video');
    const rawSrc =
      String(video?.getAttribute('src') ?? '') ||
      String((video as unknown as { currentSrc?: unknown } | null)?.currentSrc ?? '');
    const normalizedSrc = rawSrc.split('#')[0].trim();
    const label =
      textOf(container.querySelector('.text-material-wrapper')) ||
      directionTextOf(container.ownerDocument) ||
      '视频观看页面';
    const text = (normalizedSrc ? `${label} | ${normalizedSrc}` : label).slice(0, 900);
    return {
      number: 0,
      text,
      q_type: QuestionType.VIDEO,
      element: container,
      blank_count: 0,
      directions: directionTextOf(container.ownerDocument),
    };
  }

  private _parseAudio(container: Element): ParseResult {
    if (container.querySelector('video')) return null;
    if (container.querySelector(AUDIO_ONLY_ACK_SELECTOR)) return null;
    if (container.querySelector(RECORD_BUTTON_SELECTOR)) return null;
    const audio = container.querySelector(
      'audio[src]:not([src=""]), audio source[src], audio[data-src]',
    );
    if (!audio) return null;
    return {
      number: 0,
      text: textOf(container).slice(0, 900),
      q_type: QuestionType.AUDIO,
      element: container,
      blank_count: 0,
      directions: directionTextOf(container.ownerDocument),
    };
  }

  private _isDiscussionBoard(doc: Document): boolean {
    const markers = [
      '.discussion-course-page-sdk',
      '.discussion-title',
      '.discussion-view',
      '.ds-discussion-bottom-textArea-container',
      '.ds-discussion-bottom',
      '.discussion-cloud-recordList',
      '.uai-bbs-ant-input-textarea',
    ];
    return markers.reduce((count, selector) => count + (doc.querySelector(selector) ? 1 : 0), 0) >= 2;
  }

  private _parseDiscussionBoard(container: Element): ParseResult {
    if (!this._isDiscussionBoard(container.ownerDocument)) return null;
    return this._buildDiscussionBoard(container);
  }

  /** 页级讨论板：整页只产出 1 道题，避免多个 layout 容器重复发帖。 */
  private _parseDiscussionBoardPage(doc: Document): ParseResult {
    if (!this._isDiscussionBoard(doc)) return null;
    const element =
      doc.querySelector('.discussion-course-page-sdk, .discussion-title')?.closest(
        '.layout-container, .layoutBody-container',
      ) ?? doc.body;
    return this._buildDiscussionBoard(element ?? doc.body, doc);
  }

  private _buildDiscussionBoard(container: Element, docArg?: Document): Question {
    const doc = docArg ?? container.ownerDocument;
    const textarea = first<HTMLTextAreaElement>(doc, [
      '.ds-discussion-bottom textarea.uai-bbs-ant-input',
      'textarea.uai-bbs-ant-input',
      '.discussion-view textarea',
      '.ds-discussion-bottom textarea',
      'textarea[placeholder*="评论"]',
      '.ds-discussion-reply textarea',
    ]);
    const topics: string[] = [];
    const seen = new Set<string>();
    for (const node of queryAllRaw(
      doc,
      '.ds-discussion-title, .discussion-title, ' +
        '.layout-direction-container .component-htmlview, .layout-direction-container, ' +
        '.abs-direction, .component-htmlview, p, .question-common-abs-scoop',
    )) {
      if (
        node.closest(
          '.ds-discussion-bottom, [class*="recordList"], [class*="comment"], .layout-sidebar',
        )
      ) {
        continue;
      }
      const text = textOf(node);
      if (text.length < 8 || text.length > 400 || seen.has(text)) continue;
      seen.add(text);
      topics.push(text);
      if (topics.length >= 5) break;
    }
    return {
      number: 0,
      text:
        topics.join(' ').slice(0, 1200) || textOf(doc.body ?? container).slice(0, 1200),
      q_type: QuestionType.DISCUSSION_BOARD,
      element: container,
      inputs: textarea ? [textarea] : [],
      blank_count: 1,
    };
  }

  private _parseRecord(container: Element): ParseResult {
    const buttons = this._visible(container, RECORD_BUTTON_SELECTOR);
    if (!buttons.length) return null;
    const personalPrompt = container.querySelector(
      '.oral-personal-state-sentence-container, .oral-personal-state-oral-container',
    );
    // P1-12：只有真存在 `.vocabulary-wrapper` 时才打词汇标，不能仅凭 class 名含 vocabulary
    const vocabWrapper = matchesAny(container, '.vocabulary-wrapper')
      ? container
      : container.querySelector('.vocabulary-wrapper');
    const doc = container.ownerDocument;
    const directions = doc ? extractDirectionsFromPage(doc) : '';
    const materialNode =
      container.querySelector('.layout-material-container, .material-container, .word-bank') ??
      doc?.querySelector('.layout-material-container, .material-container, .word-bank') ??
      null;
    const wordBankLines = materialNode
      ? linesOf(materialNode).filter((line) => line.length > 0 && line.length <= 200)
      : [];
    const wordBankText = cleanText(wordBankLines.join('\n')).slice(0, 1500);
    // 明确要求「朗读对话/短文/发音/语调」且无词库与填空指令的题目（如 Pronunciation 的 Oral practice），
    // 文本里的 <u> / border-bottom 用于标注重读或易混音（如 off / of），绝不按填空下划线启发式替换。
    const isReadAloudOnlyDirections =
      !wordBankLines.length &&
      /(?:read\s+(?:the\s+)?(?:conversation|dialogue|dialog|passage|sentences?|words?|text)\s+aloud|pronounce|intonation|stress)/i.test(
        directions,
      ) &&
      !/(?:complete|fill\s+in|missing\s+words?|in\s+the\s+box|word\s+bank)/i.test(directions);

    const stripScoreNoiseLine = (raw: string): string =>
      cleanText(
        String(raw ?? '')
          .replace(/Your\s+browser\s+does\s+not\s+support\s+the\s+(?:audio|video)\s+element\.?/gi, ' ')
          .replace(/您的浏览器不支持\s*(?:audio|video|音频|视频)[^\n。.]*[。.]?/gi, ' ')
          .replace(/(?:准确度|流利度|完整度|总分|得分)\s*[：:]\s*\d+(?:\.\d+)?/g, ' ')
          .replace(/(?:^|\s)(?:回放|重录|录音|停止录音|开始录音|播放原声|原声|试听)(?=\s|$)/g, ' ')
          .replace(/^\s*\d{1,3}\s*(?=[A-Za-z][A-Za-z.\s]{0,20}\s*[:：])/, '')
          .replace(/^\s*\d{1,3}\s*$/, ''),
      );

    const stripScoreNoise = (raw: string): string =>
      String(raw ?? '')
        .split(/\r?\n/)
        .map((line) => stripScoreNoiseLine(line))
        .filter(Boolean)
        .join('\n');

    const isInstructionLine = (raw: string): boolean =>
      /^(?:directions?|note|tips?|instructions?|requirements?)\s*[:：]/i.test(
        stripScoreNoiseLine(raw),
      );

    const isLikelySpokenSentence = (raw: string): boolean => {
      const cleaned = stripScoreNoise(raw);
      if (!cleaned || isInstructionLine(cleaned)) return false;
      return (
        /[A-Za-z]/.test(cleaned) ||
        /[_\uFF3F\u2581\u2582\u2014\u2015\u2500]{2,}/.test(cleaned) ||
        /^[!?.]+$/.test(cleaned)
      );
    };

    const joinUniqueLines = (itemsToJoin: readonly string[]): string => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const entry of itemsToJoin) {
        for (const rawLine of String(entry ?? '').split(/\r?\n/)) {
          const line = stripScoreNoiseLine(rawLine);
          if (!line || !isLikelySpokenSentence(line)) continue;
          const key = line.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(line);
        }
      }
      return out.join('\n');
    };

    const topLevelViewsOf = (
      root: Element,
      predicate?: (node: Element) => boolean,
    ): Element[] => {
      const all = queryAllRaw(root, '.component-htmlview').filter(
        (node) =>
          !node.closest(
            '.layout-direction-container, .layout-material-container, .material-container, .word-bank, .question-audio, .audio-replay',
          ) && (!predicate || predicate(node)),
      );
      const set = new Set(all);
      return all.filter((node) => {
        let p = node.parentElement;
        while (p && p !== root) {
          if (set.has(p)) return false;
          p = p.parentElement;
        }
        return true;
      });
    };

    const BLANK_CHAR_RE = /[_\uFF3F\u2581\u2582\u2014\u2015\u2500]{2,}|\[\s*\]|\(\s{2,}\)|（\s*）/;

    const isBeforeElement = (node: Element, anchor: Element): boolean => {
      try {
        const pos = node.compareDocumentPosition(anchor);
        return Boolean(pos & 4);
      } catch {
        return true;
      }
    };

    const textWithVisualBlanks = (node: Element | null | undefined): string => {
      if (!node) return '';
      const extractSanitizedText = (target: Element): string => {
        try {
          const clone = target.cloneNode(true) as Element;
          for (const noise of clone.querySelectorAll(
            'audio, video, script, style, button, .score_layout, .record-icon, .button-record, .audio-replay, .record-button-wrap, .record-button-group, .ucomp-recorder, .practice-recorder',
          )) {
            noise.remove();
          }
          const ownerDoc = clone.ownerDocument;
          if (ownerDoc) {
            for (const br of clone.querySelectorAll('br')) {
              br.replaceWith(ownerDoc.createTextNode('\n'));
            }
            for (const block of clone.querySelectorAll(
              'p, div, li, blockquote, tr, h1, h2, h3, h4, h5, h6',
            )) {
              if (block === clone) continue;
              block.before(ownerDoc.createTextNode('\n'));
              block.after(ownerDoc.createTextNode('\n'));
            }
          }
          return String(clone.textContent ?? '')
            .split(/\r?\n/)
            .map((line) => cleanText(line))
            .filter(Boolean)
            .join('\n');
        } catch {
          return textOf(target);
        }
      };
      const rawText = extractSanitizedText(node);
      if (BLANK_CHAR_RE.test(rawText)) {
        return rawText.replace(/[_\uFF3F\u2581\u2582\u2014\u2015\u2500]{2,}/g, ' ____ ');
      }
      if (isReadAloudOnlyDirections) {
        return rawText;
      }
      try {
        const origCandidates = [...node.querySelectorAll('*')];
        const blankFlags: boolean[] = origCandidates.map((el) => {
          if (
            el.closest(
              'audio, video, script, style, .audio-replay, .record-button-wrap, .record-button-group, .ucomp-recorder, .practice-recorder',
            )
          ) {
            return false;
          }
          if (el.tagName === 'INPUT' || el.tagName === 'HR') return true;
          const inner = (el.textContent ?? '').replace(/[\s\u00a0_\uFF3F\u2581\u2582]+/g, '');
          if (inner.length > 0) return false;
          if (el.querySelector('input, hr, button, audio, video')) return false;
          const hasChildNonEmpty = [...el.children].some(
            (child) =>
              (child.textContent ?? '').replace(/[\s\u00a0_\uFF3F\u2581\u2582]+/g, '').length > 0,
          );
          if (hasChildNonEmpty) return false;
          if (el.tagName !== 'SVG' && el.children.length > 0) return false;

          const cls = (el.getAttribute('class') ?? '').toLowerCase();
          if (/(?:divider|separator|split|spacer)/.test(cls)) return false;
          const style = (el.getAttribute('style') ?? '').toLowerCase();
          if (
            el.tagName === 'U' ||
            el.tagName === 'INS' ||
            /(?:blank|underline|fill|gap|slot|scoop|empty|missing|line|space|dash)/.test(cls) ||
            /border-bottom|text-decoration\s*:\s*[^;]*underline/.test(style) ||
            /[\u00a0]{2,}/.test(el.textContent ?? '')
          ) {
            return true;
          }
          if (this.win && typeof this.win.getComputedStyle === 'function') {
            try {
              const cs = this.win.getComputedStyle(el);
              const borderBottomWidth = Number.parseFloat(cs.borderBottomWidth || '0') || 0;
              const hasBottomBorder =
                cs.borderBottomStyle !== 'none' &&
                cs.borderBottomStyle !== 'hidden' &&
                borderBottomWidth > 0;
              const hasUnderline = String(
                cs.textDecorationLine || cs.textDecoration || '',
              ).includes('underline');
              const cssWidth = Number.parseFloat(cs.width || '0') || 0;
              if (hasBottomBorder || hasUnderline || (cs.display === 'inline-block' && cssWidth >= 24)) {
                return true;
              }
            } catch {
              // ignore
            }
          }
          try {
            const rect = el.getBoundingClientRect();
            if (rect && rect.width >= 24 && rect.height >= 0 && rect.height <= 40) {
              return true;
            }
          } catch {
            // ignore
          }
          return false;
        });

        if (blankFlags.some(Boolean)) {
          const clone = node.cloneNode(true) as Element;
          const cloneCandidates = [...clone.querySelectorAll('*')];
          let replaced = false;
          for (let i = cloneCandidates.length - 1; i >= 0; i -= 1) {
            if (!blankFlags[i]) continue;
            const target = cloneCandidates[i];
            if (!target || !target.parentNode) continue;
            target.replaceWith(' ____ ');
            replaced = true;
          }
          if (replaced) {
            const withBlanks = extractSanitizedText(clone);
            if (withBlanks) return withBlanks;
          }
        }
      } catch {
        // ignore
      }
      const stripped = stripScoreNoise(rawText);
      if (
        /^\s*(?:\d+\s*[.、)]\s*)?(?:(?:Student|Speaker|Man|Woman)\s*)?[A-Za-z]\s*[:：]\s*[!?,.;:]/i.test(
          stripped,
        )
      ) {
        return stripped.replace(
          /^(\s*(?:\d+\s*[.、)]\s*)?(?:(?:Student|Speaker|Man|Woman)\s*)?[A-Za-z]\s*[:：]\s*)([!?,.;:])/i,
          '$1____ $2',
        );
      }
      if (/^[!?,.;:]/.test(stripped)) {
        return `____ ${stripped}`;
      }
      return rawText;
    };

    const singleButtonScopeOf = (button: Element, initialRow: Element): Element => {
      let scope = initialRow;
      let cursor = initialRow.parentElement;
      let depth = 0;
      while (cursor && depth < 6) {
        if (this._visible(cursor, RECORD_BUTTON_SELECTOR).length !== 1) break;
        const views = topLevelViewsOf(cursor, (node) => isBeforeElement(node, button))
          .map((node) => stripScoreNoise(textWithVisualBlanks(node)))
          .filter((text) => isLikelySpokenSentence(text));
        const hasBlankView = views.some((text) => BLANK_CHAR_RE.test(text));
        const fallback = stripScoreNoise(textWithVisualBlanks(cursor));
        if (views.length || isLikelySpokenSentence(fallback)) {
          scope = cursor;
          if (hasBlankView) break;
        }
        if (cursor === container) break;
        cursor = cursor.parentElement;
        depth += 1;
      }
      return scope;
    };

    const collectPrecedingSiblingLines = (anchor: Element): string[] => {
      const lines: string[] = [];
      let cursor: Element | null = anchor;
      for (let up = 0; up < 3 && cursor; up += 1) {
        let sib = cursor.previousElementSibling;
        let steps = 0;
        while (sib && steps < 20) {
          if (sib.matches(RECORD_BUTTON_SELECTOR) || sib.querySelector(RECORD_BUTTON_SELECTOR)) {
            break;
          }
          if (
            sib.matches(
              '.question-audio, .layout-direction-container, .layout-material-container, .word-bank',
            ) ||
            sib.querySelector('.question-audio') ||
            (sib.querySelector('audio') && !sib.querySelector('.component-htmlview'))
          ) {
            break;
          }
          const sibViews = topLevelViewsOf(sib)
            .map((node) => stripScoreNoise(textWithVisualBlanks(node)))
            .filter((text) => isLikelySpokenSentence(text));
          if (sibViews.length) {
            lines.push(...sibViews.reverse());
          } else {
            const sibText = stripScoreNoise(textWithVisualBlanks(sib));
            if (isLikelySpokenSentence(sibText)) lines.push(sibText);
          }
          if (lines.some((line) => BLANK_CHAR_RE.test(line))) return lines;
          sib = sib.previousElementSibling;
          steps += 1;
        }
        if (lines.length) return lines;
        const parent: Element | null = cursor.parentElement;
        if (!parent || this._visible(parent, RECORD_BUTTON_SELECTOR).length !== 1) break;
        cursor = parent;
      }
      return lines;
    };

    const pickTargetLine = (button: Element, row: Element, scope: Element): string => {
      const rowViews = topLevelViewsOf(row, (node) => isBeforeElement(node, button))
        .map((node) => stripScoreNoise(textWithVisualBlanks(node)))
        .filter((text) => isLikelySpokenSentence(text));
      const rowBlank = [...rowViews].reverse().find((text) => BLANK_CHAR_RE.test(text));
      if (rowBlank) return rowBlank;

      const scopeViewsBefore = topLevelViewsOf(scope, (node) => isBeforeElement(node, button))
        .map((node) => stripScoreNoise(textWithVisualBlanks(node)))
        .filter((text) => isLikelySpokenSentence(text));
      const scopeBlank = [...scopeViewsBefore].reverse().find((text) => BLANK_CHAR_RE.test(text));
      if (scopeBlank) return scopeBlank;

      const siblingLines = collectPrecedingSiblingLines(scope);
      const siblingBlank = siblingLines.find((text) => BLANK_CHAR_RE.test(text));
      if (siblingBlank) return siblingBlank;

      // 无挖空时，若同一录音按钮前有多行对话/多句文本（如 Oral practice 2/4 的多句对话），按顺序完整合并
      if (rowViews.length) return joinUniqueLines(rowViews);

      const isRecorderShell = row.matches(
        '.record-button-group, .record-button-wrap, .ucomp-recorder, .practice-recorder',
      );
      if (!isRecorderShell) {
        const rawRowText = stripScoreNoise(textWithVisualBlanks(row));
        if (isLikelySpokenSentence(rawRowText)) return rawRowText;
      }

      if (scopeViewsBefore.length) return joinUniqueLines(scopeViewsBefore);
      if (siblingLines.length) return joinUniqueLines([...siblingLines].reverse());

      const allRowViews = topLevelViewsOf(row)
        .map((node) => stripScoreNoise(textWithVisualBlanks(node)))
        .filter((text) => isLikelySpokenSentence(text));
      if (allRowViews.length) return joinUniqueLines(allRowViews);

      const rawScopeText = stripScoreNoise(textWithVisualBlanks(scope));
      if (isLikelySpokenSentence(rawScopeText)) return rawScopeText;
      return '';
    };

    const items: RecordItem[] = [];
    const seenRows = new Set<Element>();
    for (const [buttonIndex, button] of buttons.entries()) {
      const row =
        button.closest(
          '.oral-study-sentence, .oral-paragraph-container, .question-video-dub-pc .question-common-abs-reply > .item',
        ) ??
        button.closest('.record-button-group') ??
        button.parentElement ??
        button;
      if (seenRows.has(row)) continue;
      seenRows.add(row);
      const scope = singleButtonScopeOf(button, row);
      const url = audioUrlOf(row) || extractFiberRecordAudioUrl(button, row);
      const sentence = pickTargetLine(button, row, scope);
      // `dialog-follow`（Oral practice 2）：`singleButtonScopeOf` 常停在 `B: ____ .`，
      // 会把同一题里的 `A:` 台词丢掉；整题只有 1 个录音按钮时直接用题目容器做上下文根，
      // 保证 AI 补全能看到完整对话。
      const dialogWrapper = button.closest('.dialog-follow-question-wrapper');
      const contextRoot =
        dialogWrapper && this._visible(dialogWrapper, RECORD_BUTTON_SELECTOR).length === 1
          ? dialogWrapper
          : scope;
      const dialogueContext = stripScoreNoise(textOf(contextRoot)).slice(0, 1200);
      const fallbackPrompt =
        stripScoreNoise(textOf(container.querySelector('.component-htmlview'))) || '';
      items.push({
        text: personalPrompt ? '' : sentence,
        url,
        lines: linesOf(scope).slice(0, 6),
        prompt: personalPrompt ? textOf(personalPrompt) : sentence ? '' : fallbackPrompt,
        context: dialogueContext,
        word_bank: wordBankText || undefined,
        group_type: vocabWrapper ? 'vocabulary_group' : undefined,
        // B-16：去重行后仍能用 row_index 找到正确的录音按钮
        row_index: buttonIndex,
      });
    }
    if (!items.length) return null;
    const hasBlankItem = items.some(
      (item) =>
        !String(item.url ?? '').trim() && /_{2,}|\[\s*\]/.test(String(item.text ?? '')),
    );
    return {
      number: 0,
      text: textOf(container).slice(0, 900) || '跟读录音',
      q_type: QuestionType.RECORD,
      element: container,
      directions,
      banked_options: wordBankLines.length ? wordBankLines : undefined,
      record_items: items,
      // B-3/B-4：有台词无原声可以 TTS 直读；既无原声又无台词，或台词含挖空需要补全时才需要 AI
      needs_speech_script:
        hasBlankItem ||
        items.some(
          (item) => !String(item.url ?? '').trim() && !String(item.text ?? '').trim(),
        ),
      blank_count: 1,
    };
  }

  private _parseChecklist(container: Element): ParseResult {
    const rows = queryAllRaw(container, 'tbody tr.ant-table-row, tr.ant-table-row');
    const hasBorderIcon = container.querySelector('.anticon-border, [aria-label="border"]');
    const direction = directionTextOf(container.ownerDocument);
    const pageText = `${textOf(container)} ${direction}`;
    if (!/got it/i.test(pageText) || !rows.length || !hasBorderIcon) return null;
    // 有方向文本的词汇 Self-check 表交给 SelfCheckStrategy。
    if (/check in the box|you've learned|you have learned|self-assessment|checklist/i.test(direction)) {
      return null;
    }
    return {
      number: 0,
      text: textOf(container).slice(0, 900),
      q_type: QuestionType.CHECKLIST,
      element: container,
      blank_count: 1,
    };
  }

  private _parseSelfCheck(container: Element): ParseResult {
    const exitTicket = matchesAny(container, '[data-btntype="exitTicket"]')
      ? container
      : container.querySelector('[data-btntype="exitTicket"]');
    if (exitTicket && exitTicket.querySelector('[class*="exit-ticket-pc--checked-div"]')) {
      return {
        number: 0,
        text: textOf(exitTicket).slice(0, 900),
        q_type: QuestionType.SELF_CHECK,
        element: container,
        blank_count: 1,
      };
    }
    const table = container.querySelector('.ticket-view table, .ant-table-tbody');
    const pageText = `${textOf(container)} ${directionTextOf(container.ownerDocument)}`;
    if (!table || !/got it/i.test(pageText)) return null;
    if (!container.querySelector('.anticon-border, [aria-label="border"]')) return null;
    return {
      number: 0,
      text: textOf(container).slice(0, 900),
      q_type: QuestionType.SELF_CHECK,
      element: container,
      blank_count: 1,
    };
  }

  /**
   * 量表评分 / 滑块自我评估（`.pc-question-evaluation`）。
   *
   * 每行 `.evaluation-slider-reply-wrapper` 有一组 `_option_item` 分值（1..n），
   * 属于主观自评：不需要 AI 与官方答案，选中「中间偏高」的一档后点提交即可。
   */
  private _parseEvaluation(container: Element): ParseResult {
    const root = matchesAny(container, '.pc-question-evaluation')
      ? container
      : container.querySelector('.pc-question-evaluation');
    if (!root) return null;
    const items = queryAllRaw(
      root,
      '.evaluation-slider-reply-component-wrapper_option_item',
    );
    if (!items.length) return null;
    const rows = queryAllRaw(root, '.evaluation-slider-reply-wrapper');
    const titles = [...root.querySelectorAll('.evaluation-slider-reply-wrapper_ques_title')]
      .map((element) => textOf(element))
      .filter(Boolean);
    return {
      number: 0,
      text: (titles.join('\n') || textOf(root)).slice(0, 900),
      q_type: QuestionType.EVALUATION,
      element: root,
      blank_count: rows.length || 1,
      is_evaluation: true,
    };
  }

  private _parseSorting(container: Element): ParseResult {
    const wrapper =
      container.querySelector('.sortable-list-wrapper, .sequence-view') ?? container;
    const optionEls = queryAllRaw(
      wrapper,
      '.sequence-reply-view-item-text, .sortable-list-option',
    );
    if (optionEls.length < 2) return null;
    const options: OptionItem[] = optionEls.map((element, index) => {
      const firstSpan = element.querySelector('span');
      let letter = textOf(firstSpan).replace(/[.、)\]]/g, '').trim();
      if (!/^[A-Za-z]$/.test(letter)) {
        const match = /^([A-Za-z])[\s.、)\]]*/.exec(textOf(element));
        letter = match ? match[1] : String.fromCharCode(65 + index);
      }
      const normalized = letter.toUpperCase();
      // 解析与执行共用同一份字母真源（`v2Executor.optionLetter` 读 `__letter`）
      (element as unknown as { __letter?: string }).__letter = normalized;
      return {
        letter: normalized,
        text: stripLetter(textOf(element)),
        element,
        is_selected: false,
      };
    });
    const directions = directionTextOf(container.ownerDocument);
    const stem = '排序题：请根据材料出现顺序重新排列选项';
    return {
      number: 0,
      // Python 不在题干里重复每个选项（buildSorting 会逐个打印），也不设置 blank_count。
      text: directions ? `${directions}\n${stem}` : stem,
      q_type: QuestionType.SORTING,
      element: container,
      options,
      group: wrapper,
    };
  }

  private _parseVocabularyFlashcard(container: Element): ParseResult {
    const flashcardSelector =
      '.vocaluarContaner, .vocContainer, .vocabulary-flashcard, .flashcard-container, .vocActions, .vocabulary-actions';
    const root = container.matches?.(flashcardSelector)
      ? container
      : first(container, [
          '.vocaluarContaner',
          '.vocContainer',
          '.vocabulary-flashcard',
          '.flashcard-container',
          '.vocActions',
          '.vocabulary-actions',
        ]);
    if (!root) return null;
    if (container.querySelector('.option-wrap, .question-common-abs-choice')) return null;
    return {
      number: 0,
      text: textOf(root).slice(0, 900),
      q_type: QuestionType.VOCABULARY_FLASHCARD,
      element: container,
      group: root,
      blank_count: 0,
    };
  }

  private _parseVocabularyTest(container: Element, options: OptionItem[]): ParseResult | null {
    if (options.length < 2) return null;
    if (queryAll(container, FILL_INPUT_SELECTOR, this.win).length) return null;
    if (isMultipleChoice(container, '', '')) return null;
    const title = cleanText(
      textOf(container.querySelector('.ques-title') ?? container).replace(/^\d+[.、)\]]\s*/, ''),
    );
    const englishStem = /^[a-zA-Z\-]+$/.test(title) && title.length > 1 && title.length <= 20;
    const chineseStem = hasCjk(title);
    // Python 1823-1859：只要选项里出现中文 / 英文单词即可判定，不要求过半
    const englishOptions = options.filter((option) => /[a-zA-Z]{3,}/.test(option.text));
    const chineseOptions = options.filter((option) => hasCjk(option.text));
    if (
      (englishStem && chineseOptions.length > 0) ||
      (chineseStem && englishOptions.length > 0)
    ) {
      return this._choiceQuestion(container, options, QuestionType.VOCABULARY_TEST, title);
    }
    return null;
  }

  private _parseDropdown(container: Element): ParseResult {
    const triggers = this._findDropdownTriggers(container);
    if (!triggers.length) return null;
    const blanks: BlankItem[] = triggers.map((trigger, index) => {
      const native = trigger as HTMLSelectElement;
      let choices: string[] = [];
      if (native.tagName === 'SELECT') {
        // B-2：原生 <select> 的「点击选择」占位绝不能算进候选，否则 B → index 1 偏移一位
        choices = [...native.querySelectorAll('option')]
          .map((option) => cleanText(option.textContent ?? ''))
          .filter(Boolean);
      } else {
        const hidden = trigger.querySelectorAll('div[style*="visibility: hidden"] i');
        choices = [...hidden].map((node) => textOf(node)).filter(Boolean);
        if (!choices.length) {
          choices = [...(trigger as HTMLElement).querySelectorAll('[data-value]')]
            .map((node) => textOf(node))
            .filter(Boolean);
        }
      }
      return {
        index,
        options: dedupeStrings(choices),
        context: this._dropdownBlankContext(trigger, container),
      };
    });
    // B-12：没有任何静态候选时，点开弹层同步读一次可见选项；
    // 已有 `_peekedDropdownTriggers` 缓存避免重复点击，不在遇到首个纯图片/无文本下拉时提前 break，
    // 确保「图片下拉 + 文本下拉」混排页也能完整探测后续文本选项。
    for (const [index, trigger] of triggers.entries()) {
      if (blanks[index].options?.length) continue;
      if (trigger.tagName === 'SELECT') continue;
      if (this._peekedDropdownTriggers.has(trigger)) continue;
      const peeked = peekDropdownOptions(trigger, this.win);
      this._peekedDropdownTriggers.add(trigger);
      if (peeked.length) {
        blanks[index].options = peeked;
      }
    }
    const bankedOptions = dedupeStrings(blanks.flatMap((blank) => blank.options ?? []));
    const material = clozeMaterial(container);
    const title = textOf(container.querySelector('.ques-title'));
    const text = material
      ? cleanText(`${title ? `${title}\n` : ''}【全文】${material}`)
      : containerText(container);
    return {
      number: 0,
      text,
      q_type: QuestionType.DROPDOWN_SELECT,
      element: container,
      inputs: triggers,
      banked_blanks: blanks,
      banked_options: bankedOptions,
      blank_count: triggers.length,
    };
  }

  /** 每个空的局部上下文：祖先 `li/p/tr/div`，trigger 文本换成 `____`。 */
  private _dropdownBlankContext(trigger: Element, container: Element): string {
    const ancestor =
      trigger.closest('li, p, tr') ?? trigger.closest('div') ?? container;
    const context = replaceTriggerWithBlank(ancestor ?? container, trigger);
    return context || textOf(ancestor);
  }

  private _findDropdownTriggers(container: Element): Element[] {
    const out: Element[] = [];
    const seen = new Set<Element>();
    const selector =
      '.scoop-select-wrapper, .ant-select, .ant-select-selector, .ant-dropdown-trigger, [role="combobox"], select';
    const matched = queryAll(container, selector, this.win);
    for (const element of matched) {
      // 通用祖先去重：只保留最外层触发器容器（如 .scoop-select-wrapper 内含 .ant-dropdown-trigger、
      // .ant-select 内含 .ant-select-selector / [role="combobox"] 时绝不重复计成 2 个空位）
      if (matched.some((other) => other !== element && other.contains(element))) continue;
      if (seen.has(element)) continue;
      seen.add(element);
      out.push(element);
    }
    if (out.length) return out;
    // 文本「点击选择」向上 4 层（含自定义 `div[tabindex]` trigger）
    for (const node of queryAll(container, 'span, div, p', this.win)) {
      if (!textOf(node).includes(CLOZE_DROPDOWN_PLACEHOLDER)) continue;
      let current: Element | null = node;
      let depth = 0;
      while (current && depth < 4) {
        if (
          matchesAny(current, '.scoop-select-wrapper, [role="combobox"], .ant-select') ||
          current.tagName === 'SELECT' ||
          (current as HTMLElement).hasAttribute('tabindex')
        ) {
          if (!seen.has(current)) {
            seen.add(current);
            out.push(current);
          }
          break;
        }
        current = current.parentElement;
        depth += 1;
      }
    }
    return out;
  }

  private _parseBankedCloze(container: Element): ParseResult {
    const optionEls = queryAllRaw(
      container,
      '.option-wrapper .option-placeholder, .option-wrapper .option, .banked-options .option, [data-rbd-draggable-id^="options-"]',
    );
    if (!optionEls.length) return null;
    // B-9：选词填空只认 `.fe-scoop` 里的输入框；没有任何 scoop 时才退回全选择器
    const scoopInputs = sortInputs(
      queryAll(container, '.fe-scoop input:not([type="hidden"])', this.win),
    );
    const inputs = scoopInputs.length
      ? scoopInputs
      : sortInputs(queryAll(container, FILL_INPUT_SELECTOR, this.win));
    if (!inputs.length) return null;
    const banked = optionEls
      .map((element) => textOf(element))
      .filter(Boolean);
    if (!banked.length) return null;

    const blocks: string[] = [];
    for (const inp of inputs) {
      const block = inp.closest('p, li, td, div') ?? inp.parentElement;
      if (!block) continue;
      const clone = block.cloneNode(true) as Element;
      for (const node of clone.querySelectorAll('input, textarea')) node.replaceWith(' ____ ');
      blocks.push(textOf(clone));
    }
    const material = cleanText(
      blocks.join('\n') ||
        textOf(container.querySelector('.layout-material-container') ?? container),
    );
    const directions = directionTextOf(container.ownerDocument);
    return {
      number: 0,
      text: `【全文】${material}\n${cleanText(textOf(container)).slice(0, 1800)}`,
      q_type: QuestionType.BANKED_CLOZE,
      element: container,
      inputs,
      banked_options: banked,
      banked_blanks: inputs.map((inp, index) => {
        const context = blankContext(inp);
        const leading = extractLeadingText(inp, container);
        return {
          index,
          context: context.sentence,
          left_context: leading.leading,
          right_context: leading.trailing,
          hint: looksLikeGivenPrefix(leading.hint) ? leading.hint : '',
        };
      }),
      blank_count: inputs.length,
      directions,
    };
  }

  private _parseMatching(container: Element, directions: string): ParseResult | null {
    const inputs = sortInputs(queryAll(container, '.fe-scoop input:not([type="hidden"])', this.win));
    if (inputs.length < 2) return null;
    if (container.querySelector('.option-wrapper .option, .banked-options .option')) return null;
    // P1-7：方向文本缺失时，直接看 `.layout-direction-container` / `.abs-direction`
    const effectiveDirections = directions || extractDirectionsFromPage(container.ownerDocument);
    if (
      !/match the (?:people|persons?|speakers?|statements?|answers?)|fill(?:ing)? (?:in )?the blanks? with (?:the )?(?:letters )?[A-Z]-[A-Z]|choose the correct letter/i.test(
        effectiveDirections,
      )
    ) {
      return null;
    }
    const letterSet = new Set<string>();
    for (const node of queryAllRaw(container, 'td, .caption')) {
      const text = textOf(node);
      if (/^[A-H]$/.test(text)) letterSet.add(text);
    }
    if (letterSet.size < 2) {
      for (const match of textOf(container.ownerDocument.body).matchAll(/\b([A-H])\b/g)) {
        letterSet.add(match[1]);
      }
    }
    const letters = [...letterSet].sort();
    // P1-8：候选字母不足 2 个时用 A..n 合成词池（不再直接放弃）
    const pool = letters.length >= 2
      ? letters
      : 'ABCDEFGH'.slice(0, Math.min(8, Math.max(2, inputs.length))).split('');
    const statements: BlankItem[] = inputs.map((inp, index) => {
      const leading = extractLeadingText(inp, container);
      const ancestor = inp.closest('td, p, li, div') ?? inp.parentElement;
      const inputText = textOf(inp);
      const localBefore =
        ancestor && inputText
          ? cleanText(textOf(ancestor).split(inputText)[0] ?? '')
          : '';
      const context = blankContext(inp).sentence;
      // P1-6：优先用空位自己的前文，绝不用「删掉 input 之后的整段文本」当陈述
      const raw = leading.leading || localBefore || context;
      return {
        index,
        statement: cleanMatchingStatement(raw),
        hint: looksLikeGivenPrefix(leading.hint) ? leading.hint : '',
      };
    });
    return {
      number: 0,
      text: containerText(container),
      q_type: QuestionType.MATCHING,
      element: container,
      inputs,
      banked_blanks: statements,
      banked_options: pool,
      options: pool.map((letter) => ({ letter, text: '', element: null })),
      blank_count: inputs.length,
      directions: effectiveDirections,
    };
  }

  private _parseListeningFillIn(container: Element, directions: string): ParseResult | null {
    const inputs = sortInputs(
      queryAll(
        container,
        '.fe-scoop input:not([type="hidden"]), input.fill-blank--bc-input-DelG1, [class*="fill-blank"] input:not([type="hidden"])',
        this.win,
      ),
    );
    if (!inputs.length) return null;
    if (container.querySelector('.option-wrapper .option, .banked-options .option')) return null;
    // B-11：用子串匹配（`Listening` / `Hearing` / `Watching` 都要命中）
    if (!includesAny(directions, LISTENING_FILL_KEYWORDS)) return null;
    if (!includesAny(directions, ['fill in', 'complete', 'blank', 'blanks'])) return null;
    const blanks: BlankItem[] = inputs.map((inp, index) => {
      const context = blankContext(inp);
      return {
        index,
        sentence: context.sentence,
        label: rowLabel(inp),
        left_context: context.left,
        right_context: context.right,
        hint: (() => {
          const hint = extractLeadingText(inp, container).hint;
          return looksLikeGivenPrefix(hint) ? hint : '';
        })(),
      };
    });
    return {
      number: 0,
      text: containerText(container),
      q_type: QuestionType.LISTENING_FILL_IN,
      element: container,
      inputs,
      banked_blanks: blanks,
      blank_count: inputs.length,
      directions,
    };
  }

  private _choiceQuestion(
    container: Element,
    options: OptionItem[],
    qType: QuestionType | string,
    title: string,
    root?: Element,
  ): Question {
    return {
      number: 0,
      // P1-9：题干绝不截断（900 字符上限会让长阅读选择题丢题干）
      text: cleanText(title) || containerText(container),
      q_type: qType,
      element: root ?? container,
      options,
      blank_count: 1,
      directions: directionTextOf(container.ownerDocument),
    };
  }

  /**
   * 提取单个选择题节点中的干净题干（剥离选项、解析及媒体噪音，并将空位/下划线还原为 `____`）。
   */
  private _choiceStemTextWithBlanks(node: Element | null | undefined, stripOptions = false): string {
    if (!node) return '';
    try {
      const clone = node.cloneNode(true) as Element;
      const noiseSelector = stripOptions
        ? '.option, .option-wrap, .option-wrapper, .answer_option, [data-option-value], ' +
          '.options, .choice-list, ul[class*="single-choice"], [class*="MultipleChoice--checkbox-item"], ' +
          '.ant-checkbox-wrapper, [role="checkbox"], audio, video, script, style, .component-analysis, .audio-replay'
        : 'audio, video, script, style, .component-analysis, .audio-replay';
      for (const noise of clone.querySelectorAll(noiseSelector)) {
        noise.remove();
      }
      for (const el of clone.querySelectorAll(
        'input, hr, u, ins, [class*="blank"], [class*="underline"], [class*="scoop"], [style*="border-bottom"]',
      )) {
        if (!el.parentNode) continue;
        const inner = (el.textContent ?? '').replace(/[\s\u00a0_\uFF3F\u2581\u2582]+/g, '');
        if (el.tagName === 'INPUT' || el.tagName === 'HR' || inner.length === 0) {
          el.replaceWith(' ____ ');
        }
      }
      const raw = cleanText(clone.textContent ?? '').replace(/[_\uFF3F\u2581\u2582]{2,}/g, ' ____ ');
      return cleanText(raw);
    } catch {
      return textOf(node);
    }
  }

  /** 判断是否为实质性题干（排除仅剩题号如 `1.`、`2)` 的空壳）。 */
  private _isSubstantiveChoiceStem(text: string): boolean {
    const cleaned = cleanText(text);
    if (!cleaned) return false;
    const withoutNum = cleaned.replace(/^\d+\s*[.、)）\]:：]?\s*/, '').trim();
    return withoutNum.length >= 2;
  }

  /**
   * P1-9 题干回退顺序：`.ques-title` → 选项子树之外的 `.component-htmlview`（合并全部）
   * → 剥离选项后的 `root` 正文 → 紧邻前兄弟题干 → `directions` → 容器全文。
   */
  private _choiceStem(root: Element, container: Element, directions: string): string {
    const optionScopeSelector =
      '.option, .option-wrap, .option-wrapper, .answer_option, [data-option-value], ' +
      '[class*="MultipleChoice--checkbox-item"], .ant-checkbox-wrapper, [role="checkbox"]';

    const titles = [...root.querySelectorAll('.ques-title')]
      .filter((node) => !node.closest(optionScopeSelector))
      .map((node) => this._choiceStemTextWithBlanks(node, false))
      .filter(Boolean);
    if (titles.length) {
      const joined = cleanText(titles.join(' '));
      if (this._isSubstantiveChoiceStem(joined)) return joined;
    }

    const rawHtmlViews = [...root.querySelectorAll('.component-htmlview')].filter(
      (node) => !node.closest(optionScopeSelector),
    );
    const outerHtmlViews = rawHtmlViews.filter(
      (node) => !rawHtmlViews.some((other) => other !== node && other.contains(node)),
    );
    const htmlTexts = outerHtmlViews
      .map((node) => this._choiceStemTextWithBlanks(node, false))
      .filter(Boolean);
    if (htmlTexts.length) {
      const joined = cleanText(htmlTexts.join(' '));
      if (this._isSubstantiveChoiceStem(joined)) return joined;
    }

    const strippedRoot = this._choiceStemTextWithBlanks(root, true);
    if (this._isSubstantiveChoiceStem(strippedRoot)) return strippedRoot;

    let scopeCursor: Element | null = root;
    for (let up = 0; up < 3 && scopeCursor; up += 1) {
      if (up > 0) {
        const parentStem = this._choiceStemTextWithBlanks(scopeCursor, true);
        if (this._isSubstantiveChoiceStem(parentStem)) return parentStem;
      }
      let prev = scopeCursor.previousElementSibling;
      let steps = 0;
      const siblingParts: string[] = [];
      while (prev && steps < 3) {
        if (
          matchesAny(prev, '.question-common-abs-choice, .question-common-abs-banked-cloze') ||
          prev.querySelector(optionScopeSelector)
        ) {
          break;
        }
        const part = this._choiceStemTextWithBlanks(prev, true);
        if (part) siblingParts.unshift(part);
        const joined = cleanText(siblingParts.join(' '));
        if (this._isSubstantiveChoiceStem(joined)) return joined;
        prev = prev.previousElementSibling;
        steps += 1;
      }
      const parent: Element | null = scopeCursor.parentElement;
      if (!parent || parent === container) break;
      const choiceCount = parent.querySelectorAll(
        '.question-common-abs-choice, .question-common-abs-banked-cloze',
      ).length;
      if (choiceCount !== 1) break;
      scopeCursor = parent;
    }

    if (titles.length) return cleanText(titles.join(' '));
    if (htmlTexts.length) return cleanText(htmlTexts.join(' '));
    if (directions) return cleanText(directions);
    return containerText(container);
  }

  private _parseStandardChoice(container: Element, directions: string): ParseResult {
    const roots = [
      ...container.querySelectorAll('.question-common-abs-choice, .question-common-abs-banked-cloze'),
    ].filter((element) => isReallyVisible(element, this.win));
    // P1-5：多个 `.question-common-abs-choice` 一律拆分为独立题；任何一个不足 2 个
    // 选项就放弃（不能把多个题目的选项合并成一道题）。
    const chosenRoots = roots.length > 1 ? roots : [container];
    const questions: Question[] = [];
    for (const root of chosenRoots) {
      const options = extractOptions(root, this.win);
      if (options.length < 2) {
        if (chosenRoots.length > 1) return null;
        continue;
      }
      const title = this._choiceStem(root, container, directions);
      const multiple = isMultipleChoice(root, directions, title);
      let qType: QuestionType = multiple
        ? QuestionType.MULTIPLE_CHOICE
        : QuestionType.SINGLE_CHOICE;
      if (!multiple) {
        const vocab = this._parseVocabularyTest(root, options);
        if (vocab && !Array.isArray(vocab)) {
          questions.push(vocab as Question);
          continue;
        }
        if (isVideoDirection(directions) && isChoiceDirection(directions)) {
          qType = QuestionType.VIDEO_CHOICE;
        } else if (isListeningDirection(directions) && isChoiceDirection(directions)) {
          qType = QuestionType.LISTENING_CHOICE;
        }
      }
      questions.push(this._choiceQuestion(container, options, qType, title, root));
    }
    if (!questions.length) return null;
    return questions;
  }

  private _parseMyVoiceText(container: Element): ParseResult {
    const pageText = textOf(container.ownerDocument.body).toLowerCase();
    const upload = container.querySelector('.question-multi-file-upload, .unipus-upload');
    const textarea =
      first<HTMLTextAreaElement>(container, [
        '.question-multi-file-upload textarea.ant-input',
        '.question-multi-file-upload textarea',
        'textarea[placeholder*="输入文字作答"]',
      ]) ?? null;
    if (!textarea || !upload) return null;
    const signals = `${pageText} ${attr(textarea, 'placeholder')} ${classOf(container)}`.toLowerCase();
    if (!/record|upload|introduction|my voice|输入文字作答/.test(signals)) return null;
    return {
      number: 0,
      text: containerText(container),
      q_type: QuestionType.MY_VOICE_TEXT,
      element: container,
      inputs: [textarea],
      blank_count: 1,
      needs_upload: true,
      directions: directionTextOf(container.ownerDocument),
    };
  }

  private _writingMode(container: Element, directions: string, material: string): boolean {
    const lower = `${material}\n${directions}`.toLowerCase();
    if (
      ['topic', 'topic sentence', 'outline', 'things to do', 'concluding sentence', 'more topics'].some(
        (keyword) => lower.includes(keyword),
      )
    ) {
      return true;
    }
    const hasScoop = Boolean(container.querySelector('.fe-scoop'));
    if (hasScoop && /\b(?:write|essay|composition|paragraph)\b/i.test(directions)) return true;
    if (/\bmodel\b|\bexample\b|示例|例句/i.test(material)) return true;
    const textarea = container.querySelector('textarea');
    if (hasScoop && textarea && Number(attr(textarea, 'rows') || 0) >= 5) return true;
    return false;
  }

  /**
   * 写作判定：先看容器结构（Python `3418-3430`），结构无法区分时才回退材料关键词。
   *
   * `.question-inputbox` 只出现在阅读问答 / 翻译这类非写作题里，必须无条件判成
   * `writing = false`：阅读文章里出现 `example` / `model` / `topic` 之类的词
   * 绝不能把整页问答误判成写作（否则题干会被截成 500 字材料）。
   */
  private _isWritingTextInput(container: Element, directions: string, material: string): boolean {
    const hasInputbox = Boolean(container.querySelector('.question-inputbox'));
    const hasScoop = Boolean(container.querySelector('.fe-scoop, .question-common-abs-scoop'));
    if (hasInputbox && !hasScoop) return false;
    if (hasScoop && !hasInputbox) return true;
    return this._writingMode(container, directions, material);
  }

  /** 单个 `.question-inputbox` 的干净题干（去掉题号、输入区与字数统计）。 */
  private _inputboxStem(box: Element): string {
    const header = textOf(box.querySelector('.question-inputbox-header'));
    if (header) return stripQuestionNumbering(header);
    const title = textOf(box.querySelector('.ques-title'));
    if (title) return stripQuestionNumbering(title);
    const htmlview = [...box.querySelectorAll('.component-htmlview')].find(
      (element) => !element.closest('.question-inputbox-body') && !element.querySelector('textarea'),
    );
    if (htmlview) {
      const text = textOf(htmlview);
      if (text) return stripQuestionNumbering(text);
    }
    const clone = box.cloneNode(true) as Element;
    for (const node of [
      ...clone.querySelectorAll(
        'textarea, .question-inputbox-body, [data-count], .layout-material-container',
      ),
    ]) {
      node.remove();
    }
    return stripQuestionNumbering(textOf(clone).replace(WORD_COUNTER_PATTERN, ' '));
  }

  private _parseTextInput(container: Element, directions: string): ParseResult {
    let textareas = queryAll(container, FILL_TEXTAREA_SELECTOR, this.win).filter(
      (element) => element.tagName === 'TEXTAREA',
    );
    if (!textareas.length) {
      const doc = container.ownerDocument;
      const hasMedia = Boolean(doc.querySelector('video, audio'));
      textareas = queryAll(
        container,
        hasMedia
          ? '[contenteditable="true"], [role="textbox"]'
          : '.question-inputbox [contenteditable="true"], .question-common-abs-reply [contenteditable="true"], .layout-reply-container [contenteditable="true"]',
        this.win,
      );
    }
    if (!textareas.length) return null;
    const doc = container.ownerDocument;
    // 材料只用于写作模式的提纲片段。阅读材料已由 `orchestrator._addPageContext`
    // 抽取进 `aiClient.materialMessages`，这里绝不能再往每道题里塞一遍原文。
    const localMaterial = container.querySelector(
      '.layout-material-container, .question-common-abs-scoop',
    );
    const pageMaterial = doc.querySelector(
      '.layout-material-container, .question-common-abs-scoop',
    );
    const material = cleanText(textOf(localMaterial ?? pageMaterial ?? container));
    const writing = this._isWritingTextInput(container, directions, material);
    const title =
      textOf(container.querySelector('.ques-title, .question-number')) || textOf(container);
    const fallbackTitle = cleanText(title) || cleanText(directions);
    const materialSnippet = material.slice(0, 500);
    const questions: Question[] = [];
    for (const textarea of textareas) {
      let stem: string;
      let element: Element;
      if (writing) {
        const scoop =
          textarea.closest('.fe-scoop, .question-common-abs-scoop') ?? container;
        element = scoop;
        const number = textOf(scoop.querySelector('.question-number'));
        const label =
          textOf(scoop.querySelector('.question-inputbox-header, .ques-title')) ||
          attr(textarea, 'placeholder');
        stem = stripQuestionNumbering(
          number && label && !label.includes(number) ? `题${number}: ${label}` : label || number,
        );
        if (!stem) stem = fallbackTitle;
      } else {
        const box =
          textarea.closest('.question-inputbox') ??
          textarea.closest('.question-common-abs-reply') ??
          container;
        element = box;
        stem = this._inputboxStem(box) || fallbackTitle;
      }
      // 关键不变量：题干 100% 保留。写作模式只截材料片段，绝不截题干。
      const parts = [
        writing && materialSnippet ? `【写作提纲/材料】\n${materialSnippet}` : '',
        stem ? (writing ? `【问题】\n${stem}` : stem) : '',
      ].filter(Boolean);
      questions.push({
        number: 0,
        text: cleanText(parts.join('\n\n')),
        q_type: QuestionType.TEXT,
        element,
        inputs: [textarea],
        blank_count: 1,
        directions: directions || title,
        banked_blanks: [{ index: questions.length, words: stem, question_text: stem, input: textarea }],
      });
    }
    return questions;
  }

  private _parseFillIn(container: Element): ParseResult {
    if (container.querySelector('.option-wrapper .option, .banked-options .option')) return null;
    // B-9：按 Python `safe_find_elements` 的顺序取第一个命中的选择器家族，
    // 不再把无关的 `<input>`（如 checkbox）全量合并进来；
    // 若页内存在 `.fe-scoop` 空位（如左侧视频+右侧填空），不因 `.layout-material-container` 误拦截。
    const scoops = queryAll(container, '.fe-scoop input:not([type="hidden"])', this.win);
    let inputs: Element[] = [];
    if (scoops.length) {
      inputs = scoops;
    } else {
      if (container.querySelector('.layout-material-container, textarea.question-textarea-content')) {
        return null;
      }
      for (const selector of FILL_INPUT_FAMILIES) {
        const found = queryAll(container, selector, this.win);
        if (found.length) {
          inputs = found;
          break;
        }
      }
    }
    inputs = sortInputs(inputs);
    if (!inputs.length) return null;
    if (inputs.length === 1) {
      const placeholder = attr(inputs[0], 'placeholder').toLowerCase();
      if (placeholder.includes('word') || placeholder.includes('不少于')) return null;
    }
    const directions = directionTextOf(container.ownerDocument);
    const firstLetters = /\b(?:first|initial)\s+letters?\b/i.test(directions);
    const blanks: BlankItem[] = inputs.map((inp, index) => {
      const leading = extractLeadingText(inp, container);
      let hint = looksLikeGivenPrefix(leading.hint) ? leading.hint : '';
      if (firstLetters) {
        const match = /\b([A-Za-z]{1,4})$/.exec(leading.leading);
        hint = match && looksLikeGivenPrefix(match[1]) ? match[1] : hint;
      }
      return {
        index,
        hint,
        left_context: leading.leading,
        right_context: leading.trailing,
      };
    });
    const clone = container.cloneNode(true) as Element;
    [...clone.querySelectorAll('input, textarea')].forEach((inp, index) => {
      inp.replaceWith(` 【空${index + 1}】 `);
    });
    const text = cleanText(textOf(clone)).slice(0, 6000);
    return {
      number: 0,
      text,
      q_type: QuestionType.FILL_IN,
      element: container,
      inputs,
      banked_blanks: blanks,
      blank_count: inputs.length,
      directions,
    };
  }

  private _parseGenericReply(container: Element): ParseResult {
    const doc = container.ownerDocument;
    const directions = directionTextOf(doc);
    const mediaPage =
      Boolean(doc.querySelector('video, audio')) ||
      /summari|summarize|translat|总结|概括|翻译/i.test(directions);
    if (!mediaPage) return null;
    const textarea = first<HTMLTextAreaElement>(container, ['textarea']);
    if (textarea && isReallyVisible(textarea, this.win)) {
      return {
        number: 0,
        text: containerText(container),
        q_type: QuestionType.TEXT,
        element: container,
        inputs: [textarea],
        blank_count: 1,
        directions,
      };
    }
    const scoopInput = first<HTMLInputElement>(container, ['.fe-scoop input:not([type="hidden"])']);
    if (scoopInput && isReallyVisible(scoopInput, this.win)) {
      return {
        number: 0,
        text: containerText(container),
        q_type: QuestionType.TEXT,
        element: container,
        inputs: [scoopInput],
        blank_count: 1,
        directions,
      };
    }
    const editable = first<HTMLElement>(container, [
      '[contenteditable="true"]',
      '[role="textbox"]',
    ]);
    if (editable && isReallyVisible(editable, this.win)) {
      return {
        number: 0,
        text: containerText(container),
        q_type: QuestionType.TEXT,
        element: container,
        inputs: [editable as unknown as HTMLTextAreaElement],
        blank_count: 1,
        directions,
      };
    }
    return null;
  }

  private _parseItestRow(container: Element): ParseResult {
    if (!container.matches('.css-danxuan.row') || !container.closest('.itest-section')) {
      return null;
    }
    const section = container.closest('.itest-section');
    const quesSet = container.closest('.itest-ques-set');
    const sectionTitle = textOf(section?.querySelector(':scope > .title'));
    const directionText = textOf(
      section?.querySelector(':scope > .itest-direction .text, :scope > .itest-direction dd'),
    );
    const directions = [sectionTitle, directionText].filter(Boolean).join('\n');

    const radios = queryAllRaw(container, 'input[type="radio"]');
    if (radios.length > 0) {
      const options = extractOptions(container, this.win);
      if (!options.length) return null;
      const numRaw =
        textOf(container.querySelector('.option-head .nu')) || attr(radios[0], 'qindex');
      const num = parseInt(numRaw.replace(/\D+/g, ''), 10) || 0;
      return {
        number: num,
        text: num ? `Question ${num}` : 'Listening Question',
        q_type: QuestionType.SINGLE_CHOICE,
        element: container,
        group: quesSet ?? section,
        options,
        directions,
        blank_count: 1,
      };
    }

    const blanks = this._visible(
      container,
      'input.blankinput[type="text"], input[type="text"]',
    );
    if (blanks.length > 0) {
      const num = parseInt(attr(blanks[0], 'qindex').replace(/\D+/g, ''), 10) || 0;
      const passageRoot = container.querySelector('.option-head span') ?? container;
      const clone = passageRoot.cloneNode(true) as Element;
      for (const inp of clone.querySelectorAll('input')) {
        inp.replaceWith(container.ownerDocument.createTextNode('____'));
      }
      const text = cleanText(clone.textContent ?? '');
      return {
        number: num,
        text: text || `Dictation (${blanks.length} blanks)`,
        q_type: QuestionType.FILL_IN,
        element: container,
        group: quesSet ?? section,
        inputs: blanks,
        directions,
        blank_count: blanks.length,
      };
    }
    return null;
  }

  /** 对单个容器按 23 策略链顺序解析。 */
  parseContainer(container: Element): Question[] {
    const doc = container.ownerDocument;
    const directions = directionTextOf(doc);
    const chain: Array<() => ParseResult> = [
      () => this._parseRolePlay(container),
      () => this._parseItestRow(container),
      () => this._parseParagraphMatching(container),
      () => this._parseVocabularyReadAloud(container),
      () => this._parseOralAloud(container),
      () => this._parseVideoDub(container),
      () => this._parseVideo(container),
      () => this._parseAudio(container),
      () => this._parseDiscussionBoard(container),
      () => this._parseRecord(container),
      () => this._parseChecklist(container),
      () => this._parseSelfCheck(container),
      () => this._parseEvaluation(container),
      () => this._parseSorting(container),
      () => this._parseVocabularyFlashcard(container),
      () => this._parseVocabularyTest(container, extractOptions(container, this.win)),
      () => this._parseDropdown(container),
      () => this._parseBankedCloze(container),
      () => this._parseMatching(container, directions),
      () => this._parseListeningFillIn(container, directions),
      () => this._parseStandardChoice(container, directions),
      () => this._parseMyVoiceText(container),
      () => this._parseTextInput(container, directions),
      () => this._parseFillIn(container),
      () => this._parseGenericReply(container),
    ];
    for (const attempt of chain) {
      if (this.signal?.aborted) return [];
      let result: ParseResult;
      try {
        result = attempt();
      } catch (error) {
        this._markIncomplete(
          `解析容器时异常：${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      }
      if (!result) continue;
      const questions = Array.isArray(result) ? result : [result];
      if (questions.length) return questions;
    }

    // 没有策略命中：如果容器内有可见的可交互控件，说明题面结构未被识别。
    const interactive = [...container.querySelectorAll(INTERACTIVE_SELECTOR)].filter((element) =>
      isReallyVisible(element, this.win),
    );
    if (interactive.length) {
      this._markIncomplete(
        `未解析的可交互容器：${interactive[0].tagName.toLowerCase()} ${classOf(interactive[0]).slice(0, 80)}`,
      );
    }
    return [];
  }

  /** 解析整页；遇到策略未识别的交互容器时保持 `incomplete = true`。 */
  parseAll(doc?: Document | null): Question[] {
    this.incomplete = false;
    this.lastError = '';
    const target = this._doc(doc);
    if (!target) {
      this._markIncomplete('无法定位当前文档');
      return [];
    }
    // B-15：讨论板整页只出一道题，避免多个 layout 容器重复发帖 / 重复解析
    const board = this._parseDiscussionBoardPage(target);
    if (board && !Array.isArray(board)) {
      board.number = 1;
      return [board];
    }
    const containers = this.findContainers(target);
    const questions: Question[] = [];
    for (const container of containers) {
      if (this.signal?.aborted) break;
      const parsed = this.parseContainer(container);
      for (const question of parsed) {
        question.number = questions.length + 1;
        questions.push(question);
      }
    }
    return questions;
  }

  /**
   * `_page_needs_answer` 的 DOM 探针版：依次查找可见作答控件，
   * 没有控件时回退到「当前可见题目容器数量」供编排器判定 `skipped_no_answer`。
   */
  pageNeedsAnswer(doc?: Document | null): { needsAnswer: boolean; nonAnswerContainers: number } {
    const target = this._doc(doc);
    if (!target) return { needsAnswer: false, nonAnswerContainers: 0 };
    for (const selector of ANSWER_WIDGET_SELECTORS) {
      let elements: Element[] = [];
      try {
        elements = [...target.querySelectorAll(selector)];
      } catch {
        continue;
      }
      for (const element of elements) {
        if (element.closest('.popupBox, .questionReplyBox, .video-popup')) continue;
        if (isReallyVisible(element, this.win)) {
          return { needsAnswer: true, nonAnswerContainers: 0 };
        }
      }
    }
    const containers = this.findContainers(target).filter((element) =>
      isReallyVisible(element, this.win),
    );
    if (containers.length > 0) {
      return { needsAnswer: false, nonAnswerContainers: containers.length };
    }
    // 容器还没渲染出来（loading 中）时保持 0，交给编排器继续等待并最终报错，
    // 避免把「还没加载」误判成「无需作答」而自动跳过。
    if (queryAll(target, LOADING_INDICATOR_SELECTOR, this.win).length > 0) {
      return { needsAnswer: false, nonAnswerContainers: 0 };
    }
    // Quotation / 导语 / 纯阅读页：没有任何作答控件，但有可见的图片或成段文字。
    const display = queryAll(target, DISPLAY_CONTAINER_SELECTOR, this.win).filter(
      (element) =>
        textOf(element).length >= 6 ||
        [...element.querySelectorAll('img')].some((img) =>
          isReallyVisible(img, this.win),
        ),
    );
    return { needsAnswer: false, nonAnswerContainers: display.length };
  }

  /** 纯音频页：所有可见 `.layoutBody-container` 都是 AUDIO，且无任何题型控件。 */
  isAudioOnlyPage(doc?: Document | null): boolean {
    const target = this._doc(doc);
    if (!target) return false;
    const bodies = queryAll(target, '.layoutBody-container', this.win);
    if (!bodies.length) return false;
    if (
      target.querySelector(
        '.sequence-view, .sortable-list-wrapper, .question-common-abs-fill, ' +
          '.question-common-abs-choice, .question-common-abs-banked-cloze, .question-common-abs-dropdown',
      )
    ) {
      return false;
    }
    return bodies.every((body) => {
      const audio = body.querySelector('audio[src]:not([src=""]), audio source[src]');
      if (!audio) return false;
      return !body.querySelector(
        'video, textarea, input:not([type="hidden"]), .fe-scoop, .option, .ant-radio-wrapper, ' +
          '.ant-checkbox-wrapper, .oral-paragraph-container, .oral-study-sentence',
      );
    });
  }

  /**
   * 已提交并停留在「答案解析 / 查看答题小结」视图。
   *
   * 判定口径：存在解析视图证据（`查看答题小结` / `答案解析` / `评分评语`），
   * 且没有可编辑作答控件、也没有可见的提交按钮 —— 此时既不该作答也不该重做。
   */
  isSubmittedAnalysisView(doc?: Document | null): boolean {
    const target = this._doc(doc);
    if (!target?.body) return false;
    const bodyText = `${target.body.textContent ?? ''}`;
    const normalized = bodyText.replace(/\s+/g, '');
    const hasSummary = normalized.includes('查看答题小结');
    const hasAnalysis =
      /答案解析|评分评语/.test(bodyText) &&
      queryAll(target, '.component-analysis, [class*="analysis"]', this.win).length > 0;
    const currentUrl = (() => {
      try {
        return target.defaultView?.location?.href ?? '';
      } catch {
        return '';
      }
    })();
    const isReviewUrl = /[?&#]sequence=review\b/i.test(currentUrl);
    const hasReference = /\bReference\s*:/i.test(bodyText);
    if (!hasSummary && !hasAnalysis && !isReviewUrl && !hasReference) return false;
    // 仍可编辑 → 用户还没提交，不能当成解析视图。
    if (
      queryAll(
        target,
        'textarea, input:not([type="hidden"]), [contenteditable="true"]',
        this.win,
      ).length
    ) {
      return false;
    }
    // 还有「提交 / 交卷」→ 本页仍可提交，交给正常作答流程。
    const pendingSubmit = queryAll(target, 'button, a.btn, .btn, a', this.win).find(
      (element) => /^(?:提交|交卷|确认提交|提交答案)$/.test(textOf(element).replace(/\s+/g, '')),
    );
    return !pendingSubmit;
  }

  /**
   * 附件上传题（`.question-multi-file-upload` / 拖拽上传区）：明确不在适配范围内。
   *
   * 只认「附件上传」结构（多文件上传 / 拖拽区 / 题目内 file input），
   * My Voice 这类录音题由独立策略处理，不走这里。
   */
  isAttachmentUploadQuestion(question: Question | null | undefined): boolean {
    const root = question?.element as Element | null | undefined;
    if (!root) return false;
    if (
      matchesAny(
        root,
        '.question-multi-file-upload, .unipus-upload-drag, .ant-upload-drag',
      )
    ) {
      return true;
    }
    return Boolean(
      root.querySelector?.(
        '.question-multi-file-upload, .unipus-upload-drag, .ant-upload-drag',
      ),
    );
  }
}

/** 便捷入口：一次性解析。 */
export function parseV2Questions(
  doc: Document,
  options: V2ParserOptions = {},
): Question[] {
  return new V2QuestionParser(options).parseAll(doc);
}

/** 供执行器复用：答案数组里的字母序列校验。 */
export function questionOptionLetters(question: Question): string[] {
  return (question.options ?? [])
    .map((option, index) => String(option.letter || String.fromCharCode(65 + index)).toUpperCase())
    .filter(Boolean);
}

/** 供执行器复用：选项 DOM 列表。 */
export function questionOptionElements(question: Question): Element[] {
  return (question.options ?? [])
    .map((option) => option.element)
    .filter((element): element is Element => Boolean(element));
}

/** 供执行器复用：link items 拆分。 */
export function splitLinkItems(items: readonly LinkItem[]): {
  prompts: LinkItem[];
  options: LinkItem[];
} {
  return {
    prompts: items.filter((item) => item.side === 'right'),
    options: items.filter((item) => item.side === 'left'),
  };
}
