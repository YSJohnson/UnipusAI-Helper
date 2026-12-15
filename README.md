<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/website/public/favicon.svg" alt="UnipusAI-Helper" width="88" height="88" />
</p>

<h1 align="center">UnipusAI-Helper</h1>

<p align="center">
  U 校园 AI 版自动化学习助手。把繁琐的题目交给它，把时间还给自己。
</p>

<p align="center">
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/releases"><img alt="Userscript" src="https://img.shields.io/badge/userscript-v1.0.0--rc.1-007AFF"></a>
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPLv3-blue.svg"></a>
  <img alt="Release 下载量" src="https://img.shields.io/github/downloads/YSJohnson/UnipusAI-Helper/total?label=Release%20%E4%B8%8B%E8%BD%BD%E9%87%8F&color=brightgreen">
  <img alt="jsDelivr 加载量" src="https://img.shields.io/jsdelivr/gh/hy/YSJohnson/UnipusAI-Helper?label=jsDelivr%20%E5%8A%A0%E8%BD%BD%E9%87%8F&color=blue">
</p>

<p align="center">
  <a href="https://github.com/YSJohnson/UnipusAI-Helper/releases/latest/download/unipus-ai-helper.user.js"><b>一键安装脚本</b></a> ·
  <a href="https://ysjohnson.github.io/UnipusAI-Helper/"><b>在线交互体验</b></a> ·
  <a href="#快速开始">快速开始</a> ·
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
- **纯浏览器虚拟麦克风**：跟读、配音与角色扮演直接注入教材原声；配合在线 STT / TTS 处理听力转写与开放口语，无需虚拟声卡。
- **自动作答与学习时长**：支持目录扫描、批量断点续跑、目标正确率控分、限流自动停跑，以及独立的学习时长挂机模式。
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

### 3. 首次授权与使用

1. 登录 [U 校园](https://ucloud.unipus.cn/home) 或进入课程目录页，右下角出现悬浮工作台即生效。
2. 首次请求接口弹出跨源提示时，点击 **「总是允许全部域名」**（请勿拒绝或超时）。
3. 客观题可免配置直接运行；主观题需在工作台 **「设置」** 填写大模型 API 并保存。在课程目录页扫描勾选即可批量处理，也可单页作答或切换至「学习时长」模式。

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/YSJohnson/UnipusAI-Helper@main/docs/images/tampermonkey3.png" alt="油猴跨源资源访问提示：点击总是允许全部域名" width="660" />
</p>

> [!NOTE]
> 请勿手动开启 `@noframes`，否则新版 `course-v3`（`ipub.unipus.cn`）跨域答题页面无法注入。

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
  自带原声的跟读、配音与角色扮演无需配置；听力转写与自由 / 限时口语需在「设置 → 进阶选项」配置在线 STT / TTS 接口，未配置时自动跳过。
- **如何控分、跳过录音，以及遇到提交限流怎么办？**
  在设置中调整 `target_accuracy`（如 `85` 或 `80-90`）与 `skip_record_mode`（`follow_aloud` / `all`）。触发平台限流（`600001` / `600002`）时脚本会自动停跑并保留勾选，稍后重新点击继续即可。
- **遇到未适配题型或作答异常如何反馈？**
  带图题请先确认开启 `screenshot` 并使用多模态模型。反馈时请在题目页打开工作台「日志」→ 点击 **「导出结构」** 与 **「导出」**（已自动脱敏），附在 [Issue](https://github.com/YSJohnson/UnipusAI-Helper/issues) 中。

---

## 最新更新 · v1.0.0-rc.1

很高兴向大家宣布，**UnipusAI-Helper userscript版今天正式发布 `v1.0.0-rc.1`**！经过十余个早期版本的持续迭代与社区反馈，userscript版已正式成为项目唯一主线，原 Python 桌面版同步转入维护模式。欢迎升级体验并反馈细节问题，一起把 `v1.0.0` 正式版打磨完善。

完整历史见 [CHANGELOG.md](https://github.com/YSJohnson/UnipusAI-Helper/blob/main/CHANGELOG.md)
- `[feat]` 适配 `course-v2` 限时自主口语题，支持识别录音时限与自动启停录音
- `[fix]` 修复开放口语题复读题干并反复重录的问题，按指令区分跟读与自主回答并复核低分录音（[#180](https://github.com/YSJohnson/UnipusAI-Helper/issues/180)）
- `[fix]` 适配角色扮演题的录音图标点击与整页自动提交
- `[fix]` 识别平台提交限流回执（`600001` / `600002`），触发时停止批量任务并保留剩余勾选（[#181](https://github.com/YSJohnson/UnipusAI-Helper/issues/181)）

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

---

## License

本项目采用 [AGPLv3](https://github.com/YSJohnson/UnipusAI-Helper/blob/main/LICENSE) 协议开源；修改版、衍生作品及作为网络服务（SaaS）运行时均须以相同协议开源完整源码。

> [!WARNING]
> 本项目仅用于自动化、Web 交互、语音识别与大模型接口接入的学习研究，请遵守学校、平台规则与相关法律法规。
