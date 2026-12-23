import { openPractice } from './launch-practice.mjs'
// Runs in the practice canvas. Does not grant desktop control or read a real mic.
import { _electron } from 'playwright-core'
import { join, resolve } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const userData = await mkdtemp(join(tmpdir(), 'open-skydive-test-'))
const flags = [
  '--user-data-dir=' + userData,
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
]
const wav = process.env.SKYDIVE_TEST_WAV
if (wav) flags.push('--use-file-for-fake-audio-capture=' + resolve(wav) + '%noloop')
// Tests never need access to a real macOS Keychain.
if (process.platform === 'darwin') flags.push('--use-mock-keychain')
if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')
const app = await _electron.launch({
  executablePath: process.env.SKYDIVE_TEST_EXECUTABLE || createRequire(import.meta.url)('electron'),
  args: process.env.SKYDIVE_TEST_EXECUTABLE ? flags : [...flags, '.'],
  chromiumSandbox: process.env.SKYDIVE_TEST_SANDBOX === '1',
  timeout: 30000,
})
const screenshots = process.env.SKYDIVE_SCREENSHOTS
const errors = []
app.on('console', (msg) => {
  if (/^timing [a-zA-Z]+ [0-9]+$/.test(msg.text())) console.log(msg.text())
})
try {
  const page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  const $ = (s) => page.locator(s)
  const take = async (name) => {
    if (screenshots) await page.screenshot({ path: join(screenshots, name + '.png') })
  }
  const wait = async (test, ms = 6500) => {
    await page.waitForFunction(
      (condition) =>
        document.querySelector('#feedback').dataset.phase === 'error' ||
        (condition === 'theme'
          ? document.querySelector('.poster').dataset.theme === 'dusk'
          : document.querySelector('#feedback').dataset.phase === condition),
      test,
      { timeout: ms },
    )
    if ((await $('#feedback').getAttribute('data-phase')) === 'error')
      throw Error(await $('#status').textContent())
  }
  const submit = async (text) => {
    await $('#prompt').fill(text)
    await $('#prompt').press('Enter')
  }
  await page.waitForSelector('body[data-ready=yes]')
  await take('launch')
  await openPractice(page)
  // Keep the real pointer stationary. A simulated mouse can snap back to
  // the OS pointer and correctly trigger takeover mid-command on macOS.
  await page.bringToFront()
  assert.equal(await page.evaluate(() => window.process?.env), undefined)
  // Exercise the real preload and main-process handlers, including recorder suspension.
  const shortcuts = (op, data) => page.evaluate(([op, data]) => window.sky.call(op, data), [op, data])
  const initial = await shortcuts('getShortcuts')
  assert.equal(initial.shortcuts.globalPttEnabled, false)
  assert.equal(await shortcuts('setShortcutRecording', true), true)
  assert.equal(await shortcuts('setShortcutRecording', false), false)
  const changed = await shortcuts('setShortcuts', {
    globalPttEnabled: true,
    shortcuts: { globalPtt: 'Alt+Shift+V' },
  })
  assert.equal(changed.ok, true)
  assert.equal(changed.status.globalPttEnabled, initial.globalPtt.supported)
  assert.equal((await shortcuts('getShortcuts')).shortcuts.values.globalPtt, 'Alt+Shift+V')
  const reset = await shortcuts('resetShortcuts')
  assert.equal(reset.ok, true)
  assert.equal(reset.status.globalPttEnabled, false)
  assert.deepEqual(reset.status.values, initial.shortcuts.defaults)
  console.log('Desktop shortcut recording, update and reset passed')
  await take('studio')
  await $('#ideas button').last().press('Enter')
  await $('#ink .annotation').waitFor()
  await take('annotation')
  await $('#clear').press('Enter')
  await submit('把标题改成 Blue Horizon')
  await page.waitForFunction(() => document.querySelector('#title').value === 'Blue Horizon')
  await wait('done')
  await $('#reset').click()
  console.log('Desktop studio: title editing and annotations passed')
  const draft = await shortcuts('workflowLastDraft')
  assert.equal(draft.workflow.scope, 'canvas')
  assert.equal(draft.workflow.params.length, 1)
  assert.doesNotMatch(JSON.stringify(draft), /Blue Horizon/i)
  const saved = await shortcuts('workflowSave', { ...draft.workflow, name: 'Poster title' })
  assert.equal((await shortcuts('workflowList'))[0].id, saved.id)
  await submit('run workflow Poster title')
  const parameter = $('#wfParamFields input')
  await parameter.fill('Green Valley', { timeout: 5000 })
  await $('#wfParamSubmit').click()
  await page.waitForFunction(() => document.querySelector('#title').value === 'Green Valley', null, { timeout: 7000 })
  await wait('done')
  assert.doesNotMatch(await shortcuts('workflowExport', saved.id), /Blue Horizon|Green Valley/i)
  assert.equal((await shortcuts('workflowDelete', saved.id)).removed, true)
  await $('#reset').click()
  console.log('Desktop workflow recording, parameter prompt and canvas replay passed')
  if (wav) {
    await $('#mic').click()
    await wait('theme', 18000)
    await $('#mic').click()
    await wait('done')
    assert.equal(await $('#mic').getAttribute('aria-pressed'), 'false')
    await take('voice-result')
    console.log('Audio fixture → microphone worklet → local ASR → theme passed')
    await $('#reset').click()
    await $('#mic').click()
    await wait('theme', 18000)
    await $('#mic').click()
    await wait('done')
    assert.equal(await $('#mic').getAttribute('aria-pressed'), 'false')
    await $('#reset').click()
    console.log('Reopened local ASR, second audio command passed')
  }
  if (process.env.SKYDIVE_TEST_SWITCH === '1') {
    // Inspect consent and switch twice without making any model request.
    await $('#config').click()
    await $('#mode').selectOption('alternate')
    assert.match(await $('#notice').innerText(), /screenshot|截图/)
    await $('#apply').click()
    assert.equal(await $('#model').innerText(), process.env.SKYDIVE_ALTERNATE_MODEL)
    await $('#config').click()
    assert.equal(await $('#mode').inputValue(), 'alternate')
    await $('#mode').selectOption('vision')
    assert.match(await $('#notice').innerText(), /No images|不发送图片/)
    await $('#apply').click()
    assert.equal(await $('#model').innerText(), 'deepseek-v4.1-flash')
    console.log('Model switching and per-mode screen consent passed')
  }
  if (process.env.SKYDIVE_TEST_MODEL === '1') {
    await $('#config').click()
    await $('#mode').selectOption('vision')
    await $('#apply').click()
    await page.waitForFunction(
      () => !['Local', '本地模式'].includes(document.querySelector('#model').textContent),
    )
    assert.equal(await page.evaluate(() => document.body.classList.contains('desktop')), false)
    const start = Date.now()
    await submit('请点击画布工具栏里的“日落”配色，看到它被选中后直接说好。')
    await wait('theme', 60000)
    console.log('Model → selected sunset in', Date.now() - start, 'ms')
    await wait('done', 60000)
    await take('model-result')
    console.log('Visual verification complete in', Date.now() - start, 'ms')
  }
  assert.deepEqual(errors, [])
} catch (e) {
  const p = app.windows()[0]
  if (p)
    console.error(
      'Last state:',
      await p.evaluate(() => ({
        phase: document.querySelector('#feedback')?.dataset.phase,
        status: document.querySelector('#status')?.textContent?.slice(0, 120),
        mic: document.querySelector('#mic')?.title,
      })),
    )
  throw e
} finally {
  await app.close()
  await rm(userData, { recursive: true, force: true })
}
