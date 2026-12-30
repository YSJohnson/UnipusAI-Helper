/**
 * AI 客户端层：
 * - `VocabularyStore`：单元 Vocabulary 对照表（上限 80 对，精确/子串/相似度查询）；
 * - `PromptBuilder`：§4.2 的全部题型 prompt 拼装（含 v3 连续空号与下拉候选）；
 * - `OpenAICompatibleClient`：OpenAI 兼容 `/chat/completions`，含 max_tokens 减半、
 *   推理耗尽重试、多模态降级、材料去重与历史上限。
 */

import type { LogLevel, Question, UserConfig } from '../types/models';
import { isPhraseMode, questionAnswerCount, questionTypeName } from '../types/models';
import {
  blankCjkHints,
  detectTranslationDirection,
  EXPRESSION_BANK_HINTS,
  extractCjkHints,
  isExpressionBankQuestion,
} from '../core/answerParser';
import { base64Encode } from '../core/crypto';
import { gmGetValue, gmRequestPromise, gmSetValue } from '../core/gm';
import { md5Hex } from '../core/py';
import { isAiConfigured } from '../core/config';

// --------------------------------------------------------------------------- //
// VocabularyStore
// --------------------------------------------------------------------------- //

export const MAX_VOCAB_PAIRS = 80;
/** `VocabularyStore` 跨页持久化键（与 Python `vocab_store` 全程保留语义对齐）。 */
export const VOCAB_STORAGE_KEY = 'unipus.vocab.v1';

function normalizeVocabKey(text: unknown): string {
  let value = String(text ?? '').trim();
  value = value.replace(/[（(].*?[)）]/g, '');
  value = value.replace(/[\s，,。.；;、:：!！?？'"“”‘’…—-]+/g, '');
  return value.toLowerCase();
}

function vocabularySimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  const leftSet = new Set([...left]);
  const rightSet = new Set([...right]);
  let common = 0;
  for (const ch of leftSet) if (rightSet.has(ch)) common += 1;
  const base = Math.max(leftSet.size, rightSet.size) || 1;
  return (common / base) * 0.9;
}

export class VocabularyStore {
  static readonly MAX_PAIRS = MAX_VOCAB_PAIRS;
  readonly pairs = new Map<string, string>();
  rows: Array<[string, string]> = [];

  get size(): number {
    return this.rows.length;
  }

  get length(): number {
    return this.rows.length;
  }

  clear(): void {
    this.pairs.clear();
    this.rows = [];
  }

  addPair(en: unknown, zh: unknown): boolean {
    return this.add(en, zh);
  }

  addRows(rows: ReadonlyArray<Record<string, unknown> | readonly unknown[]> | null | undefined): number {
    let added = 0;
    for (const row of rows ?? []) {
      let en: unknown;
      let zh: unknown;
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        const record = row as Record<string, unknown>;
        en = record.en ?? record.english;
        zh = record.zh ?? record.chinese;
      } else if (Array.isArray(row) && row.length >= 2) {
        [en, zh] = row;
      } else {
        continue;
      }
      if (this.add(en, zh)) added += 1;
    }
    return added;
  }

  add(en: unknown, zh: unknown): boolean {
    let english = String(en ?? '').replace(/\s+/g, ' ').replace(/^[ .;:-]+|[ .;:-]+$/g, '');
    english = english.replace(/\.(wav|mp3|m4a|ogg|flac)$/i, '').trim();
    let chinese = String(zh ?? '').replace(/\s+/g, ' ').replace(/^[ .;:-]+|[ .;:-]+$/g, '');
    if (!english || !chinese) return false;
    if (!/[A-Za-z]{2}/.test(english) || !/[\u4e00-\u9fa5]/.test(chinese)) return false;
    if (english.length > 80 || chinese.length > 40) return false;
    const key = normalizeVocabKey(chinese);
    if (!key) return false;
    if ((this.pairs.get(key) ?? '').toLowerCase() === english.toLowerCase()) return false;
    if (!this.pairs.has(key) && this.rows.length >= MAX_VOCAB_PAIRS) return false;
    this.pairs.set(key, english);
    this.rows = this.rows.filter(([, rowChinese]) => normalizeVocabKey(rowChinese) !== key);
    this.rows.push([english, chinese]);
    return true;
  }

  lookup(hint: unknown): string | null {
    const key = normalizeVocabKey(hint);
    if (!key) return null;
    const exact = this.pairs.get(key);
    if (exact) return exact;

    for (const [candidate, english] of this.pairs) {
      if (!candidate || candidate.length < 2) continue;
      if (key.length >= 2 && (key.includes(candidate) || candidate.includes(key))) {
        return english;
      }
    }

    let best: string | null = null;
    let bestScore = 0;
    for (const [candidate, english] of this.pairs) {
      const score = vocabularySimilarity(key, candidate);
      if (score > bestScore) {
        best = english;
        bestScore = score;
      }
    }
    return bestScore >= 0.84 ? best : null;
  }

  /** Python `prompt_lines`：`    中文 = 英文`。 */
  promptLines(limit = 40): string[] {
    return this.rows.slice(0, limit).map(([english, chinese]) => `     ${chinese} = ${english}`);
  }

  toPromptBlock(limit = 40): string {
    return this.promptLines(limit).join('\n');
  }

  /** 可序列化的 `[english, chinese]` 行（供 `GM_setValue` 持久化）。 */
  toJSON(): Array<[string, string]> {
    return this.rows.map(([english, chinese]) => [english, chinese] as [string, string]);
  }

  /** 合并一组持久化数据（接受 JSON 字符串或数组），返回新增对数。 */
  fromJSON(data: unknown): number {
    let payload = data;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        return 0;
      }
    }
    if (!Array.isArray(payload)) return 0;
    return this.addRows(payload as ReadonlyArray<readonly unknown[]>);
  }

  /** 从 `GM_getValue` 恢复词库（缺省键 `unipus.vocab.v1`），返回新增对数。 */
  loadFromStorage(key = VOCAB_STORAGE_KEY): number {
    try {
      return this.fromJSON(gmGetValue<unknown>(key, null));
    } catch {
      return 0;
    }
  }

  /** 落盘到 `GM_setValue`；返回是否写入。 */
  saveToStorage(key = VOCAB_STORAGE_KEY): boolean {
    if (!this.rows.length) return false;
    try {
      gmSetValue(key, this.toJSON());
      return true;
    } catch {
      return false;
    }
  }
}

// --------------------------------------------------------------------------- //
// PromptBuilder
// --------------------------------------------------------------------------- //

const OBJECTIVE_TYPES = new Set([
  'SINGLE_CHOICE',
  'MULTIPLE_CHOICE',
  'LISTENING_CHOICE',
  'VIDEO_CHOICE',
  'TRUE_FALSE',
  'SORTING',
  'FILL_IN',
  'LISTENING_FILL_IN',
]);

function optionLetters(question: Question): string[] {
  return (question.options ?? []).map((option, index) =>
    String(option.letter || String.fromCharCode(65 + index)),
  );
}

function linkLabel(text: unknown, numbered = true): string {
  const pattern = numbered
    ? /^\s*\d{1,2}\s*[.、:：)）]\s+/
    : /^\s*[A-Za-z]\s*[.、:：)）]\s+/;
  return String(text ?? '').replace(pattern, '').trim();
}

function hasOptionImages(question: Question): boolean {
  const candidates: Array<Element | null | undefined> = [
    question.element ?? null,
    ...(question.options ?? []).map((option) => option.element ?? null),
  ];
  for (const element of candidates) {
    try {
      if (element && typeof element.querySelector === 'function') {
        if (element.querySelector('img[src], img[data-src]')) return true;
      }
    } catch {
      // 非 DOM 环境（纯数据测试）忽略
    }
  }
  return false;
}

export interface PromptBuildOptions {
  /** 当前章节已积累的材料份数（用于「共有 N 份材料」提示）。 */
  materialCount?: number;
}

export class PromptBuilder {
  readonly vocabStore: VocabularyStore | null;

  constructor(vocabStore?: VocabularyStore | null) {
    this.vocabStore = vocabStore ?? null;
  }

  build(questions: readonly Question[], globalDirections = '', options: PromptBuildOptions = {}): string {
    const lines: string[] = [];
    const materialCount = options.materialCount ?? 0;
    if (materialCount > 1) {
      lines.push(
        `【注意】本章节共有 ${materialCount} 份材料/音频转写，请根据问题判断使用哪份。`,
      );
      lines.push('');
    }

    let effectiveDirections = String(globalDirections ?? '');
    if (!effectiveDirections && questions.length) {
      effectiveDirections = String(questions[0].directions ?? '');
    }
    if (effectiveDirections) {
      lines.push(`【题目指示】${effectiveDirections}`);
      lines.push('');
    }

    lines.push(...this.vocabularyBlock(questions));

    const typeCounts = new Map<string, number>();
    for (const question of questions) {
      const name = questionTypeName(question);
      typeCounts.set(name, (typeCounts.get(name) ?? 0) + 1);
    }

    if (typeCounts.has('VOCABULARY_TEST')) lines.push(...this.vocabularyTestHints());
    if (typeCounts.has('BANKED_CLOZE')) lines.push(...this.bankedClozeHints());

    const textQuestionCount = typeCounts.get('TEXT') ?? 0;
    for (const question of questions) {
      const name = questionTypeName(question);
      if (name === 'TEXT') {
        lines.push(
          ...this.buildText(question, effectiveDirections, textQuestionCount > 1),
        );
      } else {
        lines.push(...this.buildQuestion(question, name));
      }
    }

    if (questions.some((question) => OBJECTIVE_TYPES.has(questionTypeName(question)))) {
      lines.push(
        '【核对要求】作答前逐题回到材料原文核对：选择题排除与原文矛盾的选项；' +
          '填空题逐空定位原句并抄写缺失词，不要添加修饰词，' +
          '排序题按各选项在原文中首次出现的先后排列。',
      );
      lines.push('');
    }

    lines.push(...this.formatInstructions(typeCounts));
    return lines.join('\n');
  }

  private vocabularyBlock(questions: readonly Question[]): string[] {
    if (!this.vocabStore || !this.vocabStore.size) return [];
    const needed = questions.some((question) => {
      const name = questionTypeName(question);
      if (name === 'RECORD') return true;
      if (['FILL_IN', 'TEXT', 'BANKED_CLOZE', 'MY_VOICE_TEXT'].includes(name)) {
        return (
          blankCjkHints(question).length > 0 ||
          /[\u4e00-\u9fa5]/.test(String(question.text ?? ''))
        );
      }
      return false;
    });
    if (!needed) return [];
    return [
      '【Vocabulary 对照表（来自本单元 Vocabulary 页，填空/口语稿的用词以它为准）】',
      ...this.vocabStore.promptLines(),
      '【要求】中文括注的空位若在下表里出现，用词必须取自表里的英文写法，不要自己意译或换同义词。',
      '【词形】词形由你按句子语法判断——该用 -ing / -ed / 复数 / 首字母大写时就改，但词干必须与表里一致；改完要保证整句读起来通顺。',
      '',
    ];
  }

  private vocabularyTestHints(): string[] {
    return [
      '【重要提示】这是词汇测试题，包含以下类型：',
      '- 类型A（英文→中文）：题干是英文单词，选项是中文释义',
      '- 类型B（中文→英文）：题干是中文释义，选项是英文单词',
      '- 类型C（语境填空）：题干是英文句子，选项是单词填入',
      '请仔细分析每道题的具体类型，选择最准确的答案。\n',
    ];
  }

  private bankedClozeHints(): string[] {
    return [
      '【重要提示】这是选词填空题，请从给定的单词/短语列表中选择最合适的填入空白处。\n',
      '【格式要求】只需返回答案本身，不要添加括号注释、不要解释、不要变形说明！',
      '【词形】若 Directions 要求 Change the form where necessary，答案必须是变形后的形式，不是词库原样。',
    ];
  }

  private buildQuestion(question: Question, name: string): string[] {
    switch (name) {
      case 'VOCABULARY_TEST':
        return this.buildVocabTest(question);
      case 'BANKED_CLOZE':
        return this.buildBankedCloze(question);
      case 'DROPDOWN_SELECT':
        return this.buildDropdownSelect(question);
      case 'SINGLE_CHOICE':
        return this.buildSingleChoice(question);
      case 'MULTIPLE_CHOICE':
        return this.buildMultipleChoice(question);
      case 'TRUE_FALSE':
        return this.buildTrueFalse(question);
      case 'SORTING':
        return this.buildSorting(question);
      case 'FILL_IN':
        return this.buildFillIn(question);
      case 'MY_VOICE_TEXT':
        return this.buildMyVoiceText(question);
      case 'DISCUSSION_BOARD':
        return this.buildDiscussionBoard(question);
      case 'VIDEO':
      case 'VOCABULARY_FLASHCARD':
        return [];
      case 'LISTENING_FILL_IN':
        return this.buildListeningFillIn(question);
      case 'LISTENING_CHOICE':
        return this.buildListeningChoice(question);
      case 'VIDEO_CHOICE':
        return this.buildVideoChoice(question);
      case 'MATCHING':
        return this.buildMatching(question);
      case 'PARAGRAPH_MATCH':
        return this.buildParagraphMatch(question);
      case 'LINK_MATCH':
        return this.buildLinkMatch(question);
      default:
        return this.buildUnknown(question);
    }
  }

  private buildLinkMatch(question: Question): string[] {
    const prompts = (question.link_items ?? []).filter((item) => item.side === 'right');
    const lines = [
      `${question.number}. 【连线匹配】把每个提示和它对应的选项连起来`,
      '   提示:',
    ];
    prompts.forEach((item, index) => {
      lines.push(`     ${index + 1}. ${linkLabel(item.text, true)}`);
    });
    lines.push('   选项:');
    for (const option of question.options ?? []) {
      lines.push(`     ${option.letter}. ${option.text}`);
    }
    lines.push(
      '   请判断每个提示对应哪个选项（同一选项不应重复使用），',
      `   只返回 {提示序号}.{选项字母}，例如 1. D 2. C 3. A 4. B（共 ${prompts.length} 组）`,
      '',
    );
    return lines;
  }

  private buildMatching(question: Question): string[] {
    const letters = question.banked_options?.length
      ? question.banked_options
      : optionLetters(question);
    const lines = [
      `${question.number}. 【匹配题】把陈述和人物字母配对`,
      '   本题的空里只需要填一个字母，不要写单词或句子。',
      `   可选字母: ${letters.join(' / ')}`,
    ];
    (question.banked_blanks ?? []).forEach((blank, index) => {
      lines.push(`   空${(blank.index ?? index) + 1}: ${blank.statement ?? ''}`);
    });
    lines.push(
      '   请根据音频/视频转写判断每个人说了哪一句，',
      `   只返回 {空号}.{字母}，例如 1. A 2. C（共 ${(question.banked_blanks ?? []).length} 个空）`,
      '   同一个字母可以在不同题里重复使用，但如果人数与陈述数相同则不要重复。',
      '',
    );
    return lines;
  }

  private buildParagraphMatch(question: Question): string[] {
    const letters = question.banked_options?.length
      ? question.banked_options
      : [...'ABCDEFGHIJKLMNO'];
    const lines = [
      `${question.number}. 【段落信息匹配】阅读带字母的段落，判断每条陈述出自哪一段`,
      `   可选段落字母: ${letters.join(' ')}`,
      '   【阅读材料】',
      String(question.text ?? '').slice(0, 12000),
      '',
      '   【陈述】',
    ];
    (question.banked_blanks ?? []).forEach((blank, index) => {
      lines.push(`   ${(blank.index ?? index) + 1}. ${blank.statement ?? ''}`);
    });
    lines.push(
      '',
      '   要求：每条陈述只填一个段落字母，不要写单词或句子；同一个段落可以被多条陈述重复选用。',
      `   只返回 空号.字母，例如 1. ${letters[0]} 2. ${letters[letters.length - 1]}（共 ${(question.banked_blanks ?? []).length} 个空）`,
      '',
    );
    return lines;
  }

  private buildSorting(question: Question): string[] {
    const lines = [
      `${question.number}. 【排序题】${question.text}`,
      '   请先在材料/转写中定位每个选项的原句，再按原句首次出现的先后排序。',
      '   不要按常识、重要性或选项当前顺序排列。',
    ];
    for (const option of question.options ?? []) {
      lines.push(`   ${option.letter}. ${option.text}`);
    }
    lines.push('', '   要求：只返回排序后的选项字母，格式如：B E A D C F', '');
    return lines;
  }

  private buildVideoChoice(question: Question): string[] {
    const lines = [
      `${question.number}. 【视频选择题】${question.text}`,
      '   请根据前面提供的视频转写内容选择最佳答案。',
    ];
    for (const option of question.options ?? []) {
      lines.push(`   ${option.letter}. ${option.text}`);
    }
    lines.push('');
    return lines;
  }

  private buildListeningChoice(question: Question): string[] {
    const lines = [
      `${question.number}. 【听力选择题】${question.text}`,
      '   请结合前面提供的音频转写内容和题干、选项中的图片信息选择最佳答案。',
    ];
    for (const option of question.options ?? []) {
      lines.push(`   ${option.letter}. ${option.text}`);
    }
    lines.push('');
    return lines;
  }

  private buildListeningFillIn(question: Question): string[] {
    const directions = String(question.directions ?? '').toLowerCase();
    const mediaLabel = ['watch', 'video', 'clip', 'view'].some((keyword) => directions.includes(keyword))
      ? '视频填空题'
      : '听力填空题';
    const lines = [
      `${question.number}. 【${mediaLabel}】`,
      String(question.text ?? ''),
      '',
      '【答题要求】',
      '1. 这是一个音频/视频理解题，请同时根据转写内容和每个空的左右上下文作答',
      '2. 答案优先照抄转写原文里的片段，取刚好能填进空的最短片段，保留原文的冠词、介词、数字和单位写法，不要同义改写或概括',
      '3. 每空只填写缺失部分，不要重复空格左边或右边已经出现的词',
      "4. 如果左边已有 be going to / I'm going to / we're 等结构，答案要能直接拼进原句并保持语法通顺",
      '5. 表格或列表题可参考行标题、列标题判断该空该填哪一类信息；同一个信息有几种说法时，选最具体、最贴合标题的那一种',
      '6. 答案形态要与空位一致：行标题本身已经表达的含义（如长度、宽度、时长）不要在答案里再写一遍；同一信息有形容词和名词两种写法时，选能直接嵌进整行的那一种',
      '7. 不要填整句，不要串用其他空的答案',
      '',
    ];
    (question.banked_blanks ?? []).forEach((blank, index) => {
      lines.push(`   空${(blank.index ?? index) + 1}: ${blank.sentence ?? ''}`);
      if (blank.label) lines.push(`      行标题: ${blank.label}`);
      if (blank.left_context || blank.right_context) {
        lines.push(`      左侧: ${blank.left_context ?? ''}`);
        lines.push(`      右侧: ${blank.right_context ?? ''}`);
      }
    });
    lines.push('');
    return lines;
  }

  private buildVocabTest(question: Question): string[] {
    const lines = [`${question.number}. 【词汇题】${question.text}`];
    const textClean = String(question.text ?? '').replace(/^\d+[.、)\]]\s*/, '').trim();
    if (/^[a-zA-Z\-]+$/.test(textClean) && textClean.length <= 20) {
      lines.push('   → 选择该英文单词的正确中文释义');
    } else if (/[\u4e00-\u9fa5]/.test(textClean)) {
      lines.push('   → 选择该中文释义对应的正确英文表达');
    } else if (textClean.includes('_') || textClean.length > 50) {
      lines.push('   → 根据句子语境选择最合适的单词');
    }
    for (const option of question.options ?? []) {
      lines.push(`   ${option.letter}. ${option.text}`);
    }
    lines.push('');
    return lines;
  }

  private buildBankedCloze(question: Question): string[] {
    const phrase = isPhraseMode(question);
    const lines = [
      `${question.number}. 【选词填空】请从以下选项中选择最合适的${phrase ? '短语' : '单词'}填入空白处：`,
      `   可选${phrase ? '短语' : '单词'}: ${(question.banked_options ?? []).join(', ')}`,
    ];
    let material = '';
    for (const line of String(question.text ?? '').split(/\r?\n/)) {
      if (line.startsWith('【全文】')) {
        material = line.slice('【全文】'.length).trim();
        break;
      }
    }
    if (material) lines.push(`   全文: ${material.slice(0, 1800)}`);
    lines.push('   注意：题干里的词库一般每个词只能用一次，且必须按语法改变词形。');
    if (String(question.directions ?? '').trim()) {
      lines.push(`   Directions: ${String(question.directions ?? '').trim().slice(0, 400)}`);
    }
    if (isExpressionBankQuestion(question)) lines.push(...EXPRESSION_BANK_HINTS);

    if (phrase) {
      lines.push(
        "注意：这是短语填空！请填写完整短语（如 'in advance' 而不是 'advance'）。",
        '必要时需要改变短语的形式（如时态、单复数等）。',
      );
    } else {
      lines.push(' 注意：必要时需要改变单词形式（如时态、单复数等）。');
    }
    lines.push('');

    (question.banked_blanks ?? []).forEach((blank, index) => {
      const context = String(blank.context ?? '');
      const clipped = context.length > 400 ? `${context.slice(0, 400)}...` : context;
      lines.push(`   空${index + 1}: ${clipped.replace(/<[^>]+>/g, '')}`);
    });

    lines.push('', '   要求：');
    if (phrase) {
      lines.push('1. 必须填写完整短语（不要只填部分）');
      lines.push('2. 按顺序给出答案，格式：1. in advance 2. make the most of ...');
    } else {
      lines.push('1. 按顺序给出答案，格式：1. word1 2. word2 ...');
    }
    lines.push('');
    return lines;
  }

  private buildSingleChoice(question: Question): string[] {
    const lines = [`${question.number}. 【单选】${question.text}`];
    for (const option of question.options ?? []) {
      lines.push(` ${option.letter}. ${option.text}`);
    }
    lines.push('');
    return lines;
  }

  private buildMultipleChoice(question: Question): string[] {
    const lines = [`${question.number}. 【多选】${question.text}`, '   （注意：本题有多个正确答案）'];
    for (const option of question.options ?? []) {
      lines.push(`   ${option.letter}. ${option.text}`);
    }
    if (hasOptionImages(question)) {
      lines.push(
        '   图片选项必须核对图片人物与听力中的说话者是否对应，包括 he/she；不能只因活动关键词出现在转写中就选该项。',
      );
    }
    lines.push('');
    return lines;
  }

  private buildTrueFalse(question: Question): string[] {
    return [
      `${question.number}. 【判断】${question.text}`,
      '   请根据材料/音频/视频内容判断正误，只回答 T（正确）或 F（错误）。',
      '',
    ];
  }

  private buildFillIn(question: Question): string[] {
    const lines = [`${question.number}. 【填空】${question.text}`];
    if ((question.inputs ?? []).length > 1) {
      lines.push(`   （共 ${(question.inputs ?? []).length} 个空）`);
    }
    if (isExpressionBankQuestion(question)) lines.push(...EXPRESSION_BANK_HINTS);
    if (question.banked_options?.length) {
      lines.push(`   可选词: ${question.banked_options.join(', ')}`);
      lines.push('   （只能从可选词中选择；必要时改变词形：单复数/时态/词性/派生词）');
      lines.push('   （若空位位于句子开头，首字母必须大写，否则会扣分）');
    }

    const hints = (question.banked_blanks ?? [])
      .map((blank, index) => ({ blank, index }))
      .filter(({ blank }) => Boolean(blank.hint));
    const contexts = (question.banked_blanks ?? [])
      .map((blank, index) => ({ blank, index }))
      .filter(({ blank }) => Boolean(blank.context));

    const cjkHints = blankCjkHints(question);
    const vocabHits: string[] = [];
    if (cjkHints.length && this.vocabStore) {
      cjkHints.forEach((hint, index) => {
        const english = this.vocabStore?.lookup(hint);
        if (english) vocabHits.push(`     空${index + 1}: ${hint} → ${english}`);
      });
    }
    if (vocabHits.length) {
      lines.push('   中文括注对应 Vocabulary 里的原词（用词以它为准）:');
      lines.push(...vocabHits);
      lines.push(
        '   （词形按句子语法自行判断：该用 -ing / -ed / 复数 / 首字母大写时就改，词干不要换词）',
      );
    } else if (cjkHints.length) {
      lines.push('   中文括注提示:');
      cjkHints.forEach((hint, index) => {
        lines.push(`     空${index + 1}: ${hint}`);
      });
      lines.push('   （答案是从本单元 Vocabulary 学过的英文表达，请用教材里的固定搭配）');
    }

    if (hints.length) {
      lines.push(
        '   已给出的字母（题干已印在输入框外面，答案请给完整单词，程序会自动去掉这部分）:',
      );
      lines.push(
        '   优先使用上下文里 Learning 页出现的搭配词汇，不要换成同前缀的其它词；按当前句子语法调整单复数、时态等词形。',
      );
      for (const { blank, index } of hints) {
        let line = `     空${(blank.index ?? index) + 1}: 已给出 ${blank.hint}`;
        if (blank.candidates?.length) {
          line += `；课文里以它开头的词: ${blank.candidates.join(', ')}`;
        }
        lines.push(line);
      }
    }
    if (contexts.length) {
      lines.push('   上下文（只给空位附近的一小段）:');
      for (const { blank, index } of contexts) {
        let line = `     空${(blank.index ?? index) + 1}: ${String(blank.context ?? '').slice(0, 140)}`;
        const right = String(blank.right_context ?? '').trim();
        if (right) line += `  ___  ${right.slice(0, 80)}`;
        lines.push(line);
      }
    }
    lines.push('');
    return lines;
  }

  private buildText(question: Question, directions = '', multiText = false): string[] {
    const lines = [`${question.number}. 【简答题】${question.text}`];
    if ((question.inputs ?? []).length > 1) {
      lines.push(`   （共 ${(question.inputs ?? []).length} 小题）`);
    }
    const combinedDirections = `${question.directions ?? ''}\n${directions ?? ''}`;
    const target = detectTranslationDirection(String(question.text ?? ''), combinedDirections);
    const multiItem = multiText || (question.inputs ?? []).length > 1;
    if (target === 'en') {
      const suffix = multiItem ? '请按题号分别编号输出' : '不要保留中文原文或题号';
      lines.push(`   （翻译题：把原文完整翻译成英文，只输出英文译文，${suffix}）`);
    } else if (target === 'zh') {
      const suffix = multiItem ? '请按题号分别编号输出' : '不要保留英文原文或题号';
      lines.push(`   （翻译题：把原文完整翻译成中文，只输出中文译文，${suffix}）`);
    } else if (target === 'generic') {
      const suffix = multiItem ? '请按题号分别编号输出' : '不要保留原文或题号';
      lines.push(`   （翻译题：请按题目指示完成翻译，只输出译文，${suffix}）`);
    } else {
      lines.push('   （请提供简洁准确的回答，如果不是翻译题，那么只用英文回答）');
    }
    lines.push('');
    return lines;
  }

  private buildMyVoiceText(question: Question): string[] {
    return [
      `${question.number}. 【My voice文字作答】${question.text}`,
      '   要求：只输出一段可直接填写到输入框的英文介绍。',
      '   限制：500字符以内，不要说明自己无法录音或上传。',
      '',
    ];
  }

  buildSpeakingScript(question: Question, directions = '', targetSeconds = 90, classify = false): string {
    const seconds = Number(targetSeconds) || 90;
    const wordsLow = Math.max(1, Math.trunc(seconds * 2.1));
    const wordsHigh = Math.max(wordsLow + 1, Math.trunc(seconds * 2.6));

    const lines = [
      classify ? '【口语意图判断】依据指令和题干区分朗读与自主回答。有音频不代表要求跟读。' : '【口语录音题】请直接用英文回答，不要复读题目。',
      `【题目要求】${String(question.text ?? '').trim().slice(0, 900)}`,
    ];
    const cleanDirections = String(directions ?? '').trim();
    if (cleanDirections && cleanDirections !== String(question.text ?? '')) {
      lines.push(`【题目指示】${cleanDirections.slice(0, 400)}`);
    }
    if (this.vocabStore && this.vocabStore.size) {
      lines.push('【本单元 Vocabulary（尽量自然地用上这些表达，不要硬塞）】');
      lines.push(...this.vocabStore.promptLines(24));
    }
    lines.push(
      '【输出要求】',
      classify
        ? '1. 只输出 JSON。跟读或朗读：{"mode":"read"}；自主回答、描述或复述：{"mode":"answer","script":"可直接朗读的英文回答，不复读题目"}；无法确定：{"mode":"unknown"}。'
        : '1. 只输出可以直接朗读的英文正文；不要标题、不要 markdown、不要括号说明、不要中文。',
      `2. 回答稿目标 ${seconds} 秒，长度约 ${wordsLow}-${wordsHigh} 词，句子短、口语化，适合朗读。`,
      '3. 紧扣题目要求组织内容，并结合相关材料给出具体回答。',
    );
    return lines.join('\n');
  }

  /**
   * B-15：讨论板发帖（Python `_compose`）：
   * 直接要求 60-90 词英文讨论回复，纯文本、无标题/编号/解释。
   */
  private buildDiscussionBoard(question: Question): string[] {
    const topic = String(question.text ?? '').trim().slice(0, 1200);
    return [
      `${question.number}. 【讨论题】${topic}`,
      '   请用英文写一段 60-90 词、观点明确的讨论回复（3 个要点，可举例），',
      '   直接输出正文，不要标题、不要编号、不要解释。',
      '',
    ];
  }

  private buildUnknown(question: Question): string[] {
    const lines = [`${question.number}. 【题】${question.text}`];
    for (const option of question.options ?? []) {
      lines.push(`   ${option.letter}. ${option.text}`);
    }
    lines.push('');
    return lines;
  }

  /**
   * B-1 / C-21：v3 下拉题在抓到候选前没有 `context`，此时必须走紧凑格式；
   * 只有 v2 完形填空那种带上下文的 `banked_blanks` 才逐空打印 `空N: context`。
   */
  private buildDropdownSelect(question: Question): string[] {
    const blanks = question.banked_blanks ?? [];
    const hasContexts = blanks.some((blank) => String(blank.context ?? '').trim());
    const optionsLine = (question.banked_options ?? []).join(', ');
    if (!blanks.length || !hasContexts) {
      const lines = [`${question.number}. 【选择填空】${question.text}`];
      const count =
        blanks.length ||
        (question.inputs ?? []).length ||
        (String(question.text ?? '').match(/\(\d+\)|\b\d{1,2}\)/g) ?? []).length ||
        1;
      lines.push(`   （共 ${count} 个空，按空号 1..${count} 顺序作答）`);
      if (optionsLine) {
        lines.push(`   可选选项: ${optionsLine}`);
        lines.push('   （只能从选项中选择；必要时按语法改变词形，句首记得大写）');
      }
      lines.push('   要求：按顺序给出答案，格式：1. 答案1 2. 答案2 ...');
      lines.push('');
      return lines;
    }

    const lines = [
      `${question.number}. 【选择填空】请从选项中选择合适的词填入空白处：`,
    ];
    if (optionsLine) lines.push(`   可选选项: ${optionsLine}`);
    const fullTextLine = String(question.text ?? '')
      .split(/\r?\n/)
      .find((line) => line.startsWith('【全文】'));
    const passage = fullTextLine
      ? fullTextLine.slice('【全文】'.length).trim().slice(0, 6000)
      : String(question.text ?? '').trim().slice(0, 6000);
    if (passage) lines.push(`   全文: ${passage}`);
    lines.push('');
    blanks.forEach((blank, index) => {
      const context = String(blank.context ?? '');
      const clipped = context.length > 400 ? `${context.slice(0, 400)}...` : context;
      lines.push(`   空${index + 1}: ${clipped.replace(/<[^>]+>/g, '')}`);
    });
    lines.push('', '要求：按顺序给出答案，格式：1. do 2. make ...', '');
    return lines;
  }

  private formatInstructions(typeCounts: ReadonlyMap<string, number>): string[] {
    const lines = ['-'.repeat(50), '请按以下格式回答：'];
    const hasSingle =
      typeCounts.has('SINGLE_CHOICE') ||
      typeCounts.has('VOCABULARY_TEST') ||
      typeCounts.has('LISTENING_CHOICE') ||
      typeCounts.has('VIDEO_CHOICE');
    const hasMultiple = typeCounts.has('MULTIPLE_CHOICE');

    if (hasSingle && !hasMultiple) {
      lines.push('单选题: 直接返回选项字母，如：A 或 1. A');
      lines.push('注意：每道题只选一个答案！');
    } else if (hasMultiple && !hasSingle) {
      lines.push('多选题: 返回多个字母，如：AB 或 1. AB');
      lines.push('注意：每道题可能有一个或多个正确答案！');
    } else if (hasSingle && hasMultiple) {
      lines.push('混合题型：');
      lines.push('- 单选题: 返回单个字母，如：A');
      lines.push('- 多选题: 返回多个字母，如：AB');
      lines.push('请仔细判断每道题是单选还是多选！');
      lines.push("判断依据：题目明确标注'多选'或有多个正确选项时选多个，否则单选");
    }

    if (typeCounts.has('BANKED_CLOZE') || typeCounts.has('DROPDOWN_SELECT')) {
      lines.push('选词/选择填空: 1. 答案1 2. 答案2 ...（答案可以是多词短语）');
    }
    if (typeCounts.has('FILL_IN')) {
      lines.push('填空题: 每空一行，按空号编号：\n1. 答案1\n2. 答案2 ...（可多词，保留小数）');
    }
    if (typeCounts.has('LISTENING_FILL_IN')) {
      lines.push('听力/视频填空题: 每空一行，按空号编号：\n1. 答案1\n2. 答案2 ...（照抄转写原文，保留小数）');
    }
    if (typeCounts.has('TRUE_FALSE')) lines.push('判断题: 每题回答 T 或 F，如：1. T 2. F');
    if (typeCounts.has('TEXT')) {
      const textCount = typeCounts.get('TEXT') ?? 0;
      lines.push(
        textCount > 1
          ? `简答题: 1. 答案内容...（本页共 ${textCount} 道简答题，必须从 1 到 ${textCount} 逐题编号、` +
              '每题单独一行输出；答案正文里出现的 Para. 2. / Note 3. 之类引用不是题号，不要省略）'
          : '简答题: 1. 答案内容...',
      );
    }
    if (typeCounts.has('MY_VOICE_TEXT')) lines.push('My voice文字作答: 1. 英文介绍内容（500字符以内）');
    if (typeCounts.has('SORTING')) lines.push('排序题: 按题号返回排序后的字母，如：1. B E A D C F');
    if (typeCounts.has('MATCHING')) lines.push('匹配题: 每空一个字母，格式：1. B 2. A 3. F（不要写单词）');
    if (typeCounts.has('PARAGRAPH_MATCH')) {
      lines.push('段落信息匹配: 1. H 2. N ...（只填段落字母，同一段可重复）');
    }
    if (typeCounts.has('LINK_MATCH')) {
      lines.push('连线匹配: 提示序号配选项字母，格式：1. D 2. C 3. A 4. B（不要写选项原文）');
    }
    lines.push('-'.repeat(50));
    return lines;
  }

  /** v3：同一题组多道填小题时，要求按整组空号连续编号。 */
  buildFillFormatHint(questions: readonly Question[]): string {
    const fillQuestions = questions.filter((question) =>
      ['FILL_IN', 'DROPDOWN_SELECT'].includes(questionTypeName(question)),
    );
    const blankCount = (question: Question): number => questionAnswerCount(question) || 1;
    const totalBlanks = fillQuestions.reduce((sum, question) => sum + blankCount(question), 0);
    if (fillQuestions.length < 2 || totalBlanks < 2) return '';
    const ranges: string[] = [];
    let offset = 0;
    for (const question of fillQuestions) {
      const count = blankCount(question);
      ranges.push(
        `小题${question.number} 的局部空号 1..${count} 对应整组空号 ${offset + 1}..${offset + count}`,
      );
      offset += count;
    }
    return (
      '\n【本题组格式】\n' +
      `本题目组共 ${fillQuestions.length} 道小题、${totalBlanks} 个空，` +
      `请按空号 1..${totalBlanks} 连续编号作答，` +
      '不要按小题再分组，也不要在答案里加括号或额外题号，' +
      '例如：1. answer1 2. answer2 3. answer3\n' +
      ranges.join('\n') +
      '\n'
    );
  }

  /** v3：把每个空抓到的下拉候选写进 prompt。 */
  buildDropdownOptionsPrompt(questions: readonly Question[]): string {
    if (!questions.length) return '';
    const lines: string[] = [];
    let offset = 0;
    for (const question of questions) {
      const blanks = question.banked_blanks ?? [];
      blanks.forEach((blank, localIndex) => {
        const index = offset + localIndex + 1;
        const options = (blank.options ?? []).map((option) => String(option ?? '').trim()).filter(Boolean);
        if (options.length) lines.push(`   空${index} 候选: ${options.join(' / ')}`);
      });
      const allOptions = [...new Set(blanks.flatMap((blank) => blank.options ?? []).filter(Boolean))];
      if (allOptions.length && !(question.banked_options ?? []).length) {
        question.banked_options = allOptions;
      }
      offset += questionAnswerCount(question) || blanks.length || 1;
    }
    if (!lines.length) return '';
    return `\n【空位候选】每个空只能从下列候选中选择，尽量按原样（含大小写）作答：\n${lines.join(
      '\n',
    )}\n`;
  }

  buildGroupPrompt(
    questions: readonly Question[],
    direction = '',
    groupType = '',
    kind = '',
    options: PromptBuildOptions = {},
  ): string {
    let prompt = this.build(questions, direction, options);
    prompt += this.buildFillFormatHint(questions);
    if (groupType === 'fill_blanks_dropdown_group' || kind === 'dropdown') {
      prompt += this.buildDropdownOptionsPrompt(questions);
    }
    return prompt;
  }
}

// --------------------------------------------------------------------------- //
// OpenAI 兼容客户端
// --------------------------------------------------------------------------- //

export const SYSTEM_PROMPT = `你是一个专业的英语教学助手，擅长分析英语题目。
请根据题目要求给出准确答案，注意区分不同题型：
- 词汇匹配题：根据英文选中文，或根据中文选英文
- 选词填空：选择最合适的单词填入
- 阅读理解：基于文章内容作答
- 听力选择题：基于音频转写内容作答
- 视频选择题：基于视频转写内容作答
- 排序题：根据材料出现顺序返回选项字母序列`;

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface AiTransportRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body: string;
  timeout: number;
}

export interface AiTransportResponse {
  status: number;
  text: string;
}

export type AiTransport = (request: AiTransportRequest) => Promise<AiTransportResponse>;

export class AiRequestError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status = 0, body = '') {
    super(message);
    this.name = 'AiRequestError';
    this.status = status;
    this.body = body;
  }
}

export interface OpenAICompatibleClientOptions {
  config: Partial<UserConfig> | UserConfig;
  transport?: AiTransport;
  log?: (message: string, level?: LogLevel) => void;
  sleep?: (seconds: number) => Promise<void>;
  random?: () => number;
  stopRequested?: () => boolean;
}

export interface AskOptions {
  retryCount?: number;
  screenshot?: Uint8Array | string | null;
  remember?: boolean;
  requireImage?: boolean;
  stopRequested?: () => boolean;
  timeout?: number;
}

export interface ApiTestResult {
  ok: boolean;
  apiOk: boolean;
  apiFail: boolean;
  apiStatus: string;
  elapsedMs?: number;
  statusCode?: number;
  error?: string;
}

/** `GET /models` 拉取结果：`ok` 为真时 `models` 已去重排序。 */
export interface FetchModelsResult {
  ok: boolean;
  models: string[];
  status: string;
  statusCode?: number;
  error?: string;
}

function defaultAiTransport(): AiTransport {
  return async (request) => {
    const response = await gmRequestPromise({
      method: request.method,
      url: request.url,
      headers: request.headers,
      data: request.body,
      timeout: Math.max(1, Math.round(request.timeout * 1000)),
      responseType: 'text',
    });
    return { status: response.status, text: response.text };
  };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

export class OpenAICompatibleClient {
  readonly config: Partial<UserConfig>;
  readonly enabled: boolean;
  conversationHistory: ChatMessage[] = [];
  materialMessages: ChatMessage[] = [];
  currentChapterId: string | null = null;
  accumulatedPassages = new Set<string>();

  /** 新版 OpenAI 模型的参数兼容记忆：同一客户端复用，配置变更会重建客户端。 */
  private _useMaxCompletionTokens = false;
  private _omitTemperature = false;

  private readonly _transport: AiTransport;
  private readonly _log: (message: string, level?: LogLevel) => void;
  private readonly _sleep: (seconds: number) => Promise<void>;
  private readonly _random: () => number;
  private readonly _stopRequested: () => boolean;

  constructor(options: OpenAICompatibleClientOptions) {
    this.config = options.config;
    this.enabled = isAiConfigured(options.config);
    this._transport = options.transport ?? defaultAiTransport();
    this._log = options.log ?? (() => undefined);
    this._sleep = options.sleep ?? ((seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)));
    this._random = options.random ?? Math.random;
    this._stopRequested = options.stopRequested ?? (() => false);
  }

  startNewChapter(chapterId: string): void {
    this.currentChapterId = String(chapterId ?? '');
    this._log(`记录章节：${this.currentChapterId.slice(0, 50)}`, 'debug');
  }

  forceReset(chapterId: string): void {
    this.conversationHistory = [];
    this.materialMessages = [];
    this.currentChapterId = String(chapterId ?? '');
    this.accumulatedPassages = new Set();
    this._log(`重置章节上下文：${this.currentChapterId.slice(0, 50)}`, 'debug');
  }

  addPassageIfNew(passage: string): boolean {
    return this.addContextIfNew(passage, '阅读材料', '材料');
  }

  addAudioTranscriptIfNew(transcript: string): boolean {
    return this.addContextIfNew(transcript, '听力音频转写', '音频转写');
  }

  addVideoTranscriptIfNew(transcript: string): boolean {
    return this.addContextIfNew(transcript, '视频转写', '视频转写');
  }

  addContextIfNew(content: string, label: string, ackLabel: string): boolean {
    const text = String(content ?? '');
    if (!text.trim() || (label === '阅读材料' && text.length < 50)) return false;
    const passageHash = md5Hex(text).slice(0, 16);
    if (this.accumulatedPassages.has(passageHash)) {
      this._log(`${ackLabel}已存在，跳过重复注入`, 'debug');
      return false;
    }
    this.accumulatedPassages.add(passageHash);
    const materialIndex = this.accumulatedPassages.size;
    this.materialMessages.push({
      role: 'user',
      content: `【${label} ${materialIndex}】\n\n${text}\n\n请理解以上内容，等待后续问题。`,
    });
    this.materialMessages.push({
      role: 'assistant',
      content: `我已理解${ackLabel} ${materialIndex}。请提出问题。`,
    });
    this._log(
      `已注入${ackLabel}（${text.length} 字），当前共 ${this.accumulatedPassages.size} 份上下文`,
      'debug',
    );
    return true;
  }

  private _screenshotDataUrl(screenshot: Uint8Array | string | null | undefined): string | null {
    if (!screenshot) return null;
    if (typeof screenshot === 'string') {
      return screenshot.startsWith('data:') ? screenshot : `data:image/png;base64,${screenshot}`;
    }
    return `data:image/png;base64,${base64Encode(screenshot)}`;
  }

  private _chatUrl(): string {
    const base = String(this.config.base_url ?? '').replace(/\/+$/, '');
    return `${base}/chat/completions`;
  }

  private _headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${String(this.config.api_key ?? '')}`,
    };
  }

  /** 模型不支持 `max_tokens` 字段名（需改用 `max_completion_tokens`）。 */
  private _rejectsMaxTokensField(message: string): boolean {
    const text = message.toLowerCase();
    if (!text.includes('max_tokens')) return false;
    return [
      'max_completion_tokens',
      'unsupported parameter',
      'not supported',
      'unrecognized',
      'unknown parameter',
      'extra_forbidden',
    ].some((hint) => text.includes(hint));
  }

  /** 模型不支持自定义 `temperature`（只接受默认值）。 */
  private _rejectsTemperature(message: string): boolean {
    const text = message.toLowerCase();
    if (!text.includes('temperature')) return false;
    return [
      'unsupported',
      'not supported',
      'only the default',
      'does not support',
      'not allowed',
      'cannot be',
      'must be 1',
      'invalid_value',
    ].some((hint) => text.includes(hint));
  }

  /** 预算数值超限（字段名本身被支持），可减半后重试。 */
  private _isBudgetRejection(message: string): boolean {
    const text = message.toLowerCase();
    if (this._rejectsMaxTokensField(text)) return false;
    return [
      'max_tokens',
      'max_completion_tokens',
      'max output',
      'too large',
      'maximum context',
      'must be <=',
      'at most',
    ].some((hint) => text.includes(hint));
  }

  /** HTTP 403 + OpenAI 地区受限特征：网络/代理所在地区不受支持。 */
  private _isRegionBlocked(status: number, body: string): boolean {
    if (status !== 403) return false;
    const text = body.toLowerCase();
    return (
      text.includes('unsupported_country_region_territory') ||
      text.includes('country, region, or territory not supported')
    );
  }

  /** 从响应体提取单行精简错误摘要（`error.message` / `message` / `detail`）。 */
  private _errorSummary(body: string, limit = 160): string {
    let text = '';
    try {
      const payload = JSON.parse(body) as unknown;
      const pick = (value: unknown): string => {
        if (typeof value === 'string') return value;
        if (!value || typeof value !== 'object') return '';
        const record = value as Record<string, unknown>;
        for (const key of ['message', 'detail']) {
          if (typeof record[key] === 'string' && String(record[key]).trim()) {
            return String(record[key]).trim();
          }
        }
        return pick(record.error);
      };
      text = pick(payload);
    } catch {
      text = body;
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, limit);
  }

  /** 兼容 `[{id}]` / `[{name}]` / `['id']` 与 `data` / `models` 包裹结构。 */
  private _parseModelList(text: string): string[] | null {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return null;
    }
    const items: unknown[] = [];
    if (Array.isArray(payload)) items.push(...payload);
    else if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      for (const key of ['data', 'models']) {
        if (Array.isArray(record[key])) items.push(...(record[key] as unknown[]));
      }
    }
    const models = new Set<string>();
    for (const item of items) {
      const value =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? ((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name)
            : null;
      if (typeof value !== 'string') continue;
      const id = value.trim();
      if (id) models.add(id);
    }
    return [...models].sort();
  }

  /** 按实例记忆的字段策略构造 chat 请求参数。 */
  private _chatBody(messages: ChatMessage[], maxTokens: number): Record<string, unknown> {
    const body: Record<string, unknown> = { model: this.config.model, messages };
    if (this._useMaxCompletionTokens) body.max_completion_tokens = maxTokens;
    else body.max_tokens = maxTokens;
    if (!this._omitTemperature) body.temperature = this.config.temperature;
    return body;
  }

  private _isImageUnsupportedError(error: unknown): boolean {
    const text = String(error instanceof Error ? error.message : error).toLowerCase();
    if (
      !['image', 'vision', 'multimodal', 'image_url', 'unsupported content'].some((word) =>
        text.includes(word),
      )
    ) {
      return false;
    }
    const status = error instanceof AiRequestError ? error.status : 0;
    return !status || [400, 404, 413, 415, 422].includes(status);
  }

  private async _post(body: Record<string, unknown>, timeout: number): Promise<Record<string, unknown>> {
    const response = await this._transport({
      url: this._chatUrl(),
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(body),
      timeout,
    });
    const status = Number(response.status) || 0;
    if (status < 200 || status >= 300) {
      throw new AiRequestError(`HTTP ${status}: ${response.text.slice(0, 800)}`, status, response.text);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new AiRequestError('响应不是 JSON', status, response.text);
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new AiRequestError('响应结构异常', status, response.text);
    }
    return parsed as Record<string, unknown>;
  }

  /**
   * 兼容 §4.1 的 `ask`：预算减半、推理耗尽加倍重试、多模态降级、历史上限 20。
   */
  async ask(prompt: string, options: AskOptions = {}): Promise<string | null> {
    if (!this.enabled) {
      this._log('未配置 AI 接口，无法调用大模型作答', 'warning');
      return null;
    }
    let screenshot = this._screenshotDataUrl(options.screenshot);
    if (options.requireImage && !screenshot) {
      this._log('需要题目图片上下文但截图不可用，停止作答', 'warning');
      return null;
    }
    const retryCount = Math.max(1, Math.trunc(options.retryCount ?? 3));
    const timeout = options.timeout ?? 120;
    const stopRequested = options.stopRequested ?? this._stopRequested;
    let maxTokens = Math.max(Number(this.config.max_tokens ?? 0) || 0, 32768);
    let requestTokens = maxTokens;
    // 字段级参数降级在单次 ask 内每类最多触发一次，避免死循环
    const downgraded = { maxTokensField: false, temperature: false };

    for (let attempt = 0; attempt < retryCount; attempt += 1) {
      if (stopRequested()) return null;
      try {
        const askPrompt =
          attempt > 0
            ? `${prompt}\n\n【重要】请直接给出最终答案，不要输出推理过程，不要解释。`
            : prompt;
        const userMessage: ChatMessage = screenshot
          ? {
              role: 'user',
              content: [
                { type: 'text', text: askPrompt },
                { type: 'image_url', image_url: { url: screenshot } },
              ],
            }
          : { role: 'user', content: askPrompt };

        const messages: ChatMessage[] = [
          { role: 'system', content: SYSTEM_PROMPT },
          ...this.materialMessages,
          ...this.conversationHistory,
          userMessage,
        ];

        const estimatedTokens = messages.reduce((sum, msg) => {
          const content = msg.content;
          if (typeof content === 'string') {
            const cjk = (content.match(/[\u4e00-\u9fff]/g) ?? []).length;
            const other = Math.max(0, content.length - cjk);
            return sum + 4 + Math.ceil(cjk * 1.5 + other / 4);
          }
          if (Array.isArray(content)) {
            return (
              sum +
              4 +
              content.reduce((partSum, part) => {
                if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
                  const cjk = (part.text.match(/[\u4e00-\u9fff]/g) ?? []).length;
                  const other = Math.max(0, part.text.length - cjk);
                  return partSum + Math.ceil(cjk * 1.5 + other / 4);
                }
                return partSum + 256;
              }, 0)
            );
          }
          return sum + 4;
        }, 0);
        const modelLabel = this.config.model || '未指定';
        this._log(`正在请求 AI 作答（${modelLabel}）…`, 'info');
        this._log(`AI 请求估算：约 ${estimatedTokens} tokens，模型 ${modelLabel}`, 'debug');

        requestTokens = maxTokens;
        let response: Record<string, unknown>;
        for (;;) {
          try {
            response = await this._post(this._chatBody(messages, requestTokens), timeout);
            break;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!downgraded.maxTokensField && this._rejectsMaxTokensField(message)) {
              downgraded.maxTokensField = true;
              this._useMaxCompletionTokens = true;
              this._log('接口不支持 max_tokens，改用 max_completion_tokens 重试', 'debug');
              continue;
            }
            if (!downgraded.temperature && this._rejectsTemperature(message)) {
              downgraded.temperature = true;
              this._omitTemperature = true;
              this._log('接口不支持自定义 temperature，省略该参数重试', 'debug');
              continue;
            }
            if (this._isBudgetRejection(message) && requestTokens > 4096) {
              requestTokens = Math.floor(requestTokens / 2);
              this._log(`模型不接受当前 max_tokens，减半到 ${requestTokens} 重试`, 'debug');
              continue;
            }
            throw error;
          }
        }
        maxTokens = requestTokens;

        const choices = Array.isArray(response.choices) ? response.choices : [];
        const choice = choices[0] as
          | {
              finish_reason?: unknown;
              message?: { content?: unknown };
            }
          | undefined;
        const finishReason = choice?.finish_reason;
        const answer = contentToText(choice?.message?.content ?? '').trim();

        if (!answer) {
          if (finishReason === 'length') {
            if (attempt === retryCount - 1) {
              this._log('模型输出长度耗尽，已达最大重试次数', 'error');
              return null;
            }
            if (maxTokens < 32768) maxTokens = Math.min(maxTokens * 2, 32768);
            this._log('模型输出被截断，简化提示后重试…', 'warning');
            this._log(
              `推理耗尽 token（finish_reason=length），使用 max_tokens=${maxTokens} 和简化问法重试`,
              'debug',
            );
            continue;
          }
          this._log('模型返回空内容', 'warning');
          this._log(`模型返回空内容（finish_reason=${String(finishReason)}）`, 'debug');
          return null;
        }

        this._log(`已收到 AI 回答（${answer.length} 字）`, 'info');

        if (options.remember !== false) {
          this.conversationHistory.push({ role: 'user', content: prompt });
          this.conversationHistory.push({ role: 'assistant', content: answer });
          this.conversationHistory = this.conversationHistory.slice(-20);
        }
        return answer;
      } catch (error) {
        if (screenshot && this._isImageUnsupportedError(error)) {
          if (options.requireImage) {
            this._log('接口无法识别题目图片，停止作答', 'error');
            return null;
          }
          screenshot = null;
          this._log('接口不支持图片输入，改用纯文本重试', 'warning');
        }
        if (attempt < retryCount - 1) {
          const delay = 2 ** attempt + this._random();
          await this._sleep(delay);
        }
        const message = error instanceof Error ? error.message : String(error);
        this._log(`AI 调用失败：${message.slice(0, 200)}`, 'error');
      }
    }
    return null;
  }

  /** 探活参数：遵循已记忆的字段策略（`max_tokens=1` / `max_completion_tokens=16`）。 */
  private _probeBody(): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: [{ role: 'user', content: 'ping' }],
    };
    if (this._useMaxCompletionTokens) body.max_completion_tokens = 16;
    else body.max_tokens = 1;
    return body;
  }

  /** §6.8 API 探活：POST `ping`，max_tokens=1，15s 超时。 */
  async testConnection(timeout = 15): Promise<ApiTestResult> {
    if (!this.enabled) {
      return { ok: true, apiOk: false, apiFail: false, apiStatus: '未配置 API' };
    }
    const started = Date.now();
    try {
      const send = () =>
        this._transport({
          url: this._chatUrl(),
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify(this._probeBody()),
          timeout,
        });
      let response = await send();
      let status = Number(response.status) || 0;
      if (status === 400 && !this._useMaxCompletionTokens && this._rejectsMaxTokensField(response.text)) {
        this._useMaxCompletionTokens = true;
        response = await send();
        status = Number(response.status) || 0;
      }
      const elapsedMs = Date.now() - started;
      if (status >= 200 && status < 300) {
        return {
          ok: true,
          apiOk: true,
          apiFail: false,
          apiStatus: `接口正常 · ${(elapsedMs / 1000).toFixed(1)} s`,
          elapsedMs,
          statusCode: status,
        };
      }
      if (this._isRegionBlocked(status, response.text)) {
        return {
          ok: false,
          apiOk: false,
          apiFail: true,
          apiStatus: `当前网络/代理地区不受支持 · ${status}`,
          elapsedMs,
          statusCode: status,
        };
      }
      if (status === 401 || status === 403) {
        return {
          ok: false,
          apiOk: false,
          apiFail: true,
          apiStatus: `API Key 无效 · ${status}`,
          elapsedMs,
          statusCode: status,
        };
      }
      const summary = this._errorSummary(response.text);
      return {
        ok: false,
        apiOk: false,
        apiFail: true,
        apiStatus: summary ? `接口异常 · ${status}：${summary}` : `接口异常 · ${status}`,
        elapsedMs,
        statusCode: status,
      };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      return {
        ok: false,
        apiOk: false,
        apiFail: true,
        apiStatus: `接口连不上 · ${name}`,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** `GET /models` 拉取模型清单（支持尚未保存的 `base_url` / `api_key` 覆盖）。 */
  async fetchModels(
    overrides: { base_url?: string; api_key?: string; timeout?: number } = {},
  ): Promise<FetchModelsResult> {
    const base = String(overrides.base_url ?? this.config.base_url ?? '')
      .trim()
      .replace(/\/+$/, '');
    const key = String(overrides.api_key ?? this.config.api_key ?? '').trim();
    if (!base) return { ok: false, models: [], status: '请先填写接口地址' };
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    try {
      const response = await this._transport({
        url: `${base}/models`,
        method: 'GET',
        headers,
        body: '',
        timeout: overrides.timeout ?? 15,
      });
      const status = Number(response.status) || 0;
      const text = String(response.text ?? '');
      if (this._isRegionBlocked(status, text)) {
        return {
          ok: false,
          models: [],
          status: '拉取失败：当前网络/代理地区不受支持（HTTP 403）',
          statusCode: status,
        };
      }
      if (status === 401 || status === 403) {
        return {
          ok: false,
          models: [],
          status: `拉取失败：API Key 无效或未授权（HTTP ${status}）`,
          statusCode: status,
        };
      }
      if (status === 404) {
        return {
          ok: false,
          models: [],
          status: '拉取失败：接口不支持 /models（HTTP 404），请手动填写模型名',
          statusCode: status,
        };
      }
      if (status < 200 || status >= 300) {
        const summary = this._errorSummary(text);
        return {
          ok: false,
          models: [],
          status: `拉取失败：接口异常（HTTP ${status}）${summary ? `：${summary}` : ''}`,
          statusCode: status,
        };
      }
      const models = this._parseModelList(text);
      if (!models) {
        return {
          ok: false,
          models: [],
          status: '拉取失败：返回格式无法识别，请手动填写模型名',
          statusCode: status,
        };
      }
      if (!models.length) {
        return {
          ok: false,
          models: [],
          status: '接口未返回可用模型，请手动填写模型名',
          statusCode: status,
        };
      }
      return { ok: true, models, status: `已拉取 ${models.length} 个模型`, statusCode: status };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      return {
        ok: false,
        models: [],
        status: `拉取失败：接口连不上（${name}）`,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
