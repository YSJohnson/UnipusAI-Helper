// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '../src/core/config';
import { PublishTaskScope } from '../src/browser/navigator';
import { TaskOrchestrator } from '../src/solvers/orchestrator';
import { PublishQuestionParser } from '../src/solvers/v3Parser';
import type { UserConfig } from '../src/types/models';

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

describe('v3 题组容器诊断与覆盖度', () => {
  it('区分属性缺失 / 空值 / 未知类型，并采集容器特征样例', () => {
    const { win, doc } = createWindow(`
      <div data-ipublish-question-group-type="single_choice_group" class="i-question_i-question-container" id="ok">
        <div data-question-id="q1"></div>
      </div>
      <div data-ipublish-question-group-type="" id="empty"></div>
      <div class="i-question_i-question-container" id="missing"></div>
      <div data-ipublish-question-group-type="mystery_group" class="mystery" id="unknown">
        <div class="strongListView"></div>
        <div data-question-id="q2">Mystery text</div>
      </div>
    `);
    const parser = new PublishQuestionParser({ win });
    const groups = parser.collectGroups(doc);
    expect(groups.map((group) => group.element.id)).toEqual(['ok', 'unknown']);
    expect(groups[1].kind).toBe('unknown');

    const diag = parser.last_group_diagnostics!;
    expect(diag.total_containers).toBe(4);
    expect(diag.attr_present).toBe(3);
    expect(diag.attr_empty).toBe(1);
    expect(diag.attr_missing).toBe(1);
    expect(diag.missing_group_type_count).toBe(2);
    expect(diag.group_type_unknown_count).toBe(1);
    expect(diag.unrecognized_containers.map((item) => item.reason)).toEqual([
      '属性为空',
      '未知值',
      '属性缺失',
    ]);
    const unknownSample = diag.unrecognized_containers.find((item) => item.type === 'mystery_group')!;
    expect(unknownSample).toMatchObject({
      class: 'mystery',
      has_options: true,
      reason: '未知值',
    });
    expect(unknownSample.text).toContain('Mystery text');
    expect(diag.type_distribution).toEqual({
      single_choice_group: 1,
      mystery_group: 1,
    });
    expect(diag.question_ids_by_type).toEqual({
      single_choice_group: 1,
      mystery_group: 1,
    });
    expect(diag.containers.map((item) => item.id)).toEqual(['ok', 'unknown']);
  });

  it('没有题组容器时用孤立 [data-question-id] 兜底告警', () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-question-id="orphan-1">Some question without container</div>
      </div>
    `);
    const parser = new PublishQuestionParser({ win });
    expect(parser.collectGroups(doc)).toEqual([]);
    const diag = parser.last_group_diagnostics!;
    expect(diag.total_containers).toBe(1);
    expect(diag.orphan_question_ids).toBe(1);
    expect(diag.missing_group_type_count).toBe(1);
    expect(diag.unrecognized_containers[0].reason).toContain('未找到题组容器');
  });

  it('正文渲染探针区分空骨架与已渲染内容', () => {
    const empty = createWindow('<div class="editor-content"></div>');
    const parser = new PublishQuestionParser({ win: empty.win });
    expect(parser.contentRendered(empty.doc)).toBe(false);

    const shortText = createWindow('<div class="editor-content">Loading</div>');
    expect(new PublishQuestionParser({ win: shortText.win }).contentRendered(shortText.doc)).toBe(
      false,
    );

    const rendered = createWindow(
      '<div class="editor-content"><p data-lexical-node-type="base-paragraph">Long enough reading content here.</p></div>',
    );
    expect(new PublishQuestionParser({ win: rendered.win }).contentRendered(rendered.doc)).toBe(
      true,
    );
  });

  it('纯正文已渲染且无题组时按正文任务完成', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <p data-lexical-node-type="base-paragraph">Pure reading content without any question group in the page.</p>
      </div>
    `);
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      answerProvider: null,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(logs.join('\n')).toContain('按正文/内容任务判定完成');
  });

  it('仅含正文/讨论题组（skip）时判定完成而不是误报失败', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <div data-ipublish-question-group-type="rich_text_read_group" id="g-read">
          <div class="editor-content">This is a long enough reading passage for a pure content task.</div>
        </div>
      </div>
    `);
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      answerProvider: null,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
    });
    expect(result.outcome).toBe('done');
    expect(logs.join('\n')).toContain('本任务仅含正文/讨论内容');
    expect(logs.join('\n')).toContain('[题组快照]');
    expect(logs.join('\n')).toContain('rich_text_read_group:1');
  });

  it('已知题组混有未识别容器时 fail-closed 返回 blocked_unrecognized', async () => {
    const { win, doc } = createWindow(
      choiceGroup +
        `<div class="i-question_i-question-container" id="untyped">
           <div data-question-id="u1">Unknown widget</div>
         </div>`,
    );
    for (const option of doc.querySelectorAll('#g-choice .answer_option')) {
      option.addEventListener('click', () => option.classList.add('selected'));
    }
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      aiClient: { enabled: true, ask: async () => 'A' },
      answerProvider: null,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope({}),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('blocked_unrecognized');
    expect(result.groups).toBe(1);
    expect(logs.join('\n')).toContain('类型无法识别');
    expect(logs.join('\n')).toContain('class=i-question_i-question-container');
  });

  it('页面有题组但当前任务范围 0 个且非纯正文/讨论时返回 blocked_scope', async () => {
    const { win, doc } = createWindow(`
      <div class="editor-content">
        <h3 id="task-a">Task A</h3>
        <p>Some reading content before the question group to keep the body rendered.</p>
        ${choiceGroup}
        <h3 id="task-b">Task B</h3>
        <p>Another reading section with enough text but no question group inside.</p>
      </div>
    `);
    const logs: string[] = [];
    const orchestrator = new TaskOrchestrator({
      config: config(),
      win,
      doc,
      answerProvider: null,
      log: (message) => logs.push(message),
      sleepFn: async () => undefined,
    });
    const result = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: PublishTaskScope.capture(doc, 'task-b'),
      autoSubmit: false,
    });
    expect(result.outcome).toBe('blocked_scope');
    expect(result.reason).toContain('当前任务范围内 0 个');
    expect(logs.join('\n')).toContain('[范围]');
  });
});
