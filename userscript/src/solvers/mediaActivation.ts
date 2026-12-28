/**
 * 视口懒加载视频组件激活与任务/题组音视频查找、就绪、播放辅助模块。
 */

import { isLayoutAvailable, safeClick } from '../browser/domUtils';
import type { PublishTaskScope } from '../browser/navigator';

export const MEDIA_WRAPPER_SELECTOR =
  '[data-lexical-node-type="insert-video"], [data-lexical-node-type="insert-audio"]';

/** 起播/首次 play() pending 的无布局停滞宽限（实机 Shaka 大源可 pending 超 30s，120s 内不误杀）。 */
export const MEDIA_INITIAL_STALL_GRACE_MS = 120_000;

export interface LazyVideoActivationResult {
  found: boolean;
  /** 本次是否对外层 IAdaptiveVideo 布尔 viewport state 执行了 dispatch(true)（兼容字段）。 */
  activated: boolean;
  alreadyActive: boolean;
  component?: string;
  playerFound?: boolean;
  /** 本次是否对 IVideoPlayer 目标视口 state（Ve）执行了 dispatch(true)。 */
  playerActivated?: boolean;
  playerAlreadyActive?: boolean;
  activatedLayers: string[];
}

export interface MediaPlaybackOptions {
  mediaTimeoutMs?: number;
  mediaPollMs?: number;
}

export interface MediaActivationContext {
  win: Window | null;
  playedMediaElements: Set<Element>;
  taskMediaAttempts: Map<Element, number>;
  lastLazyActivationDiag: string;
  taskMediaUnplayed: number;
  log: (message: string, level?: 'info' | 'warning' | 'error' | 'success' | 'debug') => void;
  stop: (signal?: AbortSignal) => boolean;
  sleepInterruptibly: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  playbackRate: number;
}

type AnyFiberRecord = Record<string, unknown>;

export function attrOf(element: Element | null | undefined, name: string): string {
  return String(element?.getAttribute(name) ?? '').trim();
}

/** 词典 / Word bank 行内生词朗读音频（`data-media-inline="true"`）不是任务或题组听力材料。 */
export function isInlineWordAudio(element: Element | null | undefined): boolean {
  if (!element) return false;
  const wrapper =
    element.closest('[data-lexical-node-type="insert-audio"]') ?? element;
  return attrOf(wrapper, 'data-media-inline').toLowerCase() === 'true';
}

export function fiberDisplayName(fiber: AnyFiberRecord): string {
  const type = fiber.type as
    | { displayName?: unknown; render?: { displayName?: unknown } | null }
    | null
    | undefined;
  if (type && typeof type.displayName === 'string') return type.displayName;
  if (type && type.render && typeof type.render.displayName === 'string') {
    return type.render.displayName;
  }
  return '';
}

export function isAdaptiveVideoFiber(fiber: AnyFiberRecord): boolean {
  const name = fiberDisplayName(fiber);
  if (name === 'IAdaptiveVideo') return true;
  const type = fiber.type as { render?: unknown } | null | undefined;
  const props =
    fiber.memoizedProps && typeof fiber.memoizedProps === 'object'
      ? (fiber.memoizedProps as Record<string, unknown>)
      : null;
  const isFnOrForwardRef = Boolean(
    typeof fiber.type === 'function' || (type && typeof type.render === 'function'),
  );
  return Boolean(
    props &&
    isFnOrForwardRef &&
    'loadStrategy' in props &&
    ('src' in props || 'poster' in props),
  );
}

export function reactDomFiberOf(el: Element): AnyFiberRecord | null {
  for (const key of Object.keys(el)) {
    if (key.startsWith('__reactFiber$') || key.startsWith('__reactContainer$')) {
      const candidate = (el as unknown as Record<string, unknown>)[key];
      if (candidate && typeof candidate === 'object') return candidate as AnyFiberRecord;
    }
  }
  return null;
}

export function booleanDispatchOf(hook: AnyFiberRecord): ((value: boolean) => void) | null {
  if (typeof hook.memoizedState !== 'boolean') return null;
  const queue = hook.queue as { dispatch?: unknown } | null | undefined;
  if (!queue || typeof queue.dispatch !== 'function') return null;
  return queue.dispatch as (value: boolean) => void;
}

/**
 * 两层 viewport 懒加载激活（幂等，每次调用重新扫描 wrapper 现场 fiber 树）：
 * 1. 外层 `IAdaptiveVideo`：激活其首个 boolean viewport state（state b），触发 React.lazy 内层组件加载；
 * 2. 内层 `IAdaptiveVideo`（string/array state，无 boolean 时自然跳过）与 `IVideoPlayer`（Player forwardRef）：
 *    仅严格匹配 `displayName==='IVideoPlayer'` 的组件，激活 Shaka 挂载门控布尔 state `Ve`（不激活无源 `<video>`）。
 * `IVideoPlayer` 目标 hook 选择：boolean+dispatch hook 中，优先选紧跟的 hook 为 effect（`memoizedState.deps`
 * 为单元素数组且 `deps[0] === 当前布尔值`，源码 `useEffect(..., [Ve])`）；否则回退第三个（index 2）boolean hook。
 */
export function activateViewportVideoComponent(wrapper: Element): LazyVideoActivationResult {
  const nope: LazyVideoActivationResult = {
    found: false,
    activated: false,
    alreadyActive: false,
    activatedLayers: [],
  };
  try {
    if (!wrapper || typeof wrapper.querySelector !== 'function') return nope;
    const container =
      wrapper.querySelector('[class*="i-adaptive-video_container"]') ??
      wrapper.querySelector('[class*="videoNodeView"]') ??
      wrapper;
    const startEls = container === wrapper ? [wrapper] : [container, wrapper];

    const adaptiveSet = new Set<AnyFiberRecord>();
    const playerSet = new Set<AnyFiberRecord>();
    let outerRoot: AnyFiberRecord | null = null;

    // 1) 沿 return 向上找外层 IAdaptiveVideo 起点 fiber
    for (const startEl of startEls) {
      const domFiber = reactDomFiberOf(startEl);
      if (!domFiber) continue;
      let cur: AnyFiberRecord | null = domFiber;
      for (let depth = 0; cur && depth < 12; depth += 1) {
        if (!outerRoot && isAdaptiveVideoFiber(cur)) outerRoot = cur;
        cur =
          cur.return && typeof cur.return === 'object'
            ? (cur.return as AnyFiberRecord)
            : null;
      }
    }

    // 2) fiber 子树 DFS（child/sibling，不跨根节点自身 sibling 外溢），收集 IAdaptiveVideo / IVideoPlayer
    const collectFrom = (root: AnyFiberRecord): void => {
      const visited = new Set<AnyFiberRecord>();
      const stack: AnyFiberRecord[] = [];
      if (root.child && typeof root.child === 'object') stack.push(root.child as AnyFiberRecord);
      else stack.push(root);
      let budget = 20000;
      while (stack.length && budget > 0) {
        budget -= 1;
        const f = stack.pop()!;
        if (!f || typeof f !== 'object' || visited.has(f)) continue;
        visited.add(f);
        const name = fiberDisplayName(f);
        if (name === 'IVideoPlayer') playerSet.add(f);
        else if (isAdaptiveVideoFiber(f)) adaptiveSet.add(f);
        if (f.sibling && typeof f.sibling === 'object') stack.push(f.sibling as AnyFiberRecord);
        if (f.child && typeof f.child === 'object') stack.push(f.child as AnyFiberRecord);
      }
    };
    if (outerRoot) {
      adaptiveSet.add(outerRoot);
      collectFrom(outerRoot);
    } else {
      for (const startEl of startEls) {
        const df = reactDomFiberOf(startEl);
        if (df) collectFrom(df);
      }
    }

    // 3) wrapper 内新出现的 DOM 节点 fiber 沿 return 向上补充（覆盖异步挂载的内层节点）
    const walkedReturns = new Set<AnyFiberRecord>();
    const innerEls = Array.from(wrapper.querySelectorAll('*')).slice(0, 3000);
    for (const el of innerEls) {
      const df = reactDomFiberOf(el);
      if (!df) continue;
      let cur: AnyFiberRecord | null = df;
      for (let depth = 0; cur && depth < 14; depth += 1) {
        if (walkedReturns.has(cur)) break;
        walkedReturns.add(cur);
        const name = fiberDisplayName(cur);
        if (name === 'IVideoPlayer') playerSet.add(cur);
        else if (name === 'IAdaptiveVideo') adaptiveSet.add(cur);
        cur = cur.return && typeof cur.return === 'object' ? (cur.return as AnyFiberRecord) : null;
      }
    }

    // 外层 IAdaptiveVideo：布尔 viewport state false→true（内层 string state 无布尔 hook 自动跳过）
    const activatedLayers: string[] = [];
    const outerOrdered = outerRoot ? [outerRoot, ...Array.from(adaptiveSet).filter((f) => f !== outerRoot)] : Array.from(adaptiveSet);
    let outerDispatched = false;
    let outerAlreadyActive = false;
    let outerActionableHook = false;
    for (const f of outerOrdered) {
      let hook =
        f.memoizedState && typeof f.memoizedState === 'object'
          ? (f.memoizedState as AnyFiberRecord)
          : null;
      for (let hIdx = 0; hook && hIdx < 30; hIdx += 1) {
        const dispatchFn = booleanDispatchOf(hook);
        if (dispatchFn) {
          outerActionableHook = true;
          if (hook.memoizedState === true) {
            outerAlreadyActive = true;
          } else {
            dispatchFn.call(hook.queue, true);
            outerDispatched = true;
          }
          break; // 每个 IAdaptiveVideo 组件只处理其首个 boolean state hook
        }
        hook = hook.next && typeof hook.next === 'object' ? (hook.next as AnyFiberRecord) : null;
      }
      if (outerDispatched) break;
    }
    if (outerDispatched) activatedLayers.push('IAdaptiveVideo');

    // IVideoPlayer：严格 displayName 匹配；优先 deps=[当前布尔值] 的紧跟 effect 判定，回退第 3 个 boolean
    let playerDispatched = false;
    let playerAlreadyActive = false;
    let playerTargetHookFound = false;
    const playerOrdered = Array.from(playerSet);
    for (const f of playerOrdered) {
      let hook =
        f.memoizedState && typeof f.memoizedState === 'object'
          ? (f.memoizedState as AnyFiberRecord)
          : null;
      const boolHooks: AnyFiberRecord[] = [];
      const nextInChain = new Map<AnyFiberRecord, AnyFiberRecord | null>();
      let hCount = 0;
      while (hook && hCount < 80) {
        hCount += 1;
        const nextHook = hook.next && typeof hook.next === 'object' ? (hook.next as AnyFiberRecord) : null;
        if (booleanDispatchOf(hook)) boolHooks.push(hook);
        nextInChain.set(hook, nextHook);
        hook = nextHook;
      }
      let target: AnyFiberRecord | null = null;
      for (const bh of boolHooks) {
        const nextHook = nextInChain.get(bh);
        const nextState = nextHook?.memoizedState;
        if (nextState && typeof nextState === 'object') {
          const deps = (nextState as { deps?: unknown }).deps;
          if (Array.isArray(deps) && deps.length === 1 && deps[0] === bh.memoizedState) {
            target = bh;
            break;
          }
        }
      }
      if (!target && boolHooks.length >= 3) target = boolHooks[2];
      if (!target) continue;

      const dispatchFn = booleanDispatchOf(target);
      if (!dispatchFn) continue;
      playerTargetHookFound = true;
      if (target.memoizedState === true) {
        playerAlreadyActive = true;
      } else {
        dispatchFn.call(target.queue, true);
        playerDispatched = true;
      }
      if (playerDispatched) break;
    }
    if (playerDispatched) activatedLayers.push('IVideoPlayer');

    return {
      found: outerActionableHook || playerTargetHookFound,
      activated: outerDispatched,
      alreadyActive: outerAlreadyActive,
      component: outerRoot || adaptiveSet.size ? 'IAdaptiveVideo' : playerDispatched || playerAlreadyActive ? 'IVideoPlayer' : undefined,
      playerFound: playerSet.size > 0,
      playerActivated: playerDispatched,
      playerAlreadyActive,
      activatedLayers,
    };
  } catch {
    return nope;
  }
}

export function mediaCompletedMark(wrapper: Element): boolean {
  try {
    if (wrapper.querySelector('.video-completed, .watched, .finished, .completed')) return true;
  } catch { /* ignore */ }
  const media = wrapper.querySelector('video, audio') as HTMLMediaElement | null;
  if (media && (media as unknown as { ended?: unknown }).ended === true) return true;
  return false;
}

/** 媒体地址（视频优先 `[data-video-url]`，音频优先 `audio[src]`）。 */
export function mediaSrcOf(wrapper: Element, isVideo: boolean): string {
  const explicitAttr = isVideo ? 'data-video-url' : 'data-audio-url';
  const explicit = attrOf(wrapper, explicitAttr) ||
    attrOf(wrapper.querySelector(`[${explicitAttr}]`), explicitAttr);
  const tag = isVideo ? 'video' : 'audio';
  const media = wrapper.matches?.(tag) ? wrapper : wrapper.querySelector(tag);
  const direct = attrOf(media, 'src');
  const source = attrOf(media?.querySelector('source'), 'src');
  const candidates = isVideo
    ? [explicit, direct, source]
    : [direct, source, explicit];
  return candidates.find((value) => Boolean(value)) ?? '';
}

export function findMountedMedia(wrapper: Element, isVideo: boolean): HTMLMediaElement | null {
  const tag = isVideo ? 'video' : 'audio';
  const inside = (wrapper.matches?.(tag) ? wrapper : wrapper.querySelector(tag)) as HTMLMediaElement | null;
  if (inside) return inside;
  try {
    const shadow = (wrapper as HTMLElement).shadowRoot?.querySelector(tag) as HTMLMediaElement | null;
    if (shadow) return shadow;
  } catch { /* ignore */ }
  const doc = wrapper.ownerDocument;
  const expectedSrc = mediaSrcOf(wrapper, isVideo).split('#')[0];
  const wrapperRect = wrapper.getBoundingClientRect?.();
  for (const candidate of Array.from(doc.querySelectorAll(tag)) as HTMLMediaElement[]) {
    // 属于其它媒体包装器的 <video>/<audio> 绝不抢用
    const ownerWrapper = candidate.closest(MEDIA_WRAPPER_SELECTOR);
    if (ownerWrapper && ownerWrapper !== wrapper) continue;
    if (expectedSrc) {
      const src = String(candidate.src || candidate.currentSrc || candidate.getAttribute('src') || '').split('#')[0];
      if (src && (src === expectedSrc || src.endsWith(expectedSrc) || expectedSrc.endsWith(src))) return candidate;
    }
    if (wrapperRect && wrapperRect.width > 0 && wrapperRect.height > 0) {
      const r = candidate.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) {
        const overlapW = Math.max(0, Math.min(r.right, wrapperRect.right) - Math.max(r.left, wrapperRect.left));
        const overlapH = Math.max(0, Math.min(r.bottom, wrapperRect.bottom) - Math.max(r.top, wrapperRect.top));
        if (overlapW * overlapH >= r.width * r.height * 0.3) return candidate;
      }
    }
  }
  return null;
}

/** 构造媒体未挂载诊断串：使用 `getAttribute('class')` 兼容 SVG 元素，避免 `[object SVGAnimatedString]`。 */
export function formatMediaHitDiag(wrapper: Element, lastLazyActivationDiag: string): string {
  try {
    const d = wrapper.ownerDocument;
    const r = wrapper.getBoundingClientRect();
    const hit = d.elementFromPoint?.(r.left + r.width / 2, r.top + r.height / 2);
    const hitClass = String(hit?.getAttribute?.('class') ?? '').slice(0, 28);
    return (
      `connected=${wrapper.isConnected}, vis=${d.visibilityState}, focus=${Boolean(d.hasFocus?.())}, ` +
      `rect=${Math.round(r.width)}x${Math.round(r.height)}, hit=${hit?.tagName || 'none'}.${hitClass}` +
      `${lastLazyActivationDiag ? `, ${lastLazyActivationDiag}` : ''}`
    );
  } catch {
    return '';
  }
}

/** 题组内（含当前任务范围内）的 `insert-audio` / `insert-video` 包装元素（排除行内生词发音）。 */
export function groupMediaWrappers(
  groupEl: Element,
  scope?: PublishTaskScope | null,
  options: { includeBareAudio?: boolean } = {},
): Element[] {
  const wrappers = [
    ...groupEl.querySelectorAll(MEDIA_WRAPPER_SELECTOR),
  ].filter((wrapper) => !isInlineWordAudio(wrapper));
  const seen = new Set(wrappers);
  const externalCandidates: Element[] = [];
  for (const wrapper of groupEl.ownerDocument.querySelectorAll(MEDIA_WRAPPER_SELECTOR)) {
    if (seen.has(wrapper)) continue;
    if (isInlineWordAudio(wrapper)) continue;
    if (wrapper.closest('[data-ipublish-question-group-type]')) continue;
    externalCandidates.push(wrapper);
  }
  const scopedExternal = scope
    ? scope.select(groupEl.ownerDocument, externalCandidates) ?? []
    : externalCandidates;
  wrappers.push(...scopedExternal);
  if (options.includeBareAudio) {
    // 试卷听力等裸 <audio src>（外层非 insert-audio 节点）：直接以 <audio> 本身为 wrapper（自身匹配兜底），按元素与 URL 去重
    const knownUrls = new Set<string>();
    for (const wrapper of wrappers) {
      const isVideo = attrOf(wrapper, 'data-lexical-node-type') === 'insert-video';
      const src = mediaSrcOf(wrapper, isVideo).split('#')[0];
      if (src) knownUrls.add(src);
    }
    for (const audio of Array.from(groupEl.querySelectorAll('audio[src]'))) {
      if (isInlineWordAudio(audio)) continue;
      if (wrappers.some((wrapper) => wrapper === audio || wrapper.contains(audio))) continue;
      const url = mediaSrcOf(audio, false).split('#')[0];
      if (url && knownUrls.has(url)) continue;
      if (url) knownUrls.add(url);
      wrappers.push(audio);
    }
  }
  return wrappers;
}

export async function ensureMediaElement(
  ctx: MediaActivationContext,
  wrapper: Element,
  isVideo: boolean,
  signal?: AbortSignal,
  timeoutMs = 8000,
): Promise<HTMLMediaElement | null> {
  const isVideoPlayable = (el: Element | null): boolean => {
    if (!el) return false;
    if (!isVideo) return true;
    // Shaka attach 后 currentSrc=blob 可能先于 metadata/readyState 出现：视频严格以 readyState>=1 为就绪判据
    const rs = Number(((el as HTMLMediaElement) as unknown as { readyState?: unknown }).readyState);
    return Number.isFinite(rs) && rs >= 1;
  };

  const doc = wrapper.ownerDocument;
  const videoUrl = isVideo ? attrOf(wrapper, 'data-video-url') : '';
  const resolveLiveWrapper = (): Element => {
    if (wrapper.isConnected) return wrapper;
    if (videoUrl) {
      const matched = [...doc.querySelectorAll('[data-lexical-node-type="insert-video"]')].find(
        (candidate) => attrOf(candidate, 'data-video-url') === videoUrl,
      );
      if (matched) return matched;
    }
    return wrapper;
  };

  let lastFoundMedia: HTMLMediaElement | null = null;
  const existing = findMountedMedia(resolveLiveWrapper(), isVideo);
  if (existing && isVideoPlayable(existing)) return existing;
  if (existing) lastFoundMedia = existing;
  ctx.lastLazyActivationDiag = '';
  const win = doc.defaultView ?? ctx.win;
  const specificPlaySelector =
    '.vjs-big-play-button, [class*="playBtn"], [class*="play-btn"], [class*="playIcon"], ' +
    '[class*="play-icon"], [class*="playButton"], [class*="play_button"], button[aria-label*="播放"], ' +
    'button[aria-label="play" i], button[aria-label^="play " i], [role="button"].play';
  const containerSelector = '[class*="i-adaptive-video_container"], [class*="videoNodeView"]';

  const candidates = (): Element[] => {
    const live = resolveLiveWrapper();
    const list: Element[] = [];
    for (const el of Array.from(live.querySelectorAll(specificPlaySelector))) list.push(el);
    for (const el of Array.from(live.querySelectorAll(containerSelector))) list.push(el);
    for (const el of live.querySelectorAll('[class*="poster"], [class*="VideoNode_cover"]')) list.push(el);
    return list.filter((el, idx, arr) => arr.indexOf(el) === idx);
  };

  try { resolveLiveWrapper().scrollIntoView?.({ block: 'center' }); } catch { /* ignore */ }
  const budget = Math.max(800, timeoutMs);
  const maxAttempts = Math.max(4, Math.ceil(budget / 200));
  let outerActivateLogged = false;
  let playerActivateLogged = false;
  let everOuterFound = false;
  let everOuterDispatched = false;
  let everPlayerDispatched = false;
  const runLazyActivation = (): void => {
    try {
      const act = activateViewportVideoComponent(resolveLiveWrapper());
      everOuterFound = everOuterFound || act.found;
      everOuterDispatched = everOuterDispatched || act.activated;
      everPlayerDispatched = everPlayerDispatched || Boolean(act.playerActivated);
      ctx.lastLazyActivationDiag =
        `激活=${everOuterFound ? 'found' : 'false'}/${everOuterDispatched}` +
        (everPlayerDispatched ? ', 播放器激活=true' : '');
      if (act.activated && !outerActivateLogged) {
        outerActivateLogged = true;
        ctx.log('   视频懒挂载未触发，已调用页面 IAdaptiveVideo 状态激活');
      }
      if (act.playerActivated && !playerActivateLogged) {
        playerActivateLogged = true;
        ctx.log('   视频播放器仍处于视口懒加载，已激活 IVideoPlayer 视口状态');
      }
    } catch {
      ctx.lastLazyActivationDiag = '激活=false/error';
    }
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (ctx.stop(signal)) return lastFoundMedia;
    const mountedNow = findMountedMedia(resolveLiveWrapper(), isVideo);
    if (mountedNow) {
      lastFoundMedia = mountedNow;
      // 已就绪 video（严格 readyState>=1）及所有 audio 立即返回；未就绪 video（含 blob 先于 metadata）不提前 return
      if (!isVideo || isVideoPlayable(mountedNow)) return mountedNow;
    }
    // 两层 viewport 门槛：空源 <video> 常与 IVideoPlayer 同步出现，必须在空源期间也调用幂等 helper 激活 Ve；
    // 尚无 <video> 时先给 IO 正常路径少量窗口（attempt>=2）后再兜底外层。
    if (isVideo && (mountedNow || attempt >= 2)) {
      runLazyActivation();
    }
    if (!mountedNow && !findMountedMedia(resolveLiveWrapper(), isVideo)) {
      const list = candidates();
      if (list.length) {
        // 只点击尚未挂载播放器时的候选触发器；一旦 <video>/<audio> 出现立即停止，避免二次点击变成暂停。
        const idx = attempt % Math.min(list.length, 3);
        const chosen = list[idx];
        safeClick(chosen, win);
      }
    }
    try { await ctx.sleepInterruptibly(200, signal); } catch { return lastFoundMedia; }
    const mounted = findMountedMedia(resolveLiveWrapper(), isVideo);
    if (mounted) {
      lastFoundMedia = mounted;
      if (!isVideo || isVideoPlayable(mounted)) return mounted;
    }
  }
  return findMountedMedia(resolveLiveWrapper(), isVideo) ?? lastFoundMedia;
}

/** 单个任务媒体元素：play → 轮询自然 ended → pause（支持停滞重试与动态 duration 超时）。 */
export async function playMediaElement(
  ctx: MediaActivationContext,
  element: HTMLMediaElement,
  signal?: AbortSignal,
  options: MediaPlaybackOptions = {},
  wrapper?: Element | null,
): Promise<boolean> {
  const pollMs = Math.max(20, Math.trunc(options.mediaPollMs ?? 500));
  if (ctx.stop(signal)) return false;
  const rate = Math.max(0.25, Number(ctx.playbackRate) || 2);
  const effectiveMinRate = Math.min(1, rate);
  let rateBlocked = false;
  let rateReapplyCount = 0;
  let rateResetLogged = false;
  let rateForceStopped = false;
  const win = (wrapper ?? element).ownerDocument?.defaultView ?? ctx.win;
  try {
    element.scrollIntoView?.({ block: 'center' });
  } catch {
    // ignore
  }
  let playAttempt = 0;
  let waitingForProgress = false;
  const kickPlay = (clickTrigger = false): void => {
    const attempt = ++playAttempt;
    if (clickTrigger && wrapper) {
      const trigger = wrapper.querySelector('.vjs-big-play-button, [class*="playBtn"], [class*="play-btn"]');
      if (trigger) safeClick(trigger, win);
    }
    if (ctx.stop(signal)) return;
    const onRejected = (error: unknown): void => {
      if (attempt !== playAttempt || ctx.stop(signal) || element.error || element.ended) return;
      // 换源或加载中断时先按原速起播，时间轴实际推进后再尝试配置倍速。
      waitingForProgress = !rateBlocked && (error as { name?: string } | null)?.name === 'AbortError';
      if (!waitingForProgress) rateBlocked = true;
      if (!clickTrigger) ctx.log('   任务媒体启动受阻，按 1x 重试', 'warning');
      try {
        element.playbackRate = 1;
        element.play()?.catch(() => undefined);
      } catch { /* 等待下次轮询 */ }
    };
    try {
      element.muted = true;
      if (!rateForceStopped) element.playbackRate = rateBlocked || waitingForProgress ? 1 : rate;
      element.play()?.catch(onRejected);
    } catch (error) {
      onRejected(error);
    }
  };
  const durRaw = Number((element as unknown as { duration?: unknown }).duration);
  const durText = Number.isFinite(durRaw) && durRaw > 0 ? `，时长 ${Math.round(durRaw)} 秒` : '';
  const mediaLabel = element.tagName === 'AUDIO' ? '音频' : '视频';
  ctx.log(`   正在播放任务${mediaLabel}（目标 ${rate}x 倍速${durText}）...`);

  const hasExplicitTimeout = typeof options.mediaTimeoutMs === 'number';
  const computeTimeout = (): number => {
    if (hasExplicitTimeout) return Math.max(1000, options.mediaTimeoutMs!);
    const dur = Number((element as unknown as { duration?: unknown }).duration);
    if (Number.isFinite(dur) && dur > 0) {
      return Math.max(60000, Math.ceil((dur / effectiveMinRate) * 1000) + 90000);
    }
    return 120000;
  };
  const start = ctx.now();
  let lastCurrent = Number(element.currentTime) || 0;
  let lastProgressAt = start;
  let lastKickAt = start;
  let attempts = 0;
  const maintainRate = (): void => {
    if (rateBlocked || waitingForProgress || rateForceStopped) return;
    const curRate = element.playbackRate;
    if (!Number.isFinite(curRate) || Math.abs(curRate - rate) <= 0.05) return;
    if (rateReapplyCount >= 5) {
      rateForceStopped = true;
      ctx.log('   播放器多次重置倍速，停止强制倍速并保留当前播放', 'warning');
      return;
    }
    try {
      element.playbackRate = rate;
      rateReapplyCount += 1;
      if (!rateResetLogged) {
        rateResetLogged = true;
        ctx.log(`   播放器已将倍速重置为 ${curRate}x，已重新设为 ${rate}x`);
      }
    } catch {
      rateBlocked = true;
    }
  };
  try {
    kickPlay();
    for (;;) {
      attempts += 1;
      if (ctx.stop(signal)) return false;
      if (element.error) {
        ctx.log('   任务媒体播放出错，停止当前任务', 'error');
        return false;
      }
      if (element.ended) {
        ctx.log(`   任务${mediaLabel}播放完成`);
        return true;
      }
      const curTime = Number(element.currentTime) || 0;
      const now = ctx.now();
      const advanced = curTime > lastCurrent + 0.05;
      if (advanced) waitingForProgress = false;
      if (attempts > 1 && (!element.paused || advanced)) maintainRate();
      if (advanced) {
        lastCurrent = curTime;
        lastProgressAt = now;
      } else if (element.paused && now - lastProgressAt >= 2500 && now - lastKickAt >= 3000) {
        lastKickAt = now;
        kickPlay(true);
      }
      const timeout = computeTimeout();
      const stalledTooLong = !hasExplicitTimeout && isLayoutAvailable(win) &&
        now - lastProgressAt >= MEDIA_INITIAL_STALL_GRACE_MS && curTime <= 0.1;
      if (attempts > 100000 || now - start >= timeout || attempts * pollMs > timeout + pollMs || stalledTooLong) {
        ctx.log('   任务音视频未播完，停止当前任务', 'error');
        return false;
      }
      try {
        await ctx.sleepInterruptibly(pollMs, signal);
      } catch {
        return false;
      }
    }
  } finally {
    playAttempt += 1;
    try { element.pause(); } catch { /* ignore */ }
  }
}

/**
 * 题组内材料媒体短预播（对齐 Python `PublishAnswerExecutor.play_material`）：
 * 静音起播并推进至少 3 秒（或播到自然结束）即暂停，不等待整段长音频播完。
 */
export async function playGroupMaterial(
  ctx: MediaActivationContext,
  element: HTMLMediaElement,
  signal?: AbortSignal,
  options: MediaPlaybackOptions = {},
  wrapper?: Element | null,
): Promise<boolean> {
  if (ctx.stop(signal)) return false;
  const pollMs = Math.max(20, Math.trunc(options.mediaPollMs ?? 250));
  const timeout =
    typeof options.mediaTimeoutMs === 'number'
      ? Math.max(1000, options.mediaTimeoutMs)
      : 20000;
  const win = (wrapper ?? element).ownerDocument?.defaultView ?? ctx.win;
  const mediaLabel = element.tagName === 'AUDIO' ? '音频' : '视频';
  ctx.log(`   正在预播题组${mediaLabel}（约 3 秒）...`);
  try {
    element.scrollIntoView?.({ block: 'center' });
  } catch {
    // ignore
  }
  try {
    element.currentTime = 0;
  } catch {
    // ignore
  }
  const startTime = Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
  const kickPlay = (clickTrigger = false): void => {
    if (clickTrigger && wrapper) {
      const trigger = wrapper.querySelector('.vjs-big-play-button, [class*="playBtn"], [class*="play-btn"]');
      if (trigger) safeClick(trigger, win);
    }
    if (ctx.stop(signal)) return;
    try {
      element.muted = true;
      const playing = element.play();
      if (playing && typeof (playing as Promise<void>).then === 'function') {
        (playing as Promise<void>).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  };
  kickPlay(false);

  const start = ctx.now();
  let lastCurrent = startTime;
  let lastProgressAt = start;
  let lastKickAt = start;
  let attempts = 0;
  let finished = false;
  try {
    for (;;) {
      attempts += 1;
      if (ctx.stop(signal)) return false;
      if ((element as unknown as { error?: unknown }).error) {
        ctx.log('   题组媒体播放出错，停止当前任务', 'error');
        return false;
      }
      const curTime =
        Number((element as unknown as { currentTime?: unknown }).currentTime) || 0;
      const elapsed = curTime - startTime;
      const ended = (element as unknown as { ended?: unknown }).ended === true;
      if (elapsed >= 3 || (ended && elapsed >= 0)) {
        finished = true;
        break;
      }
      const now = ctx.now();
      if (curTime > lastCurrent + 0.05) {
        lastCurrent = curTime;
        lastProgressAt = now;
      } else if (element.paused && now - lastProgressAt >= 2000 && now - lastKickAt >= 2500) {
        lastKickAt = now;
        kickPlay(true);
      }
      if (attempts > 1000 || now - start >= timeout || attempts * pollMs > timeout + pollMs) {
        break;
      }
      try {
        await ctx.sleepInterruptibly(pollMs, signal);
      } catch {
        return false;
      }
    }
  } finally {
    try {
      element.pause();
    } catch {
      // ignore
    }
  }
  if (!finished) {
    ctx.log('   题组媒体未能确认播放，不提交', 'error');
    return false;
  }
  return true;
}

/** 播放当前任务范围内的 insert-video / insert-audio 媒体；记录无法挂载/播放的包装器数量。 */
export async function playTaskMedia(
  ctx: MediaActivationContext,
  doc: Document,
  scope?: PublishTaskScope | null,
  signal?: AbortSignal,
  options: MediaPlaybackOptions = {},
  hooks: {
    ensureElement?: (wrapper: Element, isVideo: boolean, signal?: AbortSignal, timeoutMs?: number) => Promise<HTMLMediaElement | null>;
    playElement?: (element: HTMLMediaElement, signal?: AbortSignal, options?: MediaPlaybackOptions, wrapper?: Element | null) => Promise<boolean>;
  } = {},
): Promise<number | null> {
  const ensureFn = hooks.ensureElement ?? ((w, v, s, t) => ensureMediaElement(ctx, w, v, s, t));
  const playFn = hooks.playElement ?? ((el, s, o, w) => playMediaElement(ctx, el, s, o, w));
  const wrappers = [...doc.querySelectorAll(MEDIA_WRAPPER_SELECTOR)];
  let played = 0;
  let unplayed = 0;
  for (const wrapper of wrappers) {
    if (ctx.stop(signal)) return null;
    if (isInlineWordAudio(wrapper)) continue;
    const isVideo = attrOf(wrapper, 'data-lexical-node-type') === 'insert-video';
    const group = wrapper.closest('[data-ipublish-question-group-type]');
    const groupType = attrOf(group, 'data-ipublish-question-group-type');
    if (group && groupType !== 'rich_text_read_group' && groupType !== 'discussion_group') {
      continue;
    }
    if (scope && (scope.select(doc, [wrapper]) ?? []).length === 0) {
      continue;
    }
    if (mediaCompletedMark(wrapper)) {
      const existing = findMountedMedia(wrapper, isVideo);
      if (existing) ctx.playedMediaElements.add(existing);
      continue;
    }
    const already = findMountedMedia(wrapper, isVideo);
    if (already && ctx.playedMediaElements.has(already)) continue;
    const attempts = ctx.taskMediaAttempts.get(wrapper) ?? 0;
    if (attempts >= 2) {
      unplayed += 1;
      continue;
    }
    ctx.taskMediaAttempts.set(wrapper, attempts + 1);
    const element = await ensureFn(
      wrapper,
      isVideo,
      signal,
      // 视频需覆盖内层 IVideoPlayer lazy + Shaka attach/metadata 加载；音频保持原 8000/3500 不动
      isVideo ? (attempts > 0 ? 10000 : 20000) : (attempts > 0 ? 3500 : 8000),
    );
    if (!element) {
      unplayed += 1;
      const cls = String(wrapper.getAttribute('class') || '').slice(0, 50);
      const mediaDiag = formatMediaHitDiag(wrapper, ctx.lastLazyActivationDiag);
      ctx.log(`   任务${isVideo ? '视频' : '音频'}播放器未挂载（class=${cls}），该媒体进度未确认；诊断：${mediaDiag}`, 'warning');
      continue;
    }
    if (ctx.playedMediaElements.has(element)) continue;
    if (!(await playFn(element, signal, options, wrapper))) return null;
    ctx.playedMediaElements.add(element);
    played += 1;
  }
  ctx.taskMediaUnplayed = unplayed;
  return played;
}
