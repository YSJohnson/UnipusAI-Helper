// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { PublishAnswerExecutor } from '../src/solvers/v3Executor';
import {
  GROUP_KINDS,
  PublishQuestionParser,
  type PublishGroupRef,
  type PublishQuestion,
} from '../src/solvers/v3Parser';
import {
  V3_EVALUATION_RADIOS,
  V3_SORT_DOWN_TOKENS,
  V3_SORT_MOVE_BUTTONS,
  V3_SORT_UP_TOKENS,
  V3_TRUE_FALSE_OPTIONS,
} from '../src/solvers/v3Selectors';
import { QuestionType } from '../src/types/models';

function createWindow(
  html: string,
  url = 'https://ipub.unipus.cn/learner/course-v3/abc',
): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
}

function groupOf(doc: Document, id: string): PublishGroupRef {
  const element = doc.getElementById(id)!;
  const type = element.getAttribute('data-ipublish-question-group-type') ?? '';
  return { element, type, kind: GROUP_KINDS[type] ?? 'unknown', visible: true };
}

describe('v3 题型选择器回退补齐与常量集中', () => {
  it('选择器常量数组集中包含判断题 / 量表 / 排序回退项', () => {
    expect(V3_TRUE_FALSE_OPTIONS).toContain('[role="radio"]');
    expect(V3_TRUE_FALSE_OPTIONS).toContain('button');
    expect(V3_EVALUATION_RADIOS).toContain('input[type="radio"]');
    expect(V3_EVALUATION_RADIOS).toContain('[aria-posinset]');
    expect(V3_SORT_MOVE_BUTTONS.length).toBeGreaterThan(0);
    expect(V3_SORT_UP_TOKENS).toContain('上移');
    expect(V3_SORT_DOWN_TOKENS).toContain('下移');
  });

  it('判断题在无 data-option-value 时回退 role=radio 选项', async () => {
    const { win, doc } = createWindow(`
      <div id="tf">
        <div role="radio" aria-label="True" data-value="T">True</div>
        <div role="radio" aria-label="False" data-value="F">False</div>
      </div>
    `);
    const clicked: string[] = [];
    for (const option of doc.querySelectorAll('#tf [role="radio"]')) {
      option.addEventListener('click', () => {
        clicked.push(option.getAttribute('aria-label') ?? '');
        option.classList.add('selected');
      });
    }
    const root = doc.getElementById('tf')!;
    const question = {
      number: 1,
      text: 'The statement is true.',
      q_type: QuestionType.TRUE_FALSE,
      element: root,
      options: [],
      blank_count: 1,
      group_kind: 'true_false',
      group_type: 'true_false',
    } as unknown as PublishQuestion;
    const executor = new PublishAnswerExecutor({ win });
    const ok = await executor.executeGroup(
      { element: root, type: 'true_false_group', kind: 'true_false', visible: true },
      [question],
      ['T'],
      { exactOfficialMode: true },
    );
    expect(ok).toBe(true);
    expect(clicked).toEqual(['True']);
  });

  it('判断题回退 button 选项（正确 / 错误）', async () => {
    const { win, doc } = createWindow(`
      <div id="tf-btn">
        <button type="button">正确</button>
        <button type="button">错误</button>
      </div>
    `);
    const clicked: string[] = [];
    for (const option of doc.querySelectorAll('#tf-btn button')) {
      option.addEventListener('click', () => clicked.push(option.textContent ?? ''));
    }
    const root = doc.getElementById('tf-btn')!;
    const question = {
      number: 1,
      text: 'False statement.',
      q_type: QuestionType.TRUE_FALSE,
      element: root,
      options: [],
      blank_count: 1,
      group_kind: 'true_false',
      group_type: 'true_false',
    } as unknown as PublishQuestion;
    const ok = await new PublishAnswerExecutor({ win }).executeGroup(
      { element: root, type: 'true_false_group', kind: 'true_false', visible: true },
      [question],
      ['F'],
      { exactOfficialMode: true },
    );
    expect(ok).toBe(true);
    expect(clicked).toEqual(['错误']);
  });

  it('量表回退 input[type=radio]，并把「5分」去掉「分」后按选项文本匹配', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="evaluation_group" id="eval">
        <div data-question-id="q1" data-ipublish-question-type="evaluation">
          <div class="editor-content">Rate it</div>
          <label><input type="radio" name="rate" value="1">1</label>
          <label><input type="radio" name="rate" value="2">2</label>
          <label><input type="radio" name="rate" value="3">3</label>
          <label><input type="radio" name="rate" value="4">4</label>
          <label><input type="radio" name="rate" value="5">5</label>
        </div>
      </div>
    `);
    const parser = new PublishQuestionParser({ win });
    const group = groupOf(doc, 'eval');
    const questions = parser.parseGroup(group);
    expect(questions).toHaveLength(1);
    expect(questions[0].is_evaluation).toBe(true);
    expect(questions[0].options?.map((option) => option.text)).toEqual(['1', '2', '3', '4', '5']);
    expect(questions[0].options?.map((option) => option.letter)).toEqual(['A', 'B', 'C', 'D', 'E']);

    const ok = await new PublishAnswerExecutor({ win }).executeGroup(
      group,
      questions,
      ['5分'],
      { exactOfficialMode: true },
    );
    expect(ok).toBe(true);
    const radios = [...doc.querySelectorAll<HTMLInputElement>('#eval input[type="radio"]')];
    expect(radios[4].checked).toBe(true);
    expect(radios[0].checked).toBe(false);
  });

  it('量表回退 aria-posinset 选项（无 role=radio）', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="evaluation_group" id="eval-aria">
        <div data-question-id="q1" data-ipublish-question-type="evaluation">
          <div class="editor-content">Rate it</div>
          <div aria-posinset="1" class="score">1</div>
          <div aria-posinset="2" class="score">2</div>
          <div aria-posinset="3" class="score">3</div>
        </div>
      </div>
    `);
    const clicked: string[] = [];
    for (const option of doc.querySelectorAll('#eval-aria [aria-posinset]')) {
      option.addEventListener('click', () => {
        clicked.push(option.getAttribute('aria-posinset') ?? '');
        option.classList.add('selected');
      });
    }
    const parser = new PublishQuestionParser({ win });
    const group = groupOf(doc, 'eval-aria');
    const questions = parser.parseGroup(group);
    expect(questions[0].options?.length).toBe(3);
    const ok = await new PublishAnswerExecutor({ win }).executeGroup(group, questions, ['3分'], {
      exactOfficialMode: true,
    });
    expect(ok).toBe(true);
    expect(clicked).toEqual(['3']);
  });

  it('排序拖拽失败后按上移 / 下移按钮逐步重排', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="sequence_group" id="sort">
        <div data-question-id="q1" data-ipublish-question-type="sequence">
          <div class="editor-content">Order them</div>
          <div class="rows">
            <div data-optionid="A" data-index="0">
              <span>Alpha</span>
              <button type="button" aria-label="上移">上移</button>
              <button type="button" aria-label="下移">下移</button>
            </div>
            <div data-optionid="B" data-index="1">
              <span>Beta</span>
              <button type="button" aria-label="上移">上移</button>
              <button type="button" aria-label="下移">下移</button>
            </div>
            <div data-optionid="C" data-index="2">
              <span>Gamma</span>
              <button type="button" aria-label="上移">上移</button>
              <button type="button" aria-label="下移">下移</button>
            </div>
          </div>
        </div>
      </div>
    `);
    const container = doc.querySelector('#sort .rows')!;
    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-optionid][data-index]')];
    const swap = (row: Element, direction: -1 | 1): void => {
      const list = rows();
      const index = list.indexOf(row as HTMLElement);
      const other = list[index + direction];
      if (!other) return;
      if (direction < 0) container.insertBefore(row, other);
      else container.insertBefore(other, row);
      rows().forEach((item, position) => item.setAttribute('data-index', String(position)));
    };
    for (const row of rows()) {
      row.querySelector<HTMLButtonElement>('[aria-label="上移"]')!.addEventListener('click', () => {
        swap(row, -1);
      });
      row.querySelector<HTMLButtonElement>('[aria-label="下移"]')!.addEventListener('click', () => {
        swap(row, 1);
      });
    }
    const parser = new PublishQuestionParser({ win });
    const questions = parser.parseGroup(groupOf(doc, 'sort'));
    expect(questions[0].q_type).toBe(QuestionType.SORTING);
    const executor = new PublishAnswerExecutor({ win, sleepFn: async () => undefined });
    const reorder = (
      executor as unknown as {
        _reorderSortingWithButtons(
          question: PublishQuestion,
          targetIds: readonly string[],
          signal?: AbortSignal,
        ): Promise<boolean>;
      }
    )._reorderSortingWithButtons.bind(executor);
    const ok = await reorder(questions[0], ['C', 'A', 'B']);
    expect(ok).toBe(true);
    expect(rows().map((row) => row.getAttribute('data-optionid'))).toEqual(['C', 'A', 'B']);
    expect(rows().map((row) => row.getAttribute('data-index'))).toEqual(['0', '1', '2']);
  });
});
