// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import type { UserConfig } from '../src/types/models';
import type { AccuracyController } from '../src/core/accuracyControl';
import { DEFAULT_CONFIG } from '../src/core/config';
import { PublishTaskScope } from '../src/browser/navigator';
import { PublishQuestionParser } from '../src/solvers/v3Parser';
import { TaskOrchestrator } from '../src/solvers/orchestrator';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

function createWindow(
  html: string,
  url = 'https://ipub.unipus.cn/learner/course-v3/abc',
): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url,
  });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
}

function fakeClock(start = 0): {
  now: () => number;
  sleepFn: (ms: number) => Promise<void>;
} {
  let time = start;
  return {
    now: () => time,
    sleepFn: async (ms: number) => {
      time += ms;
      await Promise.resolve();
    },
  };
}

function config(extra: Partial<UserConfig> = {}): UserConfig {
  return {
    ...DEFAULT_CONFIG,
    api_key: 'k',
    base_url: 'https://api.test/v1',
    model: 'm',
    ...extra,
  };
}

function createDom(html: string, url = 'https://ipub.unipus.cn/learner/course-v3/surgical17') {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  const win = dom.window as unknown as Window & typeof globalThis;
  return { dom, win, doc: win.document as Document };
}

function disabledAccuracy(): AccuracyController {
  return {
    enabled: false,
    applyToItems: (items: Array<readonly [unknown, string]>) => [items.map(([, value]) => value), 0],
  } as unknown as AccuracyController;
}

describe('v3 媒体懒加载与区间进度边界回归', () => {
  it('quiz bare <audio> still transcribes URL even when 3s preplay fails (autoplay blocked)', async () => {
      const { win, doc } = createDom(`
        <div data-ipublish-question-group-type="single_choice_group" id="qgroup">
          <audio src="https://cdn.test/Part%201%20News%20report.mp3"></audio>
          <div data-question-id="c1"><div class="editor-content">第1题</div></div>
        </div>
      `);
      const groupEl = doc.getElementById('qgroup')!;
      const transcribe = vi.fn(async (_url: string, _lang?: string) => 'Transcript of the news report for question one.');
      const addAudioTranscriptIfNew = vi.fn();
      const orch = new TaskOrchestrator({
        config: config(), win, doc,
        aiClient: { enabled: true, ask: vi.fn(), addAudioTranscriptIfNew } as never,
        transcriber: { enabled: true, transcribe } as never,
        synthesizer: null, answerProvider: null, accuracy: disabledAccuracy(),
        v3Parser: new PublishQuestionParser({ win }), v3Executor: {} as never,
        sleepFn: async () => undefined,
      } as ConstructorParameters<typeof TaskOrchestrator>[0]);
      (orch as unknown as Record<string, unknown>)._ensureMediaElement = async () => groupEl.querySelector('audio');
      (orch as unknown as Record<string, unknown>)._playGroupMaterial = async () => false;
      const r = await (orch as unknown as { _prepareGroupMedia(el: Element, o: object): Promise<string | null> })._prepareGroupMedia(groupEl, { includeBareAudio: true });
      expect(r).toBeNull();
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(String(transcribe.mock.calls[0]?.[0])).toContain('Part%201%20News%20report.mp3');
      expect(addAudioTranscriptIfNew).toHaveBeenCalledTimes(1);
    });

  it('runs non-group media progress actions for already-submitted groups and flags platform confirmation', async () => {
      const { win, doc } = createWindow(`
        <div class="editor-content">
          <h3 data-lexical-node-type="heading" data-lexical-node-anchor="sec-sub" id="sec-sub">Activity 3</h3>
          <div data-ipublish-question-group-type="single_choice_group" id="g-sub">
            <div data-question-id="q-sub" data-ipublish-question-type="single_choice">
              <div class="editor-content">Pick</div>
              <div data-option-value="A" class="answer_option">A</div>
            </div>
            <div class="q-header_score"><span>得分：100 分</span></div>
            <button class="redo-btn">重新作答</button>
          </div>
          <div data-lexical-node-type="insert-video" id="extra-video"><video id="sub-media-video"></video></div>
          <h3 data-lexical-node-type="heading" data-lexical-node-anchor="sec-next" id="sec-next">Next</h3>
        </div>
      `);
      const video = doc.getElementById('sub-media-video') as HTMLVideoElement;
      let currentTime = 0;
      let ended = false;
      video.play = vi.fn(async () => undefined) as HTMLMediaElement['play'];
      video.pause = vi.fn() as HTMLMediaElement['pause'];
      Object.defineProperty(video, 'duration', { value: 10, configurable: true });
      Object.defineProperty(video, 'currentTime', { get: () => currentTime, configurable: true });
      Object.defineProperty(video, 'ended', { get: () => ended, configurable: true });
      const clock = fakeClock();
      const orch = new TaskOrchestrator({
        config: config(),
        win,
        doc,
        sleepFn: async (ms) => {
          clock.sleepFn(ms);
          if (currentTime >= 9.5) ended = true;
          else currentTime += 1;
        },
        now: clock.now,
      });
      const result = await orch.solveV3InDocument({
        doc,
        win,
        scope: PublishTaskScope.capture(doc, 'sec-sub'),
        mediaPollMs: 50,
      });
      expect(result.outcome).toBe('already_done');
      expect(result.platformUnconfirmed).toBe(true);
      expect(video.play).toHaveBeenCalled();
    });

  it('does not locally complete pure text or unplayable-video bands without platform confirmation', async () => {
      const { win, doc } = createWindow(`
        <div class="editor-content">
          <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-text" id="sec-text">Learning objectives</h2>
          <p data-lexical-node-type="base-paragraph">Objective one</p>
          <p data-lexical-node-type="base-paragraph">Objective two</p>
          <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-end" id="sec-end">Warming up</h2>
        </div>
      `);
      const logs: string[] = [];
      const orch = new TaskOrchestrator({
        config: config(),
        win,
        doc,
        log: (m) => logs.push(m),
        sleepFn: async () => undefined,
      });
      const res = await orch.solveV3InDocument({
        doc,
        win,
        scope: PublishTaskScope.capture(doc, 'sec-text'),
      });
      expect(res.outcome).toBe('done');
      expect(res.platformUnconfirmed).toBe(true);
      expect(res.reason).toContain('平台');
      expect(logs.join('\n')).not.toContain('按完成处理');

      // Video poster never mounts a real <video> → honest error, never local success
      const badMedia = createWindow(`
        <div class="editor-content">
          <h3 data-lexical-node-type="heading" data-lexical-node-anchor="sec-vm" id="sec-vm">Skill</h3>
          <div data-lexical-node-type="insert-video" id="dead-video"><div class="VideoNode_cover"><img alt="" /></div></div>
          <p data-lexical-node-type="base-paragraph">Skill text</p>
          <h3 data-lexical-node-type="heading" data-lexical-node-anchor="sec-vm-end" id="sec-vm-end">Next</h3>
        </div>
      `);
      const orch2 = new TaskOrchestrator({
        config: config(),
        win: badMedia.win,
        doc: badMedia.doc,
        sleepFn: async () => undefined,
      });
      const res2 = await orch2.solveV3InDocument({
        doc: badMedia.doc,
        win: badMedia.win,
        scope: PublishTaskScope.capture(badMedia.doc, 'sec-vm'),
      });
      expect(res2.outcome).toBe('error');
      expect(res2.reason).toContain('媒体');
    });

  it('scrolls real container to lazy-load groups and resolves missing endAnchor without crossing boundary', async () => {
      const { win, doc } = createWindow(`
        <div class="editor-scroller" id="scroller" style="overflow-y: auto;">
          <div class="editor-content">
            <h4 data-lexical-node-type="heading" data-lexical-node-anchor="sec-a2" id="sec-a2">Activity 2</h4>
            <p data-lexical-node-type="base-paragraph">Listen and fill.</p>
          </div>
        </div>
      `);
      const scroller = doc.getElementById('scroller')!;
      Object.defineProperty(scroller, 'scrollHeight', { value: 5000, configurable: true });
      Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
      const content = doc.querySelector('.editor-content')!;
      let scrollEvents = 0;
      scroller.addEventListener('scroll', () => {
        scrollEvents += 1;
        if (scrollEvents !== 2) return;
        content.insertAdjacentHTML(
          'beforeend',
          `<div data-ipublish-question-group-type="single_choice_group" id="g-lazy-target">
              <div data-question-id="q-lazy" data-ipublish-question-type="single_choice">
                <div class="editor-content">Lazy item</div>
                <div data-option-value="A" class="answer_option">A</div>
                <div data-option-value="B" class="answer_option">B</div>
              </div>
              <button data-ipublish-event-type="question-submit">提交</button>
            </div>
            <h4 data-lexical-node-type="heading" data-lexical-node-anchor="sec-a3" id="sec-a3">Activity 3</h4>
            <div data-ipublish-question-group-type="single_choice_group" id="g-next-section">
              <div data-question-id="q-next" data-ipublish-question-type="single_choice">
                <div class="editor-content">Next section item</div>
                <div data-option-value="A" class="answer_option">A</div>
              </div>
              <button data-ipublish-event-type="question-submit">提交</button>
            </div>`,
        );
        for (const gId of ['g-lazy-target', 'g-next-section']) {
          const g = doc.getElementById(gId)!;
          for (const opt of g.querySelectorAll('.answer_option')) {
            opt.addEventListener('click', () => opt.classList.add('selected'));
          }
          g.querySelector('button')!.addEventListener('click', () => {
            g.querySelector('button')!.textContent = '已提交';
          });
        }
      });
      const scope = PublishTaskScope.capture(doc, 'sec-a2');
      expect(scope.endAnchor).toBe('');
      const orch = new TaskOrchestrator({
        config: config(),
        win,
        doc,
        aiClient: { enabled: true, ask: async () => 'A' },
        answerProvider: null,
        sleepFn: async () => undefined,
      });
      const res = await orch.solveV3InDocument({ doc, win, scope, autoSubmit: true });
      expect(res.outcome).toBe('done');
      expect(doc.getElementById('g-lazy-target')!.querySelector('button')!.textContent).toBe('已提交');
      expect(doc.getElementById('g-next-section')!.querySelector('button')!.textContent).toBe('提交');
    });
});
