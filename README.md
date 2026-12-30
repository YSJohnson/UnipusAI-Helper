<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/website/public/favicon.svg" alt="UnipusAI-Helper" width="88" height="88" />
</p>

<h1 align="center">UnipusAI-Helper</h1>

<p align="center">
  U 校园 AI 版自动化学习助手。把繁琐的题目交给它，把时间还给自己。
</p>

<p align="center">
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/releases"><img alt="Userscript" src="https://img.shields.io/badge/userscript-v1.0.0--rc.2-007AFF"></a>
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPLv3-blue.svg"></a>
  <img alt="Release 下载量" src="https://img.shields.io/github/downloads/YSJohnson/UnipusAI-Helper/total?label=Release%20%E4%B8%8B%E8%BD%BD%E9%87%8F&color=brightgreen">
  <img alt="jsDelivr 加载量" src="https://img.shields.io/jsdelivr/gh/hy/YSJohnson/UnipusAI-Helper?label=jsDelivr%20%E5%8A%A0%E8%BD%BD%E9%87%8F&color=blue">
</p>

<p align="center">
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js"><b>一键安装脚本</b></a> ·
  <a href="https://ysjohnson.github.io/UnipusAI-Helper/"><b>在线交互体验</b></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#使用指南">使用指南</a> ·
  <a href="#支持题型">支持题型</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/blob/main/CHANGELOG.md">更新日志</a>
</p>

<br />

| 任务页 | 日志页 | 设置页 | 学习时长 |
| :---: | :---: | :---: | :---: |
| <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/js1.png" alt="任务页" width="210" /> | <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/js2.png" alt="日志页" width="210" /> | <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/js3.png" alt="设置页" width="210" /> | <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/js4.png" alt="学习时长" width="210" /> |

<p align="center">
  <sub>安装前可直接访问 <a href="https://ysjohnson.github.io/UnipusAI-Helper/">在线交互体验</a> 预览完整工作台。</sub>
</p>

---

## 核心能力

- **双代播放器适配**：覆盖旧版 `course-v2` 与新版 `course-v3`（跨域 iframe），自动感知 SPA 路由切换。
- **官方答案优先 + AI 兜底**：客观题直取官方答案并按天缓存；主观题与未命中题交由 OpenAI 兼容模型作答，内置多家服务商预设与模型拉取。
- **纯浏览器虚拟麦克风**：跟读、配音与角色扮演直接注入教材原声；支持云端及本地 OpenAI 兼容（免 Key）STT / TTS 处理听力转写与开放口语，无需虚拟声卡。
- **自动作答与学习时长**：支持目录扫描、批量断点续跑、目标正确率控分、限流自动停跑，以及学习时长模式（支持挂满后自动作答提交）。
- **原生悬浮工作台**：Shadow DOM 样式隔离，支持浅 / 深色主题、位置记忆，以及一键导出脱敏日志与页面结构快照。

---

## 快速开始

### 1. 安装脚本管理器并开启权限

安装 [Tampermonkey（篡改猴）](https://www.tampermonkey.net/)或 [ScriptCat（脚本猫）](https://docs.scriptcat.org/)。

Edge / Chrome 首次使用需打开 `edge://extensions/`（或 `chrome://extensions/`）→ 篡改猴 **「详细信息」** → 开启 **「允许用户脚本」**（旧版浏览器开启右上角「开发人员模式」）：

| ① 打开篡改猴「详细信息」 | ② 开启「允许用户脚本」 |
| :---: | :---: |
| ![点击篡改猴详细信息](https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/tampermonkey1.png) | ![勾选允许用户脚本](https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/tampermonkey2.png) |

### 2. 安装脚本

点击下方链接，在弹出的脚本管理器页面确认安装（后续会自动检查更新，也可随时点击覆盖升级）：

- **[安装 `unipus-ai-helper.user.js`（Latest）](https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js)**

<details>
<summary>手动安装或从源码构建</summary>

- **手动拖入**：从 [Releases](https://github.com/YSJohnson/UnipusAI-Helper/releases) 下载 `unipus-ai-helper.user.js` 拖进浏览器确认安装。
- **源码构建（Node.js 18+）**：
  ```bash
  cd userscript && npm install && npm run build
  # 产物输出至 dist/unipus-ai-helper.user.js
  ```
  开发架构、配置项与调试说明见 [userscript/README.md](https://github.com/YSJohnson/UnipusAI-Helper/blob/main/userscript/README.md)。

</details>

### 3. 首次授权并唤出工作台

1. 登录 [U 校园](https://ucloud.unipus.cn/home) 或进入任意课程目录页，页面右下角出现悬浮工作台即安装生效。
2. 首次请求官方答案或大模型接口时，篡改猴会弹出跨源资源访问提示，请点击 **「总是允许全部域名」**（请勿点拒绝或放任超时）。

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/tampermonkey3.png" alt="油猴跨源资源访问提示：点击总是允许全部域名" width="660" />
</p>

> [!NOTE]
> 请勿手动开启 `@noframes`，否则新版 `course-v3`（`ipub.unipus.cn`）跨域答题页面无法注入。

---

## 使用指南

### 1. 配置大模型接口（可选）

大模型用于做主观题/开启了AI兜底的选项 建议填写

- **主观题 / AI 兜底**：切到工作台 **「设置」** 页 → 在 **「选择提供商」** 中选用预设（或保持自定义 OpenAI 兼容接口）→ 填写 **接口地址**、**API Key** 与 **模型名称**（也可点击 **「拉取模型清单」** 直接选择）→ 点击 **「测试接口」** 确认连通 → 点击 **「保存配置」**。
- **按需扩展**：带图题可在「更多模型参数」中开启 **「题目截图答题」** 并搭配多模态模型；听力转写与无样音自由口语可在 **「语音识别与合成 (STT / TTS)」** 中按独立 `STT 方案` / `TTS 方案` 配置云端或本地 OpenAI 兼容（免 Key）接口。

### 2. 进入课程目录页并扫描任务

1. 在浏览器中进入 **「我的课程」** → 选择目标课程，打开展示单元列表的 **「教程目录」** 页面：

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/5.png" alt="U 校园教程目录页面" width="660" />
</p>

2. 在工作台 **「任务」** 页点击 **「扫描全部」** 读取整本教材任务；若只需处理当前所在单元，点击 **「扫描本单元」**。
3. 扫描完成后可逐项勾选，或使用快捷按钮（如 **「未完成必修」**）、状态筛选、关键词搜索与 **「排除不计分」** 快速选定目标任务。

### 3. 批量处理

1. 选好任务后点击 **「批量处理勾选」**，工作台会自动切换到 **「日志」** 页，依次打开任务页、作答、提交并返回目录继续下一项。
2. 每完成一项会自动取消勾选并更新状态与得分；过程中可随时点击 **「停止处理」**，剩余勾选会自动保留，再次点击 **「批量处理勾选」** 即可**断点续跑**。
3. 若提交过快触发平台提交限流，脚本会自动停止批量任务并保留未完成勾选，稍等片刻重新点击即可继续。

### 4. 单页快捷处理与自动提交

1. 如只需处理某一个页面，手动在浏览器中打开目标题目，点击工作台 **「处理当前页」**：

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/7.png" alt="单页题目作答示例" width="660" />
</p>

2. 默认开启 **「自动提交」**，作答完成后会在短暂延迟后自动交卷并进入答题小结；若页面按钮结构特殊未命中，日志会提示手动提交：

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/3.png" alt="自动提交后的答题小结" width="660" />
</p>

### 5. 学习时长模式

1. 在工作台 **「任务」** 页顶部将工作模式从 **「自动作答」** 切换为 **「学习时长」**。
2. 选择预设时长或输入自定义分钟数：在目录页扫描勾选题目后点击 **「开始学习时长」** 可自动分段轮播挂机；已打开具体题目页时也可直接点击 **「仅挂当前页」**。
3. 勾选 **「挂满后提交」** 可在每段时长挂满后于当前页自动作答并提交，完成后再切下一题（支持目录批量、仅挂当前页及断点续提交）；混合勾选必修与非必修任务时会自动跳过非必修项，全选均为非必修时会给出提醒。
4. 运行中支持自动静音播放、**「跳过本题」** 动态重分摊剩余时长、随时停止与断点续挂。

<details>
<summary>展开查看常用设置项与扩展菜单说明</summary>

#### 常用设置项（工作台「设置」页）

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| **官方答案接口** | 开启 | 客观题优先直取官方答案并按天缓存；关闭后切换为纯 AI 作答 |
| **自动提交** | 开启 | 作答完成后自动点击提交；关闭后仅填写不交卷，方便人工核对 |
| **排除不计分** | 关闭 | 扫描与批量勾选时自动跳过不计分任务 |
| **词汇题录音** | 开启 | 开启时逐词跟读录音；关闭时直接翻页不录音 |
| **跳过录音模式** | 关闭 | 可选 `仅跟读`（跳过跟读/配音/角色扮演，保留自由口语）或 `全部录音` |
| **目标正确率** | `100` | 可填单值（如 `85`）或区间（如 `80-90`），按题组配额控分并自动联动放宽重做阈值 |
| **重做阈值与视频倍速** | `80` / `70` / `2` | 折叠项：普通题与录音题低于达标分自动重做，视频播放倍速支持 `0.25–4` |
| **语音识别与合成 (STT / TTS)** | 关闭 | 折叠项：支持独立选择 `STT 方案` / `TTS 方案`，内置云端服务（腾讯云 ASR、硅基流动、OpenAI、Groq 等）与本地 OpenAI 兼容免 Key 服务 |
| **调试与配置导入导出** | — | 折叠项：支持调试日志、JSON 配置导入/导出、恢复默认；「设置」页顶部支持切换深色模式 |

#### 脚本管理器扩展菜单

点击浏览器工具栏中的篡改猴 / 脚本猫图标，可直接使用 6 条快捷命令：**显示 / 隐藏工作台**、**折叠 / 展开工作台**、**重置工作台位置**、**快速处理当前页**、**清除官方答案缓存**、**导出当前页面结构快照**。

</details>

---

## 支持题型

项目已基本完成对 U 校园所有主流教材的适配，覆盖新旧双代播放器中的绝大多数题型：

| 类别 | 已适配题型 |
| --- | --- |
| 选择与判断 | 单选、多选、判断、判断改错、听力选择、视频选择、词汇测试、单元测试（含跨域 iTest 试卷） |
| 填空与词汇 | 普通填空、听力填空 / 听写、选词填空、下拉填空（含图片 / 图文下拉）、首字母填空、中文括注填空、词汇闪卡 |
| 匹配与排序 | 人物 / 信息匹配、段落匹配、拖拽排序、React Flow 连线匹配 |
| 阅读与主观题 | 阅读问答、My Voice 文本回答、翻译、写作、视频 Summary、讨论区发帖、量表 / 滑块 / 星级自评、自评清单 |
| 音视频与口语 | 音视频播放、视频弹窗题、词汇 / 句子 / 段落跟读、视频配音、对话挖空口语、角色扮演、开放 / 限时自主口语、带图口语 |

> **不适配范围**：AI 实时口语对话、多文件 / 附件上传类任务会自动识别并跳过。

---

## 常见问题

- **没有出现工作台，或误点了跨源「拒绝」？**
  确认已开启「允许用户脚本」并刷新页面；隐藏后可从扩展菜单点击「显示 / 隐藏工作台」恢复。误点跨源拒绝可在篡改猴管理面板 → 本脚本 →「设置」的域名白名单中重新允许。
- **不想配大模型 API，或想纯 AI 作答？**
  官方答案接口默认开启并覆盖多数客观题，留空 API 即可使用（遇到主观题自动跳过）；想纯 AI 作答在设置中关闭「官方答案接口」即可。
- **听力转写与无样音口语怎么处理？**
  自带原声的跟读、配音与角色扮演无需配置；听力转写与自由 / 限时口语需在「设置 → 语音识别与合成 (STT / TTS)」选择云端或本地免 Key 接口，未配置时自动跳过且不消耗大模型调用。
- **如何控分、跳过录音，以及遇到提交限流怎么办？**
  在设置中调整 `target_accuracy`（如 `85` 或 `80-90`）与 `skip_record_mode`（`follow_aloud` / `all`）。触发平台限流（`600001` / `600002`）时脚本会自动停跑并保留勾选，稍后重新点击继续即可。
- **遇到未适配题型或作答异常如何反馈？**
  带图题请先确认开启 `screenshot` 并使用多模态模型。反馈时请在题目页打开工作台「日志」→ 点击 **「导出结构」** 与 **「导出」**（已自动脱敏），附在 [Issue](https://github.com/YSJohnson/UnipusAI-Helper/issues) 中。

---

## 最新更新 · v1.0.0-rc.2

扩展学习时长与本地语音能力，新增可读版构建产物，并集中修复 `course-v2` / `course-v3` 的口语录音、单元测试、题型解析与弹窗交互问题。完整历史见 [CHANGELOG.md](https://github.com/YSJohnson/UnipusAI-Helper/blob/main/CHANGELOG.md)。

- `[feat]` 学习时长模式新增「挂满后提交」，混合勾选时自动跳过非必修项并对全选非必修给出提醒（[PR #187](https://github.com/YSJohnson/UnipusAI-Helper/pull/187)、[#194](https://github.com/YSJohnson/UnipusAI-Helper/issues/194)）
- `[feat]` 新增本地 OpenAI 兼容 STT / TTS 免 Key 支持，并将语音设置页优化为独立的 `STT 方案` / `TTS 方案` 选择器（[PR #205](https://github.com/YSJohnson/UnipusAI-Helper/pull/205)）
- `[fix]` 集中修复 `course-v3` 单元测试跨 frame 确认与轮播补答、填空/富文本/连线与懒加载恢复、虚拟麦克风兼容与口语录音停录，以及规则弹窗关闭（[PR #207](https://github.com/YSJohnson/UnipusAI-Helper/pull/207)–[#210](https://github.com/YSJohnson/UnipusAI-Helper/pull/210)）
- `[fix]` 修复文本超平台字数上限卡死、协议相对音频下载失败、未配置 TTS 误调 AI、口语异步切题失败及 `course-v2` 讨论题 / 共享材料 / 混合页视频等待等问题（[PR #199](https://github.com/YSJohnson/UnipusAI-Helper/pull/199)、[#202](https://github.com/YSJohnson/UnipusAI-Helper/issues/202)、[#201](https://github.com/YSJohnson/UnipusAI-Helper/issues/201)、[#193](https://github.com/YSJohnson/UnipusAI-Helper/issues/193)、[#125](https://github.com/YSJohnson/UnipusAI-Helper/issues/125)、[PR #184](https://github.com/YSJohnson/UnipusAI-Helper/pull/184)）

---

## Python 桌面版（维护模式）

Python 桌面版（`v3.9.23`）已转入维护模式，不再同步新特性，仅保留给需要 **本地离线 Whisper 转写** 或 **本地 Edge-TTS / Windows SAPI5** 的用户。

<details>
<summary>展开查看 Python 桌面版安装、配置与使用说明</summary>

<br />

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/1.png" alt="Python 桌面工作台" width="760" />
</p>

### 环境要求

- Windows 10 / 11 或 macOS，Python 3.9+（推荐 3.10–3.13），Edge 或 Chrome，FFmpeg（Windows 可自动下载，macOS 用 `brew install ffmpeg`）。

### 安装与启动

```powershell
# Windows
git clone https://github.com/YSJohnson/UnipusAI-Helper.git
cd UnipusAI-Helper
py -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe UnipusAI_Helper.py
```

```bash
# macOS
git clone https://github.com/YSJohnson/UnipusAI-Helper.git
cd UnipusAI-Helper
bash scripts/UnipusAI-Helper.command
```

更新使用 `git pull` 并重装依赖（`config.json` 已忽略不会被覆盖）；跳过启动环境检查可加 `--skip-check`。

### 配置文件（`config.json`）

首次启动自动弹出配置界面，完整模板见 [config.example.json](https://github.com/YSJohnson/UnipusAI-Helper/blob/main/config.example.json)：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `username` / `password` | `""` | U 校园登录账号与密码 |
| `api_key` / `base_url` / `model` | `""` | OpenAI 兼容接口参数（仅做官方答案覆盖的客观题可留空） |
| `target_accuracy` / `skip_record_mode` | `100` / `"off"` | 客观题目标正确率与录音跳过策略 |
| `score_threshold` / `record_score_threshold` | `80` / `70` | 自动重做达标分 |
| `tts_engine` / `tts_voice` / `tts_proxy` | `"auto"` / `""` / `""` | 本地 TTS 引擎（`auto` / `edge` / `sapi` / `off`）、音色与代理 |
| `browser` / `screenshot` / `answer_api_enabled` | `"edge"` / `false` / `true` | 浏览器后端、多模态识图、官方答案接口开关 |

### 界面与常见问题

![工作台就绪](https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/2.png)
![课程目录](https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/5.png)
![单页作答](https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/7.png)
![答题小结](https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/3.png)

- **`edge-tts` 无声或 403**：升级至 `edge-tts >= 7.3.1`，必要时配置 `tts_proxy` 或改用 `tts_engine: "sapi"`。
- **首次听力转写较慢**：会自动下载本地 Whisper `base` 模型（约 140 MB）并缓存。

</details>

---

## 致谢

- 感谢 [UnipusAI](https://github.com/Zzj-klwgxdz/UnipusAI)，桌面版早期借鉴了其解析框架思路与登录状态处理机制。
- 感谢 [MyUserScripts](https://github.com/SSmJaE/MyUserScripts) 与 [UnipusHelperPro](https://github.com/Duster-Cule/UnipusHelperPro)，官方答案接口的解密与认证方案参考了其公开思路。
- 感谢 [TG 小树屋](https://t.me/xiaoshuwu/9057) 的推荐，以及所有提交 PR、反馈问题与参与测试的社区贡献者。

<a href="https://github.com/YSJohnson/UnipusAI-Helper/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=YSJohnson/UnipusAI-Helper" alt="Contributors" />
</a>

---

## 🌟 Star History

如果这个项目对你有帮助，欢迎点个 Star 支持一下！这对我非常重要！

[![Star History Chart](https://api.star-history.com/svg?repos=YSJohnson/UnipusAI-Helper&type=Date)](https://www.star-history.com/#YSJohnson/UnipusAI-Helper&Date)

![访问量](https://api.visitorbadge.io/api/visitors?path=YSJohnson%2FUnipusAI-Helper&label=%E8%AE%BF%E9%97%AE%E9%87%8F&countColor=%23007AFF&style=flat)

---

## License

本项目采用 [AGPLv3](https://github.com/YSJohnson/UnipusAI-Helper/blob/main/LICENSE) 协议开源；修改版、衍生作品及作为网络服务（SaaS）运行时均须以相同协议开源完整源码。

> [!WARNING]
> 本项目仅用于自动化、Web 交互、语音识别与大模型接口接入的学习研究，请遵守学校、平台规则与相关法律法规。
