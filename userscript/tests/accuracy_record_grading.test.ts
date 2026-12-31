import { afterEach, describe, expect, it } from 'vitest';

import { parseBankedAnswer } from '../src/core/answerParser';
import {
  AccuracyController,
  applyToBlankList,
  applyToItems,
  effectiveScoreThreshold,
  mutateWord,
  normalizeTrueFalse,
  parseTargetAccuracy,
  perturbFreeText,
  type AccuracyRng,
} from '../src/core/accuracyControl';
import {
  isFollowAloudQuestion,
  normalizeSkipRecordMode,
  SKIP_RECORD_LABELS,
  SKIP_RECORD_MODES,
  shouldSkipPublishGroupFast,
  shouldSkipRecordQuestion,
} from '../src/core/recordSkip';
import {
  aggregateLeafChildren,
  assignTaskRecords,
  assignTaskScoring,
  buildGradingIndex,
  buildRecordIndex,
  buildUnitNames,
  cleanText,
  fetchUnitGradingRecords,
  findUnlinkedStudyRecords,
  formatUnlinkedStudyRecordWarnings,
  gradingText,
  pathParts,
  scoreText,
  selectableTask,
  taskGradingKey,
  taskScoring,
} from '../src/core/taskGrading';
import { logLevel, Logger } from '../src/core/logger';
import {
  CONFIG_STORAGE_KEY,
  DEFAULT_CONFIG,
  exportConfigJson,
  importConfigJson,
  isAiConfigured,
  loadConfig,
  saveConfig,
  validateConfig,
} from '../src/core/config';
import { resetGmMemoryForTest, setGmAdapterForTest } from '../src/core/gm';
import { clamp, collapseSpaces, sleep, stripInvisible, truthy } from '../src/core/py';
import { QuestionType, type CatalogTask, type Question, type UnitInfo } from '../src/types/models';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

function fixedRng(sequence: number[] = [0]): AccuracyRng {
  let index = 0;
  const next = () => sequence[Math.min(index++, sequence.length - 1)] ?? 0;
  return {
    next,
    pick<T>(values: readonly T[]): T {
      return values[Math.floor(next() * values.length)];
    },
    sampleRange(n: number, k: number): number[] {
      return Array.from({ length: Math.min(Math.max(k, 0), n) }, (_, position) => position);
    },
  };
}

function question(partial: Partial<Question> & { q_type: QuestionType | string }): Question {
  return { number: 1, text: '', ...partial };
}

function leaf(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { role: 'task', name, ...extra };
}

function unit(tree: unknown[]): UnitInfo {
  return {
    unit_id: 'u1',
    tree: [{ nodeId: 'u1', role: 'unit', name: 'Unit 1', children: tree } as never],
  };
}

function task(partial: Partial<CatalogTask>): CatalogTask {
  return {
    l1_idx: 0,
    l2_idx: -1,
    l1_title: '',
    l2_title: '',
    display: '',
    is_l2: false,
    is_compulsory: true,
    section: '',
    status: 'unknown',
    ...partial,
  };
}

// --------------------------------------------------------------------------- //
// target accuracy / threshold
// --------------------------------------------------------------------------- //

describe('parseTargetAccuracy', () => {
  it('parses numbers, ranges, percentages and en/em dashes', () => {
    expect(parseTargetAccuracy(null)).toEqual([100, 100, '100']);
    expect(parseTargetAccuracy('')).toEqual([100, 100, '100']);
    expect(parseTargetAccuracy('   ')).toEqual([100, 100, '100']);
    expect(parseTargetAccuracy(85)).toEqual([85, 85, '85']);
    expect(parseTargetAccuracy('85%')).toEqual([85, 85, '85']);
    expect(parseTargetAccuracy('80-90')).toEqual([80, 90, '80-90']);
    expect(parseTargetAccuracy('75% ~ 85.5%')).toEqual([75, 85.5, '75-85.5']);
    expect(parseTargetAccuracy('80–90')).toEqual([80, 90, '80-90']);
    expect(parseTargetAccuracy('80—90')).toEqual([80, 90, '80-90']);
    expect(parseTargetAccuracy(0)).toEqual([0, 0, '0']);
    expect(parseTargetAccuracy(85.126)).toEqual([85.13, 85.13, '85.13']);
  });

  it('rejects booleans, out-of-range and malformed input', () => {
    const bad = [-1, 101, '120', '90-80', 'abc', true, false, '80-90-95'];
    for (const value of bad) {
      expect(() => parseTargetAccuracy(value)).toThrow();
    }
    expect(() => parseTargetAccuracy('120')).toThrow('目标正确率区间需满足 0 ≤ 下限 ≤ 上限 ≤ 100');
    expect(() => parseTargetAccuracy('90-80')).toThrow('目标正确率区间需满足 0 ≤ 下限 ≤ 上限 ≤ 100');
  });
});

describe('AccuracyController', () => {
  it('computes the effective score threshold', () => {
    const target: [number, number] = [80, 90];
    expect(
      effectiveScoreThreshold(80, target, {
        isRecordOrSubjective: false,
        recordScoreThreshold: 70,
      }),
    ).toBe(70);
    expect(
      effectiveScoreThreshold(80, [100, 100], {
        isRecordOrSubjective: false,
        recordScoreThreshold: 70,
      }),
    ).toBe(80);
    expect(
      effectiveScoreThreshold(60, target, {
        isRecordOrSubjective: false,
        recordScoreThreshold: 70,
      }),
    ).toBe(60);
    expect(
      effectiveScoreThreshold(80, target, {
        isRecordOrSubjective: true,
        recordScoreThreshold: 70,
      }),
    ).toBe(70);
    expect(
      effectiveScoreThreshold(80, [5, 20], {
        isRecordOrSubjective: false,
        recordScoreThreshold: 70,
      }),
    ).toBe(0);
  });

  it('exposes enabled/range/label with an en dash for ranges', () => {
    expect(new AccuracyController().enabled).toBe(false);
    expect(new AccuracyController(80, 90).enabled).toBe(true);
    expect(new AccuracyController(80, 90).label).toBe('80–90%');
    expect(new AccuracyController(85, 85).label).toBe('85%');
    expect(AccuracyController.fromConfigValue('75-85').targetRange).toEqual([75, 85]);
  });

  it('enforces the 60% submit floor exactly like Python', () => {
    const controller = new AccuracyController(60, 60, fixedRng([0]));
    const expected = new Map<number, number>([
      [2, 0],
      [3, 1],
      [4, 1],
      [5, 2],
      [6, 2],
      [7, 2],
      [10, 4],
    ]);
    for (const [total, wrong] of expected) {
      const [set] = controller.planWrongIndices(total, { enforceSubmitFloor: true });
      expect(set.size).toBe(wrong);
    }
    // floor 分支不累计 debt
    expect(controller.debt).toBe(0);
  });

  it('accumulates and clamps debt outside the submit-floor branch', () => {
    const controller = new AccuracyController(50, 50, fixedRng([0]));
    const [first] = controller.planWrongIndices(1);
    expect(first.size).toBe(0); // round(0.5) === 0 (banker's)
    expect(controller.debt).toBeCloseTo(0.5, 10);
    const [second] = controller.planWrongIndices(1);
    expect(second.size).toBe(1); // 0.5 + 0.5 = 1.0
    expect(controller.debt).toBe(0);
    controller.reset();
    expect(controller.debt).toBe(0);
  });

  it('applyToBlankList perturbs hints/numeric answers differently', () => {
    const controller = new AccuracyController(0, 0, fixedRng([0]));
    const [values, changed] = applyToBlankList(controller, ['improve', '1998', ''], {
      hints: ['im', ''],
    });
    expect(changed).toBe(2);
    expect(values[0].startsWith('im')).toBe(true);
    expect(values[0]).not.toBe('improve');
    expect(values[1]).toBe('1999');
    expect(values[2]).toBe('');
  });

  it('perturbFreeText and mutateWord behave deterministically', () => {
    expect(perturbFreeText('1998', '', fixedRng([0]))).toBe('1999');
    expect(perturbFreeText('25%', '', fixedRng([0]))).toBe('26%');
    expect(perturbFreeText('improgress', 'im', fixedRng([0]))).toMatch(/^im/);
    expect(perturbFreeText('cats', '', fixedRng([0]))).toBe('ctas');
    expect(mutateWord('port', fixedRng([0]))).toBe('prot');
    expect(mutateWord('cat', fixedRng([0]))).toBe('cet');
    expect(mutateWord('e', fixedRng([0]))).toBe('a');
  });

  it('applyToItems handles every objective type', () => {
    const controller = new AccuracyController(0, 0, fixedRng([0]));
    const single = question({
      q_type: QuestionType.SINGLE_CHOICE,
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
        { letter: 'C', text: 'c' },
        { letter: 'D', text: 'd' },
      ],
    });
    const [singleOut, singleChanged] = applyToItems(controller, [[single, 'A']]);
    expect(singleChanged).toBe(1);
    expect(singleOut[0]).not.toBe('A');
    expect('BCD').toContain(singleOut[0]);

    const tf = question({ q_type: QuestionType.TRUE_FALSE });
    expect(applyToItems(controller, [[tf, 'T']])).toEqual([['F'], 1]);

    const multiple = question({
      q_type: QuestionType.MULTIPLE_CHOICE,
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
        { letter: 'C', text: 'c' },
        { letter: 'D', text: 'd' },
      ],
    });
    const [multiOut, multiChanged] = applyToItems(controller, [[multiple, 'AC']]);
    expect(multiChanged).toBe(1);
    expect(multiOut[0]).not.toBe('AC');
    expect([...multiOut[0]].every((letter) => 'ABCD'.includes(letter))).toBe(true);

    const sorting = question({
      q_type: QuestionType.SORTING,
      options: ['A', 'B', 'C', 'D'].map((letter) => ({ letter, text: letter })),
    });
    const [sortOut, sortChanged] = applyToItems(controller, [[sorting, 'A B C D']]);
    expect(sortChanged).toBe(1);
    expect(sortOut[0]).not.toBe('A B C D');
    expect([...sortOut[0].split(' ')].sort()).toEqual(['A', 'B', 'C', 'D']);

    const matching = question({
      q_type: QuestionType.MATCHING,
      inputs: [null, null],
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
      ],
    });
    const [matchOut, matchChanged] = applyToItems(controller, [[matching, '1.A 2.B']]);
    expect(matchChanged).toBe(2);
    expect(matchOut[0]).toBe('1.B 2.A');

    const paragraph = question({
      q_type: QuestionType.PARAGRAPH_MATCH,
      inputs: [null, null],
      banked_options: ['H', 'N'],
    });
    const [paraOut, paraChanged] = applyToItems(controller, [[paragraph, '1.H 2.N']]);
    expect(paraChanged).toBe(2);
    expect(paraOut[0]).toBe('1.N 2.H');

    const link = question({
      q_type: QuestionType.LINK_MATCH,
      link_items: [
        { side: 'right', text: 'p1' },
        { side: 'right', text: 'p2' },
        { side: 'right', text: 'p3' },
        { side: 'left', text: 'o1' },
        { side: 'left', text: 'o2' },
        { side: 'left', text: 'o3' },
      ],
    });
    const [linkOut, linkChanged] = applyToItems(controller, [[link, '1.A 2.B 3.C']]);
    expect(linkChanged).toBe(3);
    expect(linkOut[0]).not.toBe('1.A 2.B 3.C');
    expect(linkOut[0].match(/[ABC]/g)?.sort()).toEqual(['A', 'B', 'C']);

    const dropdown = question({
      q_type: QuestionType.DROPDOWN_SELECT,
      banked_blanks: [
        { options: ['apple', 'banana'] },
        { options: ['run', 'walk'] },
      ],
      banked_options: ['apple', 'banana', 'run', 'walk'],
    });
    const [dropOut, dropChanged] = applyToItems(controller, [[dropdown, '1.apple 2.run']]);
    expect(dropChanged).toBe(2);
    expect(dropOut[0]).toBe('1.banana 2.walk');

    const banked = question({
      q_type: QuestionType.BANKED_CLOZE,
      banked_blanks: [{}, {}],
      banked_options: ['alpha', 'beta'],
      blank_count: 2,
    });
    const [bankOut, bankChanged] = applyToItems(controller, [[banked, '1.alpha 2.beta']]);
    expect(bankChanged).toBe(2);
    expect(bankOut[0]).toBe('1.beta 2.alpha');

    const fill = question({
      q_type: QuestionType.FILL_IN,
      inputs: [null],
      banked_blanks: [{ hint: 'im' }],
    });
    const [fillOut, fillChanged] = applyToItems(controller, [[fill, '1.import']]);
    expect(fillChanged).toBe(1);
    expect(fillOut[0].startsWith('1.im')).toBe(true);
  });

  it('perturbs MATCHING letters from banked_options when options is empty', () => {
    // P2-10：`options` 为空时必须真的回退到 `banked_options`（旧写法 `[] || []` 永远不生效）
    const controller = new AccuracyController(0, 0, fixedRng([0]));
    const matching = question({
      q_type: QuestionType.MATCHING,
      inputs: [null, null],
      banked_options: ['A', 'B'],
    });
    const [out, changed] = applyToItems(controller, [[matching, '1.A 2.B']]);
    expect(changed).toBe(2);
    expect(out[0]).toBe('1.B 2.A');
  });

  it('never perturbs TEXT or evaluation questions', () => {
    const controller = new AccuracyController(0, 0, fixedRng([0]));
    const text = question({ q_type: QuestionType.TEXT, inputs: [null, null] });
    expect(applyToItems(controller, [[text, '1.foo 2.bar']])).toEqual([['1.foo 2.bar'], 0]);

    const evaluation = question({
      q_type: QuestionType.SINGLE_CHOICE,
      is_evaluation: true,
      options: [
        { letter: 'A', text: 'a' },
        { letter: 'B', text: 'b' },
      ],
    });
    expect(applyToItems(controller, [[evaluation, 'A']])).toEqual([['A'], 0]);
  });

  it('preserves space before digit-leading fill answers after accuracy control', () => {
    const controller = new AccuracyController(75, 75, fixedRng([0]));
    const fill = question({
      q_type: QuestionType.FILL_IN,
      inputs: [null, null, null, null],
      banked_blanks: [{}, {}, {}, {}],
    });
    const [out, changed] = applyToItems(controller, [[fill, '1. 42 2. 60% 3. 08:30 4. 3.14']]);
    expect(changed).toBe(1);
    const parsed = parseBankedAnswer(out[0], 4);
    expect(parsed[0]).not.toBe('42');
    expect(parsed[0].length).toBeGreaterThan(0);
    expect(parsed.slice(1)).toEqual(['60%', '08:30', '3.14']);
  });
});

describe('normalizeTrueFalse', () => {
  it('covers the documented Chinese/English forms', () => {
    expect(normalizeTrueFalse('T')).toBe('T');
    expect(normalizeTrueFalse('True')).toBe('T');
    expect(normalizeTrueFalse('正确')).toBe('T');
    expect(normalizeTrueFalse('F')).toBe('F');
    expect(normalizeTrueFalse('False')).toBe('F');
    expect(normalizeTrueFalse('不正确')).toBe('F');
    expect(normalizeTrueFalse('NOT TRUE')).toBe('F');
    expect(normalizeTrueFalse('错误')).toBe('F');
    expect(normalizeTrueFalse('答案：正确')).toBe('T');
    expect(normalizeTrueFalse('1. F')).toBe('F');
    expect(normalizeTrueFalse('')).toBe('');
    expect(normalizeTrueFalse('unknown')).toBe('');
  });
});

// --------------------------------------------------------------------------- //
// record skip
// --------------------------------------------------------------------------- //

describe('record skip policy', () => {
  const record = (items: Array<Record<string, unknown>>) =>
    question({ q_type: QuestionType.RECORD, record_items: items as never });

  it('normalizes modes and exposes labels', () => {
    expect(SKIP_RECORD_MODES).toEqual(['off', 'follow_aloud', 'all']);
    expect(SKIP_RECORD_LABELS.off).toBe('不跳过（正常作答）');
    expect(normalizeSkipRecordMode(undefined)).toBe('off');
    expect(normalizeSkipRecordMode(null)).toBe('off');
    expect(normalizeSkipRecordMode(true)).toBe('all');
    expect(normalizeSkipRecordMode(false)).toBe('off');
    expect(normalizeSkipRecordMode(' ALL ')).toBe('all');
    expect(() => normalizeSkipRecordMode('bogus')).toThrow(
      'skip_record_mode 必须是 off、follow_aloud 或 all',
    );
  });

  it('detects follow-aloud vs free speaking', () => {
    expect(isFollowAloudQuestion(question({ q_type: QuestionType.ORAL_ALOUD }))).toBe(true);
    expect(isFollowAloudQuestion(question({ q_type: QuestionType.SINGLE_CHOICE }))).toBe(false);
    expect(isFollowAloudQuestion(record([]))).toBe(false);
    expect(isFollowAloudQuestion(record([{ vocab: true, url: 'x' }]))).toBe(true);
    expect(isFollowAloudQuestion(record([{ role_play: true }]))).toBe(true);
    expect(isFollowAloudQuestion(record([{ group_type: 'vocabulary_group' }]))).toBe(true);
    expect(
      isFollowAloudQuestion(record([{ group_type: 'oral_personal_state_group', url: 'a.mp3' }])),
    ).toBe(true);
    expect(
      isFollowAloudQuestion(record([{ group_type: 'oral_personal_state_group', url: '' }])),
    ).toBe(false);
    expect(
      isFollowAloudQuestion(question({ q_type: QuestionType.RECORD, record_items: [], needs_speech_script: true })),
    ).toBe(false);
    expect(
      isFollowAloudQuestion(
        question({
          q_type: QuestionType.RECORD,
          record_items: [{ text: 'say this' }],
          needs_speech_script: false,
        }),
      ),
    ).toBe(true);
    expect(isFollowAloudQuestion(record([{ url: '', text: '' }]))).toBe(false);
    expect(isFollowAloudQuestion(record([{ url: 'a.mp3', text: '' }]))).toBe(true);
  });

  it('shouldSkipRecordQuestion and the v3 fast path', () => {
    const free = record([{ group_type: 'oral_personal_state_group', url: '' }]);
    const follow = record([{ vocab: true }]);
    expect(shouldSkipRecordQuestion(free, 'off')).toBe(false);
    expect(shouldSkipRecordQuestion(free, 'follow_aloud')).toBe(false);
    expect(shouldSkipRecordQuestion(free, 'all')).toBe(true);
    expect(shouldSkipRecordQuestion(follow, 'follow_aloud')).toBe(true);
    expect(shouldSkipRecordQuestion(question({ q_type: QuestionType.SINGLE_CHOICE }), 'all')).toBe(false);

    expect(shouldSkipPublishGroupFast('vocabulary_group', 'follow_aloud')).toBe(true);
    expect(shouldSkipPublishGroupFast('oral_personal_state_group', 'follow_aloud')).toBeNull();
    expect(shouldSkipPublishGroupFast('oral_personal_state_group', 'all')).toBe(true);
    expect(shouldSkipPublishGroupFast('vocabulary_group', 'off')).toBe(false);
    expect(shouldSkipPublishGroupFast('x', 'off')).toBe(false);
  });
});

// --------------------------------------------------------------------------- //
// task grading
// --------------------------------------------------------------------------- //

describe('task grading', () => {
  it('normalizes text/path helpers', () => {
    expect(pathParts(' Unit 1 / Reading ')).toEqual(['unit 1', 'reading']);
    expect(pathParts('')).toEqual([]);
  });

  it('rounds leaf score to 1 decimal and keeps progress', () => {
    const units = [unit([leaf('Quiz 1', { scoreTaskFlag: true, score: 85.46, finishProgress: 100 })])];
    const index = buildRecordIndex(units);
    expect(index.get(taskGradingKey('u1', '', 'Quiz 1'))).toEqual({
      scored: true,
      score: 85.5,
      progress: 100,
    });
  });

  it('aggregates weighted containers and progress averages', () => {
    const units = [
      unit([
        {
          role: 'node',
          name: 'Part1',
          children: [
            leaf('A', { scoreTaskFlag: true, score: 100, taskQuesTotalScore: 3, finishProgress: 100 }),
            leaf('B', { scoreTaskFlag: true, score: 60, taskQuesTotalScore: 1, finishProgress: 50 }),
          ],
        },
      ]),
    ];
    const index = buildRecordIndex(units);
    expect(index.get(taskGradingKey('u1', '', 'Part1'))).toEqual({
      scored: true,
      score: 90,
      progress: 75,
    });
  });

  it('handles ungraded containers and zero progress', () => {
    const record = aggregateLeafChildren([
      leaf('A', { scoreTaskFlag: false, score: 80, finishProgress: 0 }),
      leaf('B', { scoreTaskFlag: false, score: 80, finishProgress: 0 }),
    ]);
    expect(record).toEqual({ scored: false, score: 80, progress: 0 });
    expect(buildGradingIndex([unit([{ role: 'node', name: 'Part', children: [leaf('A', { scoreTaskFlag: false })] }])]).get(
      taskGradingKey('u1', '', 'Part'),
    )).toBe(false);
  });

  it('marks duplicate same-name leaves as ambiguous (null)', () => {
    const units = [unit([leaf('Dup', { scoreTaskFlag: true }), leaf('Dup', { scoreTaskFlag: false })])];
    const index = buildRecordIndex(units);
    expect(index.get(taskGradingKey('u1', '', 'Dup'))).toBeNull();
  });

  it('normalizes unit names from the unit root', () => {
    const units: UnitInfo[] = [
      {
        unit_id: 'u1',
        tree: [
          {
            nodeId: 'u1',
            role: 'unit',
            name: '  Unit   2  \n  Culture  ',
            children: [],
          },
        ],
      },
    ];
    expect(buildUnitNames(units).get('u1')).toBe('Unit 2 Culture');
  });

  it('assigns records and upgrades placeholder statuses', () => {
    const units = [
      unit([
        leaf('Quiz 1', { scoreTaskFlag: true, score: 90, finishProgress: 100 }),
        leaf('Quiz 2', { scoreTaskFlag: false, score: 50, finishProgress: 50 }),
        leaf('Quiz 3', { scoreTaskFlag: true, score: 70, finishProgress: 100 }),
      ]),
    ];
    const index = buildRecordIndex(units);
    const tasks = [
      task({ _unit_id: 'u1', l1_title: 'Quiz 1', status: 'unknown', status_text: '已锁定' }),
      task({ _unit_id: 'u1', l1_title: 'Quiz 2', status: 'unknown', status_text: '加载中...' }),
      task({ _unit_id: 'u1', l1_title: 'Quiz 3', status: 'unknown', status_text: '已学完' }),
    ];
    assignTaskRecords(tasks, index);
    expect(tasks[0]).toMatchObject({ is_scored: true, score: 90, progress: 100, status: 'done', status_text: '已完成' });
    expect(tasks[1]).toMatchObject({ is_scored: false, score: 50, progress: 50, status: 'doing', status_text: '进行中' });
    expect(tasks[2]).toMatchObject({ status: 'done', status_text: '已学完' });
  });

  it('leaves duplicate task keys unassigned and supports scoring-only assignment', () => {
    const units = [unit([leaf('Quiz 1', { scoreTaskFlag: true, score: 90, finishProgress: 100 })])];
    const index = buildRecordIndex(units);
    const tasks = [
      task({ _unit_id: 'u1', l1_title: 'Quiz 1', section: 'Reading' }),
      task({ _unit_id: 'u1', l1_title: 'Quiz 1', section: 'Reading' }),
    ];
    assignTaskRecords(tasks, index);
    tasks.forEach((item) => {
      expect(item.is_scored).toBeNull();
      expect(item.score).toBeNull();
      expect(item.progress).toBeNull();
    });

    const scoringIndex = buildGradingIndex(units);
    const single = [task({ _unit_id: 'u1', l1_title: 'Quiz 1' })];
    assignTaskScoring(single, scoringIndex);
    expect(single[0].is_scored).toBe(true);
    expect(single[0].score).toBeUndefined();
  });

  it('formats scores/grading and supports taskScoring', () => {
    expect(scoreText(80)).toBe('80');
    expect(scoreText(85.5)).toBe('85.5');
    expect(scoreText(85.46)).toBe('85.46');
    expect(scoreText(null)).toBe('');
    expect(scoreText('80')).toBe('');
    expect(gradingText(true)).toBe('计分');
    expect(gradingText(false)).toBe('不计分');
    expect(gradingText(null)).toBe('计分未知');
    expect(selectableTask({ is_scored: false }, false)).toBe(true);
    expect(selectableTask({ is_scored: false }, true)).toBe(false);
    expect(selectableTask({ is_scored: null }, true)).toBe(true);
    expect(selectableTask({ is_scored: true }, true)).toBe(true);
    const scoring = new Map([[taskGradingKey('u1', 'Reading', 'Quiz 1'), true]]);
    expect(taskScoring(scoring, 'u1', 'Reading', 'Quiz 1')).toBe(true);
    expect(taskScoring(scoring, 'u1', 'Writing', 'Quiz 1')).toBeUndefined();
  });

  it('finds unlinked incomplete compulsory/scored study records without false positives (#87)', () => {
    const units: UnitInfo[] = [
      {
        unit_id: 'u3',
        tree: [
          {
            nodeId: 'u3',
            role: 'unit',
            name: 'Unit 3',
            children: [
              {
                role: 'node',
                name: 'Linked Row',
                children: [leaf('Sub Leaf', { scoreTaskFlag: true, finishProgress: 0 })],
              },
              {
                role: 'section',
                name: '词汇学练',
                children: [
                  leaf('Viewing through the lens', { scoreTaskFlag: true, finishProgress: 0 }),
                  leaf('Reading 1-1', { required: true, finishProgress: 50 }),
                  leaf('Reading 1-2', { scoreTaskFlag: true, finishProgress: 100 }),
                  leaf('Optional Vocab', { scoreTaskFlag: false, finishProgress: 0 }),
                ],
              },
            ],
          },
        ],
      },
      {
        unit_id: 'u4',
        tree: [
          {
            nodeId: 'u4',
            role: 'unit',
            name: 'Unit 4',
            children: [leaf('Unscanned Leaf', { scoreTaskFlag: true, finishProgress: 0 })],
          },
        ],
      },
    ];
    const tasks = [task({ _unit_id: 'u3', unit_label: 'Unit 3', section: '', l1_title: 'Linked Row' })];
    const groups = findUnlinkedStudyRecords(units, tasks);
    expect(groups).toEqual([
      {
        unit_id: 'u3',
        unit_name: 'Unit 3',
        module: '词汇学练',
        count: 2,
        items: ['Viewing through the lens', 'Reading 1-1'],
      },
    ]);
    const warnings = formatUnlinkedStudyRecordWarnings(groups);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      '[警告] Unit 3 学习记录中有 2 项「词汇学练」必修/计分任务未完成（Viewing through the lens、Reading 1-1）',
    );
  });
});

// --------------------------------------------------------------------------- //
// logger
// --------------------------------------------------------------------------- //

describe('logLevel & Logger', () => {
  it('classifies messages per §6.1', () => {
    expect(logLevel('任务执行失败：超时')).toBe('error');
    expect(logLevel('Unhandled Exception occurred')).toBe('error');
    expect(logLevel('请求超时，正在重试')).toBe('warning');
    expect(logLevel('词汇跟读 [1/10] apple 首次失败，重试一次...')).toBe('warning');
    expect(logLevel('URL 直连识别失败（400），回退本地抽音轨')).toBe('warning');
    expect(logLevel('[DEBUG] TTS 请求：url=http://localhost')).toBe('debug');
    expect(logLevel('未检测到提交按钮')).toBe('warning');
    expect(logLevel('任务已完成')).toBe('success');
    expect(logLevel('正在读取页面内容')).toBe('info');
  });

  it('keeps at most maxEntries entries and filters separators', () => {
    const logger = new Logger({ maxEntries: 3 });
    logger.info('one');
    logger.info('---');
    logger.info('=====');
    logger.info('two');
    logger.info('three');
    logger.info('four');
    expect(logger.entries.map((entry) => entry.message)).toEqual(['two', 'three', 'four']);
    expect(logger.entries.map((entry) => entry.id)).toEqual([2, 3, 4]);
    expect(logger.entries[0].time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('redacts configured secrets and honors debug mode', () => {
    const logger = new Logger({
      config: {
        api_key: 'secret-key',
        token_full: 'token-secret',
        stt_api_key: 'stt-secret',
        tts_api_key: 'tts-secret',
        debug_mode: true,
      },
    });
    const entry = logger.info('api=secret-key token=token-secret stt=stt-secret tts=tts-secret');
    expect(entry?.message).toBe('api=•••• token=•••• stt=•••• tts=••••');
    expect(logger.debug('调试信息')?.level).toBe('debug');

    const quiet = new Logger();
    expect(quiet.debug('调试信息')).toBeNull();
    quiet.setConfig({ debug_mode: true, api_key: 'abc' });
    expect(quiet.debug('abc')).not.toBeNull();
  });

  it('redacts all configured secret fields and preserves extra secrets across config updates', () => {
    const logger = new Logger({
      secrets: ['extra-runtime-secret'],
      config: {
        answer_api_secret: 'answer-secret-123',
        stt_tencent_secret_id: 'tencent-secret-id-123',
        stt_tencent_secret_key: 'tencent-secret-key-123',
      },
    });
    const first = logger.info(
      'answer=answer-secret-123 id=tencent-secret-id-123 key=tencent-secret-key-123 extra=extra-runtime-secret',
    );
    expect(first?.message).toBe('answer=•••• id=•••• key=•••• extra=••••');

    logger.setConfig({
      answer_api_secret: 'answer-secret-next',
      stt_tencent_secret_id: 'tencent-secret-id-next',
    });
    const second = logger.info(
      'answer=answer-secret-next id=tencent-secret-id-next extra=extra-runtime-secret',
    );
    expect(second?.message).toBe('answer=•••• id=•••• extra=••••');
  });

  it('notifies subscribers and unsubscribes safely', () => {
    const logger = new Logger();
    const seen: string[] = [];
    const unsubscribe = logger.subscribe((entry) => seen.push(entry.message));
    logger.info('a');
    unsubscribe();
    logger.info('b');
    expect(seen).toEqual(['a']);
    expect(logger.snapshot()).toHaveLength(2);
    logger.clear();
    expect(logger.size).toBe(0);
  });
});

describe('py helpers', () => {
  it('clamps, strips invisible chars and collapses whitespace', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-1, 0, 3)).toBe(0);
    expect(clamp(Number.NaN, 0, 3)).toBe(0);
    expect(stripInvisible(`a${String.fromCharCode(0x200b)}b${String.fromCharCode(0)}c`)).toBe('abc');
    expect(collapseSpaces(`  a${String.fromCharCode(10)}${String.fromCharCode(9)} b  `)).toBe('a b');
  });

  it('implements the _truthy contract', () => {
    expect(truthy(null)).toBe(true);
    expect(truthy(undefined, false)).toBe(false);
    expect(truthy('none')).toBe(true);
    expect(truthy('none', false)).toBe(false);
    expect(truthy('NULL', false)).toBe(false);
    expect(truthy('')).toBe(true);
    expect(truthy('', false)).toBe(false);
    expect(truthy(true)).toBe(true);
    expect(truthy(false, true)).toBe(false);
    expect(truthy(1)).toBe(true);
    expect(truthy(0, true)).toBe(false);
    for (const value of ['0', 'false', 'NO', 'off', 'disabled', 'disable']) {
      expect(truthy(value, true)).toBe(false);
    }
    expect(truthy('yes', false)).toBe(true);
  });

  it('sleep resolves and rejects promptly on abort', async () => {
    await expect(sleep(1)).resolves.toBeUndefined();
    const controller = new AbortController();
    const pending = sleep(1000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    const already = new AbortController();
    already.abort();
    await expect(sleep(1, already.signal)).rejects.toBeDefined();
  });
});

describe('fetchUnitGradingRecords', () => {
  it('returns failed counts when origin or resource is invalid', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    expect(await fetchUnitGradingRecords('123', ['u1', 'u2'], { fetchImpl, origin: 'https://x' })).toEqual({
      units: [],
      failed: 2,
    });
    expect(await fetchUnitGradingRecords('abc', ['u1'], { fetchImpl, origin: 'https://ucloud.unipus.cn' })).toEqual({
      units: [],
      failed: 1,
    });
    expect(calls).toBe(0);
  });

  it('reads the JWT from storage and returns per-unit trees', async () => {
    const storage = {
      getItem: (key: string) => (key === '__token' ? JSON.stringify({ jwt: 'JWT' }) : null),
    } as unknown as Storage;
    const calls: Array<{ url: string; auth?: string }> = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, auth: headers.Authorization });
      if (url.includes('/api/account/user/info')) {
        return {
          ok: true,
          json: async () => ({ code: 1, value: { userInfo: { appUserId: 'app', ssoId: 'sso' } } }),
        } as Response;
      }
      return { ok: true, json: async () => ({ code: 1, value: { list: [{ role: 'unit', name: 'U' }] } }) } as Response;
    }) as unknown as typeof fetch;

    const result = await fetchUnitGradingRecords('123', ['u1', 'u2'], {
      fetchImpl,
      origin: 'https://ucloud.unipus.cn',
      storage,
    });
    expect(result.failed).toBe(0);
    expect(result.units).toHaveLength(2);
    expect(result.units[0].tree).toEqual([{ role: 'unit', name: 'U' }]);
    expect(calls[0].auth).toBe('JWT');
    expect(calls[1].url).toContain('nodeId=u1');
    expect(calls[1].url).toContain('appUserId=app');
  });

  it('also works on the uai.unipus.cn origin', async () => {
    const storage = {
      getItem: (key: string) => (key === '__token' ? JSON.stringify({ jwt: 'JWT' }) : null),
    } as unknown as Storage;
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/account/user/info')) {
        return {
          ok: true,
          json: async () => ({ code: 1, value: { userInfo: { appUserId: 'app', ssoId: 'sso' } } }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({ code: 1, value: { list: [{ role: 'unit', name: 'U' }] } }),
      } as Response;
    }) as unknown as typeof fetch;

    const result = await fetchUnitGradingRecords('123', ['u1'], {
      fetchImpl,
      origin: 'https://uai.unipus.cn',
      storage,
    });
    expect(result.failed).toBe(0);
    expect(result.units).toHaveLength(1);
    expect(result.units[0].tree).toEqual([{ role: 'unit', name: 'U' }]);
  });

  it('turns unit-level and account-level failures into failed counts', async () => {
    const storage = { getItem: () => null } as unknown as Storage;
    const unitFail = (async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/account/user/info')) {
        return { ok: true, json: async () => ({ code: 1, value: { userInfo: { appUserId: 'a', ssoId: 's' } } }) } as Response;
      }
      if (url.includes('nodeId=u2')) return { ok: false, json: async () => ({}) } as Response;
      return { ok: true, json: async () => ({ code: 1, value: { list: [] } }) } as Response;
    }) as unknown as typeof fetch;
    const result = await fetchUnitGradingRecords('123', ['u1', 'u2'], {
      fetchImpl: unitFail,
      origin: 'https://ucloud.unipus.cn',
      storage,
    });
    expect(result.units).toHaveLength(1);
    expect(result.failed).toBe(1);

    const accountFail = (async () => ({ ok: false, json: async () => ({}) }) as Response) as unknown as typeof fetch;
    expect(
      await fetchUnitGradingRecords('123', ['u1', 'u2'], {
        fetchImpl: accountFail,
        origin: 'https://ucloud.unipus.cn',
        storage,
      }),
    ).toEqual({ units: [], failed: 2 });
  });
});

// --------------------------------------------------------------------------- //
// config
// --------------------------------------------------------------------------- //

describe('config', () => {
  afterEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
  });

  it('has the documented defaults', () => {
    expect(DEFAULT_CONFIG).toMatchObject({
      max_tokens: 32768,
      temperature: 0.3,
      record_score_threshold: 70,
      score_threshold: 80,
      target_accuracy: '100',
      skip_record_mode: 'off',
      answer_api_enabled: true,
      answer_api_cache: true,
      answer_api_timeout: 30,
      stt_enabled: false,
      tts_engine: 'off',
      tts_model: 'tts-1',
      tts_voice: 'alloy',
      auto_submit: true,
      video_playback_rate: 2,
      exclude_ungraded: false,
      exclude_out_of_date: false,
      vocab_record_enabled: true,
    });
  });

  it('validates ranges, canonicalizes target accuracy and clamps timeout', () => {
    const config = validateConfig({
      target_accuracy: '80-90',
      answer_api_timeout: 500,
      skip_record_mode: true,
      video_playback_rate: 9,
      score_threshold: '85',
    });
    expect(config.target_accuracy).toBe('80-90');
    expect(config.answer_api_timeout).toBe(120);
    expect(config.skip_record_mode).toBe('all');
    expect(config.video_playback_rate).toBe(4);
    expect(config.score_threshold).toBe(85);
    expect(validateConfig({ vocab_record_enabled: false }).vocab_record_enabled).toBe(false);
    expect(validateConfig({ vocab_record_enabled: 'no' }).vocab_record_enabled).toBe(false);
    expect(validateConfig({}).vocab_record_enabled).toBe(true);

    expect(() => validateConfig({ score_threshold: 101 })).toThrow(
      'score_threshold 必须是 0–100 之间的分数',
    );
    expect(() => validateConfig({ record_score_threshold: -1 })).toThrow(
      'record_score_threshold 必须是 0–100 之间的分数',
    );
    expect(() => validateConfig({ skip_record_mode: 'bogus' })).toThrow(/skip_record_mode/);
    expect(() => validateConfig({ target_accuracy: true })).toThrow(/目标正确率/);
    expect(validateConfig({ answer_api_timeout: 1 }).answer_api_timeout).toBe(5);
    expect(validateConfig({ answer_api_timeout: 'bad' }).answer_api_timeout).toBe(30);
    expect(validateConfig({ tts_engine: 'bogus' }).tts_engine).toBe('off');
    // temperature 与其它数值字段一致钳制到 0–2，避免非法值落盘后设置页无法保存
    expect(validateConfig({ temperature: 5 }).temperature).toBe(2);
    expect(validateConfig({ temperature: -1 }).temperature).toBe(0);
    expect(validateConfig({ temperature: 0.7 }).temperature).toBe(0.7);
    expect(validateConfig({ temperature: 'bad' }).temperature).toBe(
      DEFAULT_CONFIG.temperature,
    );
  });

  it('routes storage through the injected GM adapter', () => {
    const map = new Map<string, unknown>();
    setGmAdapterForTest({
      getValue<T>(key: string, fallback: T): T {
        return map.has(key) ? (map.get(key) as T) : fallback;
      },
      setValue(key: string, value: unknown): void {
        map.set(key, value);
      },
      deleteValue(key: string): void {
        map.delete(key);
      },
      listValues(): string[] {
        return [...map.keys()];
      },
      registerMenuCommand(): unknown {
        return 1;
      },
      request() {
        return { abort: () => undefined };
      },
      pageWindow() {
        return null;
      },
    });
    const config = validateConfig({ api_key: 'k', base_url: 'https://api.test', model: 'm' });
    saveConfig(config);
    expect(map.get(CONFIG_STORAGE_KEY)).toEqual(config);
    expect(loadConfig()).toEqual(config);
  });

  it('detects AI configuration and round-trips save/load/import/export', () => {
    expect(isAiConfigured(DEFAULT_CONFIG)).toBe(false);
    expect(isAiConfigured({ api_key: 'k', base_url: ' https://x ', model: 'm' })).toBe(true);
    expect(isAiConfigured({ api_key: 'k', base_url: '  ', model: 'm' })).toBe(false);

    const config = validateConfig({ api_key: 'k', base_url: 'https://api.test/v1', model: 'm' });
    saveConfig(config);
    expect(loadConfig()).toEqual(config);

    const json = exportConfigJson(config);
    expect(importConfigJson(json)).toEqual(config);
    expect(() => importConfigJson('{bad')).toThrow('配置 JSON 解析失败');
    expect(loadConfig().max_tokens).toBe(32768);
  });
});
