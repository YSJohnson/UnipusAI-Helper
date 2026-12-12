/**
 * `unipus_helper/record_skip.py` 的 1:1 移植：三档录音/跟读跳过策略。
 */

import type { Question, RecordItem, SkipRecordMode } from '../types/models';
import { questionTypeName } from '../types/models';

export const SKIP_RECORD_MODES: readonly SkipRecordMode[] = ['off', 'follow_aloud', 'all'];

export const SKIP_RECORD_LABELS: Record<SkipRecordMode, string> = {
  off: '不跳过（正常作答）',
  follow_aloud: '仅跳过跟读与朗读',
  all: '跳过全部录音题（含自由口语）',
};

/** 非法值直接抛错（与 Python 一致），避免静默改变用户策略。 */
export function normalizeSkipRecordMode(raw: unknown): SkipRecordMode {
  if (raw === null || raw === undefined) return 'off';
  if (typeof raw === 'boolean') return raw ? 'all' : 'off';
  const value = String(raw).trim().toLowerCase();
  if (!value) return 'off';
  if ((SKIP_RECORD_MODES as readonly string[]).includes(value)) {
    return value as SkipRecordMode;
  }
  throw new Error('skip_record_mode 必须是 off、follow_aloud 或 all');
}

export function isRecordQuestion(question: Question | null | undefined): boolean {
  const name = questionTypeName(question);
  return name === 'RECORD' || name === 'ORAL_ALOUD';
}

function asRecordItem(item: unknown): RecordItem {
  return item && typeof item === 'object' ? (item as RecordItem) : {};
}

function recordItemsOf(question: Question | null | undefined): RecordItem[] {
  const items = question?.record_items;
  return Array.isArray(items) ? items : [];
}

/**
 * 判定「跟读/朗读」还是「自由口语」。判定顺序即优先级，不能调换。
 */
export function isFollowAloudQuestion(question: Question | null | undefined): boolean {
  const name = questionTypeName(question);
  if (name === 'ORAL_ALOUD') return true;
  if (name !== 'RECORD') return false;

  const items = recordItemsOf(question);
  if (items.length === 0) return false;

  const first = asRecordItem(items[0]);
  if (first.vocab || first.role_play) return true;
  if (question?.speaking_intent) return question.speaking_intent === 'read';

  const groupType = String(first.group_type ?? '').trim();
  if (groupType === 'vocabulary_group') return true;
  if (groupType === 'oral_personal_state_group') {
    // 有音频 = 跟读；无音频 = 自由口语
    return items.some((item) => String(asRecordItem(item).url ?? '').trim() !== '');
  }

  const needsScript = question?.needs_speech_script;
  if (typeof needsScript === 'boolean') return !needsScript;

  // 兜底：所有 item 都「url 或 text 至少有一个非空」→ 跟读；任一全空 → 自由口语
  return !items.some(
    (item) =>
      !String(asRecordItem(item).url ?? '').trim() &&
      !String(asRecordItem(item).text ?? '').trim(),
  );
}

export function shouldSkipRecordQuestion(
  question: Question | null | undefined,
  mode: unknown,
): boolean {
  const normalized = normalizeSkipRecordMode(mode);
  if (normalized === 'off' || !isRecordQuestion(question)) return false;
  if (normalized === 'all') return true;
  return isFollowAloudQuestion(question);
}

/**
 * v3 快速通道：不解析题目，仅凭 group_type 决定。
 * 返回 `null` 表示「不确定，交给逐题判定」。
 */
export function shouldSkipPublishGroupFast(
  groupType: string | null | undefined,
  mode: unknown,
): boolean | null {
  const normalized = normalizeSkipRecordMode(mode);
  if (normalized === 'off') return false;
  if (normalized === 'all') return true;
  if (String(groupType ?? '').trim() === 'vocabulary_group') return true;
  return null;
}
