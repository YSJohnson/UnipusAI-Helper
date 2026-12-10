export type TaskStatus = 'todo' | 'doing' | 'done';
export type TaskKind = 'objective' | 'speaking';
export type WorkbenchTab = 'tasks' | 'logs' | 'settings';
export type LogLevel = 'info' | 'success' | 'warning' | 'error' | 'debug';
export type ApiStatus = 'idle' | 'testing' | 'ok';
export type SkipRecordMode = 'off' | 'follow_aloud' | 'all';
export type TaskStatusFilter = 'all' | 'pending' | 'doing' | 'done' | 'unknown';

export interface DemoUnit {
  id: string;
  title: string;
  subtitle: string;
}

export interface DemoTile {
  id: string;
  unitId: string;
  title: string;
  subtitle: string;
  compulsory: boolean;
  scored: boolean;
  kind: TaskKind;
  initialStatus: TaskStatus;
  initialScore?: number;
}

export interface DemoTileState
  extends Omit<DemoTile, 'initialStatus' | 'initialScore'> {
  status: TaskStatus;
  score?: number;
}

export interface LogEntry {
  id: number;
  time: string;
  level: LogLevel;
  message: string;
}

export interface ActivityState {
  title: string;
  progress: number;
  total: number;
  countLabel?: string;
  paused?: boolean;
}

export interface ToastState {
  id: number;
  message: string;
  tone: 'default' | 'success' | 'error';
}

export const DEMO_UNITS: DemoUnit[] = [
  { id: 'unit-2', title: 'Unit 2', subtitle: 'Love and Friendship' },
  { id: 'unit-3', title: 'Unit 3', subtitle: 'Culture and Communication' },
];

export const DEMO_TILES: DemoTile[] = [
  {
    id: 'vocabulary',
    unitId: 'unit-2',
    title: 'Vocabulary',
    subtitle: '词汇跟读 · 10 词',
    compulsory: false,
    scored: false,
    kind: 'objective',
    initialStatus: 'done',
    initialScore: 100,
  },
  {
    id: 'quiz',
    unitId: 'unit-2',
    title: 'Quiz',
    subtitle: '单元小测 · 8 题',
    compulsory: true,
    scored: true,
    kind: 'objective',
    initialStatus: 'todo',
  },
  {
    id: 'understanding',
    unitId: 'unit-2',
    title: 'Understanding the text',
    subtitle: '课文理解 · 6 题',
    compulsory: true,
    scored: true,
    kind: 'objective',
    initialStatus: 'todo',
  },
  {
    id: 'listening',
    unitId: 'unit-3',
    title: 'Listening comprehension',
    subtitle: '听力选择 · 10 题',
    compulsory: true,
    scored: true,
    kind: 'objective',
    initialStatus: 'todo',
  },
  {
    id: 'critical-thinking',
    unitId: 'unit-3',
    title: 'Critical thinking skill',
    subtitle: '观点讨论 · 1 题',
    compulsory: false,
    scored: true,
    kind: 'objective',
    initialStatus: 'todo',
  },
  {
    id: 'oral-practice',
    unitId: 'unit-3',
    title: 'Oral practice · Speaking',
    subtitle: '自由口语 · 3 题',
    compulsory: true,
    scored: true,
    kind: 'speaking',
    initialStatus: 'todo',
  },
];

export const DEFAULT_SELECTED = new Set(
  DEMO_TILES.filter(
    (task) => task.compulsory && task.initialStatus !== 'done',
  ).map((task) => task.id),
);
