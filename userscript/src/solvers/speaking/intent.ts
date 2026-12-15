import type { Question } from '../../types/models';
import { cleanSpeechScript } from '../../core/answerParser';

export function speakingIntent(directions: string): Question['speaking_intent'] {
  const text = directions.replace(/\s+/g, ' ');
  const read = /\b(?:listen (?:and|then) repeat|(?:repeat|read) after|repeat the|read(?: [^.!?]{1,60})? aloud|imitate|shadow the|practice (?:the )?pronunciation)\b|跟读|朗读|模仿发音/i.test(text);
  const answer = /\b(?:answer (?:the |these |each |following )*(?:questions?|prompts?)|respond to|talk (?:about|on)|(?:express|give|share) your (?:opinions?|views?|ideas?|experiences?|thoughts?)|retell|describe (?:a|an|the|your|this)|introduce yourself|in your own words)\b|回答问题|用自己的话|谈谈|复述|看图说话|表达观点/i.test(text);
  if (answer && read) return 'unknown';
  return answer ? 'answer' : read ? 'read' : undefined;
}

/** 只读录音时限，准备倒计时和材料播放时长不是回答时间。 */
export function recordingLimit(root: Element, directions: string): number | undefined {
  for (const timer of root.querySelectorAll('.count-down-time, [class*="i-record-count-down_title-wrapper"]')) {
    const clock = /(?:录音时长|作答时长|^\s*)\s*[:：]?\s*(\d{1,2}):([0-5]\d)/.exec(timer.textContent ?? '');
    const seconds = clock && Number(clock[1]) * 60 + Number(clock[2]);
    if (seconds) return seconds;
  }
  const match = /(?:no more than|up to|within|at most|limited to|(?:speak|talk|record) for|不超过|限时|录音时长)\s*[:：]?\s*(one|two|three|\d+(?:\.\d+)?)\s*(minutes?|mins?|seconds?|secs?|分钟|秒)/i.exec(directions) ??
    /\b(one|two|three|\d+(?:\.\d+)?)\s*(minutes?|mins?|seconds?|secs?)\s+to\s+(?:speak|talk|record)\b/i.exec(directions);
  if (!match) return undefined;
  const amount = Number(match[1]) || ['one', 'two', 'three'].indexOf(match[1].toLowerCase()) + 1;
  return amount * (/^m|分钟/i.test(match[2]) ? 60 : 1) || undefined;
}

export function scriptTarget(limit: number | undefined, target = 89): number {
  return limit ? Math.max(1, Math.min(target, Math.floor(limit * 0.85), limit - 3)) : target;
}

export function answerScript(raw: string, stem: string): string {
  const script = cleanSpeechScript(raw);
  const words = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  return words(script) && words(script) !== words(stem) ? script : '';
}

export function parseSpeakingDecision(raw: string, stem: string) {
  try {
    const result = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    if (result?.mode === 'read') return { mode: 'read' as const, script: '' };
    if (result?.mode === 'answer' && typeof result.script === 'string') {
      const script = answerScript(result.script, stem);
      if (script) return { mode: 'answer' as const, script };
    }
  } catch {
    // 无法判断时保留未完成，不能把模型回复当台词。
  }
  return null;
}
