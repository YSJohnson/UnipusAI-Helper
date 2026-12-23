/**
 * 目录导航、提交安全、下一题按钮、内容签名与 v3 任务范围。
 *
 * 对应 Python：
 * - `_process_selected_tab` 的目录回跳/单元切换/同名任务点击（`10983`）
 * - `AnswerExecutor._is_submit_button` / `_find_visible_submit_button`（`6692` / `14557`）
 * - `_handle_confirm_dialog`（`14025`）
 * - `_wait_for_submit_complete`（`14452`）
 * - `_find_next_question_button`（`13832`）
 * - `_generate_questions_signature` / `_generate_content_hash`（`13795` / `13930`）
 * - `PublishTaskScope`（`7416`）
 */

import { getPageWindow } from '../core/gm';
import { md5Hex } from '../core/py';
import { questionTypeName, QuestionType, type CatalogTask, type Question } from '../types/models';
import {
  emitCatalogLog,
  parseUnitLabel,
  readUnitLabel,
  readVisibleTasks,
  selectCourseUnit,
  UNIT_TAB_CONTAINER,
  type CatalogLogger,
  type ReadTaskItem,
  type SelectUnitOptions,
} from './courseCatalog';
import { withOpenCapture, type OpenCaptureState, type SubmitMonitor } from './bootstrap';
import { hasDirectoryContainers, hasLegacyMenuCatalog } from './playerDetect';
import { sleep } from '../core/py';
import {
  elementText,
  isLayoutAvailable,
  isReallyVisible,
  jsMouseClick,
  resolveDocument,
  safeClick,
  type AnyWindow,
} from './domUtils';

// --------------------------------------------------------------------------- //
// 目录导航
// --------------------------------------------------------------------------- //

/**
 * `'not_ready'`：目录 DOM 尚未渲染完成，调用方**不得**取消勾选，稍后重试。
 * `'not_opened'`：点击已执行但页面既未跳转也无任何播放器/目录变化（弹窗拦截、
 * 命中过期节点）；调用方记失败并继续下一个任务，**不得**死锁。
 */
export type OpenTaskResult = 'opened' | 'skipped' | 'not_ready' | 'not_opened' | 'locked';

/** 对齐 Python `_wait_for_unit_container`。 */
export const DEFAULT_WAIT_FOR_UNITS_MS = 20000;
export const DEFAULT_WAIT_FOR_TASKS_MS = 6000;
/**
 * 点击任务后验证「真的进去了」的等待窗口（真实浏览器）。
 *
 * UAI 目录点击任务条目后约 1.2s 才同标签页跳转（先走 SPA 再整页跳），
 * 窗口太短会把正常跳转误判成 `not_opened`，这里放宽到 5s。
 */
export const DEFAULT_VERIFY_OPEN_MS = 5000;
/** 首轮无反应时补点整行的时刻。 */
const OPEN_RETRY_CLICK_MS = 1200;
/** SPA 渲染轮询间隔。 */
const NAV_POLL_INTERVAL_MS = 150;

/** 播放器已经渲染的硬证据（任一命中即认为任务已打开）。 */
const PLAYER_MARKER_SELECTOR = [
  '.question-common-course-page',
  '[data-ipublish-question-group-type]',
  '.p-oral-aloud',
  '.vocabulary-wrapper',
  'video',
  'iframe#ipublish-pc-book-easy-iframe',
].join(', ');

export interface OpenCatalogTaskOptions {
  doc?: Document | null;
  win?: Window | null;
  signal?: AbortSignal;
  logger?: CatalogLogger;
  selectUnitOptions?: Omit<SelectUnitOptions, 'doc' | 'win' | 'signal'>;
  /** 等待单元标签出现的最长时间（React SPA 首屏渲染）；`0` 表示不等待。 */
  waitForUnitsMs?: number;
  /** 切换单元后等待任务列表出现的最长时间；`0` 表示不等待。 */
  waitForTasksMs?: number;
  /** 点击后验证页面真的切换的等待窗口；`0` 表示跳过验证（单测）。 */
  verifyOpenMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  click?: (element: Element, win: Window | null) => void | Promise<void>;
}

/** 与 `courseCatalog.ts` 的扫描逻辑保持一致：优先 `container.children`。 */
function unitTabCandidates(doc: Document): Element[] {
  let container: Element | null = null;
  try {
    container = doc.querySelector(UNIT_TAB_CONTAINER);
  } catch {
    container = null;
  }
  if (container && container.children.length) return [...container.children];
  try {
    return [...doc.querySelectorAll(`${UNIT_TAB_CONTAINER} > *`)];
  } catch {
    return [];
  }
}

function normalizeLabel(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 单元标签是否精确匹配 `unit_label`（展示名或原文，去空白小写比较）。 */
function unitTabMatchesLabel(tab: Element, expected: string): boolean {
  const want = normalizeLabel(expected);
  if (!want) return false;
  let raw = '';
  try {
    raw = readUnitLabel(tab);
  } catch {
    raw = elementText(tab);
  }
  if (normalizeLabel(raw) === want) return true;
  try {
    return normalizeLabel(parseUnitLabel(raw)[0]) === want;
  } catch {
    return false;
  }
}

function findUnitTab(task: CatalogTask, doc: Document): Element | null {
  const tabs = unitTabCandidates(doc);
  if (!tabs.length) return null;
  const unitId = String(task._unit_id ?? '').trim();
  if (unitId) {
    const byId = tabs.find(
      (tab) => tab.getAttribute('id') === `id-${unitId}-tab`,
    );
    if (byId) return byId;
  }
  const expectedLabel = String(task.unit_label ?? '').trim();
  const byLabel = expectedLabel
    ? (tabs.find((tab) => unitTabMatchesLabel(tab, expectedLabel)) ?? null)
    : null;
  const unitIndex = task._unit_idx;
  if (
    typeof unitIndex === 'number' &&
    Number.isInteger(unitIndex) &&
    unitIndex >= 0 &&
    unitIndex < tabs.length
  ) {
    const byIndex = tabs[unitIndex];
    // 索引命中的 tab 展示名明显不符时，优先精确匹配 `unit_label` 的那个
    if (byLabel && byLabel !== byIndex && !unitTabMatchesLabel(byIndex, expectedLabel)) {
      return byLabel;
    }
    return byIndex;
  }
  return byLabel;
}

interface PollContext {
  nowFn: () => number;
  sleepFn: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

function currentHref(win: Window | null): string {
  try {
    return String(win?.location?.href ?? '');
  } catch {
    return '';
  }
}

/** 目标任务在折叠章节内时，返回它的 `:scope > .ant-collapse-header`。 */
function collapsedChapterHeader(element: Element): Element | null {
  const item = element.closest('.ant-collapse-item:not(.ant-collapse-item-active)');
  if (!item) return null;
  for (const child of [...item.children]) {
    if (child.matches('.ant-collapse-header')) return child;
  }
  try {
    return item.querySelector(':scope > .ant-collapse-header');
  } catch {
    return null;
  }
}

function collapseHeaderOf(item: Element): Element | null {
  for (const child of [...item.children]) {
    if (child.matches('.ant-collapse-header')) return child;
  }
  return null;
}

/**
 * 展开折叠的 `.ant-collapse-item`（只展开没激活的）。
 * `section` 非空时只点文本能对上的章节，避免无意义地打开全部章节。
 */
function expandCollapsedSections(
  doc: Document,
  win: Window | null,
  section: string,
): number {
  const want = String(section ?? '').replace(/\s+/g, '');
  const parts = want.split('/').map((part) => part.trim()).filter(Boolean);
  let clicked = 0;
  let candidates: Element[] = [];
  try {
    candidates = [
      ...doc.querySelectorAll('.ant-collapse-item:not(.ant-collapse-item-active)'),
    ];
  } catch {
    return 0;
  }
  for (const item of candidates) {
    const header = collapseHeaderOf(item);
    if (!header) continue;
    if (parts.length) {
      const text = elementText(header).replace(/\s+/g, '');
      if (!parts.some((part) => text.includes(part) || part.includes(text))) continue;
    }
    if (safeClick(header, win)) clicked += 1;
    if (clicked >= 20) break;
  }
  return clicked;
}

/** 已观察到「真的进入了任务页」的任一硬证据。 */
function openObserved(
  doc: Document,
  win: Window | null,
  hrefBefore: string,
  capture: OpenCaptureState | null,
): boolean {
  if (capture && capture.urls.length > 0) return true;
  if (win && currentHref(win) !== hrefBefore) return true;
  try {
    if (!hasDirectoryContainers(doc) && !hasLegacyMenuCatalog(doc)) return true;
  } catch {
    // ignore
  }
  try {
    return Boolean(doc.querySelector(PLAYER_MARKER_SELECTOR));
  } catch {
    return false;
  }
}

/** 锚点 `href` 是否为可同标签页跳转的 `https://*.unipus.cn` 地址。 */
function sameTabTarget(anchor: HTMLAnchorElement | null, win: Window | null): boolean {
  if (!anchor || !win) return false;
  let url: URL;
  try {
    url = new URL(String(anchor.href ?? ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'unipus.cn' || host.endsWith('.unipus.cn');
}

/**
 * 点击后验证：等到 URL 变化 / 目录容器消失 / 播放器渲染 / 捕获到 `window.open`。
 * 首轮 `OPEN_RETRY_CLICK_MS` 内毫无反应时，补点整行与其内嵌 `<a href>`。
 * 若目标锚点仍带 `target="_blank"` 或默认动作无效，最后用同标签页 `location.assign` 兜底。
 */
async function verifyTaskOpened(
  target: ReadTaskItem,
  doc: Document,
  win: Window | null,
  hrefBefore: string,
  capture: OpenCaptureState | null,
  options: OpenCatalogTaskOptions,
  poll: PollContext,
  anchor: HTMLAnchorElement | null = null,
): Promise<boolean> {
  const verifyMs = Math.max(
    0,
    Math.trunc(options.verifyOpenMs ?? DEFAULT_VERIFY_OPEN_MS),
  );
  if (verifyMs <= 0) return true;
  const start = poll.nowFn();
  const retryAt = Math.min(OPEN_RETRY_CLICK_MS, verifyMs);
  let retried = false;
  let guard = 0;
  // 同标签页跳转：浏览器的 `pagehide` / `beforeunload` 比任何 DOM 变化都早，
  // 触发即视为「确定已打开」，且优先于 `signal.aborted`（unload 会先 dispose runner）。
  let navigating = false;
  // 兜底只做一次：避免在 `assign` 被拦截时反复重定向
  let assigned = false;
  const markNavigating = (): void => {
    navigating = true;
  };
  let listening = false;
  try {
    if (win && typeof win.addEventListener === 'function') {
      // capture 阶段监听：早于 runner 在冒泡阶段注册的 dispose/abort，避免正常跳页时误报 not_opened
      win.addEventListener('pagehide', markNavigating, { once: true, capture: true });
      win.addEventListener('beforeunload', markNavigating, { once: true, capture: true });
      listening = true;
    }
  } catch {
    listening = false;
  }
  try {
    for (;;) {
      if (navigating || openObserved(doc, win, hrefBefore, capture)) return true;
      if (poll.signal?.aborted) return false;
      const elapsed = poll.nowFn() - start;
      if (elapsed >= verifyMs) return false;
      guard += 1;
      if (guard > 500) return false;
      if (!retried && elapsed >= retryAt) {
        retried = true;
        // 有的组件只绑在 mousedown/mouseup，或真实可点区域是整行
        safeClick(target.element, win);
        jsMouseClick(target.element, win);
        const retryAnchor =
          target.nameElement?.closest('a[href]') ??
          target.element.closest('a[href]') ??
          target.element.querySelector('a[href]');
        if (retryAnchor) safeClick(retryAnchor, win);
        continue;
      }
      try {
        await poll.sleepFn(NAV_POLL_INTERVAL_MS);
      } catch {
        // 等待中被中止：若已经看到 `pagehide`，仍视为已打开（unload 先于 abort）
        return navigating;
      }
      if (
        anchor &&
        !assigned &&
        retried &&
        !navigating &&
        !openObserved(doc, win, hrefBefore, capture) &&
        sameTabTarget(anchor, win)
      ) {
        // 锚点默认动作被 SPA 吃掉（或仍是 `_blank`）时同标签页兜底跳转
        assigned = true;
        try {
          win?.location.assign(anchor.href);
        } catch {
          // 跳转被拦截：继续等超时
        }
      }
    }
  } finally {
    if (listening) {
      try {
        win?.removeEventListener('pagehide', markNavigating, true);
        win?.removeEventListener('beforeunload', markNavigating, true);
      } catch {
        // ignore
      }
    }
  }
}

function pollContext(options: OpenCatalogTaskOptions): PollContext {
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn =
    options.sleepFn ??
    (options.nowFn
      ? async () => {}
      : (ms: number) => sleep(ms, options.signal));
  return { nowFn, sleepFn, signal: options.signal };
}

/**
 * 轮询等待（先同步检查一次，已就绪时 0ms 返回）。
 *
 * 迭代上限与超时双保险：注入的 `sleepFn` 不推进时间时也不会死循环。
 */
async function pollFor<T>(
  check: () => T | null,
  timeoutMs: number,
  context: PollContext,
): Promise<T | null> {
  const timeout = Math.max(0, Math.trunc(timeoutMs));
  const deadline = context.nowFn() + timeout;
  const maxIterations = Math.ceil(timeout / NAV_POLL_INTERVAL_MS) + 2;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if (context.signal?.aborted) return null;
    let value: T | null = null;
    try {
      value = check();
    } catch {
      value = null;
    }
    if (value) return value;
    if (context.nowFn() >= deadline) return null;
    try {
      await context.sleepFn(NAV_POLL_INTERVAL_MS);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 打开目录任务：先等 SPA 渲染单元容器（`waitForUnitsMs`），再切换单元，
 * 再按名称/章节/同名序号精确点击（折叠章节先展开），最后验证页面真的切走。
 *
 * 超时仍未渲染出单元标签时返回 `'not_ready'`（调用方必须保留勾选）；
 * 其余任何一步不确定都返回 `'skipped'`，绝不误点同名任务；点击后无任何反应
 * （弹窗被拦截 / 节点已卸载）返回 `'not_opened'`，由调用方记失败并继续。
 */
export async function openCatalogTask(
  task: CatalogTask,
  options: OpenCatalogTaskOptions = {},
): Promise<OpenTaskResult> {
  const logger = options.logger;
  if (options.signal?.aborted) return 'skipped';
  const doc = resolveDocument(options.doc, options.win);
  if (!doc) return 'skipped';
  const win = options.win ?? doc.defaultView ?? null;

  const hasUnitRef =
    String(task._unit_id ?? '').length > 0 ||
    (typeof task._unit_idx === 'number' && Number.isInteger(task._unit_idx));
  let isLegacyMenuOnly = !doc.querySelector(UNIT_TAB_CONTAINER) && hasLegacyMenuCatalog(doc);
  const poll = pollContext(options);
  if (hasUnitRef && !isLegacyMenuOnly) {
    // SPA 首屏：`DOMContentLoaded` 时 React 还没渲染出单元容器，先等它出现
    const waitUnitsMs = Math.max(
      0,
      Math.trunc(options.waitForUnitsMs ?? DEFAULT_WAIT_FOR_UNITS_MS),
    );
    const ready = await pollFor(
      () => {
        if (unitTabCandidates(doc).length) return 'tabs' as const;
        if (hasLegacyMenuCatalog(doc)) return 'legacy' as const;
        return null;
      },
      waitUnitsMs,
      poll,
    );
    if (options.signal?.aborted) return 'skipped';
    if (!ready) {
      emitCatalogLog(
        logger,
        `课程目录单元列表加载超时（${waitUnitsMs}ms），暂不跳过任务`,
        'warning',
      );
      return 'not_ready';
    }
    if (ready === 'legacy') {
      isLegacyMenuOnly = true;
    } else {
      const tab = findUnitTab(task, doc);
      if (!tab) {
        emitCatalogLog(
          logger,
          `找不到目标单元（${task.unit_label || task._unit_id || task._unit_idx}），跳过任务: ${task.l1_title}`,
          'warning',
        );
        return 'skipped';
      }
      try {
        await selectCourseUnit(tab, {
          doc,
          win,
          signal: options.signal,
          nowFn: options.nowFn,
          sleepFn: options.sleepFn,
          settleTimeoutMs: 3000,
          ...(options.selectUnitOptions ?? {}),
        });
      } catch (error) {
        emitCatalogLog(
          logger,
          `切换到单元失败，跳过任务: ${task.l1_title}（${
            error instanceof Error ? error.message : String(error)
          }）`,
          'warning',
        );
        return 'skipped';
      }
    }
  }

  if (options.signal?.aborted) return 'skipped';
  let tasks: ReadTaskItem[] = readVisibleTasks(doc, win);
  const waitTasksMs = Math.max(
    0,
    Math.trunc(options.waitForTasksMs ?? DEFAULT_WAIT_FOR_TASKS_MS),
  );
  if (!tasks.length && waitTasksMs > 0) {
    // 单元切换后任务面版偶有异步渲染，先轮询等可见任务出现
    tasks =
      (await pollFor(
        () => {
          const visible = readVisibleTasks(doc, win);
          return visible.length ? visible : null;
        },
        waitTasksMs,
        poll,
      )) ?? [];
    if (options.signal?.aborted) return 'skipped';
  }
  const expectedName = String(task.l1_title ?? '').trim();
  const expectedSection = String(task.section ?? '').trim();
  const occurrence =
    typeof task._name_occurrence === 'number' && task._name_occurrence >= 0
      ? Math.trunc(task._name_occurrence)
      : 0;
  // 对齐 Python `_open_catalog_task`（11053-11078）：计数口径按整个 Unit 内的同名任务，
  // 校验口径按章节解耦。先取同名第 `_name_occurrence` 个，再校验其章节是否与扫描一致；
  // 顺序颠倒（先按 section 过滤再取序号）会让跨章节同名任务的序号整体错位。
  const expectedUnitIdx =
    typeof task._unit_idx === 'number' && Number.isInteger(task._unit_idx)
      ? task._unit_idx
      : null;
  let mismatchReported = false;
  const pick = (): ReadTaskItem | null => {
    const sameName = tasks.filter((item) => {
      if (item.name.trim() !== expectedName) return false;
      if (
        isLegacyMenuOnly &&
        expectedUnitIdx !== null &&
        typeof item.unitIdx === 'number' &&
        item.unitIdx !== expectedUnitIdx
      ) {
        return false;
      }
      return true;
    });
    const candidate = sameName[occurrence] ?? null;
    if (!candidate) return null;
    if (expectedSection && candidate.section.trim() !== expectedSection) {
      if (!mismatchReported) {
        mismatchReported = true;
        emitCatalogLog(logger, '任务所在章节与扫描结果不一致，跳过', 'warning');
      }
      return null;
    }
    return candidate;
  };
  let target = pick();
  if (!target) {
    // 折叠章节里的任务根本不会出现在「可见任务」列表里：先展开再重新读一遍
    const expanded = expandCollapsedSections(doc, win, expectedSection);
    if (expanded > 0) {
      emitCatalogLog(logger, `展开 ${expanded} 个折叠章节后重试: ${expectedName}`, 'info');
      tasks = readVisibleTasks(doc, win);
      target = pick();
    }
  }
  if (!target && waitTasksMs > 0) {
    // 切单元 / 从播放器返回时任务 DOM 会延迟替换：再给一小段轮询窗口，
    // 避免刚切完单元就把「同名任务暂未渲染」误判成 skipped。
    let expandedInPoll = false;
    target =
      (await pollFor(
        () => {
          tasks = readVisibleTasks(doc, win);
          const found = pick();
          if (found) return found;
          if (!expandedInPoll) {
            expandedInPoll = true;
            const expanded = expandCollapsedSections(doc, win, expectedSection);
            if (expanded > 0) {
              emitCatalogLog(
                logger,
                `展开 ${expanded} 个折叠章节后重试: ${expectedName}`,
                'info',
              );
              tasks = readVisibleTasks(doc, win);
              return pick();
            }
          }
          return null;
        },
        Math.min(3000, waitTasksMs),
        poll,
      )) ?? null;
    if (options.signal?.aborted) return 'skipped';
  }
  if (!target) {
    emitCatalogLog(
      logger,
      `当前单元未找到匹配任务（同名第 ${occurrence + 1} 个），跳过: ${expectedName}`,
      'warning',
    );
    return 'skipped';
  }

  if (/^(已锁定|locked)$/i.test(target.status.trim())) {
    const scannedStatus = String(task.status ?? '').trim();
    const maySettle =
      (scannedStatus === 'todo' || scannedStatus === 'doing' || scannedStatus === 'done') &&
      waitTasksMs > 0;
    if (maySettle) {
      const settled = await pollFor(
        () => {
          tasks = readVisibleTasks(doc, win);
          const refreshed = pick();
          if (!refreshed) return null;
          return /^(已锁定|locked)$/i.test(refreshed.status.trim()) ? null : refreshed;
        },
        Math.min(2000, waitTasksMs),
        poll,
      );
      if (options.signal?.aborted) return 'skipped';
      if (!settled) return 'locked';
      target = settled;
    } else {
      return 'locked';
    }
  }
  const element = target.nameElement ?? target.element;
  // `<a target="_blank">` 的默认动作不经过 `window.open`，开新标签页后本页永远等不到跳转证据
  // （判 `not_opened` 并留下孤儿标签页）。点击前统一改成同标签页打开。
  const anchor = (element.closest('a[href]') ??
    target.element.closest('a[href]') ??
    target.element.querySelector('a[href]')) as HTMLAnchorElement | null;
  if (anchor) {
    const anchorTarget = String(anchor.getAttribute('target') ?? '').trim();
    if (anchorTarget && anchorTarget.toLowerCase() !== '_self') {
      anchor.setAttribute('target', '_self');
    }
  }
  const hrefBefore = currentHref(win);
  // 折叠的章节默认不可点：先展开它（与人工点击一致）
  const header = collapsedChapterHeader(target.element);
  if (header) {
    emitCatalogLog(logger, `展开折叠章节后点击任务: ${expectedName}`, 'info');
    if (options.click) await options.click(header, win);
    else safeClick(header, win);
  }

  let verifyResult = false;
  const clickError = await withOpenCapture(win, async (capture) => {
    try {
      if (options.click) await options.click(element, win);
      else safeClick(element, win);
    } catch (error) {
      emitCatalogLog(
        logger,
        `点击任务失败: ${expectedName}（${
          error instanceof Error ? error.message : String(error)
        }）`,
        'warning',
      );
      return error;
    }
    verifyResult = await verifyTaskOpened(
      target,
      doc,
      win,
      hrefBefore,
      capture,
      options,
      poll,
      anchor,
    );
    return null;
  });
  if (clickError) return 'skipped';
  if (!verifyResult) {
    // 目录卸载或用户停止会中止轮询，此时不能把中断当成点击超时。
    if (options.signal?.aborted) return 'skipped';
    const classText = String(target.element.getAttribute('class') ?? '').trim();
    const captureNote = win
      ? (win as { __unipusOpenCapture?: OpenCaptureState }).__unipusOpenCapture
        ?.urls.length
        ? '已捕获 window.open 但页面未跳转'
        : '未捕获 window.open'
      : '窗口不可用';
    emitCatalogLog(
      logger,
      `点击任务后页面无反应（${target.element.tagName.toLowerCase()}.${classText || '-'}，${captureNote}），记失败继续下一个: ${expectedName}`,
      'warning',
    );
    return 'not_opened';
  }
  return 'opened';
}

// --------------------------------------------------------------------------- //
// 提交按钮 / 确认弹窗
// --------------------------------------------------------------------------- //

const SUBMIT_BUTTON_SELECTORS = [
  '.submit-bar-pc--btn-1_Xvo',
  'button.submit-btn',
  'button[type="submit"]',
  '.question-common-course-page a.btn',
  '.question-common-course-page .btn',
  'a.btn',
  '.btn',
];

const NAVIGATION_KEYWORDS = [
  '上一题',
  '下一题',
  '上一页',
  '下一页',
  'prev',
  'previous',
  'next',
  'nextquestion',
];

const SUBMITTED_KEYWORDS = ['已提交', '已完成', '提交成功', '保存成功', 'submitted'];
const SUBMIT_KEYWORDS = ['提交', '确认提交', '完成', 'submit', 'done', 'finish'];

function buttonText(element: Element): string {
  const text = elementText(element) || element.getAttribute('aria-label') || '';
  return text.replace(/\s+/g, '').toLowerCase();
}

/** `_is_submit_button`（含导航/已提交黑名单）。 */
export function isSubmitButton(element: Element | null | undefined): boolean {
  if (!element) return false;
  const text = buttonText(element);
  if (NAVIGATION_KEYWORDS.some((keyword) => text.includes(keyword))) return false;
  if (SUBMITTED_KEYWORDS.some((keyword) => text.includes(keyword))) return false;
  if (SUBMIT_KEYWORDS.some((keyword) => text.includes(keyword))) return true;
  const tagName = element.tagName.toLowerCase();
  const type = (element.getAttribute('type') ?? '').toLowerCase();
  return tagName === 'button' && type === 'submit';
}

/** `_find_visible_submit_button`。 */
export function findVisibleSubmitButton(
  doc?: Document | null,
): HTMLElement | null {
  const target = resolveDocument(doc);
  if (!target) return null;
  const win = target.defaultView ?? null;
  for (const selector of SUBMIT_BUTTON_SELECTORS) {
    let elements: Element[] = [];
    try {
      elements = [...target.querySelectorAll(selector)];
    } catch {
      continue;
    }
    for (const element of elements) {
      if (!isReallyVisible(element, win)) continue;
      if (!isSubmitButton(element)) continue;
      return element as HTMLElement;
    }
  }
  // Python `submit()` 的兜底：可见、无子元素、文本恰好为「提交/交卷/确认提交」。
  for (const element of target.querySelectorAll('button, a, div, span')) {
    if (!isReallyVisible(element, win)) continue;
    const text = elementText(element).replace(/\s+/g, '');
    if (text !== '提交' && text !== '交卷' && text !== '确认提交') continue;
    if (element.querySelector('button, a, div')) continue;
    return element as HTMLElement;
  }
  return null;
}

export type DialogKind = 'validation_error' | 'info_overlay' | 'confirm' | 'none';

const VALIDATION_RE = /还有.*没有作答|请完成后提交|请先作答|字数不足|不能少于|请先上传/;
const INFO_OVERLAY_RE = /本单元学习时间|学习截止时间已过|是否必修/;

function dialogButtons(modal: Element, win: Window | null): Element[] {
  return [...modal.querySelectorAll('button, a.btn, .btn, a')].filter((button) =>
    isReallyVisible(button, win),
  );
}

/** `_handle_confirm_dialog`：区分校验失败 / 信息遮罩 / 普通确认。 */
export function handleConfirmDialog(doc?: Document | null): DialogKind {
  const target = resolveDocument(doc);
  if (!target) return 'none';
  const win = target.defaultView ?? null;
  let containers: Element[] = [];
  try {
    const rawContainers = [
      ...target.querySelectorAll(
        '[role="dialog"], .ant-modal, .ant-modal-confirm, [class*="modal"], [class*="dialog"]',
      ),
    ].filter(
      (element) =>
        isReallyVisible(element, win) && !element.classList.contains('ant-modal-mask'),
    );
    // 兼容 Material-UI v0 弹窗：外层卡片无 class，仅顶部有 `.dialog-header-pc--dialog-header-*`，
    // 需要沿 parentElement 上提一级才能覆盖正文与「确认/取消」按钮。
    const seen = new Set<Element>();
    for (const element of rawContainers) {
      const cls = String(element.className ?? '');
      const promoted =
        cls.includes('dialog-header') && element.parentElement
          ? element.parentElement
          : element;
      if (!seen.has(promoted) && isReallyVisible(promoted, win)) {
        seen.add(promoted);
        containers.push(promoted);
      }
    }
  } catch {
    return 'none';
  }
  if (!containers.length) return 'none';

  for (let index = containers.length - 1; index >= 0; index -= 1) {
    const modal = containers[index];
    const modalText = elementText(modal).replace(/\s+/g, ' ').trim();
    if (!modalText) continue;
    const isValidation = VALIDATION_RE.test(modalText);
    const isInfoOverlay =
      INFO_OVERLAY_RE.test(modalText) ||
      Boolean(modal.querySelector('.system-info-cloud-ok-button'));
    const buttons = dialogButtons(modal, win);
    let targetButton: Element | null = null;

    if (isValidation || isInfoOverlay) {
      targetButton =
        buttons.find((button) =>
          button.classList.contains('system-info-cloud-ok-button'),
        ) ??
        buttons.find((button) => /我知道了|确定|确认|ok/i.test(elementText(button))) ??
        buttons[0] ??
        null;
      if (targetButton) {
        try {
          (targetButton as HTMLElement).click();
        } catch {
          // ignore
        }
        return isValidation ? 'validation_error' : 'info_overlay';
      }
    } else {
      for (const button of buttons) {
        const text = elementText(button).replace(/\s+/g, '');
        if (!text || /取消|cancel|关闭|close|返回/i.test(text)) continue;
        if (/确认提交|确认|确定|提交|我知道了|继续|ok|submit/i.test(text)) {
          targetButton = button;
          break;
        }
      }
      if (targetButton) {
        try {
          (targetButton as HTMLElement).click();
        } catch {
          // ignore
        }
        return 'confirm';
      }
    }
  }
  return 'none';
}

export function readMonitor(win: Window | null): SubmitMonitor | null {
  if (!win) return null;
  const from = (target: Window | null): SubmitMonitor | null => {
    if (!target) return null;
    const holder = target as unknown as { __unipusSubmitMonitor?: SubmitMonitor };
    return holder.__unipusSubmitMonitor ?? null;
  };
  // P0-1：钩子可能装在页面真实窗口（`unsafeWindow`），而传入的是沙箱窗口：两层都查。
  return from(win) ?? from(getPageWindow() as Window | null);
}

export function resetSubmitMonitor(win: Window | null): void {
  readMonitor(win)?.reset();
}

const SUBMIT_SUCCESS_RE =
  /(?<!未)(?:提交成功|保存成功|已提交)|\b(?:successfully\s+(?:submitted|saved)|(?:submitted|saved)\s+successfully)\b/;

const GRADING_KEYWORDS = ['正在提交', '评测中', '评分中'];

export interface WaitForSubmitCompleteOptions {
  doc?: Document | null;
  win?: Window | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  gradingTimeoutMs?: number;
  submitFn?: () => boolean | Promise<boolean>;
  logger?: CatalogLogger;
  pollMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  /** 兼容别名。 */
  gradingTimeout?: number;
  submit?: () => boolean | Promise<boolean>;
  resubmitFn?: () => boolean | Promise<boolean>;
}

/**
 * `_wait_for_submit_complete` 的 1:1 移植。
 *
 * - 本次提交业务失败优先；已监控请求须确认最终提交成功；
 * - 未监控到请求时兼容成功文案 / 提交按钮消失；空答题小结不作为成功；
 * - `未提交成功` / `Not submitted` 等失败文案绝不误判；
 * - `gradingPending` / inFlight / toast 关键词 → 延长到 `gradingTimeoutMs`；
 * - 网络层无请求且距上次点击 ≥4s → 最多补点 2 次提交。
 */
export async function waitForSubmitComplete(
  options: WaitForSubmitCompleteOptions = {},
): Promise<boolean> {
  const logger = options.logger;
  const signal = options.signal;
  const doc = resolveDocument(options.doc, options.win);
  if (!doc) return false;
  const win = options.win ?? doc.defaultView ?? null;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 18000);
  const gradingTimeoutMs = Math.max(
    timeoutMs,
    options.gradingTimeoutMs ??
      (options.gradingTimeout !== undefined ? options.gradingTimeout * 1000 : 60000),
  );
  const submitFn = options.submitFn ?? options.submit ?? options.resubmitFn;
  const pollMs = Math.max(1, options.pollMs ?? 500);
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn =
    options.sleepFn ??
    (options.nowFn ? async () => {} : (ms: number) => sleep(ms, signal));

  const doSleep = async (ms: number): Promise<boolean> => {
    if (signal?.aborted) return false;
    try {
      await sleepFn(ms);
      return true;
    } catch {
      return false;
    }
  };

  if (!(await doSleep(1500))) return false;
  if (signal?.aborted) return false;

  const start = nowFn();
  let effectiveTimeout = timeoutMs;
  let resubmitCount = 0;
  let lastClickElapsed = 0;
  let gradingNotified = false;
  let graceUsed = false;
  let iterations = 0;

  const resubmit = async (elapsed: number): Promise<void> => {
    if (resubmitCount >= 2) return;
    try {
      if (submitFn) {
        const ok = await submitFn();
        if (ok) {
          resubmitCount += 1;
          lastClickElapsed = elapsed;
        }
        return;
      }
      const button = findVisibleSubmitButton(doc);
      if (button) {
        button.click();
        resubmitCount += 1;
        lastClickElapsed = elapsed;
      }
    } catch {
      // ignore
    }
  };

  const maybeResubmitOverlay = async (elapsed: number): Promise<void> => {
    const monitor = readMonitor(win);
    const noRequest =
      monitor === null || (monitor.reqCount === 0 && monitor.inFlight === 0);
    if (noRequest && resubmitCount < 2) {
      emitCatalogLog(logger, '已关闭提示遮罩，重新点击提交', 'info');
      await resubmit(elapsed);
    }
  };

  for (;;) {
    if (signal?.aborted) return false;
    iterations += 1;
    if (iterations > 6000) break;
    const elapsed = nowFn() - start;
    const monitor = readMonitor(win);
    if (monitor?.rateLimitCode) return false;
    if (monitor?.lastError) {
      emitCatalogLog(logger, monitor.lastError, 'warning');
      return false;
    }

    if (elapsed >= effectiveTimeout) {
      if (!graceUsed && !signal?.aborted) {
        const kind = handleConfirmDialog(doc);
        if (kind === 'validation_error') {
          emitCatalogLog(
            logger,
            '提交被页面拦截（还有题目没有作答），保留任务为未完成',
            'warning',
          );
          return false;
        }
        if (kind !== 'none') {
          graceUsed = true;
          effectiveTimeout = elapsed + 8000;
          if (kind === 'info_overlay') await maybeResubmitOverlay(elapsed);
          continue;
        }
      }
      break;
    }

    const hasStudyTimeNotice = () =>
      /本单元学习时间/.test(String(doc.body?.textContent ?? ''));
    const hadStudyNotice = hasStudyTimeNotice();
    const kind = handleConfirmDialog(doc);
    if (kind === 'validation_error') {
      emitCatalogLog(
        logger,
        '提交被页面拦截（还有题目没有作答），保留任务为未完成',
        'warning',
      );
      return false;
    }
    if (kind === 'info_overlay') {
      if (hadStudyNotice) {
        emitCatalogLog(
          logger,
          '提示：平台弹出「本单元学习时间」提示，如课程要求学习时长达标后提交才计分，请先用学习时长模式挂满再重交',
          'warning',
        );
      }
      await maybeResubmitOverlay(elapsed);
      if (!(await doSleep(pollMs))) return false;
      continue;
    }
    if (kind === 'confirm') {
      if (!(await doSleep(pollMs))) return false;
      continue;
    }

    const submitButton = findVisibleSubmitButton(doc);
    const bodyText = String(
      doc.body?.innerText ?? doc.body?.textContent ?? '',
    ).toLowerCase();
    const gradingActive =
      Boolean(monitor && (monitor.gradingPending || monitor.inFlight > 0)) ||
      GRADING_KEYWORDS.some((keyword) => bodyText.includes(keyword));
    if (!gradingActive) {
      if (!submitButton && /共\s*0\s*道题/.test(bodyText)) {
        emitCatalogLog(logger, '答题小结为空，提交未被确认', 'warning');
        return false;
      }
      if (monitor?.submitSucceeded && (!submitButton || SUBMIT_SUCCESS_RE.test(bodyText))) {
        emitCatalogLog(logger, '平台已确认提交成功', 'success');
        return true;
      }
      if (SUBMIT_SUCCESS_RE.test(bodyText)) {
        emitCatalogLog(logger, '检测到成功提示', 'success');
        return true;
      }
      if ((!monitor || monitor.reqCount === 0) && !submitButton) {
        emitCatalogLog(logger, '提交按钮已消失，提交完成', 'success');
        return true;
      }
    }
    if (gradingActive) {
      if (effectiveTimeout < gradingTimeoutMs) {
        effectiveTimeout = gradingTimeoutMs;
      }
      if (!gradingNotified) {
        emitCatalogLog(
          logger,
          `检测到平台提交/智能评测进行中，延长等待上限至 ${Math.round(
            effectiveTimeout / 1000,
          )}s...`,
          'info',
        );
        gradingNotified = true;
      }
    } else if (
      monitor &&
      monitor.reqCount === 0 &&
      monitor.inFlight === 0 &&
      !monitor.gradingPending &&
      resubmitCount < 2 &&
      elapsed - lastClickElapsed >= 4000
    ) {
      emitCatalogLog(
        logger,
        `尚未检测到提交请求，尝试重新点击提交按钮（第 ${resubmitCount + 1}/2 次）`,
        'warning',
      );
      await resubmit(elapsed);
    }

    if (!(await doSleep(pollMs))) return false;
  }

  emitCatalogLog(
    logger,
    `等待提交确认超时（${Math.round(effectiveTimeout / 1000)}s），保留任务为未完成`,
    'warning',
  );
  return false;
}

// --------------------------------------------------------------------------- //
// 下一题 / 签名 / 内容哈希
// --------------------------------------------------------------------------- //

const NEXT_BUTTON_SELECTORS = [
  '.next-question-btn:not(.disabled)',
  '.btn-next:not([disabled])',
  'button.next:not(.disabled)',
  '.pagination-next:not(.disabled)',
  '.question-next:not(.disabled)',
  '.action.next:not(.disabled)',
  '.submit-bar-pc--btn-next:not(.disabled)',
  '.next-btn:not(.disabled)',
  '[class*="next"]:not(.disabled)',
  '.question-common-course-page a.btn',
  '.question-common-course-page .btn',
  'a.btn',
  'a[class*="btn"]',
];

function isNextText(element: Element): boolean {
  const text = String(
    elementText(element) || element.getAttribute('aria-label') || '',
  ).toLowerCase();
  if (!['下一题', '下一步', 'next', '下一页', 'next question'].some((keyword) => text.includes(keyword))) {
    return false;
  }
  return !text.includes('submit') && !text.includes('提交');
}

/** `_find_next_question_button`。 */
export function findNextPageButton(doc?: Document | null): HTMLElement | null {
  const target = resolveDocument(doc);
  if (!target) return null;
  const win = target.defaultView ?? null;
  for (const selector of NEXT_BUTTON_SELECTORS) {
    let elements: Element[] = [];
    try {
      elements = [...target.querySelectorAll(selector)];
    } catch {
      continue;
    }
    for (const element of elements) {
      if (!isReallyVisible(element, win)) continue;
      if ((element as HTMLButtonElement).disabled) continue;
      if (element.getAttribute('disabled') !== null) continue;
      if (!isNextText(element)) continue;
      return element as HTMLElement;
    }
  }
  for (const element of target.querySelectorAll('button, a')) {
    if (!isReallyVisible(element, win)) continue;
    if (isNextText(element)) return element as HTMLElement;
  }
  return null;
}

/** 顶部任务栏页签（如 `Get the skills` → `Use the skills` → `Think and speak`）。 */
export function findNextHeaderTab(doc?: Document | null): HTMLElement | null {
  const target = resolveDocument(doc);
  if (!target) return null;
  const win = target.defaultView ?? null;
  const tabs = [...target.querySelectorAll('.headerbar ul.TabsBox > li')];
  const activeIdx = tabs.findIndex((li) => li.classList.contains('active'));
  if (activeIdx < 0 || activeIdx + 1 >= tabs.length) return null;
  const link = tabs[activeIdx + 1].querySelector('a.topTab');
  return link && isReallyVisible(link, win) ? (link as HTMLElement) : null;
}

/** `_generate_questions_signature`（`md5(...) .slice(0,16)`）。 */
export function generateQuestionsSignature(
  questions: readonly Question[],
  doc?: Document | null,
): string {
  if (!questions.length) return 'empty';
  const progressElement = resolveDocument(doc)?.querySelector(
    '.comp-question-progress .percent',
  );
  const pageProgress = (progressElement as HTMLElement | null)?.style?.width ?? '';

  const parts = questions.map((question) => {
    const type = questionTypeName(question) || 'UNKNOWN';
    let textPreview = String(question.text ?? '').replace(/\s+/g, ' ').trim();
    if (type === QuestionType.RECORD || type === QuestionType.ORAL_ALOUD) {
      const stable = (question.record_items ?? [])
        .map((item) => String(item.text || item.prompt || '').trim())
        .filter(Boolean);
      if (stable.length) textPreview = stable.join('|');
    }
    if (type === QuestionType.VIDEO || type === QuestionType.AUDIO) {
      const mediaEl = question.element?.querySelector?.('video, audio') ??
        (question.element?.matches?.('video, audio') ? question.element : null);
      const mediaSrc = String(
        mediaEl?.getAttribute('src') ??
          (mediaEl as { currentSrc?: string } | null)?.currentSrc ??
          '',
      )
        .split('#')[0]
        .trim();
      if (mediaSrc) textPreview = `${textPreview}|${mediaSrc}`;
    }
    const optionPreview = (question.options ?? [])
      .slice(0, 4)
      .map((option) => String(option.text ?? '').slice(0, 30))
      .join('|');
    const progress =
      type === QuestionType.RECORD || type === QuestionType.VIDEO ? pageProgress : '';
    return `${question.number}:${type}:${textPreview}:${optionPreview}:${progress}`;
  });
  return md5Hex(parts.join('|')).slice(0, 16);
}

/** `content_hash = "{chapter}|{tab}|{l1}|{l2}|{direction_md5}"`。 */
export function generateContentHash(
  chapter: string,
  tab: string,
  l1: string | number,
  l2: string | number,
  direction: string,
): string {
  const text = String(direction ?? '').trim();
  const directionPart = text ? md5Hex(text).slice(0, 16) : 'no_direction';
  return `${chapter}|${tab}|${l1}|${l2}|${directionPart}`;
}

// --------------------------------------------------------------------------- //
// PublishTaskScope（v3 单页多题组）
// --------------------------------------------------------------------------- //

const DOCUMENT_POSITION_FOLLOWING = 0x04;
const QUESTION_BLOCK_SELECTOR = '[data-lexical-node-type="question-block"]';
const GROUP_SELECTOR = '[data-ipublish-question-group-type]';
const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6';

export interface PublishGroupLike {
  element: Element;
  [key: string]: unknown;
}

function following(start: Node, other: Node): boolean {
  try {
    return Boolean(start.compareDocumentPosition(other) & DOCUMENT_POSITION_FOLLOWING);
  } catch {
    return false;
  }
}

function anchorOf(element: Element): string {
  // P2-2：`?? ` 不跳过空串。`data-lexical-node-anchor=""` 且元素有合法 `id` 时
  // 旧写法会得到空锚点 → `captureVisible` 误报「当前视口没有题目」。
  const anchor = (element.getAttribute('data-lexical-node-anchor') ?? '').trim();
  if (anchor) return anchor;
  return (element.id ?? '').trim();
}

function findAnchor(doc: Document, anchor: string): Element | null {
  if (!anchor) return null;
  const byId = doc.getElementById(anchor);
  if (byId) return byId;
  for (const element of doc.querySelectorAll('[data-lexical-node-anchor]')) {
    if ((element.getAttribute('data-lexical-node-anchor') ?? '') === anchor) {
      return element;
    }
  }
  return null;
}

function documentUrlOf(doc: Document): string {
  try {
    return String(doc.defaultView?.location?.href ?? '').split('#')[0];
  } catch {
    return '';
  }
}

function groupElement(group: Element | PublishGroupLike): Element {
  if (group && typeof group === 'object' && 'element' in (group as PublishGroupLike)) {
    return (group as PublishGroupLike).element;
  }
  return group as Element;
}

function headingLevel(element: Element): number {
  const match = /^H([1-6])$/i.exec(element.tagName);
  return match ? Number(match[1]) : 0;
}

function textOf(element: Element): string {
  return String(elementText(element) || element.textContent || '').trim();
}

/**
 * v3 任务边界：支持题块锚点与标题区间锚点，越界时 `select` 返回 `null`。
 */
export class PublishTaskScope {
  documentUrl: string;
  startAnchor: string;
  endAnchor: string;
  title: string;
  blockOnly: boolean;

  constructor(init: Partial<PublishTaskScope> = {}) {
    this.documentUrl = String(init.documentUrl ?? '');
    this.startAnchor = String(init.startAnchor ?? '');
    this.endAnchor = String(init.endAnchor ?? '');
    this.title = String(init.title ?? '');
    this.blockOnly = Boolean(init.blockOnly);
  }

  /** 计算视口内可见高度最高的题块/题组，并回溯最近的前置标题。 */
  static captureVisible(doc?: Document | null): PublishTaskScope {
    const target = resolveDocument(doc);
    if (!target) throw new Error('无法定位当前可见题块');
    const win = target.defaultView as AnyWindow | null;
    const layout = isLayoutAvailable(win);

    const blocks = [...target.querySelectorAll(`${QUESTION_BLOCK_SELECTOR}, ${GROUP_SELECTOR}`)]
      .filter(
        (element) =>
          element.matches(QUESTION_BLOCK_SELECTOR) ||
          !element.closest(QUESTION_BLOCK_SELECTOR),
      );

    interface Candidate {
      element: Element;
      anchor: string;
      height: number;
      order: number;
    }
    const candidates: Candidate[] = [];
    blocks.forEach((element, order) => {
      let height = 0;
      let visible = false;
      if (layout) {
        try {
          const rect = element.getBoundingClientRect();
          let top = Math.max(0, rect.top);
          let bottom = Math.min(win?.innerHeight ?? 0, rect.bottom);
          let left = Math.max(0, rect.left);
          let right = Math.min(win?.innerWidth ?? 0, rect.right);
          for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = win ? win.getComputedStyle(parent) : null;
            const box = parent.getBoundingClientRect();
            if (style && /auto|scroll|hidden|clip/.test(style.overflowY)) {
              top = Math.max(top, box.top);
              bottom = Math.min(bottom, box.bottom);
            }
            if (style && /auto|scroll|hidden|clip/.test(style.overflowX)) {
              left = Math.max(left, box.left);
              right = Math.min(right, box.right);
            }
          }
          visible =
            element.getClientRects().length > 0 && right > left && bottom > top;
          height = visible ? bottom - top : 0;
        } catch {
          visible = false;
          height = 0;
        }
      } else {
        visible = isReallyVisible(element, win);
        height = visible ? 1 : 0;
      }
      candidates.push({ element, anchor: anchorOf(element), height, order });
    });

    const usable = candidates
      .filter((item) => item.anchor && item.height > 0)
      .sort((a, b) => b.height - a.height || a.order - b.order);
    if (!usable.length) {
      throw new Error('当前视口没有题目，请先滚动到需要处理的题块');
    }
    const { element, anchor } = usable[0];
    const root = element.closest('.editor-content') ?? target.body;
    const headings = root
      ? [...root.querySelectorAll(HEADING_SELECTOR)].filter(
          (heading) =>
            !heading.closest(GROUP_SELECTOR) && following(heading, element),
        )
      : [];
    const heading = headings[headings.length - 1];
    return new PublishTaskScope({
      documentUrl: documentUrlOf(target),
      startAnchor: anchor,
      title: heading ? textOf(heading) : '当前题块',
      blockOnly: true,
    });
  }

  /** 按锚点捕获任务范围：题块 → 仅该块；H1..H6 → 到下一个层级 ≤ 自身的标题。 */
  static capture(doc?: Document | null, anchor?: string): PublishTaskScope {
    const target = resolveDocument(doc);
    if (!target) throw new Error('无法读取当前任务范围');
    const rawAnchor =
      anchor && anchor.trim()
        ? anchor.trim()
        : (() => {
            try {
              return decodeURIComponent(
                String(target.defaultView?.location?.hash ?? '').replace(/^#/, ''),
              );
            } catch {
              return '';
            }
          })();
    const url = documentUrlOf(target);
    if (!rawAnchor) {
      if (target.querySelector('[data-lexical-node-type="heading"], [data-marker-id*="#"]')) {
        throw new Error('没有当前任务锚点');
      }
      return new PublishTaskScope({ documentUrl: url });
    }
    const start = findAnchor(target, rawAnchor);
    if (!start) throw new Error(`找不到当前任务正文锚点: ${rawAnchor}`);
    const title = textOf(start);
    if (!/^H[1-6]$/i.test(start.tagName)) {
      if (start.matches(`${QUESTION_BLOCK_SELECTOR}, ${GROUP_SELECTOR}`)) {
        return new PublishTaskScope({
          documentUrl: url,
          startAnchor: rawAnchor,
          title,
          blockOnly: true,
        });
      }
      throw new Error('当前任务锚点不是可识别的章节标题或题块');
    }

    const root = start.closest('.editor-content') ?? target.body;
    const rank = headingLevel(start);
    const headings = root ? [...root.querySelectorAll(HEADING_SELECTOR)] : [];
    const end = headings.find(
      (heading) =>
        !heading.closest(GROUP_SELECTOR) &&
        headingLevel(heading) <= rank &&
        following(start, heading),
    );
    const endAnchor = end ? anchorOf(end) : '';
    if (end && !endAnchor) throw new Error('下一任务标题缺少定位锚点');
    return new PublishTaskScope({
      documentUrl: url,
      startAnchor: rawAnchor,
      endAnchor,
      title,
    });
  }

  captureVisible(doc?: Document | null): PublishTaskScope {
    return PublishTaskScope.captureVisible(doc);
  }

  capture(doc?: Document | null, anchor?: string): PublishTaskScope {
    return PublishTaskScope.capture(doc, anchor);
  }

  /**
   * 校验 URL / 首尾锚点 / 文档顺序，返回区间内的题组；越界返回 `null`。
   */
  select<T extends Element | PublishGroupLike>(
    doc: Document | null | undefined,
    groups: readonly T[],
  ): T[] | null {
    const target = resolveDocument(doc);
    if (!target) return null;
    const currentUrl = documentUrlOf(target);
    if (this.documentUrl && currentUrl !== this.documentUrl) return null;

    const start = this.startAnchor ? findAnchor(target, this.startAnchor) : null;
    let end = this.endAnchor ? findAnchor(target, this.endAnchor) : null;
    if ((this.startAnchor && !start) || (this.endAnchor && !end)) return null;
    // 若捕获范围时下一同级/上级标题尚未懒加载（endAnchor 为空），选择时动态补算上界，防止跨节越界
    if (!end && start && !this.blockOnly && /^H[1-6]$/i.test(start.tagName)) {
      const root = start.closest('.editor-content') ?? target.body ?? target;
      const rank = headingLevel(start);
      end =
        [...root.querySelectorAll(HEADING_SELECTOR)].find(
          (heading) =>
            !heading.closest(GROUP_SELECTOR) &&
            headingLevel(heading) <= rank &&
            following(start, heading),
        ) ?? null;
    }
    if (end && start && !following(start, end)) return null;

    const out: T[] = [];
    for (const group of groups) {
      const element = groupElement(group);
      if (!element || !element.isConnected) continue;
      if (!start) {
        out.push(group);
        continue;
      }
      if (this.blockOnly) {
        if (start === element || start.contains(element)) out.push(group);
        continue;
      }
      const afterStart =
        start === element || start.contains(element) || following(start, element);
      const beforeEnd = !end || following(element, end);
      if (afterStart && beforeEnd) out.push(group);
    }
    return out;
  }
}

