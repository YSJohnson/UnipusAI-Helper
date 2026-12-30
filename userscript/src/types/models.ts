/**
 * 核心数据模型：与 Python 侧 `UnipusAI_Helper.py` / `unipus_helper/*` 的字段语义保持一致。
 *
 * 命名说明：这里刻意沿用 Python 侧的 snake_case 字段名（`q_type`、`banked_options`、
 * `l1_title` …），因为大量纯逻辑函数是按这些字段逐行移植的，保持一致可以避免
 * 移植时的字段映射错误；油猴 UI 层可以在自己的视图模型里再做 camelCase 转换。
 */

/** 22 种 Python 题型 + `CHECKLIST`（Python 里是独立策略而不是 QuestionType）。 */
export enum QuestionType {
  SINGLE_CHOICE = 'SINGLE_CHOICE',
  MULTIPLE_CHOICE = 'MULTIPLE_CHOICE',
  TRUE_FALSE = 'TRUE_FALSE',
  LISTENING_CHOICE = 'LISTENING_CHOICE',
  VIDEO_CHOICE = 'VIDEO_CHOICE',
  VOCABULARY_TEST = 'VOCABULARY_TEST',
  FILL_IN = 'FILL_IN',
  BANKED_CLOZE = 'BANKED_CLOZE',
  LISTENING_FILL_IN = 'LISTENING_FILL_IN',
  DROPDOWN_SELECT = 'DROPDOWN_SELECT',
  MATCHING = 'MATCHING',
  PARAGRAPH_MATCH = 'PARAGRAPH_MATCH',
  SORTING = 'SORTING',
  LINK_MATCH = 'LINK_MATCH',
  TEXT = 'TEXT',
  MY_VOICE_TEXT = 'MY_VOICE_TEXT',
  DISCUSSION_BOARD = 'DISCUSSION_BOARD',
  SELF_CHECK = 'SELF_CHECK',
  CHECKLIST = 'CHECKLIST',
  VIDEO = 'VIDEO',
  AUDIO = 'AUDIO',
  RECORD = 'RECORD',
  ORAL_ALOUD = 'ORAL_ALOUD',
  VOCABULARY_FLASHCARD = 'VOCABULARY_FLASHCARD',
  /** 量表评分 / 滑块自我评估（`pc-question-evaluation`），无需 AI 与官方答案。 */
  EVALUATION = 'EVALUATION',
}

/** 题型名（兼容 `q_type` 为枚举值、字符串或 { name } 对象三种形态）。 */
export function questionTypeName(question: unknown): string {
  if (!question || typeof question !== 'object') return '';
  const raw = (question as { q_type?: unknown }).q_type;
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && raw !== null) {
    const name = (raw as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return String(raw);
}

export function isQuestionType(question: unknown, ...types: QuestionType[]): boolean {
  const name = questionTypeName(question);
  return types.some((type) => type === name);
}

export interface OptionItem {
  letter: string;
  text: string;
  element?: Element | null;
  is_selected?: boolean;
}

export interface BlankItem {
  index?: number;
  /** 题干已给出的前缀（如 `im`），答案需要剥掉。 */
  hint?: string;
  /** 空位附近上下文（可能含 HTML，展示前会清标签）。 */
  context?: string;
  left_context?: string;
  right_context?: string;
  /** 下拉题每个空各自的候选。 */
  options?: string[];
  /** 匹配题的陈述文本。 */
  statement?: string;
  /** 听力填表题的整句。 */
  sentence?: string;
  /** 听力填表题的行标题。 */
  label?: string;
  /** Vocabulary 页里以给定前缀开头的候选词。 */
  candidates?: string[];
  [key: string]: unknown;
}

export interface LinkItem {
  id?: string;
  /** React Flow `data-handlepos`：right = 提示，left = 选项。 */
  side: 'left' | 'right' | string;
  text: string;
  [key: string]: unknown;
}

export interface RecordItem {
  url?: string;
  text?: string;
  src?: string;
  name?: string;
  prompt?: string;
  lines?: string[];
  context?: string;
  word_bank?: string;
  vocab?: boolean;
  role_play?: boolean;
  group_type?: string;
  duration?: number;
  [key: string]: unknown;
}

export interface Question {
  number: number;
  text: string;
  q_type: QuestionType | string;
  element?: Element | null;
  options?: OptionItem[];
  inputs?: unknown[];
  banked_options?: string[];
  banked_blanks?: BlankItem[];
  directions?: string;
  group?: Element | null;
  needs_upload?: boolean;
  blank_count?: number;
  record_items?: RecordItem[];
  link_items?: LinkItem[];
  is_evaluation?: boolean;
  speaking_intent?: 'answer' | 'read' | 'unknown';
  needs_speech_script?: boolean;
  /** Python 侧是 property；TS 侧允许显式覆盖（不填时按 blank_count/inputs 推导）。 */
  answer_count?: number;
}

/** `Question.answer_count` 的 Python 语义：`blank_count or len(inputs)`。 */
export function questionAnswerCount(question: Question | null | undefined): number {
  if (!question) return 0;
  if (typeof question.answer_count === 'number' && Number.isFinite(question.answer_count)) {
    return Math.trunc(question.answer_count);
  }
  const blankCount = typeof question.blank_count === 'number' ? question.blank_count : 0;
  if (blankCount) return Math.trunc(blankCount);
  return Array.isArray(question.inputs) ? question.inputs.length : 0;
}

/** 词库为空时为 false；短语（含空格或长度 > 15）占比 > 0.3。 */
export function isPhraseMode(question: Question | null | undefined): boolean {
  const options = question?.banked_options ?? [];
  if (!options.length) return false;
  const phrases = options.filter((opt) => {
    const text = String(opt ?? '').trim();
    return text.includes(' ') || text.length > 15;
  }).length;
  return phrases / options.length > 0.3;
}

export type TaskStatus = 'doing' | 'todo' | 'done' | 'unknown';
export type TaskOutcome =
  | 'done'
  | 'skipped'
  | 'skipped_record'
  | 'skipped_no_ai'
  | 'skipped_no_tts'
  | 'skipped_no_answer'
  /** 附件上传题等明确不在适配范围内的题型：跳过，不记失败。 */
  | 'skipped_unsupported'
  /** 已提交并停留在解析视图：既不需作答也不应重做。 */
  | 'already_done'
  | 'rejected'
  | 'rate_limited'
  | 'error'
  | 'pending';

export interface CatalogTask {
  /** 面板内稳定 id（`task-<index>`）。 */
  id?: string;
  l1_idx: number;
  l2_idx: number;
  l1_title: string;
  l2_title: string;
  display: string;
  is_l2: boolean;
  is_compulsory: boolean;
  unit_label?: string;
  unit_is_preview?: boolean;
  section: string;
  status: TaskStatus;
  status_text?: string;
  _element?: Element | null;
  _unit_idx?: number;
  _unit_id?: string;
  _section_title?: string;
  _name_occurrence?: number;
  _directory_url?: string;
  is_scored?: boolean | null;
  score?: number | null;
  progress?: number | null;
  /** 单元允许学习的开始时间戳（ms，`null` 表示无开始限制）。 */
  study_start_time?: number | null;
  /** 单元允许学习的截止时间戳（ms，`null` 表示无截止限制）。 */
  study_end_time?: number | null;
  /** 是否超出学习日期（`true` 已截止或未开放，`false` 在期内/无限制，`null` 未知）。 */
  is_out_of_study_date?: boolean | null;
  score_abnormal?: boolean;
  unit_name?: string;
  skip_reason?: string;
  session_score?: number | null;
}

export interface UnitInfo {
  unit_id: string;
  index?: number;
  label?: string;
  display?: string;
  is_preview?: boolean;
  element?: Element | null;
  tree?: GradingNode[];
}

export interface GradingNode {
  nodeId?: string;
  role?: string;
  name?: string;
  caption?: string;
  scoreTaskFlag?: boolean;
  score?: number;
  finishProgress?: number;
  taskQuesTotalScore?: number;
  children?: GradingNode[];
  [key: string]: unknown;
}

export interface UnitGradingResult {
  unit_id: string;
  tree: GradingNode[];
}

export interface UnitStudyWindow {
  unit_id: string;
  study_start_time: number | null;
  study_end_time: number | null;
}

export interface GradingRecord {
  scored: boolean | null;
  score: number | null;
  progress: number | null;
}

export type SkipRecordMode = 'off' | 'follow_aloud' | 'all';
export type SttEngine = 'openai' | 'local' | 'tencent';
export type TtsEngine = 'openai' | 'local' | 'custom' | 'off';

export interface UserConfig {
  api_key: string;
  base_url: string;
  model: string;
  max_tokens: number;
  temperature: number;
  record_score_threshold: number;
  score_threshold: number;
  target_accuracy: number | string;
  skip_record_mode: SkipRecordMode;
  token_full: string;
  debug_mode: boolean;
  screenshot: boolean;
  answer_api_enabled: boolean;
  answer_api_cache: boolean;
  answer_api_host: string;
  answer_api_secret: string;
  answer_api_open_id: string;
  answer_api_timeout: number;

  // 浏览器原生增强字段（Python 侧无对应项）
  stt_enabled: boolean;
  stt_engine: SttEngine;
  stt_base_url: string;
  stt_api_key: string;
  stt_model: string;
  stt_tencent_app_id: string;
  stt_tencent_secret_id: string;
  stt_tencent_secret_key: string;
  stt_tencent_engine_type: string;
  tts_engine: TtsEngine;
  tts_base_url: string;
  tts_api_key: string;
  tts_model: string;
  tts_voice: string;
  tts_custom_url: string;
  auto_submit: boolean;
  video_playback_rate: number;
  exclude_ungraded: boolean;
  /** 扫描 / 批量 / 学习时长时排除超出学习日期（已截止或未开放）的任务。 */
  exclude_out_of_date: boolean;
  /** 词汇跟读题是否逐词录音；关闭时直接翻到最后一词（不录音）。 */
  vocab_record_enabled: boolean;
}

export type LogLevel = 'debug' | 'info' | 'success' | 'warning' | 'error';

export interface LogEntry {
  id: number;
  /** `HH:MM:SS`。 */
  time: string;
  /** `YYYY-MM-DD`（可选，用于导出日志展示完整时间戳）。 */
  date?: string;
  message: string;
  level: LogLevel;
}

export type WorkbenchOperation = 'scan' | 'scan_unit' | 'run' | 'quick' | 'restart' | null;

export interface RunSessionState {
  ready: boolean;
  status: string;
  operation: WorkbenchOperation;
  error: string;
  completed: number;
  total: number;
  stop_requested: boolean;
  started_at: number | null;
  finished_at: number | null;
  /** 当前批次内每个任务的最终去向。 */
  outcomes: Record<string, TaskOutcome>;
}

export interface PanelLayoutState {
  collapsed: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 当前激活的页签（logs / tasks / settings / api …）。 */
  tab: string;
  visible: boolean;
}

export interface AnswerItem {
  id?: number | string;
  quesId?: string;
  content?: string;
  /** 双层编码：字符串里的 JSON，小题答案在 `children[].answers`。 */
  answer?: string | Record<string, unknown> | null;
  analysis?: string;
  [key: string]: unknown;
}

export const ANSWER_API_ITEM_KINDS = new Set([
  'choice',
  'true_false',
  'fill',
  'dropdown',
  'sorting',
  'link_match',
  'text',
]);
