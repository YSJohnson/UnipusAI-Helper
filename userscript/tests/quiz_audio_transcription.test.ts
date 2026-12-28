// 试卷题组音频直链提取回归（直接测试 quizAudio.ts 导出函数）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { extractQuizGroupAudioUrlGroups, transcribeQuizGroupAudio } from '../src/solvers/quizAudio';

function domOf(html: string) {
  const d = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: 'https://ipub.unipus.cn/learner/testing/exam/x' });
  const win = d.window as unknown as Window & typeof globalThis;
  return { win, doc: win.document as Document };
}

function attachMaterialFiber(el: Element): void {
  const mat = JSON.stringify({ root: { children: [{ type: 'insert-audio', version: 1, mediaFile: { fileUrl: 'https://ipub.cdn.unipus.cn/af/7ab/msoj/Part%201%20News%20report.mp3' } }] } });
  (el as unknown as Record<string, unknown>)['__reactFiber$mat'] = {
    memoizedProps: { questionId: 'q1' },
    return: {
      memoizedProps: { questionConfig: { json: { groupType: 'single_choice_group', material: mat } } },
      return: null,
    },
  };
}

const attrOf = (el: Element | null | undefined, name: string): string => String(el?.getAttribute(name) ?? '').trim();
const isInlineWordAudio = (el: Element | null | undefined): boolean =>
  Boolean(el && attrOf(el.closest('[data-lexical-node-type="insert-audio"]') ?? el, 'data-media-inline').toLowerCase() === 'true');

describe('quiz audio url extraction', () => {
  it('extractQuizGroupAudioUrlGroups reads insert-audio URLs from fiber material before <audio> mounts', () => {
    const { doc } = domOf(`
      <div data-ipublish-question-group-type="single_choice_group" id="gq">
        <div data-question-id="q1"><div class="editor-content">1.</div></div>
      </div>
    `);
    attachMaterialFiber(doc.querySelector('[data-question-id="q1"]')!);
    const groups = extractQuizGroupAudioUrlGroups(doc.getElementById('gq')!, { attrOf, isInlineWordAudio });
    expect(groups).toEqual({
      dom: [],
      material: ['https://ipub.cdn.unipus.cn/af/7ab/msoj/Part%201%20News%20report.mp3'],
    });
  });

  it('transcribeQuizGroupAudio stops immediately when AbortSignal is aborted', async () => {
    const { doc } = domOf(`
      <div id="gq">
        <audio src="https://ipub.cdn.unipus.cn/a.mp3"></audio>
      </div>
    `);
    const controller = new AbortController();
    controller.abort();
    const transcribe = vi.fn(async () => 'should not run');
    const done = await transcribeQuizGroupAudio(
      doc.getElementById('gq')!,
      {
        transcriber: { enabled: true, transcribe },
        aiClient: { addAudioTranscriptIfNew: vi.fn() },
        transcribedMediaUrls: new Set(),
        log: () => undefined,
        sleepFn: async () => undefined,
        shouldStop: (sig) => Boolean(sig?.aborted),
        attrOf,
        isInlineWordAudio,
      },
      controller.signal,
    );
    expect(done).toBe(false);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('extractQuizGroupAudioUrlGroups ignores inline word pronunciation audio', () => {
    const { doc } = domOf(`
      <div id="gq">
        <div data-lexical-node-type="insert-audio" data-media-inline="true">
          <audio src="https://ipub.cdn.unipus.cn/word.mp3"></audio>
        </div>
        <audio src="https://ipub.cdn.unipus.cn/passage.mp3#t=5"></audio>
      </div>
    `);
    const groups = extractQuizGroupAudioUrlGroups(doc.getElementById('gq')!, { attrOf, isInlineWordAudio });
    expect(groups.dom).toEqual(['https://ipub.cdn.unipus.cn/passage.mp3']);
  });
});
