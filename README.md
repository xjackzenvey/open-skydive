<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/wordmark-dark.svg">
    <img src="docs/media/wordmark.svg" width="390" alt="Open Skydive">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Valen-Team/open-skydive/releases/latest"><img src="https://img.shields.io/github/v/release/Valen-Team/open-skydive?style=flat&amp;color=3964FE&amp;labelColor=1E232C" alt="Latest release"></a>
  <a href="#download"><img src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-3964FE?style=flat&amp;labelColor=1E232C" alt="macOS, Windows and Linux"></a>
  <a href="https://github.com/Valen-Team/open-skydive/actions/workflows/ci.yml"><img src="https://github.com/Valen-Team/open-skydive/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://discord.gg/TcVX8ks7bw"><img src="https://img.shields.io/badge/Discord-Join_the_chat-3964FE?style=flat&amp;logo=discord&amp;logoColor=white&amp;labelColor=1E232C" alt="Discord: join the chat"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-555555?style=flat&amp;labelColor=1E232C" alt="Apache 2.0"></a>
</p>

<p align="center"><b>Steer your real desktop by voice or text, with human control at every critical step.</b><br>Local speech recognition, blue virtual pointer aiming, evidence-checked approvals and instant takeover.</p>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">简体中文</a>　<a href="#workflow">Workflow</a> · <a href="#download">Download</a> · <a href="#connections">Connections &amp; privacy</a> · <a href="#first-run">Offline practice</a> · <a href="#build">Run from source</a> · <a href="docs/getting-started.md">Setup guide</a> · <a href="#mcp">MCP</a></p>

<a id="product-demo"></a>
<p align="center">
  <img src="docs/media/open-skydive-demo-en.gif" width="840" alt="Navigate Chrome settings, turn on Rave mode, change two seats to three and move the mouse to take over">
  <br><a href="docs/media/open-skydive-demo-en.gif?raw=true">Open the 32-second GIF</a> · <a href="https://github.com/Valen-Team/open-skydive/releases/download/v0.6.0/open-skydive-demo-en.mp4"><b>Download the 80-second demo with sound</b></a> (MP4, 12 MB)
  <br><sub>Edited desktop footage with synthetic speech, automated approvals and a scripted poster edit.</sub>
</p>

<a id="workflow"></a>

## How desktop control works

Choose a display or crop a working area. Try asking Open Skydive to find a note in your browser and draft a reply.

1. **Speak or type.** The `134 MB` Apache-2.0 Sherpa-ONNX Zipformer pack transcribes English and Mandarin locally (bundled in release installers since v0.6.3). An optional `198 MB` MIT Whisper Base + Silero VAD pack adds offline Bengali (`বাংলা`), Hindi (`हिन्दी`), Polish (`pl`) and multilingual auto-detect (`#145`). Typing works without any speech pack. [Gemini Live](#connections), **OpenAI Realtime** and [Qwen Live](#qwen-live) are separate cloud voice options.
2. **Watch the blue pointer.** A transparent overlay shows the target while you keep control of your mouse. On macOS, Windows and X11, a click briefly moves the system pointer and returns it only if you haven’t taken over. You can preview a reversible scroll on your real desktop with zero OS input before granting control permissions, use offline **Control numbers** (`1`–`48`, `CommandOrControl+Shift+G`), and follow **Guide-only** multi-step walkthroughs (`#148`) directly on the overlay.
3. **Review the target.** In **Smart** mode, verified low-risk steps can run automatically. In **Dual**, automatic clicks also need an independent location match on an unmarked screenshot and a low-risk verdict. A click verdict never authorizes typing. Smart and Always ask before sending messages. For typed requests, [Turbo](docs/getting-started.md#approval) can send ordinary single-line messages automatically for this session. It works in Single and in Dual with a fast risk verifier. Deleting, paying, publishing, granting access, voice sends and saved-workflow sends still require confirmation.
4. **Stop or take over.** Press **Esc** to interrupt the task and stop listening and playback. Press **Esc twice within one second** to exit desktop control. Enable **Move mouse to take over** to interrupt by moving the mouse during planning. Opt-in **Global push-to-talk** (`CommandOrControl+Shift+Space` on macOS/Linux X11, `CommandOrControl+Alt+Space` on Windows) lets you hold to speak without stealing window focus and cancels automatically on `Esc`, lock screen, sleep or 60 s timeout.
5. **Pick up where you left off.** Ask what happened while a live task is paused, then review the next action against a new screen observation. On supported Windows fields, you can [verify interrupted typing locally](docs/windows-input-verifier.md) before approving the missing text. [Try the recovery steps](docs/getting-started.md#recovery).

## News

- **[v0.6.4](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.4)** · 2026-12-23 — Ask follow-up questions while a live task is paused and review the next action on a fresh screen. Adds Qwen Live, improves interrupted typing on Windows and resolves shortcut conflicts. Mac installers are signed and notarized. The Windows installer remains unsigned.
- **[v0.6.3](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.3)** · 2026-12-20 — Bundled 134 MB offline Mandarin/English speech in release installers, guided macOS first launch with native permission prompts and per-permission reauthorization, keyless desktop scroll trial, global push-to-talk, local AX reading across macOS/Windows/Linux, offline 1–48 control numbers, Spanish UI, optional multilingual Whisper pack, OpenAI Realtime, guided walkthroughs, saved workflows, experimental background search, NVIDIA NIM preset, Gemini 4 / `gemini-helium` default with low/minimal thinking levels, and low-effort defaults for OpenAI presets.
- **[v0.6.2](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.2)** · 2026-12-19 — Choose a display or region, check the blue pointer and pick an approval mode. Discover local models or connect Codex CLI, Gemini Vision or opt-in Gemini Live.
- **[v0.6.1](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.1)** · 2026-12-18 — Try the offline demo in one click. Set up speech, test your mic or connect a model from Welcome. Returning users with a model go straight to the floating bar.
- **[v0.6.0](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.0)** · 2026-12-17 — Connect a vision model from the start screen, open a URL directly, and opt into a single approval for consecutive keyboard input.
- **[v0.5.0](https://github.com/Valen-Team/open-skydive/releases/tag/v0.5.0)** · 2026-12-17 — You can pause or correct a target mid-command in Mandarin. Windows now handles high-DPI screenshots and input focus more reliably.
- **[v0.4.1 Preview](https://github.com/Valen-Team/open-skydive/releases/tag/v0.4.1)** · 2026-12-16 — Choose Single or Dual at startup, or open the offline practice canvas without an API key.
- **[v0.4.0](https://github.com/Valen-Team/open-skydive/releases/tag/v0.4.0)** · 2026-12-15 — Added Moon Beat, guided speech pack installation and a model connection test.

<a id="download"></a>

## Download

Install **Open Skydive 0.6.4** to use the offline practice canvas or local commands without an API key.

| Platform | v0.6.4 Installer | Verification status and notes |
| --- | --- | --- |
| macOS · Apple silicon | [Download DMG](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.4/Open-Skydive-0.6.4-mac-arm64.dmg) | Apple has notarized both Developer ID–signed installers. See [macOS first-launch steps](docs/packaging.md#macos-first-launch). Requires Accessibility and Screen Recording permissions for desktop control. Optional AX metadata is available in **Single** vision mode. |
| Windows · x64 | [Download EXE](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.4/Open-Skydive-0.6.4-windows-x64.exe) | **This EXE is unsigned.** Windows may warn or block installation. Check the SHA-256 digest below before opening it. Use non-elevated target windows. Native input is covered by automated simulated-event tests. |
| Linux · x64 (X11) | [Download DEB](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.4/open-skydive_0.6.4_amd64.deb) | Verified full Linux desktop control path (`libX11`, `libXtst`). Portable `.tar.gz` is also available in the release assets. |

[All 0.6.4 downloads](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.4) · [SHA-256 checksums](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.4/SHA256SUMS.txt) · [Code signing policy](docs/packaging.md#code-signing-policy) · [Privacy policy](#privacy) · [Installation and troubleshooting](docs/packaging.md) · [Previous versions](https://github.com/Valen-Team/open-skydive/releases)

The shell and PowerShell installers fetch the latest release and verify its SHA-256 checksum. Homebrew uses the version pinned in the repository and may lag behind. Use the links above for v0.6.4.

```sh
# macOS (Apple silicon) or Linux (x64)
curl -fsSL https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.sh | sh

# macOS with Homebrew
brew tap valen-team/skydive https://github.com/Valen-Team/open-skydive
brew install --cask valen-team/skydive/open-skydive
```

```powershell
# Windows (64-bit PowerShell)
irm https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.ps1 | iex
```

<a id="connections"></a>
<a id="privacy"></a>

## Connections, privacy and boundaries

With local speech recognition, microphone audio stays on your device. Vision requests can include screenshots, transcript fragments, commands and recent actions. Enabling **Gemini Live** streams microphone audio to Google. **OpenAI Realtime** streams it to OpenAI. [Qwen Live](#qwen-live) sends text or audio and tool results to Alibaba Cloud. All three require separate consent to share the screen. Key suggestions run locally. For ambiguous prefixes such as `sk-`, confirm the destination before testing the key.

| Connection | Availability | Requirements | Where screenshots and audio go | Dual verifier and cost notes |
| --- | --- | --- | --- | --- |
| **Offline canvas / Local commands & trial** | v0.6.4 (bundled 134 MB zh-en pack, keyless desktop trial, offline control numbers, optional 198 MB multilingual pack) | None (speech stays on device; optional 198 MB Whisper Base + Silero VAD download for `bn`/`hi`/`pl`/`auto`) | Screenshots, AX control reads and audio stay on your device | Free for local use |
| **OpenAI** | v0.6.2+ | `OPENAI_API_KEY` (`gpt-6.1-terra` default; presets `gpt-6-luna`, `gpt-6.2-sol`, low reasoning effort default) | Screenshots, commands, transcript fragments and recent actions go to OpenAI. Speech stays local | Optional Dual sends unmarked workspace screenshots + transcripts to Valen (or your `SKYDIVE_DUAL_DECIDER`). API fees apply |
| **OpenAI Realtime** | v0.6.3, off by default | Official `OPENAI_API_KEY` (proxies and ChatGPT sign-in excluded), `OPENAI_REALTIME_MODEL` (`gpt-realtime`), `OPENAI_REALTIME_VOICE` (`alloy`) | Live microphone audio streams to `wss://api.openai.com/v1/realtime` after explicit disclosure. Screen sharing needs separate consent | Mutually exclusive with local mic/PTT/TTS via `AudioCoordinator`. Desktop actions follow active approval and safety floor. API fees apply |
| **DeepSeek** | v0.6.2+ | `DEEPSEEK_API_KEY` (`deepseek-flash` default) | Screenshots, commands, transcript fragments and recent actions go to DeepSeek. Audio stays local. If early location is enabled, opening the mic sends one screenshot before speech | Same Dual options. API fees apply |
| **Gemini Vision** | v0.6.2+ | `GEMINI_API_KEY`, optional `GEMINI_MODEL` (`gemini-helium` default; presets `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, low/minimal thinking levels) | Screenshots, commands, transcript fragments and recent actions go to `generativelanguage.googleapis.com`. Speech stays local | Same Dual options. Google AI API fees apply |
| **Anthropic Claude, OpenRouter and NVIDIA NIM** | v0.6.3 (Claude, OpenRouter & NVIDIA NIM preset) | `ANTHROPIC_API_KEY` (`claude-sonnet-4-5`), `OPENROUTER_API_KEY`, or NVIDIA NIM preset in the setup form | Screenshots and context go to the selected provider endpoint. Speech stays local | Same Dual options. API fees apply |
| **Local Ollama / LM Studio** | v0.6.2+ (read-only intent card in v0.6.3) | Local vision model at `127.0.0.1:11434` (Ollama) or `127.0.0.1:1234` (LM Studio) | For on-device processing, use a locally hosted model in Single and leave cloud features off | Never downloads models or starts/stops local services. Remote Dual sends screenshots to the displayed verifier |
| **ChatGPT / Codex account** | v0.6.2+ (on-demand SHA-256 verified CLI prep & isolated HOME in v0.6.3) | Sign in through the official Codex CLI (`Use ChatGPT account`) | The local `codex app-server` sends screenshots and task context to the Codex service. Its read-only session disables external tools, MCP, web search and local history. | Uses your ChatGPT / Codex quota; cancelling setup preserves your existing saved connection. [Setup and platform checks](docs/getting-started.md#model-setup) |
| **Qwen Live** | Text, microphone or synthesized speech on Windows | **More settings → Live Voice → Qwen Live** | [Alibaba Cloud receives input, shared frames and tool results](#qwen-live) | Screen sharing requires separate consent. API charges may apply. |
| **Gemini Live** | v0.6.2+, off by default | `GEMINI_API_KEY`, optional `GEMINI_LIVE_MODEL` (default `gemini-live-1`) | Google receives live microphone audio. Sharing the selected screen or region requires separate consent. | Voice alone cannot act on the desktop. Shared-screen actions follow the active approval and verification settings. API fees may apply. |
| **Experimental background browser** | v0.6.3, off by default (`#147`) | Explicit opt-in in Settings + per-request domain and query approval | Signed-out isolated temporary browser visits only the approved domain for read-only lookups | Never reuses personal cookies/logins, never steals focus/clipboard, blocks CAPTCHA/login/POST/downloads, never falls back to foreground |
| **Custom endpoint** | v0.6.2+ | Base URL (`HTTPS` on public hosts, `HTTP` allowed only on localhost/private IP), Model ID, API key in the setup form | Screenshots and context go to your configured endpoint (Responses or Chat Completions) | Same Dual options. Billed by your endpoint |

<a id="qwen-live"></a>

### Using Qwen Live

The default model is `qwen3.8-omni-flash-realtime`. The [DashScope WebSocket guide](https://help.aliyun.com/zh/model-studio/omni-realtime-websocket-access) specifies `wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime` for Beijing. Only if your console explicitly provides `wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime`, set `QWEN_REALTIME_URL` to that exact address and omit the workspace ID. The app never switches hosts automatically.

1. Open **Use API Key → Qwen Live**, enter your key or leave it blank to reuse an existing one, and select **Connect Qwen Live**. Text mode starts with the microphone and screen sharing off.
2. For advanced options, open **More settings → Live Voice → Qwen Live**. Expand **Qwen connection settings**. Choose a preset or a custom model and voice ID. **Preview** sends a fixed phrase and plays generated speech. Charges may apply. Match the endpoint to your console, enter your API key, model and voice ID, and provide a workspace ID for `aliyuncs.com`. **Test connection** checks the session handshake without sending audio or screen content. Choose **Apply Qwen** for this session or check **Remember securely on this device** to save separately from your vision provider. On macOS, unlock the saved connection here after relaunch. Project `.env` settings still work.
3. Choose an input and click **Connect** to chat. For desktop actions, check the selected display or region and click **Apply desktop settings and connect**. This mode asks before each interaction and works without a separate vision model.
4. Alternatively, apply desktop settings first, then open **Connect Live**, choose text, microphone or simulated voice, and connect. Text and simulated voice use the command box without opening the microphone. The optional Windows production feature uses PowerShell and System.Speech to synthesize up to 300 characters locally.
5. Enable screen sharing separately, then close settings without applying again. Press Esc to end the session or use Interrupt to stop the current request.

Sharing samples at one frame per second by default and skips unchanged frames. Typed commands request a fresh frame with silent audio. The reference frame stays fixed during generation and review. After successful execution the app observes again, up to 12 tool calls per command. Stale or mismatched frames cannot authorize input. After a disconnect, reconnect and opt into sharing again.

Set `LIVE_INPUT_MODE` to `text`, `microphone` or `synthetic`, and `LIVE_AUDIO_OUTPUT=false` to disable speech output. `LIVE_VIDEO_FPS` accepts 1 or 2. Width and height cap the uploaded dimensions. See [.env.example](.env.example) for other settings.

**Desktop controls and privacy**

- **Dual verification.** By default, hosted Valen 4B receives unmarked screenshots and transcripts. To select a different verifier, set `SKYDIVE_DUAL_DECIDER` to `planner`, `decisions` or `jev`. See [Decision providers](docs/performance.md#decision-providers).
- **Window focus.** The shared region limits screenshots and pointer targets. Clicking can change focus. Check which window has focus before approving keystrokes.
- **Local speech.** Warmup preloads the installed recognizer without opening the mic. Optional offline voice prompts are off by default. Speaker mode pauses mic input during playback. Choose **Headphone mode** to interrupt by speaking.
- **Tray and push-to-talk.** Both are off by default. Hiding to the tray stops listening, capture, playback, live sessions and desktop bridge access. Reopen and grant screen access again to start a new task.

[Privacy policy](https://valen-team.github.io/open-skydive/start/models-and-privacy/#privacy-policy) · [Setup and troubleshooting](docs/getting-started.md) · [Environment variables](.env.example)

<a id="first-run"></a>

## Try the offline practice canvas in a minute

No API key, account or desktop permissions needed. Click **Try the demo** in the app, open the [online canvas](https://valen-team.github.io/open-skydive/demo/), or download the [latest standalone HTML](https://github.com/Valen-Team/open-skydive/releases/latest/download/open-skydive.html) and open it in your browser.

1. **Poster.** Open **♫ Moon Beat → Poster**, paste the line below and press **Enter**:

   ```text
   Make the poster butter yellow, change the date to August 24 and put the sticker on the record
   ```

   Check for the yellow background, **08.24** and the sticker on the record. **Export** saves an editable `.excalidraw` poster.
2. **Seats.** Open **Seats**, enter `Two seats near the front`, then `Three seats in row C` and check that the selection moves from **A4–A5** to **C4–C6**.

<a id="local"></a>

### Control a browser page with zero API key

1. Download the [field guide](docs/field-guide.html?raw=true) and open it in a browser. In Open Skydive, choose **Control desktop → Select area** and drag around the page.
2. Choose **Local commands**, turn off **Guide only** and click **Enable desktop**.
3. Focus the browser window, enter `find then type "Sunset Ridge"` in the floating bar, press Enter and approve each step. Look for the departure time **17:40**.

<a id="build"></a>

## Run from source

Requires a graphical desktop, **Node.js 22.12+** and npm.

```sh
git clone https://github.com/Valen-Team/open-skydive.git
cd open-skydive
npm ci
npx install-electron
npm start
```

Check speech, TTS and display support without capturing the screen or printing secrets. On macOS, use **System & permission check** in the desktop app to inspect permissions.

```sh
node tools/doctor.mjs --json
```

**Linux.** Use X11 for full desktop control. On Wayland, the app defaults to screen sharing for annotations only. It requests no input access without a verified global stop shortcut. [Wayland setup and the optional Linux x64 AppImage build](docs/getting-started.md#linux) still need real-host verification.

<a id="mcp"></a>

## MCP & coding agents

Connect **Claude Code**, **Codex**, **Cursor** or **OpenCode** via the zero-dependency stdio MCP server (`desktop/mcp.mjs`, requires Node.js 22.12+ from a source checkout).

```sh
# Read-only status check (never captures the screen or prints tokens)
node desktop/mcp.mjs --status

# Print client setup snippet or command
node desktop/mcp.mjs --print-config claude
node desktop/mcp.mjs --print-config codex
node desktop/mcp.mjs --print-config cursor
node desktop/mcp.mjs --print-config opencode
```

- With **v0.6.0–v0.6.1 installers**, set matching `SKYDIVE_MCP_PORT` and `SKYDIVE_MCP_TOKEN` in the launch environment of both the app and the stdio server. Keep the token private.
- With **v0.6.2 or later**, you can instead enable **Settings → Speech and action options → Allow local MCP auto-discovery**. Other processes running as your OS user can read the token in `bridge.json`. See the [agent setup skill](skills/open-skydive/SKILL.md).
- **Check `permissions.observe` before granting access.** A new server without a bridge can capture the entire primary display. Set `SKYDIVE_MCP_BRIDGE_ONLY=1` on the server to require the app’s shared region. The default dry run for `skydive_act` protects against input only. Live actions require a bridge and follow Guide-only mode, approvals and takeover rules.

- [MCP setup & permissions guide](docs/mcp.md) · [Testing](docs/testing.md) · [Performance](docs/performance.md) · [Build installers](docs/packaging.md#build-from-source)
- [Documentation](https://valen-team.github.io/open-skydive/) · [Hugging Face](https://huggingface.co/spaces/Valen-Team/Open-Skydive) · [Valen-Decision](https://github.com/Valen-Team/Valen) · [Roller](https://github.com/Valen-Team/Roller)

Open Skydive is an independent, open-source alternative to [OpenAI Skydive](https://openai.com/index/meet-skydive/) by [Valen Team](https://github.com/Valen-Team). It has no affiliation with OpenAI. [Technical observations](docs/observations.md) · [Apache 2.0 license](LICENSE)

## Community

### Join Discord and WeChat

Join the [Valen Team Discord](https://discord.gg/TcVX8ks7bw) or scan the code below to join the **Open Skydive WeChat group 2**. Share a desktop task you completed by voice, trade tips or tell us what you’d like to see next.

<p align="center">
  <a href="docs/media/wechat-group.png"><img src="docs/media/wechat-group-compact.svg" width="172" height="172" alt="Scan with WeChat to join Open Skydive group 2"></a>
  <br><sub>Scan before December 27, 2026. If the code has expired, please let us know in <a href="https://github.com/Valen-Team/open-skydive/issues">Issues</a>.</sub>
</p>

### Contributors

Thanks to everyone who writes code, improves the docs and tests desktop workflows. [View all contributors](https://github.com/Valen-Team/open-skydive/graphs/contributors)

<table>
  <tr>
    <td align="center"><a href="https://github.com/Liuziyu77"><img src="https://github.com/Liuziyu77.png?size=128" width="64" height="64" alt="Liuziyu77"><br><sub><b>Liuziyu77</b></sub></a></td>
    <td align="center"><a href="https://github.com/SYuan03"><img src="https://github.com/SYuan03.png?size=128" width="64" height="64" alt="SYuan03"><br><sub><b>SYuan03</b></sub></a></td>
    <td align="center"><a href="https://github.com/yuhangzang"><img src="https://github.com/yuhangzang.png?size=128" width="64" height="64" alt="yuhangzang"><br><sub><b>yuhangzang</b></sub></a></td>
    <td align="center"><a href="https://github.com/qiaowoo"><img src="https://github.com/qiaowoo.png?size=128" width="64" height="64" alt="qiaowoo"><br><sub><b>qiaowoo</b></sub></a></td>
    <td align="center"><a href="https://github.com/caseclose"><img src="https://github.com/caseclose.png?size=128" width="64" height="64" alt="caseclose"><br><sub><b>caseclose</b></sub></a></td>
    <td align="center"><a href="https://github.com/FreeCodeBaby"><img src="https://github.com/FreeCodeBaby.png?size=128" width="64" height="64" alt="FreeCodeBaby"><br><sub><b>FreeCodeBaby</b></sub></a></td>
    <td align="center"><a href="https://github.com/nickhuuu"><img src="https://github.com/nickhuuu.png?size=128" width="64" height="64" alt="nickhuuu"><br><sub><b>nickhuuu</b></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/wenkangwei"><img src="https://github.com/wenkangwei.png?size=128" width="64" height="64" alt="wenkangwei"><br><sub><b>wenkangwei</b></sub></a></td>
    <td align="center"><a href="https://github.com/yumestk"><img src="https://github.com/yumestk.png?size=128" width="64" height="64" alt="yumestk"><br><sub><b>yumestk</b></sub></a></td>
    <td align="center"><a href="https://github.com/brixtonpham"><img src="https://github.com/brixtonpham.png?size=128" width="64" height="64" alt="brixtonpham"><br><sub><b>brixtonpham</b></sub></a></td>
    <td align="center"><a href="https://github.com/Yihao-Xu-777"><img src="https://github.com/Yihao-Xu-777.png?size=128" width="64" height="64" alt="Yihao-Xu-777"><br><sub><b>Yihao-Xu-777</b></sub></a></td>
    <td align="center"><a href="https://github.com/o0stinger0o"><img src="https://github.com/o0stinger0o.png?size=128" width="64" height="64" alt="o0stinger0o"><br><sub><b>o0stinger0o</b></sub></a></td>
    <td align="center"><a href="https://github.com/cbbtoagi"><img src="https://github.com/cbbtoagi.png?size=128" width="64" height="64" alt="cbbtoagi"><br><sub><b>cbbtoagi</b></sub></a></td>
    <td align="center"><a href="https://github.com/Aaryanxvi"><img src="https://github.com/Aaryanxvi.png?size=128" width="64" height="64" alt="Aaryanxvi"><br><sub><b>Aaryanxvi</b></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/hailong-oki"><img src="https://github.com/hailong-oki.png?size=128" width="64" height="64" alt="hailong-oki"><br><sub><b>hailong-oki</b></sub></a></td>
    <td align="center"><a href="https://github.com/jigs1188"><img src="https://github.com/jigs1188.png?size=128" width="64" height="64" alt="jigs1188"><br><sub><b>jigs1188</b></sub></a></td>
    <td align="center"><a href="https://github.com/ARG-NILLS"><img src="https://github.com/ARG-NILLS.png?size=128" width="64" height="64" alt="ARG-NILLS"><br><sub><b>ARG-NILLS</b></sub></a></td>
    <td align="center"><a href="https://github.com/bartoopl"><img src="https://github.com/bartoopl.png?size=128" width="64" height="64" alt="bartoopl"><br><sub><b>bartoopl</b></sub></a></td>
    <td align="center"><a href="https://github.com/xjackzenvey"><img src="https://github.com/xjackzenvey.png?size=128" width="64" height="64" alt="xjackzenvey"><br><sub><b>xjackzenvey</b></sub></a></td>
    <td align="center"><a href="https://github.com/AmeyaP25"><img src="https://github.com/AmeyaP25.png?size=128" width="64" height="64" alt="AmeyaP25"><br><sub><b>AmeyaP25</b></sub></a></td>
    <td align="center"><a href="https://github.com/lliooly"><img src="https://github.com/lliooly.png?size=128" width="64" height="64" alt="lliooly"><br><sub><b>lliooly</b></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/CHiSwsz"><img src="https://github.com/CHiSwsz.png?size=128" width="64" height="64" alt="CHiSwsz"><br><sub><b>CHiSwsz</b></sub></a></td>
    <td align="center"><a href="https://github.com/raysun0501"><img src="https://github.com/raysun0501.png?size=128" width="64" height="64" alt="raysun0501"><br><sub><b>raysun0501</b></sub></a></td>
    <td align="center"><a href="https://github.com/jusbenny0"><img src="https://github.com/jusbenny0.png?size=128" width="64" height="64" alt="jusbenny0"><br><sub><b>jusbenny0</b></sub></a></td>
    <td align="center"><a href="https://github.com/abddba1313-art"><img src="https://github.com/abddba1313-art.png?size=128" width="64" height="64" alt="abddba1313-art"><br><sub><b>abddba1313-art</b></sub></a></td>
  </tr>
</table>
