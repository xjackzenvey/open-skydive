// All event delivery is captured by this fake X11/XTest implementation,
// including on Linux. No test connects to an X display, reads keys or moves a cursor.
import test from 'node:test'
import assert from 'node:assert/strict'
import { openX11 } from '../desktop/x11.mjs'
import { keys } from '../src/actions.mjs'

function fixture() {
  const codes = new Map([
    ['escape', 9],
    ['Control_L', 37],
    ['Control_R', 105],
    ['Shift_L', 50],
    ['Shift_R', 62],
    ['Alt_L', 64],
    ['Alt_R', 108],
    ['Super_L', 133],
    ['Super_R', 134],
    ['primary', 37],
    ['shift', 50],
    ['enter', 36],
    ['tab', 23],
    ['space', 65],
    ['backspace', 22],
    ['delete', 119],
    ['home', 110],
    ['end', 115],
    ['left', 113],
    ['right', 114],
    ['up', 111],
    ['down', 116],
    ['pageup', 112],
    ['pagedown', 117],
    ['a', 38],
    ['b', 56],
    ['c', 54],
    ['f', 41],
    ['i', 31],
    ['k', 45],
    ['l', 46],
    ['n', 57],
    ['s', 39],
    ['t', 28],
    ['u', 30],
    ['v', 55],
    ['x', 53],
    ['z', 52],
  ])
  const env = {
    events: [],
    active: 42,
    px: 30,
    py: 60,
    buttons: 0,
    pressed: new Set(),
    closed: 0,
    flushes: 0,
    clipboardText: 'prior',
    clipboardTypes: ['text/plain'],
  }
  const clipboard = {
    read: async () => env.clipboardTypes.map((t) => ({ types: [t] })),
    readText: async () => env.clipboardText,
    writeText: async (text) => {
      env.clipboardText = text
    },
    clear: () => {
      env.clipboardText = ''
    },
  }
  const api = {
    close: () => env.closed++,
    flush: () => env.flushes++,
    scanCode: (name) => codes.get(name) ?? 0,
    foreground: () => env.active,
    activate(id) {
      env.active = id
      env.events.push(['activate', id])
    },
    pointer: () => ({ x: env.px, y: env.py, buttons: env.buttons }),
    keymap() {
      const bits = Buffer.alloc(32)
      for (const code of env.pressed) bits[code >> 3] |= 1 << (code & 7)
      return bits
    },
    move(x, y) {
      env.events.push(['move', x, y])
    },
    button(btn, down) {
      env.events.push(['button', btn, down])
    },
    key(code, down) {
      env.events.push(['key', code, down])
    },
  }
  const driver = openX11({ clipboard }, { scaleFactor: 1.5 }, api)
  return { env, driver, api, clipboard }
}

test('X11 pointer actions scale DIPs, track held buttons and release on close once', () => {
  const { env, driver } = fixture()
  driver.button('left', true)
  driver.move({ x: 50, y: 120 })
  driver.button('left', false)
  driver.button('left', false) // Unheld release is a no-op
  driver.button('right', true)
  driver.button('right', false)
  assert.equal(env.flushes, 4)
  driver.wheel(180)
  driver.wheel(-90)
  driver.wheel(0, 180)
  driver.wheel(0, -90)
  assert.equal(env.flushes, 8) // One round trip per scroll, independent of the number of ticks.
  assert.deepEqual(env.events, [
    ['button', 1, true],
    ['move', 75, 180],
    ['button', 1, false],
    ['button', 3, true],
    ['button', 3, false],
    ['button', 5, true],
    ['button', 5, false],
    ['button', 5, true],
    ['button', 5, false],
    ['button', 4, true],
    ['button', 4, false],
    ['button', 7, true],
    ['button', 7, false],
    ['button', 7, true],
    ['button', 7, false],
    ['button', 6, true],
    ['button', 6, false],
  ])
  driver.button('left', true)
  assert.throws(() => driver.button('right', true), /松开鼠标/)
  // Close must still release a held button even if Esc is currently pressed.
  env.pressed.add(9)
  driver.close()
  driver.close()
  assert.equal(env.closed, 1)
  assert.deepEqual(env.events.at(-1), ['button', 1, false])
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.sample(), /X11/)
  assert.throws(() => driver.move({ x: 5, y: 5 }), /X11/)
  assert.throws(() => driver.wheel(120), /X11/)
  assert.throws(() => driver.activate(42), /取消输入/)
})

test('X11 validates window handles and refuses shortcuts without foreground focus', async () => {
  const { env, driver } = fixture()
  assert.equal(driver.foreground(), 42)
  for (const id of [0, 1, -1, 2.5, NaN, 0x100000000, '42']) {
    env.active = id
    assert.equal(driver.foreground(), null)
    assert.throws(() => driver.activate(id), /取消输入/)
  }
  assert.throws(() => driver.activate(0), /取消输入/)
  assert.throws(() => driver.activate(1), /取消输入/)
  assert.throws(() => driver.activate(null), /取消输入/)
  assert.throws(() => driver.key('primary+a'), /取消输入/)
  await assert.rejects(driver.type('hello', new AbortController().signal), /取消输入/)
  driver.activate(99)
  assert.equal(driver.foreground(), 99)
})

test('X11 shortcuts enforce the allowlist and block input when physical modifiers or Esc are held', () => {
  const { env, driver } = fixture()
  driver.key('primary+shift+z')
  assert.deepEqual(env.events, [
    ['key', 37, true],
    ['key', 50, true],
    ['key', 52, true],
    ['key', 52, false],
    ['key', 50, false],
    ['key', 37, false],
  ])
  assert.throws(() => driver.key('primary+v'), /不支持/)
  assert.throws(() => driver.key('a'), /不支持/)
  env.pressed.add(37) // Control_L held physically
  assert.throws(() => driver.key('enter'), /X11/)
  assert.throws(() => driver.move({ x: 10, y: 10 }), /X11/)
  assert.throws(() => driver.button('left', true), /X11/)
  assert.throws(() => driver.wheel(90), /X11/)
  env.pressed.clear()
  for (const code of [9, 105, 50, 62, 64, 108, 133, 134]) {
    env.pressed.add(code)
    assert.throws(() => driver.key('enter'), /X11/)
    env.pressed.clear()
  }
  for (const key of keys) driver.key(key)
})

test('X11 sample scales pointer coordinates and reports Esc, buttons and typing', () => {
  const { env, driver } = fixture()
  assert.deepEqual(driver.sample(), {
    x: 20,
    y: 40,
    esc: false,
    typing: false,
    buttons: 0,
  })
  env.pressed.add(38)
  env.buttons = 1
  assert.deepEqual(driver.sample(), {
    x: 20,
    y: 40,
    esc: false,
    typing: true,
    buttons: 1,
  })
  env.pressed.clear()
  env.pressed.add(9)
  assert.equal(driver.sample().esc, true)
  env.pressed.clear()
  env.buttons = 2
  assert.throws(() => driver.button('left', true), /松开鼠标/)
})

test('X11 type preserves pure text clipboard, refuses rich clipboard and aborts on focus change', async () => {
  const { env, driver } = fixture()
  const progress = []
  await driver.type('你好 Open Skydive', new AbortController().signal, undefined, (report) => progress.push(report))
  assert.deepEqual(progress, [{ dispatched: 0, uncertain: true }])
  assert.equal(env.clipboardText, 'prior')
  assert.deepEqual(env.events, [
    ['key', 37, true],
    ['key', 55, true],
    ['key', 55, false],
    ['key', 37, false],
  ])

  env.clipboardText = ''
  await driver.type('empty-prior', new AbortController().signal)
  assert.equal(env.clipboardText, '')

  env.clipboardTypes = ['image/png']
  await assert.rejects(driver.type('blocked', new AbortController().signal), /非纯文本/)
  env.clipboardTypes = ['text/plain']

  const ac = new AbortController()
  const pending = driver.type('aborted', ac.signal)
  ac.abort()
  await assert.rejects(pending)
  assert.equal(env.clipboardText, '')

  const { env: env2, driver: driver2, clipboard: cb2 } = fixture()
  const origWrite = cb2.writeText
  cb2.writeText = async (value) => {
    env2.active = 0
    return origWrite(value)
  }
  await assert.rejects(driver2.type('switched', new AbortController().signal), /取消输入/)
  assert.equal(env2.clipboardText, 'prior')

  const { env: env3, driver: driver3, clipboard: cb3 } = fixture()
  const ac3 = new AbortController()
  const origWrite3 = cb3.writeText
  cb3.writeText = async (value) => {
    await origWrite3(value)
    setTimeout(() => ac3.abort(), 10)
  }
  await assert.rejects(driver3.type('abort-mid-paste', ac3.signal))
  assert.equal(env3.clipboardText, 'prior')
})

test('X11 checks the speech approval after clipboard writes even if the window is unchanged', async () => {
  const { driver, env, clipboard } = fixture()
  let revoked = false
  const write = clipboard.writeText
  clipboard.writeText = async (value) => {
    await write(value)
    revoked = true
  }
  const assertFocus = () => {
    if (revoked) throw Error('voice takeover')
  }
  await assert.rejects(driver.type('obsolete', new AbortController().signal, assertFocus), /voice takeover/)
  assert.equal(env.active, 42)
  assert.deepEqual(env.events, [])
  assert.equal(env.clipboardText, 'prior')
})
