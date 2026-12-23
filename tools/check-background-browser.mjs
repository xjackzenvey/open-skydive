// Standalone offline Electron verification for the experimental isolated
// background browser (Issue #147). Launches the pinned Electron binary with a
// temporary userData directory and verifies dual-window focus/input isolation,
// pre-approval, scope/side-effect blocking, all 5 verification states, Stop
// cleanup, and fail-closed behavior.

import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const root = dirname(dirname(fileURLToPath(import.meta.url)))

export async function runElectronBackgroundBrowserCheck({ timeoutMs = 90000 } = {}) {
  const userData = await mkdtemp(join(tmpdir(), 'open-skydive-bg-check-'))
  const runner = join(root, 'tools', 'background-browser-electron-runner.mjs')
  const flags = [
    '--user-data-dir=' + userData,
    '--disable-gpu',
    '--disable-dev-shm-usage',
  ]
  if (process.platform === 'darwin') flags.push('--use-mock-keychain')
  if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')

  try {
    const electronPath = process.env.SKYDIVE_TEST_EXECUTABLE || createRequire(import.meta.url)('electron')
    const { stdout, stderr } = await execFileAsync(electronPath, [...flags, runner], {
      cwd: root,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
    })
    const line = stdout
      .split(/\r?\n/)
      .find((entry) => entry.startsWith('BACKGROUND_BROWSER_REPORT '))
    if (!line) {
      throw Error(
        'Missing BACKGROUND_BROWSER_REPORT from Electron runner.\nstdout:\n' +
          stdout +
          '\nstderr:\n' +
          stderr,
      )
    }
    return JSON.parse(line.slice('BACKGROUND_BROWSER_REPORT '.length))
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await runElectronBackgroundBrowserCheck()
  console.log(JSON.stringify(report, null, 2))
}
