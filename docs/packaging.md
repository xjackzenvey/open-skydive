# Desktop packages

## Install Open Skydive 0.6.3

Download the installer and its matching checksum from [the 0.6.3 release](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.3). The desktop packages bundle Electron, the native input driver, the speech recognition runtime and the offline Mandarin/English speech pack. Launch the app and choose **Open practice canvas** for typed offline exercises. You can start without an API key, microphone or separate Node.js installation.

| System | Download | Install and launch |
| --- | --- | --- |
| Apple silicon Mac | `Open-Skydive-0.6.3-mac-arm64.dmg` or `Open-Skydive-0.6.3-mac-arm64.pkg` | Use the DMG for the [first launch steps](#macos-first-launch). The unsigned PKG is an alternative for managed or test installations. |
| Windows x64 | `Open-Skydive-0.6.3-windows-x64.exe` | Run under your own account. Launch from **Start → Open Skydive**. The installer writes to `%LOCALAPPDATA%\Programs\Open Skydive`. Uninstall through **Installed apps** or the Start menu shortcut. Windows SmartScreen may flag the unsigned installer. |
| Debian or Ubuntu x64 | `open-skydive_0.6.3_amd64.deb` | Open with your package manager, or run `sudo apt install ./open-skydive_0.6.3_amd64.deb` from the download directory. Launch from the applications menu or run `open-skydive`. |
| Linux x64, portable | `open-skydive-linux-x64.tar.gz` | [Extract and launch](#portable-linux) as your regular desktop user. Use the archive and checksum from the same release. |

**Verify the download** in the download directory. Stop if the digest differs. A checksum detects a corrupted or mismatched file.

- On macOS, run `shasum -a 256 -c Open-Skydive-0.6.3-mac-arm64.dmg.sha256`. For the package installer, use its `.pkg.sha256` file.
- In Windows PowerShell, compare the hash from `Get-FileHash .\Open-Skydive-0.6.3-windows-x64.exe -Algorithm SHA256` with the first field from `Get-Content .\Open-Skydive-0.6.3-windows-x64.exe.sha256`.
- On Linux, run `sha256sum -c open-skydive_0.6.3_amd64.deb.sha256` or use the portable command below.

### One-line install, Homebrew and updates

You can also install from the terminal. Both scripts verify the release SHA-256 digest before installing.

- **macOS or Linux**: `curl -fsSL https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.sh | sh` (pass `-s -- --deb` on Debian or Ubuntu to install the `.deb` package instead of `~/.local/opt/open-skydive`). On Apple silicon Macs, the script clears the quarantine attribute after the SHA-256 check succeeds.
- **macOS Homebrew**: `brew tap valen-team/skydive https://github.com/Valen-Team/open-skydive && brew install --cask valen-team/skydive/open-skydive`.
- **Windows PowerShell**: `irm https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.ps1 | iex`.
- **In-app updates**: Click **Settings → Check for updates**, or turn on **Check for updates automatically** to check GitHub Releases once a day in the background. Writable macOS, Windows and portable Linux installs verify the new package's SHA-256 and apply it when you click **Restart to update**. System `/opt/open-skydive` `.deb` installs and apps launched directly from a disk image link to the release download instead.

<a id="code-signing-policy"></a>

### Code signing policy

Free code signing on Windows provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/). Release installers are built from the public [GitHub Actions workflow](../.github/workflows/installers.yml).

- **Committers and reviewers:** [Valen Team maintainers](https://github.com/orgs/Valen-Team/people) ([`Liuziyu77`](https://github.com/Liuziyu77), [`SYuan03`](https://github.com/SYuan03), [`yuhangzang`](https://github.com/yuhangzang))
- **Approvers:** [`yuhangzang`](https://github.com/yuhangzang)
- **Privacy policy:** This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. See the [Privacy policy](https://valen-team.github.io/open-skydive/start/models-and-privacy/#privacy-policy) for mode-by-mode network transfers and user-selected model providers.

<a id="macos-first-launch"></a>

### macOS first launch · macOS 首次打开

The original v0.6.3 Mac app has an ad hoc signature and has not been notarized by Apple. Open the DMG, drag **Open Skydive** into **Applications**, then try opening it from **Applications**. If Gatekeeper blocks it and you have verified the download from this project's release, go to **System Settings → Privacy & Security → Open Anyway** and confirm. This applies to Open Skydive. On Macs without that option, use the [browser practice canvas](https://valen-team.github.io/open-skydive/demo/) or ask your administrator. [Apple's instructions](https://support.apple.com/en-us/102445)

原版 v0.6.3 的 Mac 应用只有临时签名，未经 Apple 公证。打开 DMG，把 **Open Skydive** 拖入「应用程序」，再从「应用程序」打开。若系统拦截，确认文件来自本项目 Release 且校验和一致后，前往 **系统设置 → 隐私与安全性 → 仍要打开**，确认对这个应用放行。若系统未提供该选项，可以使用[在线练习画布](https://valen-team.github.io/open-skydive/demo/)，或联系管理员。[Apple 操作说明](https://support.apple.com/zh-cn/102445)

After launch, follow [your first session](getting-started.md) or the [Chinese guide](getting-started.zh-CN.md) for offline speech, model connections and your first desktop action.

### Installer checks

The [installer workflow](../.github/workflows/installers.yml) checks package hashes, launches the app from the Mac DMG and installed PKG, installs and uninstalls the Windows EXE, and checks the Debian package on Ubuntu with Chromium sandboxing enabled. It also exercises the portable Linux app in an isolated X11 session. The workflow uses the practice canvas to verify first launch and command handling. Native desktop control and normal macOS Gatekeeper approval are outside these checks.

## Portable Linux

Use a glibc-based x64 desktop with the Electron system libraries and working Chromium sandbox support. In a fresh directory containing both downloads, run the following commands in order.

```sh
sha256sum -c open-skydive-linux-x64.tar.gz.sha256
tar -xzf open-skydive-linux-x64.tar.gz
cd open-skydive-linux-x64
./open-skydive
```

Keep the extracted files together. If your distribution blocks the user-namespace sandbox, install the DEB on Debian or Ubuntu. The DEB sets up Chromium’s sandbox helper for those systems. The portable archive leaves system permissions to your distribution.

## Desktop features

- **Linux input** supports full control on X11 with libX11 and libXtst. [Wayland](getting-started.md#linux) uses the desktop portal for annotations. Pointer control also requires a verified global stop shortcut and portal permission.
- **Mac input** requires Accessibility permission. Screen capture needs Screen Recording access. Only grant microphone access if using speech.
- **Windows input** has automated tests with simulated events. Treat live desktop control on Mac and Windows as experimental. Start in **Guide only** with a test document.
- **Optional local OCR** requires Tesseract on the application's PATH and the corresponding language data. For English and Simplified Chinese, install both language packs and set `SKYDIVE_OCR_LANG=eng+chi_sim` before launch.
- **Remote models** are optional. Choose **Connect your desktop**, then **OpenAI** (default), **DeepSeek** or **Custom endpoint**. Test the connection before sharing your screen. A custom endpoint can use Responses or Chat Completions. For other providers, use **More settings → Model connection**. From the practice canvas, choose **Settings → Model connection**. When available, system encryption can remember the key. For launch-time variables see [the configuration example](../.env.example). Remove any saved connection in the app before uninstalling if you want to clear it. The Windows uninstaller leaves user data and downloaded speech files in place.

<a id="optional-speech-pack"></a>

## Speech packs & offline boundaries

### v0.6.2 (on-demand download) vs v0.6.3 (bundled default pack)

- **Default Mandarin & English streaming pack (`134 MB`, Apache-2.0):** `sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05` (pinned SHA-256 `8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399`).
  - In **v0.6.2**, this pack is downloaded on demand after installation: leave desktop control and choose **Settings → Download speech pack**.
  - For **v0.6.3**, [tagged release builds](../.github/workflows/installers.yml) bundle the pack by default. Manual workflow runs use the `with_voice` option. The bundled pack includes only the inference-required model artifacts (`tokens.txt`, `encoder.int8.onnx`, `decoder.onnx`, `joiner.int8.onnx`, `bpe.model`) plus the Apache-2.0 attribution notice and license text (upstream sample audio and test scripts are omitted). This increases installer download size by roughly `134 MB` so offline Mandarin & English speech works immediately without internet access. You can also choose **Import archive** in Settings to verify and install a local `.tar.bz2` archive offline.
- **Optional multilingual pack (v0.7.0, `198 MB`, MIT, `#145`):** `sherpa-onnx-whisper-base` (`198 MB`, MIT, pinned SHA-256 `911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de`) paired with `silero_vad.onnx` (`644 KB`, MIT, pinned SHA-256 `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6`). Not bundled in default installers to keep package size bounded; download on demand or import offline (offline import expects `silero_vad.onnx` in the same folder as the `.tar.bz2` archive). Set `SKYDIVE_MULTILINGUAL_VOICE_URL` to override the archive URL; SHA-256 verification still applies.
  - For an offline install with [`tools/voice-install.mjs`](../tools/voice-install.mjs), supply `--archive` and `--offline-only` together. Use `--vad` to locate a separate VAD file. For the default pack, select `--pack zh-en` and omit `--vad`. Use `--download-only <file>` separately from `--archive` and `--target`.

    ```sh
    node tools/voice-install.mjs --pack multilingual --offline-only \
      --archive ./sherpa-onnx-whisper-base.tar.bz2 --vad ./silero_vad.onnx --target ./voice
    ```

- **Optional official Codex CLI component (v0.6.3, separate download).** Choosing **Use ChatGPT account → Prepare official sign-in component** downloads the platform-specific official `openai/codex` release (`rust-v0.179.0`, ~`114–196 MiB` depending on platform) into app-private user data and verifies its pinned SHA-256 without modifying system `PATH` or `~/.codex`. **Import offline archive** and `SKYDIVE_CODEX_DOWNLOAD_URL` are supported; automatic background downloads are never performed.

### Download mirrors and offline launchers

Downloads use GitHub directly by default and verify the pinned SHA-256 before extracting. Linux requires `tar` and `bzip2`. On Windows the installer prefers the system `tar.exe`.

If GitHub is slow, set one of these environment variables before launching the app. Source builds also read them from the project’s `.env` file.

- `SKYDIVE_GITHUB_MIRRORS=auto` probes GitHub and the [built-in third-party mirrors](../tools/voice-download.mjs) in parallel when you start the download. The mirrors receive your IP address and the public model URL. GitHub is preferred at 1 MiB/s or faster. Otherwise the installer tries the fastest responding mirror first. A failed download or checksum mismatch moves to the next available source.
- `SKYDIVE_GITHUB_MIRRORS` also accepts a comma-separated list of trusted HTTPS prefixes instead of the built-in list.
- `SKYDIVE_VOICE_URL` sets a single HTTPS archive URL for the `134 MB` Mandarin & English pack and takes precedence over mirror selection. `SKYDIVE_MULTILINGUAL_VOICE_URL` does the same for the optional `198 MB` multilingual pack (v0.7.0).

You can also use a launcher under the same account that runs Open Skydive. Restart the app after installing from a launcher.

| System | Command or shortcut |
| --- | --- |
| macOS | In Terminal, run `"/Applications/Open Skydive.app/Contents/Resources/install-voice.command"` |
| Windows | **Start → Open Skydive → Install offline speech** or run `"%LOCALAPPDATA%\Programs\Open Skydive\install-voice.cmd"` in Command Prompt |
| Debian package | `/opt/open-skydive/install-voice` |
| Portable Linux | `./install-voice` inside the extracted directory |

To transfer a model offline, pass the path of the original `.tar.bz2` archive as the first argument to the launcher. The [model name and checksum](../desktop/speech.mjs) must match the bundled version. The default model directory is inside `.cache/open-skydive` in your home folder. To use an existing extracted model, set `SKYDIVE_ASR_DIR` to its directory before launch. Unset this override to use the in-app downloader.

## Build from source

Use a clean checkout, Node.js 22.12 or newer, npm with optional dependencies enabled, and a temporary filesystem that permits execution. From the project root, run `npm ci` and `npm test`. For each installer, place the matching [official Electron 45.7.0 ZIP](https://github.com/electron/electron/releases/tag/v45.7.0) in the checkout or pass an absolute path. Leave the ZIP compressed.

The public package excludes `tools/internal-decisions.mjs`, test profiles and project `.env` files. To use Jev with the current source build of the app, start it with `SKYDIVE_DUAL_DECIDER=jev` and a personal `TYPESAFE_API_KEY` or `JEV_API_KEY`. Use `SKYDIVE_GOAL_DECIDER=jev` separately for OCR verification. Both use [TypeSafe System One](https://docs.typesafe.ai/introduction/quickstart) directly. The installed app never uses the planner's proxy token for Jev. Do not embed a key in a package.

The [installer script](../tools/build-installers.mjs) checks host tools, application files, native dependency versions and the ZIP digest pinned by the installed Electron package. Append `--check` after the ZIP to run these checks alone. Starting in **v0.6.3**, pass `--with-voice <archive-or-dir>` to [`tools/build-installers.mjs`](../tools/build-installers.mjs) or [`tools/package-desktop.mjs`](../tools/package-desktop.mjs) to bundle the verified `134 MB` Mandarin & English speech pack into the staged installer or portable/AppImage package. Completed packages and matching SHA-256 files appear under `out/`.

### Apple silicon Mac

Use macOS with `ditto`, `plutil`, `codesign` and `pkgbuild`. The builder verifies the app's ad hoc signature and writes the PKG first. It then tries to create and verify a DMG with `hdiutil`. If that step fails, the PKG remains available. Set `SKYDIVE_SKIP_DMG=1` to skip the disk image.

```sh
npm run package:installer -- darwin-arm64 electron-v45.7.0-darwin-arm64.zip --check
npm run package:installer -- darwin-arm64 electron-v45.7.0-darwin-arm64.zip
```

#### Developer ID signing and notarization

In a Git checkout with the `package:mac:signed` script, run `npm ci` and install the matching [Developer ID Application and Installer certificates](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/) and private keys in the login keychain. Signing with an individual membership displays the developer's name. The command uses the pinned Electron ZIP and writes signed installers to `out/signed/`. Append `-- --with-voice <archive-or-dir>` to bundle the offline speech pack.

```sh
npm run package:mac:signed
```

To distribute the installers, create a local Keychain profile once. Substitute your Apple Account and Team ID, then enter an [app-specific password](https://support.apple.com/102654) at the hidden prompt.

```sh
xcrun notarytool store-credentials open-skydive --apple-id 'you@example.com' --team-id 'YOURTEAMID'
npm run notarize:mac
```

The second command submits the signed DMG and PKG to Apple, staples the tickets, checks Gatekeeper and writes the installers with fresh SHA-256 files to `out/notarized/`. These local commands leave GitHub Releases unchanged.

#### GitHub Actions releases

The [Installers workflow](../.github/workflows/installers.yml) uses the `macos-signing` environment only on version tag pushes. Restrict this environment to tags matching `v*` and limit tag creation to trusted maintainers. A workflow on an allowed tag can access the environment secrets. Pull requests and manual test builds use ad hoc signing.

Store these five secrets in the environment. Keep the private keys and passwords out of Git.

| Environment secret | Value |
| --- | --- |
| `MACOS_CERTIFICATE_P12` | Base64 of one encrypted PKCS#12 export containing both Developer ID identities, their private keys and the intermediate certificate |
| `MACOS_CERTIFICATE_PASSWORD` | Password for the export |
| `APPLE_ID` | Apple Account email |
| `APPLE_TEAM_ID` | Team that issued both certificates |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for the notary service |

The runner signs both installers, submits them to Apple and checks the stapled tickets and Gatekeeper before publishing. If either submission fails or times out, the release job stays blocked. Check each submission ID from the job log with `xcrun notarytool info <id> --keychain-profile open-skydive` on a configured Mac.

### Windows x64 from Linux

Use Linux with `unzip` and NSIS (`makensis`). Keep the host's dependencies intact. Install the Windows packages into a separate directory using an npm version that supports `--os` and `--cpu`. The override points at the directory containing `@koromix/koffi-win32-x64` and `sherpa-onnx-win-x64`.

```sh
win_build=$(mktemp -d)
cp package.json package-lock.json "$win_build/"
npm ci --prefix "$win_build" --ignore-scripts --include=optional --os=win32 --cpu=x64
SKYDIVE_NATIVE_MODULES="$win_build/node_modules" npm run package:installer -- win32-x64 electron-v45.7.0-win32-x64.zip --check
SKYDIVE_NATIVE_MODULES="$win_build/node_modules" npm run package:installer -- win32-x64 electron-v45.7.0-win32-x64.zip
```

The cross-build checks files and produces an NSIS installer. Test installation, launch, input, speech and uninstall on Windows before relying on this build.

### Linux x64

Use a glibc host with `unzip` and `dpkg-deb` for the Debian package. For the portable archive, use GNU tar, gzip and the installed Linux Electron distribution.

```sh
npm run package:installer -- linux-x64 electron-v45.7.0-linux-x64.zip --check
npm run package:installer -- linux-x64 electron-v45.7.0-linux-x64.zip
npx install-electron
npm run package:linux
(cd out && sha256sum -c open-skydive-linux-x64.tar.gz.sha256)
```

The portable builder checks the installed Electron version against the manifest and lockfile. It normalizes archive ordering, timestamps and ownership. It also exercises the speech launcher against a temporary model directory without downloading a model.

### What goes into a package

All four builds use the [same file list](../tools/stage-app.mjs). Update it when adding runtime files. Dependencies include Koffi, Sherpa ONNX and the target's native bindings. Third-party license texts include the [Apache license](../tools/licenses/Apache-2.0.txt) and [ONNX Runtime notice](licenses/onnxruntime.txt). Build from trusted, clean dependencies. Version checks alone cannot detect modified installed binaries.

The list excludes project environment files, profiles, recordings, tests and speech models. Keep credentials outside the checkout and distribute only the intended artifacts and checksum files. Mac and Linux builders load the native dependencies using the staged Electron executable. Test the extracted or installed app away from the checkout. Follow the [isolated display checks](testing.md) for tests that move the pointer or send keystrokes.
