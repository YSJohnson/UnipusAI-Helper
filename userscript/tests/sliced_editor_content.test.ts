// 平台切片编辑器懒挂载正文补齐回归测试（纯离线 JSDOM + 模拟 React fiber / Lexical state）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ensureFullSlicedEditorContent,
  type SlicedEditorSlice,
} from '../src/solvers/slicedEditorContent';
import * as slicedEditorModule from '../src/solvers/slicedEditorContent';
import { TaskOrchestrator } from '../src/solvers/orchestrator';
import { PublishTaskScope } from '../src/browser/navigator';
import { DEFAULT_CONFIG, validateConfig } from '../src/core/config';
import { resetGmMemoryForTest, setGmAdapterForTest } from '../src/core/gm';
import { FrameBridgeHost } from '../src/browser/frameBridge';
import {
  AppRunner,
  attachIframeWorker,
  type RunnerOrchestratorLike,
} from '../src/engine/runner';

afterEach(() => {
  vi.restoreAllMocks();
  setGmAdapterForTest(null);
  resetGmMemoryForTest();
});

const SECRET_SLICE_TEXT = 'LONG_FIRST_SLICE_SECRET_BODY_'.repeat(1200);

/** 实机切片区间：[0..28],[29..45],[46..71],[72..95],[96..119],[120..146],[147..194]，共 195 节点。 */
function makeSlices(): SlicedEditorSlice[] {
  const ranges: Array<[number, number]> = [
    [0, 28],
    [29, 45],
    [46, 71],
    [72, 95],
    [96, 119],
    [120, 146],
    [147, 194],
  ];
  return ranges.map(([startIndex, endIndex]) => {
    const nodes = [];
    for (let i = startIndex; i <= endIndex; i += 1) {
      nodes.push({ type: 'paragraph', index: i, text: `node-body-${i}` });
    }
    return { startIndex, endIndex, nodes };
  });
}

interface SimOptions {
  initialLoadedCount: number;
  /** hook state 形态：直接对象 或 [value, setter] */
  tupleState?: boolean;
  /** 用 __reactContainer$ 替代 __reactFiber$ 挂接 fiber */
  containerExpando?: boolean;
  /** append 后延迟多少模拟毫秒才更新 Lexical 状态（默认 0 同步提交） */
  commitDelayMs?: number;
  omitEditorRef?: boolean;
  omitAppendMethod?: boolean;
  appendDoesNothing?: boolean;
  slicesOverride?: SlicedEditorSlice[];
  extraFiberWithoutSlices?: boolean;
  noFiber?: boolean;
  onAppendNodes?: (nodes: unknown[], loadedNodes: unknown[]) => void;
  handleReadyAfterMs?: number;
}

function createEditorSim(options: SimOptions) {
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<div id="app"><div class="editor-content" id="minor-editor"><div>small</div></div>' +
      '<div class="editor-content" id="main-editor"></div></div>' +
      '</body></html>',
    { url: 'https://ipub.unipus.cn/learner/course-v3/slices' },
  );
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;
  const host = doc.getElementById('main-editor') as Element & {
    __lexicalEditor?: unknown;
  };
  const slices = options.slicesOverride ?? makeSlices();
  const allFlat = slices.flatMap((s) => s.nodes);
  const loadedNodes: unknown[] = allFlat.slice(0, options.initialLoadedCount);

  const syncDomChildren = (): void => {
    // 只管理模拟正文节点（不动测试里额外插入的题组 DOM），数量与已加载数一致
    const rendered = host.querySelectorAll('[data-sim-node="1"]');
    for (let i = loadedNodes.length; i < rendered.length; i += 1) {
      rendered[i].remove();
    }
    for (let i = rendered.length; i < loadedNodes.length; i += 1) {
      const child = doc.createElement('div');
      child.setAttribute('data-sim-node', '1');
      child.setAttribute('data-lexical-node-type', 'base-paragraph');
      host.insertBefore(child, host.querySelector('#late-group'));
    }
  };
  syncDomChildren();

  host.__lexicalEditor = {
    getEditorState: () => ({
      toJSON: () => ({ root: { children: [...loadedNodes] } }),
    }),
  };

  const appendMock = vi.fn((nodes: unknown[]) => {
    if (options.omitAppendMethod) return;
    const run = (): void => {
      if (options.appendDoesNothing) return;
      for (const node of nodes) {
        const idx = (node as { index?: number }).index;
        if (idx !== undefined && loadedNodes.some((n) => (n as { index?: number }).index === idx)) {
          throw new Error(`duplicate node append index=${idx}`);
        }
      }
      loadedNodes.push(...nodes);
      options.onAppendNodes?.(nodes, loadedNodes);
      syncDomChildren();
    };
    if (options.commitDelayMs && options.commitDelayMs > 0) {
      pendingTasks.push({ at: clockMs + options.commitDelayMs, fn: run });
    } else {
      run();
    }
  });

  const handle: Record<string, unknown> = {
    getSerializedEditorState: () => JSON.stringify({ root: { children: loadedNodes } }),
    replaceContent: () => undefined,
  };
  if (!options.omitAppendMethod) handle.appendSerializedNodes = appendMock;

  const sliceStateObj = {
    slices,
    anchorIndex: 0,
    firstSliceContent: SECRET_SLICE_TEXT,
    total: slices.length,
  };
  const hookChain = {
    memoizedState: 'irrelevant-hook',
    next: {
      memoizedState: options.tupleState
        ? [sliceStateObj, () => undefined]
        : sliceStateObj,
      next: null,
    },
  };

  const rootFiber: Record<string, unknown> = { return: null, child: null, sibling: null };
  const midFiber: Record<string, unknown> = { return: rootFiber, child: null, sibling: null };
  const compSlices: Record<string, unknown> = {
    return: midFiber,
    memoizedState: hookChain,
    memoizedProps: {},
    child: null,
    sibling: null,
  };
  const compHandle: Record<string, unknown> = {
    return: midFiber,
    memoizedState: { memoizedState: { count: 1 }, next: null },
    memoizedProps: options.omitEditorRef ? {} : { editorRef: { current: handle } },
    child: null,
    sibling: null,
  };
  midFiber.child = compSlices;
  compSlices.sibling = compHandle;
  rootFiber.child = midFiber;

  const hostFiber: Record<string, unknown> = { return: rootFiber };
  if (!options.noFiber) {
    const expandoKey = options.containerExpando
      ? '__reactContainer$testRoot'
      : '__reactFiber$testKey';
    (host as unknown as Record<string, unknown>)[expandoKey] = hostFiber;
  }

  let clockMs = 0;
  const pendingTasks: Array<{ at: number; fn: () => void }> = [];
  let sleepCalls = 0;
  const sleepFn = async (ms: number): Promise<void> => {
    sleepCalls += 1;
    clockMs += Math.max(0, ms);
    const due = pendingTasks.filter((t) => t.at <= clockMs).sort((a, b) => a.at - b.at);
    for (const t of due) {
      const idx = pendingTasks.indexOf(t);
      if (idx >= 0) pendingTasks.splice(idx, 1);
      t.fn();
    }
    if (options.handleReadyAfterMs !== undefined && clockMs >= options.handleReadyAfterMs) {
      compHandle.memoizedProps = { editorRef: { current: handle } };
    }
    await Promise.resolve();
  };

  return {
    win,
    doc,
    host,
    slices,
    loadedNodes,
    appendMock,
    sleepFn,
    now: () => clockMs,
    getSleepCalls: () => sleepCalls,
    compSlices,
    rootFiber,
  };
}

interface NativeLoaderSimOptions {
  initialLoadedCount?: number;
  omitRefs?: boolean;
  omitEditorRef?: boolean;
  overAppendExtra?: number;
}

/** 模拟平台 Yt 原生 useCallback 切片加载器：[fn,deps]、busy C、next T、计数 state 与 rAF 释放。 */
function createNativeLoaderSim(options: NativeLoaderSimOptions = {}) {
  const slices: SlicedEditorSlice[] = [
    { startIndex: 0, endIndex: 3, nodes: [0, 1, 2, 3].map((index) => ({ index })) },
    { startIndex: 4, endIndex: 6, nodes: [4, 5, 6].map((index) => ({ index })) },
    { startIndex: 7, endIndex: 11, nodes: [7, 8, 9, 10, 11].map((index) => ({ index })) },
  ];
  const initialLoadedCount = options.initialLoadedCount ?? 4;
  let initialSliceCount = 0;
  let acc = 0;
  for (const slice of slices) {
    if (acc + slice.nodes.length <= initialLoadedCount) {
      acc += slice.nodes.length;
      initialSliceCount += 1;
    }
  }
  const sim = createEditorSim({
    initialLoadedCount,
    slicesOverride: slices,
    omitEditorRef: options.omitEditorRef,
  });
  const T = { current: initialSliceCount };
  const C = { current: false };
  const countHook: Record<string, unknown> = { memoizedState: initialSliceCount, next: null };
  const rafCallbacks: Array<() => void> = [];
  let nativeCalls = 0;
  const appendSerializedNodes = (nodes: unknown[]) => {
    sim.loadedNodes.push(...nodes);
    const extra = options.overAppendExtra ?? 0;
    for (let i = 0; i < extra; i += 1) sim.loadedNodes.push({ extra });
  };
  const requestAnimationFrame = (cb: () => void): number => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  };
  const loaderFn = function nativeLoader(): boolean {
    nativeCalls += 1;
    if (C.current) return false;
    if (T.current >= slices.length) return false;
    const next = T.current;
    appendSerializedNodes(slices[next].nodes);
    countHook.memoizedState = next + 1;
    T.current = next + 1;
    C.current = true;
    requestAnimationFrame(() => { C.current = false; });
    return true;
  };
  void loaderFn.toString();
  const hooks = options.omitRefs
    ? { memoizedState: [loaderFn, []], next: { memoizedState: { slices, total: slices.length }, next: null } }
    : (() => {
        countHook.next = { memoizedState: C, next: { memoizedState: T, next: null } };
        return {
          memoizedState: [loaderFn, []],
          next: {
            memoizedState: { slices, total: slices.length },
            next: countHook,
          },
        };
      })();
  sim.compSlices.memoizedState = hooks;

  const flushRaf = (): void => {
    const callbacks = rafCallbacks.splice(0);
    for (const cb of callbacks) cb();
  };
  return {
    ...sim,
    T,
    C,
    countHook,
    loaderFn,
    flushRaf,
    getNativeCalls: () => nativeCalls,
    nativeSource: Function.prototype.toString.call(loaderFn),
  };
}

describe('ensureFullSlicedEditorContent', () => {
  it('7 片初始加载前 4 片 96 节点：只补齐后 3 片 99 节点、顺序无重复、异步提交后轮询达标，第二次调用幂等', async () => {
    const sim = createEditorSim({
      initialLoadedCount: 96,
      commitDelayMs: 300,
      onAppendNodes: (nodes) => {
        // 模拟后片追加后渲染出对应 DOM 节点由通用 sync 处理
        void nodes;
      },
    });
    const logs: string[] = [];
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
      log: (m) => logs.push(m),
    });

    expect(res.ok).toBe(true);
    expect(res.initialLoaded).toBe(96);
    expect(res.finalLoaded).toBe(195);
    expect(res.appendedNodes).toBe(99);
    expect(sim.appendMock).toHaveBeenCalledTimes(3);
    // 按片顺序提交：第 5、6、7 片完整 nodes
    for (let i = 0; i < 3; i += 1) {
      expect(sim.appendMock.mock.calls[i][0]).toEqual(sim.slices[i + 4].nodes);
    }
    // 完整 195 节点严格保持原顺序且无重复
    expect(sim.loadedNodes).toEqual(sim.slices.flatMap((s) => s.nodes));
    expect(sim.host.__lexicalEditor).toBeDefined();
    expect(
      (sim.host.__lexicalEditor as { getEditorState: () => { toJSON: () => { root: { children: unknown[] } } } })
        .getEditorState().toJSON().root.children.length,
    ).toBe(195);

    // 日志格式与次数：各一次，且不泄露 firstSliceContent 或节点大文本
    const missLogs = logs.filter((m) => m.includes('[页面内容!] 平台切片编辑器仅加载 96/195 节点'));
    const doneLogs = logs.filter((m) => m.includes('已补齐至 195 节点（新增 99，切片 3/7）'));
    expect(missLogs).toHaveLength(1);
    expect(doneLogs).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('LONG_FIRST_SLICE_SECRET_BODY_');
    expect(logs.join('\n')).not.toContain('node-body-100');

    // 第二次调用幂等：不再 append、不再打印补齐日志
    const res2 = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
      log: (m) => logs.push(m),
    });
    expect(res2).toMatchObject({ ok: true, needed: false, appendedNodes: 0 });
    expect(sim.appendMock).toHaveBeenCalledTimes(3);
    expect(logs.filter((m) => m.includes('[页面内容!]'))).toHaveLength(1);
  });

  it('已加载全部 195 节点时直接 no-op，append 0 次、0 sleep', async () => {
    const sim = createEditorSim({ initialLoadedCount: 195 });
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });
    expect(res).toMatchObject({ ok: true, needed: false, initialLoaded: 195, finalLoaded: 195 });
    expect(sim.appendMock).not.toHaveBeenCalled();
    expect(sim.getSleepCalls()).toBe(0);
  });

  it('loaded 落在切片中间（105）：只追加该片剩余 15 节点 + 后续片，无重复，并兼容 [state, setter] 与 __reactContainer$', async () => {
    const sim = createEditorSim({
      initialLoadedCount: 105,
      tupleState: true,
      containerExpando: true,
      commitDelayMs: 120,
    });
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });
    expect(res.ok).toBe(true);
    expect(res.initialLoaded).toBe(105);
    expect(res.finalLoaded).toBe(195);
    // 第 5 片 [96..119] 只追加 slice(105 - 96)=slice(9) 起的 15 个节点
    expect(sim.appendMock).toHaveBeenCalledTimes(3);
    expect(sim.appendMock.mock.calls[0][0]).toEqual(sim.slices[4].nodes.slice(9));
    expect((sim.appendMock.mock.calls[0][0] as unknown[]).length).toBe(15);
    expect(sim.loadedNodes).toEqual(sim.slices.flatMap((s) => s.nodes));
  });

  it('缺失 editorRef / 缺 append 方法 / append 不生效 / 边界空洞时安全失败返回 false，不抛异常不死循环', async () => {
    // a) 缺 editorRef
    const noRef = createEditorSim({ initialLoadedCount: 96, omitEditorRef: true });
    const noRefLogs: string[] = [];
    const r1 = await ensureFullSlicedEditorContent(noRef.doc, {
      sleepFn: noRef.sleepFn,
      now: noRef.now,
      log: (m) => noRefLogs.push(m),
    });
    expect(r1.ok).toBe(false);
    expect(r1.needed).toBe(true);
    expect(noRef.appendMock).not.toHaveBeenCalled();
    expect(noRefLogs.join('\n')).toContain('页面编辑器切片内容无法补齐');

    // b) 缺 appendSerializedMethods
    const noMethod = createEditorSim({ initialLoadedCount: 96, omitAppendMethod: true });
    const r2 = await ensureFullSlicedEditorContent(noMethod.doc, {
      sleepFn: noMethod.sleepFn,
      now: noMethod.now,
    });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toContain('appendSerializedNodes');

    // c) append 调用但状态永远不增长：必须在有限时间/次数内失败，且不在失败后续追加其他片
    const deadAppend = createEditorSim({ initialLoadedCount: 96, appendDoesNothing: true });
    const r3 = await ensureFullSlicedEditorContent(deadAppend.doc, {
      sleepFn: deadAppend.sleepFn,
      now: deadAppend.now,
      timeoutMsPerSlice: 500,
      pollMs: 50,
    });
    expect(r3.ok).toBe(false);
    expect(deadAppend.appendMock).toHaveBeenCalledTimes(1);
    expect(r3.reason).toContain('未达预期');

    // d) 切片起点与当前 loaded 之间存在空洞：预先边界校验失败，0 次 append
    const gapSlices = makeSlices();
    gapSlices[4] = {
      startIndex: 110,
      endIndex: 133,
      nodes: Array.from({ length: 24 }, (_, i) => ({ index: 110 + i })),
    };
    const gapSim = createEditorSim({ initialLoadedCount: 96, slicesOverride: gapSlices });
    const r4 = await ensureFullSlicedEditorContent(gapSim.doc, {
      sleepFn: gapSim.sleepFn,
      now: gapSim.now,
    });
    expect(r4.ok).toBe(false);
    expect(r4.reason).toContain('空洞');
    expect(gapSim.appendMock).not.toHaveBeenCalled();
  });

  it('slices 已存在但 editorRef.current 初始为 null：有限轮询等待句柄就绪后再补齐，就绪前 0 append', async () => {
    const sim = createEditorSim({ initialLoadedCount: 96, omitEditorRef: true, handleReadyAfterMs: 450 });
    const logs: string[] = [];
    let appendBeforeReady = 0;
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: async (ms) => {
        expect(sim.appendMock).not.toHaveBeenCalled();
        await sim.sleepFn(ms);
        if (sim.now() < 450) appendBeforeReady += sim.appendMock.mock.calls.length;
      },
      now: sim.now,
      log: (m) => logs.push(m),
    });
    expect(res.ok).toBe(true);
    expect(res.finalLoaded).toBe(195);
    expect(appendBeforeReady).toBe(0);
    expect(sim.appendMock.mock.calls[0][0]).toEqual(sim.slices[4].nodes);
    expect(logs.filter((m) => m.includes('已找到切片状态，等待编辑器句柄就绪'))).toHaveLength(1);
  });

  it('句柄一直未就绪：固定 now 下也按累计 sleep 有界超时，ok:false 且 reason 含 editorRef、0 append', async () => {
    const sim = createEditorSim({ initialLoadedCount: 96, omitEditorRef: true });
    let sleeps = 0;
    const logs: string[] = [];
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: async () => { sleeps += 1; },
      now: () => 0,
      handleTimeoutMs: 600,
      log: (m) => logs.push(m),
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('editorRef');
    expect(sleeps).toBeGreaterThan(0);
    expect(sleeps).toBeLessThanOrEqual(4);
    expect(sim.appendMock).not.toHaveBeenCalled();
    expect(logs.filter((m) => m.includes('已找到切片状态，等待编辑器句柄就绪'))).toHaveLength(1);
  });

  it('等待句柄期间取消：立即停止轮询且不 append', async () => {
    const sim = createEditorSim({ initialLoadedCount: 96, omitEditorRef: true });
    const controller = new AbortController();
    let sleeps = 0;
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      signal: controller.signal,
      sleepFn: async () => {
        sleeps += 1;
        if (sleeps === 2) controller.abort();
      },
      handleTimeoutMs: 5000,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('已停止');
    expect(sleeps).toBe(2);
    expect(sim.appendMock).not.toHaveBeenCalled();
  });
  it('普通无切片 hook 页面或无 Lexical 普通 JSDOM 立即 no-op，0 sleep、0 append', async () => {
    const plainFiber = createEditorSim({
      initialLoadedCount: 30,
      slicesOverride: [
        { startIndex: 0, endIndex: 29, nodes: Array.from({ length: 30 }, (_, i) => ({ index: i })) },
      ],
      noFiber: true,
    });
    // noFiber 且无切片场景改用直接移除 slices hook 构造普通 fiber 页
    const dom = new JSDOM(
      '<!doctype html><html><body><div class="editor-content"><div>a</div><div>b</div></div></body></html>',
    );
    const doc = dom.window.document as unknown as Document;
    const host = doc.querySelector('.editor-content')! as Element & Record<string, unknown>;
    const rootF = { return: null, child: { memoizedState: { memoizedState: { foo: 1 }, next: null }, memoizedProps: { editorRef: { current: { appendSerializedNodes: vi.fn() } } } }, sibling: null };
    (rootF.child as Record<string, unknown>).return = rootF;
    host.__reactFiber$plain = rootF;

    let sleeps = 0;
    const res = await ensureFullSlicedEditorContent(doc, {
      sleepFn: async () => { sleeps += 1; },
    });
    expect(res).toMatchObject({ ok: true, needed: false, appendedNodes: 0 });
    expect(sleeps).toBe(0);

    // 纯 JSDOM 无 fiber 的 .editor-content
    const plainDom = new JSDOM('<div class="editor-content"><p>x</p></div>');
    const res2 = await ensureFullSlicedEditorContent(plainDom.window.document as unknown as Document, {
      sleepFn: async () => { sleeps += 1; },
    });
    expect(res2).toMatchObject({ ok: true, needed: false });
    expect(sleeps).toBe(0);
    expect(plainFiber.getSleepCalls()).toBe(0);
  });

  it('集成到 solveV3InDocument：在 collectGroups 之前调用补齐，使仅后片存在的目标题组被收集处理', async () => {
    // 前 4 片不渲染任何题组；第 5 片追加时渲染一个 rich_text_read_group 题组
    const groupHtml =
      '<div data-ipublish-question-group-type="rich_text_read_group" id="late-group">' +
      '<div class="editor-content">Late reading content</div></div>';
    const sim = createEditorSim({
      initialLoadedCount: 96,
      commitDelayMs: 200,
      onAppendNodes: (_nodes, _loaded) => {
        if (!sim.host.querySelector('#late-group')) {
          sim.host.insertAdjacentHTML('beforeend', groupHtml);
        }
      },
    });
    // syncDomChildren 只补 div，不清除有 id 的组时保留组：这里用元素级 append 避免同步移除逻辑干扰
    const order: string[] = [];
    const realEnsure = slicedEditorModule.ensureFullSlicedEditorContent;
    const ensureSpy = vi
      .spyOn(slicedEditorModule, 'ensureFullSlicedEditorContent')
      .mockImplementation(async (doc, options) => {
        order.push('ensure');
        return realEnsure(doc, options);
      });

    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win: sim.win,
      doc: sim.doc,
      now: sim.now,
      sleepFn: sim.sleepFn,
    });
    let firstCollectGroupCount = -1;
    const origCollect = orch.v3Parser.collectGroups.bind(orch.v3Parser);
    vi.spyOn(orch.v3Parser, 'collectGroups').mockImplementation((d?: Document | null) => {
      order.push('collectGroups');
      const groups = origCollect(d);
      if (firstCollectGroupCount < 0) firstCollectGroupCount = groups.length;
      return groups;
    });

    const result = await orch.solveV3InDocument({
      doc: sim.doc,
      win: sim.win,
      scope: new PublishTaskScope({}),
    });

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe('ensure');
    expect(order.indexOf('ensure')).toBeLessThan(order.indexOf('collectGroups'));
    expect(firstCollectGroupCount).toBeGreaterThanOrEqual(1);
    expect(orch.v3Parser.collectGroups(sim.doc).some((g) => g.type === 'rich_text_read_group')).toBe(true);
    expect(result.outcome).toBe('done');
  });
});

describe('切片批次间并发追加与异常边界防护', () => {
  it('两批之间平台自行追加下一批的部分节点：只追加剩余差额，不重复提交节点', async () => {
    let platformAppended = false;
    const sim = createEditorSim({
      initialLoadedCount: 96,
      commitDelayMs: 100,
      onAppendNodes: (_nodes, loadedNodes) => {
        if (!platformAppended) {
          platformAppended = true;
          // 模拟平台在我们第 5 片提交完成后、第 6 片批次前自行追加了第 6 片前 11 个节点（index 120..130）
          loadedNodes.push(...sim.slices[5].nodes.slice(0, 11));
        }
      },
    });

    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });

    expect(res.ok).toBe(true);
    expect(res.finalLoaded).toBe(195);
    expect(sim.appendMock).toHaveBeenCalledTimes(3);
    expect(sim.appendMock.mock.calls[0][0]).toEqual(sim.slices[4].nodes);
    // 第 6 片已加载到 index=130（共 131 个），只能从 offset=11 继续追加，不能重发 120..130
    expect(sim.appendMock.mock.calls[1][0]).toEqual(sim.slices[5].nodes.slice(11));
    expect(sim.appendMock.mock.calls[2][0]).toEqual(sim.slices[6].nodes);
    expect(sim.loadedNodes).toEqual(sim.slices.flatMap((s) => s.nodes));
  });

  it('切片声明区间与 nodes 实际长度不一致：明确失败返回 ok:false，不当成非切片 no-op', async () => {
    const bad = makeSlices();
    bad[4] = { ...bad[4], nodes: bad[4].nodes.slice(0, 20) }; // 区间 96..119 应有 24 个，实际 20 个
    const sim = createEditorSim({ initialLoadedCount: 96, slicesOverride: bad });

    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });

    expect(res.ok).toBe(false);
    expect(res.needed).toBe(true);
    expect(res.reason).toContain('长度');
    expect(sim.appendMock).not.toHaveBeenCalled();
    expect(sim.getSleepCalls()).toBe(0);
  });

  it('切片元数据中间存在空洞且 initialLoaded 已越过空洞：预检仍识别空洞并拒绝追加', async () => {
    const s = makeSlices();
    // 缺少 [46..95] 所在的第 3、4 片，next.startIndex=96 > prev.endIndex+1=46
    const sparse = [s[0], s[1], s[4], s[5], s[6]];
    const sim = createEditorSim({ initialLoadedCount: 120, slicesOverride: sparse });

    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toContain('空洞');
    expect(sim.appendMock).not.toHaveBeenCalled();
  });

  it('追加轮询期间取消或 sleepFn 抛错：保留“已停止”或原始错误原因', async () => {
    const abortSim = createEditorSim({ initialLoadedCount: 96, commitDelayMs: 60_000 });
    const controller = new AbortController();
    const aborted = await ensureFullSlicedEditorContent(abortSim.doc, {
      signal: controller.signal,
      sleepFn: async (ms) => {
        await abortSim.sleepFn(ms);
        controller.abort();
      },
      now: abortSim.now,
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.reason).toBe('已停止');

    const errSim = createEditorSim({ initialLoadedCount: 96, appendDoesNothing: true });
    const errored = await ensureFullSlicedEditorContent(errSim.doc, {
      sleepFn: async () => {
        throw new Error('模拟轮询定时器异常XYZ');
      },
      now: errSim.now,
    });
    expect(errored.ok).toBe(false);
    expect(errored.reason).toContain('模拟轮询定时器异常XYZ');
  });

  it('有切片状态时先完整验证边界：initialLoaded >= totalNodes 也不放行空洞', async () => {
    const holeSlices: SlicedEditorSlice[] = [
      { startIndex: 0, endIndex: 4, nodes: Array.from({ length: 5 }, (_, i) => ({ index: i })) },
      { startIndex: 10, endIndex: 14, nodes: Array.from({ length: 5 }, (_, i) => ({ index: 10 + i })) },
    ];
    for (const initialCount of [15, 20]) {
      const sim = createEditorSim({ initialLoadedCount: 5, slicesOverride: holeSlices });
      while (sim.loadedNodes.length < initialCount) {
        sim.loadedNodes.push({ extra: sim.loadedNodes.length });
      }
      const res = await ensureFullSlicedEditorContent(sim.doc, {
        sleepFn: sim.sleepFn,
        now: sim.now,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toContain('空洞');
      expect(sim.appendMock).not.toHaveBeenCalled();
      expect(sim.getSleepCalls()).toBe(0);
    }
  });

  it('有切片状态时重叠区间一律安全失败：包括全部已加载的 no-op 前也不放行', async () => {
    const overlapSlices: SlicedEditorSlice[] = [
      { startIndex: 0, endIndex: 9, nodes: Array.from({ length: 10 }, (_, i) => ({ index: i })) },
      { startIndex: 5, endIndex: 19, nodes: Array.from({ length: 15 }, (_, i) => ({ index: 5 + i })) },
      { startIndex: 20, endIndex: 24, nodes: Array.from({ length: 5 }, (_, i) => ({ index: 20 + i })) },
    ];
    for (const initialCount of [3, 25, 30]) {
      const sim = createEditorSim({ initialLoadedCount: 3, slicesOverride: overlapSlices });
      while (sim.loadedNodes.length < initialCount) {
        sim.loadedNodes.push({ extra: sim.loadedNodes.length });
      }
      const res = await ensureFullSlicedEditorContent(sim.doc, {
        sleepFn: sim.sleepFn,
        now: sim.now,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toContain('重叠');
      expect(sim.appendMock).not.toHaveBeenCalled();
      expect(sim.getSleepCalls()).toBe(0);
    }
  });

  it('initialLoaded > totalNodes 或补齐后 finalLoaded > totalNodes：改为告警并继续作答 ok:true（避免并发原生加载超量导致整题异常）', async () => {
    const overInitial = createEditorSim({ initialLoadedCount: 195 });
    while (overInitial.loadedNodes.length < 200) {
      overInitial.loadedNodes.push({ extra: overInitial.loadedNodes.length });
    }
    const r1 = await ensureFullSlicedEditorContent(overInitial.doc, {
      sleepFn: overInitial.sleepFn,
      now: overInitial.now,
    });
    expect(r1.ok).toBe(true);
    expect(overInitial.appendMock).not.toHaveBeenCalled();
    expect(overInitial.getSleepCalls()).toBe(0);

    // 初始 180，最后一片补到 195 的同时出现额外节点，最终 198 > totalNodes 195
    const overFinal = createEditorSim({
      initialLoadedCount: 180,
      onAppendNodes: () => {
        overFinal.loadedNodes.push({ extra: 1000 }, { extra: 1001 }, { extra: 1002 });
      },
    });
    const r2 = await ensureFullSlicedEditorContent(overFinal.doc, {
      sleepFn: overFinal.sleepFn,
      now: overFinal.now,
    });
    expect(r2.ok).toBe(true);
    expect(overFinal.appendMock).toHaveBeenCalledTimes(1);
  });
});

describe('平台原生切片 loaderFn 路径', () => {
  it('识别 [fn,deps] 原生加载器与 C/T：并发 busy 自守、平台滚动并发调用也不重复追加，且不调 handle.appendSerializedNodes', async () => {
    const sim = createNativeLoaderSim({ initialLoadedCount: 4 });
    expect(sim.nativeSource).toContain('appendSerializedNodes');
    expect(sim.nativeSource).toContain('requestAnimationFrame');
    sim.C.current = true; // 初始处于平台 busy，必须先 sleep(32) 等待释放
    const sleptMs: number[] = [];
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: async (ms) => {
        sleptMs.push(ms);
        sim.C.current = false;
        sim.flushRaf();
        // 模拟平台自身滚动加载器并发触发同一个原生 loaderFn
        sim.loaderFn();
        await sim.sleepFn(ms);
      },
      now: sim.now,
    });

    expect(res.ok).toBe(true);
    expect(res.finalLoaded).toBe(12);
    expect(sleptMs).toContain(32);
    expect(sim.getNativeCalls()).toBeGreaterThan(0);
    expect(sim.appendMock).not.toHaveBeenCalled();
    expect(sim.loadedNodes).toEqual(sim.slices.flatMap((s) => s.nodes));
  });

  it('原生路径无可靠 T/C 且无 editorRef 句柄时仍可直接调用 loaderFn，不等句柄', async () => {
    const sim = createNativeLoaderSim({ initialLoadedCount: 4, omitRefs: true, omitEditorRef: true });
    const logs: string[] = [];
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: async (ms) => {
        sim.flushRaf();
        await sim.sleepFn(ms);
      },
      now: sim.now,
      log: (m) => logs.push(m),
    });
    expect(res.ok).toBe(true);
    expect(res.finalLoaded).toBe(12);
    expect(sim.appendMock).not.toHaveBeenCalled();
    expect(logs.join('\n')).not.toContain('等待编辑器句柄就绪');
  });

  it('原生路径 current > totalNodes 时返回 ok:true 继续作答，不判死', async () => {
    const sim = createNativeLoaderSim({ initialLoadedCount: 4, overAppendExtra: 2 });
    const logs: string[] = [];
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: async (ms) => {
        sim.flushRaf();
        await sim.sleepFn(ms);
      },
      now: sim.now,
      log: (m) => logs.push(m),
    });
    expect(res.ok).toBe(true);
    expect(res.finalLoaded).toBeGreaterThan(res.totalNodes);
    expect(logs.join('\n')).toContain('超出预期');
    expect(sim.appendMock).not.toHaveBeenCalled();
  });

  it('原生路径预取消与 busy 中取消均立即返回 已停止，且非切片/已补齐页 0 sleep', async () => {
    const pre = createNativeLoaderSim({ initialLoadedCount: 4 });
    const preCtrl = new AbortController();
    preCtrl.abort();
    let preSleeps = 0;
    const preRes = await ensureFullSlicedEditorContent(pre.doc, {
      signal: preCtrl.signal,
      sleepFn: async () => { preSleeps += 1; },
    });
    expect(preRes).toMatchObject({ ok: false, needed: true, reason: '已停止' });
    expect(preSleeps).toBe(0);
    expect(pre.getNativeCalls()).toBe(0);

    const busy = createNativeLoaderSim({ initialLoadedCount: 4 });
    busy.C.current = true;
    const busyCtrl = new AbortController();
    const busyRes = await ensureFullSlicedEditorContent(busy.doc, {
      signal: busyCtrl.signal,
      sleepFn: async () => { busyCtrl.abort(); },
    });
    expect(busyRes.ok).toBe(false);
    expect(busyRes.reason).toBe('已停止');
    expect(busy.getNativeCalls()).toBe(0);

    const full = createNativeLoaderSim({ initialLoadedCount: 12 });
    const fullRes = await ensureFullSlicedEditorContent(full.doc, {
      sleepFn: full.sleepFn,
    });
    expect(fullRes).toMatchObject({ ok: true, needed: false });
    expect(full.getSleepCalls()).toBe(0);
    expect(full.getNativeCalls()).toBe(0);
  });
});

describe('runner 在捕获 scope 前补齐后片锚点', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  function linkWindows(hostWin: Window & typeof globalThis, childWin: Window & typeof globalThis): void {
    const dispatch = (target: Window & typeof globalThis, data: unknown, origin: string, source: Window) => {
      const event = new target.MessageEvent('message', { data, origin });
      Object.defineProperty(event, 'source', { value: source });
      target.dispatchEvent(event);
    };
    const hostOrigin = hostWin.location.origin;
    const childOrigin = childWin.location.origin;
    childWin.postMessage = ((data: unknown) => {
      dispatch(childWin, data, hostOrigin, hostWin);
    }) as typeof childWin.postMessage;
    hostWin.postMessage = ((data: unknown) => {
      dispatch(hostWin, data, childOrigin, childWin);
    }) as typeof hostWin.postMessage;
  }

  function makeFakeOrch() {
    const solveV3InDocument = vi.fn(async (_options: { scope?: PublishTaskScope | null }) => ({
      outcome: 'done',
      groups: 1,
    }));
    const orch = {
      solveV3InDocument,
      solvePublishQuizInDocument: vi.fn(async () => true),
      solveV2Task: vi.fn(),
      isScoreAbnormal: vi.fn(() => false),
    } as unknown as RunnerOrchestratorLike;
    return { orch, solveV3InDocument };
  }

  it('子端 bridge 路径：后片含目标锚点时先补齐切片再定位 scope；非切片页已有锚点不新增 sleep', async () => {
    const hostDom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucontent.unipus.cn/publishpc_default/pc.html',
    });
    const hostWin = hostDom.window as unknown as Window & typeof globalThis;
    const sim = createEditorSim({
      initialLoadedCount: 96,
      commitDelayMs: 120,
      onAppendNodes: () => {
        if (!sim.host.querySelector('#sec-late')) {
          sim.host.insertAdjacentHTML(
            'beforeend',
            '<h2 id="sec-late" data-lexical-node-type="heading">Late Section</h2>' +
              '<div data-ipublish-question-group-type="rich_text_read_group" id="late-group">' +
              '<div class="editor-content">Late body</div></div>',
          );
        }
      },
    });
    const { orch, solveV3InDocument } = makeFakeOrch();
    linkWindows(hostWin, sim.win);
    const worker = attachIframeWorker(sim.win, sim.doc, {
      parent: hostWin,
      config: DEFAULT_CONFIG,
      sleepFn: sim.sleepFn,
      orchestratorFactory: () => orch,
    });
    const bridge = new FrameBridgeHost({ win: hostWin });
    try {
      const res = await bridge.call<{ outcome: string }>(
        sim.win,
        'solvePublishTask',
        { scopeMode: 'anchor', scopeAnchor: 'sec-late', taskName: '', autoSubmit: false },
        3000,
      );
      expect(res.outcome).toBe('done');
      expect(solveV3InDocument).toHaveBeenCalledTimes(1);
      expect(solveV3InDocument.mock.calls[0][0].scope?.startAnchor).toBe('sec-late');
    } finally {
      bridge.dispose();
      worker.dispose();
    }

    // 普通无切片页且锚点已存在：直接捕获，0 次 sleep
    const plainDom = new JSDOM(
      '<!doctype html><html><body><h2 id="sec-plain">Plain</h2>' +
        '<div data-ipublish-question-group-type="rich_text_read_group" id="g-p">' +
        '<div class="editor-content">plain body</div></div></body></html>',
      { url: 'https://ipub.unipus.cn/learner/course-v3/plain' },
    );
    const plainWin = plainDom.window as unknown as Window & typeof globalThis;
    linkWindows(hostWin, plainWin);
    let plainSleeps = 0;
    const plainFake = makeFakeOrch();
    const plainWorker = attachIframeWorker(plainWin, plainDom.window.document, {
      parent: hostWin,
      config: DEFAULT_CONFIG,
      sleepFn: async () => { plainSleeps += 1; },
      orchestratorFactory: () => plainFake.orch,
    });
    const plainBridge = new FrameBridgeHost({ win: hostWin });
    try {
      const plainRes = await plainBridge.call<{ outcome: string }>(
        plainWin,
        'solvePublishTask',
        { scopeMode: 'anchor', scopeAnchor: 'sec-plain', taskName: '', autoSubmit: false },
        3000,
      );
      expect(plainRes.outcome).toBe('done');
      expect(plainSleeps).toBe(0);
    } finally {
      plainBridge.dispose();
      plainWorker.dispose();
    }
  });

  it('子端 bridge 路径：切片补齐失败立即停止定位，原样上抛失败原因且不调用作答器', async () => {
    const hostDom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucontent.unipus.cn/publishpc_default/pc.html',
    });
    const hostWin = hostDom.window as unknown as Window & typeof globalThis;
    const sim = createEditorSim({ initialLoadedCount: 96, omitEditorRef: true });
    const { orch, solveV3InDocument } = makeFakeOrch();
    let sleeps = 0;
    linkWindows(hostWin, sim.win);
    const worker = attachIframeWorker(sim.win, sim.doc, {
      parent: hostWin,
      config: DEFAULT_CONFIG,
      sleepFn: async (ms) => {
        sleeps += 1;
        if (ms !== 200) throw new Error('不应进入盲目 scope 重试 sleep');
      },
      orchestratorFactory: () => orch,
    });
    const bridge = new FrameBridgeHost({ win: hostWin });
    try {
      await expect(
        bridge.call(
          sim.win,
          'solvePublishTask',
          { scopeMode: 'anchor', scopeAnchor: 'sec-late-missing', taskName: '' },
          3000,
        ),
      ).rejects.toThrow(/editorRef/);
      expect(sleeps).toBeGreaterThan(0);
      expect(sleeps).toBeLessThanOrEqual(22);
      expect(solveV3InDocument).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
      worker.dispose();
    }
  });

  it('子端 bridge 路径：切片补齐期间收到 stop 能取消当前 scope 解析并保留“已停止”', async () => {
    const hostDom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ucontent.unipus.cn/publishpc_default/pc.html',
    });
    const hostWin = hostDom.window as unknown as Window & typeof globalThis;
    const sim = createEditorSim({ initialLoadedCount: 96, appendDoesNothing: true });
    const { orch, solveV3InDocument } = makeFakeOrch();
    let sleepCalls = 0;
    linkWindows(hostWin, sim.win);
    const worker = attachIframeWorker(sim.win, sim.doc, {
      parent: hostWin,
      config: DEFAULT_CONFIG,
      sleepFn: async (ms) => {
        sleepCalls += 1;
        await sim.sleepFn(ms);
        if (sleepCalls === 1) {
          void bridge.call(sim.win, 'stop', null, 1000).catch(() => undefined);
        } else if (sleepCalls >= 2) {
          throw new Error('stop 后 scope 解析仍在继续轮询');
        }
      },
      orchestratorFactory: () => orch,
    });
    const bridge = new FrameBridgeHost({ win: hostWin });
    try {
      await expect(
        bridge.call(
          sim.win,
          'solvePublishTask',
          { scopeMode: 'anchor', scopeAnchor: 'sec-late-missing', taskName: '' },
          3000,
        ),
      ).rejects.toThrow(/已停止/);
      expect(sleepCalls).toBe(1);
      expect(solveV3InDocument).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
      worker.dispose();
    }
  });

  it('同源 AppRunner 路径：后片补齐失败或 signal 已取消时不创建作答器', async () => {
    const sim = createEditorSim({ initialLoadedCount: 96, omitEditorRef: true });
    const { orch } = makeFakeOrch();
    const factory = vi.fn(() => orch);
    const runner = new AppRunner({
      win: sim.win,
      doc: sim.doc,
      config: validateConfig(DEFAULT_CONFIG),
      sleepFn: sim.sleepFn,
      heartbeatMs: 0,
      orchestratorFactory: factory,
    });
    const solveDoc = (runner as unknown as {
      _solveV3Document: (
        doc: Document,
        win: Window | null,
        signal?: AbortSignal,
        extra?: { plan: { mode: 'anchor'; anchor: string; taskName: string } },
      ) => Promise<{ outcome: string; reason?: string }>;
    })._solveV3Document.bind(runner);
    try {
      const failed = await solveDoc(sim.doc, sim.win, undefined, {
        plan: { mode: 'anchor', anchor: 'sec-later', taskName: '' },
      });
      expect(failed.outcome).toBe('error');
      expect(failed.reason).toContain('editorRef');
      expect(factory).not.toHaveBeenCalled();

      const ac = new AbortController();
      ac.abort();
      const cancelled = await solveDoc(sim.doc, sim.win, ac.signal, {
        plan: { mode: 'anchor', anchor: 'sec-later', taskName: '' },
      });
      expect(cancelled.outcome).toBe('error');
      expect(cancelled.reason).toBe('已停止');
      expect(factory).not.toHaveBeenCalled();
    } finally {
      runner.dispose();
    }
  });
});

describe('slicedEditorContent 边界加固回归', () => {
  it('原生 loader T.current >= slices.length 但节点不足 totalNodes 时绝不 fail-open，有句柄则回退 appendSerializedNodes 补齐', async () => {
    const sim = createNativeLoaderSim({ initialLoadedCount: 4 });
    // 模拟平台 T 与渲染计数均已指向末尾，但实际只挂载了 4/12 节点
    sim.T.current = sim.slices.length;
    sim.countHook.memoizedState = sim.slices.length;
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });
    expect(res.ok).toBe(true);
    expect(res.initialLoaded).toBe(4);
    expect(res.finalLoaded).toBe(12);
    expect(sim.appendMock).toHaveBeenCalled();
  });

  it('原生 loader T.current >= slices.length 且节点不足、无 editorRef 句柄时明确 fail-closed 返回 ok:false', async () => {
    const sim = createNativeLoaderSim({ initialLoadedCount: 4, omitEditorRef: true });
    sim.T.current = sim.slices.length;
    sim.countHook.memoizedState = sim.slices.length;
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
      handleTimeoutMs: 200,
    });
    expect(res.ok).toBe(false);
    expect(res.finalLoaded).toBe(4);
    expect(res.totalNodes).toBe(12);
    expect(res.reason).toContain('节点数不足');
    expect(res.reason).toContain('editorRef');
  });

  it('原生 loader 未返回 false 但 T.current >= slices.length 且节点停滞不足 totalNodes 时不 fail-open', async () => {
    const sim = createNativeLoaderSim({ initialLoadedCount: 4, omitEditorRef: true });
    sim.T.current = sim.slices.length;
    const nonFalseLoader = function nativeLoader(): boolean {
      const ref = 'appendSerializedNodes';
      void ref;
      return true;
    };
    sim.compSlices.memoizedState = {
      memoizedState: [nonFalseLoader, []],
      next: {
        memoizedState: { slices: sim.slices, total: sim.slices.length },
        next: {
          memoizedState: sim.slices.length,
          next: { memoizedState: sim.C, next: { memoizedState: sim.T, next: null } },
        },
      },
    };
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
      handleTimeoutMs: 200,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('节点数不足');
  });

  it('并发等待同一 host 时 A 取消不影响 B；B 也取消时立即中断自身并中止底层任务', async () => {
    // 场景 1：A 取消，B 仍拿到真实补齐结果
    const sim1 = createEditorSim({ initialLoadedCount: 96, commitDelayMs: 200 });
    let releaseFirstSleep!: () => void;
    let firstSleepEntered = false;
    const sleepGate = async (ms: number): Promise<void> => {
      if (!firstSleepEntered) {
        firstSleepEntered = true;
        await new Promise<void>((resolve) => { releaseFirstSleep = resolve; });
      }
      await sim1.sleepFn(ms);
    };
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const promiseA = ensureFullSlicedEditorContent(sim1.doc, {
      signal: ctrlA.signal,
      sleepFn: sleepGate,
      now: sim1.now,
    });
    const promiseB = ensureFullSlicedEditorContent(sim1.doc, {
      signal: ctrlB.signal,
      sleepFn: sleepGate,
      now: sim1.now,
    });
    await Promise.resolve();
    ctrlA.abort();
    const resA = await promiseA;
    expect(resA).toMatchObject({ ok: false, needed: true, reason: '已停止' });
    releaseFirstSleep();
    const resB = await promiseB;
    expect(resB.ok).toBe(true);
    expect(resB.finalLoaded).toBe(195);

    // 场景 2：A、B 全部取消后底层任务被中止，不再继续轮询
    const sim2 = createEditorSim({ initialLoadedCount: 96, appendDoesNothing: true });
    let releaseGate2!: () => void;
    let sleepCount2 = 0;
    const sleepGate2 = async (ms: number): Promise<void> => {
      sleepCount2 += 1;
      if (sleepCount2 === 1) {
        await new Promise<void>((resolve) => { releaseGate2 = resolve; });
        return;
      }
      await sim2.sleepFn(ms);
    };
    const ctrl2A = new AbortController();
    const ctrl2B = new AbortController();
    const p2A = ensureFullSlicedEditorContent(sim2.doc, {
      signal: ctrl2A.signal,
      sleepFn: sleepGate2,
      now: sim2.now,
    });
    const p2B = ensureFullSlicedEditorContent(sim2.doc, {
      signal: ctrl2B.signal,
      sleepFn: sleepGate2,
      now: sim2.now,
    });
    await Promise.resolve();
    ctrl2A.abort();
    expect((await p2A).reason).toBe('已停止');
    ctrl2B.abort();
    expect((await p2B).reason).toBe('已停止');
    releaseGate2();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(sleepCount2).toBe(1);
  });

  it('多 .editor-content 场景优先选择带 __lexicalEditor 的元素，而非仅按子节点数排序', async () => {
    const sim = createEditorSim({ initialLoadedCount: 4 });
    // 给 minor-editor 填充大量子节点但不挂载 __lexicalEditor
    const minor = sim.doc.getElementById('minor-editor')!;
    for (let i = 0; i < 120; i += 1) {
      minor.appendChild(sim.doc.createElement('div'));
    }
    expect(minor.children.length).toBeGreaterThan(sim.host.children.length);
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
    });
    expect(res.ok).toBe(true);
    expect(res.initialLoaded).toBe(4);
    expect(res.finalLoaded).toBe(195);
  });

  it('timeoutMsPerSlice / pollMs / handleTimeoutMs / nativeTimeoutMs 传入 NaN 时安全兜底', async () => {
    const sim = createEditorSim({ initialLoadedCount: 96, commitDelayMs: 100 });
    const res = await ensureFullSlicedEditorContent(sim.doc, {
      sleepFn: sim.sleepFn,
      now: sim.now,
      timeoutMsPerSlice: Number.NaN,
      pollMs: Number.NaN,
      handleTimeoutMs: Number.NaN,
      nativeTimeoutMs: Number.NaN,
    });
    expect(res.ok).toBe(true);
    expect(res.finalLoaded).toBe(195);
  });
});
