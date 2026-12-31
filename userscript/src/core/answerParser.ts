/**
 * 答案解析、清洗与格式修复（1:1 移植 `UnipusAI_Helper.py` §3.3/§3.4/§4.3）。
 *
 * 这些函数是「AI 回答任意格式 → executor 可消费格式」的唯一入口，正则顺序敏感。
 */

import type { BlankItem, Question } from '../types/models';
import { collapseSpaces } from './py';

export const ANSWER_LABEL_PATTERN =
  '(?:My voice文字作答|简答题|选词/选择填空|填空题|答案|选词填空|翻译|Answer)';

export const NUMBER_PREFIX_PATTERN =
  '(?:空\\s*)?\\d+\\s*(?:\\.(?!\\d)|:(?!\\d)|[、：\\)\\]])|Blank\\s*\\d+\\s*(?:\\.(?!\\d)|:(?!\\d)|[、：\\)\\]])';

export const CJK_HINT_PATTERN = /[（(]\s*([\u4e00-\u9fa5][^（）()]{0,40}?)\s*[）)]/g;
export const CJK_CHAR_PATTERN = /[\u4e00-\u9fa5]/;

const EXPRESSION_BANK_PATTERN =
  /expressions?\s+given\s+below|fill\s+in\s+the\s+blanks\s+with\s+the\s+expressions/i;
const EXPRESSION_FORM_PATTERN = /change\s+the\s+form/i;
const EXPRESSION_ONCE_PATTERN = /each\s+expression|expressions?\s+can\s+be\s+used/i;

/** 表达库题型必须强制的 6 条变形规则（逐字保留）。 */
export const EXPRESSION_BANK_HINTS: readonly string[] = [
  '【短语变形填空】请输出按句子语法变形后的完整表达，不要照抄词库原形。',
  '1. 不规则动词整体变化：dig up→dug up、take up→took up、come to the rescue→came to the rescue。',
  '2. 空格若缺助动词或 be 动词，要一并写进空里：will get away from、are equipped with（be 随主语变位）。',
  '3. take ... for granted 的 ... 要换成句子需要的宾语；put one\'s feet up 的 one\'s 要按主语换成 their / his / her。',
  '4. 词库里每个表达恰好用一次：不要重复、不要漏用；先通读全部句子做全局分配，再逐空给答案。',
  '5. 每个空可以包含多个单词，答案里不要带括号注释、词形解释或其它说明。',
  '6. 只有空位在句首时首字母才大写：At the heart of / Early on / In the course of；句中一律保持小写：distinguish / come up with / wrestled with / rather than / refrain from。平台大小写也计分。',
];

export const PREFIX_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'at',
  'for',
  'with',
  'by',
  'as',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'that',
  'this',
  'these',
  'those',
  'it',
  'its',
  'their',
  'his',
  'her',
  'our',
  'your',
  'my',
  'from',
  'into',
  'about',
  'than',
  'then',
  'so',
  'but',
  'if',
  'when',
  'while',
  'can',
  'will',
  'would',
  'should',
  'could',
  'may',
  'might',
  'must',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'not',
  'no',
  'more',
  'most',
  'very',
  'also',
  'such',
  'which',
  'who',
  'whom',
  'whose',
  'there',
  'here',
  'we',
  'you',
  'they',
  'he',
  'she',
  'i',
  'per',
  'all',
  'any',
  'some',
  'each',
  'every',
  'both',
  'other',
  'same',
  'own',
]);

function numberPrefixPattern(number: number): string {
  return `(?:(?:空\\s*)?${number}\\s*(?:\\.(?!\\d)|:(?!\\d)|[、：\\)\\]])|Blank\\s*${number}\\s*(?:\\.(?!\\d)|:(?!\\d)|[、：\\)\\]]))`;
}

/**
 * 正文引用边界护栏：`Para. 3.` / `Section 2.` / `Fig. 4.` / `Line 7.` 不是题号边界。
 *
 * 没有这道护栏，阅读理解的主观题答案 `According to Para. 3. we are ...` 会被
 * `extractAnswerByNumber` 截成 `According to Para.`，甚至把第 2 题答案的尾巴
 * (`we are ...`) 错当成第 3 题的答案。
 *
 * 词表展开成 `[pP][aA][rR][aA]`，这样无论调用方加不加 `i` flag 都能命中。
 */
const REFERENCE_WORDS: readonly string[] = [
  'para',
  'paragraph',
  'section',
  'chapter',
  'line',
  'fig',
  'figure',
  'table',
  'page',
  'step',
  'unit',
  'column',
  'appendix',
  'exhibit',
];

const REFERENCE_WORD_GUARD = `(?<!\\b(?:${REFERENCE_WORDS.map((word) =>
  word
    .split('')
    .map((char) => `[${char.toLowerCase()}${char.toUpperCase()}]`)
    .join(''),
).join('|')})\\.?\\s)`;

/** `_normalize_answer_labels`：在标签/序号前插入换行，避免一整段被当成一个答案。 */
export function normalizeAnswerLabels(answer: unknown): string {
  const pattern = new RegExp(
    `(?<!^)(?<![$\\w])\\s+${REFERENCE_WORD_GUARD}((?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?(?:${NUMBER_PREFIX_PATTERN}))`,
    'gi',
  );
  return String(answer ?? '')
    .trim()
    .replace(pattern, '\n$1');
}

/** `_clean_extracted_answer`：剥掉前缀标签、题号和后缀标签。 */
export function cleanExtractedAnswer(answer: unknown): string {
  let text = String(answer ?? '').trim();
  text = text.replace(new RegExp(`^${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*`, 'i'), '');
  text = text.replace(new RegExp(`^(?:${NUMBER_PREFIX_PATTERN})\\s*`, 'i'), '');
  text = text.replace(new RegExp(`\\s*${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*$`, 'i'), '');
  return text.trim();
}

export function extractAnswerByNumber(answer: unknown, questionNumber: number): string {
  const text = normalizeAnswerLabels(answer);
  const labelPrefix = `(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*${REFERENCE_WORD_GUARD})?`;
  const numberPrefix = numberPrefixPattern(questionNumber);
  const nextPrefix = `(?<![$\\w])(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?${REFERENCE_WORD_GUARD}(?:${NUMBER_PREFIX_PATTERN})`;
  const pattern = new RegExp(
    `(?<![$\\w])${REFERENCE_WORD_GUARD}${labelPrefix}${numberPrefix}\\s*(.+?)(?=\\s*${nextPrefix}\\s*|$)`,
    's',
  );
  const match = pattern.exec(text);
  if (match) return cleanExtractedAnswer(match[1]);

  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const stripPrefix = new RegExp(
    `^(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?(?:${NUMBER_PREFIX_PATTERN})\\s*`,
    'i',
  );
  const matchesThisNumber = new RegExp(
    `^(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?${numberPrefix}`,
    'i',
  );
  for (const line of lines) {
    const clean = line.replace(stripPrefix, '').trim();
    if (clean && !/^\d/.test(clean) && matchesThisNumber.test(line)) {
      return cleanExtractedAnswer(clean);
    }
  }
  return '';
}

/** `_split_numbered_answers`：要求序号从 1 连续、单调递增，否则返回空数组。 */
export function splitNumberedAnswers(answer: unknown, expectedCount: number): string[] {
  const text = String(answer ?? '')
    .trim()
    .replace(new RegExp(`^${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*`, 'i'), '');
  type NumberToken = { number: number; start: number; end: number; unambiguous: boolean };

  const collect = (tokens: readonly NumberToken[], requireUnambiguous = false): string[] => {
    if (!tokens.length) return [];
    const chosen = new Map<number, NumberToken>();
    let cursor = 0;
    for (let number = 1; number <= expectedCount; number += 1) {
      const candidate = tokens.find((token) => token.number === number && token.start >= cursor);
      if (!candidate) return [];
      chosen.set(number, candidate);
      cursor = candidate.end;
    }

    if (
      requireUnambiguous &&
      ![...chosen.values()].some((token) => token.unambiguous)
    ) {
      return [];
    }

    const result: string[] = [];
    for (let number = 1; number <= expectedCount; number += 1) {
      const current = chosen.get(number) as NumberToken;
      const start = current.end;
      const end =
        number < expectedCount ? (chosen.get(number + 1) as NumberToken).start : text.length;
      const value = text
        .slice(start, end)
        .trim()
        .replace(/[\s,，;；]+$/, '');
      if (!value) return [];
      result.push(value);
    }
    return result;
  };

  const tokenRe = new RegExp(
    `(?<![\\d.])(?:(?:空|Blank)\\s*)?${REFERENCE_WORD_GUARD}(\\d{1,2})\\s*(?:\\.(?!\\d)|\\.(?=\\d+\\.\\d)|:(?!\\d)|[、：)\\]])`,
    'gi',
  );
  const tokens: NumberToken[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    tokens.push({
      number: Number(match[1]),
      start: match.index,
      end: match.index + match[0].length,
      unambiguous: true,
    });
  }
  const direct = collect(tokens);
  if (direct.length) return direct;

  const lineTokenRe =
    /^[ \t]*(?:(?:空|Blank)\s*)?(\d{1,2})\s*(?:\.(?!\d)|\.(?=\d)|:(?!\d)|[、：)\]])/gim;
  const lineTokens: NumberToken[] = [];
  while ((match = lineTokenRe.exec(text)) !== null) {
    const end = match.index + match[0].length;
    const after = text.slice(end);
    const isAmbiguousDot =
      match[0].trimEnd().endsWith('.') &&
      /^\d/.test(after) &&
      !/^\d+\.\d/.test(after);
    lineTokens.push({
      number: Number(match[1]),
      start: match.index,
      end,
      unambiguous: !isAmbiguousDot,
    });
  }
  return collect(lineTokens, true);
}

/** 编号与数字开头答案之间保留一个空格，避免 `1.60%`、`1.08:30` 等被误判为小数导致漏填。 */
export function formatNumberedAnswer(value: string, index: number): string {
  return /^\d/.test(value) ? `${index + 1}. ${value}` : `${index + 1}.${value}`;
}

/** `_parse_banked_answer`：编号切分 → 逐号正则 → 逐行降级。 */
export function parseBankedAnswer(answer: unknown, expectedCount: number): string[] {
  const result = new Array<string>(Math.max(0, expectedCount)).fill('');
  if (expectedCount <= 0) return result;
  let text = normalizeAnswerLabels(answer);
  text = text
    .replace(new RegExp(`^${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*`, 'i'), '')
    .trim();

  const numbered = splitNumberedAnswers(text, expectedCount);
  if (numbered.length) return numbered;

  const labelPrefix = `(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?`;
  const nextPrefix = `(?<![$\\w])(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?${REFERENCE_WORD_GUARD}(?:${NUMBER_PREFIX_PATTERN})`;
  let matchedAny = false;
  for (let i = 1; i <= expectedCount; i += 1) {
    const numberPrefix = numberPrefixPattern(i);
    const pattern = new RegExp(
      `${labelPrefix}${REFERENCE_WORD_GUARD}${numberPrefix}\\s*(.*?)(?=\\s*${nextPrefix}\\s*|$)`,
      's',
    );
    const match = pattern.exec(text);
    if (match) {
      result[i - 1] = cleanExtractedAnswer(match[1]).replace(/\n/g, ' ');
      matchedAny = true;
    }
  }
  if (matchedAny) return result;

  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const stripPrefix = new RegExp(
    `^(?:${ANSWER_LABEL_PATTERN}\\s*[：:]\\s*)?(?:${NUMBER_PREFIX_PATTERN})\\s*`,
    'i',
  );
  const contentLines: string[] = [];
  for (const line of lines) {
    const clean = line.replace(stripPrefix, '').trim();
    if (clean && !/^\d+$/.test(clean)) {
      contentLines.push(cleanExtractedAnswer(clean));
    }
  }
  contentLines.slice(0, expectedCount).forEach((value, index) => {
    result[index] = value;
  });
  return result;
}

const NUMBERED_MAP_MARKER = /(?:^|[\s,;，；])(?:空\s*)?(\d{1,2})\s*(?:\.(?!\d)|\.(?=\d+\.\d)|:(?!\d)|[、：)）])/g;

function stripCharsBothEnds(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start])) start += 1;
  while (end > start && chars.includes(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

/** 分批填空专用：`1.xxx 2.yyy` / 无编号逐行。 */
export function parseNumberedMap(text: unknown): Map<number, string> {
  const result = new Map<number, string>();
  const raw = String(text ?? '');
  if (!raw.trim()) return result;
  const matches: Array<{ number: number; start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  NUMBERED_MAP_MARKER.lastIndex = 0;
  while ((match = NUMBERED_MAP_MARKER.exec(raw)) !== null) {
    matches.push({ number: Number(match[1]), start: match.index, end: match.index + match[0].length });
  }
  for (let i = 0; i < matches.length; i += 1) {
    const end = i + 1 < matches.length ? matches[i + 1].start : raw.length;
    const value = stripCharsBothEnds(raw.slice(matches[i].end, end).trim(), ' .,;，。；');
    if (value && !result.has(matches[i].number)) result.set(matches[i].number, value);
  }
  if (!result.size) {
    for (const line of raw.split(/\r?\n/)) {
      const cleaned = stripCharsBothEnds(
        line.replace(/^\s*(?:空\s*)?\d{1,2}\s*(?:\.(?!\d)|:(?!\d)|[、：)）])\s*/, '').trim(),
        ' .,;，。；',
      );
      if (cleaned) result.set(result.size + 1, cleaned);
    }
  }
  return result;
}

/** `_parse_choice_letters`。 */
export function parseChoiceLetters(answer: unknown, validLetters: readonly string[]): string[] {
  let text = String(answer ?? '').replace(/^\s*(?:单选题|多选题)\s*[：:]\s*/, '');
  text = cleanExtractedAnswer(text).replace(/[.。]+$/g, '').toUpperCase();
  if (!/^[A-Z][A-Z\s,，、/;&+]*$/.test(text)) return [];
  const letters = [...new Set(text.match(/[A-Z]/g) ?? [])];
  const valid = new Set(validLetters.map((letter) => String(letter).toUpperCase()));
  return setSubset(letters, valid) ? letters : [];
}

function setSubset(values: string[], valid: Set<string>): boolean {
  return values.every((value) => valid.has(value));
}

/** `_letters_from_option_text`：答案写成了选项正文时反查字母。 */
export function lettersFromOptionText(answer: unknown, question: Question): string[] {
  const text = String(answer ?? '').trim();
  if (!text) return [];
  const lowered = collapseSpaces(text.toLowerCase());
  const hits: string[] = [];
  for (const option of question.options ?? []) {
    let body = String(option.text ?? '').trim().toLowerCase();
    if (body.length < 6) continue;
    body = collapseSpaces(body);
    const head = body.slice(0, 40);
    if (head && lowered.includes(head)) hits.push(String(option.letter).toUpperCase());
  }
  return [...new Set(hits)];
}

/** `_parse_sorting_order`：必须恰好覆盖全部选项字母且无重复。 */
export function parseSortingOrder(answer: unknown, validLetters: readonly string[]): string[] {
  const valid = validLetters.filter(Boolean).map((letter) => String(letter).toUpperCase());
  const validSet = new Set(valid);
  if (!valid.length) return [];
  let upper = String(answer ?? '').toUpperCase();

  const single = /^\s*\d+\s*[.、:：)\]]\s*([A-Z][A-Z\s,，、;；>→-]*)\s*$/.exec(upper);
  if (single) upper = single[1];

  const numbered = [...upper.matchAll(/\d+\s*[.、)\]]\s*([A-Z])\b/g)].map((m) => m[1]);
  let candidates = numbered.length
    ? numbered
    : [...upper.matchAll(/\b([A-Z])\b/g)].map((m) => m[1]);

  if (candidates.length < valid.length) {
    for (const chunk of upper.matchAll(/[A-Z]+/g)) {
      const letters = [...chunk[0]].filter((ch) => validSet.has(ch));
      if (letters.length >= valid.length) {
        candidates = letters;
        break;
      }
    }
  }

  const order: string[] = [];
  for (const letter of candidates) {
    const upperLetter = letter.toUpperCase();
    if (validSet.has(upperLetter) && !order.includes(upperLetter)) order.push(upperLetter);
  }
  return order.length === valid.length ? order : [];
}

/** `_parse_matching_letters`：编号优先，其次紧凑串/逐字母行，忽略英文正文。 */
export function parseMatchingLetters(
  answer: unknown,
  total: number,
  pool: readonly string[],
): string[] {
  const raw = String(answer ?? '');
  const valid = new Set(
    (pool.length ? pool : [...'ABCDEFGH'])
      .map((letter) => String(letter).toUpperCase())
      .filter((letter) => letter.trim()),
  );

  const numbered = new Map<number, string>();
  const numberedRe =
    /(?:^|[\s,;，；、])(\d{1,2})\s*[.、:：)）=\-]\s*([A-Za-z])(?=$|[\s,.;:：，；、)）\]\n（(])/g;
  for (const match of raw.matchAll(numberedRe)) {
    const index = Number(match[1]) - 1;
    const letter = match[2];
    const upper = letter.toUpperCase();
    if (index < 0 || index >= total || !valid.has(upper)) continue;
    const tail = raw.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 24);
    // 排除 "1. a big house" 这类英文正文冠词，但保留纯字母答案 "1. a"
    if (letter === 'a' && /^[ \t]+[a-z]{2,}/.test(tail)) continue;
    if (!numbered.has(index)) numbered.set(index, upper);
  }
  if (numbered.size) {
    return Array.from({ length: total }, (_, index) => numbered.get(index) ?? '');
  }

  const seq: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^(?:答案|参考答案|Answer|Answers|Result)\s*[：:]\s*/i, '')
      .trim();
    if (!cleaned) continue;
    if (/^[A-Z]{2,}$/.test(cleaned) && [...cleaned].every((ch) => valid.has(ch))) {
      seq.push(...cleaned);
      continue;
    }
    if (
      /^[a-z]{2,}$/.test(cleaned) &&
      cleaned.length === total &&
      [...cleaned].every((ch) => valid.has(ch.toUpperCase()))
    ) {
      seq.push(...cleaned.toUpperCase());
      continue;
    }
    if (/[A-Za-z]{2,}/.test(cleaned)) continue;
    for (const match of cleaned.matchAll(/(?<![A-Za-z])([A-Za-z])(?![A-Za-z])/g)) {
      const upper = match[1].toUpperCase();
      if (valid.has(upper)) seq.push(upper);
    }
  }
  const trimmed = seq.length >= total ? seq.slice(0, total) : seq;
  return trimmed.length ? trimmed : [];
}

/** `_parse_paragraph_letters`：段落字母允许重复。 */
export function parseParagraphLetters(
  answer: unknown,
  total: number,
  pool: readonly string[],
): string[] {
  const text = String(answer ?? '').toUpperCase();
  const valid = new Set(pool.map((letter) => String(letter).toUpperCase()));
  const found = new Map<number, string>();
  const numberedRe = /(?:^|[\s,;，；])(\d{1,2})\s*[.、:：)）=\-]?\s*([A-Z])(?![A-Z])/g;
  for (const match of text.matchAll(numberedRe)) {
    const index = Number(match[1]) - 1;
    const letter = match[2];
    if (index >= 0 && index < total && valid.has(letter) && !found.has(index)) {
      found.set(index, letter);
    }
  }
  if (found.size) {
    return Array.from({ length: total }, (_, index) => found.get(index) ?? '');
  }
  const seq = [...text.matchAll(/(?<![A-Z])([A-Z])(?![A-Z])/g)]
    .map((match) => match[1])
    .filter((letter) => valid.has(letter));
  return seq.concat(new Array<string>(total).fill('')).slice(0, total);
}

/** `_parse_link_answer`：越界/重复序号直接丢弃，输出 `[index, letter]`。 */
export function parseLinkAnswer(
  answer: unknown,
  promptCount: number,
  optionCount: number,
): Array<[number, string]> {
  const pairs: Array<[number, string]> = [];
  const seen = new Set<number>();
  for (const match of String(answer ?? '').matchAll(/(\d+)\s*[.\-:：)）]?\s*([A-Za-z])/g)) {
    const index = Number(match[1]) - 1;
    const position = match[2].toUpperCase().charCodeAt(0) - 65;
    if (!(index >= 0 && index < promptCount && position >= 0 && position < optionCount)) continue;
    if (seen.has(index)) continue;
    seen.add(index);
    pairs.push([index, match[2].toUpperCase()]);
  }
  return pairs;
}

/** `_extract_single_answer`：编号提取 → 存在题号但没命中则返回空（防错位）。 */
export function extractSingleAnswer(aiResponse: unknown, questionNumber: number): string {
  const text = String(aiResponse ?? '');
  const answer = extractAnswerByNumber(text, questionNumber);
  if (answer) return answer;
  if (new RegExp(`${REFERENCE_WORD_GUARD}(?:${NUMBER_PREFIX_PATTERN})`, 'i').test(text)) return '';
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (questionNumber >= 1 && questionNumber <= lines.length) return lines[questionNumber - 1];
  return '';
}

export function cleanDirectTextAnswer(answer: unknown): string {
  let text = String(answer ?? '').trim();
  text = text.replace(/^(My voice文字作答|简答题|答案|Answer)[：:]\s*/i, '');
  text = text.replace(/^\d+\s*(?:\.(?!\d)|[、)\]])\s*/, '');
  return text.trim();
}

export function limitTextAnswer(answer: unknown, maxChars: number): string {
  const text = String(answer ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxChars) return text;
  const clipped = text.slice(0, maxChars).replace(/\s+$/, '');
  const sentenceEnd = Math.max(
    clipped.lastIndexOf('.'),
    clipped.lastIndexOf('!'),
    clipped.lastIndexOf('?'),
  );
  if (sentenceEnd >= maxChars * 0.6) return clipped.slice(0, sentenceEnd + 1);
  return clipped;
}

/** `_strip_given_prefix`：题干已印出的首字母要剥掉。 */
export function stripGivenPrefix(hint: unknown, answer: unknown): string {
  const text = String(answer ?? '').trim();
  const prefix = String(hint ?? '').trim();
  if (!text || !prefix) return text;
  if (text.length > prefix.length && text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
    return text.slice(prefix.length).replace(/^\s+/, '');
  }
  return text;
}

export function looksLikeGivenPrefix(hint: unknown): boolean {
  const text = String(hint ?? '').trim();
  if (!text || text.length > 5) return false;
  if (PREFIX_STOPWORDS.has(text.toLowerCase())) return false;
  return /^[A-Za-z][A-Za-z'\-]*$/.test(text);
}

export function extractCjkHints(text: unknown): string[] {
  CJK_HINT_PATTERN.lastIndex = 0;
  return [...String(text ?? '').matchAll(CJK_HINT_PATTERN)]
    .map((match) => match[1].trim())
    .filter(Boolean);
}

/** `_blank_cjk_hints`：每个空的中文括注，数量必须严格等于空位数才采用。 */
export function blankCjkHints(question: Question | null | undefined): string[] {
  const inputs = question?.inputs ?? [];
  const count = inputs.length;
  if (count <= 0) return [];

  const aligned: string[] = [];
  for (const blank of (question?.banked_blanks ?? []).slice(0, count)) {
    const around = `${String((blank as BlankItem).right_context ?? '')} ${String(
      (blank as BlankItem).context ?? '',
    )}`;
    const found = extractCjkHints(around);
    aligned.push(found[0] ?? '');
  }
  if (aligned.length === count && aligned.every(Boolean)) return aligned;

  const hints = extractCjkHints(question?.text ?? '');
  return hints.length === count ? hints : [];
}

export function isExpressionBankQuestion(question: Question | null | undefined): boolean {
  const text = `${question?.directions ?? ''}\n${question?.text ?? ''}`;
  if (EXPRESSION_BANK_PATTERN.test(text)) return true;
  return EXPRESSION_FORM_PATTERN.test(text) && EXPRESSION_ONCE_PATTERN.test(text);
}

/**
 * `_match_to_option`：把答案匹配到词库选项（词形变化 +s/+ed/+ing、y→ies 等）。
 * 表达库模式（`isPhraseMode`）下同时兼容 `take ... for granted` 的占位写法。
 */
export function matchToOption(
  answer: string,
  options: readonly string[],
  isPhraseMode: boolean,
  allowRewrite = true,
): string | null {
  if (!answer || !options?.length) return null;
  const answerLower = answer.toLowerCase().trim();
  if (!answerLower) return null;
  const validOptions = options.filter(
    (option): option is string => typeof option === 'string' && option.trim() !== '',
  );
  if (!validOptions.length) return null;

  for (const option of validOptions) {
    if (option.toLowerCase().trim() === answerLower) {
      return allowRewrite ? option : answer;
    }
  }

  if (isPhraseMode) {
    for (const option of validOptions) {
      const optLower = option.toLowerCase().trim();
      if (optLower.includes('...') || optLower.includes('…') || optLower.includes('_')) {
        const parts = optLower
          .split(/\.\.\.|…|_/)
          .map((part) => part.trim())
          .filter(Boolean);
        for (const part of parts) {
          if (
            part.length >= 2 &&
            (answerLower.startsWith(part.slice(0, 3)) ||
              part.startsWith(answerLower.slice(0, 3)))
          ) {
            return answer;
          }
        }
        continue;
      }
      if (answerLower.length >= 4 && optLower.includes(answerLower)) {
        if (!allowRewrite) continue;
        return option;
      }
      if (optLower && answerLower.includes(optLower)) return answer;
    }
    return null;
  }

  for (const option of validOptions) {
    const optLower = option.toLowerCase().trim();
    if (optLower.length < 2) continue;
    if (answerLower.startsWith(optLower.slice(0, 3))) {
      const stem = optLower.slice(0, -1);
      const forms = [
        `${optLower}s`,
        `${optLower}es`,
        `${optLower}d`,
        `${optLower}ed`,
        `${optLower}ing`,
        `${stem}ies`,
        `${stem}ied`,
        `${stem}ing`,
        `${optLower}${optLower.slice(-1)}ed`,
        `${optLower}${optLower.slice(-1)}ing`,
      ];
      if (forms.includes(answerLower)) return answer;
    }
    if (answerLower.length >= 2 && optLower.startsWith(answerLower.slice(0, 3))) {
      const forms = [
        `${answerLower}s`,
        `${answerLower}es`,
        `${answerLower}d`,
        `${answerLower}ed`,
        `${answerLower}ing`,
      ];
      if (forms.includes(optLower)) return option;
    }
  }
  return null;
}

const PARTICIPLE_REPLACEMENTS: Record<string, string> = {
  go: 'going',
  have: 'having',
  get: 'getting',
  meet: 'meeting',
  visit: 'visiting',
  watch: 'watching',
  see: 'seeing',
  start: 'starting',
};

function listeningLeftExpectsIng(leftContext: string): boolean {
  const left = leftContext.trim().toLowerCase();
  return /\b(?:i'm|we're|you're|they're|he's|she's|is|are|am)\s*$/.test(left);
}

function toPresentParticiplePhrase(answer: string): string {
  const match = /^([A-Za-z]+)\b(.*)$/.exec(answer.trim());
  if (!match) return answer;
  const verb = match[1];
  const rest = match[2];
  const lower = verb.toLowerCase();
  if (lower.endsWith('ing')) return answer;
  const replacement = PARTICIPLE_REPLACEMENTS[lower];
  if (!replacement) return answer;
  const cased = /^[A-Z]/.test(verb)
    ? replacement.charAt(0).toUpperCase() + replacement.slice(1)
    : replacement;
  return cased + rest;
}

/** `_normalize_listening_blank_answer`：听力填空写回前的介词/形态修补。 */
export function normalizeListeningBlankAnswer(
  blankInfo: Partial<BlankItem> | null | undefined,
  answer: string,
): string {
  let ans = cleanExtractedAnswer(answer).replace(/\s+/g, ' ').trim();
  const left = String(blankInfo?.left_context ?? '').toLowerCase();
  const right = String(blankInfo?.right_context ?? '').toLowerCase();

  const prepMatch = /\b(to|for|at|in|on)\s*$/.exec(left);
  if (prepMatch) {
    ans = ans.replace(new RegExp(`^${prepMatch[1]}\\s+`, 'i'), '').trim();
  }
  if (right.startsWith('at ') || right.startsWith('at the ')) {
    ans = ans.replace(/\s+at\s+.+$/i, '').trim();
  }
  if (right.startsWith('in ') || right.startsWith('in the ')) {
    ans = ans.replace(/\s+in\s+.+$/i, '').trim();
  }

  if (ans.split(/\s+/).filter(Boolean).length > 8) {
    for (const connector of ['at', 'in', 'to', 'and']) {
      const splitMatch = new RegExp(`\\s+${connector}\\s+`, 'i').exec(ans);
      if (splitMatch) {
        ans = ans.slice(0, splitMatch.index).trim();
        break;
      }
    }
  }

  if (listeningLeftExpectsIng(left)) ans = toPresentParticiplePhrase(ans);
  return ans;
}

/** `_clean_speech_script`：去围栏/前缀/markdown 符号并压缩空白。 */
export function cleanSpeechScript(text: unknown): string {
  let value = String(text ?? '').trim();
  value = value.replace(/^```[a-zA-Z]*\s*|\s*```$/g, '').trim();
  value = value.replace(/^(口语稿|参考答案|Answer|Script)\s*[:：]\s*/i, '');
  value = value.replace(/[*_`#>]+/g, ' ');
  return value.replace(/\s+/g, ' ').trim();
}

export type TranslationTarget = '' | 'en' | 'zh' | 'generic';

/**
 * 翻译方向判定（`_build_text` 内联逻辑）。
 * `directions` 应传入 `q.directions` 与全局指示的合并文本；`questionText` 是题干。
 */
export function detectTranslationDirection(
  questionText: string,
  directions = '',
): TranslationTarget {
  const text = String(questionText ?? '');
  const combined = String(directions ?? '');
  const dirToEn = /into\s+english|(?:翻?译[成为]|汉译|中译)英[文语]?/i.test(combined);
  const dirToZh = /into\s+chinese|(?:翻?译[成为]|英译)[中汉][文语]?/i.test(combined);
  if (dirToEn && !dirToZh) return 'en';
  if (dirToZh && !dirToEn) return 'zh';
  if (/(?:翻?译[成为]|汉译|中译)英[文语]?/.test(text)) return 'en';
  if (/(?:翻?译[成为]|英译)[中汉][文语]?/.test(text)) return 'zh';
  if (/translat|翻译/i.test(combined)) return CJK_CHAR_PATTERN.test(text) ? 'generic' : 'zh';
  return '';
}

/**
 * `_capitalize_sentence_initial_answers`：题面里 `(1)` 位于句首/句末标点之后时，
 * 对应答案首字母大写（v3 填空切片后需要）。
 */
export function capitalizeSentenceStartIfNeeded(text: string, values: readonly string[]): string[] {
  return values.map((value, index) => {
    const marker = `(${index + 1})`;
    const position = String(text ?? '').indexOf(marker);
    if (position < 0) return value;
    let needsCapital = position === 0;
    if (!needsCapital) {
      const prefix = String(text ?? '').slice(0, position).replace(/\s+$/, '');
      needsCapital = !prefix || '.!?;:。！？；：'.includes(prefix[prefix.length - 1]);
    }
    if (needsCapital && value && /^\p{L}$/u.test(value[0])) {
      return value[0].toUpperCase() + value.slice(1);
    }
    return value;
  });
}
