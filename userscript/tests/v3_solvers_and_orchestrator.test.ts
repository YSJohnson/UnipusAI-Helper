// v3 题组解析 / 作答 / 单元测试 / 编排器回归测试（纯离线 JSDOM）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { QuestionType, type Question, type UserConfig } from '../src/types/models';
import { ANSWER_API_ITEM_KINDS } from '../src/api/answerApi';
import { AccuracyController } from '../src/core/accuracyControl';
import { DEFAULT_CONFIG } from '../src/core/config';
import { PublishTaskScope } from '../src/browser/navigator';
import { installSubmitNetworkHook } from '../src/browser/bootstrap';
import {
  DROPDOWN_PLACEHOLDERS,
  GROUP_KINDS,
  TITLE_NOISE_WORDS,
  cleanPublishText,
  topLevelQuestionNodes,
  PublishQuestionParser,
  type PublishGroupRef,
  type PublishQuestion,
} from '../src/solvers/v3Parser';
import {
  preparePublishAnswers,
  PublishAnswerExecutor,
  installPointerCaptureStub,
} from '../src/solvers/v3Executor';
import {
  parseSubtitleText,
  TaskOrchestrator,
  type AnswerProviderLike,
  type AiClientLike,
} from '../src/solvers/orchestrator';
import { PromptBuilder } from '../src/api/aiClient';
import { V2AnswerExecutor } from '../src/solvers/v2Executor';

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

function parser(win?: Window | null): PublishQuestionParser {
  return new PublishQuestionParser({ win: win ?? null });
}

function groupOf(doc: Document, id: string): PublishGroupRef {
  const element = doc.getElementById(id);
  if (!element) throw new Error(`missing group ${id}`);
  const type = element.getAttribute('data-ipublish-question-group-type') ?? '';
  return {
    element,
    type,
    kind: GROUP_KINDS[type] ?? 'unknown',
    visible: true,
  };
}

const choiceGroup = `
<div data-ipublish-question-group-type="single_choice_group" id="g-choice">
  <div data-question-id="q1" data-ipublish-question-type="single_choice">
    <div class="editor-content">1. Pick one</div>
    <div class="options">
      <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha</div></div>
      <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta</div></div>
    </div>
    <button data-ipublish-event-type="question-submit">提交</button>
  </div>
</div>`;

const multipleGroup = `
<div data-ipublish-question-group-type="multiple_choice_group" id="g-multiple">
  <div data-question-id="qm" data-ipublish-question-type="multiple_choice">
    <div class="editor-content">2. Pick many</div>
    <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">One</div></div>
    <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Two</div></div>
    <div data-option-value="C" class="answer_option"><span class="option-label">C</span><div class="editor-content">Three</div></div>
  </div>
</div>`;

const evaluationGroup = `
<div data-ipublish-question-group-type="evaluation_group" id="g-eval">
  <div data-question-id="qe" data-ipublish-question-type="evaluation">
    <div class="editor-content">Rate the course</div>
    <div role="radio" aria-posinset="1" aria-checked="false">poor</div>
    <div role="radio" aria-posinset="2" aria-checked="false">ok</div>
    <div role="radio" aria-posinset="3" aria-checked="false">great</div>
    <div class="q-rates_title__x">端点标签</div>
  </div>
</div>`;

const trueFalseGroup = `
<div data-ipublish-question-group-type="true_false_group" id="g-tf">
  <div data-question-id="qt" data-ipublish-question-type="true_false">
    <div class="editor-content">3. The statement is true.</div>
    <div data-option-value="T" class="answer_option">True</div>
    <div data-option-value="F" class="answer_option">False</div>
  </div>
</div>`;

const fillGroup = `
<div data-ipublish-question-group-type="fill_blanks_group" id="g-fill">
  <div data-question-id="qf1" data-ipublish-question-type="fill_blanks">
    <div class="editor-content">(1) ____ and (2) ____.</div>
    <span data-dig-empty-id="b1"><input id="f1"></span>
    <span data-dig-empty-id="b2"><input id="f2"></span>
  </div>
  <div data-question-id="qf2" data-ipublish-question-type="fill_blanks">
    <div class="editor-content">honesty (1) ____ and (2) ____.</div>
    <span data-dig-empty-id="b3"><input id="f3"></span>
    <span data-dig-empty-id="b4"><input id="f4"></span>
  </div>
</div>`;

const textGroup = `
<div data-ipublish-question-group-type="short_answer_group" id="g-text">
  <div data-question-id="qx" data-ipublish-question-type="short_answer">
    <div class="editor-content">Translate the sentence.</div>
    <textarea placeholder="请输入"></textarea>
    <textarea id="answer-text"></textarea>
  </div>
</div>`;

const linkGroup = `
<div data-ipublish-question-group-type="text_match_group" id="g-link">
  <div class="react-flow__node" data-id="p1"><div class="react-flow__handle" data-handlepos="right"></div>1. Alpha prompt</div>
  <div class="react-flow__node" data-id="p2"><div class="react-flow__handle" data-handlepos="right"></div>2. Beta prompt</div>
  <div class="react-flow__node" data-id="o1"><div class="react-flow__handle" data-handlepos="left"></div>A. First option</div>
  <div class="react-flow__node" data-id="o2"><div class="react-flow__handle" data-handlepos="left"></div>B. Second option</div>
</div>`;

const recordGroup = `
<div data-ipublish-question-group-type="oral_sentence_scoop_group" id="g-record">
  <div class="i-record-count-down_title-wrapper">准备时长 00:02</div>
  <div data-question-id="qr" data-ipublish-question-type="record">
    <div class="editor-content">Read after me.</div>
    <div class="answer_sample-audio-wrapper"><audio src="https://cdn/sample.mp3"></audio></div>
    <button class="i-record_record-wave-wrapper">record</button>
  </div>
</div>`;

const sortingGroup = `
<div data-ipublish-question-group-type="sequence_group" id="g-sort">
  <div data-optionid="o1" data-index="0"><div class="q-drag_dragBox"></div><div class="editor-content">Alpha</div></div>
  <div data-optionid="o2" data-index="1"><div class="q-drag_dragBox"></div><div class="editor-content">Beta</div></div>
  <div data-optionid="o3" data-index="2"><div class="q-drag_dragBox"></div><div class="editor-content">Gamma</div></div>
</div>`;

// --------------------------------------------------------------------------- //
// 解析
// --------------------------------------------------------------------------- //

describe('PublishQuestionParser', () => {
  it('maps group kinds and collects groups in DOM order', () => {
    expect(GROUP_KINDS.single_choice_group).toBe('choice');
    expect(GROUP_KINDS.fill_blanks_dropdown_group).toBe('dropdown');
    expect(GROUP_KINDS.text_match_group).toBe('link_match');
    expect(GROUP_KINDS.sequence_group).toBe('sorting');
    expect(GROUP_KINDS.multi_media_upload_group).toBe('upload');
    expect(DROPDOWN_PLACEHOLDERS).toContain('请选择');
    expect(TITLE_NOISE_WORDS).toContain('已提交');

    const { win, doc } = createWindow(choiceGroup + evaluationGroup + trueFalseGroup + sortingGroup);
    const groups = parser(win).collectGroups(doc);
    expect(groups.map((group) => group.kind)).toEqual([
      'choice',
      'choice',
      'true_false',
      'sorting',
    ]);
    expect(groups[0].type).toBe('single_choice_group');
  });

  it('builds stable group keys, recognizes submitted buttons and collects passages', () => {
    const { win, doc } = createWindow(
      choiceGroup.replace('</div>\n</div>', '</div></div>') +
        `<div data-ipublish-question-group-type="rich_text_read_group" id="g-read">
           <div class="editor-content">This is a long enough reading passage for the quiz. It keeps going so the
           passage passes the 80-character collection threshold used by the v3 parser.</div>
         </div>
         <div data-ipublish-question-group-type="discussion_group" id="g-disc"><div class="editor-content">Discuss it.</div></div>`,
    );
    const p = parser(win);
    const groups = p.collectGroups(doc);
    const choice = groups.find((group) => group.kind === 'choice')!;
    expect(p.groupKey(choice.element)).toContain('single_choice_group:g-choice:q1');
    expect(p.groupSubmitted(choice.element)).toBe(false);
    choice.element.querySelector('button')!.textContent = '重新作答';
    expect(p.groupSubmitted(choice.element)).toBe(true);

    const passages = p.collectPassages(groups);
    expect(passages).toHaveLength(1);
    expect(passages[0]).toContain('reading passage');
  });

  it('collects group direction from preceding blocks, title and group content', () => {
    const { win, doc } = createWindow(`
      <div class="base-paragraph"><div class="editor-content">Read the directions.</div></div>
      <div class="base-paragraph"><div class="editor-content">Then answer.</div></div>
      <div data-ipublish-question-group-type="single_choice_group" id="g-dir">
        <div class="title-content">Choose the best answer.</div>
        <div class="editor-content group-note">Group note.</div>
        <div data-question-id="q" data-ipublish-question-type="single_choice">
          <div class="editor-content">Stem</div>
          <div data-option-value="A" class="answer_option">A</div>
        </div>
      </div>
    `);
    const direction = parser(win).groupDirection(doc.getElementById('g-dir')!);
    expect(direction).toContain('Read the directions.');
    expect(direction).toContain('Choose the best answer.');
    expect(direction).toContain('Group note.');
    expect(direction).not.toContain('Stem');
  });

  it('detects existing answers with the publish-quiz contract', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g1">
        <div data-question-id="q1" data-ipublish-question-type="single_choice">
          <div data-option-value="A" class="answer_option selected">A</div>
          <div data-option-value="B" class="answer_option">B</div>
        </div>
      </div>
      <div data-ipublish-question-group-type="fill_blanks_group" id="g2">
        <div data-question-id="q2" data-ipublish-question-type="fill_blanks">
          <span data-dig-empty-id="b1"><input id="f1" value="   "></span>
        </div>
      </div>
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g3">
        <span data-dig-empty-id="d1"><div class="selectTrigger">请选择</div></span>
        <span data-dig-empty-id="d2"><div class="selectTrigger">Alpha</div></span>
      </div>
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g4">
        <span data-dig-empty-id="d3"><select id="native"><option value="">请选择</option><option value="x">Alpha</option></select></span>
      </div>
      <div data-ipublish-question-group-type="text_match_group" id="g5">
        <div class="react-flow__node" data-id="p"><div class="react-flow__handle" data-handlepos="right">P</div></div>
        <div class="react-flow__node" data-id="o"><div class="react-flow__handle" data-handlepos="left">O</div></div>
      </div>
    `);
    const p = parser(win);
    expect(p.hasExistingAnswer(doc.getElementById('g1')!, 'choice')).toBe(true);
    expect(p.hasExistingAnswer(doc.getElementById('g2')!, 'fill')).toBe(false);
    doc.querySelector('#f1')!.setAttribute('value', 'alpha');
    expect(p.hasExistingAnswer(doc.getElementById('g2')!, 'fill')).toBe(true);
    expect(p.hasExistingAnswer(doc.getElementById('g3')!, 'dropdown')).toBe(true);
    expect(p.hasExistingAnswer(doc.getElementById('g4')!, 'dropdown')).toBe(false);
    const native = doc.querySelector('#native') as HTMLSelectElement;
    native.value = 'x';
    expect(p.hasExistingAnswer(doc.getElementById('g4')!, 'dropdown')).toBe(true);
    expect(p.hasExistingAnswer(doc.getElementById('g5')!, 'link_match')).toBe(false);
    const edge = doc.createElement('div');
    edge.className = 'react-flow__edge';
    doc.getElementById('g5')!.appendChild(edge);
    expect(p.hasExistingAnswer(doc.getElementById('g5')!, 'link_match')).toBe(true);
  });

  it('parses choice, evaluation, true/false, fill, text, link, record and sorting groups', () => {
    const { win, doc } = createWindow(
      choiceGroup +
        multipleGroup +
        evaluationGroup +
        trueFalseGroup +
        fillGroup +
        textGroup +
        linkGroup +
        recordGroup +
        sortingGroup,
    );
    const p = parser(win);

    const choice = p.parseGroup(groupOf(doc, 'g-choice'))[0];
    expect(choice.q_type).toBe(QuestionType.SINGLE_CHOICE);
    expect(choice.options?.map((option) => option.letter)).toEqual(['A', 'B']);
    expect(choice.options?.[1].text).toBe('Beta');

    const multiple = p.parseGroup(groupOf(doc, 'g-multiple'))[0];
    expect(multiple.q_type).toBe(QuestionType.MULTIPLE_CHOICE);

    const evaluation = p.parseGroup(groupOf(doc, 'g-eval'))[0];
    expect(evaluation.is_evaluation).toBe(true);
    expect(evaluation.options?.map((option) => option.letter)).toEqual(['A', 'B', 'C']);

    const tf = p.parseGroup(groupOf(doc, 'g-tf'))[0];
    expect(tf.q_type).toBe(QuestionType.TRUE_FALSE);
    expect(tf.options?.map((option) => option.letter)).toEqual(['T', 'F']);

    const fill = p.parseGroup(groupOf(doc, 'g-fill'));
    expect(fill).toHaveLength(2);
    expect(fill[0].blank_count).toBe(2);
    expect(fill[1].blank_count).toBe(2);
    expect(fill[0].blank_ids).toEqual(['b1', 'b2']);
    expect(fill[0].actual_inputs).toBe(2);

    const text = p.parseGroup(groupOf(doc, 'g-text'))[0];
    expect(text.q_type).toBe(QuestionType.TEXT);
    expect((text.inputs ?? []).length).toBe(1);
    expect((text.inputs?.[0] as HTMLTextAreaElement).id).toBe('answer-text');

    const link = p.parseGroup(groupOf(doc, 'g-link'))[0];
    expect(link.q_type).toBe(QuestionType.LINK_MATCH);
    expect(link.link_items?.filter((item) => item.side === 'right')).toHaveLength(2);
    expect(link.options?.map((option) => option.letter)).toEqual(['A', 'B']);
    expect(link.node_count).toBe(4);

    const record = p.parseGroup(groupOf(doc, 'g-record'))[0];
    expect(record.q_type).toBe(QuestionType.RECORD);
    expect(record.sample_audio).toEqual(['https://cdn/sample.mp3']);
    expect(record.prep_seconds).toBe(2);

    const sorting = p.parseGroup(groupOf(doc, 'g-sort'))[0];
    expect(sorting.q_type).toBe(QuestionType.SORTING);
    expect(sorting.sort_rows?.map((row) => row.option_id)).toEqual(['o1', 'o2', 'o3']);
    expect(sorting.options?.map((option) => option.letter)).toEqual(['A', 'B', 'C']);
  });
});

// --------------------------------------------------------------------------- //
// 作答
// --------------------------------------------------------------------------- //

describe('PublishAnswerExecutor', () => {
  it('answers choice, multiple, evaluation and true/false', async () => {
    const { win, doc } = createWindow(choiceGroup + multipleGroup + evaluationGroup + trueFalseGroup);
    const p = parser(win);
    const exec = new PublishAnswerExecutor({ win });

    let choiceClicked = '';
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => {
        choiceClicked = option.getAttribute('data-option-value') ?? '';
        for (const sibling of doc.querySelectorAll('#g-choice .answer_option')) {
          sibling.classList.remove('selected');
        }
        option.classList.add('selected');
      });
    }
    const choice = p.parseGroup(groupOf(doc, 'g-choice'))[0];
    expect(
      await exec.executeGroup(groupOf(doc, 'g-choice'), [choice], ['B']),
    ).toBe(true);
    expect(choiceClicked).toBe('B');

    const multiClicks: string[] = [];
    for (const option of doc.querySelectorAll('#g-multiple .answer_option')) {
      option.addEventListener('click', () => {
        multiClicks.push(option.getAttribute('data-option-value') ?? '');
        option.classList.toggle('selected');
      });
    }
    const multiple = p.parseGroup(groupOf(doc, 'g-multiple'))[0];
    expect(
      await exec.executeGroup(groupOf(doc, 'g-multiple'), [multiple], ['AC']),
    ).toBe(true);
    expect(multiClicks).toEqual(['A', 'C']);

    for (const radio of doc.querySelectorAll('#g-eval [role="radio"]')) {
      radio.addEventListener('click', () => radio.setAttribute('aria-checked', 'true'));
    }
    const evaluation = p.parseGroup(groupOf(doc, 'g-eval'))[0];
    expect(
      await exec.executeGroup(groupOf(doc, 'g-eval'), [evaluation], ['B']),
    ).toBe(true);
    expect(doc.querySelector('[aria-posinset="2"]')?.getAttribute('aria-checked')).toBe('true');

    const tfClicks: string[] = [];
    for (const option of doc.querySelectorAll('#g-tf .answer_option')) {
      option.addEventListener('click', () => {
        tfClicks.push(option.getAttribute('data-option-value') ?? '');
        option.classList.add('selected');
      });
    }
    const tf = p.parseGroup(groupOf(doc, 'g-tf'))[0];
    expect(await exec.executeGroup(groupOf(doc, 'g-tf'), [tf], ['T'])).toBe(true);
    expect(tfClicks).toEqual(['T']);
  });

  it('slices multi-question fill answers with sentence-initial capitalization', async () => {
    const questions: PublishQuestion[] = [
      {
        number: 1,
        text: '(1) ____ and (2) ____.',
        q_type: QuestionType.FILL_IN,
        blank_count: 2,
        group_kind: 'fill',
        group_type: 'fill_blanks_group',
      },
      {
        number: 2,
        text: 'honesty (1) ____ and (2) ____.',
        q_type: QuestionType.FILL_IN,
        blank_count: 2,
        group_kind: 'fill',
        group_type: 'fill_blanks_group',
      } as PublishQuestion,
    ];
    const prepared = preparePublishAnswers(questions, '1.practice 2.patience 3.honesty 4.focus');
    expect(prepared[0][1]).toBe('1.Practice 2.patience');
    expect(prepared[1][1]).toBe('1.honesty 2.focus');

    const original = preparePublishAnswers([questions[0]], '1.practice 2.patience');
    // C-18：单题填空也做句首大写（`(1)` 位于句首 ⇒ Practice）
    expect(original[0][1]).toBe('1.Practice 2.patience');
  });

  it('fills all text inputs and refuses missing blanks', async () => {
    const { win, doc } = createWindow(fillGroup + textGroup);
    const p = parser(win);
    const fill = p.parseGroup(groupOf(doc, 'g-fill'));
    const exec = new PublishAnswerExecutor({ win });
    const prepared = preparePublishAnswers(fill, '1.practice 2.patience 3.honesty 4.focus');
    expect(
      await exec.executeGroup(
        groupOf(doc, 'g-fill'),
        fill,
        prepared.map(([, value]) => value),
      ),
    ).toBe(true);
    expect((doc.querySelector('#f1') as HTMLInputElement).value).toBe('Practice');
    expect((doc.querySelector('#f4') as HTMLInputElement).value).toBe('focus');

    (doc.querySelector('#f4') as HTMLInputElement).value = '';
    expect(
      await exec.executeGroup(groupOf(doc, 'g-fill'), fill, ['1.practice 2.patience 3.honesty']),
    ).toBe(false);

    const text = p.parseGroup(groupOf(doc, 'g-text'))[0];
    expect(await exec.executeGroup(groupOf(doc, 'g-text'), [text], ['译文内容'])).toBe(true);
    expect((doc.querySelector('#answer-text') as HTMLTextAreaElement).value).toBe('译文内容');
  });

  it('peeks dropdown candidates and selects via real option clicks', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-dropdown">
        <div data-question-id="qd" data-ipublish-question-type="fill_blanks_dropdown">
          <div class="editor-content">Choose one.</div>
          <span data-dig-empty-id="d1"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
          <div class="digEmptySelectView_dropdown" style="display:none">
            <div class="optionItem">alpha</div>
            <div class="optionItem">beta</div>
          </div>
        </div>
      </div>
    `);
    const trigger = doc.querySelector('.selectTrigger')!;
    const selection = doc.querySelector('.selection-item')!;
    const popup = doc.querySelector('.digEmptySelectView_dropdown') as HTMLElement;
    trigger.addEventListener('click', () => {
      popup.style.display = popup.style.display === 'none' ? 'block' : 'none';
      trigger.setAttribute('data-open', popup.style.display);
    });
    for (const option of doc.querySelectorAll('.optionItem')) {
      option.addEventListener('click', () => {
        selection.textContent = option.textContent;
        popup.style.display = 'none';
      });
    }
    const p = parser(win);
    const exec = new PublishAnswerExecutor({ win });
    const peeked = await exec.peekDropdownOptions(doc.getElementById('g-dropdown')!);
    expect(peeked[0]).toEqual(['alpha', 'beta']);

    const question = p.parseGroup(groupOf(doc, 'g-dropdown'))[0];
    for (const blank of question.banked_blanks ?? []) blank.options = peeked[0];
    expect(
      await exec.executeGroup(groupOf(doc, 'g-dropdown'), [question], ['1.beta'], {
        exactOfficialMode: false,
      }),
    ).toBe(true);
    expect(selection.textContent).toBe('beta');
  });

  it('sorts rows with drag fallback and verifies final order', async () => {
    const { win, doc } = createWindow(sortingGroup);
    const p = parser(win);
    const exec = new PublishAnswerExecutor({ win });
    const question = p.parseGroup(groupOf(doc, 'g-sort'))[0];
    expect(await exec.executeGroup(groupOf(doc, 'g-sort'), [question], ['C A B'])).toBe(true);
    const order = [...doc.querySelectorAll('[data-optionid]')]
      .sort(
        (left, right) =>
          Number(left.getAttribute('data-index')) - Number(right.getAttribute('data-index')),
      )
      .map((row) => row.getAttribute('data-optionid'));
    expect(order).toEqual(['o3', 'o1', 'o2']);
  });

  it.each(['v2', 'v3'])('connects %s React Flow nodes with 12-step mousemove and pointer capture stub', async (player) => {
    const { win, doc } = createWindow(linkGroup);
    const group = doc.getElementById('g-link')!;
    let moves = 0;
    let edges = 0;
    group.addEventListener('mousemove', () => {
      moves += 1;
    });
    for (const target of group.querySelectorAll('[data-handlepos="left"]')) {
      target.addEventListener('mouseup', () => {
        edges += 1;
        const edge = doc.createElement('div');
        edge.className = 'react-flow__edge';
        edge.id = `edge-${edges}`;
        group.appendChild(edge);
      });
    }
    const proto = win.Element.prototype as unknown as Record<string, unknown>;
    const restore = installPointerCaptureStub(win);
    expect(typeof proto.setPointerCapture).toBe('function');
    expect((proto.hasPointerCapture as () => boolean)()).toBe(true);
    restore();

    const p = parser(win);
    const question = p.parseGroup(groupOf(doc, 'g-link'))[0];
    const connected = player === 'v2'
      ? await new V2AnswerExecutor({ win }).execute(question, '1.B 2.A')
      : await new PublishAnswerExecutor({ win }).executeGroup(groupOf(doc, 'g-link'), [question], ['1.B 2.A']);
    expect(connected).toBe(true);
    expect(edges).toBe(2);
    expect(moves).toBeGreaterThanOrEqual(24);
    expect(group.querySelectorAll('.react-flow__edge')).toHaveLength(2);
  });

  it('scrolls both React Flow handles into view before using their updated coordinates', async () => {
    const { win, doc } = createWindow(linkGroup);
    const root = doc.getElementById('g-link')!;
    const source = root.querySelector<HTMLElement>('[data-id="p1"] .react-flow__handle')!;
    const target = root.querySelector<HTMLElement>('[data-id="o2"] .react-flow__handle')!;
    let sourceY = -40;
    let targetY = win.innerHeight + 40;
    source.getBoundingClientRect = () => new win.DOMRect(90, sourceY - 5, 10, 10);
    target.getBoundingClientRect = () => new win.DOMRect(190, targetY - 5, 10, 10);
    source.scrollIntoView = () => { sourceY = 150; };
    target.scrollIntoView = () => { targetY = 350; };
    const starts: number[] = [];
    const releases: number[] = [];
    source.addEventListener('mousedown', (event) => starts.push(event.clientY));
    target.addEventListener('mouseup', (event) => {
      releases.push(event.clientY);
      if (starts.at(-1) === 150 && event.clientY === 350) {
        root.insertAdjacentHTML('beforeend', '<div class="react-flow__edge" aria-label="Edge from p1 to o2"></div>');
      }
    });
    root.insertAdjacentHTML('beforeend', '<div class="react-flow__edge" aria-label="Edge from p2 to o1"></div>');
    const exec = new PublishAnswerExecutor({ win, ...fakeClock() });

    await expect(exec.answerLinkMatch({ element: root }, '1.B 2.A')).resolves.toBe(true);
    expect(starts).toEqual([150]);
    expect(releases).toEqual([350]);
  });

  it.each([
    { update: 'p1 to o2', result: true, drags: 1 },
    { update: 'p2 to o2', result: false, drags: 2 },
    { update: null, result: true, drags: 0 },
  ])('confirms React Flow endpoint pairs with edge update $update', async ({ update, result, drags }) => {
    const { win, doc } = createWindow(linkGroup);
    const root = doc.getElementById('g-link')!;
    const firstPair = update === null ? 'p1 to o2' : 'p1 to o1';
    root.insertAdjacentHTML('beforeend', `
      <div class="react-flow__edge" aria-label="Edge from ${firstPair}"></div>
      <div class="react-flow__edge" aria-label="Edge from p2 to o1"></div>`);
    const edge = root.querySelector('.react-flow__edge')!;
    const target = root.querySelector('[data-id="o2"] .react-flow__handle')!;
    const drag = vi.fn(() => {
      if (update === 'p1 to o2') edge.setAttribute('aria-label', `Edge from ${update}`);
      if (update === 'p2 to o2' && !root.querySelector('[aria-label="Edge from p2 to o2"]')) {
        root.insertAdjacentHTML('beforeend', `<div class="react-flow__edge" aria-label="Edge from ${update}"></div>`);
      }
    });
    target.addEventListener('mouseup', drag);
    const exec = new PublishAnswerExecutor({ win, ...fakeClock() });

    await expect(exec.answerLinkMatch({ element: root }, '1.B 2.A')).resolves.toBe(result);
    expect(drag).toHaveBeenCalledTimes(drags);
  });

  it('records with sample audio, virtual mic and uploaded URL', async () => {
    const { win, doc } = createWindow(recordGroup);
    const button = doc.querySelector('.i-record_record-wave-wrapper')!;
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
    let clicks = 0;
    button.addEventListener('click', () => {
      clicks += 1;
      mic.calls += 1;
      if (clicks === 2) {
        const audio = doc.createElement('audio');
        audio.setAttribute('src', 'https://cdn/uploaded.mp3');
        doc.getElementById('g-record')!.appendChild(audio);
      }
    });
    const clock = fakeClock();
    const p = parser(win);
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      samplePlaySeconds: 0,
      fetchAudio: async () => new Uint8Array([1, 2, 3]).buffer,
      recordTimeoutMs: 3000,
    });
    const question = p.parseGroup(groupOf(doc, 'g-record'))[0];
    expect(
      await exec.executeGroup(groupOf(doc, 'g-record'), [question], ['']),
    ).toBe(true);
    expect(mic.armed).toBe(false);
    expect(clicks).toBe(2);
  });

  it('reveals collapsed content and pages multi-question record groups', async () => {
    const revealed = createWindow(`
      <div data-lexical-node-type="collapsible-content" id="hidden" style="display:none">hidden body</div>
      <div data-lexical-node-type="collapsible-head" id="head">show</div>
    `);
    revealed.doc.querySelector('#head')!.addEventListener('click', () => {
      (revealed.doc.querySelector('#hidden') as HTMLElement).style.display = 'block';
    });
    const revealExec = new PublishAnswerExecutor({ win: revealed.win });
    expect(await revealExec.revealGroup(revealed.doc.body)).toBeGreaterThanOrEqual(1);
    expect(revealed.doc.querySelector('#hidden')?.textContent).toContain('hidden body');

    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_sentence_scoop_group" id="g-record2">
        <div class="i-record-count-down_title-wrapper">准备时长 00:00</div>
        <div class="answer_sample-audio-wrapper"><audio src="https://cdn/sample.mp3"></audio></div>
        <div data-question-id="r1" data-ipublish-question-type="record">
          <div class="editor-content">Read one.</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="r2" data-ipublish-question-type="record" style="display:none">
          <div class="editor-content">Read two.</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <button class="q-oral-header_handle-btn">下一个</button>
      </div>
    `);
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [],
      loadAudioBytes: async () => ({ ok: true, dur: 0.2, srcDur: 0.2 }),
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
    let uploads = 0;
    for (const button of doc.querySelectorAll('.i-record_record-wave-wrapper')) {
      let clicks = 0;
      button.addEventListener('click', () => {
        clicks += 1;
        mic.calls += 1;
        if (clicks === 2) {
          uploads += 1;
          const audio = doc.createElement('audio');
          audio.setAttribute('src', `https://cdn/uploaded-${uploads}.mp3`);
          doc.getElementById('g-record2')!.appendChild(audio);
        }
      });
    }
    let paged = 0;
    doc.querySelector('.q-oral-header_handle-btn')!.addEventListener('click', () => {
      paged += 1;
      (doc.querySelector('[data-question-id="r1"]') as HTMLElement).style.display = 'none';
      (doc.querySelector('[data-question-id="r2"]') as HTMLElement).style.display = 'block';
    });
    const clock = fakeClock();
    const p = parser(win);
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      samplePlaySeconds: 0,
      fetchAudio: async () => new Uint8Array([1]).buffer,
      recordTimeoutMs: 2000,
    });
    const questions = p.parseGroup(groupOf(doc, 'g-record2'));
    expect(questions).toHaveLength(2);
    expect(
      await exec.executeGroup(
        groupOf(doc, 'g-record2'),
        questions,
        questions.map(() => ''),
      ),
    ).toBe(true);
    expect(uploads).toBe(2);
    expect(paged).toBe(1);
  });

  it('reads each hidden vocabulary card sample audio instead of the first one', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="vocabulary_group" id="g-vocab">
        <div data-question-id="v1" data-ipublish-question-type="record">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-one.mp3"></audio></div>
          <div class="editor-content">one</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v2" data-ipublish-question-type="record" style="display:none">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-two.mp3"></audio></div>
          <div class="editor-content">two</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v3" data-ipublish-question-type="record" style="display:none">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-three.mp3"></audio></div>
          <div class="editor-content">three</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <button class="q-oral-header_handle-btn">下一个</button>
      </div>
    `);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-vocab'));
    expect(questions).toHaveLength(3);
    expect(questions.map((question) => question.record_items?.[0]?.url)).toEqual([
      'https://cdn/word-one.mp3',
      'https://cdn/word-two.mp3',
      'https://cdn/word-three.mp3',
    ]);
    expect(questions.map((question) => question.sample_audio?.[0])).toEqual([
      'https://cdn/word-one.mp3',
      'https://cdn/word-two.mp3',
      'https://cdn/word-three.mp3',
    ]);
  });

  it('walks all vocabulary questions without recording when vocab_record_enabled is false', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="vocabulary_group" id="g-vocab">
        <div data-question-id="v1" data-ipublish-question-type="record">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-one.mp3"></audio></div>
          <div class="editor-content">one</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v2" data-ipublish-question-type="record" style="display:none">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-two.mp3"></audio></div>
          <div class="editor-content">two</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v3" data-ipublish-question-type="record" style="display:none">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-three.mp3"></audio></div>
          <div class="editor-content">three</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <button class="q-oral-header_handle-btn">下一个</button>
      </div>
    `);
    const nodes = [...doc.querySelectorAll('[data-question-id]')] as HTMLElement[];
    let paged = 0;
    doc.querySelector('.q-oral-header_handle-btn')!.addEventListener('click', () => {
      paged += 1;
      nodes.forEach((node, index) => {
        node.style.display = index === paged ? 'block' : 'none';
      });
    });
    let recordClicks = 0;
    for (const button of doc.querySelectorAll('.i-record_record-wave-wrapper')) {
      button.addEventListener('click', () => {
        recordClicks += 1;
      });
    }
    const questions = parser(win).parseGroup(groupOf(doc, 'g-vocab'));
    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      samplePlaySeconds: 0,
      fetchAudio: async () => new Uint8Array([1]).buffer,
      config: { ...DEFAULT_CONFIG, vocab_record_enabled: false },
    });
    expect(
      await exec.executeGroup(
        groupOf(doc, 'g-vocab'),
        questions,
        questions.map(() => ''),
      ),
    ).toBe(true);
    expect(recordClicks).toBe(0);
    expect(paged).toBe(2);
  });

  it('skips record questions that already have an uploaded recording', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_sentence_scoop_group" id="g-uploaded">
        <div class="answer_sample-audio-wrapper"><audio src="https://cdn/sample.mp3"></audio></div>
        <div data-question-id="r1" data-ipublish-question-type="record">
          <div class="editor-content">Read after me.</div>
          <div class="practice-recorder"><audio src="https://cdn/my-upload.mp3"></audio></div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
    `);
    let clicks = 0;
    doc.querySelector('.i-record_record-wave-wrapper')!.addEventListener('click', () => {
      clicks += 1;
    });
    const mic = { armed: false, calls: 0 };
    (win as unknown as { __ucRec: unknown }).__ucRec = mic;
    const clock = fakeClock();
    const questions = parser(win).parseGroup(groupOf(doc, 'g-uploaded'));
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      samplePlaySeconds: 0,
      fetchAudio: async () => new Uint8Array([1]).buffer,
      recordTimeoutMs: 2000,
    });
    expect(
      await exec.executeGroup(groupOf(doc, 'g-uploaded'), questions, ['']),
    ).toBe(true);
    expect(clicks).toBe(0);
  });

  it('recognizes submitted, 60% rejection and stale group re-query', async () => {
    const submitted = createWindow(choiceGroup);
    const p = parser(submitted.win);
    const exec = new PublishAnswerExecutor({ win: submitted.win });
    const button = submitted.doc.querySelector('#g-choice button')!;
    button.textContent = '已提交';
    expect(exec.findSubmitButton(submitted.doc.getElementById('g-choice')!)).toBe(button);
    expect(exec.buttonIsSubmitted(button)).toBe(true);
    expect(
      await exec.submitAndWaitGraded(submitted.doc.getElementById('g-choice')!, submitted.doc),
    ).toBe('graded');

    const rejected = createWindow(choiceGroup);
    const rejectExec = new PublishAnswerExecutor({ win: rejected.win });
    rejected.doc.querySelector('#g-choice button')!.addEventListener('click', () => {
      const notice = rejected.doc.createElement('div');
      notice.textContent = '正确率未达到60%，请重做';
      rejected.doc.body.appendChild(notice);
    });
    expect(
      await rejectExec.submitAndWaitGraded(rejected.doc.getElementById('g-choice')!, rejected.doc),
    ).toBe('rejected');
    expect(rejectExec.last_rejection).toContain('正确率');

    const stale = createWindow(choiceGroup);
    const staleExec = new PublishAnswerExecutor({ win: stale.win });
    let current = stale.doc.getElementById('g-choice')!;
    stale.doc.querySelector('#g-choice button')!.addEventListener('click', () => {
      const replacement = stale.doc.createElement('div');
      replacement.id = 'g-choice-new';
      replacement.setAttribute('data-ipublish-question-group-type', 'single_choice_group');
      replacement.innerHTML = '<button data-ipublish-event-type="question-submit">已提交</button>';
      current.replaceWith(replacement);
      current = replacement;
    });
    expect(
      await staleExec.submitAndWaitGraded(stale.doc.getElementById('g-choice')!, stale.doc, {
        resolver: () => current,
      }),
    ).toBe('graded');
    void p;
  });
});

// --------------------------------------------------------------------------- //
// 单元测试
// --------------------------------------------------------------------------- //

describe('solvePublishQuizInDocument', () => {
  function quizOrchestrator(ai: AiClientLike | null = null): TaskOrchestrator {
    return new TaskOrchestrator({
      config: config(),
      aiClient: ai,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
  }

  function quizWindow(body: string): { win: Window & typeof globalThis; doc: Document } {
    return createWindow(body);
  }

  it('pre-scan blocks unsupported kinds with zero AI and zero execution', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>',
    );
    const quiz = quizWindow(
      '<div data-ipublish-question-group-type="multi_media_upload_group" id="upload"><div data-question-id="u1">Upload</div></div>',
    );
    const ask = vi.fn(async () => 'A');
    const executeGroup = vi.fn(async () => true);
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      v3Executor: { executeGroup } as never,
      sleepFn: async () => undefined,
    });
    expect(
      await orchestrator.solvePublishQuizInDocument({
        doc,
        win,
        quizDocument: quiz.doc,
      }),
    ).toBe(false);
    expect(ask).not.toHaveBeenCalled();
    expect(executeGroup).not.toHaveBeenCalled();
  });

  it('pre-scan blocks blank/input mismatches with zero AI and zero execution', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>',
    );
    const quiz = quizWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="f">
        <div data-question-id="q1" data-ipublish-question-type="fill_blanks">
          <span data-dig-empty-id="b1"><input id="i1"></span>
          <span data-dig-empty-id="b2"></span>
        </div>
        <div>答题卡共计 2 题 2/2</div>
      </div>
    `);
    const ask = vi.fn(async () => '1.a 2.b');
    const executeGroup = vi.fn(async () => true);
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      v3Executor: { executeGroup } as never,
      sleepFn: async () => undefined,
    });
    expect(
      await orchestrator.solvePublishQuizInDocument({
        doc,
        win,
        quizDocument: quiz.doc,
      }),
    ).toBe(false);
    expect(ask).not.toHaveBeenCalled();
    expect(executeGroup).not.toHaveBeenCalled();
  });

  it('runs the quiz, validates 答题卡 and waits for 最终得分', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>',
    );
    const quiz = quizWindow(
      choiceGroup +
        `<div data-ipublish-question-group-type="fill_blanks_group" id="g-fill2">
           <div data-question-id="qf" data-ipublish-question-type="fill_blanks">
             <div class="editor-content">Type the word.</div>
             <span data-dig-empty-id="fb"><input id="quiz-fill"></span>
           </div>
         </div>
         <div class="card">答题卡共计 2 题 2/2</div>
         <span id="quiz-submit">提交</span>`,
    );
    for (const option of quiz.doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    quiz.doc.querySelector('#quiz-submit')!.addEventListener('click', () => {
      const score = quiz.doc.createElement('div');
      score.textContent = '最终得分 100';
      quiz.doc.body.appendChild(score);
    });
    const ask = vi.fn(async (prompt: string) =>
      prompt.includes('【单选】') ? 'A' : '1.alpha',
    );
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    expect(
      await orchestrator.solvePublishQuizInDocument({
        doc,
        win,
        quizDocument: quiz.doc,
      }),
    ).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
    // C-18：`(1)` 前的解题说明以句号结束 ⇒ 单题填空首字母大写（与 Python 一致）
    expect((quiz.doc.querySelector('#quiz-fill') as HTMLInputElement).value).toBe('Alpha');
  });

  it('refuses to submit when 答题卡 is incomplete', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>',
    );
    const quiz = quizWindow(
      choiceGroup +
        `<div class="card">答题卡共计 2 题 1/2</div><span id="quiz-submit">提交</span>`,
    );
    let submitted = false;
    quiz.doc.querySelector('#quiz-submit')!.addEventListener('click', () => {
      submitted = true;
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: async () => undefined,
    });
    expect(
      await orchestrator.solvePublishQuizInDocument({
        doc,
        win,
        quizDocument: quiz.doc,
      }),
    ).toBe(false);
    expect(submitted).toBe(false);
  });
});

// --------------------------------------------------------------------------- //
// 编排器
// --------------------------------------------------------------------------- //

describe('TaskOrchestrator', () => {
  function v2Doc(): { win: Window & typeof globalThis; doc: Document } {
    return createWindow(`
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
      <div class="result">得分：90</div>
    `);
  }

  function providerMock(
    preparedAnswers: [number, string[][] ] | null,
    active = true,
  ): AnswerProviderLike & {
    consume: ReturnType<typeof vi.fn>;
    markFallback: ReturnType<typeof vi.fn>;
    prepare: ReturnType<typeof vi.fn>;
  } {
    return {
      active,
      enabled: true,
      prepare: vi.fn(async () => active),
      answersFor: vi.fn(() => preparedAnswers),
      peekAligned: vi.fn(() => preparedAnswers),
      consume: vi.fn(),
      markFallback: vi.fn(),
    } as AnswerProviderLike & {
      consume: ReturnType<typeof vi.fn>;
      markFallback: ReturnType<typeof vi.fn>;
      prepare: ReturnType<typeof vi.fn>;
    };
  }

  it('uses official answers, skips AI, submits and reads the score', async () => {
    const { win, doc } = v2Doc();
    const button = doc.querySelector('button.submit-btn')!;
    button.addEventListener('click', () => button.remove());
    const ask = vi.fn(async () => 'A');
    const provider = providerMock([0, [['B']]]);
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config({ target_accuracy: '100' }),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: provider,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('done');
    expect(result.score).toBe(90);
    expect(ask).not.toHaveBeenCalled();
    expect(provider.prepare).toHaveBeenCalled();
    expect(provider.consume).toHaveBeenCalled();
  });

  it('falls back to AI, applies accuracy control and submits', async () => {
    const { win, doc } = v2Doc();
    const button = doc.querySelector('button.submit-btn')!;
    button.addEventListener('click', () => button.remove());
    const ask = vi.fn(async () => 'B');
    let accuracyOptions: unknown = null;
    const accuracy = {
      enabled: true,
      applyToItems: (items: Array<readonly [Question, string]>, options: unknown) => {
        accuracyOptions = options;
        return [items.map(() => 'A'), 0];
      },
    };
    const execute = vi.fn(async () => true);
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: providerMock(null, false),
      accuracy: accuracy as unknown as AccuracyController,
      v2Executor: { execute } as unknown as V2AnswerExecutor,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('done');
    expect(ask).toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      expect.anything(),
      'A',
      expect.objectContaining({ exactOfficialMode: false }),
    );
    expect(accuracyOptions).toMatchObject({ enforceSubmitFloor: false });
  });

  it('returns skipped_no_ai without submitting when AI is required', async () => {
    const { win, doc } = v2Doc();
    let submitted = false;
    doc.querySelector('button.submit-btn')!.addEventListener('click', () => {
      submitted = true;
    });
    const orchestrator = new TaskOrchestrator({
      config: config({ api_key: '', base_url: '', model: '' }),
      win,
      aiClient: { enabled: false, ask: async () => 'A' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('skipped_no_ai');
    expect(submitted).toBe(false);
  });

  it('honors skip_record_mode without breaking the rest of the batch', async () => {
    const { win, doc } = createWindow(`
      <div class="layout-direction-container"><div class="component-htmlview">Repeat after me.</div></div>
      <div class="layoutBody-container"><div class="oral-study-sentence">
        <div class="component-htmlview">Say this sentence.</div>
        <button class="record-icon button-record"></button>
      </div></div>
    `);
    const orchestrator = new TaskOrchestrator({
      config: config({ skip_record_mode: 'all' }),
      win,
      aiClient: null,
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV2Task({ doc, win });
    expect(result.outcome).toBe('skipped_record');
  });

  it('prioritizes a v3 rate limit over an optimistic submitted button', async () => {
    const { win, doc } = createWindow(choiceGroup);
    win.fetch = async () => new Response(JSON.stringify({ code: '600001' }));
    installSubmitNetworkHook(win);
    const button = doc.querySelector('#g-choice button')!;
    button.addEventListener('click', () => {
      button.textContent = '已提交';
      void win.fetch('/api/submit');
    });
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const orchestrator = new TaskOrchestrator({
      config: config(), win, answerProvider: providerMock([0, [['A']]]),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({ doc, win, scope: new PublishTaskScope({}) });
    expect(result).toMatchObject({ outcome: 'rate_limited', reason: expect.stringContaining('600001') });
  });

  it('uses official answers in v3 and applies the submit floor to accuracy', async () => {
    const { win, doc } = createWindow(choiceGroup);
    const group = groupOf(doc, 'g-choice');
    const button = doc.querySelector('#g-choice button')!;
    let submitted = false;
    button.addEventListener('click', () => {
      submitted = true;
      button.textContent = '已提交';
    });
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const provider = providerMock([0, [['A']]]);
    const ask = vi.fn(async () => 'B');
    let enforce: unknown = null;
    const accuracy = {
      enabled: true,
      applyToItems: (items: Array<readonly [Question, string]>, options: unknown) => {
        enforce = options;
        return [items.map(([, answer]) => answer), 0];
      },
    };
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: provider,
      accuracy: accuracy as unknown as AccuracyController,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(ask).not.toHaveBeenCalled();
    expect(submitted).toBe(true);
    expect(enforce).toMatchObject({ enforceSubmitFloor: true });
    void group;
  });

  it('falls back to AI in v3 and skips when AI is unavailable', async () => {
    const docWindow = createWindow(choiceGroup);
    for (const option of docWindow.doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const ask = vi.fn(async () => 'A');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win: docWindow.win,
      aiClient: { enabled: true, ask },
      answerProvider: providerMock(null, false),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc: docWindow.doc,
      win: docWindow.win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(ask).toHaveBeenCalled();
    expect(docWindow.doc.querySelector('#g-choice .answer_option[data-option-value="A"]')?.className).toContain('selected');

    const noAiWindow = createWindow(choiceGroup);
    let submitted = false;
    noAiWindow.doc.querySelector('#g-choice button')!.addEventListener('click', () => {
      submitted = true;
    });
    const noAi = new TaskOrchestrator({
      config: config({ api_key: '', base_url: '', model: '' }),
      win: noAiWindow.win,
      aiClient: { enabled: false, ask: async () => 'A' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const skipped = await noAi.solveV3InDocument({
      doc: noAiWindow.doc,
      win: noAiWindow.win,
      scope: new PublishTaskScope({}),
    });
    expect(skipped.outcome).toBe('skipped_no_ai');
    expect(submitted).toBe(false);
  });

  it('keeps upload groups unfinished instead of reporting done', async () => {
    const { win, doc } = createWindow(
      `<div data-ipublish-question-group-type="multi_media_upload_group" id="g-upload">
         <div data-question-id="u1">Upload manually</div>
       </div>` + choiceGroup,
    );
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    doc.querySelector('#g-choice button')!.addEventListener('click', () => {
      doc.querySelector('#g-choice button')!.textContent = '已提交';
    });
    const log: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: providerMock(null, false),
      log: (message) => log.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    // P0-4：跳过 upload 会累加 skipped，任务必须保留未完成
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('未自动完成');
    expect(result.groups).toBe(1);
    expect(log.join('\n')).toContain('需要手动上传附件');
    expect(ANSWER_API_ITEM_KINDS.has('choice')).toBe(true);
  });

  it('never reports done for a task with zero processed groups', async () => {
    const { win, doc } = createWindow('<div class="editor-content">Nothing here</div>');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('当前任务未找到可处理的题目组');
  });

  it.each([
    { mountsInScope: true, otherGroups: 1, outcome: 'skipped_record', chapterCount: 1, rescans: 2 },
    { mountsInScope: true, otherGroups: 2, outcome: 'skipped_record', chapterCount: 1, rescans: 2 },
    { mountsInScope: false, otherGroups: 1, outcome: 'error', chapterCount: 2, rescans: 1 },
  ])('rescans Critical thinking by task scope ($mountsInScope, $otherGroups)', async ({
    mountsInScope, otherGroups, outcome, chapterCount, rescans,
  }) => {
    const { win, doc } = createWindow(`<div class="editor-content">
      <h3 id="previous">Previous activity</h3>
      <div id="previous-groups">${'<div data-ipublish-question-group-type="single_choice_group"></div>'.repeat(otherGroups)}</div>
      <h3 id="critical">Critical thinking</h3>
      <p>Discuss the topic.</p>
      <h3 id="next">Next activity</h3>
    </div>`);
    const heading = doc.getElementById('critical')!;
    const scope = PublishTaskScope.capture(doc, heading.id);
    const scroll = vi.fn();
    heading.scrollIntoView = scroll;
    let scans = 0;
    const orchestrator = new TaskOrchestrator({
      config: config({ skip_record_mode: 'all' }),
      win,
      sleepFn: async (ms) => {
        if (ms !== 1200 || ++scans !== 1) return;
        expect(scroll).toHaveBeenCalledOnce();
        if (mountsInScope) doc.getElementById('previous-groups')!.remove();
        const anchor = mountsInScope ? heading : doc.getElementById('next')!;
        anchor.insertAdjacentHTML('afterend', `
          <div data-lexical-node-type="question-block">
            <div data-ipublish-question-group-type="oral_personal_state_group" id="late-record">
              <div data-question-id="q1">Describe your opinion.</div>
              <button data-ipublish-event-type="question-submit">提交</button>
            </div>
          </div>`);
      },
    });

    const result = await orchestrator.solveV3InDocument({ doc, win, scope, autoSubmit: false });
    expect(result.outcome).toBe(outcome);
    expect(parser(win).collectGroups(doc)).toHaveLength(chapterCount);
    expect(scans).toBe(rescans);
  });

  it('never reports done when every group is an unknown type', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="mystery_group" id="g-unknown">
        <div data-question-id="q1">???</div>
      </div>
    `);
    const log: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      log: (message) => log.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('未自动完成');
    expect(log.join('\n')).toContain('暂不支持自动作答的题型');
  });

  it('hits official answers through urlCandidates when the iframe URL lacks course-v3', async () => {
    const shellUrl =
      'https://ucontent.unipus.cn/publishpc_default/pc.html' +
      '#/course-v3:inst/courseware/u1/6629e3aae0010bf';
    const frameUrl = 'https://ipub.unipus.cn/book/1';
    const { win, doc } = createWindow(choiceGroup, frameUrl);
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    let hit = false;
    const prepare = vi.fn(
      async (_url?: string, _driver?: unknown, candidates?: readonly string[]) => {
        hit = (candidates ?? []).some((candidate) => /\/course-v3:/.test(candidate));
        return hit;
      },
    );
    const provider = {
      enabled: true,
      get active() {
        return hit;
      },
      instance: 'course-v3:inst',
      node: '6629e3aae0010bf',
      itemCount: 1,
      prepare,
      answersFor: vi.fn(() => [0, [['A']]] as [number, string[][]]),
      peekAligned: vi.fn(() => null),
      consume: vi.fn(),
      markFallback: vi.fn(),
    };
    const ask = vi.fn(async () => 'B');
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config({ api_key: '', base_url: '', model: '' }),
      win,
      aiClient: { enabled: false, ask },
      answerProvider: provider,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      urlCandidates: [shellUrl, frameUrl],
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(ask).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(1);
    const candidates = prepare.mock.calls[0][2] ?? [];
    expect(candidates).toContain(shellUrl);
    expect(candidates).toContain(frameUrl);
    expect(logs.join('\n')).toContain('官方答案接口已就绪：course-v3:inst/6629e3aae0010bf');
  });

  it('logs the provider reason when official answers miss', async () => {
    const { win, doc } = createWindow(choiceGroup);
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const reason = '未能从当前地址解析任务：地址里找不到课程实例 id';
    const provider = {
      enabled: true,
      active: false,
      reason,
      prepare: vi.fn(async () => false),
      answersFor: vi.fn(() => null),
      peekAligned: vi.fn(() => null),
    };
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: provider,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      urlCandidates: ['https://ipub.unipus.cn/book/1'],
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(logs.join('\n')).toContain(`官方答案接口未命中：${reason}`);
  });
});

// --------------------------------------------------------------------------- //
// 第二轮回归：单元测试确认弹窗 / 跨域桥接 / 自由口语 / LINK_MATCH / 任务媒体
// --------------------------------------------------------------------------- //

describe('v3 round-2 regressions', () => {
  it('clicks the confirm button rendered in the parent document before waiting for 最终得分', async () => {
    const shell = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>' +
        '<button id="shell-confirm">确 定</button>',
    );
    const quiz = createWindow(
      choiceGroup +
        '<div class="card">答题卡共计 1 题 1/1</div><span id="quiz-submit">提交</span>',
    );
    for (const option of quiz.doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    let confirmed = 0;
    shell.doc.querySelector('#shell-confirm')!.addEventListener('click', () => {
      confirmed += 1;
      const score = quiz.doc.createElement('div');
      score.textContent = '最终得分 100';
      quiz.doc.body.appendChild(score);
    });
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win: shell.win,
      doc: shell.doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc: shell.doc,
      win: shell.win,
      quizDocument: quiz.doc,
      confirmTimeoutMs: 1000,
      quizPollMs: 50,
      quizTimeoutMs: 2000,
    });
    expect(ok).toBe(true);
    expect(confirmed).toBe(1);
  });

  it('routes a cross-origin quiz iframe through onCrossOriginQuizFrame', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>' +
        '<iframe id="quiz-frame" src="https://ipub.unipus.cn/learner/testing/1"></iframe>',
    );
    const iframe = doc.getElementById('quiz-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => null });
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      get: () => doc.defaultView,
    });
    const onCrossOriginQuizFrame = vi.fn(async () => true);
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      onCrossOriginQuizFrame,
      ackTimeoutMs: 0,
      iframeTimeoutMs: 100,
      quizPollMs: 10,
    });
    expect(ok).toBe(true);
    expect(onCrossOriginQuizFrame).toHaveBeenCalledTimes(1);
  });

  it.each([
    { type: 'oral_personal_state_group', direction: '', sample: false, maxDur: 105 },
    { type: 'oral_personal_state_group', direction: 'Introduce yourself. Speak for 15 seconds.', sample: true, maxDur: 13.2 },
    { type: 'new_oral_group', direction: 'Your turn.', sample: true, maxDur: 105 },
  ])('writes and synthesizes a v3 answer for $type: $direction', async ({ type, direction, sample, maxDur }) => {
    const { win, doc } = createWindow(`
      <p>${direction}</p>
      <div data-ipublish-question-group-type="${type}" id="g-oral">
        <div data-question-id="o1" data-ipublish-question-type="record">
          <div class="editor-content">Introduce yourself to the class.</div>
          ${sample ? '<div class="answer_sample-audio-wrapper"><audio src="https://cdn/question.mp3"></audio></div>' : ''}
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
    `);
    const captured: { maxDur: number; data: unknown } = { maxDur: -1, data: null };
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [],
      loadAudioBytes: async (data: ArrayBuffer, _pad?: number, maxDur?: number) => {
        captured.data = data;
        captured.maxDur = maxDur ?? 0;
        return { ok: true, dur: 1.8, srcDur: 1 };
      },
      arm(flag: boolean) {
        mic.armed = flag;
        return { armed: flag, hasBuffer: true, calls: mic.calls, dur: mic.dur, srcDur: mic.srcDur, pad: 0, maxDur: 0, queued: 0 };
      },
      ctxOf: () => ({ decodeAudioData: () => null }),
      pushRolePlayBuffers: () => undefined,
      clearRolePlayQueue: () => undefined,
      getState: () => ({ armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: mic.dur, srcDur: mic.srcDur, pad: 0, maxDur: 0, queued: 0 }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;
    const button = doc.querySelector('.i-record_record-wave-wrapper')!;
    let clicks = 0;
    button.addEventListener('click', () => {
      clicks += 1;
      mic.calls += 1;
      if (clicks === 2) {
        const audio = doc.createElement('audio');
        audio.setAttribute('src', 'https://cdn/my-oral.mp3');
        doc.getElementById('g-oral')!.appendChild(audio);
      }
    });
    const script = 'Hello, my name is Li. I am from China.';
    const ask = vi.fn(async (_prompt: string) => type === 'new_oral_group' ? JSON.stringify({ mode: 'answer', script }) : script);
    const synthesize = vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer);
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      synthesizer: { synthesize },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(String(ask.mock.calls[0][0])).toContain('Introduce yourself');
    expect(synthesize).toHaveBeenCalledWith('Hello, my name is Li. I am from China.');
    expect(captured.maxDur).toBe(maxDur);
    expect(clicks).toBe(2);
  });

  it('waits for LINK_MATCH node text and keeps empty nodes as placeholders', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="text_match_group" id="g-link2">
        <div class="react-flow__node" data-id="p1"><div class="react-flow__handle" data-handlepos="right">Alpha</div></div>
        <div class="react-flow__node" data-id="p2"><div class="react-flow__handle" data-handlepos="right"></div></div>
        <div class="react-flow__node" data-id="o1"><div class="react-flow__handle" data-handlepos="left">Beta</div></div>
      </div>
    `);
    const clock = fakeClock();
    let sleeps = 0;
    const p = new PublishQuestionParser({
      win,
      now: clock.now,
      sleepFn: async (ms) => {
        sleeps += 1;
        await clock.sleepFn(ms);
        if (sleeps === 2) {
          doc.querySelector('[data-id="p2"] .react-flow__handle')!.textContent = 'Gamma';
        }
      },
    });
    const group = groupOf(doc, 'g-link2');
    const before = p.parseGroup(group)[0];
    expect(before.link_items?.map((item) => item.text)).toContain('#2');
    await expect(p.waitLinkNodes(group.element, 1000, 100)).resolves.toBe(true);
    const after = p.parseGroup(group)[0];
    expect(after.link_items).toHaveLength(3);
    expect(after.link_items?.map((item) => item.text)).toContain('Gamma');
  });

  it('installs the pointer-capture stub on the question ownerDocument realm', async () => {
    const page = createWindow(`
      <div data-ipublish-question-group-type="text_match_group" id="g-link3">
        <div class="react-flow__node" data-id="p1"><div class="react-flow__handle" data-handlepos="right">Alpha</div></div>
        <div class="react-flow__node" data-id="o1"><div class="react-flow__handle" data-handlepos="left">Beta</div></div>
      </div>
    `);
    const sandbox = createWindow('');
    const proto = page.win.Element.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture = () => {
      throw new Error('not stubbed');
    };
    let stubbed = false;
    page.doc.querySelector('[data-id="p1"] .react-flow__handle')!.addEventListener('mousedown', (event) => {
      try {
        (event.target as Element).setPointerCapture(1);
        stubbed = true;
      } catch {
        stubbed = false;
      }
    });
    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win: sandbox.win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });
    await exec.answerLinkMatch({ element: page.doc.getElementById('g-link3') }, '1.A');
    expect(stubbed).toBe(true);
    expect(() => (page.doc.body as Element).setPointerCapture(1)).toThrow('not stubbed');
  });

  it('completes task media only after both video and audio reach ended', async () => {
    const run = async (withError: boolean) => {
      const { win, doc } = createWindow(`
        <div data-lexical-node-type="insert-video"><video id="task-video"></video></div>
        <div data-lexical-node-type="insert-audio"><audio id="task-audio"></audio></div>
      `);
      const media = [
        doc.getElementById('task-video') as HTMLMediaElement,
        doc.getElementById('task-audio') as HTMLMediaElement,
      ];
      const ended = new WeakMap<HTMLMediaElement, boolean>();
      const waited = new WeakMap<HTMLMediaElement, number>();
      const playing = new Set<HTMLMediaElement>();
      const paused: string[] = [];
      for (const element of media) {
        ended.set(element, false);
        waited.set(element, 0);
        element.play = (() => {
          playing.add(element);
          return Promise.resolve();
        }) as HTMLMediaElement['play'];
        element.pause = (() => {
          paused.push(element.id);
        }) as HTMLMediaElement['pause'];
        Object.defineProperty(element, 'duration', { configurable: true, value: 1 });
        Object.defineProperty(element, 'ended', {
          configurable: true,
          get: () => ended.get(element) === true,
        });
      }
      if (withError) {
        Object.defineProperty(media[0], 'error', {
          configurable: true,
          value: { code: 4 },
        });
      }
      let time = 0;
      const sleepFn = async (ms: number): Promise<void> => {
        time += ms;
        for (const element of playing) {
          const next = (waited.get(element) ?? 0) + 1;
          waited.set(element, next);
          if (next >= 2) ended.set(element, true);
        }
        await Promise.resolve();
      };
      const orchestrator = new TaskOrchestrator({
        config: config(),
        win,
        aiClient: { enabled: true, ask: async () => 'A' },
        sleepFn,
        now: () => time,
      });
      const result = await orchestrator.solveV3InDocument({
        doc,
        win,
        scope: new PublishTaskScope({}),
        mediaTimeoutMs: 1000,
        mediaPollMs: 100,
      });
      return { result, paused, media };
    };

    const ok = await run(false);
    expect(ok.result.outcome).toBe('done');
    expect(ok.media.every((element) => element.ended)).toBe(true);
    expect(ok.paused.sort()).toEqual(['task-audio', 'task-video']);

    const failed = await run(true);
    expect(failed.result.outcome).toBe('error');
    expect(failed.result.reason).toContain('任务音视频未播完');
  });
});
// --------------------------------------------------------------------------- //
// v3 round-3 regressions
// --------------------------------------------------------------------------- //

describe('v3 round-3 regressions', () => {
  it('does not report success when React onChange leaves the placeholder (P1-7)', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-dropdown">
        <div data-question-id="qd" data-ipublish-question-type="fill_blanks_dropdown">
          <div class="editor-content">Choose one.</div>
          <span data-dig-empty-id="d1"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
        </div>
      </div>
    `);
    const trigger = doc.querySelector('.selectTrigger')!;
    const onChange = vi.fn();
    // 模拟 React fiber：onChange 不抛错但也不真正更新 UI（antd Select 常见）
    Object.defineProperty(trigger, '__reactFiber$test', {
      enumerable: true,
      configurable: true,
      value: { memoizedProps: { onChange }, return: null },
    });
    const p = parser(win);
    const question = p.parseGroup(groupOf(doc, 'g-dropdown'))[0];
    for (const blank of question.banked_blanks ?? []) blank.options = ['alpha', 'beta'];

    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      sleepFn: clock.sleepFn,
      now: clock.now,
      dropdownTimeoutMs: 100,
    });
    expect(
      await exec.executeGroup(groupOf(doc, 'g-dropdown'), [question], ['1.beta'], {
        exactOfficialMode: false,
      }),
    ).toBe(false);
    expect(onChange).toHaveBeenCalled();
    expect(doc.querySelector('.selection-item')?.textContent).toBe('请选择');
  });

  it('finds a 60% rejection toast rendered in the parent shell document (P1-7)', async () => {
    const parent = createWindow(
      '<div class="ant-message-notice-content">正确率未达到 60%，请重做</div>',
    );
    const frame = parent.doc.createElement('iframe');
    parent.doc.body.appendChild(frame);
    const childWin = frame.contentWindow as Window & typeof globalThis;
    const childDoc = childWin.document;
    childDoc.body.innerHTML = choiceGroup;
    const exec = new PublishAnswerExecutor({ win: childWin });

    // 显式传入 parentDocs
    expect(exec.findRejectionMessage(childDoc, [parent.doc])).toContain('正确率');
    // 未显式传入时也要自动尝试 `doc.defaultView.parent.document`
    expect(exec.findRejectionMessage(childDoc)).toContain('正确率');

    // 端到端：执行器在 iframe 内提交，拒绝提示只在外壳文档 → 必须判为 rejected
    const status = await exec.submitAndWaitGraded(
      childDoc.getElementById('g-choice')!,
      childDoc,
      { timeoutMs: 200, signal: undefined },
    );
    expect(status).toBe('rejected');
    expect(exec.last_rejection).toContain('正确率');
  });
});

// --------------------------------------------------------------------------- //
// v3 round-4 regressions
// --------------------------------------------------------------------------- //

describe('v3 round-4 regressions', () => {
  function mountDropdown(options: string[]): {
    win: Window & typeof globalThis;
    doc: Document;
    question: PublishQuestion;
  } {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-dropdown">
        <div data-question-id="qd" data-ipublish-question-type="fill_blanks_dropdown">
          <div class="editor-content">Choose one.</div>
          <span data-dig-empty-id="d1"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
          <div class="digEmptySelectView_dropdown" style="display:none">
            ${options.map((option) => `<div class="optionItem">${option}</div>`).join('\n            ')}
          </div>
        </div>
      </div>
    `);
    const trigger = doc.querySelector('.selectTrigger')!;
    const selection = doc.querySelector('.selection-item')!;
    const popup = doc.querySelector('.digEmptySelectView_dropdown') as HTMLElement;
    trigger.addEventListener('click', () => {
      popup.style.display = 'block';
    });
    for (const option of doc.querySelectorAll('.optionItem')) {
      option.addEventListener('click', () => {
        selection.textContent = option.textContent;
        popup.style.display = 'none';
      });
    }
    const question = parser(win).parseGroup(groupOf(doc, 'g-dropdown'))[0];
    for (const blank of question.banked_blanks ?? []) blank.options = [...options];
    return { win, doc, question };
  }

  async function pick(options: string[], answer: string): Promise<string | null> {
    const { win, doc, question } = mountDropdown(options);
    const exec = new PublishAnswerExecutor({ win });
    const ok = await exec.executeGroup(groupOf(doc, 'g-dropdown'), [question], [answer], {
      exactOfficialMode: false,
    });
    expect(ok).toBe(true);
    return doc.querySelector('.selection-item')?.textContent ?? null;
  }

  it('prefers an exact dropdown option text over letter-to-index conversion (P2)', async () => {
    // 选项文本本身就是字母：'B' 必须精确命中 'B'，不能当序号取第 2 项 'A'
    expect(await pick(['B', 'A'], '1.B')).toBe('B');
    // 「字母 + 正文」优先按正文文本定位（而不是按下标取第 1 项 'beta'）
    expect(await pick(['beta', 'alpha'], '1.A. alpha')).toBe('alpha');
    // 常规列表仍然支持字母换算
    expect(await pick(['alpha', 'beta'], '1.B')).toBe('beta');
  });
});

// --------------------------------------------------------------------------- //
// orchestrator · round-5 regressions
// --------------------------------------------------------------------------- //

describe('orchestrator round-5 regressions', () => {
  it('walks vocabulary cards without AI when vocab recording is disabled (P2-3)', async () => {
    // 词卡 DOM 里没有样音 → `needs_speech_script === true`；
    // 但 `vocab_record_enabled: false` 走免录音路径，不需要 AI 写稿。
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="vocabulary_group" id="g-vocab">
        <div data-question-id="v1" data-ipublish-question-type="record">
          <div class="q-oral-vocabulary-content_media"></div>
          <div class="editor-content">one</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v2" data-ipublish-question-type="record" style="display:none">
          <div class="q-oral-vocabulary-content_media"></div>
          <div class="editor-content">two</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v3" data-ipublish-question-type="record" style="display:none">
          <div class="q-oral-vocabulary-content_media"></div>
          <div class="editor-content">three</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <button class="q-oral-header_handle-btn">下一个</button>
      </div>
    `);
    const nodes = [...doc.querySelectorAll('[data-question-id]')] as HTMLElement[];
    let paged = 0;
    doc.querySelector('.q-oral-header_handle-btn')!.addEventListener('click', () => {
      paged += 1;
      nodes.forEach((node, index) => {
        node.style.display = index === paged ? 'block' : 'none';
      });
    });
    let recordClicks = 0;
    for (const button of doc.querySelectorAll('.i-record_record-wave-wrapper')) {
      button.addEventListener('click', () => {
        recordClicks += 1;
      });
    }

    const questions = parser(win).parseGroup(groupOf(doc, 'g-vocab'));
    // C-13：词汇卡有可读题干 ⇒ `needs_speech_script === false`（旧逻辑误判为需要朗读稿）
    expect(questions.every((question) => question.needs_speech_script === false)).toBe(true);

    const clock = fakeClock();
    const ask = vi.fn(async () => 'one');
    const orchestrator = new TaskOrchestrator({
      config: config({
        vocab_record_enabled: false,
        api_key: '',
        base_url: '',
        model: '',
      }),
      win,
      aiClient: null,
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      // C-02：词汇卡是逐题自提交录音题，页面上没有题组提交按钮 ⇒ 手动模式下才允许判 done
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(ask).not.toHaveBeenCalled();
    expect(recordClicks).toBe(0);
    expect(paged).toBe(2);
  });
});


// --------------------------------------------------------------------------- //
// Batch-2 v3 parity regressions（C-01 … C-29）
// --------------------------------------------------------------------------- //

function stubMediaElements(doc: Document): void {
  for (const element of doc.querySelectorAll('video, audio')) {
    const media = element as HTMLMediaElement;
    let ended = false;
    Object.defineProperty(media, 'ended', { configurable: true, get: () => ended });
    Object.defineProperty(media, 'duration', { configurable: true, value: 1 });
    media.play = (() => {
      ended = true;
      return Promise.resolve();
    }) as HTMLMediaElement['play'];
    media.pause = (() => undefined) as HTMLMediaElement['pause'];
  }
}

describe('v3 batch-2 parity regressions', () => {
  it('C-01: transcribes in-group audio/video and injects transcripts before asking the AI', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-media">
        <div data-question-id="qm" data-ipublish-question-type="single_choice">
          <div data-lexical-node-type="insert-audio"><audio src="https://cdn/lecture.mp3#t=12"></audio></div>
          <div data-lexical-node-type="insert-video"><video data-video-url="https://cdn/clip.mp4#t=3"></video></div>
          <div class="editor-content">1. Pick one</div>
          <div class="options">
            <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha</div></div>
            <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta</div></div>
          </div>
        </div>
      </div>
    `);
    stubMediaElements(doc);
    for (const option of doc.querySelectorAll('#g-media .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const events: string[] = [];
    const transcribe = vi.fn(async (url: string) => {
      events.push(`transcribe:${url}`);
      return url.endsWith('.mp3') ? 'AUDIO TRANSCRIPT' : 'VIDEO TRANSCRIPT';
    });
    const addAudio = vi.fn((text: string) => {
      events.push(`audio:${text}`);
      return true;
    });
    const addVideo = vi.fn((text: string) => {
      events.push(`video:${text}`);
      return true;
    });
    const ask = vi.fn(async () => {
      events.push('ask');
      return 'A';
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: {
        enabled: true,
        ask,
        addAudioTranscriptIfNew: addAudio,
        addVideoTranscriptIfNew: addVideo,
      },
      transcriber: { enabled: true, transcribe },
      answerProvider: null,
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
    // `#fragment` 必须剥离，且同一 URL 只转写一次
    expect(transcribe.mock.calls.map(([url]) => url)).toEqual([
      'https://cdn/lecture.mp3',
      'https://cdn/clip.mp4',
    ]);
    expect(addAudio).toHaveBeenCalledWith('AUDIO TRANSCRIPT');
    expect(addVideo).toHaveBeenCalledWith('VIDEO TRANSCRIPT');
    expect(events.indexOf('audio:AUDIO TRANSCRIPT')).toBeLessThan(events.indexOf('ask'));
    expect(events.indexOf('video:VIDEO TRANSCRIPT')).toBeLessThan(events.indexOf('ask'));
  });

  it('C-01: skips transcription when the official answer hits exactly', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-media-official">
        <div data-question-id="qo" data-ipublish-question-type="single_choice">
          <div data-lexical-node-type="insert-audio"><audio src="https://cdn/lecture.mp3"></audio></div>
          <div class="editor-content">1. Pick one</div>
          <div class="options">
            <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha</div></div>
            <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta</div></div>
          </div>
        </div>
      </div>
    `);
    stubMediaElements(doc);
    for (const option of doc.querySelectorAll('#g-media-official .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const transcribe = vi.fn(async () => 'SHOULD NOT RUN');
    const addAudio = vi.fn(() => true);
    const ask = vi.fn(async () => 'B');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask, addAudioTranscriptIfNew: addAudio },
      transcriber: { enabled: true, transcribe },
      answerProvider: {
        active: true,
        enabled: true,
        prepare: vi.fn(async () => true),
        answersFor: vi.fn(() => [0, [['A']]] as [number, string[][]]),
        peekAligned: vi.fn(() => [0, [['A']]] as [number, string[][]]),
        consume: vi.fn(),
        markFallback: vi.fn(),
      },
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
    expect(transcribe).not.toHaveBeenCalled();
    expect(addAudio).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('C-02: fails closed when autoSubmit is on but the group has no submit button', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-nosubmit">
        <div data-question-id="qn" data-ipublish-question-type="single_choice">
          <div class="editor-content">1. Pick one</div>
          <div class="options">
            <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha</div></div>
            <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta</div></div>
          </div>
        </div>
      </div>
    `);
    for (const option of doc.querySelectorAll('#g-nosubmit .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('未找到提交按钮');
    expect(logs.join('\n')).toContain('未找到题组提交按钮');
  });

  it('C-22: drops stray non-T/F rows and excludes answer_shortAnswerWrap from the stem', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="true_false_group" id="g-tf2">
        <div data-question-id="qt2" data-ipublish-question-type="true_false">
          <div class="editor-content">The statement is true.</div>
          <div class="answer_shortAnswerWrap"><div class="editor-content">Explain your choice here.</div></div>
          <div data-option-value="T" class="answer_option">True</div>
          <div data-option-value="F" class="answer_option">False</div>
          <div class="answer_option">Maybe</div>
        </div>
      </div>
    `);
    const question = parser(win).parseGroup(groupOf(doc, 'g-tf2'))[0];
    expect(question.options?.map((option) => option.letter)).toEqual(['T', 'F']);
    expect(question.text).toContain('The statement is true.');
    expect(question.text).not.toContain('Explain your choice');
  });

  it('C-03/C-08: keeps long multi-paragraph translation text and newlines (no 1200-char cut)', () => {
    const paragraph = (marker: string): string =>
      `${marker} ` + 'the quick brown fox jumps over the lazy dog. '.repeat(14);
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="translation_group" id="g-trans">
        <div data-question-id="qtr" data-ipublish-question-type="translation">
          <div class="editor-content">
            <p>${paragraph('PARA ONE')}</p>
            <p>${paragraph('PARA TWO')}</p>
            <p>${paragraph('PARA THREE')}</p>
          </div>
          <textarea id="trans-answer"></textarea>
        </div>
      </div>
    `);
    const p = parser(win);
    const question = p.parseGroup(groupOf(doc, 'g-trans'))[0];
    expect(question.q_type).toBe(QuestionType.TEXT);
    expect(question.text.length).toBeGreaterThan(1500);
    expect(question.text).toContain('PARA ONE');
    expect(question.text).toContain('PARA THREE');
    expect(question.text).toContain('\n');

    const table = doc.createElement('table');
    table.innerHTML = '<tr><td>Name</td><td>Value</td></tr>';
    expect(p.domText(table)).toContain('Name | Value |');
    expect(cleanPublishText('a\t\tb\n\n\n\nc  ')).toBe('a b\n\nc');
  });

  it('C-04: collects every rich_text_read_group paragraph, not just the first', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="rich_text_read_group" id="g-read2">
        <div class="editor-content">Paragraph one of the reading material, long enough to pass the v3 collection threshold.</div>
        <div class="editor-content">Paragraph two of the reading material, also long enough to pass the threshold check.</div>
        <h3>Section heading inside the reading material body.</h3>
      </div>
    `);
    const p = parser(win);
    const passages = p.collectPassages(p.collectGroups(doc));
    expect(passages).toHaveLength(1);
    expect(passages[0]).toContain('Paragraph one');
    expect(passages[0]).toContain('Paragraph two');
    expect(passages[0]).toContain('Section heading');
  });

  it('C-05: reads preceding blocks by data-lexical-node-type and stops at the first mismatch', () => {
    const { win, doc } = createWindow(`
      <div class="unrelated-block">SHOULD NOT LEAK</div>
      <div data-lexical-node-type="base-paragraph">Read the directions.</div>
      <div data-lexical-node-type="question-block">
        <div data-ipublish-question-group-type="single_choice_group" id="g-dir2">
          <div data-question-id="qd2" data-ipublish-question-type="single_choice">
            <div class="editor-content">Stem text.</div>
            <div data-option-value="A" class="answer_option"><div class="editor-content">Alpha</div></div>
          </div>
        </div>
      </div>
    `);
    const direction = parser(win).groupDirection(doc.getElementById('g-dir2')!);
    expect(direction).toContain('Read the directions.');
    expect(direction).not.toContain('SHOULD NOT LEAK');
    expect(direction).not.toContain('Stem text.');
  });

  it('C-06: parses strongListView/strongItem options and keeps them out of the stem', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-strong">
        <div data-question-id="qs" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick the best word.</div>
          <div class="strongListView_row">
            <span class="strongItem">A.</span><div class="editor-content">Alpha</div>
          </div>
          <div class="strongListView_row">
            <span class="strongItem">B.</span><div class="editor-content">Beta</div>
          </div>
        </div>
      </div>
    `);
    const p = parser(win);
    const question = p.parseGroup(groupOf(doc, 'g-strong'))[0];
    expect(question.options?.map((option) => option.letter)).toEqual(['A', 'B']);
    expect(question.options?.map((option) => option.text)).toEqual(['Alpha', 'Beta']);
    expect(question.text).toContain('Pick the best word.');
    expect(question.text).not.toContain('Alpha');
    expect(question.text).not.toContain('Beta');

    const clicks: string[] = [];
    for (const item of doc.querySelectorAll('.strongItem')) {
      item.addEventListener('click', () => clicks.push(item.textContent ?? ''));
    }
    const exec = new PublishAnswerExecutor({ win });
    expect(await exec.executeGroup(groupOf(doc, 'g-strong'), [question], ['B'])).toBe(true);
    expect(clicks).toEqual(['B.']);
  });

  it('C-07: collects [data-option-value] word chips into banked_options for the AI prompt', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-banked">
        <div class="bank">
          <span data-option-value="improve">improve</span>
          <span data-option-value="finish">finish</span>
          <span data-option-value="improve">improve</span>
        </div>
        <div data-question-id="qb" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content">I want to (1) ____ the project.</div>
          <span data-dig-empty-id="b1"><input id="fb1"></span>
        </div>
      </div>
    `);
    const question = parser(win).parseGroup(groupOf(doc, 'g-banked'))[0];
    expect(question.q_type).toBe(QuestionType.FILL_IN);
    expect(question.banked_options).toEqual(['improve', 'finish']);
    const prompt = new PromptBuilder().build([question]);
    expect(prompt).toContain('可选词: improve, finish');
  });

  it('C-09/C-29: assigns dropdown peeks per blank offset and reports the material count', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-dropdown2">
        <div data-question-id="d1" data-ipublish-question-type="fill_blanks_dropdown">
          <div class="editor-content">Q1 (1) ... (2) ...</div>
          <span data-dig-empty-id="x1"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
          <span data-dig-empty-id="x2"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
        </div>
        <div data-question-id="d2" data-ipublish-question-type="fill_blanks_dropdown">
          <div class="editor-content">Q2 (1) ... (2) ...</div>
          <span data-dig-empty-id="x3"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
          <span data-dig-empty-id="x4"><div class="selectTrigger">请选择<span class="selection-item">请选择</span></div></span>
        </div>
      </div>
    `);
    const peeked = [['a1'], ['a2'], ['b1'], ['b2']];
    const seen: string[][] = [];
    const prompts: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: {
        enabled: true,
        ask: async (prompt: string) => {
          prompts.push(prompt);
          return '1.a1 2.a2 3.b1 4.b2';
        },
        accumulatedPassages: new Set(['p1', 'p2', 'p3']),
      },
      answerProvider: null,
      v3Executor: {
        revealGroup: async () => 0,
        // 只对组级调用返回候选（小题范围返回空 → 强制走 offset 逻辑）
        peekDropdownOptions: async (element: Element) =>
          element.id === 'g-dropdown2' ? peeked : [],
        executeGroup: async (_group: unknown, questions: readonly PublishQuestion[]) => {
          for (const question of questions) {
            for (const blank of question.banked_blanks ?? []) seen.push([...(blank.options ?? [])]);
          }
          return true;
        },
      } as never,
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
    expect(seen).toEqual([['a1'], ['a2'], ['b1'], ['b2']]);
    expect(prompts[0]).toContain('【注意】本章节共有 3 份材料/音频转写');
  });

  it('C-10: fails closed when only 2 of 3 [data-question-id] nodes parse', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="g-mismatch">
        <div data-question-id="f1" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">First (1) ____.</div>
          <span data-dig-empty-id="m1"><input id="mm1"></span>
        </div>
        <div data-question-id="f2" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">Second (1) ____.</div>
          <span data-dig-empty-id="m2"><input id="mm2"></span>
        </div>
        <div data-question-id="f3" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">Third has no blank.</div>
        </div>
      </div>
    `);
    const executeGroup = vi.fn(async () => true);
    const submitClicks = vi.fn();
    doc.body.insertAdjacentHTML('beforeend', '<button class="submit-btn">提交</button>');
    doc.querySelector('.submit-btn')!.addEventListener('click', submitClicks);
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => '1.a 2.b' },
      answerProvider: null,
      v3Executor: { revealGroup: async () => 0, executeGroup } as never,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('小题数不符');
    expect(executeGroup).not.toHaveBeenCalled();
    expect(submitClicks).not.toHaveBeenCalled();
  });

  it('C-11/C-13: keeps readable record text and never copies group samples onto later questions', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="vocabulary_group" id="g-vocab-samples">
        <div class="answer_sample-audio-wrapper"><audio src="https://cdn/group-sample.mp3"></audio></div>
        <div data-question-id="v1" data-ipublish-question-type="record">
          <div class="q-oral-vocabulary-content_media"><audio src="https://cdn/word-one.mp3"></audio></div>
          <div class="editor-content">one</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="v2" data-ipublish-question-type="record">
          <div class="editor-content">two</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
    `);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-vocab-samples'));
    expect(questions).toHaveLength(2);
    expect(questions[0].record_items?.[0]?.url).toBe('https://cdn/word-one.mp3');
    expect(questions[1].record_items?.[0]?.url).toBe('');
    expect(questions.map((question) => question.needs_speech_script)).toEqual([false, false]);
    expect(questions[1].text).toBe('two');
    expect(questions[1].record_items?.[0]?.text).toBe('two');

    const scoop = createWindow(`
      <div data-ipublish-question-group-type="oral_sentence_scoop_group" id="g-scoop-empty">
        <div data-question-id="s1" data-ipublish-question-type="record">
          <div class="editor-content">Read this sentence aloud.</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
    `);
    const scoopQuestion = parser(scoop.win).parseGroup(groupOf(scoop.doc, 'g-scoop-empty'))[0];
    expect(scoopQuestion.record_items?.[0]?.text).toBe('');
    expect(scoopQuestion.needs_speech_script).toBe(true);
  });

  it('keeps v3 answers aligned and skips submission when AI identifies a read-aloud in a mixed group', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="new_oral_group" id="mixed-speaking">
        <div data-question-id="r1" data-ipublish-question-type="record"><div class="editor-content">First prompt</div></div>
        <div data-question-id="r2" data-ipublish-question-type="record"><div class="editor-content">Second prompt</div></div>
        <button data-ipublish-event-type="question-submit">提交</button>
      </div>`);
    const executor = new PublishAnswerExecutor({ win });
    const execute = vi.spyOn(executor, 'executeGroup').mockResolvedValue(true);
    const submit = vi.spyOn(executor, 'submitAndWaitGraded');
    const ask = vi.fn().mockResolvedValueOnce('{"mode":"read"}').mockResolvedValueOnce('{"mode":"answer","script":"My reply."}');
    const runner = new TaskOrchestrator({
      win, ...fakeClock(), config: config({ skip_record_mode: 'follow_aloud' }),
      aiClient: { enabled: true, ask }, v3Executor: executor,
    });
    const result = await runner.solveV3InDocument({ doc, win, scope: new PublishTaskScope({}), autoSubmit: true });
    expect(result.outcome).toBe('skipped_record');
    expect(execute.mock.calls[0][1].map((q) => q.question_id)).toEqual(['r2']);
    expect(execute.mock.calls[0][2]).toEqual(['My reply.']);
    expect(submit).not.toHaveBeenCalled();
  });

  it("C-12: skips a follow-aloud record group under skip_record_mode='follow_aloud'", async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_sentence_scoop_group" id="g-follow">
        <div data-question-id="r1" data-ipublish-question-type="record">
          <div class="editor-content">Read one.</div>
          <div class="answer_sample-audio-wrapper"><audio src="https://cdn/s1.mp3"></audio></div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
        <div data-question-id="r2" data-ipublish-question-type="record">
          <div class="editor-content">Read two.</div>
          <div class="answer_sample-audio-wrapper"><audio src="https://cdn/s2.mp3"></audio></div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
    `);
    let clicks = 0;
    for (const button of doc.querySelectorAll('.i-record_record-wave-wrapper')) {
      button.addEventListener('click', () => {
        clicks += 1;
      });
    }
    const orchestrator = new TaskOrchestrator({
      config: config({ skip_record_mode: 'follow_aloud' }),
      win,
      aiClient: null,
      answerProvider: null,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('skipped_record');
    expect(clicks).toBe(0);
  });

  it('C-14: emits one SORTING question per [data-question-id] node in DOM order', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="sequence_group" id="g-sort2">
        <div data-question-id="s1" data-ipublish-question-type="sorting">
          <div data-optionid="a1" data-index="0">Alpha</div>
          <div data-optionid="a2" data-index="1">Beta</div>
        </div>
        <div data-question-id="s2" data-ipublish-question-type="sorting">
          <div data-optionid="b1" data-index="0">Gamma</div>
          <div data-optionid="b2" data-index="1">Delta</div>
        </div>
      </div>
    `);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-sort2'));
    expect(questions).toHaveLength(2);
    expect(questions.map((question) => question.q_type)).toEqual([
      QuestionType.SORTING,
      QuestionType.SORTING,
    ]);
    expect(questions.map((question) => question.number)).toEqual([1, 2]);
    expect(questions[0].sort_rows?.map((row) => row.option_id)).toEqual(['a1', 'a2']);
    expect(questions[1].sort_rows?.map((row) => row.option_id)).toEqual(['b1', 'b2']);
    expect(questions[1].options?.map((option) => option.letter)).toEqual(['A', 'B']);
  });

  it('C-15: rejects "AB" for single choice and recovers letters from option text', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-guard">
        <div data-question-id="qg" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick one</div>
          <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha solution</div></div>
          <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta solution</div></div>
        </div>
      </div>
    `);
    const clicks: string[] = [];
    for (const option of doc.querySelectorAll('#g-guard .answer_option')) {
      option.addEventListener('click', () =>
        clicks.push(option.getAttribute('data-option-value') ?? ''),
      );
    }
    const question = parser(win).parseGroup(groupOf(doc, 'g-guard'))[0];
    const exec = new PublishAnswerExecutor({ win });
    expect(await exec.executeGroup(groupOf(doc, 'g-guard'), [question], ['AB'])).toBe(false);
    expect(clicks).toEqual([]);
    expect(
      await exec.executeGroup(groupOf(doc, 'g-guard'), [question], ['Alpha solution']),
    ).toBe(true);
    expect(clicks).toEqual(['A']);
  });

  it('C-18/C-19: capitalizes single-question fills and extracts numbered text answers', async () => {
    const fillWindow = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="g-fill-one">
        <div data-question-id="f1" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">(1) ____ matters.</div>
          <span data-dig-empty-id="fb1"><input id="fill-one"></span>
        </div>
      </div>
    `);
    const fillQuestions = parser(fillWindow.win).parseGroup(groupOf(fillWindow.doc, 'g-fill-one'));
    const prepared = preparePublishAnswers(fillQuestions, '1.patience');
    expect(prepared[0][1]).toBe('1.Patience');
    const fillExec = new PublishAnswerExecutor({ win: fillWindow.win });
    expect(
      await fillExec.executeGroup(
        groupOf(fillWindow.doc, 'g-fill-one'),
        fillQuestions,
        prepared.map(([, value]) => value),
      ),
    ).toBe(true);
    expect((fillWindow.doc.querySelector('#fill-one') as HTMLInputElement).value).toBe('Patience');

    const textWindow = createWindow(`
      <div data-ipublish-question-group-type="short_answer_group" id="g-text-two">
        <div data-question-id="t1" data-ipublish-question-type="short_answer">
          <div class="editor-content">Translate one.</div>
          <textarea id="text-1"></textarea>
        </div>
        <div data-question-id="t2" data-ipublish-question-type="short_answer">
          <div class="editor-content">Translate two.</div>
          <textarea id="text-2"></textarea>
        </div>
      </div>
    `);
    const textQuestions = parser(textWindow.win).parseGroup(
      groupOf(textWindow.doc, 'g-text-two'),
    );
    expect(textQuestions.map((question) => question.number)).toEqual([1, 2]);
    const textExec = new PublishAnswerExecutor({ win: textWindow.win });
    const numbered = '1.first answer 2.second answer';
    expect(
      await textExec.executeGroup(
        groupOf(textWindow.doc, 'g-text-two'),
        textQuestions,
        [numbered, numbered],
      ),
    ).toBe(true);
    expect((textWindow.doc.querySelector('#text-1') as HTMLTextAreaElement).value).toBe(
      'first answer',
    );
    expect((textWindow.doc.querySelector('#text-2') as HTMLTextAreaElement).value).toBe(
      'second answer',
    );
  });

  it('C-20: writes into a non-readonly input inside a dropdown blank without a popup', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-dropdown-input">
        <div data-question-id="di" data-ipublish-question-type="fill_blanks_dropdown">
          <div class="editor-content">Choose or type one.</div>
          <span data-dig-empty-id="i1"><input id="dropdown-input" type="text"></span>
        </div>
      </div>
    `);
    const question = parser(win).parseGroup(groupOf(doc, 'g-dropdown-input'))[0];
    for (const blank of question.banked_blanks ?? []) blank.options = ['alpha', 'beta'];
    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 100,
    });
    expect(
      await exec.executeGroup(groupOf(doc, 'g-dropdown-input'), [question], ['1.beta']),
    ).toBe(true);
    expect((doc.querySelector('#dropdown-input') as HTMLInputElement).value).toBe('beta');
  });

  it('waits for async acknowledge modal, re-reads replaced same-origin iframe contentDocument, and skips outer scope', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-ut" id="sec-ut">Unit test</h2>
        <div data-lexical-node-type="quiz-paper-link" id="ut-link">
          <div class="decorator_coverContainer__x">Start test</div>
        </div>
      </div>
    `);
    const blankFrame = createWindow('<div></div>', 'about:blank');
    const loadedQuiz = createWindow(
      `
      <div data-ipublish-question-group-type="single_choice_group" id="qz-g1">
        <div data-question-id="qz-q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick A</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Alpha</div></div>
          <div class="strongListView"><span class="strongItem">B</span><div class="editor-content">Beta</div></div>
        </div>
        <span style="display: none" id="hidden-submit">提交</span>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <button id="real-submit"><span>提交</span></button>
      `,
      'https://ipub.unipus.cn/learner/testing/paper/1',
    );
    for (const item of loadedQuiz.doc.querySelectorAll('.strongItem')) {
      item.addEventListener('click', () => item.classList.add('selected'));
    }
    let hiddenClicked = false;
    let submitted = false;
    loadedQuiz.doc.getElementById('hidden-submit')!.addEventListener('click', () => {
      hiddenClicked = true;
    });
    loadedQuiz.doc.getElementById('real-submit')!.addEventListener('click', () => {
      submitted = true;
      const done = loadedQuiz.doc.createElement('div');
      done.textContent = '最终得分：100';
      loadedQuiz.doc.body.appendChild(done);
    });

    let currentFrameDoc = blankFrame.doc;
    let currentFrameWin = blankFrame.win;
    let coverClicked = false;
    let ackMounted = false;
    let frameMounted = false;
    doc.querySelector('.decorator_coverContainer__x')!.addEventListener('click', () => {
      coverClicked = true;
    });

    let ticks = 0;
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        ticks += 1;
        if (coverClicked && !ackMounted && ticks >= 1) {
          ackMounted = true;
          const btn = doc.createElement('button');
          btn.className = 'acknowledge_btn__x';
          btn.textContent = '开始测试';
          btn.addEventListener('click', () => {
            btn.remove();
            if (!frameMounted) {
              frameMounted = true;
              const iframe = doc.createElement('iframe');
              iframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/1');
              Object.defineProperty(iframe, 'contentDocument', {
                get: () => currentFrameDoc,
                configurable: true,
              });
              Object.defineProperty(iframe, 'contentWindow', {
                get: () => currentFrameWin,
                configurable: true,
              });
              doc.body.appendChild(iframe);
            }
          });
          doc.body.appendChild(btn);
        } else if (frameMounted && currentFrameDoc === blankFrame.doc) {
          // 模拟同源 iframe 导航完成后替换为全新 Document 实例
          currentFrameDoc = loadedQuiz.doc;
          currentFrameWin = loadedQuiz.win;
        }
      },
      now: clock.now,
    });

    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-ut'),
      quizPollMs: 50,
    });
    expect(ok).toBe(true);
    expect(hiddenClicked).toBe(false);
    expect(submitted).toBe(true);
  });

  it('scrolls and re-parses lazy-rendered quiz group during pre-scan while keeping strict 答题卡 check', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Unit test</div></div>',
    );
    const quiz = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="lazy-bank">
        <div class="bank"><span data-option-value="foster">foster</span></div>
        <div data-question-id="qb-lazy" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content" id="lazy-content">Loading...</div>
        </div>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <span id="ut-submit">提交</span>
    `);
    const lazyGroup = quiz.doc.getElementById('lazy-bank') as HTMLElement;
    const lazyContent = quiz.doc.getElementById('lazy-content') as HTMLElement;
    lazyGroup.scrollIntoView = () => {
      if (!lazyContent.querySelector('span[data-dig-empty-id]')) {
        lazyContent.innerHTML =
          'Policies to <span data-dig-empty-id="lazy-b1"><input id="lazy-in1" /></span> innovation.';
      }
    };
    let submitted = false;
    quiz.doc.getElementById('ut-submit')!.addEventListener('click', () => {
      submitted = true;
      const done = quiz.doc.createElement('div');
      done.textContent = '最终得分：100';
      quiz.doc.body.appendChild(done);
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'foster' },
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      quizDocument: quiz.doc,
    });
    expect(ok).toBe(true);
    expect(submitted).toBe(true);
    expect((quiz.doc.getElementById('lazy-in1') as HTMLInputElement).value).toBe('foster');
  });

  it('ignores an unrelated visible quiz iframe when only Vocabulary is scoped', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-other" id="sec-other">Unit test</h2>
        <div data-lexical-node-type="quiz-paper-link" id="other-ut-link" data-paper-id="paper-99">
          <div class="decorator_coverContainer__x">Unit test</div>
        </div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-vocab" id="sec-vocab">Vocabulary</h2>
        <div class="vocab-placeholder">Review key words before practice.</div>
      </div>
    `);
    const staleQuiz = createWindow(
      `
      <div data-ipublish-question-group-type="single_choice_group" id="stale-g1">
        <div data-question-id="stale-q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Stale quiz question</div>
          <div class="strongListView"><span class="strongItem" id="stale-opt-a">A</span><div class="editor-content">Alpha</div></div>
          <div class="strongListView"><span class="strongItem" id="stale-opt-b">B</span><div class="editor-content">Beta</div></div>
        </div>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <button id="stale-submit">提交</button>
      `,
      'https://ipub.unipus.cn/learner/testing/paper/paper-99',
    );
    let staleAnswered = false;
    let staleSubmitted = false;
    for (const item of staleQuiz.doc.querySelectorAll('.strongItem')) {
      item.addEventListener('click', () => {
        staleAnswered = true;
        item.classList.add('selected');
      });
    }
    staleQuiz.doc.getElementById('stale-submit')!.addEventListener('click', () => {
      staleSubmitted = true;
      const done = staleQuiz.doc.createElement('div');
      done.textContent = '最终得分：100';
      staleQuiz.doc.body.appendChild(done);
    });

    const staleIframe = doc.createElement('iframe');
    staleIframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/paper-99');
    Object.defineProperty(staleIframe, 'contentDocument', {
      get: () => staleQuiz.doc,
      configurable: true,
    });
    Object.defineProperty(staleIframe, 'contentWindow', {
      get: () => staleQuiz.win,
      configurable: true,
    });
    doc.body.appendChild(staleIframe);

    const aiAsk = vi.fn(async () => 'A');
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: aiAsk },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-vocab'),
    });
    expect(res.outcome).toBe('error');
    expect(aiAsk).not.toHaveBeenCalled();
    expect(staleAnswered).toBe(false);
    expect(staleSubmitted).toBe(false);
  });

  it('does not reuse a visible quiz iframe whose paper id conflicts with the scoped quiz link', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-ut2" id="sec-ut2">Unit test 2</h2>
        <div data-lexical-node-type="quiz-paper-link" id="ut2-link" data-paper-id="paper-2">
          <div class="decorator_coverContainer__x">Start Unit test 2</div>
        </div>
      </div>
    `);
    const staleQuiz = createWindow(
      `
      <div data-ipublish-question-group-type="single_choice_group" id="p1-g1">
        <div data-question-id="p1-q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Paper 1 Q1</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Alpha</div></div>
        </div>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <button id="p1-submit">提交</button>
      `,
      'https://ipub.unipus.cn/learner/testing/paper/paper-1',
    );
    let staleSubmitted = false;
    staleQuiz.doc.getElementById('p1-submit')!.addEventListener('click', () => {
      staleSubmitted = true;
    });
    const staleIframe = doc.createElement('iframe');
    staleIframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/paper-1');
    Object.defineProperty(staleIframe, 'contentDocument', {
      get: () => staleQuiz.doc,
      configurable: true,
    });
    Object.defineProperty(staleIframe, 'contentWindow', {
      get: () => staleQuiz.win,
      configurable: true,
    });
    doc.body.appendChild(staleIframe);

    const targetQuiz = createWindow(
      `
      <div data-ipublish-question-group-type="single_choice_group" id="p2-g1">
        <div data-question-id="p2-q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Paper 2 Q1</div>
          <div class="strongListView"><span class="strongItem" id="p2-opt-a">A</span><div class="editor-content">Alpha</div></div>
        </div>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <button id="p2-submit">提交</button>
      `,
      'https://ipub.unipus.cn/learner/testing/paper/paper-2',
    );
    targetQuiz.doc.getElementById('p2-opt-a')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).classList.add('selected');
    });
    let targetSubmitted = false;
    targetQuiz.doc.getElementById('p2-submit')!.addEventListener('click', () => {
      targetSubmitted = true;
      const done = targetQuiz.doc.createElement('div');
      done.textContent = '最终得分：100';
      targetQuiz.doc.body.appendChild(done);
    });

    doc.querySelector('.decorator_coverContainer__x')!.addEventListener('click', () => {
      const targetIframe = doc.createElement('iframe');
      targetIframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/paper-2');
      Object.defineProperty(targetIframe, 'contentDocument', {
        get: () => targetQuiz.doc,
        configurable: true,
      });
      Object.defineProperty(targetIframe, 'contentWindow', {
        get: () => targetQuiz.win,
        configurable: true,
      });
      doc.body.appendChild(targetIframe);
    });

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-ut2'),
      quizPollMs: 50,
    });
    expect(ok).toBe(true);
    expect(staleSubmitted).toBe(false);
    expect(targetSubmitted).toBe(true);
  });

  it('does not treat /quiz/12 and /quiz/123 as matching URLs and leaves the other paper untouched', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-ut12" id="sec-ut12">Unit test 12</h2>
        <div data-lexical-node-type="quiz-paper-link" id="ut12-link" data-url="https://ipub.unipus.cn/learner/testing/quiz/12">
          <div class="decorator_coverContainer__x">Start Unit test 12</div>
        </div>
      </div>
    `);
    const otherQuiz = createWindow(
      `
      <div data-ipublish-question-group-type="single_choice_group" id="q123-g1">
        <div data-question-id="q123-q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Quiz 123 question</div>
          <div class="strongListView"><span class="strongItem" id="q123-opt-a">A</span><div class="editor-content">Alpha</div></div>
        </div>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <button id="q123-submit">提交</button>
      `,
      'https://ipub.unipus.cn/learner/testing/quiz/123',
    );
    let otherAnswered = false;
    let otherSubmitted = false;
    otherQuiz.doc.getElementById('q123-opt-a')!.addEventListener('click', () => {
      otherAnswered = true;
    });
    otherQuiz.doc.getElementById('q123-submit')!.addEventListener('click', () => {
      otherSubmitted = true;
    });

    const otherIframe = doc.createElement('iframe');
    otherIframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/quiz/123');
    Object.defineProperty(otherIframe, 'contentDocument', {
      get: () => otherQuiz.doc,
      configurable: true,
    });
    Object.defineProperty(otherIframe, 'contentWindow', {
      get: () => otherQuiz.win,
      configurable: true,
    });
    doc.body.appendChild(otherIframe);

    const aiAsk = vi.fn(async () => 'A');
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: aiAsk },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    // 即使点击封面未打开 /quiz/12，也绝不能复用并操作前缀相同的 /quiz/123
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-ut12'),
      ackTimeoutMs: 50,
      iframeTimeoutMs: 50,
      quizPollMs: 25,
    });
    expect(ok).toBe(false);
    expect(aiAsk).not.toHaveBeenCalled();
    expect(otherAnswered).toBe(false);
    expect(otherSubmitted).toBe(false);
  });

  it('rejects reusing another paper iframe when taskId matches but paper ID differs (/quiz/12?taskId=7 vs /quiz/123?taskId=7)', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-ut12-task7" id="sec-ut12-task7">Unit test 12</h2>
        <div data-lexical-node-type="quiz-paper-link" id="ut12-task7-link" data-url="https://ipub.unipus.cn/learner/testing/quiz/12?taskId=7">
          <div class="decorator_coverContainer__x">Start Unit test 12</div>
        </div>
      </div>
    `);
    const otherQuiz = createWindow(
      `
      <div data-ipublish-question-group-type="single_choice_group" id="q123-t7-g1">
        <div data-question-id="q123-t7-q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Quiz 123 question</div>
          <div class="strongListView"><span class="strongItem" id="q123-t7-opt-a">A</span><div class="editor-content">Alpha</div></div>
        </div>
      </div>
      <div class="card">答题卡共计 1 题 1/1</div>
      <button id="q123-t7-submit">提交</button>
      `,
      'https://ipub.unipus.cn/learner/testing/quiz/123?taskId=7',
    );
    let otherAnswered = false;
    let otherSubmitted = false;
    otherQuiz.doc.getElementById('q123-t7-opt-a')!.addEventListener('click', () => {
      otherAnswered = true;
    });
    otherQuiz.doc.getElementById('q123-t7-submit')!.addEventListener('click', () => {
      otherSubmitted = true;
    });

    const otherIframe = doc.createElement('iframe');
    otherIframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/quiz/123?taskId=7');
    Object.defineProperty(otherIframe, 'contentDocument', {
      get: () => otherQuiz.doc,
      configurable: true,
    });
    Object.defineProperty(otherIframe, 'contentWindow', {
      get: () => otherQuiz.win,
      configurable: true,
    });
    doc.body.appendChild(otherIframe);

    const aiAsk = vi.fn(async () => 'A');
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: aiAsk },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const link = doc.getElementById('ut12-task7-link')!;
    const ownership = (
      orchestrator as unknown as {
        _quizIframeOwnership: (frame: HTMLIFrameElement, target?: Element | null) => string;
      }
    )._quizIframeOwnership(otherIframe, link);
    expect(ownership).toBe('conflict');

    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-ut12-task7'),
      ackTimeoutMs: 50,
      iframeTimeoutMs: 50,
      quizPollMs: 25,
    });
    expect(ok).toBe(false);
    expect(aiAsk).not.toHaveBeenCalled();
    expect(otherAnswered).toBe(false);
    expect(otherSubmitted).toBe(false);
  });

  it('topLevelQuestionNodes excludes [data-option-value] bank chips and nested question-id nodes', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-chips">
        <div class="word-bank">
          <span data-question-id="q-main" data-option-value="foster">foster</span>
          <span data-question-id="q-main" data-option-value="anchor">anchor</span>
        </div>
        <div data-question-id="q-main" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content">
            Policies to <span data-dig-empty-id="b1"><input id="c-in1" /></span> innovation.
            <span data-question-id="q-nested">nested</span>
          </div>
        </div>
      </div>
    `);
    const groupEl = doc.getElementById('g-chips')!;
    expect(topLevelQuestionNodes(groupEl)).toHaveLength(1);
    const parsed = parser(win).parseGroup(groupOf(doc, 'g-chips'));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].banked_options).toEqual(['foster', 'anchor']);
  });

  it('C-10: fill_blanks_choice_group word-bank chips do not inflate 小题数 and the group still solves', async () => {
    const chips = Array.from(
      { length: 8 },
      (_, index) =>
        `<span data-question-id="q1" data-option-value="w${index + 1}">w${index + 1}</span>`,
    ).join('');
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-real-chips">
        <div class="word-bank">${chips}</div>
        <div data-question-id="q1" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content">Policies to <span data-dig-empty-id="ch1"><input id="ch-in1" /></span> innovation.</div>
        </div>
      </div>
    `);
    const groupEl = doc.getElementById('g-real-chips')!;
    // 原生查询把 8 个词库芯片也算进来（9），顶层小题只有 1 个
    expect(groupEl.querySelectorAll('[data-question-id]')).toHaveLength(9);
    expect(topLevelQuestionNodes(groupEl)).toHaveLength(1);

    const executeGroup = vi.fn(
      async (_group: unknown, questions: readonly PublishQuestion[]) => questions.length === 1,
    );
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'w1' },
      answerProvider: null,
      v3Executor: { revealGroup: async () => 0, executeGroup } as never,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(String(result.reason ?? '')).not.toContain('小题数不符');
    expect(result.outcome).toBe('done');
    expect(executeGroup).toHaveBeenCalledTimes(1);
    expect(executeGroup.mock.calls[0][1]).toHaveLength(1);
    expect(executeGroup.mock.calls[0][1][0].q_type).toBe(QuestionType.FILL_IN);
  });

  it('groupKey keeps only top-level question ids when bank chips reuse data-question-id', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-key-chips">
        <div class="word-bank">
          <span data-question-id="q1" data-option-value="foster">foster</span>
          <span data-question-id="q1" data-option-value="anchor">anchor</span>
        </div>
        <div data-question-id="q1" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content">Policies to <span data-dig-empty-id="kb1"><input id="kb-in1" /></span> innovation.</div>
        </div>
      </div>
    `);
    expect(parser(win).groupKey(doc.getElementById('g-key-chips')!)).toBe(
      'fill_blanks_choice_group:g-key-chips:q1',
    );
  });

  it('_blankOwnText ignores (1) index badges inside empty fill/dropdown blanks when checking hasExistingAnswer', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="g-badge-fill">
        <div data-question-id="qf1" data-ipublish-question-type="fill_blanks">
          <span data-dig-empty-id="bf1">
            <span class="digEmptyView_digEmptyIndexIcon__x">(1)</span>
            <input id="bf-in1" value="" />
          </span>
        </div>
      </div>
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-badge-choice">
        <div data-question-id="qc1" data-ipublish-question-type="fill_blanks_choice">
          <span data-dig-empty-id="bc1">
            <span class="digEmptyView_digEmptyIndexIcon__x">(1)</span>
            <span class="digEmptyView_digEmptyIndex__x"></span>
          </span>
        </div>
      </div>
    `);
    const p = parser(win);
    expect(p.hasExistingAnswer(doc.getElementById('g-badge-fill')!, 'fill')).toBe(false);
    expect(p.hasExistingAnswer(doc.getElementById('g-badge-choice')!, 'fill')).toBe(false);
    (doc.getElementById('bf-in1') as HTMLInputElement).value = 'foster';
    expect(p.hasExistingAnswer(doc.getElementById('g-badge-fill')!, 'fill')).toBe(true);
  });

  it('reorders table blanks by explicit (1)..(4) index when DOM row order differs from column numbering', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="g-table">
        <div data-question-id="qt1" data-ipublish-question-type="fill_blanks">
          <table>
            <tr>
              <td><span data-dig-empty-id="id-1"><span class="digEmptyIndexIcon">(1)</span><input id="in-1" /></span></td>
              <td><span data-dig-empty-id="id-3"><span class="digEmptyIndexIcon">(3)</span><input id="in-3" /></span></td>
            </tr>
            <tr>
              <td><span data-dig-empty-id="id-2"><span class="digEmptyIndexIcon">(2)</span><input id="in-2" /></span></td>
              <td><span data-dig-empty-id="id-4"><span class="digEmptyIndexIcon">(4)</span><input id="in-4" /></span></td>
            </tr>
          </table>
        </div>
      </div>
    `);
    const parsed = parser(win).parseGroup(groupOf(doc, 'g-table'));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].blank_ids).toEqual(['id-1', 'id-2', 'id-3', 'id-4']);
  });

  it('executes v3 dropdown with image-only options and confirms selection via img src', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-img-dd">
        <div data-question-id="qd-img" data-ipublish-question-type="fill_blanks_dropdown">
          <span data-dig-empty-id="dd-img-1">
            <div class="selectTrigger">
              <div class="ant-dropdown-trigger" role="combobox">
                <span class="user-answer-text">请选择</span>
              </div>
            </div>
          </span>
        </div>
      </div>
    `);
    const triggerBtn = doc.querySelector('.ant-dropdown-trigger')!;
    const display = doc.querySelector('.user-answer-text')!;
    triggerBtn.addEventListener('click', () => {
      const popup = doc.createElement('div');
      popup.className = 'digEmptySelectView_dropdownContent';
      popup.innerHTML =
        '<div class="optionItem" id="opt-a"><img src="https://cdn.example/a.png" /></div>' +
        '<div class="optionItem" id="opt-b"><img src="https://cdn.example/b.png" /></div>';
      popup.querySelector('#opt-b')!.addEventListener('click', () => {
        display.innerHTML = '<img src="https://cdn.example/b.png" />';
        popup.remove();
      });
      doc.body.appendChild(popup);
    });

    const parsed = parser(win).parseGroup(groupOf(doc, 'g-img-dd'));
    expect(parsed).toHaveLength(1);
    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 500,
    });
    const ok = await exec.executeGroup(groupOf(doc, 'g-img-dd'), parsed, ['1.B']);
    expect(ok).toBe(true);
    expect(display.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example/b.png');
  });

  it('keeps parsed explicit blank order when executing dropdowns whose DOM order is reversed', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-dd-reorder">
        <div data-question-id="qd-reorder" data-ipublish-question-type="fill_blanks_dropdown">
          <table>
            <tr>
              <td>
                <span data-dig-empty-id="dd-2">
                  <span class="digEmptyIndexIcon">(2)</span>
                  <div class="selectTrigger" data-slot="2"><span class="selection-item">请选择</span></div>
                </span>
              </td>
              <td>
                <span data-dig-empty-id="dd-1">
                  <span class="digEmptyIndexIcon">(1)</span>
                  <div class="selectTrigger" data-slot="1"><span class="selection-item">请选择</span></div>
                </span>
              </td>
            </tr>
          </table>
        </div>
      </div>
    `);
    for (const trigger of doc.querySelectorAll('.selectTrigger')) {
      trigger.addEventListener('click', () => {
        for (const existing of doc.querySelectorAll('.digEmptySelectView_dropdownContent')) {
          existing.remove();
        }
        const popup = doc.createElement('div');
        popup.className = 'digEmptySelectView_dropdownContent';
        popup.innerHTML =
          '<div class="optionItem">alpha</div><div class="optionItem">beta</div>';
        for (const option of popup.querySelectorAll('.optionItem')) {
          option.addEventListener('click', () => {
            trigger.querySelector('.selection-item')!.textContent = option.textContent;
            popup.remove();
          });
        }
        doc.body.appendChild(popup);
      });
    }

    const parsed = parser(win).parseGroup(groupOf(doc, 'g-dd-reorder'));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].blank_ids).toEqual(['dd-1', 'dd-2']);

    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 500,
    });
    const ok = await exec.executeGroup(groupOf(doc, 'g-dd-reorder'), parsed, ['1.alpha 2.beta']);
    expect(ok).toBe(true);
    expect(doc.querySelector('[data-slot="1"] .selection-item')?.textContent).toBe('alpha');
    expect(doc.querySelector('[data-slot="2"] .selection-item')?.textContent).toBe('beta');
  });

  it('fails image dropdown confirmation when clicking option B renders a different image', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_dropdown_group" id="g-img-dd-wrong">
        <div data-question-id="qd-img-wrong" data-ipublish-question-type="fill_blanks_dropdown">
          <span data-dig-empty-id="dd-img-wrong">
            <div class="selectTrigger">
              <div class="ant-dropdown-trigger" role="combobox">
                <span class="user-answer-text">请选择</span>
              </div>
            </div>
          </span>
        </div>
      </div>
    `);
    const triggerBtn = doc.querySelector('.ant-dropdown-trigger')!;
    const display = doc.querySelector('.user-answer-text')!;
    triggerBtn.addEventListener('click', () => {
      const popup = doc.createElement('div');
      popup.className = 'digEmptySelectView_dropdownContent';
      popup.innerHTML =
        '<div class="optionItem" id="opt-a"><img src="https://cdn.example/a.png" /></div>' +
        '<div class="optionItem" id="opt-b"><img src="https://cdn.example/b.png" /></div>';
      popup.querySelector('#opt-b')!.addEventListener('click', () => {
        display.innerHTML = '<img src="https://cdn.example/wrong.png" />';
        popup.remove();
      });
      doc.body.appendChild(popup);
    });

    const parsed = parser(win).parseGroup(groupOf(doc, 'g-img-dd-wrong'));
    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
      dropdownTimeoutMs: 200,
    });
    const ok = await exec.executeGroup(groupOf(doc, 'g-img-dd-wrong'), parsed, ['1.B']);
    expect(ok).toBe(false);
    expect(display.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example/wrong.png');
  });

  it('does not treat an unanswered single-choice group as submitted when it contains hidden submitted labels', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-unanswered-choice">
        <div data-question-id="qs-1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick one option.</div>
          <div class="answer_option" data-option-value="A">A. Alpha</div>
          <div class="answer_option" data-option-value="B">B. Beta</div>
        </div>
        <span class="status-tag" style="display: none">已提交</span>
        <div class="state-badge" hidden>已提交</div>
        <span class="status-tip" aria-hidden="true">重新作答</span>
        <div style="display: none"><button type="button">已提交</button></div>
        <button type="button" data-ipublish-event-type="question-submit">提交</button>
      </div>
      <div data-ipublish-question-group-type="single_choice_group" id="g-submitted-choice">
        <div data-question-id="qs-2" data-ipublish-question-type="single_choice">
          <div class="editor-content">Already submitted.</div>
        </div>
        <span class="status-tag">已提交</span>
      </div>
    `);
    const p = parser(win);
    expect(p.groupSubmitted(doc.getElementById('g-unanswered-choice')!)).toBe(false);
    expect(p.groupSubmitted(doc.getElementById('g-submitted-choice')!)).toBe(true);
  });
  it('parseSubtitleText strips WebVTT headers, notes, timestamps, tags, and duplicate adjacent lines', () => {
    const vtt = [
      '\uFEFFWEBVTT',
      'Kind: captions',
      'Language: en',
      '',
      'NOTE internal comment',
      'still in note',
      '',
      '1',
      '00:00:01.000 --> 00:00:03.500',
      '<i>Hello</i> &amp; welcome to the lecture.',
      '',
      '2',
      '00:00:03.500 --> 00:00:06.000',
      '<i>Hello</i> &amp; welcome to the lecture.',
      '',
      '3',
      '00:00:06.000 --> 00:00:09.000',
      'Today we explore renewable energy.',
    ].join('\n');
    expect(parseSubtitleText(vtt)).toBe(
      'Hello & welcome to the lecture. Today we explore renewable energy.',
    );
  });

  it('scopes v3 task media to PublishTaskScope and skips inline word pronunciation audio', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-a" id="sec-a">Section A</h2>
        <div data-lexical-node-type="insert-video"><video id="vid-a"></video></div>
        <div data-lexical-node-type="insert-audio" data-media-inline="true"><audio id="inline-word"></audio></div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-b" id="sec-b">Section B</h2>
        <div data-lexical-node-type="insert-video"><video id="vid-b"></video></div>
      </div>
    `);
    const playedIds: string[] = [];
    const bindMedia = (id: string) => {
      const el = doc.getElementById(id) as HTMLMediaElement;
      let isEnded = false;
      el.play = (() => {
        playedIds.push(id);
        isEnded = true;
        return Promise.resolve();
      }) as HTMLMediaElement['play'];
      el.pause = (() => undefined) as HTMLMediaElement['pause'];
      Object.defineProperty(el, 'duration', { configurable: true, value: 10 });
      Object.defineProperty(el, 'ended', { configurable: true, get: () => isEnded });
    };
    bindMedia('vid-a');
    bindMedia('inline-word');
    bindMedia('vid-b');

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-a'),
      mediaTimeoutMs: 1000,
      mediaPollMs: 50,
    });
    expect(res.outcome).toBe('done');
    expect(playedIds).toEqual(['vid-a']);
  });

  it('wakes a lazy-loaded video poster and waits for natural ended rather than finishing early', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-lazy" id="sec-lazy">Watching</h2>
        <div data-lexical-node-type="insert-video" id="lazy-wrap">
          <div class="i-adaptive-video_container"><img class="poster" alt="poster" /></div>
        </div>
      </div>
    `);
    const wrap = doc.getElementById('lazy-wrap')!;
    let ended = false;
    let currentTime = 0;
    let ticks = 0;
    let mountedVideo: HTMLVideoElement | null = null;
    wrap.querySelector('.i-adaptive-video_container')!.addEventListener('click', () => {
      if (mountedVideo) return;
      mountedVideo = doc.createElement('video');
      mountedVideo.id = 'lazy-video';
      mountedVideo.play = (() => Promise.resolve()) as HTMLMediaElement['play'];
      mountedVideo.pause = (() => undefined) as HTMLMediaElement['pause'];
      Object.defineProperty(mountedVideo, 'duration', { configurable: true, value: 10 });
      Object.defineProperty(mountedVideo, 'currentTime', {
        configurable: true,
        get: () => currentTime,
      });
      Object.defineProperty(mountedVideo, 'ended', {
        configurable: true,
        get: () => ended,
      });
      wrap.appendChild(mountedVideo);
    });

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (mountedVideo) {
          ticks += 1;
          // 即使 currentTime 已接近 duration（9.8/10），ended 仍为 false 时不得提前结束
          if (ticks === 1) currentTime = 9.8;
          if (ticks >= 3) {
            currentTime = 10;
            ended = true;
          }
        }
      },
      now: clock.now,
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-lazy'),
      mediaTimeoutMs: 2000,
      mediaPollMs: 50,
    });
    expect(res.outcome).toBe('done');
    expect(mountedVideo).not.toBeNull();
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(ended).toBe(true);
  });

  it('loads embedded VTT subtitles from data-subtitle-array and skips online STT', async () => {
    const subtitleJson = JSON.stringify([
      { suffix: 'vtt', fileUrl: 'https://cdn.example/subs/unit1.vtt' },
    ]).replace(/"/g, '&quot;');
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-vtt" id="sec-vtt">Viewing</h2>
        <div data-lexical-node-type="insert-video" data-video-url="https://cdn.example/video.mp4" data-subtitle-array="${subtitleJson}">
          <video id="vtt-video" src="https://cdn.example/video.mp4"></video>
        </div>
        <div data-ipublish-question-group-type="single_choice_group" id="g-vtt">
          <div data-question-id="q-vtt" data-ipublish-question-type="single_choice">
            <div class="editor-content">What is the main topic?</div>
            <div class="answer_option" data-option-value="A">A. Solar power</div>
            <div class="answer_option" data-option-value="B">B. Coal</div>
          </div>
          <button data-ipublish-event-type="question-submit" id="vtt-submit">提交</button>
        </div>
      </div>
    `);
    const video = doc.getElementById('vtt-video') as HTMLMediaElement;
    let isEnded = false;
    video.play = (() => {
      isEnded = true;
      return Promise.resolve();
    }) as HTMLMediaElement['play'];
    video.pause = (() => undefined) as HTMLMediaElement['pause'];
    Object.defineProperty(video, 'duration', { configurable: true, value: 5 });
    Object.defineProperty(video, 'ended', { configurable: true, get: () => isEnded });
    for (const opt of doc.querySelectorAll('#g-vtt .answer_option')) {
      opt.addEventListener('click', () => opt.classList.add('selected'));
    }
    doc.getElementById('vtt-submit')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).textContent = '已提交';
    });

    const transcripts: string[] = [];
    const transcribeSpy = vi.fn(async () => 'should not be called');
    const fetchTextSpy = vi.fn(async () =>
      [
        'WEBVTT',
        '',
        '00:00:00.000 --> 00:00:04.000',
        'Solar power is becoming the fastest growing renewable energy source worldwide.',
      ].join('\n'),
    );
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: {
        enabled: true,
        ask: async () => 'A',
        addVideoTranscriptIfNew: (text: string) => {
          transcripts.push(text);
          return true;
        },
      },
      transcriber: { enabled: true, transcribe: transcribeSpy },
      fetchText: fetchTextSpy,
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-vtt'),
      mediaTimeoutMs: 1000,
      mediaPollMs: 50,
    });
    expect(res.outcome).toBe('done');
    expect(fetchTextSpy).toHaveBeenCalledWith('https://cdn.example/subs/unit1.vtt');
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(transcripts).toEqual([
      'Solar power is becoming the fastest growing renewable energy source worldwide.',
    ]);
  });

  it('rejects HTTP 200 HTML error pages and non-subtitle attachments, falling back to online STT', async () => {
    // 1) 直接解析 HTML 提示页与无时间轴纯文本必须返回空串
    expect(
      parseSubtitleText(
        '<!doctype html><html><head><title>Login</title></head><body>Please sign in again to access this video subtitle file.</body></html>',
      ),
    ).toBe('');
    expect(
      parseSubtitleText('Access denied: your session has expired, please refresh and log in.'),
    ).toBe('');

    // 2) 端到端：字幕 URL 返回 HTTP 200 HTML 提示页时，不得注入上下文且必须正常回退 STT
    const htmlSubtitleJson = JSON.stringify([
      { suffix: 'vtt', fileUrl: 'https://cdn.example/subs/expired.vtt' },
    ]).replace(/"/g, '&quot;');
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-html-sub" id="sec-html-sub">Viewing</h2>
        <div data-lexical-node-type="insert-video" data-video-url="https://cdn.example/video-fallback.mp4" data-subtitle-array="${htmlSubtitleJson}">
          <video id="html-sub-video" src="https://cdn.example/video-fallback.mp4"></video>
        </div>
        <div data-ipublish-question-group-type="single_choice_group" id="g-html-sub">
          <div data-question-id="q-html-sub" data-ipublish-question-type="single_choice">
            <div class="editor-content">What did the speaker say?</div>
            <div class="answer_option" data-option-value="A">A. Wind energy</div>
            <div class="answer_option" data-option-value="B">B. Nuclear</div>
          </div>
          <button data-ipublish-event-type="question-submit" id="html-sub-submit">提交</button>
        </div>
      </div>
    `);
    const video = doc.getElementById('html-sub-video') as HTMLMediaElement;
    let isEnded = false;
    video.play = (() => {
      isEnded = true;
      return Promise.resolve();
    }) as HTMLMediaElement['play'];
    video.pause = (() => undefined) as HTMLMediaElement['pause'];
    Object.defineProperty(video, 'duration', { configurable: true, value: 5 });
    Object.defineProperty(video, 'ended', { configurable: true, get: () => isEnded });
    for (const opt of doc.querySelectorAll('#g-html-sub .answer_option')) {
      opt.addEventListener('click', () => opt.classList.add('selected'));
    }
    doc.getElementById('html-sub-submit')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).textContent = '已提交';
    });

    const transcripts: string[] = [];
    const transcribeSpy = vi.fn(async () => 'Wind energy provides clean electricity for coastal cities.');
    const fetchTextSpy = vi.fn(
      async () =>
        '<!doctype html><html><body><div>Session expired. Please login again to continue viewing content.</div></body></html>',
    );
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: {
        enabled: true,
        ask: async () => 'A',
        addVideoTranscriptIfNew: (text: string) => {
          transcripts.push(text);
          return true;
        },
      },
      transcriber: { enabled: true, transcribe: transcribeSpy },
      fetchText: fetchTextSpy,
      answerProvider: null,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-html-sub'),
      mediaTimeoutMs: 1000,
      mediaPollMs: 50,
    });
    expect(res.outcome).toBe('done');
    expect(fetchTextSpy).toHaveBeenCalledWith('https://cdn.example/subs/expired.vtt');
    expect(transcribeSpy).toHaveBeenCalledWith('https://cdn.example/video-fallback.mp4', 'en');
    expect(transcripts).toEqual(['Wind energy provides clean electricity for coastal cities.']);
  });

  it('falls back to legacy provider alignment when fetchGroupAnswers returns empty items', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-fb" id="sec-fb">Practice</h2>
        <div data-ipublish-question-group-type="single_choice_group" id="grp-empty-tree">
          <div data-question-id="q-fb" data-ipublish-question-type="single_choice">
            <div class="editor-content">Pick B</div>
            <div class="answer_option" data-option-value="A">A. Alpha</div>
            <div class="answer_option" data-option-value="B">B. Beta</div>
          </div>
          <button data-ipublish-event-type="question-submit" id="fb-submit">提交</button>
        </div>
      </div>
    `);
    for (const opt of doc.querySelectorAll('.answer_option')) {
      opt.addEventListener('click', () => opt.classList.add('selected'));
    }
    doc.getElementById('fb-submit')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).textContent = '已提交';
    });

    const aiAsk = vi.fn(async () => 'A');
    const prepareSpy = vi.fn(async () => true);
    const provider: AnswerProviderLike = {
      enabled: true,
      active: true,
      prepare: prepareSpy,
      fetchGroupAnswers: vi.fn(async () => ({ node: 'u4g999', items: [] })),
      answersFor: (_groupIndex, childCount) => (childCount === 1 ? [0, [['B']]] : null),
      peekAligned: (childCount) => (childCount === 1 ? [0, [['B']]] : null),
      consume: vi.fn(),
    };
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: aiAsk },
      answerProvider: provider,
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });

    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-fb'),
    });
    expect(res.outcome).toBe('done');
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(aiAsk).not.toHaveBeenCalled();
    expect(doc.querySelector('[data-option-value="B"]')?.classList.contains('selected')).toBe(true);
  });

  it.each([false, true])('waits for a late oral question before writing its script (submitted=%s, #193)', async (submitted) => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="first">
        <div data-question-id="q1">First topic</div><button>重新作答</button>
      </div>
      <div data-ipublish-question-group-type="oral_personal_state_group" id="second">计分</div>
    `);
    const clock = fakeClock();
    const mount = () => {
      const group = doc.getElementById('second')!;
      if (!group.querySelector('[data-question-id]')) {
        const live = group.cloneNode(false) as HTMLElement;
        live.innerHTML = `<div data-question-id="q2"><div class="editor-content">Second topic</div>
          <audio src="https://cdn/recording.mp3"></audio></div>
          <button>${submitted ? '重新作答' : '提交'}</button>`;
        group.replaceWith(live);
      }
    };
    const ask = vi.fn(async (_prompt: string) => {
      mount();
      return 'My answer.';
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (ms === 50) mount();
      },
    });
    const result = await orchestrator.solveV3InDocument({
      doc, win, scope: new PublishTaskScope({}), autoSubmit: false, groupRenderTimeoutMs: 3000,
    });
    expect(result.outcome).toBe(submitted ? 'already_done' : 'done');
    expect(ask).toHaveBeenCalledTimes(submitted ? 0 : 1);
    if (!submitted) expect(ask.mock.calls[0][0]).toContain('Second topic');
  });

  it('completes all record subquestions and recovers when DOM nodes re-render mid-recording', async () => {
    const { win, doc } = createWindow(`
      <div id="mount-root">
        <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-multi">
          <div class="q-oral-header_btns">
            <span class="q-oral-header_handle-btn disabled">上一个</span>
            <span class="q-oral-header_handle-btn">下一个</span>
          </div>
          <div data-question-id="o1" data-ipublish-question-type="record" style="display: block;">
            <div class="editor-content">1. Describe an environmental innovation.</div>
            <button class="i-record_record-wave-wrapper">点击开始</button>
          </div>
          <div data-question-id="o2" data-ipublish-question-type="record" style="display: none;">
            <div class="editor-content">2. Why does it impress you?</div>
            <button class="i-record_record-wave-wrapper">点击开始</button>
          </div>
          <button data-ipublish-event-type="question-submit" id="oral-submit">提交</button>
        </div>
      </div>
    `);
    const mic = {
      armed: false,
      calls: 0,
      dur: 0,
      srcDur: 0,
      pad: 0,
      maxDur: 0,
      rolePlayQueue: [],
      loadAudioBytes: async () => ({ ok: true, dur: 1.5, srcDur: 1 }),
      arm(flag: boolean) {
        mic.armed = flag;
        return {
          armed: flag,
          hasBuffer: true,
          calls: mic.calls,
          dur: mic.dur,
          srcDur: mic.srcDur,
          pad: 0,
          maxDur: 0,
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
        pad: 0,
        maxDur: 0,
        queued: 0,
      }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    let activeIndex = 0;
    const uploadedIds: string[] = [];
    const wireLiveDom = (): void => {
      const group = doc.getElementById('g-oral-multi')!;
      const btns = [...group.querySelectorAll('.q-oral-header_handle-btn')];
      const nodes = [...group.querySelectorAll<HTMLElement>('[data-question-id]')];
      const syncVisibility = (): void => {
        nodes.forEach((node, idx) => {
          node.style.display = idx === activeIndex ? 'block' : 'none';
        });
        btns[0].classList.toggle('disabled', activeIndex === 0);
        btns[1].classList.toggle('disabled', activeIndex === 1);
      };
      btns[0].addEventListener('click', () => {
        if (activeIndex > 0) {
          activeIndex -= 1;
          syncVisibility();
        }
      });
      btns[1].addEventListener('click', () => {
        if (activeIndex < nodes.length - 1) {
          activeIndex += 1;
          syncVisibility();
        }
      });
      nodes.forEach((node) => {
        const qid = node.getAttribute('data-question-id')!;
        let clicksForNode = 0;
        const btn = node.querySelector('.i-record_record-wave-wrapper')!;
        btn.addEventListener('click', () => {
          clicksForNode += 1;
          mic.calls += 1;
          if (clicksForNode === 1 && qid === 'o1') {
            // 模拟 React 重渲染：整组 DOM 替换，导致进入 _answerRecord 前缓存的旧 button/group 脱离文档。
            const mount = doc.getElementById('mount-root')!;
            const freshWrapper = doc.createElement('div');
            freshWrapper.innerHTML = group.outerHTML;
            const freshGroup = freshWrapper.firstElementChild!;
            mount.replaceChildren(freshGroup);
            const freshNodes = [...freshGroup.querySelectorAll<HTMLElement>('[data-question-id]')];
            const freshBtns = [...freshGroup.querySelectorAll('.q-oral-header_handle-btn')];
            const syncFresh = (): void => {
              freshNodes.forEach((n, idx) => {
                n.style.display = idx === activeIndex ? 'block' : 'none';
              });
              freshBtns[0].classList.toggle('disabled', activeIndex === 0);
              freshBtns[1].classList.toggle('disabled', activeIndex === 1);
            };
            freshBtns[0].addEventListener('click', () => {
              if (activeIndex > 0) {
                activeIndex -= 1;
                syncFresh();
              }
            });
            freshBtns[1].addEventListener('click', () => {
              if (activeIndex < freshNodes.length - 1) {
                activeIndex += 1;
                syncFresh();
              }
            });
            freshNodes.forEach((freshNode) => {
              const fid = freshNode.getAttribute('data-question-id')!;
              let freshClicks = fid === 'o1' ? 1 : 0;
              freshNode
                .querySelector('.i-record_record-wave-wrapper')!
                .addEventListener('click', () => {
                  freshClicks += 1;
                  mic.calls += 1;
                  if (freshClicks === 2) {
                    const audio = doc.createElement('audio');
                    audio.setAttribute('src', `https://cdn/${fid}.mp3`);
                    freshNode.appendChild(audio);
                    uploadedIds.push(fid);
                  }
                });
            });
            freshGroup
              .querySelector('[data-ipublish-event-type="question-submit"]')!
              .addEventListener('click', (event) => {
                (event.currentTarget as Element).textContent = '已提交';
              });
          } else if (clicksForNode === 2) {
            const audio = doc.createElement('audio');
            audio.setAttribute('src', `https://cdn/${qid}.mp3`);
            node.appendChild(audio);
            uploadedIds.push(qid);
          }
        });
      });
    };
    wireLiveDom();

    const ask = vi.fn(async (prompt: string) =>
      prompt.includes('innovation') ? 'Solar grids impress me.' : 'Because solar saves energy.',
    );
    const synthesize = vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer);
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask },
      synthesizer: { synthesize },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });

    expect(result.outcome).toBe('done');
    expect(ask).toHaveBeenCalledTimes(2);
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(uploadedIds).toEqual(['o1', 'o2']);
    expect(doc.getElementById('oral-submit')?.textContent).toBe('已提交');
  });

  it('skips in-group media in _playTaskMedia, plays material for 3s after official hit, and logs standalone playback', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-act3" id="sec-act3">Activity 3</h2>
        <div data-lexical-node-type="insert-video"><video id="standalone-vid" src="https://cdn/intro.mp4"></video></div>
        <div data-ipublish-question-group-type="fill_blanks_group" id="u15g789">
          <div data-lexical-node-type="insert-audio"><audio id="long-group-audio" src="https://cdn/report.mp3"></audio></div>
          <div data-question-id="q-act3" data-ipublish-question-type="fill_blanks">
            <div class="editor-content">The sky is <span data-dig-empty-id="b1"><input class="answer_answerInput" /></span>.</div>
          </div>
          <button data-ipublish-event-type="question-submit" id="act3-submit">提交</button>
        </div>
      </div>
    `);

    const events: string[] = [];
    const logs: string[] = [];

    const vid = doc.getElementById('standalone-vid') as HTMLMediaElement;
    let vidEnded = false;
    let vidTime = 0;
    Object.defineProperty(vid, 'duration', { configurable: true, value: 4 });
    Object.defineProperty(vid, 'currentTime', {
      configurable: true,
      get: () => vidTime,
      set: (v: number) => {
        vidTime = v;
      },
    });
    Object.defineProperty(vid, 'ended', { configurable: true, get: () => vidEnded });
    vid.play = (() => {
      events.push('play:standalone-vid');
      vidTime = 4;
      vidEnded = true;
      return Promise.resolve();
    }) as HTMLMediaElement['play'];
    vid.pause = (() => events.push('pause:standalone-vid')) as HTMLMediaElement['pause'];

    const audio = doc.getElementById('long-group-audio') as HTMLMediaElement;
    let audioPlaying = false;
    let audioTime = 0;
    Object.defineProperty(audio, 'duration', { configurable: true, value: 214 });
    Object.defineProperty(audio, 'currentTime', {
      configurable: true,
      get: () => audioTime,
      set: (v: number) => {
        audioTime = v;
      },
    });
    Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
    audio.play = (() => {
      events.push('play:long-group-audio');
      audioPlaying = true;
      return Promise.resolve();
    }) as HTMLMediaElement['play'];
    audio.pause = (() => {
      audioPlaying = false;
      events.push(`pause:long-group-audio@${audioTime}`);
    }) as HTMLMediaElement['pause'];

    doc.getElementById('act3-submit')!.addEventListener('click', (event) => {
      (event.currentTarget as Element).textContent = '已提交';
    });

    const provider: AnswerProviderLike = {
      enabled: true,
      active: true,
      prepare: vi.fn(async () => true),
      fetchGroupAnswers: vi.fn(async (nodeId: string) => {
        events.push(`fetchGroupAnswers:${nodeId}`);
        return {
          node: nodeId,
          items: [{ answer: { children: [{ answers: ['blue'] }] } }],
        };
      }),
      answersFor: vi.fn(() => null),
      peekAligned: vi.fn(() => null),
      consume: vi.fn(),
    };

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config({ video_playback_rate: 2 }),
      win,
      doc,
      aiClient: { enabled: true, ask: vi.fn(async () => 'wrong') },
      answerProvider: provider,
      log: (msg) => {
        logs.push(msg);
      },
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (audioPlaying) audioTime += 1;
      },
      now: clock.now,
    });

    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-act3'),
      mediaTimeoutMs: 10000,
      mediaPollMs: 50,
    });

    expect(res.outcome).toBe('done');
    expect((doc.querySelector('[data-question-id="q-act3"] input') as HTMLInputElement).value).toBe(
      'blue',
    );
    expect(events.indexOf('fetchGroupAnswers:u15g789')).toBeGreaterThan(
      events.indexOf('play:standalone-vid'),
    );
    expect(events.indexOf('fetchGroupAnswers:u15g789')).toBeLessThan(
      events.indexOf('play:long-group-audio'),
    );
    expect(events).toContain('pause:long-group-audio@3');
    expect(audioTime).toBe(3);
    expect(logs.some((line) => line.includes('正在播放任务视频'))).toBe(true);
    expect(logs.some((line) => line.includes('任务视频播放完成'))).toBe(true);
    expect(logs.some((line) => line.includes('正在预播题组音频（约 3 秒）'))).toBe(true);
  });

  it('prefers groupDirection in _parseLinkMatch and retries MouseEvent without view when WindowProxy fails', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="text_match_group" id="g-link-view-fallback">
        <div class="title-content">Read the descriptions and match each one.</div>
        <div class="react-flow">
          <div class="react-flow__aria-live">Press enter or space to select a node. You can then use the arrow keys to move the node around.</div>
          <div class="react-flow__node" data-id="p1"><div class="react-flow__handle" data-handlepos="right">1. Spirit one</div></div>
          <div class="react-flow__node" data-id="o1"><div class="react-flow__handle" data-handlepos="left">A. Spirit A</div></div>
        </div>
      </div>
    `);
    const groupEl = doc.getElementById('g-link-view-fallback')!;
    const parser = new PublishQuestionParser({ win });
    const parsed = parser.parseGroup({
      element: groupEl,
      type: 'text_match_group',
      kind: 'link_match',
      visible: true,
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0].text).toContain('Read the descriptions and match each one.');
    expect(parsed[0].text).not.toContain('Press enter or space');

    const NativeMouseEvent = win.MouseEvent;
    let rejectedWithView = 0;
    const PatchedMouseEvent = function (
      type: string,
      init?: MouseEventInit,
    ): MouseEvent {
      if (init && 'view' in init && init.view !== undefined) {
        rejectedWithView += 1;
        throw new TypeError("Failed to construct 'MouseEvent': Failed to read the 'view' property");
      }
      return new NativeMouseEvent(type, init);
    } as unknown as typeof MouseEvent;
    Object.defineProperty(win, 'MouseEvent', {
      configurable: true,
      writable: true,
      value: PatchedMouseEvent,
    });

    const sourceHandle = groupEl.querySelector('[data-id="p1"] .react-flow__handle')!;
    const targetHandle = groupEl.querySelector('[data-id="o1"] .react-flow__handle')!;
    let started = false;
    let moved = 0;
    sourceHandle.addEventListener('mousedown', () => {
      started = true;
    });
    sourceHandle.addEventListener('mousemove', () => {
      if (started) moved += 1;
    });
    targetHandle.addEventListener('mouseup', () => {
      if (started && moved >= 12) {
        const edge = doc.createElement('g');
        edge.setAttribute('class', 'react-flow__edge');
        groupEl.querySelector('.react-flow')!.appendChild(edge);
      }
    });

    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      doc,
      now: clock.now,
      sleepFn: (ms) => clock.sleepFn(ms),
    });
    const ok = await exec.answerLinkMatch({ element: groupEl }, '1.A');
    expect(ok).toBe(true);
    expect(rejectedWithView).toBeGreaterThan(0);
    expect(groupEl.querySelectorAll('.react-flow__edge')).toHaveLength(1);
  });

  it('falls back to executed question count in quiz when 答题卡 text is absent, plays read-group media, and finds DOM submit button', async () => {
    // 1) 单元测试无「答题卡共计」文案时，只要执行题数 == 预扫描题数仍允许提交
    const { win: shellWin, doc: shellDoc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>',
    );
    const quizDom = createWindow(
      `${choiceGroup}<span id="quiz-submit">提交</span>`,
      'https://ipub.unipus.cn/quiz',
    );
    for (const option of quizDom.doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    let submitted = false;
    quizDom.doc.getElementById('quiz-submit')!.addEventListener('click', () => {
      submitted = true;
      const score = quizDom.doc.createElement('div');
      score.textContent = '最终得分 100';
      quizDom.doc.body.appendChild(score);
    });
    const quizOrch = new TaskOrchestrator({
      config: config({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' }),
      win: shellWin,
      aiClient: { enabled: true, ask: vi.fn(async () => 'A') },
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const quizRes = await quizOrch.solvePublishQuizInDocument({
      doc: shellDoc,
      win: shellWin,
      quizDocument: quizDom.doc,
    });
    expect(quizRes).toBe(true);
    expect(submitted).toBe(true);

    // 2) rich_text_read_group 内的媒体不再被任务级跳过，可正常完成纯阅读+媒体任务
    const mediaDom = createWindow(`
      <div class="editor-content">
        <h1 data-lexical-node-anchor="sec-read">Reading Video</h1>
        <div data-ipublish-question-group-type="rich_text_read_group">
          <div data-lexical-node-type="insert-video" data-lexical-node-anchor="vid-in-read">
            <video src="https://cdn.unipus.cn/read.mp4"></video>
          </div>
        </div>
      </div>
    `);
    const videoEl = mediaDom.doc.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(videoEl, 'duration', { configurable: true, value: 4 });
    Object.defineProperty(videoEl, 'play', {
      configurable: true,
      value: () => {
        Object.defineProperty(videoEl, 'ended', { configurable: true, value: true });
        return Promise.resolve();
      },
    });
    const mediaOrch = new TaskOrchestrator({
      config: config(),
      win: mediaDom.win,
      doc: mediaDom.doc,
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const mediaRes = await mediaOrch.solveV3InDocument({
      doc: mediaDom.doc,
      win: mediaDom.win,
      scope: PublishTaskScope.capture(mediaDom.doc, 'sec-read'),
      mediaPollMs: 10,
    });
    expect(mediaRes.outcome).toBe('done');

    // 3) findSubmitButton 在无可见矩形时回退到 DOM 节点
    const btnDom = createWindow(`
      <div id="grp"><button id="hidden-sub" style="display:none">提交</button></div>
    `);
    const exec = new PublishAnswerExecutor({ win: btnDom.win, doc: btnDom.doc });
    const found = exec.findSubmitButton(btnDom.doc.getElementById('grp')!);
    expect(found?.id).toBe('hidden-sub');
  });

});

// --------------------------------------------------------------------------- //
// Issue #175：evaluation_group（自评）解析/作答与作用域得分
// --------------------------------------------------------------------------- //

function rateQuestionHtml(id: string, stem: string): string {
  const stars = [1, 2, 3, 4, 5]
    .map(
      (value) => `
        <li class="ant-rate-star ant-rate-star-zero">
          <div role="radio" aria-posinset="${value}" aria-checked="false">
            <span class="ant-rate-star-first">${value}</span>
            <span class="ant-rate-star-second">${value}</span>
          </div>
        </li>`,
    )
    .join('');
  return `
    <div data-question-id="${id}" data-ipublish-question-type="evaluation">
      <div class="editor-content">${stem}</div>
      <ul class="ant-rate">${stars}</ul>
      <span class="q-rates_title__low">Very poor</span>
      <span class="q-rates_title__high">Very good</span>
    </div>`;
}

const evaluationMultiGroup = `
<div data-ipublish-question-group-type="evaluation_group" id="g-eval-multi">
  ${[1, 2, 3, 4].map((value) => rateQuestionHtml(`qe${value}`, `Prompt ${value}`)).join('')}
</div>`;

describe('Issue #175 · evaluation_group 自评题', () => {
  it('cleans AntD Rate duplicated star text and keeps endpoint labels', () => {
    const { win, doc } = createWindow(evaluationMultiGroup);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-eval-multi'));
    expect(questions).toHaveLength(4);
    const options = questions[0].options ?? [];
    expect(options.map((option) => option.letter)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(options.map((option) => option.text)).toEqual([
      '1 (Very poor)',
      '2',
      '3',
      '4',
      '5 (Very good)',
    ]);
  });

  it('keeps a single evaluation rating answer without a "1." question prefix', () => {
    const { win, doc } = createWindow(evaluationMultiGroup);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-eval-multi'));
    const prepared = preparePublishAnswers(questions, '1. 5\n2. A\n3. Very good\n4. 1');
    expect(prepared.map(([, value]) => value)).toEqual(['5', 'A', 'Very good', '1']);
  });

  it('answers evaluation by rating number, letter and endpoint label', async () => {
    const { win, doc } = createWindow(evaluationMultiGroup);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-eval-multi'));
    for (const radio of doc.querySelectorAll('#g-eval-multi [role="radio"]')) {
      radio.addEventListener('click', () => radio.setAttribute('aria-checked', 'true'));
    }
    const exec = new PublishAnswerExecutor({ win });
    const group = groupOf(doc, 'g-eval-multi');

    const cases: Array<[number, string, number]> = [
      [0, '1. 5', 5],
      [1, 'D', 4],
      [2, 'Very good', 5],
      [3, '5 (Very good)', 5],
    ];
    for (const [index, answer, posinset] of cases) {
      expect(await exec.executeGroup(group, [questions[index]], [answer])).toBe(true);
      const target = questions[index].options?.find(
        (option) => option.letter === String.fromCharCode(64 + posinset),
      );
      expect(target?.element?.getAttribute('aria-checked')).toBe('true');
    }
  });

  it('does not toggle off an already selected star and falls back to the star-second click', async () => {
    const { win, doc } = createWindow(evaluationMultiGroup);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-eval-multi'));
    const exec = new PublishAnswerExecutor({ win });
    const group = groupOf(doc, 'g-eval-multi');

    // 1) 已经是 5 星：重复点击会被 AntD Rate 的 allowClear 取消 → 必须直接成功
    const fifth = questions[0].options![4];
    const fifthRow = fifth.element!.closest('li')!;
    fifthRow.className = 'ant-rate-star ant-rate-star-full';
    let fifthClicks = 0;
    fifth.element!.addEventListener('click', () => {
      fifthClicks += 1;
      fifthRow.className = 'ant-rate-star ant-rate-star-zero';
    });
    expect(await exec.executeGroup(group, [questions[0]], ['E'])).toBe(true);
    expect(fifthClicks).toBe(0);
    expect(fifthRow.className).toContain('ant-rate-star-full');

    // 2) 首次点击未确认选中 → 回退点击 .ant-rate-star-second
    const third = questions[1].options![2];
    const thirdRow = third.element!.closest('li')!;
    thirdRow.className = 'ant-rate-star ant-rate-star-zero';
    third.element!.addEventListener('click', () => {
      // 模拟点击 div 本身不生效
    });
    third.element!.querySelector('.ant-rate-star-second')!.addEventListener('click', () => {
      thirdRow.className = 'ant-rate-star ant-rate-star-full';
      third.element!.setAttribute('aria-checked', 'true');
    });
    expect(await exec.executeGroup(group, [questions[1]], ['3'])).toBe(true);
    expect(thirdRow.className).toContain('ant-rate-star-full');
  });
});

describe('Issue #175 · v3 作用域得分与已提交题组', () => {
  const chapterHtml = (inScopeScore: string) => `
    <div data-lexical-node-type="heading" data-lexical-node-anchor="unit-a" id="unit-a">Unit A</div>
    <div data-ipublish-question-group-type="single_choice_group" id="g-other">
      <div data-question-id="q-other" data-ipublish-question-type="single_choice">
        <div class="editor-content">Pick one</div>
        <div data-option-value="A" class="answer_option">Alpha</div>
        <div data-option-value="B" class="answer_option">Beta</div>
      </div>
      <div class="q-header_score"><span>得分：100 分</span></div>
    </div>
    <div data-lexical-node-type="heading" data-lexical-node-anchor="unit-b" id="unit-b">Unit B</div>
    <div data-ipublish-question-group-type="short_answer_group" id="g-scope">
      <div data-question-id="q-scope" data-ipublish-question-type="short_answer">
        <div class="editor-content">Write a sentence.</div>
        <textarea></textarea>
      </div>
      <div class="q-header_score"><span>${inScopeScore}</span></div>
    </div>`;

  function scopedOrchestrator(win: Window & typeof globalThis): TaskOrchestrator {
    return new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'Scope answer.' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
  }

  it('reads the score of the in-scope group only', async () => {
    const { win, doc } = createWindow(chapterHtml('得分：89.6 分'));
    const result = await scopedOrchestrator(win).solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({ startAnchor: 'unit-b' }),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(result.score).toBe(89.6);
  });

  it('returns null when the in-scope group has no score yet', async () => {
    const { win, doc } = createWindow(chapterHtml('待评分'));
    const result = await scopedOrchestrator(win).solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({ startAnchor: 'unit-b' }),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('done');
    expect(result.score).toBeNull();
  });

  it('reports already_done when every in-scope group is already submitted', async () => {
    const { win, doc } = createWindow(`
      <div data-lexical-node-type="heading" data-lexical-node-anchor="unit-x" id="unit-x">Unit X</div>
      <div data-ipublish-question-group-type="single_choice_group" id="g-done">
        <div data-question-id="q-done" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick one</div>
          <div data-option-value="A" class="answer_option">Alpha</div>
          <div data-option-value="B" class="answer_option">Beta</div>
        </div>
        <div class="q-header_score"><span>得分：80 分</span></div>
        <button class="redo-btn">重新作答</button>
      </div>
    `);
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({ startAnchor: 'unit-x' }),
    });
    expect(result.outcome).toBe('already_done');
    expect(result.groups).toBe(0);
    expect(result.score).toBe(80);
    expect(logs.join('\n')).toContain('当前任务题组均已提交');
  });
});

describe('Edge v3 日志报错回归测试', () => {
  it('fill_blanks_group binds separate answer_answerInput boxes with placeholder="请输入" instead of falling back to span blanks', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="u5g528">
        <div data-question-id="q1" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">
            The offshore <span data-dig-empty-id="b1"><span class="digEmptyIndexIcon">(1)</span></span>
            uses <span data-dig-empty-id="b2"><span class="digEmptyIndexIcon">(2)</span></span> materials.
          </div>
          <div class="answer-list">
            <input class="answer_answerInput__x" placeholder="请输入" id="in1" />
            <input class="answer_answerInput__x" placeholder="请输入" id="in2" />
          </div>
        </div>
      </div>
    `);
    const p = parser(win);
    const group = groupOf(doc, 'u5g528');
    const questions = p.parseGroup(group);
    expect(questions).toHaveLength(1);
    expect(questions[0].inputs?.map((el) => (el as Element).id)).toEqual(['in1', 'in2']);
    const exec = new PublishAnswerExecutor({ win });
    expect(await exec.executeGroup(group, questions, ['1.turbine\n2.advanced'])).toBe(true);
    expect((doc.getElementById('in1') as HTMLInputElement).value).toBe('turbine');
    expect((doc.getElementById('in2') as HTMLInputElement).value).toBe('advanced');
  });

  it('fill_blanks_choice_group handles placeholder="请输入" without chips and supports click-to-fill word-bank fallback when no inputs exist', async () => {
    // 1) 无 data-option-value 词库芯片 + placeholder="请输入" 的输入框
    const caseA = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-syn">
        <div data-question-id="qs1" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content">Synonym of fast:</div>
          <input class="answer_answerInput__x" placeholder="请输入" id="syn-in1" />
        </div>
      </div>
    `);
    const qa = parser(caseA.win).parseGroup(groupOf(caseA.doc, 'g-syn'));
    expect(qa).toHaveLength(1);
    const execA = new PublishAnswerExecutor({ win: caseA.win });
    expect(await execA.executeGroup(groupOf(caseA.doc, 'g-syn'), qa, ['rapid'])).toBe(true);
    expect((caseA.doc.getElementById('syn-in1') as HTMLInputElement).value).toBe('rapid');

    // 2) 无原生输入框：点击空位 + 点击词库芯片填词兜底
    const caseB = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_choice_group" id="u6g759">
        <div class="word-bank">
          <span data-question-id="q1" data-option-value="transform" id="chip1">transform</span>
          <span data-question-id="q1" data-option-value="bias" id="chip2">bias</span>
        </div>
        <div data-question-id="q1" data-ipublish-question-type="fill_blanks_choice">
          <div class="editor-content">
            AI tools <span data-dig-empty-id="bc1" id="blank1"><span class="digEmptyIndexIcon">(1)</span><span class="slot-val"></span></span>
            and reduce <span data-dig-empty-id="bc2" id="blank2"><span class="digEmptyIndexIcon">(2)</span><span class="slot-val"></span></span>.
          </div>
        </div>
      </div>
    `);
    let activeBlank: Element | null = null;
    for (const b of caseB.doc.querySelectorAll('[data-dig-empty-id]')) {
      b.addEventListener('click', () => {
        activeBlank = b;
      });
    }
    for (const c of caseB.doc.querySelectorAll('[data-option-value]')) {
      c.addEventListener('click', () => {
        if (activeBlank) {
          activeBlank.querySelector('.slot-val')!.textContent = c.getAttribute('data-option-value');
        }
      });
    }
    const qb = parser(caseB.win).parseGroup(groupOf(caseB.doc, 'u6g759'));
    expect(qb).toHaveLength(1);
    const execB = new PublishAnswerExecutor({ win: caseB.win, ...fakeClock() });
    expect(await execB.executeGroup(groupOf(caseB.doc, 'u6g759'), qb, ['1.transform\n2.bias'])).toBe(
      true,
    );
    expect(caseB.doc.querySelector('#blank1 .slot-val')?.textContent).toBe('transform');
    expect(caseB.doc.querySelector('#blank2 .slot-val')?.textContent).toBe('bias');
  });

  it('translation_group keeps textarea with placeholder="请输入" when no other textarea exists, while skipping explanation textarea otherwise', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="translation_group" id="g-trans">
        <div data-question-id="qt1" data-ipublish-question-type="translation">
          <div class="editor-content">Translate into Chinese: Room-temperature superconductors.</div>
          <textarea id="ta-trans" placeholder="请输入"></textarea>
        </div>
      </div>
      <div data-ipublish-question-group-type="short_answer_group" id="g-mixed-ta">
        <div data-question-id="qt2" data-ipublish-question-type="short_answer">
          <div class="editor-content">Answer the question.</div>
          <textarea id="ta-answer" placeholder="Write your answer"></textarea>
          <textarea id="ta-explain" placeholder="请输入"></textarea>
        </div>
      </div>
    `);
    const p = parser(win);
    const transQuestions = p.parseGroup(groupOf(doc, 'g-trans'));
    expect(transQuestions).toHaveLength(1);
    expect(p.hasExistingAnswer(doc.getElementById('g-trans')!, 'text')).toBe(false);

    const exec = new PublishAnswerExecutor({ win });
    expect(await exec.executeGroup(groupOf(doc, 'g-trans'), transQuestions, ['室温超导体。'])).toBe(
      true,
    );
    expect((doc.getElementById('ta-trans') as HTMLTextAreaElement).value).toBe('室温超导体。');
    expect(p.hasExistingAnswer(doc.getElementById('g-trans')!, 'text')).toBe(true);

    // 当同时存在作答框与「请输入」解释框时，仍只选中作答框
    const mixedQuestions = p.parseGroup(groupOf(doc, 'g-mixed-ta'));
    expect(mixedQuestions).toHaveLength(1);
    expect(mixedQuestions[0].inputs?.map((el) => (el as Element).id)).toEqual(['ta-answer']);
  });

  it('strips noise from groupDirection, marks scored locked groups as submitted, and links nodes even when getClientRects is empty pre-scroll', async () => {
    // 1) 已锁定满分题组（u5g551：无待提交按钮、标题含「得分：100 分」）应直接判定为已提交
    const locked = createWindow(`
      <div data-ipublish-question-group-type="text_match_group" id="u5g551">
        <div class="title-content">自动判题 计分 得分： 100 分</div>
        <div class="react-flow__node" data-id="p1"><div class="react-flow__handle" data-handlepos="right"></div>1. term</div>
        <div class="react-flow__node" data-id="o1"><div class="react-flow__handle" data-handlepos="left"></div>A. def</div>
      </div>
    `);
    const lp = parser(locked.win);
    expect(lp.groupDirection(locked.doc.getElementById('u5g551')!)).toBe('');
    expect(lp.groupSubmitted(locked.doc.getElementById('u5g551')!)).toBe(true);

    // 2) 未提交连线题（u6g769：得分后无数字 + 提交按钮存在）：标题去噪，且 _reactFlowNodes 不受 getClientRects=0 影响
    const link = createWindow(`
      <div data-ipublish-question-group-type="text_match_group" id="u6g769">
        <div class="title-content">Read the passage and match each part with its corresponding heading. 自动判题 计分 得分：</div>
        <div class="react-flow__node" data-id="p1"><div class="react-flow__handle react-flow__handle-right" data-handlepos="right"></div>1. Intro</div>
        <div class="react-flow__node" data-id="o1"><div class="react-flow__handle react-flow__handle-left" data-handlepos="left"></div>A. Overview</div>
        <button data-ipublish-event-type="question-submit">提交</button>
      </div>
    `);
    const rp = parser(link.win);
    const groupEl = link.doc.getElementById('u6g769')!;
    expect(rp.groupSubmitted(groupEl)).toBe(false);
    expect(rp.groupDirection(groupEl)).toBe(
      'Read the passage and match each part with its corresponding heading.',
    );

    // 模拟真实布局环境下节点在滚动前 getClientRects() 为空
    const proto = link.win.Element.prototype as unknown as {
      getBoundingClientRect: () => DOMRect;
      getClientRects: () => DOMRectList;
    };
    const origRect = proto.getBoundingClientRect;
    const origRects = proto.getClientRects;
    proto.getBoundingClientRect = function (this: Element) {
      return { width: 100, height: 24, left: 10, top: 10, right: 110, bottom: 34 } as DOMRect;
    };
    proto.getClientRects = function (this: Element) {
      if (this.classList.contains('react-flow__node')) return [] as unknown as DOMRectList;
      return [{ width: 100, height: 24 }] as unknown as DOMRectList;
    };
    try {
      const targetHandle = groupEl.querySelector('.react-flow__handle-left')!;
      targetHandle.addEventListener('mouseup', () => {
        const edge = link.doc.createElement('div');
        edge.className = 'react-flow__edge';
        edge.setAttribute('data-source', 'p1');
        edge.setAttribute('data-target', 'o1');
        groupEl.appendChild(edge);
      });
      const qs = rp.parseGroup(groupOf(link.doc, 'u6g769'));
      const exec = new PublishAnswerExecutor({ win: link.win, ...fakeClock() });
      expect(await exec.executeGroup(groupOf(link.doc, 'u6g769'), qs, ['1.A'])).toBe(true);
    } finally {
      proto.getBoundingClientRect = origRect;
      proto.getClientRects = origRects;
    }
  });

  it('skips optionless lazy-rendered choice groups so C-24 waits for options instead of calling AI with an empty prompt', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="g-lazy-choice">
        <div class="title-content">自动判题 计分</div>
        <div data-question-id="qc1" data-ipublish-question-type="single_choice"></div>
      </div>
    `);
    const p = parser(win);
    // 选项未挂载前必须返回空数组，而不是空选项占位题
    expect(p.parseGroup(groupOf(doc, 'g-lazy-choice'))).toEqual([]);

    const clock = fakeClock();
    let polls = 0;
    const ask = vi.fn(async (_prompt: string) => 'A');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        polls += 1;
        if (polls === 2) {
          const qNode = doc.querySelector('[data-question-id="qc1"]')!;
          qNode.innerHTML =
            '<div class="editor-content">What is AI?</div>' +
            '<div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Tech</div></div>' +
            '<div class="strongListView"><span class="strongItem">B</span><div class="editor-content">Food</div></div>';
        }
      },
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
      groupRenderTimeoutMs: 1000,
    });
    expect(result.outcome).toBe('done');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(String(ask.mock.calls[0][0])).toContain('What is AI?');
  });

  it('selects single-question record group despite nested question-id and fails fast before AI when TTS is off', async () => {
    // 1) 单口语题含嵌套 data-question-id 时仍能直接选中，不报「无法切换到目标口语小题」
    const single = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-nested">
        <div data-question-id="r1" data-ipublish-question-type="oral_personal_state">
          <div class="editor-content">Discuss AI bias.</div>
          <div data-question-id="r1-inner">nested child</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
    `);
    const sp = parser(single.win);
    const sq = sp.parseGroup(groupOf(single.doc, 'g-oral-nested'));
    expect(sq).toHaveLength(1);
    const exec = new PublishAnswerExecutor({ win: single.win, ...fakeClock() });
    // _selectRecordQuestion 为私有方法，经 executeGroup 验证不因切题失败而打印「无法切换到目标口语小题」
    const logs: string[] = [];
    const execWithLog = new PublishAnswerExecutor({
      win: single.win,
      ...fakeClock(),
      log: (m) => logs.push(m),
      synthesizer: { synthesize: async () => null },
    });
    await execWithLog.executeGroup(groupOf(single.doc, 'g-oral-nested'), sq, ['My answer.']);
    expect(logs.join('\n')).not.toContain('无法切换到目标口语小题');
    expect(exec).toBeTruthy();

    // 2) TTS 关闭时无样音自主口语直接快速失败，零 AI 调用
    const ask = vi.fn(async () => 'Long generated script...');
    const orchestrator = new TaskOrchestrator({
      config: config({ tts_engine: 'off' }),
      win: single.win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      ...fakeClock(),
    });
    const res = await orchestrator.solveV3InDocument({
      doc: single.doc,
      win: single.win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(res.outcome).toBe('error');
    expect(res.reason).toContain('未开启 TTS');
    expect(ask).not.toHaveBeenCalled();
  });

  it('wakes lazy video player by prioritizing inner play trigger over outer wrapper and recovers replaced wrapper', async () => {
    const { win, doc } = createWindow(`
      <div id="host">
        <div data-lexical-node-type="insert-video" data-video-url="https://cdn.example/v.mp4" id="vid-wrap">
          <div class="i-adaptive-video_container" id="outer-box">
            <button class="playBtn" id="inner-play">Play</button>
          </div>
        </div>
      </div>
      <div data-ipublish-question-group-type="single_choice_group" id="u6g708">
        <div data-question-id="q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick A</div>
          <div data-option-value="A" class="answer_option">Alpha</div>
          <div data-option-value="B" class="answer_option">Beta</div>
        </div>
      </div>
    `);
    let outerClicks = 0;
    let innerClicks = 0;
    doc.getElementById('outer-box')!.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) outerClicks += 1;
    });
    doc.getElementById('inner-play')!.addEventListener('click', () => {
      innerClicks += 1;
      // 模拟 React 点击后替换整个 insert-video 节点并挂载 <video>
      const replaced = doc.createElement('div');
      replaced.setAttribute('data-lexical-node-type', 'insert-video');
      replaced.setAttribute('data-video-url', 'https://cdn.example/v.mp4');
      const video = doc.createElement('video') as HTMLVideoElement;
      Object.defineProperty(video, 'ended', { configurable: true, value: true });
      Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 5 });
      video.play = () => Promise.resolve();
      video.pause = () => undefined;
      replaced.appendChild(video);
      doc.getElementById('vid-wrap')!.replaceWith(replaced);
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      ...fakeClock(),
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
      skipTranscription: true,
    });
    expect(res.outcome).toBe('done');
    expect(innerClicks).toBeGreaterThanOrEqual(1);
    expect(outerClicks).toBe(0);
  });

  it('completes horizontal carousel multi-round quiz without confirm modal and clicks 成绩提交 to finalize', async () => {
    const { win, doc } = createWindow(`
      <div class="quiz-header">要求本轮得分80分及以上方可过关</div>
      <div data-ipublish-question-group-type="single_choice_group" id="q-g1">
        <div data-question-id="qq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Question 1</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Yes</div></div>
          <div class="strongListView"><span class="strongItem">B</span><div class="editor-content">No</div></div>
        </div>
      </div>
      <div data-ipublish-question-group-type="single_choice_group" id="q-g2">
        <div data-question-id="qq2" data-ipublish-question-type="single_choice">
          <div class="editor-content">Question 2</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">One</div></div>
          <div class="strongListView"><span class="strongItem">B</span><div class="editor-content">Two</div></div>
        </div>
      </div>
      <button id="quiz-submit">提交</button>
      <div id="quiz-result"></div>
    `);
    let finalizedClicked = false;
    let modalConfirmed = false;
    doc.getElementById('quiz-submit')!.addEventListener('click', () => {
      // 模拟 Activating subject knowledge：点击提交无确认弹窗，直接展示本轮得分与「成绩提交」
      doc.getElementById('quiz-submit')!.style.display = 'none';
      const resultBox = doc.getElementById('quiz-result')!;
      resultBox.innerHTML =
        '<div>本轮得分：100 分</div><div>共答对 2/2 题</div><button id="score-submit">成绩提交</button>';
      resultBox.querySelector('#score-submit')!.addEventListener('click', () => {
        finalizedClicked = true;
        const modal = doc.createElement('div');
        modal.className = 'ant-modal';
        modal.setAttribute('role', 'dialog');
        modal.innerHTML =
          '<div class="ant-modal-footer"><button id="modal-confirm">确认</button></div>';
        modal.querySelector('#modal-confirm')!.addEventListener('click', () => {
          modalConfirmed = true;
          modal.remove();
          resultBox.innerHTML = '<div>最终得分：100 分</div>';
        });
        doc.body.appendChild(modal);
      });
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      ...fakeClock(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      quizDocument: doc,
      publishQuiz: true,
      confirmTimeoutMs: 500,
      quizTimeoutMs: 1000,
      quizPollMs: 20,
    });
    expect(ok).toBe(true);
    expect(orchestrator.lastQuizOutcome).toBe('done');
    expect(finalizedClicked).toBe(true);
    expect(modalConfirmed).toBe(true);
  });

  it('slides horizontal carousel via 下一题 when later quiz group starts off-right of viewport', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="car-g1">
        <div data-question-id="cq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Slide 1</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Yes</div></div>
        </div>
      </div>
      <div data-ipublish-question-group-type="single_choice_group" id="car-g2">
        <div data-question-id="cq2" data-ipublish-question-type="single_choice">
          <div class="editor-content">Slide 2</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Ok</div></div>
        </div>
      </div>
      <button id="next-slide">下一题</button>
      <button id="car-submit">提交</button>
      <div id="car-result"></div>
    `);
    let slideIndex = 0;
    let nextClicks = 0;
    doc.getElementById('next-slide')!.addEventListener('click', () => {
      nextClicks += 1;
      slideIndex += 1;
    });
    doc.getElementById('car-submit')!.addEventListener('click', () => {
      doc.getElementById('car-submit')!.style.display = 'none';
      doc.getElementById('car-result')!.textContent = '本次得分：100 分';
    });

    Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1000 });
    const proto = win.Element.prototype as unknown as {
      getBoundingClientRect: () => DOMRect;
      getClientRects: () => DOMRectList;
    };
    const origRect = proto.getBoundingClientRect;
    const origRects = proto.getClientRects;
    proto.getBoundingClientRect = function (this: Element) {
      if (this.id === 'car-g2') {
        const left = slideIndex === 0 ? 1050 : 20;
        return { width: 800, height: 200, left, top: 20, right: left + 800, bottom: 220 } as DOMRect;
      }
      return { width: 800, height: 200, left: 20, top: 20, right: 820, bottom: 220 } as DOMRect;
    };
    proto.getClientRects = function () {
      return [{ width: 800, height: 200 }] as unknown as DOMRectList;
    };
    try {
      const orchestrator = new TaskOrchestrator({
        config: config(),
        win,
        aiClient: { enabled: true, ask: async () => 'A' },
        answerProvider: null,
        ...fakeClock(),
      });
      const ok = await orchestrator.solvePublishQuizInDocument({
        doc,
        win,
        quizDocument: doc,
        publishQuiz: true,
        confirmTimeoutMs: 500,
        quizTimeoutMs: 1000,
        quizPollMs: 20,
      });
      expect(ok).toBe(true);
      expect(nextClicks).toBe(1);
    } finally {
      proto.getBoundingClientRect = origRect;
      proto.getClientRects = origRects;
    }
  });

  it('waits for ant-spin hydration on fill_blanks_group and skips as already_done when 重新作答 / answerPreview mounts', async () => {
    const { win, doc } = createWindow(`
      <div class="ant-spin-nested-loading">
        <div class="ant-spin ant-spin-spinning" id="spin"></div>
        <div class="ant-spin-container">
          <div data-ipublish-question-group-type="fill_blanks_group" id="u5g493">
            <div data-question-id="q1" data-ipublish-question-type="fill_blanks">
              <div class="editor-content">
                Utilize <span data-dig-empty-id="b1"><span class="digEmptyIndexIcon">(1)</span></span> now.
              </div>
            </div>
          </div>
        </div>
      </div>
    `);
    const clock = fakeClock();
    let polls = 0;
    const ask = vi.fn(async () => 'should not be called');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        polls += 1;
        if (polls === 2) {
          doc.getElementById('spin')?.remove();
          const blank = doc.querySelector('[data-dig-empty-id="b1"]')!;
          blank.innerHTML =
            '<span class="digEmptyIndexIcon">(1)</span>' +
            '<span class="answerPreview_userAnswersView__x"><span class="answerPreview_userAnswersTxt__y">existing tech</span></span>';
          const btn = doc.createElement('div');
          btn.setAttribute('data-ipublish-event-type', 'question-submit');
          btn.textContent = '重新作答';
          doc.getElementById('u5g493')!.appendChild(btn);
        }
      },
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
      groupRenderTimeoutMs: 1000,
    });
    expect(res.outcome).toBe('already_done');
    expect(ask).not.toHaveBeenCalled();
  });

  it('detects submitted group via answerPreview_userAnswersView and skips when group hydrates to submitted during official answer lookup', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="fill_blanks_group" id="u5g496">
        <div data-question-id="q1" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">
            They function at <span data-dig-empty-id="b1"><span class="digEmptyIndexIcon">(1)</span></span>.
          </div>
        </div>
      </div>
    `);
    const provider: AnswerProviderLike = {
      enabled: true,
      active: true,
      answersFor: () => null,
      peekAligned: () => null,
      fetchGroupAnswers: async () => {
        // 模拟官方答案请求期间，页面异步水合完成并切换为已提交回显态
        const blank = doc.querySelector('[data-dig-empty-id="b1"]')!;
        blank.innerHTML =
          '<span class="digEmptyIndexIcon">(1)</span>' +
          '<span class="answerPreview_userAnswersView__x"><span class="answerPreview_userAnswersTxt__y">low temperatures</span></span>';
        return { node: 'u5g496', items: [{ children: [{ answers: ['low temperatures'] }] }] };
      },
    };
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'x' },
      answerProvider: provider,
      ...fakeClock(),
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
      groupRenderTimeoutMs: 0,
    });
    expect(res.outcome).toBe('already_done');
  });

  it('supports contenteditable="true" in translation_group while ignoring readonly editor-content stems', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="translation_group" id="g-ce-trans">
        <div data-question-id="qce" data-ipublish-question-type="translation">
          <div class="editor-content" contenteditable="false" role="textbox">Translate: AI bias.</div>
          <div id="ce-box" contenteditable="true" role="textbox"></div>
        </div>
      </div>
    `);
    const p = parser(win);
    const qs = p.parseGroup(groupOf(doc, 'g-ce-trans'));
    expect(qs).toHaveLength(1);
    expect(qs[0].inputs?.map((el) => (el as Element).id)).toEqual(['ce-box']);
    const exec = new PublishAnswerExecutor({ win });
    expect(await exec.executeGroup(groupOf(doc, 'g-ce-trans'), qs, ['人工智能偏见。'])).toBe(true);
    expect(doc.getElementById('ce-box')!.textContent).toBe('人工智能偏见。');
  });

  it('records late-mounted already-submitted group in empty-scope recovery instead of reporting 未找到可处理的题目组', async () => {
    const { win, doc } = createWindow(`
      <h2 data-lexical-node-anchor="bank-anchor" id="bank-anchor">Banked cloze</h2>
      <div id="mount-point"></div>
    `);
    const clock = fakeClock();
    let sleeps = 0;
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'x' },
      answerProvider: null,
      now: clock.now,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        sleeps += 1;
        if (sleeps === 1) {
          doc.getElementById('mount-point')!.innerHTML = `
            <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-late-bank">
              <div data-ipublish-event-type="question-submit">重新作答</div>
              <div data-question-id="qb1">done</div>
            </div>
          `;
        }
      },
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({ startAnchor: 'bank-anchor' }),
      autoSubmit: false,
    });
    expect(res.outcome).toBe('already_done');
  });

  it('recognizes bare 本轮得分 100 (without colon or 分) after confirm click and finalizes 成绩提交', async () => {
    const { win, doc } = createWindow(`
      <div class="quiz-header">要求本轮得分 80 分及以上方可过关</div>
      <div data-ipublish-question-group-type="single_choice_group" id="bare-g1">
        <div data-question-id="bq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Q1</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Alpha</div></div>
        </div>
      </div>
      <button id="bare-submit">提交</button>
      <div id="bare-modal"></div>
      <div id="bare-result"></div>
    `);
    let scoreSubmitClicked = false;
    doc.getElementById('bare-submit')!.addEventListener('click', () => {
      // 模拟确认弹窗弹出后点击「确定」，页面渲染「本轮得分 100」（无冒号、无「分」）且旧「提交」按钮仍在 DOM 中
      doc.getElementById('bare-modal')!.innerHTML =
        '<div class="ant-modal" role="dialog"><div class="ant-modal-footer"><button id="bare-ok">确定</button></div></div>';
      doc.getElementById('bare-ok')!.addEventListener('click', () => {
        doc.getElementById('bare-modal')!.innerHTML = '';
        doc.getElementById('bare-result')!.innerHTML =
          '<div>本轮得分 100</div><button id="bare-score-submit">成绩提交</button>';
        doc.getElementById('bare-score-submit')!.addEventListener('click', () => {
          scoreSubmitClicked = true;
          doc.getElementById('bare-result')!.innerHTML = '<div>最终得分 100</div>';
        });
      });
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      ...fakeClock(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      quizDocument: doc,
      publishQuiz: true,
      confirmTimeoutMs: 500,
      quizTimeoutMs: 1000,
      quizPollMs: 20,
    });
    expect(ok).toBe(true);
    expect(orchestrator.lastQuizOutcome).toBe('done');
    expect(scoreSubmitClicked).toBe(true);
  });

  it('does not click off-left 下一题 before clicking a right-aligned 提交 button inside the viewport', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="ra-g1">
        <div data-question-id="raq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Last slide</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Yes</div></div>
        </div>
      </div>
      <button id="offleft-next">下一题</button>
      <button id="right-submit">提交</button>
      <div id="ra-result"></div>
    `);
    let offLeftNextClicks = 0;
    let submitClicks = 0;
    doc.getElementById('offleft-next')!.addEventListener('click', () => {
      offLeftNextClicks += 1;
    });
    doc.getElementById('right-submit')!.addEventListener('click', () => {
      submitClicks += 1;
      doc.getElementById('ra-result')!.textContent = '本轮得分 100';
    });

    Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1000 });
    const proto = win.Element.prototype as unknown as {
      getBoundingClientRect: () => DOMRect;
      getClientRects: () => DOMRectList;
    };
    const origRect = proto.getBoundingClientRect;
    const origRects = proto.getClientRects;
    proto.getBoundingClientRect = function (this: Element) {
      if (this.id === 'offleft-next') {
        return { width: 80, height: 32, left: -400, top: 400, right: -320, bottom: 432 } as DOMRect;
      }
      if (this.id === 'right-submit') {
        // 位于视口右半区（left = 820 >= vw * 0.5），但仍在视口内（< vw - 8）
        return { width: 80, height: 32, left: 820, top: 400, right: 900, bottom: 432 } as DOMRect;
      }
      return { width: 800, height: 200, left: 20, top: 20, right: 820, bottom: 220 } as DOMRect;
    };
    proto.getClientRects = function () {
      return [{ width: 80, height: 32 }] as unknown as DOMRectList;
    };
    try {
      const orchestrator = new TaskOrchestrator({
        config: config(),
        win,
        aiClient: { enabled: true, ask: async () => 'A' },
        answerProvider: null,
        ...fakeClock(),
      });
      const ok = await orchestrator.solvePublishQuizInDocument({
        doc,
        win,
        quizDocument: doc,
        publishQuiz: true,
        confirmTimeoutMs: 500,
        quizTimeoutMs: 1000,
        quizPollMs: 20,
      });
      expect(ok).toBe(true);
      expect(offLeftNextClicks).toBe(0);
      expect(submitClicks).toBe(1);
    } finally {
      proto.getBoundingClientRect = origRect;
      proto.getClientRects = origRects;
    }
  });

  it('clicks i-button_default-container for quiz submit and treats quiz iframe closing as done', async () => {
    const { win: outerWin, doc: outerDoc } = createWindow(`
      <div data-lexical-node-type="quiz-paper-link">Start Quiz</div>
      <iframe id="quiz-frame" src="https://ucontent.unipus.cn/learner/testing/paper1"></iframe>
    `);
    const { win: innerWin, doc: innerDoc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="close-g1">
        <div data-question-id="clq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Q1</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Yes</div></div>
        </div>
      </div>
      <div id="submit-wrap" class="i-button_default-container__cnPj6">
        <span class="i-button_btn-text__jiMYT">提交</span>
      </div>
    `);
    const iframe = outerDoc.getElementById('quiz-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => innerDoc });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => innerWin });

    let clickedTargetId = '';
    innerDoc.getElementById('submit-wrap')!.addEventListener('click', (ev) => {
      clickedTargetId = (ev.target as Element)?.id ?? '';
      // 模拟点击「提交」后测验 iframe 正常关闭（从外层移除）
      iframe.remove();
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win: outerWin,
      doc: outerDoc,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      ...fakeClock(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc: outerDoc,
      win: outerWin,
      confirmTimeoutMs: 500,
      quizTimeoutMs: 1000,
      quizPollMs: 20,
    });
    expect(ok).toBe(true);
    expect(orchestrator.lastQuizOutcome).toBe('done');
    expect(clickedTargetId).toBe('submit-wrap');
  });

  it('scrolls unmounted question-block in empty scope to trigger lazy group mount', async () => {
    const { win, doc } = createWindow(`
      <h3 data-lexical-node-anchor="wb-anchor" id="wb-anchor">Word building</h3>
      <p>Long tutorial content...</p>
      <div data-lexical-node-type="question-block" id="lazy-qb"></div>
    `);
    let blockScrolled = false;
    const qb = doc.getElementById('lazy-qb')!;
    qb.scrollIntoView = () => {
      blockScrolled = true;
      qb.innerHTML = `
        <div data-ipublish-question-group-type="translation_group" id="g-lazy-tr">
          <div data-ipublish-event-type="question-submit">重新作答</div>
          <div data-question-id="qt1">done</div>
        </div>
      `;
    };
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'x' },
      answerProvider: null,
      ...fakeClock(),
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({ startAnchor: 'wb-anchor' }),
      autoSubmit: false,
    });
    expect(blockScrolled).toBe(true);
    expect(res.outcome).toBe('already_done');
  });

  it('retries missed carousel quiz group without extra AI calls when 问题 progress is incomplete and submit is disabled', async () => {
    const { win, doc } = createWindow(`
      <div id="prog">第 1 轮 问题 0 / 2</div>
      <div data-ipublish-question-group-type="single_choice_group" id="miss-g1">
        <div data-question-id="mq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Q1</div>
          <div class="strongListView"><span id="opt-m1" class="strongItem">A</span><div class="editor-content">One</div></div>
        </div>
      </div>
      <div data-ipublish-question-group-type="single_choice_group" id="miss-g2">
        <div data-question-id="mq2" data-ipublish-question-type="single_choice">
          <div class="editor-content">Q2</div>
          <div class="strongListView"><span id="opt-m2" class="strongItem">A</span><div class="editor-content">Two</div></div>
        </div>
      </div>
      <div id="miss-submit" class="i-button_default-container__x i-button_disabled__y">
        <span class="i-button_btn-text__z">提交</span>
      </div>
      <div id="miss-result"></div>
    `);
    let q1Clicks = 0;
    let q2Selected = false;
    let q1Selected = false;
    const syncProgress = (): void => {
      const done = (q1Selected ? 1 : 0) + (q2Selected ? 1 : 0);
      doc.getElementById('prog')!.textContent = `第 1 轮 问题 ${done} / 2`;
      if (done === 2) {
        doc.getElementById('miss-submit')!.className = 'i-button_default-container__x';
      }
    };
    doc.getElementById('opt-m1')!.addEventListener('click', () => {
      q1Clicks += 1;
      // 首次点击模拟轮播过渡期丢点击；第二次补答正常选中
      if (q1Clicks >= 2) {
        q1Selected = true;
        doc.getElementById('opt-m1')!.classList.add('selected');
      }
      syncProgress();
    });
    doc.getElementById('opt-m2')!.addEventListener('click', () => {
      q2Selected = true;
      doc.getElementById('opt-m2')!.classList.add('selected');
      syncProgress();
    });
    doc.getElementById('miss-submit')!.addEventListener('click', () => {
      if (!doc.getElementById('miss-submit')!.className.includes('disabled')) {
        doc.getElementById('miss-result')!.textContent = '本轮得分 100';
      }
    });

    const ask = vi.fn(async () => 'A');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask },
      answerProvider: null,
      ...fakeClock(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      quizDocument: doc,
      publishQuiz: true,
      confirmTimeoutMs: 500,
      quizTimeoutMs: 1000,
      quizPollMs: 20,
    });
    expect(ok).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(q1Clicks).toBe(2);
  });

  it('clicks 下一题 to advance from 问题 4/5 to 问题 5/5 when all groups are selected but 提交 is still disabled', async () => {
    const { win, doc } = createWindow(`
      <div id="slide-prog">第 2 轮 问题4 / 5</div>
      <div data-ipublish-question-group-type="single_choice_group" id="sl-g1">
        <div data-question-id="slq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Q1</div>
          <div class="strongListView"><span id="sl-opt1" class="strongItem">A</span><div class="editor-content">Yes</div></div>
        </div>
      </div>
      <div id="sl-next" class="i-button_default-container__x"><span class="i-button_btn-text__z">下一题</span></div>
      <div id="sl-submit" class="i-button_default-container__x i-button_disabled__y"><span class="i-button_btn-text__z">提交</span></div>
      <div id="sl-result"></div>
    `);
    let nextClicks = 0;
    doc.getElementById('sl-opt1')!.addEventListener('click', () => {
      doc.getElementById('sl-opt1')!.classList.add('selected');
    });
    doc.getElementById('sl-next')!.addEventListener('click', () => {
      nextClicks += 1;
      doc.getElementById('slide-prog')!.textContent = '第 2 轮 问题5 / 5';
      doc.getElementById('sl-submit')!.className = 'i-button_default-container__x';
    });
    doc.getElementById('sl-submit')!.addEventListener('click', () => {
      if (!doc.getElementById('sl-submit')!.className.includes('disabled')) {
        doc.getElementById('sl-result')!.textContent = '本轮得分 100';
      }
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      ...fakeClock(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      quizDocument: doc,
      publishQuiz: true,
      confirmTimeoutMs: 500,
      quizTimeoutMs: 1000,
      quizPollMs: 20,
    });
    expect(ok).toBe(true);
    expect(nextClicks).toBe(1);
    expect(orchestrator.lastQuizOutcome).toBe('done');
  });

  it('does not falsely treat newly opened quiz iframe without link paper-id as closed, and clicks 成绩提交', async () => {
    const { win: outerWin, doc: outerDoc } = createWindow(`
      <div data-lexical-node-type="quiz-paper-link" id="anon-link">
        <div class="decorator_coverContainer__x">Start</div>
      </div>
    `);
    const { win: innerWin, doc: innerDoc } = createWindow(`
      <div id="r-head">第 1 轮 问题 0 / 1</div>
      <div data-ipublish-question-group-type="single_choice_group" id="anon-g1">
        <div data-question-id="aq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Q1</div>
          <div class="strongListView"><span id="aopt1" class="strongItem">A</span><div class="editor-content">Yes</div></div>
        </div>
      </div>
      <div id="asubmit" class="i-button_default-container__x"><span class="i-button_btn-text__z">提交</span></div>
      <div id="aresult"></div>
    `);
    let scoreSubmitClicked = false;
    outerDoc.querySelector('.decorator_coverContainer__x')!.addEventListener('click', () => {
      if (outerDoc.getElementById('late-quiz-frame')) return;
      const iframe = outerDoc.createElement('iframe');
      iframe.id = 'late-quiz-frame';
      iframe.setAttribute('src', 'https://ucontent.unipus.cn/learner/testing/anon-paper');
      Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => innerDoc });
      Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => innerWin });
      outerDoc.body.appendChild(iframe);
    });
    innerDoc.getElementById('asubmit')!.addEventListener('click', () => {
      innerDoc.getElementById('asubmit')!.style.display = 'none';
      innerDoc.getElementById('aresult')!.innerHTML =
        '<div>本轮得分 100</div><div id="ascore-btn" class="i-button_default-container__x"><span>成绩提交</span></div>';
      innerDoc.getElementById('ascore-btn')!.addEventListener('click', () => {
        scoreSubmitClicked = true;
        innerDoc.getElementById('aresult')!.innerHTML = '<div>最终得分 100</div>';
      });
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win: outerWin,
      doc: outerDoc,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      ...fakeClock(),
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc: outerDoc,
      win: outerWin,
      confirmTimeoutMs: 500,
      quizTimeoutMs: 1000,
      quizPollMs: 20,
    });
    expect(ok).toBe(true);
    expect(scoreSubmitClicked).toBe(true);
  });
});
