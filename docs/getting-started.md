# Your first session with Open Skydive

[简体中文](getting-started.zh-CN.md) · [Download v0.6.4](../README.md#download) · [Run from source](../README.md#build) · [MCP setup](mcp.md)

> This guide covers [Open Skydive v0.6.4](../README.md#download). Practice offline first, then choose which display or region to share.

## 1. Try the offline practice canvas (no key or permissions)

Launch **Open Skydive** and click **Try the demo**. Watch the canvas change colors, rename the poster to Golden Hour and circle the favorite button. Choose **Open practice canvas** to try your own commands. For in-page exercises only, download the [latest standalone HTML](https://github.com/Valen-Team/open-skydive/releases/latest/download/open-skydive.html) and open it in your browser.

<img src="media/launch-en.png" width="560" alt="Welcome with the demo, speech setup and desktop connection options">

Open **♫ Moon Beat → Poster**, paste this command and press Enter:

```text
Make the poster butter yellow, move the date to August 24, and put the sticker on the record
```

Check the yellow background, **08.24** and the sticker. **Export** saves an editable `.excalidraw` file. Click **×** to return. This exercise uses local rules. [Watch the first-run recording](media/first-run-en.mp4?raw=true)

To navigate **Settings** with the keyboard, press **Enter** on the settings button, then **Tab** to move from **Close settings** to the first setting. **Esc** closes the panel and returns focus to the button that opened it.

## 2. Control a browser page without an API key

Use macOS, Windows or Linux X11 for this keyboard exercise. [Wayland](#linux) does not support keyboard input.

1. Download the [sample field guide](field-guide.html?raw=true) and open it in a browser.
2. Click **Control desktop**. Choose **Target display** if you have several displays (**Display** on Welcome). Click **Select area** and drag around the page. If the app cannot match the display uniquely, select it again.
3. Choose **Local commands**, turn off **Guide only** and click **Enable desktop**.
4. Click the page to focus it. Enter `find then type "Sunset Ridge"` in the floating bar and press Enter.
5. Check the target window and **Approve** the Find shortcut and text separately. Look for “Sunset Ridge” highlighted beside **17:40**.

**Virtual pointer, focus and takeover**

- The selection limits screenshots and pointer targets. Real clicks can change focus. Keystrokes go to the focused window.
- A blue pointer on a transparent overlay shows the target during planning. For a click, the app briefly moves the system pointer and returns it only if you haven’t taken over.
- To interrupt by moving the mouse during planning, enable **Move mouse to take over**. Small movements are ignored by default.
- Press **Esc** once to interrupt the task and stop listening and playback. Press **Esc twice within one second** to exit desktop control. Completed actions stay in effect.

With desktop control and local shortcuts enabled, a direct request such as `Open https://example.com in Edge` sends that address to the installed browser. Model-proposed clicks and typing still follow the approval settings.

**Keyless desktop trial and offline control numbers**

- **Keyless real-desktop trial (v0.6.3).** Choose **Try on your real desktop — no account** on Welcome. Step 1 (**Preview first: scroll down a little**) draws the blue virtual pointer, trajectory arrow and summary on the transparent overlay with zero OS mouse, keyboard, clipboard, external link or network activity and no Accessibility permission. Step 2 (**Run for real**) checks permissions and target window bounds only when you run one reversible scroll (with **Scroll back up (undo)** right beside it).
- **Offline control numbers & by-name targeting (v0.6.4).** Enable **Allow local control reading (Accessibility)** (kept strictly separate from model AX sharing). Say `show numbers` or press `CommandOrControl+Shift+G` to number up to `48` visible interactive controls in reading order and click by number or by name offline. Duplicate names (for example two `Save` buttons in different panels) prompt disambiguation with parent-panel context. Foreground focus changes, scrolling, scope changes or pressing **Esc** invalidate numbers immediately, and targets adjacent to password fields always require confirmation.

## 3. Connect a vision model and choose approval policy

<a id="model-setup"></a>

### Configure your model connection

Choose **Connect your desktop** on the welcome screen (from the practice canvas, click **Home** first). Switching providers clears the unsaved key you just entered. In **v0.6.3**, setup is organized into four explicit connection paths—**Use ChatGPT account**, **Use API Key**, **Connect local service** and **Custom endpoint**—and cancelling or keeping an unchecked **Remember** box preserves your existing saved connection.

- **Key detection.** Suggestions use the key prefix locally. For a shared prefix such as `sk-`, confirm the destination before sending the key.
- **OpenAI.** Choose OpenAI to use `gpt-6.1-terra`. Paste your [OpenAI API key](https://platform.openai.com/api-keys) and click **Test connection**. Use **More settings → Model connection** to choose `gpt-6-luna`, `gpt-6.2-sol` or a custom model ID supporting Responses image input and JSON output.
- **DeepSeek:** Uses DeepSeek V4.1 Flash (`deepseek-flash`). Paste your [DeepSeek API key](https://platform.deepseek.com/api_keys) and click **Test connection**.
- **Gemini Vision.** Paste a Google AI Studio key and click **Test connection**. Presets cover `gemini-helium` (default), `gemini-4-hydrogen`, `gemini-4-neon` and `gemini-4-carbon`. You can also set `GEMINI_API_KEY` and optionally `GEMINI_MODEL`.
- **Anthropic Claude, OpenRouter and NVIDIA NIM.** Use `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, or the **NVIDIA NIM** vision preset in v0.6.3.
- **Local models (Ollama / LM Studio):**
  - **Manual setup.** Start Ollama or LM Studio locally, enter the installed vision model ID, use the prefilled loopback URL and leave the key blank if unauthenticated.
  - **Discovery.** Click **Local models** (or **Connect local service** in v0.6.3) on Welcome to run a read-only probe of `127.0.0.1:11434` (Ollama) and `127.0.0.1:1234` (LM Studio). Discovery bypasses proxies, follows no redirects, and never downloads models or starts/stops local services. Click **Rescan** to refresh, then **Verify & use** to test image input. In **More settings → Model connection**, use **Scan local models**. For on-device processing, use a locally hosted model in **Single** and leave cloud features off. Remote **Dual** verification shares screenshots with the displayed verifier.
- **ChatGPT / Codex account.** In v0.6.2, install the official Codex CLI, choose **Codex (local CLI)** and click **Sign in with Codex**. In **v0.6.3**, choose **Use ChatGPT account** to run user-triggered **Prepare official sign-in component** (downloads the pinned official Codex CLI release and verifies its SHA-256 without modifying system `PATH` or `~/.codex`) or **Import offline archive**, then **Sign in with ChatGPT** (**Reuse existing sign-in** is offered when already signed in). Testing sends a built-in blue-square image and short prompt to OpenAI. Planning sends screenshots and task context through `codex app-server` and uses your account quota. The read-only session disables external tools, MCP, web search and local history. Streaming previews and AX are unavailable. The platform check covered macOS with `codex-cli 0.172.0`. Windows and Linux still need verification. In **More settings → Model connection**, select your Codex model first, then choose a **Codex reasoning** level from the options available for that model.
- **Custom endpoint.** Choose **Responses** (`/v1/responses`) or **Chat Completions** (`/v1/chat/completions`). Enter the base URL, exact model ID and API key. For a Chat Completions server on a loopback address such as `127.0.0.1`, you can leave the key blank in **More settings → Model connection**. Use HTTPS for public hosts. **Test connection** sends a built-in blue square and a fixed prompt to a vision endpoint to check image input and JSON output. It does not capture your desktop. In Responses, `deepseek-v4.1-flash` and its four-digit suffix variants use the OCR text path. For image input with those deployments, select Chat Completions if supported.

Returning users with a configured model normally see the floating bar. Select **Home** to reopen Welcome. The optional [tray settings](#tray) control listening when you reveal the panel.

### Test the connection and choose what to share

1. Click **Test connection**. Vision probes send a built-in test image and a fixed prompt to verify image input and JSON output. API fees may apply on cloud endpoints.
2. To share the entire selected display, review the recipient and permissions, then click **Allow screenshots and desktop control**. To limit sharing, open **More settings**, apply the connection, then choose **Select area** and drag around the working window.
3. With the field guide visible, try `Circle the start time` first, then try a multi-step draft task such as opening search and typing a query.

Keys entered in the app last until you quit by default. You can save a key if system encryption is available. Applying a new connection replaces the saved one. In a source checkout, copy [`.env.example`](../.env.example) to `.env` for model settings and restart. Once loaded, a saved in-app connection takes precedence over these model settings. Set the process-only options listed at the end in the program’s launch environment.

**What the model receives.** Vision tasks can send screenshots, commands, transcript fragments and recent actions. With DeepSeek early location enabled, opening the mic sends a screenshot before speech.

On macOS, supported **Single** vision models offer **Share visible control metadata (Accessibility)** for the current session. This adds visible control names, parent context, roles, states and geometry. Filtering input values out of AX metadata does **not** hide visible text in screenshots. Crop sensitive information out before sharing. Changing scope, model or connection resets consent. Launch with `SKYDIVE_AX_TREE=0` to disable AX. Single supports streaming with AX. Dual does not support AX. In **v0.6.4**, **Allow local control reading (Accessibility)** is separated from model sharing so offline control numbers and local workflows never upload control trees unless model sharing is also enabled; read-only Windows UIA (`#144`) and Linux AT-SPI (`#146`) are added alongside macOS AX (physical Windows and Linux host verification remains pending).

<a id="approval"></a>

### Choose Single or Dual and approval tier

Choose **Single** to plan each step with one vision model. In **Dual**, the default Valen 4B verifier independently checks intent, click location on an unmarked screenshot, risk and visible outcome. Disagreement blocks a click. Extra requests may increase latency and cost.

Choose **Approval** with a desktop vision model and **Guide only** turned off. A fresh profile starts with **Smart**. Existing preferences can carry over. Local commands and MCP actions keep their own approval rules.

| Tier | Behavior |
| --- | --- |
| **Ask every time** (`always`) | Prompts for explicit confirmation on every real click, drag, text entry and key press. Disables automatic countdown and grouped approvals. |
| **Smart (Recommended)** (`smart`) | Runs verified low-risk steps automatically. In Dual, an automatic click needs independent agreement on an unmarked screenshot and a low-risk verdict. Text entry needs its own verdict. A failed check cannot switch the click to Single. |
| **Turbo (this session only)** (`turbo`) | Available in Single and in Dual with a fast risk verifier. For typed requests, Turbo can automate editing, navigation, non-sensitive drags and ordinary single-line chat sends. In Dual, each click, key press, text entry or drag needs its own low-risk verdict. Clicks also need an independent location match. To send by click or Enter, the proposed message must match the draft typed during the task. Changing scope, leaving desktop control or restarting clears Turbo. |

Smart and Always ask before sending messages. **All three tiers** ask before sending by voice, sending via a saved workflow (v0.6.4), sending bulk messages or drafts containing secrets, deleting, paying, publishing, granting access, entering terminal commands, interacting with sensitive fields or protected regions, using dangerous shortcuts or entering multiline text.

**v0.6.1** has separate options for typed requests, including **Group keyboard approvals** and, in Single, **Auto-run routine steps**. AX clicks still require confirmation.

For custom Dual verifiers (`SKYDIVE_DUAL_DECIDER=jev` with `TYPESAFE_API_KEY`, `SKYDIVE_DUAL_DECIDER=decisions`, or `SKYDIVE_DUAL_DECIDER=planner`), see [Decision providers](performance.md#decision-providers). During a task, say “Revise: keep the title but use the evening slot” to invalidate pending actions and replan from the current screen.

<details>
<summary>Optional goal checks for DeepSeek Flash text mode</summary>

Under **Custom endpoint**, **Responses** keeps the OCR text route for `deepseek-v4.1-flash` and its four-digit suffix variants. Choose **Chat Completions** for image input with a compatible deployment.

When goal checks are enabled, the app verifies favorite, unfavorite and reset actions locally on the practice canvas, and evaluates other tasks against current OCR text or canvas state while the planner prepares the next step. Checks are off by default and use Valen unless `SKYDIVE_GOAL_DECIDER=jev` and `TYPESAFE_API_KEY` are configured.

</details>

<a id="recovery"></a>

### Pause, ask and continue

1. During a live task, interrupt and ask “What did you just click?” The app answers without resuming the task.
2. Check the goal and pending action in the floating bar. Choose **Continue**, **Revise** or **Stop**, or follow the voice prompt. If an action may have partially completed, inspect the screen before giving another instruction.
3. When you continue, check the proposed action against the new screen observation. After a correction, confirm that the target matches your latest instruction.

**Interrupted typing on Windows** uses a separate opt-in check outside live sessions. When approving a single text entry into a supported empty field, allow local verification. After a takeover, select **Resume**. If all the text is present, nothing is retyped. If only an exact prefix is present, review and approve the missing suffix. If the field has changed or cannot be verified, stop the task and check the text yourself. [Supported fields and limits](windows-input-verifier.md).

## 4. Speech, offline TTS, Live Voice, shortcuts and v0.6.4 workflows

### Local offline speech packs (English, Mandarin & optional multilingual)

In **v0.6.2**, choose **Set up speech → Download · 134 MB** from Welcome (SHA-256 verified before extraction). In **v0.6.3**, default installers bundle this `134 MB` Apache-2.0 Mandarin & English streaming Zipformer pack so offline voice works immediately without internet, and also support **Import archive** for a local `.tar.bz2`. **Test mic** checks the volume for six seconds. With the pack installed, click **Start test** and read the suggested phrase to see the local transcript. The test stops after 12 seconds, keeps audio on the device and runs no commands. Skip this step if you prefer typing.

In **v0.6.4**, you can also download or import the optional **Multilingual · Whisper Base + VAD (198 MB · MIT)** pack (`#145`) under **Offline speech pack**, adding Bengali (`বাংলা`, `bn`), Hindi (`हिन्दी`, `hi`), Polish (`pl`) and multilingual auto-detect (`auto`) while keeping all audio strictly on device. Unlike the default streaming `zh-en` Zipformer pack, this optional pack uses **VAD-segmented offline decoding** (`streaming: false`, no speculative streaming lookahead). As a compact `74M` model, Bengali (`bn`), Hindi (`hi`) and code-switched speech may output phonetic spelling variations or Latin romanization, whereas deterministic offline `bn`/`hi` shortcuts match Bengali and Devanagari Unicode script phrases; live-microphone WER and latency remain pending wider real-device verification.

- **Speech warmup.** Once a pack is installed, **Speech and action options → Preload local speech while ready** loads the recognizer without opening the mic. Turn it off there or launch with `SKYDIVE_SPEECH_WARMUP=0`.
- **Local offline voice playback (off by default).** Enable this under **Speech and action options** for short completion, interruption and approval prompts. Speaker mode pauses mic input during playback. With headphones, enable **Headphone mode** to interrupt by speaking. **Esc** and **Stop speaking** also interrupt playback.

### Gemini Live & OpenAI Realtime (off by default)

1. **Gemini Live (v0.6.2+):** Configure `GEMINI_API_KEY` (default `GEMINI_LIVE_MODEL=gemini-live-1`). Under **Live Voice**, review the disclosure and choose **Connect**. This continuously streams microphone audio to Google and may incur charges. Voice alone cannot send screen frames or act on the desktop.
2. **OpenAI Realtime (v0.6.4):** Configure an official `OPENAI_API_KEY` (proxies and ChatGPT sign-in are excluded; optional `OPENAI_REALTIME_MODEL=gpt-realtime` and `OPENAI_REALTIME_VOICE=alloy`). Review the OpenAI Realtime disclosure before starting; audio connects directly to `wss://api.openai.com/v1/realtime` and is mutually exclusive with local mic, PTT and offline TTS via `AudioCoordinator`.
3. To share images with either engine, enable desktop vision or Guide only, then separately approve **Share selected screen (allow verified actions)**. Check the selected display or crop first. Guide only blocks input. Actions in control mode still require session checks and follow the active approval and Dual settings. Choose **Disconnect** to end the connection.

### Qwen Live

1. In a source checkout, set `DASHSCOPE_API_KEY` and `DASHSCOPE_WORKSPACE_ID` for your Beijing workspace in the project’s `.env` and restart. Keep the file private. See the [Qwen Live connection guide](../README.md#qwen-live) for endpoint options.
2. For desktop control, select a display or region, choose **Qwen Live** as the input mode and apply. Use **Connect Live** to open the settings panel. Under **Input**, choose **Text**, **Microphone** or, on Windows, **Simulated voice**. Review the disclosure, then click **Connect**. Text and synthesized input leave the microphone off.
3. Share the selected screen separately. Close settings without applying again, then give a command. Review each proposed interaction. Press **Esc** to end the session. After reconnecting, grant screen access again.

<a id="tray"></a>

### Tray, global push-to-talk and customizable shortcuts (off by default)

- In **Tray & startup**, enable **Keep in system tray when closed**. Hiding stops active tasks, mic input, capture, Live Voice, offline playback and desktop bridge access. Reopening requires fresh screen consent and never resumes a task. **Start listening when revealed** is a separate opt-in. **Start silently at login** is available with tray residency on macOS and Windows.
- In **Speech and action options → Voice trigger**, choose **In-panel push-to-talk (PTT)**. Hold the panel mic button or focus it and hold **Space**. Release to submit. **Esc**, losing focus or disconnecting the mic cancels the utterance.
- **Global push-to-talk & customizable shortcuts (v0.6.3):** Opt into **Enable global push-to-talk (no focus steal)** to speak from any app without switching focus (defaults: `CommandOrControl+Shift+Space` on macOS/Linux X11, `CommandOrControl+Alt+Space` on Windows; `Alt+Space` / `Alt+Shift+Space` toggle voice; `Alt+Shift+X` emergency stop; `CommandOrControl+Shift+G` control numbers). Single-key, Shift-only and system/clipboard shortcuts are rejected. `Esc`, screen lock, sleep or a 60-second timeout cancels automatically. On **Wayland**, global key-release is unavailable to background apps, so the app degrades to in-panel PTT or toggle listening.

### Guided walkthroughs, saved workflows and experimental background browser (v0.6.4)

- **Guided walkthroughs (`#148`).** Turn on **Guide only** with a vision model. The overlay highlights one step at a time (**Read-only observation — never clicks or types**), waits for visible screen progress (**Your turn — waiting for visible change**), supports **Resume guide** after pausing, and stops on scope change.
- **Saved workflows.** Click **Save as workflow** after finishing a task—or open **Workflows → Save last task**—to preview semantic steps with `{{param}}` placeholders. Review the text for sensitive details before saving or sharing. Use **Import JSON** or **Export all** to transfer workflows. Replays re-anchor controls semantically, prompt disambiguation on duplicate names, and still force confirmation on send/destructive steps even under **Turbo**.
- **Experimental background browser search (`#147`, off by default).** Enable **Experimental background browser search** in Settings. Each lookup prompts **Approve background search** with the exact target domain and query, runs read-only in an isolated signed-out browser without stealing focus or touching the clipboard, stops safely on CAPTCHAs, login walls, unapproved redirects, downloads or form POSTs, and never falls back to foreground input.

<a id="demos"></a>

## 5. Repeat the voice demos

[View the timestamped commands and action counts](examples/voice-commands.md). For the first two recordings, use the [current source](../README.md#build), English menus and Tesseract with English data. Select the app as in section 2. Under **Speech and action options**, enable **Find labels with local OCR** and turn off **Guide only**. Drag the bar to the bottom right and start the microphone. Check each target before approval and let each command finish.

**[Edit a PPTX](media/impress-voice.mp4?raw=true)**　Open a copy of the [original deck](examples/Studio.pptx?raw=true) in LibreOffice Impress. Focus the first slide.

1. Say `Press tab, then press enter, then select all`. With the title selected, say `Type chasing light, then page down`.
2. Use **Slide → Move → Slide Down** to put the hiker after the lake. Check the highlighted item as menu order varies by version.
3. Edit the remaining titles, save and start the slide show from the beginning. Say `Page down` to advance. Compare with the [saved presentation](examples/Chasing-light.pptx?raw=true).

**[Export a JupyterLab report](media/jupyter-voice.mp4?raw=true)**　Download [Study.ipynb](examples/Study.ipynb?raw=true) into an empty directory. Use pandas and Matplotlib. The recording uses `Stocks.csv` from Matplotlib 3.10.1.

1. The download includes the helpers in the first code cell. Expand and review it, then run it if you trust the code. Click the left margin of cell `# 01`.
2. Say `Press up then press enter then select all`, followed by `Type market review, then click run, then press down, then press enter`.
3. Say `Click Run, then click Run Selected Cell` to load the data. In the empty cell, say `Press enter, then type prices, then click run, then press down, then press enter`. Check that the variable is lowercase `prices`.
4. Run the remaining cells one at a time. Look for two charts and **Saved**. Open `Report.html` and compare it with the [recorded export](examples/Report.html?raw=true).

**[Calculate averages in LibreOffice Calc](media/calc-averages.mp4?raw=true)**　Choose DeepSeek in Single mode. Open the [workbook](examples/browser-timings.xlsx?raw=true) and select **B12**. The recording uses three Mandarin requests. In English, try `Calculate the average time for Single in the selected cell`, `Press Right once and finish the task`, then `Calculate the average time for Dual in the selected cell`. Check that **C12** is selected before the last request. Look for `=AVERAGE(B6:B11)` and `=AVERAGE(C6:C11)`. For [these 12 trials](benchmarks/native-browser.json), the averages are **5665.33** and **5650.67** ms.

## 6. Diagnostics, MCP and troubleshooting

Run this read-only check from a source checkout. On macOS, a `macos` warning means you need to check permissions in the desktop app under **System & permission check**. A `speech` warning means the optional speech pack was not found. You can still type.

```sh
node tools/doctor.mjs --json
```

For **Claude Code**, **Codex**, **Cursor** or **OpenCode**, run these commands from the checkout. Replace `claude` with the client name in lowercase as needed.

```sh
node desktop/mcp.mjs --status
node desktop/mcp.mjs --print-config claude
```

- **v0.6.0–v0.6.1 installers** require matching `SKYDIVE_MCP_PORT` and `SKYDIVE_MCP_TOKEN` in the launch environment of both the desktop app and the stdio server. Keep the token private.
- **v0.6.2 and later.** Enable **Settings → Speech and action options → Allow local MCP auto-discovery** to use `bridge.json` instead. Other processes under the same OS account can read its token. See the [agent skill](../skills/open-skydive/SKILL.md).
- Inspect `permissions.observe` in `--status`. A new server reporting `standalone-full-screen` can capture the entire primary display. To require the app’s shared area, set `SKYDIVE_MCP_BRIDGE_ONLY=1` on the stdio server. Some tools send images to the configured Valen endpoint. [MCP permissions and data flow](mcp.md)

<a id="linux"></a>

### Linux desktop and packaging

- **X11** with `libX11` and `libXtst` is the verified path for full desktop control.
- **Wayland** uses XDG Desktop Portal. Install a portal backend for your desktop, Python 3 and PyGObject. For direct PipeWire capture, install GStreamer with the PipeWire plugin. By default, only ScreenCast is requested for annotations. Pointer control also requires a verified global stop shortcut and RemoteDesktop pointer permission. Keyboard injection and cursor return are disabled. Launch with `SKYDIVE_WAYLAND_PORTAL=0` to disable the portal. There is no XWayland fallback.
- **AppImage (source only)** is a separate packaging option. On Linux x64, install `appimagetool` on `PATH` or set `APPIMAGETOOL` to its path. Run `npm run package:linux -- --appimage` from the checkout after installing dependencies. GNOME/KDE Wayland sessions and AppImage startup on a clean Linux host still need real-machine verification.

### Common issues

- **Window won’t respond.** On macOS, grant **Accessibility** and **Screen Recording** under Privacy & Security. On Windows, target a non-elevated window. On Linux, [check your display session](#linux).
- **Connection fails or local model rejected.** Check network access, API key, quota and model permissions. Local Ollama / LM Studio models must pass the built-in blue-square vision probe (text-only models are rejected).
- **Codex works in Terminal but Open Skydive can’t find it on macOS.** Quit Open Skydive with **⌘Q**. In the shell where `codex --version` works, run `open -a "Open Skydive" --env "PATH=$PATH" --env "SKYDIVE_CODEX_PATH=$(command -v codex)"`, then click **Refresh status**. This gives the app access to both Codex and Node.js for that launch.
- **Codex account unavailable.** Check that the CLI is signed in. Set `SKYDIVE_CODEX_PATH` in the app’s launch environment if needed. The app blocks planning when it cannot verify read-only isolation.
- **Wrong target.** Narrow the selected working area while keeping nearby labels visible.
- **Speech download fails.** Downloads use GitHub directly by default. If slow, set `SKYDIVE_GITHUB_MIRRORS=auto` or [install offline](packaging.md#optional-speech-pack).
