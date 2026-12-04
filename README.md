<h1 align="center">UnipusAI-Helper</h1>

<p align="center">
  U 校园 AI 版自动化学习辅助工具 —— 轻量即用的 <b>油猴脚本版</b> 与 <b>Python 桌面版</b>
</p>

<p align="center">
  <img alt="Userscript" src="https://img.shields.io/badge/userscript-v0.1.1%20Beta-007AFF">
  <img alt="Desktop" src="https://img.shields.io/badge/desktop-v3.9.20-2561C7">
  <img alt="Manager" src="https://img.shields.io/badge/manager-Tampermonkey%20%7C%20ScriptCat-43B02A">
  <img alt="AI" src="https://img.shields.io/badge/api-OpenAI%20Compatible-111111">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPLv3-blue.svg"></a>
</p>

<p align="center">
  <a href="https://ysjohnson.github.io/UnipusAI-Helper/"><b>✨ 在线交互体验</b></a> ·
  <a href="#版本选型">版本选型</a> ·
  <a href="#油猴脚本版">油猴脚本版</a> ·
  <a href="#支持题型">支持题型</a> ·
  <a href="#python-桌面版">Python 桌面版</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#更新日志">更新日志</a>
</p>


---

## 版本选型

> [!IMPORTANT]
> **油猴脚本版（`v0.1.1`）** 是后续主线版本，零环境依赖、装好即用；目前仍处于早期迭代阶段，与 Python 桌面版同步维护，后期将全面转向油猴脚本版。欢迎提前使用并通过 Issue 反馈问题。

| 对比项 | 油猴脚本版（`v0.1.1`） | Python 桌面版（`v3.9.20`） |
| --- | --- | --- |
| **适用场景** | **推荐首选**，开箱即用 | 需要本地离线 Whisper 转写或本地 TTS |
| **运行依赖** | 浏览器 + Tampermonkey / ScriptCat | Python 3.9+、Selenium、FFmpeg、浏览器驱动 |
| **界面形态** | 页面内磨砂悬浮工作台（Shadow DOM 隔离） | PySide6 / QML 独立桌面窗口 |
| **官方答案接口** | 支持（客观题优先直填，可不配 AI） | 支持 |
| **音视频与口语** | 样音题纯浏览器虚拟麦克风直注；支持在线 STT / TTS | 本地 Whisper 转写 + Edge-TTS / Windows SAPI5 |
| **问题反馈** | 一键导出脱敏日志与页面结构快照（JSON） | 运行日志 |

---

## 油猴脚本版


### 界面预览

> 网页版内置了完整的交互演示，可直接点进 [**在线交互体验**](https://ysjohnson.github.io/UnipusAI-Helper/)。

| 任务页 | 日志页 | 设置页 |
| :---: | :---: | :---: |
| <img src="docs/images/js1.png" alt="油猴脚本版任务页" width="240" /> | <img src="docs/images/js2.png" alt="油猴脚本版日志页" width="240" /> | <img src="docs/images/js3.png" alt="油猴脚本版设置页" width="240" /> |

### 核心特性

- **悬浮工作台**：Shadow DOM 样式隔离，支持拖动、折叠与隐藏；按单元分组折叠任务，清晰标识必修/选修、计分/不计分与完成状态。
- **执行体验优化**：开始处理自动切到日志页并可一键停止，完成后自动返回任务页；支持跨页断点续跑。
- **双代播放器适配**：兼容旧版 `course-v2`（`ucontent.unipus.cn`）与新版 `course-v3`（`ipub.unipus.cn` 跨域 iframe 桥接）。
- **官方答案优先 + AI 兜底**：客观题优先拉取官方答案（按天缓存），主观题及未命中题目自动回落 OpenAI 兼容大模型；支持目标正确率控分与词汇跟读开关。
- **纯浏览器虚拟麦克风**：通过 Web Audio API 将原声或在线 TTS 音频注入网页录音器，无需真实麦克风或虚拟声卡。
- **一键诊断导出**：日志页内置「导出」日志与「导出结构」脱敏快照，便于快速定位未适配页面。

### 快速安装

1. **安装脚本管理器**（二选一）：
   - [Tampermonkey（篡改猴）](https://www.tampermonkey.net/)（Edge / Chrome / Firefox / Safari，推荐）
   - [ScriptCat（脚本猫）](https://docs.scriptcat.org/)（Edge / Chrome）
2. **开启「允许用户脚本」（首次使用必做）**：
   - 打开 `edge://extensions/`（Chrome 为 `chrome://extensions/`）→ 找到 **篡改猴** → 点 **「详细信息」** → 打开 **「允许用户脚本」**（旧版 Chromium 需开启右上角「开发人员模式」）。

   | ① 点击篡改猴「详细信息」 | ② 开启「允许用户脚本」开关 |
   | :---: | :---: |
   | ![点击篡改猴详细信息](docs/images/tampermonkey1.png) | ![勾选允许用户脚本](docs/images/tampermonkey2.png) |

3. **安装脚本**：
   - 前往 [Releases](https://github.com/YSJohnson/UnipusAI-Helper/releases) 下载最新 `unipus-ai-helper.user.js`，拖入浏览器确认安装；
   - 或从源码构建（Node.js 18+）：
     ```bash
     cd userscript
     npm install
     npm run build
     # 产物输出至根目录 dist/unipus-ai-helper.user.js
     ```
4. **生效确认**：登录 <https://ucloud.unipus.cn/home> 或进入课程页面，出现 `UnipusAI-Helper` 悬浮窗即安装成功。

> [!NOTE]
> 请勿在脚本管理器中手动开启 `@noframes`，否则新版 `course-v3`（`ipub.unipus.cn`）子框架无法注入作答。

### ⚠️ 首次使用：允许跨源访问

> [!IMPORTANT]
> 请求大模型 API 或官方答案接口时，篡改猴会弹出 **「一个用户脚本试图访问跨源资源」**：
> - 推荐点击左下角 **「总是允许全部域名」**，避免切换模型或子域名时反复弹窗（也可逐个点「总是允许此域名」）。
> - **请勿点拒绝或放任超时**，否则 AI 作答与官方答案拉取会失败。

<p align="center">
  <img src="docs/images/tampermonkey3.png" alt="油猴跨源资源访问提示：点击总是允许全部域名（推荐）或总是允许" width="760" />
</p>

### 快速上手

1. **配置**：在工作台 **「设置」** 填写接口地址、API Key 与模型名称，点「测试接口」确认连通后 **「保存配置」**（仅做官方答案覆盖的客观题可留空）。
2. **批量处理**：在课程目录页点 **「扫描全部」** 或 **「扫描本单元」** → 勾选任务（支持筛选未完成必修 / 排除不计分）→ 点 **「批量处理勾选」**。
3. **单页处理**：已打开具体题目页时，直接点击 **「处理当前页」**。

---

## 支持题型

油猴脚本版与 Python 桌面版共用同一套题型策略：

| 类别 | 已适配题型 | 处理方式 |
| --- | --- | --- |
| 选择与判断 | 单选、多选、判断、独立单元测试 | 自动解析题干与选项并点击作答 |
| 填空与词汇 | 普通填空、选词填空、下拉填空、首字母搭配填空、中文括注填空 | 自动读取关联学习材料/词汇表，扣除题面已给首字母并分批填写 |
| 匹配与排序 | 人物 / 段落匹配、拖拽排序、React Flow 连线 | 自动识别顺序与对应关系，通过受控事件或拖拽完成 |
| 阅读与主观题 | 阅读问答、翻译、写作、视频 Summary、讨论区发帖、量表滑块评估、自评清单 | 结合上下文生成内容写入并提交；量表/自评类直接勾选提交 |
| 音视频与口语 | 音视频播放、视频弹窗题、词汇/句子/段落跟读、主观口语、角色扮演、带图口语 | 播放音视频并处理弹窗题；跟读注入原声，主观口语由 TTS 合成注入；带图题开启 `screenshot` 交多模态模型 |

> [!NOTE]
> **不在适配范围**：AI 实时口语对话、多文件 / 附件上传类任务会自动识别并跳过，请在平台内手动完成。

---

## Python 桌面版

Python 桌面版（`v3.9.20`）适合需要本地离线 Whisper 转写或本地 TTS 的场景，详细安装、配置与图文教程见下方折叠内容：

<p align="center">
  <img src="docs/images/1.png" alt="UnipusAI-Helper Python 桌面工作台" width="860" />
</p>

<details>
<summary><b>展开查看 Python 桌面版：环境要求与安装启动（Windows / macOS）</b></summary>

### 环境要求

- **系统**：Windows 10 / 11、macOS（Apple Silicon / Intel）
- **Python**：3.9+（推荐 3.10–3.13）
- **浏览器**：Microsoft Edge 或 Google Chrome
- **FFmpeg**：用于本地音频转写（Windows 首次检查可自动下载；macOS 用 Homebrew 安装）
- **大模型 API（可选）**：OpenAI 兼容接口；留空时仍可用官方答案接口完成客观题

### Windows

```powershell
git clone https://github.com/YSJohnson/UnipusAI-Helper.git
cd UnipusAI-Helper
py -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe UnipusAI_Helper.py
```

使用 [uv](https://docs.astral.sh/uv/) 安装：

```powershell
uv pip install --python .venv\Scripts\python.exe -r requirements.txt
uv pip check --python .venv\Scripts\python.exe
```

### macOS

```bash
brew install ffmpeg                     # 语音转写需要
brew install --cask microsoft-edge      # 默认浏览器；用 Chrome 可改 google-chrome
```

启动方式（二选一）：

- **脚本启动（推荐）**：
  ```bash
  git clone https://github.com/YSJohnson/UnipusAI-Helper.git
  cd UnipusAI-Helper
  bash scripts/UnipusAI-Helper.command
  ```
  也可在访达双击 `scripts/UnipusAI-Helper.command`（首次若拦截，右键「打开」或执行 `chmod +x scripts/UnipusAI-Helper.command`）。
- **手动启动**：
  ```bash
  git clone https://github.com/YSJohnson/UnipusAI-Helper.git
  cd UnipusAI-Helper
  python3 -m venv .venv
  .venv/bin/pip install -r requirements.txt
  .venv/bin/python UnipusAI_Helper.py
  ```

### 更新与启动参数

`config.json` 已加入 `.gitignore`，拉取更新不会覆盖本地配置：

```powershell
git pull
.venv\Scripts\python.exe -m pip install -r requirements.txt   # macOS 改为 .venv/bin/pip
```

环境已就绪但检测误判时可跳过启动检查：

```powershell
.venv\Scripts\python.exe UnipusAI_Helper.py --skip-check
```

</details>

<details>
<summary><b>展开查看 Python 桌面版：配置说明（config.json）</b></summary>

配置文件位于根目录 `config.json`（已忽略，切勿提交）。首次启动无配置文件时自动弹出配置窗口；后续在左侧栏 **「配置」** 修改并重启生效。

```json
{
  "username": "",
  "password": "",
  "url": "https://uai.unipus.cn/sso/index.html?service=https%3A%2F%2Fucloud.unipus.cn%2Fhome",
  "api_key": "",
  "base_url": "",
  "model": "",
  "max_tokens": 32768,
  "temperature": 0.3,
  "record_score_threshold": 70,
  "score_threshold": 80,
  "target_accuracy": 100,
  "skip_record_mode": "off",
  "token_full": "",
  "debug_mode": false,
  "tts_engine": "auto",
  "tts_voice": "",
  "tts_proxy": "",
  "screenshot": false,
  "answer_api_enabled": true,
  "browser": "edge"
}
```

#### 必填配置

| 字段 | 说明 |
| --- | --- |
| `username` | U 校园 AI 版账号 |
| `password` | U 校园 AI 版密码 |

#### 大模型 API 配置（可选）

仅做官方答案覆盖的客观题可留空；需作答主观题、口语写稿或兜底作答时完整填写：

| 字段 | 说明 |
| --- | --- |
| `api_key` | 大模型接口密钥 |
| `base_url` | OpenAI 兼容接口地址，如 `https://api.deepseek.com/v1`、`https://api.siliconflow.cn/v1` |
| `model` | 对应接口的模型名称 |

#### 进阶配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | U 校园 SSO 地址 | 登录入口，保持默认即可 |
| `max_tokens` | `32768` | 最大输出 token 数，接口不支持时自动减半重试 |
| `temperature` | `0.3` | 生成温度（`0–2`） |
| `record_score_threshold` | `70` | 录音/朗读/My Voice 自动重做达标分（`0–100`） |
| `score_threshold` | `80` | 其余题型自动重做达标分（`0–100`） |
| `target_accuracy` | `100` | **[实验性]** 客观题目标正确率（`100` 关闭；支持单值如 `85` 或区间如 `"80-90"`），自动联动放宽重做阈值 |
| `skip_record_mode` | `"off"` | **[实验性]** 跳过录音模式：`off` / `follow_aloud`（仅跳过跟读/配音）/ `all`（跳过全部录音） |
| `browser` | `"edge"` | 浏览器后端：`edge` / `chrome` |
| `screenshot` | `false` | 发送题目截图给多模态模型（带图题需开启） |
| `tts_engine` | `"auto"` | 主观录音合成：`auto`（`edge` 失败回退 `sapi`）/ `edge` / `sapi` / `off` |
| `tts_voice` | `""` | TTS 音色，留空使用默认英语音色 |
| `tts_proxy` | `""` | `edge-tts` 代理地址（如 `http://127.0.0.1:7890`） |
| `token_full` | `""` | 认证兜底 Token，正常登录留空 |
| `answer_api_enabled` | `true` | **[实验性]** 启用官方答案接口；设为 `false` 则纯 AI 作答 |
| `debug_mode` | `false` | 开启调试日志 |

</details>

<details>
<summary><b>展开查看 Python 桌面版：图文使用指南</b></summary>

1. 启动主程序并等待环境检查通过，浏览器自动登录后如遇验证码请手动完成。
2. 工作台右上角显示 **「就绪」** 即登录成功；可手动点 **「测试接口」** 检验大模型连通性。

![工作台就绪状态](docs/images/2.png)

3. 在浏览器进入目标课程的教程目录页：

![U 校园教程目录页面](docs/images/5.png)

4. 点击 **「扫描全部单元」** 或 **「扫描当前单元」**（可勾选「排除不计分题目」）→ 点 **「开始处理」** 批量执行，随时可停止并断点续跑。
5. 手动打开单题时，直接点 **「处理当前页」** 作答：

![单页题目作答示例](docs/images/7.png)

6. 作答完成后自动提交并进入答题小结：

![自动提交后的答题小结](docs/images/3.png)

</details>

---

## 常见问题

**误点了篡改猴跨源提示的「拒绝」怎么恢复？**

打开篡改猴管理面板 → 点击本脚本 → **「设置」** → 在「XHR 安全 / 用户域名白名单」中重新允许对应域名即可。

**遇到未适配题型、作答异常或个别题目得分偏低怎么办？**

不同教材的页面结构差异较大，且部分题目强依赖上下文或图片（带图题请先开启 `screenshot` 并使用多模态模型）。遇到异常时，请在题目页打开工作台 **「日志」** → 点击 **「导出结构」** 和 **「导出」**（已自动脱敏隐藏 Token 与密钥），附在 Issue 中即可快速定位修复。

**油猴脚本版如何处理听力转写与无样音口语题？**

- 自带原声的词汇/句子/段落跟读、角色扮演直接注入原声，无需配置语音接口。
- 听力转写与无样音自由口语可在 **「设置 → 进阶选项 → 语音识别与合成 (STT / TTS)」** 配置 OpenAI 兼容或自定义 HTTP 接口；未配置时自动安全跳过。

**如何控制客观题正确率（`target_accuracy`）与跳过跟读（`skip_record_mode`）？**

- **`target_accuracy`**（默认 `100` 关闭）：可填单值（`85`）或区间（`"80-90"`）。脚本先求正确解，再按客观题配额将部分小题改为合法错项（不扰动主观题与录音题），并自动放宽重做阈值、守住新版播放器 60% 提交线。
- **`skip_record_mode`**（默认 `off`）：可选 `follow_aloud`（跳过跟读/角色扮演/配音，保留自由口语）或 `all`（跳过全部录音题）；跳过的任务取消本次勾选并继续后续任务。

**不想配置大模型 API，或者想只用大模型作答怎么办？**

官方答案接口覆盖客观题，主观题仍需大模型。未配置大模型时，遇到主观题或未命中题目会自动跳过并继续后续任务；想纯 AI 作答只需在设置中关闭 **「官方答案接口」**。

<details>
<summary><b>展开查看 Python 桌面版专属常见问题（Whisper / edge-tts / 浏览器模拟）</b></summary>

**带图口语 / 听力题答不出来怎么办？**

在配置中开启 `screenshot: true`（识图模式）并选用支持视觉的多模态模型，保存重启即可（会增加 token 消耗）。

**录音无声或 `edge-tts` 报 403 / 连接失败怎么办？**

确保 `edge-tts >= 7.3.1`；若网络受限可填写 `tts_proxy`，或直接改用 Windows 离线语音 `tts_engine: "sapi"`。

**首次处理听力/视频题等待较久正常吗？**

正常。首次转写会自动下载本地 Whisper `base` 模型（约 140 MB）并缓存，后续会明显加快。

**为什么模拟浏览器交互而不直接调接口上报？**

遵循平台正常交互流程风控更低、更稳妥；搭配响应较快的模型即可获得流畅体验。

</details>

---

## 项目目录结构

```text
UnipusAI-Helper/
├── userscript/                 # 油猴脚本版源码（TypeScript + esbuild + Vitest）
│   ├── src/                    # API、浏览器控制、双代题型求解器、编排器与工作台 UI
│   ├── scripts/                # 单文件 .user.js 打包与 Release Notes 提取脚本
│   ├── tests/                  # 单元测试与打包产物冒烟测试
│   └── README.md               # 脚本版开发与参数说明
├── website/                    # 项目展示官网（Vite + React + Tailwind）
├── UnipusAI_Helper.py          # Python 桌面版主入口
├── unipus_helper/              # Python 业务模块与 Qt Quick / QML 界面
├── config.example.json         # Python 桌面版配置模板
├── requirements.txt            # Python 依赖清单
├── scripts/                    # macOS 快捷启动脚本
├── docs/images/                # README 界面截图
├── CHANGELOG.md                # 完整更新日志
├── README.md                   # 项目说明
└── LICENSE                     # AGPLv3 协议
```

---

## 更新日志

近期版本摘要（完整记录见 [CHANGELOG.md](CHANGELOG.md)）：

### Userscript v0.1.1（2026-12-04）

- `[feat]` 新增量表滑块评估题（`pc-question-evaluation`）解析与自动提交
- `[feat]` 自动跳过多文件 / 附件上传题（`question-multi-file-upload`）与已提交解析视图
- `[fix]` 修复 `react-sortable-hoc` 拖拽排序题 0 分交卷问题，补充实时顺序校验
- `[fix]` 修复弹窗答题视频漏点「提 交」问题，弹窗题改为官方答案 / AI 优先作答
- `[fix]` 修复新版 UAI BBS 讨论区（`uai-bbs-ant-*`）发帖失败问题
- `[fix]` 修复 `uai.unipus.cn` 目录批量跳转误报无反应及播放器重复初始化问题
- `[fix]` 修复音频精读页日志缺失、进度归零与切页延迟报错问题
- `[fix]` 修复跨题上下文累加、过期单元 0 分误重做、词汇跟读取消文案与 `unload` 监听问题

### Userscript v0.1（2026-12-01 · 早期测试）

- `[feat]` 推出零依赖单文件油猴脚本版，内置 Shadow DOM 磨砂悬浮工作台
- `[feat]` 适配 `course-v2` / `course-v3` 双代播放器，支持官方答案接口、虚拟麦克风注入与目标正确率控分
- `[feat]` 支持跨页断点续跑与脱敏日志 / 页面结构一键导出

### Desktop v3.9.20（2026-11-30）

- `[fix]` 解决浏览器切后台 / 最小化节流与断联问题（[#79](https://github.com/YSJohnson/UnipusAI-Helper/issues/79)、[PR #81](https://github.com/YSJohnson/UnipusAI-Helper/pull/81)）
- `[fix]` 修复多教材扫描、分数误判、词汇跟读翻页与内嵌下拉多空作答（[PR #76](https://github.com/YSJohnson/UnipusAI-Helper/pull/76)、[#77](https://github.com/YSJohnson/UnipusAI-Helper/pull/77)、[#80](https://github.com/YSJohnson/UnipusAI-Helper/pull/80)）

### Desktop v3.9.19（2026-11-27）

- `[fix]` 修复长文本框聚焦输入与视频重复播放问题（[#75](https://github.com/YSJohnson/UnipusAI-Helper/issues/75)）
- `[feat]` 补齐新版单元测试选词填空与翻译题型适配（[#74](https://github.com/YSJohnson/UnipusAI-Helper/issues/74)）

### Desktop v3.9.18（2026-11-26）

- `[fix]` 修复批量切换 Unit 超时与长文本提交确认超时（[#73](https://github.com/YSJohnson/UnipusAI-Helper/issues/73)）

### Desktop v3.9.17（2026-11-26）

- `[feat]` 新增实验性官方答案接口（`answer_api_enabled`），客观题优先直填并支持零 AI 配置运行客观题

---

## 致谢

- 感谢 [UnipusAI](https://github.com/Zzj-klwgxdz/UnipusAI)（[Zzj-klwgxdz](https://github.com/Zzj-klwgxdz)），桌面版早期借鉴了其解析框架思路与登录状态处理机制。
- 感谢 [MyUserScripts](https://github.com/SSmJaE/MyUserScripts)（[SSmJaE](https://github.com/SSmJaE)）与 [UnipusHelperPro](https://github.com/Duster-Cule/UnipusHelperPro)（[Duster-Cule](https://github.com/Duster-Cule)，MIT License © 2025），官方答案接口的解密与认证方案参考了其公开思路。
- 感谢 [TG 小树屋](https://t.me/xiaoshuwu/9057) 的推荐，以及所有提交 PR、反馈问题与参与测试的社区贡献者。

<a href="https://github.com/YSJohnson/UnipusAI-Helper/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=YSJohnson/UnipusAI-Helper" alt="Contributors" />
</a>

---

## 🌟 Star History

如果这个项目对你有帮助，欢迎点一个 Star 支持一下！

[![Star History Chart](https://api.star-history.com/svg?repos=YSJohnson/UnipusAI-Helper&type=Date)](https://www.star-history.com/#YSJohnson/UnipusAI-Helper&Date)

---

## License

本项目采用 **GNU Affero General Public License v3.0 (AGPLv3)** 开源协议，详见 [LICENSE](LICENSE)。修改版、衍生作品及作为网络服务（SaaS）运行时均须以相同协议开源完整源码。

> [!WARNING]
> 本项目仅用于自动化、Web 交互、语音识别与大模型接口接入的学习研究，请遵守学校、平台规则与相关法律法规。
