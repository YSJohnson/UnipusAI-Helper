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

import { cleanText, elementText } from './domUtils';
import { findNextPageButton, findVisibleSubmitButton } from './navigator';
import { classifyPage, findPublishIframe } from './playerDetect';
import { isSensitiveLogKey, redactLogText } from '../core/logger';
import { MIN_SECRET_REDACTION_LENGTH } from '../core/redaction';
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

const DROP_SELECTOR = '#unipus-ai-helper-host, [data-unipus-helper-ui], script, style, noscript';

const DATA_URI_RE = /data:[^\s"'<>()]+/gi;
const HAS_DATA_URI_RE = /data:/i;
const SENSITIVE_FIELD_TEXT_RE =
  /(?:password|passwd|passcode|secret|token|api[\s_-]?key|auth[\s_-]?key|private[\s_-]?key|access[\s_-]?key|cookie|credential|open[\s_-]?id|sso[\s_-]?id|app[\s_-]?user[\s_-]?id|one-time-code|密钥|密码|口令|令牌)/i;
const SENSITIVE_AUTOCOMPLETE_RE =
  /(?:password|one-time-code|cc-number|cc-csc|cc-exp|secret|token)/i;
const SENSITIVE_HIDDEN_VALUE_RE =
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\bsk-[A-Za-z0-9_-]{12,}\b|^(?:bearer|basic|token)\s+\S{8,}$/i;

function hasSensitiveFieldMetadata(element: Element): boolean {
  const nameAttr = element.getAttribute('name') ?? '';
  const idAttr = element.getAttribute('id') ?? '';
  if (isSensitiveLogKey(nameAttr) || isSensitiveLogKey(idAttr)) return true;
  const autocomplete = (element.getAttribute('autocomplete') ?? '').toLowerCase();
  if (autocomplete && SENSITIVE_AUTOCOMPLETE_RE.test(autocomplete)) return true;
  const placeholder = element.getAttribute('placeholder') ?? '';
  const ariaLabel = element.getAttribute('aria-label') ?? '';
  return (
    SENSITIVE_FIELD_TEXT_RE.test(nameAttr) ||
    SENSITIVE_FIELD_TEXT_RE.test(idAttr) ||
    SENSITIVE_FIELD_TEXT_RE.test(placeholder) ||
    SENSITIVE_FIELD_TEXT_RE.test(ariaLabel)
  );
}

function looksLikeSecretValue(value: string): boolean {
  if (!value) return false;
  if (SENSITIVE_HIDDEN_VALUE_RE.test(value)) return true;
  if (redactLogText(value) !== value) return true;
  if (value.length >= 24 && !/\s/.test(value)) {
    const classes =
      (/[a-z]/.test(value) ? 1 : 0) +
      (/[A-Z]/.test(value) ? 1 : 0) +
      (/\d/.test(value) ? 1 : 0);
    if (classes >= 3 || (value.length >= 32 && classes >= 2)) return true;
  }
  return false;
}

function isSensitiveFormField(element: Element): boolean {
  const tag = element.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
  if (tag === 'INPUT') {
    const inputType = (element.getAttribute('type') ?? '').toLowerCase();
    if (inputType === 'password' || inputType === 'hidden') return true;
  }
  return hasSensitiveFieldMetadata(element);
}

/** 收集敏感表单字段中的明文值，避免解析器提取文本时泄漏进 textSnippet / directions。 */
function collectSensitiveFieldValues(doc: Document | null): string[] {
  if (!doc) return [];
  const out: string[] = [];
  for (const element of queryAll(doc, 'input, textarea')) {
    if (!isSensitiveFormField(element)) continue;
    const raw =
      element.tagName === 'TEXTAREA'
        ? String((element as HTMLTextAreaElement).value || element.textContent || '')
        : String((element as HTMLInputElement).value || element.getAttribute('value') || '');
    const trimmed = raw.trim();
    const isHidden =
      element.tagName === 'INPUT' &&
      (element.getAttribute('type') ?? '').toLowerCase() === 'hidden';
    if (isHidden && !hasSensitiveFieldMetadata(element) && !looksLikeSecretValue(trimmed)) {
      continue;
    }
    if (trimmed.length >= MIN_SECRET_REDACTION_LENGTH) out.push(trimmed);
    const cleaned = cleanText(trimmed);
    if (cleaned.length >= MIN_SECRET_REDACTION_LENGTH && cleaned !== trimmed) out.push(cleaned);
  }
  return out;
}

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
    textSnippet: redactLogText(cleanText(question.text ?? ''), secrets).slice(0, 160),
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
    directions: redactLogText(extractDirectionsFromPage(doc), secrets).slice(0, 400),
    submitButton: {
      found: Boolean(submit),
      text: redactLogText(textOf(submit), secrets).slice(0, 60),
    },
    nextPageButton: {
      found: Boolean(next),
      text: redactLogText(textOf(next), secrets).slice(0, 60),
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
      key: redactLogText(parser.groupKey(group.element, group.type), [...secrets]),
    }));
  } catch {
    groups = [];
  }
  let iframeSrc = '';
  try {
    const frame = findPublishIframe(doc);
    iframeSrc = redactLogText(frame?.getAttribute('src') ?? '', [...secrets]);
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
  const SHOW_COMMENT = walkerWin?.NodeFilter?.SHOW_COMMENT ?? 128;
  // 属性里的 base64 / 事件处理器
  for (const element of [root, ...queryAll(root, '*')]) {
    const maskInputValue = isSensitiveFormField(element);
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on')) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'srcdoc') {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (isSensitiveLogKey(attribute.name) || (name === 'value' && maskInputValue)) {
        element.setAttribute(attribute.name, '<redacted>');
        continue;
      }
      let value = attribute.value;
      if (HAS_DATA_URI_RE.test(value)) {
        value = value.replace(DATA_URI_RE, '<data-uri>');
      }
      value = redactLogText(value, secretList);
      if (value !== attribute.value) {
        element.setAttribute(attribute.name, value);
      }
    }
    if (element.tagName === 'TEXTAREA' && maskInputValue) {
      element.textContent = '<redacted>';
    }
  }
  // 文本与注释节点：截断超长内容 + 脱敏 data URI
  const doc = root.ownerDocument;
  if (doc && typeof doc.createTreeWalker === 'function') {
    try {
      const walker = doc.createTreeWalker(root, SHOW_TEXT | SHOW_COMMENT);
      let node: Node | null = walker.nextNode();
      while (node) {
        let value = node.nodeValue ?? '';
        if (HAS_DATA_URI_RE.test(value)) {
          value = value.replace(DATA_URI_RE, '<data-uri>');
        }
        value = redactLogText(value, secretList);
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
    message: redactLogText(entry.message, secrets),
  }));
}

function sanitizeSnapshotValue(
  value: unknown,
  secrets: string[],
  key = '',
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (/^(?:k|.*(?:secret|token|password|authorization|cookie).*)$/i.test(key) || isSensitiveLogKey(key)) {
    return '<redacted>';
  }
  if (typeof value === 'string') {
    const stripped = HAS_DATA_URI_RE.test(value)
      ? value.replace(DATA_URI_RE, '<data-uri>')
      : value;
    return redactLogText(stripped, secrets);
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeSnapshotValue(item, secrets, '', seen));
    }
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        sanitizeSnapshotValue(childValue, secrets, childKey, seen),
      ]),
    );
  } finally {
    seen.delete(value);
  }
}

/** 生成结构化脱敏诊断对象。 */
export function capturePageStructureSnapshot(
  options: SnapshotOptions = {},
): PageStructureSnapshot {
  const doc = safeDocument(options.doc);
  const win = options.win ?? windowOf(doc);
  const baseSecrets = (options.secrets ?? []).map((secret) => String(secret ?? '')).filter(Boolean);
  const secrets = [...new Set([...baseSecrets, ...collectSensitiveFieldValues(doc)])];
  const rawUrl = currentHref(win);
  const url = redactLogText(rawUrl, secrets);
  const pageKind = options.pageKind ?? (doc ? classifyPage(rawUrl, doc) : 'other');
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
    title: redactLogText(cleanText(doc?.title ?? ''), secrets).slice(0, 200),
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
