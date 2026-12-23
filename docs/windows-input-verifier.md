# Recovering interrupted typing on Windows

[中文指南](windows-input-verifier.zh-CN.md)

When you approve a single desktop text entry, you can also allow Open Skydive to verify that field locally if typing is interrupted. The checkbox starts unchecked for every request. The original approval still permits typing if the field cannot be verified. Verification is unavailable for grouped approvals, sensitive drafts, guided or simulated input, live sessions, external actions and workflow replay.

## What Resume does

Select **Resume** after a takeover. Open Skydive waits for the original dispatch to settle before it can verify anything. If it is still pending, check the screen and try Resume again.

| Observed state in the original field | Result |
| --- | --- |
| All approved text is present, with the caret at the end | The session records the completed input without typing again. |
| A non-empty exact prefix is present, with the caret at the end | Review the missing suffix. After approval, Open Skydive rechecks the prefix, types only the suffix and checks the result. |
| Empty, edited, selected, obscured or unverified text, or an unexpected window or field | The task stays paused. Check the screen and stop the task before issuing a new instruction. |

No click, keypress or send action is replayed by the verifier. Stale local follow-up actions are discarded. A model-driven task can plan again after verification. Another voice interruption during recovery pauses the operation.

## Scope and privacy

- The Windows UI Automation (UIA) adapter checks the foreground window, sharing area, panel overlap, focused control identity, password flags and writability. Only an initially empty Edit or Document control with a verifiable selection and caret can be recovered. Controls exposing only ValuePattern cannot establish caret position.
- The verifier requests one character when checking for an empty field. Subsequent reads request at most the approved UTF-16 length plus one character to detect extra text. Each read is followed by another focus, identity and visibility check. Ordinary accessibility snapshots and hit tests do not call the text verifier.
- An opaque in-memory token binds the approved text to the task, approval, sharing scope and original control. The verifier returns only a status, reason or prefix length. The token is released on completion, stop, replacement or shutdown. Recovery cannot continue across app restarts.
- Comparisons preserve whitespace, Unicode and line endings. A prefix is counted in Unicode code points and cannot split a surrogate pair or CRLF. A snapshot cannot distinguish a manually retyped identical prefix from an interrupted entry. Always inspect the proposed suffix before approving.
- Cancellation and timeouts discard stale results. They cannot interrupt a synchronous COM call already in progress.

## Testing

Run the offline editor, mock UIA and session tests from the project root.

```sh
node --test tests/recovery-editor.test.mjs tests/windows-input-verifier.test.mjs tests/ax-windows.test.mjs tests/session.test.mjs tests/voice-input-guard.test.mjs
node tools/check-recovery-ui.mjs
```

The UI test uses local Chromium. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` when using an existing installation.

For optional Windows integration checks, use a disposable interactive desktop. These probes launch temporary PowerShell fixtures, change foreground focus and test controls owned by the fixture. They require local script execution to be allowed.

```powershell
node tools/check-windows-input-verifier.mjs --probe-edge-cases
node tools/check-windows-input-verifier.mjs --probe-winforms
node tools/check-windows-input-verifier.mjs --probe-richedit
```

The WPF probe exercises multiple fields, consent scope, occlusion and DPI mapping. A WinForms control may correctly report an unsupported pattern. Fixture results do not establish compatibility with every editor.
