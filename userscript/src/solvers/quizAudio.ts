/**
 * 试卷题组听力音频直链提取与有界等待转写逻辑。
 * DOM `<audio>` 与播放器同源、优先于 React `questionConfig.json.material` 对象存储直链。
 */

export interface QuizAudioUrlGroups {
  dom: string[];
  material: string[];
}

export interface QuizAudioTranscriberLike {
  enabled?: boolean;
  transcribe?(audioUrl: string, language?: string, signal?: AbortSignal): Promise<string>;
}

export interface QuizAudioAiClientLike {
  addAudioTranscriptIfNew?(text: string): unknown;
}

export interface QuizAudioTranscribeDeps {
  transcriber: QuizAudioTranscriberLike | null | undefined;
  aiClient: QuizAudioAiClientLike | null | undefined;
  transcribedMediaUrls: Set<string>;
  log: (message: string, level?: 'info' | 'warning' | 'error' | 'success') => void;
  sleepFn: (ms: number) => Promise<void>;
  shouldStop: (signal?: AbortSignal) => boolean;
  isInlineWordAudio: (element: Element | null | undefined) => boolean;
  attrOf: (element: Element | null | undefined, name: string) => string;
  maxWaitMs?: number;
  pollIntervalMs?: number;
}

/** 试卷听力音频直链：同时从 DOM `<audio>` 与 React `questionConfig.json.material` 的 `insert-audio` 提取。 */
export function extractQuizGroupAudioUrlGroups(
  groupEl: Element,
  options: {
    isInlineWordAudio: (element: Element | null | undefined) => boolean;
    attrOf: (element: Element | null | undefined, name: string) => string;
  },
): QuizAudioUrlGroups {
  const urls = new Set<string>();
  const material = new Set<string>();
  for (const audio of Array.from(groupEl.querySelectorAll('audio[src]'))) {
    if (options.isInlineWordAudio(audio)) continue;
    const src = options.attrOf(audio, 'src');
    if (src) urls.add(src.split('#')[0]);
  }
  const collect = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 24) return;
    if (Array.isArray(node)) {
      for (const item of node) collect(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.type === 'insert-audio') {
      const mf = obj.mediaFile as Record<string, unknown> | undefined;
      const u =
        (mf && typeof mf.fileUrl === 'string' ? mf.fileUrl : '') ||
        (typeof obj.fileUrl === 'string' ? obj.fileUrl : '') ||
        (typeof obj.url === 'string' ? obj.url : '');
      if (/^https?:\/\//i.test(u)) material.add(u.split('#')[0]);
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') collect(val, depth + 1);
    }
  };
  const seeds = groupEl.hasAttribute?.('data-question-id')
    ? [groupEl]
    : Array.from(groupEl.querySelectorAll('[data-question-id]')).slice(0, 3);
  for (const s of seeds.length ? seeds : [groupEl]) {
    const fk = Object.keys(s).find((k) => k.startsWith('__reactFiber'));
    let f = fk
      ? ((s as unknown as Record<string, unknown>)[fk] as {
          memoizedProps?: Record<string, unknown>;
          return?: unknown;
        } | null)
      : null;
    for (let depth = 0; f && depth < 14; depth += 1) {
      const qc = f.memoizedProps?.questionConfig as Record<string, unknown> | undefined;
      const j = qc && typeof qc === 'object' ? (qc.json ?? qc) : undefined;
      const mat = j && typeof j === 'object' ? (j as Record<string, unknown>).material : undefined;
      if (mat) {
        let parsed: unknown = mat;
        if (typeof mat === 'string') {
          try {
            parsed = JSON.parse(mat);
          } catch {
            parsed = null;
          }
        }
        collect(parsed);
      }
      f = (f.return ?? null) as typeof f;
    }
  }
  return { dom: [...urls], material: [...material] };
}

/**
 * 转写试卷组听力材料并注入 AI 上下文；返回 false 表示用户已停止。
 *
 * 试卷播放器的 `<audio>` 常晚于选项挂载：先（有界）等待 DOM 直链 —— 它与播放器同源、在脚本已授权的域名内；
 * React material 里的对象存储直链可能不在授权域名内（GM 请求会被拦），仅在始终等不到 DOM 直链时兜底。
 */
export async function transcribeQuizGroupAudio(
  groupEl: Element,
  deps: QuizAudioTranscribeDeps,
  signal?: AbortSignal,
): Promise<boolean> {
  const tr = deps.transcriber;
  if (!tr || tr.enabled === false || typeof tr.transcribe !== 'function') {
    deps.log('   未配置语音转写，试卷听力材料无法转写', 'warning');
    return true;
  }
  const fresh = (url: string): boolean => Boolean(url) && !deps.transcribedMediaUrls.has(url);
  const maxWaitMs = deps.maxWaitMs ?? 5000;
  const pollIntervalMs = deps.pollIntervalMs ?? 250;
  const extractOpts = { isInlineWordAudio: deps.isInlineWordAudio, attrOf: deps.attrOf };

  let groups = extractQuizGroupAudioUrlGroups(groupEl, extractOpts);
  let waitedMs = 0;
  while (
    !groups.dom.some(fresh) &&
    groups.material.some(fresh) &&
    !deps.shouldStop(signal) &&
    waitedMs < maxWaitMs
  ) {
    await deps.sleepFn(pollIntervalMs);
    waitedMs += pollIntervalMs;
    groups = extractQuizGroupAudioUrlGroups(groupEl, extractOpts);
  }
  if (deps.shouldStop(signal)) return false;

  const attempts = [
    ...groups.dom.filter(fresh).map((url) => ({ url, fallback: false })),
    ...groups.material.filter(fresh).map((url) => ({ url, fallback: true })),
  ];
  let succeeded = false;
  for (const attempt of attempts) {
    if (deps.shouldStop(signal)) return false;
    // DOM 直链已成功就不再去碰 material 里的对象存储地址
    if (attempt.fallback && succeeded) break;
    deps.log('   正在转写试卷音频材料（读取音频地址）...');
    const transcript = await tr.transcribe(attempt.url, 'en', signal);
    const cleanText = String(transcript ?? '').trim();
    if (cleanText) {
      succeeded = true;
      deps.transcribedMediaUrls.add(attempt.url);
      deps.aiClient?.addAudioTranscriptIfNew?.(cleanText);
      deps.log(`   试卷音频转写完成（${cleanText.length} 字），已加入 AI 上下文`);
    } else {
      deps.log('   试卷音频转写为空，尝试继续作答', 'warning');
    }
  }
  return true;
}
