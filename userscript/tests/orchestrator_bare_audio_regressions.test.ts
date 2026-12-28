// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import type { UserConfig } from '../src/types/models';
import { DEFAULT_CONFIG } from '../src/core/config';
import { PublishTaskScope } from '../src/browser/navigator';
import { TaskOrchestrator } from '../src/solvers/orchestrator';

function createWindow(
  html: string,
  url = 'https://ipub.unipus.cn/learner/course-v3/abc',
): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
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

describe('orchestrator 裸 audio 媒体懒加载回归', () => {
  it('includeBareAudio 下组内裸 <audio> 会被预播转写、注入 AI 上下文且 URL 去重', async () => {
      const { win, doc } = createWindow(`
        <div data-ipublish-question-group-type="single_choice_group" id="g-bare">
          <div class="player-wrap"><audio src="https://example.test/a.mp3"></audio></div>
          <div data-question-id="bq1"><div class="editor-content">1.</div></div>
        </div>`);
      const groupEl = doc.getElementById('g-bare')!;
      const audio = groupEl.querySelector('audio') as HTMLMediaElement;
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => true });
      audio.play = vi.fn(async () => undefined);
      audio.pause = vi.fn();
      const addAudioTranscriptIfNew = vi.fn(() => true);
      const transcribe = vi.fn(async () => 'This is the full news report transcript used for answering.');
      const orchestrator = new TaskOrchestrator({
        config: config(),
        win,
        doc,
        aiClient: {
          enabled: true,
          ask: async () => 'A',
          addAudioTranscriptIfNew,
        },
        transcriber: { enabled: true, transcribe },
        synthesizer: null,
        answerProvider: null,
        sleepFn: async () => undefined,
      });
      const privateApi = orchestrator as unknown as {
        _groupMediaWrappers: (
          el: Element,
          scope?: PublishTaskScope | null,
          options?: { includeBareAudio?: boolean },
        ) => Element[];
        _prepareGroupMedia: (
          el: Element,
          options: { includeBareAudio?: boolean; skipTranscription?: boolean },
        ) => Promise<string | null>;
      };
      expect(privateApi._groupMediaWrappers(groupEl)).toHaveLength(0);
      expect(
        privateApi._groupMediaWrappers(groupEl, null, { includeBareAudio: true }),
      ).toHaveLength(1);

      const first = await privateApi._prepareGroupMedia(groupEl, {
        includeBareAudio: true,
        skipTranscription: false,
      });
      const second = await privateApi._prepareGroupMedia(groupEl, {
        includeBareAudio: true,
        skipTranscription: false,
      });
      expect(first).toBeNull();
      expect(second).toBeNull();
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(transcribe).toHaveBeenCalledWith('https://example.test/a.mp3', 'en');
      expect(addAudioTranscriptIfNew).toHaveBeenCalledTimes(1);
      expect(addAudioTranscriptIfNew).toHaveBeenCalledWith(
        'This is the full news report transcript used for answering.',
      );
    });
});
