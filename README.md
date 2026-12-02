<h1 align="center">UnipusAI-Helper</h1>

<p align="center">
  U 校园 AI 版自动化学习辅助工具 —— 全新 <b>浏览器油猴 / 脚本猫版（JS）</b> 现已开放早期测试，同时继续维护 Python 桌面版
</p>

<p align="center">
  <img alt="Userscript" src="https://img.shields.io/badge/userscript-v0.1%20Beta-007AFF">
  <img alt="Desktop" src="https://img.shields.io/badge/desktop-v3.9.20-2561C7">
  <img alt="Manager" src="https://img.shields.io/badge/manager-Tampermonkey%20%7C%20ScriptCat-43B02A">
  <img alt="Python" src="https://img.shields.io/badge/python-3.9+-3776AB">
  <img alt="AI" src="https://img.shields.io/badge/api-OpenAI%20Compatible-111111">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPLv3-blue.svg"></a>
</p>

<p align="center">
  <a href="#版本路线与选型">版本路线</a> ·
  <a href="#浏览器脚本版js--推荐尝鲜">浏览器脚本版（JS）</a> ·
  <a href="#支持题型">支持题型</a> ·
  <a href="#python-桌面版">Python 桌面版</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#更新日志">更新日志</a>
</p>

---

## 版本路线与选型

> [!IMPORTANT]
> **全新 JavaScript 浏览器脚本版（`v0.1`）已启动开发并开放尝鲜！**
>
> 相比传统的 Python 桌面版，浏览器油猴 / 脚本猫版无需安装 Python、Selenium、浏览器驱动或本地环境，装好脚本即可直接在 U 校园网页中使用，体验更轻便。
>
> - **当前阶段**：JS 版本仍处于早期迭代阶段，还有不少细节与边缘题型需要完善，**非常欢迎大家提前安装体验**，并通过 Issue 反馈问题或建议（日志页内置了「导出结构」与「导出」按钮，反馈未适配题型时可直接附上）。
> - **更新计划**：目前 **Python 桌面版与 JS 脚本版会保持同步更新**；待 JS 版本逐步打磨稳定后，**项目后期将全面转向 JS 脚本版**。

| 对比项 | 浏览器脚本版（JS · `v0.1` 早期测试） | Python 桌面版（`v3.9.20` 成熟稳定） |
| --- | --- | --- |
| **定位** | **未来主线，零门槛推荐尝鲜** | 过渡期同步维护，适合需要本地离线转写/TTS 的场景 |
| **环境依赖** | 只需浏览器 + Tampermonkey（油猴）或 ScriptCat（脚本猫） | 需 Python 3.9+、Selenium、FFmpeg、浏览器驱动 |
| **界面形态** | 网页内原生风格磨砂悬浮工作台（Shadow DOM 隔离） | PySide6 / QML 独立桌面窗口 |
| **官方答案接口** | 支持（客观题优先直填，可零 AI 配置运行） | 支持 |
| **音视频与口语** | 样音题纯浏览器虚拟麦克风直注；听力/无样音口语支持在线 STT / TTS | 本地 Whisper 转写 + 本地 Edge TTS / Windows SAPI5 合成 |
| **排查与反馈** | 一键导出脱敏日志与当前页面结构快照（JSON） | 运行日志与本地输出 |

---

## 浏览器脚本版（JS · 推荐尝鲜）

> 源码位于 [`userscript/`](userscript/)，开发者构建与详细参数说明亦可参考 [`userscript/README.md`](userscript/README.md)。

### 界面预览

| 任务页（按单元分组 + 三维度标签） | 日志页（自动切换 + 一键导出） | 设置页（常用置顶 + 进阶折叠） |
| :---: | :---: | :---: |
| <img src="docs/images/js1.png" alt="JS 任务页" width="240" /> | <img src="docs/images/js2.png" alt="JS 日志页" width="240" /> | <img src="docs/images/js3.png" alt="JS 设置页" width="240" /> |

### 核心特性

- **零依赖即装即用**：无需 Python、无需浏览器驱动、无需配置本机端口，直接在日常浏览器中运行。
- **磨砂悬浮工作台**：Shadow DOM 与页面样式完全隔离，可拖动、折叠、隐藏；任务列表支持**按单元分组折叠**与单元级一键勾选，清晰区分「必修 / 选修」「计分 / 不计分」与「已完成 / 进行中 / 未完成」。
- **执行自动切页**：启动「批量处理勾选」或「处理当前页」时自动跳转至日志页实时查看进度（支持在日志页一键停止），完成后自动跳回任务页。
- **双代播放器全适配**：同时支持旧版 `course-v2`（`ucontent.unipus.cn`）与新版 ipublish `course-v3`（`ipub.unipus.cn` 跨域子框架桥接）。
- **官方答案接口优先 + 大模型兜底**：客观题优先拉取官方答案（支持按天本地缓存），主观题或未命中题目自动回落 OpenAI 兼容大模型；支持目标正确率控分（`target_accuracy`）与词汇跟读开关（`vocab_record_enabled`）。
- **纯浏览器虚拟麦克风**：劫持 `getUserMedia` 将样音或在线 TTS 音频流直接注入网页录音组件，无需真实麦克风与系统虚拟声卡。
- **一键诊断导出**：日志页支持「导出」持久化日志与「导出结构」脱敏页面快照，遇到未适配页面可直接打包附在 Issue 中。

### 快速安装

1. **安装脚本管理器**（二选一）：
   - [Tampermonkey（油猴 / 篡改猴）](https://www.tampermonkey.net/)（Edge / Chrome / Firefox / Safari，推荐）
   - [ScriptCat（脚本猫）](https://docs.scriptcat.org/)（Edge / Chrome）
2. **开启浏览器「允许用户脚本」（首次使用油猴必做）**：
   - 在 Edge 地址栏打开 `edge://extensions/`（Chrome 为 `chrome://extensions/`），找到 **篡改猴（Tampermonkey）** 并点击 **「详细信息」**；
   - 在详情页中勾选开启 **「允许用户脚本」**（若使用老版本 Chromium 浏览器未看到此开关，则需开启右上角「开发人员模式」），否则脚本无法在网页中注入运行。

   | ① 点击篡改猴「详细信息」 | ② 开启「允许用户脚本」开关 |
   | :---: | :---: |
   | ![点击篡改猴详细信息](docs/images/tampermonkey1.png) | ![勾选允许用户脚本](docs/images/tampermonkey2.png) |

3. **安装本脚本**：
   - 从本仓库 **Releases** 下载最新的 `unipus-ai-helper.user.js`（或本地构建后获取 `dist/unipus-ai-helper.user.js`），直接拖入浏览器脚本管理器页面完成安装；
   - 如需从源码自行构建（需要 Node.js 18+）：
     ```bash
     cd userscript
     npm install
     npm run build
     # 构建产物输出至根目录 dist/unipus-ai-helper.user.js
     ```
4. **打开 U 校园生效**：登录 <https://ucloud.unipus.cn/home> 或进入任意课程目录/答题页，右上角出现 `UnipusAI-Helper v0.1` 悬浮窗即表示安装成功。

> [!NOTE]
> 脚本需要同时运行在 `ipub.unipus.cn` 等新版答题子框架内，请**不要**在脚本管理器中手动勾选或添加 `@noframes`，否则新版（`course-v3`）答题页无法注入。

### ⚠️ 首次使用必看：跨源资源访问授权

> [!IMPORTANT]
> 脚本在请求大模型 API（如 `api.deepseek.com`、`api.openai.com` 等）或 U 校园官方答案 / 计分接口时，油猴（Tampermonkey）会弹出 **「一个用户脚本试图访问跨源资源」** 提示页：
>
> - 请点击左下角的 **「总是允许全部域名」（推荐）**，以免后续切换模型接口或访问不同子域名时反复弹窗；
> - 若更倾向逐个授权，也可点击 **「总是允许」** 或 **「总是允许此域名」**。
> - **请勿选择拒绝或等待超时**，否则大模型作答与官方答案拉取会失败。

<p align="center">
  <img src="docs/images/tampermonkey3.png" alt="油猴跨源资源访问提示：点击总是允许全部域名（推荐）或总是允许" width="760" />
</p>

### JS 版快速上手

1. **基础配置**：切到工作台 **「设置」** 页，填写 OpenAI 兼容大模型的 `接口地址`、`API Key` 与 `模型名称`（点「测试接口」确认连通），确认常用作答策略后点击底部 **「保存配置」**。（仅做官方答案覆盖的客观题时可不填大模型 API；不常用的进阶参数、重做阈值、STT/TTS 与导入导出默认折叠收纳。）
2. **批量刷课**：在课程目录页点击 **「扫描全部」** 或 **「扫描本单元」** → 按单元勾选需要处理的任务（支持「未完成必修 / 排除不计分」快速筛选）→ 点击 **「批量处理勾选」**，工作台会自动切至日志页执行并跨页续跑，全部完成后自动跳回任务页。
3. **单页作答**：已手动打开某道题目页时，直接点击工作台主按钮 **「处理当前页」** 即可。

---

## 支持题型

JS 脚本版与 Python 桌面版共用同一套题型适配策略：

| 类别 | 已适配题型 | 处理方式 |
| --- | --- | --- |
| 客观选择与判断 | 单选、多选、判断、独立单元测试 | 自动解析题干与选项并点击作答 |
| 填空与词汇 | 普通填空、选词填空、下拉填空、首字母搭配填空、中文括注填空 | 自动读取同题组学习材料 / 词汇表作为上下文，扣除题面已给首字母前缀并分批作答 |
| 匹配与排序 | 人物 / 段落信息匹配、拖拽排序、React Flow 连线匹配 | 自动识别顺序与对应关系，模拟点击或拖拽完成 |
| 阅读与主观写作 | 阅读问答、翻译、写作、看视频写 Summary、讨论区发帖、自评量表 / 清单 | 结合阅读正文或音视频转写上下文生成答案并写入 |
| 音视频与口语录音 | 纯音视频学习、词汇卡 / 句子 / 段落跟读、主观口语录音、角色扮演、分页 / 带图口语题 | 完整播放音视频记录进度；跟读题注入原声、主观题通过 TTS 合成注入麦克风；带图题开启 `screenshot` 后交由多模态模型处理 |

> [!NOTE]
> **暂需手动处理的特殊题型**：AI 实时口语对话、附件 / 作品上传、部分小组讨论等任务会在日志中提示跳过，请在平台内手动完成。

---

## Python 桌面版

Python 桌面版（当前 `v3.9.20`）基于 Selenium、PySide6 / QML 与本地 Whisper / Edge-TTS 构建，目前依然稳定可用并将与 JS 脚本版保持同步维护。如果你需要使用**本地离线语音转写（Whisper）**、**本地 TTS（Edge-TTS / Windows SAPI5）** 或更习惯独立桌面端窗口，可以展开下方完整文档使用。

<p align="center">
  <img src="docs/images/1.png" alt="UnipusAI-Helper Python 桌面工作台" width="860" />
</p>

<details>
<summary><b>展开查看 Python 桌面版：环境要求与安装启动（Windows / macOS）</b></summary>

### 环境要求

- **操作系统**：Windows 10 / 11（主支持）、macOS（Apple Silicon / Intel 均可）
- **Python**：3.9 及以上（推荐 3.10–3.13）。
- **浏览器**：Microsoft Edge 或 Google Chrome。
- **FFmpeg**：用于本地音频转写。Windows 首次运行环境检查时可自动下载安装（约 130 MB）；macOS 需通过 Homebrew 安装。
- **大模型 API（可选）**：任意 OpenAI 兼容接口；留空时仍可通过官方答案接口完成客观题，需要 AI 的主观题或未命中题目会自动跳过。

### Windows

```powershell
git clone https://github.com/YSJohnson/UnipusAI-Helper.git
cd UnipusAI-Helper
py -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe UnipusAI_Helper.py
```

已安装 [uv](https://docs.astral.sh/uv/) 的用户，也可以在现有 `.venv` 中快速安装依赖并检查兼容性：

```powershell
uv pip install --python .venv\Scripts\python.exe -r requirements.txt
uv pip check --python .venv\Scripts\python.exe
```

### macOS

先通过 Homebrew 安装运行依赖：

```bash
brew install ffmpeg                     # 语音转写需要
brew install --cask microsoft-edge      # 默认浏览器；使用 Chrome 可改为 google-chrome
```

克隆仓库后，任选以下一种方式启动：

- **方式一（推荐，使用辅助脚本自动初始化 `.venv` 并启动）**：

  ```bash
  git clone https://github.com/YSJohnson/UnipusAI-Helper.git
  cd UnipusAI-Helper
  bash scripts/UnipusAI-Helper.command
  ```

  也可以在访达中直接双击 `scripts/UnipusAI-Helper.command`。首次双击若提示「无法打开」，请右键选择「打开」，或在终端补上执行权限：`chmod +x scripts/UnipusAI-Helper.command`。

- **方式二（手动创建虚拟环境并运行）**：

  ```bash
  git clone https://github.com/YSJohnson/UnipusAI-Helper.git
  cd UnipusAI-Helper
  python3 -m venv .venv
  .venv/bin/pip install -r requirements.txt
  .venv/bin/python UnipusAI_Helper.py
  ```

### 更新项目

本地 `config.json` 已被 `.gitignore` 忽略，拉取更新不会覆盖你的本地配置：

```powershell
# Windows
git pull
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

```bash
# macOS
git pull
.venv/bin/pip install -r requirements.txt
```

### 启动参数

如果环境已配置完成但因检测误判无法启动，可附加 `--skip-check` 跳过启动前环境检查：

```powershell
.venv\Scripts\python.exe UnipusAI_Helper.py --skip-check
```

</details>

<details>
<summary><b>展开查看 Python 桌面版：配置说明（config.json）</b></summary>

项目使用根目录下的 `config.json` 保存本地配置（已加入 `.gitignore`，请勿泄露或提交到公共仓库）。

- **首次启动**：若不存在 `config.json`，程序会自动弹出图形化配置窗口。填写账号和密码并保存后即可启动（大模型接口可按需选填）；关闭窗口则退出。
- **后续修改**：在工作台左侧栏点击 **「配置」** 即可随时修改，保存后**重新启动程序生效**。

完整配置模板：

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

#### 必填配置（2 项）

| 字段 | 说明 |
| --- | --- |
| `username` | U 校园 AI 版账号，用于自动登录 |
| `password` | U 校园 AI 版密码，用于自动登录 |

#### 大模型 API 配置（可选）

仅完成官方答案接口覆盖的客观题时可全部留空；若需作答主观题、口语写稿或在官方答案未命中时自动回落 AI，请完整填写以下 3 项：

| 字段 | 说明 |
| --- | --- |
| `api_key` | 大模型接口密钥 |
| `base_url` | OpenAI 兼容接口地址，例如 `https://api.deepseek.com/v1`、`https://api.siliconflow.cn/v1`、`https://api.moonshot.cn/v1` |
| `model` | 对应接口支持的模型名称 |

#### 进阶与可选配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | U 校园 SSO 地址 | 登录入口，留空或保持默认即可 |
| `max_tokens` | `32768` | 最大输出 token 数；代码层下限为 `32768`（避免推理型模型思考耗尽预算），若接口不支持会自动减半重试 |
| `temperature` | `0.3` | 生成温度（`0–2`），保持默认即可 |
| `record_score_threshold` | `70` | 录音、朗读及 My Voice 题型的自动重做达标分（`0–100`）；低于该分数时自动重做 |
| `score_threshold` | `80` | 其余题型的自动重做达标分（`0–100`）；低于该分数时自动重做 |
| `target_accuracy` | `100` | **[实验性]** 客观题目标正确率：`100` 表示关闭；可填单值（如 `85`）或区间（如 `"80-90"`）。开启后以官方答案或 AI 解为基准按题组配额做后处理控分，同时自动联动放宽重做下限并对新版播放器守住 60% 最低提交线 |
| `skip_record_mode` | `"off"` | **[实验性]** 自动跳过跟读/录音任务：`off`（不跳过）/ `follow_aloud`（仅跳过词汇/句子/段落跟读、角色扮演与配音，保留自由口语）/ `all`（跳过全部录音题）；跳过的任务取消本次勾选并保留未完成状态 |
| `browser` | `"edge"` | 浏览器后端：`edge` / `chrome`。环境检查、driver 启动与缓存目录均跟随此值；Chrome 仅检测提示，需自行安装 |
| `screenshot` | `false` | 是否将题目截图发送给模型；带图口语 / 听力题需开启并搭配支持识图的模型（会增加 token 消耗） |
| `tts_engine` | `"auto"` | 主观录音题语音合成后端：`auto`（默认，优先 `edge` 失败回退 `sapi`）/ `edge` / `sapi`（Windows 离线）/ `off` |
| `tts_voice` | `""` | TTS 音色名称；留空使用默认英语音色（`en-US-AriaNeural` 或系统英语语音） |
| `tts_proxy` | `""` | `edge-tts` 需要代理时填写，例如 `http://127.0.0.1:7890`；离线 `sapi` 无需配置 |
| `token_full` | `""` | 认证兜底；支持旧版完整 `__token` JSON 或 U 校园 5.0 的 JWT，正常登录时留空 |
| `answer_api_enabled` | `true` | **[实验性]** 是否启用官方答案接口；命中时客观题直接使用平台答案，置为 `false` 即纯 AI 作答 |
| `debug_mode` | `false` | 是否开启调试日志 |

</details>

<details>
<summary><b>展开查看 Python 桌面版：图文使用指南</b></summary>

1. 完成基础配置并启动主程序，等待环境检查通过。
2. 程序会自动拉起浏览器并执行登录流程；如遇到验证码或人机验证，请在浏览器中手动完成。
3. 工作台右上角显示 **「就绪」** 即表示登录成功；若配置了大模型接口，可在右上角手动点击 **「测试接口」** 检查连通性。

![工作台就绪状态](docs/images/2.png)

4. 在浏览器中进入 `我的课程` → 选择目标课程，打开展示教程目录的页面。

![U 校园教程目录页面](docs/images/5.png)

5. 点击工作台顶部 **「扫描全部单元」** 读取整本教材任务（默认勾选**未完成必修**）；若只需处理浏览器当前所在单元，点击 **「扫描当前单元」**；如需跳过不计分任务，可勾选右下角 **「排除不计分题目」**。

6. 点击 **「开始处理」** 批量作答，启动后会自动切换到 **「运行日志」**。每完成一项会自动取消勾选并更新状态与得分；点击 **「停止处理」** 会保留剩余勾选，再次开始即可断点续跑；手动停止或出错时停留在日志页方便排查。

7. 如需直接处理单个页面，可手动在浏览器中打开目标题目（新版播放器滚动到对应题组即可），点击顶部 **「处理当前页」** 并确认；正常完成后同样会自动返回任务列表。

![单页题目作答示例](docs/images/7.png)

8. 作答完成后程序会在延迟数秒后自动提交。运行日志提示 **「已自动提交」** 即提交成功；若页面按钮结构特殊未命中，日志会提示 **「请手动提交」**。

![自动提交后的答题小结](docs/images/3.png)

</details>

---

## 常见问题

**JS 版请求 AI 或 U 校园接口时弹出「一个用户脚本试图访问跨源资源」怎么办？**

这是油猴（Tampermonkey）对 `@connect` 跨域请求的正常安全确认提示。直接点击 **「总是允许全部域名」（推荐）** 或 **「总是允许」** 即可放行；如果你之前误点了拒绝，可以在油猴管理面板 → 本脚本的「设置」→「XHR 安全 / 用户域名白名单」中重新允许。

**JS 版遇到未适配题型、作答异常或结构不匹配，如何高效反馈？**

请在对应题目页面切到工作台 **「日志」** 页，直接点击 **「导出结构」** 和 **「导出」**，将生成的脱敏页面结构 JSON 与日志文件随 Issue 一并附上（文件已自动脱敏隐藏 Token 与密钥），可以极大加快定位修复速度。

**JS 版如何处理听力转写与无样音口语题？**

- 页面自带样音的跟读、单词朗读、角色扮演等题型会**直接注入原声**，无需配置任何 TTS。
- 听力/视频音频转写与无样音自由口语题，可在 JS 版「设置 → 进阶选项 → 语音识别与合成 (STT / TTS)」中配置 OpenAI 兼容或自定义 HTTP 语音接口；暂未配置时相关题目会安全跳过，不会胡乱提交。如果你需要本地离线 Whisper / SAPI5，过渡期内可继续使用 Python 桌面版。

**部分教材或题型不适配 / 遇到异常怎么办？**

U 校园覆盖的教材版本较多，不同课程的页面结构与题型差异较大，适配仍在持续完善中。遇到跳过、填不进去、提交失败或程序报错时，欢迎通过 Issue 反馈，也欢迎提交 PR 一起完善。

**为什么 AI 做的个别题目分数偏低？**

部分题目强依赖前文、图片或听力材料等上下文；若某本教材尚未完全适配，可能存在上下文未完整提取的情况，模型只能仅凭题干作答。你可以先检查是否需要开启 `screenshot`（带图题）或调整 `score_threshold` / `record_score_threshold`，也可以在 Issue 中附上教材名称、单元任务点、题型截图和运行日志，方便定位修复。

**如何控制客观题正确率，以及自动跳过跟读任务？（实验性功能）**

> [!NOTE]
> 以下两项配置目前为**实验性功能**（默认关闭，尚未覆盖所有教材实机验证），如在具体课程中遇到异常或误判，欢迎携带日志提交 Issue 反馈。

- **目标正确率（`target_accuracy`）**：默认 `100`（关闭），可设为单值（如 `85`）或区间（如 `"80-90"`）。该功能**不是**让大模型自己故意答错，而是先通过官方答案接口或 AI 获取正确解后，程序在填写前按当前页面/题组的客观小题数抽样配额，将抽中题目的答案改为合法的错误项（覆盖单选、多选、判断、排序、各类匹配以及下拉/选词/普通填空；主观写作、自评量表与录音题不扰动）。开启后会自动联动放宽客观题重做下限（`min(score_threshold, 目标下限 - 10)`），避免控分后又被低分重做刷回 100%；对新版播放器（`course-v3`）目标下限 ≥ 60 时会自动守住 60% 最低提交线。
- **自动跳过跟读/录音（`skip_record_mode`）**：默认 `off`（不跳过），可设为 `follow_aloud`（仅跳过词汇/句子/段落跟读、角色扮演与视频配音，保留自由口语录音）或 `all`（跳过全部口语/录音题）。纯跟读任务跳过后会取消本次勾选并保留“未完成”状态，继续处理剩余任务；混合页面会跳过其中的跟读小题并继续提交其他题型。

**官方答案接口取不到答案、不配置大模型 API，或者想只用大模型作答怎么办？**

接口仅覆盖客观题（选择、判断、填空、排序、匹配、下拉），主观题仍需 AI。遇到未命中或网络异常时：已配置大模型会自动回落到 AI 作答；未配置大模型则自动跳过该任务（保留未完成状态）并继续处理后续任务，不会中断整批。如需完全使用纯 AI 作答，在设置中关闭 **「启用官方答案接口」** 即可。

<details>
<summary><b>展开查看 Python 桌面版专属常见问题（Whisper / edge-tts / Selenium / 打包）</b></summary>

**带图口语题或听力图片题答不出来怎么办？**

请在配置中将 `screenshot` 设为 `true`（或在「配置」窗口勾选“识图模式”），并换用支持视觉理解的多模态模型，保存后重启程序。注意开启识图会发送页面截图，token 消耗会相应增加。

**录音题没有声音，或 `edge-tts` 提示 403 / 连接失败怎么办？**

1. 确认已更新依赖，保证 `edge-tts >= 7.3.1`（旧版本会触发接口 403）。
2. 如网络访问微软语音服务受限，可在配置中填写 `tts_proxy`（例如 `http://127.0.0.1:7890`）。
3. Windows 用户也可以直接将 `tts_engine` 设为 `sapi`，使用系统自带语音离线合成。

**首次处理听力 / 视频题等待时间较长正常吗？**

正常。首次遇到需要语音转写的题目时，程序会自动下载并加载本地 Whisper `base` 模型（约 140 MB），受网络与设备性能影响需要一定时间；下载完成后会保存在本地缓存中，后续处理会明显加快。

**为什么模拟浏览器操作，而不是直接调用接口上报进度？**

直接上报进度虽然更快，但平台可能存在风控与检测机制，面临更高的账号与合规风险。本项目尽量按照平台原有的学习与作答流程交互，速度相对慢一些，但更稳妥、可控。另外，选用响应速度较快的模型整体体验会更流畅。

**为什么 Python 版目前没有提供安装包或便携包？**

Python 版语音识别依赖 FFmpeg、Whisper 与 PyTorch，完整安装包体积较大；每次迭代都需要重新构建，用户更新时也必须重复下载未变化的重型依赖。现在更推荐直接体验零依赖的 **浏览器脚本版（JS）**，或使用源码运行 Python 版并通过 `git pull` 快速更新。

</details>

---

## 项目目录结构

```text
UnipusAI-Helper/
├── userscript/                 # 浏览器脚本版源码（TypeScript + esbuild + Vitest）
│   ├── src/                    # API、浏览器控制、双代题型求解器、编排器与悬浮工作台 UI
│   ├── scripts/build.mjs       # 单文件 .user.js 打包脚本（输出至 dist/）
│   ├── tests/                  # 离线单元测试与打包产物冒烟测试
│   └── README.md               # 浏览器脚本版开发与进阶说明
├── UnipusAI_Helper.py          # Python 桌面版主程序入口与作答核心逻辑
├── unipus_helper/              # Python 业务模块与 Qt Quick / QML 原生界面
├── config.example.json         # Python 桌面版配置模板
├── requirements.txt            # Python 依赖清单
├── scripts/                    # macOS 快捷启动脚本
├── docs/images/                # README 界面与流程截图
├── CHANGELOG.md                # 完整更新日志
├── README.md                   # 项目说明
└── LICENSE                     # AGPLv3 协议
```

---

## 更新日志

近期版本摘要（完整记录见 [CHANGELOG.md](CHANGELOG.md)）：

- **Userscript v0.1（2026-12-01 · 早期测试）**：全新浏览器油猴 / 脚本猫版发布！纯 TypeScript 构建零外部依赖单文件 `.user.js`，内置磨砂悬浮工作台（按单元分组、三维度清晰任务标签、执行自动切换日志页、常用/进阶折叠设置），完整对齐双代播放器（`course-v2` / `course-v3`）、官方答案接口、虚拟麦克风注入、目标正确率控分、跨页断点续跑与脱敏日志/页面结构一键导出。
- **Desktop v3.9.20（2026-11-30）**：全面解决浏览器切后台/最小化节流与断联问题（issue #79、PR #81），并修复多教材扫描、分数误判、词汇跟读翻页与内嵌下拉多空作答（PR #76、#77、#80）。
- **Desktop v3.9.19（2026-11-27）**：修复长文本框不自动聚焦输入与视频任务重复播放问题（issue #75），并补齐新版单元测试选词填空与翻译题型适配（issue #74）。
- **Desktop v3.9.18（2026-11-26）**：修复批量切换 Unit 超时与长文本提交确认超时（issue #73）。
- **Desktop v3.9.17（2026-11-26）**：新增实验性官方答案接口（`answer_api_enabled`，默认开启），客观题优先直填平台答案并支持零 AI 配置运行客观题。

---

## 致谢

- 感谢开源社区提供的优秀工具与生态。
- 感谢 [UnipusAI](https://github.com/Zzj-klwgxdz/UnipusAI) 项目作者 [Zzj-klwgxdz](https://github.com/Zzj-klwgxdz)，本项目桌面版早期借鉴了其解析器框架思路与登录认证状态处理机制。
- 感谢 [MyUserScripts](https://github.com/SSmJaE/MyUserScripts)（[SSmJaE](https://github.com/SSmJaE)）与 [UnipusHelperPro](https://github.com/Duster-Cule/UnipusHelperPro)（[Duster-Cule](https://github.com/Duster-Cule)，MIT License © 2025 Duster-Cule），本项目官方答案接口的解密与认证方案参考了上述开源项目的公开思路。
- 感谢 [TG 小树屋](https://t.me/xiaoshuwu/9057) 对本项目的推荐。
- 感谢所有提交 Pull Request、反馈未适配教材与协助复现验证的社区贡献者。

<a href="https://github.com/YSJohnson/UnipusAI-Helper/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=YSJohnson/UnipusAI-Helper" alt="Contributors" />
</a>

---

## 🌟 Star History

如果这个项目对你有帮助，欢迎点一个 Star 支持一下！这对我非常重要！

[![Star History Chart](https://api.star-history.com/svg?repos=YSJohnson/UnipusAI-Helper&type=Date)](https://www.star-history.com/#YSJohnson/UnipusAI-Helper&Date)

---

## License

本项目采用 **GNU Affero General Public License v3.0 (AGPLv3)** 开源协议，详见 [LICENSE](LICENSE)。  
你可以自由使用、修改和分发本项目，但任何修改版或衍生作品必须以相同的 AGPLv3 协议开源；即使作为网络服务运行（SaaS），也必须向用户公开完整的源代码。

> [!WARNING]
> 本项目仅用于自动化、Web 页面交互、语音识别与大模型接口接入的学习研究。请遵守学校、课程平台及相关法律法规，切勿将其用于违反平台规则或影响教学公平的用途。
