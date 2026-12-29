# UnipusAI-Helper · 油猴 / 脚本猫版（Userscript）

把桌面版的核心能力搬进浏览器：**无需 Python、无需 Selenium、无需驱动与本机端口**，安装一个
`.user.js` 即可在 U 校园 AI 版网页里使用磨砂悬浮工作台完成扫描、批量处理与控分。

- 当前版本：`v1.0.0-rc.1`（[更新日志](../CHANGELOG.md)）
- 成品文件：`dist/unipus-ai-helper.user.js`（构建产物，直接安装这个文件）
- 源码目录：`userscript/`（TypeScript + esbuild + vitest）

---

## 一、安装

### 1. 安装脚本管理器

| 脚本管理器 | 浏览器 | 说明 |
| --- | --- | --- |
| **Tampermonkey（油猴 / 篡改猴）** | Edge / Chrome / Firefox / Safari | 最通用，推荐 |
| **ScriptCat（脚本猫）** | Edge / Chrome | 国产实现，支持 `GM_*` 与后台脚本 |

> [!IMPORTANT]
> **首次使用油猴（Edge / Chrome）必做**：在浏览器扩展管理页（`edge://extensions/` 或 `chrome://extensions/`）找到 **篡改猴（Tampermonkey）** → 点击 **「详细信息」** → 打开 **「允许用户脚本」** 开关，否则脚本不会在页面生效。

### 2. 安装本脚本

**方式 A：拖拽安装（最简单）**

1. 打开脚本管理器的「管理面板」；
2. 把 `dist/unipus-ai-helper.user.js` 直接拖进浏览器窗口；
3. 在确认页点击「安装」。

**方式 B：新建脚本粘贴**

1. 面板里点击「+ / 添加新脚本」；
2. 全选清空编辑器内容，粘贴 `dist/unipus-ai-helper.user.js` 全文；
3. `Ctrl + S` 保存。

**方式 C：本地文件 URL**

Chrome / Edge 需先在扩展详情页打开「允许访问文件 URL」，然后把
`file:///.../dist/unipus-ai-helper.user.js` 拖入浏览器即可安装。

### 3. 生效检查

覆盖更新后，刷新已打开的教材标签页以加载新版本。

打开 <https://ucloud.unipus.cn/home>（或任一课程目录页），右下角出现悬浮工作台即安装成功；
脚本管理器的菜单里应能看到 6 条命令（见「五、菜单命令」）。

> [!IMPORTANT]
> 脚本声明了 `@match https://ipub.unipus.cn/*` 且**没有** `@noframes`：v3 教材的答题页面是跨域
> iframe，必须允许注入子框架才能作答。请勿手动给脚本添加 `@noframes`。

---

## 二、核心特性

- **Shadow DOM 悬浮工作台**：样式与宿主页面完全隔离，可拖动、可折叠、可隐藏，位置/折叠/
  隐藏/当前 Tab 全部持久化到 `GM_getValue`，刷新后保持原样。
- **双代播放器适配**：兼容旧版 `course-v2`（`ucontent.unipus.cn`）与新版 ipublish
  `course-v3`（`ipub.unipus.cn` 子框架，父页面通过 `postMessage` 桥接）。
- **新版 Vocabulary 词汇学习**：在任务列表选择 Vocabulary（词汇或词汇学习）纯文本任务，
  脚本会展开当前章节内的折叠词表并依次滚动浏览。浏览结束后，请用教材左上角的“返回”
  回到课程目录核对进度。脚本日志只表示本地浏览结束，完成状态以平台记录为准。
- **官方答案接口优先**：客观题优先拉取平台官方答案，命中即跳过原文读取、音频转写与 AI 调用；
  未命中的题目自动回落到大模型。
- **OpenAI 兼容大模型**：任意 OpenAI 兼容接口（自建网关、公益站、官方 API 均可），
  设置页内置「测试接口」一键连通性检测。
- **虚拟麦克风注入**：把题目原声或 TTS 合成音频写入 `MediaStream`，直接喂给网页录音器，
  无需真实麦克风、无需系统级虚拟声卡。
- **浏览器内在线 STT / TTS**：听力与视频转写走浏览器内的 STT HTTP 接口，主观口语题走
  TTS（OpenAI 兼容或自定义 HTTP）合成后注入，省去本地 FFmpeg 与 Whisper 安装。
- **跨页断点续跑**：目录页与播放器页是两次整页加载，运行态写入 `GM_setValue` 会话；
  完成后自动取消勾选，停止后保留剩余选择，重新「批量处理勾选」即从断点继续。
- **目标正确率控分**：可设置目标正确率与分数阈值，自动在「按答案填」与「故意错几题」
  之间取平衡，避免满分异常。
- **SPA 路由感知**：`ucloud.unipus.cn` 是 React 单页应用，从 `/home` 点卡片进入
  `/app/cmgt/resource-detail/{id}` 不会整页刷新；脚本监听 `popstate` / `hashchange`
  并轻量包装 `history.pushState` / `replaceState`，实时刷新页面类型判断。
- **学习时长模式**：工作台顶部支持切换「自动作答 / 学习时长」双模式，提供预设与自定义总时长、自然波动分段与护栏抽样/轮播、仅挂当前页、跳过本题动态重分摊、断点续挂、静音自动播放与温和保活。勾选 **「挂满后提交」** 后，每段停留时长挂满即在当前页面自动作答并提交，提交完成后再进入下一题（边刷时长边提交）。
- **配置导入导出**：设置页可一键导出 / 导入 JSON（含 API、STT/TTS、控分、跳过策略等），
  方便多设备同步与备份。

### 与 Python 桌面版的对照

| 能力 | Python 桌面版 | 浏览器 Userscript 版 |
| --- | --- | --- |
| 运行环境 | 需 Python、Selenium、Edge/Chrome 驱动 | 只需浏览器 + 脚本管理器 |
| 界面 | PySide6 / QML 独立窗口 | 页面内 Shadow DOM 悬浮工作台 |
| 虚拟麦克风 | 系统级音频设备 / 浏览器注入脚本 | **纯浏览器**注入 `MediaStream`（`window.__ucRec`） |
| 听力 / 视频转写 | 本地 FFmpeg + Whisper | **在线 STT 接口**（浏览器内直连，无本地依赖） |
| 口语作答 | 本地 TTS + 虚拟麦克风 | **在线 TTS**（OpenAI 兼容 / 自定义 HTTP）后注入麦克风 |
| 教材图片 | 截图 + 本地文件 | **图片直取**：直接读取页面图片并转为 data URL 交给多模态模型，无需落盘/截图工具 |
| 跨页续跑 | 进程内状态 + `config.json` | `GM_setValue` 会话 + 标签页心跳独占 |
| 配置存储 | `config.json` | `GM_getValue('unipus.config.v1')`（可导出 JSON） |
| 官方答案接口 | 支持 | 支持（同一套 `answer_api_*` 参数） |
| 登录态 | 浏览器 Cookie / `token_full` | 自动读取网页实时 JWT |

---

## 三、常用使用流程

### 1. 目录页扫描

1. 登录 <https://ucloud.unipus.cn> 并进入某门课程的目录页
   （`/app/cmgt/resource-detail/{id}`）；
2. 等任务列表渲染完成，点击工作台「任务」Tab 的 **「扫描全部」**（整门课程）或
   **「扫描本单元」**；
3. 扫描结果会列出每项任务的单元、标题和计分状态。每次扫描后从空选择开始，可逐项勾选或点击「未完成必修」等快捷按钮。
   切换到其他教材的目录时，工作台会清空上一教材的扫描结果，等候重新扫描。

### 2. 开始批量处理

1. 在任务列表里按需勾选 / 取消（支持关键词搜索、状态筛选、**排除不计分**）；
2. 点击 **「批量处理勾选」**，脚本会逐项打开任务、作答、提交，再回到目录处理下一项；
3. 处理中可随时 **「停止」**：已完成项自动取消勾选，剩余选择保留；再次点击「批量处理勾选」即
   **断点续跑**。

### 3. 单页快捷处理

已经手动打开某个播放器 / 内容页时，直接点击 **「处理当前页」**，脚本只处理当前这一页，
不改变批量队列。

### 4. 目标正确率控分

在设置 Tab 里调整：

- `target_accuracy`：目标正确率（如 `85`），用于在客观题里保留少量错题；
- `score_threshold`：目标分数阈值；`record_score_threshold`：跟读 / 口语的最低分阈值；
- `skip_record_mode`：`关闭 / 仅跟读 / 全部录音`，用于跳过不想做的录音题；
- `vocab_record_enabled`：词汇跟读题是否逐词录音（默认开启）；关闭时只逐词翻页、不录音。

> [!TIP]
> 想「全对」就把 `target_accuracy` 设为 `100`；想稳一点（避免满分可疑）建议 85–95。

### 5. 配置导入导出

- 工作台默认使用浅色，可在设置 Tab 切换「深色模式」，主题单独保存。
- 切换服务商、语音预设或选择模型后，点击「保存配置」生效；「放弃修改」可恢复上次保存的配置。
- **导出**：设置 Tab → **「导出 JSON」**，配置会显示在文本框并下载为文件；
- **导入**：设置 Tab → **「导入 JSON」** → 粘贴 JSON → **「应用导入」**；
- **恢复默认**：**「恢复默认」**（会二次确认）；
- 官方答案缓存占空间时，用 **「清除答案缓存」** / **「清除官方答案缓存」** 菜单项清理。

---

## 四、设置项速查

| 分组 | 字段 | 说明 |
| --- | --- | --- |
| 大模型 | `base_url` / `api_key` / `model` | OpenAI 兼容接口，三者填全才算「已配置」 |
| 大模型 | `max_tokens` / `temperature` | 生成上限与随机度 |
| 官方答案 | `answer_api_enabled` / `answer_api_host` / `answer_api_secret` / `answer_api_open_id` / `answer_api_timeout` | 官方答案接口（默认开启；Host 留空时使用内置默认 `ucontent.unipus.cn`） |
| 官方答案 | `answer_api_cache` | 本地缓存命中结果，加速重复题目 |
| 控分 | `target_accuracy` / `score_threshold` / `record_score_threshold` / `skip_record_mode` | 见上文「目标正确率控分」 |
| 语音 | `stt_enabled` / `stt_base_url` / `stt_api_key` / `stt_model` | 浏览器内在线语音转写 |
| 语音 | `tts_engine`(`off`/`openai`/`custom`) / `tts_base_url` / `tts_api_key` / `tts_model` / `tts_voice` / `tts_custom_url` | 口语作答合成 |
| 行为 | `auto_submit` / `video_playback_rate` / `exclude_ungraded` / `vocab_record_enabled` | 自动提交、视频倍速、排除不计分、词汇题逐词录音（关闭=只翻页不录音） |
| 高级 | `token_full` / `debug_mode` | 手动粘贴登录 token、显示调试日志 |

---

## 五、菜单命令

脚本管理器的扩展菜单里固定提供 6 条命令（幂等注册，不会重复）：

1. **显示 / 隐藏 U校园 AI 工作台**
2. **折叠 / 展开 U校园 AI 工作台**
3. **重置工作台位置**
4. **快速处理当前页**（等价于工作台的「处理当前页」）
5. **清除官方答案缓存**
6. **导出当前页面结构快照**（脱敏诊断 JSON，反馈解析问题时可附上）

隐藏后工作台只是 `display: none`，用菜单第 1 条（或刷新页面）即可重新唤出。

---

## 六、隐私与安全

- 所有配置（含 API Key、登录 token）只保存在脚本管理器的本地存储里，**不会上传**到任何第三方；
- 除你自行配置的大模型 / STT / TTS / 官方答案接口外，脚本不会主动外发数据；
- 导出 JSON 含明文密钥，分享前请务必清空敏感字段。

---

## 七、本地开发与测试

### 1. 环境

- Node.js 18+（推荐 20/22）
- 首次安装依赖：

```powershell
npm --prefix userscript install
```

### 2. 常用命令

```powershell
# 构建成品（输出到仓库根目录 dist/unipus-ai-helper.user.js）
npm --prefix userscript run build

# 类型检查（tsc --noEmit）
npm --prefix userscript run typecheck

# 全量单元测试（vitest，含成品包离线冒烟测试）
npm --prefix userscript run test

# 一条龙：typecheck + test + build
npm --prefix userscript run check
```

> [!NOTE]
> `tests/bundle_smoke.test.ts` 直接执行 `dist/unipus-ai-helper.user.js`（校验 UserScript Header、
> 语法合法性、顶层窗口挂载、6 条 GM 菜单、`GM_xmlhttpRequest` 返回 `undefined` 时仍能完成请求、
> 子 iframe 不重复挂载、SPA 路由切换后 `pageKind` 自动刷新）。
> **改动源码后请先 `npm --prefix userscript run build`，再跑 `test`**，否则冒烟测试跑的是旧产物。

### 3. 目录结构

```
userscript/
├─ src/
│  ├─ index.ts            # 唯一总入口：document-start 钩子、顶层/iframe 分流、调试句柄
│  ├─ api/                # 大模型客户端、官方答案接口、登录 token、STT/TTS
│  ├─ browser/            # document-start 安装器、目录扫描、DOM 工具、FrameBridge、播放器识别
│  ├─ core/               # 配置、GM 抽象层、日志、加解密、控分、答案解析
│  ├─ engine/             # AppRunner（顶层控制器）、SessionStore、SPA 路由感知
│  ├─ solvers/            # v2 / v3 题型解析与执行、编排器、媒体与口语求解
│  └─ ui/                 # Shadow DOM 悬浮工作台与样式
├─ tests/                 # vitest 单元测试 + 成品包冒烟测试
└─ scripts/build.mjs      # esbuild 打包 + 注入 UserScript Header
```

### 4. 调试技巧

- 页面控制台可访问只读句柄：`window.__unipusHelper`
  （`mode` / `runner` / `ui` / `snapshot()` / `logs()`）；
- 虚拟麦克风：`window.__ucRec`；提交与评测网络监控：`window.__unipusSubmitMonitor`；
- 打开设置里的 **调试日志** 可在「日志」Tab 看到脱敏后的详细过程（API Key、token 自动打码）；
  日志默认跟随最新消息，向上滚动可暂停跟随，滚回底部或点击「回到最新」即可恢复；
  日志会跨页保留最近 300 条（目录 → 播放器 → 目录 跳转后不丢），可用「导出」保存为 txt；
- 解析题数不对 / 官方答案结构不匹配时，点「导出结构」（或菜单「导出当前页面结构快照」）
  保存脱敏的 `unipus-page-structure-*.json`，其中 `sanitizedHtml` 保留完整 class 与层级。

---

## 八、常见问题

**Q：装了脚本但右下角没有工作台？**
先确认脚本管理器中该脚本为「启用」状态，并且 URL 命中 `@match`；再刷新页面。若仍未出现，
检查浏览器扩展的「允许运行用户脚本」「允许在无痕/隐私窗口运行」是否开启。

**Q：任务页扫不出题目 / 一直提示页面不支持？**
确认当前是课程目录页 `/app/cmgt/resource-detail/{id}`，不是首页 `/home`；若从首页点卡片进来，
工作台会自动识别 SPA 路由（仍建议刷新一次以确保页面数据加载完毕）。

**Q：v3 教材（`ipub.unipus.cn`）答题无反应？**
删除脚本 Header 中手工添加的 `@noframes`（成品包默认没有），并把 `ipub.unipus.cn` 与
`ucontent.unipus.cn` 都加入脚本管理器的允许域名列表（Tampermonkey 默认允许）。

**Q：`GM_xmlhttpRequest` 报「failed to start」？**
已修复：ScriptCat / 部分油猴实现对 `GM_xmlhttpRequest` 返回 `undefined`（请求仍正常发出），
新版只在**同步抛错**时才判定失败。

**Q：提示「另一标签页正在批量处理」？**
跨页续跑使用标签页心跳独占，同一时间只允许一个标签页跑同一批次；关闭旧标签页或等其结束。

**Q：需要 Python 或浏览器驱动吗？**
不需要。Userscript 版完全跑在浏览器内；桌面版才是 Python + Selenium。

---

## 九、相关文档

- 桌面版说明：仓库根目录 `README.md`
- 变更记录：`CHANGELOG.md`
- 许可证：AGPL-3.0-or-later
