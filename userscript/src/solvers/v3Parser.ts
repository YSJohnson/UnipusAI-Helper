/**
 * v3 ipublish 题组解析器（`PublishQuestionParser`）。
 *
 * 题组类型映射、题干清洗、已有作答检测严格对齐 `test_publish_quiz.py` 契约：
 * - 下拉占位符白名单不算已答；
 * - 连线题按 `.react-flow__edge` 数判定；
 * - `LINK_MATCH` 的多个 DOM 节点不参与「小题数不符」检查。
 */

import type { BlankItem, LinkItem, OptionItem, Question, RecordItem } from '../types/models';
import { QuestionType } from '../types/models';
import { cleanText, elementText, isReallyVisible } from '../browser/domUtils';
import { sleep } from '../core/py';
import { isSelectedCssClasses } from './v2Parser';
import { speakingIntent } from './speaking/intent';

export type PublishGroupKind =
  | 'choice'
  | 'true_false'
  | 'fill'
  | 'dropdown'
  | 'text'
  | 'upload'
  | 'ai_oral'
  | 'skip'
  | 'link_match'
  | 'record'
  | 'sorting'
  | 'unknown';

export interface PublishGroupRef {
  element: Element;
  type: string;
  kind: PublishGroupKind;
  visible: boolean;
  [key: string]: unknown;
}

export interface PublishPassage {
  element: Element;
  text: string;
}

export interface PublishSortRow {
  option_id: string;
  index: number;
  element: Element;
}

export interface PublishQuestion extends Question {
  group_kind: PublishGroupKind;
  group_type: string;
  question_id?: string;
  blank_ids?: string[];
  is_evaluation?: boolean;
  node_count?: number;
  sample_audio?: string[];
  prep_seconds?: number;
  sort_rows?: PublishSortRow[];
  /** 实际 input/textarea 数（用于单元测试预扫描空位校验）。 */
  actual_inputs?: number;
}

/** `GROUP_KINDS`（`spec_main.md` §3.11）。 */
export const GROUP_KINDS: Readonly<Record<string, PublishGroupKind>> = {
  single_choice_group: 'choice',
  multiple_choice_group: 'choice',
  multi_choice_group: 'choice',
  evaluation_group: 'choice',
  true_false_group: 'true_false',
  fill_blanks_group: 'fill',
  fill_blanks_choice_group: 'fill',
  fill_blanks_dropdown_group: 'dropdown',
  short_answer_group: 'text',
  translation_group: 'text',
  writing_group: 'text',
  multi_media_upload_group: 'upload',
  ai_oral_practice_group: 'ai_oral',
  rich_text_read_group: 'skip',
  discussion_group: 'skip',
  text_match_group: 'link_match',
  oral_personal_state_group: 'record',
  oral_sentence_scoop_group: 'record',
  vocabulary_group: 'record',
  sequence_group: 'sorting',
};

/** 未知组类型时，用小题 `data-ipublish-question-type` 反推。 */
export const QUESTION_TYPE_KINDS: Readonly<Record<string, PublishGroupKind>> = {
  single_choice: 'choice',
  multiple_choice: 'choice',
  multi_choice: 'choice',
  evaluation: 'choice',
  true_false: 'true_false',
  fill_blanks: 'fill',
  fill_blanks_choice: 'fill',
  fill_blanks_dropdown: 'dropdown',
  dropdown: 'dropdown',
  short_answer: 'text',
  translation: 'text',
  writing: 'text',
  text: 'text',
  text_match: 'link_match',
  link_match: 'link_match',
  record: 'record',
  oral: 'record',
  sorting: 'sorting',
  sequence: 'sorting',
};

export const TITLE_NOISE_WORDS: readonly string[] = [
  '自动判题',
  'AI判题',
  'AI 判题',
  '计分',
  '已提交',
  '重新作答',
  '提交',
];

export const DROPDOWN_PLACEHOLDERS: readonly string[] = [
  '请选择',
  '请选择...',
  '请作答',
  '点击选择',
  'please select',
  'select one',
  'choose',
  '--- choose ---',
  '...',
  '-',
  '--',
];

export const SUBMITTED_KEYWORDS: readonly string[] = [
  '重新作答',
  '已提交',
  '查看答案',
  '已批改',
];

const GROUP_SELECTOR = '[data-ipublish-question-group-type]';
const GROUP_CONTAINER_FALLBACK_SELECTOR = '[class*="i-question_i-question-container"]';
const QUESTION_NODE_SELECTOR = '[data-question-id]';
const SAMPLE_AUDIO_SELECTOR =
  '[class*="answer_sample-audio-wrapper"] audio, [class*="q-oral-vocabulary-content_media"] audio';

/** 识别未识别容器可适配特征时尝试的节点选择器。 */
const CONTAINER_FEATURE_SELECTORS: readonly string[] = [
  '[class*="strongListView"]',
  '[role="radio"]',
  '[role="checkbox"]',
  '[data-option-value]',
  '[data-dig-empty-id]',
  '[data-optionid][data-index]',
  'input',
  'textarea',
  'select',
  'button',
];

export interface UnrecognizedContainerInfo {
  reason: string;
  type: string;
  class: string;
  has_options: boolean;
  text: string;
}

export interface V3GroupContainerDetail {
  type: string;
  qid_count: number;
  id: string;
  class: string;
}

export interface V3GroupDiagnostics {
  total_containers: number;
  attr_present: number;
  attr_missing: number;
  attr_empty: number;
  missing_group_type_count: number;
  group_type_unknown_count: number;
  orphan_question_ids: number;
  type_distribution: Record<string, number>;
  question_ids_by_type: Record<string, number>;
  containers: V3GroupContainerDetail[];
  unrecognized_containers: UnrecognizedContainerInfo[];
}

export interface DomTextOptions {
  numbered?: boolean;
  /** `0` = 不截断（Python `limit=None`）。 */
  limit?: number;
}

const BLOCK_TAGS = /^(?:P|DIV|H[1-6]|LI|TR|TABLE|UL|OL|BLOCKQUOTE)$/;
const CELL_TAGS = /^(?:TD|TH)$/;

/** 递归取文本：块级元素换行、表格单元用 `' | '` 分隔（Python `_dom_text`）。 */
function nodeText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.nodeType !== 1) return '';
  const element = node as Element;
  if (element.tagName === 'BR') return '\n';
  const children = [...element.childNodes].map(nodeText).join('');
  if (CELL_TAGS.test(element.tagName)) return `${children.trim()} | `;
  if (BLOCK_TAGS.test(element.tagName)) return `\n${children}\n`;
  return children;
}

function attr(element: Element | null | undefined, name: string): string {
  return String(element?.getAttribute(name) ?? '').trim();
}

function classOf(element: Element | null | undefined): string {
  return element?.getAttribute('class') ?? '';
}

export function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element) || element.textContent || '') : '';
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

/**
 * 不过滤可见性（对应 Python `find_elements`）：隐藏的后续词汇/口语卡里的样音
 * 必须能被读到，否则会把第 1 张卡的音频错用到每一张卡上。
 */
function queryAllRaw(root: ParentNode, selector: string): Element[] {
  try {
    return [...root.querySelectorAll(selector)];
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

export function normalizeDropdownText(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

export function isDropdownPlaceholder(text: unknown): boolean {
  const normalized = normalizeDropdownText(text);
  if (!normalized) return true;
  const raw = String(text ?? '').trim().toLowerCase();
  if (raw.startsWith('请选择')) return true;
  if (raw.includes('please select') || raw.includes('select one')) return true;
  if (/^-+$/.test(normalized) || /^[.\-—]+$/.test(normalized)) return true;
  if (normalized.includes('choose') && normalized.replace(/[-_—\s]/g, '').includes('choose')) {
    return true;
  }
  return DROPDOWN_PLACEHOLDERS.some((placeholder) => {
    const p = normalizeDropdownText(placeholder);
    return p === normalized || (p.length > 3 && normalized.includes(p));
  });
}

function isSelectedElement(element: Element): boolean {
  if (attr(element, 'aria-checked') === 'true' || attr(element, 'aria-selected') === 'true') {
    return true;
  }
  if (isSelectedCssClasses(classOf(element))) return true;
  const descendant = element.querySelector(
    '[aria-checked="true"], [aria-selected="true"], input:checked',
  );
  if (descendant) return true;
  for (const child of element.querySelectorAll('[class*="selected"], [class*="checked"]')) {
    if (isSelectedCssClasses(classOf(child))) return true;
  }
  return false;
}

/** 抽取题组内顶层小题节点：排除词库芯片 `[data-option-value]` 以及嵌套子 `[data-question-id]`。 */
export function topLevelQuestionNodes(groupEl: Element): Element[] {
  return [...groupEl.querySelectorAll(QUESTION_NODE_SELECTOR)].filter(
    (node) =>
      !node.hasAttribute('data-option-value') &&
      !node.closest(`${QUESTION_NODE_SELECTOR}:not([data-option-value]) ${QUESTION_NODE_SELECTOR}`),
  );
}

function questionNodes(groupEl: Element): Element[] {
  const nodes = topLevelQuestionNodes(groupEl);
  return nodes.length ? nodes : [groupEl];
}

/**
 * `_clean_text` 的换行保留版本（C-08）：
 * - `[ \t]+` → 单空格，逐行去首尾空白；
 * - `\n{3,}` → `\n\n`；
 * - 保留段落换行（翻译/写作出题材料绝不压成一行）。
 */
export function cleanPublishText(text: unknown): string {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n');
  const normalized = raw
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n');
  return normalized.replace(/\n{3,}/g, '\n\n').trim();
}

/** 剔除题干里的噪声词与得分/小题号（保留段落换行）。 */
export function cleanStemText(text: string): string {
  let value = String(text ?? '');
  for (const word of TITLE_NOISE_WORDS) {
    value = value.split(word).join(' ');
  }
  value = value
    .replace(/得分[：:]\s*\d+(?:\s*分)?/g, ' ')
    .replace(/小题\s*\d+/g, ' ')
    .replace(/^\s*\d+\s*分\s*/g, ' ');
  return cleanPublishText(value);
}

export type SolverLogLike =
  | ((message: string) => void)
  | { log(message: string): unknown };

export interface PublishParserOptions {
  win?: Window | null;
  doc?: Document | null;
  signal?: AbortSignal;
  log?: (message: string) => void;
  logger?: SolverLogLike | null;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class PublishQuestionParser {
  readonly win: Window | null;
  readonly log: (message: string) => void;
  readonly doc: Document | null;
  readonly signal?: AbortSignal;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _now: () => number;
  /** 最近一次 `collectGroups` 的容器总数 / 缺类型 / 未知类型计数（对齐桌面端诊断字段）。 */
  group_container_total = 0;
  missing_group_type_count = 0;
  group_type_unknown_count = 0;
  attr_missing_count = 0;
  attr_empty_count = 0;
  orphan_question_ids = 0;
  unrecognized_containers: UnrecognizedContainerInfo[] = [];
  last_group_diagnostics: V3GroupDiagnostics | null = null;

  constructor(options: PublishParserOptions = {}) {
    this.win = options.win ?? null;
    this.doc = options.doc ?? null;
    this.signal = options.signal;
    this._sleep = options.sleepFn ?? ((ms: number) => (ms > 0 ? sleep(ms, options.signal) : Promise.resolve()));
    this._now = options.now ?? (() => Date.now());
    const logger = options.logger;
    if (options.log) this.log = options.log;
    else if (typeof logger === 'function') this.log = logger;
    else if (logger && typeof logger.log === 'function') {
      this.log = (message) => logger.log(message);
    } else this.log = () => undefined;
  }

  private _kindFromQuestions(groupEl: Element): PublishGroupKind | null {
    const type = attr(groupEl.querySelector('[data-ipublish-question-type]'), 'data-ipublish-question-type') ||
      attr(groupEl, 'data-ipublish-question-type');
    if (type && QUESTION_TYPE_KINDS[type]) return QUESTION_TYPE_KINDS[type];
    if (/choice/i.test(type)) return 'choice';
    if (/fill/i.test(type)) return 'fill';
    if (/record|oral/i.test(type)) return 'record';
    if (/sort|sequence/i.test(type)) return 'sorting';
    if (/text|writing|translation|short_answer/i.test(type)) return 'text';
    if (/true_false/i.test(type)) return 'true_false';
    if (/link|match/i.test(type)) return 'link_match';
    return null;
  }

  /** 记录未识别容器的可适配特征：class 片段、有无选项/输入节点、文本样例。 */
  describeContainer(element: Element, reason = '', groupType = ''): UnrecognizedContainerInfo {
    const cssClass = String(element.getAttribute('class') ?? '').trim().slice(0, 120);
    let hasOptions = false;
    for (const selector of CONTAINER_FEATURE_SELECTORS) {
      try {
        if (element.matches(selector) || element.querySelector(selector)) {
          hasOptions = true;
          break;
        }
      } catch {
        // 忽略非法选择器
      }
    }
    const sampleText = textOf(element).replace(/\s+/g, ' ').trim().slice(0, 60);
    return {
      reason,
      type: groupType || '',
      class: cssClass,
      has_options: hasOptions,
      text: sampleText,
    };
  }

  /** 正文渲染探针：骨架/加载提示（很短且无 Lexical/题目节点）视为尚未渲染。 */
  contentRendered(doc?: Document | null): boolean {
    const target = doc ?? this.doc ?? this.win?.document ?? null;
    if (!target) return false;
    const root = target.querySelector('.editor-content') ?? target.body;
    if (!root) return false;
    const text = String(root.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (root.querySelector('[data-lexical-node-type], [data-question-id]')) return true;
    return text.length >= 20;
  }

  /** 按 DOM 顺序收集题组；同时记录缺属性 / 空属性 / 未知类型 / 孤立题目节点诊断。 */
  collectGroups(doc?: Document | null): PublishGroupRef[] {
    const target = doc ?? this.doc ?? this.win?.document ?? null;
    if (!target) {
      this._resetDiagnostics();
      return [];
    }
    const typedElements = [...target.querySelectorAll(GROUP_SELECTOR)];
    const typedSet = new Set(typedElements);
    const groups: PublishGroupRef[] = [];
    const unrecognized: UnrecognizedContainerInfo[] = [];
    let attrPresent = 0;
    let attrMissing = 0;
    let attrEmpty = 0;
    let missingCount = 0;
    let unknownCount = 0;

    for (const element of typedElements) {
      attrPresent += 1;
      const raw = element.getAttribute('data-ipublish-question-group-type');
      const type = String(raw ?? '').trim();
      if (!type) {
        missingCount += 1;
        if (raw === null) attrMissing += 1;
        else attrEmpty += 1;
        unrecognized.push(this.describeContainer(element, raw === null ? '属性缺失' : '属性为空'));
        continue;
      }
      const kind = GROUP_KINDS[type] ?? this._kindFromQuestions(element) ?? 'unknown';
      if (kind === 'unknown') {
        unknownCount += 1;
        unrecognized.push(this.describeContainer(element, '未知值', type));
      }
      groups.push({
        element,
        type,
        kind,
        visible: isReallyVisible(element, this.win),
      });
    }

    // 有些模板保留容器 class 但丢掉类型属性；按属性是否存在区分，避免重复计数
    let missingClassOnly = 0;
    let classElements: Element[] = [];
    try {
      classElements = [...target.querySelectorAll(GROUP_CONTAINER_FALLBACK_SELECTOR)];
    } catch {
      classElements = [];
    }
    for (const element of classElements) {
      if (typedSet.has(element)) continue;
      if (element.hasAttribute('data-ipublish-question-group-type')) continue;
      missingClassOnly += 1;
      attrMissing += 1;
      missingCount += 1;
      unrecognized.push(this.describeContainer(element, '属性缺失'));
    }

    let orphanCount = 0;
    if (!typedElements.length && !classElements.length) {
      // 组容器属性/类名同时改名时，用题目节点兜底告警，避免整页被当成“只有正文”
      const orphans = [...target.querySelectorAll(QUESTION_NODE_SELECTOR)];
      orphanCount = orphans.length;
      for (const node of orphans) {
        attrMissing += 1;
        missingCount += 1;
        unrecognized.push(this.describeContainer(node, '属性缺失（未找到题组容器）'));
      }
      this.group_container_total = orphans.length;
    } else {
      this.group_container_total = typedElements.length + missingClassOnly;
    }

    this.attr_missing_count = attrMissing;
    this.attr_empty_count = attrEmpty;
    this.missing_group_type_count = missingCount;
    this.group_type_unknown_count = unknownCount;
    this.orphan_question_ids = orphanCount;
    this.unrecognized_containers = unrecognized;

    const typeDistribution: Record<string, number> = {};
    const qidsByType: Record<string, number> = {};
    const containers: V3GroupContainerDetail[] = [];
    for (const group of groups) {
      typeDistribution[group.type] = (typeDistribution[group.type] ?? 0) + 1;
      const qidCount = topLevelQuestionNodes(group.element).length;
      qidsByType[group.type] = (qidsByType[group.type] ?? 0) + qidCount;
      containers.push({
        type: group.type,
        qid_count: qidCount,
        id:
          String(group.element.id || attr(group.element, 'data-group-id') || '').trim() ||
          this.groupKey(group.element, group.type),
        class: String(group.element.getAttribute('class') ?? '').trim().slice(0, 120),
      });
    }
    this.last_group_diagnostics = {
      total_containers: this.group_container_total,
      attr_present: attrPresent,
      attr_missing: attrMissing,
      attr_empty: attrEmpty,
      missing_group_type_count: missingCount,
      group_type_unknown_count: unknownCount,
      orphan_question_ids: orphanCount,
      type_distribution: typeDistribution,
      question_ids_by_type: qidsByType,
      containers,
      unrecognized_containers: unrecognized,
    };
    return groups;
  }

  private _resetDiagnostics(): void {
    this.group_container_total = 0;
    this.missing_group_type_count = 0;
    this.group_type_unknown_count = 0;
    this.attr_missing_count = 0;
    this.attr_empty_count = 0;
    this.orphan_question_ids = 0;
    this.unrecognized_containers = [];
    this.last_group_diagnostics = {
      total_containers: 0,
      attr_present: 0,
      attr_missing: 0,
      attr_empty: 0,
      missing_group_type_count: 0,
      group_type_unknown_count: 0,
      orphan_question_ids: 0,
      type_distribution: {},
      question_ids_by_type: {},
      containers: [],
      unrecognized_containers: [],
    };
  }

  /** `type:id:questionIds`，无 id 时退化为文本前 120 字。 */
  groupKey(element: Element, type?: string): string {
    const groupType = type ?? attr(element, 'data-ipublish-question-group-type');
    const id = element.id || attr(element, 'data-group-id');
    const questionIds = topLevelQuestionNodes(element)
      .map((node) => attr(node, 'data-question-id'))
      .filter(Boolean)
      .join(',');
    if (!id && !questionIds) {
      return `${groupType}:${textOf(element).slice(0, 120)}`;
    }
    return `${groupType}:${id}:${questionIds}`;
  }

  /** 判断元素在题组内是否真正可见（含隐藏祖先与 aria-hidden）。 */
  private _isVisibleWithin(el: Element, root: Element): boolean {
    let node: Element | null = el;
    while (node) {
      const html = node as HTMLElement;
      if (html.hidden === true || node.hasAttribute('hidden')) return false;
      if (attr(node, 'aria-hidden').toLowerCase() === 'true') return false;
      const inlineDisplay = String(html.style?.display ?? '').toLowerCase();
      const inlineVisibility = String(html.style?.visibility ?? '').toLowerCase();
      if (inlineDisplay === 'none' || inlineVisibility === 'hidden' || inlineVisibility === 'collapse') {
        return false;
      }
      try {
        const win = this.win ?? node.ownerDocument?.defaultView ?? null;
        const style = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(node) : null;
        if (style) {
          const display = String(style.display ?? '').toLowerCase();
          const visibility = String(style.visibility ?? '').toLowerCase();
          if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') {
            return false;
          }
        }
      } catch {
        // ignore
      }
      if (node === root) break;
      node = node.parentElement;
    }
    return el.isConnected ? isReallyVisible(el, this.win) : true;
  }

  /** 组提交按钮或可见状态节点命中已提交关键字。 */
  groupSubmitted(element: Element): boolean {
    const buttons = [
      ...element.querySelectorAll(
        '[data-ipublish-event-type="question-submit"], button, [role="button"], [class*="submit"], [class*="btn"]',
      ),
    ].filter((button) => this._isVisibleWithin(button, element));
    if (
      buttons.some((button) =>
        SUBMITTED_KEYWORDS.some((keyword) => textOf(button).replace(/\s+/g, '').includes(keyword)),
      )
    ) {
      return true;
    }
    // 若仍存在可见的待提交按钮，说明题组尚未提交，避免被普通状态占位节点误判。
    const hasPendingSubmitButton = buttons.some((button) => {
      const compact = textOf(button).replace(/\s+/g, '');
      return compact === '提交' || compact === '交卷' || compact === '提交答案';
    });
    if (hasPendingSubmitButton) return false;
    return [
      ...element.querySelectorAll(
        '[class*="status"], [class*="state"], [class*="tag"], [class*="badge"], [class*="tip"], [class*="submit"], [class*="redo"], [class*="retry"]',
      ),
    ].some((el) => {
      if (el.children.length > 2) return false;
      if (el.closest('.editor-content, [class*="option"], [class*="answer_option"]')) return false;
      if (!this._isVisibleWithin(el, element)) return false;
      const compact = textOf(el).replace(/\s+/g, '');
      return compact === '重新作答' || compact === '已提交';
    });
  }

  /**
   * 阅读段落正文（仅 `rich_text_read_group`）：C-04/C-16 ——
   * 用 `domText(group)` 抽取组内全部正文（多段 `.editor-content` / 标题 / 表格），
   * 不再只取第一个 `.editor-content`；阈值对齐 Python `collect_passages`（>= 80）。
   */
  collectPassages(groups: readonly PublishGroupRef[]): string[] {
    const out: string[] = [];
    for (const group of groups) {
      if (group.kind !== 'skip' || group.type !== 'rich_text_read_group') continue;
      const text = this.domText(group.element, { limit: 0 });
      if (text.length >= 80) out.push(text);
    }
    return out;
  }

  /**
   * 组方向：前置最多 12 个段落兄弟 + 首个标题 + 组内非小题正文。
   *
   * C-05/C-17：先定位 `[data-lexical-node-type="question-block"]`，按
   * `data-lexical-node-type` 识别前置块（兼容旧夹具的 class 命名），
   * 遇到第一个不匹配的兄弟/其它题组立即停止；总长上限 12000。
   */
  groupDirection(element: Element): string {
    const parts: string[] = [];
    const block =
      element.closest('[data-lexical-node-type="question-block"]') ?? element;
    for (
      let sibling = block.previousElementSibling;
      sibling && parts.length < 12;
      sibling = sibling.previousElementSibling
    ) {
      if (sibling.matches(GROUP_SELECTOR) || sibling.querySelector(GROUP_SELECTOR)) break;
      const nodeType = attr(sibling, 'data-lexical-node-type');
      const matchesType = /^(?:base-paragraph|paragraph|highlight-block|table|list)$/i.test(
        nodeType,
      );
      const matchesTag = /^(?:P|TABLE|UL|OL|BLOCKQUOTE)$/.test(sibling.tagName);
      const matchesClass = /(?:base-paragraph|paragraph|highlight-block|table|list)/i.test(
        classOf(sibling),
      );
      if (!matchesType && !matchesTag && !matchesClass) break;
      const text = this.domText(sibling, { limit: 12000 });
      if (text) parts.unshift(text);
    }
    for (const title of element.querySelectorAll(
      '[class*="title-content"], [class*="titleContent"]',
    )) {
      if (title.closest(QUESTION_NODE_SELECTOR)) continue;
      const text = textOf(title);
      if (text) {
        parts.push(text);
        break;
      }
    }
    for (const content of element.querySelectorAll('.editor-content')) {
      if (content.closest(QUESTION_NODE_SELECTOR)) continue;
      if (content.closest(GROUP_SELECTOR) !== element) continue;
      const text = this.domText(content, { limit: 12000 });
      if (text) parts.push(text);
    }
    const merged = [...new Set(parts.filter(Boolean))].join('\n');
    return cleanPublishText(merged).slice(0, 12000);
  }

  /** 提取填空位 / 下拉触发器自身的作答文本，排除序号角标（如 `(1)`）与内置图标。 */
  private _blankOwnText(element: Element): string {
    const clone = element.cloneNode(true) as Element;
    for (const noise of clone.querySelectorAll(
      '[class*="digEmptyIndexIcon"], svg, input, textarea',
    )) {
      noise.remove();
    }
    const text = cleanText(clone.textContent ?? '');
    if (!text || /^\(\s*\d+\s*\)$/.test(text) || /^_+$/.test(text)) return '';
    return text;
  }

  /** 已有作答检测（严格按 `test_publish_quiz.py` 契约）。 */
  hasExistingAnswer(groupEl: Element, kind: PublishGroupKind): boolean {
    if (kind === 'choice' || kind === 'true_false') {
      const options = [
        ...groupEl.querySelectorAll(
          '[data-option-value], [class*="answer_option"], [class*="strongItem"], [class*="strongListView"], [role="radio"][aria-posinset], [role="checkbox"]',
        ),
      ];
      return options.some((option) => isSelectedElement(option));
    }
    if (kind === 'fill') {
      for (const input of groupEl.querySelectorAll('input, textarea')) {
        if (String((input as HTMLInputElement).value ?? '').trim()) return true;
      }
      for (const blank of groupEl.querySelectorAll('[data-dig-empty-id]')) {
        // 含原生输入框的填空位已由上方 input.value 检查覆盖；避免将自带 `(1)` 序号角标误判为已作答
        if (blank.querySelector('input:not([type="hidden"]), textarea')) continue;
        const text = this._blankOwnText(blank);
        if (text && !isDropdownPlaceholder(text)) return true;
      }
      return false;
    }
    if (kind === 'dropdown') {
      for (const trigger of this.dropdownTriggers(groupEl)) {
        if (trigger.tagName === 'SELECT') {
          const select = trigger as unknown as HTMLSelectElement;
          const selected = select.options?.[select.selectedIndex]?.textContent ?? '';
          if (!isDropdownPlaceholder(selected)) return true;
          if (String(select.value ?? '').trim()) return true;
        } else {
          const value = this._blankOwnText(trigger);
          if (value && !isDropdownPlaceholder(value)) return true;
        }
      }
      return false;
    }
    if (kind === 'text') {
      for (const field of groupEl.querySelectorAll('textarea, input:not([type="hidden"])')) {
        if (attr(field, 'placeholder') === '请输入') continue;
        if (String((field as HTMLInputElement).value ?? '').trim()) return true;
      }
      return false;
    }
    if (kind === 'link_match') {
      return groupEl.querySelectorAll('.react-flow__edge').length > 0;
    }
    if (kind === 'record') {
      for (const audio of groupEl.querySelectorAll('audio[src]')) {
        if (audio.closest(SAMPLE_AUDIO_SELECTOR)) continue;
        const src = attr(audio, 'src');
        if (/^https?:\/\//i.test(src) && !src.includes('sample')) return true;
      }
      return false;
    }
    return false;
  }

  /** 提取单个填空位内的下拉触发器。 */
  private _dropdownTriggerInBlank(blank: Element): Element {
    const local = first(
      blank,
      [
        '[class*="selectTrigger"]',
        '[class*="digEmptySelectView"]',
        '[role="combobox"]',
        '[class*="select"]',
        'select',
      ],
      this.win,
    );
    return local ?? blank;
  }

  /** 下拉空位触发器（v3 选择器顺序）。 */
  dropdownTriggers(groupEl: Element): Element[] {
    const blanks = [...groupEl.querySelectorAll('[data-dig-empty-id]')].filter(
      (el) => !el.closest('[data-dig-empty-id] [data-dig-empty-id]'),
    );
    const triggers: Element[] = [];
    const seen = new Set<Element>();
    for (const blank of blanks) {
      const fallback = this._dropdownTriggerInBlank(blank);
      if (!seen.has(fallback)) {
        seen.add(fallback);
        triggers.push(fallback);
      }
    }
    if (triggers.length) return triggers;
    const matched = queryAll(
      groupEl,
      '[class*="selectTrigger"], [class*="digEmptySelectView"], [role="combobox"], select',
      this.win,
    );
    for (const element of matched) {
      if (matched.some((other) => other !== element && other.contains(element))) continue;
      if (seen.has(element)) continue;
      seen.add(element);
      triggers.push(element);
    }
    return triggers;
  }

  /**
   * 题干：`.editor-content`（跳过答案解析、选项与题目噪声）。
   *
   * C-03：`limit = 0` 表示不截断（翻译/写作长题干）；默认上限提升到 4000。
   * `skipClass` 用子串匹配（`[class*="..."]`），与 Python `contains(@class, ...)` 一致。
   */
  stemText(node: Element, skipClass = '', limit = 4000): string {
    const candidates = [...node.querySelectorAll('.editor-content')].filter(
      (content) =>
        !content.closest('[class*="q-answer-and-analysis"]') &&
        !content.closest('[class*="options"]') &&
        !content.closest('[class*="answer_option"]') &&
        !content.closest('[class*="strongListView"]') &&
        !content.closest('[data-ipublish-event-type]') &&
        (!skipClass || !content.closest(`[class*="${skipClass}"]`)),
    );
    const parts: string[] = [];
    for (const content of candidates) {
      const text = this.domText(content, { limit: 0 });
      if (text && !parts.includes(text)) parts.push(text);
    }
    const raw = parts.length ? parts.join('\n\n') : this.domText(node, { limit: 0 });
    const cleaned = cleanStemText(raw);
    return limit > 0 ? cleaned.slice(0, limit) : cleaned;
  }

  /**
   * `_dom_text`：克隆清理 + 递归取文本（C-08）。
   *
   * 块级元素前后插入 `\n`，`TD/TH` 用 `' | '` 分隔，`BR` 换成换行；
   * 表格/段落结构不再被压平成一整行。
   */
  domText(node: Element, numberedOrOptions: boolean | DomTextOptions = false): string {
    const options =
      typeof numberedOrOptions === 'boolean'
        ? { numbered: numberedOrOptions }
        : numberedOrOptions;
    const limit = options.limit ?? 4000;
    const clone = node.cloneNode(true) as Element;
    for (const remove of clone.querySelectorAll(
      '[class*="options"], [class*="ListView"], [class*="shortAnswerWrap"], textarea, input, ' +
        'button, [data-ipublish-event-type], [class*="answerPreview"], [class*="upload"], ' +
        '[class*="title-content"], [data-option-value], [class*="answerContent"], ' +
        'audio, video, script, style, [aria-hidden="true"]',
    )) {
      remove.remove();
    }
    if (options.numbered) {
      let index = 0;
      for (const blank of clone.querySelectorAll('span[data-dig-empty-id]')) {
        index += 1;
        blank.textContent = `(${index})`;
      }
    }
    const cleaned = cleanPublishText(nodeText(clone));
    return limit > 0 ? cleaned.slice(0, limit) : cleaned;
  }

  private _questionType(node: Element): string {
    return (
      attr(node.querySelector('[data-ipublish-question-type]'), 'data-ipublish-question-type') ||
      attr(node, 'data-ipublish-question-type')
    );
  }

  private _optionLetter(option: Element, index: number): string {
    const explicit = attr(option, 'data-option-value');
    if (/^[A-Za-z]$/.test(explicit)) return explicit.toUpperCase();
    const label = first(option, [
      '[class*="option-label"]',
      '[class*="optionLabel"]',
      '[class*="index"]',
      '.caption',
    ], this.win);
    const raw = textOf(label).replace(/[.、)\]]/g, '').trim();
    if (/^[A-Za-z]$/.test(raw)) return raw.toUpperCase();
    return String.fromCharCode(65 + index);
  }

  private _optionText(option: Element, letter: string): string {
    const body = first(option, ['.editor-content', '.component-htmlview', 'p'], this.win);
    const text = textOf(body ?? option);
    return cleanText(text.replace(new RegExp(`^${letter}\\s*[.、)\\]:：]\\s*`, 'i'), ''));
  }

  /**
   * C-06：先按 `[class*="strongListView"]` 行解析选项（Python `_choice_options`），
   * 字母取 `[class*="strongItem"]`，正文取首个 `.editor-content`。
   */
  private _strongListOptions(node: Element): OptionItem[] {
    const rows = queryAll(node, '[class*="strongListView"]', this.win);
    const options: OptionItem[] = [];
    rows.forEach((row, index) => {
      const letterElement = first(row, ['[class*="strongItem"]'], this.win);
      if (!letterElement) return;
      const rawLetter = textOf(letterElement).replace(/[.、):：\s]/g, '');
      const letter = /^[A-Za-z]$/.test(rawLetter)
        ? rawLetter.toUpperCase()
        : String.fromCharCode(65 + index);
      const content = first(row, ['.editor-content'], this.win);
      const text = content
        ? textOf(content)
        : cleanText(
            textOf(row).replace(
              new RegExp(`^${letter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[.、)\\]:：]\\s*`, 'i'),
              '',
            ),
          );
      const classes = `${classOf(letterElement)} ${classOf(row)}`;
      options.push({
        letter,
        text,
        element: letterElement,
        is_selected: isSelectedCssClasses(classes, { includeSeleToken: true }),
      });
    });
    return options;
  }

  private _parseChoiceQuestion(node: Element, group: PublishGroupRef): PublishQuestion {
    const evaluation =
      group.type === 'evaluation_group' ||
      /evaluation/i.test(this._questionType(node)) ||
      Boolean(node.querySelector('[role="radio"][aria-posinset]'));
    if (evaluation) {
      const radios = queryAll(
        node.matches('[role="radio"][aria-posinset]')
          ? node
          : node.querySelectorAll('[role="radio"][aria-posinset]').length
            ? node
            : group.element,
        '[role="radio"][aria-posinset], [role="radio"]',
        this.win,
      );
      // 端点标签可能渲染在小题节点内，也可能只在题组内，两处都要找
      const labelNodes = queryAll(node, '[class*="q-rates_title__"]', this.win);
      const labels = (
        labelNodes.length
          ? labelNodes
          : queryAll(group.element, '[class*="q-rates_title__"]', this.win)
      ).map((label) => textOf(label));
      const options: OptionItem[] = radios.map((radio, index) => {
        const posinset = Number(attr(radio, 'aria-posinset') || index + 1);
        const rawText = cleanText(textOf(radio));
        // AntD Rate 的星星会渲染首/尾两个图标，读出 "5 5"/"55" 这类重复文本；
        // 这种情况用 posinset 作为基础文本，其余保留原文本（兼容测试夹具的 poor/ok/great）。
        const duplicated =
          !rawText ||
          rawText === String(posinset) ||
          rawText.replace(/\s+/g, '') === `${posinset}${posinset}`;
        const baseText = duplicated ? String(posinset) : rawText;
        const label =
          index === 0
            ? labels[0] ?? ''
            : index === radios.length - 1
              ? labels[labels.length - 1] ?? labels[0] ?? ''
              : '';
        const withLabel =
          (index === 0 || index === radios.length - 1) && label
            ? `${baseText} (${label})`
            : baseText;
        return {
          letter: String.fromCharCode(64 + posinset),
          text: cleanText(withLabel),
          element: radio,
          is_selected: attr(radio, 'aria-checked') === 'true',
        };
      });
      return {
        number: 0,
        text: this.stemText(node),
        q_type: QuestionType.SINGLE_CHOICE,
        element: node,
        options,
        blank_count: 1,
        is_evaluation: true,
        group_kind: group.kind,
        group_type: group.type,
        question_id: attr(node, 'data-question-id') || undefined,
      };
    }

    let options = this._strongListOptions(node);
    if (!options.length) {
      // 旧版/测试夹具的选项结构（不再把裸 `label` 当选项）
      const rawOptions = queryAll(
        node,
        '[data-option-value], [class*="answer_option"]',
        this.win,
      ).length
        ? queryAll(node, '[data-option-value], [class*="answer_option"]', this.win)
        : queryAll(group.element, '[data-option-value], [class*="answer_option"]', this.win);
      options = rawOptions
        .filter((option) => {
          // 去掉包含另一层选项的外层容器，只保留最内层可点击项。
          const nested = rawOptions.filter(
            (other) => other !== option && option.contains(other),
          );
          if (!nested.length) return true;
          return !option.matches('[data-option-value]');
        })
        .map((option, index) => {
          const letter = this._optionLetter(option, index);
          return {
            letter,
            text: this._optionText(option, letter),
            element: option,
            is_selected: isSelectedElement(option),
          };
        });
    }
    const multiple =
      /multiple|multi_choice/i.test(group.type) ||
      /multiple|multi_choice/i.test(this._questionType(node)) ||
      Boolean(node.querySelector('input[type="checkbox"], [role="checkbox"]'));
    return {
      number: 0,
      text:
        this.stemText(node) ||
        this.domText(node, { limit: 0 }) ||
        this.stemText(group.element),
      q_type: multiple ? QuestionType.MULTIPLE_CHOICE : QuestionType.SINGLE_CHOICE,
      element: node,
      options,
      blank_count: 1,
      group_kind: group.kind,
      group_type: group.type,
      question_id: attr(node, 'data-question-id') || undefined,
    };
  }

  /**
   * C-22：判断题只保留能映射到 T/F 的行（且至少 2 行时严格过滤）；
   * 题干排除 `answer_shortAnswerWrap` 与 `answer_option`。
   */
  private _parseTrueFalse(node: Element, group: PublishGroupRef): PublishQuestion {
    const rawOptions = queryAll(
      node,
      '[data-option-value], [class*="answer_option"]',
      this.win,
    );
    const parsed = rawOptions.map((option, index) => {
      const letter = this._optionLetter(option, index);
      const text = this._optionText(option, letter);
      const upper = text.toUpperCase();
      let mapped = '';
      if (/^(TRUE|T|正确|对|是)$/.test(upper) || upper.startsWith('TRUE')) mapped = 'T';
      else if (/^(FALSE|F|错误|错|否)$/.test(upper) || upper.startsWith('FALSE')) mapped = 'F';
      return { letter, mapped, text, option };
    });
    const valid = parsed.filter((row) => row.mapped);
    const options: OptionItem[] = [];
    for (const row of valid.length >= 2 ? valid : parsed) {
      const letter = row.mapped || row.letter;
      if (options.some((option) => option.letter === letter)) continue;
      options.push({
        letter,
        text: row.text,
        element: row.option,
        is_selected: isSelectedElement(row.option),
      });
    }
    return {
      number: 0,
      text: this.stemText(node, 'answer_shortAnswerWrap') || this.stemText(group.element),
      q_type: QuestionType.TRUE_FALSE,
      element: node,
      options,
      blank_count: 1,
      group_kind: group.kind,
      group_type: group.type,
      question_id: attr(node, 'data-question-id') || undefined,
    };
  }

  /** C-07：词库芯片 `[data-option-value]`（去重保序）。 */
  private _bankedOptions(node: Element): string[] {
    const out: string[] = [];
    for (const chip of queryAllRaw(node, '[data-option-value]')) {
      const value = attr(chip, 'data-option-value');
      if (value && !out.includes(value)) out.push(value);
    }
    return out;
  }

  /** 提取填空位 `span[data-dig-empty-id]` 自带的显式序号（如 `(1)`、`1`）。 */
  private _blankExplicitIndex(blank: Element): number | null {
    const icon = blank.querySelector('[class*="digEmptyIndexIcon"]');
    if (icon) {
      const hit = /^\(?(\d+)\)?$/.exec(cleanText(icon.textContent ?? ''));
      if (hit) {
        const value = Number(hit[1]);
        if (Number.isInteger(value) && value > 0) return value;
      }
    }
    const prevText = cleanText(blank.previousSibling?.textContent ?? '');
    if (prevText) {
      const hit = /\((\d+)\)$/.exec(prevText);
      if (hit) {
        const value = Number(hit[1]);
        if (Number.isInteger(value) && value > 0) return value;
      }
    }
    return null;
  }

  /**
   * 表格填空题常按「列」编号（左列 (1)-(4)、右列 (5)-(9)），但 DOM 按「行」遍历会得到
   * `[(1),(5),(2),(6)...]`。当所有空位都能解析出互不重复的正整数编号且与 DOM 顺序不同时，
   * 按显式编号升序重排，确保与官方答案数组和 AI 编号回答一一对齐。
   */
  private _orderBlanksByIndex<T extends { blank?: Element }>(entries: T[]): T[] {
    if (entries.length <= 1) return entries;
    const keyed = entries.map((entry, domIndex) => ({
      entry,
      domIndex,
      explicit: entry.blank ? this._blankExplicitIndex(entry.blank) : null,
    }));
    const seen = new Set<number>();
    for (const item of keyed) {
      if (item.explicit === null || seen.has(item.explicit)) return entries;
      seen.add(item.explicit);
    }
    const sorted = [...keyed].sort((a, b) => a.explicit! - b.explicit!);
    if (sorted.every((item, idx) => item.domIndex === idx)) return entries;
    return sorted.map((item) => item.entry);
  }

  private _parseFillGroup(group: PublishGroupRef, dropdown: boolean): PublishQuestion[] {
    const nodes = questionNodes(group.element);
    const perNode = nodes.length > 1;
    const groupBankedOptions = this._bankedOptions(group.element);
    const out: PublishQuestion[] = [];
    for (const node of nodes) {
      const localBanked = this._bankedOptions(node);
      const bankedOptions = localBanked.length ? localBanked : groupBankedOptions;
      const blanks = queryAll(node, '[data-dig-empty-id]', this.win).filter(
        (el) => !el.closest('[data-dig-empty-id] [data-dig-empty-id]'),
      );
      const rawFields = queryAll(node, 'input:not([type="hidden"]), textarea', this.win);
      const filteredFields = rawFields.filter((field) => attr(field, 'placeholder') !== '请输入');
      const fields =
        filteredFields.length || !bankedOptions.length ? filteredFields : rawFields;
      const triggers = dropdown
        ? this.dropdownTriggers(perNode ? node : group.element)
        : [];
      const blankCount = dropdown
        ? triggers.length || blanks.length
        : blanks.length || fields.length;
      if (!blankCount) continue;
      const rawEntries: Array<{ blank?: Element; input: Element }> = [];
      for (let index = 0; index < blankCount; index += 1) {
        const blank = blanks[index];
        if (dropdown) {
          const trigger = blank ? this._dropdownTriggerInBlank(blank) : triggers[index];
          rawEntries.push({ blank, input: trigger ?? blank ?? group.element });
          continue;
        }
        const local =
          (blank
            ? first(blank, ['input:not([type="hidden"])', 'textarea'], this.win)
            : null) ?? fields[index];
        if (local) rawEntries.push({ blank, input: local });
        else if (blank) rawEntries.push({ blank, input: blank });
      }
      const ordered = this._orderBlanksByIndex(rawEntries);
      const inputs = ordered.map((entry) => entry.input);
      const bankedBlanks: BlankItem[] = ordered.map((entry, index) => ({
        index,
        id: attr(entry.input, 'data-dig-empty-id') || attr(entry.blank, 'data-dig-empty-id'),
        hint: '',
      }));
      out.push({
        number: 0,
        text: this.domText(node, true) || this.stemText(node),
        q_type: dropdown ? QuestionType.DROPDOWN_SELECT : QuestionType.FILL_IN,
        element: node,
        inputs,
        banked_blanks: bankedBlanks,
        ...(bankedOptions.length ? { banked_options: bankedOptions } : {}),
        blank_count: blankCount,
        actual_inputs: fields.length,
        blank_ids: bankedBlanks.map((blank) => String(blank.id ?? '')),
        group_kind: group.kind,
        group_type: group.type,
        question_id: attr(node, 'data-question-id') || undefined,
      });
    }
    if (!out.length) {
      // 整组只有一个空位且没有 data-question-id 节点
      const blanks = queryAll(group.element, '[data-dig-empty-id]', this.win).filter(
        (el) => !el.closest('[data-dig-empty-id] [data-dig-empty-id]'),
      );
      const rawFields = queryAll(
        group.element,
        'input:not([type="hidden"]), textarea',
        this.win,
      );
      const filteredFields = rawFields.filter((field) => attr(field, 'placeholder') !== '请输入');
      const fields =
        filteredFields.length || !groupBankedOptions.length ? filteredFields : rawFields;
      const triggers = dropdown ? this.dropdownTriggers(group.element) : [];
      const count = dropdown ? triggers.length || blanks.length : blanks.length || fields.length;
      if (count) {
        const rawEntries: Array<{ blank?: Element; input: Element }> = [];
        for (let index = 0; index < count; index += 1) {
          const blank = blanks[index];
          const input = dropdown
            ? (blank ? this._dropdownTriggerInBlank(blank) : triggers[index])
            : ((blank
                ? first(blank, ['input:not([type="hidden"])', 'textarea'], this.win)
                : null) ?? blank ?? fields[index]);
          if (input) rawEntries.push({ blank, input });
        }
        const ordered = this._orderBlanksByIndex(rawEntries);
        const inputs = ordered.map((entry) => entry.input);
        const bankedBlanks: BlankItem[] = ordered.map((entry, index) => ({
          index,
          id: attr(entry.input, 'data-dig-empty-id') || attr(entry.blank, 'data-dig-empty-id'),
        }));
        out.push({
          number: 0,
          text: this.domText(group.element, true) || this.stemText(group.element),
          q_type: dropdown ? QuestionType.DROPDOWN_SELECT : QuestionType.FILL_IN,
          element: group.element,
          inputs,
          banked_blanks: bankedBlanks,
          ...(groupBankedOptions.length ? { banked_options: groupBankedOptions } : {}),
          blank_count: count,
          actual_inputs: fields.length,
          blank_ids: bankedBlanks.map((blank) => String(blank.id ?? '')),
          group_kind: group.kind,
          group_type: group.type,
        });
      }
    }
    return out;
  }

  private _parseText(group: PublishGroupRef): PublishQuestion[] {
    const nodes = questionNodes(group.element);
    const perNode = nodes.length > 1;
    const out: PublishQuestion[] = [];
    for (const node of nodes) {
      const fields = queryAll(node, 'textarea, input:not([type="hidden"])', this.win).filter(
        (field) => attr(field, 'placeholder') !== '请输入',
      );
      if (!fields.length) continue;
      out.push({
        number: 0,
        // C-03：翻译/写作/简答题题干绝不截断（`limit = 0`）
        text: this.stemText(node, '', 0) || this.stemText(group.element, '', 0),
        q_type: QuestionType.TEXT,
        element: node,
        inputs: fields,
        blank_count: fields.length,
        actual_inputs: fields.length,
        group_kind: group.kind,
        group_type: group.type,
        question_id: attr(node, 'data-question-id') || undefined,
      });
      if (!perNode) break;
    }
    return out;
  }

  private _linkLabel(text: string, numbered: boolean): string {
    return cleanText(
      String(text ?? '').replace(
        numbered ? /^\s*\d{1,2}\s*[.、:：)）]\s+/ : /^\s*[A-Za-z]\s*[.、:：)）]\s+/,
        '',
      ),
    );
  }

  /**
   * `LINK_MATCH`：等待所有 `.react-flow__node` 渲染出文本。
   *
   * 对齐 Python `_link_nodes`（`LINK_NODE_WAIT_SECONDS = 12`）：超时后仍返回当前节点，
   * 由调用方用 `_parseLinkMatch` 保留空文本占位，避免下标错位。
   */
  async waitLinkNodes(
    groupEl: Element,
    timeoutMs = 12000,
    pollMs = 300,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const nodes = [...groupEl.querySelectorAll('.react-flow__node')];
    if (!nodes.length) return false;
    const ready = (): boolean =>
      nodes.every((node) => cleanText(node.textContent ?? '') !== '');
    if (ready()) return true;
    const timeout = Math.max(0, timeoutMs);
    const interval = Math.max(1, Math.trunc(pollMs));
    const maxAttempts = Math.max(1, Math.ceil(timeout / interval) + 1);
    const start = this._now();
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if ((signal ?? this.signal)?.aborted) return ready();
      if (this._now() - start >= timeout) break;
      try {
        await this._sleep(interval);
      } catch {
        break;
      }
      if (ready()) return true;
    }
    return ready();
  }

  private _parseLinkMatch(group: PublishGroupRef): PublishQuestion[] {
    const nodes = queryAllRaw(group.element, '.react-flow__node');
    if (nodes.length < 2) return [];
    const prompts: Array<{ text: string; element: Element }> = [];
    const options: Array<{ text: string; element: Element }> = [];
    nodes.forEach((node, index) => {
      const side = attr(node.querySelector('.react-flow__handle'), 'data-handlepos');
      // P1-3：空文本节点保留占位，绝不 continue 导致 prompts/options 下标错位。
      const text = cleanText(node.textContent ?? '') || `#${index + 1}`;
      if (side === 'right') prompts.push({ text, element: node });
      else if (side === 'left') options.push({ text, element: node });
    });
    if (!prompts.length || !options.length) return [];
    const linkItems: LinkItem[] = [
      ...prompts.map((prompt, index) => ({
        id: attr(prompt.element, 'data-id') || `prompt-${index}`,
        side: 'right',
        text: this._linkLabel(prompt.text, true),
      })),
      ...options.map((option, index) => ({
        id: attr(option.element, 'data-id') || `option-${index}`,
        side: 'left',
        text: this._linkLabel(option.text, false),
      })),
    ];
    const optionItems: OptionItem[] = options.map((option, index) => ({
      letter: String.fromCharCode(65 + index),
      text: this._linkLabel(option.text, false),
      element: option.element,
    }));
    return [
      {
        number: 0,
        text: this.groupDirection(group.element) || this.stemText(group.element),
        q_type: QuestionType.LINK_MATCH,
        element: group.element,
        link_items: linkItems,
        options: optionItems,
        blank_count: prompts.length,
        node_count: nodes.length,
        group_kind: group.kind,
        group_type: group.type,
      },
    ];
  }

  private _parseRecord(group: PublishGroupRef): PublishQuestion[] {
    const nodes = questionNodes(group.element);
    // P1-1：样音不看可见性（Python `find_elements`），否则隐藏卡片会全部回落到第 1 张卡的音频
    const sampleAudios = queryAllRaw(group.element, SAMPLE_AUDIO_SELECTOR)
      .map((audio) => attr(audio, 'src'))
      .filter(Boolean);
    const prepText = textOf(
      group.element.querySelector('[class*="i-record-count-down_title-wrapper"]'),
    );
    const prepMatch = /准备时长\s*(\d{2})\s*:\s*(\d{2})/.exec(prepText);
    const prepSeconds = prepMatch ? Number(prepMatch[1]) * 60 + Number(prepMatch[2]) : 0;
    const hideTextGroup =
      group.type === 'oral_sentence_scoop_group' ||
      group.type === 'oral_personal_state_group';
    const out: PublishQuestion[] = [];
    for (const node of nodes) {
      // C-11：只读小题自己的样音，不再回退到组级样音（否则 Q2 会重复 Q1 的音频）
      const localAudios = queryAllRaw(node, SAMPLE_AUDIO_SELECTOR)
        .map((audio) => attr(audio, 'src'))
        .filter(Boolean);
      const stem = this.stemText(node);
      // Python `_parse_record`：scoop / personal_state 且无样音时隐藏题干正文，
      // 其余题型保留可读题干（C-13）
      const itemText = hideTextGroup && !localAudios.length ? '' : stem;
      const items: RecordItem[] = localAudios.length
        ? localAudios.map((url) => ({ url, text: itemText, group_type: group.type }))
        : [{ url: '', text: itemText, group_type: group.type }];
      out.push({
        number: 0,
        text: stem || this.stemText(group.element),
        q_type: QuestionType.RECORD,
        element: node,
        record_items: items,
        blank_count: 1,
        sample_audio: localAudios,
        prep_seconds: prepSeconds,
        needs_speech_script: items.every(
          (item) => !String(item.url ?? '').trim() && !String(item.text ?? '').trim(),
        ),
        group_kind: group.kind,
        group_type: group.type,
        question_id: attr(node, 'data-question-id') || undefined,
      });
    }
    if (!out.length) {
      // 组级空节点回退：这里才允许使用组级样音
      const stem = this.stemText(group.element);
      const itemText = hideTextGroup && !sampleAudios.length ? '' : stem;
      const items: RecordItem[] = sampleAudios.length
        ? sampleAudios.map((url) => ({ url, text: itemText, group_type: group.type }))
        : [{ url: '', text: itemText, group_type: group.type }];
      out.push({
        number: 0,
        text: stem,
        q_type: QuestionType.RECORD,
        element: group.element,
        record_items: items,
        blank_count: 1,
        sample_audio: sampleAudios,
        prep_seconds: prepSeconds,
        needs_speech_script: items.every(
          (item) => !String(item.url ?? '').trim() && !String(item.text ?? '').trim(),
        ),
        group_kind: group.kind,
        group_type: group.type,
      });
    }
    if (group.type !== 'vocabulary_group' && group.type !== 'oral_sentence_scoop_group') {
      const directions = this.groupDirection(group.element);
      const intent = speakingIntent(directions);
      for (const question of out) {
        question.directions = directions;
        question.speaking_intent = intent ?? (
          group.type === 'oral_personal_state_group' && !question.sample_audio?.length ? 'answer' : 'unknown'
        );
        question.needs_speech_script = question.speaking_intent !== 'read';
      }
    }
    return out;
  }

  /**
   * C-14：`sequence_group` 按 `[data-question-id]` 逐小题拆分（Python `_parse_sequence`），
   * 每个节点独立成一道 SORTING 题，选项字母按节点内 DOM 顺序编号。
   */
  private _parseSorting(group: PublishGroupRef): PublishQuestion[] {
    const nodes = questionNodes(group.element);
    const out: PublishQuestion[] = [];
    for (const node of nodes) {
      const rows = queryAll(node, '[data-optionid][data-index]', this.win).sort(
        (left, right) => Number(attr(left, 'data-index')) - Number(attr(right, 'data-index')),
      );
      if (!rows.length) continue;
      const options: OptionItem[] = rows.map((row, index) => ({
        letter: String.fromCharCode(65 + index),
        text: this.domText(row) || textOf(row),
        element: row,
      }));
      out.push({
        number: 0,
        text: this.stemText(group.element) || this.groupDirection(group.element),
        q_type: QuestionType.SORTING,
        element: node,
        options,
        blank_count: rows.length,
        sort_rows: rows.map((row, index) => ({
          option_id: attr(row, 'data-optionid'),
          index: Number(attr(row, 'data-index')),
          element: row,
        })),
        group_kind: group.kind,
        group_type: group.type,
        question_id: attr(node, 'data-question-id') || undefined,
      });
    }
    return out;
  }

  /** 解析单个题组；不支持/空组返回 `[]`。小题号从 1 递增（Python `start_number=1`）。 */
  parseGroup(groupRef: PublishGroupRef): PublishQuestion[] {
    const parsed = this._parseGroup(groupRef);
    return parsed.map((question, index) => ({ ...question, number: index + 1 }));
  }

  private _parseGroup(groupRef: PublishGroupRef): PublishQuestion[] {
    const group = groupRef;
    switch (group.kind) {
      case 'choice': {
        const nodes = questionNodes(group.element);
        return nodes.map((node) => this._parseChoiceQuestion(node, group));
      }
      case 'true_false': {
        const nodes = questionNodes(group.element);
        return nodes.map((node) => this._parseTrueFalse(node, group));
      }
      case 'fill':
        return this._parseFillGroup(group, false);
      case 'dropdown':
        return this._parseFillGroup(group, true);
      case 'text':
        return this._parseText(group);
      case 'link_match':
        return this._parseLinkMatch(group);
      case 'record':
        return this._parseRecord(group);
      case 'sorting':
        return this._parseSorting(group);
      default:
        return [];
    }
  }
}
