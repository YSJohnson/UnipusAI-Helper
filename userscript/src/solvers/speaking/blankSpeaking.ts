/**
 * v2 挖空口语与多行对话朗读辅助模块（`blankSpeaking`）。
 *
 * 职责：
 * - 检测口语句子中的下划线 / 空括号 / 句首裸标点等挖空占位符；
 * - 清理单行及多行对话中的说话人标签（`A:`、`Student A:`、`Andy:`、`Janet:` 等）与评分噪音；
 * - 三层补全挖空口语朗读句（官方答案 → React Fiber 页面参考句 → AI 结合词库与上下文批量补全）；
 * - 校验混排页中官方答案是否真正属于口语台词，防止误消费选择题/判断题等非录音题答案。
 */

import type { Question } from '../../types/models';
import { questionTypeName } from '../../types/models';
import { cleanText } from '../../browser/domUtils';
import { cleanSpeechScript, extractAnswerByNumber } from '../../core/answerParser';

export interface BlankSpeakingAiClient {
  enabled?: boolean;
  ask?: (prompt: string, options?: Record<string, unknown>) => Promise<string | null>;
}

export interface BlankSpeakingDeps {
  aiClient?: BlankSpeakingAiClient | null;
  officialScripts?: readonly string[];
}

export interface BlankSpeakingEntry {
  index: number;
  template: string;
  context: string;
  wordBank: string;
}

export interface ResolvedRecordLineSource {
  mediaUrl: string;
  spokenText: string;
  sourceLabel: string;
  needsBlankAi: boolean;
  needsOfficialMergeAi?: boolean;
  officialPhrase?: string;
  needsFreeScript: boolean;
  template: string;
  context: string;
  wordBank: string;
}

const BLANK_PLACEHOLDER_RE =
  /[_\uFF3F\u2581\u2582\u2014\u2015\u2500]{2,}|\[\s*\]|\(\s{2,}\)|（\s*）/;

const NON_SPEAKER_PREFIX_RE =
  /^(?:note|tips?|example|directions?|instructions?|hint|question|answer|step|part|unit|section|summary|remember|warning|attention)$/i;

/** 检测口语句子是否包含下划线 / 空括号 / 句首裸标点等填空占位符。 */
export function hasBlankPlaceholder(text: string): boolean {
  const raw = String(text ?? '');
  if (BLANK_PLACEHOLDER_RE.test(raw)) return true;
  const stripped = stripSpeakerAndScoreNoise(raw);
  return /^[!?,.;:]/.test(stripped);
}

/** 剥离单行中的媒体回退提示、评分指标、纯分数角标以及行首说话人标签。 */
function stripSingleLineSpeakerAndNoise(line: string): string {
  let cleaned = cleanText(
    String(line ?? '')
      .replace(/Your\s+browser\s+does\s+not\s+support\s+the\s+(?:audio|video)\s+element\.?/gi, ' ')
      .replace(/您的浏览器不支持\s*(?:audio|video|音频|视频)[^\n。.]*[。.]?/gi, ' ')
      .replace(/(?:准确度|流利度|完整度|总分|得分)\s*[：:]\s*\d+(?:\.\d+)?/g, ' ')
      .replace(/(?:^|\s)(?:回放|重录|录音|停止录音|开始录音|播放原声|原声|试听)(?=\s|$)/g, ' ')
      .replace(/^\s*\d{1,3}\s*[.、)]\s*(?=[A-Za-z])/, '')
      .replace(/^\s*\d{1,3}\s*(?=[A-Za-z][A-Za-z.\s]{0,20}\s*[:：])/, ''),
  );
  // 1) 单字母或常见角色标签（如 `A:`、`B:`、`Student A:`、`Speaker 1:`、`Man:`、`Woman:`）
  cleaned = cleanText(
    cleaned.replace(
      /^\s*(?:(?:Student|Speaker|Man|Woman|Interviewer|Interviewee|Host|Guest|Teacher|Professor|Doctor|Boy|Girl)\s+)?(?:[A-Za-z]|\d+)\s*[:：]\s*/i,
      '',
    ),
  );
  // 2) 多字母角色名或人名标签（如 `Andy:`、`Janet:`、`Dr. Smith:`），排除 `Note:`/`Tips:` 等说明前缀
  const namedSpeaker =
    /^\s*(?:(?:Dr|Mr|Ms|Mrs|Prof)\.?\s+)?([A-Z][A-Za-z'-]{1,19})(?:\s+[A-Z][A-Za-z'-]{1,19})?\s*[:：]\s*(.+)$/.exec(
      cleaned,
    );
  if (namedSpeaker && !NON_SPEAKER_PREFIX_RE.test(namedSpeaker[1]) && namedSpeaker[2]) {
    cleaned = cleanText(namedSpeaker[2]);
  }
  if (/^\d{1,3}$/.test(cleaned)) cleaned = '';
  return cleaned;
}

/** 清理口语句子/多行对话中的媒体回退提示、评分指标、纯分数角标以及每行行首说话人标签。 */
export function stripSpeakerAndScoreNoise(text: string): string {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => stripSingleLineSpeakerAndNoise(line))
    .filter(Boolean);
  if (!lines.length) return '';
  if (lines.length === 1) return lines[0];
  return cleanText(lines.join(' '));
}

/**
 * 将官方答案或 AI 返回的短语/整句与带挖空的口语模板句合并为最终朗读句。
 * - 若 `answer` 本身已是完整句（包含模板固定部分，或模板去掉占位符后没有多余正文），直接采用 `answer`；
 * - 若 `answer` 是词库短语而 `template` 含下划线挖空，自动把短语填进空位并去除说话人前缀。
 */
export function fillRecordBlankTemplate(template: string, answer: string): string {
  const cleanAns = stripSpeakerAndScoreNoise(cleanSpeechScript(answer));
  if (!cleanAns) return '';
  const cleanTpl = stripSpeakerAndScoreNoise(template);
  if (!cleanTpl || !hasBlankPlaceholder(cleanTpl)) return cleanAns;

  const fixedWords =
    cleanTpl
      .replace(new RegExp(BLANK_PLACEHOLDER_RE.source, 'g'), ' ')
      .match(/[A-Za-z]{3,}/g) ?? [];
  const lowerAns = cleanAns.toLowerCase();
  if (
    fixedWords.length > 0 &&
    fixedWords.every((word) => lowerAns.includes(word.toLowerCase()))
  ) {
    return cleanAns;
  }
  if (fixedWords.length === 0) {
    const trailingPunct = cleanTpl
      .replace(new RegExp(BLANK_PLACEHOLDER_RE.source, 'g'), '')
      .trim();
    if (/^[.!?]$/.test(trailingPunct) && !/[.!?]$/.test(cleanAns)) {
      return `${cleanAns}${trailingPunct}`;
    }
    return cleanAns;
  }

  // 隐式句首空位（DOM 用 CSS 边框画下划线导致提取出 `! The food actually tastes really good.`）
  if (/^[!?,.;:]/.test(cleanTpl)) {
    return cleanText(`${cleanAns}${cleanTpl}`.replace(/\s+([,!?;:.])/g, '$1'));
  }

  const merged = cleanTpl
    .replace(BLANK_PLACEHOLDER_RE, cleanAns)
    .replace(/\s+([,!?;:.])/g, '$1');
  return cleanText(merged);
}

export function* walkReactFibers(element: Element, maxDepth = 20): Generator<Record<string, unknown>> {
  const record = element as unknown as Record<string, unknown>;
  let fiber: unknown = null;
  try {
    for (const key of Object.keys(record)) {
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        fiber = record[key];
        break;
      }
    }
  } catch {
    return;
  }
  let depth = 0;
  while (fiber && typeof fiber === 'object' && depth < maxDepth) {
    yield fiber as Record<string, unknown>;
    try {
      fiber = (fiber as { return?: unknown }).return;
    } catch {
      break;
    }
    depth += 1;
  }
}

/**
 * 尝试从录音按钮 / 句子行的 React Fiber props 中提取口语评测标准参考句。
 * 严格过滤 URL、JSON、纯数字、纯中文评分及仍带下划线挖空的占位句。
 */
export function extractFiberReferenceText(
  button: Element,
  row: Element,
  template = '',
): string {
  const candidateKeys = [
    'recordConfig',
    'rule',
    'evalText',
    'refText',
    'referenceText',
    'standardText',
    'readText',
    'answerText',
    'correctAnswer',
    'answer',
    'answers',
    'reference',
  ];
  const isUsable = (value: string): boolean => {
    const text = stripSpeakerAndScoreNoise(value);
    if (!text || text.length < 2 || text.length > 2000) return false;
    if (hasBlankPlaceholder(text)) return false;
    if (/^(?:https?:|data:|blob:|\{|\[)/i.test(text)) return false;
    if (!/[A-Za-z]/.test(text)) return false;
    return true;
  };
  const readStrings = (raw: unknown): string[] => {
    if (typeof raw === 'string') return [raw];
    if (Array.isArray(raw)) return raw.flatMap((entry) => readStrings(entry));
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      const nested: string[] = [];
      for (const key of [
        'text',
        'words',
        'content',
        'value',
        'answer',
        'answers',
        'refText',
        'evalText',
      ]) {
        if (key in rec) nested.push(...readStrings(rec[key]));
      }
      return nested;
    }
    return [];
  };

  for (const host of [button, row]) {
    for (const fiber of walkReactFibers(host)) {
      const props = fiber.memoizedProps as Record<string, unknown> | undefined;
      if (!props || typeof props !== 'object') continue;
      for (const key of candidateKeys) {
        if (!(key in props)) continue;
        const usableList = readStrings(props[key]).filter((raw) => isUsable(raw));
        if (!usableList.length) continue;
        if (template && hasBlankPlaceholder(template)) {
          for (const raw of usableList) {
            const resolved = fillRecordBlankTemplate(template, raw);
            if (resolved && !hasBlankPlaceholder(resolved)) return resolved;
          }
          continue;
        }
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const raw of usableList) {
          const cleaned = stripSpeakerAndScoreNoise(raw);
          if (!cleaned) continue;
          const norm = cleaned.toLowerCase();
          if (seen.has(norm)) continue;
          seen.add(norm);
          deduped.push(cleaned);
        }
        const merged = cleanText(deduped.join(' '));
        if (merged && !hasBlankPlaceholder(merged)) return merged;
      }
    }
  }
  return '';
}

const FIBER_AUDIO_URL_RE = /^(?:https?:|data:)/i;

/**
 * 从录音按钮 / 句子行的 React Fiber props 中提取官方原声地址。
 *
 * `dialog-follow`（Oral practice 2）把每段台词的官方 MP3 挂在
 * `props.contents[].relevance[].path`（`control` 为 `record` / `after_record`）上，
 * DOM 里既没有 `<audio>` 也没有可读 src，只能走 Fiber。
 */
export function extractFiberRecordAudioUrl(button: Element, row: Element): string {
  const asUrl = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    const url = value.trim();
    return url && FIBER_AUDIO_URL_RE.test(url) ? url : '';
  };
  const urlOfContentsEntry = (entry: Record<string, unknown>): string => {
    const relevance = Array.isArray(entry.relevance) ? entry.relevance : [];
    const items = relevance.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object',
    );
    // 优先 `after_record`（评测用标准音），其次任意带合法 path/url 的关联节点
    const ordered = [
      ...items.filter((item) => item.control === 'after_record'),
      ...items.filter((item) => item.control !== 'after_record'),
    ];
    for (const item of ordered) {
      const url = asUrl(item.path) || asUrl(item.url);
      if (url) return url;
    }
    return '';
  };

  for (const host of [button, row]) {
    for (const fiber of walkReactFibers(host)) {
      const props = fiber.memoizedProps as Record<string, unknown> | undefined;
      if (!props || typeof props !== 'object') continue;
      if (Array.isArray(props.contents)) {
        const records = props.contents.filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            (entry as Record<string, unknown>).control === 'record',
        );
        const preferred = records.find((entry) => {
          const relevance = entry.relevance;
          return (
            Array.isArray(relevance) &&
            relevance.some(
              (item) =>
                Boolean(item) &&
                typeof item === 'object' &&
                (item as Record<string, unknown>).control === 'after_record',
            )
          );
        });
        const ordered = preferred
          ? [preferred, ...records.filter((entry) => entry !== preferred)]
          : records;
        for (const entry of ordered) {
          const url = urlOfContentsEntry(entry);
          if (url) return url;
        }
      }
      if (props.type === 'dialog-follow' || props.recordConfig) {
        const audio = props.audio;
        if (audio && typeof audio === 'object') {
          const record = audio as Record<string, unknown>;
          const url = asUrl(record.path) || asUrl(record.url);
          if (url) return url;
        }
      }
    }
  }
  return '';
}

export function isBlankFillSpeakingContext(question: Question): boolean {
  const items = question.record_items ?? [];
  if (items.some((item) => hasBlankPlaceholder(String(item.text ?? '')))) return true;
  const directions = String(question.directions ?? '').toLowerCase();
  if (
    /missing\s+words?|complete\s+the\s+(?:short\s+)?conversations?|expressions?\s+or\s+sentences?\s+in\s+the\s+box/.test(
      directions,
    )
  ) {
    return true;
  }
  const hasWordBank = Boolean(
    (question.banked_options && question.banked_options.length) ||
      items.some((item) => Boolean(String(item.word_bank ?? '').trim())),
  );
  return hasWordBank && /complete|fill\s+in/.test(directions);
}

/** 批量调用 AI 补全带挖空的口语选词填空朗读句（一次请求返回编号 1..N 完整英文句）。 */
export async function completeBlankSpeakingLines(
  question: Question,
  entries: readonly BlankSpeakingEntry[],
  deps: BlankSpeakingDeps,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (!entries.length) return result;
  const ai = deps.aiClient;
  if (!ai || ai.enabled === false || typeof ai.ask !== 'function') return result;

  const directions = cleanText(String(question.directions ?? '')).slice(0, 600);
  const wordBank = cleanText(
    entries.map((entry) => entry.wordBank).find(Boolean) ||
      (question.banked_options ?? []).join(' / '),
  ).slice(0, 800);

  const promptLines = [
    '【口语选词填空补全】请根据题目要求、可用词库与对话上下文，补全下面每一道带空白的待朗读句子。',
  ];
  if (directions) promptLines.push(`【题目要求】${directions}`);
  if (wordBank) promptLines.push(`【可用表达/词库（通常每个表达对应一题）】\n${wordBank}`);
  promptLines.push('【待补全朗读句】');
  entries.forEach((entry, idx) => {
    const num = idx + 1;
    const ctx = cleanText(entry.context).slice(0, 600);
    const tpl = cleanText(entry.template).slice(0, 300);
    promptLines.push(
      ctx && ctx !== tpl
        ? `${num}. 对话上下文：${ctx}\n   待朗读句：${tpl}`
        : `${num}. 待朗读句：${tpl}`,
    );
  });
  promptLines.push(
    '【输出要求】',
    '1. 严格按编号 1. / 2. / ... 逐行输出，每行只写该题最终要朗读的那一句完整英文（把空白处填好）。',
    '2. 不要带 A: / B: 等说话人标签，不要输出对话中其他人的台词，不要中文解释，不要 markdown。',
    '3. 若句首或句中需要调整大小写（如句首首字母大写），请自然调整。',
  );
  try {
    const raw = await ai.ask(promptLines.join('\n'));
    if (!raw) return result;
    const rawLines = raw
      .split(/\r?\n/)
      .map((line) => cleanText(line))
      .filter(Boolean);
    entries.forEach((entry, idx) => {
      const num = idx + 1;
      const byNum = extractAnswerByNumber(raw, num);
      const fallback =
        entries.length === 1
          ? rawLines[0] ?? ''
          : rawLines[idx]?.replace(/^\s*\d+\s*[.、)\]]\s*/, '') ?? '';
      const chosen = byNum || fallback;
      const merged = fillRecordBlankTemplate(entry.template, chosen);
      if (merged && !hasBlankPlaceholder(merged)) {
        result.set(entry.index, merged);
      }
    });
  } catch {
    // 静默返回已解析部分
  }
  return result;
}

/** 模板与官方短语未检测到显式下划线时，交由 AI 将官方短语准确插入模板句中。 */
export async function insertOfficialPhraseIntoTemplate(
  template: string,
  phrase: string,
  deps: BlankSpeakingDeps,
): Promise<string> {
  const ai = deps.aiClient;
  if (!ai || ai.enabled === false || typeof ai.ask !== 'function') return '';
  const prompt = [
    '【口语填空句还原】下面是一道英语口语填空句（缺失位下划线在提取时丢失）和对应的标准填入短语。',
    `【缺失词后的原句】${stripSpeakerAndScoreNoise(template)}`,
    `【应填入的官方短语】${stripSpeakerAndScoreNoise(phrase)}`,
    '请将官方短语插入原句中最通顺、符合语法的缺失位置，只输出最终要朗读的这一句完整英文（不要编号、不要说话人标签、不要解释）。',
  ].join('\n');
  try {
    const reply = await ai.ask(prompt);
    const cleaned = stripSpeakerAndScoreNoise(cleanSpeechScript(reply ?? ''));
    if (!cleaned) return '';
    const coreWords =
      stripSpeakerAndScoreNoise(phrase)
        .toLowerCase()
        .match(/[a-z]{2,}/g) ?? [];
    if (coreWords.length && !coreWords.every((w) => cleaned.toLowerCase().includes(w))) {
      return '';
    }
    return cleaned;
  } catch {
    return '';
  }
}

/** 判断某道录音题是否为可走「官方参考句 / 挖空补全」的普通文本跟读/口语题（排除词汇卡/角色扮演/段落朗读）。 */
export function isPlainTextRecordQuestion(question: Question): boolean {
  if (questionTypeName(question) !== 'RECORD') return false;
  if (question.speaking_intent === 'answer' || question.speaking_intent === 'unknown') return false;
  const items = question.record_items ?? [];
  if (items.some((item) => item.vocab === true || item.role_play === true)) return false;
  return !items.length || items.some((item) => !String(item.url ?? '').trim());
}

export function recordItemCountOf(question: Question): number {
  const items = question.record_items ?? [];
  return items.length > 0 ? items.length : 1;
}

/** 判断官方答案数组是否像选择题/判断题/纯数字键而非口语朗读文本。 */
function looksLikeNonSpeakingObjectiveKey(value: string): boolean {
  const trimmed = cleanText(value);
  if (!trimmed) return true;
  // 排除单选字母（A..Z）、多选字母串（AB/ACD）、判断（T/F/TRUE/FALSE/正确/错误）、纯数字/序号
  if (/^[A-Za-z](?:\s*[,;/]\s*[A-Za-z])*$/.test(trimmed)) return true;
  if (/^[A-H]{2,6}$/.test(trimmed)) return true;
  if (/^(?:TRUE|FALSE|T|F|正确|错误|对|错)$/i.test(trimmed)) return true;
  if (/^\d+(?:[.\-/]\d+)*$/.test(trimmed)) return true;
  return false;
}

/**
 * 带严格题型校验的口语官方答案提取：
 * - 混排页（存在未由官方答案对齐完成的文本题）不得盲目消费 provider 游标；
 * - 若候选答案呈客观字母/布尔/纯数字形态（如 `A`/`B`/`T`/`F`），拒绝作为口语台词消费，
 *   防止把选择题/判断题的官方答案错塞进录音题。
 */
export function validateRecordOfficialScripts(
  rows: ReadonlyArray<readonly string[]>,
  expectedCount: number,
  options: { hasTextQuestions: boolean; textUsedOfficial: boolean },
): string[] | null {
  if (expectedCount <= 0 || rows.length !== expectedCount) return null;
  // 混排页中若文本题未消费官方答案（说明当前游标仍停在文本题大题上），绝不偷消费给录音题
  if (options.hasTextQuestions && !options.textUsedOfficial) return null;
  const flat = rows
    .map((row) => String(row?.[0] ?? '').trim())
    .filter(Boolean);
  if (flat.length !== expectedCount) return null;
  // 口语参考句/词库短语不应全部是单选字母、布尔值或纯数字
  if (flat.every((value) => looksLikeNonSpeakingObjectiveKey(value))) return null;
  if (flat.some((value) => !/[A-Za-z]{2,}/.test(value))) return null;
  return flat;
}
