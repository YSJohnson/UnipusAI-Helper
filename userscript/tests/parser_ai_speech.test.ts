import { describe, expect, it } from 'vitest';

import {
  blankCjkHints,
  capitalizeSentenceStartIfNeeded,
  cleanDirectTextAnswer,
  cleanExtractedAnswer,
  cleanSpeechScript,
  detectTranslationDirection,
  extractAnswerByNumber,
  extractSingleAnswer,
  isExpressionBankQuestion,
  lettersFromOptionText,
  limitTextAnswer,
  looksLikeGivenPrefix,
  matchToOption,
  normalizeListeningBlankAnswer,
  parseBankedAnswer,
  parseChoiceLetters,
  parseLinkAnswer,
  parseMatchingLetters,
  parseNumberedMap,
  parseParagraphLetters,
  parseSortingOrder,
  splitNumberedAnswers,
  stripGivenPrefix,
} from '../src/core/answerParser';
import { VocabularyStore, PromptBuilder, OpenAICompatibleClient, type AiTransport } from '../src/api/aiClient';
import {
  AudioTranscriber,
  SpeechSynthesizer,
  extractContentType,
  inferAudioUploadMeta,
  isLocalSpeechUrl,
  resolveSttEndpoint,
  resolveTtsEndpoint,
  type SpeechTransport,
} from '../src/api/speechApi';
import { QuestionType, type Question } from '../src/types/models';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

function question(partial: Partial<Question> & { q_type: QuestionType | string }): Question {
  return { number: 1, text: '', ...partial };
}

function makeAiTransport(
  handler: (body: Record<string, unknown>, callIndex: number, request: Parameters<AiTransport>[0]) => {
    status: number;
    text: string;
  },
): { transport: AiTransport; calls: Array<Parameters<AiTransport>[0]> } {
  const calls: Array<Parameters<AiTransport>[0]> = [];
  const transport: AiTransport = async (request) => {
    calls.push(request);
    const body = JSON.parse(request.body) as Record<string, unknown>;
    return handler(body, calls.length - 1, request);
  };
  return { transport, calls };
}

const aiConfig = {
  api_key: 'k',
  base_url: 'https://api.test/v1',
  model: 'm',
  max_tokens: 4096,
  temperature: 0.3,
};

function successAnswer(content: string, finishReason = 'stop'): { status: number; text: string } {
  return {
    status: 200,
    text: JSON.stringify({
      choices: [{ finish_reason: finishReason, message: { content } }],
    }),
  };
}

// --------------------------------------------------------------------------- //
// answer parsers
// --------------------------------------------------------------------------- //

describe('answer parsing helpers', () => {
  it('extractAnswerByNumber handles labels, numbering and line fallback', () => {
    expect(extractAnswerByNumber('1.A 2.B', 1)).toBe('A');
    expect(extractAnswerByNumber('1.A 2.B', 2)).toBe('B');
    expect(extractAnswerByNumber('答案：1.B', 1)).toBe('B');
    expect(extractAnswerByNumber('1. first\n2. second', 2)).toBe('second');
    expect(extractAnswerByNumber('1. foo\n2. bar', 3)).toBe('');
    expect(extractAnswerByNumber('nothing', 1)).toBe('');
  });

  it('does not treat Question/Part numbering as a reference boundary anymore', () => {
    // C-26：`question` / `part` 不再属于参考文献词，带编号的答案仍能正常抽取……
    expect(extractAnswerByNumber('Question 2: hello there', 2)).toBe('hello there');
    expect(extractAnswerByNumber('Part 2. hello there', 2)).toBe('hello there');
    // ……而 Para. / Section. 仍然受到保护，不能被当成新题号截断
    expect(
      extractAnswerByNumber('1. first\n2. According to Para. 3. we are influenced.', 2),
    ).toContain('Para. 3. we are influenced.');
    expect(extractAnswerByNumber('1. first\n2. See Section 2. for details.', 2)).toContain(
      'Section 2. for details.',
    );
  });

  it('splitNumberedAnswers requires a complete monotonic 1..N sequence', () => {
    expect(splitNumberedAnswers('1.apple 2.banana', 2)).toEqual(['apple', 'banana']);
    expect(splitNumberedAnswers('答案：1.apple 2.banana', 2)).toEqual(['apple', 'banana']);
    expect(splitNumberedAnswers('1.apple 3.banana', 2)).toEqual([]);
    expect(splitNumberedAnswers('1.apple', 2)).toEqual([]);
    expect(splitNumberedAnswers('1. 2. b', 2)).toEqual([]);
    expect(splitNumberedAnswers('plain', 2)).toEqual([]);
  });

  it('parseBankedAnswer falls back to cleaned lines', () => {
    expect(parseBankedAnswer('1.apple\n2.banana', 2)).toEqual(['apple', 'banana']);
    expect(parseBankedAnswer('apple\nbanana', 2)).toEqual(['apple', 'banana']);
    expect(parseBankedAnswer('1\napple\nbanana', 2)).toEqual(['apple', 'banana']);
    expect(parseBankedAnswer('答案：apple\nbanana', 2)).toEqual(['apple', 'banana']);
    expect(parseBankedAnswer('only', 2)).toEqual(['only', '']);
    expect(parseBankedAnswer('', 2)).toEqual(['', '']);
  });

  it('parseNumberedMap keeps first occurrence and numbers bare lines', () => {
    const map = parseNumberedMap('1.alpha 2.beta 2.gamma');
    expect([...map.entries()]).toEqual([
      [1, 'alpha'],
      [2, 'beta'],
    ]);
    const bare = parseNumberedMap('first line\nsecond line');
    expect([...bare.entries()]).toEqual([
      [1, 'first line'],
      [2, 'second line'],
    ]);
    expect(parseNumberedMap('   ').size).toBe(0);
  });

  it('parseChoiceLetters validates against option letters', () => {
    expect(parseChoiceLetters('1. A', ['A', 'B'])).toEqual(['A']);
    expect(parseChoiceLetters('AB', ['A', 'B'])).toEqual(['A', 'B']);
    expect(parseChoiceLetters('A, C', ['A', 'B', 'C'])).toEqual(['A', 'C']);
    expect(parseChoiceLetters('D', ['A', 'B', 'C'])).toEqual([]);
    expect(parseChoiceLetters('A1', ['A'])).toEqual([]);
    expect(parseChoiceLetters('', ['A'])).toEqual([]);
  });

  it('lettersFromOptionText maps option bodies back to letters', () => {
    const q = question({
      q_type: QuestionType.SINGLE_CHOICE,
      options: [
        { letter: 'a', text: 'The quick brown fox jumps' },
        { letter: 'b', text: 'short' },
      ],
    });
    expect(lettersFromOptionText('I pick the quick   brown fox jumps over', q)).toEqual(['A']);
    expect(lettersFromOptionText('nothing', q)).toEqual([]);
    expect(lettersFromOptionText('', q)).toEqual([]);
  });

  it('parseSortingOrder accepts numbered, plain and compact forms', () => {
    const valid = ['A', 'B', 'C', 'D', 'E', 'F'];
    expect(parseSortingOrder('1. B E A D C F', valid)).toEqual(['B', 'E', 'A', 'D', 'C', 'F']);
    expect(parseSortingOrder('B E A D C F', valid)).toEqual(['B', 'E', 'A', 'D', 'C', 'F']);
    expect(parseSortingOrder('BEADCF', valid)).toEqual(['B', 'E', 'A', 'D', 'C', 'F']);
    expect(parseSortingOrder('A B', valid)).toEqual([]);
    expect(parseSortingOrder('A A B C D E', valid)).toEqual([]);
    expect(parseSortingOrder('', valid)).toEqual([]);
  });

  it('parseMatchingLetters handles numbered/compact/letters and skips prose', () => {
    expect(parseMatchingLetters('1.A 2.B', 2, ['A', 'B'])).toEqual(['A', 'B']);
    expect(parseMatchingLetters('ABCD', 2, ['A', 'B', 'C', 'D'])).toEqual(['A', 'B']);
    expect(parseMatchingLetters('答案:\n1.A 2.B', 2, ['A', 'B'])).toEqual(['A', 'B']);
    expect(parseMatchingLetters('1. a big house', 1, ['A'])).toEqual([]);
    expect(parseMatchingLetters('1. a', 1, ['A'])).toEqual(['A']);
    expect(parseMatchingLetters('A\nB', 2, ['A', 'B'])).toEqual(['A', 'B']);
    expect(parseMatchingLetters('bad prose here', 2, ['A', 'B'])).toEqual([]);
  });

  it('parseParagraphLetters allows repeats and pads missing slots', () => {
    expect(parseParagraphLetters('1.H 2.N', 2, ['H', 'N'])).toEqual(['H', 'N']);
    expect(parseParagraphLetters('1.H 2.H', 2, ['H', 'N'])).toEqual(['H', 'H']);
    expect(parseParagraphLetters('H N', 2, ['H', 'N'])).toEqual(['H', 'N']);
    expect(parseParagraphLetters('H', 2, ['H', 'N'])).toEqual(['H', '']);
    expect(parseParagraphLetters('3.H', 2, ['H', 'N'])).toEqual(['H', '']);
  });

  it('parseLinkAnswer drops out-of-range and duplicate pairs', () => {
    expect(parseLinkAnswer('1.C 2.B 3.A', 3, 3)).toEqual([
      [0, 'C'],
      [1, 'B'],
      [2, 'A'],
    ]);
    expect(parseLinkAnswer('9.Z 1.B 1.C', 3, 3)).toEqual([[0, 'B']]);
    expect(parseLinkAnswer('', 3, 3)).toEqual([]);
  });

  it('extractSingleAnswer never steals a different numbered answer', () => {
    expect(extractSingleAnswer('1.A 2.B', 2)).toBe('B');
    expect(extractSingleAnswer('1.A', 3)).toBe('');
    expect(extractSingleAnswer('just one line', 1)).toBe('just one line');
    expect(extractSingleAnswer('a\nb', 2)).toBe('b');
    expect(extractSingleAnswer('a', 2)).toBe('');
  });

  it('cleans and limits free text answers', () => {
    expect(cleanDirectTextAnswer('答案：hello')).toBe('hello');
    expect(cleanDirectTextAnswer('1. hello')).toBe('hello');
    expect(cleanDirectTextAnswer('  ')).toBe('');
    expect(limitTextAnswer('One sentence. Another sentence that is long', 20)).toBe('One sentence.');
    expect(limitTextAnswer('abcdefghijklmnopqrstuvwxyz', 10)).toBe('abcdefghij');
    expect(limitTextAnswer('short', 10)).toBe('short');
  });

  it('handles given prefixes and CJK hints', () => {
    expect(stripGivenPrefix('im', 'import')).toBe('port');
    expect(stripGivenPrefix('Im', 'import')).toBe('port');
    expect(stripGivenPrefix('im', 'im')).toBe('im');
    expect(stripGivenPrefix('', 'import')).toBe('import');
    expect(stripGivenPrefix('xx', 'import')).toBe('import');
    expect(looksLikeGivenPrefix('im')).toBe(true);
    expect(looksLikeGivenPrefix('the')).toBe(false);
    expect(looksLikeGivenPrefix('toolong')).toBe(false);
    expect(looksLikeGivenPrefix('a1')).toBe(false);
    expect(looksLikeGivenPrefix('')).toBe(false);

    const misaligned = question({
      q_type: QuestionType.FILL_IN,
      inputs: [null, null],
      text: '提示：（中文）',
    });
    expect(blankCjkHints(misaligned)).toEqual([]);
    const aligned = question({
      q_type: QuestionType.FILL_IN,
      inputs: [null, null],
      text: '（中文）和（英文）',
    });
    expect(blankCjkHints(aligned)).toEqual(['中文', '英文']);
    const fromBlanks = question({
      q_type: QuestionType.FILL_IN,
      inputs: [null, null],
      text: '（无关）',
      banked_blanks: [{ right_context: '（甲）' }, { context: '（乙）' }],
    });
    expect(blankCjkHints(fromBlanks)).toEqual(['甲', '乙']);
    expect(blankCjkHints(question({ q_type: QuestionType.FILL_IN, inputs: [] }))).toEqual([]);
  });

  it('detects expression-bank questions', () => {
    expect(
      isExpressionBankQuestion(
        question({ q_type: QuestionType.BANKED_CLOZE, text: 'Fill in the blanks with the expressions given below.' }),
      ),
    ).toBe(true);
    expect(
      isExpressionBankQuestion(
        question({
          q_type: QuestionType.BANKED_CLOZE,
          directions: 'Change the form where necessary.',
          text: 'Each expression can be used once.',
        }),
      ),
    ).toBe(true);
    expect(
      isExpressionBankQuestion(question({ q_type: QuestionType.BANKED_CLOZE, text: 'Choose a word.' })),
    ).toBe(false);
  });

  it('matchToOption handles exact, inflected and phrase-bank forms', () => {
    expect(matchToOption('study', ['study'], false)).toBe('study');
    expect(matchToOption('studies', ['study'], false)).toBe('studies');
    expect(matchToOption('studied', ['study'], false)).toBe('studied');
    expect(matchToOption('unrelated', ['apple'], false)).toBeNull();
    expect(matchToOption('take it for granted', ['take ... for granted'], true)).toBe(
      'take it for granted',
    );
    expect(matchToOption('take it for granted', ['take ... for granted'], true, false)).toBe(
      'take it for granted',
    );
    expect(matchToOption('', ['study'], false)).toBeNull();
    expect(matchToOption('study', [], false)).toBeNull();
  });

  it('normalizes listening blanks', () => {
    expect(normalizeListeningBlankAnswer({ left_context: 'I am ' }, 'go home')).toBe('going home');
    expect(normalizeListeningBlankAnswer({ left_context: 'We are ' }, 'watch TV')).toBe('watching TV');
    expect(normalizeListeningBlankAnswer({ left_context: 'to ' }, 'to school')).toBe('school');
    expect(normalizeListeningBlankAnswer({ right_context: 'in the park' }, 'meet in the park')).toBe('meet');
    expect(normalizeListeningBlankAnswer({ right_context: 'at home' }, 'stay at home')).toBe('stay');
    const long = normalizeListeningBlankAnswer(
      {},
      'one two three four five and six seven eight nine',
    );
    expect(long).toBe('one two three four five');
    expect(normalizeListeningBlankAnswer({ left_context: 'is ' }, 'visit')).toBe('visiting');
  });

  it('cleans speech scripts', () => {
    expect(cleanSpeechScript('```text\n参考答案: Hello   world!\n```')).toBe('Hello world!');
    expect(cleanSpeechScript('*Hi* **there**')).toBe('Hi there');
    expect(cleanSpeechScript('')).toBe('');
  });

  it('detects translation direction', () => {
    expect(detectTranslationDirection('原文', 'Translate into English')).toBe('en');
    expect(detectTranslationDirection('原文', 'Translate into Chinese')).toBe('zh');
    expect(detectTranslationDirection('翻译成英文', '')).toBe('en');
    expect(detectTranslationDirection('翻译成中文', '')).toBe('zh');
    expect(detectTranslationDirection('Hello', 'Translate the passage')).toBe('zh');
    expect(detectTranslationDirection('你好', 'Translate the passage')).toBe('generic');
    expect(detectTranslationDirection('Hello', 'Write an essay')).toBe('');
  });

  it('capitalizes only sentence-initial blank answers', () => {
    expect(capitalizeSentenceStartIfNeeded('(1) apple (2) banana', ['apple', 'banana'])).toEqual([
      'Apple',
      'banana',
    ]);
    expect(capitalizeSentenceStartIfNeeded('(1) Apple. (2) banana', ['Apple', 'banana'])).toEqual([
      'Apple',
      'Banana',
    ]);
    expect(capitalizeSentenceStartIfNeeded('no markers', ['apple'])).toEqual(['apple']);
  });
});

// --------------------------------------------------------------------------- //
// VocabularyStore
// --------------------------------------------------------------------------- //

describe('VocabularyStore', () => {
  it('adds, normalizes and deduplicates pairs', () => {
    const store = new VocabularyStore();
    expect(store.addPair('beautiful', '美丽的')).toBe(true);
    expect(store.addPair('beautiful', '美丽的')).toBe(false);
    expect(store.addPair('beautiful', '美丽的。')).toBe(false);
    expect(store.addPair('x'.repeat(81), '美丽')).toBe(false);
    expect(store.addPair('beautiful', '')).toBe(false);
    expect(store.addPair('中文', '美丽的')).toBe(false);
    expect(store.size).toBe(1);
    expect(store.lookup('美丽（的）')).toBe('beautiful');
    expect(store.lookup('美丽')).toBe('beautiful');
    expect(store.lookup('')).toBeNull();
    expect(store.toPromptBlock()).toContain('美丽的 = beautiful');

    store.addRows([
      { en: 'study', zh: '学习' },
      ['learn', '学会'],
      { en: '', zh: 'x' },
    ]);
    expect(store.size).toBe(3);
  });

  it('finds by exact/substring/similarity and caps at 80 pairs', () => {
    const store = new VocabularyStore();
    store.add('ecosystem', '生态系统');
    expect(store.lookup('生态')).toBe('ecosystem'); // substring
    store.add('study', '学习');
    expect(store.lookup('习学')).toBe('study'); // similarity 0.9

    for (let index = 0; index < 100; index += 1) {
      store.add(`word${index}`, `汉字${index}`);
    }
    expect(store.size).toBe(VocabularyStore.MAX_PAIRS);
    expect(VocabularyStore.MAX_PAIRS).toBe(80);
    expect(store.add('extra', '额外')).toBe(false);
  });
});

// --------------------------------------------------------------------------- //
// PromptBuilder
// --------------------------------------------------------------------------- //

describe('PromptBuilder', () => {
  const single = question({
    number: 1,
    q_type: QuestionType.SINGLE_CHOICE,
    text: 'Pick one',
    options: [
      { letter: 'A', text: 'alpha' },
      { letter: 'B', text: 'beta' },
    ],
  });
  const multi = question({
    number: 2,
    q_type: QuestionType.MULTIPLE_CHOICE,
    text: 'Pick many',
    options: [
      { letter: 'A', text: 'alpha' },
      { letter: 'B', text: 'beta' },
    ],
  });
  const tf = question({ number: 3, q_type: QuestionType.TRUE_FALSE, text: 'Is it true?' });

  it('renders mixed choice prompts and format instructions', () => {
    const prompt = new PromptBuilder().build([single, multi, tf], 'Choose the best answer.');
    expect(prompt).toContain('【题目指示】Choose the best answer.');
    expect(prompt).toContain('1. 【单选】Pick one');
    expect(prompt).toContain('2. 【多选】Pick many');
    expect(prompt).toContain('（注意：本题有多个正确答案）');
    expect(prompt).toContain('3. 【判断】Is it true?');
    expect(prompt).toContain('混合题型：');
    expect(prompt).toContain('判断题: 每题回答 T 或 F');
    expect(prompt).toContain('【核对要求】');
  });

  it('renders fill-in hints, banked options and expression-bank rules', () => {
    const fill = question({
      number: 4,
      q_type: QuestionType.FILL_IN,
      text: 'I want to (1) ______ the project.',
      inputs: [null],
      banked_options: ['improve', 'finish'],
      banked_blanks: [{ index: 0, hint: 'im', context: 'I want to ___ the project.' }],
    });
    const prompt = new PromptBuilder().build([fill]);
    expect(prompt).toContain('4. 【填空】');
    expect(prompt).toContain('可选词: improve, finish');
    expect(prompt).toContain('已给出的字母');
    expect(prompt).toContain('空1: 已给出 im');
    expect(prompt).toContain('上下文');
    expect(prompt).toContain('填空题: 每空一行');

    const banked = question({
      number: 5,
      q_type: QuestionType.BANKED_CLOZE,
      text: 'Fill in the blanks with the expressions given below.',
      banked_options: ['take ... for granted', 'put one\'s feet up'],
      banked_blanks: [{ context: 'We ___ it.' }],
      directions: 'Change the form where necessary.',
    });
    const bankedPrompt = new PromptBuilder().build([banked]);
    expect(bankedPrompt).toContain('【短语变形填空】');
    expect(bankedPrompt).toContain('注意：这是短语填空');
    expect(bankedPrompt).toContain('Directions: Change the form where necessary.');
  });

  it('renders sorting/matching/paragraph/link prompts', () => {
    const sorting = question({
      number: 6,
      q_type: QuestionType.SORTING,
      text: 'Order these',
      options: ['A', 'B', 'C'].map((letter) => ({ letter, text: `item ${letter}` })),
    });
    const matching = question({
      number: 7,
      q_type: QuestionType.MATCHING,
      text: 'Match',
      options: [
        { letter: 'A', text: 'speaker a' },
        { letter: 'B', text: 'speaker b' },
      ],
      banked_blanks: [{ index: 0, statement: 'statement 1' }],
    });
    const paragraph = question({
      number: 8,
      q_type: QuestionType.PARAGRAPH_MATCH,
      text: 'Paragraph material',
      banked_options: ['H', 'N'],
      banked_blanks: [{ index: 0, statement: 'statement' }],
    });
    const link = question({
      number: 9,
      q_type: QuestionType.LINK_MATCH,
      link_items: [
        { side: 'right', text: '1. first prompt' },
        { side: 'right', text: '2. second prompt' },
        { side: 'left', text: 'A. option a' },
        { side: 'left', text: 'B. option b' },
      ],
      options: [
        { letter: 'A', text: 'option a' },
        { letter: 'B', text: 'option b' },
      ],
    });
    const prompt = new PromptBuilder().build([sorting, matching, paragraph, link]);
    expect(prompt).toContain('【排序题】');
    expect(prompt).toContain('只返回排序后的选项字母');
    expect(prompt).toContain('【匹配题】');
    expect(prompt).toContain('可选字母: A / B');
    expect(prompt).toContain('【段落信息匹配】');
    expect(prompt).toContain('可选段落字母: H N');
    expect(prompt).toContain('【连线匹配】');
    expect(prompt).toContain('1. first prompt');
    expect(prompt).toContain('1. D 2. C 3. A 4. B');
    expect(prompt).toContain('连线匹配: 提示序号配选项字母');
  });

  it('renders translation direction and multi-item suffix', () => {
    const translation = question({
      number: 10,
      q_type: QuestionType.TEXT,
      text: '这本书很有趣。',
      directions: 'Translate the following into English.',
      inputs: [null],
    });
    const another = question({
      number: 11,
      q_type: QuestionType.TEXT,
      text: '天空很蓝。',
      directions: 'Translate the following into English.',
      inputs: [null],
    });
    const prompt = new PromptBuilder().build([translation, another]);
    expect(prompt).toContain('翻译题：把原文完整翻译成英文');
    expect(prompt).toContain('请按题号分别编号输出');
    expect(prompt).toContain('简答题: 1. 答案内容...');
  });

  it('adds the material-count note and vocabulary block only when needed', () => {
    const store = new VocabularyStore();
    store.add('beautiful', '美丽的');
    const fill = question({
      number: 12,
      q_type: QuestionType.FILL_IN,
      text: '（美丽的）景色',
      inputs: [null],
    });
    const prompt = new PromptBuilder(store).build([fill], '', { materialCount: 3 });
    expect(prompt).toContain('【注意】本章节共有 3 份材料/音频转写');
    expect(prompt).toContain('【Vocabulary 对照表');
    expect(prompt).toContain('美丽的 = beautiful');
    expect(prompt).toContain('中文括注对应 Vocabulary 里的原词');
  });

  it('builds speaking scripts with bounded word counts', () => {
    const store = new VocabularyStore();
    store.add('focus', '专注');
    const prompt = new PromptBuilder(store).buildSpeakingScript(
      question({ q_type: QuestionType.RECORD, text: 'Talk about your study habits.' }),
      'Speak for 90 seconds.',
      90,
    );
    expect(prompt).toContain('【口语录音题】');
    expect(prompt).toContain('【题目要求】Talk about your study habits.');
    expect(prompt).toContain('【题目指示】Speak for 90 seconds.');
    expect(prompt).toContain('专注 = focus');
    expect(prompt).toContain('长度约 189-234 词');
    expect(prompt).toContain('只输出可以直接朗读的英文正文');
  });

  it('builds v3 continuous blank numbering and dropdown candidates', () => {
    const fill1 = question({
      number: 1,
      q_type: QuestionType.FILL_IN,
      text: '(1) ____ (2) ____',
      inputs: [null, null],
    });
    const fill2 = question({
      number: 2,
      q_type: QuestionType.FILL_IN,
      text: '(1) ____ (2) ____',
      inputs: [null, null],
    });
    const builder = new PromptBuilder();
    const hint = builder.buildFillFormatHint([fill1, fill2]);
    expect(hint).toContain('【本题组格式】');
    expect(hint).toContain('本题目组共 2 道小题、4 个空');
    expect(hint).toContain('请按空号 1..4 连续编号作答');
    expect(hint).toContain('小题1 的局部空号 1..2 对应整组空号 1..2');
    expect(hint).toContain('小题2 的局部空号 1..2 对应整组空号 3..4');
    expect(builder.buildFillFormatHint([fill1])).toBe('');

    const dropdown = question({
      number: 3,
      q_type: QuestionType.DROPDOWN_SELECT,
      text: 'Choose',
      banked_blanks: [{ options: ['alpha', 'beta'] }, { options: ['gamma', 'delta'] }],
    });
    const candidates = builder.buildDropdownOptionsPrompt([dropdown]);
    expect(candidates).toContain('【空位候选】');
    expect(candidates).toContain('空1 候选: alpha / beta');
    expect(candidates).toContain('空2 候选: gamma / delta');
    expect(dropdown.banked_options).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(builder.buildDropdownOptionsPrompt([])).toBe('');
  });
});

// --------------------------------------------------------------------------- //
// OpenAI compatible client
// --------------------------------------------------------------------------- //

describe('OpenAICompatibleClient.ask', () => {
  it('sends system + user messages with max_tokens >= 32768', async () => {
    const { transport, calls } = makeAiTransport(() => successAnswer('A'));
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('Pick one')).resolves.toBe('A');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.test/v1/chat/completions');
    expect(calls[0].headers.Authorization).toBe('Bearer k');
    const body = JSON.parse(calls[0].body) as Record<string, unknown>;
    expect(body.model).toBe('m');
    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(32768);
    expect((body.messages as Array<{ role: string }>).map((message) => message.role)).toEqual([
      'system',
      'user',
    ]);
    expect(client.conversationHistory).toHaveLength(2);
  });

  it('halves max_tokens when the gateway rejects the budget', async () => {
    const { transport, calls } = makeAiTransport((_body, index) =>
      index === 0
        ? { status: 400, text: 'max_tokens too large for this model' }
        : successAnswer('B'),
    );
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('q')).resolves.toBe('B');
    const tokens = calls.map((call) => (JSON.parse(call.body) as { max_tokens: number }).max_tokens);
    expect(tokens).toEqual([32768, 16384]);
  });

  it('doubles max_tokens after an empty finish_reason=length reply', async () => {
    const { transport, calls } = makeAiTransport((_body, index) => {
      if (index === 0) return { status: 400, text: 'maximum context exceeded' };
      if (index === 1) return successAnswer('', 'length');
      return successAnswer('C');
    });
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('q')).resolves.toBe('C');
    const tokens = calls.map((call) => (JSON.parse(call.body) as { max_tokens: number }).max_tokens);
    expect(tokens).toEqual([32768, 16384, 32768]);
    const retryPrompt = (
      JSON.parse(calls[2].body) as { messages: Array<{ role: string; content: unknown }> }
    ).messages.at(-1);
    expect(String(retryPrompt?.content)).toContain('不要输出推理过程');
  });

  it('returns null on empty non-length answers and exhausted retries', async () => {
    const { transport } = makeAiTransport(() => successAnswer(''));
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('q')).resolves.toBeNull();

    const failing = makeAiTransport(() => ({ status: 500, text: 'server down' }));
    const client2 = new OpenAICompatibleClient({
      config: aiConfig,
      transport: failing.transport,
      sleep: async () => undefined,
      random: () => 0,
    });
    await expect(client2.ask('q', { retryCount: 2 })).resolves.toBeNull();
    expect(failing.calls).toHaveLength(2);
  });

  it('drops the screenshot when the model rejects images', async () => {
    const { transport, calls } = makeAiTransport((_body, index) =>
      index === 0
        ? { status: 400, text: 'image_url unsupported content' }
        : successAnswer('D'),
    );
    const client = new OpenAICompatibleClient({
      config: aiConfig,
      transport,
      sleep: async () => undefined,
      random: () => 0,
    });
    await expect(client.ask('q', { screenshot: new Uint8Array([1, 2, 3]) })).resolves.toBe('D');
    const firstMessages = (JSON.parse(calls[0].body) as { messages: Array<{ role: string; content: unknown }> })
      .messages;
    expect(Array.isArray(firstMessages.at(-1)?.content)).toBe(true);
    const secondMessages = (JSON.parse(calls[1].body) as { messages: Array<{ role: string; content: unknown }> })
      .messages;
    expect(typeof secondMessages.at(-1)?.content).toBe('string');

    const required = makeAiTransport(() => ({ status: 400, text: 'image_url unsupported content' }));
    const requiredClient = new OpenAICompatibleClient({
      config: aiConfig,
      transport: required.transport,
      sleep: async () => undefined,
    });
    await expect(
      requiredClient.ask('q', { screenshot: new Uint8Array([1]), requireImage: true }),
    ).resolves.toBeNull();
    expect(required.calls).toHaveLength(1);
  });

  it('deduplicates materials, keeps 20 history entries and resets on demand', async () => {
    const { transport } = makeAiTransport(() => successAnswer('ok'));
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    expect(client.addPassageIfNew('x'.repeat(80))).toBe(true);
    expect(client.addPassageIfNew('x'.repeat(80))).toBe(false);
    expect(client.addPassageIfNew('short')).toBe(false);
    expect(client.addAudioTranscriptIfNew('   ')).toBe(false);
    expect(client.addAudioTranscriptIfNew('audio transcript')).toBe(true);
    expect(client.materialMessages).toHaveLength(4);
    expect(client.accumulatedPassages.size).toBe(2);

    for (let index = 0; index < 12; index += 1) {
      await client.ask(`question ${index}`);
    }
    expect(client.conversationHistory).toHaveLength(20);

    client.startNewChapter('chapter');
    expect(client.currentChapterId).toBe('chapter');
    client.forceReset('chapter2');
    expect(client.conversationHistory).toEqual([]);
    expect(client.materialMessages).toEqual([]);
    expect(client.accumulatedPassages.size).toBe(0);
  });

  it('testConnection mirrors the §6.8 status strings', async () => {
    const missing = new OpenAICompatibleClient({ config: {} });
    await expect(missing.testConnection()).resolves.toMatchObject({
      ok: true,
      apiOk: false,
      apiFail: false,
      apiStatus: '未配置 API',
    });

    const ok = new OpenAICompatibleClient({
      config: aiConfig,
      transport: makeAiTransport(() => ({ status: 200, text: '{}' })).transport,
    });
    const okResult = await ok.testConnection();
    expect(okResult.apiOk).toBe(true);
    expect(okResult.apiStatus.startsWith('接口正常 · ')).toBe(true);

    for (const [status, expected] of [
      [401, 'API Key 无效 · 401'],
      [403, 'API Key 无效 · 403'],
      [500, '接口异常 · 500'],
    ] as const) {
      const client = new OpenAICompatibleClient({
        config: aiConfig,
        transport: makeAiTransport(() => ({ status, text: '' })).transport,
      });
      const result = await client.testConnection();
      expect(result.apiFail).toBe(true);
      expect(result.apiStatus).toBe(expected);
    }

    const network = new OpenAICompatibleClient({
      config: aiConfig,
      transport: async () => {
        const error = new TypeError('failed to fetch');
        throw error;
      },
    });
    const networkResult = await network.testConnection();
    expect(networkResult.apiStatus).toBe('接口连不上 · TypeError');
  });
});

// --------------------------------------------------------------------------- //
// issue #152 · 新版 OpenAI 模型（gpt-6.2-sol / gpt-5* / o1-o4）400 兼容
// --------------------------------------------------------------------------- //

const MAX_TOKENS_FIELD_REJECTION =
  "HTTP 400: {\"error\":{\"message\":\"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.\",\"type\":\"invalid_request_error\",\"param\":\"max_tokens\",\"code\":\"unsupported_parameter\"}}";
const TEMPERATURE_REJECTION =
  "HTTP 400: {\"error\":{\"message\":\"Unsupported value: 'temperature' does not support 0.3 with this model. Only the default (1) value is supported.\",\"code\":\"invalid_value\"}}";

function sentBody(call: Parameters<AiTransport>[0]): Record<string, unknown> {
  return JSON.parse(call.body) as Record<string, unknown>;
}

describe('issue #152 · 新版 OpenAI 模型参数自适应', () => {
  it('switches max_tokens to max_completion_tokens, remembers it and never halves the budget', async () => {
    const { transport, calls } = makeAiTransport((_body, index) =>
      index === 0 ? { status: 400, text: MAX_TOKENS_FIELD_REJECTION } : successAnswer('A'),
    );
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('q')).resolves.toBe('A');
    expect(sentBody(calls[0])).toMatchObject({ max_tokens: 32768 });
    expect(sentBody(calls[0]).max_completion_tokens).toBeUndefined();
    expect(sentBody(calls[1])).toMatchObject({ max_completion_tokens: 32768 });
    expect(sentBody(calls[1]).max_tokens).toBeUndefined();

    // 策略记忆：后续请求直接使用 max_completion_tokens，且不再触发降级
    await expect(client.ask('q2')).resolves.toBe('A');
    expect(calls).toHaveLength(3);
    expect(sentBody(calls[2])).toMatchObject({ max_completion_tokens: 32768 });
    expect(sentBody(calls[2]).max_tokens).toBeUndefined();
  });

  it('omits temperature when the model only accepts the default value', async () => {
    const { transport, calls } = makeAiTransport((_body, index) =>
      index === 0 ? { status: 400, text: TEMPERATURE_REJECTION } : successAnswer('B'),
    );
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('q')).resolves.toBe('B');
    expect(sentBody(calls[0]).temperature).toBe(0.3);
    expect('temperature' in sentBody(calls[1])).toBe(false);
    expect(sentBody(calls[1])).toMatchObject({ max_tokens: 32768 });

    await expect(client.ask('q2')).resolves.toBe('B');
    expect('temperature' in sentBody(calls[2])).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it('still halves the budget for real value limits, on either field name', async () => {
    const { transport, calls } = makeAiTransport((_body, index) => {
      if (index === 0) return { status: 400, text: MAX_TOKENS_FIELD_REJECTION };
      if (index === 1) return { status: 400, text: 'max_completion_tokens too large: must be <= 16384' };
      return successAnswer('C');
    });
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    await expect(client.ask('q')).resolves.toBe('C');
    expect(calls.map((call) => sentBody(call).max_completion_tokens)).toEqual([
      undefined,
      32768,
      16384,
    ]);
    expect(calls).toHaveLength(3);
  });

  it('applies each field downgrade at most once per request', async () => {
    const { transport, calls } = makeAiTransport(() => ({
      status: 400,
      text: MAX_TOKENS_FIELD_REJECTION,
    }));
    const client = new OpenAICompatibleClient({
      config: aiConfig,
      transport,
      sleep: async () => undefined,
      random: () => 0,
    });
    await expect(client.ask('q', { retryCount: 1 })).resolves.toBeNull();
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1].body).max_completion_tokens).toBe(32768);
  });

  it('retries the probe with max_completion_tokens when max_tokens is rejected', async () => {
    const { transport, calls } = makeAiTransport((_body, index) =>
      index === 0 ? { status: 400, text: MAX_TOKENS_FIELD_REJECTION } : { status: 200, text: '{}' },
    );
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    const result = await client.testConnection();
    expect(result.apiOk).toBe(true);
    expect(sentBody(calls[0])).toMatchObject({ max_tokens: 1 });
    expect(sentBody(calls[1])).toMatchObject({ max_completion_tokens: 16 });
    expect(calls[1].method).toBe('POST');
  });

  it('reports region-blocked 403 and appends the server message for other 400s', async () => {
    const blocked = new OpenAICompatibleClient({
      config: aiConfig,
      transport: makeAiTransport(() => ({
        status: 403,
        text: '{"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported"}}',
      })).transport,
    });
    await expect(blocked.testConnection()).resolves.toMatchObject({
      apiFail: true,
      apiStatus: '当前网络/代理地区不受支持 · 403',
    });

    const badRequest = new OpenAICompatibleClient({
      config: aiConfig,
      transport: makeAiTransport(() => ({
        status: 400,
        text: '{"error":{"message":"Unsupported parameter: temperature is not allowed for this model"}}',
      })).transport,
    });
    const result = await badRequest.testConnection();
    expect(result.apiStatus).toBe(
      '接口异常 · 400：Unsupported parameter: temperature is not allowed for this model',
    );
    expect(result.apiStatus.startsWith('接口异常 · 400')).toBe(true);
  });

  it('keeps API Key 无效 for plain 401/403 auth failures', async () => {
    const unauthorized = new OpenAICompatibleClient({
      config: aiConfig,
      transport: makeAiTransport(() => ({ status: 403, text: '{"error":{"message":"Invalid token"}}' })).transport,
    });
    await expect(unauthorized.testConnection()).resolves.toMatchObject({
      apiStatus: 'API Key 无效 · 403',
    });
  });

  it('writes the AI failure log with a 200-char slice', async () => {
    const logs: string[] = [];
    const detail = 'x'.repeat(120);
    const client = new OpenAICompatibleClient({
      config: aiConfig,
      transport: async () => {
        throw new Error(`HTTP 500: ${detail}`);
      },
      log: (message) => logs.push(message),
      sleep: async () => undefined,
      random: () => 0,
    });
    await client.ask('q', { retryCount: 1 });
    const failure = logs.find((line) => line.startsWith('AI 调用失败')) ?? '';
    expect(failure.length).toBeGreaterThan(50);
    expect(failure.length).toBeLessThanOrEqual('AI 调用失败：'.length + 200);
  });

  it('keeps concise AI request logs at info and routes context/token details to debug', async () => {
    const entries: Array<{ message: string; level?: string }> = [];
    const client = new OpenAICompatibleClient({
      config: aiConfig,
      transport: async () => ({
        status: 200,
        text: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'A' } }] }),
      }),
      log: (message, level) => entries.push({ message, level }),
      sleep: async () => undefined,
      random: () => 0,
    });
    client.startNewChapter('unit-1');
    client.addPassageIfNew('A'.repeat(80));
    await client.ask('q', { retryCount: 1 });

    expect(entries.some((e) => e.message.includes('记录章节') && e.level === 'debug')).toBe(true);
    expect(entries.some((e) => e.message.includes('已注入材料') && e.level === 'debug')).toBe(true);
    expect(entries.some((e) => e.message.includes('AI 请求估算') && e.level === 'debug')).toBe(true);
    expect(entries.some((e) => e.message.includes('正在请求 AI 作答') && e.level === 'info')).toBe(true);
    expect(entries.some((e) => e.message.includes('已收到 AI 回答') && e.level === 'info')).toBe(true);
  });

  it('routes full audio transcript to debug while keeping concise completion at info', async () => {
    const entries: Array<{ message: string; level?: string }> = [];
    const transcriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'https://api.example.com/v1',
        stt_api_key: 'sk-test',
        stt_model: 'whisper-1',
      },
      {
        transport: async (req) => {
          if (req.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([1, 2, 3]).buffer };
          }
          return { status: 200, text: JSON.stringify({ text: 'Hello world from transcript.' }) };
        },
        log: (message, level) => entries.push({ message, level }),
      },
    );
    await expect(transcriber.transcribe('https://cdn.example.com/a.mp3')).resolves.toBe(
      'Hello world from transcript.',
    );
    expect(entries.some((e) => e.message.includes('音频转写完成') && e.level === 'info')).toBe(true);
    expect(
      entries.some(
        (e) => e.message.includes('Hello world from transcript.') && e.level === 'debug',
      ),
    ).toBe(true);
  });
});

describe('OpenAICompatibleClient.fetchModels', () => {
  function makeGetTransport(status: number, text: string): {
    transport: AiTransport;
    calls: Array<Parameters<AiTransport>[0]>;
  } {
    const calls: Array<Parameters<AiTransport>[0]> = [];
    const transport: AiTransport = async (request) => {
      calls.push(request);
      return { status, text };
    };
    return { transport, calls };
  }

  it('deduplicates, filters and sorts ids from data/models payloads', async () => {
    const { transport, calls } = makeGetTransport(
      200,
      JSON.stringify({
        data: [{ id: 'gpt-6.2-sol' }, { id: 'deepseek-chat' }, 'aaa-model', { id: 'gpt-6.2-sol' }],
        models: [{ name: 'zzz-model' }, { id: '' }],
      }),
    );
    const client = new OpenAICompatibleClient({ config: aiConfig, transport });
    const result = await client.fetchModels({ base_url: 'https://api.test/v1/', api_key: 'fk' });
    expect(result).toMatchObject({ ok: true, status: '已拉取 4 个模型', statusCode: 200 });
    expect(result.models).toEqual(['aaa-model', 'deepseek-chat', 'gpt-6.2-sol', 'zzz-model']);
    expect(calls[0].url).toBe('https://api.test/v1/models');
    expect(calls[0].method).toBe('GET');
    expect(calls[0].headers.Authorization).toBe('Bearer fk');
    expect(calls[0].timeout).toBe(15);
  });

  it('asks for the interface address when base_url is empty', async () => {
    const client = new OpenAICompatibleClient({ config: {}, transport: async () => ({ status: 200, text: '{}' }) });
    await expect(client.fetchModels()).resolves.toEqual({
      ok: false,
      models: [],
      status: '请先填写接口地址',
    });
  });

  it('maps auth, region, 404, malformed and network failures to clear statuses', async () => {
    const cases: Array<[number, string, string]> = [
      [401, '{"error":{"message":"bad key"}}', '拉取失败：API Key 无效或未授权（HTTP 401）'],
      [
        403,
        '{"error":{"code":"unsupported_country_region_territory"}}',
        '拉取失败：当前网络/代理地区不受支持（HTTP 403）',
      ],
      [404, '', '拉取失败：接口不支持 /models（HTTP 404），请手动填写模型名'],
      [500, '{"error":{"message":"boom"}}', '拉取失败：接口异常（HTTP 500）：boom'],
      [200, '<html>not json</html>', '拉取失败：返回格式无法识别，请手动填写模型名'],
      [200, '{"data":[]}', '接口未返回可用模型，请手动填写模型名'],
    ];
    for (const [status, text, expected] of cases) {
      const client = new OpenAICompatibleClient({
        config: aiConfig,
        transport: makeGetTransport(status, text).transport,
      });
      const result = await client.fetchModels();
      expect(result.ok).toBe(false);
      expect(result.models).toEqual([]);
      expect(result.status).toBe(expected);
      expect(result.statusCode).toBe(status);
    }

    const offline = new OpenAICompatibleClient({
      config: aiConfig,
      transport: async () => {
        throw new TypeError('failed to fetch');
      },
    });
    await expect(offline.fetchModels()).resolves.toMatchObject({
      ok: false,
      models: [],
      status: '拉取失败：接口连不上（TypeError）',
    });
  });
});

// --------------------------------------------------------------------------- //
// speech
// --------------------------------------------------------------------------- //

describe('AudioTranscriber', () => {
  function makeSpeechTransport(): {
    transport: SpeechTransport;
    calls: Array<Parameters<SpeechTransport>[0]>;
  } {
    const calls: Array<Parameters<SpeechTransport>[0]> = [];
    const transport: SpeechTransport = async (request) => {
      calls.push(request);
      if (request.method === 'GET') {
        return { status: 200, text: '', response: new Uint8Array([1, 2, 3]).buffer };
      }
      return { status: 200, text: JSON.stringify({ text: '  hello world  ' }) };
    };
    return { transport, calls };
  }

  it('downloads audio, uploads multipart, caches by URL without fragment', async () => {
    const { transport, calls } = makeSpeechTransport();
    const transcriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_base_url: 'https://asr.test/v1/',
        stt_api_key: 'k',
        stt_model: 'whisper-1',
      },
      { transport },
    );
    await expect(transcriber.transcribe('https://a.test/audio.mp3#t=1')).resolves.toBe(
      'hello world',
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      responseType: 'arraybuffer',
      headers: { Referer: 'https://ucontent.unipus.cn/' },
    });
    expect(calls[1].url).toBe('https://asr.test/v1/audio/transcriptions');
    expect(calls[1].headers.Authorization).toBe('Bearer k');
    expect(calls[1].responseType).toBeUndefined();
    expect(transcriber.transcriptCache.has('https://a.test/audio.mp3')).toBe(true);

    await expect(transcriber.transcribe('https://a.test/audio.mp3#t=9')).resolves.toBe(
      'hello world',
    );
    expect(calls).toHaveLength(2);
  });

  it('returns empty string when disabled or download/upload fails', async () => {
    const disabled: SpeechTransport = async () => {
      throw new Error('should not be called');
    };
    const transcriber = new AudioTranscriber(
      { stt_enabled: false, stt_base_url: 'x', stt_api_key: 'k', stt_model: 'm' },
      { transport: disabled },
    );
    await expect(transcriber.transcribe('https://a.test/x.mp3')).resolves.toBe('');

    const downloadFail: SpeechTransport = async () => ({ status: 404, text: '' });
    await expect(
      new AudioTranscriber(
        { stt_enabled: true, stt_base_url: 'https://asr.test', stt_api_key: 'k', stt_model: 'm' },
        { transport: downloadFail },
      ).transcribe('https://a.test/x.mp3'),
    ).resolves.toBe('');

    const uploadFail: SpeechTransport = async (request) =>
      request.method === 'GET'
        ? { status: 200, text: '', response: new Uint8Array([1]).buffer }
        : { status: 500, text: '' };
    await expect(
      new AudioTranscriber(
        { stt_enabled: true, stt_base_url: 'https://asr.test', stt_api_key: 'k', stt_model: 'm' },
        { transport: uploadFail },
      ).transcribe('https://a.test/x.mp3'),
    ).resolves.toBe('');

    const emptyText: SpeechTransport = async (request) =>
      request.method === 'GET'
        ? { status: 200, text: '', response: new Uint8Array([1]).buffer }
        : { status: 200, text: JSON.stringify({ text: '   ' }) };
    await expect(
      new AudioTranscriber(
        { stt_enabled: true, stt_base_url: 'https://asr.test', stt_api_key: 'k', stt_model: 'm' },
        { transport: emptyText },
      ).transcribe('https://a.test/x.mp3'),
    ).resolves.toBe('');
  });

  it('uses Tencent CreateRecTask + DescribeTaskStatus for mp4 URLs', async () => {
    const calls: Array<Parameters<SpeechTransport>[0]> = [];
    let pollCount = 0;
    const transport: SpeechTransport = async (request) => {
      calls.push(request);
      const action = request.headers['X-TC-Action'];
      if (action === 'CreateRecTask') {
        return {
          status: 200,
          text: JSON.stringify({ Response: { Data: { TaskId: 9527 } } }),
        };
      }
      if (action === 'DescribeTaskStatus') {
        pollCount += 1;
        return {
          status: 200,
          text: JSON.stringify({
            Response: {
              Data:
                pollCount === 1
                  ? { Status: 1 }
                  : { Status: 2, Result: '[0:0.000,0:2.000]  Hello video.\n[0:2.100,0:4.000]  Welcome.' },
            },
          }),
        };
      }
      return { status: 404, text: '' };
    };

    const transcriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'tencent',
        stt_tencent_secret_id: 'AKID_TEST',
        stt_tencent_secret_key: 'SECRET_TEST',
        stt_tencent_engine_type: '16k_en',
      },
      { transport, pollIntervalMs: 0 },
    );
    expect(transcriber.enabled).toBe(true);

    await expect(transcriber.transcribe('https://cdn.test/clip.mp4?sign=1#t=2')).resolves.toBe(
      'Hello video. Welcome.',
    );
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe('https://asr.tencentcloudapi.com');
    expect(calls[0].headers['X-TC-Action']).toBe('CreateRecTask');
    expect(calls[0].headers.Authorization).toMatch(/^TC3-HMAC-SHA256 Credential=AKID_TEST\//);
    expect(JSON.parse(String(calls[0].data))).toMatchObject({
      EngineModelType: '16k_en',
      SourceType: 0,
      Url: 'https://cdn.test/clip.mp4?sign=1',
    });
    expect(calls[1].headers['X-TC-Action']).toBe('DescribeTaskStatus');
    expect(calls[2].headers['X-TC-Action']).toBe('DescribeTaskStatus');
  });

  it('falls back to mp4 download + Flash ASR when CreateRecTask fails and appId is set', async () => {
    const calls: Array<Parameters<SpeechTransport>[0]> = [];
    const transport: SpeechTransport = async (request) => {
      calls.push(request);
      if (request.headers['X-TC-Action'] === 'CreateRecTask') {
        return {
          status: 200,
          text: JSON.stringify({
            Response: { Error: { Code: 'FailedOperation.ErrorDownFile', Message: '403 Forbidden' } },
          }),
        };
      }
      if (request.method === 'GET') {
        return { status: 200, text: '', response: new Uint8Array([9, 8, 7]).buffer };
      }
      if (request.url.startsWith('https://asr.cloud.tencent.com/asr/flash/v1/1250001')) {
        return {
          status: 200,
          text: JSON.stringify({
            code: 0,
            flash_result: [{ text: 'Fallback' }, { text: 'transcript.' }],
          }),
        };
      }
      return { status: 500, text: '' };
    };

    const transcriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'tencent',
        stt_tencent_app_id: '1250001',
        stt_tencent_secret_id: 'AKID_TEST',
        stt_tencent_secret_key: 'SECRET_TEST',
      },
      {
        transport,
        pollIntervalMs: 0,
        decodeMp4ToWav: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      },
    );

    await expect(transcriber.transcribe('https://cdn.test/protected.mp4')).resolves.toBe(
      'Fallback transcript.',
    );
    expect(calls).toHaveLength(3);
    expect(calls[1].method).toBe('GET');
    expect(calls[2].url).toContain('voice_format=wav');
    expect(calls[2].headers.Authorization).toBeTruthy();
  });

  it('uses Tencent Flash ASR directly for non-mp4 audio when appId is configured', async () => {
    const calls: Array<Parameters<SpeechTransport>[0]> = [];
    const transport: SpeechTransport = async (request) => {
      calls.push(request);
      if (request.method === 'GET') {
        return { status: 200, text: '', response: new Uint8Array([1, 2]).buffer };
      }
      return {
        status: 200,
        text: JSON.stringify({ code: 0, flash_result: [{ text: 'MP3 ok' }] }),
      };
    };

    const transcriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'tencent',
        stt_tencent_app_id: '1250001',
        stt_tencent_secret_id: 'AKID_TEST',
        stt_tencent_secret_key: 'SECRET_TEST',
      },
      { transport },
    );

    await expect(transcriber.transcribe('https://cdn.test/audio.mp3')).resolves.toBe('MP3 ok');
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('https://asr.cloud.tencent.com/asr/flash/v1/1250001?');
    expect(calls[1].url).toContain('voice_format=mp3');
  });

  it('supports local STT without API key/model, appends response_format only for local, and keeps cloud openai unchanged', async () => {
    const calls: Array<Parameters<SpeechTransport>[0]> = [];
    const transport: SpeechTransport = async (request) => {
      calls.push(request);
      if (request.method === 'GET') {
        return { status: 200, text: '', response: new Uint8Array([1, 2, 3]).buffer };
      }
      return { status: 200, text: 'plain local text' };
    };

    // 云端 openai 缺少 key 或 model 时保持未启用
    expect(
      new AudioTranscriber(
        { stt_enabled: true, stt_engine: 'openai', stt_base_url: 'https://api.openai.com/v1', stt_api_key: '', stt_model: 'whisper-1' },
        { transport },
      ).enabled,
    ).toBe(false);

    // 本地引擎免 Key / 免模型，且保留 query 参数并追加 response_format=json
    const local = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'local',
        stt_base_url: 'http://127.0.0.1:8080/inference?lang=en',
        stt_api_key: '',
        stt_model: '',
      },
      { transport },
    );
    expect(local.enabled).toBe(true);
    await expect(local.transcribe('https://cdn.test/sample.flac?sig=1')).resolves.toBe('plain local text');
    expect(calls[1].url).toBe('http://127.0.0.1:8080/inference?lang=en');
    expect(calls[1].headers.Authorization).toBeUndefined();
    const localForm = calls[1].data as FormData;
    expect(localForm.get('model')).toBeNull();
    expect(localForm.get('response_format')).toBe('json');
    const localFile = localForm.get('file') as File;
    expect(localFile.name).toBe('audio.flac');
    expect(localFile.type).toBe('audio/flac');

    // 云端 openai 请求不额外追加 response_format
    const cloudCalls: Array<Parameters<SpeechTransport>[0]> = [];
    const cloud = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: 'sk-cloud',
        stt_model: 'whisper-1',
      },
      {
        transport: async (request) => {
          cloudCalls.push(request);
          if (request.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([4, 5]).buffer };
          }
          return { status: 200, text: JSON.stringify({ text: 'cloud ok' }) };
        },
      },
    );
    await expect(cloud.transcribe('https://cdn.test/clip.ogg')).resolves.toBe('cloud ok');
    const cloudForm = cloudCalls[1].data as FormData;
    expect(cloudForm.get('model')).toBe('whisper-1');
    expect(cloudForm.get('response_format')).toBeNull();
    const cloudFile = cloudForm.get('file') as File;
    expect(cloudFile.name).toBe('audio.ogg');
    expect(cloudFile.type).toBe('audio/ogg');
  });

  it('extracts WAV for mp4 uploads and falls back to mp4 on decode failure, plus logs local service hint on network error', async () => {
    const uploadedNames: string[] = [];
    const okTranscriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'http://localhost:8000/v1',
        stt_api_key: '',
        stt_model: '',
      },
      {
        decodeMp4ToWav: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        transport: async (request) => {
          if (request.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([9, 9]).buffer };
          }
          const form = request.data as FormData;
          uploadedNames.push((form.get('file') as File).name);
          return { status: 200, text: JSON.stringify({ data: { text: 'from mp4' } }) };
        },
      },
    );
    expect(okTranscriber.enabled).toBe(true);
    await expect(okTranscriber.transcribe('https://cdn.test/video.mp4')).resolves.toBe('from mp4');
    expect(uploadedNames).toEqual(['audio.wav']);

    const fallbackNames: string[] = [];
    const fallbackTranscriber = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'local',
        stt_base_url: 'http://127.0.0.1:8000/v1',
      },
      {
        decodeMp4ToWav: async () => {
          throw new Error('decode failed');
        },
        transport: async (request) => {
          if (request.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([9, 9]).buffer };
          }
          const form = request.data as FormData;
          fallbackNames.push((form.get('file') as File).name);
          return { status: 200, text: JSON.stringify({ transcription: 'fallback mp4' }) };
        },
      },
    );
    await expect(fallbackTranscriber.transcribe('https://cdn.test/video2.mp4')).resolves.toBe(
      'fallback mp4',
    );
    expect(fallbackNames).toEqual(['audio.mp4']);

    const localLogs: string[] = [];
    const localOffline = new AudioTranscriber(
      { stt_enabled: true, stt_engine: 'local', stt_base_url: 'http://127.0.0.1:8000/v1' },
      {
        log: (m) => localLogs.push(m),
        transport: async (request) => {
          if (request.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([1]).buffer };
          }
          throw new Error('connection refused');
        },
      },
    );
    await expect(localOffline.transcribe('https://cdn.test/a.mp3')).resolves.toBe('');
    expect(localLogs.join('\n')).toContain('请检查本地 STT 服务是否已启动且端口可访问');

    const cloudLogs: string[] = [];
    const cloudOffline = new AudioTranscriber(
      {
        stt_enabled: true,
        stt_engine: 'openai',
        stt_base_url: 'https://api.openai.com/v1',
        stt_api_key: 'sk-x',
        stt_model: 'whisper-1',
      },
      {
        log: (m) => cloudLogs.push(m),
        transport: async (request) => {
          if (request.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([1]).buffer };
          }
          throw new Error('network error');
        },
      },
    );
    await expect(cloudOffline.transcribe('https://cdn.test/b.mp3')).resolves.toBe('');
    expect(cloudLogs.join('\n')).not.toContain('请检查本地 STT 服务');
  });
});

describe('speechApi local helpers', () => {
  it('classifies loopback and LAN addresses accurately via isLocalSpeechUrl', () => {
    for (const localUrl of [
      'http://127.0.0.1:8000/v1',
      'http://127.0.1.1:8080/inference',
      'http://localhost:8880/v1',
      'http://[::1]:8000/v1',
      'http://0.0.0.0:9880/tts',
      'http://whisper.local/v1',
      'http://10.0.0.8:8000/v1',
      'http://192.168.1.50:8880/v1',
      'http://172.16.0.2:8000/v1',
      'http://172.31.255.1:8000/v1',
    ]) {
      expect(isLocalSpeechUrl(localUrl)).toBe(true);
    }
    for (const remoteUrl of [
      '',
      'not-a-url',
      'https://api.openai.com/v1',
      'https://api.siliconflow.cn/v1',
      'http://172.15.0.1:8000/v1',
      'http://172.32.0.1:8000/v1',
      'https://10.example.com/v1',
      'https://192.168.example.com/v1',
    ]) {
      expect(isLocalSpeechUrl(remoteUrl)).toBe(false);
    }
  });

  it('resolves STT and TTS endpoints using URL pathname while preserving query strings', () => {
    expect(resolveSttEndpoint('http://127.0.0.1:8000')).toBe(
      'http://127.0.0.1:8000/audio/transcriptions',
    );
    expect(resolveSttEndpoint('http://127.0.0.1:8000/v1/')).toBe(
      'http://127.0.0.1:8000/v1/audio/transcriptions',
    );
    expect(resolveSttEndpoint('http://127.0.0.1:8000/v1/?api-version=1')).toBe(
      'http://127.0.0.1:8000/v1/audio/transcriptions?api-version=1',
    );
    expect(resolveSttEndpoint('http://127.0.0.1:8080/inference?response_format=json')).toBe(
      'http://127.0.0.1:8080/inference?response_format=json',
    );
    expect(resolveSttEndpoint('http://127.0.0.1:9000/asr/?output=json')).toBe(
      'http://127.0.0.1:9000/asr?output=json',
    );
    expect(resolveSttEndpoint('http://127.0.0.1:8000/v1/audio/transcriptions?foo=1')).toBe(
      'http://127.0.0.1:8000/v1/audio/transcriptions?foo=1',
    );

    expect(resolveTtsEndpoint('http://127.0.0.1:8880/v1/')).toBe(
      'http://127.0.0.1:8880/v1/audio/speech',
    );
    expect(resolveTtsEndpoint('http://127.0.0.1:8880/v1/?token=abc')).toBe(
      'http://127.0.0.1:8880/v1/audio/speech?token=abc',
    );
    expect(resolveTtsEndpoint('http://127.0.0.1:8880/v1/audio/speech/?speed=1.2')).toBe(
      'http://127.0.0.1:8880/v1/audio/speech?speed=1.2',
    );
  });

  it('infers audio upload metadata for all supported extensions and extracts Content-Type headers', () => {
    const cases: Array<[string, string, string]> = [
      ['https://cdn.test/a.wav?sig=1', 'audio.wav', 'audio/wav'],
      ['https://cdn.test/a.mp3#t=3', 'audio.mp3', 'audio/mpeg'],
      ['https://cdn.test/a.m4a', 'audio.m4a', 'audio/mp4'],
      ['https://cdn.test/a.ogg?x=1', 'audio.ogg', 'audio/ogg'],
      ['https://cdn.test/a.opus', 'audio.ogg', 'audio/ogg'],
      ['https://cdn.test/a.aac', 'audio.aac', 'audio/aac'],
      ['https://cdn.test/a.flac?dl=1', 'audio.flac', 'audio/flac'],
      ['https://cdn.test/a.webm', 'audio.webm', 'audio/webm'],
      ['https://cdn.test/a.unknown', 'audio.mp3', 'audio/mpeg'],
    ];
    for (const [url, filename, mime] of cases) {
      expect(inferAudioUploadMeta(url)).toEqual({ filename, mime });
    }

    expect(extractContentType('Server: nginx\r\nContent-Type: application/json; charset=utf-8\r\n')).toBe(
      'application/json',
    );
    expect(extractContentType({ 'Content-Type': 'Text/HTML; charset=utf-8' })).toBe('text/html');
    expect(extractContentType(undefined)).toBe('');
  });
});

describe('SpeechSynthesizer', () => {
  function makeTts(
    handler: (request: Parameters<SpeechTransport>[0]) => {
      status: number;
      text: string;
      response?: unknown;
      headers?: string | Record<string, string>;
    },
  ) {
    const calls: Array<Parameters<SpeechTransport>[0]> = [];
    const transport: SpeechTransport = async (request) => {
      calls.push(request);
      return handler(request);
    };
    return { transport, calls };
  }

  it('returns null when the engine is off or unconfigured', async () => {
    const { transport, calls } = makeTts(() => ({ status: 200, text: '' }));
    await expect(new SpeechSynthesizer({ tts_engine: 'off' }, { transport }).synthesize('hi')).resolves.toBeNull();
    await expect(
      new SpeechSynthesizer({ tts_engine: 'custom', tts_custom_url: '' }, { transport }).synthesize('hi'),
    ).resolves.toBeNull();
    await expect(new SpeechSynthesizer({}, { transport }).synthesize('   ')).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('calls OpenAI /audio/speech and caches the ArrayBuffer', async () => {
    const { transport, calls } = makeTts(() => ({
      status: 200,
      text: '',
      response: new Uint8Array([7, 8, 9]).buffer,
    }));
    const synth = new SpeechSynthesizer(
      {
        tts_engine: 'openai',
        tts_base_url: 'https://tts.test/v1/',
        tts_api_key: 'k',
        tts_model: 'tts-1',
        tts_voice: 'alloy',
      },
      { transport },
    );
    const buffer = await synth.synthesize('hello');
    expect(new Uint8Array(buffer as ArrayBuffer)).toEqual(new Uint8Array([7, 8, 9]));
    expect(calls[0].url).toBe('https://tts.test/v1/audio/speech');
    const body = JSON.parse(String(calls[0].data)) as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'tts-1', voice: 'alloy', input: 'hello' });
    await synth.synthesize('hello');
    expect(calls).toHaveLength(1);
  });

  it('supports custom TTS URLs and failure handling', async () => {
    const { transport, calls } = makeTts(() => ({
      status: 200,
      text: '',
      response: new Uint8Array([1]).buffer,
    }));
    const synth = new SpeechSynthesizer(
      { tts_engine: 'custom', tts_custom_url: 'https://my.tts/say' },
      { transport },
    );
    const customBuffer = await synth.synthesize('hi');
    expect(customBuffer).not.toBeNull();
    expect(new Uint8Array(customBuffer as ArrayBuffer)).toEqual(new Uint8Array([1]));
    expect(calls[0].url).toBe('https://my.tts/say');
    expect(JSON.parse(String(calls[0].data))).toEqual({ text: 'hi', voice: 'alloy', model: 'tts-1' });

    await expect(
      new SpeechSynthesizer(
        { tts_engine: 'custom', tts_custom_url: 'https://my.tts/fail' },
        { transport: async () => ({ status: 500, text: '' }) },
      ).synthesize('hi'),
    ).resolves.toBeNull();
  });

  it('keeps at most 16 cached buffers', async () => {
    const { transport } = makeTts(() => ({
      status: 200,
      text: '',
      response: new Uint8Array([1]).buffer,
    }));
    const synth = new SpeechSynthesizer(
      { tts_engine: 'custom', tts_custom_url: 'https://my.tts/say' },
      { transport },
    );
    for (let index = 0; index < 17; index += 1) {
      await synth.synthesize(`text-${index}`);
    }
    expect(synth.size).toBe(16);
    expect(SpeechSynthesizer.CACHE_LIMIT).toBe(16);
  });

  it('logs only status and response length for TTS failure in debug_mode without script preview, body or URL (#123)', async () => {
    const logs: string[] = [];
    const errorBytes = new TextEncoder().encode(
      JSON.stringify({ error: { message: 'model qwen-tts is unavailable' } }),
    ).buffer;
    const synth = new SpeechSynthesizer(
      {
        tts_engine: 'openai',
        tts_base_url: 'https://openrouter.ai/api/v1',
        tts_api_key: 'sk-super-secret-tts',
        tts_model: 'qwen/qwen-audio-3.1-tts-flash',
        tts_voice: 'alloy',
        debug_mode: true,
      },
      {
        transport: async () => ({ status: 400, text: '', response: errorBytes }),
        log: (msg) => logs.push(msg),
      },
    );

    await expect(synth.synthesize('Hello dubbing line')).resolves.toBeNull();
    const joined = logs.join('\n');
    expect(joined).toContain('TTS 合成失败（HTTP 400');
    expect(joined).toContain('HTTP 400');
    expect(joined).not.toContain('https://openrouter.ai/api/v1/audio/speech');
    expect(joined).not.toContain('Hello dubbing line');
    expect(joined).not.toContain('model qwen-tts is unavailable');
    expect(joined).not.toContain('sk-super-secret-tts');
  });

  it('supports local TTS without API key, rejects JSON/text HTTP 200 bodies without caching, and hints on local network failure', async () => {
    const { transport, calls } = makeTts(() => ({
      status: 200,
      text: '',
      headers: 'Content-Type: audio/mpeg\r\n',
      response: new Uint8Array([10, 20, 30]).buffer,
    }));

    // 云端 openai 缺少 api_key 时拒绝请求
    await expect(
      new SpeechSynthesizer(
        { tts_engine: 'openai', tts_base_url: 'https://api.openai.com/v1', tts_api_key: '' },
        { transport },
      ).synthesize('hi'),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(0);

    // 本地引擎免 Key，保留 query 参数
    const localSynth = new SpeechSynthesizer(
      {
        tts_engine: 'local',
        tts_base_url: 'http://127.0.0.1:8880/v1/?speed=1.0',
        tts_api_key: '',
        tts_model: 'kokoro',
        tts_voice: 'af_heart',
      },
      { transport },
    );
    const audio = await localSynth.synthesize('hello local');
    expect(new Uint8Array(audio as ArrayBuffer)).toEqual(new Uint8Array([10, 20, 30]));
    expect(calls[0].url).toBe('http://127.0.0.1:8880/v1/audio/speech?speed=1.0');
    expect(calls[0].headers.Authorization).toBeUndefined();

    // openai 引擎指向本机地址同样免 Key
    const localOpenaiSynth = new SpeechSynthesizer(
      {
        tts_engine: 'openai',
        tts_base_url: 'http://localhost:8000/v1',
        tts_api_key: '',
      },
      { transport },
    );
    await expect(localOpenaiSynth.synthesize('hello localhost')).resolves.not.toBeNull();

    // HTTP 200 但返回 JSON / text 错误页时，绝不缓存音频并输出错误日志
    for (const [contentType, payloadText] of [
      ['application/json; charset=utf-8', JSON.stringify({ error: { message: 'voice not found' } })],
      ['text/html; charset=utf-8', '<html>502 Bad Gateway</html>'],
    ] as const) {
      const logs: string[] = [];
      const badSynth = new SpeechSynthesizer(
        { tts_engine: 'local', tts_base_url: 'http://127.0.0.1:8880/v1' },
        {
          log: (m) => logs.push(m),
          transport: async () => ({
            status: 200,
            text: '',
            headers: `Content-Type: ${contentType}\r\n`,
            response: new TextEncoder().encode(payloadText).buffer,
          }),
        },
      );
      await expect(badSynth.synthesize('bad body')).resolves.toBeNull();
      expect(badSynth.size).toBe(0);
      expect(logs.join('\n')).toContain('TTS 返回非音频内容');
    }

    // 本地服务网络失败给出明确排查提示，云端失败不附加本地提示
    const localErrLogs: string[] = [];
    await expect(
      new SpeechSynthesizer(
        { tts_engine: 'local', tts_base_url: 'http://127.0.0.1:8880/v1' },
        {
          log: (m) => localErrLogs.push(m),
          transport: async () => {
            throw new Error('ECONNREFUSED');
          },
        },
      ).synthesize('hi'),
    ).resolves.toBeNull();
    expect(localErrLogs.join('\n')).toContain('请检查本地 TTS 服务是否已启动且端口可访问');

    const cloudErrLogs: string[] = [];
    await expect(
      new SpeechSynthesizer(
        { tts_engine: 'openai', tts_base_url: 'https://api.openai.com/v1', tts_api_key: 'sk-x' },
        {
          log: (m) => cloudErrLogs.push(m),
          transport: async () => {
            throw new Error('timeout');
          },
        },
      ).synthesize('hi'),
    ).resolves.toBeNull();
    expect(cloudErrLogs.join('\n')).not.toContain('请检查本地 TTS 服务');
  });

  it('exposes accurate enabled state across off/openai/local/custom engines and transcribes protocol-relative audio URLs', async () => {
    expect(new SpeechSynthesizer({ tts_engine: 'off' }).enabled).toBe(false);
    expect(
      new SpeechSynthesizer({ tts_engine: 'openai', tts_base_url: 'https://api.openai.com/v1', tts_api_key: '' })
        .enabled,
    ).toBe(false);
    expect(
      new SpeechSynthesizer({ tts_engine: 'openai', tts_base_url: 'https://api.openai.com/v1', tts_api_key: 'sk-1' })
        .enabled,
    ).toBe(true);
    expect(
      new SpeechSynthesizer({ tts_engine: 'openai', tts_base_url: 'http://127.0.0.1:8880/v1', tts_api_key: '' })
        .enabled,
    ).toBe(true);
    expect(new SpeechSynthesizer({ tts_engine: 'local', tts_base_url: 'http://127.0.0.1:8880/v1' }).enabled).toBe(true);
    expect(new SpeechSynthesizer({ tts_engine: 'local', tts_base_url: '' }).enabled).toBe(false);
    expect(new SpeechSynthesizer({ tts_engine: 'custom', tts_custom_url: 'https://tts.test/say' }).enabled).toBe(true);
    expect(new SpeechSynthesizer({ tts_engine: 'custom', tts_custom_url: '' }).enabled).toBe(false);

    const seenUrls: string[] = [];
    const transcriber = new AudioTranscriber(
      { stt_enabled: true, stt_engine: 'local', stt_base_url: 'http://127.0.0.1:8000/v1' },
      {
        transport: async (request) => {
          seenUrls.push(request.url);
          if (request.method === 'GET') {
            return { status: 200, text: '', response: new Uint8Array([1, 2, 3]).buffer };
          }
          return { status: 200, text: JSON.stringify({ text: 'ok' }) };
        },
      },
    );
    await expect(transcriber.transcribe('//birdflock.unipus.cn/audio/a.mp3#duration=1.3')).resolves.toBe('ok');
    expect(seenUrls[0]).toBe('https://birdflock.unipus.cn/audio/a.mp3');
  });
});

// --------------------------------------------------------------------------- //
// PromptBuilder · 下拉题与讨论板（B-1 / B-15 / C-21）
// --------------------------------------------------------------------------- //

describe('PromptBuilder · dropdown & discussion prompts', () => {
  it('uses the compact dropdown format when blanks carry no context', () => {
    const compact = question({
      number: 3,
      q_type: QuestionType.DROPDOWN_SELECT,
      text: 'Choose the right word for each blank.',
      banked_blanks: [
        { index: 0, options: ['alpha', 'beta'] },
        { index: 1, options: ['gamma', 'delta'] },
      ],
      banked_options: ['alpha', 'beta', 'gamma', 'delta'],
    });
    const prompt = new PromptBuilder().build([compact]);
    expect(prompt).toContain('（共 2 个空，按空号 1..2 顺序作答）');
    expect(prompt).toContain('可选选项: alpha, beta, gamma, delta');
    expect(prompt).toContain('要求：按顺序给出答案，格式：1. 答案1 2. 答案2 ...');
    // 旧实现会打印 N 行空的 `空i: `
    expect(prompt).not.toContain('空1:');
  });

  it('prints the passage, options and per-blank contexts for v2 dropdown cloze', () => {
    const cloze = question({
      number: 4,
      q_type: QuestionType.DROPDOWN_SELECT,
      text: '【全文】The quick brown fox jumps over the lazy dog.',
      banked_blanks: [
        { index: 0, context: 'The quick ___ fox.' },
        { index: 1, context: 'over the lazy ___.' },
      ],
      banked_options: ['brown', 'dog'],
    });
    const prompt = new PromptBuilder().build([cloze]);
    expect(prompt).toContain('全文: The quick brown fox jumps over the lazy dog.');
    expect(prompt).toContain('可选选项: brown, dog');
    expect(prompt).toContain('空1: The quick ___ fox.');
    expect(prompt).toContain('空2: over the lazy ___.');

    const withoutFullText = question({
      number: 5,
      q_type: QuestionType.DROPDOWN_SELECT,
      text: 'Fill these blanks from the word bank.',
      banked_blanks: [{ index: 0, context: 'Fill these ___ blanks.' }],
      banked_options: ['two'],
    });
    const fallbackPrompt = new PromptBuilder().build([withoutFullText]);
    expect(fallbackPrompt).toContain('全文: Fill these blanks from the word bank.');
  });

  it('composes a 60–90 word English discussion-board reply prompt', () => {
    const discussion = question({
      number: 6,
      q_type: QuestionType.DISCUSSION_BOARD,
      text: 'Should students use AI tools while studying?',
    });
    const prompt = new PromptBuilder().build([discussion]);
    expect(prompt).toContain('【讨论题】Should students use AI tools while studying?');
    expect(prompt).toContain('60-90 词');
    expect(prompt).toContain('直接输出正文');
    expect(prompt).toContain('不要标题、不要编号、不要解释');
  });
});

// --------------------------------------------------------------------------- //
// issue #92：小数 / 数字开头 / 时间格式填空解析与清洗防截断
// --------------------------------------------------------------------------- //

describe('issue #92 · numeric/decimal/time answers preservation', () => {
  const issue92Values = [
    'illegal parking',
    'crowds',
    '14.5 million',
    '24 million',
    'pay utility bills',
    '99 percent',
    '9.6 million',
  ];

  it('splits spaced and unspaced multiline numeric lists and preserves normalized listening blanks', () => {
    const spaced =
      '1. illegal parking\n2. crowds\n3. 14.5 million\n4. 24 million\n5. pay utility bills\n6. 99%\n7. 9.6 million';
    const expectedAi = [
      'illegal parking',
      'crowds',
      '14.5 million',
      '24 million',
      'pay utility bills',
      '99%',
      '9.6 million',
    ];
    expect(splitNumberedAnswers(spaced, 7)).toEqual(expectedAi);
    expect(parseBankedAnswer(spaced, 7).map((ans) => normalizeListeningBlankAnswer({}, ans))).toEqual(
      expectedAi,
    );

    const unspaced = issue92Values.map((v, i) => `${i + 1}.${v}`).join('\n');
    expect(splitNumberedAnswers(unspaced, 7)).toEqual(issue92Values);
    expect(parseBankedAnswer(unspaced, 7).map((ans) => normalizeListeningBlankAnswer({}, ans))).toEqual(
      issue92Values,
    );

    // 不带编号的纯小数多行不能误判为连续编号列表
    expect(splitNumberedAnswers('1.5 meters\n2.5 meters', 2)).toEqual([]);
    expect(parseBankedAnswer('1.5 meters\n2.5 meters', 2)).toEqual(['1.5 meters', '2.5 meters']);
  });

  it('preserves leading decimals and times across cleaners, extractors, and numbered maps', () => {
    for (const raw of ['14.5 million', '9.6 million', '0.75', '9:30 a.m.', '16:9']) {
      expect(cleanExtractedAnswer(raw)).toBe(raw);
      expect(cleanDirectTextAnswer(raw)).toBe(raw);
    }

    expect(cleanExtractedAnswer('1. 14.5 million')).toBe('14.5 million');
    expect(cleanExtractedAnswer('Blank 3: 9.6 million')).toBe('9.6 million');
    expect(cleanExtractedAnswer('3) 24 million')).toBe('24 million');
    expect(cleanExtractedAnswer('3、9:30 a.m.')).toBe('9:30 a.m.');

    const mixed = '1. 14.5 million 2. 9:30 a.m. 3. 9.6 million';
    expect(extractAnswerByNumber(mixed, 1)).toBe('14.5 million');
    expect(extractAnswerByNumber(mixed, 2)).toBe('9:30 a.m.');
    expect(extractAnswerByNumber(mixed, 3)).toBe('9.6 million');

    expect(parseNumberedMap('1. 14.5 million 2. 9:30 am 3. 9.6 million')).toEqual(
      new Map([
        [1, '14.5 million'],
        [2, '9:30 am'],
        [3, '9.6 million'],
      ]),
    );
    expect(parseNumberedMap('14.5 million\n9:30 am')).toEqual(
      new Map([
        [1, '14.5 million'],
        [2, '9:30 am'],
      ]),
    );
  });
});
