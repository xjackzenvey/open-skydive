// All event delivery is captured by this fake CoreGraphics/AppKit implementation,
// including on macOS. No test reads the real keyboard, moves a cursor or opens a window.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CG_CURSOR_WINDOW_LEVEL,
  CG_DOCK_WINDOW_LEVEL,
  openMac,
  shouldSkipMacWindow,
} from '../desktop/macos.mjs'
import { keys } from '../src/actions.mjs'

test('macOS reports complete Unicode code-point batches and uncertain release', async () => {
  const { driver, api } = fixture()
  const progress = []
  const value = '中😀' + 'x'.repeat(23)
  await driver.type(value, new AbortController().signal, undefined, (report) => progress.push(report))
  assert.deepEqual(progress, [
    { dispatched: 10, complete: false },
    { dispatched: 20, complete: false },
    { dispatched: 25, complete: true },
  ])
  const interruption = new AbortController()
  progress.length = 0
  await assert.rejects(driver.type(value, interruption.signal, undefined, (report) => {
    progress.push(report)
    interruption.abort()
  }))
  assert.deepEqual(progress, [{ dispatched: 10, complete: false }])
  progress.length = 0
  const unicode = api.unicode
  api.unicode = (bytes, length, down) => {
    if (!down) throw Error('release failed')
    unicode(bytes, length, down)
  }
  await assert.rejects(driver.type(value, new AbortController().signal, undefined, (report) => progress.push(report)), /release failed/)
  assert.deepEqual(progress, [{ dispatched: 0, uncertain: true }])
  driver.close()
})

function fixture() {
  const monitor = {
    point: { x: 20, y: 42 },
    getCursorScreenPoint() {
      return { ...this.point }
    },
  }
  const env = {
    events: [],
    active: process.pid + 1,
    alive: new Set([process.pid + 1, process.pid + 2]),
    pressed: new Set(),
    buttons: new Set(),
    counter: 7,
    closed: 0,
  }
  const api = {
    foreground: () => env.active,
    exists: (id) => env.alive.has(id),
    activate(id) {
      if (!env.alive.has(id)) return false
      env.active = id
      return true
    },
    // The HID key-down counter tracks the physical keyboard only. Private
    // session events below are recorded separately in env.events.
    counter: () => env.counter,
    pressed: (code) => env.pressed.has(code),
    held: (btn) => env.buttons.has(btn),
    move(pos, type, btn) {
      env.events.push(['move', type, pos.x, pos.y, btn])
    },
    button(type, pos, btn, count) {
      env.events.push(['button', type, pos.x, pos.y, btn, count])
    },
    wheel(dy, dx = 0) {
      env.events.push(dx ? ['wheel', -dy, -dx] : ['wheel', -dy])
    },
    key(code, down, flags) {
      env.events.push(['key', code, down, flags])
    },
    unicode(utf16, length, down) {
      env.events.push(['unicode', utf16.toString('utf16le'), length, down])
    },
    windowBounds(id) {
      return id === env.active ? env.windowBounds : null
    },
    close() {
      env.closed++
    },
  }
  const driver = openMac({ screen: monitor }, null, api)
  return { env, monitor, driver, api }
}

test('macOS lock blocks new input and activation but permits releasing a held button', async () => {
  const { driver, env, api } = fixture()
  driver.button('left', true)
  api.screenLocked = () => true
  assert.throws(() => driver.move({ x: 80, y: 40 }, true), /屏幕已锁定/)
  assert.throws(() => driver.key('primary+tab'), /屏幕已锁定/)
  assert.throws(() => driver.wheel(100), /屏幕已锁定/)
  assert.throws(() => driver.activate(process.pid + 2), /屏幕已锁定/)
  await assert.rejects(driver.type('hello', new AbortController().signal), /屏幕已锁定/)
  driver.close()
  assert.deepEqual(env.events.map((e) => e.slice(0, 2)), [['button', 1], ['button', 2]])
})

test('macOS lock between unicode chunks stops further typing without dropping key-up', async () => {
  const { driver, env, api } = fixture()
  api.screenLocked = () => env.events.length > 0
  await assert.rejects(driver.type('abcdefghijk', new AbortController().signal), /屏幕已锁定/)
  assert.deepEqual(env.events, [['unicode', 'abcdefghij', 10, true], ['unicode', 'abcdefghij', 10, false]])
  driver.close()
})

test('macOS pointer actions track button state, support right-drag and release on close once', () => {
  const { env, driver, api } = fixture()
  driver.button('left', true, { x: 10, y: 15 }, 1)
  driver.move({ x: 50, y: 120 }, true)
  driver.button('left', false, { x: 50, y: 120 }, 1)
  driver.button('right', true, { x: 60, y: 70 }, 1)
  driver.move({ x: 80, y: 90 }, true)
  driver.button('right', false, { x: 80, y: 90 }, 1)
  driver.wheel(180)
  driver.wheel(0, 240)
  assert.deepEqual(env.events, [
    ['button', 1, 10, 15, 0, 1],
    ['move', 6, 50, 120, 0],
    ['button', 2, 50, 120, 0, 1],
    ['button', 3, 60, 70, 1, 1],
    ['move', 7, 80, 90, 1],
    ['button', 4, 80, 90, 1, 1],
    ['wheel', -180],
    ['wheel', -0, -240],
  ])
  driver.button('left', true, { x: 30, y: 40 }, 1)
  assert.equal(driver.screenLocked(), false)
  api.screenLocked = () => true
  assert.equal(driver.screenLocked(), true)
  driver.close()
  driver.close()
  assert.equal(driver.screenLocked(), false)
  assert.equal(env.closed, 1)
  assert.deepEqual(env.events.at(-1), ['button', 2, 30, 40, 0, 1])
  assert.throws(() => driver.sample(), /Mac/)
  assert.throws(() => driver.move({ x: 5, y: 5 }))
})

test('macOS checks process ownership before restoring focus and rejects its own process', async () => {
  const { env, driver, api } = fixture()
  const target = driver.foreground()
  env.active = process.pid + 2
  driver.activate(target)
  assert.equal(driver.foreground(), target)
  env.active = process.pid + 2
  api.activate = () => false
  assert.throws(() => driver.activate(target), /取消输入/)
  env.alive.delete(target)
  assert.throws(() => driver.activate(target), /取消输入/)
  env.active = process.pid
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.activate(process.pid), /取消输入/)
  assert.throws(() => driver.key('primary+a'), /取消输入/)
  await assert.rejects(driver.type('sample', new AbortController().signal), /取消输入/)
  assert.deepEqual(env.events, [])
})

test('macOS shortcuts enforce the allowlist and refuse delivery while modifiers are held', () => {
  const { env, driver } = fixture()
  driver.key('primary+shift+z')
  assert.deepEqual(env.events.slice(0, 2), [
    ['key', 6, true, (1 << 20) | (1 << 17)],
    ['key', 6, false, (1 << 20) | (1 << 17)],
  ])
  assert.throws(() => driver.key('primary+v'))
  assert.throws(() => driver.key('a'))
  env.pressed.add(55)
  assert.throws(() => driver.key('enter'))
  assert.equal(env.events.length, 2)
  env.pressed.clear()
  for (const key of keys) driver.key(key)
  driver.key('shift+enter')
  driver.key('primary+x')
  driver.key('primary+tab')
  driver.key('primary+shift+tab')
  driver.key('primary+t')
  assert.deepEqual(env.events.slice(-10), [
    ['key', 36, true, 1 << 17],
    ['key', 36, false, 1 << 17],
    ['key', 7, true, 1 << 20],
    ['key', 7, false, 1 << 20],
    ['key', 48, true, 1 << 18],
    ['key', 48, false, 1 << 18],
    ['key', 48, true, (1 << 18) | (1 << 17)],
    ['key', 48, false, (1 << 18) | (1 << 17)],
    ['key', 17, true, 1 << 20],
    ['key', 17, false, 1 << 20],
  ])
})

test('macOS encodes UTF-16 without splitting a surrogate pair across batches', async () => {
  const { env, driver } = fixture()
  await driver.type('123456789🌊中', new AbortController().signal)
  assert.deepEqual(env.events, [
    ['unicode', '123456789🌊', 11, true],
    ['unicode', '123456789🌊', 11, false],
    ['unicode', '中', 1, true],
    ['unicode', '中', 1, false],
  ])
})

test('macOS interrupts pending text on abort or foreground application change', async () => {
  for (const change of ['active', 'abort']) {
    const { env, driver } = fixture()
    const controller = new AbortController()
    const pending = driver.type('x'.repeat(30), controller.signal)
    if (change === 'abort') controller.abort()
    else env.active = process.pid + 2
    await assert.rejects(pending)
    assert.equal(env.events.length, 2)
  }
})

test('macOS reports Esc, buttons and external typing without self-interruption', async () => {
  const { driver, env } = fixture()
  assert.deepEqual(driver.sample(), { x: 20, y: 42, esc: false, buttons: 0, typing: false })
  env.counter++
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
  env.pressed.add(53)
  env.counter++
  assert.equal(driver.sample().esc, true)
  assert.equal(driver.sample().typing, false)
  env.pressed.clear()
  env.buttons.add(0)
  assert.deepEqual(driver.sample(), { x: 20, y: 42, esc: false, buttons: 1, typing: false })
  env.buttons.clear()
  driver.key('enter')
  assert.equal(driver.sample().typing, false)
  await driver.type('hello', new AbortController().signal)
  assert.equal(driver.sample().typing, false)
})

test('macOS does not consume unobserved hardware input when sending a shortcut', () => {
  const { driver, env } = fixture()
  driver.sample()
  env.counter++
  assert.throws(() => driver.key('enter'), /输入/)
  assert.equal(env.events.length, 0)
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
})

test('macOS stops before the next batch on hardware input between samples', async () => {
  const { driver, env } = fixture()
  const typing = driver.type('1234567890second', new AbortController().signal)
  env.counter++
  await assert.rejects(typing, /输入/)
  assert.equal(env.events.length, 2)
  assert.equal(driver.sample().typing, true)
})

test('macOS preserves a user key pressed during a synthetic key down/up pair', () => {
  const { driver, env, api } = fixture()
  const post = api.key
  api.key = (code, down, flags) => {
    post(code, down, flags)
    if (down) env.counter++
  }
  driver.key('enter')
  assert.equal(driver.sample().typing, true)
})

test('macOS checks external approval callback before each text batch even when focus stays unchanged', async () => {
  const { driver, env } = fixture()
  let revoked = false
  let checks = 0
  const assertFocus = () => {
    checks++
    if (revoked) throw Error('voice takeover')
  }
  const pending = driver.type('1234567890rest', new AbortController().signal, assertFocus)
  revoked = true
  await assert.rejects(pending, /voice takeover/)
  assert.equal(checks, 2)
  assert.equal(env.events.length, 2)
  assert.equal(env.events[0][1], '1234567890')
})

test('macOS handles negative-origin secondary display coordinates and cross-display cursor borrow/return', () => {
  const { env, monitor, driver, api } = fixture()
  api.windowOwnerAt = (pos) => (pos.x < 0 ? 777 : 111)
  monitor.point = { x: 400, y: 300 }
  assert.deepEqual(driver.sample(), { x: 400, y: 300, esc: false, buttons: 0, typing: false })
  assert.equal(driver.windowOwnerAt({ x: -960, y: -200 }), 777)
  // Borrow cursor to left/top negative-origin secondary monitor, click, and return to primary.
  driver.move({ x: -960, y: -200 }, false)
  driver.button('left', true, { x: -960, y: -200 }, 1)
  driver.button('left', false, { x: -960, y: -200 }, 1)
  driver.move({ x: 400, y: 300 }, false)
  assert.deepEqual(env.events, [
    ['move', 5, -960, -200, 0],
    ['button', 1, -960, -200, 0, 1],
    ['button', 2, -960, -200, 0, 1],
    ['move', 5, 400, 300, 0],
  ])
})

test('macOS driver forwards windowBounds for the focused target and fails closed after close', () => {
  const { env, driver, api } = fixture()
  env.windowBounds = { x: 120, y: 80, width: 640, height: 480 }
  const target = driver.foreground()
  assert.deepEqual(driver.windowBounds(target), env.windowBounds)
  assert.equal(driver.windowBounds(target + 1), null)
  delete api.windowBounds
  assert.equal(driver.windowBounds(target), null)
  api.windowBounds = () => env.windowBounds
  driver.close()
  assert.equal(driver.windowBounds(target), null)
})

test('shouldSkipMacWindow skips localized Dock backdrop, cursor sprite, and system chrome without masking real occluders', () => {
  // Trial mode: skips full-screen Dock backdrop (even localized), hardware cursor, negative-layer desktop widgets, and WindowManager.
  assert.equal(
    shouldSkipMacWindow({ layer: CG_DOCK_WINDOW_LEVEL, owner: '程序坞', bundleId: 'com.apple.dock', trial: true }),
    true,
  )
  assert.equal(
    shouldSkipMacWindow({ layer: CG_DOCK_WINDOW_LEVEL, owner: 'Dock', bundleId: '', trial: true }),
    true,
  )
  assert.equal(
    shouldSkipMacWindow({ layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Window Server', bundleId: '', trial: true }),
    true,
  )
  assert.equal(
    shouldSkipMacWindow({ layer: -2147483601, owner: '通知中心', bundleId: 'com.apple.notificationcenterui', trial: true }),
    true,
  )
  assert.equal(
    shouldSkipMacWindow({ layer: 0, owner: 'WindowManager', bundleId: 'com.apple.WindowManager', trial: true }),
    true,
  )

  // Trial mode: real occluding windows (normal app, floating palette, modal, menu bar, popup menu, open popover) MUST NOT be skipped.
  for (const win of [
    { layer: 0, owner: 'Notes', bundleId: 'com.apple.Notes' },
    { layer: 3, owner: 'Spotlight', bundleId: 'com.apple.Spotlight' },
    { layer: 8, owner: 'SecurityAgent', bundleId: 'com.apple.SecurityAgent' },
    { layer: 20, owner: 'FloatingOverlay', bundleId: 'com.example.overlay' },
    { layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Overlay', bundleId: '' },
    { layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Window Server', bundleId: 'com.example.overlay' },
    { layer: CG_DOCK_WINDOW_LEVEL, owner: 'Dock', bundleId: 'com.example.overlay' },
    { layer: 0, owner: 'WindowManager', bundleId: 'com.example.overlay' },
    { layer: 24, owner: 'Window Server', bundleId: '' },
    { layer: 25, owner: '控制中心', bundleId: 'com.apple.controlcenter' },
    { layer: 101, owner: 'Finder', bundleId: 'com.apple.finder' },
  ]) {
    assert.equal(shouldSkipMacWindow({ ...win, trial: true }), false, `trial should not skip ${JSON.stringify(win)}`)
  }

  // Non-trial mode with excludeSystemChrome skips localized system chrome via bundleIdentifier and English fallback.
  for (const chrome of [
    { layer: 0, owner: '程序坞', bundleId: 'com.apple.dock' },
    { layer: 0, owner: '控制中心', bundleId: 'com.apple.controlcenter' },
    { layer: 0, owner: '通知中心', bundleId: 'com.apple.notificationcenterui' },
    { layer: 0, owner: 'Control Center', bundleId: '' },
  ]) {
    assert.equal(
      shouldSkipMacWindow({ ...chrome, trial: false, excludeSystemChrome: true }),
      true,
      `excludeSystemChrome should skip ${JSON.stringify(chrome)}`,
    )
  }
  for (const owner of ['Dock', 'Control Center', 'Notification Center', 'WindowManager']) {
    assert.equal(shouldSkipMacWindow({ owner, bundleId: 'com.example.overlay', excludeSystemChrome: true }), false)
  }
  assert.equal(
    shouldSkipMacWindow({ layer: 0, owner: 'Safari', bundleId: 'com.apple.Safari', trial: false, excludeSystemChrome: true }),
    false,
  )
})
