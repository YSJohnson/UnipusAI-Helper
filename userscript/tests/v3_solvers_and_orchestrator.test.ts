// v3 题组解析 / 作答 / 单元测试 / 编排器回归测试（纯离线 JSDOM）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { QuestionType, type Question, type UserConfig } from '../src/types/models';
import { ANSWER_API_ITEM_KINDS } from '../src/api/answerApi';
import { AccuracyController } from '../src/core/accuracyControl';
import { DEFAULT_CONFIG } from '../src/core/config';
import { PublishTaskScope } from '../src/browser/navigator';
import {
  DROPDOWN_PLACEHOLDERS,
  GROUP_KINDS,
  TITLE_NOISE_WORDS,
  cleanPublishText,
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
  readGroupScore,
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

  it('connects React Flow nodes with 12-step mousemove and pointer capture stub', async () => {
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
    const exec = new PublishAnswerExecutor({ win });
    const question = p.parseGroup(groupOf(doc, 'g-link'))[0];
    expect(
      await exec.executeGroup(groupOf(doc, 'g-link'), [question], ['1.B 2.A']),
    ).toBe(true);
    expect(edges).toBe(2);
    expect(moves).toBeGreaterThanOrEqual(24);
    expect(group.querySelectorAll('.react-flow__edge')).toHaveLength(2);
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

  it('writes an AI speech script and synthesizes audio for a record group without sample audio', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral">
        <div data-question-id="o1" data-ipublish-question-type="record">
          <div class="editor-content">Introduce yourself to the class.</div>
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
    const ask = vi.fn(async (_prompt: string) => 'Hello, my name is Li. I am from China.');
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
    expect(captured.maxDur).toBe(105);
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

  it('ignores out-of-scope unloaded videos and audio when solving a record group in multi-section document', async () => {
    const { win, doc } = createWindow(`
      <h2 id="sec-prev">Setting the scene</h2>
      <div data-lexical-node-type="insert-video" data-video-url="https://cdn/prev.mp4">
        <div class="cover"></div>
      </div>
      <span data-lexical-node-type="insert-audio">
        <audio id="prev-word" src="https://cdn/word.mp3"></audio>
      </span>
      <h2 id="sec-curr">Cultivating engineering thinking</h2>
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-curr">
        <div data-question-id="o1" data-ipublish-question-type="record">
          <div class="editor-content">Talk about engineering thinking.</div>
          <button class="i-record_record-wave-wrapper">record</button>
        </div>
      </div>
      <h2 id="sec-next">Enhancing academic writing</h2>
    `);
    const prevAudio = doc.getElementById('prev-word') as HTMLAudioElement;
    const prevPlay = vi.fn(() => Promise.resolve());
    prevAudio.play = prevPlay as HTMLMediaElement['play'];
    prevAudio.pause = vi.fn();

    const transcribe = vi.fn(async () => 'SHOULD NOT TRANSCRIBE');
    const ask = vi.fn(async () => 'Engineering thinking requires systematic analysis.');
    const executeGroup = vi.fn(async () => true);

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
      transcriber: { enabled: true, transcribe },
      answerProvider: null,
      v3Executor: { revealGroup: async () => 0, executeGroup } as never,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });

    const scope = PublishTaskScope.capture(doc, 'sec-curr');
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope,
      autoSubmit: false,
    });

    expect(result.outcome).toBe('done');
    expect(prevPlay).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(executeGroup).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'oral_personal_state_group' }),
      expect.any(Array),
      ['Engineering thinking requires systematic analysis.'],
      expect.any(Object),
    );
  });

  it('still prepares in-scope external audio while skipping out-of-scope unloaded video', async () => {
    const { win, doc } = createWindow(`
      <h2 id="sec-prev">Setting the scene</h2>
      <div data-lexical-node-type="insert-video" data-video-url="https://cdn/prev.mp4">
        <div class="cover"></div>
      </div>
      <h2 id="sec-curr">Viewing and synthesizing</h2>
      <div data-lexical-node-type="insert-audio">
        <audio id="curr-audio" src="https://cdn/in-scope.mp3"></audio>
      </div>
      <div data-ipublish-question-group-type="single_choice_group" id="g-choice-curr">
        <div data-question-id="q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">1. Pick one</div>
          <div class="options">
            <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Alpha</div></div>
            <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Beta</div></div>
          </div>
        </div>
      </div>
      <h2 id="sec-next">Next section</h2>
    `);
    stubMediaElements(doc);
    for (const option of doc.querySelectorAll('#g-choice-curr .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }

    const transcribe = vi.fn(async () => 'IN SCOPE TRANSCRIPT');
    const addAudio = vi.fn(() => true);
    const ask = vi.fn(async () => 'A');

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask, addAudioTranscriptIfNew: addAudio },
      transcriber: { enabled: true, transcribe },
      answerProvider: null,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });

    const scope = PublishTaskScope.capture(doc, 'sec-curr');
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope,
      autoSubmit: false,
      mediaTimeoutMs: 1000,
      mediaPollMs: 20,
    });

    expect(result.outcome).toBe('done');
    expect(transcribe).toHaveBeenCalledWith('https://cdn/in-scope.mp3', 'en');
    expect(addAudio).toHaveBeenCalledWith('IN SCOPE TRANSCRIPT');
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('allows single-question oral record group when question node has empty clientRects but record button is visible', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-single">
        <div data-question-id="o-single" data-ipublish-question-type="record">
          <div class="editor-content">Propose an engineering design.</div>
          <button class="i-record_record-wave-wrapper">点击开始</button>
        </div>
      </div>
    `);
    const qNode = doc.querySelector('[data-question-id="o-single"]') as HTMLElement;
    const recBtn = doc.querySelector('.i-record_record-wave-wrapper') as HTMLElement;
    // 模拟真实浏览器里外层 wrapper 为 display:contents / 空 clientRects，而内部按钮可见的场景
    Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1280 });
    qNode.getClientRects = () => ([] as unknown as DOMRectList);
    recBtn.getClientRects = () => ([{ width: 80, height: 80 }] as unknown as DOMRectList);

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
        return { armed: flag, hasBuffer: true, calls: mic.calls, dur: mic.dur, srcDur: mic.srcDur, pad: 0, maxDur: 0, queued: 0 };
      },
      ctxOf: () => ({ decodeAudioData: () => null }),
      pushRolePlayBuffers: () => undefined,
      clearRolePlayQueue: () => undefined,
      getState: () => ({ armed: mic.armed, hasBuffer: true, calls: mic.calls, dur: mic.dur, srcDur: mic.srcDur, pad: 0, maxDur: 0, queued: 0 }),
    };
    (win as unknown as { __ucRec: typeof mic }).__ucRec = mic;

    let clicks = 0;
    recBtn.addEventListener('click', () => {
      clicks += 1;
      mic.calls += 1;
      if (clicks === 2) {
        const audio = doc.createElement('audio');
        audio.setAttribute('src', 'https://cdn/recorded-single.mp3');
        doc.getElementById('g-oral-single')!.appendChild(audio);
      }
    });

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'Engineering design proposal script.' },
      synthesizer: { synthesize: async () => new Uint8Array([1, 2, 3, 4]).buffer },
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
    expect(clicks).toBe(2);
  });

  it('relocates detached group and question elements after slow AI script generation', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-rerender">
        <div data-question-id="o-rerender" data-ipublish-question-type="record">
          <div class="editor-content">Describe your design.</div>
          <button class="i-record_record-wave-wrapper">点击开始</button>
        </div>
      </div>
    `);

    const executeGroup = vi.fn(async (groupRef, questions) => {
      return Boolean(groupRef.element.isConnected && questions[0].element?.isConnected);
    });

    const ask = vi.fn(async () => {
      // 模拟 AI 写稿耗时期间 React 重渲染了整组 DOM
      doc.body.innerHTML = `
        <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-rerender">
          <div data-question-id="o-rerender" data-ipublish-question-type="record">
            <div class="editor-content">Describe your design.</div>
            <button class="i-record_record-wave-wrapper">点击开始</button>
          </div>
        </div>
      `;
      return 'Refreshed design script.';
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask },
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

    expect(result.outcome).toBe('done');
    expect(executeGroup).toHaveBeenCalledTimes(1);
    await expect(executeGroup.mock.results[0].value).resolves.toBe(true);
  });

  it('waits for lazy-rendered [data-question-id] card in oral_personal_state_group before asking AI', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-lazy">
        <div class="q-view-title">AI判题 计分</div>
        <button data-ipublish-event-type="question-submit">提交</button>
      </div>
    `);

    const prompts: string[] = [];
    const seenIds: Array<string | undefined> = [];
    let sleeps = 0;
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: {
        enabled: true,
        ask: async (prompt: string) => {
          prompts.push(prompt);
          return 'Smartphones optimize urban mobility and citizen feedback.';
        },
      },
      answerProvider: null,
      v3Executor: {
        revealGroup: async () => 0,
        executeGroup: async (_group: unknown, questions: readonly PublishQuestion[]) => {
          seenIds.push(questions[0]?.question_id);
          return Boolean(questions[0]?.question_id);
        },
      } as never,
      sleepFn: async (ms: number) => {
        sleeps += 1;
        await clock.sleepFn(ms);
        // 模拟进入章节后第 2 次轮询时 React 才挂载出口语题卡与录音控件
        if (sleeps === 2) {
          doc.getElementById('g-oral-lazy')!.insertAdjacentHTML(
            'beforeend',
            `
              <div data-question-id="u2-lazy-q1" data-ipublish-question-type="oral_personal_state">
                <div class="editor-content">1. How are smartphones transforming urban development?</div>
                <button class="i-record_record-wave-wrapper">点击开始</button>
              </div>
            `,
          );
        }
      },
      now: clock.now,
    });

    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
      groupRenderTimeoutMs: 500,
    });

    expect(result.outcome).toBe('done');
    expect(seenIds).toEqual(['u2-lazy-q1']);
    expect(prompts[0]).toContain('How are smartphones transforming urban development?');
  });

  it('recovers single-question record node when question_id was absent at parse time and ignores empty data-question-id', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="oral_personal_state_group" id="g-oral-late">
        <div data-question-id=""></div>
        <div data-question-id="u2-late-q1" data-ipublish-question-type="oral_personal_state">
          <div class="editor-content">2. Discuss smartphone impacts.</div>
          <button class="i-record_record-wave-wrapper" id="late-rec-btn">点击开始</button>
        </div>
      </div>
    `);
    const groupEl = doc.getElementById('g-oral-late')!;
    const recBtn = doc.getElementById('late-rec-btn')!;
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

    let clicks = 0;
    recBtn.addEventListener('click', () => {
      clicks += 1;
      mic.calls += 1;
      if (clicks === 2) {
        const audio = doc.createElement('audio');
        audio.setAttribute('src', 'https://cdn/recorded-late.mp3');
        groupEl.appendChild(audio);
      }
    });

    const clock = fakeClock();
    const exec = new PublishAnswerExecutor({
      win,
      doc,
      synthesizer: { synthesize: async () => new Uint8Array([1, 2, 3, 4]).buffer },
      sleepFn: (ms) => clock.sleepFn(ms),
      now: clock.now,
    });
    const staleQuestion: PublishQuestion = {
      number: 1,
      text: '2. Discuss smartphone impacts.',
      q_type: QuestionType.RECORD,
      element: groupEl,
      record_items: [{ url: '', text: '', group_type: 'oral_personal_state_group' }],
      blank_count: 1,
      needs_speech_script: true,
      group_kind: 'record',
      group_type: 'oral_personal_state_group',
      question_id: undefined,
    };

    const ok = await exec.executeGroup(
      { element: groupEl, type: 'oral_personal_state_group', kind: 'record', visible: true },
      [staleQuestion],
      ['Smartphones bring both convenience and privacy challenges.'],
    );
    expect(ok).toBe(true);
    expect(staleQuestion.question_id).toBe('u2-late-q1');
    expect(clicks).toBe(2);
  });

  it('waits for async acknowledge_btn__ modal before opening quiz iframe and ignores outer textbook scope inside iframe', async () => {
    const outer = createWindow(
      '<h2 data-lexical-node-type="heading" id="sec-quiz">Activating subject knowledge</h2>' +
        '<div data-lexical-node-type="quiz-paper-link" id="quiz-link">' +
        '<div class="decorator_coverContainer__cnWIm" id="quiz-cover">Quiz</div>' +
        '</div>' +
        '<h2 data-lexical-node-type="heading" id="sec-next">Viewing through the lens</h2>',
      'https://ipub.unipus.cn/learner/textbook/book/b1/chapter/c1#sec-quiz',
    );
    const quiz = createWindow(
      choiceGroup +
        '<div class="card">答题卡共计 1 题 1/1</div><span id="quiz-submit">提交</span>',
      'https://ipub.unipus.cn/learner/testing/paper/p1',
    );
    for (const option of quiz.doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    quiz.doc.querySelector('#quiz-submit')!.addEventListener('click', () => {
      const score = quiz.doc.createElement('div');
      score.textContent = '最终得分 100';
      quiz.doc.body.appendChild(score);
    });

    let coverClicks = 0;
    let ackClicks = 0;
    outer.doc.getElementById('quiz-cover')!.addEventListener('click', () => {
      coverClicks += 1;
    });

    const clock = fakeClock();
    let sleepCalls = 0;
    const ask = vi.fn(async () => 'A');
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win: outer.win,
      doc: outer.doc,
      aiClient: { enabled: true, ask },
      sleepFn: async (ms: number) => {
        sleepCalls += 1;
        await clock.sleepFn(ms);
        // 模拟点击 cover 后第 2 次轮询才异步弹出测试须知按钮
        if (coverClicks > 0 && sleepCalls === 2 && !outer.doc.querySelector('.acknowledge_btn__x')) {
          const btn = outer.doc.createElement('button');
          btn.className = 'acknowledge_btn__x';
          btn.textContent = '开始测试';
          btn.addEventListener('click', () => {
            ackClicks += 1;
            btn.remove();
            const iframe = outer.doc.createElement('iframe');
            iframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/p1');
            Object.defineProperty(iframe, 'contentDocument', {
              configurable: true,
              get: () => quiz.doc,
            });
            Object.defineProperty(iframe, 'contentWindow', {
              configurable: true,
              get: () => quiz.win,
            });
            outer.doc.body.appendChild(iframe);
          });
          outer.doc.body.appendChild(btn);
        }
      },
      now: clock.now,
    });

    // 传入带外层课本 URL 与锚点的 scope，验证进入独立试卷 iframe 后不会被误过滤为空
    const outerScope = PublishTaskScope.capture(outer.doc, 'sec-quiz');
    const result = await orchestrator.solveV3InDocument({
      doc: outer.doc,
      win: outer.win,
      scope: outerScope,
    });

    expect(result.outcome).toBe('done');
    expect(coverClicks).toBe(1);
    expect(ackClicks).toBe(1);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('activates lazy video poster, plays briefly, extracts VTT subtitle, and skips Word bank inline audio', async () => {
    const subtitleJson = JSON.stringify([
      {
        fileName: 'Unit 4',
        fileType: 'text/vtt',
        suffix: 'vtt',
        fileUrl: 'https://cdn/Unit%204.vtt',
      },
    ]).replace(/"/g, '&quot;');
    const { win, doc } = createWindow(`
      <h2 data-lexical-node-type="heading" id="sec-view">Viewing and synthesizing</h2>
      <div data-lexical-node-type="insert-video"
           data-video-url="https://cdn/Unit%204.mp4"
           data-subtitle-array="${subtitleJson}"
           id="lazy-video-wrap">
        <div class="i-adaptive-video_container__n9UiE" id="lazy-video-poster">
          <img class="i-adaptive-video_poster__Yen5a" src="https://cdn/poster.png" />
        </div>
      </div>
      <span data-lexical-node-type="insert-audio" data-media-inline="true">
        <audio preload="none" src="https://cdn/viral.mp3" id="inline-word-audio"></audio>
      </span>
      <div data-ipublish-question-group-type="fill_blanks_group" id="g-u4-fill">
        <div data-question-id="u4-f1" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">Complete: (1) ____ emissions.</div>
          <span data-dig-empty-id="b1"><input id="u4-input-1"></span>
        </div>
      </div>
    `);

    const inlineAudio = doc.getElementById('inline-word-audio') as HTMLAudioElement;
    const inlinePlay = vi.fn(() => Promise.resolve());
    inlineAudio.play = inlinePlay as HTMLAudioElement['play'];

    let posterClicks = 0;
    let videoPaused = false;
    let currentTime = 0;
    let videoPlaying = false;
    doc.getElementById('lazy-video-poster')!.addEventListener('click', () => {
      posterClicks += 1;
      const video = doc.createElement('video') as HTMLVideoElement;
      Object.defineProperty(video, 'duration', { configurable: true, value: 289 });
      Object.defineProperty(video, 'ended', { configurable: true, get: () => false });
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => currentTime,
        set: (v: number) => {
          currentTime = v;
        },
      });
      video.play = (() => {
        videoPlaying = true;
        return Promise.resolve();
      }) as HTMLVideoElement['play'];
      video.pause = (() => {
        videoPaused = true;
        videoPlaying = false;
      }) as HTMLVideoElement['pause'];
      doc.getElementById('lazy-video-wrap')!.appendChild(video);
    });

    const videoTranscripts: string[] = [];
    const transcribe = vi.fn(async () => 'SHOULD NOT CALL WHISPER');
    const fetchText = vi.fn(async (url: string) => {
      expect(url).toBe('https://cdn/Unit%204.vtt');
      return [
        'WEBVTT',
        '',
        '1',
        '00:00:01.925 --> 00:00:04.475',
        'Climate change has a new poster boy.',
        '',
        '2',
        '00:00:04.850 --> 00:00:06.800',
        'Companies have promised to bring greenhouse gas emissions closer to net zero.',
      ].join('\n');
    });

    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: {
        enabled: true,
        ask: async () => '1.greenhouse gas',
        addVideoTranscriptIfNew: (text: string) => {
          videoTranscripts.push(text);
          return true;
        },
      },
      transcriber: { enabled: true, transcribe },
      answerProvider: null,
      fetchText,
      sleepFn: async (ms: number) => {
        await clock.sleepFn(ms);
        if (videoPlaying) currentTime += 1.5;
      },
      now: clock.now,
    });

    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-view'),
      autoSubmit: false,
    });

    expect(result.outcome).toBe('done');
    expect(posterClicks).toBe(1);
    expect(videoPaused).toBe(true);
    // 289s 视频只需试播 ≥3s 即放行，不会等到 289s 结束
    expect(currentTime).toBeGreaterThanOrEqual(3);
    expect(currentTime).toBeLessThan(20);
    // Word bank 行内生词发音完全不触发播放与转写
    expect(inlinePlay).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    // 官方 .vtt 字幕已清洗并注入 AI 视频文稿上下文
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(videoTranscripts[0]).toContain('Climate change has a new poster boy.');
    expect(videoTranscripts[0]).toContain('net zero.');
    expect(videoTranscripts[0]).not.toContain('00:00:01.925');
  });

  it('ignores word-bank [data-option-value][data-question-id] chips in question-count check', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-ipublish-question-group-type="fill_blanks_choice_group" id="g-banked">
          <div data-question-id="q-banked">
            <div class="word-bank">
              <span data-option-value="unbearable" data-question-id="q-banked">unbearable</span>
              <span data-option-value="humid" data-question-id="q-banked">humid</span>
              <span data-option-value="buzzing" data-question-id="q-banked">buzzing</span>
            </div>
            <p>
              Heat has reached <span data-dig-empty-id="b1"><input type="text" /></span> levels
              and the air is <span data-dig-empty-id="b2"><input type="text" /></span>.
            </p>
          </div>
          <button data-ipublish-event-type="question-submit">提交</button>
        </div>
      </div>
    `);
    const submitBtn = doc.querySelector('#g-banked button')!;
    submitBtn.addEventListener('click', () => {
      submitBtn.textContent = '已提交';
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => '1.unbearable\n2.humid' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    const values = [...doc.querySelectorAll<HTMLInputElement>('#g-banked input')].map(
      (el) => el.value,
    );
    expect(values).toEqual(['unbearable', 'humid']);
  });

  it('clicks 重新作答 automatically when all groups in task are low-score submitted', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-redo">
          <div class="header"><span>得分: 25</span><button data-ipublish-event-type="question-submit">重新作答</button></div>
          <div data-question-id="q1">
            <span data-dig-empty-id="b1"><input type="text" /></span>
          </div>
        </div>
      </div>
    `);
    const btn = doc.querySelector('#g-redo button')!;
    let clicks = 0;
    btn.addEventListener('click', () => {
      clicks += 1;
      if (clicks === 1) {
        btn.textContent = '提交';
      } else {
        btn.textContent = '已提交';
      }
    });
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config({ score_threshold: 80 }),
      win,
      aiClient: { enabled: true, ask: async () => 'devastation' },
      answerProvider: null,
      sleepFn: clock.sleepFn,
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(clicks).toBe(2);
    expect(doc.querySelector<HTMLInputElement>('#g-redo input')!.value.toLowerCase()).toBe(
      'devastation',
    );
  });

  it('reads score only from groups inside current task scope, not other sections on the page', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-a" id="sec-a">Viewing and synthesizing</h2>
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-a">
          <div class="q-view-title_titleTag__x">自动判题 计分</div>
          <div class="answer-container-new_scoreWrap__x"><div>得分：</div><div class="answer-container-new_scoreTotal__x">25</div><div>分</div></div>
          <div data-question-id="qa"><span data-dig-empty-id="b1"><input type="text" /></span></div>
          <div data-ipublish-event-type="question-submit">重新作答</div>
        </div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-b" id="sec-b">Technical vocabulary</h2>
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-b">
          <div class="q-view-title_titleTag__x">自动判题 计分</div>
          <div data-question-id="qb"><span data-dig-empty-id="b1"><input type="text" /></span></div>
          <button data-ipublish-event-type="question-submit">提交</button>
        </div>
      </div>
    `);
    const btn = doc.querySelector('#g-b button')!;
    btn.addEventListener('click', () => {
      btn.textContent = '重新作答';
      const wrap = doc.createElement('div');
      wrap.className = 'answer-container-new_scoreWrap__x';
      wrap.innerHTML = '<div>得分：</div><div class="answer-container-new_scoreTotal__x">100</div><div>分</div>';
      doc.querySelector('#g-b .q-view-title_titleTag__x')!.after(wrap);
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'emission' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-b'),
    });
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(result.score).toBe(100);
    expect(readGroupScore(doc.getElementById('g-a'))).toBe(25);
  });

  it('treats already-submitted high-score groups as done even during low-score retry', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-high">
          <div class="answer-container-new_scoreWrap__x"><div>得分：</div><div class="answer-container-new_scoreTotal__x">100</div><div>分</div></div>
          <div data-question-id="q1"><span data-dig-empty-id="b1"><input type="text" /></span></div>
          <div data-ipublish-event-type="question-submit">重新作答</div>
        </div>
      </div>
    `);
    let clicks = 0;
    doc.querySelector('#g-high [data-ipublish-event-type]')!.addEventListener('click', () => {
      clicks += 1;
    });
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config({ score_threshold: 80 }),
      win,
      aiClient: { enabled: true, ask: async () => 'x' },
      answerProvider: null,
      sleepFn: clock.sleepFn,
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      retryHint: '正确答案：xxx',
    });
    expect(clicks).toBe(0);
    expect(result.outcome).toBe('done');
    expect(result.score).toBe(100);
  });

  it('confirms antd redo dialog whose button text is rendered as 「确 定」', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-redo2">
          <div class="answer-container-new_scoreWrap__x"><div>得分：</div><div class="answer-container-new_scoreTotal__x">25</div><div>分</div></div>
          <div data-question-id="q1"><span data-dig-empty-id="b1"><input type="text" /></span></div>
          <div data-ipublish-event-type="question-submit" id="act">重新作答</div>
        </div>
      </div>
    `);
    const act = doc.getElementById('act')!;
    let confirmed = false;
    act.addEventListener('click', () => {
      if (act.textContent === '重新作答' && !confirmed) {
        if (doc.querySelector('.ant-modal-confirm-btns')) return;
        const modal = doc.createElement('div');
        modal.className = 'ant-modal-confirm-btns';
        modal.innerHTML = '<button>取 消</button><button class="ok">确 定</button>';
        doc.body.appendChild(modal);
        modal.querySelector('.ok')!.addEventListener('click', () => {
          confirmed = true;
          act.textContent = '提交';
          modal.remove();
        });
        return;
      }
      act.textContent = '重新作答';
      doc.querySelector('#g-redo2 .answer-container-new_scoreTotal__x')!.textContent = '100';
    });
    const clock = fakeClock();
    const orchestrator = new TaskOrchestrator({
      config: config({ score_threshold: 80 }),
      win,
      aiClient: { enabled: true, ask: async () => 'devastation' },
      answerProvider: null,
      sleepFn: clock.sleepFn,
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(confirmed).toBe(true);
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(result.score).toBe(100);
  });

  it('waits for lazy question-block placeholder to mount group in anchor scope mode', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-lazy" id="sec-lazy">Viewing and synthesizing</h2>
        <div data-lexical-node-type="question-block" data-lexical-node-status="loading" id="blk-lazy"></div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-next" id="sec-next">Next section</h2>
      </div>
    `);
    const clock = fakeClock();
    let mounted = false;
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'climate' },
      answerProvider: null,
      sleepFn: async (ms: number) => {
        await clock.sleepFn(ms);
        if (!mounted && clock.now() >= 750) {
          mounted = true;
          const blk = doc.getElementById('blk-lazy')!;
          blk.setAttribute('data-lexical-node-status', 'done');
          blk.innerHTML = `
            <div data-ipublish-question-group-type="fill_blanks_group" id="g-lazy">
              <div data-question-id="q-lazy"><span data-dig-empty-id="b1"><input type="text" /></span></div>
              <button data-ipublish-event-type="question-submit">提交</button>
            </div>
          `;
          const btn = blk.querySelector('button')!;
          btn.addEventListener('click', () => {
            btn.textContent = '已提交';
          });
        }
      },
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-lazy'),
      groupRenderTimeoutMs: 3000,
    });
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(doc.querySelector<HTMLInputElement>('#g-lazy input')!.value.toLowerCase()).toBe(
      'climate',
    );
  });

  it('reorders table fill blanks by explicit digEmptyIndexIcon numbering (column-first tables)', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-table">
          <div data-question-id="q-tbl">
            <table>
              <tr>
                <td><span data-dig-empty-id="id1"><span class="digEmptyView_digEmptyIndexIcon__x">(1)</span><input type="text" data-slot="1" /></span></td>
                <td><span data-dig-empty-id="id4"><span class="digEmptyView_digEmptyIndexIcon__x">(4)</span><input type="text" data-slot="4" /></span></td>
              </tr>
              <tr>
                <td><span data-dig-empty-id="id2"><span class="digEmptyView_digEmptyIndexIcon__x">(2)</span><input type="text" data-slot="2" /></span></td>
                <td><span data-dig-empty-id="id5"><span class="digEmptyView_digEmptyIndexIcon__x">(5)</span><input type="text" data-slot="5" /></span></td>
              </tr>
              <tr>
                <td><span data-dig-empty-id="id3"><span class="digEmptyView_digEmptyIndexIcon__x">(3)</span><input type="text" data-slot="3" /></span></td>
                <td><span data-dig-empty-id="id6"><span class="digEmptyView_digEmptyIndexIcon__x">(6)</span><input type="text" data-slot="6" /></span></td>
              </tr>
            </table>
          </div>
          <button data-ipublish-event-type="question-submit">提交</button>
        </div>
      </div>
    `);
    const parser = new PublishQuestionParser({ win });
    const groups = parser.collectGroups(doc);
    const questions = parser.parseGroup(groups[0]);
    expect(questions).toHaveLength(1);
    expect(questions[0].blank_ids).toEqual(['id1', 'id2', 'id3', 'id4', 'id5', 'id6']);

    const submitBtn = doc.querySelector('#g-table button')!;
    submitBtn.addEventListener('click', () => {
      submitBtn.textContent = '已提交';
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => '1.alpha\n2.beta\n3.gamma\n4.delta\n5.epsilon\n6.zeta' },
      answerProvider: null,
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    const bySlot = (slot: string) =>
      doc.querySelector<HTMLInputElement>(`input[data-slot="${slot}"]`)!.value.toLowerCase();
    expect([bySlot('1'), bySlot('2'), bySlot('3'), bySlot('4'), bySlot('5'), bySlot('6')]).toEqual([
      'alpha',
      'beta',
      'gamma',
      'delta',
      'epsilon',
      'zeta',
    ]);
  });

  it('waits for delayed 重新作答 button on submitted low-score group instead of failing immediately', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-gu" id="sec-gu">Global understanding</h2>
        <div data-ipublish-question-group-type="fill_blanks_group" id="g-delayed-redo">
          <div class="header"><button data-ipublish-event-type="question-submit">查看答案</button></div>
          <div data-question-id="q1"><span data-dig-empty-id="b1"><input type="text" /></span></div>
        </div>
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-end" id="sec-end">Next</h2>
      </div>
    `);
    const clock = fakeClock();
    let redoMounted = false;
    const orchestrator = new TaskOrchestrator({
      config: config({ score_threshold: 80 }),
      win,
      aiClient: { enabled: true, ask: async () => 'solar' },
      answerProvider: null,
      sleepFn: async (ms: number) => {
        await clock.sleepFn(ms);
        if (!redoMounted && clock.now() >= 750) {
          redoMounted = true;
          const header = doc.querySelector('#g-delayed-redo .header')!;
          header.innerHTML =
            '<div class="answer-container-new_scoreWrap__x"><div>得分：</div><div class="answer-container-new_scoreTotal__x">40</div><div>分</div></div>' +
            '<div data-ipublish-event-type="question-submit" id="redo-btn">重新作答</div>';
          const redo = doc.getElementById('redo-btn')!;
          redo.addEventListener('click', () => {
            if (redo.textContent === '重新作答') {
              redo.textContent = '提交';
            } else {
              redo.textContent = '重新作答';
              doc.querySelector('#g-delayed-redo .answer-container-new_scoreTotal__x')!.textContent = '100';
            }
          });
        }
      },
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-gu'),
      groupRenderTimeoutMs: 3000,
    });
    expect(redoMounted).toBe(true);
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(result.score).toBe(100);
  });

  it('tracks live quiz iframe contentDocument replacement from about:blank and retries cover click', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-ut" id="sec-ut">Unit test</h2>
        <div data-lexical-node-type="quiz-paper-link" id="ut-link">
          <div class="decorator_coverContainer__x">Start test</div>
        </div>
      </div>
    `);
    const blankDoc = createWindow('<div></div>').doc;
    const realQuiz = createWindow(
      `
      <div class="quiz-body">
        <div data-ipublish-question-group-type="single_choice_group" id="qz-g1">
          <div data-question-id="qz-q1">
            <p>1. Pick A.</p>
            <div class="answer_option" data-option-value="A">A. Alpha</div>
            <div class="answer_option" data-option-value="B">B. Beta</div>
          </div>
        </div>
        <div class="card">答题卡共计 1 题 1/1</div>
        <span class="submit-quiz">提交</span>
      </div>
      `,
      'https://ipub.unipus.cn/learner/testing/paper/4',
    );
    for (const option of realQuiz.doc.querySelectorAll('#qz-g1 .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    let submitted = false;
    realQuiz.doc.querySelector('.submit-quiz')!.addEventListener('click', () => {
      submitted = true;
      const done = realQuiz.doc.createElement('div');
      done.textContent = '最终得分 100';
      realQuiz.doc.body.appendChild(done);
    });

    const cover = doc.querySelector('.decorator_coverContainer__x')!;
    let coverClicks = 0;
    let activeDoc: Document = blankDoc;
    let iframeInsertedAt = -1;
    const clock = fakeClock();
    cover.addEventListener('click', () => {
      coverClicks += 1;
      // 模拟第 1 次点击落空，第 2 次点击才弹出 acknowledge 并挂载初始空 about:blank iframe
      if (coverClicks < 2) return;
      if (doc.querySelector('.acknowledge_btn__x')) return;
      const ack = doc.createElement('button');
      ack.className = 'acknowledge_btn__x';
      ack.textContent = '开始测试';
      ack.addEventListener('click', () => {
        if (doc.querySelector('iframe')) return;
        const iframe = doc.createElement('iframe');
        iframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/4');
        Object.defineProperty(iframe, 'contentDocument', {
          configurable: true,
          get: () => activeDoc,
        });
        Object.defineProperty(iframe, 'contentWindow', {
          configurable: true,
          get: () => activeDoc.defaultView,
        });
        doc.body.appendChild(iframe);
        iframeInsertedAt = clock.now();
      });
      doc.body.appendChild(ack);
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => '1. A' },
      answerProvider: null,
      sleepFn: async (ms: number) => {
        await clock.sleepFn(ms);
        if (iframeInsertedAt >= 0 && activeDoc === blankDoc && clock.now() - iframeInsertedAt >= 300) {
          activeDoc = realQuiz.doc;
        }
      },
      now: clock.now,
    });
    const ok = await orchestrator.solvePublishQuizInDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-ut'),
      quizPollMs: 100,
    });
    expect(coverClicks).toBeGreaterThanOrEqual(2);
    expect(ok).toBe(true);
    expect(submitted).toBe(true);
  });

  it('ignores blank index icon (1) in hasExistingAnswer and completes Unit test with fill blanks + open iframe reuse', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h2 data-lexical-node-type="heading" data-lexical-node-anchor="sec-ut2" id="sec-ut2">Unit test</h2>
        <div data-lexical-node-type="quiz-paper-link" id="ut-link2">
          <div class="decorator_coverContainer__x">Start test</div>
        </div>
      </div>
    `);
    const quiz = createWindow(
      `
      <div class="quiz-body">
        <div data-ipublish-question-group-type="single_choice_group" id="qz-choice">
          <div data-question-id="qz-q1">
            <p>1. Pick B.</p>
            <div class="answer_option" data-option-value="A">A. Alpha</div>
            <div class="answer_option" data-option-value="B">B. Beta</div>
          </div>
        </div>
        <div data-ipublish-question-group-type="fill_blanks_group" id="qz-fill">
          <div data-question-id="qz-q2" data-ipublish-question-type="fill_blanks">
            <div class="editor-content">Complete the phrase.</div>
            <span data-dig-empty-id="blank-1">
              <div class="digEmptyView_blankView__x">
                <span class="digEmptyView_digEmptyIndexIcon__x">(1)</span>
                <input id="qz-input-1" value="">
              </div>
            </span>
          </div>
        </div>
        <div data-ipublish-question-group-type="fill_blanks_choice_group" id="qz-bank">
          <div data-question-id="qz-q3" data-ipublish-question-type="fill_blanks_choice">
            <span data-dig-empty-id="blank-chip-1">
              <span class="digEmptyView_digEmptyIndexIcon__x">(1)</span>
              <span class="digEmptyView_digEmptyIndex__x"></span>
            </span>
          </div>
        </div>
        <div class="card">答题卡共计 2 题 2/2</div>
        <span class="submit-quiz">提交</span>
      </div>
      `,
      'https://ipub.unipus.cn/learner/testing/paper/4',
    );
    const p = parser(quiz.win);
    // 含 `(1)` 序号角标的空填空位与空选词位绝不可误判为「已有作答」
    expect(p.hasExistingAnswer(quiz.doc.getElementById('qz-fill')!, 'fill')).toBe(false);
    expect(p.hasExistingAnswer(quiz.doc.getElementById('qz-bank')!, 'fill')).toBe(false);
    // 填入真实答案后应检出已有作答
    (quiz.doc.getElementById('qz-input-1') as HTMLInputElement).value = 'pile in';
    expect(p.hasExistingAnswer(quiz.doc.getElementById('qz-fill')!, 'fill')).toBe(true);
    (quiz.doc.getElementById('qz-input-1') as HTMLInputElement).value = '';
    quiz.doc.querySelector('#qz-bank .digEmptyView_digEmptyIndex__x')!.textContent = 'balance out';
    expect(p.hasExistingAnswer(quiz.doc.getElementById('qz-bank')!, 'fill')).toBe(true);
    // 移除第三个测试用空组，验证混合「单选 + 带 (1) 角标填空」完整通过预扫描并提交
    quiz.doc.getElementById('qz-bank')!.remove();

    for (const option of quiz.doc.querySelectorAll('#qz-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    let submitted = false;
    quiz.doc.querySelector('.submit-quiz')!.addEventListener('click', () => {
      submitted = true;
      const done = quiz.doc.createElement('div');
      done.textContent = '最终得分 100';
      quiz.doc.body.appendChild(done);
    });

    // 模拟测试 iframe 已经打开的场景：不应重复点击封面
    let coverClicks = 0;
    doc.querySelector('.decorator_coverContainer__x')!.addEventListener('click', () => {
      coverClicks += 1;
    });
    const iframe = doc.createElement('iframe');
    iframe.setAttribute('src', 'https://ipub.unipus.cn/learner/testing/paper/4');
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => quiz.doc });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => quiz.win });
    doc.body.appendChild(iframe);

    let callIndex = 0;
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: {
        enabled: true,
        ask: async () => {
          callIndex += 1;
          return callIndex === 1 ? '1. B' : '1. pile in';
        },
      },
      answerProvider: null,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(coverClicks).toBe(0);
    expect(result.outcome).toBe('done');
    expect(submitted).toBe(true);
    expect((quiz.doc.getElementById('qz-input-1') as HTMLInputElement).value).toBe('Pile in');
  });

  it('writes exact official text answer verbatim without number-prefix truncation', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="short_answer_group" id="g-official-text">
        <div data-question-id="qt-1" data-ipublish-question-type="short_answer">
          <div class="editor-content">Combine the sentences.</div>
          <textarea id="ta-1"></textarea>
        </div>
      </div>
    `);
    const questions = parser(win).parseGroup(groupOf(doc, 'g-official-text'));
    const exec = new PublishAnswerExecutor({ win });
    const officialText = 'In step 1.1, temperatures rose by 1.5°C, if left unchecked, causing severe impact.';
    const ok = await exec.executeGroup(groupOf(doc, 'g-official-text'), questions, [officialText], {
      exactOfficialMode: true,
    });
    expect(ok).toBe(true);
    expect((doc.getElementById('ta-1') as HTMLTextAreaElement).value).toBe(officialText);
  });

  it('parses and posts v3 discussion_group comments without requiring outer submit button', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="discussion_group" id="YrKnQYRLeR0Ztc0D==XD1LpipCZhqLTb93">
        <div data-question-id="qer0dB4Jqfpc7Trz" data-ipublish-question-type="discussion">
          <div class="editor-content">1. Which activities contribute the most to your carbon footprint?</div>
          <div class="answer_discussion-container__tv0hL">
            <div class="answer_discussion-content__89Fbk">
              <div class="all">全部评论 (0条)</div>
              <textarea class="uai-bbs-ant-input" placeholder="撰写评论"></textarea>
              <button class="ant-btn submit-btn" disabled>发 布</button>
            </div>
          </div>
        </div>
      </div>
    `);
    const textarea = doc.querySelector('textarea') as HTMLTextAreaElement;
    const button = doc.querySelector('button.submit-btn') as HTMLButtonElement;
    const countEl = doc.querySelector('.all') as HTMLElement;
    let postedText = '';
    textarea.addEventListener('input', () => {
      button.disabled = !textarea.value.trim();
    });
    button.addEventListener('click', () => {
      postedText = textarea.value;
      textarea.value = '';
      countEl.textContent = '全部评论 (1条)';
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: {
        enabled: true,
        ask: async () => 'Daily commuting by car and frequent electricity use contribute the most to my carbon footprint.',
      },
      answerProvider: null,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(result.groups).toBe(1);
    expect(postedText).toContain('carbon footprint');
    expect(countEl.textContent).toBe('全部评论 (1条)');
  });

  it('prefers group externalNodeId lookup over stale outer URL cache in v3 book navigation', async () => {
    const { win, doc } = createWindow(`
      <h2 id="sec-detail" data-lexical-node-anchor="sec-detail">Detailed understanding</h2>
      <div data-ipublish-question-group-type="fill_blanks_group" id="SzGCaQt50ptrN3UD==vlTECLIpdmptk95D">
        <div data-question-id="q-fill-1" data-ipublish-question-type="fill_blanks">
          <div class="editor-content">
            Fill <span data-dig-empty-id="b1"><input id="in-1" /></span>
            and <span data-dig-empty-id="b2"><input id="in-2" /></span>.
          </div>
        </div>
        <button data-ipublish-event-type="question-submit">提交</button>
      </div>
    `);
    const submitBtn = doc.querySelector('button')!;
    submitBtn.addEventListener('click', () => {
      submitBtn.textContent = '重新作答';
    });

    const prepare = vi.fn(async () => true);
    const fetchGroupAnswers = vi.fn(async (extId: string) => {
      if (extId === 'SzGCaQt50ptrN3UD==vlTECLIpdmptk95D') {
        return {
          node: 'u5g496',
          items: [
            {
              answer: {
                children: [{ answers: ['graphene'] }, { answers: ['strength'] }],
              },
            },
          ],
        };
      }
      return null;
    });

    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: vi.fn(async () => '1. wrong 2. wrong') },
      answerProvider: {
        active: true,
        enabled: true,
        prepare,
        answersFor: () => [0, [['stale_1'], ['stale_2']]],
        peekAligned: () => [0, [['stale_1'], ['stale_2']]],
        fetchGroupAnswers,
      },
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-detail'),
      urlCandidates: ['https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:x/courseware/u5/u5g479'],
    });
    expect(result.outcome).toBe('done');
    expect(fetchGroupAnswers).toHaveBeenCalledWith(
      'SzGCaQt50ptrN3UD==vlTECLIpdmptk95D',
      expect.any(Array),
    );
    expect(prepare).not.toHaveBeenCalled();
    expect((doc.getElementById('in-1') as HTMLInputElement).value).toBe('graphene');
    expect((doc.getElementById('in-2') as HTMLInputElement).value).toBe('strength');
  });

  it('dynamically extends pure video timeout when duration loads asynchronously and finishes playback', async () => {
    const { win, doc } = createWindow(`
      <h2 id="sec-vid" data-lexical-node-anchor="sec-vid">Learning from industry experts</h2>
      <div data-lexical-node-type="insert-video" id="vid-wrap">
        <video id="vid-el" src="https://cdn.example.com/talk.mp4"></video>
      </div>
    `);
    const video = doc.getElementById('vid-el') as HTMLVideoElement;
    const clock = fakeClock();
    let duration = Number.NaN;
    let currentTime = 0;
    let ended = false;
    Object.defineProperty(video, 'duration', { get: () => duration, configurable: true });
    Object.defineProperty(video, 'currentTime', {
      get: () => currentTime,
      set: (v: number) => {
        currentTime = v;
      },
      configurable: true,
    });
    Object.defineProperty(video, 'ended', { get: () => ended, configurable: true });
    video.play = vi.fn(() => Promise.resolve()) as unknown as typeof video.play;
    video.pause = vi.fn() as unknown as typeof video.pause;

    const orchestrator = new TaskOrchestrator({
      config: config({ video_playback_rate: 2 }),
      win,
      sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        // 模拟 150 秒长视频在 2 倍速下 75 秒播完（超过旧版 60s 硬超时）
        const elapsedSec = clock.now() / 1000;
        if (elapsedSec >= 1) duration = 150;
        currentTime = Math.min(150, elapsedSec * 2);
        if (currentTime >= 150) ended = true;
      },
      now: clock.now,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'sec-vid'),
      mediaPollMs: 5000,
    });
    expect(result.outcome).toBe('done');
    expect(ended).toBe(true);
  });

  it('submits small in-class quiz without 答题卡 counter when all groups are answered in DOM', async () => {
    const { win, doc } = createWindow(
      '<div data-lexical-node-type="quiz-paper-link" id="quiz-link"><div class="coverContainer">Quiz</div></div>',
    );
    const quiz = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" id="mini-q1">
        <div data-question-id="mq1" data-ipublish-question-type="single_choice">
          <div class="editor-content">Pick A</div>
          <div class="strongListView"><span class="strongItem">A</span><div class="editor-content">Alpha</div></div>
          <div class="strongListView"><span class="strongItem">B</span><div class="editor-content">Beta</div></div>
        </div>
      </div>
      <span id="mini-submit">提交</span>
    `);
    for (const item of quiz.doc.querySelectorAll('.strongItem')) {
      item.addEventListener('click', () => item.classList.add('selected'));
    }
    let submitted = false;
    quiz.doc.getElementById('mini-submit')!.addEventListener('click', () => {
      submitted = true;
      const done = quiz.doc.createElement('div');
      done.textContent = '最终得分：100';
      quiz.doc.body.appendChild(done);
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'A' },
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
  });

  it('answers v3 discussion_group when publish button is rendered as a div', async () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="discussion_group" id="disc-div">
        <div data-question-id="qd-1" data-ipublish-question-type="discussion">
          <div class="editor-content">Discuss new materials.</div>
          <div class="answer_discussion-container__tv0hL">
            <div class="all">全部评论 (0条)</div>
            <div contenteditable="" class="comment-editor" role="textbox"></div>
            <div class="comment_publishBtn__abc">发布</div>
          </div>
        </div>
      </div>
    `);
    const editor = doc.querySelector('.comment-editor') as HTMLElement;
    const btn = doc.querySelector('.comment_publishBtn__abc') as HTMLElement;
    const countEl = doc.querySelector('.all') as HTMLElement;
    let published = '';
    btn.addEventListener('click', () => {
      published = editor.textContent ?? '';
      editor.textContent = '';
      countEl.textContent = '全部评论 (1条)';
    });
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      aiClient: { enabled: true, ask: async () => 'Graphene enables lighter and stronger aerospace structures.' },
      answerProvider: null,
      sleepFn: async () => undefined,
      now: () => Date.now(),
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(published).toContain('Graphene');
    expect(countEl.textContent).toBe('全部评论 (1条)');
  });
});
