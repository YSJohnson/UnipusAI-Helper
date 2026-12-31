// v2 全题型 DOM 解析 / 作答回归测试（纯离线 JSDOM）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { QuestionType, type Question } from '../src/types/models';
import {
  blankContext,
  extractDirectionsFromPage,
  extractLeadingText,
  extractReadingPassages,
  extractVocabPairsFromPage,
  isSelectedCssClasses,
  V2QuestionParser,
} from '../src/solvers/v2Parser';
import { V2AnswerExecutor } from '../src/solvers/v2Executor';
import { TaskOrchestrator } from '../src/solvers/orchestrator';
import {
  clearAudioBytesCache,
  fetchAudioBytes,
  solveOralAloud,
  solveRecordQuestion,
  solveRolePlay,
} from '../src/solvers/speakingSolvers';
import { SpeechSynthesizer } from '../src/api/speechApi';
import {
  extractFiberRecordAudioUrl,
  extractFiberReferenceText,
  fillRecordBlankTemplate,
  hasBlankPlaceholder,
  stripSpeakerAndScoreNoise,
  validateRecordOfficialScripts,
} from '../src/solvers/speaking/blankSpeaking';
import {
  roleChildLabel,
  rolePlayAudioUrls,
} from '../src/solvers/speaking/rolePlay';
import {
  detectPopupQuestion,
  preprocessAudioTranscriptIfNeeded,
  solveAudioQuestion,
  solveVideoQuestion,
} from '../src/solvers/mediaSolvers';
import { DEFAULT_CONFIG } from '../src/core/config';
import { speakingIntent, recordingLimit } from '../src/solvers/speaking/intent';
import { isLayoutAvailable } from '../src/browser/domUtils';
import { installSubmitNetworkHook } from '../src/browser/bootstrap';
import { generateQuestionsSignature } from '../src/browser/navigator';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

function createWindow(
  html: string,
  url = 'https://ucontent.unipus.cn/pc.html#/course-v2:abc/courseware/unit1/task1',
): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
}

function fakeClock(start = 0): {
  now: () => number;
  sleepFn: (ms: number, onChange?: () => void) => Promise<void>;
} {
  let time = start;
  return {
    now: () => time,
    sleepFn: async (ms: number, onChange?: () => void) => {
      time += ms;
      onChange?.();
      await Promise.resolve();
    },
  };
}

function baseConfig(extra: Record<string, unknown> = {}): typeof DEFAULT_CONFIG {
  return { ...DEFAULT_CONFIG, ...extra } as typeof DEFAULT_CONFIG;
}

async function parsedQuestion(
  html: string,
  index = 0,
): Promise<{ question: Question; doc: Document; win: Window & typeof globalThis; parser: V2QuestionParser }> {
  const { win, doc } = createWindow(html);
  const parser = new V2QuestionParser({ win });
  const questions = parser.parseAll(doc);
  return { question: questions[index], doc, win, parser };
}

function textInputValue(input: Element | null | undefined): string {
  return String((input as HTMLInputElement | null)?.value ?? '');
}

/** 虚拟麦桩：每次 loadAudioBytes 返回固定时长。 */
function fakeVirtualMic(dur = 1.8): Record<string, unknown> {
  const mic = {
    armed: false,
    calls: 0,
    dur: 0,
    srcDur: 0,
    pad: 0,
    maxDur: 0,
    rolePlayQueue: [] as unknown[],
    loadAudioBytes: async () => ({ ok: true, dur, srcDur: dur }),
    arm(flag: boolean) {
      mic.armed = flag;
      return {
        armed: flag,
        hasBuffer: true,
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: 0,
      };
    },
    ctxOf: () => ({ decodeAudioData: () => null }),
    pushRolePlayBuffers: () => undefined,
    clearRolePlayQueue: () => undefined,
    getState: () => ({
      armed: mic.armed,
      hasBuffer: true,
      calls: mic.calls,
      dur: mic.dur,
      srcDur: mic.srcDur,
      pad: mic.pad,
      maxDur: mic.maxDur,
      queued: 0,
    }),
  };
  return mic;
}

function vocabularyCardsHtml(words: readonly string[]): string {
  const slides = words
    .map(
      (word, index) => `
        <div class="swiper-slide${index === 0 ? ' swiper-slide-active' : ''}">
          <div class="vocWord"><div class="component-htmlview">${word}</div></div>
          <div class="soundWrap"><audio src="https://cdn/${word}.mp3"></audio></div>
          <button class="ucomp-recorder button-record"></button>
        </div>`,
    )
    .join('');
  return `
    <div class="layoutBody-container"><div class="vocabulary-wrapper">
      <div class="swiper-container">${slides}</div>
      <div class="progressBar"><div class="ratio"><span>1</span>/<span>${words.length}</span></div></div>
      <div class="practice-recorder"></div>
    </div></div>`;
}

/** 模拟 Swiper 实例 + 真实录音上传（第二次点击按钮时出现非 blob 上传地址）。 */
function wireVocabularyCards(
  doc: Document,
  options: { paging?: boolean } = {},
): { uploads: number; clicks: number } {
  const state = { uploads: 0, clicks: 0 };
  const slides = [...doc.querySelectorAll('.swiper-slide')];
  const ratio = doc.querySelectorAll('.progressBar .ratio span');
  let active = 0;
  const render = (): void => {
    slides.forEach((slide, index) => {
      slide.classList.toggle('swiper-slide-active', index === active);
    });
    ratio[0].textContent = String(active + 1);
  };
  if (options.paging !== false) {
    const swiper = {
      slideTo(index: number) {
        active = index;
        render();
      },
      slideNext() {
        active = Math.min(slides.length - 1, active + 1);
        render();
      },
    };
    (doc.querySelector('.swiper-container') as unknown as { swiper: unknown }).swiper = swiper;
  }
  for (const button of doc.querySelectorAll('.button-record')) {
    let local = 0;
    button.addEventListener('click', () => {
      state.clicks += 1;
      local += 1;
      if (local !== 2) return;
      state.uploads += 1;
      const audio = doc.createElement('audio');
      audio.setAttribute('src', `https://cdn/uploaded-${state.uploads}.mp3`);
      doc.querySelector('.practice-recorder')!.appendChild(audio);
    });
  }
  return state;
}

// --------------------------------------------------------------------------- //
// 选择类 class token
// --------------------------------------------------------------------------- //

describe('v2 parser helpers', () => {
  it('isSelectedCssClasses uses token boundaries and exclusions', () => {
    expect(isSelectedCssClasses('option selected')).toBe(true);
    expect(isSelectedCssClasses('option is-selected')).toBe(true);
    expect(isSelectedCssClasses('option--checked')).toBe(true);
    expect(isSelectedCssClasses('option unchecked')).toBe(false);
    expect(isSelectedCssClasses('option not_selected')).toBe(false);
    expect(isSelectedCssClasses('option unselected')).toBe(false);
    expect(isSelectedCssClasses('option')).toBe(false);
    expect(isSelectedCssClasses('tab active')).toBe(false);
    expect(isSelectedCssClasses('tab active', { includeActive: true })).toBe(true);
  });

  it('extracts directions, passages and vocabulary pairs', () => {
    const { doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layout-material-container">
        <div class="component-htmlview">This is a long enough reading passage for the test.</div>
      </div>
      <ul class="vocabulary-list">
        <li><audio src="https://cdn/x/a.mp3?name=abandon"></audio><span class="chinese">放弃</span></li>
      </ul>
    `);
    expect(extractDirectionsFromPage(doc)).toBe('Choose the best answer.');
    expect(extractReadingPassages(doc)).toContain('reading passage');
    expect(extractVocabPairsFromPage(doc)).toEqual([['abandon', '放弃']]);
  });

  it('extractLeadingText returns hint/leading/trailing', () => {
    const { doc } = createWindow(
      '<div class="layoutBody-container"><p>She is im<span class="fe-scoop"><input type="text"></span>tant to us.</p></div>',
    );
    const input = doc.querySelector('input')!;
    const container = doc.querySelector('.layoutBody-container')!;
    const result = extractLeadingText(input, container);
    expect(result.hint).toBe('im');
    expect(result.leading).toBe('She is');
    expect(result.trailing).toContain('tant to us');
  });
});

// --------------------------------------------------------------------------- //
// 解析
// --------------------------------------------------------------------------- //

describe('V2QuestionParser', () => {
  it('parses single choice and multiple choice', async () => {
    const single = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. Pick one</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">Alpha</div></div>
            <div class="option selected"><span class="caption">B</span><div class="component-htmlview content">Beta</div></div>
          </div>
        </div>
      </div></div>
    `);
    expect(single.question.q_type).toBe(QuestionType.SINGLE_CHOICE);
    expect(single.question.options?.map((option) => option.letter)).toEqual(['A', 'B']);
    expect(single.question.options?.[1].is_selected).toBe(true);

    const multiple = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose all true statements.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice multipleChoice">
          <div class="ques-title">2. Pick many</div>
          <div class="option-wrap">
            <div class="option"><input type="checkbox"><span class="caption">A</span><div class="component-htmlview content">One</div></div>
            <div class="option"><input type="checkbox"><span class="caption">B</span><div class="component-htmlview content">Two</div></div>
          </div>
        </div>
      </div></div>
    `);
    expect(multiple.question.q_type).toBe(QuestionType.MULTIPLE_CHOICE);
  });

  it('parses vocabulary test pages', async () => {
    const { question } = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the correct meaning.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">abandon</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">放弃</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">获得</div></div>
          </div>
        </div>
      </div></div>
    `);
    expect(question.q_type).toBe(QuestionType.VOCABULARY_TEST);
  });

  it('parses fill-in with given prefix hint and context', async () => {
    const { question } = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Fill in the blanks.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>She is im<span class="fe-scoop"><input type="text"></span>tant to us.</p>
        <p>It is pos<span class="fe-scoop"><input type="text"></span>ble.</p>
      </div></div>
    `);
    expect(question.q_type).toBe(QuestionType.FILL_IN);
    expect(question.banked_blanks?.[0].hint).toBe('im');
    expect(question.banked_blanks?.[1].hint).toBe('pos');
  });

  it('stops right_context at the next blank (P1-8)', () => {
    const { doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>Text <span class="fe-scoop"><input type="text" id="a"></span> 第一空提示（甲）then
          <span class="fe-scoop"><input type="text" id="b"></span> 第二空提示（乙）end.</p>
      </div></div>
    `);
    const first = blankContext(doc.getElementById('a')!);
    const second = blankContext(doc.getElementById('b')!);
    expect(first.right).toContain('第一空提示（甲）');
    // 绝不能跨过后面的空位，把下一个空的中文括注错配给当前空
    expect(first.right).not.toContain('（乙）');
    expect(second.right).toContain('第二空提示（乙）');
  });

  it('keeps DOM order when data-scoop-index is missing (P2-1)', async () => {
    const { question } = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Listen and fill in the blanks.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>First <span class="fe-scoop" data-scoop-index="1"><input type="text" id="a"></span> value.</p>
        <p>Second <span class="fe-scoop"><input type="text" id="b"></span> value.</p>
      </div></div>
    `);
    expect(question.q_type).toBe(QuestionType.LISTENING_FILL_IN);
    // 缺失索引记为 NaN，保持 DOM 顺序（不能因 `Number('') === 0` 把 b 排到前面）
    expect(question.inputs?.map((input) => (input as Element).id)).toEqual(['a', 'b']);
  });

  it('parses banked cloze options and listening fill-in', async () => {
    const banked = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Fill in the blanks with the words below. Change the form where necessary.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="option-wrapper">
          <div class="option-placeholder">adjust</div>
          <div class="option-placeholder">benefit</div>
        </div>
        <p>The company <span class="fe-scoop"><input type="text"></span> quickly.</p>
        <p>It was <span class="fe-scoop"><input type="text"></span> to everyone.</p>
      </div></div>
    `);
    expect(banked.question.q_type).toBe(QuestionType.BANKED_CLOZE);
    expect(banked.question.banked_options).toEqual(['adjust', 'benefit']);

    const listening = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Listen and fill in the blanks.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <table><tr><td>Age</td><td>I'm <span class="fe-scoop"><input type="text"></span> now.</td></tr></table>
      </div></div>
    `);
    expect(listening.question.q_type).toBe(QuestionType.LISTENING_FILL_IN);
    expect(listening.question.banked_blanks?.[0].left_context).toContain("I'm");
    expect(listening.question.banked_blanks?.[0].label).toBe('Age');
  });

  it.each([7, 10])('keeps %i banked blanks when the passage contains Chinese annotations', async (count) => {
    const { question } = await parsedQuestion(`
      <div class="layoutBody-container">
        <div class="question-material-banked-cloze-reply">
          ${Array.from({ length: count === 7 ? 7 : 15 }, (_, i) => `
            <div class="option-wrapper"><div class="option">word${i}</div><div class="option-placeholder">word${i}</div></div>
          `).join('')}
        </div>
        <div class="question-material-banked-cloze-scoop">
          ${Array.from({ length: count }, (_, i) => `
            <p>${i + 1}. Soil degradation (退化)
              <span class="fe-scoop" data-scoop-index="${i}"><input></span>.</p>
          `).join('')}
        </div>
      </div>
    `);
    expect(question.q_type).toBe(QuestionType.BANKED_CLOZE);
    expect(question.blank_count).toBe(count);
    expect(question.inputs).toHaveLength(count);
  });

  it('parses matching and paragraph matching', async () => {
    const matching = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Match the people with the statements. A B C</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>Speaker 1 <span class="fe-scoop"><input type="text"></span></p>
        <p>Speaker 2 <span class="fe-scoop"><input type="text"></span></p>
      </div></div>
    `);
    expect(matching.question.q_type).toBe(QuestionType.MATCHING);
    expect(matching.question.banked_options).toEqual(['A', 'B', 'C']);

    const paragraph = await parsedQuestion(`
      <div class="layout-material-container"><div class="component-htmlview"><p>Passage title</p></div>
        <ol><li>First paragraph enough text.</li><li>Second paragraph enough text.</li></ol>
      </div>
      <div class="layoutBody-container"><div class="question-common-abs-textmatch">
        <div class="input-wrapper"><div class="component-htmlview">Statement one</div><input class="textbox"></div>
        <div class="input-wrapper"><div class="component-htmlview">Statement two</div><input class="textbox"></div>
      </div></div>
    `);
    expect(paragraph.question.q_type).toBe(QuestionType.PARAGRAPH_MATCH);
    expect(paragraph.question.banked_options).toEqual(['A', 'B']);
  });

  it('parses dropdown, sorting, writing and reading Q&A', async () => {
    const dropdown = await parsedQuestion(`
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p><span class="fe-scoop"><div class="ant-select"><div class="user-answer-text">点击选择</div></div></span></p>
      </div></div>
    `);
    expect(dropdown.question.q_type).toBe(QuestionType.DROPDOWN_SELECT);
    expect(dropdown.question.blank_count).toBe(1);

    const sorting = await parsedQuestion(`
      <div class="layoutBody-container"><div class="question-common-abs-reply"><div class="sequence-view">
        <div class="sequence-reply-view-item-text"><span>A</span> Alpha</div>
        <div class="sequence-reply-view-item-text"><span>B</span> Beta</div>
        <div class="sequence-reply-view-item-text"><span>C</span> Gamma</div>
      </div></div></div>
    `);
    expect(sorting.question.q_type).toBe(QuestionType.SORTING);
    expect(sorting.question.options?.map((option) => option.letter)).toEqual(['A', 'B', 'C']);

    const writing = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Write an essay about your hometown.</div></div>
      <div class="layoutBody-container has-material has-reply">
        <div class="layout-material-container"><div class="component-htmlview">Topic sentence and outline are given.</div></div>
        <div class="question-common-abs-reply"><textarea class="question-textarea-content"></textarea></div>
      </div>
    `);
    expect(writing.question.q_type).toBe(QuestionType.TEXT);
    expect(writing.question.inputs?.length).toBe(1);

    const reading = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Answer the questions according to the passage.</div></div>
      <div class="layoutBody-container has-material has-reply">
        <div class="layout-material-container"><div class="component-htmlview">A long reading passage that is used by the questions.</div></div>
        <div class="question-common-abs-reply">
          <div class="question-inputbox"><div class="question-inputbox-header">1</div><textarea></textarea></div>
          <div class="question-inputbox"><div class="question-inputbox-header">2</div><textarea></textarea></div>
        </div>
      </div>
    `);
    expect(reading.question.q_type).toBe(QuestionType.TEXT);
  });

  it('parses my voice, discussion, self-check and flashcard', async () => {
    const myVoice = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">My voice introduction upload</div></div>
      <div class="layoutBody-container"><div class="question-multi-file-upload unipus-upload">
        <textarea class="ant-input" placeholder="输入文字作答"></textarea>
        <input type="file">
      </div></div>
    `);
    expect(myVoice.question.q_type).toBe(QuestionType.MY_VOICE_TEXT);
    expect(myVoice.question.needs_upload).toBe(true);

    const discussion = await parsedQuestion(`
      <div class="discussion-title">Discuss</div>
      <div class="ds-discussion-bottom-textArea-container"></div>
      <div class="layoutBody-container"><div class="ds-discussion-bottom"><textarea placeholder="评论"></textarea></div>
        <div class="all">全部评论（1）</div></div>
    `);
    expect(discussion.question.q_type).toBe(QuestionType.DISCUSSION_BOARD);

    const selfCheck = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Check in the box for what you have learned. Got it!</div></div>
      <div class="layoutBody-container"><div class="ticket-view"><table>
        <tbody class="ant-table-tbody"><tr class="ant-table-row"><td>word</td><td><span class="anticon anticon-border"></span></td></tr></tbody>
      </table></div></div>
    `);
    expect([QuestionType.SELF_CHECK, QuestionType.CHECKLIST]).toContain(selfCheck.question.q_type);

    const flashcard = await parsedQuestion(`
      <div class="layoutBody-container"><div class="vocContainer"><div class="vocActions">
        <button class="action next">Next</button></div></div></div>
    `);
    expect(flashcard.question.q_type).toBe(QuestionType.VOCABULARY_FLASHCARD);
  });

  it('parses pure video and audio and marks incomplete for unknown interactive containers', async () => {
    const video = await parsedQuestion(`
      <div class="layoutBody-container"><video src="https://cdn/v.mp4"></video>
        <div class="video-box"><div class="popupBox"><div class="questionReplyBox">
          <div class="question-common-abs-choice">
            <div class="option"><span class="caption">A</span><div class="content">One</div></div>
            <div class="option"><span class="caption">B</span><div class="content">Two</div></div>
          </div><button class="submit-btn">提交</button>
        </div></div></div>
      </div>
    `);
    expect(video.question.q_type).toBe(QuestionType.VIDEO);

    const audio = await parsedQuestion(`
      <div class="layoutBody-container"><audio src="https://cdn/a.mp3"></audio></div>
    `);
    expect(audio.question.q_type).toBe(QuestionType.AUDIO);

    const { win, doc } = createWindow(
      '<div class="layoutBody-container"><div contenteditable="true">mystery widget</div></div>',
    );
    const parser = new V2QuestionParser({ win });
    expect(parser.parseAll(doc)).toEqual([]);
    expect(parser.incomplete).toBe(true);
  });

  it('detects record pages and vocabulary read-aloud', async () => {
    const record = await parsedQuestion(`
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Repeat after me.</div>
        <div class="question-audio"><audio src="https://cdn/sentence.mp3"></audio></div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    expect(record.question.q_type).toBe(QuestionType.RECORD);
    expect(record.question.record_items?.[0].url).toContain('sentence.mp3');

    const vocab = await parsedQuestion(`
      <div class="layoutBody-container"><div class="vocabulary-wrapper">
        <div class="swiper-slide-active swiper-vocabulary-slide">
          <div class="vocWord"><div class="component-htmlview">abandon</div></div>
          <div class="explanations">放弃</div>
          <div class="soundWrap"><audio src="https://cdn/abandon.mp3"></audio></div>
          <button class="ucomp-recorder button-record"></button>
        </div>
        <div class="practice-recorder"></div>
      </div></div>
    `);
    expect(vocab.question.q_type).toBe(QuestionType.RECORD);
    expect(vocab.question.record_items?.[0].vocab).toBe(true);
  });

  it('reports page needs answer and audio-only pages', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><audio src="https://cdn/a.mp3"></audio></div>
    `);
    const parser = new V2QuestionParser({ win });
    expect(parser.isAudioOnlyPage(doc)).toBe(true);
    const state = parser.pageNeedsAnswer(doc);
    expect(state.needsAnswer).toBe(false);
    expect(state.nonAnswerContainers).toBeGreaterThan(0);
  });
});

// --------------------------------------------------------------------------- //
// 执行
// --------------------------------------------------------------------------- //

describe('V2AnswerExecutor', () => {
  function executor(win: Window & typeof globalThis, extra: Record<string, unknown> = {}): V2AnswerExecutor {
    return new V2AnswerExecutor({ win, ...extra });
  }

  it('TEXT truncates the answer to the platform counter limit before writing', async () => {
    // 复现：Unit 5 的 2224 字答案对上 data-count="0/1000" 的文本框，
    // 旧实现原样写入被平台截回，反复输出「填空写入成功 0/1」且永远无法提交。
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-inputbox">
        <div class="question-inputbox-body">
          <div data-count="0/1000" class="question-inputbox-input-container">
            <textarea id="t1"></textarea>
          </div>
        </div>
      </div></div>
    `);
    const long = `${'word '.repeat(500)}The end.`;
    expect(long.length).toBeGreaterThan(1000);
    const logs: string[] = [];
    const ok = await executor(win, { log: (message: string) => logs.push(message) }).execute(
      {
        number: 1,
        text: '',
        q_type: QuestionType.TEXT,
        element: doc.querySelector('.layoutBody-container'),
        inputs: [doc.querySelector('#t1')],
      },
      long,
    );
    expect(ok).toBe(true);
    const written = textInputValue(doc.querySelector('#t1'));
    expect(written.length).toBeLessThanOrEqual(1000);
    expect(written.length).toBeGreaterThan(0);
    expect(long.startsWith(written)).toBe(true);
    expect(logs.join('\n')).toContain('超过平台上限 1000');
  });

  it('fills single/multiple choice, toggling only needed options', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="option-wrap">
        <div class="option" id="a"><span class="caption">A</span><div class="content">Alpha</div></div>
        <div class="option selected" id="b"><span class="caption">B</span><div class="content">Beta</div></div>
        <div class="option" id="c"><span class="caption">C</span><div class="content">Gamma</div></div>
      </div></div>
    `);
    const clicks: string[] = [];
    for (const option of doc.querySelectorAll('.option')) {
      option.addEventListener('click', () => {
        clicks.push(option.id);
        option.classList.toggle('selected');
      });
    }
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.SINGLE_CHOICE,
      element: doc.querySelector('.layoutBody-container'),
      options: [...doc.querySelectorAll('.option')].map((option, index) => ({
        letter: ['A', 'B', 'C'][index],
        text: option.textContent ?? '',
        element: option,
        is_selected: option.classList.contains('selected'),
      })),
    };
    const exec = executor(win);
    expect(await exec.execute(question, 'B')).toBe(true);
    expect(clicks).toEqual([]);
    expect(await exec.execute(question, 'C')).toBe(true);
    expect(clicks).toEqual(['c']);

    const questionMultiple: Question = { ...question, q_type: QuestionType.MULTIPLE_CHOICE };
    clicks.length = 0;
    expect(await exec.execute(questionMultiple, 'AC')).toBe(true);
    expect(clicks).toEqual(['a', 'b']);
  });

  it('fills every blank with prefix stripping and rejects short answers', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="fe-scoop"><input id="i1" type="text"></div>
      <div class="fe-scoop"><input id="i2" type="text"></div></div>
    `);
    const inputs = [...doc.querySelectorAll('input')];
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.FILL_IN,
      element: doc.querySelector('.layoutBody-container'),
      inputs,
      banked_blanks: [{ hint: 'im' }, { hint: '' }],
      blank_count: 2,
    };
    const exec = executor(win);
    expect(await exec.execute(question, '1.important 2.possible')).toBe(true);
    expect(textInputValue(inputs[0])).toBe('portant');
    expect(textInputValue(inputs[1])).toBe('possible');
    expect(await exec.execute(question, '1.onlyone')).toBe(false);
  });

  it('applies banked word-form matching and listening normalization', async () => {
    const bankedDoc = createWindow(`
      <div class="layoutBody-container"><div class="fe-scoop"><input id="b1"></div><div class="fe-scoop"><input id="b2"></div></div>
    `);
    const bankedInputs = [...bankedDoc.doc.querySelectorAll('input')];
    const bankedQuestion: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.BANKED_CLOZE,
      element: bankedDoc.doc.querySelector('.layoutBody-container'),
      inputs: bankedInputs,
      banked_options: ['adjust', 'benefit'],
      blank_count: 2,
    };
    const exec = executor(bankedDoc.win);
    expect(await exec.execute(bankedQuestion, '1.adjusted 2.beneficial')).toBe(true);
    expect(textInputValue(bankedInputs[0])).toBe('adjusted');
    expect(textInputValue(bankedInputs[1])).toBe('beneficial');

    const listening = createWindow(`
      <div class="layoutBody-container"><div class="fe-scoop"><input id="l1"></div></div>
    `);
    const listeningInput = listening.doc.querySelector('input')!;
    const listeningQuestion: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.LISTENING_FILL_IN,
      element: listening.doc.querySelector('.layoutBody-container'),
      inputs: [listeningInput],
      banked_blanks: [{ left_context: "i'm ", right_context: ' now.' }],
      blank_count: 1,
    };
    expect(await executor(listening.win).execute(listeningQuestion, 'go')).toBe(true);
    expect(textInputValue(listeningInput)).toBe('going');
  });

  it('fills dropdown only via real option or React onChange', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="ant-select" id="trigger">
        <div class="user-answer-text">点击选择</div>
      </div></div>
    `);
    const trigger = doc.querySelector('#trigger')!;
    const textNode = doc.querySelector('.user-answer-text')!;
    (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] = {
      memoizedProps: {
        onChange: (event: { target: { value: string } }) => {
          textNode.textContent = event.target.value;
        },
      },
    };
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.DROPDOWN_SELECT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [trigger],
      banked_blanks: [{ options: ['alpha', 'beta'] }],
      blank_count: 1,
    };
    const clock = fakeClock();
    expect(
      await executor(win, { now: clock.now, sleepFn: (ms: number) => clock.sleepFn(ms) }).execute(
        question,
        '1.alpha',
      ),
    ).toBe(true);
    expect(textNode.textContent).toBe('alpha');

    const other = createWindow(`
      <div class="layoutBody-container"><div class="ant-select" id="t2"><div class="user-answer-text">点击选择</div></div></div>
    `);
    const otherTrigger = other.doc.querySelector('#t2')!;
    const otherQuestion: Question = {
      ...question,
      element: other.doc.querySelector('.layoutBody-container'),
      inputs: [otherTrigger],
    };
    const clock2 = fakeClock();
    expect(
      await executor(other.win, {
        now: clock2.now,
        sleepFn: (ms: number) => clock2.sleepFn(ms),
        dropdownTimeoutMs: 200,
      }).execute(otherQuestion, '1.beta'),
    ).toBe(false);
    expect(other.doc.querySelector('.user-answer-text')?.textContent).toBe('点击选择');
  });

  it('fills matching, paragraph matching, sorting and text', async () => {
    const matching = createWindow(`
      <div class="layoutBody-container"><div class="fe-scoop"><input id="m1"></div><div class="fe-scoop"><input id="m2"></div></div>
    `);
    const matchingInputs = [...matching.doc.querySelectorAll('input')];
    expect(
      await executor(matching.win).execute(
        {
          number: 1,
          text: '',
          q_type: QuestionType.MATCHING,
          element: matching.doc.querySelector('.layoutBody-container'),
          inputs: matchingInputs,
          banked_options: ['A', 'B'],
          blank_count: 2,
        },
        '1.B 2.A',
      ),
    ).toBe(true);
    expect(matchingInputs.map(textInputValue)).toEqual(['B', 'A']);

    const paragraph = createWindow(`
      <div class="layoutBody-container"><div class="fe-scoop"><input id="p1"></div><div class="fe-scoop"><input id="p2"></div></div>
    `);
    const paragraphInputs = [...paragraph.doc.querySelectorAll('input')];
    expect(
      await executor(paragraph.win).execute(
        {
          number: 1,
          text: '',
          q_type: QuestionType.PARAGRAPH_MATCH,
          element: paragraph.doc.querySelector('.layoutBody-container'),
          inputs: paragraphInputs,
          banked_options: ['H', 'N'],
          blank_count: 2,
        },
        '1.N 2.H',
      ),
    ).toBe(true);
    expect(paragraphInputs.map(textInputValue)).toEqual(['N', 'H']);

    const sorting = await parsedQuestion(`
      <div class="layoutBody-container"><div class="question-common-abs-reply"><div class="sequence-view">
        <div class="sequence-reply-view-item-text"><span>A</span> Alpha</div>
        <div class="sequence-reply-view-item-text"><span>B</span> Beta</div>
        <div class="sequence-reply-view-item-text"><span>C</span> Gamma</div>
      </div></div></div>
    `);
    expect(await executor(sorting.win).execute(sorting.question, 'C A B')).toBe(true);
    expect(
      [...sorting.doc.querySelectorAll('.sequence-reply-view-item-text')].map((node) =>
        (node.querySelector('span')?.textContent ?? '').trim(),
      ),
    ).toEqual(['C', 'A', 'B']);

    const writing = createWindow(`
      <div class="layoutBody-container"><textarea id="w1"></textarea></div>
    `);
    expect(
      await executor(writing.win).execute(
        {
          number: 1,
          text: '',
          q_type: QuestionType.TEXT,
          element: writing.doc.querySelector('.layoutBody-container'),
          inputs: [writing.doc.querySelector('#w1')],
        },
        'My complete essay answer.',
      ),
    ).toBe(true);
    expect(textInputValue(writing.doc.querySelector('#w1'))).toBe('My complete essay answer.');
  });

  it('fills My Voice text and waits for the PDF upload status', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-multi-file-upload">
        <textarea class="ant-input"></textarea><input type="file"><div class="status"></div>
      </div></div>
    `);
    const clock = fakeClock();
    const status = doc.querySelector('.status')!;
    let sleeps = 0;
    const exec = executor(win, {
      now: clock.now,
      uploadTimeoutMs: 1000,
      sleepFn: async (ms: number) => {
        sleeps += 1;
        if (sleeps >= 2) status.className = 'media-status-done';
        await clock.sleepFn(ms);
      },
    });
    const textarea = doc.querySelector('textarea')!;
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.MY_VOICE_TEXT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [textarea],
      blank_count: 1,
      needs_upload: true,
    };
    expect(await exec.execute(question, 'This is my introduction.')).toBe(true);
    expect(textInputValue(textarea)).toBe('This is my introduction.');

    status.className = '';
    const failing = executor(win, {
      now: clock.now,
      uploadTimeoutMs: 300,
      sleepFn: async (ms: number) => {
        await clock.sleepFn(ms);
      },
    });
    expect(await failing.execute(question, 'This is my introduction.')).toBe(false);
  });

  it('publishes discussion posts only when count increases or textarea clears', async () => {
    const { win, doc } = createWindow(`
      <div class="discussion-title">Discuss</div>
      <div class="ds-discussion-bottom-textArea-container"></div>
      <div class="layoutBody-container"><div class="ds-discussion-bottom">
        <textarea placeholder="评论"></textarea>
        <button class="submit-btn">发布</button>
      </div><div>全部评论（1）</div></div>
    `);
    const textarea = doc.querySelector('textarea')!;
    doc.querySelector('button')!.addEventListener('click', () => {
      const counter = doc.querySelector('div:not(.discussion-title):not(.layoutBody-container)');
      void counter;
      const all = [...doc.querySelectorAll('div')].find((node) =>
        (node.textContent ?? '').startsWith('全部评论'),
      );
      if (all) all.textContent = '全部评论（2）';
      textarea.value = '';
    });
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.DISCUSSION_BOARD,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [textarea],
    };
    expect(await executor(win).execute(question, 'I think this is a good idea.')).toBe(true);
    expect(doc.body.textContent).toContain('全部评论（2）');
  });

  it('keeps single-choice questions when hidden or unloaded discussion shells are present', () => {
    const cases = [
      '<div hidden class="discussion-title">A discussion on another tab</div>',
      '<div aria-hidden="true" class="discussion-view"><div class="discussion-title">Hidden topic</div><textarea placeholder="评论"></textarea></div>',
      // 可见讨论区外壳已渲染但评论框尚未加载：绝不能短路同页的普通选择题
      '<div class="discussion-view"><div class="discussion-title">Visible empty shell</div><div class="discussion-course-page-sdk"></div></div>',
    ];
    for (const discussionHtml of cases) {
      const { win, doc } = createWindow(`
        ${discussionHtml}
        <div class="layoutBody-container"><div class="question-common-abs-reply">
          <div class="question-common-abs-choice">
            <div class="ques-title">1. Pick one</div>
            <div class="option-wrap">
              <div class="option"><span class="caption">A</span><div class="component-htmlview content">Alpha</div></div>
              <div class="option"><span class="caption">B</span><div class="component-htmlview content">Beta</div></div>
            </div>
          </div>
        </div></div>
      `);
      const parser = new V2QuestionParser({ win });
      expect(parser.parseAll(doc).map((question) => question.q_type)).toEqual([
        QuestionType.SINGLE_CHOICE,
      ]);
      expect(parser.pageNeedsAnswer(doc).needsAnswer).toBe(true);
    }
  });

  it('supports legacy comment counts with 条, spaced 发布 label, and prevents duplicate posts on retry', async () => {
    const { win, doc } = createWindow(`
      <div class="discussion-view" id="uai-bbs-99">
        <div class="discussion-title">Discuss China</div>
        <div class="discussion-course-page-sdk">
          <div class="ds-discussion-bottom">
            <textarea class="uai-bbs-ant-input" placeholder="我来评论"></textarea>
            <div class="ds-discussion-bottom-btns"><button class="uai-bbs-ant-btn">发 布</button></div>
          </div>
          <div class="discussion-cloud-recordList-title">全部评论 （ 13 条）</div>
        </div>
      </div>
    `);
    const textarea = doc.querySelector('textarea')!;
    const button = doc.querySelector('button')!;
    const counter = doc.querySelector('.discussion-cloud-recordList-title')!;
    let clicks = 0;
    button.addEventListener('click', () => {
      clicks += 1;
    });
    const question: Question = {
      number: 1,
      text: 'Discuss China',
      q_type: QuestionType.DISCUSSION_BOARD,
      element: doc.querySelector('.discussion-view'),
      inputs: [textarea],
    };
    const clock = fakeClock();
    const exec = executor(win, {
      now: clock.now,
      discussionTimeoutMs: 250,
      sleepFn: (ms: number) => clock.sleepFn(ms),
    });

    // 首次发布超时未确认：返回 false
    expect(await exec.execute(question, 'Great cultural heritage.')).toBe(false);
    expect(clicks).toBe(1);
    // 仍未确认时重试：绝不重复点击发布，保持 false
    expect(await exec.execute(question, 'Great cultural heritage.')).toBe(false);
    expect(clicks).toBe(1);
    // 页面稍后刷新出评论数 +1：再次重试识别已发布并跳过重复点击
    counter.textContent = '全部评论 （ 14 条）';
    expect(await exec.execute(question, 'Great cultural heritage.')).toBe(true);
    expect(clicks).toBe(1);
  });

  it('waits for delayed v2 discussion editor to mount and keeps task failed on timeout', async () => {
    const html = `
      <div class="layout-container">
        <div class="discussion-view" id="uai-bbs-delay">
          <div class="discussion-title">After you listen - Discussion 2</div>
          <div class="discussion-course-page-sdk">
            <div class="discussion-cloud-recordList-title">全部评论（2 条）</div>
          </div>
        </div>
      </div>
    `;
    const { win, doc } = createWindow(html);
    const clock = fakeClock();
    let ticks = 0;
    let posted = 0;
    const providerPrepare = vi.fn(async () => true);
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask: vi.fn(async () => 'I agree with the speaker.') },
      answerProvider: {
        active: false,
        enabled: true,
        prepare: providerPrepare,
        answersFor: () => null,
        peekAligned: () => null,
      },
      now: clock.now,
      sleepFn: async (ms: number) => {
        await clock.sleepFn(ms);
        ticks += 1;
        if (ticks === 2) {
          const sdk = doc.querySelector('.discussion-course-page-sdk')!;
          sdk.insertAdjacentHTML(
            'afterbegin',
            '<div class="ds-discussion-bottom"><textarea class="uai-bbs-ant-input" placeholder="我来评论"></textarea><button class="submit-btn">发 布</button></div>',
          );
          sdk.querySelector('button')!.addEventListener('click', () => {
            posted += 1;
            doc.querySelector('.discussion-cloud-recordList-title')!.textContent = '全部评论（3 条）';
          });
        }
      },
    });
    const okResult = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 2000,
    });
    expect(okResult.outcome).toBe('done');
    expect(posted).toBe(1);
    expect(providerPrepare).not.toHaveBeenCalled();

    // 评论框始终未挂载：等待超时后保留未完成，不误判为无需作答跳过
    const timedOut = createWindow(html);
    const timeoutClock = fakeClock();
    const timeoutOrchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win: timedOut.win,
      aiClient: { enabled: true, ask: vi.fn(async () => 'reply') },
      now: timeoutClock.now,
      sleepFn: (ms: number) => timeoutClock.sleepFn(ms),
    });
    const failResult = await timeoutOrchestrator.solveV2Task({
      doc: timedOut.doc,
      win: timedOut.win,
      readyTimeoutMs: 300,
    });
    expect(failResult.outcome).toBe('error');
  });

  it('clicks self-check rows and flashcard next until disabled', async () => {
    const selfCheck = createWindow(`
      <div class="layoutBody-container"><table><tbody class="ant-table-tbody">
        <tr class="ant-table-row"><td>word</td><td><span class="anticon anticon-border"></span></td></tr>
        <tr class="ant-table-row"><td>word2</td><td><span class="anticon anticon-border"></span></td></tr>
      </tbody></table></div>
    `);
    let checked = 0;
    for (const icon of selfCheck.doc.querySelectorAll('.anticon-border')) {
      icon.addEventListener('click', () => {
        checked += 1;
        icon.className = 'anticon anticon-check';
      });
    }
    expect(
      await executor(selfCheck.win).execute(
        {
          number: 1,
          text: '',
          q_type: QuestionType.SELF_CHECK,
          element: selfCheck.doc.querySelector('.layoutBody-container'),
        },
        '',
      ),
    ).toBe(true);
    expect(checked).toBe(2);

    const flashcard = createWindow(`
      <div class="layoutBody-container"><div class="vocContainer"><div class="vocActions">
        <button class="action next">Next</button>
      </div></div></div>
    `);
    let clicks = 0;
    flashcard.doc.querySelector('button')!.addEventListener('click', () => {
      clicks += 1;
      if (clicks >= 2) flashcard.doc.querySelector('button')!.className = 'action next disabled';
    });
    expect(
      await executor(flashcard.win, {
        flashcardMaxClicks: 5,
        flashcardStartDelayMs: 0,
        flashcardStepDelayMs: 0,
      }).execute(
        {
          number: 1,
          text: '',
          q_type: QuestionType.VOCABULARY_FLASHCARD,
          element: flashcard.doc.querySelector('.layoutBody-container'),
        },
        '',
      ),
    ).toBe(true);
    expect(clicks).toBe(2);
  });
});

// --------------------------------------------------------------------------- //
// 媒体 / 口语
// --------------------------------------------------------------------------- //

describe('media and speaking solvers', () => {
  it('finishes video only on ended and handles popup questions', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><video id="v" src="https://cdn/v.mp4"></video>
        <div class="video-box"><div class="popupBox"><div class="questionReplyBox">
          <div class="question-common-abs-choice">
            <div class="option"><span class="caption">A</span><div class="content">The speaker likes tea.</div></div>
            <div class="option"><span class="caption">B</span><div class="content">The speaker likes coffee.</div></div>
          </div><button class="submit-btn">提交</button>
        </div></div></div>
      </div>
    `);
    const video = doc.querySelector('video') as HTMLVideoElement & {
      ended?: boolean;
      currentTime?: number;
      duration?: number;
      playbackRate?: number;
      muted?: boolean;
      play?: () => Promise<void>;
    };
    const state = { current: 0, ended: false };
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => state.current,
      set: (value: number) => {
        state.current = value;
      },
    });
    Object.defineProperty(video, 'ended', { configurable: true, get: () => state.ended });
    Object.defineProperty(video, 'duration', { configurable: true, value: 20 });
    video.play = async () => undefined;
    let submitClicks = 0;
    doc.querySelector('.submit-btn')!.addEventListener('click', () => {
      submitClicks += 1;
      doc.querySelector('.popupBox')!.remove();
    });

    const popup = detectPopupQuestion(doc, win);
    expect(popup?.options.map((option) => option.letter)).toEqual(['A', 'B']);
    const ai = { enabled: true, ask: vi.fn(async () => 'B') };
    const clock = fakeClock();
    let sleeps = 0;
    const result = await solveVideoQuestion(
      {
        number: 1,
        text: '',
        q_type: QuestionType.VIDEO,
        element: doc.querySelector('.layoutBody-container'),
      },
      {
        win,
        now: clock.now,
        maxWaitSeconds: 10,
        sleepFn: async (ms: number) => {
          sleeps += 1;
          state.current = Math.min(20, state.current + 2);
          if (sleeps >= 6) state.ended = true;
          await clock.sleepFn(ms);
        },
        transcriber: { enabled: true, transcribe: async () => 'The speaker likes coffee every morning.' },
        aiClient: ai,
      },
    );
    expect(result).toBe(true);
    expect(ai.ask).toHaveBeenCalled();
    expect(submitClicks).toBe(1);

    const stalled = createWindow(
      '<div class="layoutBody-container"><video id="v2" src="https://cdn/v.mp4"></video></div>',
    );
    const video2 = stalled.doc.querySelector('video') as HTMLVideoElement & {
      currentTime?: number;
      ended?: boolean;
      duration?: number;
      play?: () => Promise<void>;
    };
    Object.defineProperty(video2, 'currentTime', { configurable: true, value: 9.9 });
    Object.defineProperty(video2, 'ended', { configurable: true, value: false });
    Object.defineProperty(video2, 'duration', { configurable: true, value: 10 });
    video2.play = async () => undefined;
    const clock2 = fakeClock();
    const failed = await solveVideoQuestion(
      {
        number: 1,
        text: '',
        q_type: QuestionType.VIDEO,
        element: stalled.doc.querySelector('.layoutBody-container'),
      },
      {
        win: stalled.win,
        now: clock2.now,
        maxWaitSeconds: 2,
        stallAbortSeconds: 2,
        sleepFn: (ms) => clock2.sleepFn(ms),
      },
    );
    expect(failed).toBe(false);
  });

  it('plays audio to ended and fails on stall', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><audio id="a" src="https://cdn/a.mp3"></audio></div>
    `);
    const audio = doc.querySelector('audio') as HTMLAudioElement & {
      currentTime?: number;
      ended?: boolean;
      error?: unknown;
      loop?: boolean;
      playbackRate?: number;
      play?: () => Promise<void>;
    };
    const state = { current: 0, ended: false };
    Object.defineProperty(audio, 'currentTime', {
      configurable: true,
      get: () => state.current,
      set: (value: number) => {
        state.current = value;
      },
    });
    Object.defineProperty(audio, 'ended', { configurable: true, get: () => state.ended });
    audio.play = async () => undefined;
    const clock = fakeClock();
    let sleeps = 0;
    expect(
      await solveAudioQuestion(
        {
          number: 1,
          text: '',
          q_type: QuestionType.AUDIO,
          element: doc.querySelector('.layoutBody-container'),
        },
        {
          win,
          now: clock.now,
          sleepFn: async (ms: number) => {
            sleeps += 1;
            state.current += 1;
            if (sleeps >= 3) state.ended = true;
            await clock.sleepFn(ms);
          },
        },
      ),
    ).toBe(true);

    const stalled = createWindow(`
      <div class="layoutBody-container"><audio id="a2" src="https://cdn/a.mp3"></audio></div>
    `);
    const audio2 = stalled.doc.querySelector('audio') as HTMLAudioElement & {
      currentTime?: number;
      ended?: boolean;
      play?: () => Promise<void>;
    };
    Object.defineProperty(audio2, 'currentTime', { configurable: true, value: 0 });
    Object.defineProperty(audio2, 'ended', { configurable: true, value: false });
    audio2.play = async () => undefined;
    const clock2 = fakeClock();
    expect(
      await solveAudioQuestion(
        {
          number: 1,
          text: '',
          q_type: QuestionType.AUDIO,
          element: stalled.doc.querySelector('.layoutBody-container'),
        },
        {
          win: stalled.win,
          now: clock2.now,
          audioStallSeconds: 1,
          sleepFn: (ms) => clock2.sleepFn(ms),
        },
      ),
    ).toBe(false);
  });

  it('records vocabulary cards with the virtual mic and honors skip_record_mode', async () => {
    clearAudioBytesCache();
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="vocabulary-wrapper">
        <div class="swiper-slide-active swiper-vocabulary-slide">
          <div class="vocWord"><div class="component-htmlview">abandon</div></div>
          <div class="soundWrap"><audio src="https://cdn/abandon.mp3"></audio></div>
          <button class="ucomp-recorder button-record"></button>
        </div>
        <div class="practice-recorder"></div>
      </div></div>
    `);
    const button = doc.querySelector('.button-record')!;
    let clicks = 0;
    button.addEventListener('click', () => {
      clicks += 1;
      if (clicks === 2) {
        const audio = doc.createElement('audio');
        audio.setAttribute('src', 'https://cdn/uploaded.mp3');
        doc.querySelector('.practice-recorder')!.appendChild(audio);
      }
    });
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [],
      loadAudioBytes: async () => ({ ok: true, dur: 1.8, srcDur: 1 }),
      arm(flag: boolean) {
        this.armed = flag;
        return {
          armed: flag,
          hasBuffer: true,
          calls: this.calls,
          dur: this.dur,
          srcDur: this.srcDur,
          pad: this.pad,
          maxDur: this.maxDur,
          queued: 0,
        };
      },
      ctxOf: () => ({ decodeAudioData: () => null }),
      pushRolePlayBuffers: () => undefined,
      clearRolePlayQueue: () => undefined,
      getState: () => ({
        armed: mic.armed,
        hasBuffer: true,
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: 0,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const clock = fakeClock();
    const parsed = new V2QuestionParser({ win }).parseAll(doc)[0];
    const outcome = await solveRecordQuestion(parsed, {
      win,
      config: baseConfig(),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    expect(outcome).toBe('done');
    expect(mic.armed).toBe(false);

    const skipped = await solveRecordQuestion(parsed, {
      win,
      config: baseConfig({ skip_record_mode: 'all' }),
      sleepFn: async () => undefined,
    });
    expect(skipped).toBe('skipped_record');
  });

  it('records every vocabulary card and fails when paging stops early', async () => {
    clearAudioBytesCache();
    const full = createWindow(vocabularyCardsHtml(['one', 'two', 'three']));
    const fullState = wireVocabularyCards(full.doc);
    (full.win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic();
    const fullClock = fakeClock();
    const fullQuestion = new V2QuestionParser({ win: full.win }).parseAll(full.doc)[0];
    expect(fullQuestion.record_items?.[0].vocab_total).toBe(3);
    const fullOutcome = await solveRecordQuestion(fullQuestion, {
      win: full.win,
      config: baseConfig(),
      now: fullClock.now,
      sleepFn: (ms) => fullClock.sleepFn(ms),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    expect(fullOutcome).toBe('done');
    expect(fullState.uploads).toBe(3);

    // 第二张卡片翻不过去：只录了 1 张也绝不能报完成
    const stuck = createWindow(vocabularyCardsHtml(['one', 'two', 'three']));
    const stuckState = wireVocabularyCards(stuck.doc, { paging: false });
    (stuck.win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic();
    const stuckClock = fakeClock();
    const stuckQuestion = new V2QuestionParser({ win: stuck.win }).parseAll(stuck.doc)[0];
    const stuckOutcome = await solveRecordQuestion(stuckQuestion, {
      win: stuck.win,
      config: baseConfig(),
      now: stuckClock.now,
      sleepFn: (ms) => stuckClock.sleepFn(ms),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    expect(stuckOutcome).toBe('failed');
    expect(stuckState.uploads).toBe(1);
  });

  it('walks all vocabulary cards without recording when vocab_record_enabled is false', async () => {
    clearAudioBytesCache();
    const { win, doc } = createWindow(vocabularyCardsHtml(['one', 'two', 'three']));
    const state = wireVocabularyCards(doc);
    (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic();
    const clock = fakeClock();
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig({ vocab_record_enabled: false }),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    expect(outcome).toBe('done');
    expect(state.clicks).toBe(0);
    expect(state.uploads).toBe(0);
    // 翻完 3 张后停在最后一张
    expect(doc.querySelector('.progressBar .ratio span')?.textContent).toBe('3');
  });

  it('does not treat a sample audio in the row as an uploaded recording', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Repeat after me.</div>
        <div class="question-audio"><audio src="https://cdn/sample.mp3"></audio></div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic(1.2);
    const clickCount = { value: 0 };
    doc.querySelector('.button-record')!.addEventListener('click', () => {
      clickCount.value += 1;
    });
    const clock = fakeClock();
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
      recordFinishTimeoutMs: 3000,
    });
    // 行内本来就有样音 audio → 未上传新录音时绝不能判成功
    expect(outcome).toBe('failed');
    expect(clickCount.value).toBeGreaterThan(0);
  });

  it('records each video dubbing cue from the original soundtrack with TTS disabled', async () => {
    const { win, doc } = createWindow(`
      <div class="question-video-dub-pc question-abs-question">
        <video src="https://cdn/dub.mp4"></video>
        <div class="question-common-abs-reply">
          ${['First cue', 'Second cue'].map((line) => `
            <div class="item"><div class="score"></div>
              <div class="component-htmlview">${line}</div>
              <div class="operate"><button class="button-record"></button>
                <div class="question-audio"><audio src="https://cdn/previous.mp3"></audio></div>
              </div>
            </div>`).join('')}
        </div>
      </div>
    `);
    const clock = fakeClock();
    const fetchAudio = vi.fn(async () => new Uint8Array([1]).buffer);
    const samples = [0, 1, 2, 3, 4, 5, 6, 7];
    const audio = {
      duration: 4, length: samples.length, numberOfChannels: 1, sampleRate: 2,
      getChannelData: () => Float32Array.from(samples),
    };
    const mic = {
      ...fakeVirtualMic(),
      buf: null as { samples: Float32Array } | null,
      ctxOf: () => ({
        decodeAudioData: async () => audio,
        createBuffer: (_channels: number, length: number, rate: number) => {
          const samples = new Float32Array(length);
          return { samples, duration: length / rate, copyToChannel: (data: Float32Array) => samples.set(data) };
        },
      }),
    };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const recorded: number[][] = [];
    [...doc.querySelectorAll('.item')].forEach((row, index) => {
      Object.assign(row, {
        '__reactFiber$test': { return: { memoizedProps: { point: { start: index * 2, end: index * 2 + 1 } } } },
      });
      row.querySelector('.button-record')!.addEventListener('click', () => {
        recorded.push(Array.from(mic.buf?.samples ?? []));
        row.querySelector('.score')!.textContent = '95';
      });
    });
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    const question = questions.find((item) => item.q_type === QuestionType.RECORD)!;
    expect(await solveRecordQuestion(question, {
      win, fetchAudio, config: baseConfig({ tts_engine: 'off' }),
      now: clock.now, sleepFn: (ms) => clock.sleepFn(ms),
    })).toBe('done');
    expect(fetchAudio).toHaveBeenCalledOnce();
    expect(fetchAudio).toHaveBeenCalledWith('https://cdn/dub.mp4');
    expect(recorded).toEqual([[0, 1], [4, 5]]);
  });

  it('parses sentence recording rows with scores and text outside the button group', () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        ${['Confucian classics', 'play a substantial role'].map((text, index) => `
          <div class="oral-study-sentence"><div class="sentence-container">
            <span class="score_layout">95</span>
            <div class="sentence-html-container"><div class="component-htmlview">${text}</div></div>
            <div class="record-button-group">
              <div class="record-button-wrap"><div class="audio-origin"><audio src="https://cdn/sample-${index}.mp3"></audio></div></div>
              <div class="record-button-wrap"><button class="button-record"></button></div>
              <div class="record-button-wrap"><div class="audio-replay"><audio src="https://cdn/replay-${index}.mp3"></audio></div></div>
            </div>
          </div></div>`).join('')}
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(2);
    expect(questions.map((question) => question.element?.className)).toEqual([
      'oral-study-sentence', 'oral-study-sentence',
    ]);
    expect(questions.map((question) => question.record_items?.[0].text)).toEqual([
      'Confucian classics', 'play a substantial role',
    ]);
    expect(questions.map((question) => question.record_items?.[0].url)).toEqual([
      'https://cdn/sample-0.mp3', 'https://cdn/sample-1.mp3',
    ]);
  });

  it.each(['oral-study-sentence', 'oral-paragraph-container'])(
    'accepts replacement recordings from the outer %s score and continues to the next row',
    async (rowClass) => {
      const { win, doc } = createWindow(`
        <div class="layoutBody-container">
          ${['Confucian classics', 'play a substantial role'].map((text, index) => `
            <div class="${rowClass}">
              <span class="score_layout">95</span>
              <div class="component-htmlview">${text}</div>
              <div class="record-button-group">
                <div class="record-button-wrap"><div class="audio-origin"><audio src="https://cdn/sample-${index}.mp3"></audio></div></div>
                <div class="record-button-wrap"><button class="button-record"></button></div>
                <div class="record-button-wrap"><div class="audio-replay"><audio src="https://cdn/previous-${index}.mp3"></audio></div></div>
              </div>
            </div>`).join('')}
        </div>
      `);
      const clock = fakeClock();
      const clicks = [0, 0];
      const pending = new Map<Element, number>();
      const fetchAudio = vi.fn(async () => new Uint8Array([1]).buffer);
      const logs: string[] = [];
      (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic(1.2);
      const rows = [...doc.querySelectorAll(`.${rowClass}`)];
      rows.forEach((row, index) => {
        row.querySelector('.button-record')!.addEventListener('click', () => {
          clicks[index] += 1;
          row.querySelector('.score_layout')!.textContent = '';
          pending.set(row, clock.now() + 5000);
        });
      });
      const question: Question = {
        number: 1,
        text: '',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: rows.map((_, index) => ({ url: `https://cdn/sample-${index}.mp3`, row_index: index })),
      };
      expect(await solveRecordQuestion(question, {
        win,
        config: baseConfig({ target_accuracy: '85' }),
        now: clock.now,
        sleepFn: async (ms) => {
          await clock.sleepFn(ms);
          for (const [row, readyAt] of pending) {
            if (clock.now() < readyAt) continue;
            row.querySelector('.score_layout')!.textContent = '95';
            row.querySelector('.audio-replay audio')!.setAttribute('src', `https://cdn/new-${rows.indexOf(row)}.mp3`);
            pending.delete(row);
          }
        },
        fetchAudio,
        recordFinishTimeoutMs: 6000,
        log: (message) => logs.push(message),
      })).toBe('done');
      expect(clicks).toEqual([1, 1]);
      expect(fetchAudio).toHaveBeenCalledTimes(2);
      expect(logs.some((message) => /重试|补录/.test(message))).toBe(false);
      expect((win as unknown as { __ucRec: { armed: boolean } }).__ucRec.armed).toBe(false);
    },
  );

  it('processes audio transcripts with the empty-failure contract', async () => {
    const { doc } = createWindow(
      '<div class="layoutBody-container"><audio src="https://cdn/listen.mp3"></audio><input type="text" id="scratch"></div>',
    );
    const addAudioTranscriptIfNew = vi.fn(() => true);
    const ai = { addAudioTranscriptIfNew, materialMessages: [] as unknown[] };
    const state = { processedTabs: new Set<string>(), processedContext: null as unknown };
    let attempt = 0;
    const transcriber = {
      enabled: true,
      transcribe: async () => {
        attempt += 1;
        return attempt === 1 ? '' : 'This is the listening transcript.';
      },
    };
    const onTranscript = vi.fn();
    expect(
      await preprocessAudioTranscriptIfNeeded({
        doc,
        aiClient: ai,
        transcriber,
        state,
        onTranscript,
      }),
    ).toBe(false);
    expect(addAudioTranscriptIfNew).not.toHaveBeenCalled();
    expect(state.processedTabs.size).toBe(0);
    expect(onTranscript).not.toHaveBeenCalled();

    expect(
      await preprocessAudioTranscriptIfNeeded({
        doc,
        aiClient: ai,
        transcriber,
        state,
        onTranscript,
      }),
    ).toBe(true);
    expect(addAudioTranscriptIfNew).toHaveBeenCalledWith('This is the listening transcript.');
    expect(onTranscript).toHaveBeenCalledTimes(1);

    expect(
      await preprocessAudioTranscriptIfNeeded({
        doc,
        aiClient: ai,
        transcriber: null,
        state,
        onTranscript,
      }),
    ).toBe(true);
  });

  it('answers oral-aloud and stops by elapsed time, not the countdown value', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="p-oral-aloud">
        <div class="p-oral-aloud-sentence"><div class="component-htmlview">This is a sufficiently long sentence for oral reading practice.</div></div>
        <div class="p-oral-aloud-button"><button class="button-start">Start</button></div>
        <div class="count-down-time">02:10</div>
        <button class="record-icon button-record">stop</button>
        <div class="score_layout"></div>
      </div></div>
    `);
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [],
      loadAudioBytes: async () => ({ ok: true, dur: 0.8, srcDur: 0.6 }),
      arm(flag: boolean) {
        mic.armed = flag;
        return {
          armed: flag,
          hasBuffer: true,
          calls: mic.calls,
          dur: mic.dur,
          srcDur: mic.srcDur,
          pad: mic.pad,
          maxDur: mic.maxDur,
          queued: 0,
        };
      },
      ctxOf: () => ({ decodeAudioData: () => null }),
      pushRolePlayBuffers: () => undefined,
      clearRolePlayQueue: () => undefined,
      getState: () => ({
        armed: mic.armed,
        hasBuffer: true,
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: 0,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    let stopClicks = 0;
    let stopAt = -1;
    doc.querySelector('.record-icon.button-record')!.addEventListener('click', () => {
      stopClicks += 1;
      stopAt = clock.now();
      doc.querySelector('.score_layout')!.textContent = '85';
    });
    const clock = fakeClock();
    // 倒计时递减 02:10 → 02:08 → …（旧实现拿它和 dur+1 比较会立即点停止）
    const countdown = doc.querySelector('.count-down-time')!;
    let remaining = 130;
    const outcome = await solveOralAloud(
      {
        number: 1,
        text: '',
        q_type: QuestionType.ORAL_ALOUD,
        element: doc.querySelector('.layoutBody-container'),
      },
      {
        win,
        config: baseConfig(),
        synthesizer: { synthesize: async () => new Uint8Array([1]).buffer },
        now: clock.now,
        sleepFn: async (ms: number) => {
          await clock.sleepFn(ms);
          remaining = Math.max(0, remaining - 2);
          countdown.textContent = `0${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
        },
        oralTimeoutMs: 20000,
      },
    );
    expect(outcome).toBe(true);
    expect(stopClicks).toBe(1);
    // dur 0.8 + 1.0 = 1.8s：必须按真实经过时长停（首次检查时倒计时还是 130s）
    expect(stopAt).toBeGreaterThanOrEqual(1800);
    expect(stopAt).toBeLessThan(4000);
    expect(mic.armed).toBe(false);
  });

  it.each([
    ['container', '<button class="record-seat">record</button>', '.record-seat'],
    ['nested icon', '<div class="record-seat"><svg></svg></div>', '.record-seat svg'],
  ])('starts role-play through the %s and cleans the queue', async (_kind, control, selector) => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="role-play-wrapper">
        <div class="role-list"><label class="label">A. Speaker A</label></div>
        <div class="role-reply">
          ${control}
          <div class="list-item-review"><div class="score">80</div></div>
          <div class="list-item-review"><div class="score">82</div></div>
        </div>
      </div></div>
    `);
    const wrapper = doc.querySelector('.role-play-wrapper')!;
    (wrapper as unknown as Record<string, unknown>)['__reactFiber$role'] = {
      memoizedProps: {
        question: {
          children: [
            {
              role: 'Speaker A',
              contents: [
                { type: 1, path: 'https://cdn/role-a1.mp3' },
                { type: 1, path: 'https://cdn/role-a2.mp3' },
              ],
            },
          ],
        },
      },
    };
    const pushed: AudioBuffer[][] = [];
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      loadAudioBytes: async () => ({ ok: true, dur: 1, srcDur: 1 }),
      arm(flag: boolean) {
        mic.armed = flag;
        return {
          armed: flag,
          hasBuffer: true,
          calls: mic.calls,
          dur: mic.dur,
          srcDur: mic.srcDur,
          pad: mic.pad,
          maxDur: mic.maxDur,
          queued: mic.rolePlayQueue.length,
        };
      },
      ctxOf: () => ({
        decodeAudioData: (
          _buffer: ArrayBuffer,
          success: (value: AudioBuffer) => void,
        ) => {
          success({ duration: 1 } as AudioBuffer);
          return undefined;
        },
      }),
      pushRolePlayBuffers: (buffers: AudioBuffer[]) => {
        pushed.push(buffers);
        mic.rolePlayQueue.push(...buffers);
        return mic.getState();
      },
      clearRolePlayQueue: () => {
        mic.rolePlayQueue.length = 0;
        return mic.getState();
      },
      getState: () => ({
        armed: mic.armed,
        hasBuffer: true,
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: mic.rolePlayQueue.length,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const starts: number[] = [];
    doc.querySelector(selector)!.addEventListener('click', () => {
      starts.push(mic.armed ? mic.rolePlayQueue.length : 0);
    });
    const outcome = await solveRolePlay(
      {
        number: 1,
        text: '',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: [{ role_play: true }],
      },
      {
        win,
        config: baseConfig(),
        fetchAudio: async () => new Uint8Array([1]).buffer,
        rolePlayTimeoutMs: 1000,
        sleepFn: async () => undefined,
      },
    );
    expect(outcome).toBe(true);
    expect(starts).toEqual([2]);
    expect(pushed[0]).toHaveLength(2);
    expect(mic.rolePlayQueue).toHaveLength(0);
    expect(mic.armed).toBe(false);
  });

  it.each([
    ['Listen and repeat.', 'read'], ['Read the sentences aloud.', 'read'],
    ['Repeat after the speaker.', 'read'], ['Imitate the pronunciation.', 'read'],
    ['Answer the following questions.', 'answer'], ['Express your opinions.', 'answer'],
    ['Share your experience.', 'answer'], ['Retell the story.', 'answer'],
    ['Describe the picture.', 'answer'], ['Read aloud and answer the question.', 'unknown'],
  ])('identifies speaking directions: %s', (direction, intent) => {
    expect(speakingIntent(direction)).toBe(intent);
  });

  it('distinguishes response limits from preparation time', () => {
    const { doc } = createWindow('<div class="i-record-count-down_title-wrapper">准备时长 00:05</div>');
    expect(recordingLimit(doc.body, 'Your talk should be no more than one minute.')).toBe(60);
    expect(recordingLimit(doc.body, 'Speak for 15 seconds.')).toBe(15);
    expect(recordingLimit(doc.body, '')).toBeUndefined();
  });

  function oralTask(directions: string, row = 'question-new-oral') {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">${directions}</div>
      <div class="layoutBody-container"><div class="${row}">
        <div class="component-htmlview">Do you go out a lot? Why or why not?</div>
        <div class="question-audio"><audio src="https://cdn/question.mp3"></audio></div>
        <span class="count-down-time">00:15</span><span class="score_layout"></span>
        <button class="button-record"></button>
      </div></div>`);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const mic = fakeVirtualMic(4);
    const load = vi.fn(async () => ({ ok: true, dur: 4, srcDur: 3.2 }));
    Object.assign(win, { __ucRec: { ...mic, loadAudioBytes: load } });
    const score = doc.querySelector('.score_layout')!;
    const scores = ['92'];
    const click = vi.fn(() => { score.textContent = scores.shift() ?? score.textContent; });
    doc.querySelector('.button-record')!.addEventListener('click', click);
    const answer = 'I go out with friends on weekends.';
    const ask = vi.fn(async (_prompt: string) => answer);
    const fetchAudio = vi.fn(async () => new Uint8Array([1]).buffer);
    const synthesize = vi.fn(async () => new Uint8Array([2]).buffer);
    const log = vi.fn();
    const deps = { win, ...fakeClock(), aiClient: { ask }, synthesizer: { synthesize }, fetchAudio, log, recordFinishTimeoutMs: 500 };
    return { question, deps, ask, fetchAudio, synthesize, load, score, scores, click, answer, log };
  }

  it('answers a timed prompt with audio even when skipping follow-aloud', async () => {
    const t = oralTask("Now it's your turn to talk about your social life.", 'oral-study-sentence');
    expect(await solveRecordQuestion(t.question, {
      ...t.deps, config: { skip_record_mode: 'follow_aloud' }, officialScripts: ['Read me.'],
    })).toBe('done');
    expect(t.fetchAudio).not.toHaveBeenCalled();
    expect(t.ask.mock.calls[0][0]).toContain('长度约 25-31 词');
    expect(t.synthesize).toHaveBeenCalledWith(t.answer);
    expect(t.load).toHaveBeenCalledWith(new Uint8Array([2]).buffer, 0.8, 13.2);
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('音频 3.2 秒，录音上限 15 秒'));
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('课程评分：92 分'));
  });

  it('resolves an unfamiliar task and generates the answer in one request', async () => {
    const t = oralTask('Your turn.');
    t.ask.mockResolvedValue(JSON.stringify({ mode: 'answer', script: t.answer }));
    expect(await solveRecordQuestion(t.question, t.deps)).toBe('done');
    expect(t.ask).toHaveBeenCalledOnce();
    expect(t.ask.mock.calls[0][0]).toContain('【题目音频】有');
    expect(t.fetchAudio).not.toHaveBeenCalled();
    expect(t.synthesize).toHaveBeenCalledWith(t.answer);
  });

  it.each(['invalid JSON', '{"mode":"unknown"}', '{"mode":"answer","script":"Do you go out a lot? Why or why not?"}'])(
    'leaves an ambiguous task untouched for %s', async (reply) => {
      const t = oralTask('Your turn.');
      t.ask.mockResolvedValue(reply);
      expect(await solveRecordQuestion(t.question, t.deps)).toBe('failed');
      expect(t.click).not.toHaveBeenCalled();
      expect(t.fetchAudio).not.toHaveBeenCalled();
      expect(t.synthesize).not.toHaveBeenCalled();
    },
  );

  it('checks skip mode after AI resolves an ambiguous follow-aloud', async () => {
    const t = oralTask('Your turn.');
    t.ask.mockResolvedValue('{"mode":"read"}');
    expect(await solveRecordQuestion(t.question, { ...t.deps, config: { skip_record_mode: 'follow_aloud' } })).toBe('skipped_record');
    expect(t.click).not.toHaveBeenCalled();
  });

  it('does not record an unclassified prompt without AI or when all recording is skipped', async () => {
    const t = oralTask('Your turn.', 'oral-study-sentence');
    expect(await solveRecordQuestion(t.question, { ...t.deps, aiClient: null })).toBe('skipped_no_ai');
    expect(await solveRecordQuestion(t.question, { ...t.deps, config: { skip_record_mode: 'all' } })).toBe('skipped_record');
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.click).not.toHaveBeenCalled();
  });

  it('waits for a delayed low score and stops if review is uncertain', async () => {
    const t = oralTask('Your turn.');
    t.ask.mockResolvedValueOnce('{"mode":"read"}').mockResolvedValueOnce('{"mode":"unknown"}');
    t.click.mockImplementation(() => {
      t.score.insertAdjacentHTML('afterend', '<audio src="https://cdn/recording.mp3"></audio>');
    });
    expect(await solveRecordQuestion(t.question, {
      ...t.deps,
      sleepFn: async (ms) => {
        await t.deps.sleepFn(ms);
        if (ms === 500) t.score.textContent = '13';
      },
    })).toBe('failed');
    expect(t.click).toHaveBeenCalledOnce();
    expect(t.ask).toHaveBeenCalledTimes(2);
    expect(t.synthesize).not.toHaveBeenCalled();
  });

  it('revises an answer once and respects the configured recording threshold', async () => {
    const t = oralTask('Answer the following questions.');
    t.scores.splice(0, 1, '65', '66');
    t.ask.mockResolvedValueOnce(t.answer).mockResolvedValueOnce('I enjoy going out to meet my friends.');
    expect(await solveRecordQuestion(t.question, { ...t.deps, config: { record_score_threshold: 70 } })).toBe('failed');
    expect(t.ask).toHaveBeenCalledTimes(2);
    expect(t.click).toHaveBeenCalledTimes(2);
    expect(t.fetchAudio).not.toHaveBeenCalled();
    expect(t.synthesize).toHaveBeenLastCalledWith('I enjoy going out to meet my friends.');
  });

  it('switches from sample to answer only after a fresh low score and AI review', async () => {
    const t = oralTask('Your turn.');
    t.scores.unshift('13');
    t.ask.mockResolvedValueOnce('{"mode":"read"}').mockResolvedValueOnce(JSON.stringify({ mode: 'answer', script: t.answer }));
    expect(await solveRecordQuestion(t.question, t.deps)).toBe('done');
    expect(t.ask).toHaveBeenCalledTimes(2);
    expect(t.ask.mock.calls[1][0]).toContain('13 分');
    expect(t.fetchAudio).toHaveBeenCalledOnce();
    expect(t.synthesize).toHaveBeenCalledWith(t.answer);
    expect(t.load).toHaveBeenLastCalledWith(new Uint8Array([2]).buffer, 1.3, 12.7);
    expect(t.click).toHaveBeenCalledTimes(2);
  });

  it('keeps the original audio for explicit follow-aloud even on a low score', async () => {
    const t = oralTask('Listen and repeat.');
    t.scores.unshift('13');
    expect(await solveRecordQuestion(t.question, t.deps)).toBe('done');
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.synthesize).not.toHaveBeenCalled();
    expect(t.click).toHaveBeenCalledTimes(2);
  });

  it('keeps timing retries separate from a stale score', async () => {
    const t = oralTask('Your turn.');
    t.score.textContent = '13';
    t.scores.length = 0;
    t.ask.mockResolvedValue('{"mode":"read"}');
    expect(await solveRecordQuestion(t.question, t.deps)).toBe('failed');
    expect(t.ask).toHaveBeenCalledOnce();
    expect(t.click).toHaveBeenCalledTimes(4);
    expect(t.log).not.toHaveBeenCalledWith(expect.stringContaining('课程评分：13'));
  });

  it('skips free speaking without AI', async () => {
    // B-3/B-4 契约变更：有台词的跟读/配音题不能再当作「需要 AI 写稿」，只有
    // 既无原声又无台词的开放式口语题才需要 AI。这里用真正的空稿题验证 skipped_no_ai。
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.needs_speech_script).toBe(true);
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      aiClient: null,
      sleepFn: async () => undefined,
    });
    expect(outcome).toBe('skipped_no_ai');
  });

  it.each([true, false])('handles a timed personal speaking task (auto recording: %s)', async (startsRecording) => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">
        You will have 45 seconds to prepare and one minute to talk about it.
      </div>
      <div class="layoutBody-container has-reply"><div class="question-common-abs-reply">
        <div class="p-oral-personal-state">
          <div class="oral-personal-state-sentence-container">
            <div class="component-htmlview">Talk about why you chose your major.</div>
          </div>
          <div class="p-oral-personal-state-flow-wrapper"><div class="button-start">start</div></div>
        </div>
      </div></div>
    `);
    const parser = new V2QuestionParser({ win });
    const [question] = parser.parseAll(doc);
    expect(parser.incomplete).toBe(false);
    expect(question).toMatchObject({
      q_type: QuestionType.RECORD,
      speaking_intent: 'answer',
      record_items: [{ prompt: 'Talk about why you chose your major.' }],
    });
    const root = question.element!;
    const mic = fakeVirtualMic();
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const start = vi.fn(() => {
      expect(mic.armed).toBe(true);
      root.innerHTML = '<div class="count-down-time">00:45</div>';
    });
    root.querySelector('.button-start')!.addEventListener('click', start);
    const stop = vi.fn(() => {
      root.innerHTML = '<span class="score_layout">90</span>';
    });
    const clock = fakeClock();
    const loadAudioBytes = vi.fn(async (_bytes: unknown, _pad: number, _maxSeconds: number) =>
      ({ ok: true, dur: 1.8, srcDur: 1.8 }));
    mic.loadAudioBytes = loadAudioBytes;
    expect(await solveRecordQuestion(question, {
      win, now: clock.now, oralTimeoutMs: 50000,
      aiClient: { ask: async () => 'I chose engineering because I enjoy solving problems.' },
      synthesizer: { synthesize: async () => new Uint8Array([1]).buffer },
      sleepFn: (ms) => clock.sleepFn(ms, () => {
        if (startsRecording && clock.now() === 48000) {
          root.innerHTML = '<button class="button-record"><svg><rect fill="currentColor"/></svg></button>';
          root.querySelector('button')!.addEventListener('click', stop);
        }
      }),
    })).toBe(startsRecording ? 'done' : 'failed');
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(startsRecording ? 1 : 0);
    expect(loadAudioBytes).toHaveBeenCalledTimes(1);
    expect(loadAudioBytes.mock.calls[0][2]).toBeGreaterThan(45);
    expect(loadAudioBytes.mock.calls[0][2]).toBeLessThan(60);
    expect(mic.armed).toBe(false);
  });

  it('uses the personal speaking prompt for script generation instead of reading the recorder text', async () => {
    const { win, doc } = createWindow(`
      <div class="p-oral-personal-state"><div class="oral-personal-state-wrapper">
        <div class="oral-personal-state-sentence-container">
          <div class="component-htmlview">What would you change about university education?</div>
        </div>
        <div class="oral-personal-state__reply"><div class="record-button-group">
          <div class="question-audio"><audio src="https://cdn/question.mp3"></audio></div>
          <div class="count-down-time">02:00</div><button class="button-record">结束录音</button>
        </div></div>
      </div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.element?.className).toBe('p-oral-personal-state');
    expect(question.record_items?.[0]).toMatchObject({
      text: '', url: '', prompt: 'What would you change about university education?',
    });
    expect(question.needs_speech_script).toBe(true);
    const ask = vi.fn(async () => 'I would introduce more project-based learning.');
    const synthesize = vi.fn(async () => new Uint8Array([1]).buffer);
    const fetchAudio = vi.fn(async () => new Uint8Array([1]).buffer);
    (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic();
    const button = doc.querySelector('.button-record')!;
    let clicks = 0;
    button.addEventListener('click', () => {
      clicks += 1;
      if (clicks === 1) {
        button.innerHTML = '<svg><circle stroke-dasharray="100" /></svg>';
      } else {
        button.innerHTML = '';
        doc.querySelector('.p-oral-personal-state')!.insertAdjacentHTML(
          'beforeend', '<span class="score_layout">90</span>',
        );
      }
    });
    const clock = fakeClock();
    expect(await solveRecordQuestion(question, {
      win, aiClient: { ask }, synthesizer: { synthesize },
      officialScripts: ['What would you change about university education?'],
      now: clock.now, sleepFn: (ms) => clock.sleepFn(ms),
      fetchAudio,
    })).toBe('done');
    expect(ask).toHaveBeenCalledWith(
      expect.stringContaining('What would you change about university education?'),
      expect.any(Object),
    );
    expect(synthesize).toHaveBeenCalledWith('I would introduce more project-based learning.');
    expect(fetchAudio).not.toHaveBeenCalled();
    expect(clicks).toBe(2);
  });
});

// --------------------------------------------------------------------------- //
// 安全阻断
// --------------------------------------------------------------------------- //

describe('self-check / flashcard completion', () => {
  it('finishes self-check and flashcard pages without a submit button', async () => {
    const selfCheck = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Check in the box for what you have learned. Got it!</div></div>
      <div class="layoutBody-container"><div class="ticket-view"><table>
        <tbody class="ant-table-tbody"><tr class="ant-table-row"><td>word</td><td><span class="anticon anticon-border"></span></td></tr></tbody>
      </table></div></div>
    `);
    for (const icon of selfCheck.doc.querySelectorAll('.anticon-border')) {
      icon.addEventListener('click', () => {
        icon.className = 'anticon anticon-check';
      });
    }
    const selfOrchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: '', base_url: '', model: '' }),
      win: selfCheck.win,
      aiClient: null,
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const selfResult = await selfOrchestrator.solveV2Task({ doc: selfCheck.doc, win: selfCheck.win });
    expect(selfResult.outcome).toBe('done');

    const flashcard = createWindow(`
      <div class="layoutBody-container"><div class="vocContainer"><div class="vocActions">
        <button class="action next">Next</button>
      </div></div></div>
    `);
    let clicks = 0;
    flashcard.doc.querySelector('button')!.addEventListener('click', () => {
      clicks += 1;
      if (clicks >= 2) {
        flashcard.doc.querySelector('button')!.className = 'action next disabled';
      }
    });
    const flashcardOrchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: '', base_url: '', model: '' }),
      win: flashcard.win,
      aiClient: null,
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const flashResult = await flashcardOrchestrator.solveV2Task({
      doc: flashcard.doc,
      win: flashcard.win,
    });
    expect(flashResult.outcome).toBe('done');
    expect(clicks).toBe(2);
  });
});

describe('v2 orchestration regressions', () => {
  function orchestrator(
    win: Window & typeof globalThis,
    extra: Record<string, unknown> = {},
  ): TaskOrchestrator {
    return new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      answerProvider: null,
      sleepFn: async () => undefined,
      ...extra,
    });
  }

  it('returns error (not skipped_no_answer) when the first screen has no containers', async () => {
    const { win, doc } = createWindow('<div>Loading…</div>');
    const result = await orchestrator(win).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('未确认有可处理内容');
  });

  it('skips a pure display page only when non-answer containers exist', async () => {
    const { win, doc } = createWindow(
      '<div class="layoutBody-container"><p>Read the passage.</p></div>',
    );
    const result = await orchestrator(win).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('skipped_no_answer');
  });

  it('skips a quotation page that only shows an image', async () => {
    // 现场：Quotation 只有一张名言图片，无 `.layoutBody-container`、无任何作答控件
    const { win, doc } = createWindow(
      '<div class="layout-container"><div class="component-htmlview">' +
        '<img src="https://cdn.unipus.cn/quote.jpg" alt="quote">' +
        '</div></div>',
    );
    const probe = new V2QuestionParser({ win }).pageNeedsAnswer(doc);
    expect(probe.needsAnswer).toBe(false);
    expect(probe.nonAnswerContainers).toBeGreaterThan(0);

    const result = await orchestrator(win).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('skipped_no_answer');
  });

  it('still reports error for a page that only shows a loading spinner', async () => {
    const { win, doc } = createWindow(
      '<div id="root-loading"><div class="ant-spin-spinning">Loading…</div></div>',
    );
    const probe = new V2QuestionParser({ win }).pageNeedsAnswer(doc);
    expect(probe.nonAnswerContainers).toBe(0);

    const result = await orchestrator(win).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('未确认有可处理内容');
  });

  it('keeps the official listening answer untrimmed in exactOfficialMode', async () => {
    const { win, doc } = createWindow('');
    const input = doc.createElement('input');
    input.type = 'text';
    doc.body.appendChild(input);
    const question = {
      number: 1,
      text: 'Listening',
      q_type: 'LISTENING_FILL_IN',
      element: doc.body,
      inputs: [input],
      blank_count: 1,
      banked_blanks: [{ left_context: 'She arrived at ', right_context: '' }],
    } as unknown as Question;
    const executor = new V2AnswerExecutor({ win, sleepFn: async () => undefined });
    expect(executor._fillListeningFillIn(question, 'at the station', undefined, false)).toBe(true);
    expect(input.value).toBe('the station');
    input.value = '';
    expect(executor._fillListeningFillIn(question, 'at the station', undefined, true)).toBe(true);
    expect(input.value).toBe('at the station');
  });

  it('falls back to AI when official answers only partially fill the page', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. Pick one</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">Alpha</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">Beta</div></div>
          </div>
        </div>
      </div></div>
      <button class="submit-btn">提交</button>
    `);
    const button = doc.querySelector('button.submit-btn')!;
    button.addEventListener('click', () => button.remove());
    const attempts: Array<{ answer: string; exact: unknown }> = [];
    const execute = vi.fn(async (_question: Question, answer: string, options: unknown) => {
      attempts.push({
        answer,
        exact: (options as { exactOfficialMode?: boolean } | null)?.exactOfficialMode,
      });
      return attempts.length > 1;
    });
    const ask = vi.fn(async () => 'A');
    const logs: string[] = [];
    const runner = orchestrator(win, {
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      aiClient: { enabled: true, ask },
      answerProvider: {
        active: true,
        enabled: true,
        prepare: vi.fn(async () => true),
        answersFor: () => [0, [['B']]],
        peekAligned: () => [0, [['B']]],
        consume: vi.fn(),
        markFallback: vi.fn(),
      },
      v2Executor: { execute } as unknown as V2AnswerExecutor,
      log: (message: string) => logs.push(message),
    });
    const result = await runner.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('done');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual({ answer: 'B', exact: true });
    expect(attempts[1].exact).toBe(false);
    expect(ask).toHaveBeenCalled();
    expect(logs.join('\n')).toContain('官方答案写入未完全成功');
    expect(logs.join('\n')).toContain('回落 AI 流程');
  });

  it('fails the page when a record question does not finish', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Repeat after me.</div></div>
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Say this sentence.</div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const runner = orchestrator(win, {
      config: baseConfig({ skip_record_mode: 'off' }),
      media: { solveRecordQuestion: async () => 'failed' },
    });
    const result = await runner.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('error');
    expect(result.reason).toBe('录音题未完成');
  });

  it.each([
    { mode: 'normal', autoSubmit: true, clicks: 1 },
    { mode: 'normal', autoSubmit: false, clicks: 0 },
    { mode: 'skip', autoSubmit: true, clicks: 0 },
    { mode: 'vocabulary', autoSubmit: true, clicks: 0 },
    { mode: 'role-play', autoSubmit: true, clicks: 1 },
    { mode: 'role-play', autoSubmit: false, clicks: 0 },
    { mode: 'role-play without footer', autoSubmit: true, clicks: 0 },
    { mode: 'role-play disabled footer', autoSubmit: true, clicks: 0 },
  ])('submits completed recording pages according to $mode / autoSubmit=$autoSubmit', async ({ mode, autoSubmit, clicks }) => {
    const rolePlay = mode.startsWith('role-play');
    const { win, doc } = createWindow(`
      ${rolePlay ? '<div class="layoutBody-container"><div class="role-play-wrapper"></div></div>' :
        mode === 'vocabulary' ? vocabularyCardsHtml(['word']) : `
        <div class="layoutBody-container"><div class="oral-study-sentence">
          <div class="component-htmlview">Confucian classics</div>
          <div class="record-button-group"><button class="record-icon button-record"></button></div>
        </div></div>`}
      ${mode === 'role-play without footer' ? '' : rolePlay ? `
        <footer class="ant-layout-footer"><div class="question-common-course-page">
          <a class="btn" id="submit" ${mode === 'role-play disabled footer' ? 'aria-disabled="true"' : ''}>提 交</a>
        </div></footer>` : '<button class="submit-btn" id="submit">提交</button>'}
    `);
    const button = doc.querySelector('#submit');
    const submit = vi.fn(() => {
      button?.remove();
      doc.body.insertAdjacentHTML('beforeend', '<p>答题小结 共1道题，已作答1道</p><footer>提交平均分：95</footer>');
    });
    button?.addEventListener('click', submit);
    const runner = orchestrator(win, {
      config: baseConfig({ auto_submit: autoSubmit, skip_record_mode: mode === 'skip' ? 'all' : 'off' }),
      media: { solveRecordQuestion: async () => 'done' },
    });
    const result = await runner.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe(mode === 'skip' ? 'skipped_record' : 'done');
    expect(submit).toHaveBeenCalledTimes(clicks);
    if (clicks) expect(result.score).toBe(95);
  });

  it('never caches a failed layout probe when innerWidth is zero', () => {
    const { win } = createWindow('');
    const original = win.HTMLElement.prototype.getBoundingClientRect;
    expect(typeof original).toBe('function');
    win.HTMLElement.prototype.getBoundingClientRect = function measure(): DOMRect {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 10,
        bottom: 10,
        width: 10,
        height: 10,
        toJSON: () => ({}),
      } as DOMRect;
    };
    Object.defineProperty(win, 'innerWidth', { configurable: true, value: 0 });
    try {
      expect(isLayoutAvailable(win)).toBe(false);
      Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1024 });
      expect(isLayoutAvailable(win)).toBe(true);
    } finally {
      win.HTMLElement.prototype.getBoundingClientRect = original;
    }
  });
});

describe('v2 safety invariants', () => {
  it('parser.incomplete blocks answering and submitting', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div contenteditable="true">mystery</div></div>
      <button class="submit-btn">提交</button>
    `);
    const execute = vi.fn(async () => true);
    const ask = vi.fn(async () => 'A');
    const prepare = vi.fn(async () => true);
    const submitClicks = vi.fn();
    doc.querySelector('button')!.addEventListener('click', submitClicks);
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: {
        active: true,
        prepare,
        answersFor: () => null,
        peekAligned: () => null,
      },
      v2Executor: { execute } as unknown as V2AnswerExecutor,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('error');
    expect(execute).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(submitClicks).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------- //
// 第二轮回归：翻页顺序 / 延迟内容变化 / 混合页视频 / 分批填空 / 闪卡节奏
// --------------------------------------------------------------------------- //

describe('v2 round-2 regressions', () => {
  function pageHtml(page: number): string {
    return `
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">${page}. Question ${page}</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">Alpha ${page}</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">Beta ${page}</div></div>
          </div>
        </div>
      </div></div>
      ${page === 1 ? '<button id="next-page">下一题</button>' : ''}
      <button class="submit-btn">提交</button>
    `;
  }

  function multiPageHarness(): {
    win: Window & typeof globalThis;
    doc: Document;
    submitPages: number[];
    nextClicks: () => number;
    pageNow: () => number;
    sleepFn: (ms: number) => Promise<void>;
    now: () => number;
  } {
    const { win, doc } = createWindow('');
    let page = 1;
    let time = 0;
    let polls = 0;
    let nextClicked = false;
    let nextCount = 0;
    const submitPages: number[] = [];
    const bind = (): void => {
      doc.querySelector('.submit-btn')?.addEventListener('click', (event) => {
        submitPages.push(page);
        (event.currentTarget as Element).remove();
      });
      doc.querySelector('#next-page')?.addEventListener('click', () => {
        nextCount += 1;
        nextClicked = true;
      });
    };
    const render = (): void => {
      doc.body.innerHTML = pageHtml(page);
      bind();
    };
    render();
    const sleepFn = async (ms: number): Promise<void> => {
      time += ms;
      if (nextClicked && page === 1) {
        polls += 1;
        if (polls >= 2) {
          page = 2;
          render();
        }
      }
      await Promise.resolve();
    };
    return {
      win,
      doc,
      submitPages,
      nextClicks: () => nextCount,
      pageNow: () => page,
      sleepFn,
      now: () => time,
    };
  }

  it('does not submit page 1 when a next-page button exists and submits only on the last page', async () => {
    const harness = multiPageHarness();
    const ask = vi.fn(async () => 'A');
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win: harness.win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      sleepFn: harness.sleepFn,
      now: harness.now,
    });
    const result = await orchestrator.solveV2Task({
      doc: harness.doc,
      win: harness.win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 1000,
      pageChangePollMs: 100,
    });
    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(2);
    expect(harness.nextClicks()).toBe(1);
    expect(harness.submitPages).toEqual([2]);
  });

  it('keeps polling for a delayed page change instead of reporting 翻页未生效', async () => {
    const harness = multiPageHarness();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win: harness.win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      sleepFn: harness.sleepFn,
      now: harness.now,
    });
    const result = await orchestrator.solveV2Task({
      doc: harness.doc,
      win: harness.win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 1000,
      pageChangePollMs: 100,
    });
    expect(result.outcome).toBe('done');
    expect(harness.pageNow()).toBe(2);
    expect(harness.submitPages).toEqual([2]);
  });

  it('consumes each official banked group once while filled placeholders change before async navigation', async () => {
    const answers = [
      ['alpha', 'beta', 'gamma'], ['delta', 'epsilon', 'zeta'],
      ['eta', 'theta', 'iota'], ['kappa', 'lambda', 'mu'],
    ];
    const { win, doc } = createWindow('');
    const saved: string[][] = [];
    let page = 0;
    let cursor = 0;
    let pendingPolls = 0;
    const values = (): string[] => [...doc.querySelectorAll('input')].map(textInputValue);
    const render = (): void => {
      doc.body.innerHTML = `
        <div class="layoutBody-container">
          <div class="option-wrapper">${answers[page].map((word) => `<div class="option-placeholder">${word}</div>`).join('')}</div>
          ${answers[page].map((_, i) => `<p>Group ${page + 1}, blank ${i + 1}
            <span class="fe-scoop"><span class="placeholder"></span><input></span>.</p>`).join('')}
        </div>
        ${page < 3 ? '<button id="next-page">下一题</button>' : ''}
        <button class="submit-btn">提交</button>
      `;
      for (const input of doc.querySelectorAll('input')) {
        input.addEventListener('input', () => {
          input.previousElementSibling!.textContent = input.value;
        });
      }
      doc.getElementById('next-page')?.addEventListener('click', () => {
        saved.push(values());
        pendingPolls = 2;
      });
      doc.querySelector('.submit-btn')!.addEventListener('click', (event) => {
        saved.push(values());
        (event.currentTarget as Element).remove();
      });
    };
    render();
    const clock = fakeClock();
    const consume = vi.fn((index: number) => { cursor = index + 1; });
    const ask = vi.fn(async () => '');
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(), win,
      aiClient: { enabled: true, ask },
      answerProvider: {
        active: true, enabled: true, prepare: async () => true,
        answersFor: () => null,
        peekAligned: () => cursor < answers.length
          ? [cursor, answers[cursor].map((word) => [word])] : null,
        consume,
      },
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (pendingPolls && --pendingPolls === 0) { page += 1; render(); }
      },
      now: clock.now,
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0, pageChangePollMs: 100 });
    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(4);
    expect(saved).toEqual(answers);
    expect(consume.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 3]);
    expect(ask).not.toHaveBeenCalled();
  });

  it('reports the submitted average for a completed popup video', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-video-player"><video></video></div></div>
      <button class="submit-btn">提交</button>
    `);
    doc.querySelector('button')!.addEventListener('click', () => {
      doc.body.innerHTML = '<div>0分</div><div>提交平均分：100</div><div>客观题正确 (1/1)</div>';
    });
    const logs: string[] = [];
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(), win, answerProvider: null,
      media: { solveVideoQuestion: async () => true },
      sleepFn: (ms) => clock.sleepFn(ms), now: clock.now,
      log: (message) => logs.push(message),
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('done');
    expect(result.score).toBe(100);
    expect(logs.at(-1)).toContain('媒体');
    expect(logs.at(-1)).toContain('得分 100');
  });

  it('reads the new media score after the submit response arrives before the summary', async () => {
    const { win, doc } = createWindow(`
      <div>提交平均分：100</div>
      <div class="layoutBody-container"><div class="question-video-player"><video></video></div></div>
      <button class="submit-btn">提交</button>
    `);
    win.fetch = (async () => ({ status: 200, clone: () => ({ text: async () => '{"code":0}' }) })) as unknown as typeof fetch;
    installSubmitNetworkHook(win);
    let submitted = false;
    doc.querySelector('button')!.addEventListener('click', () => {
      submitted = true;
      void win.fetch('/api/newExploration/submit');
    });
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(), win, answerProvider: null,
      media: { solveVideoQuestion: async () => true },
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (submitted && clock.now() >= 1700) doc.body.innerHTML = '<div>答题小结</div><div>提交平均分：50</div>';
      },
      now: clock.now,
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('done');
    expect(result.score).toBe(50);
  });

  it('rejects a failed media submit and starts the next task with a fresh monitor', async () => {
    const { win, doc } = createWindow('');
    let code = 600002;
    win.fetch = (async () => ({ status: 200, clone: () => ({
      text: async () => JSON.stringify({ code, msg: '操作过于频繁' }),
    }) })) as unknown as typeof fetch;
    const monitor = installSubmitNetworkHook(win)!;
    const render = (): void => {
      doc.body.innerHTML = '<div class="layoutBody-container"><div class="question-video-player"><video></video></div></div><button class="submit-btn">提交</button>';
      doc.querySelector('button')!.addEventListener('click', () => {
        void win.fetch('/api/newExploration/submit');
        doc.body.innerHTML = code === 0 ? '<div>提交平均分：100</div>' : '<div>共0道题</div>';
      });
    };
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(), win, answerProvider: null,
      media: { solveVideoQuestion: async () => true },
      sleepFn: (ms) => clock.sleepFn(ms), now: clock.now,
    });
    render();
    expect(await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 })).toMatchObject({
      outcome: 'rate_limited', reason: expect.stringContaining('600002'),
    });
    expect(monitor.lastError).toContain('600002');
    code = 0;
    render();
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('done');
    expect(result.score).toBe(100);
    expect(monitor.reqCount).toBe(1);
    expect(monitor.lastError).toBe('');
  });
});

describe('v2 round-2 media and prompt regressions', () => {
  it('plays a hybrid-page video before answering text questions', async () => {
    const { win, doc } = createWindow(`
      <video id="hybrid-video"></video>
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. Pick one</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">Alpha</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">Beta</div></div>
          </div>
        </div>
      </div></div>
    `);
    const order: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      media: {
        solveVideoQuestion: async () => {
          order.push('video');
          return true;
        },
      },
      v2Executor: {
        execute: async () => {
          order.push('answer');
          return true;
        },
      } as unknown as V2AnswerExecutor,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(order).toEqual(['video', 'answer']);
  });

  it('appends the platform analysis hint to the v2 prompt and disables prefetch', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. Pick one</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">Alpha</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">Beta</div></div>
          </div>
        </div>
      </div></div>
    `);
    const prompts: string[] = [];
    const onTranscript = vi.fn();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask: async (prompt: string) => { prompts.push(prompt); return 'A'; } },
      answerProvider: null,
      retryHint: '【平台】正确答案 A，注意题干时态',
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      autoSubmit: false,
      onTranscript,
    });
    expect(result.outcome).toBe('done');
    expect(prompts[0]).toContain('【平台答案解析】');
    expect(prompts[0]).toContain('正确答案 A');
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it('chunks a 10-blank fill with only-once answers, splits failed ranges and applies accuracy control', async () => {
    const { win, doc } = createWindow(
      '<div class="layout-direction-container"><div class="component-htmlview">Use each word only once.</div></div>',
    );
    const blanks = Array.from({ length: 10 }, (_, index) => ({
      index,
      hint: `hint${index + 1}`,
      left_context: '',
      right_context: '',
    }));
    const question: Question = {
      number: 1,
      text: 'Complete the passage.',
      q_type: QuestionType.FILL_IN,
      element: doc.body,
      blank_count: 10,
      banked_blanks: blanks,
      banked_options: Array.from({ length: 10 }, (_, index) => `word${index + 1}`),
    };
    const range = (start: number, end: number): string =>
      Array.from({ length: end - start + 1 }, (_, index) => `${start + index}.word${start + index}`).join(' ');
    const prompts: string[] = [];
    const ask = vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      const match = /【本批要求】本批只包含第 (\d+)-(\d+) 空/.exec(prompt);
      if (!match) return '';
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start === 1 && end === 8) return range(1, 6);
      return range(start, end);
    });
    const applyToBlankList = vi.fn(
      (values: readonly string[], _options?: Record<string, unknown>) =>
        [[...values], 0] as [string[], number],
    );
    const parser = {
      parseAll: () => [question],
      incomplete: false,
      pageNeedsAnswer: () => ({ needsAnswer: true, nonAnswerContainers: 0 }),
      isAudioOnlyPage: () => false,
    };
    const execute = vi.fn(async (_question: unknown, _answer: string) => true);
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      accuracy: { enabled: false, applyToBlankList, applyToItems: () => [[], 0] } as never,
      v2Parser: parser as unknown as V2QuestionParser,
      v2Executor: { execute } as unknown as V2AnswerExecutor,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(prompts).toHaveLength(4);
    expect(prompts.some((prompt) => prompt.includes('【已使用答案】'))).toBe(true);
    const applied = applyToBlankList.mock.calls.map(
      (call) => (call[0] as readonly string[]).length,
    );
    expect(applied).toEqual([8, 2]);
    expect(applyToBlankList).toHaveBeenCalledTimes(2);
    expect(applied.reduce((sum, count) => sum + count, 0)).toBe(10);
    for (const call of applyToBlankList.mock.calls) {
      expect(call[1]).toMatchObject({ enforceSubmitFloor: false });
    }
    expect(execute).toHaveBeenCalledTimes(1);
    const answer = execute.mock.calls[0]?.[1] as unknown as string;
    expect(answer).toContain('10.word10');
  });

  it('fills all 10 chunked numeric blanks using real v2 parser and executor', async () => {
    const { win, doc } = createWindow(
      '<div class="layout-direction-container"><div class="component-htmlview">Fill in the blanks.</div></div>' +
        '<div class="layoutBody-container"><div class="question-common-abs-reply">' +
        '<p>The value is <span class="fe-scoop"><input type="text"></span> in the survey.</p>'.repeat(10) +
        '</div></div>',
    );
    const expected = Array.from({ length: 10 }, (_, index) => `${20 + index}%`);
    const formatRange = (start: number, end: number) =>
      expected
        .slice(start - 1, end)
        .map((value, offset) => `${start + offset}. ${value}`)
        .join('\n');
    const ask = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(formatRange(1, 8))
      .mockResolvedValueOnce(formatRange(9, 10));
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('done');
    expect(ask).toHaveBeenCalledTimes(2);
    expect([...doc.querySelectorAll('input')].map((input) => input.value)).toEqual(expected);
  });
});

describe('v2 round-2 flashcard rhythm', () => {
  it('waits 1500ms before the first card and 450ms between cards, logging text changes', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="vocContainer">
        <div class="vocActions"><button class="action next">Next</button></div>
        <div id="question-vocabulary-base-id">card one</div>
      </div></div>
    `);
    const button = doc.querySelector('button')!;
    let clicks = 0;
    const logs: string[] = [];
    button.addEventListener('click', () => {
      clicks += 1;
      const card = doc.querySelector('#question-vocabulary-base-id')!;
      card.textContent = clicks === 1 ? 'card two' : 'card three';
      if (clicks >= 2) button.className = 'action next disabled';
    });
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      flashcardStartDelayMs: 1500,
      flashcardStepDelayMs: 450,
      flashcardMaxClicks: 5,
      log: (message) => logs.push(message),
    });
    const ok = await exec.execute(
      {
        number: 1,
        text: '',
        q_type: QuestionType.VOCABULARY_FLASHCARD,
        element: doc.querySelector('.layoutBody-container'),
      },
      '',
    );
    expect(ok).toBe(true);
    expect(clicks).toBe(2);
    expect(clock.now()).toBeGreaterThanOrEqual(1500 + 450 * 2);
    expect(logs.join('\n')).toContain('单词闪卡第 1 张：card two');
    expect(logs.join('\n')).toContain('单词闪卡第 2 张：card three');
  });
});

// --------------------------------------------------------------------------- //
// v2 round-4 regressions
// --------------------------------------------------------------------------- //

describe('v2 round-4 regressions', () => {
  it('prefers an exact dropdown option text over letter-to-index conversion (P2)', async () => {
    const host = `
      <div class="layoutBody-container"><div class="ant-select" id="trigger">
        <div class="user-answer-text">点击选择</div>
      </div></div>
    `;
    const makeDropdown = (
      options: string[],
    ): { win: Window & typeof globalThis; doc: Document; question: Question } => {
      const { win, doc } = createWindow(host);
      const trigger = doc.querySelector('#trigger')!;
      const textNode = doc.querySelector('.user-answer-text')!;
      (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] = {
        memoizedProps: {
          onChange: (event: { target: { value: string } }) => {
            textNode.textContent = event.target.value;
          },
        },
      };
      return {
        win,
        doc,
        question: {
          number: 1,
          text: '',
          q_type: QuestionType.DROPDOWN_SELECT,
          element: doc.querySelector('.layoutBody-container'),
          inputs: [trigger],
          banked_blanks: [{ options: [...options] }],
          blank_count: 1,
        },
      };
    };
    const run = async (options: string[], answer: string): Promise<string | null> => {
      const { win, doc, question } = makeDropdown(options);
      const clock = fakeClock();
      const exec = new V2AnswerExecutor({
        win,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
        dropdownTimeoutMs: 200,
      });
      await exec.execute(question, answer);
      return doc.querySelector('.user-answer-text')?.textContent ?? null;
    };

    // 选项文本本身就是字母：必须精确匹配 'B'，而不是把 'B' 当序号取第 2 项 'A'
    expect(await run(['B', 'A'], 'B')).toBe('B');
    // 「字母 + 正文」：优先按正文 /s/ 文本定位（而不是按下标取第 1 项 'beta'）
    expect(await run(['beta', 'alpha'], 'A. alpha')).toBe('alpha');
    // 常规列表仍然支持字母换算
    expect(await run(['alpha', 'beta'], 'B')).toBe('beta');
  });
});

// --------------------------------------------------------------------------- //
// 音视频 / My Voice · round-5 regressions
// --------------------------------------------------------------------------- //

describe('mediaSolvers · round-5 regressions', () => {
  function makeVideo(
    html: string,
  ): { win: Window & typeof globalThis; doc: Document; video: HTMLVideoElement; state: { current: number; ended: boolean } } {
    const { win, doc } = createWindow(html);
    const video = doc.querySelector('video') as HTMLVideoElement;
    const state = { current: 0, ended: false };
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => state.current,
      set: (value: number) => {
        state.current = value;
      },
    });
    Object.defineProperty(video, 'ended', {
      configurable: true,
      get: () => state.ended,
    });
    Object.defineProperty(video, 'duration', { configurable: true, value: 20 });
    return { win, doc, video, state };
  }

  it('short-circuits a video already marked as completed (P1-3)', async () => {
    const { doc, video } = makeVideo(`
      <div class="layoutBody-container">
        <div class="video-wrapper"><video src="https://cdn/v.mp4"></video></div>
        <div class="video-completed">已完成</div>
      </div>
    `);
    const play = vi.fn(async () => undefined);
    video.play = play;
    const logs: string[] = [];
    const clock = fakeClock();
    expect(
      await solveVideoQuestion(
        {
          number: 1,
          text: '',
          q_type: QuestionType.VIDEO,
          element: doc.querySelector('.layoutBody-container'),
        },
        { now: clock.now, sleepFn: (ms) => clock.sleepFn(ms), log: (m) => logs.push(m) },
      ),
    ).toBe(true);
    expect(play).not.toHaveBeenCalled();
    expect(logs).toContain('   视频已标记为完成，跳过');
  });

  it('short-circuits a video whose ended flag is already true (P1-3)', async () => {
    const { doc, video, state } = makeVideo(`
      <div class="layoutBody-container"><video src="https://cdn/v.mp4"></video></div>
    `);
    state.ended = true;
    const play = vi.fn(async () => undefined);
    video.play = play;
    const clock = fakeClock();
    expect(
      await solveVideoQuestion(
        {
          number: 1,
          text: '',
          q_type: QuestionType.VIDEO,
          element: doc.querySelector('.layoutBody-container'),
        },
        { now: clock.now, sleepFn: (ms) => clock.sleepFn(ms) },
      ),
    ).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  it('treats a completed marker as success even without a <video> (P1-3)', async () => {
    const { doc } = createWindow(`
      <div class="layoutBody-container"><div class="watched">已看完</div></div>
    `);
    const clock = fakeClock();
    expect(
      await solveVideoQuestion(
        {
          number: 1,
          text: '',
          q_type: QuestionType.VIDEO,
          element: doc.querySelector('.layoutBody-container'),
        },
        { now: clock.now, sleepFn: (ms) => clock.sleepFn(ms) },
      ),
    ).toBe(true);
  });

  it('recovers from a rejected first play() via the stall retry loop (P2-4)', async () => {
    const { doc, video, state } = makeVideo(`
      <div class="layoutBody-container"><video src="https://cdn/v.mp4"></video></div>
    `);
    let plays = 0;
    video.play = async () => {
      plays += 1;
      if (plays === 1) throw new Error('NotAllowedError');
      return undefined;
    };
    const clock = fakeClock();
    const logs: string[] = [];
    const result = await solveVideoQuestion(
      {
        number: 1,
        text: '',
        q_type: QuestionType.VIDEO,
        element: doc.querySelector('.layoutBody-container'),
      },
      {
        now: clock.now,
        maxWaitSeconds: 60,
        log: (m) => logs.push(m),
        sleepFn: async (ms: number) => {
          await clock.sleepFn(ms);
          // 第二次 play() 成功后让视频走到 ended
          if (plays >= 2) state.ended = true;
        },
      },
    );
    expect(result).toBe(true);
    expect(plays).toBeGreaterThanOrEqual(2);
    expect(logs).toContain('   视频首次播放被拒绝，进入停滞自愈重试');
    expect(logs).toContain('   视频播放完成');
  });

  it('keeps waiting when duration metadata loads after playback starts (mixed page)', async () => {
    const { doc, video, state } = makeVideo(`
      <div class="layoutBody-container"><video src="https://cdn/v.mp4"></video></div>
    `);
    const meta = { duration: 0 };
    Object.defineProperty(video, 'duration', {
      configurable: true,
      get: () => meta.duration,
    });
    Object.defineProperty(video, 'playbackRate', {
      configurable: true,
      get: () => 2,
      set: () => undefined,
    });
    video.play = async () => undefined;
    const clock = fakeClock();
    let ticks = 0;
    const logs: string[] = [];
    const result = await solveVideoQuestion(
      {
        number: 1,
        text: '',
        q_type: QuestionType.VIDEO,
        element: doc.querySelector('.layoutBody-container'),
      },
      {
        now: clock.now,
        log: (m) => logs.push(m),
        sleepFn: async (ms: number) => {
          await clock.sleepFn(ms);
          ticks += 1;
          // 元数据 2s 后才就绪：旧实现会在 60s 兜底处误判超时。
          if (ticks === 4) meta.duration = 200;
          state.current = Math.min(200, state.current + 1);
          if (state.current >= 200) state.ended = true;
        },
      },
    );
    expect(result).toBe(true);
    expect(logs).toContain('   视频播放完成');
    expect(logs.some((line) => line.includes('视频时长 200s'))).toBe(true);
  });
});

describe('_waitMyVoiceUpload · round-5 regressions', () => {
  it('ignores unrelated .media-list nodes outside the upload container (P2-5)', async () => {
    const { win, doc } = createWindow(`
      <div class="media-list"><div class="unrelated-upload">x</div></div>
      <div class="layoutBody-container">
        <div class="media-list"><div class="unrelated-inner">y</div></div>
        <div class="question-multi-file-upload">
          <textarea class="ant-input"></textarea>
          <input type="file">
          <div class="status"></div>
        </div>
      </div>
    `);
    const input = doc.querySelector('input[type="file"]') as HTMLInputElement;
    const status = doc.querySelector('.status')!;
    const clock = fakeClock();
    let sleeps = 0;
    const exec = new V2AnswerExecutor({
      win,
      now: clock.now,
      uploadTimeoutMs: 2000,
      sleepFn: async (ms: number) => {
        sleeps += 1;
        if (sleeps >= 2) status.className = 'media-status-done';
        await clock.sleepFn(ms);
      },
    });
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.MY_VOICE_TEXT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [doc.querySelector('textarea')],
      blank_count: 1,
      needs_upload: true,
    };
    expect(await exec.execute(question, 'This is my introduction.')).toBe(true);
    // 真的走到了上传分支（而不是被无关 .media-list 短路）
    expect(sleeps).toBeGreaterThanOrEqual(2);
    expect(input.files?.length ?? 0).toBe(1);
  });
});

// --------------------------------------------------------------------------- //
// 第三轮回归：多题选择题容器发现（P0）+ 视频混合容器（P1）
// --------------------------------------------------------------------------- //

describe('v2 container discovery regressions', () => {
  /** 10 道题各占一个独立 `.question-common-abs-reply > .question-common-abs-choice`。 */
  function vocabQuizPage(words: readonly string[]): string {
    const items = words
      .map(
        (word, index) => `
      <div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">${index + 1}. ${word}</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">放弃</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">获得</div></div>
            <div class="option"><span class="caption">C</span><div class="component-htmlview content">推迟</div></div>
          </div>
        </div>
      </div>`,
      )
      .join('');
    return `
      <div class="layout-direction-container"><div class="component-htmlview">Choose the correct meaning for each word.</div></div>
      <div class="layout-container">
        <div class="layoutBody-container">${items}</div>
      </div>
      <button class="submit-btn">提交</button>
    `;
  }

  const WORDS = [
    'abandon',
    'obtain',
    'postpone',
    'revise',
    'crucial',
    'reluctant',
    'sufficient',
    'vivid',
    'tolerate',
    'accumulate',
  ];

  it('parses 10 independent choice replies as 10 questions (P0)', () => {
    const { win, doc } = createWindow(vocabQuizPage(WORDS));
    const parser = new V2QuestionParser({ win });
    const questions = parser.parseAll(doc);
    // 修复前 Step 9 要求单个 reply 内有 ≥ 2 个 choice → 退化成 Step 13 的 1 个外层容器
    expect(questions).toHaveLength(10);
    expect(questions.every((question) => question.q_type === QuestionType.VOCABULARY_TEST)).toBe(
      true,
    );
    expect(questions.map((question) => question.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    // 每道题只绑定自己的选项，不能共享同一个外层容器
    const elements = questions.map((question) => question.element);
    expect(new Set(elements).size).toBe(10);
    expect(questions.every((question) => (question.options ?? []).length === 3)).toBe(true);
    expect(parser.incomplete).toBe(false);
  });

  it('still supports multiple choices inside a single reply', () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layout-container"><div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. Pick one</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview">Alpha</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview">Beta</div></div>
          </div>
        </div>
        <div class="question-common-abs-choice">
          <div class="ques-title">2. Pick another</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview">Gamma</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview">Delta</div></div>
          </div>
        </div>
      </div></div></div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(2);
  });

  it('answers all 10 questions with the 10-item official answer array', async () => {
    const { win, doc } = createWindow(vocabQuizPage(WORDS));
    const letters = ['B', 'A', 'C', 'B', 'A', 'C', 'B', 'A', 'C', 'B'];
    const replies = [...doc.querySelectorAll('.question-common-abs-reply')];
    expect(replies).toHaveLength(10);
    const selected: string[] = [];
    replies.forEach((reply, index) => {
      for (const option of reply.querySelectorAll('.option')) {
        option.addEventListener('click', () => {
          option.classList.add('selected');
          selected[index] = String(option.querySelector('.caption')?.textContent ?? '').trim();
        });
      }
    });
    const submit = doc.querySelector('button.submit-btn')!;
    submit.addEventListener('click', () => submit.remove());

    const ask = vi.fn(async () => 'A');
    const logs: string[] = [];
    const provider = {
      active: true,
      enabled: true,
      prepare: vi.fn(async () => true),
      answersFor: () => [0, letters.map((letter) => [letter])] as [number, string[][]],
      peekAligned: () => [0, letters.map((letter) => [letter])] as [number, string[][]],
      consume: vi.fn(),
      markFallback: vi.fn(),
      abandon: vi.fn(),
    };
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: provider,
      sleepFn: async () => undefined,
      log: (message: string) => logs.push(message),
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });

    expect(result.outcome).toBe('done');
    // 10/10 精确命中官方答案，逐题点击成功
    expect(selected).toEqual(letters);
    expect(ask).not.toHaveBeenCalled();
    expect(provider.markFallback).not.toHaveBeenCalled();
    const joined = logs.join('\n');
    expect(joined).toContain('使用官方答案作答（10 题）');
    expect(joined).not.toContain('结构不匹配');
    expect(joined).not.toContain('回落 AI');
  });

  it('does not treat a video container with choices as a pure video page (P1)', () => {
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="layoutBody-container">
          <div class="video-box">
            <video src="https://cdn.unipus.cn/clip.mp4"></video>
            <div class="question-common-abs-reply">
              <div class="question-common-abs-choice">
                <div class="ques-title">1. Watch and choose</div>
                <div class="option-wrap">
                  <div class="option"><span class="caption">A</span><div class="component-htmlview">Alpha</div></div>
                  <div class="option"><span class="caption">B</span><div class="component-htmlview">Beta</div></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `);
    const parser = new V2QuestionParser({ win });
    const containers = parser.findContainers(doc);
    expect(containers).toHaveLength(1);
    // Step 12 已被排除，落到的应该是 Step 13 的 `.layout-container`
    expect(containers[0].classList.contains('layout-container')).toBe(true);
    const questions = parser.parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.SINGLE_CHOICE);
    expect(questions[0].options?.map((option) => option.letter)).toEqual(['A', 'B']);
  });
});

// --------------------------------------------------------------------------- //
// 阅读问答（`.question-inputbox`）：题干绝不能被材料截断 / 重复注入
// --------------------------------------------------------------------------- //

describe('v2 reading Q&A · 8 道问答题的题干与材料上下文', () => {
  const READING_DIRECTIONS = 'Answer the following questions according to the text.';

  /** 8 道阅读问答的完整题干（题号写在 DOM 里，用于验证 `^\d+[\s.、)]+` 剥离）。 */
  const READING_STEMS = [
    'What activities are the family not allowed to do on their "offline days"?',
    'According to Para. 3, to what extent are we influenced by the little devices most of us carry around?',
    'Why did the children feel uncomfortable by lunchtime?',
    'What does the author mean by "connection" in Para. 6?',
    'According to Para. 2, what did the parents hope to find out?',
    'What is the difference between a conversation and a connection?',
    'How can we keep a balance between online and offline life, according to the text?',
    'What is the main idea of the passage?',
  ];

  /** AI 编号回答：第 2 题与第 5 题故意含 `Para. 3.` / `Para. 2.`，验证题号不会互相截断。 */
  const AI_ANSWERS = [
    'They are not allowed to check messages, post photos or answer emails.',
    'According to Para. 3. we are influenced by our devices to a large extent.',
    'Because they had nothing to do without their screens.',
    'A connection is fast and always available, while a conversation is slow and often awkward.',
    'According to Para. 2. the parents hoped to learn whether their children could still talk without a screen.',
    'A conversation needs pauses and attention, while a connection only needs a reply.',
    'We should decide deliberately when to be available and when to be present.',
    'The passage argues that we often confuse being connected with being together.',
  ];

  const AI_RESPONSE = AI_ANSWERS.map((answer, index) => `${index + 1}. ${answer}`).join('\n');

  /** 5300+ 字符阅读原文：`model` / `example` / `topic` 会命中旧的写作启发式。 */
  function buildPassage(): string {
    const opening =
      'Connection or conversation 1 On a quiet Saturday afternoon, the Wilson family put away every phone and tablet and sat down in the living room to talk. ' +
      '2 The parents wanted to know whether their children could still hold a conversation without a screen in front of them. ' +
      '3 Nobody was allowed to check messages, post photos or answer emails during the whole day. ' +
      '4 By lunchtime the silence had become uncomfortable, and every one of them kept glancing at the empty space on the table where the phones used to lie. ' +
      'Are we too immersed in our little devices?';
    const body = [
      '5 The answer is not obvious, and the parents refused to give a model answer of their own.',
      '6 A conversation is slow and often awkward, while a connection is fast and always available, for example through a group chat that never sleeps.',
      '7 The topic of the afternoon was therefore not technology itself but attention, and attention turned out to be much harder to share than a password.',
      '8 The children slowly discovered that a real conversation needs pauses, interruptions and the risk of being boring, none of which a feed ever asks of them.',
      '9 When dinner arrived, nobody reached for a phone, and the table felt strangely wide, as if an old piece of furniture had been moved back into the room.',
      '10 The mother said that she missed the small talk of ordinary evenings, the pointless details about buses and weather that nobody would ever post online.',
      '11 The father admitted that he checked his work mail at least twenty times a day, and that the habit had nothing to do with urgency and everything to do with anxiety.',
      '12 Later they agreed on a set of rules: no screens at the table, no phones in the bedroom, and one offline afternoon every month, which the children accepted with only mild protest.',
      '13 The experiment did not turn the family into philosophers, but it did make them notice how often they confused being connected with being together.',
      '14 The move from conversation to connection, for example, is part of this, and it is not a story about good and bad machines.',
      '15 It is a story about the small choices we make when a notification arrives in the middle of a sentence.',
      '16 Those choices decide whether a device is a tool on the table or a rival in the room.',
      '17 On the following weekend the youngest child asked whether they could repeat the offline day, because, as she put it, the hours had felt longer and she could not explain why that was a good thing.',
      '18 Her brother disagreed at first, arguing that his friends lived inside the group chat and that silence simply meant being forgotten.',
      '19 The parents listened without interrupting, which was itself a rare event in that house.',
      '20 They talked about the difference between a friend who replies immediately and a friend who remembers what you said last week.',
      '21 They talked about the way a screen invites you to leave a room without standing up.',
      '22 They talked about the small dishonesties of a shared photograph, which always looks calmer than the moment it was taken.',
      '23 None of these observations were new, and the family knew it, but saying them out loud in the same room changed their weight.',
      '24 By the end of the evening the children had produced a list of things they genuinely liked about their phones, including maps, music and the ability to tell a friend that they had arrived safely.',
      '25 Nobody suggested throwing the devices away, and the mother was careful to say that nostalgia is a poor teacher.',
      '26 What they wanted instead was a habit of choosing, deliberately, when to be available and when to be present.',
      '27 The father wrote the rules on a piece of paper and stuck them to the fridge, where they lasted almost three weeks.',
      '28 Afterwards the family agreed that three weeks was not a failure, because a rule that is remembered once a week still changes a conversation.',
      '29 The story ends, as these stories usually do, without a conclusion: the phones came back, the quiet afternoons came back, and the family kept negotiating the space between them.',
      '30 What remains is a simple question that anyone can ask on any evening, namely whether the person in front of us is more interesting than the screen in our hand.',
      '31 In the classroom the same question appears whenever a teacher asks students to put their phones in a box at the front of the room.',
      '32 Some students describe the first ten minutes as unbearable, then report that the lesson passes faster than usual.',
      '33 Researchers who study attention say that this feeling is normal, because the brain treats every notification as a small unfinished task.',
      '34 A conversation has no such tasks: it ends when the two people decide that it has ended.',
      '35 Perhaps that is why the family kept returning to the offline afternoon, even after the paper on the fridge had come down.',
      '36 It was not an escape from technology but a rehearsal of a skill that every generation has had to learn, namely how to be interrupted and still stay in the room.',
      '37 The children are older now, and they describe those Saturdays to their friends as the strangest and most useful homework they were ever given.',
      '38 Their friends usually laugh, then ask whether they could try it too.',
      '39 The point of the experiment was never to prove that the past was better; it was to notice how much of ordinary life happens in the gaps between notifications.',
      '40 Those gaps are where conversations start, and where a family slowly learns to be a family.',
    ];
    return `${opening} ${body.join(' ')}`;
  }

  /** 真实快照结构：`.layout-reply-container > .reply-wrap > 8 × .question-common-abs-reply`。 */
  function readingPage(): string {
    const replies = READING_STEMS.map(
      (stem, index) => `
        <div class="question-common-abs-reply">
          <div class="question-inputbox">
            <div class="question-inputbox-header">
              <div class="component-htmlview"><p>${index + 1}. ${stem}</p></div>
            </div>
            <div class="question-inputbox-body">
              <div data-count="0/1000" class="question-inputbox-input-container">
                <textarea rows="5" class="question-inputbox-input" placeholder="请输入答案..."></textarea>
              </div>
            </div>
          </div>
        </div>`,
    ).join('');
    return `
      <div class="layout-container">
        <div class="layout-direction-container"><div class="abs-direction"><span class="title">Directions:</span>
          <div class="component-htmlview content"><p>${READING_DIRECTIONS}</p></div>
        </div></div>
        <div class="layout-divider"></div>
        <div class="layoutBody-container has-material has-reply">
          <div class="layout-material-container"><div class="question-common-abs-material">
            <div class="text-material-wrapper"><div class="component-htmlview">${buildPassage()}</div></div>
          </div></div>
          <div class="layout-reply-container"><div class="reply-wrap">${replies}</div></div>
        </div>
      </div>
      <button class="submit-btn">提交</button>
    `;
  }

  it('parses the 8 replies as 8 questions and never truncates the stems', () => {
    const { win, doc } = createWindow(readingPage());
    const passage = buildPassage();
    expect(passage.length).toBeGreaterThan(5300);
    // Para 6 里的 `for example` / `topic` 就是旧写作启发式误判的元凶
    expect(passage).toContain('for example');
    expect(passage).toContain('topic');
    const cut = passage.indexOf('Are we too immersed');
    expect(cut).toBeGreaterThan(400);
    expect(cut).toBeLessThan(700);

    const parser = new V2QuestionParser({ win });
    const containers = parser.findContainers(doc);
    // 旧实现只返回 1 个外层 `.layoutBody-container`，8 道题共享同一份题干
    expect(containers).toHaveLength(8);
    expect(
      containers.every((element) => element.classList.contains('question-common-abs-reply')),
    ).toBe(true);

    const questions = parser.parseAll(doc);
    expect(parser.incomplete).toBe(false);
    expect(questions).toHaveLength(8);
    expect(questions.map((question) => question.q_type)).toEqual(
      READING_STEMS.map(() => QuestionType.TEXT),
    );
    expect(questions.map((question) => question.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    questions.forEach((question, index) => {
      const stem = READING_STEMS[index];
      expect(question.text).toContain(stem);
      // 材料正文不能在题干里重复出现
      expect(question.text).not.toContain('Connection or conversation');
      expect(question.text).not.toContain('Are we too immersed');
      expect(question.text).not.toContain('0/1000');
      // 题干必须完整且没有被截到 500 字
      expect(question.text.length).toBeGreaterThanOrEqual(stem.length);
      expect(question.text.length).toBeLessThan(stem.length + 40);
      expect((question.inputs ?? []).length).toBe(1);
    });
  });

  it('sends every stem once, injects the passage once and fills all 8 answers', async () => {
    const { win, doc } = createWindow(readingPage());
    const textareas = [...doc.querySelectorAll('textarea')];
    expect(textareas).toHaveLength(8);
    const submit = doc.querySelector('button.submit-btn')!;
    let submitted = 0;
    submit.addEventListener('click', () => {
      submitted += 1;
      submit.remove();
    });

    const prompts: string[] = [];
    const materialMessages: Array<{ role: string; content: string }> = [];
    const addPassageIfNew = vi.fn((text: string) => {
      materialMessages.push({ role: 'user', content: `【阅读材料 1】\n\n${text}` });
      return true;
    });
    const forceReset = vi.fn();
    const ask = vi.fn(async (prompt: string) => {
      prompts.push(String(prompt));
      return AI_RESPONSE;
    });
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask, addPassageIfNew, materialMessages, forceReset },
      answerProvider: {
        active: true,
        enabled: true,
        prepare: vi.fn(async () => true),
        // 官方答案接口只有 1 个大题、8 个空的主观题 → 必须回落 AI
        answersFor: () => [0, READING_STEMS.map(() => [] as string[])],
        peekAligned: () => [0, READING_STEMS.map(() => [] as string[])],
        consume: vi.fn(),
        markFallback: vi.fn(),
        abandon: vi.fn(),
      },
      sleepFn: async () => undefined,
      log: (message: string) => logs.push(message),
    });

    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });

    expect(result.outcome).toBe('done');
    // 阅读材料只注入一次（8 道题不再各自重复 5300 字原文）
    expect(addPassageIfNew).toHaveBeenCalledTimes(1);
    expect(materialMessages).toHaveLength(1);
    expect(materialMessages[0].content).toContain('Connection or conversation');

    expect(prompts).toHaveLength(1);
    expect(forceReset).toHaveBeenCalledTimes(2);
    expect(forceReset).toHaveBeenLastCalledWith(expect.stringContaining('#question-group-1'));
    const prompt = prompts[0];
    READING_STEMS.forEach((stem, index) => {
      expect(prompt).toContain(stem);
      expect(prompt).toContain(`${index + 1}. 【简答题】`);
    });
    expect(prompt).toContain('本页共 8 道简答题');
    // 5300 字原文只出现在 materialMessages 里
    expect(prompt).not.toContain('Connection or conversation');
    expect(materialMessages[0].content.split('Connection or conversation').length - 1).toBe(1);

    // 逐题精确填充：`Para. 3.` / `Para. 2.` 不能被当成题号边界截断
    expect(textareas.map((textarea) => textInputValue(textarea))).toEqual(AI_ANSWERS);
    expect(submitted).toBe(1);
    expect(logs.join('\n')).toContain('官方答案与本页结构不匹配，回落 AI');
  });

  it('keeps a genuine .fe-scoop writing question in writing mode without cutting its prompt', () => {
    const writingStem =
      'Write a paragraph about the place where you grew up. Describe the people you remember, ' +
      'the sounds of the street in the morning, and the changes you have noticed since you left home.';
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Write an essay about your hometown.</div></div>
      <div class="layoutBody-container has-material has-reply">
        <div class="layout-material-container"><div class="component-htmlview">Topic sentence and outline are given, for example the opening sentence.</div></div>
        <div class="question-common-abs-reply">
          <div class="question-common-abs-scoop">
            <div class="fe-scoop">
              <div class="question-number">1</div>
              <div class="question-inputbox-header">${writingStem}</div>
              <textarea rows="8" class="question-textarea-content" placeholder="请输入你的作文"></textarea>
            </div>
          </div>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.TEXT);
    expect(questions[0].text).toContain('【写作提纲/材料】');
    expect(questions[0].text).toContain('【问题】');
    // 500 字限额只作用于材料片段，题干必须 100% 保留
    expect(writingStem.length).toBeGreaterThan(100);
    expect(questions[0].text).toContain(writingStem);
    expect(questions[0].text.indexOf('【问题】')).toBeGreaterThan(
      questions[0].text.indexOf('【写作提纲/材料】'),
    );
  });
});

// --------------------------------------------------------------------------- //
// v2 题型对齐 · Batch 1（SORTING / MATCHING / 选择题 / DROPDOWN / RECORD / 讨论板）
// --------------------------------------------------------------------------- //

describe('v2 question-type parity · batch 1', () => {
  it('SORTING reorders by parsed labels, not by DOM position', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-common-abs-reply"><div class="sequence-view">
        <div class="sequence-reply-view-item-text"><span>C</span> Gamma</div>
        <div class="sequence-reply-view-item-text"><span>A</span> Alpha</div>
        <div class="sequence-reply-view-item-text"><span>B</span> Beta</div>
      </div></div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.SORTING);
    expect(question.options?.map((option) => option.letter)).toEqual(['C', 'A', 'B']);
    expect(
      (question.options?.[0].element as unknown as { __letter?: string }).__letter,
    ).toBe('C');
    // Python 的题干只有固定说明（选项由 buildSorting 单独打印），也不再设置 blank_count
    expect(question.text).toBe('排序题：请根据材料出现顺序重新排列选项');
    expect(question.text).not.toContain('Gamma');
    expect(question.blank_count).toBeUndefined();

    const exec = new V2AnswerExecutor({ win });
    // 位置推导的旧实现会误以为当前就是 A B C，从而完全不动 DOM
    expect(await exec.execute(question, 'A B C')).toBe(true);
    expect(
      [...doc.querySelectorAll('.sequence-reply-view-item-text')].map((node) =>
        (node.querySelector('span')?.textContent ?? '').trim(),
      ),
    ).toEqual(['A', 'B', 'C']);
  });

  it('SORTING moves .sortable-list-question-no pairs together and renumbers <strong>', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-common-abs-reply"><div class="sortable-list-wrapper">
        <div class="sortable-list-question-no"><strong>1</strong></div>
        <div class="sortable-list-option"><span>B</span> Beta</div>
        <div class="sortable-list-question-no"><strong>2</strong></div>
        <div class="sortable-list-option"><span>A</span> Alpha</div>
      </div></div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.options?.map((option) => option.letter)).toEqual(['B', 'A']);
    const exec = new V2AnswerExecutor({ win });
    expect(await exec.execute(question, 'A B')).toBe(true);
    const order = [...doc.querySelectorAll('.sortable-list-wrapper > *')].map((node) =>
      node.classList.contains('sortable-list-option')
        ? `option:${(node.querySelector('span')?.textContent ?? '').trim()}`
        : `no:${(node.querySelector('strong')?.textContent ?? '').trim()}`,
    );
    expect(order).toEqual(['no:1', 'option:A', 'no:2', 'option:B']);
  });

  it('MATCHING isolates per-blank statements, synthesizes A..n and reads direction fallbacks', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">Match the speakers with the statements.</div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>1. Speaker one talks about travel. <span class="fe-scoop"><input id="m1"></span></p>
        <p>2. Speaker two talks about food. <span class="fe-scoop"><input id="m2"></span></p>
      </div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.MATCHING);
    expect(question.banked_options).toEqual(['A', 'B']);
    expect(question.options?.map((option) => option.letter)).toEqual(['A', 'B']);
    const statements = (question.banked_blanks ?? []).map((blank) => String(blank.statement ?? ''));
    expect(statements[0]).toContain('Speaker one');
    expect(statements[0]).not.toContain('Speaker two');
    expect(statements[1]).toContain('Speaker two');
    expect(statements[1]).not.toContain('Speaker one');
    expect(statements[0].startsWith('1.')).toBe(false);
  });

  it('MATCHING falls back to a plain .abs-direction container', () => {
    const { win, doc } = createWindow(`
      <div class="abs-direction">Match the people with the statements.</div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>Amy <span class="fe-scoop"><input id="a"></span></p>
        <p>Ben <span class="fe-scoop"><input id="b"></span></p>
      </div></div>
    `);
    expect(extractDirectionsFromPage(doc)).toBe('Match the people with the statements.');
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.MATCHING);
  });

  it('rejects half-filled PARAGRAPH_MATCH letters instead of writing empty strings', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="fe-scoop"><input id="p1"></div><div class="fe-scoop"><input id="p2"></div></div>
    `);
    const inputs = [...doc.querySelectorAll('input')];
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.PARAGRAPH_MATCH,
      element: doc.querySelector('.layoutBody-container'),
      inputs,
      banked_options: ['H', 'N'],
      blank_count: 2,
    };
    const exec = new V2AnswerExecutor({ win });
    expect(await exec.execute(question, '1.H')).toBe(false);
    expect(inputs.map(textInputValue)).toEqual(['', '']);
  });

  it('keeps a pre-selected AntD checkbox whose checked span is not the first child', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="option" id="a"><span class="caption">A</span><span class="ant-checkbox-checked"></span><div class="content">One</div></div>
        <div class="option" id="b"><span class="caption">B</span><span class="ant-checkbox"></span><div class="content">Two</div></div>
      </div>
    `);
    const clicks: string[] = [];
    for (const option of doc.querySelectorAll('.option')) {
      option.addEventListener('click', () => clicks.push(option.id));
    }
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.MULTIPLE_CHOICE,
      element: doc.querySelector('.layoutBody-container'),
      options: [...doc.querySelectorAll('.option')].map((option, index) => ({
        letter: ['A', 'B'][index],
        text: option.textContent ?? '',
        element: option,
        is_selected: option.id === 'a',
      })),
    };
    const exec = new V2AnswerExecutor({ win });
    expect(await exec.execute(question, 'AB')).toBe(true);
    // 已选中的 A 不能被误点取消，只允许点击尚未选中的 B
    expect(clicks).toEqual(['b']);
  });

  it('detects SIX / [class*="multiple-choice"] and parses .MultipleChoice--checkbox-item', async () => {
    const byDirections = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose SIX correct statements.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. Select all that apply</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">A big house</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">Beta</div></div>
          </div>
        </div>
      </div></div>
    `);
    expect(byDirections.question.q_type).toBe(QuestionType.MULTIPLE_CHOICE);
    // P2-7：`.content` 里的 "A big house" 不能因为选项字母是 A 就被剥成 "big house"
    expect(byDirections.question.options?.[0].text).toBe('A big house');

    const byDescendant = await parsedQuestion(`
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="multiple-choice-toolbar"></div>
          <div class="ques-title">1. Pick answers</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">One</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">Two</div></div>
          </div>
        </div>
      </div></div>
    `);
    expect(byDescendant.question.q_type).toBe(QuestionType.MULTIPLE_CHOICE);

    const antd = await parsedQuestion(`
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice multipleChoice">
          <div class="ques-title">1. Pick many</div>
          <div class="MultipleChoice--checkbox-item-34A_-">
            <span class="MultipleChoice--checkbox-opt-2F4xY">A</span>
            <div class="component-htmlview content">One</div>
          </div>
          <div class="MultipleChoice--checkbox-item-34A_-">
            <span class="MultipleChoice--checkbox-opt-2F4xY">B</span>
            <div class="component-htmlview content">Two</div>
          </div>
        </div>
      </div></div>
    `);
    expect(antd.question.q_type).toBe(QuestionType.MULTIPLE_CHOICE);
    expect(antd.question.options?.map((option) => option.letter)).toEqual(['A', 'B']);
    expect(antd.question.options?.map((option) => option.text)).toEqual(['One', 'Two']);
  });

  it('splits nested .question-common-abs-choice groups and never merges short groups', () => {
    const split = createWindow(`
      <div class="layoutBody-container">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. First</div>
          <div class="option"><span class="caption">A</span><div class="content">One</div></div>
          <div class="option"><span class="caption">B</span><div class="content">Two</div></div>
        </div>
        <div class="question-common-abs-choice">
          <div class="ques-title">2. Second</div>
          <div class="option"><span class="caption">A</span><div class="content">Three</div></div>
          <div class="option"><span class="caption">B</span><div class="content">Four</div></div>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win: split.win }).parseAll(split.doc);
    expect(questions).toHaveLength(2);
    expect(questions[0].options?.map((option) => option.text)).toEqual(['One', 'Two']);
    expect(questions[1].options?.map((option) => option.text)).toEqual(['Three', 'Four']);

    const short = createWindow(`
      <div class="layoutBody-container">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. First</div>
          <div class="option"><span class="caption">A</span><div class="content">One</div></div>
          <div class="option"><span class="caption">B</span><div class="content">Two</div></div>
        </div>
        <div class="question-common-abs-choice">
          <div class="ques-title">2. Short</div>
          <div class="option"><span class="caption">A</span><div class="content">Only</div></div>
        </div>
      </div>
    `);
    // 任一分组不足 2 个选项时整体放弃，绝不能把两组选项合并成一道题
    expect(new V2QuestionParser({ win: short.win }).parseAll(short.doc)).toHaveLength(0);
  });

  it('classifies mixed CJK options as VOCABULARY_TEST', async () => {
    const { question } = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the correct meaning.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <div class="question-common-abs-choice">
          <div class="ques-title">1. abandon</div>
          <div class="option-wrap">
            <div class="option"><span class="caption">A</span><div class="component-htmlview content">放弃</div></div>
            <div class="option"><span class="caption">B</span><div class="component-htmlview content">give up</div></div>
            <div class="option"><span class="caption">C</span><div class="component-htmlview content">leave behind</div></div>
          </div>
        </div>
      </div></div>
    `);
    expect(question.q_type).toBe(QuestionType.VOCABULARY_TEST);
  });

  it('matches Listening / Watching keywords via substring, not word boundaries', async () => {
    const fill = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Listening comprehension: fill in the blanks.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>The <span class="fe-scoop"><input type="text"></span> is blue.</p>
      </div></div>
    `);
    expect(fill.question.q_type).toBe(QuestionType.LISTENING_FILL_IN);

    const listeningChoice = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Listening comprehension. Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply"><div class="question-common-abs-choice">
        <div class="ques-title">1. What did the speaker say?</div>
        <div class="option-wrap">
          <div class="option"><span class="caption">A</span><div class="component-htmlview content">The speaker likes tea.</div></div>
          <div class="option"><span class="caption">B</span><div class="component-htmlview content">The speaker likes coffee.</div></div>
        </div>
      </div></div></div>
    `);
    expect(listeningChoice.question.q_type).toBe(QuestionType.LISTENING_CHOICE);

    const videoChoice = await parsedQuestion(`
      <div class="layout-direction-container"><div class="component-htmlview">Watching the clip. Choose the best answer.</div></div>
      <div class="layoutBody-container"><div class="question-common-abs-reply"><div class="question-common-abs-choice">
        <div class="ques-title">1. What happened in the video?</div>
        <div class="option-wrap">
          <div class="option"><span class="caption">A</span><div class="component-htmlview content">A car stopped.</div></div>
          <div class="option"><span class="caption">B</span><div class="component-htmlview content">A bus left.</div></div>
        </div>
      </div></div></div>
    `);
    expect(videoChoice.question.q_type).toBe(QuestionType.VIDEO_CHOICE);
  });

  it('filters the 点击选择 placeholder from native <select> options (B-2)', async () => {
    const { win, doc, question } = await parsedQuestion(`
      <div class="layoutBody-container"><div class="question-common-abs-reply">
        <p>She is <select id="pick"><option>点击选择</option><option>alpha</option><option>beta</option></select> today.</p>
      </div></div>
    `);
    expect(question.q_type).toBe(QuestionType.DROPDOWN_SELECT);
    expect(question.banked_options).toEqual(['alpha', 'beta']);
    expect(question.banked_blanks?.[0].options).toEqual(['alpha', 'beta']);
    // B-1：完整题面 + 「点击选择」→ ____
    expect(question.text).toContain('【全文】');
    expect(question.text).toContain('____');

    const select = doc.querySelector('#pick') as HTMLSelectElement;
    const exec = new V2AnswerExecutor({ win });
    // 答案 B 必须选中第 2 个真实选项（beta），而不是偏移成 alpha
    expect(await exec.execute(question, 'B')).toBe(true);
    expect(select.selectedIndex).toBe(2);
    expect(select.options[select.selectedIndex].textContent).toBe('beta');
  });

  it.each([false, true])('counts and fills six nested scoop dropdowns (DOM fallback: %s)', async (fallback) => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-common-abs-reply comp-scoop-reply-dropdown-selection-overflow">
        ${Array.from({ length: 6 }, (_, index) => `<div>Blank ${index + 1}
          <span class="scoop-select-wrapper">
            <span class="ant-dropdown-trigger user-answer"><span class="user-answer-text">点击选择</span></span>
            <div style="visibility: hidden"><i>do</i><i>make</i></div>
          </span></div>`).join('')}
        <ol><li>Choose do or make for each blank.</li></ol>
      </div></div>
    `);
    const triggers = [...doc.querySelectorAll('.ant-dropdown-trigger')];
    const selected: string[] = [];
    triggers.forEach((trigger, index) => trigger.addEventListener('click', () => {
      const panel = doc.createElement('ul');
      panel.className = 'ant-dropdown-menu';
      const popup = doc.createElement('div');
      popup.className = 'ant-dropdown';
      for (const choice of ['do', 'make']) {
        const item = doc.createElement('li');
        item.className = 'ant-dropdown-menu-item';
        item.textContent = choice;
        item.addEventListener('click', () => {
          selected[index] = choice;
          trigger.querySelector('.user-answer-text')!.textContent = choice;
          popup.classList.add('ant-slide-up-leave');
        });
        panel.appendChild(item);
      }
      popup.appendChild(panel);
      trigger.parentElement!.appendChild(popup);
    }));
    doc.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') doc.querySelectorAll('.ant-dropdown').forEach((popup) => popup.remove());
    });
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.DROPDOWN_SELECT);
    expect(question.blank_count).toBe(6);
    expect(question.inputs).toHaveLength(6);
    expect(question.banked_blanks?.map((blank) => blank.options)).toEqual(
      Array.from({ length: 6 }, () => ['do', 'make']),
    );
    if (fallback) question.inputs = [];
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, '1. do\n2. make\n3. do\n4. make\n5. do\n6. make', { exactOfficialMode: true })).toBe(true);
    expect(selected).toEqual(['do', 'make', 'do', 'make', 'do', 'make']);
  });

  it.each([true, false])('passes the scoop option value to React and verifies selection (updates: %s)', async (updates) => {
    const { win, doc, question } = await parsedQuestion(`
      <div class="layoutBody-container"><div class="scoop-select-wrapper">
        <span class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></span>
        <div style="visibility: hidden"><i>do</i><i>make</i></div>
      </div></div>
    `);
    const trigger = doc.querySelector('.scoop-select-wrapper')!;
    const onChange = vi.fn((value: unknown) => {
      if (updates && value === 'B') trigger.querySelector('.user-answer-text')!.textContent = 'make';
    });
    (trigger as unknown as Record<string, unknown>).__reactFiber$scoop = {
      memoizedProps: {
        options: [{ value: 'A', text: '<p>do</p>' }, { value: 'B', text: '<p>make</p>' }],
        onChange,
      },
    };
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn, dropdownTimeoutMs: 100 });
    expect(await exec.execute(question, 'make')).toBe(updates);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('B');
  });

  it('DROPDOWN_SELECT builds per-blank context and lazily peeks menus (B-12 / P2-15)', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="custom-dropdown" tabindex="0" id="dd"><span>点击选择</span></div>
      </div>
    `);
    const trigger = doc.querySelector('#dd')!;
    trigger.addEventListener('click', () => {
      if (doc.querySelector('.ant-select-dropdown')) return;
      const panel = doc.createElement('div');
      panel.className = 'ant-select-dropdown';
      panel.innerHTML = '<div role="option">red</div><div role="option">blue</div>';
      doc.body.appendChild(panel);
    });
    const parser = new V2QuestionParser({ win });
    // tier 13 必须靠「点击选择」找到 div[tabindex] 自定义 trigger
    const containers = parser.findContainers(doc);
    expect(containers[0]?.classList.contains('layout-container')).toBe(true);

    const questions = parser.parseAll(doc);
    expect(questions).toHaveLength(1);
    const question = questions[0];
    expect(question.q_type).toBe(QuestionType.DROPDOWN_SELECT);
    expect(question.banked_options).toEqual(['red', 'blue']);
    expect(question.banked_blanks?.[0].options).toEqual(['red', 'blue']);
    expect(question.text).toContain('【全文】');
    expect(String(question.banked_blanks?.[0].context ?? '')).toContain('____');
  });

  it('RECORD prefers .question-audio over .audio-replay (B-8)', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Repeat after me.</div>
        <div class="audio-replay"><audio src="https://cdn/replay.mp3"></audio></div>
        <div class="question-audio"><audio src="https://cdn/origin.mp3"></audio></div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.RECORD);
    expect(question.record_items?.[0].url).toBe('https://cdn/origin.mp3');
    expect(question.needs_speech_script).toBe(false);
  });

  it('RECORD TTS-reads item text without calling AI (B-3 / B-4)', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Read this sentence aloud.</div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.needs_speech_script).toBe(false);
    (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic(1.2);
    let clicks = 0;
    doc.querySelector('.button-record')!.addEventListener('click', () => {
      clicks += 1;
      if (clicks !== 2) return;
      const audio = doc.createElement('audio');
      audio.setAttribute('src', 'https://cdn/uploaded.mp3');
      doc.querySelector('.oral-study-sentence')!.appendChild(audio);
    });
    const synthesize = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer);
    const ask = vi.fn(async () => 'AI generated monologue');
    const clock = fakeClock();
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      aiClient: { enabled: true, ask },
      synthesizer: { synthesize },
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      recordFinishTimeoutMs: 2000,
      fetchAudio: async () => null,
    });
    expect(outcome).toBe('done');
    expect(synthesize).toHaveBeenCalledWith('Read this sentence aloud.');
    expect(ask).not.toHaveBeenCalled();
  });

  it('speakingSolvers skips .audio-replay and uses .question-audio for the row', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Repeat.</div>
        <div class="audio-replay"><audio src="https://cdn/replay.mp3"></audio></div>
        <div class="question-audio"><audio src="https://cdn/origin.mp3"></audio></div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const fetched: string[] = [];
    (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic(1);
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.RECORD,
      element: doc.querySelector('.layoutBody-container'),
      record_items: [{ text: 'Repeat.' }],
    };
    const clock = fakeClock();
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      fetchAudio: async (url) => {
        fetched.push(url);
        return null;
      },
    });
    expect(outcome).toBe('failed');
    expect(fetched[0]).toBe('https://cdn/origin.mp3');
    expect(fetched).not.toContain('https://cdn/replay.mp3');
  });

  it('ROLE_PLAY derives its timeout from the React config.recordTime sum (B-5)', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="role-play-wrapper">
        <div class="role-list"><label class="label">A. Speaker A</label></div>
        <div class="role-reply">
          <button class="record-seat">record</button>
          <div class="list-item-review"><div class="score hide">--</div></div>
        </div>
      </div></div>
    `);
    const wrapper = doc.querySelector('.role-play-wrapper')!;
    (wrapper as unknown as Record<string, unknown>)['__reactFiber$role'] = {
      memoizedProps: {
        question: {
          children: [
            {
              role: 'Speaker A',
              config: { recordTime: 45000 },
              contents: [{ type: 1, path: 'https://cdn/role-a.mp3' }],
            },
          ],
        },
      },
    };
    const mic = {
      armed: false,
      rolePlayQueue: [] as unknown[],
      arm(flag: boolean) {
        mic.armed = flag;
        return { armed: flag };
      },
      ctxOf: () => ({
        decodeAudioData: (
          _buffer: ArrayBuffer,
          success: (value: AudioBuffer) => void,
        ) => {
          success({ duration: 1 } as AudioBuffer);
          return undefined;
        },
      }),
      pushRolePlayBuffers: () => undefined,
      clearRolePlayQueue: () => undefined,
      getState: () => ({ armed: mic.armed }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const clock = fakeClock();
    const outcome = await solveRolePlay(
      {
        number: 1,
        text: '',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: [{ role_play: true }],
      },
      {
        win,
        config: baseConfig(),
        fetchAudio: async () => new Uint8Array([1]).buffer,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
      },
    );
    expect(outcome).toBe(false);
    // 45000 * 2 + 60000 = 150000ms（远大于 90000ms 的下限）
    expect(clock.now()).toBeGreaterThanOrEqual(149000);
  });

  it('DISCUSSION_BOARD short-circuits the page and posts only once per document (B-15)', async () => {
    const { win, doc } = createWindow(`
      <div class="discussion-title">Discuss the topic</div>
      <div class="ds-discussion-bottom-textArea-container"></div>
      <div class="layoutBody-container"><div class="ds-discussion-bottom">
        <textarea placeholder="评论"></textarea>
        <button class="submit-btn">发布</button>
      </div><div class="all">全部评论（1）</div></div>
      <div class="layoutBody-container"><div class="component-htmlview">A second independent discussion topic statement.</div></div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.DISCUSSION_BOARD);

    const textarea = doc.querySelector('textarea')!;
    let clicks = 0;
    doc.querySelector('button.submit-btn')!.addEventListener('click', () => {
      clicks += 1;
      const all = [...doc.querySelectorAll('div')].find((node) =>
        (node.textContent ?? '').startsWith('全部评论'),
      );
      if (all) all.textContent = `全部评论（${clicks + 1}）`;
      textarea.value = '';
    });
    const exec = new V2AnswerExecutor({ win });
    expect(await exec.execute(questions[0], 'My discussion answer.')).toBe(true);
    expect(await exec.execute(questions[0], 'My discussion answer.')).toBe(true);
    expect(clicks).toBe(1);
  });

  it('MY_VOICE_TEXT fails closed when needs_upload has no file input (B-13)', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">My voice introduction</div></div>
      <div class="layoutBody-container"><div class="question-multi-file-upload">
        <textarea class="ant-input" placeholder="输入文字作答"></textarea>
      </div></div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.MY_VOICE_TEXT);
    expect(question.needs_upload).toBe(true);
    const logs: string[] = [];
    const exec = new V2AnswerExecutor({ win, log: (message) => logs.push(message) });
    expect(await exec.execute(question, 'This is my introduction.')).toBe(false);
    expect(logs.join('\n')).toContain('未找到 input[type=file]');
  });

  it('treats a single-card VOCABULARY_FLASHCARD deck as completed (B-14)', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="vocContainer">
        <div id="question-vocabulary-base-id">only card</div>
      </div></div>
    `);
    const exec = new V2AnswerExecutor({ win, flashcardStartDelayMs: 0 });
    expect(
      await exec.execute(
        {
          number: 1,
          text: '',
          q_type: QuestionType.VOCABULARY_FLASHCARD,
          element: doc.querySelector('.layoutBody-container'),
        },
        '',
      ),
    ).toBe(true);
  });

  it('extractLeadingText never leaks a sibling <td> into the hint (P2-6)', () => {
    const { doc } = createWindow(`
      <table><tr><td>Name</td><td><span class="fe-scoop"><input type="text" id="cell"></span></td></tr></table>
    `);
    const result = extractLeadingText(doc.getElementById('cell')!, doc.body);
    expect(result.hint).toBe('');
    expect(result.leading).toBe('');
  });
});

// --------------------------------------------------------------------------- //
// v2 编排 · 多空 MATCHING / PARAGRAPH_MATCH（A-P0-2）
// --------------------------------------------------------------------------- //

describe('v2 orchestration · multi-blank matching answers (A-P0-2)', () => {
  function runOrchestrator(
    win: Window & typeof globalThis,
    doc: Document,
    answer: string,
  ): Promise<{ outcome: string; answered?: number }> {
    const ask = vi.fn(async () => answer);
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    return orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
  }

  it('keeps `1.C 2.A` intact for multi-blank MATCHING (no first-blank truncation)', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Match the people with the statements.</div></div>
      <div class="layoutBody-container">
        <table>
          <tr><td>A</td><td>first statement</td></tr>
          <tr><td>B</td><td>second statement</td></tr>
          <tr><td>C</td><td>third statement</td></tr>
        </table>
        <div class="question-common-abs-reply">
          <p>Amy <span class="fe-scoop"><input id="match-1"></span></p>
          <p>Ben <span class="fe-scoop"><input id="match-2"></span></p>
          <p>Cid <span class="fe-scoop"><input id="match-3"></span></p>
        </div>
      </div>
      <button class="submit-btn">提交</button>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.MATCHING);
    expect(question.blank_count).toBe(3);
    doc.querySelector('button.submit-btn')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).remove();
    });

    const result = await runOrchestrator(win, doc, '1.C 2.A 3.B');
    expect(result.outcome).toBe('done');
    expect(['#match-1', '#match-2', '#match-3'].map((id) => textInputValue(doc.querySelector(id)))).toEqual([
      'C',
      'A',
      'B',
    ]);
  });

  it('keeps `1.C 2.A 3.B` intact for multi-blank PARAGRAPH_MATCH', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-material-container">
        <div class="component-htmlview"><p>Paragraph one material text.</p></div>
        <ol>
          <li>First paragraph description.</li>
          <li>Second paragraph description.</li>
          <li>Third paragraph description.</li>
          <li>Fourth paragraph description.</li>
        </ol>
      </div>
      <div class="layoutBody-container"><div class="question-common-abs-textmatch">
        <div class="input-wrapper"><div class="component-htmlview">Statement one</div><input type="text" class="textbox" id="pm-1"></div>
        <div class="input-wrapper"><div class="component-htmlview">Statement two</div><input type="text" class="textbox" id="pm-2"></div>
        <div class="input-wrapper"><div class="component-htmlview">Statement three</div><input type="text" class="textbox" id="pm-3"></div>
      </div></div>
      <button class="submit-btn">提交</button>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.PARAGRAPH_MATCH);
    expect(question.blank_count).toBe(3);
    doc.querySelector('button.submit-btn')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).remove();
    });

    const result = await runOrchestrator(win, doc, '1.C 2.A 3.B');
    expect(result.outcome).toBe('done');
    expect(['#pm-1', '#pm-2', '#pm-3'].map((id) => textInputValue(doc.querySelector(id)))).toEqual([
      'C',
      'A',
      'B',
    ]);
  });
});

// --------------------------------------------------------------------------- //
// Issue #82 回归：banked-cloze 选项块拆分 & 视频页后接下一步题目
// --------------------------------------------------------------------------- //

describe('Issue #82 · banked-cloze block splitting and video-to-next-page tasks', () => {
  it('splits 10 .question-common-abs-banked-cloze blocks with 15 options (A..O) into 10 SINGLE_CHOICE questions', () => {
    const blocks = Array.from({ length: 10 }, (_, idx) => {
      const options = Array.from({ length: 15 }, (__, optIdx) => {
        const letter = String.fromCharCode(65 + optIdx);
        return `<div class="option"><div class="caption">${letter}</div><div class="content"><p>word_${letter}</p></div></div>`;
      }).join('');
      return `
        <div class="question-common-abs-reply">
          <div class="question-common-abs-banked-cloze">
            <div class="component-htmlview ques-title"><p>(${idx + 1})</p></div>
            <div class="option-wrap">${options}</div>
          </div>
        </div>
      `;
    }).join('');
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="layoutBody-container has-material has-reply">
          <div class="layout-material-container"><p>Passage text</p></div>
          <div class="layout-reply-container"><div class="reply-wrap">${blocks}</div></div>
        </div>
      </div>
    `);

    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(10);
    questions.forEach((question, index) => {
      expect(question.q_type).toBe(QuestionType.SINGLE_CHOICE);
      expect(question.text).toBe(`(${index + 1})`);
      expect(question.options).toHaveLength(15);
      expect(question.options?.map((o) => o.letter)).toEqual(
        Array.from({ length: 15 }, (_, k) => String.fromCharCode(65 + k)),
      );
    });
  });

  it('parses video + .layout-material-container + 4 .fe-scoop inputs as FILL_IN', () => {
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="layout-direction-container">
          <div class="abs-direction"><div class="component-htmlview content"><p>Decide if the following statements are True (T) or False (F).</p></div></div>
        </div>
        <div class="layoutBody-container has-material has-reply">
          <div class="layout-material-container">
            <div class="video-material-wrapper"><video src="https://cdn.example.com/v1.mp4#duration=74.2"></video></div>
          </div>
          <div class="layout-reply-container">
            <div class="question-common-abs-reply">
              <div class="question-common-abs-scoop">
                <p>1. Statement one <span class="fe-scoop"><input type="text" id="tf-1"></span></p>
                <p>2. Statement two <span class="fe-scoop"><input type="text" id="tf-2"></span></p>
                <p>3. Statement three <span class="fe-scoop"><input type="text" id="tf-3"></span></p>
                <p>4. Statement four <span class="fe-scoop"><input type="text" id="tf-4"></span></p>
              </div>
            </div>
          </div>
        </div>
      </div>
    `);

    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.FILL_IN);
    expect(questions[0].blank_count).toBe(4);
    expect(questions[0].inputs).toHaveLength(4);
  });

  it('advances from pure VIDEO page via 下一步, avoids replaying same video on Step 2, and submits', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="layout-direction-container">
          <div class="abs-direction"><div class="component-htmlview content"><p>Watch a video clip.</p></div></div>
        </div>
        <div class="layoutBody-container has-material">
          <div class="layout-material-container">
            <video src="https://cdn.example.com/clip.mp4#duration=74.2"></video>
          </div>
        </div>
      </div>
      <footer id="pc-foot"><div class="question-common-course-page"><a class="btn" id="next-step">下一步</a></div></footer>
    `);

    doc.getElementById('next-step')!.addEventListener('click', () => {
      doc.body.innerHTML = `
        <div class="layout-container">
          <div class="layout-direction-container">
            <div class="abs-direction"><div class="component-htmlview content"><p>Decide True (T) or False (F).</p></div></div>
          </div>
          <div class="layoutBody-container has-material has-reply">
            <div class="layout-material-container">
              <video src="https://cdn.example.com/clip.mp4#duration=74.2"></video>
            </div>
            <div class="layout-reply-container">
              <div class="question-common-abs-reply">
                <p>1. First <span class="fe-scoop"><input type="text" id="s2-1"></span></p>
                <p>2. Second <span class="fe-scoop"><input type="text" id="s2-2"></span></p>
              </div>
            </div>
          </div>
        </div>
        <footer id="pc-foot"><div class="question-common-course-page"><a class="btn submit-btn" id="submit-step">提 交</a></div></footer>
      `;
      doc.getElementById('submit-step')!.addEventListener('click', (event) => {
        (event.currentTarget as Element).remove();
      });
    });

    const solveVideoQuestion = vi.fn(async () => true);
    const ask = vi.fn(async () => '1.T 2.F');
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      media: { solveVideoQuestion },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 1000,
      pageChangePollMs: 10,
    });

    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(2);
    expect(solveVideoQuestion).toHaveBeenCalledTimes(1);
    expect(['#s2-1', '#s2-2'].map((id) => textInputValue(doc.querySelector(id)))).toEqual(['T', 'F']);
    expect(doc.getElementById('submit-step')).toBeNull();
  });

  it('does not match inner .question-video-player/.video-js as pure VIDEO when sibling .fe-scoop exists (u4g34 Step 2)', () => {
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="layout-direction-container">
          <div class="abs-direction"><div class="component-htmlview content"><p>Decide True (T) or False (F).</p></div></div>
        </div>
        <div class="layoutBody-container has-material has-reply">
          <div class="layout-material-container">
            <div class="question-common-abs-material">
              <div class="video-material-wrapper">
                <div class="question-video-player">
                  <div class="video-js">
                    <video src="https://cdn.example.com/clip.mp4#duration=74.2"></video>
                    <div class="vjs-control-bar">00:00 / 01:14</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="layout-reply-container">
            <div class="question-common-abs-reply">
              <div class="question-common-abs-scoop">
                <p>1. One <span class="fe-scoop"><input type="text" id="b1"></span></p>
                <p>2. Two <span class="fe-scoop"><input type="text" id="b2"></span></p>
                <p>3. Three <span class="fe-scoop"><input type="text" id="b3"></span></p>
                <p>4. Four <span class="fe-scoop"><input type="text" id="b4"></span></p>
              </div>
            </div>
          </div>
        </div>
      </div>
    `);

    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.FILL_IN);
    expect(questions[0].blank_count).toBe(4);
  });

  it('keeps VIDEO question signature stable across playback timer updates so waitForContentChange waits for Step 2', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-container">
        <div class="layout-progress-container"><div class="comp-question-progress"><div class="percent" style="width: 33.3333%;"></div></div></div>
        <div class="layout-direction-container">
          <div class="abs-direction"><div class="component-htmlview content"><p>Watch a video clip.</p></div></div>
        </div>
        <div class="layoutBody-container has-material">
          <div class="layout-material-container">
            <div class="text-material-wrapper"><p>Watch a video clip.</p></div>
            <div class="question-video-player">
              <div class="video-js">
                <video src="https://cdn.example.com/clip.mp4#duration=74.2"></video>
                <div class="vjs-control-bar" id="timer">00:00 / 01:14</div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <footer id="pc-foot"><div class="question-common-course-page"><a class="btn" id="next-step">下一题</a></div></footer>
    `);

    const parser = new V2QuestionParser({ win });
    const solveVideoQuestion = vi.fn(async () => {
      // Simulate live video.js timer text changing during playback
      doc.getElementById('timer')!.textContent = '01:14 / 01:14';
      return true;
    });
    let flipTicks = 0;
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask: vi.fn(async () => '1.T') },
      answerProvider: null,
      media: { solveVideoQuestion },
      sleepFn: async (ms) => {
        flipTicks += 1;
        await clock.sleepFn(ms);
        if (flipTicks === 2) {
          // Simulate React async render of Step 2 after 2 polling ticks
          doc.body.innerHTML = `
            <div class="layout-container">
              <div class="layout-progress-container"><div class="comp-question-progress"><div class="percent" style="width: 66.6667%;"></div></div></div>
              <div class="layoutBody-container has-material has-reply">
                <div class="layout-material-container"><div class="question-video-player"><video src="https://cdn.example.com/clip.mp4#duration=74.2"></video></div></div>
                <div class="layout-reply-container"><p>1. Check <span class="fe-scoop"><input type="text" id="s2-one"></span></p></div>
              </div>
            </div>
            <footer id="pc-foot"><div class="question-common-course-page"><a class="btn submit-btn" id="submit-step">提 交</a></div></footer>
          `;
          doc.getElementById('submit-step')!.addEventListener('click', (event) => {
            (event.currentTarget as Element).remove();
          });
        }
      },
      now: clock.now,
    });

    expect(parser.parseAll(doc)[0].q_type).toBe(QuestionType.VIDEO);
    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 5000,
      pageChangePollMs: 100,
    });

    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(2);
    expect(solveVideoQuestion).toHaveBeenCalledTimes(1);
    expect(textInputValue(doc.getElementById('s2-one'))).toBe('T');
  });

  it('parses CSS-module pclayout + ucp-video-box + questions--question-* + scoopFill_textarea', () => {
    const { win, doc } = createWindow(`
      <div class="pclayout--direction-con-123">
        <div class="pclayout--directionPanel-456">
          <p>Watch the video and write down its general idea.</p>
        </div>
      </div>
      <div class="pclayout--main-lr-ucaVP">
        <div class="undefined left">
          <div class="ucp-video-box">
            <div class="video-js"><video class="vjs-tech" src="https://cdn.example.com/podcast.mp4"></video></div>
          </div>
        </div>
        <div id="mainLrRight" class="undefined right">
          <div class="questions--question-123">
            <div class="questions--question-title">Write down your answer here.</div>
            <div class="scoopFill_textarea"><textarea placeholder="请输入..."></textarea></div>
          </div>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.TEXT);
    expect(questions[0].text).toContain('Write down your answer here.');
    expect(questions[0].directions).toContain('write down its general idea');
  });

  it('parses CSS-Module fill-blank--bc-input-DelG1 blanks alongside video in pclayout--main-lr', () => {
    const { win, doc } = createWindow(`
      <div class="pclayout--direction-con-123">
        <div class="pclayout--directionPanel-456">
          <p>Read the paragraph. Then watch Part 1 of the podcast and fill in the blanks with the words that Hina uses.</p>
        </div>
      </div>
      <div class="pclayout--main-lr-ucaVP">
        <div class="undefined left">
          <div class="ucp-video-box">
            <div class="video-js"><video class="vjs-tech" src="https://cdn.example.com/part1.mp4"></video></div>
          </div>
        </div>
        <div id="mainLrRight" class="undefined right">
          <div class="questions">
            <div class="questions--fillScoopWrap-2r_Gl">
              <p>I have a 1)<span class="scoopComponent"><div class="fill-blank--question-item-2hB8C"><span class="fill-blank--question-item-float-3rVQV"><input type="text" class="fill-blank--bc-input-DelG1" value=""></span></div></span> social life. I go out with 2)<span class="scoopComponent"><div class="fill-blank--question-item-2hB8C"><span class="fill-blank--question-item-float-3rVQV"><input type="text" class="fill-blank--bc-input-DelG1" value=""></span></div></span>.</p>
            </div>
          </div>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.LISTENING_FILL_IN);
    expect(questions[0].inputs).toHaveLength(2);
    expect(questions[0].blank_count).toBe(2);
  });

  it('transcribes hidden 0x0 <audio> in CSS-Module audio-material--audio-material-* listening pages', async () => {
    const { win, doc } = createWindow(`
      <div class="audio-material--audio-material-1dLae">
        <div class="audio--audio-player-2_c6b"></div>
      </div>
      <audio src="https://ucontent.cdn.unipus.cn/interview.mp3#duration=117.0"></audio>
      <div class="fill-blank--question-item-2hB8C"><input type="text" class="fill-blank--bc-input-DelG1"></div>
    `);
    const audio = doc.querySelector('audio')!;
    Object.defineProperty(win, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(win, 'innerHeight', { value: 800, configurable: true });
    audio.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const transcribe = vi.fn(async () => 'Baruti was born in 1962.');
    const addAudioTranscriptIfNew = vi.fn(() => true);
    const ok = await preprocessAudioTranscriptIfNeeded({
      doc,
      win,
      aiClient: { addAudioTranscriptIfNew, materialMessages: [] as unknown[] },
      transcriber: { enabled: true, transcribe },
    });
    expect(ok).toBe(true);
    expect(transcribe).toHaveBeenCalledWith('https://ucontent.cdn.unipus.cn/interview.mp3', 'en');
    expect(addAudioTranscriptIfNew).toHaveBeenCalled();
  });

  it('parses CSS-Module questions--questionDefault-* with ul.single-choice--options-* radio choices', () => {
    const { win, doc } = createWindow(`
      <div class="pclayout--main-top-xcg9I">
        <div class="questions--combinationWrap-2HUEr">
          <div class="questions--questionDefault-2XLzl">
            <div class="questions--questionDefault-2XLzl undefined">
              <div>1.</div>
              <ul class="single-choice--options-29v2W">
                <li><label class="clearfix"><input type="radio" name="q1"> A. In a bar.</label></li>
                <li><label class="clearfix"><input type="radio" name="q1"> B. At home.</label></li>
                <li><label class="clearfix"><input type="radio" name="q1"> C. In the office.</label></li>
                <li><label class="clearfix"><input type="radio" name="q1"> D. At a cinema.</label></li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.SINGLE_CHOICE);
    expect(questions[0].options).toHaveLength(4);
    expect(questions[0].options?.[0]?.text).toContain('In a bar.');
  });

  it('recognizes CSS-Module pclayout display pages as nonAnswerContainers instead of empty', () => {
    const { win, doc } = createWindow(`
      <div class="pclayout--flowLayoutScroll-1kc7C">
        <div class="pclayout--main-top-xcg9I">
          <div class="html-view">In this unit, you will learn how to talk about the past.</div>
        </div>
      </div>
    `);
    const probe = new V2QuestionParser({ win }).pageNeedsAnswer(doc);
    expect(probe.needsAnswer).toBe(false);
    expect(probe.nonAnswerContainers).toBeGreaterThan(0);
  });

  it('does not hang indefinitely when video STT hangs past sttWaitTimeoutMs', async () => {
    const { win, doc } = createWindow(`
      <div class="ucp-video-box"><video src="https://cdn.test/video.mp4"></video></div>
    `);
    const video = doc.querySelector('video') as HTMLVideoElement;
    let ended = false;
    Object.defineProperty(video, 'ended', { get: () => ended });
    Object.defineProperty(video, 'duration', { get: () => 5 });
    Object.defineProperty(video, 'currentTime', { get: () => (ended ? 5 : 2), set: () => {} });
    video.play = vi.fn(async () => { ended = true; });
    const clock = fakeClock();
    const res = await solveVideoQuestion(
      { number: 1, text: 'Watch', q_type: QuestionType.VIDEO, element: doc.body },
      {
        doc,
        win,
        aiClient: { enabled: true, ask: vi.fn(async () => 'ok') },
        transcriber: { enabled: true, transcribe: vi.fn(() => new Promise<string>(() => {})) },
        sttWaitTimeoutMs: 50,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
      },
    );
    expect(res).toBe(true);
  });

  it('parses and checks unchecked exit-ticket-pc Check & check rows', async () => {
    const { win, doc } = createWindow(`
      <div data-btntype="exitTicket">
        <div class="exit-ticket-pc--checked-div-1"><div style="cursor: pointer;">Row 1</div></div>
        <div class="exit-ticket-pc--checked-div-2"><div style="cursor: auto;">Row 2</div></div>
      </div>
    `);
    const clicked: string[] = [];
    for (const el of doc.querySelectorAll('[class*="exit-ticket-pc--checked-div"] > div')) {
      el.addEventListener('click', (e) => clicked.push((e.currentTarget as Element).textContent ?? ''));
    }
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.SELF_CHECK);
    const ok = await new V2AnswerExecutor({ doc, win }).execute(questions[0], '');
    expect(ok).toBe(true);
    expect(clicked).toEqual(['Row 1']);
  });

  it('keeps clicking Next across all 8 flashcards even when question.element re-mounts', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container" id="mount">
        <div class="vocaluarContaner"><div class="voc-card">1/8 urge</div><button class="btn">Next</button></div>
      </div>
    `);
    let card = 1;
    const attach = () => {
      doc.querySelector('button')?.addEventListener('click', () => {
        card += 1;
        const mount = doc.getElementById('mount')!;
        mount.innerHTML =
          card < 8
            ? `<div class="vocaluarContaner"><div class="voc-card">${card}/8 word${card}</div><button class="btn">Next</button></div>`
            : `<div class="vocaluarContaner"><div class="voc-card">8/8 word8</div></div>`;
        attach();
      });
    };
    attach();
    const q = new V2QuestionParser({ win }).parseAll(doc)[0];
    const ok = await new V2AnswerExecutor({
      doc,
      win,
      flashcardStartDelayMs: 0,
      flashcardStepDelayMs: 0,
    }).execute(q, '');
    expect(ok).toBe(true);
    expect(card).toBe(8);
  });

  it('parses and writes contenteditable TEXT answer end-to-end with readback verification', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="question-inputbox">
          <div class="question-inputbox-header">1. Explain the main idea.</div>
          <div class="rich-editor" contenteditable="true" id="ce-box"></div>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.TEXT);

    const events: string[] = [];
    const box = doc.getElementById('ce-box')!;
    box.addEventListener('input', () => events.push('input'));
    box.addEventListener('blur', () => events.push('blur'));

    const ok = await new V2AnswerExecutor({ doc, win }).execute(
      questions[0],
      'The passage highlights cultural heritage.',
    );
    expect(ok).toBe(true);
    expect(box.textContent).toBe('The passage highlights cultural heritage.');
    expect(events).toContain('input');
    expect(events).toContain('blur');
  });
  it('skips async-rendered page that shows 首次提交时间 after readyTimeoutMs polling', async () => {
    const { win, doc } = createWindow('<div id="app"></div>');
    let polls = 0;
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      answerProvider: null,
      sleepFn: async () => {
        polls += 1;
        if (polls === 2) {
          doc.body.innerHTML = `
            <div class="layoutBody-container">
              <div class="question-inputbox">
                <div class="question-inputbox-header">Write down your answer here.</div>
                <textarea></textarea>
              </div>
            </div>
            <div class="submit-bar-pc--container-1nNVp">
              <div class="submit-bar-pc--submit-info-2G09K">
                <p class="objective-report-info-pc--report-info-obj-2iNVX">首次提交时间：12-06 15:17:30</p>
              </div>
            </div>
          `;
        }
      },
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 2000 });
    expect(result.outcome).toBe('already_done');
  });

  it('advances across .headerbar ul.TabsBox a.topTab tabs after completing a pure video tab', async () => {
    const { win, doc } = createWindow(`
      <div class="headerbar">
        <ul class="TabsBox">
          <li class="active"><span><a class="topTab" id="tab1">Get the skills</a></span></li>
          <li class="default"><span><a class="topTab" id="tab2">Use the skills</a></span></li>
        </ul>
      </div>
      <div id="content">
        <div class="layoutBody-container"><div class="question-video-player"><video src="https://cdn.example.com/skills.mp4"></video></div></div>
      </div>
    `);
    const video = doc.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { value: 1, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 1, writable: true, configurable: true });
    Object.defineProperty(video, 'ended', { value: true, configurable: true });
    video.play = vi.fn(async () => undefined);
    doc.querySelector('#tab2')!.addEventListener('click', () => {
      const lis = doc.querySelectorAll('.headerbar ul.TabsBox > li');
      lis[0].className = 'default';
      lis[1].className = 'active';
      doc.querySelector('#content')!.innerHTML = `
        <div class="layoutBody-container">
          <div class="question-inputbox">
            <div class="question-inputbox-header">Write down your answer here.</div>
            <textarea></textarea>
          </div>
        </div>
      `;
    });
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm', auto_submit: false }),
      win,
      aiClient: {
        enabled: true,
        ask: vi.fn(async () => 'Sample answer.'),
      } as unknown as NonNullable<ConstructorParameters<typeof TaskOrchestrator>[0]>['aiClient'],
      answerProvider: null,
      media: { solveVideoQuestion: vi.fn(async () => true) },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, pageChangeTimeoutMs: 500, pageChangePollMs: 10 });
    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(2);
    expect((doc.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Sample answer.');
  });

  it('advances to remaining circleTabsBox discompelet subpages before switching headerbar topTab', async () => {
    const { win, doc } = createWindow(`
      <div class="headerbar">
        <ul class="TabsBox">
          <li class="active"><span><a class="topTab" id="tab1">Use the skills</a></span></li>
          <li class="default"><span><a class="topTab" id="tab2">Think and speak</a></span></li>
        </ul>
      </div>
      <div class="circleTabsBox">
        <a class="selected discompelet" id="c1">1</a>
        <a class="discompelet" id="c2">2</a>
      </div>
      <div id="content">
        <div class="layoutBody-container">
          <div class="question-inputbox">
            <div class="question-inputbox-header">Q1</div>
            <textarea id="ta1"></textarea>
          </div>
        </div>
      </div>
    `);
    const visited: string[] = [];
    doc.querySelector('#c2')!.addEventListener('click', () => {
      visited.push('c2');
      doc.querySelector('#c1')!.className = 'compelet';
      doc.querySelector('#c2')!.className = 'selected discompelet';
      doc.querySelector('#content')!.innerHTML = `
        <div class="layoutBody-container">
          <div class="question-inputbox">
            <div class="question-inputbox-header">Q2</div>
            <textarea id="ta2"></textarea>
          </div>
        </div>
      `;
    });
    doc.querySelector('#tab2')!.addEventListener('click', () => {
      visited.push('tab2');
      const lis = doc.querySelectorAll('.headerbar ul.TabsBox > li');
      lis[0].className = 'default';
      lis[1].className = 'active';
      doc.querySelector('.circleTabsBox')!.innerHTML = '';
      doc.querySelector('#content')!.innerHTML = `
        <div class="layoutBody-container">
          <div class="question-inputbox">
            <div class="question-inputbox-header">Q3</div>
            <textarea id="ta3"></textarea>
          </div>
        </div>
      `;
    });
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm', auto_submit: false }),
      win,
      aiClient: {
        enabled: true,
        ask: vi.fn(async () => 'Answer'),
      } as unknown as NonNullable<ConstructorParameters<typeof TaskOrchestrator>[0]>['aiClient'],
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, pageChangeTimeoutMs: 500, pageChangePollMs: 10 });
    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(3);
    expect(visited).toEqual(['c2', 'tab2']);
  });

  it('skips pure-display Learning objectives tab and advances to Quiz headerbar tab', async () => {
    const { win, doc } = createWindow(`
      <div class="headerbar">
        <ul class="TabsBox">
          <li class="active"><span><a class="topTab" id="tab1">Learning objectives</a></span></li>
          <li class="default"><span><a class="topTab" id="tab2">Quiz</a></span></li>
        </ul>
      </div>
      <div id="content">
        <div class="layoutBody-container">
          <div class="component-htmlview">In this unit, you will learn how to talk about the past.</div>
        </div>
      </div>
    `);
    doc.querySelector('#tab2')!.addEventListener('click', () => {
      const lis = doc.querySelectorAll('.headerbar ul.TabsBox > li');
      lis[0].className = 'default';
      lis[1].className = 'active';
      doc.querySelector('#content')!.innerHTML = `
        <div class="layoutBody-container">
          <div class="question-inputbox">
            <div class="question-inputbox-header">1. What kind of picture?</div>
            <textarea></textarea>
          </div>
        </div>
      `;
    });
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm', auto_submit: false }),
      win,
      aiClient: {
        enabled: true,
        ask: vi.fn(async () => 'Cliff painting'),
      } as unknown as NonNullable<ConstructorParameters<typeof TaskOrchestrator>[0]>['aiClient'],
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 100,
      pageChangeTimeoutMs: 500,
      pageChangePollMs: 10,
    });
    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(1);
    expect((doc.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Cliff painting');
  });

  it('waits for DOM signature change even if href changes immediately on header tab switch', async () => {
    const { win, doc } = createWindow(
      `
      <div class="headerbar">
        <ul class="TabsBox">
          <li class="active"><a class="topTab" href="javascript:void(0)">Words in context</a></li>
          <li class="default"><a class="topTab" href="javascript:void(0)" id="speaking-tab">Speaking</a></li>
        </ul>
      </div>
      <div id="main-top" class="pclayout--main-top-xcg9I">
        <div class="vocContainer"><div>1/9 New words</div><div>historical</div></div>
      </div>
      `,
      'https://ucontent.unipus.cn/_pc_default/pc.html#/unit1/words',
    );
    const parser = new V2QuestionParser({ win });
    const prevSig = generateQuestionsSignature(parser.parseAll(doc), doc);
    let ticks = 0;
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      answerProvider: null,
      now: clock.now,
      sleepFn: async (ms) => {
        ticks += 1;
        await clock.sleepFn(ms);
        if (ticks === 1) {
          win.history.replaceState({}, '', '#/unit1/speaking');
        }
        if (ticks === 2) {
          doc.getElementById('main-top')!.innerHTML = `
            <div class="layoutBody-container">
              <div class="question-common-abs-choice">
                <div class="ques-title">1. Role choice</div>
                <div class="option"><span class="caption">A</span><div class="content">Host</div></div>
                <div class="option"><span class="caption">B</span><div class="content">Mr. Li</div></div>
              </div>
            </div>
          `;
        }
      },
    });
    const changed = await orchestrator.waitForContentChange(doc, prevSig, 2000, 100);
    expect(changed).toBe(true);
    expect(ticks).toBeGreaterThanOrEqual(2);
    expect(generateQuestionsSignature(parser.parseAll(doc), doc)).not.toBe(prevSig);
  });

  it('keeps task incomplete (error) when next header tab click fails to change content on normal and self-submitting pages', async () => {
    for (const selfSubmitting of [false, true]) {
      const bodyHtml = selfSubmitting
        ? `<div class="layoutBody-container"><div class="vocContainer"><div class="voc-card">1/1 word</div></div></div>`
        : `<div class="layoutBody-container"><div class="question-common-abs-choice">
             <div class="ques-title">1. Q1</div>
             <div class="option" id="opt-a"><span class="caption">A</span><div class="content">Yes</div></div>
             <div class="option"><span class="caption">B</span><div class="content">No</div></div>
           </div></div>
           <footer id="pc-foot"><div class="question-common-course-page"><a class="btn submit-btn" id="submit-btn">提 交</a></div></footer>`;
      const { win, doc } = createWindow(`
        <div class="headerbar">
          <ul class="TabsBox">
            <li class="active"><a class="topTab" href="javascript:void(0)">Tab 1</a></li>
            <li class="default"><a class="topTab" href="javascript:void(0)" id="tab-2">Tab 2</a></li>
          </ul>
        </div>
        <div id="main-top">${bodyHtml}</div>
      `);
      doc.getElementById('opt-a')?.addEventListener('click', (e) => {
        (e.currentTarget as Element).classList.add('selected');
      });
      doc.getElementById('submit-btn')?.addEventListener('click', (e) => {
        (e.currentTarget as Element).remove();
      });
      const clock = fakeClock();
      const orchestrator = new TaskOrchestrator({
        config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
        win,
        aiClient: { enabled: true, ask: vi.fn(async () => 'A') },
        answerProvider: null,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
      });
      const result = await orchestrator.solveV2Task({
        doc,
        win,
        readyTimeoutMs: 0,
        pageChangeTimeoutMs: 20,
        pageChangePollMs: 5,
      });
      expect(result.outcome).toBe('error');
    }
  });
});

describe('v2 blank speaking module & multiline dialogue regressions', () => {
  it('strips multiline speaker labels, fills blank templates, and validates official scripts against non-speaking keys', () => {
    expect(hasBlankPlaceholder('A: _________ ! The food tastes great.')).toBe(true);
    expect(
      stripSpeakerAndScoreNoise(
        'Andy: How was the trip?\nJanet: It was wonderful!\nNote: Keep calm.',
      ),
    ).toBe('How was the trip? It was wonderful! Note: Keep calm.');
    expect(
      fillRecordBlankTemplate(
        'A: _________ ! The food actually tastes really good.',
        'What a pleasant surprise',
      ),
    ).toBe('What a pleasant surprise! The food actually tastes really good.');

    // 混排页文本题未消费官方答案 → 拒绝把游标消费给录音题
    expect(
      validateRecordOfficialScripts([['What a pleasant surprise']], 1, {
        hasTextQuestions: true,
        textUsedOfficial: false,
      }),
    ).toBeNull();
    // 客观字母 / 布尔 / 纯数字 → 拒绝当成口语朗读句
    expect(
      validateRecordOfficialScripts([['A'], ['B']], 2, {
        hasTextQuestions: false,
        textUsedOfficial: false,
      }),
    ).toBeNull();
    expect(
      validateRecordOfficialScripts([['T'], ['F']], 2, {
        hasTextQuestions: false,
        textUsedOfficial: false,
      }),
    ).toBeNull();
    // 合法口语短语/整句 → 放行
    expect(
      validateRecordOfficialScripts([['What a pleasant surprise'], ['Day in, day out']], 2, {
        hasTextQuestions: false,
        textUsedOfficial: false,
      }),
    ).toEqual(['What a pleasant surprise', 'Day in, day out']);
  });

  it('merges multiline oral practice dialogue without treating <u> stress marks as blanks', () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">
        <div class="component-htmlview">Directions: Read the conversation aloud and pay attention to pronunciation and stress.</div>
      </div>
      <div class="oral-paragraph-container" id="oral-u5">
        <div class="component-htmlview"><p>Andy: Did you turn <u>off</u> the light?</p></div>
        <div class="component-htmlview"><p>Janet: Yes, it is a piece <u>of</u> cake.</p></div>
        <div class="record-button-group"><button class="button-record">录音</button></div>
      </div>
    `);
    const parser = new V2QuestionParser({ win });
    const parsed = parser.parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].q_type).toBe(QuestionType.RECORD);
    expect(parsed[0].needs_speech_script).toBe(false);
    const raw = String(parsed[0].record_items?.[0]?.text ?? '');
    expect(raw).not.toContain('____');
    expect(stripSpeakerAndScoreNoise(raw)).toBe(
      'Did you turn off the light? Yes, it is a piece of cake.',
    );
  });

  it('completes blank speaking via AI word bank and reuses synthesized TTS audio with 1.3s retry pad on low score', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">
        <div class="component-htmlview">Directions: Complete the short conversations with the expressions in the box.</div>
      </div>
      <div class="word-bank">What a pleasant surprise</div>
      <div class="oral-study-sentence" id="blank-row">
        <div class="component-htmlview">A: _________ ! The food actually tastes really good.</div>
        <div class="record-button-group"><button class="button-record" id="rec-btn">录音</button></div>
        <span class="score_layout" id="rec-score"></span>
      </div>
    `);
    const parser = new V2QuestionParser({ win });
    const parsed = parser.parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].needs_speech_script).toBe(true);

    const seenPads: number[] = [];
    let clicks = 0;
    const scoreEl = doc.getElementById('rec-score')!;
    doc.getElementById('rec-btn')!.addEventListener('click', () => {
      clicks += 1;
      // 首次录音得低分 45，换 1.3s 重试后得 92
      scoreEl.textContent = clicks === 1 ? '45' : '92';
    });
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [],
      loadAudioBytes: async (_bytes: unknown, pad: number) => {
        seenPads.push(pad);
        return { ok: true, dur: 1.0 + pad, srcDur: 1.0 };
      },
      arm(flag: boolean) {
        this.armed = flag;
        return { armed: flag, hasBuffer: true, calls: clicks, dur: 1.0, queued: 0 };
      },
      getState: () => ({ armed: mic.armed, hasBuffer: true, calls: clicks, dur: 1.0, queued: 0 }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    const spokenTexts: string[] = [];
    const synthSpy = vi.fn(async (text: string) => {
      spokenTexts.push(text);
      return new ArrayBuffer(16);
    });
    const aiAsk = vi.fn(async () => '1. What a pleasant surprise! The food actually tastes really good.');
    const clock = fakeClock();
    const outcome = await solveRecordQuestion(parsed[0], {
      win,
      doc,
      aiClient: { enabled: true, ask: aiAsk },
      synthesizer: { synthesize: synthSpy },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
      recordFinishTimeoutMs: 200,
    });
    expect(outcome).toBe('done');
    expect(spokenTexts).toEqual(['What a pleasant surprise! The food actually tastes really good.']);
    // 低分重试必须复用已合成音频，不重复调用 TTS
    expect(synthSpy).toHaveBeenCalledTimes(1);
    expect(seenPads).toEqual([0.8, 1.3]);
  });

  it('does not consume single-choice official answers as speaking scripts on mixed pages', async () => {
    const { win, doc } = createWindow(`
      <div class="question-common-abs-choice" id="mixed-choice">
        <div class="ques-title">Pick A</div>
        <div class="option" data-option-value="A">A. Alpha</div>
        <div class="option" data-option-value="B">B. Beta</div>
      </div>
      <div class="oral-study-sentence" id="mixed-record">
        <div class="component-htmlview">Hello world from the campus.</div>
        <div class="record-button-group"><button class="button-record" id="mixed-rec">录音</button></div>
      </div>
    `);
    for (const opt of doc.querySelectorAll('.option')) {
      opt.addEventListener('click', () => opt.classList.add('selected'));
    }

    const receivedScripts: Array<readonly string[] | undefined> = [];
    const consumeSpy = vi.fn();
    const orchestrator = new TaskOrchestrator({
      config: { ...DEFAULT_CONFIG, auto_submit: false },
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: {
        enabled: true,
        active: true,
        prepare: async () => true,
        // 故意让文本题不命中官方答案（返回 null），而 peekAligned 返回单选字母 'A'
        answersFor: () => null,
        peekAligned: (count) => (count === 1 ? [0, [['A']]] : null),
        consume: consumeSpy,
      },
      media: {
        solveRecordQuestion: async (_q, deps) => {
          receivedScripts.push(deps?.officialScripts);
          return 'done';
        },
      },
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });

    const res = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      autoSubmit: false,
    });
    expect(res.outcome).toBe('done');
    expect(receivedScripts).toEqual([undefined]);
    expect(consumeSpy).not.toHaveBeenCalled();
  });

  it('skips speaking prep (no AI batch completion, no answer consumption) when skip_record_mode=all on mixed and pure-record pages', async () => {
    const mixedHtml = `
      <div class="word-bank">What a pleasant surprise / Day in, day out</div>
      <div class="question-common-abs-choice" id="skip-mixed-choice">
        <div class="ques-title">Pick A</div>
        <div class="option" data-option-value="A">A. Alpha</div>
        <div class="option" data-option-value="B">B. Beta</div>
      </div>
      <div class="oral-study-sentence" id="skip-blank-1">
        <div class="component-htmlview">A: _________ ! The food tastes great.</div>
        <div class="record-button-group"><button class="button-record">录音</button></div>
      </div>
      <div class="oral-study-sentence" id="skip-blank-2">
        <div class="component-htmlview">B: _________ , we work hard together.</div>
        <div class="record-button-group"><button class="button-record">录音</button></div>
      </div>
    `;
    const buildMixedParser = (win: Window & typeof globalThis, doc: Document): V2QuestionParser => {
      const realParser = new V2QuestionParser({ win });
      const choiceQs = realParser.parseContainer(doc.getElementById('skip-mixed-choice')!);
      const recordQ1 = realParser.parseContainer(doc.getElementById('skip-blank-1')!);
      const recordQ2 = realParser.parseContainer(doc.getElementById('skip-blank-2')!);
      const combined = [...choiceQs, ...recordQ1, ...recordQ2].map((q, idx) => ({
        ...q,
        number: idx + 1,
      }));
      expect(combined).toHaveLength(3);
      expect(combined[0].q_type).toBe(QuestionType.SINGLE_CHOICE);
      expect(combined[1].q_type).toBe(QuestionType.RECORD);
      expect(combined[2].q_type).toBe(QuestionType.RECORD);
      return {
        incomplete: false,
        parseAll: () => combined,
        isSubmittedAnalysisView: () => false,
        isAttachmentUploadQuestion: () => false,
        pageNeedsAnswer: () => ({ needsAnswer: true, nonAnswerContainers: 0 }),
      } as unknown as V2QuestionParser;
    };

    // 场景 1：混排页 + skip_record_mode='all' + 官方答案含文字题(0)与后续两句口语(1)
    // 断言文字题正常作答且仅消费索引 0，绝不为被跳过的录音题消费答案或调用 AI
    {
      const { win, doc } = createWindow(mixedHtml);
      for (const opt of doc.querySelectorAll('.option')) {
        opt.addEventListener('click', () => opt.classList.add('selected'));
      }
      const askSpy = vi.fn(async () => '1. What a pleasant surprise\n2. Day in, day out');
      const peekSpy = vi.fn((count: number): [number, string[][]] | null => {
        if (count === 1) return [0, [['A']]];
        if (count === 2) return [1, [['What a pleasant surprise'], ['Day in, day out']]];
        return null;
      });
      const consumeSpy = vi.fn();
      const recordSpy = vi.fn(async () => 'done' as const);
      const orchestrator = new TaskOrchestrator({
        config: { ...DEFAULT_CONFIG, auto_submit: false, skip_record_mode: 'all' },
        win,
        doc,
        v2Parser: buildMixedParser(win, doc),
        aiClient: { enabled: true, ask: askSpy },
        answerProvider: {
          enabled: true,
          active: true,
          prepare: async () => true,
          answersFor: (_groupIdx, childCount) => (childCount === 1 ? [0, [['A']]] : null),
          peekAligned: peekSpy,
          consume: consumeSpy,
        },
        media: { solveRecordQuestion: recordSpy },
        sleepFn: async () => undefined,
        now: () => Date.now(),
      });

      const res = await orchestrator.solveV2Task({
        doc,
        win,
        readyTimeoutMs: 0,
        autoSubmit: false,
      });
      expect(res.outcome).toBe('done');
      expect(res.answered).toBe(1);
      expect(doc.querySelector('[data-option-value="A"]')!.classList.contains('selected')).toBe(true);
      expect(peekSpy).toHaveBeenCalledTimes(1);
      expect(peekSpy).toHaveBeenCalledWith(1);
      expect(consumeSpy).toHaveBeenCalledTimes(1);
      expect(consumeSpy).toHaveBeenCalledWith(0);
      expect(askSpy).not.toHaveBeenCalled();
      expect(recordSpy).not.toHaveBeenCalled();
    }

    // 场景 2：混排页 + skip_record_mode='all' + 无官方答案，文字题正常走 AI，但口语批量补全绝不调用 AI
    {
      const { win, doc } = createWindow(mixedHtml);
      for (const opt of doc.querySelectorAll('.option')) {
        opt.addEventListener('click', () => opt.classList.add('selected'));
      }
      const prompts: string[] = [];
      const askSpy = vi.fn(async (prompt: string) => {
        prompts.push(prompt);
        return 'A';
      });
      const recordSpy = vi.fn(async () => 'done' as const);
      const orchestrator = new TaskOrchestrator({
        config: { ...DEFAULT_CONFIG, auto_submit: false, skip_record_mode: 'all' },
        win,
        doc,
        v2Parser: buildMixedParser(win, doc),
        aiClient: { enabled: true, ask: askSpy },
        answerProvider: null,
        media: { solveRecordQuestion: recordSpy },
        sleepFn: async () => undefined,
        now: () => Date.now(),
      });

      const res = await orchestrator.solveV2Task({
        doc,
        win,
        readyTimeoutMs: 0,
        autoSubmit: false,
      });
      expect(res.outcome).toBe('done');
      expect(res.answered).toBe(1);
      expect(doc.querySelector('[data-option-value="A"]')!.classList.contains('selected')).toBe(true);
      expect(askSpy).toHaveBeenCalledTimes(1);
      expect(prompts[0]).toContain('Pick A');
      expect(prompts[0]).not.toContain('The food tastes great');
      expect(recordSpy).not.toHaveBeenCalled();
    }

    // 场景 3：纯多道挖空口语页 + skip_record_mode='all'，保持 skipped_record 且零 AI、零答案查询
    {
      const { win, doc } = createWindow(`
        <div class="word-bank">What a pleasant surprise / Day in, day out</div>
        <div class="oral-study-sentence" id="pure-blank-1">
          <div class="component-htmlview">A: _________ ! The food tastes great.</div>
          <div class="record-button-group"><button class="button-record">录音</button></div>
        </div>
        <div class="oral-study-sentence" id="pure-blank-2">
          <div class="component-htmlview">B: _________ , we work hard together.</div>
          <div class="record-button-group"><button class="button-record">录音</button></div>
        </div>
      `);
      const askSpy = vi.fn(async () => '1. What a pleasant surprise\n2. Day in, day out');
      const prepareSpy = vi.fn(async () => true);
      const peekSpy = vi.fn((): [number, string[][]] | null => [0, [['What a pleasant surprise'], ['Day in, day out']]]);
      const consumeSpy = vi.fn();
      const recordSpy = vi.fn(async () => 'done' as const);
      const orchestrator = new TaskOrchestrator({
        config: { ...DEFAULT_CONFIG, auto_submit: false, skip_record_mode: 'all' },
        win,
        doc,
        aiClient: { enabled: true, ask: askSpy },
        answerProvider: {
          enabled: true,
          active: true,
          prepare: prepareSpy,
          answersFor: () => null,
          peekAligned: peekSpy,
          consume: consumeSpy,
        },
        media: { solveRecordQuestion: recordSpy },
        sleepFn: async () => undefined,
        now: () => Date.now(),
      });

      const res = await orchestrator.solveV2Task({
        doc,
        win,
        readyTimeoutMs: 0,
        autoSubmit: false,
      });
      expect(res.outcome).toBe('skipped_record');
      expect(prepareSpy).not.toHaveBeenCalled();
      expect(peekSpy).not.toHaveBeenCalled();
      expect(consumeSpy).not.toHaveBeenCalled();
      expect(askSpy).not.toHaveBeenCalled();
      expect(recordSpy).not.toHaveBeenCalled();
    }
  });
});

describe('Everyday English · Oral practice 2 (dialog-follow) regressions', () => {
  const DIALOG_FOLLOW_HTML = `
    <div class="layout-direction-container">
      <div class="component-htmlview">Directions: Listen to the conversation and follow the speakers.</div>
    </div>
    <div class="layoutBody-container">
      <div class="dialog-follow-question-wrapper" id="df-wrapper">
        <div class="dialog-follow-question" id="df-a">
          <div class="dialog-follow-question-sentence">A: Would you like a cup of coffee?</div>
          <div class="question-audio audio-origin" title="https://cdn.unipus.cn/a-line.mp3"></div>
        </div>
        <div class="dialog-follow-question" id="df-b">
          <div class="dialog-follow-question-sentence">B: ____ .</div>
          <div class="record-button-group"><button class="record-icon button-record" id="df-btn"></button></div>
        </div>
      </div>
    </div>
  `;
  const B_LINE_URL = 'https://cdn.unipus.cn/b-line.mp3';

  function attachDialogFiber(
    button: Element,
    extra: Record<string, unknown> = {},
    url = B_LINE_URL,
  ): void {
    (button as unknown as Record<string, unknown>)['__reactFiber$dialog'] = {
      memoizedProps: {
        type: 'dialog-follow',
        contents: [
          { control: 'audio', relevance: [{ control: 'before_record', path: 'https://cdn.unipus.cn/a-line.mp3' }] },
          {
            control: 'record',
            relevance: [
              { control: 'before_record', path: 'https://cdn.unipus.cn/a-line.mp3' },
              { control: 'after_record', path: url },
            ],
          },
        ],
        ...extra,
      },
    };
  }

  it('parses the dialog-follow wrapper with both speakers and the B-line Fiber audio', () => {
    const { win, doc } = createWindow(DIALOG_FOLLOW_HTML);
    const button = doc.getElementById('df-btn')!;
    attachDialogFiber(button);
    expect(extractFiberRecordAudioUrl(button, doc.getElementById('df-b')!)).toBe(B_LINE_URL);

    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    expect(parsed).toHaveLength(1);
    const question = parsed[0];
    expect(question.q_type).toBe(QuestionType.RECORD);
    // 容器必须是整题 wrapper，而不是单个 `.record-button-group`
    expect(question.element?.getAttribute('id')).toBe('df-wrapper');
    const item = question.record_items?.[0];
    expect(item).toBeTruthy();
    // 不能把 A 角色的 `.question-audio.audio-origin` 当成 B 行的原声
    expect(item?.url).toBe(B_LINE_URL);
    expect(String(item?.url ?? '')).not.toContain('a-line');
    // 上下文必须同时包含 A / B 两句（B 行只剩挖空也要保留整段对话）
    expect(String(item?.context ?? '')).toContain('A: Would you like a cup of coffee?');
    expect(String(item?.context ?? '')).toContain('B:');
    // 已有官方 Fiber 原声 → 不需要 AI 写稿
    expect(question.needs_speech_script).toBe(false);
  });

  it('solves dialog-follow from the Fiber audio without TTS/AI and never re-clicks an idle mic', async () => {
    // 变体 1：DOM 空闲麦克风图标（进度环 0 进度 + 麦克风 path）
    // 变体 2：DOM 看起来仍在录音，但 Fiber 明确 isRecording: false
    const variants: Array<{ label: string; extra: Record<string, unknown>; svg: string }> = [
      {
        label: 'idle-ring',
        extra: {},
        svg:
          '<svg viewBox="0 0 24 24">' +
          '<path d="M12 2a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3z"></path>' +
          '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" ' +
          'stroke-dasharray="2814.867,2814.867" stroke-dashoffset="0"></circle>' +
          '</svg>',
      },
      {
        label: 'fiber-not-recording',
        extra: { isRecording: false },
        svg: '<svg><circle stroke-dasharray="100" /></svg>',
      },
    ];
    for (const variant of variants) {
      const { win, doc } = createWindow(DIALOG_FOLLOW_HTML);
      const button = doc.getElementById('df-btn')!;
      attachDialogFiber(button, variant.extra);
      const question = new V2QuestionParser({ win }).parseAll(doc)[0];
      expect(question.record_items?.[0]?.url).toBe(B_LINE_URL);
      expect(question.needs_speech_script).toBe(false);

      (win as unknown as { __ucRec: unknown }).__ucRec = fakeVirtualMic(1.2);
      let clicks = 0;
      button.addEventListener('click', () => {
        clicks += 1;
        // 录音立即自动结束：UI 回到空闲麦克风，并出现已上传样音
        button.innerHTML = variant.svg;
        const audio = doc.createElement('audio');
        audio.setAttribute('src', 'https://cdn.unipus.cn/uploaded-line.mp3');
        button.parentElement!.appendChild(audio);
      });
      const fetched: string[] = [];
      const clock = fakeClock();
      const outcome = await solveRecordQuestion(question, {
        win,
        config: baseConfig(),
        aiClient: null,
        synthesizer: undefined,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
        recordFinishTimeoutMs: 2000,
        fetchAudio: async (url) => {
          fetched.push(url);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      });
      expect(outcome, variant.label).toBe('done');
      expect(fetched, variant.label).toEqual([B_LINE_URL]);
      expect(clicks, variant.label).toBe(1);
    }
  });

  it('extractFiberReferenceText reads dialog-follow recordConfig.text and rule.text', () => {
    const configWindow = createWindow(`
      <div class="dialog-follow-question-wrapper">
        <div class="record-button-group"><button class="record-icon button-record" id="cfg-btn"></button></div>
      </div>
    `);
    const configButton = configWindow.doc.getElementById('cfg-btn')!;
    (configButton as unknown as Record<string, unknown>)['__reactFiber$cfg'] = {
      memoizedProps: { recordConfig: { text: 'Could I have a flat white, please?' } },
    };
    expect(
      extractFiberReferenceText(
        configButton,
        configWindow.doc.querySelector('.record-button-group')!,
      ),
    ).toBe('Could I have a flat white, please?');

    const ruleWindow = createWindow(`
      <div class="dialog-follow-question-wrapper">
        <div class="record-button-group"><button class="record-icon button-record" id="rule-btn"></button></div>
      </div>
    `);
    const ruleButton = ruleWindow.doc.getElementById('rule-btn')!;
    (ruleButton as unknown as Record<string, unknown>)['__reactFiber$rule'] = {
      memoizedProps: { rule: { text: "I'd like to book a table for two." } },
    };
    expect(
      extractFiberReferenceText(
        ruleButton,
        ruleWindow.doc.querySelector('.record-button-group')!,
      ),
    ).toBe("I'd like to book a table for two.");
  });
});

describe('v2 role-play module regressions', () => {
  it('parses an unselected Step-1 role-play container with a role_play placeholder item', () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper">
          <div class="role-list">
            <label class="label">A. Anna</label>
            <label class="label">B. Ben</label>
          </div>
        </div>
      </div>
    `);
    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].q_type).toBe(QuestionType.RECORD);
    expect(parsed[0].needs_speech_script).toBe(false);
    expect(parsed[0].record_items).toHaveLength(1);
    expect(parsed[0].record_items?.[0].role_play).toBe(true);
  });

  it('supports object role.name and fails closed (returns []) when target role does not match', () => {
    const { doc } = createWindow(`<div class="role-play-wrapper" id="rp-root"></div>`);
    const root = doc.getElementById('rp-root')!;
    Object.defineProperty(root, '__reactFiber$rp', {
      enumerable: true,
      configurable: true,
      value: {
        memoizedProps: {
          question: {
            children: [
              {
                role: { name: 'Anna' },
                contents: [{ type: 1, path: 'https://cdn.example/anna-1.mp3' }],
              },
              {
                role: { name: 'Ben' },
                contents: [{ type: 1, path: 'https://cdn.example/ben-1.mp3' }],
              },
            ],
          },
        },
        return: null,
      },
    });
    expect(roleChildLabel({ role: { name: 'Anna' } })).toBe('Anna');
    expect(rolePlayAudioUrls(root, 'Anna')).toEqual(['https://cdn.example/anna-1.mp3']);

    // 角色名不匹配必须 fail-closed 返回空数组并打告警，绝不兜底播放所有角色
    const logs: string[] = [];
    expect(rolePlayAudioUrls(root, 'Charlie', { log: (m) => logs.push(m) })).toEqual([]);
    expect(logs.some((m) => m.includes('拒绝兜底播放全部角色'))).toBe(true);
  });

  it('finishes role-play once all lines are scored even if virtual mic queue still has an unconsumed entry', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper" id="rp-wrap">
          <div class="role-list"><label class="label">A. Anna</label></div>
          <div class="role-reply">
            <div class="record-seat" id="rp-seat">开始</div>
            <div class="list-item-review">
              <span class="role">Anna</span>
              <span class="score hide" id="rp-score-1"></span>
            </div>
          </div>
        </div>
      </div>
    `);
    const wrap = doc.getElementById('rp-wrap')!;
    Object.defineProperty(wrap, '__reactFiber$rp2', {
      enumerable: true,
      configurable: true,
      value: {
        memoizedProps: {
          question: {
            children: [
              {
                role: { name: 'Anna' },
                config: { recordTime: 5000 },
                contents: [{ type: 1, path: 'https://cdn.example/anna-only.mp3' }],
              },
            ],
          },
        },
        return: null,
      },
    });
    const scoreEl = doc.getElementById('rp-score-1')!;
    doc.getElementById('rp-seat')!.addEventListener('click', () => {
      scoreEl.classList.remove('hide');
      scoreEl.textContent = '95';
    });
    const mic = {
      armed: false,
      calls: 0,
      dur: 1,
      srcDur: 1,
      pad: 0.8,
      maxDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      pushRolePlayBuffers(bufs: AudioBuffer[]) {
        this.rolePlayQueue = [...bufs];
      },
      clearRolePlayQueue() {
        this.rolePlayQueue = [];
      },
      arm(flag: boolean) {
        this.armed = flag;
        return this.getState();
      },
      // 故意让 queued 保持为 1（模拟平台少触发一次 getUserMedia），验证不会死卡 90s
      getState: () => ({ armed: mic.armed, calls: 0, dur: 1, queued: 1 }),
      ctxOf: () => ({
        decodeAudioData: async () => ({
          duration: 1.0,
          sampleRate: 16000,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array(16000),
        }),
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    const clock = fakeClock();
    const ok = await solveRolePlay(
      {
        number: 1,
        text: '角色扮演',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: [{ role_play: true }],
      },
      {
        win,
        config: DEFAULT_CONFIG,
        fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
      },
    );
    expect(ok).toBe(true);
    expect(mic.armed).toBe(false);
    expect(mic.rolePlayQueue).toEqual([]);
  });

  it('refuses to queue unattributed multi-role audio when Fiber is absent, and never queues another role audio', async () => {
    // 场景 A：无 Fiber 且根容器内两个角色均有非回放 <audio[src]>，无行级 .role 归属
    // 即使调用方明确传入目标角色 Anna，也必须 fail-closed 保持未完成、绝不把 Ben 的音频入队
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper" id="rp-no-fiber">
          <div class="role-list">
            <label class="label">A. Anna</label>
            <label class="label">B. Ben</label>
          </div>
          <div class="role-reply">
            <button class="record-seat">开始</button>
            <audio src="https://cdn.example/anna-1.mp3"></audio>
            <audio src="https://cdn.example/ben-1.mp3"></audio>
          </div>
        </div>
      </div>
    `);
    const root = doc.getElementById('rp-no-fiber')!;
    const logs: string[] = [];
    expect(rolePlayAudioUrls(root, 'Anna', { log: (m) => logs.push(m) })).toEqual([]);
    expect(logs.some((m) => m.includes('拒绝盲扫排队'))).toBe(true);

    const fetched: string[] = [];
    const pushed: AudioBuffer[][] = [];
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0.8,
      maxDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      pushRolePlayBuffers(bufs: AudioBuffer[]) {
        pushed.push(bufs);
        this.rolePlayQueue.push(...bufs);
      },
      clearRolePlayQueue() {
        this.rolePlayQueue = [];
      },
      arm(flag: boolean) {
        this.armed = flag;
        return this.getState();
      },
      getState: () => ({ armed: mic.armed, calls: 0, dur: 0, queued: mic.rolePlayQueue.length }),
      ctxOf: () => ({
        decodeAudioData: async () => ({ duration: 1 } as AudioBuffer),
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    const ok = await solveRolePlay(
      {
        number: 1,
        text: '角色扮演',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: [{ role_play: true }],
      },
      {
        win,
        config: DEFAULT_CONFIG,
        fetchAudio: async (url) => {
          fetched.push(url);
          return new Uint8Array([1, 2, 3]).buffer;
        },
        sleepFn: async () => undefined,
      },
    );
    expect(ok).toBe(false);
    expect(fetched).toEqual([]);
    expect(pushed).toEqual([]);

    // 场景 B：无 Fiber 但每条音频都在带明确 .role 的 .list-item-review 行内时，仅返回目标角色音频，绝不含另一角色
    const { doc: attributedDoc } = createWindow(`
      <div class="role-play-wrapper" id="rp-attributed">
        <div class="role-reply">
          <div class="list-item-review">
            <span class="role">Anna</span>
            <audio src="https://cdn.example/anna-row.mp3"></audio>
          </div>
          <div class="list-item-review">
            <span class="role">Ben</span>
            <audio src="https://cdn.example/ben-row.mp3"></audio>
          </div>
        </div>
      </div>
    `);
    const attributedUrls = rolePlayAudioUrls(
      attributedDoc.getElementById('rp-attributed')!,
      'Anna',
    );
    expect(attributedUrls).toEqual(['https://cdn.example/anna-row.mp3']);
    expect(attributedUrls).not.toContain('https://cdn.example/ben-row.mp3');
  });

  it('fails closed without queuing when target role prefix matches multiple distinct role names', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper" id="rp-ambiguous">
          <div class="role-list">
            <label class="label">A. Ann</label>
            <label class="label">B. Ben</label>
          </div>
          <div class="role-reply">
            <button class="record-seat">开始</button>
            <div class="list-item-review">
              <span class="role">Ann</span>
              <span class="score hide"></span>
            </div>
          </div>
        </div>
      </div>
    `);
    const wrap = doc.getElementById('rp-ambiguous')!;
    Object.defineProperty(wrap, '__reactFiber$rpAmbig', {
      enumerable: true,
      configurable: true,
      value: {
        memoizedProps: {
          question: {
            children: [
              {
                role: { name: 'Anna' },
                contents: [{ type: 1, path: 'https://cdn.example/anna-line.mp3' }],
              },
              {
                role: { name: 'Anne' },
                contents: [{ type: 1, path: 'https://cdn.example/anne-line.mp3' }],
              },
            ],
          },
        },
        return: null,
      },
    });

    const logs: string[] = [];
    expect(rolePlayAudioUrls(wrap, 'Ann', { log: (m) => logs.push(m) })).toEqual([]);
    expect(logs.some((m) => m.includes('同时命中多个不同角色'))).toBe(true);

    const fetched: string[] = [];
    const pushed: AudioBuffer[][] = [];
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0.8,
      maxDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      pushRolePlayBuffers(bufs: AudioBuffer[]) {
        pushed.push(bufs);
        this.rolePlayQueue.push(...bufs);
      },
      clearRolePlayQueue() {
        this.rolePlayQueue = [];
      },
      arm(flag: boolean) {
        this.armed = flag;
        return this.getState();
      },
      getState: () => ({ armed: mic.armed, calls: 0, dur: 0, queued: mic.rolePlayQueue.length }),
      ctxOf: () => ({
        decodeAudioData: async () => ({ duration: 1 } as AudioBuffer),
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    const ok = await solveRolePlay(
      {
        number: 1,
        text: '角色扮演',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: [{ role_play: true }],
      },
      {
        win,
        config: DEFAULT_CONFIG,
        fetchAudio: async (url) => {
          fetched.push(url);
          return new Uint8Array([1, 2, 3]).buffer;
        },
        sleepFn: async () => undefined,
      },
    );
    expect(ok).toBe(false);
    expect(fetched).toEqual([]);
    expect(pushed).toEqual([]);
    expect(mic.rolePlayQueue).toEqual([]);
  });
  it('clicks utButtonStyle--toDoButton (开始做题) on v2 Unit test entry page and solves rendered questions', async () => {
    const { win, doc } = createWindow(`
      <div id="main-top" class="pclayout--main-top-xcg9I"></div>
      <div class="main"><button id="start-ut" class="utButtonStyle--toDoButton-1S89L">开始做题</button></div>
    `);
    doc.getElementById('start-ut')!.addEventListener('click', () => {
      doc.getElementById('main-top')!.innerHTML = `
        <div class="layoutBody-container">
          <div class="question-common-abs-choice">
            <div class="ques-title">1. Unit test Q1</div>
            <div class="option" id="opt-a"><span class="caption">A</span><div class="content">Yes</div></div>
            <div class="option"><span class="caption">B</span><div class="content">No</div></div>
          </div>
        </div>
        <footer id="pc-foot"><div class="question-common-course-page"><a class="btn submit-btn" id="submit-ut">提 交</a></div></footer>
      `;
      doc.getElementById('start-ut')!.remove();
      doc.getElementById('opt-a')!.addEventListener('click', (e) => {
        (e.currentTarget as Element).classList.add('selected');
      });
      doc.getElementById('submit-ut')!.addEventListener('click', (e) => {
        (e.currentTarget as Element).remove();
      });
    });
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask: vi.fn(async () => 'A') },
      answerProvider: null,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });
    const res = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 1000 });
    expect(res.outcome).toBe('done');
    expect(res.pages).toBe(1);
    expect(doc.getElementById('opt-a')?.className).toContain('selected');
  });

  it('parses and solves uexercise iTest unit-test sections (radio choice + blankinput dictation) with audio transcription', async () => {
    const { win, doc } = createWindow(`
      <div id="all-content" class="content Question">
        <div class="itest-section">
          <div class="title">短对话2题</div>
          <dl class="itest-direction"><dt>Directions:</dt><dd class="text">Listen and choose.</dd></dl>
          <div class="itest-ques-set" questionid="20003435">
            <div class="itest-hear-reslist active"><span>["https://cdn.test/short1.mp3","15"]</span></div>
            <div class="itest-ques"><div class="itest-danxuan"><div class="css-danxuan row">
              <div class="option-head QuestionNu"><div class="nu"><b>1)</b></div></div>
              <div class="option hear-row"><label><input type="radio" name="q1" value="1" qindex="1"> A. Alpha</label></div>
              <div class="option hear-row"><label><input type="radio" name="q1" value="2" qindex="1"> B. Beta</label></div>
            </div></div></div>
          </div>
        </div>
        <div class="itest-section">
          <div class="title">长对话2题</div>
          <dl class="itest-direction"><dt>Directions:</dt><dd class="text">Listen to a long conversation.</dd></dl>
          <div class="itest-ques-set" questionid="20003440">
            <div class="itest-hear-reslist"><span>["https://cdn.test/long.mp3","15","https://cdn.test/question_num/question.mp3","https://cdn.test/long_q2.mp3","15","https://cdn.test/question_num/question.mp3","https://cdn.test/long_q3.mp3","15"]</span></div>
            <div class="itest-ques"><div class="itest-danxuan">
              <div class="css-danxuan row">
                <div class="option-head QuestionNu"><div class="nu"><b>2)</b></div></div>
                <div class="option hear-row"><label><input type="radio" name="q2" value="1" qindex="2"> A. One</label></div>
                <div class="option hear-row"><label><input type="radio" name="q2" value="2" qindex="2"> B. Two</label></div>
              </div>
              <div class="css-danxuan row">
                <div class="option-head QuestionNu"><div class="nu"><b>3)</b></div></div>
                <div class="option hear-row"><label><input type="radio" name="q3" value="1" qindex="3"> A. Three</label></div>
                <div class="option hear-row"><label><input type="radio" name="q3" value="2" qindex="3"> B. Four</label></div>
              </div>
            </div></div>
          </div>
        </div>
        <div class="itest-section">
          <div class="title">复合式听写</div>
          <dl class="itest-direction"><dt>Directions:</dt><dd class="text">Fill in the blanks.</dd></dl>
          <div class="itest-ques-set" questionid="20003442">
            <div class="itest-hear-reslist"><span>["https://cdn.test/dictation.mp3","15"]</span></div>
            <div class="itest-ques"><div class="itest-danxuan"><div class="css-danxuan row">
              <div class="option-head QuestionNu"><span>Hello <b>4)</b><input type="text" qindex="4" class="blankinput" value=""> <b>5)</b><input type="text" qindex="5" class="blankinput" value=""> <b>6)</b><input type="text" qindex="6" class="blankinput" value=""> <b>7)</b><input type="text" qindex="7" class="blankinput" value=""> <b>8)</b><input type="text" qindex="8" class="blankinput" value=""> <b>9)</b><input type="text" qindex="9" class="blankinput" value=""> <b>10)</b><input type="text" qindex="10" class="blankinput" value=""> <b>11)</b><input type="text" qindex="11" class="blankinput" value=""> <b>12)</b><input type="text" qindex="12" class="blankinput" value="">.</span></div>
            </div></div></div>
          </div>
        </div>
      </div>
      <div class="submit" id="submit-answer">提交</div>
    `);
    doc.getElementById('submit-answer')!.addEventListener('click', (e) => {
      (e.currentTarget as Element).remove();
    });
    const transcribedUrls: string[] = [];
    const clock = fakeClock();
    const ask = vi.fn(async (prompt: string) => {
      if (prompt.includes('Hello')) {
        return '1. w1\n2. w2\n3. w3\n4. w4\n5. w5\n6. w6\n7. w7\n8. w8\n9. w9';
      }
      return '1. B\n2. A\n3. B';
    });
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask },
      transcriber: {
        enabled: true,
        transcribe: vi.fn(async (url: string) => {
          transcribedUrls.push(url);
          return `transcript:${url.split('/').pop()}`;
        }),
      },
      answerProvider: null,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });
    const res = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(res.outcome).toBe('done');
    expect(transcribedUrls).toEqual([
      'https://cdn.test/short1.mp3',
      'https://cdn.test/long.mp3',
      'https://cdn.test/long_q2.mp3',
      'https://cdn.test/long_q3.mp3',
      'https://cdn.test/dictation.mp3',
    ]);
    expect((doc.querySelector('input[name="q1"][value="2"]') as HTMLInputElement).checked).toBe(true);
    expect((doc.querySelector('input[name="q2"][value="1"]') as HTMLInputElement).checked).toBe(true);
    expect((doc.querySelector('input[name="q3"][value="2"]') as HTMLInputElement).checked).toBe(true);
    const blanks = [...doc.querySelectorAll('input.blankinput')] as HTMLInputElement[];
    expect(blanks.map((b) => b.value)).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9']);
  });
});

// --------------------------------------------------------------------------- //
// v2 图片下拉去重、选中确认与图文混排回归
// --------------------------------------------------------------------------- //

describe('v2 image dropdown & mixed dropdown regressions', () => {
  it('嵌套 .scoop-select-wrapper + .ant-dropdown-trigger 不重复计数，且图片选项下拉能对齐官方字母答案并确认选中', async () => {
    const letters = ['C', 'D', 'A', 'F', 'D', 'E', 'A', 'B', 'A'];
    const speakerImgs = [
      'https://cdn.example.com/speaker-a.jpg',
      'https://cdn.example.com/speaker-b.jpg',
      'https://cdn.example.com/speaker-c.jpg',
      'https://cdn.example.com/speaker-d.jpg',
      'https://cdn.example.com/speaker-e.jpg',
      'https://cdn.example.com/speaker-f.jpg',
    ];
    const rowsHtml = letters
      .map(
        (_, idx) => `
          <tr>
            <td>Opinion ${idx + 1}</td>
            <td>
              <div class="scoop-select-wrapper" data-row="${idx}">
                <div class="ant-dropdown-trigger" role="combobox">
                  <span class="user-answer-text">点击选择</span>
                </div>
              </div>
            </td>
          </tr>
        `,
      )
      .join('');
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="question-common-abs-dropdown">
          <table><tbody>${rowsHtml}</tbody></table>
        </div>
      </div>
    `);

    const selectedByRow: string[] = Array(letters.length).fill('');
    let activePopup: HTMLElement | null = null;
    const wrappers = [...doc.querySelectorAll('.scoop-select-wrapper')];
    wrappers.forEach((wrapper, rowIndex) => {
      const triggerBtn = wrapper.querySelector('.ant-dropdown-trigger')!;
      const displayNode = wrapper.querySelector('.user-answer-text')!;
      triggerBtn.addEventListener('click', () => {
        if (activePopup) {
          activePopup.remove();
          activePopup = null;
          return;
        }
        const popup = doc.createElement('div');
        popup.className = 'ant-dropdown';
        const menu = doc.createElement('ul');
        menu.className = 'ant-dropdown-menu';
        speakerImgs.forEach((src, optIdx) => {
          const li = doc.createElement('li');
          li.className = 'ant-dropdown-menu-item';
          const img = doc.createElement('img');
          img.setAttribute('src', src);
          li.appendChild(img);
          li.addEventListener('click', () => {
            displayNode.innerHTML = `<img src="${src}" />`;
            selectedByRow[rowIndex] = String.fromCharCode(65 + optIdx);
            popup.remove();
            activePopup = null;
          });
          menu.appendChild(li);
        });
        popup.appendChild(menu);
        doc.body.appendChild(popup);
        activePopup = popup;
      });
    });

    const parser = new V2QuestionParser({ doc, win });
    const parsed = parser.parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].q_type).toBe(QuestionType.DROPDOWN_SELECT);
    expect(parsed[0].blank_count).toBe(9);
    expect(parsed[0].inputs).toHaveLength(9);

    const logs: string[] = [];
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      log: (msg) => logs.push(msg),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 500,
    });
    const formatted = letters.map((letter, idx) => `${idx + 1}.${letter}`).join('\n');
    const ok = await exec.execute(parsed[0], formatted);

    expect(ok).toBe(true);
    expect(selectedByRow).toEqual(letters);
    expect(logs.some((line) => line.includes('React onChange'))).toBe(false);
    wrappers.forEach((wrapper, idx) => {
      const expectedSrc = speakerImgs[letters[idx].charCodeAt(0) - 65];
      expect(wrapper.querySelector('img')?.getAttribute('src')).toBe(expectedSrc);
    });
  });

  it('忽略 .scoop-select-wrapper 内隐藏测宽 div 与嵌入式弹层中的候选 img，避免图片下拉误报未确认', async () => {
    const speakerImgs = [
      'https://cdn.example.com/speaker-a.png',
      'https://cdn.example.com/speaker-b.png',
      'https://cdn.example.com/speaker-c.png',
    ];
    const hiddenMeasureHtml = `<div style="display: inline-block; height: 0px; visibility: hidden; position: absolute; z-index: -9999;">${speakerImgs
      .map((src) => `<i><p><img src="${src}" /></p></i>`)
      .join('')}</div>`;
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="question-common-abs-scoop comp-scoop-reply comp-scoop-reply-dropdown-selection-overflow">
          <div class="item">
            <span class="fe-scoop" data-scoop-index="0">
              <span class="scoop-select-wrapper" id="w0">
                ${hiddenMeasureHtml}
                <span class="ant-dropdown-trigger user-answer empty">
                  <div class="component-htmlview user-answer-text">点击选择</div>
                </span>
              </span>
            </span>
          </div>
        </div>
      </div>
    `);
    const wrapper = doc.getElementById('w0')!;
    const trigger = wrapper.querySelector('.ant-dropdown-trigger')!;
    // 模拟平台：弹层挂在 wrapper 内，且点击选项后弹层保持渐隐/未立刻卸载
    trigger.addEventListener('click', () => {
      if (wrapper.querySelector('.ant-dropdown')) return;
      const popup = doc.createElement('div');
      popup.className = 'ant-dropdown scoop-select-dropdown';
      popup.innerHTML = `<ul class="ant-dropdown-menu">${speakerImgs
        .map(
          (src, idx) =>
            `<li class="ant-dropdown-menu-item select-option" data-idx="${idx}"><img src="${src}" /></li>`,
        )
        .join('')}</ul>`;
      popup.querySelectorAll('li.select-option').forEach((li, idx) => {
        li.addEventListener('click', () => {
          trigger.classList.remove('empty');
          trigger.classList.add('selected');
          const box = trigger.querySelector('.user-answer-text')!;
          box.innerHTML = `<p><img src="${speakerImgs[idx]}" /></p>`;
          // 刻意保留 popup 在 DOM 中，模拟动画未结束时必须靠 afterImgs !== beforeImgs 确认
        });
      });
      wrapper.appendChild(popup);
    });

    const parser = new V2QuestionParser({ doc, win });
    const parsed = parser.parseAll(doc);
    expect(parsed).toHaveLength(1);

    const exec = new V2AnswerExecutor({
      doc,
      win,
      sleepFn: async () => undefined,
      dropdownTimeoutMs: 500,
    });
    const ok = await exec.execute(parsed[0], 'C');
    expect(ok).toBe(true);
    expect(wrapper.querySelector('.user-answer-text img')?.getAttribute('src')).toBe(
      speakerImgs[2],
    );
  });

  it('图片下拉与文本下拉混排时，首个图片下拉无文本不会阻断后续文本下拉选项探测', () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="question-common-abs-dropdown">
          <div class="scoop-select-wrapper" id="img-dd">
            <div class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></div>
          </div>
          <div class="scoop-select-wrapper" id="txt-dd">
            <div class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></div>
          </div>
        </div>
      </div>
    `);

    let openPopup: HTMLElement | null = null;
    const attachMenu = (wrapperId: string, itemsHtml: string[]) => {
      const trigger = doc.querySelector(`#${wrapperId} .ant-dropdown-trigger`)!;
      trigger.addEventListener('click', () => {
        if (openPopup) {
          openPopup.remove();
          openPopup = null;
          return;
        }
        const popup = doc.createElement('div');
        popup.className = 'ant-dropdown';
        popup.innerHTML = `<ul class="ant-dropdown-menu">${itemsHtml
          .map((html) => `<li class="ant-dropdown-menu-item">${html}</li>`)
          .join('')}</ul>`;
        doc.body.appendChild(popup);
        openPopup = popup;
      });
    };
    attachMenu('img-dd', [
      '<img src="https://cdn.example.com/a.jpg" />',
      '<img src="https://cdn.example.com/b.jpg" />',
    ]);
    attachMenu('txt-dd', ['<span>Agree</span>', '<span>Disagree</span>']);

    const parser = new V2QuestionParser({ doc, win });
    const parsed = parser.parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].blank_count).toBe(2);
    expect(parsed[0].banked_blanks?.[0].options).toEqual([]);
    expect(parsed[0].banked_blanks?.[1].options).toEqual(['Agree', 'Disagree']);
  });

  it('下拉空 React onChange 为 no-op 且 UI 仍停留在「点击选择」时返回 false，禁止假成功', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="scoop-select-wrapper" id="w1">
          <div class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></div>
        </div>
      </div>
    `);
    const wrapper = doc.querySelector('#w1')!;
    (wrapper as unknown as Record<string, unknown>)['__reactFiber$noop'] = {
      memoizedProps: {
        options: [{ value: 'C', text: 'C' }],
        onChange: () => undefined,
      },
    };
    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.DROPDOWN_SELECT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [wrapper],
      banked_blanks: [{ options: [] }],
      blank_count: 1,
    };
    const logs: string[] = [];
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      log: (msg) => logs.push(msg),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 200,
    });

    const ok = await exec.execute(question, '1.C');
    expect(ok).toBe(false);
    expect(logs.some((line) => line.includes('React onChange 未改变占位文本'))).toBe(true);
  });

  it('图片下拉选 B 后控件实际展示图片 C 时，_pollSelected 必须返回 false', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="scoop-select-wrapper" id="img-wrong-w1">
          <div class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></div>
        </div>
      </div>
    `);
    const wrapper = doc.querySelector('#img-wrong-w1')!;
    const triggerBtn = wrapper.querySelector('.ant-dropdown-trigger')!;
    const display = wrapper.querySelector('.user-answer-text')!;
    triggerBtn.addEventListener('click', () => {
      const popup = doc.createElement('div');
      popup.className = 'ant-dropdown';
      popup.innerHTML =
        '<ul class="ant-dropdown-menu">' +
        '<li class="ant-dropdown-menu-item" id="opt-a"><img src="https://cdn.example.com/a.jpg" /></li>' +
        '<li class="ant-dropdown-menu-item" id="opt-b"><img src="https://cdn.example.com/b.jpg" /></li>' +
        '<li class="ant-dropdown-menu-item" id="opt-c"><img src="https://cdn.example.com/c.jpg" /></li>' +
        '</ul>';
      popup.querySelector('#opt-b')!.addEventListener('click', () => {
        // 故意渲染错误图片 C 并关闭弹层
        display.innerHTML = '<img src="https://cdn.example.com/c.jpg" />';
        popup.remove();
      });
      doc.body.appendChild(popup);
    });

    const question: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.DROPDOWN_SELECT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [wrapper],
      banked_blanks: [{ options: [] }],
      blank_count: 1,
    };
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 300,
    });
    const ok = await exec.execute(question, '1.B');
    expect(ok).toBe(false);
    expect(display.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/c.jpg');
  });

  it('同路径不同图片查询参数（/img?id=B 与 /img?id=C）选错必须返回 false，仅瞬态签名不同仍判匹配', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="scoop-select-wrapper" id="img-query-wrong">
          <div class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></div>
        </div>
        <div class="scoop-select-wrapper" id="img-query-signed">
          <div class="ant-dropdown-trigger"><span class="user-answer-text">点击选择</span></div>
        </div>
      </div>
    `);
    const wrongWrapper = doc.querySelector('#img-query-wrong')!;
    const wrongTrigger = wrongWrapper.querySelector('.ant-dropdown-trigger')!;
    const wrongDisplay = wrongWrapper.querySelector('.user-answer-text')!;
    wrongTrigger.addEventListener('click', () => {
      const popup = doc.createElement('div');
      popup.className = 'ant-dropdown';
      popup.innerHTML =
        '<ul class="ant-dropdown-menu">' +
        '<li class="ant-dropdown-menu-item" id="q-opt-a"><img src="/img?id=A" /></li>' +
        '<li class="ant-dropdown-menu-item" id="q-opt-b"><img src="/img?id=B" /></li>' +
        '<li class="ant-dropdown-menu-item" id="q-opt-c"><img src="/img?id=C" /></li>' +
        '</ul>';
      popup.querySelector('#q-opt-b')!.addEventListener('click', () => {
        // 同路径但 id 参数不同（选 B 实际展示 C），必须判定失败
        wrongDisplay.innerHTML = '<img src="/img?id=C" />';
        popup.remove();
      });
      doc.body.appendChild(popup);
    });

    const signedWrapper = doc.querySelector('#img-query-signed')!;
    const signedTrigger = signedWrapper.querySelector('.ant-dropdown-trigger')!;
    const signedDisplay = signedWrapper.querySelector('.user-answer-text')!;
    signedTrigger.addEventListener('click', () => {
      const popup = doc.createElement('div');
      popup.className = 'ant-dropdown';
      popup.innerHTML =
        '<ul class="ant-dropdown-menu">' +
        '<li class="ant-dropdown-menu-item" id="s-opt-a"><img src="https://cdn.example.com/img?id=A&Expires=100&Signature=sig1" /></li>' +
        '<li class="ant-dropdown-menu-item" id="s-opt-b"><img src="https://cdn.example.com/img?id=B&Expires=100&Signature=sig1" /></li>' +
        '</ul>';
      popup.querySelector('#s-opt-b')!.addEventListener('click', () => {
        // 相同资源 id=B，仅云存储签名参数刷新，应判定成功
        signedDisplay.innerHTML = '<img src="https://cdn.example.com/img?id=B&Expires=200&Signature=sig2" />';
        popup.remove();
      });
      doc.body.appendChild(popup);
    });

    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 300,
    });
    const sameSrc = (exec as unknown as { _sameImageSrc: (a: string, b: string) => boolean })._sameImageSrc.bind(exec);
    expect(sameSrc('/img?id=B', '/img?id=C')).toBe(false);
    expect(
      sameSrc(
        'https://cdn.example.com/img?id=B&Expires=100&Signature=sig1',
        'https://cdn.example.com/img?id=B&Expires=200&Signature=sig2',
      ),
    ).toBe(true);

    const wrongQuestion: Question = {
      number: 1,
      text: '',
      q_type: QuestionType.DROPDOWN_SELECT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [wrongWrapper],
      banked_blanks: [{ options: [] }],
      blank_count: 1,
    };
    expect(await exec.execute(wrongQuestion, '1.B')).toBe(false);
    expect(wrongDisplay.querySelector('img')?.getAttribute('src')).toBe('/img?id=C');

    const signedQuestion: Question = {
      number: 2,
      text: '',
      q_type: QuestionType.DROPDOWN_SELECT,
      element: doc.querySelector('.layoutBody-container'),
      inputs: [signedWrapper],
      banked_blanks: [{ options: [] }],
      blank_count: 1,
    };
    expect(await exec.execute(signedQuestion, '1.B')).toBe(true);
  });
});

// v2 多页防假翻页、单选题干富文本还原与 answerApiAlign lookahead 日志回归
// --------------------------------------------------------------------------- //

describe('v2 multi-page pagination & choice stem extraction regressions', () => {
  it('re-samples pre-click signature after blur so page-1 DOM mutation does not cause false page turn', async () => {
    const page1Html = `
      <div class="layout-direction-container"><div class="component-htmlview">Listen and fill in the blanks.</div></div>
      <div class="layoutBody-container">
        <div class="question-common-abs-reply">
          <p>1. One of the <span class="fe-scoop"><input type="text" id="b1"></span><span class="mirror"></span> I noticed.</p>
          <p>2. There are reasons, <span class="fe-scoop"><input type="text" id="b2"></span><span class="mirror"></span>.</p>
        </div>
      </div>
      <button class="next-btn">下一题</button>
    `;
    const page2Html = `
      <div class="layout-direction-container"><div class="component-htmlview">Decide Fact or Opinion.</div></div>
      <div class="layoutBody-container">
        <div class="question-common-abs-reply">
          ${[
            "1. Well, one of the <u></u> I've noticed is a huge increase.",
            '2. Well, there are several reasons, <u></u>',
          ]
            .map(
              (stem, i) => `
            <div class="question-item">
              <div class="stem-row">${stem}</div>
              <div class="question-common-abs-choice" data-q="${i + 1}">
                <div class="option" data-option-value="A"><span class="caption">A</span><div class="component-htmlview content">Fact.</div></div>
                <div class="option" data-option-value="B"><span class="caption">B</span><div class="component-htmlview content">Opinion.</div></div>
              </div>
            </div>`,
            )
            .join('')}
        </div>
      </div>
      <button class="prev-btn">上一题</button>
      <button class="submit-btn">提交</button>
    `;

    const { win, doc } = createWindow(page1Html);
    for (const inp of doc.querySelectorAll('input')) {
      inp.addEventListener('input', () => {
        const mirror = inp.parentElement?.nextElementSibling;
        if (mirror) mirror.textContent = (inp as HTMLInputElement).value;
      });
    }

    const selectedOnPage2: string[] = [];
    let flipPending = false;
    let pollsAfterClick = 0;
    doc.querySelector('.next-btn')!.addEventListener('click', () => {
      flipPending = true;
    });

    const groups = [
      [['changes'], ['for example']],
      [['A'], ['B']],
    ];
    let cursor = 0;
    const provider = {
      active: true,
      abandoned: false,
      get cursor() {
        return cursor;
      },
      itemCount: groups.length,
      answersFor: (idx: number, count: number) =>
        groups[idx]?.length === count ? ([idx, groups[idx]] as [number, string[][]]) : null,
      answersAt: (idx: number) => groups[idx] ?? null,
      peekAligned: (count: number) => {
        for (let i = cursor; i < groups.length; i += 1) {
          if (groups[i].length === count) return [i, groups[i]] as [number, string[][]];
        }
        return null;
      },
      consume: (idx: number) => {
        cursor = Math.max(cursor, idx + 1);
      },
      prepare: async () => true,
      markFallback: () => undefined,
      abandon: () => undefined,
    };

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      answerProvider: provider as never,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (flipPending) {
          pollsAfterClick += 1;
          if (pollsAfterClick === 1) {
            // 模拟点击下一题后第 1 次轮询仍留在第 1 页（带校验角标抖动）
            const badge = doc.createElement('span');
            badge.textContent = 'saved';
            doc.querySelector('.mirror')?.appendChild(badge);
          } else if (pollsAfterClick === 2) {
            flipPending = false;
            doc.body.innerHTML = page2Html;
            for (const opt of doc.querySelectorAll('.option')) {
              opt.addEventListener('click', () => {
                opt.classList.add('selected');
                selectedOnPage2.push(opt.getAttribute('data-option-value') ?? '');
              });
            }
            doc.querySelector('.submit-btn')!.addEventListener('click', (ev) => {
              (ev.currentTarget as Element).remove();
            });
          }
        }
      },
      now: clock.now,
    });

    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 5000,
      pageChangePollMs: 100,
    });
    expect(result.outcome).toBe('done');
    expect(result.pages).toBe(2);
    expect(selectedOnPage2).toEqual(['A', 'B']);
  });

  it('restores underline blanks in v2 choice stems and logs lookahead skip on mismatched official group', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="question-common-abs-reply">
          <div class="question-item">
            <div class="stem-row">1. Well, one of the <u></u> I've noticed is growth.</div>
            <div class="question-common-abs-choice">
              <div class="option" data-option-value="A"><span class="caption">A</span><div class="component-htmlview content">Fact</div></div>
              <div class="option" data-option-value="B"><span class="caption">B</span><div class="component-htmlview content">Opinion</div></div>
            </div>
          </div>
          <div class="question-item">
            <div class="stem-row">2. There are <u></u> reasons for this.</div>
            <div class="question-common-abs-choice">
              <div class="option" data-option-value="A"><span class="caption">A</span><div class="component-htmlview content">Fact</div></div>
              <div class="option" data-option-value="B"><span class="caption">B</span><div class="component-htmlview content">Opinion</div></div>
            </div>
          </div>
        </div>
      </div>
      <button class="submit-btn">提交</button>
    `);
    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].text).toContain('____');
    expect(parsed[1].text).toContain('____');

    const logs: string[] = [];
    // 模拟停在第 2 页：大题 #1 是填空词组（与单选 A/B 不兼容），大题 #2 是单选 A/B
    const groups = [
      [['non_option_fill_1'], ['non_option_fill_2']],
      [['A'], ['B']],
    ];
    let cursor = 0;
    const provider = {
      active: true,
      abandoned: false,
      get cursor() {
        return cursor;
      },
      itemCount: groups.length,
      answersFor: (idx: number, count: number) =>
        groups[idx]?.length === count ? ([idx, groups[idx]] as [number, string[][]]) : null,
      answersAt: (idx: number) => groups[idx] ?? null,
      peekAligned: (count: number) =>
        groups[0].length === count ? ([0, groups[0]] as [number, string[][]]) : null,
      consume: (idx: number) => {
        cursor = idx + 1;
      },
      prepare: async () => true,
      markFallback: () => undefined,
      abandon: () => undefined,
    };
    const picked: string[] = [];
    for (const opt of doc.querySelectorAll('.option')) {
      opt.addEventListener('click', () => {
        opt.classList.add('selected');
        picked.push(opt.getAttribute('data-option-value') ?? '');
      });
    }
    doc.querySelector('.submit-btn')!.addEventListener('click', (ev) => {
      (ev.currentTarget as Element).remove();
    });

    const orchestrator = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      log: (msg) => logs.push(msg),
      answerProvider: provider as never,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const res = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(res.outcome).toBe('done');
    expect(picked).toEqual(['A', 'B']);
    expect(logs.some((line) => line.includes('lookahead 跳过'))).toBe(true);
  });

  it('recognizes a real page turn when adjacent questions share a long prefix and reuse DOM nodes', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container">
        <div class="question-common-abs-choice" id="reused-choice">
          <div class="ques-title" id="reused-stem">Which of the following describes the author's tone in paragraph 1?</div>
          <div class="option" data-option-value="A"><span class="caption">A</span><div class="component-htmlview content">Neutral</div></div>
          <div class="option" data-option-value="B"><span class="caption">B</span><div class="component-htmlview content">Critical</div></div>
        </div>
      </div>
      <button class="prev-btn">上一题</button>
      <button class="next-btn" id="reused-next">下一题</button>
    `);
    const picked: string[] = [];
    const stemEl = doc.getElementById('reused-stem')!;
    const nextBtn = doc.getElementById('reused-next') as HTMLElement;
    let page = 1;
    for (const opt of doc.querySelectorAll('.option')) {
      opt.addEventListener('click', () => {
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        opt.classList.add('selected');
        picked.push(`p${page}:${opt.getAttribute('data-option-value') ?? ''}`);
      });
    }
    nextBtn.addEventListener('click', () => {
      if (page === 1) {
        page = 2;
        // 复用 DOM、保持导航按钮集合与选项文本不变，仅更改长公共前缀之后的题干后半句
        stemEl.textContent = 'Which of the following describes the main conclusion of the study?';
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
      } else if (page === 2) {
        page = 3;
        stemEl.textContent = 'Which of the following describes the final recommendation?';
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        nextBtn.remove();
        const submit = doc.createElement('button');
        submit.className = 'submit-btn';
        submit.textContent = '提交';
        submit.addEventListener('click', () => submit.remove());
        doc.body.appendChild(submit);
      }
    });

    const aiAnswers = ['A', 'B', 'A'];
    let askIdx = 0;
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: DEFAULT_CONFIG,
      win,
      doc,
      aiClient: {
        enabled: true,
        ask: async () => aiAnswers[askIdx++] ?? 'A',
      },
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const res = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 2000,
      pageChangePollMs: 50,
    });
    expect(res.outcome).toBe('done');
    expect(res.pages).toBe(3);
    expect(picked).toEqual(['p1:A', 'p2:B', 'p3:A']);
  });

  it('recognizes a real page turn via waitForContentChange when only the stable question ID changes (identical legacy signature)', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container">
        <div class="question-common-abs-choice" id="same-stem-choice" data-question-id="q-101">
          <div class="ques-title">Choose the most appropriate response.</div>
          <div class="option" data-option-value="A"><span class="caption">A</span><div class="component-htmlview content">Agree</div></div>
          <div class="option" data-option-value="B"><span class="caption">B</span><div class="component-htmlview content">Disagree</div></div>
        </div>
      </div>
      <button class="prev-btn">上一题</button>
      <button class="next-btn" id="qid-next">下一题</button>
    `);
    const parser = new V2QuestionParser({ win });
    const sigPage1 = generateQuestionsSignature(parser.parseAll(doc), doc);
    const choiceEl = doc.getElementById('same-stem-choice')!;
    const nextBtn = doc.getElementById('qid-next') as HTMLElement;
    const picked: string[] = [];
    let page = 1;
    let sigPage2 = '';

    for (const opt of doc.querySelectorAll('.option')) {
      opt.addEventListener('click', () => {
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        opt.classList.add('selected');
        picked.push(`p${page}:${opt.getAttribute('data-option-value') ?? ''}`);
      });
    }
    nextBtn.addEventListener('click', () => {
      if (page === 1) {
        page = 2;
        // 复用 DOM、保持题干、选项与导航按钮完全不变，仅变更题目 ID（保持旧签名相同）
        choiceEl.setAttribute('data-question-id', 'q-102');
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        sigPage2 = generateQuestionsSignature(parser.parseAll(doc), doc);
      } else {
        page = 3;
        choiceEl.setAttribute('data-question-id', 'q-103');
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        nextBtn.remove();
      }
    });

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: { ...DEFAULT_CONFIG, auto_submit: false },
      win,
      doc,
      aiClient: {
        enabled: true,
        ask: async () => (page === 1 ? 'A' : 'B'),
      },
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const res = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 1000,
      pageChangePollMs: 50,
      autoSubmit: false,
    });
    expect(sigPage2).toBe(sigPage1);
    expect(res.outcome).toBe('done');
    expect(res.pages).toBe(3);
    expect(picked).toEqual(['p1:A', 'p2:B', 'p3:B']);
  });

  it('recognizes a real page turn via waitForContentChange when only the 5th option changes (identical legacy signature)', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Choose the best answer.</div></div>
      <div class="layoutBody-container">
        <div class="question-common-abs-choice" id="five-opt-choice" data-question-id="q-fixed">
          <div class="ques-title">Pick the best option.</div>
          <div class="option" data-option-value="A"><span class="caption">A</span><div class="component-htmlview content">Alpha</div></div>
          <div class="option" data-option-value="B"><span class="caption">B</span><div class="component-htmlview content">Bravo</div></div>
          <div class="option" data-option-value="C"><span class="caption">C</span><div class="component-htmlview content">Charlie</div></div>
          <div class="option" data-option-value="D"><span class="caption">D</span><div class="component-htmlview content">Delta</div></div>
          <div class="option" data-option-value="E"><span class="caption">E</span><div class="component-htmlview content" id="opt-e-text">Echo</div></div>
        </div>
      </div>
      <button class="prev-btn">上一题</button>
      <button class="next-btn" id="five-opt-next">下一题</button>
    `);
    const parser = new V2QuestionParser({ win });
    const sigPage1 = generateQuestionsSignature(parser.parseAll(doc), doc);
    const optEText = doc.getElementById('opt-e-text')!;
    const nextBtn = doc.getElementById('five-opt-next') as HTMLElement;
    const picked: string[] = [];
    let page = 1;
    let sigPage2 = '';

    for (const opt of doc.querySelectorAll('.option')) {
      opt.addEventListener('click', () => {
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        opt.classList.add('selected');
        picked.push(`p${page}:${opt.getAttribute('data-option-value') ?? ''}`);
      });
    }
    nextBtn.addEventListener('click', () => {
      if (page === 1) {
        page = 2;
        // 复用 DOM、保持题干、题目 ID、前 4 个选项和导航按钮完全不变，仅修改第 5 个选项
        optEText.textContent = 'Emerald';
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        sigPage2 = generateQuestionsSignature(parser.parseAll(doc), doc);
      } else {
        page = 3;
        optEText.textContent = 'Evergreen';
        for (const other of doc.querySelectorAll('.option')) other.classList.remove('selected');
        nextBtn.remove();
      }
    });

    const aiAnswers = ['E', 'E', 'A'];
    let askIdx = 0;
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: { ...DEFAULT_CONFIG, auto_submit: false },
      win,
      doc,
      aiClient: {
        enabled: true,
        ask: async () => aiAnswers[askIdx++] ?? 'A',
      },
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const res = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      pageChangeTimeoutMs: 1000,
      pageChangePollMs: 50,
      autoSubmit: false,
    });
    expect(sigPage2).toBe(sigPage1);
    expect(res.outcome).toBe('done');
    expect(res.pages).toBe(3);
    expect(picked).toEqual(['p1:E', 'p2:E', 'p3:A']);
  });

  it('matches arbitrary CSS-Module MultipleChoice hashes and falls back to inner checkbox controls on click', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="MultipleChoice--container-9Xabc">
          <div class="ques-title">Read the statements. Then watch the video clip and check the reasons mentioned.</div>
          <div class="MultipleChoice--checkbox-item-9Xabc" id="item-a">
            <label class="ant-checkbox-wrapper">
              <span class="ant-checkbox"><input type="checkbox" class="ant-checkbox-input" /></span>
              <span><span class="MultipleChoice--checkbox-opt-7Zdef">A.</span> Option A</span>
            </label>
          </div>
          <div class="MultipleChoice--checkbox-item-9Xabc" id="item-b">
            <label class="ant-checkbox-wrapper">
              <span class="ant-checkbox"><input type="checkbox" class="ant-checkbox-input" /></span>
              <span><span class="MultipleChoice--checkbox-opt-7Zdef">B.</span> Option B</span>
            </label>
          </div>
          <div class="MultipleChoice--checkbox-item-9Xabc" id="item-c">
            <label class="ant-checkbox-wrapper">
              <span class="ant-checkbox"><input type="checkbox" class="ant-checkbox-input" /></span>
              <span><span class="MultipleChoice--checkbox-opt-7Zdef">C.</span> Option C</span>
            </label>
          </div>
        </div>
      </div>
    `);
    // 仅在内层 input[type="checkbox"] 上挂载状态切换，外层 item div 不响应 click
    for (const input of doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      input.addEventListener('change', () => {
        const span = input.closest('.ant-checkbox');
        if (span) {
          span.classList.toggle('ant-checkbox-checked', input.checked);
        }
      });
    }

    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.MULTIPLE_CHOICE);
    expect(questions[0].options?.map((o) => o.letter)).toEqual(['A', 'B', 'C']);

    const exec = new V2AnswerExecutor({ win });
    const ok = await exec.execute(questions[0], 'A,C');
    expect(ok).toBe(true);
    const inputs = [...doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(inputs.map((i) => i.checked)).toEqual([true, false, true]);
  });

  it('parses pure .ant-checkbox-wrapper groups and fails instead of silent pass when checkboxes stay unchecked', async () => {
    const { win, doc } = createWindow(`
      <div class="pclayout--main-top-abc">
        <div class="MultipleChoice--root-111">
          <label class="ant-checkbox-wrapper">
            <span class="ant-checkbox"></span>
            <span>A. First choice</span>
          </label>
          <label class="ant-checkbox-wrapper">
            <span class="ant-checkbox"></span>
            <span>B. Second choice</span>
          </label>
        </div>
      </div>
    `);
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.MULTIPLE_CHOICE);
    expect(questions[0].options?.map((o) => o.letter)).toEqual(['A', 'B']);

    const exec = new V2AnswerExecutor({ win });
    // 存在真实 .ant-checkbox-wrapper 控件但点击完全未改变选中态时，必须返回 false 防止空交题
    const ok = await exec.execute(questions[0], 'A,B');
    expect(ok).toBe(false);
  });

  it('does not let Tier 12/14 swallow a hybrid video + MultipleChoice split page as VIDEO-only', () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">
        <div class="component-htmlview">Read the statements. Then watch the video clip and check the reasons mentioned.</div>
      </div>
      <div class="layoutBody-container">
        <div class="video-box">
          <div class="video-js"><video src="https://local.cdn.unipus.cn/nhce_3_vls_1/U2_1_3_360P.mp4"></video></div>
        </div>
      </div>
      <div class="pclayout--main-top-123">
        <div class="MultipleChoice--container-456">
          <div class="MultipleChoice--checkbox-item-abc">
            <label class="ant-checkbox-wrapper"><span class="ant-checkbox"><input type="checkbox" /></span><span>A. Reason 1</span></label>
          </div>
          <div class="MultipleChoice--checkbox-item-abc">
            <label class="ant-checkbox-wrapper"><span class="ant-checkbox"><input type="checkbox" /></span><span>B. Reason 2</span></label>
          </div>
          <div class="MultipleChoice--checkbox-item-abc">
            <label class="ant-checkbox-wrapper"><span class="ant-checkbox"><input type="checkbox" /></span><span>C. Reason 3</span></label>
          </div>
        </div>
      </div>
    `);
    const parser = new V2QuestionParser({ win });
    const questions = parser.parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.MULTIPLE_CHOICE);
    expect(questions[0].options?.map((o) => o.letter)).toEqual(['A', 'B', 'C']);
    expect(parser.pageNeedsAnswer(doc).needsAnswer).toBe(true);
  });

  it('keeps legacy static label multiple-choice contract, splits multi-question layout-container, and strips arbitrary MultipleChoice stems', async () => {
    // 1) 无真实 checkbox 的静态 label 多选仍沿用「全部点击发出即成功」契约
    const staticDom = createWindow(`
      <div class="layoutBody-container multipleChoice">
        <div class="ques-title">Choose all that apply</div>
        <ul class="single-choice-123">
          <li><label>A. Static One</label></li>
          <li><label>B. Static Two</label></li>
        </ul>
      </div>
    `);
    const staticQuestions = new V2QuestionParser({ win: staticDom.win }).parseAll(staticDom.doc);
    expect(staticQuestions).toHaveLength(1);
    const staticExec = new V2AnswerExecutor({ win: staticDom.win });
    await expect(staticExec.execute(staticQuestions[0], 'A,B')).resolves.toBe(true);

    // 2) 外层 .layout-container 包含多个 questions--question 时不被 Tier 13 吞并成 1 题，
    //    且题干正确剥离任意哈希的 MultipleChoice--checkbox-item 与 .ant-checkbox-wrapper 文本
    const multiDom = createWindow(`
      <div class="layout-container">
        <div class="questions--question-aaa">
          <div class="MultipleChoice--root-111">
            Stem one
            <div class="MultipleChoice--checkbox-item-999">
              <label class="ant-checkbox-wrapper"><span>A. Choice 1A</span></label>
            </div>
            <div class="MultipleChoice--checkbox-item-999">
              <label class="ant-checkbox-wrapper"><span>B. Choice 1B</span></label>
            </div>
          </div>
        </div>
        <div class="questions--question-bbb">
          <div class="MultipleChoice--root-222">
            Stem two
            <div class="MultipleChoice--checkbox-item-888">
              <label class="ant-checkbox-wrapper"><span>A. Choice 2A</span></label>
            </div>
            <div class="MultipleChoice--checkbox-item-888">
              <label class="ant-checkbox-wrapper"><span>B. Choice 2B</span></label>
            </div>
          </div>
        </div>
      </div>
    `);
    const multiQuestions = new V2QuestionParser({ win: multiDom.win }).parseAll(multiDom.doc);
    expect(multiQuestions).toHaveLength(2);
    expect(multiQuestions[0].text).toBe('Stem one');
    expect(multiQuestions[1].text).toBe('Stem two');
  });

  it('does not leak <audio> fallback text into record item prompts when innerText is empty (#123)', () => {
    const { win, doc } = createWindow(`
      <div class="question-video-dub-pc">
        <div class="question-common-abs-reply">
          <div class="item">
            <div class="component-htmlview"></div>
            <div class="audio-origin"><audio>Your browser doesn't support the audio element.</audio></div>
            <div class="record-icon button-record"></div>
          </div>
          <div class="item">
            <div class="component-htmlview">Real dubbing line<audio>Your browser doesn't support the audio element.</audio></div>
            <div class="record-icon button-record"></div>
          </div>
        </div>
      </div>
    `);
    for (const el of doc.querySelectorAll('.item, .component-htmlview')) {
      Object.defineProperty(el, 'innerText', { configurable: true, value: '' });
    }
    const questions = new V2QuestionParser({ win }).parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].record_items?.[0]?.text).toBe('');
    expect(questions[0].record_items?.[1]?.text).toBe('Real dubbing line');
  });

  it('ignores player range sliders and headerbar inputs when detecting pure-video Tier 12 pages', () => {
    const { win, doc } = createWindow(`
      <header class="headerbar"><input type="checkbox" id="nav-toggle"></header>
      <div class="layout-container">
        <div class="layoutBody-container">
          <div class="video-box">
            <video src="https://cdn.unipus.cn/lecture.mp4"></video>
            <div class="vjs-control-bar"><input type="range" min="0" max="100" value="50"></div>
          </div>
        </div>
      </div>
    `);
    const parser = new V2QuestionParser({ win });
    const questions = parser.parseAll(doc);
    expect(questions).toHaveLength(1);
    expect(questions[0].q_type).toBe(QuestionType.VIDEO);
  });

  it('normalizes protocol-relative // audio URLs in fetchAudioBytes (#202)', async () => {
    clearAudioBytesCache();
    const fetched: string[] = [];
    const sample = new Uint8Array([1, 2, 3, 4]).buffer;
    const bytes = await fetchAudioBytes(
      '//birdflock.unipus.cn/qs-gray/edx/course/resource/audio/adopt_96k.mp3#duration=1.3&t=.mp3',
      {
        cache: new Map(),
        fetcher: async (url) => {
          fetched.push(url);
          return sample;
        },
      },
    );
    expect(bytes).toBe(sample);
    expect(fetched).toEqual(['https://birdflock.unipus.cn/qs-gray/edx/course/resource/audio/adopt_96k.mp3']);
  });

  it('skips TTS-required speaking questions before calling AI when TTS is disabled (#201)', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">Answer the following question in your own words.</div>
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">What is your favorite book and why?</div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const ask = vi.fn(async () => 'My favorite book is Dune.');
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ tts_engine: 'off' }),
      win,
      aiClient: { enabled: true, ask },
      synthesizer: new SpeechSynthesizer({ tts_engine: 'off' }),
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('skipped_no_tts');
    expect(ask).not.toHaveBeenCalled();
  });

  it('returns skipped_unsupported immediately when v2 page displays 该题型暂不支持pc端', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="unsupported-tip">该题型暂不支持pc端，请在app端查看</div>
      </div>
    `);
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: { enabled: true, ask: async () => '' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('skipped_unsupported');
    expect(result.reason).toContain('PC 端');
  });

  it('ignores hidden or script-embedded 该题型暂不支持pc端 text when checking v2 unsupported pages', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="unsupported-tip" style="display: none">该题型暂不支持pc端，请在app端查看</div>
        <script>window.__tip = "该题型暂不支持pc端，请在app端查看";</script>
        <button class="utButtonStyle--toDoButton">开始做题</button>
      </div>
    `);
    const todoBtn = doc.querySelector<HTMLButtonElement>('.utButtonStyle--toDoButton')!;
    let clicked = false;
    todoBtn.addEventListener('click', () => {
      clicked = true;
      const body = doc.querySelector('.layoutBody-container')!;
      body.innerHTML = `
        <div class="question-common-abs-choice">
          <div class="option-wrap">
            <div class="option"><input type="radio" name="q1" value="A" /><label>A. Yes</label></div>
            <div class="option"><input type="radio" name="q1" value="B" /><label>B. No</label></div>
          </div>
        </div>
        <button class="btn">提交</button>
      `;
    });
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ auto_submit: false }),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 50 });
    expect(clicked).toBe(true);
    expect(result.outcome).not.toBe('skipped_unsupported');
  });
});
