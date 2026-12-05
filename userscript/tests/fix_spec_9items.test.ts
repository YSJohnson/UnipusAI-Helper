// 真机测试 9 类问题的回归测试（纯离线 JSDOM）。
// 每个 describe 对应 fix_spec.md 的 #1 - #9 中一项。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '../src/core/config';
import { QuestionType, type Question } from '../src/types/models';
import { readSubmittedAverageScore } from '../src/browser/domUtils';
import { DEFAULT_VERIFY_OPEN_MS } from '../src/browser/navigator';
import { AppRunner } from '../src/engine/runner';
import { V2QuestionParser } from '../src/solvers/v2Parser';
import { V2AnswerExecutor } from '../src/solvers/v2Executor';
import { TaskOrchestrator } from '../src/solvers/orchestrator';
import { answerPopupQuestion, detectPopupQuestion, solveAudioQuestion } from '../src/solvers/mediaSolvers';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

const PLAYER_URL = 'https://ucontent.unipus.cn/pc.html#/course-v2:abc/courseware/unit1/task1';

function createWindow(
  html: string,
  url = PLAYER_URL,
): { win: Window & typeof globalThis; doc: Document; dom: JSDOM } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  const win = dom.window as unknown as Window & typeof globalThis;
  return { win, doc: win.document, dom };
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

function baseConfig(extra: Record<string, unknown> = {}): typeof DEFAULT_CONFIG {
  return { ...DEFAULT_CONFIG, ...extra } as typeof DEFAULT_CONFIG;
}

function logs(): { text: string[]; hook: (message: string) => void } {
  const text: string[] = [];
  return { text, hook: (message: string) => void text.push(String(message)) };
}

/** 极简 mock parser：只回放给定题目。 */
function mockParser(
  questions: Question[],
  extra: Record<string, unknown> = {},
): V2QuestionParser {
  return {
    parseAll: () => questions,
    incomplete: false,
    pageNeedsAnswer: () => true,
    ...extra,
  } as unknown as V2QuestionParser;
}

function mediaStub(overrides: Record<string, unknown> = {}): never {
  return {
    solveVideoQuestion: async () => true,
    solveAudioQuestion: async () => true,
    solveRecordQuestion: async () => 'done',
    preprocessAudioTranscriptIfNeeded: async () => true,
    ...overrides,
  } as never;
}

// --------------------------------------------------------------------------- //
// #1 拖拽排序题
// --------------------------------------------------------------------------- //

const SORTING_HTML = `
  <div class="layoutBody-container"><div class="question-common-abs-reply question-sequence">
    <div id="sortableListWrapper" class="sortable-list-wrapper">
      <div class="sortable-list-question-no"><strong>1</strong></div>
      <div class="sequence-reply-view-item-text"><span>A.</span> alpha</div>
      <div class="sortable-list-question-no"><strong>2</strong></div>
      <div class="sequence-reply-view-item-text"><span>B.</span> beta</div>
      <div class="sortable-list-question-no"><strong>3</strong></div>
      <div class="sequence-reply-view-item-text"><span>C.</span> gamma</div>
      <div class="sortable-list-question-no"><strong>4</strong></div>
      <div class="sequence-reply-view-item-text"><span>D.</span> delta</div>
    </div>
  </div></div>
`;

function sortingLetters(doc: Document): string[] {
  return [...doc.querySelectorAll('.sortable-list-wrapper .sequence-reply-view-item-text')].map(
    (element) => (element.querySelector('span')?.textContent ?? '').replace('.', '').trim(),
  );
}

/** 挂一个 react-sortable-hoc 风格的 `onSortEnd`：数组移动并同步重排 DOM。 */
function attachSortableFiber(
  wrapper: Element,
  options: { apply?: boolean } = {},
): { calls: Array<{ oldIndex: number; newIndex: number }> } {
  const calls: Array<{ oldIndex: number; newIndex: number }> = [];
  const apply = options.apply !== false;
  const onSortEnd = (event: { oldIndex: number; newIndex: number }): void => {
    calls.push({ oldIndex: event.oldIndex, newIndex: event.newIndex });
    if (!apply) return;
    const items = [...wrapper.querySelectorAll('.sequence-reply-view-item-text')];
    const [moved] = items.splice(event.oldIndex, 1);
    items.splice(event.newIndex, 0, moved);
    for (const item of items) wrapper.appendChild(item);
  };
  (wrapper as unknown as Record<string, unknown>)['__reactFiber$test'] = {
    memoizedProps: { onSortEnd },
  };
  return { calls };
}

describe('#1 排序题（react-sortable-hoc onSortEnd）', () => {
  it('每次只移动一项、按 DOM 真值重新计算索引，得到官方答案顺序', async () => {
    const { win, doc } = createWindow(SORTING_HTML);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.SORTING);
    const wrapper = doc.querySelector('#sortableListWrapper')!;
    const fiber = attachSortableFiber(wrapper);

    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, 'C D A B')).toBe(true);

    expect(sortingLetters(doc)).toEqual(['C', 'D', 'A', 'B']);
    // 逐位修正：C(2→0) 再 D(3→1)，绝不拿旧快照一次性移动
    expect(fiber.calls).toEqual([
      { oldIndex: 2, newIndex: 0 },
      { oldIndex: 3, newIndex: 1 },
    ]);
  });

  it('作答失败（顺序无法确认）时编排器不点提交', async () => {
    const { win, doc } = createWindow(
      `${SORTING_HTML}<a class="btn" id="submit">提 交</a>`,
    );
    let submitClicks = 0;
    doc.querySelector('#submit')!.addEventListener('click', () => {
      submitClicks += 1;
      doc.querySelector('#submit')!.remove();
    });
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const log = logs();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'C D A B' },
      answerProvider: null,
      log: log.hook,
      v2Executor: { execute: async () => false } as unknown as V2AnswerExecutor,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({
      doc,
      win,
      readyTimeoutMs: 0,
      submitTimeoutMs: 0,
    });
    expect(question.q_type).toBe(QuestionType.SORTING);
    expect(result.outcome).toBe('error');
    expect(submitClicks).toBe(0);
    expect(log.text.some((message) => message.includes('作答失败'))).toBe(true);
  });
});

// --------------------------------------------------------------------------- //
// #2 视频弹窗题 + 播完提交
// --------------------------------------------------------------------------- //

const POPUP_HTML = `
  <div class="layoutBody-container"><div class="popupBox question-common-abs-choice">
    <p class="html-view">Which of the following does NOT reflect cognitive bias?</p>
    <div class="option"><span class="caption">A</span><div class="content">Confirmation bias.</div></div>
    <div class="option"><span class="caption">B</span><div class="content">Critical thinking.</div></div>
    <div class="option"><span class="caption">C</span><div class="content">Halo effect.</div></div>
    <button class="submit-btn">提交</button>
  </div></div>
`;

function popupFixture(): {
  win: Window & typeof globalThis;
  doc: Document;
  clicked: string[];
  popup: NonNullable<ReturnType<typeof detectPopupQuestion>>;
} {
  const { win, doc } = createWindow(POPUP_HTML);
  const clicked: string[] = [];
  for (const option of doc.querySelectorAll('.option')) {
    option.addEventListener('click', () => {
      clicked.push((option.querySelector('.caption')?.textContent ?? '').trim());
    });
  }
  doc.querySelector('.submit-btn')!.addEventListener('click', () => {
    doc.querySelector('.popupBox')?.remove();
  });
  const popup = detectPopupQuestion(doc, win)!;
  expect(popup.options.map((option) => option.letter)).toEqual(['A', 'B', 'C']);
  return { win, doc, clicked, popup };
}

describe('#2 视频弹窗题与播完提交', () => {
  it('优先用官方答案（否定题不会被关键词匹配带偏）', async () => {
    const { popup, clicked, win } = popupFixture();
    const log = logs();
    const ask = vi.fn(async () => 'C');
    const clock = fakeClock();
    expect(
      await answerPopupQuestion(popup, {
        log: log.hook,
        now: clock.now,
        sleepFn: clock.sleepFn,
        aiClient: { enabled: true, ask },
        transcript: 'critical thinking is a skill and a bias is a halo effect',
        officialAnswer: () => 'B',
      }),
    ).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(clicked).toEqual(['B']);
    expect(log.text.some((message) => message.includes('官方答案'))).toBe(true);
  });

  it('无官方答案 / 无转写时也问 AI，并显式要求处理 NOT', async () => {
    const { popup, clicked, win } = popupFixture();
    const log = logs();
    const prompts: string[] = [];
    const clock = fakeClock();
    expect(
      await answerPopupQuestion(popup, {
        log: log.hook,
        now: clock.now,
        sleepFn: clock.sleepFn,
        aiClient: {
          enabled: true,
          ask: async (prompt: string) => {
            prompts.push(prompt);
            return 'B';
          },
        },
      }),
    ).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('NOT');
    expect(clicked).toEqual(['B']);
    expect(log.text.some((message) => message.includes('AI'))).toBe(true);
  });

  it('官方答案与 AI 都不可用时才降级到关键词匹配', async () => {
    const { popup, win } = popupFixture();
    const log = logs();
    const clock = fakeClock();
    expect(
      await answerPopupQuestion(popup, {
        log: log.hook,
        now: clock.now,
        sleepFn: clock.sleepFn,
        transcript: 'halo effect halo effect halo effect',
      }),
    ).toBe(true);
    expect(log.text.some((message) => message.includes('关键词匹配'))).toBe(true);
  });

  it('视频播放结束后自动点击「提 交」并读取成绩', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container"><div class="question-video-popup">
        <video src="https://cdn/v.mp4"></video>
      </div></div>
      <a class="btn" id="submit">提 交</a>
    `);
    const submit = doc.querySelector('#submit')!;
    let submitClicks = 0;
    submit.addEventListener('click', () => {
      submitClicks += 1;
      submit.remove();
    });
    const log = logs();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: null,
      answerProvider: null,
      log: log.hook,
      v2Parser: mockParser([
        {
          number: 1,
          text: '',
          q_type: QuestionType.VIDEO,
          element: doc.querySelector('.question-video-popup'),
        },
      ]),
      media: mediaStub(),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('done');
    expect(submitClicks).toBe(1);
    expect(log.text.some((message) => message.includes('点击提交'))).toBe(true);
  });
});

// --------------------------------------------------------------------------- //
// #3 讨论区发帖
// --------------------------------------------------------------------------- //

const DISCUSSION_HTML = `
  <div class="layout-container discussion-view">
    <div class="ds-discussion-bottom">
      <div class="ds-discussion-bottom-textArea-container">
        <div class="uai-bbs-ant-input-textarea">
          <textarea class="uai-bbs-ant-input" placeholder="写评论"></textarea>
        </div>
        <button class="uai-bbs-ant-btn uai-bbs-ant-btn-default submit-btn submit-btn-disabled" disabled>发 布</button>
      </div>
    </div>
    <div class="ds-discussion-comment-list">全部评论（0）</div>
  </div>
`;

describe('#3 讨论区发帖（UAI BBS SDK）', () => {
  it('写入 .uai-bbs-ant-input、等按钮解除禁用后点「发 布」', async () => {
    const { win, doc } = createWindow(DISCUSSION_HTML);
    const textarea = doc.querySelector('textarea') as HTMLTextAreaElement;
    const button = doc.querySelector('button.submit-btn') as HTMLButtonElement;
    textarea.addEventListener('input', () => {
      if (textarea.value.trim()) {
        button.disabled = false;
        button.classList.remove('submit-btn-disabled');
        button.removeAttribute('disabled');
      }
    });
    let posted = '';
    button.addEventListener('click', () => {
      posted = textarea.value;
      textarea.value = '';
      doc.querySelector('.ds-discussion-comment-list')!.textContent = '全部评论（1）';
    });

    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.DISCUSSION_BOARD);
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      now: clock.now,
      sleepFn: clock.sleepFn,
      discussionTimeoutMs: 200,
    });
    expect(await exec.execute(question, 'Cognitive bias is a systematic pattern of deviation.')).toBe(
      true,
    );
    expect(posted).toContain('Cognitive bias');
  });

  it('找不到「发 布」按钮时保留未完成', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-container discussion-view">
        <div class="ds-discussion-bottom">
          <div class="ds-discussion-bottom-textArea-container">
            <textarea class="uai-bbs-ant-input"></textarea>
          </div>
        </div>
      </div>
    `);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, 'some reply')).toBe(false);
  });
});

// --------------------------------------------------------------------------- //
// #4 量表评分 / 滑块评估
// --------------------------------------------------------------------------- //

const EVALUATION_HTML = `
  <div class="layoutBody-container"><div class="pc-question-evaluation question-abs-question">
    <div class="evaluation-slider-reply-wrapper">
      <div class="component-htmlview evaluation-slider-reply-wrapper_ques_title">I can use the new words.</div>
      <div class="evaluation-slider-reply-component-wrapper">
        <div class="evaluation-slider-reply-component-wrapper_option">
          <div class="evaluation-slider-reply-component-wrapper_option_content">
            <div class="evaluation-slider-reply-component-wrapper_option_content_wrapper">
              <div class="evaluation-slider-reply-component-wrapper_option_content_wrapper_child">
                ${[1, 2, 3, 4, 5]
                  .map(
                    (value) =>
                      `<span class="evaluation-slider-reply-component-wrapper_option_content_wrapper_child_unselected evaluation-slider-reply-component-wrapper_option_item">${value}</span>`,
                  )
                  .join('')}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <a class="btn">提 交</a>
  </div></div>
`;

describe('#4 量表评分题', () => {
  it('解析为 EVALUATION，并为每行点选一个有效评分', async () => {
    const { win, doc } = createWindow(EVALUATION_HTML);
    const items = [...doc.querySelectorAll<HTMLElement>(
      '.evaluation-slider-reply-component-wrapper_option_item',
    )];
    const picked: string[] = [];
    for (const item of items) {
      item.addEventListener('click', () => {
        picked.push(item.textContent ?? '');
        for (const sibling of items) {
          sibling.className = sibling.className
            .replace(/_selected/g, '_unselected')
            .replace(/_unselected$/, '_unselected');
        }
        item.className = item.className.replace(/_unselected/g, '_selected');
      });
    }
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.EVALUATION);
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, '')).toBe(true);
    expect(picked).toHaveLength(1);
    expect(items.filter((item) => /_selected/.test(item.className))).toHaveLength(1);
  });

  it('量表题不消耗 AI，选完直接提交', async () => {
    const { win, doc } = createWindow(EVALUATION_HTML);
    for (const item of doc.querySelectorAll<HTMLElement>(
      '.evaluation-slider-reply-component-wrapper_option_item',
    )) {
      item.addEventListener('click', () => {
        item.className = item.className.replace(/_unselected/g, '_selected');
      });
    }
    const ask = vi.fn(async () => 'A');
    const submit = doc.querySelector('a.btn')!;
    let submitClicks = 0;
    submit.addEventListener('click', () => {
      submitClicks += 1;
      submit.remove();
    });
    const result = await new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      sleepFn: async () => undefined,
    }).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.question_types).toContain('EVALUATION');
    expect(ask).not.toHaveBeenCalled();
    expect(submitClicks).toBe(1);
    expect(result.outcome).toBe('done');
  });
});

// --------------------------------------------------------------------------- //
// #5 uai 目录点击任务 + 播放器重复初始化
// --------------------------------------------------------------------------- //

describe('#5 目录点击任务与播放器初始化幂等', () => {
  it('点击任务后的跳转检测窗口放宽到 5s', () => {
    expect(DEFAULT_VERIFY_OPEN_MS).toBe(5000);
  });

  it('同一播放器页面只初始化一次工作台', async () => {
    const { win, doc, dom } = createWindow(
      '<!doctype html><html><body></body></html>',
      PLAYER_URL,
    );
    const runner = new AppRunner({
      win,
      doc,
      config: baseConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    await runner.onPageReady();
    await runner.onPageReady();
    const readyLogs = runner.logger.entries.filter((entry) =>
      entry.message.startsWith('页面就绪：'),
    );
    expect(readyLogs).toHaveLength(1);

    // 换到另一个任务节点（SPA hash 变化）后必须重新初始化
    win.history.pushState({}, '', '/pc.html#/course-v2:abc/courseware/unit1/task2');
    await runner.onPageReady();
    expect(
      runner.logger.entries.filter((entry) => entry.message.startsWith('页面就绪：')),
    ).toHaveLength(2);
    runner.dispose();
    dom.window.close();
  });
});

// --------------------------------------------------------------------------- //
// #6 音频精读页
// --------------------------------------------------------------------------- //

type FakeAudio = HTMLAudioElement & {
  ended?: boolean;
  currentTime?: number;
  duration?: number;
  play?: () => Promise<void>;
};

function fakeAudio(
  doc: Document,
  state: { current: number; ended: boolean; duration: number },
): FakeAudio {
  const audio = doc.querySelector('audio') as FakeAudio;
  Object.defineProperty(audio, 'currentTime', {
    configurable: true,
    get: () => state.current,
    set: (value: number) => {
      state.current = value;
    },
  });
  Object.defineProperty(audio, 'ended', { configurable: true, get: () => state.ended });
  Object.defineProperty(audio, 'duration', { configurable: true, get: () => state.duration });
  audio.play = async () => undefined;
  return audio;
}

describe('#6 音频精读页', () => {
  it('应用 video_playback_rate（2x）、静音、并从已有进度续播', async () => {
    const { win, doc } = createWindow(
      '<div class="layoutBody-container"><audio src="https://cdn/textb.mp3"></audio></div>',
    );
    const state = { current: 46.3, ended: false, duration: 380.2 };
    const audio = fakeAudio(doc, state);
    const log = logs();
    const clock = fakeClock();
    let sleeps = 0;
    const ok = await solveAudioQuestion(
      { number: 1, text: '', q_type: QuestionType.AUDIO, element: doc.body },
      {
        win,
        log: log.hook,
        now: clock.now,
        playbackRate: 2,
        sleepFn: async (ms: number) => {
          sleeps += 1;
          state.current = Math.min(state.duration, state.current + 40);
          if (sleeps >= 3) state.ended = true;
          await clock.sleepFn(ms);
        },
      },
    );
    expect(ok).toBe(true);
    expect(audio.playbackRate).toBe(2);
    expect(audio.muted).toBe(true);
    expect(state.current).toBeGreaterThan(46.3);
    expect(log.text.some((message) => message.includes('开始播放音频（静音 2x'))).toBe(true);
    expect(log.text.some((message) => message.includes('续播'))).toBe(true);
  });

  it('音频元素随页面切换被卸载时立刻中止（不等 30s 超时）', async () => {
    const { win, doc } = createWindow(
      '<div class="layoutBody-container"><audio src="https://cdn/textb.mp3"></audio></div>',
    );
    const state = { current: 0, ended: false, duration: 380.2 };
    fakeAudio(doc, state);
    const log = logs();
    const clock = fakeClock();
    let sleeps = 0;
    const ok = await solveAudioQuestion(
      { number: 1, text: '', q_type: QuestionType.AUDIO, element: doc.body },
      {
        win,
        log: log.hook,
        now: clock.now,
        sleepFn: async (ms: number) => {
          sleeps += 1;
          if (sleeps === 1) doc.querySelector('audio')!.remove();
          await clock.sleepFn(ms);
        },
      },
    );
    expect(ok).toBe(false);
    expect(sleeps).toBeLessThan(3);
    expect(log.text.some((message) => message.includes('卸载'))).toBe(true);
  });
});

// --------------------------------------------------------------------------- //
// #7 附件上传题跳过
// --------------------------------------------------------------------------- //

const UPLOAD_HTML = `
  <div class="layoutBody-container"><div class="question-multi-file-upload">
    <div class="unipus-upload-drag"><input type="file"></div>
    <textarea class="ant-input"></textarea>
  </div></div>
  <a class="btn" id="submit">提 交</a>
`;

describe('#7 附件上传题', () => {
  it('识别 .question-multi-file-upload / 拖拽上传区', () => {
    const { win, doc } = createWindow(UPLOAD_HTML);
    const parser = new V2QuestionParser({ win });
    const root = doc.querySelector('.question-multi-file-upload')!;
    expect(parser.isAttachmentUploadQuestion({ element: root } as unknown as Question)).toBe(
      true,
    );
    expect(
      parser.isAttachmentUploadQuestion({
        element: doc.querySelector('.layoutBody-container'),
      } as unknown as Question),
    ).toBe(true);
    expect(
      parser.isAttachmentUploadQuestion({
        element: doc.querySelector('#submit'),
      } as unknown as Question),
    ).toBe(false);
  });

  it('不调 AI、不填文本、不点提交，直接跳过并继续批量', async () => {
    const { win, doc } = createWindow(UPLOAD_HTML);
    const textarea = doc.querySelector('textarea') as HTMLTextAreaElement;
    const submit = doc.querySelector('#submit')!;
    let submitClicks = 0;
    submit.addEventListener('click', () => {
      submitClicks += 1;
    });
    const ask = vi.fn(async () => 'A');
    const log = logs();
    const real = new V2QuestionParser({ win });
    const result = await new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      log: log.hook,
      // 结构判定：`.question-multi-file-upload` 常被解析成 MY_VOICE_TEXT，也要跳过
      v2Parser: mockParser(
        [
          {
            number: 1,
            text: 'Write a project report.',
            q_type: QuestionType.MY_VOICE_TEXT,
            element: doc.querySelector('.question-multi-file-upload'),
            inputs: [textarea],
            needs_upload: true,
          },
        ],
        {
          isAttachmentUploadQuestion: (question: Question) =>
            real.isAttachmentUploadQuestion(question),
        },
      ),
      sleepFn: async () => undefined,
    }).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('skipped_unsupported');
    expect(ask).not.toHaveBeenCalled();
    expect(textarea.value).toBe('');
    expect(submitClicks).toBe(0);
    expect(log.text.some((message) => message.includes('附件上传题'))).toBe(true);
  });
});

// --------------------------------------------------------------------------- //
// #8 已提交解析视图
// --------------------------------------------------------------------------- //

const ANALYSIS_HTML = `
  <div class="question-common-course-page">
    <div class="component-analysis">答案解析：1. A 2. B</div>
    <div class="evaluation-comment">评分评语：很好</div>
    <a class="btn">查看答题小结</a>
  </div>
`;

describe('#8 已提交解析视图', () => {
  it('识别解析视图（无可编辑框、无提交按钮）', () => {
    const { win, doc } = createWindow(ANALYSIS_HTML);
    const parser = new V2QuestionParser({ win });
    expect(parser.isSubmittedAnalysisView(doc)).toBe(true);

    const editable = createWindow(`${ANALYSIS_HTML}<textarea class="ant-input"></textarea>`);
    expect(new V2QuestionParser({ win: editable.win }).isSubmittedAnalysisView(editable.doc)).toBe(
      false,
    );
  });

  it('解析视图返回 already_done，不报错也不重做', async () => {
    const { win, doc } = createWindow(ANALYSIS_HTML);
    const log = logs();
    const result = await new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: null,
      answerProvider: null,
      log: log.hook,
      sleepFn: async () => undefined,
    }).solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(result.outcome).toBe('already_done');
    expect(log.text.some((message) => message.includes('解析视图'))).toBe(true);
  });
});

// --------------------------------------------------------------------------- //
// #9 运行期细节
// --------------------------------------------------------------------------- //

describe('#9.1 跨题材料上下文隔离', () => {
  it('同一标签页切换任务节点时重置 AI 材料上下文', async () => {
    const { win, doc } = createWindow('<div class="layoutBody-container"></div>');
    const forceReset = vi.fn();
    const orchestrator = new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A', forceReset },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(forceReset).toHaveBeenCalledTimes(1);

    win.history.pushState({}, '', '/pc.html#/course-v2:abc/courseware/unit2/task1');
    await orchestrator.solveV2Task({ doc, win, readyTimeoutMs: 0 });
    expect(forceReset).toHaveBeenCalledTimes(2);
    expect(String(forceReset.mock.calls[1][0])).toContain('unit2/task1');
  });
});

describe('#9.2 过期单元读分', () => {
  it('优先采用「提交平均分」/ 客观题正确率', () => {
    const average = createWindow('<div>0分</div><div>提交平均分：100</div>');
    expect(readSubmittedAverageScore(average.doc)).toBe(100);

    const objective = createWindow('<div>0分</div><div>客观题正确 (8/10)</div>');
    expect(readSubmittedAverageScore(objective.doc)).toBe(80);

    const none = createWindow('<div>0分</div>');
    expect(readSubmittedAverageScore(none.doc)).toBeNull();
  });

  it('0 分但提交平均分为满分时不再误判重做', () => {
    const { win, doc, dom } = createWindow(
      '<div class="score">0分</div><div>提交平均分：100</div>',
      'https://ucontent.unipus.cn/pc.html#/course-v2:abc/courseware/unit1/task1',
    );
    const runner = new AppRunner({
      win,
      doc,
      config: baseConfig(),
      heartbeatMs: 0,
      relayPollMs: 0,
      playerReadyDelayMs: 0,
    });
    const effective = (
      runner as unknown as {
        _effectiveScore: (score: number | null, doc: Document | null) => number | null;
      }
    )._effectiveScore;
    expect(effective.call(runner, 0, doc)).toBe(100);
    expect(effective.call(runner, null, doc)).toBe(100);
    // 真 0 分（页面没有更高完成度证据）保持 0
    expect(effective.call(runner, 0, createWindow('<div>0分</div>').doc)).toBe(0);
    runner.dispose();
    dom.window.close();
  });
});

describe('#9.3 unload 监听', () => {
  it('src 中不再监听 unload（已换成 pagehide / beforeunload）', () => {
    const root = join(process.cwd(), 'src');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!name.endsWith('.ts')) continue;
        const source = readFileSync(path, 'utf8');
        if (/addEventListener\(\s*['"]unload['"]/.test(source) || /\bonunload\s*=/.test(source)) {
          offenders.push(path);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

describe('#9.4 词汇跟读手动停止', () => {
  it('用户停止时日志记为 cancelled 而不是 failed', async () => {
    const { win, doc } = createWindow('<div class="layoutBody-container"></div>');
    const log = logs();
    const controller = new AbortController();
    const result = await new TaskOrchestrator({
      config: baseConfig(),
      win,
      doc,
      aiClient: null,
      answerProvider: null,
      log: log.hook,
      v2Parser: mockParser([
        {
          number: 1,
          text: 'abandon',
          q_type: QuestionType.RECORD,
          element: doc.body,
        },
      ]),
      media: mediaStub({
        solveRecordQuestion: async () => {
          controller.abort();
          return 'failed';
        },
      }),
      sleepFn: async () => undefined,
    }).solveV2Task({ doc, win, readyTimeoutMs: 0, signal: controller.signal });
    expect(result.outcome).toBe('error');
    expect(result.reason).toBe('已停止');
    expect(log.text.some((message) => message.includes('cancelled'))).toBe(true);
    expect(log.text.some((message) => message.includes('录音题未完成'))).toBe(false);
  });
});

describe('#9.5 Review & check 表格', () => {
  it('点击 Got it 表格的每个边框图标', async () => {
    const { win, doc } = createWindow(`
      <div class="layoutBody-container">
        <div class="component-htmlview">Check what you have learned. Got it!</div>
        <table><tbody>
          <tr class="ant-table-row"><td><i class="anticon-border"></i></td><td>Useful expressions</td></tr>
          <tr class="ant-table-row"><td><i class="anticon-border"></i></td><td>Reading skills</td></tr>
        </tbody></table>
      </div>
    `);
    const icons = [...doc.querySelectorAll<HTMLElement>('.anticon-border')];
    const clicked: number[] = [];
    icons.forEach((icon, index) => icon.addEventListener('click', () => clicked.push(index)));
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect([QuestionType.CHECKLIST, QuestionType.SELF_CHECK]).toContain(question.q_type);
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, '')).toBe(true);
    expect(clicked).toEqual([0, 1]);
  });
});

// --------------------------------------------------------------------------- //
// 真机细节补测：React 原地复用节点 / 量表坐标点击 / 音频倍速被平台重置
// --------------------------------------------------------------------------- //

/**
 * 模拟真机 react-sortable-hoc：React 按下标复用同一批 DOM 节点，只原地改 innerHTML，
 * 节点引用与文档位置全程不变（真机实测 `.sequence-reply-view-item-text` 就是这样重渲染的）。
 */
function attachInPlaceSortableFiber(
  wrapper: Element,
  options: { apply?: boolean } = {},
): { calls: Array<{ oldIndex: number; newIndex: number }>; nodes: Element[] } {
  const nodes = [...wrapper.querySelectorAll<Element>('.sequence-reply-view-item-text')];
  const entries = nodes.map((node) => ({
    letter: (node.querySelector('span')?.textContent ?? '').replace('.', '').trim(),
    text: (node.textContent ?? '').replace(/^\s*[A-Za-z]\.\s*/, '').trim(),
  }));
  const calls: Array<{ oldIndex: number; newIndex: number }> = [];
  const render = (): void => {
    entries.forEach((entry, index) => {
      const node = nodes[index] as HTMLElement | undefined;
      if (node) node.innerHTML = `<span>${entry.letter}.</span> ${entry.text}`;
    });
  };
  const onSortEnd = (event: { oldIndex: number; newIndex: number }): void => {
    calls.push({ oldIndex: event.oldIndex, newIndex: event.newIndex });
    if (options.apply === false) return;
    const [moved] = entries.splice(event.oldIndex, 1);
    entries.splice(event.newIndex, 0, moved);
    render();
  };
  (wrapper as unknown as Record<string, unknown>)['__reactFiber$inplace'] = {
    memoizedProps: { onSortEnd },
  };
  return { calls, nodes };
}

describe('#1b 排序题 React 原地复用 DOM 节点', () => {
  it('只靠实时 DOM 文本逐位移动，最终达到精确目标顺序', async () => {
    const { win, doc } = createWindow(SORTING_HTML);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    expect(question.q_type).toBe(QuestionType.SORTING);
    const wrapper = doc.querySelector('#sortableListWrapper')!;
    const fiber = attachInPlaceSortableFiber(wrapper);

    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, 'C D A B')).toBe(true);

    expect(sortingLetters(doc)).toEqual(['C', 'D', 'A', 'B']);
    // 节点引用与位置都没变（React 原地复用），只有文本变了
    expect([...wrapper.querySelectorAll('.sequence-reply-view-item-text')]).toEqual(fiber.nodes);
    expect(fiber.calls).toEqual([
      { oldIndex: 2, newIndex: 0 },
      { oldIndex: 3, newIndex: 1 },
    ]);
  });

  it('React 不接受 onSortEnd 时返回 false，绝不用 appendChild 伪造顺序', async () => {
    const { win, doc } = createWindow(SORTING_HTML);
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const wrapper = doc.querySelector('#sortableListWrapper')!;
    const fiber = attachInPlaceSortableFiber(wrapper, { apply: false });
    const log = logs();

    const clock = fakeClock();
    const exec = new V2AnswerExecutor({
      win,
      now: clock.now,
      sleepFn: clock.sleepFn,
      logger: log.hook,
    });
    expect(await exec.execute(question, 'C D A B')).toBe(false);
    // 视觉顺序没被伪造，仍是平台原始顺序
    expect(sortingLetters(doc)).toEqual(['A', 'B', 'C', 'D']);
    expect(fiber.calls).toEqual([{ oldIndex: 2, newIndex: 0 }]);
    expect(log.text.some((message) => message.includes('放弃作答'))).toBe(true);
  });
});

describe('#4b 量表评估真实坐标点击', () => {
  it('派发带中心坐标的 mousedown/mouseup/click，靠移除 _unselected 判定选中', async () => {
    const { win, doc } = createWindow(EVALUATION_HTML);
    const items = [...doc.querySelectorAll<HTMLElement>(
      '.evaluation-slider-reply-component-wrapper_option_item',
    )];
    const events: Array<{ type: string; x: number; y: number }> = [];
    for (const item of items) {
      // jsdom 没有布局，getBoundingClientRect 全是 0：这里给出真机式的矩形
      item.getBoundingClientRect = () =>
        ({ left: 100, top: 40, width: 20, height: 10, right: 120, bottom: 50, x: 100, y: 40 }) as DOMRect;
      for (const type of ['mousedown', 'mouseup', 'click']) {
        item.addEventListener(type, (event) => {
          events.push({
            type,
            x: (event as MouseEvent).clientX,
            y: (event as MouseEvent).clientY,
          });
          // 真机：平台只把 `_unselected` 摘掉，不额外加 `_selected`
          item.className = item.className.replace(/_unselected/g, '');
        });
      }
    }
    const question = new V2QuestionParser({ win }).parseAll(doc)[0];
    const clock = fakeClock();
    const exec = new V2AnswerExecutor({ win, now: clock.now, sleepFn: clock.sleepFn });
    expect(await exec.execute(question, '')).toBe(true);

    expect(events.map((event) => event.type)).toEqual(['mousedown', 'mouseup', 'click']);
    for (const event of events) {
      expect(event.x).toBeCloseTo(110);
      expect(event.y).toBeCloseTo(45);
    }
    expect(items.filter((item) => /_unselected/.test(item.className))).toHaveLength(4);
  });
});

describe('#8b 音频倍速被平台重置', () => {
  it.each([1.5, 2])('同步受控播放器的 %sx 和静音设置，使每次重渲染都保持生效', async (rate) => {
    const { win, doc } = createWindow('<div class="question-audio"><audio src="https://cdn/a.mp3"></audio></div>');
    const state = { current: 12, ended: false, duration: 60 };
    const audio = fakeAudio(doc, state);
    const player = {
      state: { speed: 1, muted: false },
      speed: vi.fn((value: number) => { player.state.speed = value; }),
      mute: vi.fn((value: boolean) => { player.state.muted = value; }),
    };
    const rawPlayer = { state: null, speed: vi.fn(), mute: vi.fn() };
    (audio as unknown as Record<string, unknown>).__reactFiber$audio = {
      stateNode: audio,
      return: { stateNode: rawPlayer, return: { stateNode: player } },
    };
    const render = () => {
      audio.playbackRate = player.state.speed;
      audio.muted = player.state.muted;
    };
    audio.play = async () => { render(); };
    const clock = fakeClock();
    const samples: Array<{ rate: number; muted: boolean }> = [];
    const ok = await solveAudioQuestion(
      { number: 1, text: '', q_type: QuestionType.AUDIO, element: doc.body },
      {
        win,
        playbackRate: rate,
        now: clock.now,
        sleepFn: async (ms) => {
          render();
          samples.push({ rate: audio.playbackRate, muted: audio.muted });
          state.current += audio.playbackRate * ms / 1000;
          if (samples.length === 5) state.ended = true;
          await clock.sleepFn(ms);
        },
      },
    );
    expect(ok).toBe(true);
    expect(samples).toEqual(Array.from({ length: 5 }, () => ({ rate, muted: true })));
    expect(player.speed).toHaveBeenCalledWith(rate);
    expect(player.mute).toHaveBeenCalledWith(true);
    expect(rawPlayer.speed).not.toHaveBeenCalled();
    expect(rawPlayer.mute).not.toHaveBeenCalled();
  });

  it('平台中途把 playbackRate 改回 1 / 取消静音后，轮询里重新拉回 2x', async () => {
    const { win, doc } = createWindow(
      '<div class="layoutBody-container"><audio id="a" src="https://cdn/a.mp3"></audio></div>',
    );
    const audio = doc.querySelector('audio') as HTMLAudioElement;
    const media = { rate: 1, muted: false, current: 0, ended: false };
    Object.defineProperty(audio, 'currentTime', {
      configurable: true,
      get: () => media.current,
      set: (value: number) => {
        media.current = value;
      },
    });
    Object.defineProperty(audio, 'ended', { configurable: true, get: () => media.ended });
    Object.defineProperty(audio, 'playbackRate', {
      configurable: true,
      get: () => media.rate,
      set: (value: number) => {
        media.rate = value;
      },
    });
    Object.defineProperty(audio, 'muted', {
      configurable: true,
      get: () => media.muted,
      set: (value: boolean) => {
        media.muted = value;
      },
    });
    audio.play = async () => undefined;

    const clock = fakeClock();
    let ticks = 0;
    const rates: number[] = [];
    const tickSleep = async (ms: number): Promise<void> => {
      ticks += 1;
      media.current += 1;
      rates.push(media.rate);
      if (ticks === 1) {
        // 真机：unipus-audio-h5 播放器在 play() 启动瞬间重置倍速与静音
        media.rate = 1;
        media.muted = false;
      }
      if (ticks >= 3) media.ended = true;
      await clock.sleepFn(ms);
    };
    expect(
      await solveAudioQuestion(
        {
          number: 1,
          text: '',
          q_type: QuestionType.AUDIO,
          element: doc.querySelector('.layoutBody-container'),
        },
        { win, now: clock.now, sleepFn: tickSleep },
      ),
    ).toBe(true);
    expect(media.rate).toBe(2);
    expect(media.muted).toBe(true);
    // 重置后至少再被拉回一次
    expect(rates.filter((rate) => rate === 2).length).toBeGreaterThanOrEqual(2);
  });
});
