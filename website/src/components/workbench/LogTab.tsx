import { useEffect, useRef } from 'react';
import {
  Copy,
  Download,
  FileJson,
  Square,
  Trash2,
} from 'lucide-react';
import { ActivityBanner } from './ActivityBanner';
import type { WorkbenchDemo } from './useWorkbenchDemo';

interface LogTabProps {
  demo: WorkbenchDemo;
}

export function LogTab({ demo }: LogTabProps) {
  const consoleRef = useRef<HTMLDivElement>(null);
  const logCount = demo.filteredLogs.length;

  useEffect(() => {
    const node = consoleRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [logCount, demo.activity?.progress, demo.running]);

  return (
    <div className="wb-panel-pad">
      <ActivityBanner activity={demo.activity} />

      <div className="wb-log-toolbar">
        <select
          className="wb-select"
          value={demo.logFilter}
          onChange={(event) =>
            demo.setLogFilter(
              event.target.value as typeof demo.logFilter,
            )
          }
          aria-label="日志等级筛选"
        >
          <option value="all">全部级别</option>
          <option value="success">成功</option>
          <option value="warning">警告</option>
          <option value="error">错误</option>
          <option value="debug">调试</option>
        </select>
        {demo.running ? (
          <button
            type="button"
            className="wb-btn wb-btn--small wb-btn--soft-danger"
            onClick={demo.stopRun}
          >
            <Square
              className="h-[9px] w-[9px]"
              fill="currentColor"
              strokeWidth={0}
              aria-hidden="true"
            />
            停止
          </button>
        ) : null}
        <span className="wb-spacer" />
        <button
          type="button"
          className="wb-btn wb-btn--small"
          onClick={() => void demo.copyLogs()}
          disabled={demo.logs.length === 0}
        >
          <Copy className="h-[10px] w-[10px]" strokeWidth={1.8} aria-hidden="true" />
          复制
        </button>
        <button
          type="button"
          className="wb-btn wb-btn--small"
          onClick={demo.exportLogs}
          disabled={demo.logs.length === 0}
        >
          <Download className="h-[10px] w-[10px]" strokeWidth={1.8} aria-hidden="true" />
          导出
        </button>
        <button
          type="button"
          className="wb-btn wb-btn--small wb-btn--ghost"
          onClick={demo.exportStructure}
        >
          <FileJson className="h-[10px] w-[10px]" strokeWidth={1.8} aria-hidden="true" />
          导出结构
        </button>
        <button
          type="button"
          className="wb-btn wb-btn--small"
          onClick={demo.clearLogs}
          disabled={demo.logs.length === 0}
        >
          <Trash2 className="h-[10px] w-[10px]" strokeWidth={1.8} aria-hidden="true" />
          清空
        </button>
      </div>

      <div
        ref={consoleRef}
        className="wb-console"
        role="log"
        aria-live="polite"
        aria-label="UnipusAI-Helper 运行日志"
      >
        {demo.filteredLogs.length === 0 ? (
          <div className="wb-console-empty">
            {demo.logs.length === 0
              ? '暂无日志 · 点击「批量处理勾选」后此处会流式输出运行过程'
              : '当前筛选条件下暂无日志'}
          </div>
        ) : (
          demo.filteredLogs.map((entry) => (
            <div
              key={entry.id}
              className="wb-log-line"
              data-level={entry.level}
            >
              <span className="wb-log-time">{entry.time}</span>
              <span className="wb-log-msg">{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
