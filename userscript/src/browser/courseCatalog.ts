/**
 * `unipus_helper/course_catalog.py` 的 1:1 移植（浏览器版）。
 *
 * 覆盖：
 * - 目录页状态探测 / 任务读取（`READ_TASKS_JS`）
 * - Unit 标签解析、状态归一、展示文案
 * - `select_course_unit` 的防抖状态机
 * - 目录扫描 + 学习记录计分富化
 * - 老版章节内嵌页兜底
 */

import type { CatalogTask, LogLevel, TaskStatus, UnitGradingResult, UnitStudyWindow } from '../types/models';
import type { Logger } from '../core/logger';
import { sleep } from '../core/py';
import {
  ALLOWED_GRADING_ORIGINS,
  assignTaskRecords,
  assignTaskStudyDates,
  buildRecordIndex,
  buildUnitNames,
  fetchUnitGradingRecords,
  fetchUnitStudyWindows,
  findUnlinkedStudyRecords,
  formatUnlinkedStudyRecordWarnings,
  gradingText,
  scoreText,
  studyDateLabel,
} from '../core/taskGrading';
import {
  cleanText,
  elementText,
  isReallyVisible,
  resolveDocument,
  resolveWindow,
  safeClick,
  waitForCondition,
} from './domUtils';
import {
  hasLegacyMenuCatalog,
  isPublishPage,
  LEGACY_MENU_CATALOG_SELECTOR,
  directoryResourceId,
  playerDirectoryTarget,
} from './playerDetect';

// --------------------------------------------------------------------------- //
// 选择器常量（spec_modules.md §5.1）
// --------------------------------------------------------------------------- //

export const TASK_ITEM_SELECTOR =
  '[class*="taskItemInnerLayout"], [class*="nodeItemInnerLayout"]';
export const UNIT_TAB_CONTAINER = '[class*="unitTabScrollContainer"]';
export const TASK_NAME_SELECTOR = '[class*="taskTypeName"], [class*="nodeTypeName"]';
export const TASK_STATUS_SELECTOR =
  '[class*="nodePassStateTip"], [class*="taskPassStateTip"], [class*="PassStateTip"], [class*="passStateTip"]';
export const TASK_STATE_CONTAINER =
  '[class*="taskStateContainer"], [class*="nodeStateContainer"]';
export const REQUIRE_ICON_SELECTOR =
  '[class*="taskRequireIcon"], [class*="nodeRequireIcon"]';
export const SPINNER_SELECTOR = '.ant-spin-spinning, [aria-busy="true"]';
export const COLLAPSE_HEADER = '.ant-collapse-header';

const PLACEHOLDER_STATUS_RE = /^(?:已锁定|加载中\.{0,3}|loading\.{0,3}|locked)$/i;
const UNIT_ID_RE = /^id-(.+)-tab$/;
const PREVIEW_RE = /preview|intro|预备|预习|准备|starter|start\s*up|导学/i;
const UNIT_NUMBER_RE = /unit\s*([0-9]+)/i;

const LEVEL1_TABS = [
  '.pc-header-tabs-container .pc-tab-row > .tab',
  '.pc-header-tabs-container .ant-col.tab',
  '.pc-tab-row > [class*="pc-header-tab"]',
];
const LEVEL2_TABS = [
  '.pc-header-tasks-row > .pc-task',
  ':scope > div > div > .pc-header-tasks-row > .pc-task',
];
const LEVEL2_CONTAINERS = ['.pc-header-tasks-container', '.pc-header-tasks-layout'];

// --------------------------------------------------------------------------- //
// 日志
// --------------------------------------------------------------------------- //

export type CatalogLogger =
  | Logger
  | ((message: string, level?: LogLevel) => void)
  | null
  | undefined;

export function emitCatalogLog(
  logger: CatalogLogger,
  message: string,
  level: LogLevel = 'info',
): void {
  if (!logger) return;
  const text = String(message ?? '');
  if (typeof logger === 'function') {
    logger(text, level);
    return;
  }
  try {
    if (level === 'error') logger.error(text);
    else if (level === 'warning') logger.warn(text);
    else if (level === 'debug') logger.debug(text);
    else if (level === 'success') logger.success(text);
    else logger.info(text);
  } catch {
    // ignore
  }
}

function throwIfAborted(signal?: AbortSignal, message = '单元切换已停止'): void {
  if (signal?.aborted) throw new Error(message);
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(3)));
}

// --------------------------------------------------------------------------- //
// 基础读取
// --------------------------------------------------------------------------- //

export interface DirectoryPageState {
  url: string;
  title: string;
  ready_state: string;
  body_head: string;
  unit_count: number;
  task_count: number;
  spinning: boolean;
}

function windowOf(doc: Document | null): Window | null {
  return doc?.defaultView ?? null;
}

function visible(el: Element | null | undefined, win: Window | null): boolean {
  return isReallyVisible(el, win);
}

function statusElementOf(task: Element): Element | null {
  return (
    task.querySelector(TASK_STATUS_SELECTOR) ?? task.querySelector(TASK_STATE_CONTAINER)
  );
}

function directCollapseHeader(el: Element): Element | null {
  try {
    return el.querySelector(`:scope > ${COLLAPSE_HEADER}`);
  } catch {
    for (const child of el.children) {
      if (child.matches(COLLAPSE_HEADER)) return child;
    }
    return null;
  }
}

/** `describe_directory_page_state`。 */
export function describeDirectoryPageState(
  doc?: Document | null,
  win?: Window | null,
): DirectoryPageState {
  const target = resolveDocument(doc, win);
  const resolvedWin = resolveWindow(win ?? windowOf(target));
  if (!target) {
    return {
      url: '',
      title: '',
      ready_state: '',
      body_head: '',
      unit_count: 0,
      task_count: 0,
      spinning: false,
    };
  }
  try {
    return {
      url: resolvedWin?.location?.href ?? '',
      title: target.title ?? '',
      ready_state: target.readyState ?? '',
      body_head: cleanText(elementText(target.body)).slice(0, 80),
      unit_count: target.querySelectorAll(`${UNIT_TAB_CONTAINER} > *`).length,
      task_count: [...target.querySelectorAll(TASK_ITEM_SELECTOR)].filter((el) =>
        visible(el, resolvedWin),
      ).length,
      spinning: [...target.querySelectorAll(SPINNER_SELECTOR)].some((el) =>
        visible(el, resolvedWin),
      ),
    };
  } catch {
    return {
      url: resolvedWin?.location?.href ?? '',
      title: target.title ?? '',
      ready_state: target.readyState ?? '',
      body_head: '',
      unit_count: 0,
      task_count: 0,
      spinning: false,
    };
  }
}

export interface ReadTaskItem {
  /** 全部任务元素中的下标（含不可见项）。 */
  index: number;
  name: string;
  status: string;
  compulsory: boolean;
  section: string;
  unitLabel?: string;
  unitIdx?: number;
  element: Element;
  nameElement: Element | null;
  statusElement: Element | null;
}

function legacyMenuItemStatus(li: Element): string {
  if (li.querySelector('.icon-yiwancheng-')) return '已完成';
  if (li.querySelector('.icon-jinhangzhong')) return '进行中';
  if (li.querySelector('.icon-todo')) return '未开始';
  return '';
}

function readLegacyMenuBoxTasks(
  doc: Document,
  win: Window | null,
): ReadTaskItem[] {
  const root =
    doc.querySelector('#menuBox.student-menu-ucontent, [class*="menupage--menupageBox"]') ??
    doc;
  const uls = [...root.querySelectorAll('ul')].filter((ul) =>
    Boolean(ul.querySelector('li.group.courseware')),
  );
  // 若存在嵌套 ul，只保留最外层 ul（保留其中的 li.unit / li.section 上下文），避免同一任务节点被重复扫描。
  const topUls = uls.filter(
    (ul) => !uls.some((other) => other !== ul && other.contains(ul)),
  );
  const containers = topUls.length ? topUls : [root];
  const out: ReadTaskItem[] = [];
  const seenLi = new Set<Element>();
  let globalIndex = 0;

  const ownMenuLabel = (li: Element): string => {
    const ownName = [...li.querySelectorAll('.name')].find(
      (node) => node.closest('li') === li,
    );
    if (ownName) return cleanText(elementText(ownName));
    const clone = li.cloneNode(true) as Element;
    for (const nested of clone.querySelectorAll('ul, ol, li')) {
      nested.remove();
    }
    return cleanText(elementText(clone));
  };

  containers.forEach((container, ulIndex) => {
    let unitLabel = '';
    let unitIdx = ulIndex;
    let section = '';
    const items = [...container.querySelectorAll('li.unit, li.section, li.group.courseware')];
    for (const li of items) {
      if (li.matches('li.unit')) {
        unitLabel = ownMenuLabel(li);
        const unitMatch = UNIT_NUMBER_RE.exec(unitLabel);
        unitIdx = unitMatch ? Math.max(0, Number(unitMatch[1]) - 1) : ulIndex;
        section = '';
        continue;
      }
      if (li.matches('li.section')) {
        section = ownMenuLabel(li);
        continue;
      }
      if (!li.matches('li.group.courseware')) continue;
      if (seenLi.has(li)) continue;
      seenLi.add(li);
      const index = globalIndex;
      globalIndex += 1;
      if (!visible(li, win)) continue;
      const anchorEl = li.querySelector('.name a') as Element | null;
      const nameEl = anchorEl ?? (li.querySelector('.name') as Element | null);
      const rawTitle = cleanText(anchorEl?.getAttribute('title') ?? '');
      const name = rawTitle || cleanText(elementText(nameEl));
      if (!name) continue;
      const status = legacyMenuItemStatus(li);
      const statusEl = li.querySelector('.passIcon') as Element | null;
      const compulsory = Boolean(li.querySelector('.icon-bixiu'));
      out.push({
        index,
        name,
        status,
        compulsory,
        section,
        unitLabel,
        unitIdx,
        element: li,
        nameElement: nameEl,
        statusElement: statusEl,
      });
    }
  });
  return out;
}

/** `READ_TASKS_JS` 的 1:1 移植。 */
export function readVisibleTasks(
  doc?: Document | null,
  win?: Window | null,
): ReadTaskItem[] {
  const target = resolveDocument(doc, win);
  if (!target) return [];
  const resolvedWin = resolveWindow(win ?? windowOf(target));
  const all = [...target.querySelectorAll(TASK_ITEM_SELECTOR)];
  if (!all.length && hasLegacyMenuCatalog(target)) {
    return readLegacyMenuBoxTasks(target, resolvedWin);
  }
  const out: ReadTaskItem[] = [];
  all.forEach((el, index) => {
    if (!visible(el, resolvedWin)) return;
    const nameEl = el.querySelector(TASK_NAME_SELECTOR);
    const statusEl = statusElementOf(el);
    const requireEl = el.querySelector(REQUIRE_ICON_SELECTOR);
    const path: string[] = [];
    let parent = el.parentElement;
    while (parent) {
      const head = directCollapseHeader(parent);
      if (head) {
        const text = cleanText(elementText(head)).replace(/必修|选修/g, '').trim();
        if (text) path.unshift(text);
      }
      parent = parent.parentElement;
    }
    out.push({
      index,
      name: cleanText(elementText(nameEl)),
      status: cleanText(elementText(statusEl)),
      compulsory: Boolean(requireEl),
      section: path.join(' / '),
      element: el,
      nameElement: nameEl,
      statusElement: statusEl,
    });
  });
  return out;
}

// --------------------------------------------------------------------------- //
// 标签 / 状态 / 展示
// --------------------------------------------------------------------------- //

/** `_parse_unit_label` → `[display, isPreview]`。 */
export function parseUnitLabel(label: string): [string, boolean] {
  const text = String(label ?? '').trim();
  const match = UNIT_NUMBER_RE.exec(text);
  if (match) return [`Unit ${match[1]}`, false];
  if (PREVIEW_RE.test(text)) return [`预备单元 · ${text}`, true];
  if (!/\d/.test(text)) return [`预备单元 · ${text}`, true];
  return [text || '其他单元', false];
}

/** `_is_placeholder_unit_label`。 */
export function isPlaceholderUnitLabel(label: string): boolean {
  return !/[A-Za-z0-9\u4e00-\u9fff]/.test(String(label ?? '').trim());
}

export interface UnitDisplayInfo {
  label?: string;
  display: string;
  is_preview: boolean;
}

function readUnitPanelName(doc?: Document | null): string {
  const target = resolveDocument(doc);
  if (!target) return '';
  const nodes = target.querySelectorAll(
    '[class*="unitNameLabel"], [class*="unitName__"], [class*="unitTitle"]',
  );
  for (const node of nodes) {
    if (!visible(node, windowOf(target))) continue;
    if (node.closest(UNIT_TAB_CONTAINER)) continue;
    const text = cleanText(elementText(node));
    if (text) return text;
  }
  return '';
}

/** `_resolve_unit_display`。 */
export function resolveUnitDisplay(
  info: UnitDisplayInfo,
  duplicateLabel = false,
  doc?: Document | null,
): [string, boolean] {
  let display = info.display;
  let isPreview = info.is_preview;
  if (!duplicateLabel && !isPlaceholderUnitLabel(String(info.label ?? ''))) {
    return [display, isPreview];
  }
  const panelName = readUnitPanelName(doc).trim();
  if (!panelName) return [display, isPreview];
  if (UNIT_NUMBER_RE.test(panelName)) return parseUnitLabel(panelName);
  isPreview = PREVIEW_RE.test(panelName);
  display = panelName;
  return [display, isPreview];
}

/** `_status_key`：顺序不可调换。 */
export function statusKey(text: string): TaskStatus {
  const lowered = String(text ?? '').trim().toLowerCase();
  const doingKeywords = [
    '进行中',
    '学习中',
    '作答中',
    '未完成',
    '部分完成',
    '继续',
    '未通过',
    '未达标',
    '重做',
    'in progress',
    'ongoing',
    'incomplete',
    'failed',
    'not completed',
    'uncompleted',
    'unfinished',
    'not finished',
    'not passed',
  ];
  if (
    doingKeywords.some((keyword) => lowered.includes(keyword)) ||
    /\bnot\s+(?:yet\s+)?(?:completed|finished|passed)\b/.test(lowered)
  ) {
    return 'doing';
  }
  const todoKeywords = [
    '未开始',
    '未学习',
    '未做',
    '待学习',
    '待完成',
    '待作答',
    'not started',
    'unstarted',
    'to do',
    'not done',
    'undone',
  ];
  if (
    todoKeywords.some((keyword) => lowered.includes(keyword)) ||
    /\bnot\s+(?:yet\s+)?done\b/.test(lowered)
  ) {
    return 'todo';
  }
  const doneKeywords = [
    '已完成',
    '完成',
    '已通过',
    '通过',
    '满分',
    '已提交',
    '已达标',
  ];
  if (doneKeywords.some((keyword) => lowered.includes(keyword))) return 'done';
  if (
    !/\bnot\s+(?:yet\s+)?(?:completed|finished|passed|done)\b/.test(lowered) &&
    /\b(?:completed|finished|passed|done)\b/.test(lowered)
  ) {
    return 'done';
  }
  return 'unknown';
}

/** `_format_task_display`。 */
export function formatTaskDisplay(
  compulsory: boolean,
  unitName: string,
  section: string,
  name: string,
  statusText: string,
): string {
  const prefix = compulsory ? '[必修]' : '[选修]';
  const sectionParts = String(section ?? '')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  let cleanedSection = [...new Set(sectionParts)].join(' / ');
  if (cleanedSection.trim().toLowerCase() === String(name ?? '').trim().toLowerCase()) {
    cleanedSection = '';
  }
  const parts = [prefix, unitName];
  if (cleanedSection) parts.push(cleanedSection);
  parts.push(name);
  let display = parts.join(' · ');
  if (statusText) display += ` · ${statusText}`;
  return display;
}

/** `_is_active_unit`。 */
export function isActiveUnit(element: Element | null | undefined): boolean {
  if (!element) return false;
  const selected = element.getAttribute('aria-selected');
  if (selected === 'true') return true;
  if (selected === 'false') return false;
  const cls = String(element.getAttribute('class') ?? '');
  if (/tabactive|slideractive/i.test(cls)) return true;
  if (element.querySelector('[class*="sliderActive"]')) return true;
  return /(?:^|[\s_-])(active|selected|current)(?:$|[\s_-])/i.test(cls);
}

export function readUnitLabel(element: Element | null | undefined): string {
  if (!element) return '';
  const node = element.querySelector(
    '[class*="unitName"], [class*="richName"], [class*="name-item"]',
  );
  const title = node ? node.getAttribute('title') || elementText(node) : '';
  return cleanText(title || elementText(element));
}

// --------------------------------------------------------------------------- //
// Unit 切换
// --------------------------------------------------------------------------- //

export interface UnitTabState {
  active: boolean;
  linked: boolean;
  ready: boolean;
  loading: boolean;
  taskCount: number;
  pendingStatus: boolean;
  signature: string;
}

export interface SelectUnitOptions {
  doc?: Document | null;
  win?: Window | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  stableSameSignatureMs?: number;
  settleTimeoutMs?: number;
  intervalMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  /** Python 参数名兼容（秒）。 */
  timeout?: number;
  stableSameSignatureSec?: number;
  settleTimeout?: number;
}

export function readUnitTabState(
  target: Element | null | undefined,
  doc?: Document | null,
): UnitTabState {
  const empty: UnitTabState = {
    active: false,
    linked: false,
    ready: false,
    loading: false,
    taskCount: 0,
    pendingStatus: false,
    signature: '',
  };
  if (!target) return empty;
  const documentRef = resolveDocument(doc, target.ownerDocument?.defaultView);
  if (!documentRef) return empty;
  const win = windowOf(documentRef);

  const selected = target.getAttribute('aria-selected');
  const cls = String(target.getAttribute('class') ?? '');
  const active =
    selected === 'true' ||
    (selected !== 'false' &&
      (/tabactive|slideractive/i.test(cls) ||
        Boolean(target.querySelector('[class*="sliderActive"]')) ||
        /(?:^|[\s_-])(active|selected|current)(?:$|[\s_-])/i.test(cls)));

  const panelId = target.getAttribute('aria-controls');
  let panel: Element | null = panelId ? documentRef.getElementById(panelId) : null;
  if (!panel && target.id) {
    panel =
      [...documentRef.querySelectorAll('[aria-labelledby]')].find(
        (el) => el.getAttribute('aria-labelledby') === target.id,
      ) ?? null;
  }
  const root: ParentNode = panel ?? documentRef;
  const tasks = [...root.querySelectorAll(TASK_ITEM_SELECTOR)].filter((el) =>
    visible(el, win),
  );
  const headers = [
    ...root.querySelectorAll(
      `${COLLAPSE_HEADER}, [class*="unitTitle"], [class*="unitName"]`,
    ),
  ]
    .filter(
      (el) => visible(el, win) && !el.closest(UNIT_TAB_CONTAINER),
    )
    .map((el) => cleanText(elementText(el)));

  const loading = [...root.querySelectorAll(SPINNER_SELECTOR)].some((el) =>
    visible(el, win),
  );
  const statuses = tasks.map((el) => cleanText(elementText(statusElementOf(el))));
  const pendingStatus =
    statuses.length > 0 && statuses.every((status) => !status || PLACEHOLDER_STATUS_RE.test(status));
  const taskSignature = tasks
    .map((el) => {
      const html = el as HTMLElement;
      const dataset = html.dataset ? JSON.stringify({ ...html.dataset }) : '';
      return `${dataset}|${html.innerHTML}`;
    })
    .join('\n');

  return {
    active,
    linked: Boolean(panel),
    ready: (!panel || visible(panel, win)) && !loading && tasks.length > 0,
    loading,
    taskCount: tasks.length,
    pendingStatus,
    signature: `${headers.join('|')}\n${taskSignature}`,
  };
}

async function waitUnitStatusesSettled(
  target: Element,
  doc: Document,
  options: SelectUnitOptions,
  timeoutMs: number,
): Promise<void> {
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn =
    options.sleepFn ??
    (options.nowFn ? async () => {} : (ms: number) => sleep(ms, options.signal));
  const start = nowFn();
  const maxIterations = Math.max(10, Math.ceil(timeoutMs / 100) * 4);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    throwIfAborted(options.signal, '单元切换已停止');
    let state: UnitTabState;
    try {
      state = readUnitTabState(target, doc);
    } catch {
      return;
    }
    if (state.ready && !state.pendingStatus) return;
    if (nowFn() - start >= timeoutMs) return;
    try {
      await sleepFn(100);
    } catch (error) {
      if (options.signal?.aborted) throw new Error('单元切换已停止');
      throw error;
    }
  }
}

/**
 * `select_course_unit` 的浏览器移植。
 *
 * 成功条件（按优先级）：
 * 1. 点击前已是激活态（`before.active`）；
 * 2. 单元与面板通过 `aria-controls/aria-labelledby` 关联（`linked`）；
 * 3. 任务签名变化；
 * 4. 旧任务全部消失；
 * 5. 同一签名稳定 `stableSameSignatureMs`。
 */
export async function selectCourseUnit(
  target: Element | null | undefined,
  options: SelectUnitOptions = {},
): Promise<void> {
  throwIfAborted(options.signal, '单元切换已停止');
  if (!target) throw new Error('单元切换目标不存在');
  const doc = resolveDocument(options.doc, options.win ?? target.ownerDocument?.defaultView);
  if (!doc) throw new Error('单元切换缺少文档');
  const win = options.win ?? windowOf(doc);
  const timeoutMs = Math.max(
    1,
    options.timeoutMs ?? (options.timeout !== undefined ? options.timeout * 1000 : 12000),
  );
  const stableMs = Math.max(
    0,
    options.stableSameSignatureMs ??
      (options.stableSameSignatureSec !== undefined
        ? options.stableSameSignatureSec * 1000
        : 2500),
  );
  const settleMs = Math.max(
    0,
    options.settleTimeoutMs ??
      (options.settleTimeout !== undefined ? options.settleTimeout * 1000 : 0),
  );
  const intervalMs = Math.max(1, options.intervalMs ?? 500);
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn =
    options.sleepFn ??
    (options.nowFn ? async () => {} : (ms: number) => sleep(ms, options.signal));

  const before = readUnitTabState(target, doc);
  // 只统计当前可见的任务：从播放器返回 / 切单元后文档里常残留隐藏的缓存单元节点，
  // 把它们计入「旧任务是否已消失」会让 `every(!visible)` 直接为 true 而误判切换完成。
  const previousTasks = [...doc.querySelectorAll(TASK_ITEM_SELECTOR)].filter((el) =>
    visible(el, win),
  );
  try {
    (target as HTMLElement).click();
  } catch {
    // click 失败仍继续轮询（与 Selenium 的 `arguments[0].click()` 一致）
  }

  let stableSince: number | null = null;
  let startedAt: number | null = null;
  let lastState: UnitTabState = before;
  let succeeded = false;
  const maxIterations = Math.max(20, Math.ceil(timeoutMs / intervalMs) * 8 + 20);

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    throwIfAborted(options.signal, '单元切换已停止');
    const stamp = nowFn();
    if (startedAt === null) startedAt = stamp;
    lastState = readUnitTabState(target, doc);

    if (lastState.active && lastState.ready) {
      if (
        before.active ||
        lastState.linked ||
        lastState.signature !== before.signature
      ) {
        succeeded = true;
        break;
      }
      const allGone =
        previousTasks.length > 0 &&
        previousTasks.every((element) => !visible(element, win));
      if (allGone) {
        succeeded = true;
        break;
      }
      if (stableSince === null) {
        stableSince = stamp;
      } else if (stamp - stableSince >= stableMs) {
        succeeded = true;
        break;
      }
    } else {
      stableSince = null;
    }

    if (stamp - startedAt >= timeoutMs) {
      throw new Error(
        `切换Unit超时(${formatSeconds(timeoutMs)}s, active=${lastState.active}, ` +
          `ready=${lastState.ready}, tasks=${lastState.taskCount})`,
      );
    }
    try {
      await sleepFn(intervalMs);
    } catch (error) {
      if (options.signal?.aborted) throw new Error('单元切换已停止');
      throw error;
    }
  }
  if (!succeeded) {
    throw new Error(
      `切换Unit超时(${formatSeconds(timeoutMs)}s, active=${lastState.active}, ` +
        `ready=${lastState.ready}, tasks=${lastState.taskCount})`,
    );
  }

  if (settleMs > 0 && lastState.pendingStatus) {
    await waitUnitStatusesSettled(target, doc, options, settleMs);
  }
}

// --------------------------------------------------------------------------- //
// 目录扫描
// --------------------------------------------------------------------------- //

export interface UnitTabInfo {
  index: number;
  label: string;
  display: string;
  is_preview: boolean;
  element: Element | null;
  unit_id: string;
}

/**
 * P1-1：`unitInfos` 是一次性 DOM 快照。React 切单元时可能重建
 * `[class*="unitTabScrollContainer"]` 的子节点，旧快照元素 `isConnected === false`，
 * 对它 `click()` 不会冒泡到 document（页面不切换）。这里按 `unit_id` → `index` 重查。
 */
export function resolveUnitTab(
  info: UnitTabInfo,
  doc: Document | null,
): Element | null {
  if (info.element?.isConnected) return info.element;
  const container = doc?.querySelector(UNIT_TAB_CONTAINER) ?? null;
  const tabs = container
    ? [...container.children]
    : Array.from(doc?.querySelectorAll(`${UNIT_TAB_CONTAINER} > *`) ?? []);
  if (info.unit_id) {
    const byId = tabs.find(
      (tab) => tab.getAttribute('id') === `id-${info.unit_id}-tab`,
    );
    if (byId) return byId;
  }
  return tabs[info.index] ?? null;
}

export interface ScanCourseDirectoryOptions {
  currentUnitOnly?: boolean;
  doc?: Document | null;
  win?: Window | null;
  signal?: AbortSignal;
  logger?: CatalogLogger;
  fetchGradingFn?: typeof fetchUnitGradingRecords;
  fetchStudyWindowsFn?: typeof fetchUnitStudyWindows;
  selectUnitOptions?: Omit<SelectUnitOptions, 'doc' | 'win' | 'signal'>;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  waitForUnitsMs?: number;
  route?: string;
  navigate?: (url: string) => void | Promise<void | Document>;
  isPublish?: boolean;
  enrich?: boolean;
}

export interface EnrichTaskGradingOptions {
  doc?: Document | null;
  win?: Window | null;
  logger?: CatalogLogger;
  fetchGradingFn?: typeof fetchUnitGradingRecords;
  fetchStudyWindowsFn?: typeof fetchUnitStudyWindows;
  nowFn?: () => number;
  route?: string;
  signal?: AbortSignal;
}

function asDocument(value: unknown): Document | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<Document>;
  return typeof candidate.querySelectorAll === 'function' ? (candidate as Document) : null;
}

/**
 * `_scan_course_directory` 的浏览器移植。
 *
 * 播放器地址会推导 `courseResourceId` 并跳回目录页（可注入 `navigate` 供测试）。
 * 任何扫描异常都会记录日志并返回 `[]`（与 Python 行为一致）。
 */
export async function scanCourseDirectory(
  options: ScanCourseDirectoryOptions = {},
): Promise<CatalogTask[]> {
  const logger = options.logger;
  const signal = options.signal;
  let doc = resolveDocument(options.doc, options.win);
  const win = options.win ?? windowOf(doc);
  if (!doc) return [];
  let route = options.route ?? win?.location?.href ?? '';
  const isPublish = options.isPublish ?? isPublishPage(route, doc);
  let resource = '';
  let playerUnit = '';
  let navigatedToDirectory = false;
  const tabs: CatalogTask[] = [];

  try {
    [resource, playerUnit] = playerDirectoryTarget(route);
    if (isPublish && !resource) {
      throw new Error('播放器地址缺少 courseResourceId，无法定位课程目录');
    }
    if (isPublish || resource) {
      if (options.currentUnitOnly && !playerUnit) {
        throw new Error('播放器地址缺少单元标识，无法确认当前单元');
      }
      emitCatalogLog(logger, '从播放器返回本教材课程目录，读取任务列表');
      navigatedToDirectory = true;
      const targetUrl = `https://ucloud.unipus.cn/app/cmgt/resource-detail/${resource}`;
      let replacement: Document | null = null;
      if (options.navigate) {
        replacement = asDocument(await options.navigate(targetUrl));
      } else {
        try {
          win?.location?.assign(targetUrl);
        } catch {
          // JSDOM / 受限环境下导航可能不可用
        }
      }
      if (!replacement) {
        // `location.assign` 是异步的：不能在即将卸载的旧文档上白等 5s
        emitCatalogLog(
          logger,
          '已从播放器跳转至课程目录页，等待目录页加载完成后重新扫描',
        );
        return [];
      }
      doc = replacement;
      route = targetUrl;
    }

    const waitMs = Math.max(0, options.waitForUnitsMs ?? 5000);
    let container: Element | null = null;
    try {
      container = await waitForCondition(
        () =>
          doc?.querySelector(UNIT_TAB_CONTAINER) ??
          doc?.querySelector(LEGACY_MENU_CATALOG_SELECTOR) ??
          null,
        waitMs,
        100,
        signal,
      );
    } catch {
      throw new Error('课程目录加载超时');
    }
    if (!container) throw new Error('课程目录加载超时');

    const unitTabRoot = doc.querySelector(UNIT_TAB_CONTAINER);
    if (!unitTabRoot && hasLegacyMenuCatalog(doc)) {
      const legacyItems = readLegacyMenuBoxTasks(doc, win);
      const directoryUrl = route;
      const unitNames = new Set(
        legacyItems.map((item) => item.unitLabel || '').filter(Boolean),
      );
      emitCatalogLog(
        logger,
        `旧版课程目录页，找到 ${unitNames.size || 1} 个 Unit，${legacyItems.length} 项任务`,
      );
      const perUnitNameCounts = new Map<string, number>();
      for (const item of legacyItems) {
        const [unitDisplay, unitPreview] = parseUnitLabel(item.unitLabel || '');
        if (options.currentUnitOnly && playerUnit) {
          const expectedUnit = UNIT_NUMBER_RE.exec(unitDisplay)?.[1];
          const playerUnitNum = /(\d+)/.exec(playerUnit)?.[1];
          if (expectedUnit && playerUnitNum && expectedUnit !== playerUnitNum) {
            continue;
          }
        }
        const name = item.name.trim();
        if (!name) continue;
        const unitKey = `${item.unitIdx ?? 0}::${name}`;
        const occurrence = perUnitNameCounts.get(unitKey) ?? 0;
        perUnitNameCounts.set(unitKey, occurrence + 1);
        const sectionTitle = item.section.trim();
        tabs.push({
          l1_idx: tabs.length,
          l2_idx: -1,
          l1_title: name,
          l2_title: sectionTitle,
          display: formatTaskDisplay(
            item.compulsory,
            unitDisplay,
            sectionTitle,
            name,
            item.status,
          ),
          is_l2: false,
          is_compulsory: item.compulsory,
          unit_label: unitDisplay,
          unit_is_preview: unitPreview,
          section: sectionTitle,
          status: statusKey(item.status),
          status_text: item.status.trim(),
          _element: item.nameElement ?? item.element,
          _unit_idx: item.unitIdx ?? 0,
          _unit_id: '',
          _section_title: sectionTitle,
          _name_occurrence: occurrence,
          _directory_url: directoryUrl,
        });
      }
      if (tabs.length && !signal?.aborted && options.enrich !== false) {
        await enrichTaskGrading(tabs, {
          doc,
          win,
          logger,
          fetchGradingFn: options.fetchGradingFn,
          fetchStudyWindowsFn: options.fetchStudyWindowsFn,
          nowFn: options.nowFn,
          route,
          signal,
        });
      }
      return tabs;
    }

    const unitTabs = [...(unitTabRoot ?? container).children];
    emitCatalogLog(logger, `课程目录页，找到 ${unitTabs.length} 个 Unit`);

    const unitInfos: UnitTabInfo[] = unitTabs.map((unitTab, index) => {
      let label = '';
      try {
        label = readUnitLabel(unitTab);
      } catch {
        label = cleanText(elementText(unitTab));
      }
      const [display, isPreview] = parseUnitLabel(label);
      const idMatch = UNIT_ID_RE.exec(unitTab.getAttribute('id') ?? '');
      return {
        index,
        label,
        display,
        is_preview: isPreview,
        element: unitTab,
        unit_id: idMatch ? idMatch[1] : '',
      };
    });

    const rawLabelCounts = new Map<string, number>();
    for (const info of unitInfos) {
      rawLabelCounts.set(info.label, (rawLabelCounts.get(info.label) ?? 0) + 1);
    }

    let activeInfo = unitInfos.find((info) => isActiveUnit(info.element)) ?? null;
    if (options.currentUnitOnly && playerUnit) {
      activeInfo =
        unitInfos.find(
          (info) => info.element?.getAttribute('id') === `id-${playerUnit}-tab`,
        ) ?? null;
      if (!activeInfo) throw new Error('课程目录中找不到播放器当前单元');
    }
    const directoryUrl = route;

    const collectUnit = async (info: UnitTabInfo, clickTab: boolean): Promise<void> => {
      throwIfAborted(signal, '扫描已停止');
      if (clickTab) {
        const live = resolveUnitTab(info, doc);
        if (!live) {
          emitCatalogLog(
            logger,
            `单元 ${info.display} 已不在目录中，跳过`,
            'warning',
          );
          return;
        }
        try {
          await selectCourseUnit(live, {
            doc,
            win,
            signal,
            settleTimeoutMs: 3000,
            nowFn: options.nowFn,
            sleepFn: options.sleepFn,
            ...(options.selectUnitOptions ?? {}),
          });
          // 记住最新 DOM 节点，避免后续复用已脱离文档的快照。
          info.element = live;
        } catch (error) {
          if (signal?.aborted) throw error;
          emitCatalogLog(
            logger,
            `单元 ${info.display} 未确认加载完成，跳过扫描`,
            'warning',
          );
          return;
        }
      } else {
        await waitVisibleStatusesSettled(doc, {
          signal,
          nowFn: options.nowFn,
          sleepFn: options.sleepFn,
          timeoutMs: 3000,
        });
      }

      const duplicateLabel = (rawLabelCounts.get(info.label) ?? 0) > 1;
      const [unitDisplay, unitPreview] = resolveUnitDisplay(info, duplicateLabel, doc);
      const documentRef = doc;
      if (!documentRef) return;
      const tasks = readVisibleTasks(documentRef, win);
      const elements = [...documentRef.querySelectorAll(TASK_ITEM_SELECTOR)];
      const nameCounts = new Map<string, number>();

      for (const task of tasks) {
        const name = task.name.trim();
        if (!name) continue;
        let element: Element | null = null;
        if (task.index >= 0 && task.index < elements.length) {
          const host = elements[task.index];
          element =
            (host.querySelector(TASK_NAME_SELECTOR) as Element | null) ?? host ?? null;
        }
        element = element ?? task.nameElement ?? task.element;
        const sectionTitle = task.section.trim();
        const occurrence = nameCounts.get(name) ?? 0;
        nameCounts.set(name, occurrence + 1);

        tabs.push({
          l1_idx: tabs.length,
          l2_idx: -1,
          l1_title: name,
          l2_title: sectionTitle,
          display: formatTaskDisplay(
            task.compulsory,
            unitDisplay,
            sectionTitle,
            name,
            task.status,
          ),
          is_l2: false,
          is_compulsory: task.compulsory,
          unit_label: unitDisplay,
          unit_is_preview: unitPreview,
          section: sectionTitle,
          status: statusKey(task.status),
          status_text: task.status.trim(),
          _element: element,
          _unit_idx: info.index,
          _unit_id: info.unit_id,
          _section_title: sectionTitle,
          _name_occurrence: occurrence,
          _directory_url: directoryUrl,
        });
      }
    };

    if (options.currentUnitOnly) {
      const info: UnitTabInfo =
        activeInfo ?? {
          index: 0,
          label: '',
          display: '当前单元',
          is_preview: false,
          element: null,
          unit_id: '',
        };
      emitCatalogLog(
        logger,
        `仅扫描当前单元: ${info.display}（不切换其它单元）`,
      );
      await collectUnit(info, Boolean(playerUnit));
    } else {
      for (const info of unitInfos) {
        throwIfAborted(signal, '扫描已停止');
        await collectUnit(info, true);
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      emitCatalogLog(logger, '课程目录扫描已停止', 'warning');
      return [];
    }
    const message = error instanceof Error ? error.message : String(error);
    if (isPublish || resource) {
      if (navigatedToDirectory) {
        emitCatalogLog(
          logger,
          `已从播放器跳转至课程目录页，但目录加载失败: ${message.slice(0, 100)}` +
            '（请确认目录页就绪后重试）',
          'warning',
        );
      } else {
        emitCatalogLog(logger, `播放器任务扫描失败: ${message.slice(0, 100)}`, 'warning');
      }
    }
    emitCatalogLog(logger, `课程目录扫描未命中: ${message}`, 'debug');
  }

  if (tabs.length && !signal?.aborted && options.enrich !== false) {
    await enrichTaskGrading(tabs, {
      doc,
      win,
      logger,
      fetchGradingFn: options.fetchGradingFn,
      fetchStudyWindowsFn: options.fetchStudyWindowsFn,
      nowFn: options.nowFn,
      route,
      signal,
    });
  }
  return tabs;
}

export interface WaitVisibleStatusesOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

/** `VISIBLE_STATUS_PENDING_JS` 的轮询版。 */
export async function waitVisibleStatusesSettled(
  doc?: Document | null,
  options: WaitVisibleStatusesOptions = {},
): Promise<void> {
  const target = resolveDocument(doc);
  if (!target) return;
  const win = windowOf(target);
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn =
    options.sleepFn ??
    (options.nowFn ? async () => {} : (ms: number) => sleep(ms, options.signal));
  const timeoutMs = Math.max(0, options.timeoutMs ?? 3000);
  const start = nowFn();
  const maxIterations = Math.max(10, Math.ceil(timeoutMs / 100) * 4);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    throwIfAborted(options.signal, '扫描已停止');
    const tasks = [...target.querySelectorAll(TASK_ITEM_SELECTOR)].filter((el) =>
      visible(el, win),
    );
    const spinning = [...target.querySelectorAll(SPINNER_SELECTOR)].some((el) =>
      visible(el, win),
    );
    const pending =
      spinning ||
      tasks.length === 0 ||
      tasks.every((el) => {
        const status = cleanText(elementText(statusElementOf(el)));
        return !status || PLACEHOLDER_STATUS_RE.test(status);
      });
    if (!pending || nowFn() - start >= timeoutMs) return;
    try {
      await sleepFn(100);
    } catch (error) {
      if (options.signal?.aborted) throw new Error('扫描已停止');
      throw error;
    }
  }
}

// --------------------------------------------------------------------------- //
// 计分富化
// --------------------------------------------------------------------------- //

/** `_enrich_task_grading` 的 1:1 移植。 */
export async function enrichTaskGrading(
  tasks: CatalogTask[],
  options: EnrichTaskGradingOptions = {},
): Promise<CatalogTask[]> {
  const logger = options.logger;
  const doc = resolveDocument(options.doc, options.win);
  const win = options.win ?? windowOf(doc);
  const route = options.route ?? win?.location?.href ?? '';
  let index = new Map<string, { scored: boolean | null; score: number | null; progress: number | null } | null>();
  let unitNames = new Map<string, string>();
  let units: UnitGradingResult[] = [];
  let studyWindows: Map<string, UnitStudyWindow> | null = null;
  const nowMs = (options.nowFn ?? Date.now)();

  let parsed: URL | null = null;
  try {
    parsed = new URL(route);
  } catch {
    parsed = null;
  }
  const resourceId = directoryResourceId(route);
  const unitIds = [
    ...new Set(
      tasks
        .map((task) => String(task._unit_id ?? ''))
        .filter((unitId) => unitId.length > 0),
    ),
  ];
  const origin = parsed?.origin ?? '';
  if (ALLOWED_GRADING_ORIGINS.has(origin) && resourceId && unitIds.length) {
    emitCatalogLog(logger, '正在读取学习记录中的计分标记...');
    const fetchGrading = options.fetchGradingFn ?? fetchUnitGradingRecords;
    const fetchWindows = options.fetchStudyWindowsFn ?? fetchUnitStudyWindows;
    const [gradingSettled, windowSettled] = await Promise.allSettled([
      fetchGrading(resourceId, unitIds, {
        log: (message: string) => emitCatalogLog(logger, message, 'debug'),
      }),
      fetchWindows(resourceId, {
        log: (message: string) => emitCatalogLog(logger, message, 'debug'),
      }),
    ]);
    if (gradingSettled.status === 'fulfilled') {
      const result = gradingSettled.value;
      units = result?.units ?? [];
      const failedUnits = result?.failed ?? 0;
      if (failedUnits > 0) {
        emitCatalogLog(
          logger,
          `${failedUnits} 个单元的学习记录读取失败，相关任务标记为计分未知`,
          'warning',
        );
      }
      index = buildRecordIndex(units);
      unitNames = buildUnitNames(units);
    } else {
      emitCatalogLog(
        logger,
        '学习记录计分标记读取失败，保留任务并标记为计分未知',
        'warning',
      );
    }
    if (windowSettled.status === 'fulfilled' && windowSettled.value?.ok) {
      studyWindows = windowSettled.value.windows;
    }
  }

  const beforeStatusTexts = tasks.map((task) => task.status_text ?? '');
  const beforeUnitLabels = tasks.map((task) => task.unit_label ?? '');
  assignTaskRecords(tasks, index);
  assignTaskStudyDates(tasks, studyWindows, nowMs);

  tasks.forEach((task, position) => {
    const oldStatusText = beforeStatusTexts[position];
    const oldUnitLabel = beforeUnitLabels[position];
    const rawUnitLabel = task.unit_label ?? '';
    const unitId = String(task._unit_id ?? '');
    if (
      rawUnitLabel.startsWith('预备单元 · ') &&
      isPlaceholderUnitLabel(rawUnitLabel.replace('预备单元 · ', '')) &&
      unitNames.get(unitId)
    ) {
      const apiUnitName = unitNames.get(unitId) as string;
      if (UNIT_NUMBER_RE.test(apiUnitName)) {
        const [parsedName, parsedPreview] = parseUnitLabel(apiUnitName);
        task.unit_label = parsedName;
        task.unit_is_preview = parsedPreview;
      } else {
        task.unit_label = apiUnitName;
        task.unit_is_preview = PREVIEW_RE.test(apiUnitName);
      }
    }
    if (
      (task.status_text ?? '') !== oldStatusText ||
      (task.unit_label ?? '') !== oldUnitLabel
    ) {
      task.display = formatTaskDisplay(
        Boolean(task.is_compulsory),
        task.unit_label ?? '',
        task.section ?? '',
        task.l1_title ?? '',
        task.status_text ?? '',
      );
    }
    task.display += ` · ${gradingText(task.is_scored)}`;
    if (task.score !== null && task.score !== undefined) {
      task.display += ` · 已有 ${scoreText(task.score)} 分`;
    }
    const dateTag = studyDateLabel(task, nowMs);
    if (dateTag) {
      task.display += ` · ${dateTag}`;
    }
  });

  const ungraded = tasks.filter((task) => task.is_scored === false).length;
  const unknown = tasks.filter((task) => task.is_scored === null || task.is_scored === undefined).length;
  const graded = tasks.filter(
    (task) => task.score !== null && task.score !== undefined,
  ).length;
  emitCatalogLog(
    logger,
    `计分标记：计分 ${tasks.length - ungraded - unknown}，不计分 ${ungraded}，未知 ${unknown}` +
      (unknown ? '；未知任务不会被排除，请按需检查学习记录' : ''),
  );
  const outOfDate = tasks.filter((task) => task.is_out_of_study_date === true).length;
  const inDate = tasks.filter((task) => task.is_out_of_study_date === false).length;
  if (outOfDate > 0 || inDate > 0) {
    const dateUnknown = tasks.length - outOfDate - inDate;
    emitCatalogLog(
      logger,
      `学习日期标记：在期内 ${inDate}，超出日期 ${outOfDate}，未知 ${dateUnknown}`,
    );
  }
  if (graded) {
    emitCatalogLog(logger, `学习记录里已有 ${graded} 个任务带分数`);
  }
  for (const warning of formatUnlinkedStudyRecordWarnings(
    findUnlinkedStudyRecords(units, tasks, unitNames),
  )) {
    emitCatalogLog(logger, warning, 'warning');
  }
  return tasks;
}

// --------------------------------------------------------------------------- //
// 老版章节内嵌页
// --------------------------------------------------------------------------- //

function uniqueElements(selectors: readonly string[], root: ParentNode): Element[] {
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const selector of selectors) {
    let matches: Element[] = [];
    try {
      matches = [...root.querySelectorAll(selector)];
    } catch {
      continue;
    }
    for (const element of matches) {
      if (seen.has(element)) continue;
      seen.add(element);
      out.push(element);
    }
  }
  return out;
}

/** 老版章节 tab 扫描：逐个点击一级 Tab，再读取当前一级下的二级任务。 */
export interface ScanLegacyTabsOptions {
  win?: Window | null;
  signal?: AbortSignal;
  sleepFn?: (ms: number) => Promise<void>;
  /** 一级 Tab 点击后的等待（Python 为 `time.sleep(1.2)`）。 */
  clickDelayMs?: number;
}

function firstLineTitle(element: Element, preferAttribute: boolean): string {
  if (preferAttribute) {
    const attribute = cleanText(element.getAttribute('title') ?? '');
    if (attribute) return attribute;
  }
  const raw = (element as HTMLElement).innerText;
  const text = typeof raw === 'string' ? raw : element.textContent ?? '';
  for (const line of text.split(/\r?\n/)) {
    const title = cleanText(line);
    if (title) return title;
  }
  return '';
}

function readLevelTabs(
  selectors: readonly string[],
  root: ParentNode,
  win: Window | null,
  preferAttribute: boolean,
): Array<{ element: Element; title: string }> {
  const seen = new Set<string>();
  const out: Array<{ element: Element; title: string }> = [];
  for (const element of uniqueElements(selectors, root)) {
    if (!visible(element, win)) continue;
    const title = firstLineTitle(element, preferAttribute);
    if (!title || title.length >= 50 || seen.has(title)) continue;
    seen.add(title);
    out.push({ element, title });
  }
  return out;
}

function level2ContainerOf(doc: Document): Element | null {
  for (const selector of LEVEL2_CONTAINERS) {
    try {
      const container = doc.querySelector(selector);
      if (container) return container;
    } catch {
      // ignore bad selector
    }
  }
  return null;
}

export async function scanLegacyTabs(
  doc?: Document | null,
  options: ScanLegacyTabsOptions = {},
): Promise<CatalogTask[]> {
  const target = resolveDocument(doc, options.win);
  if (!target) return [];
  const win = options.win ?? windowOf(target);
  const sleepFn = options.sleepFn ?? ((ms: number) => sleep(ms, options.signal));
  const clickDelayMs = Math.max(0, options.clickDelayMs ?? 1200);
  const tabs: CatalogTask[] = [];
  const level1 = readLevelTabs(LEVEL1_TABS, target, win, true);
  for (let l1Index = 0; l1Index < level1.length; l1Index += 1) {
    throwIfAborted(options.signal, '扫描已停止');
    const l1 = level1[l1Index];
    const clicked = safeClick(l1.element, win);
    if (!clicked) continue;
    if (clickDelayMs > 0) await sleepFn(clickDelayMs);
    throwIfAborted(options.signal, '扫描已停止');
    const container = level2ContainerOf(target) ?? l1.element;
    const level2 = readLevelTabs(LEVEL2_TABS, container, win, false);
    if (!level2.length) {
      tabs.push({
        l1_idx: l1Index,
        l2_idx: -1,
        l1_title: l1.title,
        l2_title: '',
        display: l1.title,
        is_l2: false,
        is_compulsory: true,
        section: '',
        status: 'unknown',
        _element: l1.element,
      });
      continue;
    }
    level2.forEach((l2, l2Index) => {
      tabs.push({
        l1_idx: l1Index,
        l2_idx: l2Index,
        l1_title: l1.title,
        l2_title: l2.title,
        display: `  - ${l2.title}`,
        is_l2: true,
        is_compulsory: true,
        section: '',
        status: 'unknown',
        _element: l2.element,
      });
    });
  }
  return tabs;
}

export interface ScanTasksOptions extends ScanCourseDirectoryOptions {}

/** `CourseCatalogMixin.scan_tasks` 的浏览器移植。 */
export async function scanTasks(options: ScanTasksOptions = {}): Promise<CatalogTask[]> {
  const tabs = await scanCourseDirectory(options);
  if (tabs.length) {
    emitCatalogLog(options.logger, `课程目录页发现 ${tabs.length} 个任务`);
    return tabs;
  }
  if (options.currentUnitOnly || options.signal?.aborted) return [];
  const legacy = await scanLegacyTabs(options.doc, {
    win: options.win,
    signal: options.signal,
    sleepFn: options.sleepFn,
  });
  emitCatalogLog(options.logger, `章节内部页发现 ${legacy.length} 个任务`);
  return legacy;
}
