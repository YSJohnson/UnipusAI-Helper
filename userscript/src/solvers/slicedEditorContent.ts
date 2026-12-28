/**
 * ipublish 平台前端按 Lexical 节点 JSON 大小切片懒挂载章节正文（slices）的补齐器。
 *
 * 纯从页面 DOM / React fiber 现场读取编辑器切片状态与页面自身 editorRef 句柄，
 * 通过 `handle.appendSerializedNodes` 调用页面自己的编辑器逻辑追加缺失切片：
 * - 不读本地调试文件、不硬编码切片阈值、不发起网络请求；
 * - 不伪造请求/提交、不改页面全局长期对象、不插入可见 DOM；
 * - 按 `startIndex/endIndex` 严格对齐边界，按片提交后轮询 root children 数达标，幂等可重复调用。
 */

export interface SlicedEditorSlice {
  startIndex: number;
  endIndex: number;
  nodes: unknown[];
}

export interface SlicedEditorStateLike {
  slices: SlicedEditorSlice[];
  total?: number;
  anchorIndex?: number;
  firstSliceContent?: string;
}

export interface EditorAppendHandle {
  appendSerializedNodes?: (nodes: unknown[]) => unknown;
  getSerializedEditorState?: () => unknown;
  [key: string]: unknown;
}

export interface LexicalEditorExpando {
  getEditorState?: () => {
    toJSON?: () => { root?: { children?: unknown[] } | null } | null;
  } | null;
}

export type EditorHostElement = Element & { __lexicalEditor?: LexicalEditorExpando };

export interface EnsureSlicedContentOptions {
  signal?: AbortSignal;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string, level?: 'info' | 'warning' | 'error' | 'success' | 'debug') => void;
  /** 单批切片追加后轮询 root children 达标超时（默认 6000ms）。 */
  timeoutMsPerSlice?: number;
  /** 轮询间隔（默认 100ms）。 */
  pollMs?: number;
  /** 等待 editorRef.current 句柄就绪的超时（默认 4000ms，仅缺失切片的页面生效）。 */
  handleTimeoutMs?: number;
  /** 原生切片 loaderFn 路径最长等待预算（默认 15000ms，累计 sleep 与实际时间双上限）。 */
  nativeTimeoutMs?: number;
}

export interface EnsureSlicedContentResult {
  /** 非切片页 no-op 或补齐完成均为 true；识别到切片但未能补齐时为 false。 */
  ok: boolean;
  /** 是否识别到切片缺失（false 表示非切片页或已全部加载的 no-op）。 */
  needed: boolean;
  initialLoaded: number;
  finalLoaded: number;
  totalNodes: number;
  appendedNodes: number;
  appendedSlices: number;
  reason?: string;
}

type FiberRecord = Record<string, unknown>;
type LogFn = (message: string, level?: 'info' | 'warning' | 'error' | 'success' | 'debug') => void;

interface NativeSliceLoader {
  loaderFn: () => unknown;
  T: { current: number } | null;
  C: { current: boolean } | null;
}

interface InFlightEntry {
  controller: AbortController;
  promise: Promise<EnsureSlicedContentResult>;
  waiters: number;
  settled: boolean;
}

function buildEnsureResult(
  fields: Partial<EnsureSlicedContentResult> & Pick<EnsureSlicedContentResult, 'ok' | 'needed'>,
): EnsureSlicedContentResult {
  return {
    initialLoaded: 0,
    finalLoaded: 0,
    totalNodes: 0,
    appendedNodes: 0,
    appendedSlices: 0,
    ...fields,
  };
}

function abortedResult(
  initialLoaded = 0,
  finalLoaded = initialLoaded,
  totalNodes = 0,
): EnsureSlicedContentResult {
  return buildEnsureResult({
    ok: false,
    needed: true,
    initialLoaded: Math.max(0, initialLoaded),
    finalLoaded: Math.max(0, finalLoaded),
    totalNodes,
    reason: '已停止',
  });
}

function positiveInt(value: number | undefined, fallback: number, min: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.trunc(num));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function reactFiberOf(element: Element): FiberRecord | null {
  const record = element as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      key.startsWith('__reactFiber$') ||
      key.startsWith('__reactContainer$') ||
      key.startsWith('__reactInternalInstance$')
    ) {
      const fiber = record[key];
      if (isRecord(fiber)) return fiber;
    }
  }
  return null;
}

function readChildCountFromJson(value: unknown): number {
  if (!isRecord(value)) return -1;
  const root = value.root;
  if (!isRecord(root) || !Array.isArray(root.children)) return -1;
  return root.children.length;
}

function parseSerializedState(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  return raw;
}

/** 读取编辑器已加载 root 子节点数（优先 Lexical editor state，回退句柄 getSerializedEditorState）。 */
function readLoadedNodeCount(
  host: EditorHostElement,
  handle: EditorAppendHandle | null,
): number {
  try {
    const editor = host.__lexicalEditor;
    if (editor && typeof editor.getEditorState === 'function') {
      const state = editor.getEditorState();
      if (state && typeof state.toJSON === 'function') {
        const count = readChildCountFromJson(state.toJSON());
        if (count >= 0) return count;
      }
    }
  } catch {
    // fall through
  }
  try {
    if (handle && typeof handle.getSerializedEditorState === 'function') {
      const parsed = parseSerializedState(handle.getSerializedEditorState());
      return readChildCountFromJson(parsed);
    }
  } catch {
    // fall through
  }
  return -1;
}

interface SliceCandidate {
  slices: SlicedEditorSlice[] | null;
  error: string | null;
}

/** 区分「非切片 hook」与「确为切片 state 但区间/长度异常」，避免异常切片被当成 no-op 静默放过。 */
function inspectSlices(rawSlices: unknown[]): SliceCandidate {
  const out: SlicedEditorSlice[] = [];
  for (let i = 0; i < rawSlices.length; i += 1) {
    const item = rawSlices[i];
    if (!isRecord(item)) return { slices: null, error: `第 ${i + 1} 片切片记录格式异常` };
    const startIndex = Number(item.startIndex);
    const endIndex = Number(item.endIndex);
    if (
      !Number.isInteger(startIndex) ||
      !Number.isInteger(endIndex) ||
      startIndex < 0 ||
      endIndex < startIndex ||
      !Array.isArray(item.nodes)
    ) {
      return {
        slices: null,
        error: `第 ${i + 1} 片边界异常（startIndex=${String(item.startIndex)}，endIndex=${String(item.endIndex)}）`,
      };
    }
    const expectedLength = endIndex - startIndex + 1;
    if (item.nodes.length !== expectedLength) {
      return {
        slices: null,
        error: `第 ${i + 1} 片节点长度异常（声明区间 ${startIndex}..${endIndex} 应有 ${expectedLength} 个节点，实际 ${item.nodes.length} 个）`,
      };
    }
    out.push({ startIndex, endIndex, nodes: item.nodes });
  }
  out.sort((a, b) => a.startIndex - b.startIndex);
  return { slices: out, error: null };
}

/** hook memoizedState 可能是直接 state 对象，或 useState 的 [value, setter] 二元数组。 */
function sliceCandidateFromHookValue(value: unknown): SliceCandidate | null {
  let raw: unknown = null;
  if (isRecord(value) && Array.isArray(value.slices)) {
    raw = value.slices;
  } else if (Array.isArray(value) && value.length === 2) {
    const inner = value[0];
    if (isRecord(inner) && Array.isArray(inner.slices)) raw = inner.slices;
  }
  if (!Array.isArray(raw) || !raw.length) return null;
  return inspectSlices(raw);
}

/** 校验按 startIndex 排序后的切片无重叠、无空洞地完整覆盖 [0, totalNodes)。 */
function validateSliceBoundaries(slices: readonly SlicedEditorSlice[]): string | null {
  if (!slices.length) return '切片列表为空';
  if (slices[0].startIndex !== 0) {
    return `切片节点边界存在空洞（首片起点 ${slices[0].startIndex} 大于 0）`;
  }
  for (let i = 1; i < slices.length; i += 1) {
    const prevEnd = slices[i - 1].endIndex;
    const expectedStart = prevEnd + 1;
    const start = slices[i].startIndex;
    if (start > expectedStart) {
      return `切片节点边界存在空洞（第 ${i} 片终点 ${prevEnd} 与第 ${i + 1} 片起点 ${start} 之间缺失节点）`;
    }
    if (start < expectedStart) {
      return `切片区间重叠（第 ${i} 片终点 ${prevEnd} 与第 ${i + 1} 片起点 ${start} 重叠）`;
    }
  }
  return null;
}

interface EditorFiberDiscovery {
  slices: SlicedEditorSlice[] | null;
  invalidSlicesReason: string | null;
  handle: EditorAppendHandle | null;
  sawEditorRef: boolean;
  sliceFiber: FiberRecord | null;
}

/** 从主编辑器 fiber 沿 return 到 root，再 DFS child/sibling 查找 slices state 与 editorRef 句柄。 */
function discoverEditorFibers(host: Element): EditorFiberDiscovery {
  const found: EditorFiberDiscovery = { slices: null, invalidSlicesReason: null, handle: null, sawEditorRef: false, sliceFiber: null };
  let startFiber = reactFiberOf(host);
  for (
    let cur: Element | null = host.parentElement, depth = 0;
    !startFiber && cur && depth < 6;
    depth += 1, cur = cur.parentElement
  ) {
    startFiber = reactFiberOf(cur);
  }
  if (!startFiber) return found;

  let root = startFiber;
  const seenUp = new Set<FiberRecord>();
  while (isRecord(root.return) && !seenUp.has(root)) {
    seenUp.add(root);
    root = root.return;
  }

  const visited = new Set<FiberRecord>();
  const stack: FiberRecord[] = [root];
  let budget = 25000;
  while (stack.length && budget > 0) {
    budget -= 1;
    const fiber = stack.pop()!;
    if (!isRecord(fiber) || visited.has(fiber)) continue;
    visited.add(fiber);

    const props = isRecord(fiber.memoizedProps) ? fiber.memoizedProps : null;
    if (props && props.editorRef && isRecord(props.editorRef)) {
      found.sawEditorRef = true;
      const current = (props.editorRef as { current?: unknown }).current;
      if (isRecord(current) && !found.handle) {
        found.handle = current as EditorAppendHandle;
      }
    }

    let hook = isRecord(fiber.memoizedState) ? (fiber.memoizedState as FiberRecord) : null;
    let hookGuard = 0;
    while (hook && hookGuard < 100) {
      hookGuard += 1;
      if (!found.slices) {
        const candidate = sliceCandidateFromHookValue(hook.memoizedState);
        if (candidate?.slices) {
          found.slices = candidate.slices;
          found.sliceFiber = fiber;
        } else if (candidate?.error && !found.invalidSlicesReason) {
          found.invalidSlicesReason = candidate.error;
        }
      }
      hook = isRecord(hook.next) ? (hook.next as FiberRecord) : null;
    }

    // 先压 sibling 再压 child，保证 DFS 顺序自然且 child 优先出栈
    if (isRecord(fiber.sibling)) stack.push(fiber.sibling);
    if (isRecord(fiber.child)) stack.push(fiber.child);
  }
  return found;
}

function readHookList(fiber: FiberRecord): FiberRecord[] {
  const out: FiberRecord[] = [];
  const seen = new Set<FiberRecord>();
  let hook = isRecord(fiber.memoizedState) ? fiber.memoizedState : null;
  for (let i = 0; hook && i < 120; i += 1) {
    if (seen.has(hook)) break;
    seen.add(hook);
    out.push(hook);
    hook = isRecord(hook.next) ? hook.next : null;
  }
  return out;
}

function extractNativeLoaderFn(hooks: readonly FiberRecord[]): (() => unknown) | null {
  let fallback: (() => unknown) | null = null;
  for (const hook of hooks) {
    const state = hook.memoizedState;
    if (!Array.isArray(state) || state.length !== 2 || typeof state[0] !== 'function') continue;
    let source = '';
    try {
      source = Function.prototype.toString.call(state[0]);
    } catch {
      continue;
    }
    if (!source.includes('appendSerializedNodes')) continue;
    const fn = state[0] as () => unknown;
    if (source.includes('requestAnimationFrame')) return fn;
    if (!fallback) fallback = fn;
  }
  return fallback;
}

/** 按结构识别 next slice index ref T 与紧邻的 busy ref C（不写死 hook 下标）。 */
function findLoaderRefs(
  hooks: readonly FiberRecord[],
  slices: readonly SlicedEditorSlice[],
): { T: { current: number } | null; C: { current: boolean } | null } {
  const sumNodes = (count: number): number => {
    let sum = 0;
    for (let i = 0; i < count && i < slices.length; i += 1) sum += slices[i].nodes.length;
    return sum;
  };
  const numericStates = hooks
    .map((h) => h.memoizedState)
    .filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= slices.length);

  for (let i = 0; i < hooks.length; i += 1) {
    const candidate = hooks[i].memoizedState;
    if (
      !isRecord(candidate) ||
      typeof candidate.current !== 'number' ||
      !Number.isInteger(candidate.current) ||
      candidate.current < 0 ||
      candidate.current > slices.length
    ) {
      continue;
    }
    const prevState = i > 0 ? hooks[i - 1].memoizedState : undefined;
    const nextState = i + 1 < hooks.length ? hooks[i + 1].memoizedState : undefined;
    const busyRef = isRecord(prevState) && typeof prevState.current === 'boolean'
      ? (prevState as { current: boolean })
      : isRecord(nextState) && typeof nextState.current === 'boolean'
        ? (nextState as { current: boolean })
        : null;
    if (!busyRef) continue;
    if (
      numericStates.length > 0 &&
      !numericStates.some((n) => Math.abs(n - (candidate.current as number)) <= 1 || sumNodes(n) === sumNodes(candidate.current as number))
    ) {
      continue;
    }
    return { T: candidate as unknown as { current: number }, C: busyRef };
  }
  return { T: null, C: null };
}

/** 从切片 state 所在 fiber（或 host fiber）向上到 root 后 DFS 查找平台原生切片 loaderFn。 */
function findNativeSliceLoader(
  compFiberOrHost: FiberRecord | Element,
  slices: readonly SlicedEditorSlice[],
): NativeSliceLoader | null {
  const isFiber = isRecord(compFiberOrHost) && !('nodeType' in compFiberOrHost);
  const compFiber = isFiber ? (compFiberOrHost as FiberRecord) : null;
  const startFiber = compFiber ?? reactFiberOf(compFiberOrHost as Element);
  if (!startFiber) return null;
  let root = startFiber;
  const seenUp = new Set<FiberRecord>();
  while (isRecord(root.return) && !seenUp.has(root)) {
    seenUp.add(root);
    root = root.return;
  }

  const ordered: FiberRecord[] = [];
  if (compFiber) ordered.push(compFiber);
  const visited = new Set<FiberRecord>();
  const stack: FiberRecord[] = [root];
  let budget = 25000;
  while (stack.length && budget > 0) {
    budget -= 1;
    const fiber = stack.pop()!;
    if (!isRecord(fiber) || visited.has(fiber)) continue;
    visited.add(fiber);
    ordered.push(fiber);
    if (isRecord(fiber.sibling)) stack.push(fiber.sibling);
    if (isRecord(fiber.child)) stack.push(fiber.child);
  }

  const compRefs = compFiber ? findLoaderRefs(readHookList(compFiber), slices) : { T: null, C: null };
  for (const fiber of ordered) {
    const hooks = readHookList(fiber);
    const loaderFn = extractNativeLoaderFn(hooks);
    if (!loaderFn) continue;
    const ownRefs = findLoaderRefs(hooks, slices);
    const refs = ownRefs.T || ownRefs.C ? ownRefs : compRefs;
    return { loaderFn, T: refs.T, C: refs.C };
  }
  return null;
}

/** 选择主 `.editor-content`：优先带 `__lexicalEditor` 的元素，再按子节点数降序。 */
function findMainEditorElement(doc: Document): EditorHostElement | null {
  const list = Array.from(doc.querySelectorAll<EditorHostElement>('.editor-content'));
  const rootSelf = doc as unknown as EditorHostElement;
  if (typeof rootSelf.matches === 'function' && rootSelf.matches('.editor-content')) {
    list.unshift(rootSelf);
  }
  if (!list.length) return null;
  list.sort((a, b) => {
    const lexDiff = (b.__lexicalEditor ? 1 : 0) - (a.__lexicalEditor ? 1 : 0);
    if (lexDiff !== 0) return lexDiff;
    return b.children.length - a.children.length;
  });
  return list[0] ?? null;
}

const inFlightByHost = new WeakMap<Element, InFlightEntry>();

function waitForEntry(
  entry: InFlightEntry,
  signal?: AbortSignal,
): Promise<EnsureSlicedContentResult> {
  if (signal?.aborted) {
    return Promise.resolve(abortedResult());
  }
  entry.waiters += 1;
  let released = false;
  const release = (abortIfEmpty: boolean): void => {
    if (released) return;
    released = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (abortIfEmpty && entry.waiters === 0 && !entry.settled && !entry.controller.signal.aborted) {
      entry.controller.abort();
    }
  };

  if (!signal) {
    return entry.promise.finally(() => release(false));
  }

  return new Promise<EnsureSlicedContentResult>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      release(true);
      resolve(abortedResult());
    };
    const cleanup = (): void => {
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    };
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      // ignore
    }
    entry.promise.then(
      (result) => {
        cleanup();
        release(false);
        resolve(result);
      },
      (error) => {
        cleanup();
        release(false);
        reject(error);
      },
    );
  });
}

export function ensureFullSlicedEditorContent(
  doc: Document,
  options: EnsureSlicedContentOptions = {},
): Promise<EnsureSlicedContentResult> {
  const host = findMainEditorElement(doc);
  // 普通无编辑器 / 普通 JSDOM：完全同步判断并立即返回，零 sleep、零 fiber DFS
  if (!host) {
    return Promise.resolve(buildEnsureResult({ ok: true, needed: false }));
  }
  if (options.signal?.aborted) {
    return Promise.resolve(abortedResult());
  }
  const existing = inFlightByHost.get(host);
  if (existing && !existing.settled) {
    return waitForEntry(existing, options.signal);
  }
  const controller = new AbortController();
  const entry: InFlightEntry = {
    controller,
    promise: Promise.resolve(abortedResult()),
    waiters: 0,
    settled: false,
  };
  entry.promise = runEnsure(host, { ...options, signal: controller.signal }).finally(() => {
    entry.settled = true;
    if (inFlightByHost.get(host) === entry) inFlightByHost.delete(host);
  });
  inFlightByHost.set(host, entry);
  return waitForEntry(entry, options.signal);
}

type NativeLoaderOutcome =
  | { status: 'done'; result: EnsureSlicedContentResult }
  | { status: 'failed'; result: EnsureSlicedContentResult }
  | { status: 'fallback'; reason: string };

async function runNativeLoader(params: {
  host: EditorHostElement;
  handle: EditorAppendHandle | null;
  slices: readonly SlicedEditorSlice[];
  nativeLoader: NativeSliceLoader;
  initialLoaded: number;
  totalNodes: number;
  nativeTimeoutMs: number;
  signal?: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: LogFn;
  fail: (reason: string) => EnsureSlicedContentResult;
}): Promise<NativeLoaderOutcome> {
  const {
    host,
    handle,
    slices,
    nativeLoader,
    initialLoaded,
    totalNodes,
    nativeTimeoutMs,
    signal,
    sleep,
    now,
    log,
    fail,
  } = params;

  const maxRounds = Math.ceil(nativeTimeoutMs / 16) + 100;
  const startAt = now();
  let sleptMs = 0;
  let consecutiveFalse = 0;
  let lastObservedCount = initialLoaded;
  let overLogged = false;
  log(
    `[页面内容!] 平台切片编辑器仅加载 ${initialLoaded}/${totalNodes} 节点，尝试调用平台原生切片加载器补齐…`,
    'warning',
  );

  const finishOk = (current: number): EnsureSlicedContentResult => {
    if (current > totalNodes && !overLogged) {
      overLogged = true;
      log(`切片节点数超出预期（当前 ${current}，预期 ${totalNodes}），继续作答`, 'warning');
    }
    return buildEnsureResult({
      ok: true,
      needed: true,
      initialLoaded,
      finalLoaded: current,
      totalNodes,
      appendedNodes: Math.max(0, current - initialLoaded),
      appendedSlices: nativeLoader.T
        ? Math.max(0, Math.min(slices.length, nativeLoader.T.current))
        : 0,
    });
  };
  const pause = async (ms: number): Promise<string | null> => {
    try {
      await sleep(ms);
      sleptMs += ms;
      return null;
    } catch (error) {
      if (signal?.aborted) return '已停止';
      return `轮询等待异常（${error instanceof Error ? error.message : String(error)}）`;
    }
  };

  for (let round = 0; round < maxRounds; round += 1) {
    if (signal?.aborted) return { status: 'failed', result: fail('已停止') };
    if (Math.max(now() - startAt, sleptMs) >= nativeTimeoutMs) break;

    const loadedNow = readLoadedNodeCount(host, handle);
    if (loadedNow >= totalNodes && loadedNow >= 0) {
      return { status: 'done', result: finishOk(loadedNow) };
    }

    if (nativeLoader.C && nativeLoader.C.current) {
      const busyErr = await pause(32);
      if (busyErr) return { status: 'failed', result: fail(busyErr) };
      continue;
    }

    let returnedFalse = false;
    try {
      returnedFalse = nativeLoader.loaderFn() === false;
    } catch {
      returnedFalse = true;
    }
    if (returnedFalse) consecutiveFalse += 1;
    else consecutiveFalse = 0;

    const firstPauseErr = await pause(returnedFalse ? 32 : 80);
    if (firstPauseErr) return { status: 'failed', result: fail(firstPauseErr) };
    if (signal?.aborted) return { status: 'failed', result: fail('已停止') };
    const afterPause = readLoadedNodeCount(host, handle);
    if (afterPause >= totalNodes && afterPause >= 0) {
      return { status: 'done', result: finishOk(afterPause) };
    }

    const noMoreSlices = nativeLoader.T
      ? nativeLoader.T.current >= slices.length
      : consecutiveFalse >= 5;
    if (returnedFalse && noMoreSlices) {
      const shortErr = await pause(80);
      if (shortErr) return { status: 'failed', result: fail(shortErr) };
      if (signal?.aborted) return { status: 'failed', result: fail('已停止') };
      const settled = readLoadedNodeCount(host, handle);
      if (settled >= totalNodes && settled >= 0) {
        return { status: 'done', result: finishOk(settled) };
      }
      if (nativeLoader.T && nativeLoader.T.current >= slices.length) {
        return {
          status: 'fallback',
          reason: `原生切片加载器已结束（T=${nativeLoader.T.current}/${slices.length}）但节点数不足（当前 ${settled}，预期 ${totalNodes}）`,
        };
      }
    } else if (
      nativeLoader.T &&
      nativeLoader.T.current >= slices.length &&
      afterPause === lastObservedCount &&
      afterPause >= 0
    ) {
      return {
        status: 'fallback',
        reason: `原生切片加载器已结束（T=${nativeLoader.T.current}/${slices.length}）但节点数不足（当前 ${afterPause}，预期 ${totalNodes}）`,
      };
    }
    lastObservedCount = afterPause;
  }

  return {
    status: 'failed',
    result: fail(`原生切片加载超时（当前 ${readLoadedNodeCount(host, handle)}，预期 ${totalNodes}）`),
  };
}

async function runAppendSlices(params: {
  host: EditorHostElement;
  initialHandle: EditorAppendHandle | null;
  initialSawEditorRef: boolean;
  slices: readonly SlicedEditorSlice[];
  initialLoaded: number;
  totalNodes: number;
  timeoutMsPerSlice: number;
  pollMs: number;
  handleTimeoutMs: number;
  signal?: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: LogFn;
  fail: (reason: string) => EnsureSlicedContentResult;
  fallbackReason?: string;
}): Promise<EnsureSlicedContentResult> {
  const {
    host,
    slices,
    initialLoaded,
    totalNodes,
    timeoutMsPerSlice,
    pollMs,
    handleTimeoutMs,
    signal,
    sleep,
    now,
    log,
    fail,
    fallbackReason,
  } = params;
  let handle = params.initialHandle;
  let sawEditorRef = params.initialSawEditorRef;

  if (!handle || !sawEditorRef) {
    const handlePollMs = 200;
    const maxHandleSleeps = Math.max(1, Math.ceil(handleTimeoutMs / handlePollMs));
    log('已找到切片状态，等待编辑器句柄就绪…', 'warning');
    const handleStart = now();
    let waitedMs = 0;
    for (let round = 0; round < maxHandleSleeps && (!handle || !sawEditorRef); round += 1) {
      if (signal?.aborted || Math.max(now() - handleStart, waitedMs) >= handleTimeoutMs) break;
      try {
        await sleep(handlePollMs);
      } catch {
        break;
      }
      waitedMs += handlePollMs;
      const next = discoverEditorFibers(host);
      handle = next.handle;
      sawEditorRef = next.sawEditorRef;
    }
    if (signal?.aborted) return fail('已停止');
  }
  if (!handle) {
    const detail = sawEditorRef ? 'editorRef.current 尚未就绪' : '未找到页面编辑器 editorRef 句柄';
    return fail(fallbackReason ? `${fallbackReason}；且${detail}` : detail);
  }
  if (typeof handle.appendSerializedNodes !== 'function') {
    const detail = '页面编辑器句柄缺少 appendSerializedNodes 方法';
    return fail(fallbackReason ? `${fallbackReason}；且${detail}` : detail);
  }

  if (fallbackReason) {
    log(`${fallbackReason}，回退到 appendSerializedNodes 分片补齐…`, 'warning');
  } else {
    log(
      `[页面内容!] 平台切片编辑器仅加载 ${initialLoaded}/${totalNodes} 节点，尝试调用页面编辑器补齐…`,
      'warning',
    );
  }

  const maxAttemptsPerSlice = Math.ceil(timeoutMsPerSlice / pollMs) + 25;
  let committedNodes = 0;
  let committedSlices = 0;
  let lastFailedReason = '';

  for (let sliceIndex = 0; sliceIndex < slices.length; sliceIndex += 1) {
    if (signal?.aborted) {
      lastFailedReason = '已停止';
      break;
    }
    const slice = slices[sliceIndex];
    const expectedAfter = slice.endIndex + 1;
    // 防并发/重入重复提交：每片提交前按实际已加载数现场计算片内偏移，避免平台自行追加部分节点后重复发送
    const beforeLoaded = readLoadedNodeCount(host, handle);
    if (beforeLoaded < 0) {
      lastFailedReason = '无法读取当前编辑器已加载节点数';
      break;
    }
    if (beforeLoaded >= expectedAfter) continue;
    if (beforeLoaded < slice.startIndex) {
      lastFailedReason = `切片节点边界存在空洞（当前已加载 ${beforeLoaded}，第 ${sliceIndex + 1} 片起点 ${slice.startIndex}），无安全追加方式`;
      break;
    }
    const offset = beforeLoaded - slice.startIndex;
    const nodes = slice.nodes.slice(offset);
    if (!nodes.length) {
      lastFailedReason = `第 ${sliceIndex + 1} 片缺少可追加节点（offset=${offset}）`;
      break;
    }

    try {
      handle.appendSerializedNodes(nodes);
    } catch (error) {
      lastFailedReason = `appendSerializedNodes 调用异常（${error instanceof Error ? error.message : String(error)}）`;
      break;
    }

    const startAt = now();
    let attempts = 0;
    let committed = false;
    while (attempts < maxAttemptsPerSlice) {
      if (signal?.aborted) break;
      const current = readLoadedNodeCount(host, handle);
      if (current >= expectedAfter) {
        committed = true;
        break;
      }
      attempts += 1;
      if (attempts > 2 && now() - startAt >= timeoutMsPerSlice) break;
      try {
        await sleep(pollMs);
      } catch (error) {
        lastFailedReason = signal?.aborted
          ? '已停止'
          : `轮询等待异常（${error instanceof Error ? error.message : String(error)}）`;
        break;
      }
    }
    if (!committed) {
      if (signal?.aborted) {
        lastFailedReason = '已停止';
      } else if (!lastFailedReason) {
        const current = readLoadedNodeCount(host, handle);
        lastFailedReason = `第 ${sliceIndex + 1} 片追加后节点数未达预期（当前 ${current}，预期 ${expectedAfter}）`;
      }
      break;
    }
    committedNodes += nodes.length;
    committedSlices += 1;
  }

  const finalLoaded = readLoadedNodeCount(host, handle);
  const netAppendedNodes = Math.max(0, finalLoaded - initialLoaded);
  if (!lastFailedReason && finalLoaded >= totalNodes) {
    if (finalLoaded > totalNodes) {
      log(`切片节点数超出预期（当前 ${finalLoaded}，预期 ${totalNodes}），继续作答`, 'warning');
    } else {
      log(
        `已补齐至 ${finalLoaded} 节点（新增 ${netAppendedNodes}，切片 ${committedSlices}/${slices.length}）` +
          `（新增为净增，含页面自行加载；本工具追加 ${committedNodes}）`,
        'success',
      );
    }
    return buildEnsureResult({
      ok: true,
      needed: true,
      initialLoaded,
      finalLoaded,
      totalNodes,
      appendedNodes: netAppendedNodes,
      appendedSlices: committedSlices,
    });
  }

  const reason = lastFailedReason ||
    `补齐后节点数仍不足（当前 ${finalLoaded}，预期 ${totalNodes}）`;
  log(`页面编辑器切片内容无法补齐：${reason}`, 'warning');
  return buildEnsureResult({
    ok: false,
    needed: true,
    initialLoaded,
    finalLoaded: Math.max(0, finalLoaded),
    totalNodes,
    appendedNodes: netAppendedNodes,
    appendedSlices: committedSlices,
    reason,
  });
}

async function runEnsure(
  host: EditorHostElement,
  options: EnsureSlicedContentOptions,
): Promise<EnsureSlicedContentResult> {
  const log: LogFn = (message, level) => {
    try { options.log?.(message, level); } catch { /* ignore */ }
  };
  const sleep = options.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const timeoutMsPerSlice = positiveInt(options.timeoutMsPerSlice, 6000, 500);
  const pollMs = positiveInt(options.pollMs, 100, 20);
  const handleTimeoutMs = positiveInt(options.handleTimeoutMs, 4000, 200);
  const nativeTimeoutMs = positiveInt(options.nativeTimeoutMs, 15000, 200);

  const discovery = discoverEditorFibers(host);
  const slices = discovery.slices;
  const handle = discovery.handle;
  // 非切片编辑器（普通页面、无切片 hook）：立即 no-op，不读数、不等定时器、不打日志
  if (!slices || !slices.length) {
    if (discovery.invalidSlicesReason) {
      const loaded = Math.max(0, readLoadedNodeCount(host, handle));
      log(`页面编辑器切片内容无法补齐：${discovery.invalidSlicesReason}`, 'warning');
      return buildEnsureResult({
        ok: false,
        needed: true,
        initialLoaded: loaded,
        finalLoaded: loaded,
        reason: discovery.invalidSlicesReason,
      });
    }
    return buildEnsureResult({ ok: true, needed: false });
  }
  const totalNodes = slices[slices.length - 1].endIndex + 1;
  const initialLoaded = readLoadedNodeCount(host, handle);

  const fail = (reason: string): EnsureSlicedContentResult => {
    log(`页面编辑器切片内容无法补齐：${reason}`, 'warning');
    return buildEnsureResult({
      ok: false,
      needed: true,
      initialLoaded: Math.max(0, initialLoaded),
      finalLoaded: Math.max(0, readLoadedNodeCount(host, handle)),
      totalNodes,
      reason,
    });
  };

  // 只要识别到切片状态就先做完整边界验证，任何 early no-op 都不放行空洞/重叠/异常节点数
  const boundaryError = validateSliceBoundaries(slices);
  if (boundaryError) return fail(boundaryError);
  if (initialLoaded < 0) return fail('无法读取当前编辑器已加载节点数');
  if (initialLoaded > totalNodes) {
    log(`切片节点数超出预期（当前 ${initialLoaded}，预期 ${totalNodes}），继续作答`, 'warning');
    return buildEnsureResult({
      ok: true,
      needed: false,
      initialLoaded,
      finalLoaded: initialLoaded,
      totalNodes,
    });
  }
  if (initialLoaded === totalNodes) {
    return buildEnsureResult({
      ok: true,
      needed: false,
      initialLoaded,
      finalLoaded: initialLoaded,
      totalNodes,
    });
  }
  if (options.signal?.aborted) {
    return abortedResult(initialLoaded, initialLoaded, totalNodes);
  }

  let fallbackReason: string | undefined;
  const nativeLoader =
    findNativeSliceLoader(discovery.sliceFiber ?? host, slices) ??
    (discovery.sliceFiber ? findNativeSliceLoader(host, slices) : null);
  if (nativeLoader) {
    const outcome = await runNativeLoader({
      host,
      handle,
      slices,
      nativeLoader,
      initialLoaded,
      totalNodes,
      nativeTimeoutMs,
      signal: options.signal,
      sleep,
      now,
      log,
      fail,
    });
    if (outcome.status !== 'fallback') return outcome.result;
    fallbackReason = outcome.reason;
  }

  return runAppendSlices({
    host,
    initialHandle: handle,
    initialSawEditorRef: discovery.sawEditorRef,
    slices,
    initialLoaded,
    totalNodes,
    timeoutMsPerSlice,
    pollMs,
    handleTimeoutMs,
    signal: options.signal,
    sleep,
    now,
    log,
    fail,
    fallbackReason,
  });
}
