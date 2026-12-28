/**
 * 阅读区间范围定位、懒加载滚动、视口驻留与 finishNode 自然结算确认逻辑。
 */

import { dismissKnownPopups, installReaderNodeMonitor } from '../browser/bootstrap';
import { isLayoutAvailable, safeClick } from '../browser/domUtils';
import type { PublishTaskScope } from '../browser/navigator';

/** 平台阅读结算实测约 60s 触发 finishNode：正文每批连续可见目标 62s（落在 60~65s 区间）。 */
export const READING_DWELL_TARGET_MS = 62_000;
/** 结算触发后等待 finishNode 完成及平台上报的短暂确认窗口（有 monitor 时满足静默条件即提前退出）。 */
export const READING_CONFIRM_TIMEOUT_MS = 8_000;
export const READING_CONFIRM_QUIET_MS = 1_500;

export interface SectionProgressOptions {
  mediaTimeoutMs?: number;
  mediaPollMs?: number;
  readingDwellMs?: number;
  readingPollMs?: number;
  readingConfirmTimeoutMs?: number;
}

export interface SectionProgressResult {
  playedMedia: number;
  mediaFailed: boolean;
  textBlocks: number;
  readingBlocks: number;
  readingFailed: boolean;
  finishNodeObserved: boolean;
}

export interface ReadingProgressContext {
  win: Window | null;
  signal?: AbortSignal;
  sleepFn: (ms: number) => Promise<void>;
  now: () => number;
  stop: (signal?: AbortSignal) => boolean;
  log: (message: string, level?: 'info' | 'warning' | 'error' | 'success' | 'debug') => void;
  playedMediaElementsSize: () => number;
  taskMediaUnplayed: () => number;
  playTaskMedia: (
    doc: Document,
    scope: PublishTaskScope,
    signal?: AbortSignal,
    options?: SectionProgressOptions,
  ) => Promise<number | null>;
}

export function layoutNearEndReached(end: Element | null, vh: number, step: number): boolean {
  if (!end || step < 2) return false;
  try {
    const r = end.getBoundingClientRect();
    return r.height > 0 && r.top <= vh * 0.85 && r.top > -r.height;
  } catch {
    return false;
  }
}

/** 按锚点字符串定位任务起始节点（id / `data-marker-id` / `data-lexical-node-anchor`）。 */
export function findScopeAnchor(doc: Document, anchor: string): Element | null {
  const target = String(anchor ?? '').trim();
  if (!target) return null;
  try {
    const byId = doc.getElementById(target);
    if (byId) return byId;
    for (const element of doc.querySelectorAll('[data-marker-id]')) {
      if ((element.getAttribute('data-marker-id') ?? '') === target) return element;
    }
    for (const element of doc.querySelectorAll('[data-lexical-node-anchor]')) {
      if ((element.getAttribute('data-lexical-node-anchor') ?? '') === target) return element;
    }
  } catch {
    return null;
  }
  return null;
}

export function scopeEndElement(doc: Document, scope: PublishTaskScope): Element | null {
  if (scope.endAnchor) {
    const found = findScopeAnchor(doc, scope.endAnchor);
    if (found) return found;
  }
  if (!scope.startAnchor || scope.blockOnly) return null;
  const start = findScopeAnchor(doc, scope.startAnchor);
  if (!start || !/^H[1-6]$/i.test(start.tagName)) return null;
  const rank = Number(start.tagName[1]);
  const root = start.closest('.editor-content') ?? doc.body;
  if (!root) return null;
  const end =
    Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6')).find(
      (h) =>
        !h.closest('[data-ipublish-question-group-type]') &&
        Number(h.tagName[1]) <= rank &&
        Boolean(start.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING),
    ) ?? null;
  if (end && !scope.endAnchor) {
    const anchor = (end.getAttribute('data-lexical-node-anchor') || end.id || '').trim();
    if (anchor) scope.endAnchor = anchor;
  }
  return end;
}

export function scopeScrollerElement(
  doc: Document,
  scope: PublishTaskScope,
  fallbackWin: Window | null,
): HTMLElement | null {
  const win = doc.defaultView ?? fallbackWin;
  const start = scope.startAnchor ? findScopeAnchor(doc, scope.startAnchor) : null;
  let cur: HTMLElement | null = (start as HTMLElement | null) ?? (doc.body as HTMLElement | null);
  while (cur) {
    try {
      const oy = (win?.getComputedStyle(cur)?.overflowY || '').toLowerCase();
      if (cur.scrollHeight > cur.clientHeight + 40 && /auto|scroll|overlay/.test(oy)) return cur;
    } catch { /* ignore */ }
    if (cur === doc.body || cur === doc.documentElement) break;
    cur = cur.parentElement;
  }
  try {
    const fallback = doc.querySelector<HTMLElement>('.editor-scroller, [class*="editor-scroller"]');
    if (fallback && fallback.scrollHeight > fallback.clientHeight + 40) return fallback;
  } catch { /* ignore */ }
  return null;
}

/**
 * 在 [start, end) 区间内直接滚动真实滚动容器（不向 Lexical 根插入外部 DOM 节点，避免破坏协调器）。
 */
export function stepScrollScopeForLazy(
  doc: Document,
  scope: PublishTaskScope,
  step: number,
  fallbackWin: Window | null,
): boolean {
  if (scope.blockOnly) return false;
  const win = doc.defaultView ?? fallbackWin;
  if (!win) return false;
  const end = scopeEndElement(doc, scope);
  const vh = Math.max(320, Number(win.innerHeight) || 800);
  const stepPx = Math.round(vh * 0.55);
  const scroller = scopeScrollerElement(doc, scope, fallbackWin);
  if (scroller) {
    const before = scroller.scrollTop;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const next = maxTop > 0 ? Math.min(maxTop, before + stepPx) : before + stepPx;
    try { scroller.scrollTop = next; } catch { /* ignore */ }
    try { scroller.dispatchEvent(new (win as Window & typeof globalThis).Event('scroll', { bubbles: true })); } catch { /* ignore */ }
    const after = scroller.scrollTop;
    if (after > before + 1) return true;
    if (maxTop > 0 && after >= maxTop - 2) return false;
  } else if (isLayoutAvailable(win)) {
    const beforeY = Number(win.scrollY || 0);
    try { win.scrollTo(0, beforeY + stepPx); } catch { try { win.scrollBy(0, stepPx); } catch { /* ignore */ } }
    try { doc.dispatchEvent(new (win as Window & typeof globalThis).Event('scroll', { bubbles: true })); } catch { /* ignore */ }
  }
  if (layoutNearEndReached(end, vh, step)) return true;
  return step < 16;
}

export function bandElementsInScope(
  doc: Document,
  scope: PublishTaskScope,
  selector: string,
): Element[] {
  if (!scope.startAnchor) return [];
  const start = findScopeAnchor(doc, scope.startAnchor);
  if (!start) return [];
  if (scope.blockOnly) return Array.from(start.querySelectorAll(selector));
  const end = scopeEndElement(doc, scope);
  const out: Element[] = [];
  for (const el of Array.from(doc.querySelectorAll(selector))) {
    if (!el.isConnected || el === start) continue;
    if (el.contains(start) || !(start.contains(el) || Boolean(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))) continue;
    if (end && (el.contains(end) || !(el.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING))) continue;
    out.push(el);
  }
  return out;
}

const EXPLICIT_CONTENT_BLOCK_SELECTOR =
  'p[data-lexical-node-type], li[data-lexical-node-type], blockquote[data-lexical-node-type], table[data-lexical-node-type], [data-lexical-node-type="highlight-block"], [data-lexical-node-type="quote"], [data-lexical-node-type="listitem"], [data-lexical-node-type="list"] > li';

const EXCLUDED_LEAF_BLOCK_TAGS = new Set([
  'SPAN', 'A', 'IMG', 'BR', 'HR', 'SVG', 'VIDEO', 'AUDIO', 'SOURCE', 'TRACK',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);

const EXCLUDED_LEAF_BLOCK_NODE_TYPES = new Set([
  'anchor',
  'heading',
  'text',
  'linebreak',
  'collapsible-head',
  'collapsible-container',
  'list',
  'video',
  'audio',
  'image',
  'media',
]);

function isAllowedReadingGroup(el: Element): boolean {
  const group = el.closest('[data-ipublish-question-group-type]');
  return !group || group.getAttribute('data-ipublish-question-group-type') === 'rich_text_read_group';
}

function isExcludedLeafLexicalNode(el: Element): boolean {
  if (EXCLUDED_LEAF_BLOCK_TAGS.has(el.tagName.toUpperCase())) return true;
  const nodeType = (el.getAttribute('data-lexical-node-type') ?? '').trim().toLowerCase();
  return EXCLUDED_LEAF_BLOCK_NODE_TYPES.has(nodeType);
}

export function bandContentBlocks(doc: Document, scope: PublishTaskScope): Element[] {
  const combined = bandElementsInScope(
    doc,
    scope,
    `${EXPLICIT_CONTENT_BLOCK_SELECTOR}, [data-lexical-node-type]`,
  );
  const candidates = combined.filter((el) => {
    if (!isAllowedReadingGroup(el)) return false;
    if (el.matches(EXPLICIT_CONTENT_BLOCK_SELECTOR)) return true;
    if (isExcludedLeafLexicalNode(el)) return false;
    if (el.querySelector(EXPLICIT_CONTENT_BLOCK_SELECTOR)) return false;
    return !Array.from(el.querySelectorAll('[data-lexical-node-type]')).some(
      (desc) => !isExcludedLeafLexicalNode(desc),
    );
  });
  return candidates.filter((el) => !candidates.some((other) => other !== el && other.contains(el)));
}

/** 阅读驻留与播放轮询共用，收到停止信号时立即退出等待。 */
export async function sleepInterruptibly(
  ms: number,
  sleepFn: (ms: number) => Promise<void>,
  signal?: AbortSignal,
  fallbackSignal?: AbortSignal,
): Promise<void> {
  const active = signal ?? fallbackSignal;
  if (!active) {
    await sleepFn(ms);
    return;
  }
  if (active.aborted) throw new Error('已停止');
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      try { active.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('已停止'));
    };
    try { active.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
    sleepFn(ms).then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * 区间懒加载唤醒 + 非题组媒体补播 + 折叠块展开 + 正文曝光/阅读驻留。
 * 仅对确有正文的阅读区间做 ~62s 视口驻留 + 滚出/下一标题自然结算触发 + finishNode 确认窗口；
 * 结算完成前（提前取消 / 驻留未达阈值）置 `readingFailed`，由调用方失败关闭而非交平台伪确认。
 */
export async function completeSectionProgressPass(
  ctx: ReadingProgressContext,
  doc: Document,
  scope: PublishTaskScope,
  signal?: AbortSignal,
  options: SectionProgressOptions = {},
): Promise<SectionProgressResult> {
  const layout = isLayoutAvailable(doc.defaultView ?? ctx.win);
  for (let step = 0; !scope.blockOnly && step < 12; step += 1) {
    if (ctx.stop(signal)) break;
    const more = stepScrollScopeForLazy(doc, scope, step, ctx.win);
    await ctx.sleepFn(layout ? 120 : 0);
    if (layout && !more && step >= 5) break;
  }
  const beforePlayed = ctx.playedMediaElementsSize();
  const playedAgain = await ctx.playTaskMedia(doc, scope, signal, options);
  let playedMedia = Math.max(0, ctx.playedMediaElementsSize() - beforePlayed);
  if (playedAgain !== null) playedMedia = Math.max(playedMedia, playedAgain);
  if (ctx.stop(signal)) {
    return { playedMedia, mediaFailed: true, textBlocks: 0, readingBlocks: 0, readingFailed: true, finishNodeObserved: false };
  }

  const win = doc.defaultView ?? ctx.win;
  // 展开折叠内容，触发其中的阅读进度节点挂载
  for (const content of bandElementsInScope(doc, scope, '[data-lexical-node-type="collapsible-content"]')) {
    try {
      const hidden = (content as HTMLElement).hidden || (content as HTMLElement).style?.display === 'none';
      if (!hidden) continue;
      const head =
        content.previousElementSibling?.querySelector('[data-lexical-node-type="collapsible-head"], summary, button') ??
        content.previousElementSibling ??
        content.parentElement?.querySelector('[data-lexical-node-type="collapsible-head"], summary');
      if (head) safeClick(head, win);
    } catch { /* ignore */ }
  }
  for (const details of bandElementsInScope(doc, scope, 'details')) {
    try {
      if (!(details as HTMLDetailsElement).open) {
        const summary = details.querySelector('summary');
        if (summary) safeClick(summary, win);
      }
    } catch { /* ignore */ }
  }

  const blocks = bandContentBlocks(doc, scope);
  const readingBlocks = blocks.filter((el) => String(el.textContent ?? '').trim().length > 0);
  const baseResult = (readingFailed: boolean, finishNodeObserved = false): SectionProgressResult => ({
    playedMedia,
    mediaFailed: playedAgain === null || ctx.taskMediaUnplayed() > 0,
    textBlocks: blocks.length,
    readingBlocks: readingBlocks.length,
    readingFailed,
    finishNodeObserved,
  });
  const emitMouseMove = (el: Element): void => {
    const MouseCtor = (win as (Window & typeof globalThis) | null)?.MouseEvent;
    if (!win || typeof MouseCtor !== 'function') return;
    try {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseCtor('mousemove', {
        bubbles: true,
        clientX: Math.round(r.left + Math.min(r.width / 2, 200)),
        clientY: Math.round(r.top + Math.min(r.height / 2, 200)),
      }));
    } catch { /* ignore */ }
  };
  const sleep = (ms: number) => sleepInterruptibly(ms, ctx.sleepFn, signal, ctx.signal);

  // 全量正文块曝光（不截断前 24 块，避免长文档漏掉靠下未进入视口的正文块）
  for (const block of blocks) {
    if (ctx.stop(signal)) break;
    if (layout) {
      try { block.scrollIntoView({ block: 'center' }); } catch { /* ignore */ }
      emitMouseMove(block);
    }
    try {
      await sleep(layout ? 180 : 0);
    } catch {
      return baseResult(layout && readingBlocks.length > 0);
    }
  }
  if (layout && readingBlocks.length > 0) {
    const anchor = findScopeAnchor(doc, scope.startAnchor);
    if (anchor) {
      try { anchor.scrollIntoView({ block: 'start' }); } catch { /* ignore */ }
    }
    for (let i = 0; i < 8 && !ctx.stop(signal); i += 1) {
      emitMouseMove(readingBlocks[i % readingBlocks.length]);
      try {
        await sleep(600);
      } catch {
        return baseResult(true);
      }
    }
  }

  // 无真实布局（离线 JSDOM）或无正文块：不进入 60s 阅读驻留，保留原快速进度动作语义
  if (!layout || readingBlocks.length === 0) {
    return baseResult(false);
  }
  if (ctx.stop(signal)) return baseResult(true);

  const monitor = win ? installReaderNodeMonitor(win) : null;
  const baselineCount = monitor?.count ?? 0;
  const dwellTargetMs = Math.max(
    0,
    Math.trunc(Number.isFinite(options.readingDwellMs) ? options.readingDwellMs! : READING_DWELL_TARGET_MS),
  );
  const pollMs = Math.max(50, Math.trunc(Number.isFinite(options.readingPollMs) ? options.readingPollMs! : 1000));

  // 按窗口和内层滚动容器共同裁剪后的可见区域计算驻留。
  const isInViewport = (el: Element): boolean => {
    try {
      if (!win || !el.isConnected || el.ownerDocument !== doc) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      let top = Math.max(r.top, 0), bottom = Math.min(r.bottom, win.innerHeight);
      let left = Math.max(r.left, 0), right = Math.min(r.right, win.innerWidth);
      const overlaps = () => right > left && bottom - top >= Math.min(r.height, 24);
      if (!overlaps()) return false;
      for (let parent: Element | null = el; parent; parent = parent.parentElement) {
        const css = win.getComputedStyle(parent);
        if (parent.hasAttribute('hidden') || css.display === 'none' || css.visibility === 'hidden' ||
          css.visibility === 'collapse' || css.opacity === '0' || css.contentVisibility === 'hidden') return false;
        if (parent === el) continue;
        const clips = /^(auto|scroll|overlay|hidden|clip)$/;
        const clipsX = clips.test(css.overflowX || css.overflow);
        const clipsY = clips.test(css.overflowY || css.overflow);
        if (!clipsX && !clipsY) continue;
        const box = parent.getBoundingClientRect();
        if (clipsX) { left = Math.max(left, box.left); right = Math.min(right, box.right); }
        if (clipsY) { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
        if (!overlaps()) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  ctx.log(
    `本区间含 ${readingBlocks.length} 个正文块，按视口分批每批真实驻留约 ${Math.round(dwellTargetMs / 1000)} 秒…`,
  );

  const completedBlocks = new Set<Element>();
  const maxBatches = Math.max(8, readingBlocks.length * 2 + 4);
  let batchCount = 0;

  while (completedBlocks.size < readingBlocks.length) {
    if (ctx.stop(signal)) {
      return baseResult(true, Boolean(monitor && monitor.count > baselineCount));
    }
    batchCount += 1;
    if (batchCount > maxBatches) {
      // rect 模型异常导致批次无法收敛：失败关闭而非死循环
      return baseResult(true, Boolean(monitor && monitor.count > baselineCount));
    }

    const remaining = readingBlocks.filter((b) => !completedBlocks.has(b));
    const anchorBlock = remaining[0];
    // 每批只在此定位一次视口，驻留期间绝不再滚动切换
    try { anchorBlock.scrollIntoView({ block: 'center' }); } catch { /* ignore */ }

    const batch = remaining.filter((b) => isInViewport(b));
    if (!batch.includes(anchorBlock)) {
      return baseResult(true, Boolean(monitor && monitor.count > baselineCount));
    }

    ctx.log(
      `开始第 ${batchCount} 批正文驻留（本批 ${batch.length} 块，共 ${readingBlocks.length} 块），保持视口静止…`,
    );

    const continuousMs = new Map<Element, number>(batch.map((b) => [b, 0]));
    const batchDone = (): boolean =>
      batch.every((b) => (continuousMs.get(b) ?? 0) >= dwellTargetMs);
    const maxSteps = Math.ceil(Math.max(1, dwellTargetMs) / pollMs) * 4 + 50;
    let steps = 0;
    let simulatedBatchMs = 0;
    const batchStart = ctx.now();
    let lastMouseMoveAt = -Infinity;
    let mouseMoveIndex = 0;
    let interrupted = false;

    while (!batchDone()) {
      if (ctx.stop(signal)) { interrupted = true; break; }
      steps += 1;
      if (steps > maxSteps) { interrupted = true; break; }

      const elapsedMs = Math.max(ctx.now() - batchStart, simulatedBatchMs);
      // 保活只发 mousemove（不调用任何滚动 API），按显式时间戳节流至少间隔 2000ms
      const visibleInBatch = batch.filter((b) => isInViewport(b));
      if (visibleInBatch.length > 0 && elapsedMs - lastMouseMoveAt >= 2000) {
        emitMouseMove(visibleInBatch[mouseMoveIndex % visibleInBatch.length]);
        mouseMoveIndex += 1;
        lastMouseMoveAt = elapsedMs;
      }

      const currentMin = Math.min(...batch.map((b) => continuousMs.get(b) ?? 0));
      const needMs = Math.max(1, dwellTargetMs - currentMin);
      const stepMs = Math.max(20, Math.min(pollMs, needMs));
      try {
        await sleep(stepMs);
      } catch {
        interrupted = true;
        break;
      }
      simulatedBatchMs += stepMs;
      for (const b of batch) {
        const prev = continuousMs.get(b) ?? 0;
        continuousMs.set(b, visibleInBatch.includes(b) && isInViewport(b) ? prev + stepMs : 0);
      }
      if (Math.floor(elapsedMs / 5000) !== Math.floor((elapsedMs + stepMs) / 5000)) {
        try { dismissKnownPopups(doc); } catch { /* ignore */ }
      }
    }

    if (interrupted || !batchDone() || ctx.stop(signal)) {
      return baseResult(true, Boolean(monitor && monitor.count > baselineCount));
    }
    for (const b of batch) completedBlocks.add(b);
  }

  // 驻留达标后执行自然结算触发：滚出当前阅读区 / 滚到下一标题，绝不伪造 finishNode 请求
  const endEl = scope.blockOnly ? null : scopeEndElement(doc, scope);
  const lastBlock = readingBlocks[readingBlocks.length - 1];
  const scroller = scopeScrollerElement(doc, scope, ctx.win);
  const vh = Math.max(320, Number(win?.innerHeight) || 800);
  const scrollDelta = Math.round(vh * 0.85);
  try {
    if (endEl) {
      endEl.scrollIntoView({ block: 'start' });
    } else if (lastBlock) {
      lastBlock.scrollIntoView({ block: 'end' });
    }
    if (!scope.blockOnly && (!endEl || (lastBlock && isInViewport(lastBlock)))) {
      if (scroller) {
        const beforeTop = Number(scroller.scrollTop || 0);
        const maxTop = Math.max(0, Number(scroller.scrollHeight || 0) - Number(scroller.clientHeight || 0));
        const nextTop = maxTop > 0 ? Math.min(maxTop, beforeTop + scrollDelta) : beforeTop + scrollDelta;
        scroller.scrollTop = nextTop;
        const afterDownTop = Number(scroller.scrollTop || 0);
        if (afterDownTop <= beforeTop + 1 && lastBlock && isInViewport(lastBlock)) {
          scroller.scrollTop = Math.max(0, afterDownTop - scrollDelta);
        }
      } else if (win) {
        const beforeY = Number(win.scrollY || 0);
        win.scrollBy?.(0, scrollDelta);
        const afterDownY = Number(win.scrollY || 0);
        if (afterDownY <= beforeY + 1 && lastBlock && isInViewport(lastBlock)) {
          win.scrollBy?.(0, -scrollDelta);
        }
      }
    }
    if (win) {
      const EventCtor = (win as Window & typeof globalThis).Event;
      if (scroller) {
        scroller.dispatchEvent(new EventCtor('scroll', { bubbles: true }));
      }
      doc.dispatchEvent(new EventCtor('scroll', { bubbles: true }));
    }
  } catch { /* ignore */ }

  const confirmTimeoutMs = Math.max(
    0,
    Math.trunc(Number.isFinite(options.readingConfirmTimeoutMs) ? options.readingConfirmTimeoutMs! : READING_CONFIRM_TIMEOUT_MS),
  );
  const quietMs = Math.min(
    READING_CONFIRM_QUIET_MS,
    Math.max(200, Math.floor(confirmTimeoutMs / 2)),
  );
  const confirmStart = ctx.now();
  let simulatedConfirmMs = 0;
  let lastActivityAt = 0;
  let prevCompleted = monitor?.completed ?? 0;
  let prevInFlight = monitor?.inFlight ?? 0;
  const elapsedConfirm = (): number => Math.max(ctx.now() - confirmStart, simulatedConfirmMs);

  for (;;) {
    if (ctx.stop(signal)) {
      return baseResult(true, Boolean(monitor && monitor.count > baselineCount));
    }
    const elapsed = elapsedConfirm();
    const observed = Boolean(monitor && monitor.count > baselineCount);
    if (monitor) {
      if (monitor.completed !== prevCompleted || monitor.inFlight !== prevInFlight) {
        prevCompleted = monitor.completed;
        prevInFlight = monitor.inFlight;
        lastActivityAt = elapsed;
      }
      // 条件等待：已捕获页面自身 finishNode、在途请求归零且静默一段时间 → 提前结束确认窗口
      if (observed && monitor.inFlight === 0 && elapsed - lastActivityAt >= quietMs) break;
      if (elapsed >= confirmTimeoutMs) break;
    } else if (elapsed >= Math.min(confirmTimeoutMs, 3000)) {
      break;
    }
    const remaining = monitor
      ? Math.max(50, confirmTimeoutMs - elapsed)
      : Math.max(50, Math.min(confirmTimeoutMs, 3000) - elapsed);
    const stepMs = Math.min(500, remaining);
    try {
      await sleep(stepMs);
    } catch {
      return baseResult(true, Boolean(monitor && monitor.count > baselineCount));
    }
    simulatedConfirmMs += stepMs;
  }

  return baseResult(false, Boolean(monitor && monitor.count > baselineCount));
}
