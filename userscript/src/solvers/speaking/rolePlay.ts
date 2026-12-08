/**
 * v2 角色扮演（Role-play）独立作答模块（`rolePlay`）。
 *
 * 职责：
 * - 兼容 `role` 为对象（`{ name }` / `{ roleName }` / `{ label }`）或字符串的台词节点；
 * - 收窄 React Fiber 遍历深度（≤ 20）并校验节点结构，防止串题；
 * - 角色名匹配失败时 fail-closed 返回空数组并记录日志（绝不兜底播放全部角色台词）；
 * - 支持 Step 1（未选角）→ 选角 → 等座位与台词列表渲染 → 队列注入 → 全行出分收敛（不因队列未排空卡满 90s）。
 */

import type { Question } from '../../types/models';
import type { VirtualMicController } from '../../browser/bootstrap';
import {
  cleanText,
  elementText,
  isLayoutAvailable,
  isReallyVisible,
  jsMouseClick,
  safeClick,
} from '../../browser/domUtils';
import { clamp } from '../../core/py';

export interface RolePlayChild {
  role?: unknown;
  name?: unknown;
  roleName?: unknown;
  contents?: unknown;
  content?: unknown;
  config?: { recordTime?: unknown };
  [key: string]: unknown;
}

export interface RolePlayDeps {
  win?: Window | null;
  config?: Record<string, unknown>;
  log?: (message: string) => void;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  fetchAudio?: (url: string) => Promise<ArrayBuffer | null>;
  rolePlayTimeoutMs?: number;
  cardTimeoutMs?: number;
  synthesizer?: { synthesize?: (text: string) => Promise<ArrayBuffer | null> } | null;
}

export interface RolePlayRuntimeHelpers {
  fetchAudioBytes: (url: string) => Promise<ArrayBuffer | null>;
  virtualMicOf: (win?: Window | null) => VirtualMicController | null;
  decodeBuffers: (win: Window | null, buffers: readonly ArrayBuffer[]) => Promise<AudioBuffer[]>;
  disarmVirtualMic: (win?: Window | null) => void;
  leadPad: number;
}

const MAX_FIBER_DEPTH = 20;
const ROLE_SEAT_SELECTORS = [
  '.role-reply .record-seat',
  '.role-play-quiz .record-seat',
  '.record-seat',
] as const;

function textOf(element: Element | null | undefined): string {
  return element ? cleanText(elementText(element)) : '';
}

function queryAll(root: ParentNode, selector: string, win?: Window | null): Element[] {
  try {
    return [...root.querySelectorAll(selector)].filter((el) => isReallyVisible(el, win));
  } catch {
    return [];
  }
}

function first(
  root: ParentNode | null,
  selectors: readonly string[],
  win?: Window | null,
): Element | null {
  if (!root) return null;
  for (const selector of selectors) {
    for (const element of queryAll(root, selector, win)) return element;
  }
  return null;
}

function scoreOf(root: Element | null | undefined): number | null {
  if (!root) return null;
  const own = root.matches('.score_layout, .score, [class*="score"]') ? textOf(root) : '';
  const hit = (
    own || textOf(root.querySelector('.score_layout, .score, [class*="score"]'))
  ).match(/(\d{1,3}(?:\.\d+)?)/);
  if (!hit) return null;
  const value = Number(hit[1]);
  return Number.isFinite(value) ? value : null;
}

function uniqueElements(elements: Iterable<Element>): Element[] {
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const element of elements) {
    if (seen.has(element)) continue;
    seen.add(element);
    out.push(element);
  }
  return out;
}

function unwrapDomRecord(element: Element): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [];
  const raw = element as unknown as Record<string, unknown> & {
    wrappedJSObject?: Record<string, unknown>;
  };
  try {
    if (raw.wrappedJSObject && typeof raw.wrappedJSObject === 'object') {
      candidates.push(raw.wrappedJSObject);
    }
  } catch {
    // ignore
  }
  candidates.push(raw);
  return candidates;
}

function* walkRolePlayFibers(element: Element): Generator<Record<string, unknown>> {
  let fiber: unknown = null;
  for (const record of unwrapDomRecord(element)) {
    try {
      for (const key of Object.keys(record)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
          fiber = record[key];
          break;
        }
      }
    } catch {
      // ignore
    }
    if (fiber) break;
  }
  let depth = 0;
  while (fiber && typeof fiber === 'object' && depth < MAX_FIBER_DEPTH) {
    yield fiber as Record<string, unknown>;
    try {
      fiber = (fiber as { return?: unknown }).return;
    } catch {
      break;
    }
    depth += 1;
  }
}

/** 提取角色扮演台词节点所属角色名称（兼容 `role: { name }` 对象与字符串）。 */
export function roleChildLabel(node: RolePlayChild): string {
  const rawRole = node.role;
  if (rawRole && typeof rawRole === 'object') {
    const record = rawRole as Record<string, unknown>;
    const nested = String(record.name ?? record.roleName ?? record.label ?? '').trim();
    if (nested) return nested;
  } else if (typeof rawRole === 'string' && rawRole.trim()) {
    return rawRole.trim();
  }
  return String(node.roleName ?? node.name ?? '').trim();
}

function parseRoleOptionName(element: Element | null): string {
  if (!element) return '';
  const text = textOf(element);
  if (!text) return '';
  const cleaned = text.replace(/^[A-Za-z][.、:：]\s*/, '').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2 && /^[A-Za-z]$/.test(parts[0])) {
    return parts.slice(1).join(' ').trim();
  }
  return cleaned;
}

function isRolePlayChildNode(value: unknown): value is RolePlayChild {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  const hasContents = Array.isArray(record.contents) || Array.isArray(record.content);
  const hasRole =
    'role' in record ||
    'roleName' in record ||
    typeof record.name === 'string';
  const hasRecordTime =
    Boolean(record.config && typeof record.config === 'object' && 'recordTime' in (record.config as Record<string, unknown>));
  return hasContents || hasRecordTime || (hasRole && (hasContents || hasRecordTime));
}

function rolePlayFiberHosts(root: Element, fallback?: Element | null): Element[] {
  const rawHosts: Array<Element | null | undefined> = [
    root.querySelector('.role-reply .list-item-review'),
    root.querySelector('.role-play-quiz .list-item-review'),
    root.querySelector('.role-reply'),
    root.querySelector('.role-play-quiz'),
    root,
    fallback,
  ];
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const host of rawHosts) {
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

/** 从角色扮演节点的受限 Fiber 链中读取经过结构校验的台词子项列表。 */
export function extractRolePlayChildren(
  root: Element,
  fallback?: Element | null,
): RolePlayChild[] {
  for (const host of rolePlayFiberHosts(root, fallback)) {
    for (const fiber of walkRolePlayFibers(host)) {
      try {
        const props = fiber.memoizedProps as { question?: { children?: unknown } } | undefined;
        const children = props?.question?.children;
        if (
          Array.isArray(children) &&
          children.length > 0 &&
          children.some((item) => isRolePlayChildNode(item))
        ) {
          return children.filter((item): item is RolePlayChild => isRolePlayChildNode(item));
        }
      } catch {
        // ignore
      }
    }
  }
  return [];
}

function normalizeRoleName(value: string): string {
  return cleanText(value).toLowerCase();
}

/**
 * 仅在能唯一确认目标角色归属时返回对应条目，否则 fail-closed 返回空数组：
 * - 有目标角色名：优先精确匹配；无精确匹配时仅当双向子串唯一命中 1 个角色名才放行，
 *   命中 0 个或多个不同角色名一律拒绝排队；
 * - 无目标角色名：仅当全部条目归属同一非空角色时才放行，多角色或无角色标注一律拒绝排队。
 */
function selectUniqueRoleItems<T>(
  items: readonly T[],
  getLabel: (item: T) => string,
  roleName: string,
  log: (message: string) => void,
): T[] {
  if (!items.length) return [];
  const normalizedTarget = normalizeRoleName(roleName);
  const availableLabels = [...new Set(items.map((item) => cleanText(getLabel(item))).filter(Boolean))];

  if (!normalizedTarget) {
    const distinctNormalized = new Set(availableLabels.map(normalizeRoleName));
    if (distinctNormalized.size !== 1) {
      log(
        `   角色扮演未确认目标角色且存在多角色或无角色标注（可选：${availableLabels.join(' / ') || '无'}），拒绝排队`,
      );
      return [];
    }
    return [...items];
  }

  const exactMatching = items.filter(
    (item) => normalizeRoleName(getLabel(item)) === normalizedTarget,
  );
  if (exactMatching.length) return exactMatching;

  const fuzzyMatching = items.filter((item) => {
    const label = normalizeRoleName(getLabel(item));
    return Boolean(label) && (label.includes(normalizedTarget) || normalizedTarget.includes(label));
  });
  const matchedRoles = new Set(
    fuzzyMatching.map((item) => normalizeRoleName(getLabel(item))).filter(Boolean),
  );
  if (matchedRoles.size === 1) return fuzzyMatching;

  if (matchedRoles.size > 1) {
    const matchedDisplay = [
      ...new Set(fuzzyMatching.map((item) => cleanText(getLabel(item))).filter(Boolean)),
    ];
    log(
      `   角色扮演目标角色「${roleName}」同时命中多个不同角色（${matchedDisplay.join(' / ')}），无法唯一确认归属，拒绝排队`,
    );
    return [];
  }

  log(
    `   角色扮演未在台词节点中匹配到目标角色「${roleName}」（可选：${availableLabels.join(' / ') || '无'}），拒绝兜底播放全部角色`,
  );
  return [];
}

/**
 * 提取当前所选角色的原声 URL 列表（仅在能唯一确认角色归属时排队，否则 fail-closed 返回空数组）：
 * - Fiber 有台词节点时：按 `selectUniqueRoleItems` 唯一锁定目标角色；
 * - Fiber 无台词节点时：仅当根容器内所有非回放 `<audio[src]>` 均位于带明确 `.role` 标注的
 *   `.list-item-review` 行内，且能唯一匹配目标角色时才入队，绝不盲扫全部角色原声。
 */
export function rolePlayAudioUrls(
  root: Element,
  roleName: string,
  options: {
    fallbackHost?: Element | null;
    recordTimeMs?: number;
    log?: (message: string) => void;
  } = {},
): string[] {
  const log = options.log ?? (() => undefined);
  const urls: string[] = [];
  const nodes = extractRolePlayChildren(root, options.fallbackHost);
  if (nodes.length) {
    const selected = selectUniqueRoleItems(nodes, roleChildLabel, roleName, log);
    if (!selected.length) return [];

    for (const node of selected) {
      const contents = (node.contents ?? node.content ?? []) as unknown;
      if (!Array.isArray(contents)) continue;
      let picked = '';
      for (const content of contents) {
        if (!content || typeof content !== 'object') continue;
        const record = content as Record<string, unknown>;
        if (record.type !== 1) continue;
        const url = String(record.path ?? record.url ?? record.src ?? '').trim().split('#')[0];
        if (/^https?:\/\//i.test(url)) {
          urls.push(url);
          picked = url;
        }
      }
      if (!picked) {
        for (const content of contents) {
          if (!content || typeof content !== 'object') continue;
          const record = content as Record<string, unknown>;
          const url = String(record.path ?? record.url ?? record.src ?? '').trim().split('#')[0];
          if (/^https?:\/\/.+\.(?:mp3|wav|m4a|ogg|aac)(?:\?.*)?$/i.test(url)) {
            urls.push(url);
            break;
          }
        }
      }
    }
    return urls;
  }

  // 无 Fiber 台词节点时：仅允许所有非回放音频都带明确行级 `.role` 归属且唯一匹配目标角色
  const domEntries: Array<{ role: string; url: string }> = [];
  let hasUnattributedAudio = false;
  for (const audio of root.querySelectorAll('audio[src]')) {
    if (audio.closest('.audio-replay')) continue;
    const src = String(audio.getAttribute('src') ?? '').trim().split('#')[0];
    if (!/^https?:\/\//i.test(src)) continue;
    const reviewRow = audio.closest('.list-item-review');
    const rowRole = textOf(reviewRow?.querySelector('.role'));
    if (!rowRole) {
      hasUnattributedAudio = true;
      continue;
    }
    domEntries.push({ role: rowRole, url: src });
  }
  if (hasUnattributedAudio || !domEntries.length) {
    if (hasUnattributedAudio) {
      log(
        `   角色扮演无 Fiber 台词节点且页面音频缺少明确角色归属（目标：${roleName || '未知'}），拒绝盲扫排队`,
      );
    }
    return [];
  }
  return selectUniqueRoleItems(domEntries, (entry) => entry.role, roleName, log).map(
    (entry) => entry.url,
  );
}

export function rolePlayRecordTimeMs(root: Element, fallbackHost?: Element | null): number {
  const children = extractRolePlayChildren(root, fallbackHost);
  if (!children.length) return 0;
  let total = 0;
  for (const child of children) {
    const value = Number(child.config?.recordTime ?? 0);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return total;
}

function activeRoleNameOf(root: Element, fallbackRoleName: string): string {
  const selectedScore = root.querySelector(
    '.role-reply .score:not(.hide), .role-play-quiz .score:not(.hide)',
  );
  const roleElement = selectedScore?.closest('.list-item-review')?.querySelector('.role');
  const fromReview = textOf(roleElement);
  return fromReview || fallbackRoleName;
}

async function waitUntil(
  deps: RolePlayDeps,
  predicate: () => boolean,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? (async () => undefined);
  const start = now();
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / Math.max(10, pollMs)) + 1);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (deps.signal?.aborted) return false;
    if (predicate()) return true;
    if (now() - start >= timeoutMs) break;
    try {
      await sleepFn(pollMs);
    } catch {
      return false;
    }
  }
  return predicate();
}

function isCssRecordIconVisible(row: Element, win: Window | null): boolean {
  const icon = row.querySelector('[class*="role-play--icon-record"]') as HTMLElement | null;
  if (!icon) return false;
  if (icon.style?.visibility === 'hidden' || icon.style?.display === 'none') return false;
  return isReallyVisible(icon, win);
}

function isCssRoleButtonSelected(btn: Element): boolean {
  const rawClass =
    typeof (btn as HTMLElement).className === 'string'
      ? (btn as HTMLElement).className
      : (btn.getAttribute('class') ?? '');
  return (
    /active|selected|checked|current/i.test(rawClass) ||
    btn.getAttribute('aria-selected') === 'true' ||
    btn.getAttribute('aria-pressed') === 'true'
  );
}

async function solveCssRolePlay(
  cssRoot: Element,
  deps: RolePlayDeps,
  helpers: RolePlayRuntimeHelpers,
): Promise<boolean> {
  const log = deps.log ?? (() => undefined);
  const win = deps.win ?? (typeof window !== 'undefined' ? window : null);
  const mic = helpers.virtualMicOf(win);
  if (!mic) return false;
  if (!deps.synthesizer?.synthesize) {
    log('   TTS 已关闭，跳过 CSS 模块角色扮演');
    return false;
  }

  let allRows = [...cssRoot.querySelectorAll('li[class*="role-play--item"]')];
  if (!allRows.length) return false;
  let activeRole = textOf(cssRoot.querySelector('[class*="role-play--roleShow"]'));
  if (!activeRole) {
    const handleBox = cssRoot.querySelector('[class*="role-play--handle-box"]');
    const inlineRoleBtns = handleBox
      ? queryAll(handleBox, '.js-role, [class*="role-play--role-"]', win)
      : [];
    const preselectedBtn = inlineRoleBtns.find((btn) => isCssRoleButtonSelected(btn));
    if (preselectedBtn) {
      activeRole = textOf(preselectedBtn);
    } else {
      const hasHiddenOtherScore = allRows.some(
        (row) =>
          (row.querySelector('[class*="role-play--score"]') as HTMLElement | null)?.style
            ?.visibility === 'hidden',
      );
      if (!hasHiddenOtherScore && inlineRoleBtns.length > 0) {
        const chosenBtn = inlineRoleBtns[0];
        const chosenName = textOf(chosenBtn);
        if (chosenName) {
          safeClick(chosenBtn, win) || jsMouseClick(chosenBtn, win);
          activeRole = chosenName;
          log(`   自动选择角色扮演角色：${chosenName}`);
          await waitUntil(
            deps,
            () =>
              Boolean(cssRoot.querySelector('[class*="role-play--roleShow"]')) ||
              isCssRoleButtonSelected(chosenBtn) ||
              [...cssRoot.querySelectorAll('li[class*="role-play--item"]')].some(
                (row) =>
                  (row.querySelector('[class*="role-play--score"]') as HTMLElement | null)
                    ?.style?.visibility === 'hidden',
              ),
            Math.min(1500, deps.cardTimeoutMs ?? 1500),
            50,
          );
          allRows = [...cssRoot.querySelectorAll('li[class*="role-play--item"]')];
        }
      }
    }
  }
  const targetRows = allRows.filter((row) => {
    const scoreEl = row.querySelector('[class*="role-play--score"]') as HTMLElement | null;
    const isMyTurn = !scoreEl || scoreEl.style?.visibility !== 'hidden';
    if (!isMyTurn) return false;
    if (!activeRole) return true;
    const rowRole = textOf(row.querySelector('.js-role, [class*="role-play--role-"]'));
    return !rowRole || rowRole.toLowerCase() === activeRole.toLowerCase();
  });
  if (!targetRows.length) {
    log('   CSS 角色扮演未找到匹配当前角色的待朗读台词');
    return false;
  }

  const configuredThreshold = Number(
    (deps.config as { record_score_threshold?: unknown })?.record_score_threshold,
  );
  const threshold =
    Number.isFinite(configuredThreshold) && configuredThreshold > 0
      ? configuredThreshold
      : 70;
  const passMinScore = Math.min(60, threshold);
  const initialScores = targetRows.map((row) =>
    scoreOf(row.querySelector('[class*="role-play--score"]')),
  );
  const existingScores = initialScores.filter((v): v is number => v !== null);
  if (
    existingScores.length === targetRows.length &&
    existingScores.every((v) => v >= threshold)
  ) {
    log(`   角色扮演已有高分（${existingScores.join('/')} ≥ ${threshold}），跳过重录`);
    return true;
  }

  const audioBuffers: ArrayBuffer[] = [];
  for (const row of targetRows) {
    if (deps.signal?.aborted) return false;
    const lineText =
      textOf(row.querySelector('.js-text, [class*="role-play--text"]')) || textOf(row);
    if (!lineText) {
      log('   角色扮演存在空台词行，跳过');
      return false;
    }
    log(`   TTS 合成角色台词：${lineText.slice(0, 60)}${lineText.length > 60 ? '…' : ''}`);
    let bytes: ArrayBuffer | null = null;
    try {
      bytes = await deps.synthesizer.synthesize(lineText);
    } catch {
      bytes = null;
    }
    if (!bytes) {
      log('   角色扮演 TTS 合成失败');
      return false;
    }
    audioBuffers.push(bytes);
  }

  const decoded = await helpers.decodeBuffers(win, audioBuffers);
  if (decoded.length < targetRows.length) {
    log(`   角色扮演音频解码失败（${decoded.length}/${targetRows.length}）`);
    return false;
  }

  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? (async () => undefined);
  const start = now();
  const timeout = deps.rolePlayTimeoutMs ?? clamp(decoded.length * 30000 + 60000, 90000, 600000);
  const hasRecordIcons = targetRows.some((row) =>
    Boolean(row.querySelector('[class*="role-play--icon-record"]')),
  );
  try {
    mic.clearRolePlayQueue?.();
    try {
      mic.buf = null;
      mic.pad = hasRecordIcons ? Math.min(helpers.leadPad, 0.4) : helpers.leadPad;
      mic.maxDur = 0;
    } catch {
      // ignore
    }
    if (!hasRecordIcons && mic.pushRolePlayBuffers) {
      mic.pushRolePlayBuffers(decoded);
    }
    mic.arm(true);

    const btns = [...cssRoot.querySelectorAll('[class*="role-play--btn"]')];
    const micBtn = btns[1] ?? btns[0] ?? null;
    if (!micBtn) {
      log('   未找到角色扮演录音按钮');
      return false;
    }
    const clickTarget = micBtn.querySelector('svg') ?? micBtn;
    if (typeof (clickTarget as HTMLElement).click === 'function') {
      safeClick(clickTarget, win) || jsMouseClick(clickTarget, win);
    } else {
      jsMouseClick(clickTarget, win);
    }
    log(`   开始角色扮演录音（共 ${targetRows.length} 句），等待轮到当前角色发言...`);

    const playedRows = new Set<Element>();
    const lastIdx = targetRows.length - 1;
    let lastRowFinishedAt: number | null = null;
    let lastRowScoreCleared = false;
    let fallbackSawScoreChange = initialScores.some((v) => v === null);
    for (;;) {
      if (deps.signal?.aborted) return false;
      if (hasRecordIcons) {
        const activeRow = targetRows.find((row) => isCssRecordIconVisible(row, win)) ?? null;
        if (activeRow && !playedRows.has(activeRow)) {
          const rowIdx = targetRows.indexOf(activeRow);
          const buf = decoded[rowIdx];
          playedRows.add(activeRow);
          lastRowFinishedAt = null;
          if (buf) {
            mic.pushRolePlayBuffers?.([buf]);
            mic.playNextRolePlay?.();
            log(
              `   角色扮演第 ${rowIdx + 1}/${targetRows.length} 句开始注入（约 ${Number(buf.duration || 0).toFixed(1)}s）...`,
            );
          }
        }
        const scoresNow = targetRows.map((row) =>
          scoreOf(row.querySelector('[class*="role-play--score"]')),
        );
        if (playedRows.has(targetRows[lastIdx]) && scoresNow[lastIdx] === null) {
          lastRowScoreCleared = true;
        }
        if (playedRows.size >= targetRows.length && !activeRow) {
          if (lastRowFinishedAt === null) lastRowFinishedAt = now();
          const allHaveScore = scoresNow.every((v): v is number => v !== null);
          const lastScore = scoresNow[lastIdx];
          const lastSettled =
            lastScore !== null &&
            (initialScores[lastIdx] === null ||
              lastRowScoreCleared ||
              lastScore !== initialScores[lastIdx] ||
              now() - lastRowFinishedAt >= 5000);
          if (allHaveScore && lastSettled) {
            const numericScores = scoresNow as number[];
            if (numericScores.every((v) => v >= passMinScore)) {
              log(`   角色扮演全部完成（得分 ${numericScores.join('/')}）`);
              return true;
            }
            log(
              `   角色扮演得分未达标（${numericScores.join('/')}，要求 ≥ ${passMinScore}）`,
            );
            return false;
          }
        }
      } else {
        const scoresRaw = targetRows.map((row) =>
          scoreOf(row.querySelector('[class*="role-play--score"]')),
        );
        if (scoresRaw.some((v, idx) => v === null || v !== initialScores[idx])) {
          fallbackSawScoreChange = true;
        }
        const scoresNow = scoresRaw.filter((v): v is number => v !== null);
        const micState = mic.getState?.();
        const queuedLeft = Number(micState?.queued ?? 0);
        if (
          fallbackSawScoreChange &&
          scoresNow.length >= targetRows.length &&
          queuedLeft === 0
        ) {
          if (scoresNow.every((v) => v >= passMinScore)) {
            log(`   角色扮演全部完成（得分 ${scoresNow.join('/')}）`);
            return true;
          }
          log(`   角色扮演得分未达标（${scoresNow.join('/')}，要求 ≥ ${passMinScore}）`);
          return false;
        }
      }
      if (now() - start >= timeout) {
        log('   角色扮演等待得分超时');
        return false;
      }
      try {
        await sleepFn(hasRecordIcons ? 150 : 250);
      } catch {
        return false;
      }
    }
  } finally {
    try {
      mic.clearRolePlayQueue?.();
    } catch {
      // ignore
    }
    helpers.disarmVirtualMic(win);
  }
}

/** 角色扮演：选角色 → 读原声（fail-closed） → 队列注入 → 点座位 → 等全部得分收敛。 */
export async function runRolePlay(
  question: Question,
  deps: RolePlayDeps,
  helpers: RolePlayRuntimeHelpers,
): Promise<boolean> {
  const log = deps.log ?? (() => undefined);
  const win = deps.win ?? (typeof window !== 'undefined' ? window : null);
  const legacyRoot = question.element?.querySelector('.role-play-wrapper') ?? null;
  if (!legacyRoot) {
    const cssRoot = question.element?.matches?.('[class*="role-play--role-play-container"]')
      ? question.element
      : (question.element?.querySelector('[class*="role-play--role-play-container"]') ?? null);
    if (cssRoot) return solveCssRolePlay(cssRoot, deps, helpers);
  }
  const root = legacyRoot ?? question.element ?? null;
  if (!root) return false;

  const roleLabel = first(root, ['.role-list label.label', '.role-list label'], win);
  const clickedRoleName = parseRoleOptionName(roleLabel);
  if (roleLabel) {
    safeClick(roleLabel, win) || jsMouseClick(roleLabel, win);
  }

  let seat = first(root, ROLE_SEAT_SELECTORS, win);
  if (!seat) {
    const appeared = await waitUntil(
      deps,
      () => {
        seat = first(root, ROLE_SEAT_SELECTORS, win);
        return Boolean(seat && isReallyVisible(seat, win));
      },
      deps.cardTimeoutMs ?? 6000,
      100,
    );
    if (!appeared || !seat) return false;
  } else if (!(await waitUntil(deps, () => isReallyVisible(seat, win), deps.cardTimeoutMs ?? 6000, 100))) {
    return false;
  }

  await waitUntil(
    deps,
    () =>
      Boolean(
        root.querySelector('.role-reply .list-item-review, .role-play-quiz .list-item-review'),
      ),
    Math.min(2000, deps.cardTimeoutMs ?? 2000),
    100,
  );

  const roleName = activeRoleNameOf(root, clickedRoleName);
  const recordTimeMs =
    rolePlayRecordTimeMs(root, question.element) ||
    Number((deps.config as { recordTime?: unknown })?.recordTime ?? 0) ||
    0;
  const urls = rolePlayAudioUrls(root, roleName, {
    fallbackHost: question.element,
    recordTimeMs,
    log,
  });
  if (!urls.length) {
    log('   角色扮演未找到匹配当前角色的原声台词');
    return false;
  }

  const audioBuffers: ArrayBuffer[] = [];
  for (const url of urls) {
    const bytes = await (deps.fetchAudio ?? helpers.fetchAudioBytes)(url);
    if (!bytes) {
      log('   角色扮演原声下载失败');
      return false;
    }
    audioBuffers.push(bytes);
  }
  const mic = helpers.virtualMicOf(win);
  if (!mic) return false;
  const decoded = await helpers.decodeBuffers(win, audioBuffers);
  if (decoded.length < urls.length) {
    log(`   角色扮演音频解码失败（成功 ${decoded.length}/${urls.length} 句）`);
    return false;
  }

  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? (async () => undefined);
  const start = now();
  const realBrowser = isLayoutAvailable(win);
  // 全行出分后若虚拟麦队列尚有剩余，仅给短暂宽限期而非硬卡满整个 timeout（90s+）
  const queueDrainGraceMs = realBrowser ? 3000 : 0;
  let allScoredAt: number | null = null;
  try {
    mic.clearRolePlayQueue?.();
    try {
      mic.buf = null;
      mic.pad = helpers.leadPad;
      mic.maxDur = 0;
    } catch {
      // 兼容只读测试桩
    }
    if (mic.pushRolePlayBuffers) mic.pushRolePlayBuffers(decoded);
    mic.arm(true);
    const activeSeat = first(root, ROLE_SEAT_SELECTORS, win) ?? seat;
    safeClick(activeSeat, win) || jsMouseClick(activeSeat, win);

    const timeout = deps.rolePlayTimeoutMs ?? clamp(recordTimeMs * 2 + 60000, 90000, 600000);
    for (;;) {
      if (deps.signal?.aborted) return false;
      const micState = mic.getState?.();
      const queuedLeft = Number(micState?.queued ?? 0);
      const scores = uniqueElements([
        ...queryAll(root, '.role-play-quiz .score:not(.hide)', win),
        ...queryAll(root, '.role-reply .score:not(.hide)', win),
      ]);
      const numeric = scores
        .map((score) => scoreOf(score))
        .filter((value): value is number => value !== null);
      const rows = uniqueElements([
        ...root.querySelectorAll('.role-play-quiz .list-item-review'),
        ...root.querySelectorAll('.role-reply .list-item-review'),
      ]);
      const last = rows[rows.length - 1];
      const audio = (
        root.querySelector('.role-reply audio') ??
        root.querySelector('.role-play-quiz audio') ??
        last?.querySelector('audio')
      ) as HTMLAudioElement | null;
      const audioFinished = !audio || audio.paused || audio.ended;
      const scoredEnough =
        decoded.length > 0 &&
        numeric.length >= decoded.length &&
        numeric.every((value) => value >= 0);

      if (scoredEnough) {
        if (allScoredAt === null) allScoredAt = now();
        const queueSettled =
          queuedLeft === 0 || now() - allScoredAt >= queueDrainGraceMs;
        if (audioFinished && queueSettled) {
          return true;
        }
      }
      if (now() - start >= timeout) {
        log('   角色扮演等待得分超时');
        return false;
      }
      try {
        await sleepFn(500);
      } catch {
        return false;
      }
    }
  } finally {
    try {
      mic.clearRolePlayQueue?.();
    } catch {
      // ignore
    }
    helpers.disarmVirtualMic(win);
  }
}
