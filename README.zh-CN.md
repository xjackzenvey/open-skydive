<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/wordmark-dark.svg">
    <img src="docs/media/wordmark.svg" width="390" alt="Open Skydive">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Valen-Team/open-skydive/releases/latest"><img src="https://img.shields.io/github/v/release/Valen-Team/open-skydive?style=flat&amp;color=3964FE&amp;labelColor=1E232C" alt="最新版本"></a>
  <a href="#download"><img src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-3964FE?style=flat&amp;labelColor=1E232C" alt="macOS、Windows、Linux"></a>
  <a href="https://github.com/Valen-Team/open-skydive/actions/workflows/ci.yml"><img src="https://github.com/Valen-Team/open-skydive/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://discord.gg/TcVX8ks7bw"><img src="https://img.shields.io/badge/Discord-%E5%8A%A0%E5%85%A5%E4%BA%A4%E6%B5%81-3964FE?style=flat&amp;logo=discord&amp;logoColor=white&amp;labelColor=1E232C" alt="Discord：加入交流"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-555555?style=flat&amp;labelColor=1E232C" alt="Apache 2.0"></a>
</p>

<p align="center"><b>边说边操作真实桌面，关键一步始终由你把关。</b><br>本机语音识别、蓝色虚拟指针瞄准、按证据放行低风险操作，随时人工接管。</p>

<p align="center"><a href="README.md">English</a> · <b>简体中文</b>　<a href="#workflow">工作流</a> · <a href="#download">下载安装</a> · <a href="#connections">连接与隐私</a> · <a href="#first-run">离线练习</a> · <a href="#build">从源码运行</a> · <a href="docs/getting-started.zh-CN.md">图文指南</a> · <a href="#mcp">MCP</a></p>

<a id="product-demo"></a>
<p align="center">
  <img src="docs/media/open-skydive-demo-zh.gif" width="840" alt="连续切换 Chrome 设置，打开电音模式，把两人连座改成三人连座，最后移动鼠标接管桌面">
  <br><a href="docs/media/open-skydive-demo-zh.gif?raw=true">查看 32 秒动图</a> · <a href="https://github.com/Valen-Team/open-skydive/releases/download/v0.6.0/open-skydive-demo-zh.mp4"><b>下载 80 秒有声演示</b></a>（MP4，约 12 MB）
  <br><sub>桌面实录剪辑，使用合成语音和脚本确认。海报编辑由脚本提交本地指令。</sub>
</p>

<a id="workflow"></a>

## 如何控制桌面

选择显示器或框选工作区。可以先试试让 Open Skydive 在浏览器中找到一条笔记，再起草回复。

1. **说话或打字。** 可选的 Sherpa-ONNX 语音包约 134 MB，支持在本机转写中英文。打字无需下载语音包。[Gemini Live](#connections) 是单独开启的云端语音功能。
2. **查看蓝色指针。** 规划时，透明叠加层上的蓝色指针会标出目标，你仍能使用鼠标。在 macOS、Windows 和 X11 上，点击时会短暂移动系统光标，只有在你未接管时才会归位。
3. **核对目标。** 选择**智能审批**后，经核验的低风险操作可以自动执行。**双脑**模式下，自动点击还需复核方在无标记截图上独立定位到同一目标，并判定为低风险。点击通过后，输入文字仍需单独核验。智能审批和每次询问都会在发送消息前请你确认。单脑模式下，可为本次会话开启 [Turbo](docs/getting-started.zh-CN.md#approval)，让文字指令自动发送普通单行消息。删除、支付、发布和授权仍需确认。
4. **停止或接管。** 按一次 **Esc** 中断任务并停止收音和播报，一秒内按两次 **Esc** 退出桌面控制。开启**移动鼠标即接管**后，规划期间也可以移动鼠标中断任务。

<a id="news"></a>

## News · 版本动态

- **[v0.6.2](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.2)** · 2026-12-19　可选择副屏或框选工作区，用蓝色指针核对目标，并选择三档审批。新增本机模型发现、Codex CLI、Gemini Vision 和可选的 Gemini Live。
- **[v0.6.1](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.1)** · 2026-12-18　点「一键体验」即可离线试用。首页可下载语音包、检测麦克风或连接桌面。已配置用户直接进入悬浮控制栏。
- **[v0.6.0](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.0)** · 2026-12-17　首页可直接连接并测试视觉模型。明确指定的网址可直接打开，文字任务可选合并确认连续键盘输入。
- **[v0.5.0](https://github.com/Valen-Team/open-skydive/releases/tag/v0.5.0)** · 2026-12-17　用中文下指令时，可以停顿后继续说，也可以中途改口。改进了 Windows 高分屏截图和输入焦点处理。
- **[v0.4.1 预览版](https://github.com/Valen-Team/open-skydive/releases/tag/v0.4.1)** · 2026-12-16　启动页可选单脑或双脑，也可以直接进入离线练习，无需密钥。
- **[v0.4.0](https://github.com/Valen-Team/open-skydive/releases/tag/v0.4.0)** · 2026-12-15　新增「夜航现场」练习、语音包安装引导和模型连接测试。

<a id="download"></a>

## 下载安装

安装 **Open Skydive 0.6.2** 即可使用离线练习画布，无需密钥或桌面权限。

| 平台 | v0.6.2 安装包 | 验证状态与说明 |
| --- | --- | --- |
| macOS · Apple 芯片 | [下载 DMG](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.2/Open-Skydive-0.6.2-mac-arm64.dmg) | 拖入「应用程序」后启动。未经 Apple 公证，如被拦截请看 [macOS 首次打开步骤](docs/packaging.md#macos-first-launch)。桌面控制需授予辅助功能与录屏权限。**单脑**视觉模式下可选择共享辅助功能（AX）控件信息。 |
| Windows · x64 | [下载 EXE](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.2/Open-Skydive-0.6.2-windows-x64.exe) | 运行安装程序后从「开始」菜单打开。未签名安装包可能触发 SmartScreen 提示。目标窗口需为普通权限，原生输入已由自动化模拟事件测试覆盖。 |
| Linux · x64（X11） | [下载 DEB](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.2/open-skydive_0.6.2_amd64.deb) | Linux 完整桌面控制的**已验证路径**（需 `libX11`、`libXtst`）。Release 同时提供便携 `.tar.gz`。 |

[0.6.2 全部下载](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.2) · [SHA-256 校验和](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.2/SHA256SUMS.txt) · [代码签名策略](docs/packaging.md#code-signing-policy) · [隐私策略](#privacy) · [安装和排障](docs/packaging.md) · [历史版本](https://github.com/Valen-Team/open-skydive/releases)

终端安装命令默认获取最新发行版并校验 SHA-256。需要指定 v0.6.2 时，请使用上方下载链接。

```sh
# macOS（Apple 芯片）或 Linux（x64）
curl -fsSL https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.sh | sh

# macOS Homebrew 安装
brew tap valen-team/skydive https://github.com/Valen-Team/open-skydive
brew install --cask valen-team/skydive/open-skydive
```

```powershell
# Windows（64 位 PowerShell）
irm https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.ps1 | iex
```

<a id="connections"></a>
<a id="privacy"></a>

## 连接方式、隐私与操作边界

使用本地语音识别时，麦克风音频留在本机。视觉请求可能包含截图、转写片段、指令和近期操作。单独开启 **Gemini Live** 后，麦克风音频会实时发往 Google。应用在本机识别密钥前缀，遇到 `sk-` 等多个服务共用的前缀时，会请你在测试前确认接收方。

| 连接方式 | 可用范围 | 所需条件 | 截图与音频发往哪里 | 双脑复核与费用说明 |
| --- | --- | --- | --- | --- |
| **离线画布 / 本地指令** | v0.6.2 与源码 | 无需密钥（可选约 134 MB 本机语音包） | 截图与音频均留在本机 | 无远端请求；免费 |
| **OpenAI** | v0.6.2 与源码 | `OPENAI_API_KEY`（默认 `gpt-6.1-terra`） | 截图、指令、转写片段与近期操作发往 OpenAI，语音留在本机 | 开启双脑时默认把无标记工作区截图与转写发给 Valen（或自配 `SKYDIVE_DUAL_DECIDER`），API 按量计费 |
| **DeepSeek** | v0.6.2 与源码 | `DEEPSEEK_API_KEY`（默认 `deepseek-flash`） | 同上发往 DeepSeek，若开启提前定位，打开麦克风即发一张截图 | 双脑同上，API 按量计费 |
| **Gemini Vision** | v0.6.2 与源码 | `GEMINI_API_KEY`，可选 `GEMINI_MODEL`（默认 `gemini-2.5-flash`） | 截图、指令、转写片段与近期操作发往 `generativelanguage.googleapis.com`，语音留在本机 | 双脑同上，按 Google AI API 计费 |
| **Anthropic Claude** | v0.6.2 与源码 | `ANTHROPIC_API_KEY`（默认 `claude-sonnet-4-5`） | 截图与上下文发往 Anthropic Messages API，语音留在本机 | 双脑同上，API 按量计费 |
| **OpenRouter** | v0.6.2 与源码 | `OPENROUTER_API_KEY` | 截图与上下文发往 OpenRouter Chat Completions，语音留在本机 | 双脑同上，API 按量计费 |
| **本机 Ollama / LM Studio** | v0.6.2 支持自动发现 | 本机视觉模型，Ollama 使用 `127.0.0.1:11434`，LM Studio 使用 `127.0.0.1:1234` | 只在本机处理时，请选用本地部署的模型和单脑模式，并关闭云端功能 | 远端双脑复核会把截图发给界面显示的复核方 |
| **Codex 账号** | v0.6.2 与源码 | 通过官方 Codex CLI 登录 | 本机 `codex app-server` 将截图和任务上下文发往 Codex 服务。只读会话禁用外部工具、MCP、网页搜索和本地历史记录。 | 使用 Codex 账号额度。查看[设置和平台验证情况](docs/getting-started.zh-CN.md#model-setup) |
| **Qwen Live** | 文字、麦克风或 Windows 模拟语音 | 在项目根目录的 `.env` 配置 `DASHSCOPE_API_KEY` | [按需向阿里云百炼发送输入、选区画面与工具结果](#qwen-live)，按量计费。 |
| **Gemini Live** | v0.6.2 与源码，默认关闭 | `GEMINI_API_KEY`，可选 `GEMINI_LIVE_MODEL`（默认 `gemini-live-1`） | Google 接收实时麦克风音频。共享所选屏幕或选区需要另行确认。 | 纯语音不能操作桌面。共享画面后仍按当前设置核验和审批，可能产生 API 费用。 |
| **自定义服务** | v0.6.2 与源码 | 服务地址（公网须 HTTPS，本机或私有 IP 可用明文 HTTP）、模型 ID、设置页面要求填写 API 密钥 | 截图与上下文发往你配置的服务端（Responses 或 Chat Completions） | 双脑同上，按所选服务计费 |

<a id="qwen-live"></a>

### 使用千问实时会话

1. 在源码根目录的 `.env` 中填入 `DASHSCOPE_API_KEY`，重启应用。当前使用北京端点，默认模型为 `qwen3.8-omni-flash-realtime`。
2. 如需控制桌面，在设置中选择桌面、显示器或工作区，输入方式选 **Qwen Live**，应用设置。此模式逐次审批，不需要另一个视觉模型。
3. 打开 **连接 Live**，选择文字、麦克风或模拟语音，然后连接。文字和模拟语音使用主输入框，不打开麦克风。模拟语音由 Windows 本机合成，最多 300 个字符。
4. 需要模型看屏时，另行勾选 **共享选区画面**。直接关闭设置即可下达指令。重新应用设置会断开会话。按 Esc 停止会话，也可在 Live 中中断当前指令。

画面共享期间默认每秒采样一次，跳过不变画面。文字指令会重新采集最新画面，并附加静音音频以满足服务端要求。生成动作和等待审批时固定参考帧，动作成功后重新观察，单条指令最多连续调用 12 次工具。过期或无法匹配的画面不会用来执行输入。连接断开后需要手动重连并重新授权共享。

可在 `.env` 通过 `LIVE_INPUT_MODE` 选择默认输入方式（`text`、`microphone`、`synthetic`），通过 `LIVE_AUDIO_OUTPUT=false` 关闭语音回复。`LIVE_VIDEO_FPS` 支持 1 或 2，宽高配置是上传上限。其他选项见 [.env.example](.env.example)。

**桌面控制和隐私**

- **双脑复核。** 默认由托管的 Valen 4B 接收无标记截图和转写内容。可将 `SKYDIVE_DUAL_DECIDER` 设为 `planner`、`decisions` 或 `jev` 切换复核方。详见[决策服务](docs/performance.md#decision-providers)。
- **窗口焦点。** 共享范围限制截图和指针目标。点击可能切换焦点，批准键盘输入前请核对焦点窗口。
- **本机语音。** 预热只加载已安装的识别模型，不打开麦克风。离线语音播报默认关闭。使用外放时，播报期间暂停收音。戴耳机时可开启**耳机模式**，用说话打断播报。
- **托盘和按住说话。** 两者默认关闭。隐藏到托盘会停止收音、抓屏、播报、Gemini Live 和桌面桥接访问。重新打开后，需再次授权共享画面才能开始新的桌面任务。

[隐私策略](https://valen-team.github.io/zh-Hans/open-skydive/start/models-and-privacy/#privacy-policy) · [图文上手与排障](docs/getting-started.zh-CN.md) · [环境变量清单](.env.example)

<a id="first-run"></a>

## 一分钟离线体验（免密钥、免权限）

在桌面应用点 **一键体验**，也可以打开[在线练习画布](https://valen-team.github.io/open-skydive/demo/)，或下载[最新版单文件 HTML](https://github.com/Valen-Team/open-skydive/releases/latest/download/open-skydive.html) 后用浏览器打开。

1. **改海报。** 打开 **♫ 夜航现场 → 海报**，粘贴指令后按 **Enter**：

   ```text
   把海报底色换成奶油黄，日期改到8月24日，把 ALL NIGHT 贴纸贴到唱片上
   ```

   核对黄色底色、**08.24** 和唱片上的贴纸。点 **导出** 保存可编辑的 `.excalidraw` 文件。
2. **换连座。** 打开 **选座**，依次输入 `选两个连座，越靠前越好`、`我们三个人坐第三排中间`，核对座位从 **A4–A5** 换到 **C4–C6**。

<a id="local"></a>

### 免密钥用本地指令控制浏览器

1. 下载[徒步手册](docs/field-guide-zh.html?raw=true)并在浏览器打开。在桌面应用点 **控制电脑 → 框选工作区** 框住网页。
2. 选 **本地指令**，关闭 **只标注，不操作**，点 **开启桌面控制**。
3. 点击网页让其获得焦点，在浮动条输入 `查找，然后输入“日落山脊”`，按 Enter 并逐步确认，核对出发时间 **17:40**。

<a id="build"></a>

## 从源码运行

需要图形桌面、**Node.js 22.12+** 与 npm：

```sh
git clone https://github.com/Valen-Team/open-skydive.git
cd open-skydive
npm ci
npx install-electron
npm start
```

以下命令可检查语音、离线播报和显示后端，无需截屏，也不会输出密钥。macOS 权限请在应用内的 **环境与权限自检** 中查看。

```sh
node tools/doctor.mjs --json
```

**Linux。** 完整桌面控制请使用 X11。在 Wayland 下默认只共享画面用于标注。没有经过验证的全局急停快捷键时，不申请输入权限。[Wayland 设置和 Linux x64 AppImage 构建](docs/getting-started.zh-CN.md#linux)仍待真机验证。

<a id="mcp"></a>

## MCP 与 Coding Agent 接入

源码仓库自带零依赖 stdio MCP 服务（`desktop/mcp.mjs`，需 Node.js 22.12+），可接入 **Claude Code**、**Codex**、**Cursor** 与 **OpenCode**：

```sh
# 只读状态自检（不截屏、不上传图片、不打印令牌）
node desktop/mcp.mjs --status

# 输出对应客户端配置片段或命令
node desktop/mcp.mjs --print-config claude
node desktop/mcp.mjs --print-config codex
node desktop/mcp.mjs --print-config cursor
node desktop/mcp.mjs --print-config opencode
```

- 使用 **v0.6.0–v0.6.1 安装包**时，在启动桌面应用和 stdio 服务时为两端设置相同的环境变量 `SKYDIVE_MCP_PORT` 和 `SKYDIVE_MCP_TOKEN`。妥善保管令牌。
- 使用 **v0.6.2 及之后的桌面应用**时，也可打开 **设置 → 语音与操作选项 → 允许本机 MCP 自动发现**。同一系统账号下的其他进程可以读取 `bridge.json` 中的令牌。参见[客户端配置指南](skills/open-skydive/SKILL.md)。
- **授权前检查 `permissions.observe`。** 新启动的服务未连接桥接时，可能截取整个主屏。可以为 stdio 服务设置 `SKYDIVE_MCP_BRIDGE_ONLY=1`，将抓屏范围限制在应用已共享的区域。`skydive_act` 默认试运行只限制执行操作。实际执行需要桥接连接，仍遵守只标注模式、审批与接管规则。

- [MCP 配置与权限边界指南](docs/mcp.md) · [测试](docs/testing.md) · [性能实测](docs/performance.md) · [构建安装包](docs/packaging.md#build-from-source)
- [项目文档](https://valen-team.github.io/zh-Hans/open-skydive/) · [Hugging Face](https://huggingface.co/spaces/Valen-Team/Open-Skydive?lang=zh) · [Valen-Decision](https://github.com/Valen-Team/Valen) · [Roller](https://github.com/Valen-Team/Roller)

Open Skydive 是 [Valen Team](https://github.com/Valen-Team) 独立开发的 [OpenAI Skydive](https://openai.com/index/meet-skydive/) 开源替代方案，与 OpenAI 无隶属关系。[技术观察与局限](docs/observations.md) · [Apache 2.0 许可证](LICENSE)

## 社区交流

### 加入 Discord 和微信群

欢迎加入 [Valen Team Discord](https://discord.gg/TcVX8ks7bw)，或扫描下方二维码加入 **Open Skydive 交流群**！分享你用语音完成的桌面操作、交流使用技巧，或告诉我们你希望下一个版本支持什么。

<p align="center">
  <a href="docs/media/wechat-group.png"><img src="docs/media/wechat-group-compact.svg" width="172" height="172" alt="用微信扫码加入 Open Skydive 交流群"></a>
  <br><sub>请在 2026 年 12 月 22 日前扫码。若已过期，欢迎在 <a href="https://github.com/Valen-Team/open-skydive/issues">Issues</a> 留言提醒我们更新。</sub>
</p>

### 贡献者

感谢每一位为 Open Skydive 编写代码、完善文档和测试桌面操作的朋友！[查看全部贡献者](https://github.com/Valen-Team/open-skydive/graphs/contributors)

<table>
  <tr>
    <td align="center"><a href="https://github.com/Liuziyu77"><img src="https://github.com/Liuziyu77.png?size=128" width="64" height="64" alt="Liuziyu77"><br><sub><b>Liuziyu77</b></sub></a></td>
    <td align="center"><a href="https://github.com/SYuan03"><img src="https://github.com/SYuan03.png?size=128" width="64" height="64" alt="SYuan03"><br><sub><b>SYuan03</b></sub></a></td>
    <td align="center"><a href="https://github.com/yuhangzang"><img src="https://github.com/yuhangzang.png?size=128" width="64" height="64" alt="yuhangzang"><br><sub><b>yuhangzang</b></sub></a></td>
    <td align="center"><a href="https://github.com/caseclose"><img src="https://github.com/caseclose.png?size=128" width="64" height="64" alt="caseclose"><br><sub><b>caseclose</b></sub></a></td>
    <td align="center"><a href="https://github.com/qiaowoo"><img src="https://github.com/qiaowoo.png?size=128" width="64" height="64" alt="qiaowoo"><br><sub><b>qiaowoo</b></sub></a></td>
    <td align="center"><a href="https://github.com/FreeCodeBaby"><img src="https://github.com/FreeCodeBaby.png?size=128" width="64" height="64" alt="FreeCodeBaby"><br><sub><b>FreeCodeBaby</b></sub></a></td>
    <td align="center"><a href="https://github.com/o0stinger0o"><img src="https://github.com/o0stinger0o.png?size=128" width="64" height="64" alt="o0stinger0o"><br><sub><b>o0stinger0o</b></sub></a></td>
    <td align="center"><a href="https://github.com/cbbtoagi"><img src="https://github.com/cbbtoagi.png?size=128" width="64" height="64" alt="cbbtoagi"><br><sub><b>cbbtoagi</b></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/wenkangwei"><img src="https://github.com/wenkangwei.png?size=128" width="64" height="64" alt="wenkangwei"><br><sub><b>wenkangwei</b></sub></a></td>
    <td align="center"><a href="https://github.com/brixtonpham"><img src="https://github.com/brixtonpham.png?size=128" width="64" height="64" alt="brixtonpham"><br><sub><b>brixtonpham</b></sub></a></td>
    <td align="center"><a href="https://github.com/Aaryanxvi"><img src="https://github.com/Aaryanxvi.png?size=128" width="64" height="64" alt="Aaryanxvi"><br><sub><b>Aaryanxvi</b></sub></a></td>
    <td align="center"><a href="https://github.com/yumestk"><img src="https://github.com/yumestk.png?size=128" width="64" height="64" alt="yumestk"><br><sub><b>yumestk</b></sub></a></td>
    <td align="center"><a href="https://github.com/hailong-oki"><img src="https://github.com/hailong-oki.png?size=128" width="64" height="64" alt="hailong-oki"><br><sub><b>hailong-oki</b></sub></a></td>
    <td align="center"><a href="https://github.com/jigs1188"><img src="https://github.com/jigs1188.png?size=128" width="64" height="64" alt="jigs1188"><br><sub><b>jigs1188</b></sub></a></td>
    <td align="center"><a href="https://github.com/ARG-NILLS"><img src="https://github.com/ARG-NILLS.png?size=128" width="64" height="64" alt="ARG-NILLS"><br><sub><b>ARG-NILLS</b></sub></a></td>
  </tr>
</table>
