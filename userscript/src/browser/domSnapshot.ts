/**
 * 页面结构快照（脱敏诊断神器）。
 *
 * 用途：用户反馈「解析出来的题目数量不对 / 官方答案结构不匹配」时，
 * 让用户一键导出当前页面的结构化诊断 JSON，包含：
 * - 解析器看到的容器 / 题目列表（不进 DOM 结构细节，只留可读摘要）；
 * - v3 题组信息与官方答案 Provider 快照；
 * - 最近日志；
 * - 清洗后的核心内容区 HTML（保留全部 class / data-* / 层级，移除脚本与 base64）。
 *
 * 约束：
 * - **纯函数**，不写入任何状态，不依赖 GM API（便于离线单测）；
 * - 所有文本都会脱敏（URL query / 密钥 / JWT）；
 * - `sanitizedHtml` 硬上限 160KB，避免导出文件过大。
 */

import { cleanText, elementText, isReallyVisible } from './domUtils';
import { findNextPageButton, findVisibleSubmitButton } from './navigator';
import { classifyPage, findPublishIframe } from './playerDetect';
import { redactErrorText } from '../core/py';
import { PublishQuestionParser, topLevelQuestionNodes } from '../solvers/v3Parser';
import { extractDirectionsFromPage, V2QuestionParser } from '../solvers/v2Parser';
import type { Question } from '../types/models';
import type { LogEntry } from '../types/models';

export const PAGE_STRUCTURE_SNAPSHOT_VERSION = 1;
/** 最近日志条数。 */
export const SNAPSHOT_RECENT_LOG_LIMIT = 50;
/** `sanitizedHtml` 体积上限（UTF-8 字节）。 */
export const SNAPSHOT_HTML_LIMIT_BYTES = 160 * 1024;
/** 单条文本节点截断长度。 */
const TEXT_NODE_LIMIT = 800;

/** 核心内容区候选（按「包含候选最多」挑最近公共 / 主要容器）。 */
const CORE_SELECTOR = [
  '.layout-container',
  '.layoutBody-container',
  '.question-common-course-page',
  '[class*="unitTabScrollContainer"]',
  '[data-ipublish-question-group-type]',
].join(', ');

const DROP_SELECTOR = '#unipus-ai-helper-host, script, style, noscript';

const DATA_URI_RE = /data:[^\s"'<>()]+/gi;
const HAS_DATA_URI_RE = /data:/i;

export interface SnapshotV2Question {
  number: number;
  q_type: string;
  textSnippet: string;
  optionCount: number;
  inputCount: number;
  blankCount: number;
  hasHint: boolean;
}

export interface SnapshotV2 {
  containerCount: number;
  incomplete: boolean;
  pageNeedsAnswer: boolean;
  directions: string;
  submitButton: { found: boolean; text: string };
  nextPageButton: { found: boolean; text: string };
  questions: SnapshotV2Question[];
}

export interface SnapshotV3Group {
  type: string;
  kind: string;
  submitted: boolean;
  questionCount: number;
  key: string;
}

export interface SnapshotV3 {
  iframeSrc: string;
  groups: SnapshotV3Group[];
}

export interface PageStructureSnapshot {
  version: number;
  capturedAt: string;
  url: string;
  pageKind: string;
  title: string;
  viewport: { width: number; height: number };
  v2: SnapshotV2 | null;
  v3: SnapshotV3 | null;
  officialAnswer: Record<string, unknown> | null;
  recentLogs: LogEntry[];
  sanitizedHtml: string;
}

export interface SnapshotOptions {
  doc?: Document | null;
  win?: Window | null;
  /** 不传则按 URL + DOM 自动识别。 */
  pageKind?: string;
  logs?: readonly LogEntry[];
  officialAnswer?: Record<string, unknown> | null;
  secrets?: readonly string[];
  /** 覆盖 HTML 体积上限（测试用）。 */
  htmlLimitBytes?: number;
  now?: () => Date;
}

function safeDocument(doc?: Document | null): Document | null {
  if (doc) return doc;
  return typeof document !== 'undefined' ? document : null;
}

function windowOf(doc: Document | null): Window | null {
  try {
    return doc?.defaultView ?? null;
  } catch {
    return null;
  }
}

function currentHref(win: Window | null): string {
  try {
    return String(win?.location?.href ?? '');
  } catch {
    return '';
  }
}

function textOf(element: Element | null | undefined): string {
  if (!element) return '';
  return cleanText(elementText(element));
}

function queryAll(root: ParentNode | null, selector: string): Element[] {
  if (!root) return [];
  try {
    return [...root.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

function isV3Kind(pageKind: string): boolean {
  return (
    pageKind === 'player_v3_shell' ||
    pageKind === 'player_v3_frame' ||
    pageKind === 'player_v3_quiz_frame'
  );
}

function questionSummary(question: Question, secrets: string[]): SnapshotV2Question {
  const blanks = question.banked_blanks ?? [];
  return {
    number: Number(question.number) || 0,
    q_type: String(question.q_type ?? ''),
    textSnippet: redactErrorText(cleanText(question.text ?? ''), secrets).slice(0, 160),
    optionCount: (question.options ?? []).length,
    inputCount: Array.isArray(question.inputs) ? question.inputs.length : 0,
    blankCount: Number(question.blank_count) || blanks.length || 0,
    hasHint: blanks.some((blank) => Boolean(String(blank?.hint ?? '').trim())),
  };
}

function captureV2(doc: Document, win: Window | null, secrets: string[]): SnapshotV2 {
  const parser = new V2QuestionParser({ win });
  let questions: Question[] = [];
  try {
    questions = parser.parseAll(doc);
  } catch {
    questions = [];
  }
  let containerCount = 0;
  try {
    containerCount = parser.findContainers(doc).length;
  } catch {
    containerCount = 0;
  }
  let needsAnswer = false;
  try {
    needsAnswer = parser.pageNeedsAnswer(doc).needsAnswer;
  } catch {
    needsAnswer = false;
  }
  const submit = findVisibleSubmitButton(doc);
  const next = findNextPageButton(doc);
  return {
    containerCount,
    incomplete: Boolean(parser.incomplete),
    pageNeedsAnswer: needsAnswer,
    directions: redactErrorText(extractDirectionsFromPage(doc), secrets).slice(0, 400),
    submitButton: {
      found: Boolean(submit),
      text: redactErrorText(textOf(submit), secrets).slice(0, 60),
    },
    nextPageButton: {
      found: Boolean(next),
      text: redactErrorText(textOf(next), secrets).slice(0, 60),
    },
    questions: questions.map((question) => questionSummary(question, secrets)),
  };
}

function captureV3(doc: Document, win: Window | null, secrets: readonly string[]): SnapshotV3 {
  const parser = new PublishQuestionParser({ win, doc });
  let groups: SnapshotV3Group[] = [];
  try {
    groups = parser.collectGroups(doc).map((group) => ({
      type: String(group.type ?? ''),
      kind: String(group.kind ?? ''),
      submitted: parser.groupSubmitted(group.element),
      questionCount: topLevelQuestionNodes(group.element).length,
      key: redactErrorText(parser.groupKey(group.element, group.type), [...secrets]),
    }));
  } catch {
    groups = [];
  }
  let iframeSrc = '';
  try {
    const frame = findPublishIframe(doc);
    iframeSrc = redactErrorText(frame?.getAttribute('src') ?? '', [...secrets]);
  } catch {
    iframeSrc = '';
  }
  return { iframeSrc, groups };
}

/** 挑「包含其它候选最多」的候选容器，回退 `document.body`。 */
function pickCoreElement(doc: Document): Element | null {
  const candidates = queryAll(doc, CORE_SELECTOR);
  if (!candidates.length) return doc.body ?? doc.documentElement ?? null;
  let best: Element = candidates[0];
  let bestScore = -1;
  for (const candidate of candidates) {
    let score = 0;
    for (const other of candidates) {
      if (other === candidate) continue;
      if (candidate.contains(other)) score += 1;
    }
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  if (bestScore <= 0 && candidates.length > 1) {
    // 候选之间互不包含（如 v3 多个同级别题组）：取它们的最近公共容器
    let common: Element | null = candidates[0].parentElement;
    while (common && !candidates.every((candidate) => common!.contains(candidate))) {
      common = common.parentElement;
    }
    if (common) return common;
  }
  return best;
}

function shrinkSvg(svg: Element): void {
  // 只保留属性（class / viewBox / 尺寸），丢掉全部路径与子节点
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  svg.setAttribute('data-snapshot-omitted', 'children');
}

/** 深度清洗克隆：删脚本 / 精简 svg / 脱敏 data URI / 截断超长文本。 */
function sanitizeClone(root: Element, secrets: readonly string[] = []): void {
  const secretList = [...secrets];
  for (const element of queryAll(root, DROP_SELECTOR)) {
    element.remove();
  }
  for (const svg of queryAll(root, 'svg')) {
    shrinkSvg(svg);
  }
  const walkerWin = root.ownerDocument?.defaultView ?? null;
  const SHOW_TEXT = walkerWin?.NodeFilter?.SHOW_TEXT ?? 4;
  // 属性里的 base64 / 事件处理器
  for (const element of [root, ...queryAll(root, '*')]) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on')) {
        element.removeAttribute(attribute.name);
        continue;
      }
      let value = attribute.value;
      if (HAS_DATA_URI_RE.test(value)) {
        value = value.replace(DATA_URI_RE, '<data-uri>');
      }
      value = redactErrorText(value, secretList);
      if (value !== attribute.value) {
        element.setAttribute(attribute.name, value);
      }
    }
  }
  // 文本节点：截断超长内容 + 脱敏 data URI
  const doc = root.ownerDocument;
  if (doc && typeof doc.createTreeWalker === 'function') {
    try {
      const walker = doc.createTreeWalker(root, SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        let value = node.nodeValue ?? '';
        if (HAS_DATA_URI_RE.test(value)) {
          value = value.replace(DATA_URI_RE, '<data-uri>');
        }
        value = redactErrorText(value, secretList);
        if (value.length > TEXT_NODE_LIMIT) {
          value = `${value.slice(0, TEXT_NODE_LIMIT)}…[truncated ${value.length - TEXT_NODE_LIMIT}]`;
        }
        if (value !== node.nodeValue) node.nodeValue = value;
        node = walker.nextNode();
      }
    } catch {
      // ignore
    }
  }
}

function byteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
}

/** 核心内容区清洗后的 HTML（含体积上限）。 */
export function captureSanitizedHtml(
  doc: Document,
  limitBytes = SNAPSHOT_HTML_LIMIT_BYTES,
  secrets: readonly string[] = [],
): string {
  const core = pickCoreElement(doc);
  if (!core) return '';
  try {
    const clone = core.cloneNode(true) as Element;
    sanitizeClone(clone, secrets);
    const html = clone.outerHTML;
    if (byteLength(html) <= limitBytes) return html;
    // 超限：按字节粗截断并标注，保证导出文件轻量
    const encoder = new TextEncoder();
    const truncated = encoder.encode(html).slice(0, limitBytes);
    let text = '';
    try {
      text = new TextDecoder('utf-8', { fatal: false }).decode(truncated);
    } catch {
      text = html.slice(0, limitBytes);
    }
    return `${text}\n<!-- truncated: ${byteLength(html)} bytes > ${limitBytes} bytes -->`;
  } catch {
    return '';
  }
}

function recentLogs(logs: readonly LogEntry[] | undefined, secrets: string[]): LogEntry[] {
  if (!logs || !logs.length) return [];
  return logs.slice(-SNAPSHOT_RECENT_LOG_LIMIT).map((entry) => ({
    ...entry,
    message: redactErrorText(entry.message, secrets),
  }));
}

function sanitizeSnapshotValue(value: unknown, secrets: string[], key = ''): unknown {
  if (/^(?:k|.*(?:secret|token|password|authorization|cookie).*)$/i.test(key)) {
    return '<redacted>';
  }
  if (typeof value === 'string') return redactErrorText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeSnapshotValue(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        sanitizeSnapshotValue(childValue, secrets, childKey),
      ]),
    );
  }
  return value;
}

/** 生成结构化脱敏诊断对象。 */
export function capturePageStructureSnapshot(
  options: SnapshotOptions = {},
): PageStructureSnapshot {
  const doc = safeDocument(options.doc);
  const win = options.win ?? windowOf(doc);
  const secrets = (options.secrets ?? []).map((secret) => String(secret ?? '')).filter(Boolean);
  const url = redactErrorText(currentHref(win), secrets);
  const pageKind = options.pageKind ?? (doc ? classifyPage(url, doc) : 'other');
  const capturedAt = (options.now?.() ?? new Date()).toISOString();
  let viewport = { width: 0, height: 0 };
  try {
    viewport = {
      width: Math.trunc(Number(win?.innerWidth) || 0),
      height: Math.trunc(Number(win?.innerHeight) || 0),
    };
  } catch {
    viewport = { width: 0, height: 0 };
  }

  return {
    version: PAGE_STRUCTURE_SNAPSHOT_VERSION,
    capturedAt,
    url,
    pageKind: String(pageKind),
    title: redactErrorText(cleanText(doc?.title ?? ''), secrets).slice(0, 200),
    viewport,
    v2: doc && !isV3Kind(String(pageKind)) ? captureV2(doc, win, secrets) : null,
    v3: doc && isV3Kind(String(pageKind)) ? captureV3(doc, win, secrets) : null,
    officialAnswer: options.officialAnswer
      ? (sanitizeSnapshotValue(options.officialAnswer, secrets) as Record<string, unknown>)
      : null,
    recentLogs: recentLogs(options.logs, secrets),
    sanitizedHtml: doc ? captureSanitizedHtml(doc, options.htmlLimitBytes, secrets) : '',
  };
}
