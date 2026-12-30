import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DEFAULT_SELECTED,
  DEMO_TILES,
  DEMO_UNITS,
  type ActivityState,
  type ApiStatus,
  type DemoUnit,
  type DemoTileState,
  type LogEntry,
  type LogLevel,
  type SkipRecordMode,
  type TaskKind,
  type TaskStatusFilter,
  type ToastState,
  type WorkbenchTab,
} from './demoData';
import { site } from '../../data/siteData';

export interface VisibleUnit extends DemoUnit {
  tasks: DemoTileState[];
  selectedCount: number;
  doneCount: number;
}

export type LogFilter = 'all' | 'success' | 'warning' | 'error' | 'debug';

export interface DemoSettings {
  maxTokens: number;
  temperature: number;
  screenshot: boolean;
  targetAccuracy: string;
  answerApiCache: boolean;
  answerApiHost: string;
  answerApiSecret: string;
  answerApiOpenId: string;
  answerApiTimeout: number;
  scoreThreshold: number;
  recordScoreThreshold: number;
  videoPlaybackRate: number;
  sttEnabled: boolean;
  sttEngine: string;
  sttBaseUrl: string;
  sttApiKey: string;
  sttModel: string;
  sttTencentAppId: string;
  sttTencentSecretId: string;
  sttTencentSecretKey: string;
  sttTencentEngineType: string;
  ttsEngine: string;
  ttsBaseUrl: string;
  ttsApiKey: string;
  ttsModel: string;
  ttsVoice: string;
  ttsCustomUrl: string;
  debugMode: boolean;
}

function formatLogTime(date = new Date()) {
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatStudyClock(totalSeconds: number) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

function createInitialLogs(): LogEntry[] {
  return [
    {
      id: 1,
      time: formatLogTime(),
      level: 'info',
      message: `UnipusAI-Helper ${site.version} 工作台已就绪`,
    },
  ];
}

function fallbackCopy(text: string) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.setAttribute('readonly', '');
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  document.body.removeChild(textarea);
}

const isFinished = (status: string) => status === 'done';

export function useWorkbenchDemo() {
  const [workMode, setWorkMode] = useState<'solve' | 'study'>('solve');
  const [studyMinutes, setStudyMinutes] = useState(30);
  const [studyMinutesDraft, setStudyMinutesDraft] = useState('30');
  const [studyMuteMedia, setStudyMuteMedia] = useState(true);
  const [studySubmitAfter, setStudySubmitAfter] = useState(false);
  const [studyRunning, setStudyRunning] = useState(false);
  const [studyPaused, setStudyPaused] = useState(false);
  const [studyCurrentOnly, setStudyCurrentOnly] = useState(false);
  const [studyResumeElapsed, setStudyResumeElapsed] = useState<number | null>(null);
  const studyPausedRef = useRef(false);
  const studyIndexRef = useRef(0);
  const studyTimerRef = useRef<number | null>(null);
  const [tasks, setTasks] = useState<DemoTileState[]>(() =>
    DEMO_TILES.map(({ initialStatus, initialScore, ...task }) => ({
      ...task,
      status: initialStatus,
      ...(typeof initialScore === 'number' ? { score: initialScore } : {}),
    })),
  );
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(DEFAULT_SELECTED),
  );
  const [tab, setTab] = useState<WorkbenchTab>('tasks');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>('all');
  const [excludeUngraded, setExcludeUngraded] = useState(false);
  const [collapsedUnits, setCollapsedUnits] = useState<Set<string>>(
    () => new Set(),
  );

  const [logs, setLogs] = useState<LogEntry[]>(createInitialLogs);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const logIdRef = useRef(2);

  const [running, setRunning] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityState | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.deepseek.com');
  const [apiProvider, setApiProvider] = useState('deepseek');
  const [apiKey, setApiKey] = useState('sk-unipus-sandbox-demo-key');
  const [apiModel, setApiModel] = useState('deepseek-chat');
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiStatus, setApiStatus] = useState<ApiStatus>('idle');
  const [modelsFetched, setModelsFetched] = useState(false);
  const [settings, setSettings] = useState<DemoSettings>({
    maxTokens: 2048,
    temperature: 0.7,
    screenshot: false,
    targetAccuracy: '100',
    answerApiCache: true,
    answerApiHost: '',
    answerApiSecret: '',
    answerApiOpenId: '',
    answerApiTimeout: 30,
    scoreThreshold: 60,
    recordScoreThreshold: 60,
    videoPlaybackRate: 1,
    sttEnabled: false,
    sttEngine: 'openai',
    sttBaseUrl: '',
    sttApiKey: '',
    sttModel: 'whisper-1',
    sttTencentAppId: '',
    sttTencentSecretId: '',
    sttTencentSecretKey: '',
    sttTencentEngineType: '16k_en',
    ttsEngine: 'off',
    ttsBaseUrl: '',
    ttsApiKey: '',
    ttsModel: 'tts-1',
    ttsVoice: 'alloy',
    ttsCustomUrl: '',
    debugMode: false,
  });
  const [answerApiEnabled, setAnswerApiEnabled] = useState(true);
  const [autoSubmit, setAutoSubmit] = useState(true);
  const [vocabRecord, setVocabRecord] = useState(true);
  const [skipRecordMode, setSkipRecordMode] =
    useState<SkipRecordMode>('off');

  const runTokenRef = useRef(0);
  const runningRef = useRef(false);
  const activeTaskRef = useRef<string | null>(null);
  const timersRef = useRef<Set<number>>(new Set());
  const toastIdRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const testTimerRef = useRef<number | null>(null);

  const showToast = useCallback(
    (message: string, tone: ToastState['tone'] = 'default') => {
      const id = ++toastIdRef.current;
      setToast({ id, message, tone });
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => {
        setToast((current) => (current?.id === id ? null : current));
      }, 2500);
    },
    [],
  );

  const appendLog = useCallback(
    (message: string, level: LogLevel = 'info') => {
      const id = ++logIdRef.current;
      setLogs((current) => [
        ...current,
        { id, time: formatLogTime(), level, message },
      ]);
    },
    [],
  );

  const sleep = useCallback(
    (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          timersRef.current.delete(timer);
          resolve();
        }, ms);
        timersRef.current.add(timer);
      }),
    [],
  );

  useEffect(() => {
    return () => {
      runTokenRef.current += 1;
      for (const timer of timersRef.current) {
        window.clearTimeout(timer);
      }
      timersRef.current.clear();
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (testTimerRef.current) window.clearTimeout(testTimerRef.current);
      if (studyTimerRef.current) window.clearInterval(studyTimerRef.current);
    };
  }, []);

  const pendingCount = useMemo(
    () => tasks.filter((task) => !isFinished(task.status)).length,
    [tasks],
  );
  const doneCount = useMemo(
    () => tasks.filter((task) => isFinished(task.status)).length,
    [tasks],
  );

  const studyPreview = useMemo(() => {
    if (selected.size === 0) {
      return tasks.length
        ? '还没选择题目，可一键全选后开始学习时长'
        : '先扫描课程目录，再选择要挂时长的题目';
    }
    const picked = tasks.filter((task) => selected.has(task.id));
    const compulsoryPicked = picked.filter((task) => task.compulsory);
    const skippedElective =
      compulsoryPicked.length > 0 ? picked.length - compulsoryPicked.length : 0;
    const allElective = picked.length > 0 && compulsoryPicked.length === 0;
    const effectiveCount =
      compulsoryPicked.length > 0 ? compulsoryPicked.length : picked.length;

    const totalSeconds = studyMinutes * 60;
    const maxSegmentSeconds = 12 * 60;
    let selectedForPlan = effectiveCount;
    if (selectedForPlan > 1 && totalSeconds / selectedForPlan < 45) {
      selectedForPlan = Math.max(1, Math.floor(totalSeconds / 45));
    }
    let segmentCount = selectedForPlan;
    if (selectedForPlan > 0 && totalSeconds / selectedForPlan > maxSegmentSeconds) {
      const rounds = Math.min(
        Math.ceil(totalSeconds / (selectedForPlan * maxSegmentSeconds)),
        Math.max(1, Math.floor(200 / selectedForPlan)),
      );
      segmentCount *= rounds;
    }
    const perSegment = Math.max(1, Math.round(totalSeconds / Math.max(1, segmentCount)));
    const minutes = Math.floor(perSegment / 60);
    const seconds = perSegment % 60;
    const estimate = minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
    let base: string;
    if (segmentCount > effectiveCount) {
      base = `时长较长，将分 ${Math.round(segmentCount / selectedForPlan)} 轮轮播（每段约 ${estimate}）`;
    } else if (segmentCount < effectiveCount) {
      base = `题目较多，将均匀抽取 ${selectedForPlan} 题（每题约 ${estimate}）`;
    } else {
      base = `已选 ${effectiveCount} 题 · 每题约 ${estimate}（自然波动）`;
    }
    const extras: string[] = [];
    if (skippedElective > 0) extras.push(`已跳过 ${skippedElective} 项非必修`);
    if (allElective) extras.push('均为非必修，平台可能不计入时长');
    if (studySubmitAfter) extras.push('挂满后自动作答提交');
    return extras.length ? `${base} · ${extras.join(' · ')}` : base;
  }, [selected, studyMinutes, studySubmitAfter, tasks]);

  const visibleUnits = useMemo<VisibleUnit[]>(() => {
    const needle = query.trim().toLowerCase();
    return DEMO_UNITS.map((unit) => {
      const unitMatches =
        needle.length > 0 &&
        (`${unit.title} ${unit.subtitle}`.toLowerCase().includes(needle));
      const unitTasks = tasks.filter((task) => {
        if (task.unitId !== unit.id) return false;
        if (excludeUngraded && !task.scored) return false;
        if (statusFilter === 'pending' && isFinished(task.status)) return false;
        if (statusFilter !== 'all' && statusFilter !== 'pending' && task.status !== statusFilter) return false;
        if (!needle || unitMatches) return true;
        return `${task.title} ${task.subtitle}`
          .toLowerCase()
          .includes(needle);
      });
      return {
        ...unit,
        tasks: unitTasks,
        selectedCount: unitTasks.filter((task) => selected.has(task.id)).length,
        doneCount: unitTasks.filter((task) => isFinished(task.status)).length,
      };
    }).filter((unit) => unit.tasks.length > 0);
  }, [tasks, query, excludeUngraded, selected, statusFilter]);

  const toggleTask = useCallback(
    (id: string) => {
      if (runningRef.current) return;
      if (excludeUngraded) {
        const target = tasks.find((task) => task.id === id);
        if (target && !target.scored) return;
      }
      setSelected((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [excludeUngraded, tasks],
  );

  const toggleUnit = useCallback(
    (unitId: string) => {
      if (runningRef.current) return;
      const selectable = visibleUnits.find((unit) => unit.id === unitId)?.tasks ?? [];
      if (selectable.length === 0) return;
      setSelected((current) => {
        const next = new Set(current);
        const allSelected = selectable.every((task) => next.has(task.id));
        for (const task of selectable) {
          if (allSelected) next.delete(task.id);
          else next.add(task.id);
        }
        return next;
      });
    },
    [visibleUnits],
  );

  const selectAll = useCallback(() => {
    if (runningRef.current) return;
    setSelected(
      new Set(
        visibleUnits
          .flatMap((unit) => unit.tasks)
          .map((task) => task.id),
      ),
    );
  }, [visibleUnits]);

  const selectIncompleteCompulsory = useCallback(() => {
    if (runningRef.current) return;
    setSelected(
      new Set(
        visibleUnits
          .flatMap((unit) => unit.tasks)
          .filter(
            (task) =>
              task.compulsory &&
              !isFinished(task.status),
          )
          .map((task) => task.id),
      ),
    );
  }, [visibleUnits]);

  const selectRequired = useCallback(() => {
    if (runningRef.current) return;
    setSelected(
      new Set(
        visibleUnits
          .flatMap((unit) => unit.tasks)
          .filter((task) => task.compulsory)
          .map((task) => task.id),
      ),
    );
  }, [visibleUnits]);

  const selectTasks = (mode: 'all' | 'required' | 'pending' | 'none') => {
    if (mode === 'all') return selectAll();
    if (mode === 'required') return selectRequired();
    if (mode === 'pending') return selectIncompleteCompulsory();
    clearSelection();
  };

  const clearSelection = useCallback(() => {
    if (runningRef.current) return;
    setSelected(new Set());
  }, []);

  const toggleExcludeUngraded = useCallback(() => {
    if (runningRef.current) return;
    const next = !excludeUngraded;
    setExcludeUngraded(next);
    if (next) {
      const ungraded = new Set(
        tasks.filter((task) => !task.scored).map((task) => task.id),
      );
      setSelected((current) => {
        const cleaned = new Set(
          [...current].filter((id) => !ungraded.has(id)),
        );
        return cleaned;
      });
      showToast('已排除不计分任务', 'default');
    } else {
      showToast('已恢复显示不计分任务', 'default');
    }
  }, [excludeUngraded, tasks, showToast]);

  const toggleUnitCollapsed = useCallback((unitId: string) => {
    setCollapsedUnits((current) => {
      const next = new Set(current);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  }, []);

  const scanAll = useCallback(() => {
    if (runningRef.current) return;
    const targets = tasks.filter(
      (task) =>
        task.compulsory &&
        !isFinished(task.status) &&
        (!excludeUngraded || task.scored),
    );
    setSelected(new Set(targets.map((task) => task.id)));
    appendLog(
      `扫描完成：${DEMO_UNITS.length} 个单元 / ${tasks.length} 个任务 · 已勾选 ${targets.length} 项未完成必修`,
      'success',
    );
    showToast(`扫描完成 · 已勾选 ${targets.length} 项未完成必修`, 'success');
  }, [appendLog, excludeUngraded, showToast, tasks]);

  const scanUnit = useCallback(() => {
    if (runningRef.current) return;
    const unit = DEMO_UNITS[0];
    const targets = tasks.filter(
      (task) =>
        task.unitId === unit.id &&
        task.compulsory &&
        !isFinished(task.status) &&
        (!excludeUngraded || task.scored),
    );
    setSelected(new Set(targets.map((task) => task.id)));
    appendLog(
      `扫描完成：${unit.title} ${unit.subtitle} · 已勾选 ${targets.length} 项未完成必修`,
      'success',
    );
    showToast(
      `已扫描 ${unit.title} · 勾选 ${targets.length} 项未完成必修`,
      'success',
    );
  }, [appendLog, excludeUngraded, showToast, tasks]);

  const startRun = async (mode: 'batch' | 'current') => {
    if (runningRef.current) return;

    const currentTask = tasks.find((task) => !isFinished(task.status));
    const queue = (
      mode === 'batch'
        ? tasks.filter((task) => selected.has(task.id))
        : currentTask
          ? [currentTask]
          : []
    ).map((task) => task.id);

    if (queue.length === 0) {
      showToast(
        mode === 'batch'
          ? '请先勾选需要处理的任务'
          : '当前页任务均已完成',
        mode === 'batch' ? 'error' : 'success',
      );
      return;
    }

    const queueTasks = queue
      .map((id) => tasks.find((task) => task.id === id))
      .filter((task): task is DemoTileState => Boolean(task));

    if (queueTasks.length === 0) return;

    const token = ++runTokenRef.current;
    const alive = () => token === runTokenRef.current;

    runningRef.current = true;
    setRunning(true);
    setActiveTaskId(null);
    activeTaskRef.current = null;
    setTab('logs');
    setActivity({
      title:
        mode === 'batch'
          ? `正在准备勾选队列（${queueTasks.length} 项）`
          : '正在准备当前页任务',
      progress: 0,
      total: queueTasks.length,
    });

    const firstId = ++logIdRef.current;
    setLogs([
      {
        id: firstId,
        time: formatLogTime(),
        level: 'info',
        message:
          mode === 'batch'
            ? `开始处理勾选队列（共 ${queueTasks.length} 项）...`
            : `开始处理当前页：${queueTasks[0].title}...`,
      },
    ]);

    await sleep(260);
    if (!alive()) return;

    for (let index = 0; index < queueTasks.length; index += 1) {
      const task = queueTasks[index];
      if (!alive()) return;

      activeTaskRef.current = task.id;
      setActiveTaskId(task.id);
      setActivity({
        title: `正在处理：${task.title}`,
        progress: index,
        total: queueTasks.length,
      });
      setTasks((current) =>
        current.map((entry) =>
          entry.id === task.id
            ? { ...entry, status: 'doing' }
            : entry,
        ),
      );

      appendLog(`开始处理：${task.title}`, 'info');
      if (settings.debugMode) {
        appendLog('通过 FrameBridge 向内容 iframe 下发作答任务', 'debug');
      }
      await sleep(260);
      if (!alive()) return;

      const kind: TaskKind = task.kind;
      const score = kind === 'speaking' ? 92 : 100;
      if (kind === 'speaking') {
        if (settings.debugMode) {
          appendLog('[子页面] 录音题缺少样音，准备调用 AI 写稿与 TTS 合成', 'debug');
        }
        appendLog('录音来源：AI 写稿 + TTS，时长 12.4 秒', 'info');
        await sleep(260);
        if (!alive()) return;
        appendLog(`录音评分：${score} 分`, 'info');
      } else {
        if (settings.debugMode) {
          appendLog('[子页面] 官方答案已就绪（命中缓存）：1 个大题 / 10 个小题', 'debug');
          appendLog('[子页面] 官方答案接口已就绪：course-v3:demo/u1g1（1 个大题）', 'debug');
        }
        appendLog('已获取官方答案（1 个大题）', 'info');
        await sleep(220);
        if (!alive()) return;
        appendLog('使用官方答案作答（10 题）', 'info');
      }
      await sleep(280);
      if (!alive()) return;

      appendLog(`已完成：${task.title}，得分 ${score}`, 'success');

      setTasks((current) =>
        current.map((entry) =>
          entry.id === task.id
            ? { ...entry, status: 'done', score }
            : entry,
        ),
      );
      setSelected((current) => {
        const next = new Set(current);
        next.delete(task.id);
        return next;
      });
      setActivity({
        title: `已完成：${task.title}`,
        progress: index + 1,
        total: queueTasks.length,
      });
      await sleep(180);
      if (!alive()) return;
    }

    activeTaskRef.current = null;
    setActiveTaskId(null);
    setActivity({
      title: '处理完成 · 正在返回任务页',
      progress: queueTasks.length,
      total: queueTasks.length,
    });
    appendLog(
      `全部 ${queueTasks.length} 项任务已完成 · 0.8 秒后自动返回任务页`,
      'success',
    );
    runningRef.current = false;
    setRunning(false);

    await sleep(800);
    if (!alive()) return;
    setTab('tasks');
    setActivity(null);
    appendLog('已返回任务页，等待下一次操作', 'info');
    appendLog('本次运行结束 · 日志可导出为脱敏文本', 'success');
    appendLog('日志已写入本地会话', 'info');
    showToast(
      mode === 'batch'
        ? '批量处理完成 · 已返回任务页'
        : '当前页处理完成 · 已返回任务页',
      'success',
    );
  };

  const startStudy = (currentPage = false, resume = false) => {
    if (runningRef.current) return;
    const requestedMinutes = Number(studyMinutesDraft);
    if (!resume && (!Number.isFinite(requestedMinutes) || requestedMinutes <= 0)) {
      showToast('请填写有效的学习时长', 'error');
      return;
    }
    const picked = currentPage
      ? [tasks.find((task) => task.status !== 'done')].filter(
          (task): task is DemoTileState => Boolean(task),
        )
      : tasks.filter((task) => selected.has(task.id));
    if (picked.length === 0) {
      showToast('请先勾选学习任务', 'error');
      return;
    }
    const compulsoryPicked = picked.filter((task) => task.compulsory);
    const skippedElective =
      !currentPage && compulsoryPicked.length > 0
        ? picked.length - compulsoryPicked.length
        : 0;
    const allElective = !currentPage && compulsoryPicked.length === 0;
    const queue =
      !currentPage && compulsoryPicked.length > 0 ? compulsoryPicked : picked;
    runningRef.current = true;
    setRunning(true);
    setStudyRunning(true);
    setStudyCurrentOnly(currentPage);
    setStudyPaused(false);
    studyPausedRef.current = false;
    setStudyResumeElapsed(null);
    studyIndexRef.current = 0;
    if (resume && studyResumeElapsed !== null) {
      studyIndexRef.current = studyResumeElapsed;
    }
    setTab('logs');
    setActivity({ title: `学习时长 · ${studyMinutes} 分钟`, progress: 0, total: 3, countLabel: `00:00 / ${formatStudyClock(studyMinutes * 60)}` });
    if (skippedElective > 0) {
      appendLog(
        `已自动跳过 ${skippedElective} 项非必修任务（平台仅对必修任务计入学习时长）`,
        'info',
      );
    } else if (allElective) {
      appendLog(
        `提醒：所选 ${queue.length} 项任务均为非必修，平台可能不计入学习时长`,
        'warning',
      );
    }
    appendLog(
      `${resume ? '继续上次学习' : currentPage ? '开始学习时长（仅挂当前页）' : '开始学习时长计划'}：共 ${studyMinutes} 分钟，${queue.length} 段${studySubmitAfter ? '，挂满后自动作答提交' : ''}`,
      'info',
    );
    studyTimerRef.current = window.setInterval(() => {
      if (studyPausedRef.current) return;
      studyIndexRef.current += 1;
      const task = queue[(studyIndexRef.current - 1) % queue.length];
      const totalSeconds = studyMinutes * 60;
      const elapsedSeconds = Math.round((totalSeconds * Math.min(studyIndexRef.current, 3)) / 3);
      const segmentSeconds = Math.ceil(totalSeconds / queue.length);
      const segmentOffset = elapsedSeconds % segmentSeconds;
      const remainingSeconds = segmentOffset === 0 ? segmentSeconds : segmentSeconds - segmentOffset;
      setActivity({
        title: `正在停留：${task.title}`,
        progress: Math.min(studyIndexRef.current, 3),
        total: 3,
        countLabel: `${formatStudyClock(elapsedSeconds)} / ${formatStudyClock(totalSeconds)} · 本题剩 ${formatStudyClock(remainingSeconds)} · ${Math.min(studyIndexRef.current, 3)}/3`,
      });
      if (studySubmitAfter) {
        appendLog(`本题停留完成，开始作答并提交：${task.title}`, 'info');
        const score = task.kind === 'speaking' ? 92 : 100;
        setTasks((current) =>
          current.map((entry) =>
            entry.id === task.id ? { ...entry, status: 'done', score } : entry,
          ),
        );
        appendLog(`已完成：${task.title}，得分 ${score}`, 'success');
      } else {
        appendLog(`本题停留完成：${task.title}`, 'success');
      }
      if (studyIndexRef.current >= 3) {
        if (studyTimerRef.current) window.clearInterval(studyTimerRef.current);
        studyTimerRef.current = null;
        runningRef.current = false;
        setRunning(false);
        setStudyRunning(false);
        setStudyResumeElapsed(null);
        setActivity(null);
        appendLog('学习时长演示已结束', 'success');
        showToast('学习时长演示完成', 'success');
      }
    }, 1200);
  };

  const toggleStudyPause = () => {
    const paused = !studyPausedRef.current;
    studyPausedRef.current = paused;
    setStudyPaused(paused);
    setActivity((current) => current ? { ...current, paused } : current);
    appendLog(paused ? '学习计时已暂停' : '学习计时已继续', 'info');
  };

  const skipStudyTask = () => {
    studyIndexRef.current += 1;
    appendLog('已跳过当前题目 · 学习时间已重新分配', 'warning');
  };

  const runBatch = () => {
    void startRun('batch');
  };

  const runCurrentPage = () => {
    void startRun('current');
  };

  const runStudyCurrentPage = () => {
    startStudy(true);
  };

  const selectStudyMinutes = (minutes: number) => {
    const value = Math.min(1440, Math.max(1, Math.round(minutes)));
    setStudyMinutes(value);
    setStudyMinutesDraft(String(value));
  };

  const updateStudyMinutesDraft = (raw: string) => {
    setStudyMinutesDraft(raw);
    const value = Number(raw);
    if (raw.trim() && Number.isFinite(value) && value > 0) {
      setStudyMinutes(Math.min(1440, Math.max(1, Math.round(value))));
    }
  };

  const normalizeStudyMinutesDraft = () => {
    const value = Number(studyMinutesDraft);
    if (!Number.isFinite(value) || value <= 0) {
      setStudyMinutesDraft(String(studyMinutes));
      return;
    }
    selectStudyMinutes(value);
  };

  const resumeStudy = () => startStudy(studyCurrentOnly, true);

  const clearStudyResume = () => setStudyResumeElapsed(null);

  const stopRun = useCallback(() => {
    if (!runningRef.current) return;
    if (studyTimerRef.current) window.clearInterval(studyTimerRef.current);
    studyTimerRef.current = null;
    const activeId = activeTaskRef.current;
    runTokenRef.current += 1;
    runningRef.current = false;
    setRunning(false);
    if (studyRunning && studyIndexRef.current > 0) {
      setStudyResumeElapsed(studyIndexRef.current);
    }
    setStudyRunning(false);
    setStudyPaused(false);
    studyPausedRef.current = false;
    setActiveTaskId(null);
    activeTaskRef.current = null;
    setActivity(null);
    if (activeId) {
      setTasks((current) =>
        current.map((task) =>
          task.id === activeId && task.status === 'doing'
            ? { ...task, status: 'todo' }
            : task,
        ),
      );
    }
    appendLog(
      `已停止处理 · 剩余 ${selected.size} 项保留勾选，可随时断点续跑`,
      'warning',
    );
    showToast('已停止处理 · 剩余勾选已保留', 'default');
  }, [appendLog, selected.size, showToast, studyRunning]);

  const copyLogs = async () => {
    if (logs.length === 0) {
      showToast('暂无日志可复制', 'error');
      return;
    }
    const text = logs
      .map((entry) => `[${entry.time}] ${entry.message}`)
      .join('\n');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        fallbackCopy(text);
      }
      showToast('日志已复制到剪贴板', 'success');
    } catch {
      try {
        fallbackCopy(text);
        showToast('日志已复制到剪贴板', 'success');
      } catch {
        showToast('复制失败，请手动选择日志', 'error');
      }
    }
  };

  const clearLogs = () => {
    setLogs([]);
    showToast('日志已清空', 'default');
  };

  const exportLogs = () => {
    if (logs.length === 0) {
      showToast('暂无日志可导出', 'error');
      return;
    }
    const text = logs
      .map((entry) => `[${entry.time}] ${entry.message}`)
      .join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'unipus-ai-helper.log';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    showToast('日志已导出 · unipus-ai-helper.log', 'success');
  };

  const exportStructure = () => {
    const snapshot = JSON.stringify({
      exported_at: new Date().toISOString(),
      page: { url: site.demoCourseUrl, player: 'course-v3', redacted: true },
      units: DEMO_UNITS.map((unit) => ({
        title: unit.title,
        subtitle: unit.subtitle,
        tasks: tasks
          .filter((task) => task.unitId === unit.id)
          .map((task) => ({
            title: task.title,
            compulsory: task.compulsory,
            scored: task.scored,
            status: task.status,
          })),
      })),
    });
    appendLog(
      `已生成脱敏页面结构快照 unipus-page-structure.json · ${(
        snapshot.length / 1024
      ).toFixed(1)} KB`,
      'success',
    );
    showToast('已生成脱敏 unipus-page-structure.json 预览', 'success');
  };

  const testApi = () => {
    if (apiStatus === 'testing') return;
    setApiStatus('testing');
    setModelsFetched(false);
    if (testTimerRef.current) window.clearTimeout(testTimerRef.current);
    testTimerRef.current = window.setTimeout(() => {
      setApiStatus('ok');
    }, 1050);
  };

  const fetchModels = () => {
    setModelsFetched(false);
    setApiStatus('testing');
    if (testTimerRef.current) window.clearTimeout(testTimerRef.current);
    testTimerRef.current = window.setTimeout(() => {
      setModelsFetched(true);
      setApiStatus('ok');
    }, 750);
  };

  const updateSetting = <Key extends keyof DemoSettings>(key: Key, value: DemoSettings[Key]) => {
    setSettings((current) => ({ ...current, [key]: value }));
  };

  const updateApiProvider = (provider: string) => {
    setApiProvider(provider);
    const baseUrls: Record<string, string> = {
      deepseek: 'https://api.deepseek.com/v1',
      openai: 'https://api.openai.com/v1',
      openrouter: 'https://openrouter.ai/api/v1',
      aliyun: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      siliconflow: 'https://api.siliconflow.cn/v1',
    };
    if (provider === 'custom') {
      setApiBaseUrl('');
      setApiKey('');
      setApiModel('');
      setModelsFetched(false);
    } else if (baseUrls[provider] && apiBaseUrl !== baseUrls[provider]) {
      setApiBaseUrl(baseUrls[provider]);
      setApiKey('');
      setApiModel('');
      setModelsFetched(false);
    }
    setApiStatus('idle');
  };

  const applySttPreset = (preset: string) => {
    const presets: Record<string, Partial<DemoSettings>> = {
      cloud_tencent: { sttEnabled: true, sttEngine: 'tencent', sttTencentEngineType: '16k_en' },
      cloud_siliconflow: { sttEnabled: true, sttEngine: 'openai', sttBaseUrl: 'https://api.siliconflow.cn/v1', sttModel: 'FunAudioLLM/SenseVoiceSmall' },
      cloud_openai: { sttEnabled: true, sttEngine: 'openai', sttBaseUrl: 'https://api.openai.com/v1', sttModel: 'gpt-4o-mini-transcribe' },
      cloud_groq: { sttEnabled: true, sttEngine: 'openai', sttBaseUrl: 'https://api.groq.com/openai/v1', sttModel: 'whisper-large-v3-turbo' },
      cloud_custom: { sttEnabled: true, sttEngine: 'openai', sttBaseUrl: '', sttModel: 'whisper-1' },
      local_whisper: { sttEnabled: true, sttEngine: 'local', sttBaseUrl: 'http://127.0.0.1:8000/v1', sttApiKey: '', sttModel: 'whisper-1' },
      local_whisper_cpp: { sttEnabled: true, sttEngine: 'local', sttBaseUrl: 'http://127.0.0.1:8080/inference', sttApiKey: '', sttModel: '' },
      off: { sttEnabled: false },
    };
    const patch = presets[preset];
    if (patch) {
      setSettings((current) => ({
        ...current,
        ...patch,
        ...(patch.sttBaseUrl !== undefined && patch.sttBaseUrl !== current.sttBaseUrl
          ? { sttApiKey: '' }
          : {}),
      }));
    }
  };

  const applyTtsPreset = (preset: string) => {
    const presets: Record<string, Partial<DemoSettings>> = {
      cloud_openai: { ttsEngine: 'openai', ttsBaseUrl: 'https://api.openai.com/v1', ttsModel: 'gpt-4o-mini-tts', ttsVoice: 'coral' },
      cloud_siliconflow: { ttsEngine: 'openai', ttsBaseUrl: 'https://api.siliconflow.cn/v1', ttsModel: 'FunAudioLLM/CosyVoice2-0.5B', ttsVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex' },
      cloud_openai_custom: { ttsEngine: 'openai', ttsBaseUrl: '', ttsModel: 'tts-1', ttsVoice: 'alloy' },
      cloud_custom: { ttsEngine: 'custom' },
      local_openai: { ttsEngine: 'local', ttsBaseUrl: 'http://127.0.0.1:8000/v1', ttsApiKey: '', ttsModel: 'tts-1', ttsVoice: 'alloy' },
      local_kokoro: { ttsEngine: 'local', ttsBaseUrl: 'http://127.0.0.1:8880/v1', ttsApiKey: '', ttsModel: 'kokoro', ttsVoice: 'af_heart' },
      off: { ttsEngine: 'off' },
    };
    const patch = presets[preset];
    if (patch) {
      setSettings((current) => ({
        ...current,
        ...patch,
        ...(patch.ttsBaseUrl !== undefined && patch.ttsBaseUrl !== current.ttsBaseUrl
          ? { ttsApiKey: '' }
          : {}),
      }));
    }
  };

  const saveConfig = () => {
    showToast('演示配置已保存', 'success');
  };

  const exportConfig = () => {
    const blob = new Blob(
      [JSON.stringify({ apiBaseUrl, apiKey, apiModel, settings }, null, 2)],
      { type: 'application/json;charset=utf-8' },
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'unipus-ai-helper-demo-config.json';
    anchor.click();
    URL.revokeObjectURL(url);
    showToast('演示配置已导出', 'success');
  };

  const importConfig = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.apiBaseUrl === 'string') setApiBaseUrl(parsed.apiBaseUrl);
      if (typeof parsed.apiKey === 'string') setApiKey(parsed.apiKey);
      if (typeof parsed.apiModel === 'string') setApiModel(parsed.apiModel);
      if (parsed.settings && typeof parsed.settings === 'object') {
        setSettings((current) => ({ ...current, ...parsed.settings as Partial<DemoSettings> }));
      }
      showToast('配置已载入演示工作台', 'success');
      return true;
    } catch {
      showToast('配置 JSON 格式无效', 'error');
      return false;
    }
  };

  const resetDemoConfig = () => {
    setApiProvider('deepseek');
    setApiBaseUrl('https://api.deepseek.com');
    setApiKey('sk-unipus-sandbox-demo-key');
    setApiModel('deepseek-chat');
    setSettings({
      maxTokens: 2048,
      temperature: 0.7,
      screenshot: false,
      targetAccuracy: '100',
      answerApiCache: true,
      answerApiHost: '',
      answerApiSecret: '',
      answerApiOpenId: '',
      answerApiTimeout: 30,
      scoreThreshold: 60,
      recordScoreThreshold: 60,
      videoPlaybackRate: 1,
      sttEnabled: false,
      sttEngine: 'openai',
      sttBaseUrl: '',
      sttApiKey: '',
      sttModel: 'whisper-1',
      sttTencentAppId: '',
      sttTencentSecretId: '',
      sttTencentSecretKey: '',
      sttTencentEngineType: '16k_en',
      ttsEngine: 'off',
      ttsBaseUrl: '',
      ttsApiKey: '',
      ttsModel: 'tts-1',
      ttsVoice: 'alloy',
      ttsCustomUrl: '',
      debugMode: false,
    });
    showToast('演示配置已恢复默认', 'success');
  };

  const resetApiStatus = useCallback(() => {
    if (testTimerRef.current) {
      window.clearTimeout(testTimerRef.current);
      testTimerRef.current = null;
    }
    setApiStatus('idle');
  }, []);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return logs;
    if (logFilter === 'success') {
      return logs.filter((entry) => entry.level === 'success');
    }
    return logs.filter((entry) => entry.level === logFilter);
  }, [logFilter, logs]);

  return {
    workMode,
    setWorkMode,
    studyMinutes,
    studyMinutesDraft,
    selectStudyMinutes,
    updateStudyMinutesDraft,
    normalizeStudyMinutesDraft,
    studyPreview,
    studyMuteMedia,
    setStudyMuteMedia,
    studySubmitAfter,
    setStudySubmitAfter,
    startStudy,
    studyRunning,
    studyCurrentOnly,
    studyPaused,
    studyResumeElapsed,
    resumeStudy,
    clearStudyResume,
    toggleStudyPause,
    skipStudyTask,
    runStudyCurrentPage,
    tasks,
    selected,
    selectedCount: selected.size,
    pendingCount,
    doneCount,
    visibleUnits,
    tab,
    setTab,
    query,
    setQuery,
    statusFilter,
    setStatusFilter,
    excludeUngraded,
    toggleExcludeUngraded,
    collapsedUnits,
    toggleUnitCollapsed,
    toggleTask,
    toggleUnit,
    selectAll,
    selectIncompleteCompulsory,
    selectRequired,
    selectTasks,
    clearSelection,
    scanAll,
    scanUnit,
    running,
    activeTaskId,
    activity,
    runBatch,
    runCurrentPage,
    stopRun,
    logs,
    filteredLogs,
    logFilter,
    setLogFilter,
    copyLogs,
    exportLogs,
    clearLogs,
    exportStructure,
    toast,
    showToast,
    apiBaseUrl,
    setApiBaseUrl,
    apiProvider,
    updateApiProvider,
    applySttPreset,
    applyTtsPreset,
    apiKey,
    setApiKey,
    apiModel,
    setApiModel,
    showApiKey,
    setShowApiKey,
    apiStatus,
    testApi,
    fetchModels,
    modelsFetched,
    settings,
    updateSetting,
    resetApiStatus,
    answerApiEnabled,
    setAnswerApiEnabled,
    autoSubmit,
    setAutoSubmit,
    vocabRecord,
    setVocabRecord,
    skipRecordMode,
    setSkipRecordMode,
    saveConfig,
    exportConfig,
    importConfig,
    resetDemoConfig,
  } as const;
}

export type WorkbenchDemo = ReturnType<typeof useWorkbenchDemo>;
