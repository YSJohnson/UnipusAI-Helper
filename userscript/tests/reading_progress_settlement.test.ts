// 阅读叶子 finishNode 结算驻留与 finishNode 被动监控回归测试（纯离线，不真实等待 60 秒）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import * as sliced from '../src/solvers/slicedEditorContent';

import { DEFAULT_CONFIG } from '../src/core/config';
import { PublishTaskScope } from '../src/browser/navigator';
import { installReaderNodeMonitor } from '../src/browser/bootstrap';
import { TaskOrchestrator } from '../src/solvers/orchestrator';
import { bandContentBlocks } from '../src/solvers/readingProgress';

function createWindow(
  html: string,
  url = 'https://ipub.unipus.cn/learner/course-v3/abc',
): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
}

/** 让 JSDOM 具备真实布局探测（getBoundingClientRect 非零尺寸），并屏蔽未实现的滚动 API。 */
function enableLayout(win: Window & typeof globalThis): void {
  win.Element.prototype.getBoundingClientRect = function () {
    return new win.DOMRect(20, 40, 600, 40);
  };
  win.scrollTo = (() => undefined) as Window['scrollTo'];
  win.scrollBy = (() => undefined) as Window['scrollBy'];
}

function fakeClock(start = 0) {
  let time = start;
  return {
    now: () => time,
    sleepFn: async (ms: number) => {
      time += Math.max(0, ms);
      await Promise.resolve();
    },
    advance: (ms: number) => {
      time += ms;
    },
  };
}

const READING_HTML = `
  <div class="editor-content">
    <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-text" id="sec-text">Learning objectives</h2>
    <p data-lexical-node-type="base-paragraph" id="p-1">Objective one: understand the passage structure.</p>
    <p data-lexical-node-type="base-paragraph" id="p-2">Objective two: apply critical reading skills.</p>
    <ul data-lexical-node-type="list" id="list-1"><li data-lexical-node-type="list-item">List item leaf</li></ul>
    <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-end" id="sec-end">Warming up</h2>
  </div>
`;

/** 带模拟滚动偏移的真实矩形模型：scrollIntoView 会改变 scrollOffset，rect 反映当前视口相对位置。 */
function setupSimulatedViewport(
  win: Window & typeof globalThis,
  doc: Document,
  blockIds: string[],
  geometry: { vh: number; blockHeight: number; gap: number; startTop: number },
  now: () => number,
): {
  scrollEvents: Array<{ id: string; time: number }>;
} {
  void doc;
  let scrollOffset = 0;
  const docTopOf = (el: Element): number => {
    const idx = blockIds.indexOf(el.id);
    if (idx >= 0) return geometry.startTop + idx * (geometry.blockHeight + geometry.gap);
    if (el.id === 'sec-end' || el.id.endsWith('-end')) {
      return geometry.startTop + blockIds.length * (geometry.blockHeight + geometry.gap) + 40;
    }
    if (el.id === 'sec-text') return Math.max(0, geometry.startTop - 50);
    return 0;
  };
  win.Element.prototype.getBoundingClientRect = function () {
    const top = docTopOf(this) - scrollOffset;
    const height = this.tagName === 'P' ? geometry.blockHeight : 40;
    return new win.DOMRect(20, top, 600, height);
  };
  win.Element.prototype.getClientRects = function () {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  };
  const scrollEvents: Array<{ id: string; time: number }> = [];
  win.Element.prototype.scrollIntoView = function (arg?: boolean | ScrollIntoViewOptions) {
    const top = docTopOf(this);
    const height = this.tagName === 'P' ? geometry.blockHeight : 40;
    const block = typeof arg === 'object' && arg ? arg.block : 'start';
    if (block === 'start') scrollOffset = top;
    else if (block === 'end') scrollOffset = Math.max(0, top + height - geometry.vh);
    else scrollOffset = Math.max(0, top - Math.round((geometry.vh - height) / 2));
    scrollEvents.push({ id: this.id || '', time: now() });
  };
  win.scrollTo = (() => undefined) as Window['scrollTo'];
  win.scrollBy = (() => undefined) as Window['scrollBy'];
  return { scrollEvents };
}

async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

describe('V3 内容范围与可见性', () => {
  function section(html: string) {
    const { win, doc } = createWindow(`<div class="editor-content">
      <h2 data-lexical-node-anchor="top">Start</h2>${html}
      <h2 data-lexical-node-anchor="end">End</h2></div>`);
    enableLayout(win);
    const clock = fakeClock();
    const orch = new TaskOrchestrator({ config: DEFAULT_CONFIG, win, doc, ...clock });
    const pass = (scope = PublishTaskScope.capture(doc, 'top')) =>
      orch['_completeSectionProgressPass'](doc, scope, undefined, {
        readingDwellMs: 200, readingPollMs: 50, readingConfirmTimeoutMs: 0,
      });
    return { win, doc, orch, pass };
  }

  it('补齐失败时不解析残缺文档、不开始媒体', async () => {
    const { orch, doc } = section('<p data-lexical-node-type="paragraph">partial</p>');
    const spy = vi.spyOn(sliced, 'ensureFullSlicedEditorContent').mockResolvedValueOnce({
      ok: false, needed: true, initialLoaded: 96, finalLoaded: 96, totalNodes: 195,
      appendedNodes: 0, appendedSlices: 0, reason: '无法追加切片',
    });
    const collect = vi.spyOn(orch.v3Parser, 'collectGroups');
    const playMedia = vi.fn(async () => {});
    try {
      const result = await orch.solveV3InDocument({ doc, scope: PublishTaskScope.capture(doc, 'top'), playMedia });
      expect(result.outcome).toBe('error');
      expect(result.reason).toContain('96/195');
      expect(playMedia).not.toHaveBeenCalled();
      expect(collect).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('仅处理当前题块，不滚动、展开或统计后续章节', async () => {
    const { pass, win, doc } = section(`
      <div data-ipublish-question-group-type="rich_text_read_group" data-lexical-node-anchor="current">
        <p data-lexical-node-type="paragraph">inside</p>
      </div><details><summary>other</summary></details>
      <p data-lexical-node-type="paragraph" id="outside">outside</p>`);
    const scroll = vi.fn();
    win.scrollBy = scroll;
    win.scrollTo = scroll;
    doc.querySelector('#outside')!.scrollIntoView = scroll;
    const result = await pass(new PublishTaskScope({ startAnchor: 'current', blockOnly: true }));
    expect(result.readingBlocks).toBe(1);
    expect(result.readingFailed).toBe(false);
    expect(doc.querySelector('details')!.open).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
  });

  it.each(['zero', 'hidden', 'detached', 'clipped', 'transparent'])('%s 正文不计入连续可见', async kind => {
    const { pass, win, doc } = section('<div id="parent"><p data-lexical-node-type="paragraph">Text</p></div>');
    const parent = doc.getElementById('parent')!;
    const para = doc.querySelector('p')!;
    if (kind === 'zero') para.getBoundingClientRect = () => new win.DOMRect();
    if (kind === 'hidden') parent.style.visibility = 'hidden';
    if (kind === 'transparent') parent.style.opacity = '0';
    if (kind === 'detached') para.scrollIntoView = () => para.remove();
    if (kind === 'clipped') {
      parent.style.overflow = 'auto';
      parent.getBoundingClientRect = () => new win.DOMRect(20, 200, 600, 100);
    }
    expect((await pass()).readingFailed).toBe(true);
  });
});

describe('installReaderNodeMonitor', () => {
  it('passively counts finishNode fetch and XHR requests without double-hooking', async () => {
    const { win } = createWindow('<div></div>');
    const fetchUrls: string[] = [];
    win.fetch = (async (input: unknown) => {
      fetchUrls.push(String(input));
      return { ok: true, status: 200, json: async () => ({ code: 1 }) } as Response;
    }) as typeof fetch;

    const monitor = installReaderNodeMonitor(win)!;
    const again = installReaderNodeMonitor(win)!;
    expect(again).toBe(monitor);

    await win.fetch('https://ipub.unipus.cn/api/reader/action/finishNode', { method: 'POST' });
    await win.fetch('https://ipub.unipus.cn/api/reader/action/progress', { method: 'POST' });
    expect(fetchUrls).toHaveLength(2);
    expect(monitor.count).toBe(1);
    expect(monitor.completed).toBe(1);
    expect(monitor.inFlight).toBe(0);

    class FakeXhr {
      url = '';
      status = 200;
      listeners: Record<string, Array<() => void>> = {};
      open(_method: string, url: string): void {
        this.url = url;
      }
      addEventListener(type: string, cb: () => void): void {
        (this.listeners[type] ||= []).push(cb);
      }
      send(): void {
        queueMicrotask(() => {
          for (const cb of this.listeners.loadend ?? []) cb();
        });
      }
    }
    (win as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
    // XHR 原型在首次 install 时已挂钩；此处单独装到全新窗口验证 XHR 分支
    const xhrWin = createWindow('<div></div>').win;
    (xhrWin as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
    const xhrMonitor = installReaderNodeMonitor(xhrWin)!;
    const xhr = new FakeXhr();
    xhr.open('POST', 'https://ipub.unipus.cn/api/reader/action/finishNode');
    xhr.send();
    const other = new FakeXhr();
    other.open('POST', '/api/reader/action/other');
    other.send();
    await flushMicrotasks(6);
    expect(xhrMonitor.count).toBe(1);
    expect(xhrMonitor.completed).toBe(1);
    expect(xhrMonitor.inFlight).toBe(0);
  });

  it('fetch 同步抛错时正确回减 inFlight、累加 failed 并原样重抛', async () => {
    const { win } = createWindow('<div></div>');
    const syncError = new Error('sync fetch boom');
    win.fetch = (() => {
      throw syncError;
    }) as unknown as typeof fetch;

    const monitor = installReaderNodeMonitor(win)!;
    expect(() => {
      void win.fetch('https://ipub.unipus.cn/api/reader/action/finishNode', { method: 'POST' });
    }).toThrow(syncError);

    expect(monitor.count).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.failed).toBe(1);
    expect(monitor.completed).toBe(0);
  });

  it('XMLHttpRequest.prototype.send 同步抛错时回减 inFlight、累加 failed 且后续 loadend 不重复计数', () => {
    const { win } = createWindow('<div></div>');
    const syncError = new Error('sync xhr boom');
    class ThrowingXhr {
      url = '';
      status = 200;
      listeners: Record<string, Array<{ cb: () => void; once: boolean }>> = {};
      open(_method: string, url: string): void {
        this.url = url;
      }
      addEventListener(type: string, cb: () => void, options?: boolean | AddEventListenerOptions): void {
        const once = typeof options === 'object' && Boolean(options?.once);
        (this.listeners[type] ||= []).push({ cb, once });
      }
      removeEventListener(type: string, cb: () => void): void {
        const list = this.listeners[type];
        if (!list) return;
        this.listeners[type] = list.filter((entry) => entry.cb !== cb);
      }
      send(): void {
        throw syncError;
      }
      dispatchLoadEnd(status = 200): void {
        this.status = status;
        const list = [...(this.listeners.loadend ?? [])];
        this.listeners.loadend = (this.listeners.loadend ?? []).filter((entry) => !entry.once);
        for (const entry of list) entry.cb();
      }
    }
    (win as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = ThrowingXhr;

    const monitor = installReaderNodeMonitor(win)!;
    const xhr = new ThrowingXhr();
    xhr.open('POST', 'https://ipub.unipus.cn/api/reader/action/finishNode');
    expect(() => xhr.send()).toThrow(syncError);

    expect(monitor.count).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.failed).toBe(1);
    expect(monitor.completed).toBe(0);

    // 误触发 loadend 不得重复扣减或重复累加
    xhr.dispatchLoadEnd(200);
    expect(monitor.count).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.failed).toBe(1);
    expect(monitor.completed).toBe(0);
  });

  it('同一 XMLHttpRequest 实例复用连续发送 2 次 finishNode 时不因旧监听残留重复计数', () => {
    const { win } = createWindow('<div></div>');
    class ReusableXhr {
      url = '';
      status = 200;
      listeners: Record<string, Array<{ cb: () => void; once: boolean }>> = {};
      open(_method: string, url: string): void {
        this.url = url;
      }
      addEventListener(type: string, cb: () => void, options?: boolean | AddEventListenerOptions): void {
        const once = typeof options === 'object' && Boolean(options?.once);
        (this.listeners[type] ||= []).push({ cb, once });
      }
      removeEventListener(type: string, cb: () => void): void {
        const list = this.listeners[type];
        if (!list) return;
        this.listeners[type] = list.filter((entry) => entry.cb !== cb);
      }
      send(): void {
        // 手动触发 loadend 模拟真实复用时序
      }
      dispatchLoadEnd(status = 200): void {
        this.status = status;
        const list = [...(this.listeners.loadend ?? [])];
        this.listeners.loadend = (this.listeners.loadend ?? []).filter((entry) => !entry.once);
        for (const entry of list) entry.cb();
      }
    }
    (win as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = ReusableXhr;

    const monitor = installReaderNodeMonitor(win)!;
    const xhr = new ReusableXhr();

    xhr.open('POST', 'https://ipub.unipus.cn/api/reader/action/finishNode');
    xhr.send();
    expect(monitor.count).toBe(1);
    expect(monitor.inFlight).toBe(1);
    xhr.dispatchLoadEnd(200);
    expect(monitor.count).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.completed).toBe(1);

    xhr.open('POST', 'https://ipub.unipus.cn/api/reader/action/finishNode');
    xhr.send();
    expect(monitor.count).toBe(2);
    expect(monitor.inFlight).toBe(1);
    xhr.dispatchLoadEnd(200);
    expect(monitor.count).toBe(2);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.completed).toBe(2);
    expect(monitor.failed).toBe(0);
  });
});

describe('阅读区间 finishNode 自然结算驻留', () => {
  it('正文真实驻留达到 60s 并滚出触发结算后才交平台复核，且优先按 finishNode 监控条件等待', async () => {
    const { win, doc } = createWindow(READING_HTML);
    enableLayout(win);
    const clock = fakeClock(0);
    const scrollEvents: Array<{ id: string; time: number }> = [];
    win.Element.prototype.scrollIntoView = function () {
      scrollEvents.push({ id: this.id || '', time: clock.now() });
    };

    // 页面自身模拟：停留到 ~60s 自动发 1 个 finishNode（非脚本伪造）
    let finishNodeCalls = 0;
    let firedPageTimer = false;
    win.fetch = (async (input: unknown) => {
      if (String(input).includes('/reader/action/finishNode')) finishNodeCalls += 1;
      return { ok: true, status: 200, json: async () => ({ code: 1, success: true }) } as Response;
    }) as typeof fetch;
    const monitor = installReaderNodeMonitor(win)!;

    const sleepFn = async (ms: number) => {
      const before = clock.now();
      await clock.sleepFn(ms);
      if (!firedPageTimer && before < 60_000 && clock.now() >= 60_000) {
        firedPageTimer = true;
        void win.fetch('https://ipub.unipus.cn/api/reader/action/finishNode', { method: 'POST' });
      }
    };

    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn,
    });
    const result = await orch.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-text'),
    });

    const endScrolls = scrollEvents.filter((e) => e.id === 'sec-end');
    expect(endScrolls.length).toBeGreaterThanOrEqual(1);
    // 到达下一标题的自然滚出必须发生在平台 60s 阈值之后（而非旧版 180ms+8×600ms 短驻留）
    expect(endScrolls[0].time).toBeGreaterThanOrEqual(60_000);

    // 平台结算交复核而非本地直接判定完成
    expect(result.outcome).toBe('done');
    expect(result.platformUnconfirmed).toBe(true);

    // 脚本自身绝不伪造 finishNode：唯一一次请求来自模拟页面 60s 计时器，且已被 monitor 捕获
    expect(finishNodeCalls).toBe(1);
    expect(monitor.count).toBe(1);
    expect(monitor.completed).toBe(1);

    // 确认窗口条件等待生效：观察到 finishNode 完成并静默后提前退出，未空等满 8000ms 上限
    const totalElapsed = clock.now();
    expect(totalElapsed - endScrolls[0].time).toBeLessThan(4_000);
  });

  it('长文档全量正文块均进入视口曝光，不被旧的 24 块截断遗漏', async () => {
    const manyParagraphs = Array.from(
      { length: 32 },
      (_, i) => `<p data-lexical-node-type="base-paragraph" id="long-p-${i}">Paragraph ${i} body text</p>`,
    ).join('');
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="long-sec" id="long-sec">Long reading</h2>
        ${manyParagraphs}
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="long-end" id="long-end">Next section</h2>
      </div>
    `);
    enableLayout(win);
    const clock = fakeClock(0);
    const seen = new Set<string>();
    win.Element.prototype.scrollIntoView = function () {
      if (this.id.startsWith('long-p-')) seen.add(this.id);
    };
    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn: clock.sleepFn,
    });
    const pass = await (orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
      ) => Promise<{ readingBlocks: number; textBlocks: number; readingFailed: boolean; finishNodeObserved: boolean }>;
    })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'long-sec'));

    expect(pass.textBlocks).toBe(32);
    expect(pass.readingBlocks).toBe(32);
    expect(pass.readingFailed).toBe(false);
    for (let i = 0; i < 32; i += 1) expect(seen.has(`long-p-${i}`)).toBe(true);
  });

  it('短驻留中断（未到 60s 结算阈值）失败关闭，不交平台复核', async () => {
    const makeInterruptedOrch = (win: Window & typeof globalThis, doc: Document, clock: ReturnType<typeof fakeClock>) => {
      let inDwell = false;
      let dwellSlept = 0;
      const sleepFn = async (ms: number) => {
        if (inDwell) {
          if (dwellSlept >= 4_000) throw new Error('timer interrupted at short dwell');
          dwellSlept += ms;
        }
        await clock.sleepFn(ms);
      };
      const orch = new TaskOrchestrator({
        config: DEFAULT_CONFIG,
        win,
        doc,
        now: clock.now,
        sleepFn,
        log: (msg) => {
          if (msg.includes('批正文驻留')) inDwell = true;
        },
      });
      return { orch, getDwellSlept: () => dwellSlept };
    };

    const first = createWindow(READING_HTML);
    enableLayout(first.win);
    const clock1 = fakeClock(0);
    let endScrolled = false;
    first.doc.getElementById('sec-end')!.scrollIntoView = () => {
      endScrolled = true;
    };
    const h1 = makeInterruptedOrch(first.win, first.doc, clock1);
    const pass = await (h1.orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
      ) => Promise<{ readingFailed: boolean }>;
    })._completeSectionProgressPass(first.doc, PublishTaskScope.capture(first.doc, 'sec-text'));
    expect(pass.readingFailed).toBe(true);
    expect(h1.getDwellSlept()).toBeLessThan(60_000);
    expect(endScrolled).toBe(false);

    // solveV3InDocument 同样不能把短驻留包装成 done / platformUnconfirmed 交平台确认
    const second = createWindow(READING_HTML);
    enableLayout(second.win);
    const clock2 = fakeClock(0);
    second.doc.getElementById('sec-end')!.scrollIntoView = () => {
      endScrolled = true;
    };
    const h2 = makeInterruptedOrch(second.win, second.doc, clock2);
    const res = await h2.orch.solveV3InDocument({
      doc: second.doc,
      win: second.win,
      scope: PublishTaskScope.capture(second.doc, 'sec-text'),
    });
    expect(h2.getDwellSlept()).toBeGreaterThan(0);
    expect(h2.getDwellSlept()).toBeLessThan(60_000);
    expect(res.outcome).toBe('error');
    expect(res.platformUnconfirmed).toBeFalsy();
    expect(res.reason).toContain('阅读');
    expect(endScrolled).toBe(false);
  });

  it('同一视口的 3 个正文块合为 1 批：dwell 期间零 scrollIntoView/零滚动切换，每块连续可见 >=60s', async () => {
    const blockIds = ['b1', 'b2', 'b3'];
    const html = `
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-text" id="sec-text">Speaking skill</h2>
        <p data-lexical-node-type="base-paragraph" id="b1">Paragraph body one.</p>
        <p data-lexical-node-type="base-paragraph" id="b2">Paragraph body two.</p>
        <p data-lexical-node-type="base-paragraph" id="b3">Paragraph body three.</p>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-end" id="sec-end">Warming up</h2>
      </div>
    `;
    const { win, doc } = createWindow(html);
    win.innerHeight = 320;
    const clock = fakeClock(0);
    const sim = setupSimulatedViewport(win, doc, blockIds, {
      vh: 320,
      blockHeight: 40,
      gap: 10,
      startTop: 60,
    }, clock.now);

    const cont = new Map<string, number>(blockIds.map((id) => [id, 0]));
    const maxCont = new Map<string, number>(blockIds.map((id) => [id, 0]));
    const sleepFn = async (ms: number) => {
      await clock.sleepFn(ms);
      for (const id of blockIds) {
        const r = doc.getElementById(id)!.getBoundingClientRect();
        const overlap = Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0);
        const next = overlap >= 24 ? (cont.get(id) ?? 0) + ms : 0;
        cont.set(id, next);
        maxCont.set(id, Math.max(maxCont.get(id) ?? 0, next));
      }
    };

    const batchLogs: string[] = [];
    let batch1Time = 0;
    let scrollCountAtBatch1 = 0;
    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn,
      log: (msg) => {
        if (msg.includes('批正文驻留')) {
          if (!batchLogs.length) {
            batch1Time = clock.now();
            scrollCountAtBatch1 = sim.scrollEvents.length;
          }
          batchLogs.push(msg);
        }
      },
    });

    const pass = await (orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
      ) => Promise<{ readingFailed: boolean; readingBlocks: number }>;
    })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'sec-text'));

    expect(pass.readingFailed).toBe(false);
    expect(pass.readingBlocks).toBe(3);
    expect(batchLogs).toHaveLength(1);
    expect(batchLogs[0]).toContain('本批 3 块');

    const endScrolls = sim.scrollEvents.filter((e) => e.id === 'sec-end');
    const endScrollTime = endScrolls[endScrolls.length - 1].time;
    // dwell 开始（批次定位完成之后）直到滚出 end 结算前，不允许任何 scrollIntoView
    const scrollsDuringDwell = sim.scrollEvents.slice(scrollCountAtBatch1).filter(
      (e) => e.time < endScrollTime,
    );
    expect(scrollsDuringDwell).toEqual([]);

    // 每块独立连续可见时间 >= 62s（也 >= 平台 60s 阈值），且总耗时只是 1 批而非 3×62s
    for (const id of blockIds) expect(maxCont.get(id)).toBeGreaterThanOrEqual(62_000);
    expect(endScrollTime - batch1Time).toBeGreaterThanOrEqual(62_000);
    expect(endScrollTime - batch1Time).toBeLessThan(75_000);
  });

  it('多视口分页（4 块每屏 2 块）：先静止驻留前 2 块 >=62s，再滚动定位后 2 块静止驻留 >=62s，无 6s 轮换', async () => {
    const blockIds = ['b1', 'b2', 'b3', 'b4'];
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-text" id="sec-text">Step-by-step guide</h2>
        <p data-lexical-node-type="base-paragraph" id="b1">Step body one.</p>
        <p data-lexical-node-type="base-paragraph" id="b2">Step body two.</p>
        <p data-lexical-node-type="base-paragraph" id="b3">Step body three.</p>
        <p data-lexical-node-type="base-paragraph" id="b4">Step body four.</p>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-end" id="sec-end">Next</h2>
      </div>
    `);
    win.innerHeight = 200;
    const clock = fakeClock(0);
    const sim = setupSimulatedViewport(win, doc, blockIds, {
      vh: 200,
      blockHeight: 60,
      gap: 20,
      startTop: 20,
    }, clock.now);

    const cont = new Map<string, number>(blockIds.map((id) => [id, 0]));
    const maxCont = new Map<string, number>(blockIds.map((id) => [id, 0]));
    const sleepFn = async (ms: number) => {
      await clock.sleepFn(ms);
      for (const id of blockIds) {
        const r = doc.getElementById(id)!.getBoundingClientRect();
        const overlap = Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0);
        const next = overlap >= 24 ? (cont.get(id) ?? 0) + ms : 0;
        cont.set(id, next);
        maxCont.set(id, Math.max(maxCont.get(id) ?? 0, next));
      }
    };

    const batchLogs: Array<{ msg: string; time: number }> = [];
    let scrollCountAtBatch1 = 0;
    let scrollCountAtBatch2 = 0;
    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn,
      log: (msg) => {
        if (msg.includes('批正文驻留')) {
          if (!batchLogs.length) scrollCountAtBatch1 = sim.scrollEvents.length;
          else if (batchLogs.length === 1) scrollCountAtBatch2 = sim.scrollEvents.length;
          batchLogs.push({ msg, time: clock.now() });
        }
      },
    });
    const pass = await (orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
      ) => Promise<{ readingFailed: boolean; readingBlocks: number }>;
    })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'sec-text'));

    expect(pass.readingFailed).toBe(false);
    expect(batchLogs).toHaveLength(2);
    expect(batchLogs[0].msg).toContain('本批 2 块');
    expect(batchLogs[1].msg).toContain('本批 2 块');

    const t1 = batchLogs[0].time;
    const t2 = batchLogs[1].time;
    const endScrollIdx = sim.scrollEvents.length - 1;
    const endScrollTime = sim.scrollEvents[endScrollIdx].time;
    expect(sim.scrollEvents[endScrollIdx].id).toBe('sec-end');

    // 两批各自连续驻留 >=62s（总驻留约 2×62s，而非 4×62s 或按 6s 轮换）
    expect(t2 - t1).toBeGreaterThanOrEqual(62_000);
    expect(t2 - t1).toBeLessThan(75_000);
    expect(endScrollTime - t2).toBeGreaterThanOrEqual(62_000);
    expect(endScrollTime - t2).toBeLessThan(75_000);

    // 两批之间只有批次 2 定位的那 1 次滚动；两批各自驻留窗口内 0 次滚动
    const betweenBatches = sim.scrollEvents.slice(scrollCountAtBatch1, scrollCountAtBatch2);
    expect(betweenBatches).toHaveLength(1);
    expect(betweenBatches[0].time - t1).toBeGreaterThanOrEqual(62_000);
    expect(sim.scrollEvents.slice(scrollCountAtBatch2, endScrollIdx)).toEqual([]);

    for (const id of blockIds) expect(maxCont.get(id)).toBeGreaterThanOrEqual(62_000);
  });

  it('支持注入短 readingDwellMs：每批连续可见达到注入值后即进入下一批或结算', async () => {
    const blockIds = ['b1', 'b2', 'b3'];
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-text" id="sec-text">Custom</h2>
        <p data-lexical-node-type="base-paragraph" id="b1">Short dwell one.</p>
        <p data-lexical-node-type="base-paragraph" id="b2">Short dwell two.</p>
        <p data-lexical-node-type="base-paragraph" id="b3">Short dwell three.</p>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-end" id="sec-end">Next</h2>
      </div>
    `);
    win.innerHeight = 320;
    const clock = fakeClock(0);
    const sim = setupSimulatedViewport(win, doc, blockIds, {
      vh: 320,
      blockHeight: 40,
      gap: 10,
      startTop: 60,
    }, clock.now);
    let batch1Time = -1;
    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn: clock.sleepFn,
      log: (msg) => {
        if (msg.includes('批正文驻留') && batch1Time < 0) batch1Time = clock.now();
      },
    });
    const pass = await (orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
        signal?: AbortSignal,
        options?: { readingDwellMs?: number; readingPollMs?: number },
      ) => Promise<{ readingFailed: boolean }>;
    })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'sec-text'), undefined, {
      readingDwellMs: 1_500,
      readingPollMs: 100,
    });
    expect(pass.readingFailed).toBe(false);
    const endScrollTime = sim.scrollEvents.filter((e) => e.id === 'sec-end').slice(-1)[0].time;
    // 单批 dwell 1.5s 后即触发滚出 end 结算（不含后续确认窗口），远短于默认 62s
    expect(endScrollTime - batch1Time).toBeGreaterThanOrEqual(1_500);
    expect(endScrollTime - batch1Time).toBeLessThan(4_000);
  });

  it('取消驻留时及时退出（真实定时器下不等满分片也不等 60s）', async () => {
    const { win, doc } = createWindow(READING_HTML);
    enableLayout(win);
    let endScrolled = false;
    doc.getElementById('sec-end')!.scrollIntoView = () => {
      endScrolled = true;
    };
    const controller = new AbortController();
    const startReal = Date.now();
    const timer = setTimeout(() => controller.abort(), 60);
    try {
      const orch = new TaskOrchestrator({
        config: DEFAULT_CONFIG,
        win,
        doc,
        sleepFn: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      });
      const res = await orch.solveV3InDocument({
        doc,
        win,
        scope: PublishTaskScope.capture(doc, 'sec-text'),
        signal: controller.signal,
      });
      const realElapsed = Date.now() - startReal;
      expect(realElapsed).toBeLessThan(3_000);
      expect(res.outcome).toBe('error');
      expect(res.reason).toBe('已停止');
      expect(res.platformUnconfirmed).toBeFalsy();
      expect(endScrolled).toBe(false);
    } finally {
      clearTimeout(timer);
    }
  });

  it('取消信号触发后驻留轮询立即中止，不进入结算与确认窗口', async () => {
    const { win, doc } = createWindow(READING_HTML);
    enableLayout(win);
    const clock = fakeClock(0);
    const controller = new AbortController();
    let endScrolled = false;
    doc.getElementById('sec-end')!.scrollIntoView = () => {
      endScrolled = true;
    };
    const sleepFn = async (ms: number) => {
      await clock.sleepFn(ms);
      if (clock.now() >= 3_000) controller.abort();
    };
    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn,
    });
    const res = await orch.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-text'),
      signal: controller.signal,
    });
    expect(res.outcome).toBe('error');
    expect(res.reason).toBe('已停止');
    expect(clock.now()).toBeLessThan(10_000);
    expect(endScrolled).toBe(false);
  });

  it('无正文（仅标题或空段落）不进入长等待；无正文题组尾段也不额外加 60s', async () => {
    for (const inner of [
      '',
      '<p data-lexical-node-type="base-paragraph" id="empty-p">   </p>',
    ]) {
      const { win, doc } = createWindow(`
        <div class="editor-content">
          <h2 data-lexical-node-type="heading" data-lexical-node-anchor="empty-sec" id="empty-sec">Empty section</h2>
          ${inner}
          <h2 data-lexical-node-type="heading" data-lexical-node-anchor="empty-end" id="empty-end">Next</h2>
        </div>
      `);
      enableLayout(win);
      const clock = fakeClock(0);
      let totalSleptMs = 0;
      const sleepFn = async (ms: number) => {
        totalSleptMs += ms;
        await clock.sleepFn(ms);
      };
      const orch = new TaskOrchestrator({
        config: DEFAULT_CONFIG,
        win,
        doc,
        now: clock.now,
        sleepFn,
      });
      const pass = await (orch as unknown as {
        _completeSectionProgressPass: (
          d: Document,
          s: PublishTaskScope,
          signal?: AbortSignal,
        ) => Promise<{ readingBlocks: number; readingFailed: boolean }>;
      })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'empty-sec'));
      expect(pass.readingBlocks).toBe(0);
      expect(pass.readingFailed).toBe(false);
      expect(totalSleptMs).toBeLessThan(15_000);
    }
  });

  it('ReaderNodeMonitor.reset() 隔离旧轮次 in-flight 请求（fetch/XHR）且 fetch hook 幂等防叠层', async () => {
    const { win } = createWindow('<div></div>');
    let resolveFetch!: (res: Response) => void;
    const rawFetch = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    win.fetch = rawFetch as unknown as typeof fetch;

    class PendingXhr {
      url = '';
      status = 200;
      listeners: Record<string, Array<() => void>> = {};
      open(_method: string, url: string): void { this.url = url; }
      addEventListener(type: string, cb: () => void): void { (this.listeners[type] ||= []).push(cb); }
      send(): void { pendingXhrs.push(this); }
      complete(status = 200): void {
        this.status = status;
        for (const cb of this.listeners.loadend ?? []) cb();
      }
    }
    const pendingXhrs: PendingXhr[] = [];
    (win as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = PendingXhr;

    const monitor = installReaderNodeMonitor(win)!;
    const wrappedFetch = win.fetch;
    expect((wrappedFetch as unknown as { __unipusReaderNodeHooked?: boolean }).__unipusReaderNodeHooked).toBe(true);
    expect(installReaderNodeMonitor(win)).toBe(monitor);
    expect(win.fetch).toBe(wrappedFetch);

    // 旧轮次发起 fetch 与 XHR
    const oldFetch = win.fetch('https://ipub.unipus.cn/api/reader/action/finishNode', { method: 'POST' });
    const oldXhr = new PendingXhr();
    oldXhr.open('POST', 'https://ipub.unipus.cn/api/reader/action/finishNode');
    oldXhr.send();
    expect(monitor.count).toBe(2);
    expect(monitor.inFlight).toBe(2);

    // 切换轮次并 reset()
    monitor.reset();
    expect(monitor.count).toBe(0);
    expect(monitor.completed).toBe(0);
    expect(monitor.failed).toBe(0);
    expect(monitor.inFlight).toBe(0);

    // 旧轮次请求在 reset() 后才结束：绝不污染新一轮计数
    resolveFetch({ ok: true, status: 200 } as Response);
    await oldFetch;
    oldXhr.complete(200);
    expect(monitor.count).toBe(0);
    expect(monitor.completed).toBe(0);
    expect(monitor.failed).toBe(0);
    expect(monitor.inFlight).toBe(0);

    // 新一轮请求正常计数
    const newFetch = win.fetch('https://ipub.unipus.cn/api/reader/action/finishNode', { method: 'POST' });
    expect(monitor.count).toBe(1);
    expect(monitor.inFlight).toBe(1);
    resolveFetch({ ok: true, status: 200 } as Response);
    await newFetch;
    expect(monitor.count).toBe(1);
    expect(monitor.completed).toBe(1);
    expect(monitor.inFlight).toBe(0);
  });

  it('readingPollMs >= 2000 时 mousemove 仍按显式时间戳节流而不误用取模高频派发', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-mm" id="sec-mm">Reading</h2>
        <p data-lexical-node-type="base-paragraph" id="mm-1">Paragraph content for mousemove throttle test.</p>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-mm-end" id="sec-mm-end">Next</h2>
      </div>
    `);
    const clock = fakeClock(0);
    setupSimulatedViewport(win, doc, ['mm-1'], { vh: 800, blockHeight: 60, gap: 20, startTop: 100 }, clock.now);
    const p1 = doc.getElementById('mm-1')!;
    const dwellMoveTimes: number[] = [];
    let inDwellPhase = false;
    p1.addEventListener('mousemove', () => {
      if (inDwellPhase) dwellMoveTimes.push(clock.now());
    });
    const origSleep = clock.sleepFn;
    let totalSleeps = 0;
    const sleepFn = async (ms: number): Promise<void> => {
      totalSleeps += 1;
      // 曝光 1 次 (180ms) + 初始 8 次 (600ms) = 第 9 次后进入驻留循环
      if (ms >= 2000) inDwellPhase = true;
      await origSleep(ms);
    };
    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn,
    });
    const pass = await (orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
        signal?: AbortSignal,
        opts?: { readingDwellMs?: number; readingPollMs?: number; readingConfirmTimeoutMs?: number },
      ) => Promise<{ readingFailed: boolean }>;
    })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'sec-mm'), undefined, {
      readingDwellMs: 10_000,
      readingPollMs: 2_500,
      readingConfirmTimeoutMs: 500,
    });
    expect(pass.readingFailed).toBe(false);
    expect(totalSleeps).toBeGreaterThan(0);
    // 驻留 10000ms、poll 2500ms：进入后至少间隔 2000ms 才再次派发
    for (let i = 1; i < dwellMoveTimes.length; i += 1) {
      expect(dwellMoveTimes[i] - dwellMoveTimes[i - 1]).toBeGreaterThanOrEqual(2000);
    }
    expect(dwellMoveTimes.length).toBeLessThanOrEqual(4);
  });

  it('bandContentBlocks 逐条识别 listitem 与 blockquote，不被外层 ul 吞并', () => {
    const { doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-list" id="sec-list">Viewing skill</h2>
        <ul data-lexical-node-type="list" id="ul-1">
          <li data-lexical-node-type="listitem" id="li-1">Take the concept of "regulating emotions" seriously.</li>
          <li data-lexical-node-type="listitem" id="li-2">You can apply this skill in any learning situation.</li>
        </ul>
        <ul data-lexical-node-type="list" id="ul-2">
          <li id="li-plain">Plain list item without node-type attr.</li>
        </ul>
        <blockquote data-lexical-node-type="quote" id="bq-1">
          <p data-lexical-node-type="paragraph" id="bq-p">Quoted paragraph inside blockquote.</p>
        </blockquote>
        <div data-lexical-node-type="highlight-block" id="hl-1">
          <p data-lexical-node-type="paragraph" id="hl-p">Highlighted paragraph.</p>
        </div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-list-end" id="sec-list-end">Next</h2>
      </div>
    `);
    const blocks = bandContentBlocks(doc, PublishTaskScope.capture(doc, 'sec-list'));
    expect(blocks.map((el) => el.id)).toEqual(['li-1', 'li-2', 'li-plain', 'bq-1', 'hl-1']);
  });

  it('bandContentBlocks 识别叶子 info-card 且不折叠包裹多段落的 layout 容器', () => {
    const { doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-award" id="sec-award">Award-winning speeches</h2>
        <div data-lexical-node-type="layout" id="layout-outer">
          <p data-lexical-node-type="paragraph" id="p-a">Speech paragraph A.</p>
          <p data-lexical-node-type="paragraph" id="p-b">Speech paragraph B.</p>
        </div>
        <div data-lexical-node-type="info-card" id="card-1">
          <span data-lexical-node-type="text">选手姓名：AVENDANOLIAYING（巴拿马）</span>
        </div>
        <div data-lexical-node-type="info-card" id="card-2">
          <span data-lexical-node-type="text">获奖情况：2025“外研社・国才杯”</span>
        </div>
        <div data-lexical-node-type="card-group" id="group-wrap">
          <div data-lexical-node-type="callout" id="callout-1">Inner callout leaf</div>
          <div data-lexical-node-type="callout" id="callout-2">Second callout leaf</div>
        </div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-award-end" id="sec-award-end">Next</h2>
      </div>
    `);
    const blocks = bandContentBlocks(doc, PublishTaskScope.capture(doc, 'sec-award'));
    expect(blocks.map((el) => el.id)).toEqual(['p-a', 'p-b', 'card-1', 'card-2', 'callout-1', 'callout-2']);
  });

  it('bandContentBlocks 排除标题、anchor span 与非 rich_text_read_group 题组节点', () => {
    const { doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-filter" id="sec-filter">Section</h2>
        <h3 data-lexical-node-type="heading" id="sub-h">Subheading</h3>
        <h4 data-lexical-node-type="custom-title" id="h4-custom">Custom Heading</h4>
        <span data-lexical-node-type="anchor" id="anc-1">anchor</span>
        <span data-lexical-node-type="text" id="txt-1">inline text</span>
        <div data-lexical-node-type="media" id="media-1">media placeholder</div>
        <div data-lexical-node-type="video" id="video-1">video placeholder</div>
        <div data-lexical-node-type="collapsible-head" id="ch-1">head</div>
        <div data-lexical-node-type="collapsible-container" id="cc-1">
          <div data-lexical-node-type="collapsible-content" id="cc-body">
            <p data-lexical-node-type="paragraph" id="inside-cc">Inside collapsible</p>
          </div>
        </div>
        <div data-ipublish-question-group-type="single_choice">
          <p data-lexical-node-type="paragraph" id="q-p">Question text</p>
          <div data-lexical-node-type="info-card" id="q-card">Question card</div>
        </div>
        <div data-ipublish-question-group-type="rich_text_read_group">
          <p data-lexical-node-type="paragraph" id="read-p">Allowed read group text</p>
        </div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-filter-end" id="sec-filter-end">Next</h2>
      </div>
    `);
    const blocks = bandContentBlocks(doc, PublishTaskScope.capture(doc, 'sec-filter'));
    expect(blocks.map((el) => el.id)).toEqual(['inside-cc', 'read-p']);
  });

  it('尾段位于 overflow scroller 且触底仍在视口内时，反向滚动 scroller 并派发 scroll 事件触发 finishNode', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-scroller" id="scroller" style="overflow-y: auto;">
        <div class="editor-content">
          <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-tail" id="sec-tail">Self-reflection</h2>
          <p data-lexical-node-type="base-paragraph" id="tail-p">Reflect on what you have learned in this unit.</p>
        </div>
      </div>
    `);
    win.innerHeight = 600;
    const scroller = doc.getElementById('scroller')!;
    const tailP = doc.getElementById('tail-p')!;
    let scrollTop = 900;
    const maxTop = 900;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1500, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(maxTop, Number(v)));
      },
      configurable: true,
    });
    const rectFor = (el: Element): DOMRect => {
      if (el === scroller) return new win.DOMRect(0, 0, 800, 600);
      // 块在内容坐标 1300..1360：触底(scrollTop=900)时位于视口 400..460（可见）；回滚后位于视口下方（离开视口）
      const docTop = el === tailP ? 1300 : 1240;
      return new win.DOMRect(20, docTop - scrollTop, 600, 60);
    };
    win.Element.prototype.getBoundingClientRect = function () {
      return rectFor(this);
    };
    win.Element.prototype.scrollIntoView = function () {
      // 模拟浏览器：尾段已在视口内且 scroller 已触底，scrollIntoView 无法继续推进 scrollTop
      scrollTop = maxTop;
    };

    const clock = fakeClock(0);
    let finishNodeCalls = 0;
    const scrollerScrollTops: number[] = [];
    win.fetch = (async (input: unknown) => {
      if (String(input).includes('/reader/action/finishNode')) finishNodeCalls += 1;
      return { ok: true, status: 200, json: async () => ({ code: 1, success: true }) } as Response;
    }) as typeof fetch;
    const monitor = installReaderNodeMonitor(win)!;
    scroller.addEventListener('scroll', () => {
      scrollerScrollTops.push(scrollTop);
      if (scrollTop < maxTop && finishNodeCalls === 0) {
        void win.fetch('https://ipub.unipus.cn/api/reader/action/finishNode', { method: 'POST' });
      }
    });

    const orch = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      now: clock.now,
      sleepFn: clock.sleepFn,
    });
    const pass = await (orch as unknown as {
      _completeSectionProgressPass: (
        d: Document,
        s: PublishTaskScope,
        signal?: AbortSignal,
        opts?: { readingDwellMs?: number; readingPollMs?: number; readingConfirmTimeoutMs?: number },
      ) => Promise<{ readingBlocks: number; readingFailed: boolean; finishNodeObserved: boolean }>;
    })._completeSectionProgressPass(doc, PublishTaskScope.capture(doc, 'sec-tail'), undefined, {
      readingDwellMs: 2_000,
      readingPollMs: 500,
      readingConfirmTimeoutMs: 8_000,
    });

    expect(pass.readingBlocks).toBe(1);
    expect(pass.readingFailed).toBe(false);
    expect(pass.finishNodeObserved).toBe(true);
    expect(finishNodeCalls).toBe(1);
    expect(monitor.completed).toBe(1);
    // 已触底且仍在视口内 → 必须反向向上滚离
    expect(scrollerScrollTops.length).toBeGreaterThanOrEqual(1);
    expect(scrollerScrollTops[scrollerScrollTops.length - 1]).toBeLessThan(maxTop);
    // 观察到 finishNode 后提前结束 8s 确认窗口（未空等满 8000ms）
    expect(clock.now()).toBeLessThan(13_000);
  });
});
