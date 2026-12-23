import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPanelBounds,
  applyStudioBounds,
  assertScreenUnlocked,
  sameWindowUrl,
  shortcutCandidates,
  shouldMinimizeOnClose,
} from '../desktop/window-policy.mjs'

test('sameWindowUrl matches Windows file URLs regardless of drive letter or path casing', () => {
  const expected = 'file:///c:/Users/dev/open-skydive/ui/index.html'
  assert.equal(sameWindowUrl('file:///C:/Users/dev/open-skydive/ui/index.html', expected, 'win32'), true)
  assert.equal(sameWindowUrl('file:///c:/users/dev/open-skydive/ui/index.html', expected, 'win32'), true)
  assert.equal(sameWindowUrl('file:///C:/Users/dev/open-skydive/ui/index.html?x=1', expected, 'win32'), false)
  assert.equal(sameWindowUrl('file:///C:/Users/dev/open-skydive/ui/index.html#hash', expected, 'win32'), false)
  assert.equal(sameWindowUrl('file://evil/c:/Users/dev/open-skydive/ui/index.html', expected, 'win32'), false)
  assert.equal(sameWindowUrl('https://example.com/ui/index.html', expected, 'win32'), false)
  assert.equal(sameWindowUrl('not a url', expected, 'win32'), false)
  assert.equal(sameWindowUrl(null, expected, 'win32'), false)
})

test('sameWindowUrl enforces exact matching on POSIX platforms', () => {
  const expected = 'file:///Users/dev/open-skydive/ui/index.html'
  assert.equal(sameWindowUrl(expected, expected, 'darwin'), true)
  assert.equal(sameWindowUrl(expected, expected, 'linux'), true)
  assert.equal(sameWindowUrl('file:///Users/dev/open-skydive/ui/Index.html', expected, 'darwin'), false)
  assert.equal(sameWindowUrl('file:///Users/dev/open-skydive/ui/Index.html', expected, 'linux'), false)
})

test('shortcutCandidates avoids Windows IME and system-menu shortcuts while preserving macOS/Linux defaults', () => {
  const win = shortcutCandidates('win32')
  assert.equal(win.toggle.includes('Control+Space'), false)
  assert.equal(win.voice.includes('Alt+Space'), false)
  assert.deepEqual(win.toggle, ['Control+Shift+Space', 'Control+Alt+Space'])
  assert.deepEqual(win.voice, ['Alt+Shift+Space', 'Control+Alt+V'])

  for (const os of ['darwin', 'linux']) {
    const posix = shortcutCandidates(os)
    assert.deepEqual(posix.toggle, ['Control+Space', 'Control+Shift+Space'])
    assert.deepEqual(posix.voice, ['Alt+Space', 'Alt+Shift+Space'])
  }
})

test('shouldMinimizeOnClose only minimizes on non-macOS when no global shortcut is registered', () => {
  assert.equal(shouldMinimizeOnClose('win32', '', ''), true)
  assert.equal(shouldMinimizeOnClose('linux', '', ''), true)
  assert.equal(shouldMinimizeOnClose('win32', 'Control+Shift+Space', ''), false)
  assert.equal(shouldMinimizeOnClose('win32', '', 'Alt+Shift+Space'), false)
  assert.equal(shouldMinimizeOnClose('darwin', '', ''), false)
})

test('screen lock checks honor either source and fail closed on probe errors', () => {
  const monitor = {
    state: 'idle',
    getSystemIdleState(threshold) {
      assert.equal(threshold, 1)
      return this.state
    },
  }
  const unavailable = () => { throw Error('unavailable') }
  assert.doesNotThrow(() => assertScreenUnlocked(monitor, () => false))
  assert.throws(() => assertScreenUnlocked(monitor, () => true), /屏幕已锁定/)
  assert.throws(() => assertScreenUnlocked(monitor, unavailable), /无法确认屏幕状态/)
  monitor.state = 'locked'
  assert.throws(() => assertScreenUnlocked(monitor, unavailable), /屏幕已锁定/)
  assert.throws(() => assertScreenUnlocked({ getSystemIdleState: unavailable }), /无法确认屏幕状态/)
  // A platform without a lock sensor can still report an unsupported idle state.
  monitor.state = 'unknown'
  assert.doesNotThrow(() => assertScreenUnlocked(monitor))
})

test('applyPanelBounds locks exact dimensions via min/max on macOS without calling setResizable(false)', () => {
  const calls = []
  const win = {
    setMinimumSize: (w, h) => calls.push(['min', w, h]),
    setMaximumSize: (w, h) => calls.push(['max', w, h]),
    setResizable: (v) => calls.push(['resizable', v]),
    setBounds: (b) => calls.push(['bounds', b]),
  }
  const initialBounds = { x: 609, y: 44, width: 510, height: 144 }
  applyPanelBounds(win, initialBounds, { platform: 'darwin', initial: true })
  assert.deepEqual(calls, [
    ['min', 1, 1],
    ['max', 0, 0],
    ['bounds', initialBounds],
    ['min', 510, 144],
    ['max', 510, 144],
  ])

  calls.length = 0
  const resizedBounds = { x: 609, y: 44, width: 510, height: 246 }
  applyPanelBounds(win, resizedBounds, { platform: 'darwin' })
  assert.deepEqual(calls, [
    ['min', 1, 1],
    ['max', 0, 0],
    ['bounds', resizedBounds],
    ['min', 510, 246],
    ['max', 510, 246],
  ])

  calls.length = 0
  const studioBounds = { x: 300, y: 100, width: 1120, height: 820 }
  applyStudioBounds(win, studioBounds, { width: 680, height: 620 }, 'darwin')
  assert.deepEqual(calls, [
    ['max', 0, 0],
    ['min', 680, 620],
    ['bounds', studioBounds],
  ])
})

test('applyPanelBounds and applyStudioBounds preserve setResizable behavior on Windows and Linux', () => {
  for (const platform of ['win32', 'linux']) {
    const calls = []
    const win = {
      setMinimumSize: (w, h) => calls.push(['min', w, h]),
      setMaximumSize: (w, h) => calls.push(['max', w, h]),
      setResizable: (v) => calls.push(['resizable', v]),
      setBounds: (b) => calls.push(['bounds', b]),
    }
    const initialBounds = { x: 700, y: 14, width: 510, height: 144 }
    applyPanelBounds(win, initialBounds, { platform, initial: true })
    assert.deepEqual(calls, [
      ['min', 300, 60],
      ['resizable', false],
      ['bounds', initialBounds],
    ])

    calls.length = 0
    const nextBounds = { x: 700, y: 14, width: 510, height: 246 }
    applyPanelBounds(win, nextBounds, { platform })
    assert.deepEqual(calls, [['bounds', nextBounds]])

    calls.length = 0
    const studioBounds = { x: 200, y: 80, width: 1120, height: 820 }
    applyStudioBounds(win, studioBounds, { width: 680, height: 620 }, platform)
    assert.deepEqual(calls, [
      ['resizable', true],
      ['min', 680, 620],
      ['bounds', studioBounds],
    ])
  }
})
