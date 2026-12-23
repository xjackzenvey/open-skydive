import test from 'node:test'
import assert from 'node:assert/strict'
import { VisualStream } from '../desktop/visual-stream.mjs'

const flush = () => new Promise((resolve) => setImmediate(resolve))
const signal = () => new AbortController().signal

function setup(t, capture) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = { clock: 0, focus: 1, allowed: true, calls: [], inFlight: 0, peak: 0 }
  const stream = new VisualStream({
    now: () => state.clock,
    wants: () => state.allowed,
    focus: () => state.focus,
    digest: (value) => 'id:' + value,
    async capture(signal, compact) {
      state.calls.push({ signal, compact, at: state.clock })
      state.peak = Math.max(state.peak, ++state.inFlight)
      try {
        return await capture(state)
      } finally {
        state.inFlight--
      }
    },
  })
  t.after(() => stream.stop())
  async function advance(ms) {
    state.clock += ms
    t.mock.timers.tick(ms)
    await flush()
  }
  return { state, stream, advance }
}

test('one local slot backs off on a static screen and accelerates when it changes', async (t) => {
  const { state, stream, advance } = setup(t, (s) => (s.calls.length < 6 ? 'A' : 'B'))
  stream.start('turn', true)
  stream.start('turn', true)
  await flush()
  assert.equal(stream.active, true)
  assert.deepEqual(stream.peek(), {
    frame: 'A',
    hash: 'id:A',
    startedAt: 0,
    completedAt: 0,
    focus: 1,
    generation: 1,
  })
  for (const step of [100, 200, 400, 800, 800, 100]) {
    const before = state.calls.length
    await advance(step - 1)
    assert.equal(state.calls.length, before)
    await advance(1)
    assert.equal(state.calls.length, before + 1)
  }
  assert.equal(stream.peek().frame, 'B')
  assert.ok(state.calls.every((call) => call.compact))
  assert.equal(state.peak, 1)
})

test('an explicit post-click read rejects pre-click captures, including in-flight frames', async (t) => {
  const hold = Promise.withResolvers()
  const { stream, state } = setup(t, (s) => (s.calls.length === 1 ? hold.promise : 'after'))
  stream.start('turn')
  state.clock = 10
  const readers = [stream.read(signal(), { after: 10 }), stream.read(signal(), { after: 10 })]
  state.clock = 45
  hold.resolve('before')
  assert.deepEqual(await Promise.all(readers), ['after', 'after'])
  assert.equal(state.peak, 1)
  assert.equal(state.calls.length, 2)
  assert.equal(stream.peek().startedAt, 45)
  assert.equal(stream.peek().completedAt, 45)
  state.clock += 121
  assert.equal(stream.peek(), null)
  assert.equal(await stream.read(signal()), 'after')
  assert.equal(state.calls.length, 3)
})

test('readers cancel independently; invalidation retries on the same owner without overlapping captures', async (t) => {
  const hold = Promise.withResolvers()
  const { stream, state } = setup(t, (s) => (s.calls.length === 1 ? hold.promise : 'fresh'))
  stream.start('turn')
  const reader = new AbortController()
  const stale = stream.read(reader.signal)
  const pending = stream.read(signal())
  reader.abort()
  await assert.rejects(stale, { name: 'AbortError' })
  assert.ok(!state.calls[0].signal.aborted)
  stream.invalidate()
  assert.ok(state.calls[0].signal.aborted)
  assert.equal(stream.peek(), null)
  hold.resolve('old')
  assert.equal(await pending, 'fresh')
  assert.equal(stream.peek().generation, 2)
  assert.equal(state.calls.length, 2)
  assert.equal(state.peak, 1)
})

test('an approval pause clears all data even when a cancelled compositor finishes late', async (t) => {
  const hold = Promise.withResolvers()
  const { stream, state, advance } = setup(t, (s) => (s.calls.length === 1 ? hold.promise : 'new'))
  stream.start('turn')
  const pending = stream.read(signal())
  state.allowed = false
  assert.equal(stream.peek(), null)
  assert.equal(stream.active, false)
  await assert.rejects(pending, { name: 'AbortError' })
  hold.resolve('private')
  await advance(5000)
  assert.equal(state.calls.length, 1)
  state.allowed = true
  await assert.rejects(stream.read(signal()), { name: 'AbortError' })
  stream.start('turn')
  assert.equal(await stream.read(signal()), 'new')
  stream.stop()
  assert.equal(stream.peek(), null)
  await advance(5000)
  assert.equal(state.calls.length, 2)
})

test('new owners cannot take a frame or reader from a previous generation', async (t) => {
  const hold = Promise.withResolvers()
  const { stream, state } = setup(t, (s) => (s.calls.length === 1 ? hold.promise : 'next'))
  stream.start('first')
  const prior = stream.read(signal())
  stream.start('second', true)
  await assert.rejects(prior, { name: 'AbortError' })
  assert.equal(state.calls.length, 1)
  hold.resolve('stale')
  assert.equal(await stream.read(signal()), 'next')
  assert.equal(state.peak, 1)
  assert.equal(state.calls[1].compact, true)
})

test('a focus change during capture discards the sample, and an observed switch evicts the slot', async (t) => {
  const hold = Promise.withResolvers()
  const { stream, state } = setup(t, (s) => (s.calls.length === 1 ? hold.promise : 'window 2'))
  stream.start('turn')
  const read = stream.read(signal())
  state.focus = 2
  hold.resolve('window 1')
  assert.equal(await read, 'window 2')
  assert.equal(stream.peek().focus, 2)
  state.focus = 3
  assert.equal(stream.peek(), null)
  state.focus = 2
  assert.equal(stream.peek(), null)
})

test('slow capture cannot freshen an expired frame or spin on demand', async (t) => {
  const { stream, state } = setup(t, (s) => {
    s.clock += 300
    return 'delayed'
  })
  stream.start('turn')
  await assert.rejects(stream.read(signal()), /已过期/)
  assert.equal(stream.peek(), null)
  assert.equal(state.calls.length, 2)
})

test('post-input consumers avoid one obsolete acquisition without weakening the timestamp barrier', async (t) => {
  // Simulate a 36 ms compositor and a 1 ms gap between driver completion
  // and the session timestamp. Use the real stream for both schedules.
  let release
  const { stream, state } = setup(t, (s) => {
    if (s.calls.length === 1) return 'initial'
    const capturedAt = s.clock
    return new Promise((resolve) => {
      release = () => resolve(String(capturedAt))
    })
  })
  stream.start('turn')
  await flush()
  async function measure(eager) {
    const count = state.calls.length
    stream.invalidate()
    assert.equal(stream.peek(), null)
    if (eager) stream.prime() // previous eager start inside perform()
    const after = ++state.clock
    let result
    const pending = stream.read(signal(), { after, maxAge: 360 }).then((frame) => {
      assert.ok(Number(frame) >= after)
      result = { captures: state.calls.length - count, elapsed: state.clock - after }
    })
    for (let i = 0; i < 2 && release; i++) {
      state.clock = state.calls.at(-1).at + 36
      release()
      release = null
      await flush()
    }
    assert.ok(result)
    await pending
    return result
  }
  assert.deepEqual(await measure(true), { captures: 2, elapsed: 71 })
  assert.deepEqual(await measure(false), { captures: 1, elapsed: 36 })
  assert.equal(state.peak, 1)
})

test('unclaimed input refreshes next tick and a review transition cancels that refresh', async (t) => {
  const { stream, state, advance } = setup(t, (s) => String(s.clock))
  stream.start('turn')
  await flush()
  stream.invalidate()
  assert.equal(state.calls.length, 1)
  await advance(1)
  assert.equal(state.calls.length, 2)
  assert.equal(stream.peek().startedAt, 1)
  stream.invalidate()
  state.allowed = false
  await advance(1)
  stream.prime()
  assert.equal(stream.active, false)
  assert.equal(state.calls.length, 2)
})

test('a spoken target wakes idle backoff and all hints and readers share one frame', async (t) => {
  const pending = Promise.withResolvers()
  const { stream, state, advance } = setup(t, (s) => (s.calls.length <= 4 ? 'same' : pending.promise))
  stream.start('turn')
  await flush()
  for (const ms of [100, 200, 400, 111]) await advance(ms)
  assert.equal(state.calls.length, 4)
  stream.prime()
  stream.prime()
  assert.equal(state.calls.length, 5)
  const read = stream.read(signal(), { maxAge: 110 })
  await advance(35)
  pending.resolve('new')
  assert.equal(await read, 'new')
  stream.prime()
  assert.equal(state.calls.length, 5)
  assert.equal(state.peak, 1)
  await advance(100)
  assert.equal(state.calls.length, 6)
})

test('slow compositor capture succeeds with slowMaxAge while keeping post-input, staleness, and upper bounds', async (t) => {
  let captureMs = 450
  const { stream, state, advance } = setup(t, (s) => {
    const started = s.clock
    s.clock += captureMs
    return `frame@${started}`
  })
  stream.start('turn')
  assert.equal(await stream.read(signal(), { maxAge: 110, slowMaxAge: 3000 }), 'frame@0')
  assert.equal(state.calls.length, 1)

  // Polling backs off to at least capture duration instead of re-capturing every 100 ms.
  await advance(200)
  assert.equal(state.calls.length, 1)
  // After maxAge past completion, the cached slow frame is stale and must be refreshed.
  assert.equal(stream.peek({ maxAge: 110, slowMaxAge: 3000 }), null)

  // Post-input barrier still requires a capture started at or after `after`.
  const after = state.clock
  assert.equal(await stream.read(signal(), { after, maxAge: 360, slowMaxAge: 3000 }), `frame@${after}`)
  assert.equal(state.calls.length, 2)

  // A fast capture that sat idle past maxAge is still rejected even with slowMaxAge set.
  captureMs = 30
  stream.invalidate()
  const fastAfter = state.clock
  assert.equal(await stream.read(signal(), { after: fastAfter, maxAge: 110, slowMaxAge: 3000 }), `frame@${fastAfter}`)
  state.clock += 200
  assert.equal(stream.peek({ maxAge: 110, slowMaxAge: 3000 }), null)

  // Captures exceeding slowMaxAge still fail boundedly.
  captureMs = 3500
  stream.invalidate()
  await assert.rejects(stream.read(signal(), { after: state.clock, maxAge: 110, slowMaxAge: 3000 }), /已过期/)
})
