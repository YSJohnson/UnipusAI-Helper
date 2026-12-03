import type { KeyboardEvent } from 'react';
import {
  Check,
  ChevronRight,
  FolderSearch,
  Play,
  ScanSearch,
  Search,
  Square,
  Zap,
} from 'lucide-react';
import { RoundCheckbox } from './controls';
import type { DemoTileState } from './demoData';
import type { VisibleUnit, WorkbenchDemo } from './useWorkbenchDemo';

function cx(...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(' ');
}

function statusMeta(task: DemoTileState) {
  if (task.status === 'done') {
    return {
      text: '✓ 已完成',
      className: 'wb-status-pill--done',
      aria: '已完成',
    };
  }
  if (task.status === 'doing') {
    return {
      text: '运行中',
      className: 'wb-status-pill--doing',
      aria: '运行中',
    };
  }
  return {
    text: '○ 未开始',
    className: 'wb-status-pill--todo',
    aria: '未开始',
  };
}

interface TaskRowProps {
  task: DemoTileState;
  demo: WorkbenchDemo;
}

function TaskRow({ task, demo }: TaskRowProps) {
  const isSelected = demo.selected.has(task.id);
  const isActive = demo.activeTaskId === task.id && demo.running;
  const disabled = demo.running;
  const status = statusMeta(task);
  const lowPriority = !task.compulsory && !task.scored;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      demo.toggleTask(task.id);
    }
  };

  return (
    <div
      role="checkbox"
      aria-checked={isSelected}
      aria-disabled={disabled}
      aria-label={`${task.title}：${task.compulsory ? '必修' : '选修'}，${
        task.scored ? '计分' : '不计分'
      }，${status.aria}`}
      tabIndex={disabled ? -1 : 0}
      title={task.title}
      className={cx(
        'wb-task',
        isSelected && 'is-selected',
        isActive && 'is-active',
        lowPriority && 'is-low-priority',
      )}
      onClick={() => {
        if (!disabled) demo.toggleTask(task.id);
      }}
      onKeyDown={handleKeyDown}
    >
      <span
        className="wb-roundcheck"
        aria-hidden="true"
        aria-checked={isSelected}
      >
        {isSelected ? <Check /> : null}
      </span>

      <div className="wb-task-main">
        <div className="wb-task-head">
          <span
            className={cx(
              'wb-req',
              task.compulsory ? 'wb-req--required' : 'wb-req--elective',
            )}
          >
            {task.compulsory ? '必修' : '选修'}
          </span>
          <div className="wb-task-title" title={task.title}>
            {task.title}
          </div>
        </div>
        <div className="wb-task-meta-row">
          <span
            className={cx(
              'wb-scoring',
              task.scored ? 'wb-scoring--scored' : 'wb-scoring--ungraded',
            )}
          >
            {task.scored ? '● 计分' : '不计分'}
          </span>
          <div className="wb-task-sub" title={task.subtitle}>
            {task.subtitle}
          </div>
        </div>
      </div>

      <div className="wb-task-side">
        <span className={cx('wb-status-pill', status.className)}>
          {status.text}
        </span>
        {task.status === 'done' && typeof task.score === 'number' ? (
          <span className="wb-task-score">{task.score} 分</span>
        ) : null}
      </div>
    </div>
  );
}

interface UnitBlockProps {
  unit: VisibleUnit;
  demo: WorkbenchDemo;
}

function UnitBlock({ unit, demo }: UnitBlockProps) {
  const autoExpanded =
    demo.query.trim().length > 0 ||
    (demo.running &&
      demo.activeTaskId !== null &&
      unit.tasks.some((task) => task.id === demo.activeTaskId));
  const collapsed =
    demo.collapsedUnits.has(unit.id) && !autoExpanded;
  const allSelected =
    unit.tasks.length > 0 && unit.selectedCount === unit.tasks.length;
  const someSelected = unit.selectedCount > 0 && !allSelected;
  const itemsId = `wb-unit-items-${unit.id}`;
  const metaClass =
    unit.selectedCount > 0
      ? 'wb-unit-meta--selected'
      : unit.doneCount === unit.tasks.length
        ? 'wb-unit-meta--done'
        : '';

  return (
    <div className={cx('wb-unit', collapsed && 'is-collapsed')}>
      <div className="wb-unit-header">
        <RoundCheckbox
          checked={allSelected}
          indeterminate={someSelected}
          onToggle={() => demo.toggleUnit(unit.id)}
          label={`${unit.title} 全选`}
          disabled={demo.running}
        />
        <button
          type="button"
          className="wb-unit-toggle"
          onClick={() => demo.toggleUnitCollapsed(unit.id)}
          aria-expanded={!collapsed}
          aria-controls={itemsId}
        >
          <ChevronRight
            className="wb-unit-chevron"
            strokeWidth={2.5}
            aria-hidden="true"
          />
          <span className="wb-unit-title">{unit.title}</span>
          <span className="wb-unit-subtitle">{unit.subtitle}</span>
        </button>
        <span className={cx('wb-unit-meta', metaClass)}>
          {unit.selectedCount > 0
            ? `已选 ${unit.selectedCount}/${unit.tasks.length}`
            : `${unit.doneCount}/${unit.tasks.length}`}
        </span>
      </div>

      {!collapsed && (
        <div className="wb-unit-items" id={itemsId}>
          {unit.tasks.map((task) => (
            <TaskRow key={task.id} task={task} demo={demo} />
          ))}
        </div>
      )}
    </div>
  );
}

interface TaskTabProps {
  demo: WorkbenchDemo;
}

export function TaskTab({ demo }: TaskTabProps) {
  return (
    <div className="wb-panel-pad" aria-busy={demo.running}>
      <div className="wb-hero-card">
        <div className="wb-actions">
          <button
            type="button"
            className={cx(
              'wb-btn',
              'wb-btn--hero',
              demo.running && 'wb-btn--stop',
            )}
            onClick={demo.running ? demo.stopRun : demo.runBatch}
          >
            {demo.running ? (
              <>
                <Square
                  className="h-[11px] w-[11px]"
                  fill="currentColor"
                  strokeWidth={0}
                  aria-hidden="true"
                />
                停止处理
              </>
            ) : (
              <>
                <Play
                  className="h-[11px] w-[11px]"
                  fill="currentColor"
                  strokeWidth={0}
                  aria-hidden="true"
                />
                批量处理勾选
              </>
            )}
          </button>
          <button
            type="button"
            className="wb-btn wb-btn--tinted"
            onClick={demo.runCurrentPage}
            disabled={demo.running}
          >
            <Zap className="h-3 w-3" strokeWidth={1.9} aria-hidden="true" />
            处理当前页
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={demo.scanAll}
            disabled={demo.running}
          >
            <ScanSearch
              className="h-3 w-3"
              strokeWidth={1.9}
              aria-hidden="true"
            />
            扫描全部
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={demo.scanUnit}
            disabled={demo.running}
          >
            <FolderSearch
              className="h-3 w-3"
              strokeWidth={1.9}
              aria-hidden="true"
            />
            扫描本单元
          </button>
        </div>

        <div className="wb-stats" aria-live="polite">
          <div
            className={cx(
              'wb-stat',
              'wb-stat--selected',
              demo.selectedCount === 0 && 'is-empty',
            )}
          >
            <span className="wb-stat-value">{demo.selectedCount}</span>
            <span className="wb-stat-label">已选</span>
          </div>
          <div
            className={cx(
              'wb-stat',
              'wb-stat--pending',
              demo.pendingCount === 0 && 'is-empty',
            )}
          >
            <span className="wb-stat-value">{demo.pendingCount}</span>
            <span className="wb-stat-label">待完成</span>
          </div>
          <div
            className={cx(
              'wb-stat',
              'wb-stat--done',
              demo.doneCount === 0 && 'is-empty',
            )}
          >
            <span className="wb-stat-value">{demo.doneCount}</span>
            <span className="wb-stat-label">已完成</span>
          </div>
        </div>
      </div>

      <div className="wb-filter-card">
        <div className="wb-search-wrap">
          <Search
            className="wb-search-icon"
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <input
            className="wb-input"
            type="search"
            value={demo.query}
            onChange={(event) => demo.setQuery(event.target.value)}
            placeholder="搜索任务 / 单元"
            aria-label="搜索任务或单元"
            spellCheck={false}
          />
        </div>

        <div className="wb-quick-select">
          <button
            type="button"
            className="wb-btn"
            onClick={demo.selectIncompleteCompulsory}
            disabled={demo.running}
          >
            未完成必修
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={demo.selectAll}
            disabled={demo.running}
          >
            全选
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={demo.clearSelection}
            disabled={demo.running}
          >
            清空
          </button>
          <label className="wb-check">
            <input
              type="checkbox"
              className="wb-check-input"
              checked={demo.excludeUngraded}
              onChange={demo.toggleExcludeUngraded}
              disabled={demo.running}
            />
            <span>排除不计分</span>
          </label>
          <span className="wb-check-count">
            已选 {demo.selectedCount} / 共 {demo.tasks.length}
          </span>
        </div>
      </div>

      {demo.visibleUnits.length > 0 ? (
        <div className="wb-task-list" aria-label="课程任务列表">
          {demo.visibleUnits.map((unit) => (
            <UnitBlock key={unit.id} unit={unit} demo={demo} />
          ))}
        </div>
      ) : (
        <div className="wb-empty">
          <div className="wb-empty-title">没有符合条件的任务</div>
          <div className="wb-empty-hint">
            试试调整搜索关键词，或关闭「排除不计分」。任务列表会实时过滤。
          </div>
        </div>
      )}
    </div>
  );
}
