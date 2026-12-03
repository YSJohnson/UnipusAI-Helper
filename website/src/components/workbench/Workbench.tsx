import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronDown,
  EyeOff,
  Minus,
  X,
} from 'lucide-react';
import { BrandMark, GitHubIcon } from '../BrandMark';
import { site } from '../../data/siteData';
import { LogTab } from './LogTab';
import { SettingsTab } from './SettingsTab';
import { TaskTab } from './TaskTab';
import { useWorkbenchDemo } from './useWorkbenchDemo';
import type { WorkbenchTab } from './demoData';

const TABS: ReadonlyArray<{ id: WorkbenchTab; label: string }> = [
  { id: 'tasks', label: '任务' },
  { id: 'logs', label: '日志' },
  { id: 'settings', label: '设置' },
];

const spring = {
  type: 'spring' as const,
  stiffness: 380,
  damping: 34,
  mass: 0.9,
};

export function Workbench() {
  const demo = useWorkbenchDemo();
  const [collapsed, setCollapsed] = useState(false);
  const [hidden, setHidden] = useState(false);

  const collapse = () => setCollapsed(true);
  const expand = () => setCollapsed(false);
  const hide = () => setHidden(true);
  const restore = () => setHidden(false);

  const toastClass =
    demo.toast?.tone === 'success'
      ? 'wb-toast--success'
      : demo.toast?.tone === 'error'
        ? 'wb-toast--error'
        : '';

  return (
    <div className="wb-root">
      <AnimatePresence mode="wait" initial={false}>
        {hidden ? (
          <motion.div
            key="hidden"
            initial={{ opacity: 0, scale: 0.96, y: 4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 2 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="wb-floating-right"
          >
            <div className="wb-hidden-card">
              <EyeOff
                className="h-3.5 w-3.5"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>悬浮工作台已隐藏</span>
              <button type="button" onClick={restore}>
                重新唤出
              </button>
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="panel"
            layout
            transition={spring}
            className={collapsed ? 'wb-floating-right' : ''}
          >
            <motion.section
              layout
              transition={spring}
              aria-label="UnipusAI-Helper 实时可交互工作台"
              className={`wb-panel ${collapsed ? 'wb-panel--collapsed' : ''}`}
            >
              {collapsed ? (
                <button
                  type="button"
                  className="wb-collapsed-button"
                  onClick={expand}
                  aria-label="展开 UnipusAI-Helper 工作台"
                  title="展开工作台"
                >
                  <BrandMark className="wb-brand-logo" />
                  <span className="wb-collapsed-title">UnipusAI-Helper</span>
                  <span className="wb-collapsed-sep">·</span>
                  <span
                    className={`wb-status-dot ${
                      demo.running ? 'wb-status-dot--busy' : ''
                    }`}
                    aria-hidden="true"
                  />
                  <span className="wb-collapsed-hint">
                    {demo.running ? '处理中' : '就绪'}
                  </span>
                  <span className="wb-collapsed-sep">·</span>
                  <span className="wb-collapsed-hint">点击展开</span>
                  <ChevronDown
                    className="ml-auto h-3 w-3 text-[rgba(60,60,67,0.42)]"
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                </button>
              ) : (
                <>
                  <header className="wb-header">
                    <div className="wb-header-top">
                      <BrandMark className="wb-brand-logo" />
                      <span className="wb-brand-title">UnipusAI-Helper</span>
                      <span className="wb-version-badge">
                        {site.version}
                      </span>
                      <a
                        className="wb-github-link"
                        href={site.repoUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        aria-label="在 GitHub 打开 UnipusAI-Helper 仓库"
                        title="GitHub 仓库"
                      >
                        <GitHubIcon />
                        <span className="wb-github-text">GitHub仓库</span>
                      </a>
                      <div className="wb-head-actions">
                        <button
                          type="button"
                          className="wb-icon-btn"
                          onClick={collapse}
                          aria-label="折叠工作台"
                          title="折叠工作台"
                        >
                          <Minus className="h-3 w-3" strokeWidth={2.2} />
                        </button>
                        <button
                          type="button"
                          className="wb-icon-btn"
                          onClick={hide}
                          aria-label="隐藏工作台"
                          title="隐藏工作台"
                        >
                          <X className="h-3 w-3" strokeWidth={2.2} />
                        </button>
                      </div>
                    </div>

                    <div className="wb-header-meta-row">
                      <span
                        className={`wb-status-dot ${
                          demo.running ? 'wb-status-dot--busy' : ''
                        }`}
                        aria-hidden="true"
                      />
                      <span className="wb-status-text">
                        {demo.running ? '处理中' : '就绪'}
                      </span>
                      <span className="wb-pill">
                        {demo.running ? '播放器页' : '课程目录'}
                      </span>
                      <span className="wb-pill wb-pill--player">
                        {demo.running ? 'v3 子框架' : 'v2 播放器'}
                      </span>
                      <span className="wb-meta-spacer" />
                      {demo.running && demo.activity ? (
                        <span className="wb-mini-progress">
                          {demo.activity.progress}/{demo.activity.total}
                        </span>
                      ) : null}
                    </div>
                  </header>

                  <div className="wb-body">
                    <nav
                      className="wb-tabs"
                      role="tablist"
                      aria-label="工作台页面"
                    >
                      {TABS.map((tabItem) => {
                        const active = demo.tab === tabItem.id;
                        return (
                          <button
                            key={tabItem.id}
                            type="button"
                            role="tab"
                            id={`wb-tab-${tabItem.id}`}
                            aria-selected={active}
                            className="wb-tab"
                            data-active={active}
                            onClick={() => demo.setTab(tabItem.id)}
                          >
                            {active ? (
                              <motion.span
                                layoutId="wb-tab-slider"
                                className="wb-tab-slider"
                                transition={{
                                  type: 'spring',
                                  stiffness: 440,
                                  damping: 38,
                                }}
                              />
                            ) : null}
                            <span className="relative z-[1]">
                              {tabItem.label}
                            </span>
                            {tabItem.id === 'tasks' &&
                            demo.selectedCount > 0 ? (
                              <span className="wb-tab-count relative z-[1]">
                                {demo.selectedCount}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </nav>

                    <div
                      className="wb-tab-panel"
                      id={`wb-tabpanel-${demo.tab}`}
                      role="tabpanel"
                      aria-labelledby={`wb-tab-${demo.tab}`}
                    >
                      {demo.tab === 'tasks' ? (
                        <TaskTab demo={demo} />
                      ) : demo.tab === 'logs' ? (
                        <LogTab demo={demo} />
                      ) : (
                        <SettingsTab demo={demo} />
                      )}
                    </div>
                  </div>
                </>
              )}
            </motion.section>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {demo.toast ? (
          <motion.div
            key={demo.toast.id}
            initial={{ opacity: 0, y: 8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className={`wb-toast ${toastClass}`}
            role="status"
          >
            {demo.toast.message}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
