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
  solveOralAloud,
  solveRecordQuestion,
  solveRolePlay,
} from '../src/solvers/speakingSolvers';
import {
  detectPopupQuestion,
  preprocessAudioTranscriptIfNeeded,
  solveAudioQuestion,
  solveVideoQuestion,
} from '../src/solvers/mediaSolvers';
import { DEFAULT_CONFIG } from '../src/core/config';
import { isLayoutAvailable } from '../src/browser/domUtils';
import { installSubmitNetworkHook } from '../src/browser/bootstrap';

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

  it('answers role-play from React fiber original audio and cleans the queue', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="role-play-wrapper">
        <div class="role-list"><label class="label">A. Speaker A</label></div>
        <div class="role-reply">
          <button class="record-seat">record</button>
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
    expect(pushed[0]).toHaveLength(2);
    expect(mic.rolePlayQueue).toHaveLength(0);
    expect(mic.armed).toBe(false);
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
  ])('submits completed recording pages according to $mode / autoSubmit=$autoSubmit', async ({ mode, autoSubmit, clicks }) => {
    const { win, doc } = createWindow(`
      ${mode === 'vocabulary' ? vocabularyCardsHtml(['word']) : `
        <div class="layoutBody-container"><div class="oral-study-sentence">
          <div class="component-htmlview">Confucian classics</div>
          <div class="record-button-group"><button class="record-icon button-record"></button></div>
        </div></div>`}
      <button class="submit-btn">提交</button>
    `);
    const submit = vi.fn(() => {
      doc.querySelector('.submit-btn')!.remove();
      doc.body.insertAdjacentHTML('beforeend', '<p>答题小结 共1道题，已作答1道</p><footer>提交平均分：95</footer>');
    });
    doc.querySelector('.submit-btn')!.addEventListener('click', submit);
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
    expect((await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 })).outcome).toBe('error');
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
    expect(joined).toContain('官方答案命中本页（10 题）');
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
    const ask = vi.fn(async (prompt: string) => {
      prompts.push(String(prompt));
      return AI_RESPONSE;
    });
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win,
      aiClient: { enabled: true, ask, addPassageIfNew, materialMessages },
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
});

// --------------------------------------------------------------------------- //
// v2 口语选词补全与角色扮演全链路回归
// --------------------------------------------------------------------------- //

describe('v2 speaking completion & role-play regressions', () => {
  it('fills blank-speaking lines from official short answers before TTS synthesis', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Complete the short conversations using the expressions or sentences in the box, and then record the lines with missing words.</div></div>
      <div class="layout-material-container"><div class="component-htmlview">
        <p>It's a fact</p><p>Dream on</p><p>I'm joking</p>
      </div></div>
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="component-htmlview">A: _________ ! The food actually tastes really good.</div>
          <div class="score_layout">0</div>
          <div>准确度：7 流利度：76 完整度：0</div>
          <button class="record-icon button-record"></button>
        </div>
        <div class="oral-study-sentence">
          <div class="component-htmlview">B: _________ !</div>
          <div class="score_layout">0</div>
          <button class="record-icon button-record"></button>
        </div>
      </div>
    `);
    const buttons = [...doc.querySelectorAll('.button-record')];
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('.oral-study-sentence')!;
        row.querySelector('.score_layout')!.textContent = '95';
      });
    });
    const mic = {
      armed: false,
      calls: 0,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        mic.calls += 1;
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: {
        active: true,
        prepare: async () => true,
        peekAligned: (count: number) =>
          count === 2 ? [0, [["I'm joking"], ['Dream on']]] : null,
        answersFor: () => null,
        consume: () => undefined,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(spoken).toEqual([
      "I'm joking! The food actually tastes really good.",
      'Dream on!',
    ]);
  });

  it('completes blank-speaking lines via AI with word bank and context instead of free-speaking monologue', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Complete the short conversations using the expressions or sentences in the box, and then record the lines with missing words.</div></div>
      <div class="layout-material-container"><div class="component-htmlview">
        <p>Dream on</p><p>I'm joking</p>
      </div></div>
      <div class="layoutBody-container">
        <div class="question-item">
          <div class="component-htmlview">A: Have you tried the food at the new restaurant? It's so terrible!</div>
          <div class="oral-study-sentence">
            <div class="component-htmlview">A: _________ ! The food actually tastes really good.</div>
            <button class="record-icon button-record"></button>
            <div class="score_layout">0</div>
          </div>
        </div>
        <div class="question-item">
          <div class="component-htmlview">A: I bet I get a higher mark on our history essay than you do.</div>
          <div class="oral-study-sentence">
            <div class="component-htmlview">B: _________ !</div>
            <button class="record-icon button-record"></button>
            <div class="score_layout">0</div>
          </div>
        </div>
      </div>
    `);
    for (const btn of doc.querySelectorAll('.button-record')) {
      btn.addEventListener('click', () => {
        btn.closest('.oral-study-sentence')!.querySelector('.score_layout')!.textContent = '92';
      });
    }
    const mic = {
      armed: false,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: 1, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const prompts: string[] = [];
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: {
        enabled: true,
        ask: async (prompt: string) => {
          prompts.push(prompt);
          return "1. I'm joking! The food actually tastes really good.\n2. Dream on!";
        },
      },
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('口语选词填空朗读题');
    expect(prompts[0]).toContain("I'm joking");
    expect(prompts[0]).toContain('Dream on');
    expect(spoken).toEqual([
      "I'm joking! The food actually tastes really good.",
      'Dream on!',
    ]);
  });

  it('uses React fiber reference text on blank-speaking rows without calling AI', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="component-htmlview">A: _________ ! The food actually tastes really good.</div>
          <div class="score_layout">0</div>
          <button class="record-icon button-record"></button>
        </div>
      </div>
    `);
    const button = doc.querySelector('.button-record')!;
    (button as unknown as Record<string, unknown>).__reactFiber$test = {
      memoizedProps: {
        refText: "I'm joking! The food actually tastes really good.",
      },
      return: null,
    };
    button.addEventListener('click', () => {
      doc.querySelector('.score_layout')!.textContent = '96';
    });
    const mic = {
      armed: false,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: 1, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const spoken: string[] = [];
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      sleepFn: async () => undefined,
    });
    expect(outcome).toBe('done');
    expect(spoken).toEqual(["I'm joking! The food actually tastes really good."]);
  });

  it('restores CSS underline blanks to full sentences and clicks stop automatically after TTS finishes', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="component-htmlview">A: <span class="blank-line" style="border-bottom: 1px solid #333"></span> ! The food actually tastes really good.</div>
          <div class="score_layout">0</div>
          <button class="record-icon button-record">mic</button>
        </div>
      </div>
    `);
    const button = doc.querySelector('.button-record')!;
    let clickCount = 0;
    button.addEventListener('click', () => {
      clickCount += 1;
      if (clickCount === 1) {
        // 模拟进入录音态（不使用 svg rect[fill="currentColor"]，只改 class 与图标）
        button.className = 'record-icon button-record is-recording';
        button.textContent = 'recording';
      } else {
        // 第二次点击停止后才出分
        button.className = 'record-icon button-record';
        button.textContent = 'mic';
        doc.querySelector('.score_layout')!.textContent = '94';
      }
    });
    const mic = {
      armed: false,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: 1, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: {
        active: true,
        prepare: async () => true,
        peekAligned: (count: number) => (count === 1 ? [0, [["I'm joking"]]] : null),
        answersFor: () => null,
        consume: () => undefined,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(clickCount).toBe(2);
    expect(spoken).toEqual(["I'm joking! The food actually tastes really good."]);
  });

  it('finds preceding sibling blank sentence with obfuscated CSS underline and adjacent score badge', async () => {
    const { win, doc } = createWindow(`
      <style>.x9f1a { display: inline-block; width: 64px; border-bottom: 1px solid #222; }</style>
      <div class="layoutBody-container">
        <div class="sentence-row"><span class="score-badge">0</span><div class="component-htmlview">A: <span class="x9f1a"></span> ! The food actually tastes really good.</div></div>
        <div class="record-button-group">
          <button class="record-icon button-record"></button>
          <div class="score_layout">0</div>
        </div>
        <div class="sentence-row"><span class="score-badge">0</span><div class="component-htmlview">B: <span class="x9f1a"></span> !</div></div>
        <div class="record-button-group">
          <button class="record-icon button-record"></button>
          <div class="score_layout">0</div>
        </div>
      </div>
    `);
    for (const btn of doc.querySelectorAll('.button-record')) {
      btn.addEventListener('click', () => {
        btn.closest('.record-button-group')!.querySelector('.score_layout')!.textContent = '95';
      });
    }
    const mic = {
      armed: false,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: 1, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: {
        active: true,
        prepare: async () => true,
        peekAligned: (count: number) =>
          count === 2 ? [0, [["I'm joking"], ['Dream on']]] : null,
        answersFor: () => null,
        consume: () => undefined,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(spoken).toEqual([
      "I'm joking! The food actually tastes really good.",
      'Dream on!',
    ]);
  });

  it('ignores audio fallback text inside record-button-group and stops via virtualMic call count', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="sentence-row"><div class="component-htmlview">A: _________ ! The food actually tastes really good.</div></div>
        <div class="record-button-group">
          <button class="record-icon button-record">mic</button>
          <div class="audio-replay"><audio>Your browser does not support the audio element.</audio><span>回放</span></div>
          <div class="score_layout">0</div>
        </div>
      </div>
    `);
    const button = doc.querySelector('.button-record')!;
    let clicks = 0;
    const mic = {
      armed: false,
      calls: 0,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    button.addEventListener('click', () => {
      clicks += 1;
      if (clicks === 1) {
        // 按钮 class/html 不变，仅虚拟麦被调用
        mic.calls += 1;
      } else {
        doc.querySelector('.score_layout')!.textContent = '96';
      }
    });
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: {
        active: true,
        prepare: async () => true,
        peekAligned: (count: number) => (count === 1 ? [0, [["I'm joking"]]] : null),
        answersFor: () => null,
        consume: () => undefined,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(clicks).toBe(2);
    expect(spoken).toEqual(["I'm joking! The food actually tastes really good."]);
  });

  it('detects sibling score badge and in-place audio src replacement to advance immediately without retry', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="sentence-row"><span class="badge-num">0</span><div class="component-htmlview">A: _________ ! The food actually tastes really good.</div></div>
        <div class="record-button-group">
          <button class="record-icon button-record">mic</button>
          <div class="audio-replay"><audio src="https://cdn.example/old-1.mp3">Your browser does not support the audio element.</audio><span>回放</span></div>
        </div>
        <div class="eval-metrics">准确度：7 流利度：76 完整度：0</div>

        <div class="sentence-row"><span class="badge-num">0</span><div class="component-htmlview">B: _________ !</div></div>
        <div class="record-button-group">
          <button class="record-icon button-record">mic</button>
          <div class="audio-replay"><audio src="https://cdn.example/old-2.mp3">Your browser does not support the audio element.</audio><span>回放</span></div>
        </div>
        <div class="eval-metrics">准确度：0 流利度：0 完整度：0</div>
      </div>
    `);
    const badges = [...doc.querySelectorAll('.badge-num')];
    const metrics = [...doc.querySelectorAll('.eval-metrics')];
    const audios = [...doc.querySelectorAll('.audio-replay audio')];
    const buttons = [...doc.querySelectorAll('.button-record')];
    const clickCounts = [0, 0];
    const mic = {
      armed: false,
      calls: 0,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    buttons.forEach((btn, idx) => {
      btn.addEventListener('click', () => {
        clickCounts[idx] += 1;
        if (clickCounts[idx] === 1) {
          mic.calls += 1;
        } else {
          // 停录后外置分数框变 95/93，且回放 audio 原地替换 src
          badges[idx].textContent = idx === 0 ? '95' : '93';
          metrics[idx].textContent = '准确度：95 流利度：96 完整度：98';
          audios[idx].setAttribute('src', `https://cdn.example/new-${idx + 1}.mp3`);
        }
      });
    });
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: {
        active: true,
        prepare: async () => true,
        peekAligned: (count: number) =>
          count === 2 ? [0, [["I'm joking"], ['Dream on']]] : null,
        answersFor: () => null,
        consume: () => undefined,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(clickCounts).toEqual([2, 2]);
    expect(spoken).toEqual([
      "I'm joking! The food actually tastes really good.",
      'Dream on!',
    ]);
  });

  it('picks the sentence BEFORE the record button (not following B-line) and restores mid-sentence blanks', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Complete the short conversations using the expressions or sentences in the box, and then record the lines with missing words.</div></div>
      <div class="layoutBody-container">
        <div class="question-item">
          <div class="line-a"><span class="badge-num">0</span><div class="component-htmlview">It's so boring, eating the same thing <ins class="slot"></ins> for a month.</div></div>
          <div class="record-button-group">
            <button class="record-icon button-record">mic</button>
          </div>
          <div class="eval-metrics">准确度：0 流利度：0 完整度：0</div>
          <div class="line-b"><div class="component-htmlview">I feel the same. I need some variety and new flavors in my diet.</div><div class="question-audio"><audio src="https://cdn.example/b.mp3"></audio></div></div>
        </div>
      </div>
    `);
    const badge = doc.querySelector('.badge-num')!;
    const btn = doc.querySelector('.button-record')!;
    let clicks = 0;
    const mic = {
      armed: false,
      calls: 0,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    btn.addEventListener('click', () => {
      clicks += 1;
      if (clicks === 1) mic.calls += 1;
      else badge.textContent = '96';
    });
    const spoken: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      answerProvider: {
        active: true,
        prepare: async () => true,
        peekAligned: (count: number) => (count === 1 ? [0, [['day in, day out']]] : null),
        answersFor: () => null,
        consume: () => undefined,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, autoSubmit: false });
    expect(result.outcome).toBe('done');
    expect(spoken).toEqual(["It's so boring, eating the same thing day in, day out for a month."]);
  });

  it('clicks visible submit button on pure record pages like Oral practice 1/2 after finishing all lines', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="component-htmlview">The thing is, everyone eats Chinese food.</div>
          <div class="score_layout">0</div>
          <button class="record-icon button-record">mic</button>
        </div>
      </div>
      <div class="footer"><button class="submit-btn">提交</button></div>
    `);
    const recBtn = doc.querySelector('.button-record')!;
    const submitBtn = doc.querySelector('.submit-btn') as HTMLButtonElement;
    let recClicks = 0;
    let submitted = false;
    const mic = {
      armed: false,
      calls: 0,
      arm(on: boolean) {
        mic.armed = on;
        return mic.getState();
      },
      async loadAudioBytes() {
        return { ok: true, dur: 0.2, srcDur: 0.2 };
      },
      getState() {
        return { armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: 0.2, srcDur: 0.2, pad: 0.8, maxDur: 0, queued: 0 };
      },
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    recBtn.addEventListener('click', () => {
      recClicks += 1;
      if (recClicks === 1) mic.calls += 1;
      else doc.querySelector('.score_layout')!.textContent = '95';
    });
    submitBtn.addEventListener('click', () => {
      submitted = true;
      submitBtn.remove();
    });
    const orchestrator = new TaskOrchestrator({
      config: baseConfig({ auto_submit: true }),
      win,
      aiClient: null,
      answerProvider: null,
      synthesizer: {
        synthesize: async () => new Uint8Array([1, 2, 3]).buffer,
      },
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('done');
    expect(submitted).toBe(true);
  });

  it('handles Step 1 role selection before mounting .record-seat, matches role.name object via wrappedJSObject fiber, and keeps all role lines', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper">
          <div class="role-list">
            <label class="label"><input type="radio" name="role" /><span>A</span><span>Andy</span></label>
            <label class="label"><input type="radio" name="role" /><span>B</span><span>Janet</span></label>
          </div>
        </div>
      </div>
    `);

    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].record_items).toHaveLength(1);
    expect(parsed[0].record_items?.[0].role_play).toBe(true);

    const wrapper = doc.querySelector('.role-play-wrapper')!;
    const andyLabel = doc.querySelector('.role-list label.label')!;
    andyLabel.addEventListener('click', () => {
      const quizHtml = `
        <div class="role-reply">
          <button class="record-seat">start</button>
          <audio src="https://cdn/dialogue-full.mp3"></audio>
          <div class="role-play-quiz">
            <div class="list-item-review"><span class="role">Andy</span><div class="score">--</div></div>
            <div class="list-item-review"><span class="role">Janet</span><div class="score hide">--</div></div>
            <div class="list-item-review"><span class="role">Andy</span><div class="score">--</div></div>
            <div class="list-item-review"><span class="role">Andy</span><div class="score">--</div></div>
            <div class="list-item-review"><span class="role">Andy</span><div class="score">--</div></div>
          </div>
        </div>
      `;
      wrapper.insertAdjacentHTML('beforeend', quizHtml);
      const firstRow = wrapper.querySelector('.role-reply .list-item-review')!;
      // 模拟 Firefox 篡改猴 Xray：__reactFiber$ 仅存在于 wrappedJSObject 上
      (firstRow as unknown as { wrappedJSObject?: Record<string, unknown> }).wrappedJSObject = {
        __reactFiber$rp: {
          return: {
            memoizedProps: {
              question: {
                children: [
                  {
                    role: { name: 'Andy' },
                    config: { recordTime: 1500 },
                    contents: [{ type: 1, path: 'https://cdn/andy-1.mp3#t=0,2' }],
                  },
                  {
                    role: { name: 'Janet' },
                    config: { recordTime: 1500 },
                    contents: [{ type: 1, path: 'https://cdn/janet-1.mp3' }],
                  },
                  {
                    role: { name: 'Andy' },
                    config: { recordTime: 1500 },
                    contents: [{ type: 1, path: 'https://cdn/andy-2.mp3' }],
                  },
                  {
                    role: { name: 'Andy' },
                    config: { recordTime: 1500 },
                    contents: [{ type: 1, path: 'https://cdn/andy-3.mp3' }],
                  },
                  {
                    role: { name: 'Andy' },
                    config: { recordTime: 1500 },
                    contents: [{ type: 1, path: 'https://cdn/andy-4.mp3' }],
                  },
                ],
              },
            },
          },
        },
      };
      const seat = wrapper.querySelector('.role-reply .record-seat')!;
      seat.addEventListener('click', () => {
        const scores = wrapper.querySelectorAll('.role-play-quiz .score:not(.hide)');
        scores.forEach((node, idx) => {
          node.textContent = String(90 + idx);
        });
        const rows = wrapper.querySelectorAll('.role-play-quiz .list-item-review');
        rows[rows.length - 1]?.classList.add('active');
        mic.rolePlayQueue.length = 0;
      });
    });

    const fetchedUrls: string[] = [];
    const decodeCalls: number[] = [];
    const pushed: AudioBuffer[][] = [];
    const mic = {
      armed: false,
      buf: { duration: 99 } as AudioBuffer | null,
      pad: 1.3,
      maxDur: 5,
      calls: 0,
      dur: 0,
      srcDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      loadAudioBytes: async () => ({ ok: true, dur: 1, srcDur: 1 }),
      decodeAudioBytes: async (data: ArrayBuffer | Uint8Array) => {
        decodeCalls.push(data.byteLength);
        return { duration: 1.5 } as AudioBuffer;
      },
      arm(flag: boolean) {
        mic.armed = flag;
        return mic.getState();
      },
      ctxOf: () => ({}),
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
        hasBuffer: Boolean(mic.buf),
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: mic.rolePlayQueue.length,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    const outcome = await solveRolePlay(parsed[0], {
      win,
      config: baseConfig(),
      fetchAudio: async (url) => {
        fetchedUrls.push(url);
        return new Uint8Array([1, 2, 3]).buffer;
      },
      rolePlayTimeoutMs: 2000,
      sleepFn: async () => undefined,
    });

    expect(outcome).toBe(true);
    expect(fetchedUrls).toEqual([
      'https://cdn/andy-1.mp3',
      'https://cdn/andy-2.mp3',
      'https://cdn/andy-3.mp3',
      'https://cdn/andy-4.mp3',
    ]);
    expect(decodeCalls).toHaveLength(4);
    expect(pushed[0]).toHaveLength(4);
    expect(mic.pad).toBe(0.8);
    expect(mic.maxDur).toBe(0);
    expect(mic.buf).toBeNull();
    expect(mic.rolePlayQueue).toHaveLength(0);
    expect(mic.armed).toBe(false);
  });

  it('clicks top .record-seat once to start role-play and clicks per-row left pause icon to finish each turn early without touching top mic again', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper">
          <div class="role-reply">
            <div class="record-seat"><button class="button-record">mic</button></div>
            <div class="role-play-quiz">
              <div class="list-item-review">
                <button class="row-pause-btn">||</button>
                <div class="score">--</div>
                <span class="role">Andy</span>
                <div class="component-htmlview">Line 1</div>
              </div>
              <div class="list-item-review">
                <button class="row-pause-btn">||</button>
                <div class="score">--</div>
                <span class="role">Andy</span>
                <div class="component-htmlview">Line 2</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `);
    const firstRow = doc.querySelector('.role-play-quiz .list-item-review')!;
    (firstRow as unknown as Record<string, unknown>)['__reactFiber$inner'] = {
      memoizedProps: {
        question: {
          children: [
            { role: { name: 'Andy' }, config: { recordTime: 10000 }, contents: [{ type: 1, path: 'https://cdn/a1.mp3' }] },
            { role: { name: 'Andy' }, config: { recordTime: 10000 }, contents: [{ type: 1, path: 'https://cdn/a2.mp3' }] },
          ],
        },
      },
    };

    const topMicBtn = doc.querySelector('.record-seat .button-record')!;
    const rows = doc.querySelectorAll('.role-play-quiz .list-item-review');
    const rowPauseBtns = doc.querySelectorAll('.role-play-quiz .row-pause-btn');
    const scores = doc.querySelectorAll('.role-play-quiz .score');
    let topMicClicks = 0;
    let rowPauseClicks = 0;
    const mic = {
      armed: false,
      buf: null as AudioBuffer | null,
      pad: 0.8,
      maxDur: 0,
      calls: 0,
      dur: 0,
      srcDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      loadAudioBytes: async () => ({ ok: true, dur: 1, srcDur: 1 }),
      decodeAudioBytes: async () => ({ duration: 2.0 }) as AudioBuffer,
      arm(flag: boolean) {
        mic.armed = flag;
        return mic.getState();
      },
      ctxOf: () => ({}),
      pushRolePlayBuffers: (buffers: AudioBuffer[]) => {
        mic.rolePlayQueue.push(...buffers);
        return mic.getState();
      },
      clearRolePlayQueue: () => {
        mic.rolePlayQueue.length = 0;
        return mic.getState();
      },
      getState: () => ({
        armed: mic.armed,
        hasBuffer: Boolean(mic.buf),
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: mic.rolePlayQueue.length,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    // 真实交互：顶部麦克风只点一次启动；录制中点当前行最左侧暂停按钮结束本句并推进下一句
    topMicBtn.addEventListener('click', () => {
      topMicClicks += 1;
      rows[0].classList.add('active');
      mic.rolePlayQueue.shift();
      mic.calls += 1;
      mic.dur = 2.8;
    });
    rowPauseBtns[0].addEventListener('click', () => {
      rowPauseClicks += 1;
      scores[0].textContent = '95';
      rows[0].classList.remove('active');
      rows[1].classList.add('active');
      mic.rolePlayQueue.shift();
      mic.calls += 1;
      mic.dur = 2.8;
    });
    rowPauseBtns[1].addEventListener('click', () => {
      rowPauseClicks += 1;
      scores[1].textContent = '96';
    });

    const clock = fakeClock();
    const outcome = await solveRolePlay(
      {
        number: 1,
        text: '角色扮演',
        q_type: QuestionType.RECORD,
        element: doc.querySelector('.layoutBody-container'),
        record_items: [{ role_play: true, text: '角色扮演' }],
      },
      {
        win,
        config: baseConfig(),
        fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
        now: clock.now,
        sleepFn: (ms) => clock.sleepFn(ms),
        rolePlayTimeoutMs: 20000,
      },
    );

    expect(outcome).toBe(true);
    expect(topMicClicks).toBe(1);
    expect(rowPauseClicks).toBe(2);
    expect(mic.calls).toBe(2);
    expect(mic.rolePlayQueue).toHaveLength(0);
    expect(mic.armed).toBe(false);
  });

  it('recognizes active role row by .role text when .score is hidden during recording, clicks row-left pause control instead of top mic, and clicks dynamic submit button after role-play completes', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="role-play-wrapper">
          <div class="role-reply">
            <div class="record-seat">
              <button class="button-record">mic</button>
            </div>
            <div class="role-play-quiz">
              <div class="list-item-review">
                <div class="left-ctrl">
                  <svg class="ring-progress"></svg>
                  <button class="pause-btn">||</button>
                </div>
                <div class="score hide">--</div>
                <span class="role">Andy</span>
                <div class="component-htmlview">Janet, are you ready?</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `);
    const row = doc.querySelector('.role-play-quiz .list-item-review')!;
    const score = doc.querySelector('.role-play-quiz .score')!;
    const topMicBtn = doc.querySelector('.record-seat .button-record')!;
    const pauseBtn = doc.querySelector('.list-item-review .pause-btn')!;
    (row as unknown as Record<string, unknown>)['__reactFiber$pause'] = {
      memoizedProps: {
        question: {
          children: [
            { role: { name: 'Andy' }, config: { recordTime: 10000 }, contents: [{ type: 1, path: 'https://cdn/a1.mp3' }] },
          ],
        },
      },
    };

    const mic = {
      armed: false,
      buf: null as AudioBuffer | null,
      pad: 0.8,
      maxDur: 0,
      calls: 0,
      dur: 0,
      srcDur: 0,
      rolePlayQueue: [] as AudioBuffer[],
      loadAudioBytes: async () => ({ ok: true, dur: 1, srcDur: 1 }),
      decodeAudioBytes: async () => ({ duration: 1.5 }) as AudioBuffer,
      arm(flag: boolean) {
        mic.armed = flag;
        return mic.getState();
      },
      ctxOf: () => ({}),
      pushRolePlayBuffers: (buffers: AudioBuffer[]) => {
        mic.rolePlayQueue.push(...buffers);
        return mic.getState();
      },
      clearRolePlayQueue: () => {
        mic.rolePlayQueue.length = 0;
        return mic.getState();
      },
      getState: () => ({
        armed: mic.armed,
        hasBuffer: Boolean(mic.buf),
        calls: mic.calls,
        dur: mic.dur,
        srcDur: mic.srcDur,
        pad: mic.pad,
        maxDur: mic.maxDur,
        queued: mic.rolePlayQueue.length,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    let topMicClicks = 0;
    let pauseClicks = 0;
    let submitClicked = false;
    topMicBtn.addEventListener('click', () => {
      topMicClicks += 1;
      row.classList.add('active');
      mic.rolePlayQueue.shift();
      mic.calls += 1;
      mic.dur = 2.3;
    });
    pauseBtn.addEventListener('click', () => {
      pauseClicks += 1;
      score.classList.remove('hide');
      score.textContent = '94';
      const submit = doc.createElement('button');
      submit.className = 'submit-btn';
      submit.textContent = '提交';
      submit.addEventListener('click', () => {
        submitClicked = true;
        submit.remove();
      });
      doc.body.appendChild(submit);
    });

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });
    // 注入离线音频下载器，避免真实网络请求
    const mediaDeps = (orchestrator as unknown as { _mediaDeps: () => Record<string, unknown> })._mediaDeps.bind(orchestrator);
    (orchestrator as unknown as { _mediaDeps: () => Record<string, unknown> })._mediaDeps = () => ({
      ...mediaDeps(),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
      rolePlayTimeoutMs: 15000,
    });

    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      submitTimeoutMs: 5000,
    });
    expect(result.outcome).toBe('done');
    expect(topMicClicks).toBe(1);
    expect(pauseClicks).toBe(1);
    expect(submitClicked).toBe(true);
  });
});

describe('v2 speaking low-score 1.5s fast retry & auto-stop guard regressions', () => {
  it('首录得低分后在 1.5 秒内触发 pad=1.3s 重试（即便按钮含 svg rect 也不被 stop 误判阻塞）', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="score_layout"></div>
          <div class="component-htmlview">small</div>
          <div class="question-audio"><audio src="https://cdn/small.mp3"></audio></div>
          <button class="record-icon button-record"><svg><rect width="6" height="6"></rect></svg></button>
        </div>
      </div>
    `);
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const scoreNode = doc.querySelector('.score_layout')!;
    const btn = doc.querySelector('.button-record')!;
    const clock = fakeClock();
    let round = 0;
    let firstLowScoreAt = -1;
    let retryStartAt = -1;

    btn.addEventListener('click', () => {
      if (btn.classList.contains('is-recording')) {
        btn.classList.remove('is-recording');
        if (round === 1) {
          scoreNode.textContent = '48';
          firstLowScoreAt = clock.now();
        } else if (round === 2) {
          scoreNode.textContent = '89';
        }
        return;
      }
      round += 1;
      mic.calls += 1;
      btn.classList.add('is-recording');
      if (round === 2) retryStartAt = clock.now();
    });

    const question: Question = {
      number: 1,
      text: 'small',
      q_type: QuestionType.RECORD,
      element: doc.querySelector('.layoutBody-container'),
      record_items: [{ text: 'small', url: 'https://cdn/small.mp3' }],
    };
    const logs: string[] = [];
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      log: (msg) => logs.push(msg),
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });

    expect(outcome).toBe('done');
    expect(firstLowScoreAt).toBeGreaterThanOrEqual(0);
    expect(retryStartAt).toBeGreaterThanOrEqual(0);
    // 发现低分后 1.5s（加上 400ms 停录确认）即触发第 2 次录音，绝不干等 30s 超时
    const delayAfterLowScore = retryStartAt - firstLowScoreAt;
    expect(delayAfterLowScore).toBeGreaterThanOrEqual(1500);
    expect(delayAfterLowScore).toBeLessThanOrEqual(2200);
    expect(logs.some((line) => line.includes('得分：48') && line.includes('换 1.3s 重试'))).toBe(true);
    expect(logs.some((line) => line.includes('得分：89'))).toBe(true);
  });

  it('播音结束前平台已自动停录并给出低分时，不再误点录音按钮重启录制，1.5s 后直接重试', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="score_layout"></div>
          <div class="component-htmlview">different</div>
          <div class="question-audio"><audio src="https://cdn/different.mp3"></audio></div>
          <button class="record-icon button-record">mic</button>
        </div>
      </div>
    `);
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const scoreNode = doc.querySelector('.score_layout')!;
    const btn = doc.querySelector('.button-record')!;
    const clock = fakeClock();
    let clickCount = 0;
    let round = 0;
    let lowScoreShownAt = -1;
    let secondClickAt = -1;

    btn.addEventListener('click', () => {
      clickCount += 1;
      round += 1;
      mic.calls += 1;
      btn.classList.add('recording');
      if (round === 2) secondClickAt = clock.now();
    });

    const question: Question = {
      number: 1,
      text: 'different',
      q_type: QuestionType.RECORD,
      element: doc.querySelector('.layoutBody-container'),
      record_items: [{ text: 'different', url: 'https://cdn/different.mp3' }],
    };
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        // 模拟播音即将结束时平台自动停录并立即出分：第 1 轮出低分 42，第 2 轮出高分 91
        if (round === 1 && btn.classList.contains('recording') && clock.now() >= 1000) {
          btn.classList.remove('recording');
          scoreNode.textContent = '42';
          lowScoreShownAt = clock.now();
        } else if (round === 2 && btn.classList.contains('recording') && secondClickAt >= 0 && clock.now() - secondClickAt >= 1000) {
          btn.classList.remove('recording');
          scoreNode.textContent = '91';
        }
      },
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });

    expect(outcome).toBe('done');
    // 全程只点 2 次（首录 1 次 + 重试 1 次），不会在第 1 轮出低分后误点第 3 次
    expect(clickCount).toBe(2);
    expect(lowScoreShownAt).toBeGreaterThanOrEqual(0);
    expect(secondClickAt).toBeGreaterThanOrEqual(0);
    expect(secondClickAt - lowScoreShownAt).toBeLessThanOrEqual(2200);
  });

  it('播音中途进入录音态、播完前已自行恢复空闲态等待评测时，不因 micInvoked 误点重新开录', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="score_layout"></div>
          <div class="component-htmlview">flat</div>
          <div class="question-audio"><audio src="https://cdn/flat.mp3"></audio></div>
          <button class="record-icon button-record">mic</button>
        </div>
      </div>
    `);
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const scoreNode = doc.querySelector('.score_layout')!;
    const btn = doc.querySelector('.button-record')!;
    const clock = fakeClock();
    let clickCount = 0;

    btn.addEventListener('click', () => {
      clickCount += 1;
      mic.calls += 1;
      btn.classList.add('recording');
    });

    const question: Question = {
      number: 1,
      text: 'flat',
      q_type: QuestionType.RECORD,
      element: doc.querySelector('.layoutBody-container'),
      record_items: [{ text: 'flat', url: 'https://cdn/flat.mp3' }],
    };
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        // 播完时按钮已自行恢复空闲，但评测接口 500ms 后才返回 87 分
        if (clock.now() >= 1500 && btn.classList.contains('recording')) {
          btn.classList.remove('recording');
        }
        if (clock.now() >= 2000 && !scoreNode.textContent) {
          scoreNode.textContent = '87';
        }
      },
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });

    expect(outcome).toBe('done');
    expect(clickCount).toBe(1);
  });

  it('pad=1.3s 重试前刷新基线：不会把第 1 轮残留低分在 1.5s 内误判为第 2 轮失败', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-study-sentence">
          <div class="score_layout"></div>
          <div class="component-htmlview">can</div>
          <div class="question-audio"><audio src="https://cdn/can.mp3"></audio></div>
          <button class="record-icon button-record">mic</button>
        </div>
      </div>
    `);
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const scoreNode = doc.querySelector('.score_layout')!;
    const btn = doc.querySelector('.button-record')!;
    const clock = fakeClock();
    let round = 0;
    let round2StoppedAt: number | null = null;

    btn.addEventListener('click', () => {
      if (btn.classList.contains('recording')) {
        btn.classList.remove('recording');
        if (round === 1) {
          scoreNode.textContent = '45';
        } else if (round === 2) {
          round2StoppedAt = clock.now();
        }
        return;
      }
      round += 1;
      mic.calls += 1;
      btn.classList.add('recording');
    });

    const question: Question = {
      number: 1,
      text: 'can',
      q_type: QuestionType.RECORD,
      element: doc.querySelector('.layoutBody-container'),
      record_items: [{ text: 'can', url: 'https://cdn/can.mp3' }],
    };
    const outcome = await solveRecordQuestion(question, {
      win,
      config: baseConfig(),
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        // 第 2 轮停录后 2.5s 才返回 88 分（超过 1.5s），期间旧低分 45 仍停留在 DOM 上
        if (round === 2 && round2StoppedAt !== null && clock.now() - round2StoppedAt >= 2500) {
          scoreNode.textContent = '88';
        }
      },
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
    });

    expect(outcome).toBe('done');
    expect(round).toBe(2);
    expect(scoreNode.textContent).toBe('88');
  });
});

describe('v2 multi-line dialogue speaking (Unit 5 Oral practice 2 & 4) regressions', () => {
  it('Oral practice 2：5 行对话共用 1 个录音按钮且第 3 句含 of/off 下划线时，朗读全部 5 句并去掉每行 Andy:/Janet:', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">
        <div class="component-htmlview">Directions: Now read the conversation aloud. Make sure you pronounce <em>off</em> and <em>of</em> correctly.</div>
      </div>
      <div class="layoutBody-container">
        <div class="oral-paragraph-container">
          <div class="score_layout">54</div>
          <div class="component-htmlview"><strong>Andy:</strong> Oh, there you are. Right, are you ready?</div>
          <div class="component-htmlview"><strong>Janet:</strong> I'm ready. Where are we going?</div>
          <div class="component-htmlview"><strong>Andy:</strong> First <u>of</u><span class="underline"></span> all, we need to go back to the studio and collect the equipment. Then, we're <u>off</u> to one <u>of</u> my favorite places as a kid.</div>
          <div class="component-htmlview"><strong>Janet:</strong> Where's that?</div>
          <div class="component-htmlview"><strong>Andy:</strong> The Science Museum. I used to spend nearly all of my school holidays there.</div>
          <div class="record-button-group">
            <button class="record-icon button-record">mic</button>
          </div>
          <div>准确度：43 流利度：85 完整度：47</div>
        </div>
      </div>
    `);
    const btn = doc.querySelector('.button-record')!;
    // 即便 Fiber 中存在仅含第 3 句的单句片段，也不得覆盖完整 5 句原文
    (btn as unknown as Record<string, unknown>).__reactFiber$u5 = {
      memoizedProps: {
        refText:
          "First of all, we need to go back to the studio and collect the equipment. Then, we're off to one of my favorite places as a kid.",
      },
      return: null,
    };
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    btn.addEventListener('click', () => {
      mic.calls += 1;
      doc.querySelector('.score_layout')!.textContent = '94';
    });

    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].needs_speech_script).toBe(false);
    expect(parsed[0].record_items?.[0].text).not.toContain('____');

    const spoken: string[] = [];
    const clock = fakeClock();
    const outcome = await solveRecordQuestion(parsed[0], {
      win,
      config: baseConfig(),
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });

    expect(outcome).toBe('done');
    expect(spoken).toEqual([
      "Oh, there you are. Right, are you ready? I'm ready. Where are we going? First of all, we need to go back to the studio and collect the equipment. Then, we're off to one of my favorite places as a kid. Where's that? The Science Museum. I used to spend nearly all of my school holidays there.",
    ]);
  });

  it('Oral practice 4：5 行对话以兄弟节点平铺在录音按钮前（无下划线）时，按顺序合并全部 5 句而不是只读最后一句', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container">
        <div class="component-htmlview">Directions: Read the conversation aloud with proper intonation.</div>
      </div>
      <div class="layoutBody-container">
        <div class="dialogue-block">
          <div class="line-row"><div class="component-htmlview">Andy: Excuse me, could you tell me the way to the station?</div></div>
          <div class="line-row"><div class="component-htmlview">Janet: Sure, walk straight ahead for two blocks.</div></div>
          <div class="line-row"><div class="component-htmlview">Andy: And then turn left at the library?</div></div>
          <div class="line-row"><div class="component-htmlview">Janet: Right, you will see it across the street.</div></div>
          <div class="line-row"><div class="component-htmlview">Andy: Thanks a lot for your help!</div></div>
          <div class="record-button-group">
            <div class="score_layout">0</div>
            <button class="record-icon button-record">mic</button>
          </div>
        </div>
      </div>
    `);
    const btn = doc.querySelector('.button-record')!;
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    btn.addEventListener('click', () => {
      mic.calls += 1;
      doc.querySelector('.score_layout')!.textContent = '92';
    });

    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    expect(parsed).toHaveLength(1);
    const spoken: string[] = [];
    const clock = fakeClock();
    const outcome = await solveRecordQuestion(parsed[0], {
      win,
      config: baseConfig(),
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });

    expect(outcome).toBe('done');
    expect(spoken).toEqual([
      'Excuse me, could you tell me the way to the station? Sure, walk straight ahead for two blocks. And then turn left at the library? Right, you will see it across the street. Thanks a lot for your help!',
    ]);
  });

  it('单 .component-htmlview 内嵌多个 <p> 对话行时保留换行边界并逐行剥离说话人标签', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="oral-paragraph-container">
          <div class="component-htmlview">
            <p><strong>Andy:</strong> Ready to start?</p>
            <p><strong>Janet:</strong> Yes, let's go!</p>
            <p><strong>Dr. Smith:</strong> Follow me please.</p>
          </div>
          <div class="score_layout">0</div>
          <button class="record-icon button-record">mic</button>
        </div>
      </div>
    `);
    const btn = doc.querySelector('.button-record')!;
    const mic = fakeVirtualMic(1.0) as { calls: number };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    btn.addEventListener('click', () => {
      mic.calls += 1;
      doc.querySelector('.score_layout')!.textContent = '95';
    });

    const parsed = new V2QuestionParser({ win }).parseAll(doc);
    const spoken: string[] = [];
    const clock = fakeClock();
    const outcome = await solveRecordQuestion(parsed[0], {
      win,
      config: baseConfig(),
      aiClient: null,
      synthesizer: {
        synthesize: async (text: string) => {
          spoken.push(text);
          return new Uint8Array([1, 2, 3]).buffer;
        },
      },
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });

    expect(outcome).toBe('done');
    expect(spoken).toEqual(["Ready to start? Yes, let's go! Follow me please."]);
  });
});
