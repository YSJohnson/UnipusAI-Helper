/**
 * Apple HIG 风格 Shadow DOM 独立样式（macOS / iOS 18 Frosted Vibrancy）。
 *
 * 所有选择器都只在 shadow root 内生效；宿主元素通过 `:host` 重置，避免被
 * U 校园页面自身的全局样式污染（也不会反向污染页面）。
 *
 * 视觉分层：
 * - 半透明毛玻璃面板（`blur(28px) saturate(1.85)`）+ Apple 层叠投影与内高光；
 * - 头部是浅色磨砂工具条（不是深色横幅）：App 图标 / 标题 / 状态圆点 / 页面类型；
 * - 任务页只有一枚「英雄按钮」占据整行主色，其余三枚退居一行 Apple Tinted 次级按钮；
 * - 任务列表是 iOS「Inset Grouped List」：一张纯白卡 + 内缩 0.5px 细线分隔 + 圆形勾选框；
 * - 日志页是 macOS 控制台（`#1c1c1e` 深色面）；设置页是 iOS 分组设置 + 绿色开关 + 披露行。
 */

export const WORKBENCH_STYLES = String.raw`
:host {
  all: initial;
  position: fixed;
  z-index: 2147483640;
  top: 72px;
  left: 16px;
  font-family: -apple-system, BlinkMacSystemFont, "HarmonyOS Sans SC", "HarmonyOS Sans",
    "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC",
    sans-serif;
  font-size: 12.5px;
  line-height: 1.4;
  color: #1d1d1f;
  text-align: left;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  contain: layout style;
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

/* -------------------------------------------------------------------- shell */

.uph-panel {
  display: flex;
  flex-direction: column;
  width: 410px;
  max-width: calc(100vw - 16px);
  /* 三页共用同一高度：切 Tab 时外框不再跳动 */
  height: min(76vh, 636px);
  min-height: min(56vh, 480px);
  max-height: min(84vh, 720px);
  overflow: hidden;
  border-radius: 18px;
  background: rgba(246, 246, 248, 0.90);
  backdrop-filter: blur(28px) saturate(1.85);
  -webkit-backdrop-filter: blur(28px) saturate(1.85);
  box-shadow:
    0 24px 60px -12px rgba(0, 0, 0, 0.18),
    0 6px 20px -6px rgba(0, 0, 0, 0.08),
    0 0 0 0.5px rgba(0, 0, 0, 0.12),
    0 1px 0 0 rgba(255, 255, 255, 0.92) inset;
  color: #1d1d1f;
  font-size: 12.5px;
  user-select: none;
  transition: border-radius 0.22s cubic-bezier(0.25, 0.8, 0.25, 1);
}

/* 折叠态：白色磨砂胶囊 */
.uph-panel.is-collapsed {
  width: auto;
  height: auto;
  min-height: 0;
  max-height: none;
  min-width: 224px;
  max-width: min(320px, calc(100vw - 16px));
  border-radius: 999px;
  background: rgba(252, 252, 253, 0.86);
  backdrop-filter: blur(24px) saturate(1.8);
  -webkit-backdrop-filter: blur(24px) saturate(1.8);
  box-shadow:
    0 14px 36px -12px rgba(0, 0, 0, 0.22),
    0 0 0 0.5px rgba(0, 0, 0, 0.1),
    0 1px 0 0 rgba(255, 255, 255, 0.95) inset;
}

.uph-panel.is-collapsed .uph-body,
.uph-panel.is-collapsed .uph-settings-footer {
  display: none !important;
}

/* ------------------------------------------------------------------- header */

.uph-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  min-height: 40px;
  padding: 8px 10px 8px 12px;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.76),
    rgba(246, 246, 248, 0.24)
  );
  border-bottom: 0.5px solid rgba(60, 60, 67, 0.11);
  cursor: grab;
  touch-action: none;
}

.uph-header:active {
  cursor: grabbing;
}

.uph-panel.is-collapsed .uph-header {
  padding: 8px 10px 8px 12px;
  border-bottom: 0;
  background: transparent;
}

/* 单行品牌行：标题 + GitHub 徽标 + 状态/页面类型/进度横向排布 */
.uph-brand {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: nowrap;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

/* 品牌 Squircle：20×20 黑曜石渐变 + 纯白一笔 U✓ + 冰蓝点 */
.uph-brand-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: linear-gradient(145deg, #1f2937, #090d16);
  color: #ffffff;
  box-shadow:
    0 1px 3px rgba(9, 13, 22, 0.36),
    0 0 0 0.5px rgba(255, 255, 255, 0.14) inset;
}

.uph-brand-icon svg {
  display: block;
  width: 15px;
  height: 15px;
  overflow: visible;
}

.uph-brand-title {
  flex: 0 0 auto;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 650;
  letter-spacing: -0.015em;
  color: #1d1d1f;
}

.uph-panel.is-collapsed .uph-brand-title {
  font-size: 12px;
}

/* 版本微标签：贴在标题旁的低调小胶囊，不占整行高度 */
.uph-version-badge {
  flex: 0 0 auto;
  font-size: 10px;
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  color: rgba(60, 60, 67, 0.56);
  background: rgba(118, 118, 128, 0.10);
  padding: 1px 5px;
  border-radius: 5px;
  line-height: 1.4;
  white-space: nowrap;
}

.uph-panel.is-collapsed .uph-version-badge {
  display: none;
}

/* GitHub 徽标：图标 + 文案的细胶囊（Apple HIG 小控件） */
.uph-github-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(118, 118, 128, 0.10);
  color: rgba(60, 60, 67, 0.78);
  font-size: 10.5px;
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}

.uph-github-link:hover,
.uph-github-link:focus-visible {
  background: rgba(0, 122, 255, 0.12);
  color: #007aff;
  outline: none;
}

.uph-github-link svg {
  display: block;
  width: 12px;
  height: 12px;
}

.uph-github-text {
  white-space: nowrap;
}

.uph-panel.is-collapsed .uph-github-link {
  display: none;
}

.uph-status-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  color: rgba(60, 60, 67, 0.62);
}

.uph-brand-sep {
  flex: 0 0 auto;
  color: rgba(60, 60, 67, 0.28);
}

.uph-panel.is-collapsed .uph-brand-sep,
.uph-panel.is-collapsed .uph-status-text {
  display: none;
}

.uph-status-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: #34c759;
  box-shadow: 0 0 0 3px rgba(52, 199, 89, 0.16);
}

.uph-status-dot.is-busy {
  background: #007aff;
  box-shadow: 0 0 0 3px rgba(0, 122, 255, 0.18);
  animation: uph-pulse 1.4s ease-in-out infinite;
}

.uph-status-dot.is-warning {
  background: #ff9500;
  box-shadow: 0 0 0 3px rgba(255, 149, 0, 0.16);
}

.uph-status-dot.is-error {
  background: #ff3b30;
  box-shadow: 0 0 0 3px rgba(255, 59, 48, 0.18);
}

.uph-status-dot.is-idle {
  background: #8e8e93;
  box-shadow: 0 0 0 3px rgba(142, 142, 147, 0.16);
}

@keyframes uph-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.55; transform: scale(0.84); }
}

.uph-progress-text {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  padding: 0 6px;
  border-radius: 999px;
  border: 0;
  background: rgba(0, 122, 255, 0.12);
  color: #007aff;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  line-height: 1.5;
}

.uph-header-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.uph-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(118, 118, 128, 0.10);
  color: rgba(60, 60, 67, 0.72);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.uph-icon-btn:hover {
  background: rgba(118, 118, 128, 0.20);
  color: #1d1d1f;
}

.uph-panel.is-collapsed .uph-icon-btn.is-collapse {
  background: rgba(0, 122, 255, 0.14);
  color: #007aff;
  font-weight: 600;
}

.uph-icon-btn:focus-visible,
.uph-btn:focus-visible,
.uph-tab:focus-visible,
.uph-mode-btn:focus-visible,
.uph-study-chip:focus-visible,
.uph-input:focus-visible,
.uph-select:focus-visible,
.uph-textarea:focus-visible,
.uph-check input:focus-visible,
.uph-switch input:focus-visible,
.uph-group-summary:focus-visible {
  outline: 2px solid rgba(0, 122, 255, 0.55);
  outline-offset: 1px;
}

/* -------------------------------------------------------------------- body */

.uph-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  background: transparent;
}

/* 原生分段控件（Segmented Control） */
.uph-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 2px;
  flex: 0 0 auto;
  margin: 10px 12px 0;
  padding: 2px;
  border-radius: 9px;
  border: 0;
  background: rgba(118, 118, 128, 0.12);
}

.uph-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: rgba(60, 60, 67, 0.78);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}

.uph-tab:hover {
  color: #1d1d1f;
}

.uph-tab.is-active {
  background: #ffffff;
  color: #1d1d1f;
  font-weight: 600;
  box-shadow:
    0 1px 3px rgba(0, 0, 0, 0.11),
    0 0.5px 1px rgba(0, 0, 0, 0.05);
}

.uph-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(0, 122, 255, 0.12);
  color: #007aff;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.uph-tab.is-active .uph-tab-count {
  background: rgba(0, 122, 255, 0.14);
  color: #007aff;
}

.uph-tab-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding: 10px 12px 12px;
  gap: 10px;
}

/* ------------------------------------------------------------------ buttons */

.uph-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 4px 10px;
  border: 0;
  border-radius: 8px;
  background: rgba(118, 118, 128, 0.10);
  color: #1d1d1f;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 550;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease, transform 0.08s ease,
    filter 0.15s ease;
}

.uph-btn:hover:not(:disabled) {
  background: rgba(118, 118, 128, 0.17);
  color: #1d1d1f;
}

.uph-btn:active:not(:disabled) {
  transform: scale(0.99);
}

/* 按钮内小图标：继承 currentColor，不参与收缩 / 不撑开按钮 */
.uph-btn-icon {
  display: block;
  flex: 0 0 auto;
  width: 12px;
  height: 12px;
  overflow: visible;
}

.uph-btn-label {
  flex: 0 0 auto;
  white-space: nowrap;
}

.uph-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.uph-btn.is-primary {
  background: #007aff;
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(0, 122, 255, 0.25);
}

.uph-btn.is-primary:hover:not(:disabled) {
  background: #007aff;
  filter: brightness(0.95);
  color: #ffffff;
}

.uph-btn.is-danger {
  background: rgba(255, 59, 48, 0.12);
  color: #d70015;
}

.uph-btn.is-danger:hover:not(:disabled) {
  background: rgba(255, 59, 48, 0.18);
  color: #d70015;
}

.uph-btn.is-ghost {
  background: transparent;
  color: #007aff;
}

.uph-btn.is-ghost:hover:not(:disabled) {
  background: rgba(0, 122, 255, 0.10);
  color: #007aff;
}

.uph-btn.is-small {
  min-height: 24px;
  padding: 2px 9px;
  font-size: 11px;
  border-radius: 7px;
}

.uph-btn.is-compact {
  min-height: 30px;
  padding: 4px 8px;
  font-size: 11.5px;
}

.uph-btn.is-wide {
  width: 100%;
}

/* ------------------------------------------------------------ hero & actions */

.uph-hero-card {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  overflow: hidden;
  border: 0;
  border-radius: 12px;
  background: #ffffff;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.04),
    0 0 0 0.5px rgba(60, 60, 67, 0.10);
}

/* ------------------------------------------------- 双模式分段控件（hero） */

.uph-mode-switch {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px;
  flex: 0 0 auto;
  margin: 9px 10px 0;
  padding: 2px;
  border-radius: 9px;
  border: 0;
  background: rgba(118, 118, 128, 0.12);
}

.uph-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: rgba(60, 60, 67, 0.78);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}

.uph-mode-btn:hover {
  color: #1d1d1f;
}

.uph-mode-btn.is-active {
  background: #ffffff;
  color: #1d1d1f;
  font-weight: 600;
  box-shadow:
    0 1px 3px rgba(0, 0, 0, 0.11),
    0 0.5px 1px rgba(0, 0, 0, 0.05);
}

.uph-mode-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ------------------------------------------------------------ 学习时长面板 */

.uph-study-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 0 0 auto;
  padding: 10px;
}

.uph-study-presets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.uph-study-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 46px;
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  background: rgba(118, 118, 128, 0.10);
  color: rgba(60, 60, 67, 0.82);
  font-family: inherit;
  font-size: 11px;
  font-weight: 550;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
}

.uph-study-chip:hover {
  background: rgba(118, 118, 128, 0.17);
  color: #1d1d1f;
}

.uph-study-chip.is-active {
  background: #007aff;
  color: #ffffff;
  font-weight: 600;
  box-shadow: 0 2px 6px rgba(0, 122, 255, 0.24);
}

.uph-study-input-wrap {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: rgba(60, 60, 67, 0.62);
  font-size: 10.5px;
}

.uph-study-input-wrap .uph-input {
  width: 66px;
  height: 26px;
  padding: 0 8px;
  border-radius: 8px;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.uph-study-unit {
  flex: 0 0 auto;
  white-space: nowrap;
}

.uph-study-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.uph-study-meta-text {
  flex: 1 1 140px;
  min-width: 0;
  color: rgba(60, 60, 67, 0.68);
  font-size: 10.5px;
  line-height: 1.35;
}

.uph-study-mute {
  flex: 0 0 auto;
  margin-left: auto;
  color: rgba(60, 60, 67, 0.72);
  font-size: 10.5px;
}

.uph-study-resume {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 9px;
  background: rgba(255, 149, 0, 0.10);
  color: #a05a00;
  font-size: 10.5px;
}

.uph-study-resume-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.uph-study-resume .uph-btn {
  flex: 0 0 auto;
}

.uph-study-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.uph-study-actions .uph-btn.is-hero {
  width: 100%;
  height: 36px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: 10px;
  background: #007aff;
  color: #ffffff;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  box-shadow: 0 2px 8px rgba(0, 122, 255, 0.25);
}

.uph-study-actions .uph-btn.is-hero:hover:not(:disabled) {
  background: #007aff;
  filter: brightness(0.95);
  color: #ffffff;
}

.uph-study-actions .uph-btn.is-hero:disabled {
  background: rgba(118, 118, 128, 0.14);
  color: rgba(60, 60, 67, 0.45);
  box-shadow: none;
  opacity: 1;
}

.uph-study-secondary {
  display: grid;
  /* 只给可见按钮均分宽度：2 枚各 50%，3 枚各 1/3，不会留尾部空格 */
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 6px;
}

.uph-study-secondary .uph-btn {
  height: 28px;
  min-height: 28px;
  padding: 0 6px;
  font-size: 11px;
}

.uph-study-secondary .uph-btn[hidden] {
  display: none;
}

.uph-study-run-actions {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 6px;
}

.uph-study-run-actions .uph-btn {
  height: 30px;
  min-height: 30px;
  padding: 0 6px;
  font-size: 11.5px;
}

.uph-study-run-actions .uph-btn[hidden] {
  display: none;
}

.uph-activity-dot.is-paused {
  background: #ff9500;
  box-shadow: 0 0 0 3px rgba(255, 149, 0, 0.18);
  animation: none;
}

.uph-actions {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  flex: 0 0 auto;
  padding: 10px;
}

.uph-actions .uph-btn {
  height: 30px;
  min-height: 30px;
  padding: 0 6px;
  border: 0;
  border-radius: 8px;
  background: rgba(118, 118, 128, 0.10);
  color: #1d1d1f;
  font-size: 11.5px;
  font-weight: 550;
  box-shadow: none;
}

.uph-actions .uph-btn:hover:not(:disabled) {
  background: rgba(118, 118, 128, 0.17);
  color: #1d1d1f;
}

/* 蓝色染色的「陪伴动作」 */
.uph-actions .uph-btn.is-tinted {
  background: rgba(0, 122, 255, 0.10);
  color: #007aff;
}

.uph-actions .uph-btn.is-tinted:hover:not(:disabled) {
  background: rgba(0, 122, 255, 0.17);
  color: #007aff;
}

/* 英雄按钮：整行占满、蓝色（或忙碌红色）实心 */
.uph-actions .uph-btn.is-hero {
  grid-column: 1 / -1;
  order: -1;
  height: 36px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  background: rgba(118, 118, 128, 0.10);
  color: #1d1d1f;
  box-shadow: none;
}

.uph-actions .uph-btn.is-primary.is-hero {
  background: #007aff;
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(0, 122, 255, 0.25);
}

.uph-actions .uph-btn.is-primary.is-hero:hover:not(:disabled) {
  background: #007aff;
  filter: brightness(0.95);
  color: #ffffff;
}

.uph-actions .uph-btn.is-danger.is-hero {
  background: #ff3b30;
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(255, 59, 48, 0.25);
}

.uph-actions .uph-btn.is-danger.is-hero:hover:not(:disabled) {
  background: #ff3b30;
  filter: brightness(0.95);
  color: #ffffff;
}

/* ------------------------------------------------- 三指标条（细线分隔） */

.uph-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0;
  flex: 0 0 auto;
  border-top: 0.5px solid rgba(60, 60, 67, 0.10);
  background: rgba(249, 249, 251, 0.78);
}

.uph-stat {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
  padding: 7px 8px;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.uph-stat + .uph-stat::before {
  content: "";
  position: absolute;
  left: 0;
  top: 18%;
  bottom: 18%;
  width: 0.5px;
  background: rgba(60, 60, 67, 0.12);
}

.uph-stat-value {
  font-size: 14px;
  font-weight: 650;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  color: #1d1d1f;
}

.uph-stat-label {
  font-size: 10px;
  font-weight: 500;
  color: rgba(60, 60, 67, 0.58);
}

.uph-stat.is-selected .uph-stat-value {
  color: #007aff;
}

.uph-stat.is-pending .uph-stat-value {
  color: #ff9500;
}

.uph-stat.is-done .uph-stat-value {
  color: #248a3d;
}

.uph-stat.is-empty .uph-stat-value {
  color: #1d1d1f;
}

.uph-stat.is-empty .uph-stat-label {
  color: rgba(60, 60, 67, 0.45);
}

/* ----------------------------------------------------------------- activity */

.uph-activity {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 0 0 auto;
  padding: 9px 11px;
  border: 0;
  border-radius: 12px;
  background: rgba(0, 122, 255, 0.08);
  box-shadow: none;
}

.uph-activity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.uph-activity-count {
  flex: 0 0 auto;
  font-size: 10.5px;
  font-weight: 600;
  color: #0066d6;
  font-variant-numeric: tabular-nums;
}

.uph-activity-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: #0066d6;
  font-size: 11.5px;
  font-weight: 550;
}

.uph-activity-title span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.uph-activity-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: #007aff;
  box-shadow: 0 0 0 3px rgba(0, 122, 255, 0.16);
  animation: uph-pulse 1.4s ease-in-out infinite;
}

.uph-progress {
  position: relative;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(0, 122, 255, 0.16);
}

.uph-progress-bar {
  height: 100%;
  width: 0;
  border-radius: inherit;
  background: #007aff;
  transition: width 0.28s ease;
}

.uph-progress.is-indeterminate .uph-progress-bar {
  animation: uph-indeterminate 1.4s ease-in-out infinite;
}

@keyframes uph-indeterminate {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(290%); }
}

/* ------------------------------------------------------ 筛选 / 快捷选择 */

.uph-filter-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 0 0 auto;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.uph-filters {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.uph-input,
.uph-select {
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: 9px;
  background: rgba(118, 118, 128, 0.12);
  color: #1d1d1f;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.35;
  user-select: text;
  transition: background 0.16s ease, box-shadow 0.16s ease, color 0.16s ease;
}

.uph-textarea {
  width: 100%;
  min-width: 0;
  padding: 7px 9px;
  border: 0;
  border-radius: 9px;
  background: rgba(118, 118, 128, 0.12);
  color: #1d1d1f;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.5;
  min-height: 84px;
  resize: vertical;
  user-select: text;
  transition: background 0.16s ease, box-shadow 0.16s ease;
}

.uph-input::placeholder,
.uph-textarea::placeholder {
  color: rgba(60, 60, 67, 0.42);
}

.uph-input:focus,
.uph-select:focus,
.uph-textarea:focus {
  outline: none;
  background: #ffffff;
  box-shadow: 0 0 0 2.5px rgba(0, 122, 255, 0.28);
}

.uph-select {
  cursor: pointer;
}

.uph-filters .uph-input {
  flex: 1 1 auto;
}

.uph-filters .uph-select {
  width: auto;
  flex: 0 0 auto;
  max-width: 44%;
}

.uph-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 4px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: rgba(60, 60, 67, 0.70);
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
}

.uph-check input {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: #007aff;
  cursor: pointer;
}

/* ------------------------------------------------------------ quick select */

.uph-quick-select {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  flex: 0 0 auto;
}

.uph-quick-select .uph-btn {
  min-height: 0;
  height: 22px;
  padding: 3px 7px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #007aff;
  font-size: 11px;
  font-weight: 500;
}

.uph-quick-select .uph-btn:hover:not(:disabled) {
  background: rgba(0, 122, 255, 0.10);
  color: #007aff;
}

.uph-count {
  margin-left: auto;
  color: rgba(60, 60, 67, 0.52);
  font-size: 10px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* --------------------------------------------- 分组任务列表（Inset Grouped） */

.uph-task-list {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  border-radius: 12px;
  background: #ffffff;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.04),
    0 0 0 0.5px rgba(60, 60, 67, 0.10);
  user-select: text;
}

/* 按单元分组时：列表本身只是透明的 flex 容器，每个单元各自是一张白卡 */
.uph-task-list.is-grouped {
  gap: 8px;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

/* --------------------------------------------- 单元分组卡片（Inset Grouped） */

.uph-unit-group {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  overflow: hidden;
  border-radius: 12px;
  background: #ffffff;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.04),
    0 0 0 0.5px rgba(60, 60, 67, 0.10);
}

.uph-unit-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  background: rgba(249, 249, 251, 0.92);
}

/* 仅展开时显示底部细分割线 */
.uph-unit-group:not(.is-collapsed) .uph-unit-header {
  border-bottom: 0.5px solid rgba(60, 60, 67, 0.10);
}

/* 单元级全选：与任务行一致的 Apple 圆形勾选框（半选显示白色横杠） */
.uph-unit-header input[type="checkbox"].uph-unit-check {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  width: 18px;
  height: 18px;
  margin: 0;
  flex: 0 0 auto;
  border: 1.5px solid rgba(60, 60, 67, 0.28);
  border-radius: 50%;
  background: #ffffff;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.uph-unit-header input[type="checkbox"].uph-unit-check:checked,
.uph-unit-header input[type="checkbox"].uph-unit-check:indeterminate {
  border-color: #007aff;
  background: #007aff;
}

.uph-unit-header input[type="checkbox"].uph-unit-check:checked::after {
  content: "";
  position: absolute;
  left: 5px;
  top: 2px;
  width: 4.5px;
  height: 8.5px;
  border: solid #ffffff;
  border-width: 0 1.8px 1.8px 0;
  transform: rotate(45deg);
}

.uph-unit-header input[type="checkbox"].uph-unit-check:indeterminate::after {
  content: "";
  position: absolute;
  left: 4px;
  top: 7.5px;
  width: 7px;
  height: 1.8px;
  border-radius: 1px;
  background: #ffffff;
}

.uph-unit-header input[type="checkbox"].uph-unit-check:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.uph-unit-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: opacity 0.12s ease;
}

.uph-unit-toggle:hover {
  opacity: 0.75;
}

.uph-unit-chevron {
  flex: 0 0 auto;
  display: inline-block;
  width: 10px;
  color: rgba(60, 60, 67, 0.45);
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  transform: rotate(0deg);
  transform-origin: 50% 50%;
  transition: transform 0.18s ease;
}

.uph-unit-group:not(.is-collapsed) .uph-unit-chevron {
  transform: rotate(90deg);
}

.uph-unit-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  color: #1d1d1f;
  letter-spacing: -0.005em;
}

.uph-unit-subtitle {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  font-weight: 400;
  color: rgba(60, 60, 67, 0.52);
}

.uph-unit-meta {
  flex: 0 0 auto;
  font-size: 10px;
  font-weight: 550;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.uph-unit-meta.is-selected {
  color: #007aff;
}

.uph-unit-meta.is-done {
  color: #248a3d;
}

.uph-unit-meta.is-muted {
  color: rgba(60, 60, 67, 0.45);
}

.uph-unit-items {
  display: flex;
  flex-direction: column;
}

.uph-unit-items[hidden] {
  display: none;
}

.uph-task {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  cursor: pointer;
  transition: background 0.12s ease;
}

/* 内缩 0.5px 细线分隔（左侧留出勾选框宽度） */
.uph-task + .uph-task::before {
  content: "";
  position: absolute;
  top: 0;
  left: 40px;
  right: 0;
  height: 0.5px;
  background: rgba(60, 60, 67, 0.12);
}

.uph-task:hover {
  background: rgba(118, 118, 128, 0.06);
}

.uph-task.is-selected {
  background: rgba(0, 122, 255, 0.06);
}

.uph-task.is-active {
  background: rgba(0, 122, 255, 0.11);
}

.uph-task.is-active::after {
  content: "";
  position: absolute;
  left: 0;
  top: 6px;
  bottom: 6px;
  width: 2.5px;
  border-radius: 0 2px 2px 0;
  background: #007aff;
}

/* 圆形 Apple 勾选框 */
.uph-task input[type="checkbox"] {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  width: 18px;
  height: 18px;
  margin: 0;
  flex: 0 0 auto;
  border: 1.5px solid rgba(60, 60, 67, 0.28);
  border-radius: 50%;
  background: #ffffff;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.uph-task input[type="checkbox"]:checked {
  border-color: #007aff;
  background: #007aff;
}

.uph-task input[type="checkbox"]:checked::after {
  content: "";
  position: absolute;
  left: 5px;
  top: 2px;
  width: 4.5px;
  height: 8.5px;
  border: solid #ffffff;
  border-width: 0 1.8px 1.8px 0;
  transform: rotate(45deg);
}

.uph-task input[type="checkbox"]:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.uph-task-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

/* 轴线 1：必修 / 选修 微徽标 + 标题（同一 flex 行） */
.uph-task-head {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.uph-req-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  height: 16px;
  padding: 0 5px;
  border-radius: 5px;
  font-size: 9.5px;
  line-height: 1;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.uph-req-badge.is-required {
  background: #007aff;
  color: #ffffff;
  font-weight: 600;
}

.uph-req-badge.is-elective {
  background: transparent;
  color: rgba(60, 60, 67, 0.56);
  border: 1px solid rgba(60, 60, 67, 0.22);
  font-weight: 500;
}

.uph-task-title {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 600;
  color: #1d1d1f;
  letter-spacing: -0.005em;
}

/* 选修 + 不计分：整行降权，必修 / 计分任务视觉上先被看到 */
.uph-task.is-low-priority .uph-task-title {
  color: rgba(29, 29, 31, 0.62);
}

/* 轴线 2：计分胶囊 + 副标题（同一 flex 行） */
.uph-task-meta-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.uph-task-sub {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: rgba(60, 60, 67, 0.58);
  font-size: 10.5px;
}

.uph-task-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  flex: 0 0 auto;
}

/* 轴线 3：右列只放执行进度 / 得分（中性石板色，永不与金色计分胶囊撞色） */
.uph-task-status {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 5px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 550;
  line-height: 1;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  background: rgba(118, 118, 128, 0.09);
  color: #48484a;
}

/* 已完成 / 正常得分：Apple 绿 */
.uph-task-status.is-done,
.uph-task-status.is-score {
  background: rgba(52, 199, 89, 0.14);
  color: #248a3d;
}

.uph-task-status.is-done {
  font-weight: 600;
}

.uph-task-status.is-score {
  font-weight: 650;
}

/* 低分异常：实心 Apple 红 */
.uph-task-status.is-abnormal {
  background: #ff3b30;
  color: #ffffff;
  font-weight: 650;
}

.uph-task-status.is-doing {
  background: rgba(0, 122, 255, 0.13);
  color: #0066d6;
  font-weight: 600;
}

/* 未完成 / 未开始：中性石板色描边圈（刻意不用橙色，避免像「计分」） */
.uph-task-status.is-todo {
  background: rgba(118, 118, 128, 0.09);
  color: #48484a;
  border: 0.5px solid rgba(60, 60, 67, 0.18);
}

.uph-task-status.is-unknown {
  background: rgba(118, 118, 128, 0.08);
  color: rgba(60, 60, 67, 0.52);
  font-weight: 500;
}

/* 计分 / 不计分 / 计分未知 胶囊 */
.uph-task-scoring {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  height: 16px;
  padding: 0 5px;
  border-radius: 5px;
  font-size: 9.5px;
  line-height: 1;
  white-space: nowrap;
}

/* 计分：暖金（“影响成绩”） */
.uph-task-scoring.is-scored {
  background: rgba(255, 159, 10, 0.14);
  color: #b25000;
  border: 0.5px solid rgba(255, 159, 10, 0.34);
  font-weight: 600;
}

/* 不计分：安静灰虚线框 */
.uph-task-scoring.is-ungraded {
  background: rgba(118, 118, 128, 0.07);
  color: rgba(60, 60, 67, 0.5);
  border: 0.5px dashed rgba(60, 60, 67, 0.22);
}

/* 计分未知：极简弱化文字 */
.uph-task-scoring.is-unknown {
  padding: 0;
  color: rgba(60, 60, 67, 0.42);
}

.uph-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 28px 16px;
  border: 0;
  border-radius: 0;
  background: transparent;
  text-align: center;
}

.uph-empty-title {
  font-size: 13px;
  font-weight: 600;
  color: #1d1d1f;
}

.uph-empty-hint {
  max-width: 260px;
  color: rgba(60, 60, 67, 0.58);
  font-size: 11.5px;
  line-height: 1.55;
}

/* ----------------------------------------------------- 日志（macOS Console） */

.uph-log-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  flex-wrap: wrap;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.uph-log-toolbar .uph-select {
  width: auto;
  flex: 0 0 auto;
  height: 26px;
  font-size: 11px;
  color: rgba(60, 60, 67, 0.85);
}

.uph-log-toolbar .uph-btn {
  height: 26px;
  min-height: 26px;
  padding: 0 9px;
  font-size: 11px;
}

.uph-log-toolbar .uph-btn-icon {
  width: 11px;
  height: 11px;
}

.uph-spacer {
  flex: 1 1 auto;
}

.uph-log-view {
  display: flex;
  flex-direction: column;
  gap: 0;
  flex: 1 1 auto;
  min-height: 180px;
  overflow-y: auto;
  padding: 10px 11px;
  border-radius: 12px;
  border: 0;
  background: #1c1c1e;
  color: #e5e5ea;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 11px;
  line-height: 1.55;
  box-shadow:
    0 6px 18px -14px rgba(0, 0, 0, 0.7),
    0 0 0 0.5px rgba(60, 60, 67, 0.20);
  user-select: text;
}

.uph-log-view .uph-empty {
  border: 0;
  background: transparent;
  padding: 12px 4px;
  color: #8e8e93;
  font-family: inherit;
  align-items: flex-start;
  text-align: left;
}

.uph-log-line {
  display: flex;
  gap: 8px;
  padding: 1.5px 0;
  border-radius: 4px;
  word-break: break-word;
}

.uph-log-line:hover {
  background: rgba(255, 255, 255, 0.05);
}

.uph-log-time {
  flex: 0 0 auto;
  color: #8e8e93;
  font-variant-numeric: tabular-nums;
}

.uph-log-msg {
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.uph-log-line[data-level="success"] .uph-log-msg { color: #30d158; }
.uph-log-line[data-level="warning"] .uph-log-msg { color: #ffd60a; }
.uph-log-line[data-level="error"] .uph-log-msg { color: #ff453a; }
.uph-log-line[data-level="debug"] .uph-log-msg { color: #64d2ff; }
.uph-log-line[data-level="info"] .uph-log-msg { color: #e5e5ea; }

/* ------------------------------------------------ 设置（iOS Inset Grouped） */

.uph-settings {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
  padding-bottom: 6px;
  user-select: text;
}

/* 卡片不参与 flex 收缩，否则会裁掉行内容 */
.uph-settings > * {
  flex: 0 0 auto;
}

.uph-section-cap {
  font-size: 11px;
  font-weight: 600;
  color: rgba(60, 60, 67, 0.56);
  padding: 0 6px;
  margin: 2px 0 -3px;
}

.uph-group {
  display: block;
  padding: 0;
  overflow: hidden;
  border: 0;
  border-radius: 12px;
  background: #ffffff;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.04),
    0 0 0 0.5px rgba(60, 60, 67, 0.10);
}

/* 进阶选项：4 个披露行共用一张白卡 */
.uph-group-stack > .uph-group.is-collapsible {
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.uph-group-stack > .uph-group.is-collapsible + .uph-group.is-collapsible {
  border-top: 0.5px solid rgba(60, 60, 67, 0.11);
}

/* 披露行（Disclosure Row） */
.uph-group-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px;
  cursor: pointer;
  list-style: none;
  user-select: none;
  transition: background 0.15s ease;
}

.uph-group-summary::-webkit-details-marker {
  display: none;
}

.uph-group-summary::marker {
  content: "";
}

.uph-group-summary:hover {
  background: rgba(118, 118, 128, 0.05);
}

.uph-group-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  min-width: 0;
  color: #1d1d1f;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.uph-group-badge {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: rgba(60, 60, 67, 0.52);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
  white-space: nowrap;
}

.uph-group-badge.is-on {
  border: 0;
  background: transparent;
  color: #007aff;
}

.uph-chevron {
  flex: 0 0 auto;
  color: rgba(60, 60, 67, 0.35);
  font-size: 13px;
  line-height: 1;
  transition: transform 0.18s ease;
}

.uph-group[open] > .uph-group-summary .uph-chevron {
  transform: rotate(90deg);
}

.uph-group-body {
  display: block;
  padding: 0 0 2px;
  border-top: 0.5px solid rgba(60, 60, 67, 0.09);
  background: rgba(249, 249, 251, 0.88);
}

/* api-more：大模型 API 白卡内部的披露行 */
.uph-sub-collapse {
  display: block;
  border-top: 0.5px solid rgba(60, 60, 67, 0.11);
  background: transparent;
}

.uph-sub-collapse > .uph-group-body {
  border-top: 0.5px solid rgba(60, 60, 67, 0.09);
}

.uph-sub-collapse[open] > .uph-group-summary .uph-chevron {
  transform: rotate(90deg);
}

/* 设置行：左标签 + 右输入（内缩细线分隔） */
.uph-field {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
}

.uph-field + .uph-field::before {
  content: "";
  position: absolute;
  top: 0;
  left: 12px;
  right: 0;
  height: 0.5px;
  background: rgba(60, 60, 67, 0.11);
}

.uph-field.is-stacked {
  align-items: stretch;
  flex-direction: column;
  gap: 4px;
}

.uph-field-label {
  flex: 0 0 auto;
  max-width: 52%;
  color: #1d1d1f;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.uph-field-hint {
  flex: 1 0 100%;
  margin-top: -1px;
  color: rgba(60, 60, 67, 0.45);
  font-size: 10px;
  line-height: 1.35;
}

.uph-field-control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.uph-field-control .uph-input {
  flex: 1 1 auto;
  width: auto;
  height: 24px;
  padding: 0 2px;
  text-align: right;
  background: transparent;
  color: rgba(60, 60, 67, 0.85);
  font-size: 12px;
  box-shadow: none;
}

.uph-field-control .uph-input:focus {
  padding: 0 6px;
  border-radius: 6px;
  background: rgba(118, 118, 128, 0.10);
  color: #007aff;
  box-shadow: 0 0 0 2px rgba(0, 122, 255, 0.24);
}

.uph-field-control .uph-select {
  flex: 0 0 auto;
  width: auto;
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  background: rgba(118, 118, 128, 0.10);
  color: #1d1d1f;
  font-size: 11.5px;
}

.uph-field-control .uph-btn.is-small {
  height: 24px;
  min-height: 24px;
  font-size: 11px;
  flex: 0 0 auto;
}

/* 密钥行：输入框 + 显示 / 隐藏按钮共用一行 */
.uph-secret-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.uph-secret-row .uph-input {
  flex: 1 1 auto;
}

/* Apple 绿色开关 */
.uph-switch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: 0 0 auto;
  color: rgba(60, 60, 67, 0.70);
  font-size: 11px;
  cursor: pointer;
}

.uph-switch > span {
  display: none;
}

.uph-switch input[type="checkbox"] {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  width: 36px;
  height: 21px;
  flex: 0 0 auto;
  margin: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(120, 120, 128, 0.24);
  cursor: pointer;
  transition: background 0.2s ease;
}

.uph-switch input[type="checkbox"]::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
  transition: transform 0.2s cubic-bezier(0.32, 0.72, 0, 1);
}

.uph-switch input[type="checkbox"]:checked {
  background: #34c759;
}

.uph-switch input[type="checkbox"]:checked::after {
  transform: translateX(15px);
}

.uph-form-error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 10px;
  border: 0;
  border-radius: 10px;
  background: rgba(255, 59, 48, 0.10);
  color: #d70015;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
}

.uph-form-note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 10px;
  border: 0;
  border-radius: 10px;
  background: rgba(52, 199, 89, 0.12);
  color: #248a3d;
  font-size: 11px;
  line-height: 1.45;
}

.uph-api-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(142, 142, 147, 0.14);
  color: rgba(60, 60, 67, 0.72);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.uph-api-status.is-ok {
  background: rgba(52, 199, 89, 0.14);
  color: #248a3d;
}

.uph-api-status.is-fail {
  background: rgba(255, 59, 48, 0.12);
  color: #d70015;
}

.uph-api-status.is-testing {
  background: rgba(0, 122, 255, 0.12);
  color: #0066d6;
}

.uph-group-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px;
}

.uph-group-body > .uph-group-actions:first-child {
  padding-top: 8px;
}

.uph-import-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0 8px 8px;
  padding: 8px;
  border: 0;
  border-radius: 10px;
  background: rgba(0, 122, 255, 0.06);
}

/* 粘性底部保存栏（磨砂） */
.uph-settings-footer {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  flex: 0 0 auto;
  margin: 2px -12px -12px;
  padding: 8px 12px 10px;
  border-top: 0.5px solid rgba(60, 60, 67, 0.11);
  background: rgba(249, 249, 251, 0.92);
  backdrop-filter: blur(18px) saturate(1.6);
  -webkit-backdrop-filter: blur(18px) saturate(1.6);
  box-shadow: 0 -6px 16px -14px rgba(0, 0, 0, 0.45);
}

.uph-footer-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 0;
}

.uph-btn.is-save {
  width: 100%;
  height: 34px;
  min-height: 34px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.uph-dirty-hint {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #c96a00;
  font-size: 11px;
  font-weight: 550;
  white-space: nowrap;
}

.uph-dirty-hint::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ff9500;
}

/* ------------------------------------------------------------------- toast */

.uph-toast {
  position: absolute;
  left: 50%;
  bottom: 12px;
  z-index: 2;
  max-width: calc(100% - 24px);
  padding: 7px 12px;
  border-radius: 10px;
  background: rgba(28, 28, 30, 0.90);
  backdrop-filter: blur(14px) saturate(1.6);
  -webkit-backdrop-filter: blur(14px) saturate(1.6);
  color: #f2f2f7;
  font-size: 11px;
  line-height: 1.35;
  box-shadow:
    0 10px 24px -10px rgba(0, 0, 0, 0.55),
    0 0 0 0.5px rgba(255, 255, 255, 0.10) inset;
  opacity: 0;
  transform: translate(-50%, 6px);
  pointer-events: none;
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.uph-toast.is-visible {
  opacity: 1;
  transform: translate(-50%, 0);
}

.uph-toast.is-error {
  background: rgba(215, 0, 21, 0.94);
}

.uph-toast.is-success {
  background: rgba(36, 138, 61, 0.94);
}

/* --------------------------------------------------------------- scrollbar */

.uph-task-list::-webkit-scrollbar,
.uph-settings::-webkit-scrollbar,
.uph-log-view::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.uph-task-list::-webkit-scrollbar-thumb,
.uph-settings::-webkit-scrollbar-thumb {
  border: 2px solid transparent;
  border-radius: 999px;
  background: rgba(142, 142, 147, 0.45);
  background-clip: content-box;
}

.uph-log-view::-webkit-scrollbar-thumb {
  border: 2px solid transparent;
  border-radius: 999px;
  background: rgba(235, 235, 245, 0.28);
  background-clip: content-box;
}

.uph-task-list::-webkit-scrollbar-track,
.uph-settings::-webkit-scrollbar-track,
.uph-log-view::-webkit-scrollbar-track {
  background: transparent;
}

/* ------------------------------------------------------------- small screen */

@media (max-width: 460px) {
  .uph-panel {
    width: calc(100vw - 16px);
  }

  .uph-field {
    align-items: stretch;
    flex-direction: column;
    gap: 4px;
  }

  .uph-field-label {
    max-width: 100%;
  }

  .uph-field-control {
    justify-content: flex-start;
  }

  .uph-field-control .uph-input {
    text-align: left;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}
`;

export default WORKBENCH_STYLES;
