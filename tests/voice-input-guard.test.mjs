import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { Control } from '../desktop/control.mjs'
import { openMac } from '../desktop/macos.mjs'
import { VoiceOnset } from '../desktop/incremental.mjs'
import { Session } from '../src/session.mjs'

const click = { name: 'click', x: 620, y: 480 }
const send = { name: 'key', key: 'enter' }

function speak(session) {
  const onset = new VoiceOnset()
  const packet = new Float32Array(160).fill(0.05)
  for (let i = 0; i < 5; i++) {
    if (onset.push(packet)) return session.holdVoiceInput()
  }
  assert.fail('missing local onset')
}

async function review(t, action, perform, voice = false) {
  const session = new Session({
    focusToken: () => 1,
    plan(task) {
      task.observe({ hash: String(task.rounds) })
      return task.history.length ? [{ name: 'done', text: 'OK' }] : [action]
    },
    perform,
  }, () => {})
  t.after(() => session.stop())
  Object.assign(session.config, { desktop: true, mode: 'vision', quick: false, taskReview: true, countdown: false })
  const run = session.submit('Work on this draft', { voice })
  await flush()
  assert.equal(session.state.phase, 'review', session.state.text)
  const { id } = session.state
  return { session, run, approve: () => session.review(id, true) }
}

test('a typed Enter waits for the last hold and a valid approval dispatches only once', async (t) => {
  const events = []
  const { session, run, approve } = await review(t, send, (a) => events.push(a.key))
  const first = speak(session)
  approve()
  await flush()
  assert.deepEqual(events, [])
  const second = speak(session)
  first()
  await flush()
  assert.deepEqual(events, [])
  second()
  second()
  await run
  assert.deepEqual(events, ['enter'])
})

test('a confirmed interruption retires a typed review even after approval', async (t) => {
  const events = []
  const { session, run, approve } = await review(t, click, (a) => events.push(a.name))
  const release = speak(session)
  approve()
  await flush()
  session.takeOver()
  release()
  approve()
  await run
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(events, [])
})

test('a decoder release racing a replacement cannot pause the new task', async (t) => {
  let release
  const { session, run, approve } = await review(t, click, (_action, _config, _signal, check) => {
    release = speak(session)
    check()
  })
  approve()
  await flush()
  release()
  // The old dispatch has woken, but its continuation has not run yet.
  await Promise.resolve()
  const next = session.submit('A different task')
  await run
  await flush()
  assert.equal(session.state.phase, 'review')
  session.stop()
  await next
})

test('an interrupted background approval cannot launch the browser on release', async () => {
  const launches = []
  const session = new Session({ backgroundSearch: (bg) => launches.push(bg) }, () => {})
  session.config.backgroundBrowser = true
  const run = session.submit('Background search example.com for release notes')
  assert.equal(session.state.phase, 'review')
  const release = speak(session)
  session.review(session.state.id, true)
  await flush()
  release()
  await Promise.resolve()
  session.stop()
  await run
  assert.deepEqual(launches, [])
})

// Real pointer borrowing and text chunking, with only the OS event sink replaced.
for (const [when, action, expected] of [
  ['activation', click, []],
  ['travel', click, []],
  ['button down', { ...click, name: 'doubleClick' }, ['down', 'up']],
  ['text', { name: 'type', text: 'abcdefghijk' }, ['abcdefghij', 'key-up']],
]) {
  test('onset during ' + when + ' blocks further native input but permits release', { timeout: 2000 }, async (t) => {
    const events = []
    let point = { x: 50, y: 100 }, foreground = process.pid + 1, release
    const interrupt = (stage) => {
      if (stage === when) release ??= speak(session)
    }
    const api = {
      counter: () => 0, pressed: () => false, held: () => false, close() {},
      foreground: () => foreground,
      windowOwnerAt: () => when === 'activation' ? process.pid + 2 : foreground,
      exists: () => true,
      activate(id) {
        foreground = id
        interrupt('activation')
        return true
      },
      move(pos) {
        point = pos
        interrupt('travel')
      },
      button(type) {
        events.push(type === 1 ? 'down' : 'up')
        if (type === 1) interrupt('button down')
      },
      unicode(bytes, _length, down) {
        events.push(down ? bytes.toString('utf16le') : 'key-up')
        if (down) interrupt('text')
      },
    }
    const display = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
    const screen = { getPrimaryDisplay: () => display, getCursorScreenPoint: () => point }
    const panel = { isFocused: () => false, getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }) }
    const control = new Control({ screen }, panel, {}, (p, d) => openMac(p, d, api), 'darwin')
    t.after(() => control.close())
    const finished = Promise.withResolvers()
    const { session, run, approve } = await review(t, action, (...args) =>
      control.perform(...args).finally(finished.resolve), when === 'activation')
    const task = session.task
    approve()
    await finished.promise
    await flush()
    assert.equal(typeof release, 'function')
    assert.deepEqual(events, expected)
    assert.equal(session.task, task)
    if (when === 'text') {
      assert.equal(task.inputProgress.dispatched, 10)
      assert.equal(task.approvedFocus, 1)
    }
    if (when !== 'button down') session.takeOver()
    release()
    await run
    assert.equal(session.state.phase, 'paused')
    assert.equal(task.approvedFocus, undefined)
    assert.deepEqual(events, expected)
  })
}
