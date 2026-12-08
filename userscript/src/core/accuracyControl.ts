/**
 * `unipus_helper/accuracy_control.py` 的 1:1 移植：目标正确率控分。
 *
 * 关键不变量：
 * - Python `round()` 是银行家舍入（统一走 `pythonRound`）；
 * - v3「60% 最低提交线」分支不累计 debt，v2 分支跨批次累计 ±1 debt；
 * - `TEXT` / `is_evaluation` 永远不扰动。
 */

import type { BlankItem, Question } from '../types/models';
import { questionAnswerCount, questionTypeName } from '../types/models';
import {
  parseBankedAnswer,
  parseChoiceLetters,
  parseLinkAnswer,
  parseParagraphLetters,
  parseSortingOrder,
} from './answerParser';
import { clamp, formatG, pythonRound, truncInt } from './py';

export const OBJECTIVE_TYPE_NAMES: ReadonlySet<string> = new Set([
  'SINGLE_CHOICE',
  'LISTENING_CHOICE',
  'VIDEO_CHOICE',
  'VOCABULARY_TEST',
  'MULTIPLE_CHOICE',
  'TRUE_FALSE',
  'SORTING',
  'MATCHING',
  'PARAGRAPH_MATCH',
  'LINK_MATCH',
  'DROPDOWN_SELECT',
  'BANKED_CLOZE',
  'FILL_IN',
  'LISTENING_FILL_IN',
]);

const RANGE_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*%?\s*(?:[-~–—]\s*(\d+(?:\.\d+)?)\s*%?)?\s*$/;

export interface AccuracyRng {
  next(): number;
  pick<T>(values: readonly T[]): T;
  /** `k` 个不重复的 `[0, n)` 下标。 */
  sampleRange(n: number, k: number): number[];
}

class DefaultAccuracyRng implements AccuracyRng {
  next(): number {
    return Math.random();
  }

  pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.next() * values.length)];
  }

  sampleRange(n: number, k: number): number[] {
    const pool = Array.from({ length: Math.max(0, n) }, (_, index) => index);
    const count = clamp(truncInt(k), 0, pool.length);
    for (let i = 0; i < count; i += 1) {
      const j = i + Math.floor(this.next() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, count);
  }
}

export const defaultAccuracyRng: AccuracyRng = new DefaultAccuracyRng();

function fmtNumber(value: number): string {
  const rounded = pythonRound(value, 2);
  if (Number.isInteger(rounded)) return String(truncInt(rounded));
  return formatG(rounded);
}

export function parseTargetAccuracy(raw: unknown): [number, number, string] {
  if (raw === null || raw === undefined) return [100, 100, '100'];
  if (typeof raw === 'string' && !raw.trim()) return [100, 100, '100'];
  if (typeof raw === 'boolean') {
    throw new Error('目标正确率必须是 0–100 的数值或区间（如 85 或 80-90）');
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
      throw new Error('目标正确率必须是 0–100 之间的数值');
    }
    const value = pythonRound(raw, 2);
    return [value, value, fmtNumber(value)];
  }

  const text = String(raw).trim();
  const match = RANGE_PATTERN.exec(text);
  if (!match) {
    throw new Error('目标正确率必须是 0–100 的数值或区间（如 85 或 80-90）');
  }
  const low = Number(match[1]);
  const high = match[2] !== undefined ? Number(match[2]) : low;
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    throw new Error('目标正确率必须是 0–100 之间的数值');
  }
  if (!(low >= 0 && low <= high && high <= 100)) {
    throw new Error('目标正确率区间需满足 0 ≤ 下限 ≤ 上限 ≤ 100');
  }
  const roundedLow = pythonRound(low, 2);
  const roundedHigh = pythonRound(high, 2);
  const canonical =
    roundedLow === roundedHigh
      ? fmtNumber(roundedLow)
      : `${fmtNumber(roundedLow)}-${fmtNumber(roundedHigh)}`;
  return [roundedLow, roundedHigh, canonical];
}

export function effectiveScoreThreshold(
  scoreThreshold: number,
  targetRange: [number, number],
  options: {
    isRecordOrSubjective: boolean;
    recordScoreThreshold: number;
    tolerance?: number;
  },
): number {
  if (options.isRecordOrSubjective) return Number(options.recordScoreThreshold);
  const [low, high] = targetRange;
  if (low >= 100 && high >= 100) return Number(scoreThreshold);
  const tolerance = options.tolerance ?? 10;
  return Math.min(Number(scoreThreshold), Math.max(0, low - tolerance));
}

const INVISIBLE_OR_CTRL_RE =
  /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g;

/** `_normalize_tf`：先看开头明确结论，再判否定，最后退回全文。 */
export function normalizeTrueFalse(answer: unknown): 'T' | 'F' | '' {
  let raw = String(answer ?? '')
    .replace(INVISIBLE_OR_CTRL_RE, '')
    .trim();
  if (!raw) return '';

  const labeledMatches = [
    ...raw.matchAll(/(?:^|\n)\s*(?:答案|Answer)\s*[：:]\s*(.+)/gi),
  ];
  if (labeledMatches.length) {
    raw = labeledMatches[labeledMatches.length - 1][1].trim();
  }

  const stripped = raw
    .replace(/^(?:[\(\（]\s*\d+\s*[\)\）]|\d+\s*[.、:：)）\]])\s*/, '')
    .trim();
  const compact = stripped.replace(/\s+/g, '');
  const upper = stripped.toUpperCase();

  const leadingEn = /^(TRUE|FALSE|T|F)(?=$|[\s,.;:：，。、!！)）\]（(—\-])/.exec(upper);
  if (leadingEn) {
    return leadingEn[1] === 'TRUE' || leadingEn[1] === 'T' ? 'T' : 'F';
  }
  if (
    /^(?:不|非|并非|未|没|没有|不是)\s*(?:完全)?\s*(?:正确|对|是|真)/.test(compact) ||
    /^(?:错误|错|否|×|不对|假)(?=$|[，。、；：,.;:!?！？)）\]（(—\-])/.test(compact)
  ) {
    return 'F';
  }
  if (/^(?:正确|对|是|√|真)(?=$|[，。、；：,.;:!?！？)）\]（(—\-])/.test(compact)) {
    return 'T';
  }

  if (
    /(?:不|非|并非|未|没|没有|不是)\s*(?:完全)?\s*(?:正确|对|是|真)/.test(compact) ||
    compact.includes('错误') ||
    ['错', '否', '×', '不对', '假', '不是'].includes(compact.replace(/[。.]+$/, '')) ||
    /\b(?:NOT\s*[-_]?\s*(?:TRUE|T)|ISN['’]?T\s+TRUE|UNTRUE|INCORRECT|FALSE)\b/.test(upper)
  ) {
    return 'F';
  }
  if (
    compact.includes('正确') ||
    ['对', '是', '√', '真'].includes(compact.replace(/[。.]+$/, ''))
  ) {
    return 'T';
  }

  const text = upper.replace(/^[\d\s.、):：\]]+/, '');
  const match = /(?<![A-Z])(TRUE|FALSE|T|F)(?![A-Z])/.exec(text);
  if (!match) return '';
  return match[1] === 'TRUE' || match[1] === 'T' ? 'T' : 'F';
}

type ItemState =
  | { kind: 'single_choice'; valid: string[]; current: string; perturbable: number[] }
  | { kind: 'true_false'; current: 'T' | 'F'; perturbable: number[] }
  | { kind: 'multiple_choice'; valid: string[]; current: string[]; perturbable: number[] }
  | { kind: 'sorting'; order: string[]; perturbable: number[] }
  | {
      kind: 'letter_blanks';
      pool: string[];
      values: string[];
      perturbable: number[];
    }
  | {
      kind: 'link_match';
      pairs: Array<[number, string]>;
      option_count: number;
      perturbable: number[];
    }
  | { kind: 'dropdown'; values: string[]; pools: string[][]; perturbable: number[] }
  | {
      kind: 'text_blanks';
      values: string[];
      hints: string[];
      pool: string[];
      perturbable: number[];
    };

function optionLetters(question: Question): string[] {
  return (question.options ?? []).map((option, index) =>
    String(option.letter || String.fromCharCode(65 + index)).toUpperCase(),
  );
}

/**
 * 单行编号重拼填空答案：数字开头项保留 `. ` 空格，避免 `2.60%` / `1.4.13 billion`
 * 被后续解析器的 `\.(?!\d)` 误判为小数而丢空；与 Python `#106` / `9bd9d5f` 对齐。
 */
export function formatNumberedBlankAnswers(values: readonly string[]): string {
  const parts: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    // 先 trim：既跳过纯空白项（不输出空题号），也避免前导空格让 " 60%" 绕过数字判断
    const text = String(values[index] ?? '').trim();
    if (!text) continue;
    const sep = /^\d/.test(text) ? '. ' : '.';
    parts.push(`${index + 1}${sep}${text}`);
  }
  return parts.join(' ');
}

function formatNumbered(values: readonly string[]): string {
  return formatNumberedBlankAnswers(values);
}

function parseNumberedLetters(answer: string, total: number, pool: string[]): string[] {
  return parseParagraphLetters(answer, total, pool);
}

function inspectItem(question: Question, answer: string): ItemState | null {
  if (!answer || !String(answer).trim()) return null;
  const qName = questionTypeName(question);
  if (!OBJECTIVE_TYPE_NAMES.has(qName)) return null;
  if (question.is_evaluation) return null;

  if (['SINGLE_CHOICE', 'LISTENING_CHOICE', 'VIDEO_CHOICE', 'VOCABULARY_TEST'].includes(qName)) {
    const valid = optionLetters(question);
    if (valid.length < 2) return null;
    const letters = parseChoiceLetters(answer, valid);
    if (letters.length !== 1) return null;
    return { kind: 'single_choice', valid, current: letters[0], perturbable: [0] };
  }

  if (qName === 'TRUE_FALSE') {
    const letter = normalizeTrueFalse(answer);
    if (letter !== 'T' && letter !== 'F') return null;
    return { kind: 'true_false', current: letter, perturbable: [0] };
  }

  if (qName === 'MULTIPLE_CHOICE') {
    const valid = optionLetters(question);
    if (valid.length < 2) return null;
    const letters = parseChoiceLetters(answer, valid);
    if (!letters.length) return null;
    return { kind: 'multiple_choice', valid, current: letters, perturbable: [0] };
  }

  if (qName === 'SORTING') {
    const valid = optionLetters(question);
    const order = parseSortingOrder(answer, valid);
    if (order.length < 2) return null;
    return { kind: 'sorting', order, perturbable: [0] };
  }

  if (qName === 'MATCHING' || qName === 'PARAGRAPH_MATCH') {
    const inputs = question.inputs ?? [];
    const blanks = question.banked_blanks ?? [];
    const total = inputs.length || blanks.length;
    if (total <= 0) return null;
    let pool: string[];
    if (qName === 'MATCHING') {
      // P2-10：`[]` 是 truthy，旧写法下 `options` 为空时永远不会回退到 banked_options。
      pool = (question.options ?? [])
        .map((option) => String(option.letter ?? '').toUpperCase())
        .filter(Boolean);
      if (!pool.length) {
        pool = (question.banked_options ?? []).map((value) => String(value).toUpperCase());
      }
      if (!pool.length) pool = [...'ABCDEF'];
    } else {
      pool = (question.banked_options ?? []).map((value) => String(value).toUpperCase());
      if (!pool.length) pool = [...'ABCDEFGHIJKLMNO'];
    }
    if (pool.length < 2) return null;
    const letters = parseNumberedLetters(answer, total, pool);
    if (!letters.some(Boolean)) return null;
    return {
      kind: 'letter_blanks',
      pool,
      values: letters,
      perturbable: letters.map((value, index) => (value ? index : -1)).filter((index) => index >= 0),
    };
  }

  if (qName === 'LINK_MATCH') {
    const linkItems = (question.link_items ?? []).filter(
      (item): item is NonNullable<typeof item> => Boolean(item) && typeof item === 'object',
    );
    const prompts = linkItems.filter((item) => item.side === 'right');
    const options = linkItems.filter((item) => item.side === 'left');
    if (prompts.length < 1 || options.length < 2) return null;
    const pairs = parseLinkAnswer(answer, prompts.length, options.length);
    if (!pairs.length) return null;
    return {
      kind: 'link_match',
      pairs,
      option_count: options.length,
      perturbable: pairs.map((_, index) => index),
    };
  }

  if (qName === 'DROPDOWN_SELECT') {
    const blanks = question.banked_blanks ?? [];
    const count = blanks.length || questionAnswerCount(question);
    if (count <= 0) return null;
    const values = parseBankedAnswer(answer, count);
    if (values.length !== count || !values.some(Boolean)) return null;
    const globalPool = (question.banked_options ?? [])
      .map((option) => String(option).trim())
      .filter(Boolean);
    const pools: string[][] = [];
    const perturbable: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const blank = blanks[index] as BlankItem | undefined;
      const blankOptions =
        blank && typeof blank === 'object' && Array.isArray(blank.options)
          ? blank.options.map((option) => String(option).trim()).filter(Boolean)
          : [];
      const pool = blankOptions.length ? blankOptions : globalPool;
      pools.push(pool);
      const value = values[index].trim();
      if (value && pool.some((option) => option.toLowerCase() !== value.toLowerCase())) {
        perturbable.push(index);
      }
    }
    if (!perturbable.length) return null;
    return { kind: 'dropdown', values, pools, perturbable };
  }

  if (['BANKED_CLOZE', 'FILL_IN', 'LISTENING_FILL_IN'].includes(qName)) {
    const blanks = question.banked_blanks ?? [];
    const count =
      qName === 'BANKED_CLOZE' && blanks.length ? blanks.length : questionAnswerCount(question) || blanks.length;
    if (count <= 0) return null;
    const values = parseBankedAnswer(answer, count);
    if (values.length !== count || !values.some(Boolean)) return null;
    const hints = Array.from({ length: count }, (_, index) => {
      const blank = blanks[index];
      return blank && typeof blank === 'object'
        ? String((blank as BlankItem).hint ?? '').trim()
        : '';
    });
    const pool = (question.banked_options ?? [])
      .map((option) => String(option).trim())
      .filter(Boolean);
    const perturbable = values
      .map((value, index) => (value.trim() ? index : -1))
      .filter((index) => index >= 0);
    if (!perturbable.length) return null;
    return { kind: 'text_blanks', values, hints, pool, perturbable };
  }

  return null;
}

export class AccuracyController {
  low: number;
  high: number;
  rng: AccuracyRng;
  private _debt = 0;
  private readonly _log: (message: string) => void;

  constructor(
    low = 100,
    high = 100,
    rng: AccuracyRng = defaultAccuracyRng,
    log: (message: string) => void = () => undefined,
  ) {
    this.low = Number(low);
    this.high = Number(high);
    this.rng = rng;
    this._log = log;
  }

  static fromConfigValue(raw: unknown, rng?: AccuracyRng): AccuracyController {
    const [low, high] = parseTargetAccuracy(raw);
    return new AccuracyController(low, high, rng ?? defaultAccuracyRng);
  }

  get enabled(): boolean {
    return this.low < 100 || this.high < 100;
  }

  get targetRange(): [number, number] {
    return [this.low, this.high];
  }

  get label(): string {
    if (this.low === this.high) return `${fmtNumber(this.low)}%`;
    return `${fmtNumber(this.low)}–${fmtNumber(this.high)}%`;
  }

  get debt(): number {
    return this._debt;
  }

  reset(): void {
    this._debt = 0;
  }

  planWrongIndices(
    totalItems: number,
    options: { enforceSubmitFloor?: boolean } = {},
  ): [Set<number>, number] {
    const total = truncInt(totalItems);
    if (!this.enabled || total <= 0) return [new Set(), 1];
    const rate = (this.low + (this.high - this.low) * this.rng.next()) / 100;

    let wrong: number;
    if (options.enforceSubmitFloor) {
      const desired = truncInt(pythonRound(total * (1 - rate)));
      if (this.low >= 60) {
        const maxWrong = Math.floor((total * 2) / 5);
        wrong = clamp(desired, 0, maxWrong);
      } else {
        wrong = clamp(desired, 0, total);
      }
    } else {
      const rawWrong = total * (1 - rate) + this._debt;
      wrong = clamp(truncInt(pythonRound(rawWrong)), 0, total);
      this._debt = clamp(rawWrong - wrong, -1, 1);
    }

    const chosen = wrong > 0 ? new Set(this.rng.sampleRange(total, wrong)) : new Set<number>();
    return [chosen, rate];
  }

  applyToBlankList(
    answers: readonly string[],
    options: {
      hints?: readonly string[];
      bankedOptions?: readonly string[];
      enforceSubmitFloor?: boolean;
    } = {},
  ): [string[], number] {
    const values = [...answers];
    if (!this.enabled || !values.length) return [values, 0];
    const validIndices = values
      .map((value, index) => (String(value ?? '').trim() ? index : -1))
      .filter((index) => index >= 0);
    if (!validIndices.length) return [values, 0];

    const [wrongSlots, rate] = this.planWrongIndices(validIndices.length, {
      enforceSubmitFloor: options.enforceSubmitFloor,
    });
    if (!wrongSlots.size) return [values, 0];

    const targetIndices = new Set([...wrongSlots].map((slot) => validIndices[slot]));
    const pool = (options.bankedOptions ?? []).map((option) => String(option).trim()).filter(Boolean);
    const original = [...values];
    let changed = 0;
    for (const index of [...targetIndices].sort((a, b) => a - b)) {
      const hint = options.hints && index < options.hints.length ? options.hints[index] : '';
      const newValue = this.pickWrongBlankValue(original, index, hint, pool);
      if (newValue && newValue.toLowerCase() !== values[index].trim().toLowerCase()) {
        values[index] = newValue;
        changed += 1;
      }
    }
    if (changed) {
      this._log(
        `    正确率控制：目标 ${this.label}（抽样 ${Math.round(rate * 100)}%），本批 ${validIndices.length} 空，刻意错答 ${changed} 空`,
      );
    }
    return [values, changed];
  }

  applyToItems(
    items: ReadonlyArray<readonly [Question, string]>,
    options: { enforceSubmitFloor?: boolean } = {},
  ): [string[], number] {
    const outputs = items.map(([, answer]) => answer);
    if (!this.enabled || !items.length) return [outputs, 0];

    const parsedStates: Array<ItemState | null> = [];
    const atomicEntries: Array<{ item_index: number; sub_index: number }> = [];
    items.forEach(([question, answer], itemIndex) => {
      const state = inspectItem(question, answer);
      parsedStates.push(state);
      if (!state) return;
      for (const subIndex of state.perturbable) {
        atomicEntries.push({ item_index: itemIndex, sub_index: subIndex });
      }
    });

    const totalUnits = atomicEntries.length;
    if (totalUnits === 0) return [outputs, 0];

    const [wrongSlots, rate] = this.planWrongIndices(totalUnits, {
      enforceSubmitFloor: options.enforceSubmitFloor,
    });
    if (!wrongSlots.size) return [outputs, 0];

    const selectedByItem = new Map<number, number[]>();
    for (const slot of [...wrongSlots].sort((a, b) => a - b)) {
      const entry = atomicEntries[slot];
      if (!entry) continue;
      const list = selectedByItem.get(entry.item_index) ?? [];
      list.push(entry.sub_index);
      selectedByItem.set(entry.item_index, list);
    }

    let changedUnits = 0;
    for (const [itemIndex, subIndices] of selectedByItem) {
      const state = parsedStates[itemIndex];
      if (!state) continue;
      const [newAnswer, delta] = this.applyItemPerturbation(state, subIndices, {
        enforceSubmitFloor: Boolean(options.enforceSubmitFloor),
        totalUnits,
        alreadyChanged: changedUnits,
      });
      if (delta > 0 && newAnswer) {
        outputs[itemIndex] = newAnswer;
        changedUnits += delta;
      }
    }

    if (changedUnits) {
      this._log(
        `    正确率控制：目标 ${this.label}（抽样 ${Math.round(rate * 100)}%），共 ${totalUnits} 项客观小题，刻意错答 ${changedUnits} 项`,
      );
    }
    return [outputs, changedUnits];
  }

  private applyItemPerturbation(
    state: ItemState,
    subIndices: readonly number[],
    context: { enforceSubmitFloor: boolean; totalUnits: number; alreadyChanged: number },
  ): [string, number] {
    switch (state.kind) {
      case 'single_choice': {
        const alternatives = state.valid.filter((letter) => letter !== state.current);
        if (!alternatives.length) return ['', 0];
        return [this.rng.pick(alternatives), 1];
      }
      case 'true_false':
        return [state.current === 'T' ? 'F' : 'T', 1];
      case 'multiple_choice': {
        const selected = [...state.current];
        const unselected = state.valid.filter((letter) => !selected.includes(letter));
        const choices: string[][] = [];
        if (selected.length >= 2) {
          const drop = this.rng.pick(selected);
          choices.push(selected.filter((letter) => letter !== drop));
        }
        if (unselected.length) {
          const add = this.rng.pick(unselected);
          choices.push([...selected, add]);
          if (selected.length === 1) choices.push([add]);
        }
        if (!choices.length) return ['', 0];
        const picked = [...this.rng.pick(choices)].sort();
        return [picked.join(''), 1];
      }
      case 'sorting': {
        const order = [...state.order];
        const position = Math.min(
          order.length - 2,
          Math.floor(this.rng.next() * (order.length - 1)),
        );
        [order[position], order[position + 1]] = [order[position + 1], order[position]];
        return [order.join(' '), 1];
      }
      case 'letter_blanks': {
        const values = [...state.values];
        let changed = 0;
        for (const index of subIndices) {
          const alternatives = state.pool.filter((letter) => letter !== values[index]);
          if (alternatives.length) {
            values[index] = this.rng.pick(alternatives);
            changed += 1;
          }
        }
        return [formatNumbered(values), changed];
      }
      case 'link_match': {
        const pairs: Array<[number, string]> = state.pairs.map(([index, letter]) => [index, letter]);
        const optionLetters = Array.from({ length: state.option_count }, (_, index) =>
          String.fromCharCode(65 + index),
        );
        const used = new Set(pairs.map(([, letter]) => letter));
        const unused = optionLetters.filter((letter) => !used.has(letter));
        const targets = [...subIndices];
        if (targets.length >= 2) {
          const assigned = targets.map((index) => pairs[index][1]);
          const rotated = [...assigned.slice(1), assigned[0]];
          targets.forEach((index, slot) => {
            pairs[index] = [pairs[index][0], rotated[slot]];
          });
          return [formatLinkPairs(pairs), targets.length];
        }
        if (targets.length === 1) {
          const index = targets[0];
          if (unused.length) {
            pairs[index] = [pairs[index][0], this.rng.pick(unused)];
            return [formatLinkPairs(pairs), 1];
          }
          if (pairs.length >= 2) {
            const maxWrong =
              context.enforceSubmitFloor && this.low >= 60
                ? Math.floor((context.totalUnits * 2) / 5)
                : context.totalUnits;
            if (context.alreadyChanged + 2 <= maxWrong) {
              const others = pairs.map((_, position) => position).filter((position) => position !== index);
              const other = this.rng.pick(others);
              const [indexP, indexLetter] = pairs[index];
              const [otherP, otherLetter] = pairs[other];
              pairs[index] = [indexP, otherLetter];
              pairs[other] = [otherP, indexLetter];
              return [formatLinkPairs(pairs), 2];
            }
          }
        }
        return ['', 0];
      }
      case 'dropdown': {
        const values = [...state.values];
        let changed = 0;
        for (const index of subIndices) {
          const alternatives = state.pools[index].filter(
            (option) => option.toLowerCase() !== values[index].trim().toLowerCase(),
          );
          if (alternatives.length) {
            values[index] = this.rng.pick(alternatives);
            changed += 1;
          }
        }
        return [formatNumbered(values), changed];
      }
      case 'text_blanks': {
        const originalValues = [...state.values];
        const values = [...originalValues];
        let changed = 0;
        for (const index of subIndices) {
          const newValue = this.pickWrongBlankValue(
            originalValues,
            index,
            state.hints[index],
            state.pool,
          );
          if (newValue && newValue.toLowerCase() !== values[index].trim().toLowerCase()) {
            values[index] = newValue;
            changed += 1;
          }
        }
        return [formatNumbered(values), changed];
      }
      default:
        return ['', 0];
    }
  }

  pickWrongBlankValue(
    values: readonly string[],
    index: number,
    hint: string,
    pool: readonly string[],
  ): string {
    return pickWrongBlankValue(values, index, hint, pool, this.rng);
  }
}

/** `_pick_wrong_blank_value`：优先词库，其次其它空，最后自由文本扰动。 */
export function pickWrongBlankValue(
  values: readonly string[],
  index: number,
  hint: string,
  pool: readonly string[],
  rng: AccuracyRng = defaultAccuracyRng,
): string {
  const current = String(values[index] ?? '').trim();
  if (!current) return current;
  const prefix = String(hint ?? '').trim().toLowerCase();
  const isNumeric = /\d/.test(current) && !/[A-Za-z]/.test(current);

  const compatible = (candidate: string): boolean => {
    const cand = String(candidate ?? '').trim();
    if (!cand || cand.toLowerCase() === current.toLowerCase()) return false;
    const candNumeric = /\d/.test(cand) && !/[A-Za-z]/.test(cand);
    if (isNumeric !== candNumeric) return false;
    if (prefix) return cand.length > prefix.length && cand.toLowerCase().startsWith(prefix);
    return true;
  };

  const poolAlternatives = pool.filter(compatible);
  if (poolAlternatives.length) return rng.pick(poolAlternatives);

  const peerAlternatives = values
    .map((value, position) => ({ value: String(value ?? '').trim(), position }))
    .filter(({ value, position }) => position !== index && compatible(value))
    .map(({ value }) => value);
  if (peerAlternatives.length) return rng.pick(peerAlternatives);

  return perturbFreeText(current, hint, rng);
}

function formatLinkPairs(pairs: ReadonlyArray<readonly [number, string]>): string {
  return pairs.map(([, letter], index) => `${index + 1}.${letter}`).join(' ');
}

/** 自由文本扰动（填空兜底）：数字 +1、最长单词变形、末尾加字符。 */
export function perturbFreeText(value: string, hint: string, rng: AccuracyRng): string {
  const raw = String(value ?? '').trim();
  if (!raw) return raw;

  const prefix = String(hint ?? '').trim();
  let keepPrefix = '';
  let mutable = raw;
  if (prefix && raw.length > prefix.length && raw.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
    keepPrefix = raw.slice(0, prefix.length);
    mutable = raw.slice(prefix.length);
  }

  const numeric = /\d+/.exec(mutable);
  if (numeric && !/[A-Za-z]/.test(mutable)) {
    const shifted = String(Number.parseInt(numeric[0], 10) + 1);
    return keepPrefix + mutable.slice(0, numeric.index) + shifted + mutable.slice(numeric.index + numeric[0].length);
  }

  const words = [...mutable.matchAll(/[A-Za-z]+/g)];
  if (words.length) {
    let target = words[0];
    for (const word of words) if (word[0].length > target[0].length) target = word;
    const original = target[0];
    const mutated = mutateWord(original, rng);
    if (mutated.toLowerCase() !== original.toLowerCase()) {
      return (
        keepPrefix + mutable.slice(0, target.index) + mutated + mutable.slice(target.index + original.length)
      );
    }
  }

  const suffix = mutable.toLowerCase().endsWith('s') ? 'e' : 's';
  return keepPrefix + mutable + suffix;
}

/** 单词变形：相邻字母交换 → 元音替换 → 追加 s / 删 s。 */
export function mutateWord(word: string, rng: AccuracyRng): string {
  const text = String(word ?? '');
  if (text.length >= 4) {
    const swapPositions: number[] = [];
    for (let i = 1; i < text.length - 2; i += 1) {
      if (text[i].toLowerCase() !== text[i + 1].toLowerCase()) swapPositions.push(i);
    }
    if (swapPositions.length) {
      const position = rng.pick(swapPositions);
      return (
        text.slice(0, position) +
        text[position + 1] +
        text[position] +
        text.slice(position + 2)
      );
    }
  }
  if (text.length >= 2) {
    const vowelMap: Record<string, string> = { a: 'e', e: 'a', i: 'o', o: 'i', u: 'a' };
    for (let index = text.length - 1; index >= 0; index -= 1) {
      const lower = text[index].toLowerCase();
      if (lower in vowelMap) {
        let replacement = vowelMap[lower];
        if (text[index] === text[index].toUpperCase() && text[index] !== text[index].toLowerCase()) {
          replacement = replacement.toUpperCase();
        }
        return text.slice(0, index) + replacement + text.slice(index + 1);
      }
    }
    if (text[text.length - 1].toLowerCase() !== 's') {
      return text + (text === text.toUpperCase() ? 'S' : 's');
    }
    return text.slice(0, -1);
  }
  return text.toLowerCase() !== 'e' ? 'e' : 'a';
}

// ---- 便于按 spec 名称直接使用的薄包装 -------------------------------------- //

export function planWrongIndices(
  controller: AccuracyController,
  totalItems: number,
  options: { enforceSubmitFloor?: boolean } = {},
): [Set<number>, number] {
  return controller.planWrongIndices(totalItems, options);
}

export function applyToBlankList(
  controller: AccuracyController,
  answers: readonly string[],
  options: {
    hints?: readonly string[];
    bankedOptions?: readonly string[];
    enforceSubmitFloor?: boolean;
  } = {},
): [string[], number] {
  return controller.applyToBlankList(answers, options);
}

export function applyToItems(
  controller: AccuracyController,
  items: ReadonlyArray<readonly [Question, string]>,
  options: { enforceSubmitFloor?: boolean } = {},
): [string[], number] {
  return controller.applyToItems(items, options);
}
