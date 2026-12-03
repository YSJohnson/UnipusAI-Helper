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
  type ToastState,
  type WorkbenchTab,
} from './demoData';
import { site } from '../../data/siteData';

export interface VisibleUnit extends DemoUnit {
  tasks: DemoTileState[];
  selectedCount: number;
  doneCount: number;
}

export type LogFilter = 'all' | 'success' | 'warning';

function formatLogTime(date = new Date()) {
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function createInitialLogs(): LogEntry[] {
  const now = Date.now();
  return [
    {
      id: 1,
      time: formatLogTime(new Date(now)),
      level: 'info',
      message: '磨砂工作台已就绪 · Shadow DOM 隔离生效',
    },
    {
      id: 2,
      time: formatLogTime(new Date(now + 800)),
      level: 'success',
      message: '双代播放器桥接通道已建立（course-v2 / course-v3）',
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
  const [excludeUngraded, setExcludeUngraded] = useState(false);
  const [collapsedUnits, setCollapsedUnits] = useState<Set<string>>(
    () => new Set(),
  );

  const [logs, setLogs] = useState<LogEntry[]>(createInitialLogs);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const logIdRef = useRef(3);

  const [running, setRunning] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityState | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.deepseek.com');
  const [apiKey, setApiKey] = useState('sk-unipus-sandbox-demo-key');
  const [apiModel, setApiModel] = useState('deepseek-chat');
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiStatus, setApiStatus] = useState<ApiStatus>('idle');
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

  const visibleUnits = useMemo<VisibleUnit[]>(() => {
    const needle = query.trim().toLowerCase();
    return DEMO_UNITS.map((unit) => {
      const unitMatches =
        needle.length > 0 &&
        (`${unit.title} ${unit.subtitle}`.toLowerCase().includes(needle));
      const unitTasks = tasks.filter((task) => {
        if (task.unitId !== unit.id) return false;
        if (excludeUngraded && !task.scored) return false;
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
  }, [tasks, query, excludeUngraded, selected]);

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
      const selectable = tasks.filter(
        (task) =>
          task.unitId === unitId && (!excludeUngraded || task.scored),
      );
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
    [excludeUngraded, tasks],
  );

  const selectAll = useCallback(() => {
    if (runningRef.current) return;
    setSelected(
      new Set(
        tasks
          .filter((task) => !excludeUngraded || task.scored)
          .map((task) => task.id),
      ),
    );
  }, [excludeUngraded, tasks]);

  const selectIncompleteCompulsory = useCallback(() => {
    if (runningRef.current) return;
    setSelected(
      new Set(
        tasks
          .filter(
            (task) =>
              task.compulsory &&
              !isFinished(task.status) &&
              (!excludeUngraded || task.scored),
          )
          .map((task) => task.id),
      ),
    );
  }, [excludeUngraded, tasks]);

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
      await sleep(270);
      if (!alive()) return;

      appendLog(
        '页面就绪：v2 播放器 / ipub course-v3 子框架已桥接',
        'info',
      );
      await sleep(260);
      if (!alive()) return;

      appendLog(
        '官方答案已就绪（命中缓存）：1 个大题 / 10 个小题',
        'success',
      );
      await sleep(240);
      if (!alive()) return;

      appendLog('官方答案命中本页，跳过转写与 AI', 'info');
      await sleep(220);
      if (!alive()) return;

      const kind: TaskKind = task.kind;
      const score = kind === 'speaking' ? 92 : 100;
      appendLog(
        kind === 'speaking'
          ? '虚拟麦克风已注入原声 MediaStream，口语评测通过 · 得分 92'
          : '提交按钮已消失，提交完成 · 得分 100',
        kind === 'speaking' ? 'debug' : 'success',
      );
      await sleep(300);
      if (!alive()) return;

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

  const runBatch = () => {
    void startRun('batch');
  };

  const runCurrentPage = () => {
    void startRun('current');
  };

  const stopRun = useCallback(() => {
    if (!runningRef.current) return;
    const activeId = activeTaskRef.current;
    runTokenRef.current += 1;
    runningRef.current = false;
    setRunning(false);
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
  }, [appendLog, selected.size, showToast]);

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
    if (testTimerRef.current) window.clearTimeout(testTimerRef.current);
    testTimerRef.current = window.setTimeout(() => {
      setApiStatus('ok');
    }, 1050);
  };

  const saveConfig = () => {
    showToast('配置已保存至 GM 存储', 'success');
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
    return logs.filter(
      (entry) =>
        entry.level === 'warning' || entry.level === 'error',
    );
  }, [logFilter, logs]);

  return {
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
    excludeUngraded,
    toggleExcludeUngraded,
    collapsedUnits,
    toggleUnitCollapsed,
    toggleTask,
    toggleUnit,
    selectAll,
    selectIncompleteCompulsory,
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
    apiKey,
    setApiKey,
    apiModel,
    setApiModel,
    showApiKey,
    setShowApiKey,
    apiStatus,
    testApi,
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
  } as const;
}

export type WorkbenchDemo = ReturnType<typeof useWorkbenchDemo>;
