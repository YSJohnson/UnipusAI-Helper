/**
 * v3（ipublish）易变类名集中配置（对齐桌面端 `PublishV3Selectors`）。
 *
 * 统一按「多选择器顺序尝试」使用：优先 data-* / ARIA / 稳定语义后缀，
 * 不使用带构建哈希前缀的完整类名；换教材或播放器小版本时只改这里。
 */

export const V3_GROUP_CONTAINERS: readonly string[] = [
  '[data-ipublish-question-group-type]',
  '[class*="i-question_i-question-container"]',
];

export const V3_CHOICE_ROWS: readonly string[] = [
  '[class*="strongListView"]',
  '[role="radio"]',
  '[role="checkbox"]',
  '[class*="choiceItem"]',
];

export const V3_CHOICE_LETTERS: readonly string[] = [
  '[class*="strongItem"]',
  '[class*="optionLabel"]',
  '[class*="option-letter"]',
];

/** 判断题选项：原生选项节点优先，其次 ARIA radio / button 回退。 */
export const V3_TRUE_FALSE_OPTIONS: readonly string[] = [
  '[data-option-value]',
  '[class*="answer_option"]',
  'div[class*="answer_option"]',
  '[role="radio"]',
  'button[class*="option"]',
  'button',
];

export const V3_BLANK_NODES: readonly string[] = [
  'span[data-dig-empty-id]',
  '[data-dig-empty-id]',
  '[data-dig-empty]',
];

export const V3_FILL_INPUTS: readonly string[] = [
  'input[class*="answer_answerInput"]',
  'input[class*="answerInput"]',
  'input[type="text"]',
];

export const V3_BANK_CHIPS: readonly string[] = [
  '[data-option-value][draggable="true"]',
  '[data-option-value]',
];

export const V3_DROPDOWN_TRIGGERS: readonly string[] = [
  '[class*="selectTrigger"]',
  '[class*="digEmptySelectView"]',
  '[role="combobox"]',
  '[class*="select"]',
  'select',
];

export const V3_DROPDOWN_POPUP: readonly string[] = [
  '[class*="digEmptySelectView_dropdownContent"]',
  '[class*="digEmptySelectView_dropdown"]',
  '[role="listbox"]',
  '[class*="dropdown"]',
];

export const V3_DROPDOWN_OPTIONS: readonly string[] = [
  '[class*="optionItem"]',
  '[role="option"]',
  '[class*="option"]',
  'li',
];

export const V3_RECORD_BUTTONS: readonly string[] = [
  '[class*="i-record_record-wave-wrapper"]',
  '[class*="result_re-record-wrapper"]',
  '[class*="i-oral-reply_oral-base-re-record-wrapper"]',
  '.record-icon.button-record',
  '.button-record',
];

export const V3_SAMPLE_AUDIOS: readonly string[] = [
  '[class*="answer_sample-audio-wrapper"] audio',
  '[class*="q-oral-vocabulary-content_media"] audio',
];

export const V3_SORT_ROWS: readonly string[] = [
  '[data-optionid][data-index]',
  '[data-option-id][data-index]',
];

export const V3_SORT_HANDLES: readonly string[] = [
  '[class*="q-drag_dragBox"]',
  '[class*="dragBox"]',
  '[class*="drag-handle"]',
  '[draggable="true"]',
];

export const V3_SORT_MOVE_BUTTONS: readonly string[] = [
  'button',
  '[role="button"]',
  '[class*="move"]',
  '[class*="arrow"]',
  '[data-ipark-icon]',
];

export const V3_SORT_UP_TOKENS: readonly string[] = [
  '上移',
  'moveup',
  'move-up',
  'arrowup',
  'arrow-up',
  'chevron-up',
];

export const V3_SORT_DOWN_TOKENS: readonly string[] = [
  '下移',
  'movedown',
  'move-down',
  'arrowdown',
  'arrow-down',
  'chevron-down',
];

export const V3_EVALUATION_RADIOS: readonly string[] = [
  '[role="radio"][aria-posinset]',
  '[role="radio"]',
  '[aria-posinset]',
  'input[type="radio"]',
];

export const V3_FEATURE_NODES: readonly string[] = [
  '[class*="strongListView"]',
  '[role="radio"]',
  '[role="checkbox"]',
  '[data-option-value]',
  '[data-dig-empty-id]',
  '[data-optionid][data-index]',
  'input',
  'textarea',
  'select',
  'button',
];

export const V3_REJECTION_CANDIDATES: readonly string[] = [
  '.ant-message-notice-content',
  '.ant-message-notice',
  '.ant-modal-confirm',
  '[class*="toast"]',
  '[role="alert"]',
];

/** 按顺序尝试选择器，返回第一个有命中的元素列表。 */
export function firstSelectorGroup(
  root: ParentNode | null | undefined,
  selectors: readonly string[],
  query: (selector: string) => Element[],
): Element[] {
  if (!root) return [];
  for (const selector of selectors) {
    try {
      const items = query(selector);
      if (items.length) return items;
    } catch {
      // 忽略非法选择器
    }
  }
  return [];
}
