// 视频懒挂载 React 状态兜底 + 播放倍速维持/保守超时回归测试（纯离线 fake clock，0 真实等待）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '../src/core/config';
import { formatMediaHitDiag, mediaCompletedMark } from '../src/solvers/mediaActivation';
import { activateViewportVideoComponent, TaskOrchestrator } from '../src/solvers/orchestrator';

function createWindow(html: string): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: 'https://ipub.unipus.cn/learner/course-v3/video',
  });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
}

function cfg(extra: Record<string, unknown> = {}) {
  return { ...DEFAULT_CONFIG, video_playback_rate: 2, ...extra };
}

interface MockVideo {
  video: HTMLVideoElement;
  state: {
    rate: number;
    time: number;
    ended: boolean;
    playing: boolean;
    playCalls: number;
    desiredAssignments: number;
  };
}

function mockVideo(
  doc: Document,
  id: string,
  duration: number,
  behavior?: { resetRateToOneOnPlay?: boolean; rejectFirstPlay?: boolean },
): MockVideo {
  const video = doc.createElement('video') as HTMLVideoElement;
  video.id = id;
  const state = {
    rate: 1,
    time: 0,
    ended: false,
    playing: false,
    playCalls: 0,
    desiredAssignments: 0,
  };
  Object.defineProperty(video, 'playbackRate', {
    configurable: true,
    get: () => state.rate,
    set: (v: number) => {
      state.rate = v;
      if (v > 1.05) state.desiredAssignments += 1;
    },
  });
  Object.defineProperty(video, 'duration', { configurable: true, get: () => duration });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => state.time,
    set: (v: number) => { state.time = v; },
  });
  Object.defineProperty(video, 'ended', { configurable: true, get: () => state.ended });
  Object.defineProperty(video, 'paused', { configurable: true, get: () => !state.playing });
  video.play = vi.fn(() => {
    state.playCalls += 1;
    if (behavior?.rejectFirstPlay && state.playCalls === 1) {
      state.playing = false;
      return Promise.reject(new Error('NotAllowedError: autoplay blocked'));
    }
    state.playing = true;
    if (behavior?.resetRateToOneOnPlay) state.rate = 1;
    return Promise.resolve();
  }) as HTMLMediaElement['play'];
  video.pause = vi.fn(() => {
    state.playing = false;
  }) as HTMLMediaElement['pause'];
  video.muted = true;
  return { video, state };
}

interface LazyFiberOpts {
  hookValue?: boolean;
  onDispatch?: (value: unknown) => void;
  omitDisplayName?: boolean;
  otherComponent?: boolean;
  brokenHooks?: boolean;
}

function attachLazyFiber(target: Element, opts: LazyFiberOpts = {}) {
  const hook1: { memoizedState: unknown; queue: unknown; next: unknown } = opts.brokenHooks
    ? { memoizedState: { current: 'effect' }, queue: null, next: null }
    : {
        memoizedState: opts.hookValue ?? false,
        queue: null,
        next: { memoizedState: { tag: 4 }, next: null },
      };
  const dispatch = vi.fn((value: unknown) => {
    if (value === true) hook1.memoizedState = true;
    if (value === true && opts.onDispatch) opts.onDispatch(value);
  });
  if (!opts.brokenHooks) hook1.queue = { dispatch };
  const hook0 = { memoizedState: { current: null }, queue: null, next: hook1 as unknown };
  const typeObj: Record<string, unknown> = opts.omitDisplayName
    ? { render: function renderFn() {} }
    : {
        displayName: opts.otherComponent ? 'UnrelatedCard' : 'IAdaptiveVideo',
        render: Object.assign(function renderFn() {}, {
          displayName: opts.otherComponent ? 'UnrelatedCard' : 'IAdaptiveVideo',
        }),
      };
  const fiber = {
    tag: 11,
    type: typeObj,
    memoizedProps: opts.otherComponent
      ? { title: 'other' }
      : { loadStrategy: 'viewport', src: 'https://cdn/video.mp4', poster: 'https://cdn/poster.jpg' },
    memoizedState: hook0,
    return: null,
  };
  const domFiber = { tag: 5, memoizedProps: {}, memoizedState: null, return: fiber };
  (target as unknown as Record<string, unknown>).__reactFiber$videoTest = domFiber;
  return { fiber, dispatch };
}

function makeOrchestrator(
  win: Window & typeof globalThis,
  doc: Document,
  clock: { now: () => number; sleepFn: (ms: number) => Promise<void> },
  logs: string[] = [],
  configExtra: Record<string, unknown> = {},
) {
  return new TaskOrchestrator({
    config: cfg(configExtra),
    win,
    doc,
    now: clock.now,
    sleepFn: clock.sleepFn,
    log: (m) => logs.push(m),
  });
}

function fakeTimerQueue() {
  let time = 0;
  const tasks: Array<{ at: number; fn: () => void }> = [];
  const tick = (ms: number): void => {
    time += Math.max(0, ms);
    const due = tasks.filter((t) => t.at <= time).sort((a, b) => a.at - b.at);
    for (const t of due) {
      const idx = tasks.indexOf(t);
      if (idx >= 0) tasks.splice(idx, 1);
      t.fn();
    }
  };
  return {
    now: () => time,
    sleepFn: async (ms: number) => {
      tick(ms);
      await Promise.resolve();
    },
    schedule: (delayMs: number, fn: () => void) => tasks.push({ at: time + delayMs, fn }),
  };
}

type OrchPrivate = {
  _ensureMediaElement: (
    wrapper: Element,
    isVideo: boolean,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) => Promise<HTMLMediaElement | null>;
  _playTaskMedia: (
    doc: Document,
    scope?: unknown,
    signal?: AbortSignal,
    options?: { mediaTimeoutMs?: number; mediaPollMs?: number },
  ) => Promise<number | null>;
  _playMediaElement: (
    element: HTMLMediaElement,
    signal?: AbortSignal,
    options?: { mediaTimeoutMs?: number; mediaPollMs?: number },
    wrapper?: Element | null,
  ) => Promise<boolean>;
};

describe('根因 1：IAdaptiveVideo viewport 懒挂载 React 状态兜底', () => {
  it('a) 点击不挂载的懒加载视频：兜底调用页面 hook1 dispatch(true)，React.lazy 延迟挂载后 _ensureMediaElement 成功且只 dispatch 一次', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="w1">
        <div class="i-adaptive-video_container"><img class="i-adaptive-video_poster" alt="poster" /></div>
      </div>
    `);
    const wrapper = doc.getElementById('w1')!;
    const container = wrapper.querySelector('.i-adaptive-video_container')!;
    const timer = fakeTimerQueue();
    let mounted: MockVideo | null = null;
    const { dispatch } = attachLazyFiber(container, {
      onDispatch: (val) => {
        expect(val).toBe(true);
        // 模拟页面 React.lazy 在状态激活后 ~600ms 才挂载播放器（不是立即同步出现）
        timer.schedule(600, () => {
          if (mounted) return;
          mounted = mockVideo(doc, 'lazy-vid', 10);
          wrapper.appendChild(mounted.video);
        });
      },
    });
    const logs: string[] = [];
    const orch = makeOrchestrator(win, doc, timer, logs) as unknown as OrchPrivate;
    const el = await orch._ensureMediaElement(wrapper, true, undefined, 3000);

    expect(el).not.toBeNull();
    expect(el?.id).toBe('lazy-vid');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toBe(true);
    expect(logs.filter((m) => m.includes('IAdaptiveVideo 状态激活'))).toHaveLength(1);
  });

  it('b) IO 正常已出现 video 时不调用 dispatch；state 已 true 时不重复 dispatch 且 helper 返回 alreadyActive', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="w-mounted"><div class="i-adaptive-video_container"></div><video id="already"></video></div>
      <div data-lexical-node-type="insert-video" id="w-io"><div class="i-adaptive-video_container"></div></div>
    `);
    const wMounted = doc.getElementById('w-mounted')!;
    Object.defineProperty(doc.getElementById('already') as HTMLVideoElement, 'readyState', {
      configurable: true,
      get: () => 4,
    });
    const c1 = attachLazyFiber(wMounted.querySelector('.i-adaptive-video_container')!, { hookValue: false });
    const timer = fakeTimerQueue();
    const logs: string[] = [];
    const orch = makeOrchestrator(win, doc, timer, logs) as unknown as OrchPrivate;

    const m1 = await orch._ensureMediaElement(wMounted, true, undefined, 1500);
    expect(m1?.id).toBe('already');
    expect(c1.dispatch).not.toHaveBeenCalled();

    const wIo = doc.getElementById('w-io')!;
    const container2 = wIo.querySelector('.i-adaptive-video_container')!;
    const c2 = attachLazyFiber(container2, {
      hookValue: true,
      onDispatch: () => undefined,
    });
    // IO 已触发 true，但 lazy 组件还在加载：模拟 700ms 后页面自身挂载 video
    timer.schedule(700, () => {
      const v = mockVideo(doc, 'io-vid', 5);
      wIo.appendChild(v.video);
    });
    const direct = activateViewportVideoComponent(wIo);
    expect(direct).toMatchObject({ found: true, activated: false, alreadyActive: true });
    expect(c2.dispatch).not.toHaveBeenCalled();
    const m2 = await orch._ensureMediaElement(wIo, true, undefined, 2500);
    expect(m2?.id).toBe('io-vid');
    expect(c2.dispatch).not.toHaveBeenCalled();
    expect(logs.filter((m) => m.includes('状态激活'))).toHaveLength(0);
  });

  it('c) 无 fiber / 非 IAdaptiveVideo / 无 boolean 可 dispatch hook 时不误调 dispatch、不抛，仍返回 null；音频不触发视频兜底', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="w-no-fiber"><div class="i-adaptive-video_container"></div></div>
      <div data-lexical-node-type="insert-video" id="w-other"><div class="i-adaptive-video_container"></div></div>
      <div data-lexical-node-type="insert-video" id="w-broken"><div class="i-adaptive-video_container"></div></div>
      <div data-lexical-node-type="insert-audio" id="w-audio"><div class="i-adaptive-video_container"></div></div>
    `);
    const cOther = attachLazyFiber(doc.querySelector('#w-other .i-adaptive-video_container')!, { otherComponent: true });
    const cBroken = attachLazyFiber(doc.querySelector('#w-broken .i-adaptive-video_container')!, { brokenHooks: true });
    const cAudio = attachLazyFiber(doc.querySelector('#w-audio .i-adaptive-video_container')!, {});

    expect(activateViewportVideoComponent(doc.getElementById('w-no-fiber')!).found).toBe(false);
    expect(activateViewportVideoComponent(doc.getElementById('w-other')!).found).toBe(false);
    expect(activateViewportVideoComponent(doc.getElementById('w-broken')!).found).toBe(false);
    expect(cOther.dispatch).not.toHaveBeenCalled();
    expect(cBroken.dispatch).not.toHaveBeenCalled();

    const timer = fakeTimerQueue();
    const logs: string[] = [];
    const orch = makeOrchestrator(win, doc, timer, logs) as unknown as OrchPrivate;
    expect(await orch._ensureMediaElement(doc.getElementById('w-no-fiber')!, true, undefined, 600)).toBeNull();
    expect(await orch._ensureMediaElement(doc.getElementById('w-other')!, true, undefined, 600)).toBeNull();
    expect(await orch._ensureMediaElement(doc.getElementById('w-audio')!, false, undefined, 600)).toBeNull();
    expect(cOther.dispatch).not.toHaveBeenCalled();
    expect(cBroken.dispatch).not.toHaveBeenCalled();
    expect(cAudio.dispatch).not.toHaveBeenCalled();
  });

  it('无 displayName 的 ForwardRef/function 但 props 含 loadStrategy + src/poster 时也能按结构识别激活', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="w-anon"><div class="i-adaptive-video_container"></div></div>
    `);
    const wrapper = doc.getElementById('w-anon')!;
    const container = wrapper.querySelector('.i-adaptive-video_container')!;
    const timer = fakeTimerQueue();
    const { dispatch } = attachLazyFiber(container, {
      omitDisplayName: true,
      onDispatch: () => {
        timer.schedule(200, () => wrapper.appendChild(mockVideo(doc, 'anon-v', 5).video));
      },
    });
    const orch = makeOrchestrator(win, doc, timer, []) as unknown as OrchPrivate;
    const el = await orch._ensureMediaElement(wrapper, true, undefined, 2500);
    expect(el?.id).toBe('anon-v');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('媒体中断及临时缓冲', () => {
  function setup() {
    const { doc, win } = createWindow('<div id="wrap"><button class="player-settings">Settings</button></div>');
    const wrapper = doc.getElementById('wrap')!;
    const { video, state } = mockVideo(doc, 'buffer', 10);
    wrapper.appendChild(video);
    const timer = fakeTimerQueue();
    const controller = new AbortController();
    const run = (tick: () => void) => {
      const orch = makeOrchestrator(win, doc, { now: timer.now, sleepFn: async (ms) => {
        await timer.sleepFn(ms);
        tick();
      } });
      return orch['_playMediaElement'](video, controller.signal, { mediaPollMs: 500 }, wrapper);
    };
    return { video, state, controller, timer, run, wrapper, win, doc };
  }

  it.each(['abort', 'error', 'sleep'])('%s 提前退出时停止播放', async (mode) => {
    const { video, state, controller, run } = setup();
    const result = await run(() => {
      if (mode === 'abort') controller.abort();
      if (mode === 'error') Object.defineProperty(video, 'error', { value: { code: 3 } });
      if (mode === 'sleep') throw new Error('clock unavailable');
    });
    expect(result).toBe(false);
    expect(state.playing).toBe(false);
    expect(video.pause).toHaveBeenCalledTimes(1);
  });

  it('停止之后迟到的 play 拒绝不能再次启动播放', async () => {
    const { video, controller, run } = setup();
    let reject!: (e: Error) => void;
    vi.mocked(video.play).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    await run(() => controller.abort());
    reject(new Error('interrupted'));
    await Promise.resolve();
    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it('播放中的短暂缓冲不点击设置、不永久降速', async () => {
    const { wrapper, state, timer, run } = setup();
    const click = vi.fn();
    wrapper.querySelector('button')!.addEventListener('click', click);
    expect(await run(() => {
      if (timer.now() > 4000) state.time += state.rate / 2;
      state.ended = state.time >= 10;
    })).toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(state.rate).toBe(2);
    expect(state.playCalls).toBe(1);
  });

  it('起播被换源中断，媒体实际开始推进后恢复配置倍速', async () => {
    const { video, state, run, win } = setup();
    vi.mocked(video.play).mockRejectedValueOnce(new win.DOMException('loading', 'AbortError'));
    expect(await run(() => {
      if (state.playing) state.time += state.rate / 2;
      state.ended = state.time >= 10;
    })).toBe(true);
    expect(state.rate).toBe(2);
  });

  it('题组预播缓冲时也不能点击其他控件，结束后暂停', async () => {
    const { wrapper, state, timer, video, win, doc } = setup();
    const click = vi.fn();
    wrapper.querySelector('button')!.addEventListener('click', click);
    const orch = makeOrchestrator(win, doc, {
      now: timer.now,
      sleepFn: async ms => {
        await timer.sleepFn(ms);
        if (timer.now() > 3000) state.time += ms / 1000;
      },
    });
    expect(await orch['_playGroupMaterial'](video, undefined, {}, wrapper)).toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(video.pause).toHaveBeenCalledTimes(1);
  });

  it('否定类名不表示已播放，正向完成标记仍生效', () => {
    const { wrapper } = setup();
    for (const name of ['uncompleted', 'not-completed', 'unfinished', 'not-finished', 'completed-count']) {
      wrapper.querySelector('button')!.className = name;
      expect(mediaCompletedMark(wrapper)).toBe(false);
    }
    wrapper.querySelector('button')!.className = 'video-completed';
    expect(mediaCompletedMark(wrapper)).toBe(true);
  });

  it('懒挂载只点播放控件，挂载成功的同一轮不再点击其他按钮', async () => {
    const { wrapper, video, win, doc, timer } = setup();
    video.remove();
    Object.defineProperty(video, 'readyState', { configurable: true, value: 1 });
    const settings = vi.fn();
    wrapper.querySelector('button')!.addEventListener('click', settings);
    const play = doc.createElement('button');
    play.className = 'play-btn';
    let attempts = 0;
    play.onclick = () => { if (++attempts === 3) wrapper.appendChild(video); };
    wrapper.appendChild(play);
    const orch = makeOrchestrator(win, doc, timer);
    expect(await orch['_ensureMediaElement'](wrapper, true, undefined, 1800)).toBe(video);
    expect(attempts).toBe(3);
    expect(settings).not.toHaveBeenCalled();
  });
});

describe('根因 2：播放倍速维持与保守超时', () => {
  it('1) play() 后页面立即把倍速重置为 1x：循环重设回 2x，按 2x 播完且重设日志恰好一次', async () => {
    const { win, doc } = createWindow('<div><div class="wrap"></div></div>');
    const wrapper = doc.querySelector('.wrap')!;
    const mv = mockVideo(doc, 'rate-vid', 20, { resetRateToOneOnPlay: true });
    wrapper.appendChild(mv.video);
    const timer = fakeTimerQueue();
    const baseSleep = timer.sleepFn;
    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      mv.state.time += (ms / 1000) * mv.state.rate;
      if (mv.state.time >= 20) mv.state.ended = true;
    };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const ok = await orch._playMediaElement(mv.video, undefined, { mediaPollMs: 100 }, wrapper);
    expect(ok).toBe(true);
    expect(mv.state.rate).toBe(2);
    expect(timer.now()).toBeLessThan(15_000);
    expect(logs.filter((m) => m.includes('已重新设为 2x'))).toHaveLength(1);
  });

  it('2) dur=383.6s 始终被外部压回 1x：超过旧 2x 超时 281.8s 后不提前杀任务，最终播到 ended 成功', async () => {
    const { win, doc } = createWindow('<div><div class="wrap"></div></div>');
    const wrapper = doc.querySelector('.wrap')!;
    const mv = mockVideo(doc, 'long-1x-vid', 383.6);
    wrapper.appendChild(mv.video);
    const timer = fakeTimerQueue();
    const baseSleep = timer.sleepFn;
    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      // 站点播放器持续把倍速压回 1：按实际 1x 推进
      mv.state.rate = 1;
      mv.state.time += (ms / 1000) * 1;
      if (mv.state.time >= 383.6) {
        mv.state.time = 383.6;
        mv.state.ended = true;
      }
    };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const ok = await orch._playMediaElement(mv.video, undefined, { mediaPollMs: 500 }, wrapper);
    const oldTimeoutMs = Math.ceil((383.6 / 2) * 1000) + 90_000;
    expect(ok).toBe(true);
    expect(timer.now()).toBeGreaterThan(oldTimeoutMs); // 旧实现已在 281.8s 判失败退出
    expect(timer.now()).toBeLessThan(420_000);
    expect(mv.state.ended).toBe(true);
    expect(logs.filter((m) => m.includes('播放器多次重置倍速') || m.includes('停止强制倍速')).length).toBeLessThanOrEqual(1);
  });

  it('3) play() promise reject 触发 1x 回退：不强设被拒倍速，按 1x 播至 ended 成功', async () => {
    const { win, doc } = createWindow('<div><div class="wrap"></div></div>');
    const wrapper = doc.querySelector('.wrap')!;
    const mv = mockVideo(doc, 'reject-vid', 12, { rejectFirstPlay: true });
    wrapper.appendChild(mv.video);
    const timer = fakeTimerQueue();
    const baseSleep = timer.sleepFn;
    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      await Promise.resolve();
      mv.state.time += (ms / 1000) * mv.state.rate;
      if (mv.state.time >= 12) mv.state.ended = true;
    };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const ok = await orch._playMediaElement(mv.video, undefined, { mediaPollMs: 100 }, wrapper);
    expect(ok).toBe(true);
    expect(mv.state.playCalls).toBeGreaterThanOrEqual(2);
    expect(mv.state.desiredAssignments).toBe(1); // 仅初始 kick 一次 2x，拒绝后不再强设
    expect(mv.state.rate).toBe(1);
    expect(logs.filter((m) => m.includes('已重新设为'))).toHaveLength(0);
  });

  it('4) 集成 _playTaskMedia：懒激活挂载的 video 经倍速维持后播完返回 played=1，失败诊断不含长 HTML', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="task-v-wrap">
        <div class="i-adaptive-video_container"><img class="poster" alt="" /></div>
      </div>
    `);
    const wrapper = doc.getElementById('task-v-wrap')!;
    const container = wrapper.querySelector('.i-adaptive-video_container')!;
    const timer = fakeTimerQueue();
    const mountedRef: { current: MockVideo | null } = { current: null };
    const { dispatch } = attachLazyFiber(container, {
      onDispatch: () => {
        timer.schedule(400, () => {
          if (mountedRef.current) return;
          const created = mockVideo(doc, 'task-lazy-video', 8, { resetRateToOneOnPlay: true });
          mountedRef.current = created;
          wrapper.appendChild(created.video);
        });
      },
    });
    const baseSleep = timer.sleepFn;
    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      const cur = mountedRef.current;
      if (cur && cur.state.playing && !cur.state.ended) {
        cur.state.time += (ms / 1000) * cur.state.rate;
        if (cur.state.time >= 8) cur.state.ended = true;
      }
    };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const played = await orch._playTaskMedia(doc, null, undefined, { mediaPollMs: 100 });
    expect(played).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(mountedRef.current?.state.ended).toBe(true);
    expect(mountedRef.current?.state.rate).toBe(2);
    expect(logs.some((m) => m.includes('播放器未挂载'))).toBe(false);
  });
});

interface TwoLayerSimOpts {
  depsMatchTarget?: boolean; // 默认 true：第 3 个 boolean 后跟 effect deps=[当前布尔值]
  mountInnerDelayMs?: number; // 外层激活后 inner/IVideoPlayer 挂载延迟（默认 300ms）
  shakaLoadDelayMs?: number; // IVideoPlayer Ve 激活后 Shaka MSE video 出现延迟（默认 1500ms）
  decoyComponentSameHooks?: boolean; // 放一个非 IVideoPlayer 的同名 hook 结构诱饵
  /** 实机竞态：inner/IVideoPlayer 挂载时同步出现一个 currentSrc='' 且 readyState=0 的空 <video> */
  emptyVideoWithInner?: boolean;
  /** Shaka attach 后 currentSrc=blob 先出现，但 readyState 仍 0、duration 仍 NaN */
  srcBeforeMetadata?: boolean;
}

function buildTwoLayerVideoSim(doc: Document, wrapper: Element, timer: ReturnType<typeof fakeTimerQueue>, opts: TwoLayerSimOpts = {}) {
  const container = wrapper.querySelector('[class*="i-adaptive-video_container"]')!;
  let rsVal = 0;
  let csVal = opts.srcBeforeMetadata ? 'blob:https://ipub.unipus.cn/attached-early' : '';
  let durVal = opts.srcBeforeMetadata ? NaN : 383.6;
  const outerHook: { memoizedState: unknown; next: unknown; queue?: unknown } = { memoizedState: false, next: null };
  const outerDispatch = vi.fn(() => {
    outerHook.memoizedState = true;
    timer.schedule(opts.mountInnerDelayMs ?? 300, () => mountInner());
  });
  outerHook.queue = { dispatch: outerDispatch };
  const outerFiber: Record<string, unknown> = {
    tag: 11,
    type: { displayName: 'IAdaptiveVideo', render: function () {} },
    memoizedProps: { loadStrategy: 'viewport', src: 'https://cdn/v.mp4', poster: 'https://cdn/p.jpg' },
    memoizedState: outerHook,
    return: null,
    child: null,
    sibling: null,
  };
  const domOuterFiber = { tag: 5, return: outerFiber };
  (container as unknown as Record<string, unknown>).__reactFiber$outer = domOuterFiber;

  const otherBoolDispatches: Array<ReturnType<typeof vi.fn>> = [];
  let targetDispatch: ReturnType<typeof vi.fn> = vi.fn();
  let innerMounted = false;
  let videoMounted: MockVideo | null = null;

  const mountInner = (): void => {
    if (innerMounted) return;
    innerMounted = true;

    // 内层 IAdaptiveVideo：string state + effect，无 boolean state
    const innerStringHook = { memoizedState: 'https://cdn/720p.m3u8', next: { memoizedState: { tag: 0, deps: [] }, next: null } };
    const innerAdaptiveFiber: Record<string, unknown> = {
      tag: 11,
      type: { displayName: 'IAdaptiveVideo', render: function () {} },
      memoizedProps: { src: 'https://cdn/720p.m3u8' },
      memoizedState: innerStringHook,
      return: outerFiber,
      child: null,
      sibling: null,
    };
    outerFiber.child = innerAdaptiveFiber;

    // IVideoPlayer：9 个布尔 hooks，第 3 个（index 2）为 viewport Ve，紧跟 effect deps=[false]
    const boolValues = [true, false, false, false, true, false, false, true, true];
    const boolHooks: Array<Record<string, unknown>> = [];
    const dispatches: Array<ReturnType<typeof vi.fn>> = [];
    boolValues.forEach((val) => {
      const d = vi.fn(() => {
        hook.memoizedState = true;
      });
      dispatches.push(d);
      const hook: Record<string, unknown> = { memoizedState: val, queue: { dispatch: d }, next: null };
      boolHooks.push(hook);
      otherBoolDispatches.push(d);
    });
    targetDispatch = dispatches[2];

    const head: Record<string, unknown> = { memoizedState: { current: {} }, queue: null, next: null };
    let cur = head;
    // i6 (bool0) -> effect[] -> i7 (bool1) -> effect[] -> i10 (bool2, 目标) -> effect deps=[val] -> 其余 bool
    for (let i = 0; i < boolHooks.length; i += 1) {
      cur.next = boolHooks[i];
      cur = boolHooks[i];
      if (i === 2) {
        const depValue = (opts.depsMatchTarget ?? true) ? boolValues[i] : 999;
        const effectHook = { memoizedState: { tag: 0, deps: [depValue] }, queue: null, next: null };
        cur.next = effectHook;
        cur = effectHook;
      }
    }
    cur.next = { memoizedState: { tag: 4, deps: [1, 2] }, next: null };

    const playerFiber: Record<string, unknown> = {
      tag: 11,
      type: { displayName: 'IVideoPlayer', render: Object.assign(function () {}, { displayName: 'IVideoPlayer' }) },
      memoizedProps: { loadStrategy: 'viewport' },
      memoizedState: head,
      return: innerAdaptiveFiber,
      child: null,
      sibling: null,
    };
    innerAdaptiveFiber.child = playerFiber;

    // 将目标 dispatch 行为改为触发 Shaka MSE 加载并异步插入 <video>
    const realTarget = vi.fn(() => {
      (boolHooks[2] as { memoizedState: unknown }).memoizedState = true;
      timer.schedule(opts.shakaLoadDelayMs ?? 1500, () => {
        if (opts.emptyVideoWithInner && videoMounted) {
          // 复用已存在的 <video>，由 Shaka attach/load 后补齐 currentSrc 与 readyState/duration
          csVal = 'blob:https://ipub.unipus.cn/fake-mse';
          rsVal = 4;
          durVal = 383.583;
          return;
        }
        if (videoMounted) return;
        videoMounted = mockVideo(doc, 'shaka-video', 383.6, { resetRateToOneOnPlay: true });
        csVal = 'blob:https://ipub.unipus.cn/fake-mse';
        rsVal = 4;
        Object.defineProperty(videoMounted.video, 'currentSrc', {
          configurable: true,
          get: () => csVal,
        });
        Object.defineProperty(videoMounted.video, 'readyState', {
          configurable: true,
          get: () => rsVal,
        });
        wrapper.appendChild(videoMounted.video);
      });
    });
    if (opts.emptyVideoWithInner) {
      videoMounted = mockVideo(doc, 'shaka-empty-first', 383.6, { resetRateToOneOnPlay: true });
      Object.defineProperty(videoMounted.video, 'currentSrc', {
        configurable: true,
        get: () => csVal,
      });
      Object.defineProperty(videoMounted.video, 'readyState', {
        configurable: true,
        get: () => rsVal,
      });
      Object.defineProperty(videoMounted.video, 'duration', {
        configurable: true,
        get: () => durVal,
      });
      wrapper.appendChild(videoMounted.video);
    }
    (boolHooks[2].queue as { dispatch: unknown }).dispatch = realTarget;
    targetDispatch = realTarget;
    otherBoolDispatches[2] = realTarget;

    // 挂载 inner DOM 节点并挂 fiber（供 DOM 侧新节点扫描也能找到 IVideoPlayer）
    const innerDom = doc.createElement('div');
    innerDom.className = 'i-adaptive-video_playerWrap__x';
    container.appendChild(innerDom);
    (innerDom as unknown as Record<string, unknown>).__reactFiber$playerDom = {
      tag: 5,
      return: playerFiber,
    };

    if (opts.decoyComponentSameHooks) {
      // 非 IVideoPlayer 同名布尔+deps 结构的诱饵组件，绝不能被 dispatch
      const decoyBool = { memoizedState: false, queue: { dispatch: decoyDispatchSpy }, next: { memoizedState: { tag: 0, deps: [false] }, next: null } };
      const decoyFiber = {
        tag: 11,
        type: { displayName: 'OtherPlayerLike', render: function () {} },
        memoizedState: decoyBool,
        return: innerAdaptiveFiber,
        child: null,
        sibling: null,
      };
      innerAdaptiveFiber.sibling = decoyFiber;
    }
  };

  const decoyDispatchSpy = vi.fn();

  return {
    outerDispatch,
    getTargetDispatch: () => targetDispatch,
    otherBoolDispatches: () => otherBoolDispatches,
    decoyDispatchSpy,
    isVideoMounted: () => Boolean(videoMounted),
    getVideoMock: () => videoMounted,
  };
}

describe('第二层视口懒加载门槛：IVideoPlayer Ve 激活', () => {
  it('helper 逐层幂等：第一次只激活外层，内层出现后第二次只 dispatch IVideoPlayer 目标 boolean（deps 匹配优先），第三次不再 dispatch', async () => {
    const { doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="tw1">
        <div class="i-adaptive-video_container__n9UiE"><img class="i-adaptive-video_poster__abc" alt="" /></div>
      </div>
    `);
    const wrapper = doc.getElementById('tw1')!;
    const timer = fakeTimerQueue();
    const sim = buildTwoLayerVideoSim(doc, wrapper, timer, { mountInnerDelayMs: 300, shakaLoadDelayMs: 1000 });
    const mod = await import('../src/solvers/orchestrator');

    // 第一次：外层存在，IVideoPlayer 尚未挂载 → 只 dispatch 外层
    const r1 = activateViewportVideoComponent(wrapper);
    expect(r1.activated).toBe(true);
    expect(r1.playerActivated ?? false).toBe(false);
    expect(sim.outerDispatch).toHaveBeenCalledTimes(1);
    expect(sim.otherBoolDispatches()).toHaveLength(0);
    void mod;

    // 推进模拟时钟让 inner IAdaptiveVideo + IVideoPlayer 挂载（DOM 新增节点）
    await timer.sleepFn(400);
    const r2 = activateViewportVideoComponent(wrapper);
    expect(r2.playerActivated).toBe(true);
    expect(r2.activatedLayers).toContain('IVideoPlayer');
    expect(sim.outerDispatch).toHaveBeenCalledTimes(1); // 外层已 true 不重复 dispatch
    const target = sim.getTargetDispatch();
    expect(target).toHaveBeenCalledTimes(1);
    expect(target.mock.calls[0][0]).toBe(true);
    // 其余 8 个 boolean hook 的 dispatch 全部 0 次调用
    expect(sim.otherBoolDispatches().filter((d) => d !== target).every((d) => d.mock.calls.length === 0)).toBe(true);

    // 第三次：目标已 true → 均不再 dispatch
    const r3 = activateViewportVideoComponent(wrapper);
    expect(r3.playerActivated ?? false).toBe(false);
    expect(target).toHaveBeenCalledTimes(1);
    expect(sim.outerDispatch).toHaveBeenCalledTimes(1);
  });

  it('IVideoPlayer 无 deps 匹配时回退第三个 boolean hook（index 2），且非 IVideoPlayer 诱饵组件不被误 dispatch', async () => {
    const { doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="tw2">
        <div class="i-adaptive-video_container__n9UiE"></div>
      </div>
    `);
    const wrapper = doc.getElementById('tw2')!;
    const timer = fakeTimerQueue();
    const sim = buildTwoLayerVideoSim(doc, wrapper, timer, {
      depsMatchTarget: false,
      mountInnerDelayMs: 0,
      decoyComponentSameHooks: true,
    });
    activateViewportVideoComponent(wrapper); // 激活外层
    await timer.sleepFn(10); // 立即触发 inner 挂载

    const r = activateViewportVideoComponent(wrapper);
    expect(r.playerActivated).toBe(true);
    expect(sim.getTargetDispatch()).toHaveBeenCalledTimes(1);
    expect(sim.decoyDispatchSpy).not.toHaveBeenCalled();
    expect(sim.otherBoolDispatches().filter((d) => d !== sim.getTargetDispatch()).every((d) => d.mock.calls.length === 0)).toBe(true);
  });

  it('集成 _ensureMediaElement/_playTaskMedia：_ensureMediaElement 每轮持续尝试两层激活，直到 Shaka 加载出 video 后正常播完', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="tw-int">
        <div class="i-adaptive-video_container__n9UiE"><img class="poster" alt="" /></div>
      </div>
    `);
    const wrapper = doc.getElementById('tw-int')!;
    const timer = fakeTimerQueue();
    const sim = buildTwoLayerVideoSim(doc, wrapper, timer, {
      mountInnerDelayMs: 500,
      shakaLoadDelayMs: 1200,
    });
    const baseSleep = timer.sleepFn;
    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      const mv = sim.getVideoMock();
      if (mv && mv.state.playing && !mv.state.ended) {
        mv.state.time += (ms / 1000) * mv.state.rate;
        if (mv.state.time >= 383.6) mv.state.ended = true;
      }
    };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const played = await orch._playTaskMedia(doc, null, undefined, { mediaPollMs: 200 });
    expect(played).toBe(1);
    expect(sim.outerDispatch).toHaveBeenCalledTimes(1);
    expect(sim.getTargetDispatch()).toHaveBeenCalledTimes(1);
    expect(sim.otherBoolDispatches().filter((d) => d !== sim.getTargetDispatch()).every((d) => d.mock.calls.length === 0)).toBe(true);
    expect(sim.getVideoMock()?.state.ended).toBe(true);
    expect(logs.filter((m) => m.includes('IAdaptiveVideo 状态激活')).length).toBe(1);
    expect(logs.filter((m) => m.includes('IVideoPlayer 视口状态')).length).toBe(1);
  });
});

describe('实机竞态回归：空 src/readyState=0 的 <video> 提前出现不能被当作已就绪直接返回', () => {
  it('外层激活后与 IVideoPlayer 同步出现的空 <video> 不提前 return：继续激活 IVideoPlayer 并等 Shaka 就绪后再返回同一 video', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="race-w">
        <div class="i-adaptive-video_container__n9UiE"><img class="poster" alt="" /></div>
      </div>
    `);
    const wrapper = doc.getElementById('race-w')!;
    const timer = fakeTimerQueue();
    const sim = buildTwoLayerVideoSim(doc, wrapper, timer, {
      mountInnerDelayMs: 200,
      shakaLoadDelayMs: 1200,
      emptyVideoWithInner: true,
    });
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn: timer.sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const el = await orch._ensureMediaElement(wrapper, true, undefined, 6000) as HTMLVideoElement | null;
    expect(el).not.toBeNull();
    // 返回的是 inner 挂载时出现的同一个 <video>，且已等到 Shaka 写入 MSE source 与 readyState
    expect(el).toBe(sim.getVideoMock()?.video);
    expect(el?.currentSrc).toBe('blob:https://ipub.unipus.cn/fake-mse');
    expect(el?.readyState).toBe(4);

    expect(sim.outerDispatch).toHaveBeenCalledTimes(1);
    expect(sim.getTargetDispatch()).toHaveBeenCalledTimes(1);
    expect(sim.otherBoolDispatches().filter((d) => d !== sim.getTargetDispatch()).every((d) => d.mock.calls.length === 0)).toBe(true);
    expect(logs.filter((m) => m.includes('IVideoPlayer 视口状态'))).toHaveLength(1);
  });

  it('保护：入口已就绪 video（仅 readyState>=1）立即返回不调用 helper/不 sleep；audio 不进入视频兜底', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="ready-1"><div class="i-adaptive-video_container__n9UiE"></div><video id="v-ready-src"></video></div>
      <div data-lexical-node-type="insert-video" id="ready-2"><div class="i-adaptive-video_container__n9UiE"></div><video id="v-ready-rs"></video></div>
      <div data-lexical-node-type="insert-audio" id="aud-1"><div class="i-adaptive-video_container__n9UiE"></div><audio id="a-unready"></audio></div>
    `);
    const timer = fakeTimerQueue();
    let sleepCount = 0;
    const sleepFn = async (ms: number) => { sleepCount += 1; await timer.sleepFn(ms); };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg(), win, doc, now: timer.now, sleepFn, log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    // 1) readyState=1 且有 currentSrc
    const v1 = doc.getElementById('v-ready-src') as HTMLVideoElement;
    Object.defineProperty(v1, 'currentSrc', { configurable: true, get: () => 'blob:ready-1' });
    Object.defineProperty(v1, 'readyState', { configurable: true, get: () => 1 });
    const w1 = doc.getElementById('ready-1')!;
    const f1 = attachLazyFiber(w1.querySelector('[class*="i-adaptive-video_container"]')!, { hookValue: false });
    // 2) readyState >= 1（即便 currentSrc 为空）
    const v2 = doc.getElementById('v-ready-rs') as HTMLVideoElement;
    Object.defineProperty(v2, 'readyState', { configurable: true, get: () => 2 });
    const w2 = doc.getElementById('ready-2')!;
    const f2 = attachLazyFiber(w2.querySelector('[class*="i-adaptive-video_container"]')!, { hookValue: false });

    expect(await orch._ensureMediaElement(w1, true)).toBe(v1);
    expect(await orch._ensureMediaElement(w2, true)).toBe(v2);
    expect(f1.dispatch).not.toHaveBeenCalled();
    expect(f2.dispatch).not.toHaveBeenCalled();

    // 3) audio readyState=0/currentSrc='' 也立即返回，不触发视频激活
    const wAud = doc.getElementById('aud-1')!;
    const fAud = attachLazyFiber(wAud.querySelector('[class*="i-adaptive-video_container"]')!, { hookValue: false });
    expect(await orch._ensureMediaElement(wAud, false, undefined, 1000)).toBe(doc.getElementById('a-unready'));
    expect(fAud.dispatch).not.toHaveBeenCalled();
    expect(sleepCount).toBe(0);
    expect(logs).toHaveLength(0);
  });

  it('保护：找不到可激活 IVideoPlayer 或 Shaka 迟迟不就绪时，预算耗尽按原语义返回已找到 video 且不重复 dispatch、不死循环', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="never-ready-w"><div class="i-adaptive-video_container__n9UiE"></div></div>
    `);
    const wrapper = doc.getElementById('never-ready-w')!;
    const timer = fakeTimerQueue();
    const sim = buildTwoLayerVideoSim(doc, wrapper, timer, {
      mountInnerDelayMs: 100,
      shakaLoadDelayMs: 600_000, // Shaka 一直不就绪
      emptyVideoWithInner: true,
    });
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg(), win, doc, now: timer.now, sleepFn: timer.sleepFn, log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const el = await orch._ensureMediaElement(wrapper, true, undefined, 800);
    // 预算耗尽返回已找到的空源 media，交由外层 _playMediaElement 失败关闭；目标只 dispatch 1 次
    expect(el).toBe(sim.getVideoMock()?.video);
    expect(el?.currentSrc ?? '').toBe('');
    expect(timer.now()).toBeLessThanOrEqual(1_000);
    expect(sim.getTargetDispatch()).toHaveBeenCalledTimes(1);
    expect(sim.otherBoolDispatches().filter((d) => d !== sim.getTargetDispatch()).every((d) => d.mock.calls.length === 0)).toBe(true);
  });
});

describe('仅 currentSrc=blob 不等于 metadata 就绪；起播 pending 宽限 120s', () => {
  it('currentSrc=blob 但 readyState=0/duration=NaN 时不提前返回，继续等 readyState=4 后才交 _playMediaElement（日志含时长）', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="insert-video" id="meta-w">
        <div class="i-adaptive-video_container__n9UiE"></div>
      </div>
    `);
    const wrapper = doc.getElementById('meta-w')!;
    const timer = fakeTimerQueue();
    const sim = buildTwoLayerVideoSim(doc, wrapper, timer, {
      mountInnerDelayMs: 200,
      shakaLoadDelayMs: 1000, // IVideoPlayer 激活后 1s metadata 才 ready
      emptyVideoWithInner: true,
      srcBeforeMetadata: true,
    });
    const logs: string[] = [];
    const baseSleep = timer.sleepFn;
    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      const mv = sim.getVideoMock();
      if (mv && mv.state.playing && !mv.state.ended && Number.isFinite(Number(mv.video.duration))) {
        mv.state.time += (ms / 1000) * mv.state.rate;
        if (mv.state.time >= mv.video.duration) {
          mv.state.time = mv.video.duration;
          mv.state.ended = true;
        }
      }
    };
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }),
      win,
      doc,
      now: timer.now,
      sleepFn,
      log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const el = await orch._ensureMediaElement(wrapper, true, undefined, 6000) as HTMLVideoElement | null;
    expect(el).toBe(sim.getVideoMock()?.video);
    expect(el?.readyState).toBe(4);
    expect(Number(el?.duration)).toBeCloseTo(383.583, 2);
    expect(sim.outerDispatch.mock.calls.length).toBeLessThanOrEqual(1);
    expect(sim.getTargetDispatch().mock.calls.length).toBeLessThanOrEqual(1);

    const ok = await orch._playMediaElement(el!, undefined, { mediaPollMs: 500 }, wrapper);
    expect(ok).toBe(true);
    expect(logs.some((m) => m.includes('时长') && m.includes('秒'))).toBe(true);
    expect(logs.some((m) => m.includes('任务音视频未播完'))).toBe(false);
  });

  it('_playMediaElement 起播宽限：前 60s curTime=0（play pending）不在 30s 被杀，120s 内推进播完返回 true', async () => {
    const { win, doc } = createWindow('<div><video id="pending-start"></video></div>');
    const video = doc.getElementById('pending-start') as HTMLVideoElement;
    // 开启真实布局探测，使 stalledTooLong 生效
    win.Element.prototype.getBoundingClientRect = function () {
      return new win.DOMRect(0, 0, 640, 360);
    };
    win.Element.prototype.getClientRects = function () {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    };
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    const timer = fakeTimerQueue();
    const baseSleep = timer.sleepFn;
    let playing = false;
    let timeCur = 0;
    let ended = false;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 20 });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => timeCur });
    Object.defineProperty(video, 'ended', { configurable: true, get: () => ended });
    Object.defineProperty(video, 'paused', { configurable: true, get: () => !playing });
    video.play = vi.fn(() => { playing = true; return Promise.resolve(); }) as HTMLMediaElement['play'];
    video.pause = vi.fn(() => { playing = false; }) as HTMLMediaElement['pause'];

    const sleepFn = async (ms: number) => {
      await baseSleep(ms);
      // 前 60s 一直 pending：curTime 保持 0；60s 后才按 2x 推进到 duration
      if (timer.now() >= 60_000) {
        timeCur = Math.min(20, timeCur + (ms / 1000) * 2);
        if (timeCur >= 20) ended = true;
      }
    };
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }), win, doc, now: timer.now, sleepFn, log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const ok = await orch._playMediaElement(video, undefined, { mediaPollMs: 500 }, null);
    expect(ok).toBe(true);
    expect(ended).toBe(true);
    expect(logs.some((m) => m.includes('任务视频播放完成'))).toBe(true);
  });

  it('_playMediaElement 防无限等：curTime 持续 0 超过 120s 宽限后才失败返回 false', async () => {
    const { win, doc } = createWindow('<div><video id="stuck-start"></video></div>');
    const video = doc.getElementById('stuck-start') as HTMLVideoElement;
    win.Element.prototype.getBoundingClientRect = function () {
      return new win.DOMRect(0, 0, 640, 360);
    };
    win.Element.prototype.getClientRects = function () {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    };
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 60 });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 0 });
    Object.defineProperty(video, 'ended', { configurable: true, get: () => false });
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
    video.play = vi.fn(() => new Promise<void>(() => undefined)) as HTMLMediaElement['play'];
    video.pause = vi.fn(() => undefined) as HTMLMediaElement['pause'];

    const timer = fakeTimerQueue();
    const logs: string[] = [];
    const orch = new TaskOrchestrator({
      config: cfg({ video_playback_rate: 2 }), win, doc, now: timer.now, sleepFn: timer.sleepFn, log: (m) => logs.push(m),
    }) as unknown as OrchPrivate;

    const ok = await orch._playMediaElement(video, undefined, { mediaPollMs: 500 }, null);
    expect(ok).toBe(false);
    expect(timer.now()).toBeGreaterThanOrEqual(120_000);
    expect(timer.now()).toBeLessThan(135_000);
    expect(logs.some((m) => m.includes('任务音视频未播完'))).toBe(true);
  });

  it('formatMediaHitDiag 命中 SVG 元素时读取 getAttribute("class")，不输出 [object SVGAnimatedString]', () => {
    const { doc } = createWindow('<div data-lexical-node-type="insert-video" id="v"></div>');
    const wrapper = doc.getElementById('v')!;
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon-play overlay');
    // 确认 JSDOM/浏览器环境下 SVG.className 是对象而非字符串
    Object.defineProperty(wrapper, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 320, height: 180, right: 320, bottom: 180 }),
    });
    (doc as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => svg;
    const diag = formatMediaHitDiag(wrapper, '激活=false/false');
    expect(diag).toContain('icon-play overlay');
    expect(diag).not.toContain('SVGAnimatedString');
    expect(diag).not.toContain('[object ');
  });
});
