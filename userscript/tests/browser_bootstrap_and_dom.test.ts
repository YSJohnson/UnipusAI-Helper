// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bootstrapDocumentStart,
  dismissKnownPopups,
  installBackgroundGuard,
  installOpenCapture,
  installSubmitNetworkHook,
  installVirtualMicHook,
  setBackgroundGuardEventAllowance,
  startPopupWatcher,
  studyPageStatus,
  type SubmitMonitor,
  type VirtualMicController,
} from '../src/browser/bootstrap';
import {
  attachPdfToFileInput,
  buildMinimalPdfBytes,
  elementText,
  extractImagesAsDataUrls,
  fillTextInputVerified,
  isReallyVisible,
  readAnswerAnalysis,
  readPageScore,
  readPublishGroupScore,
  readPublishGroupsAnalysis,
  readPublishGroupsScore,
  setReactInputValue,
  waitForCondition,
} from '../src/browser/domUtils';
import {
  BRIDGE_CHANNEL,
  FrameBridgeChild,
  FrameBridgeHost,
  isUnipusOrigin,
} from '../src/browser/frameBridge';
import { resetGmMemoryForTest, setGmAdapterForTest, type GmAdapter } from '../src/core/gm';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

interface TestWindow {
  win: Window & typeof globalThis;
  doc: Document;
}

function createWindow(html = '<!doctype html><html><body></body></html>', url = 'https://ucontent.unipus.cn/pc.html'): TestWindow {
  const dom = new JSDOM(html, { url });
  const win = dom.window as unknown as Window & typeof globalThis;
  return { win, doc: win.document };
}

/**
 * JSDOM 刚构造时 `document.readyState === 'loading'`，而 `studyPageStatus` 会
 * 如实返回 `waiting`。需要「页面已就绪」语义的用例显式覆写 readyState。
 */
function createReadyWindow(html: string, url?: string): TestWindow {
  const ctx = createWindow(html, url);
  Object.defineProperty(ctx.doc, 'readyState', { configurable: true, value: 'complete' });
  return ctx;
}

function installFakeAudioContext(win: Window & typeof globalThis): {
  createdBuffers: FakeAudioBuffer[];
  streams: Array<{ id: string }>;
} {
  const createdBuffers: FakeAudioBuffer[] = [];
  const streams: Array<{ id: string }> = [];

  class FakeAudioBuffer {
    readonly channels: Float32Array[];
    readonly sampleRate: number;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly duration: number;

    constructor(channels: Float32Array[], sampleRate: number) {
      this.channels = channels;
      this.sampleRate = sampleRate;
      this.length = channels[0]?.length ?? 0;
      this.numberOfChannels = channels.length;
      this.duration = this.length / sampleRate;
    }

    getChannelData(channel: number): Float32Array {
      return this.channels[channel] ?? this.channels[0];
    }
  }

  class FakeAudioContext {
    readonly sampleRate = 4;
    state = 'running';

    createBuffer(channels: number, length: number, sampleRate: number): FakeAudioBuffer {
      const buffer = new FakeAudioBuffer(
        Array.from({ length: channels }, () => new Float32Array(length)),
        sampleRate,
      );
      createdBuffers.push(buffer);
      return buffer;
    }

    createBufferSource(): {
      buffer: FakeAudioBuffer | null;
      connect(): void;
      start(): void;
    } {
      return { buffer: null, connect: () => {}, start: () => {} };
    }

    createMediaStreamDestination(): { stream: { id: string } } {
      const stream = { id: `stream-${streams.length + 1}` };
      streams.push(stream);
      return { stream };
    }

    resume(): Promise<void> {
      return Promise.resolve();
    }

    decodeAudioData(
      _data: ArrayBuffer,
      success?: (buffer: FakeAudioBuffer) => void,
    ): Promise<FakeAudioBuffer> | undefined {
      const buffer = new FakeAudioBuffer(
        [Float32Array.from([0.5, 0.6, 0.7, 0.8])],
        4,
      );
      if (success) {
        success(buffer);
        return undefined;
      }
      return Promise.resolve(buffer);
    }
  }

  (win as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  // 让测试能构造独立 buffer
  (win as unknown as { FakeAudioBuffer: unknown }).FakeAudioBuffer = FakeAudioBuffer;
  return { createdBuffers, streams };
}

function makeFakeBuffer(win: Window & typeof globalThis, values: number[], sampleRate = 4): AudioBuffer {
  const Ctor = (win as unknown as { FakeAudioBuffer: new (channels: Float32Array[], sampleRate: number) => FakeAudioBuffer }).FakeAudioBuffer;
  return new Ctor([Float32Array.from(values)], sampleRate) as unknown as AudioBuffer;
}

interface FakeAudioBuffer {
  getChannelData(channel: number): Float32Array;
  duration: number;
  sampleRate: number;
  length: number;
  numberOfChannels: number;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function linkWindows(host: TestWindow, child: TestWindow): void {
  const dispatch = (
    target: TestWindow,
    data: unknown,
    origin: string,
    source: Window,
  ) => {
    const event = new target.win.MessageEvent('message', { data, origin });
    Object.defineProperty(event, 'source', { value: source });
    target.win.dispatchEvent(event);
  };
  const hostOrigin = host.win.location.origin;
  const childOrigin = child.win.location.origin;
  // 调用 `targetWindow.postMessage` 会把消息投递到 targetWindow 自己。
  child.win.postMessage = ((data: unknown) => {
    dispatch(child, data, hostOrigin, host.win);
  }) as typeof child.win.postMessage;
  host.win.postMessage = ((data: unknown) => {
    dispatch(host, data, childOrigin, child.win);
  }) as typeof host.win.postMessage;
}

// --------------------------------------------------------------------------- //
// background guard
// --------------------------------------------------------------------------- //

describe('installBackgroundGuard', () => {
  it('overrides visibility APIs and filters background events', () => {
    const { win, doc } = createWindow();
    installBackgroundGuard(win);
    installBackgroundGuard(win); // 幂等

    expect(doc.hidden).toBe(false);
    expect((doc as Document & { webkitHidden?: boolean }).webkitHidden).toBe(false);
    expect(doc.visibilityState).toBe('visible');
    expect((doc as Document & { webkitVisibilityState?: string }).webkitVisibilityState).toBe(
      'visible',
    );
    expect(doc.hasFocus()).toBe(true);

    const blocked = vi.fn();
    doc.addEventListener('visibilitychange', blocked);
    // 直接派发也应被内部 addEventListener 包装拦截
    doc.dispatchEvent(new win.Event('visibilitychange'));
    expect(blocked).not.toHaveBeenCalled();

    setBackgroundGuardEventAllowance(win, true);
    const allowed = vi.fn();
    doc.addEventListener('visibilitychange', allowed);
    doc.dispatchEvent(new win.Event('visibilitychange'));
    expect(allowed).toHaveBeenCalledTimes(1);
    setBackgroundGuardEventAllowance(win, false);

    expect(typeof win.requestAnimationFrame).toBe('function');
    expect(typeof win.cancelAnimationFrame).toBe('function');
  });

  it('keeps blur listeners alive for page validation (P1-3)', () => {
    const { win, doc } = createWindow();
    installBackgroundGuard(win);

    const onDocumentBlur = vi.fn();
    const onWindowBlur = vi.fn();
    // document / window 上的 blur 注册不能被丢弃（React 16 表单校验依赖它）
    doc.addEventListener('blur', onDocumentBlur);
    win.addEventListener('blur', onWindowBlur);

    // 程序派发的 blur（isTrusted=false）必须原样到达业务监听器
    doc.dispatchEvent(new win.Event('blur'));
    win.dispatchEvent(new win.Event('blur'));
    expect(onDocumentBlur).toHaveBeenCalledTimes(1);
    expect(onWindowBlur).toHaveBeenCalledTimes(1);

    // allowEvents=true 时同样正常送达
    setBackgroundGuardEventAllowance(win, true);
    win.dispatchEvent(new win.Event('blur'));
    expect(onWindowBlur).toHaveBeenCalledTimes(2);
    setBackgroundGuardEventAllowance(win, false);

    // removeEventListener 能真正摘掉包装过的 blur 监听
    doc.removeEventListener('blur', onDocumentBlur);
    doc.dispatchEvent(new win.Event('blur'));
    expect(onDocumentBlur).toHaveBeenCalledTimes(1);
  });
});

// --------------------------------------------------------------------------- //
// virtual microphone
// --------------------------------------------------------------------------- //

describe('installVirtualMicHook', () => {
  it('passes through native getUserMedia when not armed', async () => {
    const { win } = createWindow();
    installFakeAudioContext(win);
    const nativeStream = { id: 'native' };
    Object.defineProperty(win.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => nativeStream },
    });

    const rec = installVirtualMicHook(win) as VirtualMicController;
    expect(rec.armed).toBe(false);
    await expect(
      win.navigator.mediaDevices.getUserMedia({ audio: true }),
    ).resolves.toBe(nativeStream);
  });

  it('returns a padded & faded stream when armed, and counts calls', async () => {
    const { win } = createWindow();
    const { createdBuffers } = installFakeAudioContext(win);
    const rec = installVirtualMicHook(win) as VirtualMicController;

    const loaded = await rec.loadAudioBytes(new ArrayBuffer(8), 0.5, 2);
    expect(loaded.ok).toBe(true);
    expect(loaded.srcDur).toBe(1); // 4 frames @ 4Hz
    expect(loaded.dur).toBe(1.5);
    expect(rec.pad).toBe(0.5);
    expect(rec.maxDur).toBe(2);

    rec.arm(true);
    const stream = rec.stream();
    expect(stream).toBeTruthy();
    expect(rec.calls).toBe(1);
    expect(rec.dur).toBe(1.5);

    const rendered = createdBuffers[createdBuffers.length - 1];
    const data = rendered.getChannelData(0);
    // 0.5s 前置静音 = 2 帧
    expect(Array.from(data.slice(0, 2))).toEqual([0, 0]);
    // 尾部 0.25s 线性淡出（4 帧源 → fade = floor(4/4) = 1）
    expect(data[2]).toBeCloseTo(0.5);
    expect(data[5]).toBe(0);

    await expect(
      win.navigator.mediaDevices.getUserMedia({ audio: true }),
    ).resolves.toBeTruthy();
    expect(rec.getState().calls).toBe(2);
    await expect(win.navigator.mediaDevices.getDisplayMedia({ video: true })).resolves.toBeTruthy();
  });

  it('truncates the source audio to maxDur', async () => {
    const { win } = createWindow();
    const { createdBuffers } = installFakeAudioContext(win);
    const rec = installVirtualMicHook(win) as VirtualMicController;
    await rec.loadAudioBytes(new ArrayBuffer(8), 0, 0.5);
    rec.arm(true);
    rec.stream();
    const rendered = createdBuffers[createdBuffers.length - 1];
    const data = rendered.getChannelData(0);
    expect(data).toHaveLength(2);
    expect(data[0]).toBeCloseTo(0.5);
    expect(data[1]).toBeCloseTo(0.6);
    expect(rec.dur).toBe(0.5);
  });

  it('consumes rolePlayQueue one by one and clears the queue', async () => {
    const { win } = createWindow();
    const { createdBuffers } = installFakeAudioContext(win);
    const rec = installVirtualMicHook(win) as VirtualMicController;
    rec.pad = 0;
    rec.maxDur = 0;
    rec.arm(true);

    rec.pushRolePlayBuffers([
      makeFakeBuffer(win, [0.1, 0.1]),
      makeFakeBuffer(win, [0.2, 0.2]),
    ]);
    expect(rec.getState().queued).toBe(2);

    rec.stream();
    expect(createdBuffers[createdBuffers.length - 1].getChannelData(0)[0]).toBeCloseTo(0.1);
    expect(rec.getState().queued).toBe(1);

    rec.stream();
    expect(createdBuffers[createdBuffers.length - 1].getChannelData(0)[0]).toBeCloseTo(0.2);
    expect(rec.getState().queued).toBe(0);

    rec.clearRolePlayQueue();
    expect(rec.getState().queued).toBe(0);
  });

  it('passes through native getUserMedia stream and rejection untouched without AudioContext when unarmed', async () => {
    const { win } = createWindow();
    const audioCtxSpy = vi.fn();
    (win as unknown as Record<string, unknown>).AudioContext = audioCtxSpy;
    const nativeStream = { id: 'native-hw-mic', getAudioTracks: () => [{ stop: vi.fn() }] };
    const nativeGum = vi
      .fn()
      .mockResolvedValueOnce(nativeStream)
      .mockRejectedValueOnce(new Error('Permission denied'));
    Object.defineProperty(win.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: nativeGum },
    });

    const rec = installVirtualMicHook(win) as VirtualMicController;
    rec.arm(false);
    const got = await win.navigator.mediaDevices.getUserMedia({ audio: true });
    expect(got).toBe(nativeStream);
    expect(audioCtxSpy).not.toHaveBeenCalled();

    await expect(win.navigator.mediaDevices.getUserMedia({ audio: true })).rejects.toThrow(
      'Permission denied',
    );
  });

  it('recreates persistentDest when ended, routes playNextRolePlay into armed stream until stopped, and exports callbacks', async () => {
    const { win } = createWindow();
    const dests: Array<{
      stream: { getAudioTracks: () => Array<{ readyState: string; stop: () => void }> };
    }> = [];
    const connectedTargets: unknown[] = [];
    const stoppedSources = vi.fn();

    class FakeAudioContext {
      resume = vi.fn(() => Promise.resolve());
      createBuffer(channels: number, frames: number, sampleRate: number) {
        const data = Array.from({ length: channels }, () => new Float32Array(frames));
        return {
          numberOfChannels: channels,
          length: frames,
          sampleRate,
          duration: frames / sampleRate,
          getChannelData: (idx: number) => data[idx],
        };
      }
      createBufferSource() {
        return {
          buffer: null as unknown,
          connect: vi.fn((target: unknown) => {
            connectedTargets.push(target);
          }),
          start: vi.fn(),
          stop: stoppedSources,
        };
      }
      createMediaStreamDestination() {
        const track = {
          readyState: 'live',
          stop() {
            track.readyState = 'ended';
          },
        };
        const dest = {
          stream: {
            getAudioTracks: () => [track],
          },
        };
        dests.push(dest);
        return dest;
      }
    }

    (win as unknown as Record<string, unknown>).AudioContext = FakeAudioContext;
    Object.defineProperty(win.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });

    const exportSpy = vi.fn((fn: unknown, target: Record<string, unknown>, opts?: { defineAs?: string }) => {
      if (opts?.defineAs) target[opts.defineAs] = fn;
      return fn;
    });
    const prevExport = (globalThis as unknown as Record<string, unknown>).exportFunction;
    (globalThis as unknown as Record<string, unknown>).exportFunction = exportSpy;
    try {
      const rec = installVirtualMicHook(win) as VirtualMicController;
      rec.arm(true);

      const s1 = await win.navigator.mediaDevices.getUserMedia({ audio: true });
      expect(dests).toHaveLength(1);
      s1.getAudioTracks()[0].stop();
      const s2 = await win.navigator.mediaDevices.getUserMedia({ audio: true });
      expect(s2).not.toBe(s1);
      expect(dests).toHaveLength(2);

      const fakeBuf = {
        sampleRate: 4,
        length: 2,
        numberOfChannels: 1,
        duration: 0.5,
        getChannelData: () => Float32Array.from([0.2, 0.3]),
      } as unknown as AudioBuffer;
      rec.buf = fakeBuf;
      connectedTargets.length = 0;
      const armedStream = rec.stream();
      const armedDest = dests[dests.length - 1];
      // api.stream() 仅向自身 destination 连接一次，不重复连接
      expect(connectedTargets.filter((t) => t === armedDest)).toHaveLength(1);
      // track.stop 经 exportFunction 包装
      expect(exportSpy).toHaveBeenCalled();

      connectedTargets.length = 0;
      rec.pushRolePlayBuffers([fakeBuf]);
      expect(rec.playNextRolePlay?.()).toBe(true);
      expect(connectedTargets).toContain(armedDest);

      // 再次播放或清空队列会停止上一路 activeRolePlaySource
      rec.pushRolePlayBuffers([fakeBuf]);
      expect(rec.playNextRolePlay?.()).toBe(true);
      expect(stoppedSources).toHaveBeenCalledTimes(1);

      armedStream.getAudioTracks()[0].stop();
      connectedTargets.length = 0;
      rec.pushRolePlayBuffers([fakeBuf]);
      expect(rec.playNextRolePlay?.()).toBe(true);
      expect(connectedTargets).not.toContain(armedDest);

      rec.clearRolePlayQueue();
      expect(stoppedSources).toHaveBeenCalledTimes(3);
    } finally {
      if (prevExport === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).exportFunction;
      } else {
        (globalThis as unknown as Record<string, unknown>).exportFunction = prevExport;
      }
    }
  });

  it('preserves native legacyGetUserMedia when unarmed and intercepts when armed with exportFunction', async () => {
    const { win } = createWindow();
    installFakeAudioContext(win);
    const nativeStream = { id: 'legacy-native' } as unknown as MediaStream;
    const origLegacy = vi.fn((_c: unknown, ok?: (s: MediaStream) => void) => {
      ok?.(nativeStream);
    });
    Object.defineProperty(win.navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });
    (win.navigator as unknown as Record<string, unknown>).webkitGetUserMedia = origLegacy;

    const exportCalls: string[] = [];
    const exportSpy = vi.fn((fn: unknown, target: Record<string, unknown>, opts?: { defineAs?: string }) => {
      if (opts?.defineAs) {
        exportCalls.push(opts.defineAs);
        target[opts.defineAs] = fn;
      }
      return fn;
    });
    const prevExport = (globalThis as unknown as Record<string, unknown>).exportFunction;
    (globalThis as unknown as Record<string, unknown>).exportFunction = exportSpy;
    try {
      const rec = installVirtualMicHook(win) as VirtualMicController;
      expect(exportCalls).toContain('webkitGetUserMedia');

      // 未武装时走原始 legacyGetUserMedia（即使无 mediaDevices 也不报错）
      rec.arm(false);
      let gotUnarmed: MediaStream | null = null;
      (
        win.navigator as unknown as {
          webkitGetUserMedia: (c: unknown, ok: (s: MediaStream) => void, err: (e: unknown) => void) => void;
        }
      ).webkitGetUserMedia(
        { audio: true },
        (s) => {
          gotUnarmed = s;
        },
        () => {},
      );
      expect(origLegacy).toHaveBeenCalledTimes(1);
      expect(gotUnarmed).toBe(nativeStream);

      // 武装后走虚拟麦
      rec.arm(true);
      const armedGot = await new Promise<MediaStream>((resolve, reject) => {
        (
          win.navigator as unknown as {
            webkitGetUserMedia: (c: unknown, ok: (s: MediaStream) => void, err: (e: unknown) => void) => void;
          }
        ).webkitGetUserMedia({ audio: true }, resolve, reject);
      });
      expect(armedGot).toBeTruthy();
      expect(armedGot).not.toBe(nativeStream);
    } finally {
      if (prevExport === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).exportFunction;
      } else {
        (globalThis as unknown as Record<string, unknown>).exportFunction = prevExport;
      }
    }
  });

  it('routes cached unarmed stream via createMediaStreamSource gain mixer and plays via playBuffered', async () => {
    const { win } = createWindow();
    const nativeStream = { id: 'cached-native-stream' } as unknown as MediaStream;
    Object.defineProperty(win.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => nativeStream),
      },
    });

    const gains: Array<{ gain: { value: number }; connect: ReturnType<typeof vi.fn> }> = [];
    const connectedDests: unknown[] = [];
    const startedSources: unknown[] = [];
    const processor = { context: {} };

    class FakeAudioContext {
      resume = vi.fn(() => Promise.resolve());
      createBuffer(channels: number, frames: number, sampleRate: number) {
        const data = Array.from({ length: channels }, () => new Float32Array(frames));
        return {
          numberOfChannels: channels,
          length: frames,
          sampleRate,
          duration: frames / sampleRate,
          getChannelData: (idx: number) => data[idx],
        };
      }
      createBufferSource() {
        const src = {
          buffer: null as unknown,
          connect: vi.fn((target: unknown) => {
            connectedDests.push(target);
          }),
          start: vi.fn(() => {
            startedSources.push(src);
          }),
        };
        return src;
      }
      createMediaStreamDestination() {
        return {
          stream: {
            id: 'persistent-virtual-stream',
            getAudioTracks: () => [{ readyState: 'live', stop: vi.fn() }],
          },
        };
      }
      createGain() {
        const g = {
          gain: { value: 1 },
          connect: vi.fn(),
        };
        gains.push(g);
        return g;
      }
      createMediaStreamSource(stream: MediaStream) {
        return {
          context: this,
          mediaStream: stream,
          connect: vi.fn(),
        };
      }
      decodeAudioData() {
        return Promise.resolve(this.createBuffer(1, 1600, 16000));
      }
    }
    (win as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

    const rec = installVirtualMicHook(win) as VirtualMicController;
    // 未武装时页面初始化拿走原生流并连接到 processor
    const cachedStream = await win.navigator.mediaDevices.getUserMedia({ audio: true });
    expect(cachedStream).toBe(nativeStream);

    const pageCtx = new FakeAudioContext() as unknown as AudioContext;
    const micNode = pageCtx.createMediaStreamSource(cachedStream);
    micNode.connect(processor as unknown as AudioNode);

    // 此时未武装：micGain=1, virtualGain=0
    expect(gains).toHaveLength(2);
    expect(gains[0].gain.value).toBe(1);
    expect(gains[1].gain.value).toBe(0);
    expect(gains[0].connect).toHaveBeenCalledWith(processor);
    expect(gains[1].connect).toHaveBeenCalledWith(processor);

    // 武装并加载音频，页面未重调 getUserMedia 时通过 playBuffered() 注入
    await rec.loadAudioBytes(new Uint8Array([1, 2, 3, 4]), 0.1);
    rec.arm(true);
    expect(gains[0].gain.value).toBe(0);
    expect(gains[1].gain.value).toBe(1);

    const callsBefore = rec.calls;
    expect(rec.playBuffered?.()).toBe(true);
    expect(rec.calls).toBe(callsBefore + 1);
    expect(startedSources).toHaveLength(1);
    expect(connectedDests).toHaveLength(1);

    // 解除武装后恢复原生麦克风增益
    rec.arm(false);
    expect(gains[0].gain.value).toBe(1);
    expect(gains[1].gain.value).toBe(0);
  });

  it('hooks MediaDevices.prototype.getUserMedia and same-origin iframe mediaDevices', async () => {
    const { win, doc } = createWindow();
    const nativeGetUserMedia = vi.fn(async () => ({ id: 'native' }) as unknown as MediaStream);
    class FakeMediaDevices {
      getUserMedia = nativeGetUserMedia;
    }
    FakeMediaDevices.prototype.getUserMedia = nativeGetUserMedia;
    (win as unknown as { MediaDevices: unknown }).MediaDevices = FakeMediaDevices;
    (win as unknown as { AudioContext: unknown }).AudioContext = class {
      resume = vi.fn(() => Promise.resolve());
      createMediaStreamDestination() {
        return { stream: { getAudioTracks: () => [{ readyState: 'live', stop: vi.fn() }] } };
      }
    };
    Object.defineProperty(win.navigator, 'mediaDevices', {
      configurable: true,
      value: new FakeMediaDevices(),
    });

    const iframeStream = { id: 'iframe-native' } as unknown as MediaStream;
    const iframeMd = {
      getUserMedia: vi.fn(async (_constraints?: MediaStreamConstraints) => iframeStream),
    };
    const iframeEl = doc.createElement('iframe');
    Object.defineProperty(iframeEl, 'contentWindow', {
      configurable: true,
      value: { navigator: { mediaDevices: iframeMd } },
    });
    doc.body.appendChild(iframeEl);

    const rec = installVirtualMicHook(win) as VirtualMicController;
    expect(FakeMediaDevices.prototype.getUserMedia).toBe(win.navigator.mediaDevices.getUserMedia);

    rec.arm(true);
    const fromIframe = await iframeMd.getUserMedia({ audio: true } as MediaStreamConstraints);
    expect(fromIframe).not.toBe(iframeStream);
    expect(rec.calls).toBe(1);
  });
});

// --------------------------------------------------------------------------- //
// submit network hook
// --------------------------------------------------------------------------- //

describe('installSubmitNetworkHook', () => {
  function fetchWindow(body: () => string): {
    win: Window & typeof globalThis;
    doc: Document;
    monitor: SubmitMonitor;
  } {
    const { win, doc } = createWindow();
    win.fetch = (async () => ({
      status: 200,
      clone() {
        return {
          text: async () => body(),
        };
      },
    })) as unknown as typeof fetch;
    const monitor = installSubmitNetworkHook(win) as SubmitMonitor;
    return { win, doc, monitor };
  }

  it('tracks /submit network response (code 0 = success)', async () => {
    const { win, monitor } = fetchWindow(() => '{"code":0,"success":true}');
    await win.fetch('/api/exam/submit?x=1', { method: 'POST' });
    await flushMicrotasks();
    expect(monitor.reqCount).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.submitSucceeded).toBe(true);
    expect(monitor.gradingPending).toBe(false);
  });

  it.each([600001, 600002])('records submit business error %i with HTTP 200', async (code) => {
    const { win, monitor } = fetchWindow(() => JSON.stringify({ code, msg: '您的操作过于频繁，请休息几分钟后再继续学习吧!' }));
    await win.fetch('/api/newExploration/submit', { method: 'POST' });
    await flushMicrotasks();
    expect(monitor.lastError).toContain(String(code));
    expect(monitor.lastError).toContain('操作过于频繁');
    expect(monitor.submitSucceeded).toBe(false);
    expect(monitor.gradingPending).toBe(false);
  });

  it('keeps fetch in flight until its submit body is inspected and ignores responses from before reset', async () => {
    const { win } = createWindow();
    let finish!: (body: string) => void;
    let first = true;
    win.fetch = (async () => ({ status: 200, clone: () => ({
      text: () => first
        ? new Promise<string>((resolve) => { finish = resolve; first = false; })
        : Promise.resolve('{"code":0}'),
    }) })) as unknown as typeof fetch;
    const monitor = installSubmitNetworkHook(win)!;
    await win.fetch('/api/newExploration/submit');
    expect(monitor.inFlight).toBe(1);
    monitor.reset();
    await win.fetch('/api/newExploration/submit');
    await flushMicrotasks();
    finish('{"code":600002,"msg":"操作过于频繁"}');
    await flushMicrotasks();
    expect(monitor.reqCount).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.lastError).toBe('');
    expect(monitor.submitSucceeded).toBe(true);
  });

  it('tracks GradeStatus / icorrectId / HTTP 500', async () => {
    const { win, doc } = createWindow();
    let status = 200;
    let body = '{"GradeStatus":0}';
    win.fetch = (async () => ({
      status,
      clone() {
        return { text: async () => body };
      },
    })) as unknown as typeof fetch;
    const monitor = installSubmitNetworkHook(win) as SubmitMonitor;

    await win.fetch('/api/grade/content', { method: 'POST' });
    await flushMicrotasks();
    expect(monitor.gradingPending).toBe(true);

    monitor.reset();
    body = '{"GradeStatus":1}';
    await win.fetch('/api/grade/content');
    await flushMicrotasks();
    expect(monitor.gradingPending).toBe(false);

    monitor.reset();
    body = '{"data":{"icorrectId":123}}';
    await win.fetch('/api/grade/content');
    await flushMicrotasks();
    expect(monitor.gradingPending).toBe(true);

    monitor.reset();
    status = 500;
    body = 'boom';
    await win.fetch('/api/exam/submit');
    await flushMicrotasks();
    expect(monitor.lastError).toContain('HTTP 500');
    expect(monitor.gradingPending).toBe(false);
  });

  it('tracks XMLHttpRequest /grade/content code 10', () => {
    const { win } = createWindow();
    const listeners = new Map<object, Record<string, Array<() => void>>>();
    class FakeXhr {
      status = 200;
      responseText = '';
      open(_method: string, _url: string): void {}
      send(): void {}
      addEventListener(this: object, type: string, callback: () => void): void {
        const target = listeners.get(this) ?? {};
        (target[type] ??= []).push(callback);
        listeners.set(this, target);
      }
      emit(this: object, type: string): void {
        for (const callback of listeners.get(this)?.[type] ?? []) callback();
      }
    }
    win.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    const monitor = installSubmitNetworkHook(win) as SubmitMonitor;

    const xhr = new win.XMLHttpRequest() as unknown as FakeXhr;
    xhr.open('POST', '/api/grade/content');
    xhr.responseText = '{"code":10}';
    xhr.send();
    xhr.emit('loadend');

    expect(monitor.reqCount).toBe(1);
    expect(monitor.inFlight).toBe(0);
    expect(monitor.gradingPending).toBe(true);
  });
});

// --------------------------------------------------------------------------- //
// popups
// --------------------------------------------------------------------------- //

describe('popup cleanup', () => {
  it('clicks known buttons one at a time and stops at the v3 rules popup', () => {
    const { doc } = createWindow(`
      <div class="know-box"><button class="iKnow">ok</button></div>
      <div class="ant-modal-confirm-btns"><button class="ant-btn-primary">ok</button></div>
      <button class="system-info-cloud-ok-button">知道了</button>
      <div role="dialog">
        <div>本单元学习规则</div>
        <button>取消</button>
        <button>我知道了</button>
      </div>
    `);
    const clicked: string[] = [];
    for (const button of doc.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        clicked.push(button.textContent ?? '');
        // 真实弹窗点击后会关闭，这里同步移除避免重复点击同一个按钮
        button.remove();
      });
    }
    // P1-2：每轮最多点 1 个（与 Python `_click_known_buttons` 一致）
    expect(dismissKnownPopups(doc)).toBe(1);
    expect(clicked).toEqual(['ok']);
    expect(dismissKnownPopups(doc)).toBe(1);
    expect(clicked).toEqual(['ok', 'ok']);
    expect(dismissKnownPopups(doc)).toBe(1);
    expect(clicked).toEqual(['ok', 'ok', '知道了']);
    expect(dismissKnownPopups(doc)).toBe(1);
    expect(clicked).toEqual(['ok', 'ok', '知道了', '我知道了']);
    expect(dismissKnownPopups(doc)).toBe(0);
  });

  it('never auto-clicks a submit / abandon confirmation modal', () => {
    const { doc } = createWindow(`
      <div class="ant-modal-confirm" role="dialog">
        <div class="ant-modal-body">确定要提交本次作业吗？还有 2 题未作答</div>
        <div class="ant-modal-confirm-btns">
          <button class="ant-btn-primary" id="submit">确定</button>
        </div>
      </div>
      <div class="ant-modal-confirm" role="dialog">
        <div class="ant-modal-body">系统提示</div>
        <div class="ant-modal-confirm-btns">
          <button class="ant-btn-primary" id="safe">我知道了</button>
        </div>
      </div>
    `);
    const clicked: string[] = [];
    for (const button of doc.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        clicked.push(button.id);
        button.remove();
      });
    }
    // 单次最多点 1 个，且只能点到安全的那个
    expect(dismissKnownPopups(doc)).toBe(1);
    expect(clicked).toEqual(['safe']);
    // 安全弹窗关闭后只剩提交确认弹窗 → 一个也不能点
    expect(dismissKnownPopups(doc)).toBe(0);
    expect(dismissKnownPopups(doc)).toBe(0);
    expect(clicked).toEqual(['safe']);
    expect(doc.getElementById('submit')).toBeTruthy();
  });

  it('auto-closes a learning-deadline notice that mentions a non-scoring submission', () => {
    const { doc } = createWindow(`
      <div class="know-box">
        <div>学习截止时间已过，你可以继续学习，但本次提交得分不计入学习成绩</div>
        <button class="iKnow">我知道了</button>
      </div>
    `);
    const button = doc.querySelector('button');
    button?.addEventListener('click', () => button.remove());
    expect(dismissKnownPopups(doc)).toBe(1);
    expect(button?.isConnected).toBe(false);
  });

  it('clicks the idle timeout confirmation whenever its dialog is found', () => {
    const { doc } = createWindow(`
      <section class="session-dialog">
        <header>提示</header>
        <p>由于你长时间未操作，请点确定继续使用。</p>
        <button>确定</button>
      </section>
    `);
    const button = doc.querySelector('button');
    const clicked = vi.fn();
    button?.addEventListener('click', clicked);

    expect(dismissKnownPopups(doc)).toBe(1);
    expect(clicked).toHaveBeenCalledOnce();
  });

  it('does not click a different confirmation dialog that only says 确定', () => {
    const { doc } = createWindow(`
      <section class="session-dialog">
        <p>确定要提交本次作业吗？</p>
        <button>确定</button>
      </section>
    `);
    const clicked = vi.fn();
    doc.querySelector('button')?.addEventListener('click', clicked);

    expect(dismissKnownPopups(doc)).toBe(0);
    expect(clicked).not.toHaveBeenCalled();
  });

  it('never auto-clicks 是否提交 / 提交后不可修改 confirmations', () => {
    const first = createWindow(`
      <div class="ant-modal-confirm" role="dialog">
        <div class="ant-modal-body">是否提交本次作业？</div>
        <div class="ant-modal-confirm-btns">
          <button class="ant-btn-primary">确定</button>
        </div>
      </div>
    `);
    const firstClick = vi.fn();
    first.doc.querySelector('button')?.addEventListener('click', firstClick);
    expect(dismissKnownPopups(first.doc)).toBe(0);
    expect(firstClick).not.toHaveBeenCalled();

    const second = createWindow(`
      <div class="ant-modal" role="dialog">
        <div>提交后不可修改，是否继续？</div>
        <button>提交</button>
      </div>
    `);
    const secondClick = vi.fn();
    second.doc.querySelector('button')?.addEventListener('click', secondClick);
    expect(dismissKnownPopups(second.doc)).toBe(0);
    expect(secondClick).not.toHaveBeenCalled();
  });

  it('starts and stops the watcher', async () => {
    vi.useFakeTimers();
    try {
      const { win, doc } = createWindow(
        '<button class="system-info-cloud-ok-button">ok</button>',
      );
      const clicked = vi.fn();
      doc.querySelector('button')?.addEventListener('click', clicked);
      const stop = startPopupWatcher(win, 1000);
      expect(clicked).toHaveBeenCalledTimes(1);
      stop();
      vi.advanceTimersByTime(3000);
      expect(clicked).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('installs a single popup watcher per window (P1-2)', () => {
    vi.useFakeTimers();
    try {
      const buttons = Array.from(
        { length: 4 },
        (_, index) => `<button class="system-info-cloud-ok-button">ok${index}</button>`,
      ).join('');
      const { win, doc } = createWindow(buttons);
      const clicked: string[] = [];
      for (const button of doc.querySelectorAll('button')) {
        button.addEventListener('click', () => {
          clicked.push(button.textContent ?? '');
          button.remove();
        });
      }
      const first = startPopupWatcher(win, 1000);
      const second = startPopupWatcher(win, 1000);
      // 重复调用复用同一个停止函数 / 同一个定时器
      expect(second).toBe(first);
      expect(clicked).toEqual(['ok0']);
      vi.advanceTimersByTime(1000);
      expect(clicked).toEqual(['ok0', 'ok1']);
      vi.advanceTimersByTime(1000);
      expect(clicked).toEqual(['ok0', 'ok1', 'ok2']);
      first();
      vi.advanceTimersByTime(5000);
      expect(clicked).toEqual(['ok0', 'ok1', 'ok2']);
    } finally {
      vi.useRealTimers();
    }
  });
});

// --------------------------------------------------------------------------- //
// 学习时长页面状态
// ---------------------------------------------------------------------------

describe('studyPageStatus', () => {
  it('waits while the document is still loading or shows a full-page spinner', () => {
    const { doc } = createReadyWindow('<div>content</div>');
    expect(studyPageStatus(null)).toBe('waiting');
    expect(studyPageStatus(doc)).toBe('ready');

    const spinner = createReadyWindow(
      '<div class="ant-spin ant-spin-spinning"></div><div>content</div>',
    );
    expect(studyPageStatus(spinner.doc)).toBe('waiting');

    const mask = createReadyWindow('<div class="el-loading-mask"></div>');
    expect(studyPageStatus(mask.doc)).toBe('waiting');

    // 隐藏的遮罩不算
    const hiddenMask = createReadyWindow(
      '<div class="el-loading-mask" style="display:none"></div>',
    );
    expect(studyPageStatus(hiddenMask.doc)).toBe('ready');
  });

  it('returns confirm for a dangerous dialog and never clicks it', () => {
    const { doc } = createReadyWindow(`
      <div class="ant-modal-confirm" role="dialog">
        <div class="ant-modal-body">确定要提交本次作业吗？还有 2 题未作答</div>
        <div class="ant-modal-confirm-btns">
          <button class="ant-btn-primary">确定</button>
        </div>
      </div>
    `);
    const clicked = vi.fn();
    doc.querySelector('button')?.addEventListener('click', clicked);
    expect(studyPageStatus(doc)).toBe('confirm');
    expect(clicked).not.toHaveBeenCalled();
  });

  it('dismisses the idle-timeout dialog and the safe learning notice', () => {
    const idle = createReadyWindow(`
      <section class="session-dialog">
        <p>由于你长时间未操作，请点确定继续使用。</p>
        <button>确定</button>
      </section>
    `);
    const continueStudy = vi.fn();
    idle.doc.querySelector('button')?.addEventListener('click', continueStudy);
    expect(studyPageStatus(idle.doc)).toBe('ready');
    expect(continueStudy).toHaveBeenCalledOnce();

    const notice = createReadyWindow(`
      <div class="know-box">
        <div>学习截止时间已过，你可以继续学习，但本次提交得分不计入学习成绩</div>
        <button class="iKnow">我知道了</button>
      </div>
    `);
    const dismissed = vi.fn();
    notice.doc.querySelector('button')?.addEventListener('click', dismissed);
    expect(studyPageStatus(notice.doc)).toBe('ready');
    expect(dismissed).toHaveBeenCalledOnce();
  });

  it('auto-plays media and falls back to muted playback when rejected', async () => {
    const { doc } = createReadyWindow('<video id="clip" src="https://cdn.test/a.mp4"></video>');
    const video = doc.querySelector('video')!;
    let attempts = 0;
    (video as unknown as { play: () => Promise<void> }).play = () => {
      attempts += 1;
      return attempts === 1
        ? Promise.reject(new Error('NotAllowedError'))
        : Promise.resolve();
    };
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    Object.defineProperty(video, 'ended', { configurable: true, value: false });

    expect(studyPageStatus(doc, { muteMedia: true })).toBe('ready');
    expect(video.muted).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(attempts).toBe(2);
    expect(video.muted).toBe(true);
  });

  it('auto-plays a hidden <audio> source but never a hidden <video>', async () => {
    const { doc } = createReadyWindow(`
      <video id="hidden-video" style="display:none" src="https://cdn.test/a.mp4"></video>
      <audio id="hidden-audio" style="display:none">
        <source src="https://cdn.test/a.mp3" />
      </audio>
    `);
    const video = doc.getElementById('hidden-video') as HTMLVideoElement;
    const audio = doc.getElementById('hidden-audio') as HTMLAudioElement;
    const play = (element: HTMLMediaElement) => {
      const spy = vi.fn(() =>
        Promise.reject(new Error('NotAllowedError')) as Promise<void>,
      );
      Object.defineProperty(element, 'paused', { configurable: true, value: true });
      Object.defineProperty(element, 'ended', { configurable: true, value: false });
      (element as unknown as { play: () => Promise<void> }).play = spy;
      return spy;
    };
    const videoPlay = play(video);
    const audioPlay = play(audio);

    expect(studyPageStatus(doc)).toBe('ready');
    // 隐藏的 <video> 不唤醒（不计入学习时长）
    expect(videoPlay).not.toHaveBeenCalled();
    expect(video.muted).toBe(false);
    // 隐藏但有播放源的 <audio> 仍自动播放，被拒后静音重试
    expect(audioPlay).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(audioPlay).toHaveBeenCalledTimes(2);
    expect(audio.muted).toBe(true);
  });

  it('keepAlive dispatches mousemove without clicking any button', () => {
    const { win, doc } = createReadyWindow(
      '<button id="danger">确定</button><div style="height:4000px"></div>',
    );
    const clicked = vi.fn();
    doc.querySelector('button')?.addEventListener('click', clicked);
    const moves: string[] = [];
    doc.body.addEventListener('mousemove', () => moves.push('body'));
    const scrolls: number[] = [];
    // JSDOM 没有布局引擎，`scrollHeight` 恒为 0：显式声明「页面可滚动」
    Object.defineProperty(doc.documentElement, 'scrollHeight', {
      configurable: true,
      value: 4000,
    });
    Object.defineProperty(win, 'scrollBy', {
      configurable: true,
      value: (_x: number, y: number) => scrolls.push(y),
    });

    expect(studyPageStatus(doc, { keepAlive: true })).toBe('ready');
    expect(moves).toEqual(['body']);
    expect(clicked).not.toHaveBeenCalled();
    expect(scrolls).toEqual([48]);

    // 交替方向反向滚动
    expect(studyPageStatus(doc, { keepAlive: true })).toBe('ready');
    expect(scrolls).toEqual([48, -48]);

    // 不带 keepAlive 时完全不产生事件
    expect(studyPageStatus(doc)).toBe('ready');
    expect(moves).toEqual(['body', 'body']);
  });
});

// --------------------------------------------------------------------------- //
// React input / PDF / score / analysis
// --------------------------------------------------------------------------- //

describe('dom utilities', () => {
  it('setReactInputValue writes value and fires React-compatible events', () => {
    const { win, doc } = createWindow('<input id="answer" />');
    const input = doc.getElementById('answer') as HTMLInputElement;
    input.value = 'old';
    const tracked: string[] = [];
    (input as unknown as { _valueTracker: { setValue(value: string): void } })._valueTracker = {
      setValue(value: string) {
        tracked.push(value);
      },
    };
    const events: Array<{ type: string; data?: string | null }> = [];
    for (const type of ['input', 'compositionend', 'change', 'blur']) {
      input.addEventListener(type, (event) => {
        events.push({
          type,
          data: (event as InputEvent).data ?? null,
        });
      });
    }

    const value = setReactInputValue(input, 'hello world', win);
    expect(value).toBe('hello world');
    expect(input.value).toBe('hello world');
    expect(tracked).toEqual(['old']);
    expect(events.map((item) => item.type)).toEqual([
      'input',
      'compositionend',
      'change',
      'blur',
    ]);
    expect(events[0].data).toBe('hello world');
    expect(fillTextInputVerified(input, '  verified  ', win)).toBe(true);
    expect(input.value).toBe('  verified  ');
  });

  it('setReactInputValue uses the element realm prototype setter', () => {
    const { win, doc } = createWindow('<input id="answer" />');
    const input = doc.getElementById('answer') as HTMLInputElement;
    const proto = Object.getPrototypeOf(input) as object;
    const original = Object.getOwnPropertyDescriptor(proto, 'value');
    expect(original?.set).toBeTypeOf('function');
    let setterCalls = 0;
    Object.defineProperty(proto, 'value', {
      configurable: true,
      get: original!.get,
      set(this: HTMLInputElement, value: string) {
        setterCalls += 1;
        original!.set!.call(this, value);
      },
    });
    try {
      expect(setReactInputValue(input, 'realm-value', win)).toBe('realm-value');
      expect(setterCalls).toBe(1);
      expect(input.value).toBe('realm-value');
    } finally {
      Object.defineProperty(proto, 'value', original!);
    }
  });

  it('isReallyVisible tolerates JSDOM (no layout) but respects styles', () => {
    const { win, doc } = createWindow(
      '<div id="ok">ok</div><div id="hidden" style="display:none">x</div><div id="parent" style="visibility:hidden"><span id="child">x</span></div>',
    );
    expect(isReallyVisible(doc.getElementById('ok'), win)).toBe(true);
    expect(isReallyVisible(doc.getElementById('hidden'), win)).toBe(false);
    expect(isReallyVisible(doc.getElementById('child'), win)).toBe(false);
  });

  it('buildMinimalPdfBytes produces a valid minimal PDF', () => {
    const bytes = buildMinimalPdfBytes('Hello PDF (test) answer');
    const text = new TextDecoder('latin1').decode(bytes);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/BaseFont /Helvetica');
    expect(text).toContain('(Hello PDF \\(test\\) answer) Tj');
    expect(text).toContain('xref');
    expect(text).toContain('%%EOF');
    const startxref = /startxref\n(\d+)/.exec(text);
    expect(startxref).not.toBeNull();
    const offset = Number(startxref?.[1] ?? 0);
    expect(text.slice(offset, offset + 4)).toBe('xref');
  });

  it('attachPdfToFileInput writes files and dispatches events', () => {
    const { win, doc } = createWindow('<input id="file" type="file" />');
    const input = doc.getElementById('file') as HTMLInputElement;
    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));
    expect(attachPdfToFileInput(input, 'my voice', 'answer.pdf')).toBe(true);
    const files = input.files as unknown as File[];
    expect(files.length).toBe(1);
    expect(files[0].name).toBe('answer.pdf');
    expect(files[0].type).toBe('application/pdf');
    expect(events).toEqual(['input', 'change']);
  });

  it('readPageScore prefers summary text and ignores navigation', () => {
    const { doc } = createWindow(`
      <nav>得分 99</nav>
      <div>最终得分：85.5</div>
    `);
    expect(readPageScore(doc)).toBe(85.5);

    const second = createWindow(
      '<div class="score_layout">80</div><div class="score_layout">90</div>',
    );
    expect(readPageScore(second.doc)).toBe(85);
  });

  it('readAnswerAnalysis returns visible analysis text only', () => {
    const { doc } = createWindow(`
      <div class="analysis" style="display:none">正确答案：A</div>
      <div class="answer-content">正确答案：B，因为上下文提示。</div>
    `);
    const text = readAnswerAnalysis(doc);
    expect(text).toContain('正确答案：B');
    expect(text).not.toContain('正确答案：A');
  });

  it('readPublishGroupScore reads only the given group score', () => {
    const { doc } = createWindow(`
      <div id="group-a">
        <div class="q-header_score"><span class="scoreTotal">100</span></div>
        <div class="editor-content">得分：42.5 分 within the question body</div>
      </div>
      <div id="group-b">
        <div class="q-header_score">最终得分：89.6 分</div>
        <div class="q-answer-and-analysis_answersBlockView__x">得分：100 分</div>
      </div>
      <div id="group-c">
        <div class="editor-content">得分：100 分</div>
      </div>
      <div id="group-d">
        <div class="q-header_score">尚未评分</div>
      </div>
    `);
    expect(readPublishGroupScore(doc.getElementById('group-a')!)).toBe(100);
    expect(readPublishGroupScore(doc.getElementById('group-b')!)).toBe(89.6);
    // 题组内没有得分（只有题目正文 / 答案解析里的“得分”）→ null
    expect(readPublishGroupScore(doc.getElementById('group-c')!)).toBeNull();
    expect(readPublishGroupScore(doc.getElementById('group-d')!)).toBeNull();
  });

  it('readPublishGroupsScore averages scored groups and ignores unscored ones', () => {
    const { doc } = createWindow(`
      <div id="g1"><div class="scoreTotal">100</div></div>
      <div id="g2"><div class="q-header_score">得分：89.6 分</div></div>
      <div id="g3"><div class="q-header_score">待评分</div></div>
    `);
    const all = [...doc.querySelectorAll('#g1, #g2, #g3')];
    expect(readPublishGroupsScore(all)).toBe(94.8);
    expect(readPublishGroupsScore([doc.getElementById('g2')!])).toBe(89.6);
    expect(readPublishGroupsScore([])).toBeNull();
    expect(readPublishGroupsScore([doc.getElementById('g3')!])).toBeNull();
  });

  it('readPublishGroupsAnalysis joins v3 answer/analysis containers', () => {
    const { doc } = createWindow(`
      <div id="ga">
        <div class="q-answer-and-analysis_answersBlockView__x">答案：B</div>
        <div class="q-answer-and-analysis_analysisBlock__y">整题解析：上下文提示</div>
      </div>
      <div id="gb"><div class="analysis">正确答案：C 因为语法</div></div>
      <div id="gc"><div class="editor-content">不属于解析的正文</div></div>
    `);
    const text = readPublishGroupsAnalysis([
      doc.getElementById('ga')!,
      doc.getElementById('gb')!,
      doc.getElementById('gc')!,
    ]);
    expect(text).toContain('答案：B');
    expect(text).toContain('整题解析：上下文提示');
    expect(text).toContain('正确答案：C');
    expect(text).not.toContain('不属于解析的正文');
    expect(readPublishGroupsAnalysis([])).toBe('');
  });

  it('extractImagesAsDataUrls uses fetcher and caps at 4', async () => {
    const { doc } = createWindow(`
      <div id="box">
        <img src="https://cdn.example/a.png" />
        <img data-src="https://cdn.example/b.jpg" />
        <img src="data:image/gif;base64,AAAA" />
        <img src="https://cdn.example/c.png" />
        <img src="https://cdn.example/d.png" />
        <img src="https://cdn.example/e.png" />
      </div>
    `);
    const fetcher = vi.fn(async () => ({
      bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      contentType: 'image/png',
    }));
    const urls = await extractImagesAsDataUrls(
      [doc.getElementById('box') as Element],
      fetcher,
    );
    expect(urls).toHaveLength(4);
    expect(urls[0].startsWith('data:image/png;base64,')).toBe(true);
    expect(urls[2]).toBe('data:image/gif;base64,AAAA');
    expect(fetcher).toHaveBeenCalledTimes(3);
    const headers = (fetcher.mock.calls[0] as unknown[])[1];
    expect(headers).toEqual({ Referer: 'https://ucontent.unipus.cn/' });
  });

  it('default image fetcher accepts cross-realm ArrayBuffers', async () => {
    const { doc } = createWindow('<div id="box"><img src="https://cdn.example/a.png" /></div>');
    const foreign = runInNewContext('new ArrayBuffer(8)') as ArrayBuffer;
    expect(foreign instanceof ArrayBuffer).toBe(false);
    const adapter: GmAdapter = {
      getValue<T>(_key: string, fallback: T): T {
        return fallback;
      },
      setValue(): void {
        // ignore
      },
      deleteValue(): void {
        // ignore
      },
      listValues(): string[] {
        return [];
      },
      registerMenuCommand(): unknown {
        return 1;
      },
      request(details) {
        queueMicrotask(() => {
          details.onload?.({
            status: 200,
            statusText: 'OK',
            readyState: 4,
            response: foreign,
            responseHeaders: 'content-type: image/png',
          });
        });
        return { abort: (): void => undefined };
      },
      pageWindow() {
        return null;
      },
    };
    setGmAdapterForTest(adapter);
    try {
      const urls = await extractImagesAsDataUrls([doc.getElementById('box') as Element]);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toMatch(/^data:image\/png;base64,/);
    } finally {
      setGmAdapterForTest(null);
      resetGmMemoryForTest();
    }
  });

  it('waitForCondition resolves on truthy and rejects on timeout', async () => {
    let value = 0;
    const pending = waitForCondition(() => (value > 0 ? value : null), 1000, 10);
    setTimeout(() => {
      value = 7;
    }, 10);
    await expect(pending).resolves.toBe(7);
    await expect(waitForCondition(() => null, 20, 5)).rejects.toThrow(/等待条件超时/);
  });
});

// --------------------------------------------------------------------------- //
// bootstrapDocumentStart
// --------------------------------------------------------------------------- //

describe('bootstrapDocumentStart', () => {
  it('is idempotent and installs all hooks', () => {
    const { win, doc } = createWindow(
      '<button class="system-info-cloud-ok-button">ok</button>',
    );
    const first = bootstrapDocumentStart(win);
    expect(first.installed).toBe(true);
    const second = bootstrapDocumentStart(win);
    expect(second.installed).toBe(false);
    expect((win as unknown as { __ucRec?: unknown }).__ucRec).toBeTruthy();
    expect(
      (win as unknown as { __unipusSubmitMonitor?: unknown }).__unipusSubmitMonitor,
    ).toBeTruthy();
    expect(doc.hidden).toBe(false);
    expect(
      (win as unknown as { __unipusOpenCapture?: { active: boolean } })
        .__unipusOpenCapture,
    ).toBeTruthy();
    first.stop();
  });

  it('passes window.open through untouched while capture is idle', () => {
    const { win } = createWindow();
    const calls: unknown[] = [];
    (win as unknown as { open: (...args: unknown[]) => null }).open = (
      url: unknown,
    ) => {
      calls.push(url);
      return null;
    };
    const capture = installOpenCapture(win);
    expect(capture).toBeTruthy();
    expect(capture?.active).toBe(false);
    expect(capture?.redirectSameTab).toBe(true);
    expect(installOpenCapture(win)).toBe(capture);

    win.open('https://evil.example/whatever');
    expect(calls).toEqual(['https://evil.example/whatever']);
    expect(capture?.urls).toEqual([]);
  });

  it('records and follows captured window.open URLs in the same tab', () => {
    const { win } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    const nativeCalls: unknown[] = [];
    (win as unknown as { open: (...args: unknown[]) => null }).open = (
      url: unknown,
    ) => {
      nativeCalls.push(url);
      return null;
    };
    const capture = installOpenCapture(win)!;
    capture.active = true;
    win.open('https://ucloud.unipus.cn/app/cmgt/resource-detail/1#opened');
    expect(capture.urls).toEqual([
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1#opened',
    ]);
    expect(win.location.href).toContain('#opened');
    expect(nativeCalls).toHaveLength(0);

    capture.active = false;
    const before = win.location.href;
    win.open('https://ucloud.unipus.cn/app/cmgt/resource-detail/1#ignored');
    expect(capture.urls).toHaveLength(1);
    expect(win.location.href).toBe(before);
    expect(nativeCalls).toHaveLength(1);
  });

  it('passes empty / about:blank window.open through untouched (P1-4)', () => {
    const { win } = createWindow(undefined, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    const calls: Array<{ url: unknown; target?: string }> = [];
    const fakeWindow = { id: 'native-window' } as unknown as Window;
    (win as unknown as { open: (...args: unknown[]) => Window | null }).open = (
      url?: unknown,
      target?: unknown,
    ) => {
      calls.push({ url, target: target as string | undefined });
      return fakeWindow;
    };
    const capture = installOpenCapture(win)!;
    capture.active = true;

    // 站点「先开窗再 document.write」的写法：绝不能返回 null
    expect(win.open('')).toBe(fakeWindow);
    expect(win.open('about:blank')).toBe(fakeWindow);
    expect(calls.map((call) => call.url)).toEqual(['', 'about:blank']);
    expect(capture.urls).toEqual([]);

    // 真实任务 URL（相对路径）：解析后同标签页跳转 + 立即失活
    win.open('#task-2');
    expect(capture.urls).toEqual(['#task-2']);
    // `new URL('#task-2', pageUrl)` 已把相对路径解析为当前页面的绝对地址
    expect(win.location.href).toBe(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1#task-2',
    );
    expect(capture.active).toBe(false);

    // 失活后透传原生，不再误吞后续弹窗
    win.open('https://example.com/other');
    expect(calls.map((call) => call.url)).toEqual([
      '',
      'about:blank',
      'https://example.com/other',
    ]);
    expect(capture.urls).toHaveLength(1);
  });
});

// --------------------------------------------------------------------------- //
// frame bridge
// --------------------------------------------------------------------------- //

describe('FrameBridge', () => {
  it('validates unipus origins', () => {
    expect(isUnipusOrigin('https://ucontent.unipus.cn')).toBe(true);
    expect(isUnipusOrigin('https://ipub.unipus.cn')).toBe(true);
    expect(isUnipusOrigin('https://unipus.cn')).toBe(true);
    expect(isUnipusOrigin('http://ipub.unipus.cn')).toBe(false);
    expect(isUnipusOrigin('https://evil.example')).toBe(false);
    expect(isUnipusOrigin('https://unipus.cn.evil.com')).toBe(false);
  });

  it('performs RPC success / error / notification', async () => {
    const host = createWindow(undefined, 'https://ucontent.unipus.cn/publishpc_default/pc.html');
    const child = createWindow(undefined, 'https://ipub.unipus.cn/learner/index.html');
    linkWindows(host, child);

    const bridgeHost = new FrameBridgeHost({ win: host.win });
    const bridgeChild = new FrameBridgeChild({ win: child.win, parent: host.win });
    bridgeChild.registerHandler('ping', (payload) => ({
      pong: true,
      payload,
    }));
    bridgeChild.registerHandler('boom', () => {
      throw new Error('kaboom');
    });

    await expect(
      bridgeHost.call<{ pong: boolean; payload: number }>(
        child.win,
        'ping',
        { n: 1 },
        1000,
      ),
    ).resolves.toEqual({ pong: true, payload: { n: 1 } });
    await expect(bridgeHost.call(child.win, 'boom', null, 1000)).rejects.toThrow(
      'kaboom',
    );

    const notifications: unknown[] = [];
    bridgeHost.onNotification('progress', (payload) => notifications.push(payload));
    bridgeChild.notifyParent('progress', { percent: 50 });
    expect(notifications).toEqual([{ percent: 50 }]);

    bridgeChild.dispose();
    bridgeHost.dispose();
    await expect(bridgeHost.call(child.win, 'ping', null, 50)).rejects.toThrow(
      /Bridge disposed/,
    );
  });

  it('rejects wrong origins and times out', async () => {
    const host = createWindow(undefined, 'https://ucontent.unipus.cn/pc.html');
    const child = createWindow(undefined, 'https://ipub.unipus.cn/learner/index.html');
    linkWindows(host, child);

    const hostileHost = new FrameBridgeHost({
      win: host.win,
      allowOrigin: 'https://evil.example',
    });
    const bridgeChild = new FrameBridgeChild({ win: child.win, parent: host.win });
    bridgeChild.registerHandler('ping', () => 'pong');
    await expect(hostileHost.call(child.win, 'ping', null, 30)).rejects.toThrow(
      /timeout/,
    );
    hostileHost.dispose();
    bridgeChild.dispose();

    const bridgeHost = new FrameBridgeHost({ win: host.win });
    await expect(bridgeHost.call(child.win, 'missing', null, 30)).rejects.toThrow(
      /timeout/,
    );
    bridgeHost.dispose();
  });

  it('supports AbortSignal', async () => {
    const host = createWindow(undefined, 'https://ucontent.unipus.cn/pc.html');
    const child = createWindow(undefined, 'https://ipub.unipus.cn/learner/index.html');
    linkWindows(host, child);
    const bridgeHost = new FrameBridgeHost({ win: host.win });
    const controller = new AbortController();
    const promise = bridgeHost.call(
      child.win,
      'ping',
      null,
      { timeoutMs: 5000, signal: controller.signal },
    );
    controller.abort();
    await expect(promise).rejects.toThrow(/aborted/);
    bridgeHost.dispose();
  });

  it('ignores messages from a disallowed child origin', async () => {
    const host = createWindow(undefined, 'https://ucontent.unipus.cn/pc.html');
    const child = createWindow(undefined, 'https://evil.example/learner/index.html');
    linkWindows(host, child);
    const bridgeHost = new FrameBridgeHost({ win: host.win, allowOrigin: 'https://ipub.unipus.cn' });
    const bridgeChild = new FrameBridgeChild({ win: child.win, parent: host.win });
    bridgeChild.registerHandler('ping', () => 'pong');
    await expect(bridgeHost.call(child.win, 'ping', null, 30)).rejects.toThrow(/timeout/);
    bridgeHost.dispose();
    bridgeChild.dispose();
    expect(BRIDGE_CHANNEL).toBe('UNIPUS_AI_HELPER_BRIDGE_V1');
  });
});

// --------------------------------------------------------------------------- //
// 页面级钩子的安装目标（round-5 P0-1）
// --------------------------------------------------------------------------- //

describe('page hook target', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to the page window (unsafeWindow) instead of the sandbox window (P0-1)', () => {
    // @grant 非空时脚本跑在沙箱 window 里，页面真实窗口（unsafeWindow）是另一个对象。
    // 显式不传 `win` 时，所有页面级钩子都必须落到 unsafeWindow，否则页面侧读不到。
    const page: Record<string, any> = { navigator: {} };
    vi.stubGlobal('unsafeWindow', page);

    const monitor = installSubmitNetworkHook();
    expect(monitor).toBeTruthy();
    expect(page.__unipusSubmitMonitor).toBe(monitor);
    expect((globalThis as Record<string, any>).__unipusSubmitMonitor).toBeUndefined();

    const capture = installOpenCapture();
    expect(capture).toBeTruthy();
    expect(page.__unipusOpenCapture).toBe(capture);

    const mic = installVirtualMicHook();
    expect(mic).toBeTruthy();
    expect(page.__ucRec).toBe(mic);

    // `setBackgroundGuardEventAllowance` 的兜底读取不得抛错
    expect(() => setBackgroundGuardEventAllowance(null, true)).not.toThrow();
  });

  it('uses Firefox exportFunction when available and falls back to direct assignment on error', async () => {
    const exported: string[] = [];
    const mediaDevicesA: Record<string, unknown> = {};
    const fakeStream = { id: 'stream-a' } as unknown as MediaStream;
    class FakeAudioContext {
      createMediaStreamDestination() {
        return { stream: fakeStream };
      }
      decodeAudioData(buf: ArrayBuffer) {
        return Promise.resolve({
          duration: buf.byteLength / 1000,
          sampleRate: 44100,
          numberOfChannels: 1,
          length: buf.byteLength,
        } as unknown as AudioBuffer);
      }
    }
    const pageA: Record<string, any> = {
      navigator: { mediaDevices: mediaDevicesA },
      AudioContext: FakeAudioContext,
      Promise,
      Uint8Array,
    };
    vi.stubGlobal('exportFunction', (fn: unknown, target: Record<string, unknown>, opts?: { defineAs?: string }) => {
      if (opts?.defineAs) {
        exported.push(opts.defineAs);
        target[opts.defineAs] = fn;
      }
      return fn;
    });

    const micA = installVirtualMicHook(pageA as unknown as Window)!;
    expect(exported).toEqual(['getUserMedia', 'getDisplayMedia']);
    expect(typeof mediaDevicesA.getUserMedia).toBe('function');
    const decoded = await micA.decodeAudioBytes?.(new Uint8Array([1, 2, 3, 4]));
    expect(decoded?.duration).toBeCloseTo(0.004, 6);

    // exportFunction 抛错时必须回退直接赋值并打 warn 日志，不能让虚拟麦静默失效
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const mediaDevicesB: Record<string, unknown> = {};
    const pageB: Record<string, any> = {
      navigator: { mediaDevices: mediaDevicesB },
      AudioContext: FakeAudioContext,
      Promise,
      Uint8Array,
    };
    vi.stubGlobal('exportFunction', () => {
      throw new Error('Xray export denied');
    });

    const micB = installVirtualMicHook(pageB as unknown as Window)!;
    expect(typeof mediaDevicesB.getUserMedia).toBe('function');
    expect(typeof mediaDevicesB.getDisplayMedia).toBe('function');
    expect(warnSpy).toHaveBeenCalled();
    micB.arm(true);
    const displayStream = await (mediaDevicesB.getDisplayMedia as () => Promise<MediaStream>)();
    expect(displayStream).toBe(fakeStream);
    warnSpy.mockRestore();
  });

  it('decodeAudioBytes prefers 1-arg Promise decodeAudioData and falls back to callback form', async () => {
    const calls: number[] = [];
    class CallbackOnlyAudioContext {
      createMediaStreamDestination() {
        return { stream: {} };
      }
      decodeAudioData(
        _buf: ArrayBuffer,
        onSuccess?: (b: AudioBuffer) => void,
        _onError?: (e: unknown) => void,
      ) {
        calls.push(arguments.length);
        if (arguments.length < 2) {
          throw new TypeError('callback required');
        }
        onSuccess?.({
          duration: 1.5,
          sampleRate: 48000,
          numberOfChannels: 1,
          length: 72000,
        } as unknown as AudioBuffer);
      }
    }
    const page: Record<string, any> = {
      navigator: { mediaDevices: {} },
      AudioContext: CallbackOnlyAudioContext,
      Promise,
      Uint8Array,
    };
    const mic = installVirtualMicHook(page as unknown as Window)!;
    const decoded = await mic.decodeAudioBytes?.(new Uint8Array([9, 8, 7, 6]).buffer);
    expect(decoded?.duration).toBe(1.5);
    expect(calls).toEqual([1, 3]);
  });
});

describe('elementText media fallback stripping (#123)', () => {
  it('ignores <audio>/<video> fallback text even when innerText is empty or missing', () => {
    const { doc } = createWindow(`
      <div id="audio-only"><audio src="https://cdn.example/a.mp3">Your browser doesn't support the audio element.</audio></div>
      <div id="mixed"><span>Hello world</span><audio>Your browser doesn't support the audio element.</audio></div>
    `);
    const audioOnly = doc.querySelector('#audio-only')!;
    const mixed = doc.querySelector('#mixed')!;
    expect(elementText(audioOnly).trim()).toBe('');
    expect(elementText(mixed).trim()).toBe('Hello world');

    // 模拟真实浏览器里元素隐藏/未布局时 innerText === '' 的路径
    Object.defineProperty(audioOnly, 'innerText', { configurable: true, value: '' });
    Object.defineProperty(mixed, 'innerText', { configurable: true, value: '' });
    expect(elementText(audioOnly).trim()).toBe('');
    expect(elementText(mixed).trim()).toBe('Hello world');
  });
});
