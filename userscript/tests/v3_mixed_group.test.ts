// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { answerApiConvert } from '../src/api/answerApi';
import { PublishTaskScope } from '../src/browser/navigator';
import { DEFAULT_CONFIG } from '../src/core/config';
import { TaskOrchestrator } from '../src/solvers/orchestrator';
import { PublishAnswerExecutor } from '../src/solvers/v3Executor';
import { GROUP_KINDS, PublishQuestionParser, type PublishGroupRef } from '../src/solvers/v3Parser';
import { QuestionType, type UserConfig } from '../src/types/models';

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

const mixedGroup = `
<div data-ipublish-question-group-type="single_choice_group" id="g-mixed">
  <div data-question-id="q-choice" data-ipublish-question-type="single_choice">
    <div class="editor-content">1. Pick one</div>
    <div class="options">
      <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha</div></div>
      <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta</div></div>
    </div>
    <button data-ipublish-event-type="question-submit">提交</button>
  </div>
  <div data-question-id="q-fill" data-ipublish-question-type="fill_blanks">
    <div class="editor-content">2. (1) ____</div>
    <span data-dig-empty-id="b1"><input id="f1"></span>
    <button data-ipublish-event-type="question-submit">提交</button>
  </div>
  <div data-question-id="q-tf" data-ipublish-question-type="true_false">
    <div class="editor-content">3. The statement is true.</div>
    <div data-option-value="T" class="answer_option">True</div>
    <div data-option-value="F" class="answer_option">False</div>
    <button data-ipublish-event-type="question-submit">提交</button>
  </div>
</div>`;

function groupOf(doc: Document, id: string): PublishGroupRef {
  const element = doc.getElementById(id)!;
  const type = element.getAttribute('data-ipublish-question-group-type') ?? '';
  return { element, type, kind: GROUP_KINDS[type] ?? 'unknown', visible: true };
}

describe('v3 混排组按子题类型分派', () => {
  it('混排组逐节点按 data-ipublish-question-type 解析并携带各自 kind/type', () => {
    const { win, doc } = createWindow(mixedGroup);
    const questions = new PublishQuestionParser({ win }).parseGroup(groupOf(doc, 'g-mixed'));
    expect(questions.map((question) => question.question_id)).toEqual([
      'q-choice',
      'q-fill',
      'q-tf',
    ]);
    expect(questions.map((question) => question.q_type)).toEqual([
      QuestionType.SINGLE_CHOICE,
      QuestionType.FILL_IN,
      QuestionType.TRUE_FALSE,
    ]);
    expect(questions.map((question) => question.group_kind)).toEqual([
      'choice',
      'fill',
      'true_false',
    ]);
    expect(questions.map((question) => question.group_type)).toEqual([
      'single_choice',
      'fill_blanks',
      'true_false',
    ]);
    expect(questions.map((question) => question.number)).toEqual([1, 2, 3]);
    expect(questions[0].options?.map((option) => option.letter)).toEqual(['A', 'B']);
    expect(questions[2].options?.length).toBe(2);
  });

  it('执行器按题级 group_kind 分派到选项 / 填空 / 判断题处理器', async () => {
    const { win, doc } = createWindow(mixedGroup);
    const selected = new Set<string>();
    for (const option of doc.querySelectorAll('.answer_option')) {
      option.addEventListener('click', () => {
        selected.add(
          `${option.closest('[data-question-id]')?.getAttribute('data-question-id')}:` +
            option.getAttribute('data-option-value'),
        );
        option.classList.add('selected');
      });
    }
    const parser = new PublishQuestionParser({ win });
    const group = groupOf(doc, 'g-mixed');
    const questions = parser.parseGroup(group);
    const executor = new PublishAnswerExecutor({ win });
    const ok = await executor.executeGroup(group, questions, ['A', 'hello', 'T'], {
      exactOfficialMode: true,
    });
    expect(ok).toBe(true);
    expect(selected.has('q-choice:A')).toBe(true);
    expect(selected.has('q-tf:T')).toBe(true);
    expect((doc.getElementById('f1') as HTMLInputElement).value).toBe('hello');
  });

  it('官方答案转换按子题类型分别校验（混排 choice + fill）', () => {
    const { win, doc } = createWindow(mixedGroup);
    const questions = new PublishQuestionParser({ win }).parseGroup(groupOf(doc, 'g-mixed'));
    const mixedChoiceFill = [questions[0], questions[1]];
    expect(answerApiConvert(mixedChoiceFill, [['A'], ['hello']])).toEqual(['A', 'hello']);
    // 子题类型不同，不能把填空答案当选项字母
    expect(answerApiConvert(mixedChoiceFill, [['hello'], ['A']])).toBeNull();
  });

  it('作答结果汇总各子题题型，供低分重做白名单按子题类型判断', async () => {
    const { win, doc } = createWindow(mixedGroup);
    for (const option of doc.querySelectorAll('.answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const executor = new PublishAnswerExecutor({ win });
    const execute = vi.spyOn(executor, 'executeGroup').mockResolvedValue(true);
    const ask = vi.fn().mockResolvedValue('1. A\n2. hello\n3. T');
    const orchestrator = new TaskOrchestrator({
      win,
      config: config(),
      aiClient: { enabled: true, ask },
      answerProvider: null,
      v3Executor: executor,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(result.question_types).toEqual(
      expect.arrayContaining([
        QuestionType.SINGLE_CHOICE,
        QuestionType.FILL_IN,
        QuestionType.TRUE_FALSE,
      ]),
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
