import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { probeQwen } from '../desktop/live/qwen-probe.mjs'
import { qwenConfig, publicQwenConfig } from '../desktop/live/config.mjs'
import { liveOptions, LiveSession, submitLiveProposal } from '../desktop/live/index.mjs'
import { executionSettings } from '../desktop/native-route.mjs'
import { Session } from '../src/session.mjs'
import { LIVE_TOOL_NAME } from '../desktop/live/tools.mjs'
import { classifyQwenUtterance } from '../desktop/live/providers/qwen.mjs'
import { synthesize } from '../desktop/live/streams/synthetic.mjs'

const env = { DASHSCOPE_API_KEY: 'test-only', DASHSCOPE_WORKSPACE_ID: 'ws-123' }
const consoleEndpoint = 'wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime'
const frame = 'data:image/jpeg;base64,YWJj'

test('Qwen requires a destination, validates configuration and keeps keys out of renderer IPC', () => {
  assert.equal(qwenConfig({}), null)
  assert.equal(qwenConfig({ DASHSCOPE_API_KEY: 'test-only' }), null)
  const cfg = qwenConfig({ ...env, LIVE_VIDEO_FPS: '2', LIVE_VIDEO_QUALITY: '500', LIVE_INPUT_MODE: 'invalid' })
  assert.equal(cfg.endpoint, 'wss://ws-123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime')
  assert.equal(cfg.model, 'qwen3.8-omni-flash-realtime')
  assert.equal(cfg.inputMode, 'text')
  assert.equal(cfg.frameIntervalMs, 500)
  assert.equal(cfg.quality, 84)
  assert(!JSON.stringify(publicQwenConfig(cfg)).includes(env.DASHSCOPE_API_KEY))
  assert.throws(() => qwenConfig({ ...env, DASHSCOPE_WORKSPACE_ID: 'other.example/path' }))
  assert.throws(() => qwenConfig({ ...env, QWEN_REALTIME_MODEL: 'other/model' }))
  assert.throws(() => qwenConfig({ DASHSCOPE_API_KEY: 'test', QWEN_REALTIME_URL: 'wss://other.example' }))
  assert.throws(() => liveOptions({ qwenLive: cfg }, { provider: 'qwen', inputMode: 'bad' }))
  assert.equal(qwenConfig({ DASHSCOPE_API_KEY: 'test', QWEN_REALTIME_URL: consoleEndpoint }).endpoint, consoleEndpoint)
  assert.throws(() => qwenConfig({ ...env, QWEN_REALTIME_URL: consoleEndpoint }))
})

test('Qwen setup errors name the failing setting without exposing the key or the rejected value', () => {
  const key = 'sk-secret-marker'
  const workspace = 'workspace-marker'
  const endpointError = 'Qwen Live 实时地址无效或与业务空间冲突'
  const cases = [
    ['invalid workspace ID', { DASHSCOPE_WORKSPACE_ID: workspace + '/path' }, '百炼业务空间 ID 无效'],
    ['invalid endpoint', { QWEN_REALTIME_URL: 'wss://endpoint-marker.example/api-ws/v1/realtime' }, endpointError],
    [
      'workspace and explicit endpoint',
      { DASHSCOPE_WORKSPACE_ID: workspace, QWEN_REALTIME_URL: consoleEndpoint },
      endpointError,
    ],
    ['invalid model ID', { DASHSCOPE_WORKSPACE_ID: workspace, QWEN_REALTIME_MODEL: 'model-marker' }, 'Qwen 实时模型名称无效'],
  ]
  for (const [name, settings, message] of cases)
    assert.throws(
      () => qwenConfig({ DASHSCOPE_API_KEY: key, ...settings }),
      (error) => {
        assert.equal(error.message, message, name)
        for (const value of [key, ...Object.values(settings)]) assert(!error.stack.includes(value), name)
        return true
      },
    )
  const config = qwenConfig({ DASHSCOPE_API_KEY: key, DASHSCOPE_WORKSPACE_ID: workspace })
  assert.equal(config.apiKey, key)
  assert.doesNotMatch(JSON.stringify(publicQwenConfig(config)), /secret/)
})

class Socket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent = []
  constructor(url, { headers }) {
    super()
    assert.equal(headers.Authorization, 'Bearer test-only')
    assert(!url.includes('test-only'))
  }
  send(data) {
    const event = JSON.parse(data)
    this.sent.push(event)
    if (event.type === 'response.create') this.emit('next')
  }
  close() {
    this.readyState = 3
  }
  async deliver(type, fields = {}) {
    this.emit('message', JSON.stringify({ type, ...fields }))
    await tick()
  }
}

async function connect(t, handlers = {}, inputMode = 'text') {
  const errors = []
  const options = liveOptions({ qwenLive: qwenConfig(env) }, { provider: 'qwen', inputMode }, null, () =>
    live.sendFrame(frame, { force: true }),
  )
  const live = new LiveSession(
    { ...options, Socket, tagFrame: (image) => ({ image, scaleY: 1 }) },
    { onError: (message) => errors.push(message), ...handlers },
  )
  t.after(() => live.close())
  const pending = live.connect()
  const socket = live.socket
  socket.emit('open')
  await socket.deliver('session.updated')
  await pending
  const start = async (id, text = 'Click the button') => {
    await live.protocol.submit(text)
    await socket.deliver('response.created', { response: { id } })
  }
  const finish = (id, output) => socket.deliver('response.done', { response: { id, status: 'completed', output } })
  const call = (
    id,
    args = JSON.stringify({
      frameId: live.frameContext?.frameId,
      goal: 'click',
      actions: [{ name: 'click', x: 500, y: 500 }],
    }),
  ) => ({ type: 'function_call', name: LIVE_TOOL_NAME, call_id: id, arguments: args })
  const results = () =>
    socket.sent.filter((e) => e.item?.type === 'function_call_output').map((e) => JSON.parse(e.item.output))
  return { live, socket, start, finish, call, results, errors }
}

test('Live errors identify Qwen, including before a session opens', () => {
  const options = liveOptions({ qwenLive: qwenConfig(env) }, { provider: 'qwen' })
  assert.throws(() => new LiveSession({ ...options, apiKey: '' }), /Qwen Live/)
  const live = new LiveSession(options)
  assert.throws(() => live.setScreenSharing(true), /Qwen Live/)
  assert.throws(() => live.protocol.audio('abc'), /断开/)
})

test('Qwen translates setup, text and screen input, audio and transcript events', async (t) => {
  const audio = [],
    texts = []
  const { live, socket, start, finish } = await connect(t, {
    onAudioChunk: (chunk) => audio.push(chunk),
    onText: (entry) => texts.push(entry.text),
  })
  assert.equal(socket.sent[0].session.tools[0].name, LIVE_TOOL_NAME)
  assert.equal(socket.sent[0].session.tools[0].parameters.type, 'object')
  assert.equal(live.sendFrame(frame), null)
  live.setScreenSharing(true)
  assert.throws(() => live.sendFrame('bad'), /Qwen Live/)
  await start('r')
  assert.deepEqual(
    socket.sent.slice(1).map((e) => e.type),
    [
      'input_audio_buffer.append',
      'input_image_buffer.append',
      'input_audio_buffer.commit',
      'conversation.item.create',
      'response.create',
    ],
  )
  await socket.deliver('response.audio.delta', { response_id: 'r', delta: 'AAAA' })
  await socket.deliver('response.text.done', { response_id: 'r', text: 'hello' })
  assert.equal(audio[0].sampleRate, 24000)
  assert.deepEqual(texts, ['hello'])
  await finish('r', [])
  assert.equal(live.protocol.busy, false)
  live.close()
  assert.throws(() => live.protocol.audio('abc'), /断开/)
})

test('malformed arguments reject one tool only and malformed output leaves the socket usable', async (t) => {
  let proposals = 0
  const { live, start, finish, call, results } = await connect(t, { onProposeActions: () => proposals++ })
  live.setScreenSharing(true)
  await start('first')
  await finish('first', [call('broken', '{')])
  assert.equal(results()[0].reason, 'invalid_actions')
  assert.equal(results()[0].status, 'rejected')
  await start('second')
  await finish('second', {})
  await start('third')
  await finish('third', [])
  assert.equal(proposals, 0)
  assert(live.ready && !live.protocol.busy)
})

test('interrupted and stale response IDs cannot act on the next turn', async (t) => {
  let proposals = 0
  const { live, socket, start, finish, call } = await connect(t, { onProposeActions: () => proposals++ })
  live.setScreenSharing(true)
  await start('old')
  live.interrupt('user_interrupt')
  assert.equal(socket.sent.at(-1).type, 'response.cancel')
  await start('current')
  await finish('old', [call('late')])
  assert.equal(live.protocol.request.id, 'current')
  await finish('current', [])
  assert.equal(proposals, 0)
})

for (const [status, reason] of [
  ['rejected', 'user_rejected'],
  ['cancelled', 'cancelled'],
]) {
  test('intentional ' + status + ' returns a result without an error or retry', async (t) => {
    const { live, start, finish, call, results, errors } = await connect(t, {
      onProposeActions: () => ({ status, reason, executed: false }),
    })
    live.setScreenSharing(true)
    await start('r')
    await finish('r', [call('stop')])
    assert.equal(results()[0].status, status)
    assert.deepEqual(errors, [])
    assert(live.ready && !live.protocol.busy)
  })
}

test('Qwen keeps local execution errors out of tool results', async (t) => {
  const { live, start, finish, call, results } = await connect(t, {
    onProposeActions() {
      throw Error('private window title')
    },
  })
  live.setScreenSharing(true)
  await start('failed')
  await finish('failed', [call('fail')])
  assert.equal(results()[0].status, 'failed')
  assert.doesNotMatch(JSON.stringify(results()), /private window title/)
})

test('Qwen microphone takeover cancels approval and stops the next step after an approved click', async (t) => {
  const clicks = []
  const session = new Session({
    focusToken: () => 'window',
    plan(task) {
      task.observe({ hash: 'screen-' + clicks.length })
      return task.rounds === 1 ? task.live.actions : [{ name: 'done', text: 'OK' }]
    },
    perform: (action) => clicks.push(action.name),
  }, () => {})
  session.config = executionSettings(
    { mode: 'qwen-live', desktop: true, askPolicy: 'turbo' },
    { qwenLive: qwenConfig(env) },
  )
  assert.equal(session.config.askPolicy, 'always')
  t.after(() => session.stop())
  let proposal
  const { live, socket, call, finish, results } = await connect(t, {
    onProposeActions: (entry) => (proposal = submitLiveProposal(session, entry)),
  }, 'microphone')
  live.setMicActive(true)
  live.setScreenSharing(true)
  const speech = new Float32Array(1600).fill(0.1)
  live.pushAudio(speech)
  async function propose(id) {
    live.pushAudio(new Float32Array(12800))
    await tick()
    assert.equal(socket.sent.at(-1).type, 'response.create')
    await socket.deliver('input_audio_buffer.committed', { item_id: id })
    await socket.deliver('conversation.item.input_audio_transcription.completed', { item_id: id, transcript: 'Click the button' })
    await socket.deliver('response.created', { response: { id } })
    await finish(id, [call('call-' + id)])
    assert.equal(session.state.phase, 'review')
    return session.state.id
  }
  const stale = await propose('first')
  live.pushAudio(speech)
  session.review(stale, true)
  await tick()
  assert.deepEqual(clicks, [])
  assert.equal(live.pendingCalls.size, 0)

  const current = await propose('second')
  session.review(current, true)
  await proposal
  await tick()
  assert.deepEqual(clicks, ['click'])
  assert.equal(results().at(-1).status, 'executed')
  // Interruption during the repaint delay must cancel the queued follow-up.
  live.pushAudio(speech)
  await delay(400)
  assert.equal(socket.sent.filter((e) => e.type === 'response.create').length, 2)
  assert.equal(live.protocol.recording, true)
})

test('12 successful interactions stop before requesting a thirteenth response', async (t) => {
  const { live, socket, start, finish, call, results, errors } = await connect(t, {
    onProposeActions: (entry) => ({
      status: 'executed',
      executed: true,
      verified: true,
      executedActions: entry.actions,
    }),
  })
  live.setScreenSharing(true)
  await start('r0')
  for (let i = 0; i < 12; i++) {
    if (i) {
      await new Promise((resolve) => socket.once('next', resolve))
      await socket.deliver('response.created', { response: { id: 'r' + i } })
    }
    await finish('r' + i, [call('call' + i)])
  }
  assert.equal(results().length, 12)
  assert.equal(socket.sent.filter((e) => e.type === 'response.create').length, 12)
  assert.match(errors[0], /上限/)
  assert(!live.protocol.busy)
})

test('synthetic input uses the Windows fallback and passes text only via stdin', async () => {
  const text = '中文 $example'
  const launch = (exe, args, options) => {
    assert.match(exe.replaceAll('\\', '/'), /^C:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe$/)
    assert.equal(options.windowsHide, true)
    assert(!args.join(' ').includes(text))
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    child.stdin.on('data', (chunk) => assert.equal(Buffer.from(chunk.toString(), 'base64').toString(), text))
    setImmediate(() => {
      child.stdout.end(Buffer.from([1, 2]))
      child.emit('close', 0)
    })
    return child
  }
  const runtime = { platform: 'win32', systemRoot: '', launch }
  assert.deepEqual(await synthesize(text, undefined, runtime), Buffer.from([1, 2]))
  assert.throws(() => synthesize('x'.repeat(301), undefined, runtime))
  assert.throws(() => synthesize(text, undefined, { platform: 'linux' }))
})

test('#179: 4-turn flow (Choose Completed -> Wait. What did you just click? -> Use Active instead -> Continue) in text and mic modes', async (t) => {
  const clicks = []
  const texts = []
  const audio = []
  let proposals = 0
  const session = new Session(
    {
      focusToken: () => 'window',
      plan(task) {
        task.observe({ hash: 'screen-' + clicks.length })
        return task.rounds === 1 ? task.live.actions : [{ name: 'done', text: 'OK' }]
      },
      perform(action) {
        clicks.push({ name: action.name, x: action.x, y: action.y })
      },
    },
    () => {},
  )
  session.config = executionSettings(
    { mode: 'qwen-live', desktop: true, askPolicy: 'always' },
    { qwenLive: qwenConfig(env) },
  )
  t.after(() => session.stop())

  let pendingProposal
  const { live, socket, start, finish, call, results } = await connect(t, {
    onAudioChunk: (chunk) => audio.push(chunk),
    onText: (entry) => texts.push(entry.text),
    onProposeActions(entry) {
      proposals++
      pendingProposal = submitLiveProposal(session, entry)
      return pendingProposal
    },
  })
  live.setScreenSharing(true)

  // Turn 1: "Choose Completed." -> model proposes click at (200, 200), interrupted during review.
  await start('r1', 'Choose Completed.')
  const completedCall = call(
    'call-completed',
    JSON.stringify({
      frameId: live.frameContext.frameId,
      goal: 'Choose Completed',
      actions: [{ name: 'click', x: 200, y: 200 }],
    }),
  )
  await finish('r1', [completedCall])
  assert.equal(session.state.phase, 'review')
  assert.equal(proposals, 1)

  // Turn 2: "Wait. What did you just click?" -> supersedes/interrupts Turn 1, enters read-only follow-up.
  // Even if the model tries to emit a fresh function_call with a fresh frameId & new call_id,
  // it MUST be rejected before reaching onProposeActions while voice/text answers still flow.
  await start('r2', 'Wait. What did you just click?')
  assert.equal(results()[0].status, 'cancelled')
  assert.equal(results()[0].uncertain, undefined)
  assert.equal(live.protocol.pausedState()?.active, true)
  assert.equal(live.protocol.pausedState()?.reason, 'followup_question')
  await socket.deliver('response.audio.delta', { response_id: 'r2', delta: 'AAAA' })
  await socket.deliver('response.text.done', { response_id: 'r2', text: 'I paused before clicking Completed.' })
  const blockedCall = call(
    'call-blocked-followup',
    JSON.stringify({
      frameId: live.frameContext.frameId,
      goal: 'Retry Completed during question',
      actions: [{ name: 'click', x: 200, y: 200 }],
    }),
  )
  await finish('r2', [blockedCall])
  assert.equal(proposals, 1, 'follow-up question must never reach onProposeActions')
  assert.deepEqual(clicks, [])
  assert.equal(audio.length, 1)
  assert.deepEqual(texts, ['I paused before clicking Completed.'])
  assert.equal(results().at(-1).status, 'rejected')
  assert.equal(results().at(-1).reason, 'read_only_followup')
  assert.equal(live.seenCallIds.has('call-blocked-followup'), true)
  assert.equal(live.protocol.pausedState()?.active, true)

  // Turn 3: "Use Active instead." -> revision clears read-only hold without auto-resuming.
  await start('r3', 'Use Active instead.')
  assert.equal(live.protocol.pausedState(), null)
  await socket.deliver('response.text.done', { response_id: 'r3', text: 'Understood, I will use Active instead.' })
  await finish('r3', [])
  assert.equal(proposals, 1)
  assert.deepEqual(clicks, [])

  // Turn 4: "Continue." -> fresh frame + new call_id proposes Active (600, 200), approved and executed.
  await start('r4', 'Continue.')
  const activeCall = call(
    'call-active',
    JSON.stringify({
      frameId: live.frameContext.frameId,
      goal: 'Choose Active',
      actions: [{ name: 'click', x: 600, y: 200 }],
    }),
  )
  await finish('r4', [activeCall])
  assert.equal(proposals, 2)
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await pendingProposal
  await tick()
  assert.deepEqual(clicks, [{ name: 'click', x: 600, y: 200 }])
  assert.equal(results().at(-1).status, 'executed')

  // Also verify microphone-mode transcript classification blocks read-only follow-up and allows revision.
  let micProposals = 0
  const mic = await connect(
    t,
    { onProposeActions: () => (++micProposals, { status: 'executed', executed: true, verified: true }) },
    'microphone',
  )
  mic.live.setMicActive(true)
  mic.live.setScreenSharing(true)
  const speech = new Float32Array(1600).fill(0.1)
  const quiet = new Float32Array(12800)

  mic.live.pushAudio(speech)
  mic.live.pushAudio(quiet)
  await tick()
  await mic.socket.deliver('input_audio_buffer.committed', { item_id: 'm1' })
  await mic.socket.deliver('response.created', { response: { id: 'm1' } })
  await mic.socket.deliver('conversation.item.input_audio_transcription.completed', {
    item_id: 'm1',
    transcript: 'Wait. What did you just click?',
  })
  await mic.finish('m1', [mic.call('mic-blocked')])
  assert.equal(micProposals, 0)
  assert.equal(mic.results().at(-1).reason, 'read_only_followup')

  mic.live.pushAudio(speech)
  mic.live.pushAudio(quiet)
  await tick()
  await mic.socket.deliver('input_audio_buffer.committed', { item_id: 'm2' })
  await mic.socket.deliver('response.created', { response: { id: 'm2' } })
  await mic.socket.deliver('conversation.item.input_audio_transcription.completed', {
    item_id: 'm2',
    transcript: 'Use Active instead.',
  })
  await mic.finish('m2', [mic.call('mic-revised')])
  assert.equal(micProposals, 1)
  assert.equal(mic.results().at(-1).status, 'executed')
})

test('#179: interrupts at all 4 timings (playback, review, pre-press revalidatePlan, mid-flight & post-action)', async (t) => {
  const clicks = []
  let revalidateGate = null
  let performGate = null
  let round2Gate = null
  const session = new Session(
    {
      focusToken: () => 'window',
      plan(task) {
        task.observe({ hash: 'screen-' + clicks.length + '-' + task.rounds })
        if (task.rounds === 1) return task.live.actions
        if (round2Gate) {
          round2Gate.entered.resolve()
          return round2Gate.release.promise.then(() => [{ name: 'done', text: 'OK' }])
        }
        return [{ name: 'done', text: 'OK' }]
      },
      async assessAction(a) {
        return a
      },
      recordAction() {},
      async revalidatePlan(_a, _task, signal) {
        if (!revalidateGate) return true
        revalidateGate.entered.resolve()
        await new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason || Error('aborted')), { once: true })
          revalidateGate.release.promise.then(resolve, reject)
        })
        return true
      },
      async perform(action) {
        if (performGate) {
          performGate.entered.resolve()
          await performGate.release.promise
        }
        clicks.push(action.name)
      },
    },
    () => {},
  )
  session.config = {
    ...executionSettings(
      { mode: 'qwen-live', desktop: true, askPolicy: 'always' },
      { qwenLive: qwenConfig(env) },
    ),
    fastDecision: true,
  }
  t.after(() => session.stop())

  const audioStops = []
  let proposalPromise = null
  const { live, socket, start, finish, call, results } = await connect(t, {
    onStopAudio: (reason) => audioStops.push(reason),
    onProposeActions: (entry) => (proposalPromise = submitLiveProposal(session, entry)),
  })
  live.setScreenSharing(true)

  // Timing 1: Interrupt during audio playback -> stops audio, cancels response, marks wasSpeaking.
  await start('t-play', 'Choose Completed.')
  await socket.deliver('response.audio.delta', { response_id: 't-play', delta: 'AAAA' })
  assert.equal(live.speaking, true)
  live.interrupt('user_interrupt')
  assert.equal(live.speaking, false)
  assert.equal(audioStops.at(-1), 'user_interrupt')
  assert.equal(socket.sent.at(-1).type, 'response.cancel')
  assert.equal(live.protocol.pausedState()?.active, true)
  assert.equal(live.protocol.pausedState()?.wasSpeaking, true)
  assert.equal(live.protocol.pausedState()?.uncertain, false)
  assert.deepEqual(clicks, [])

  // Timing 2: Interrupt during pending review -> status: 'cancelled' (NOT 'unknown'), 0 clicks, terminal call_id.
  await start('t-review', 'Choose Completed.')
  await finish('t-review', [call('call-review')])
  assert.equal(session.state.phase, 'review')
  const staleReviewId = session.state.id
  live.interrupt('user_interrupt')
  const reviewOutcome = await proposalPromise
  assert.equal(reviewOutcome.status, 'cancelled')
  assert.equal(results().at(-1).status, 'cancelled')
  assert.equal(results().at(-1).uncertain, undefined)
  assert.equal(live.protocol.pausedState()?.pendingAction, 'click')
  assert.equal(live.protocol.pausedState()?.uncertain, false)
  session.review(staleReviewId, true)
  await tick()
  assert.deepEqual(clicks, [])
  assert.equal(live.seenCallIds.has('call-review'), true)

  // Timing 3: Interrupt at pre-press (revalidatePlan gate) -> status: 'cancelled', 0 obsolete clicks.
  revalidateGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  await start('t-prepress', 'Choose Completed.')
  await finish('t-prepress', [call('call-prepress')])
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await revalidateGate.entered.promise
  live.interrupt('user_interrupt')
  revalidateGate.release.resolve(true)
  const prePressOutcome = await proposalPromise
  await tick()
  revalidateGate = null
  assert.equal(prePressOutcome.status, 'cancelled')
  assert.equal(results().at(-1).status, 'cancelled')
  assert.equal(results().at(-1).uncertain, undefined)
  assert.deepEqual(clicks, [], 'pre-press interruption must produce 0 obsolete clicks')

  // Timing 4a: Interrupt mid-flight during perform (entry.inputStarted === true) -> status: 'unknown', uncertain: true.
  performGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  await start('t-inflight', 'Choose Completed.')
  await finish('t-inflight', [call('call-inflight')])
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await performGate.entered.promise
  live.interrupt('user_interrupt')
  const inFlightOutcome = await proposalPromise
  performGate.release.resolve()
  await tick()
  performGate = null
  assert.equal(inFlightOutcome.status, 'unknown')
  assert.equal(inFlightOutcome.reason, 'interrupted_in_flight')
  assert.equal(inFlightOutcome.uncertain, true)
  assert.equal(results().at(-1).status, 'unknown')
  assert.equal(results().at(-1).reason, 'interrupted_in_flight')
  assert.equal(results().at(-1).uncertain, true)
  assert.equal(live.protocol.pausedState()?.uncertain, true)
  assert.equal(live.protocol.readOnlyHold, true)
  assert.equal(clicks.length, 1)

  // Timing 4b: Interrupt after dispatch (during Round 2 verification) -> status: 'unknown', executed: true, uncertain: true, 0 duplicate clicks.
  round2Gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  await start('retry', 'Continue.')
  await finish('retry', [call('call-retry')])
  assert.equal(results().at(-1).reason, 'read_only_followup')
  assert.equal(live.protocol.pausedState()?.uncertain, true)
  assert.equal(clicks.length, 1)
  await start('t-post', 'Choose Active.')
  await finish('t-post', [call('call-post')])
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await round2Gate.entered.promise
  live.interrupt('user_interrupt')
  const postOutcome = await proposalPromise
  round2Gate.release.resolve()
  await tick()
  round2Gate = null
  assert.equal(postOutcome.status, 'unknown')
  assert.equal(postOutcome.reason, 'interrupted_after_action')
  assert.equal(postOutcome.executed, true)
  assert.equal(postOutcome.uncertain, true)
  assert.equal(results().at(-1).status, 'unknown')
  assert.equal(results().at(-1).reason, 'interrupted_after_action')
  assert.equal(results().at(-1).executed, true)
  assert.equal(results().at(-1).uncertain, true)
  assert.equal(clicks.length, 2, 'must never duplicate dispatched click')
})

test('#179: redacted paused state, utterance classification, and clearPaused without auto-resume', async (t) => {
  assert.equal(classifyQwenUtterance('Wait. What did you just click?').readOnly, true)
  assert.equal(classifyQwenUtterance('Why did you stop?').readOnly, true)
  assert.equal(classifyQwenUtterance('Hmm').unclearIntent, true)
  assert.equal(classifyQwenUtterance('Use Active instead.').kind, 'revise')
  assert.equal(classifyQwenUtterance('Continue.').kind, 'continue')
  assert.equal(classifyQwenUtterance('继续').kind, 'continue')
  assert.equal(classifyQwenUtterance('Can you continue?').readOnly, true)

  const { live, socket, start } = await connect(t)
  live.setScreenSharing(true)
  // Sensitive token in goal must be redacted from pausedState().goal.
  await start('r-secret', 'Type sk-1234567890abcdef1234567890abcdef into box')
  live.interrupt('user_interrupt')
  const paused = live.protocol.pausedState()
  assert.equal(paused.active, true)
  assert.equal(paused.goal, '')
  const beforeCreates = socket.sent.filter((e) => e.type === 'response.create').length
  live.protocol.clearPaused()
  assert.equal(live.protocol.pausedState(), null)
  assert.equal(live.protocol.readOnlyHold, false)
  assert.equal(socket.sent.filter((e) => e.type === 'response.create').length, beforeCreates)
})

test('#223: Stop and screen-share revocation retire the goal so a bare Continue cannot revive it', async (t) => {
  for (const inputMode of ['text', 'microphone']) {
    for (const retire of ['stop', 'revoke']) {
      const key = inputMode + '-' + retire
      const proposals = []
      const { live, socket, start, finish, call, results } = await connect(
        t,
        { onProposeActions: (entry) => proposals.push(entry) },
        inputMode,
      )
      // Speak an utterance in mic mode, or submit text in text mode.
      const say = async (id, transcript) => {
        if (inputMode === 'text') return start(id, transcript)
        live.pushAudio(new Float32Array(1600).fill(0.1))
        live.pushAudio(new Float32Array(12800))
        await tick()
        await socket.deliver('input_audio_buffer.committed', { item_id: id })
        await socket.deliver('response.created', { response: { id } })
        await socket.deliver('conversation.item.input_audio_transcription.completed', { item_id: id, transcript })
      }
      if (inputMode === 'microphone') live.setMicActive(true)
      live.setScreenSharing(true)
      await say('r1-' + key, 'Choose Completed.')
      live.interrupt('user_interrupt')
      if (retire === 'stop') live.dismissPaused()
      else {
        live.setScreenSharing(false)
        live.setScreenSharing(true)
      }
      await say('r2-' + key, 'Continue.')
      await finish('r2-' + key, [call('call-stale-' + key)])
      assert.equal(results().at(-1).reason, 'read_only_followup', key + ': bare Continue must stay read-only')
      assert.equal(proposals.length, 0, 'stale proposal reached the callback after ' + key)
    }
  }
})

test('#179: mandatory human confirmation is preserved for voice sends (messageReview)', async (t) => {
  const clicks = []
  const session = new Session(
    {
      focusToken: () => 'window',
      plan(task) {
        task.observe({ hash: 'mail-' + clicks.length })
        return task.rounds === 1 ? task.live.actions : [{ name: 'done', text: 'Sent' }]
      },
      perform: (action) => clicks.push(action),
    },
    () => {},
  )
  // Even if askPolicy were somehow set to 'turbo', messageReview MUST still force review.
  session.config = { ...session.config, desktop: true, askPolicy: 'turbo' }
  t.after(() => session.stop())

  let proposal
  const { live, start, finish, call, results } = await connect(t, {
    onProposeActions: (entry) => (proposal = submitLiveProposal(session, entry)),
  })
  live.setScreenSharing(true)
  await start('r-send', 'Send the message to Alex')
  const sendCall = call(
    'call-send-1',
    JSON.stringify({
      frameId: live.frameContext.frameId,
      goal: 'Send email to Alex',
      actions: [
        {
          name: 'click',
          x: 700,
          y: 800,
          messageReview: { recipient: 'Alex', text: 'See you at 3pm' },
        },
      ],
    }),
  )
  await finish('r-send', [sendCall])
  assert.equal(session.state.phase, 'review')
  assert.deepEqual(session.state.messageReview, { recipient: 'Alex', text: 'See you at 3pm' })
  assert.deepEqual(clicks, [])

  // Rejecting produces 0 sends.
  session.review(session.state.id, false)
  await proposal
  await tick()
  assert.deepEqual(clicks, [])
  assert.equal(results().at(-1).status, 'rejected')
  assert.equal(results().at(-1).reason, 'user_rejected')

  // Approving a new send proposal executes exactly once.
  await start('r-send-2', 'Send the message to Alex')
  const sendCall2 = call(
    'call-send-2',
    JSON.stringify({
      frameId: live.frameContext.frameId,
      goal: 'Send email to Alex',
      actions: [
        {
          name: 'click',
          x: 700,
          y: 800,
          messageReview: { recipient: 'Alex', text: 'See you at 3pm' },
        },
      ],
    }),
  )
  await finish('r-send-2', [sendCall2])
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await proposal
  await tick()
  assert.equal(clicks.length, 1)
  assert.equal(results().at(-1).status, 'executed')
})

test('#179: screen-share revoke, disconnect, reconnect + late response & duplicate call_id never auto-resume', async (t) => {
  let proposals = 0
  const texts = []
  const { live, socket: sock1, start, finish, call, results } = await connect(t, {
    onText: (entry) => texts.push(entry.text),
    onProposeActions: () => {
      proposals++
      return new Promise(() => {}) // stays pending until cancelled
    },
  })
  live.setScreenSharing(true)
  await start('r1', 'Choose Completed.')
  await finish('r1', [call('call-before-revoke')])
  assert.equal(live.pendingCalls.size, 1)

  // Revoke screen share -> cancels pending call, stays audio-only.
  live.setScreenSharing(false, 'screen_share_stopped')
  assert.equal(live.screenSharing, false)
  assert.equal(live.pendingCalls.size, 0)
  assert.equal(results().at(-1).status, 'cancelled')

  // Audio-only turn stays audio-only: text works, desktop tool call rejected with screen_share_disabled.
  await start('r-audio', 'Click Completed')
  await sock1.deliver('response.text.done', { response_id: 'r-audio', text: 'Screen sharing is off.' })
  await finish('r-audio', [
    call(
      'call-audio-only',
      JSON.stringify({ frameId: '12345678', goal: 'click', actions: [{ name: 'click', x: 500, y: 500 }] }),
    ),
  ])
  assert.equal(live.screenSharing, false)
  assert.deepEqual(texts, ['Screen sharing is off.'])
  assert.equal(proposals, 1)
  assert.equal(results().at(-1).status, 'rejected')
  assert.equal(results().at(-1).reason, 'screen_share_disabled')

  // Reconnect -> zero auto-resume, old socket late response ignored, duplicate call_id rejected, Stop stays effective.
  const reconnecting = live.reconnect()
  const sock2 = live.socket
  assert.notEqual(sock2, sock1)
  sock2.emit('open')
  await sock2.deliver('session.updated')
  await reconnecting
  assert.equal(
    sock2.sent.filter((e) => e.type === 'response.create').length,
    0,
    'reconnect must never auto-resume',
  )
  assert.equal(live.screenSharing, false)

  // Late response on old socket is ignored.
  await sock1.deliver('response.done', {
    response: { id: 'r1', status: 'completed', output: [call('late-old-sock')] },
  })
  assert.equal(proposals, 1)

  // Duplicate call_id from before reconnect is rejected even on fresh turn & screen share.
  live.setScreenSharing(true)
  await live.protocol.submit('Choose Completed.')
  await sock2.deliver('response.created', { response: { id: 'r-reconn' } })
  await sock2.deliver('response.done', {
    response: {
      id: 'r-reconn',
      status: 'completed',
      output: [
        call(
          'call-before-revoke',
          JSON.stringify({
            frameId: live.frameContext.frameId,
            goal: 'Replay old call',
            actions: [{ name: 'click', x: 500, y: 500 }],
          }),
        ),
      ],
    },
  })
  assert.equal(proposals, 1, 'duplicate call_id across reconnect must never dispatch')

  // Stop stays effective.
  live.close('user_stop')
  assert.equal(live.closed, true)
  assert.equal(live.ready, false)
  assert.equal(live.pendingCalls.size, 0)
})

test('#179: records strict event ordering (interruption -> audio stop -> last native input -> fresh proposal)', async (t) => {
  const events = []
  const session = new Session(
    {
      focusToken: () => 'window',
      plan(task) {
        task.observe({ hash: 'ord-' + events.length })
        return task.rounds === 1 ? task.live.actions : [{ name: 'done', text: 'OK' }]
      },
      perform(action) {
        events.push('native_input:' + action.x)
      },
    },
    () => {},
  )
  session.config = executionSettings(
    { mode: 'qwen-live', desktop: true, askPolicy: 'always' },
    { qwenLive: qwenConfig(env) },
  )
  t.after(() => session.stop())

  let proposal
  const { live, socket, start, finish, call } = await connect(t, {
    onStopAudio: () => events.push('audio_stop'),
    onInterrupt: () => events.push('interruption'),
    onProposeActions: (entry) => {
      events.push('proposal:' + entry.callId)
      proposal = submitLiveProposal(session, entry)
      return proposal
    },
  })
  live.setScreenSharing(true)

  // Turn 1: Execute first native input, then model begins speaking and gets interrupted.
  await start('r-ord-1', 'Choose Completed.')
  await finish('r-ord-1', [
    call(
      'c-first',
      JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Choose Completed',
        actions: [{ name: 'click', x: 200, y: 200 }],
      }),
    ),
  ])
  session.review(session.state.id, true)
  await proposal
  await tick()

  // Turn 2: Model starts speaking during next turn -> user interrupts.
  await start('r-ord-2', 'Choose Completed.')
  await socket.deliver('response.audio.delta', { response_id: 'r-ord-2', delta: 'AAAA' })
  events.length = 0 // Focus on the interruption -> audio stop -> no obsolete input -> fresh proposal ordering.
  live.interrupt('user_interrupt')

  // Read-only question must produce zero native input and zero proposals.
  await start('r-ord-q', 'Wait. What did you just click?')
  await finish('r-ord-q', [
    call(
      'c-blocked',
      JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Obsolete click',
        actions: [{ name: 'click', x: 200, y: 200 }],
      }),
    ),
  ])

  // Revision + fresh proposal -> executes revised native input.
  await start('r-ord-rev', 'Use Active instead.')
  await finish('r-ord-rev', [
    call(
      'c-fresh',
      JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Choose Active',
        actions: [{ name: 'click', x: 600, y: 200 }],
      }),
    ),
  ])
  session.review(session.state.id, true)
  await proposal
  await tick()

  assert.deepEqual(events, ['audio_stop', 'interruption', 'proposal:c-fresh', 'native_input:600'])
})

test('Qwen waits for the matching recording before allowing microphone proposals', async (t) => {
  const { live, socket, finish, call, results } = await connect(t, {
    onProposeActions: () => assert.fail('Unattributed speech reached proposal review'),
  }, 'microphone')
  assert.equal(socket.sent[0].session.input_audio_transcription.model, 'qwen3-asr-flash-realtime')
  live.setMicActive(true)
  live.setScreenSharing(true)
  for (const id of ['first', 'second']) {
    live.pushAudio(new Float32Array(1600).fill(0.1))
    live.pushAudio(new Float32Array(12800))
    await tick()
    await socket.deliver('input_audio_buffer.committed', { item_id: id })
    await socket.deliver('response.created', { response: { id } })
    await socket.deliver('conversation.item.input_audio_transcription.completed', {
      item_id: 'first', transcript: id === 'first' ? 'Which one did you click?' : 'Click Save',
    })
    await finish(id, [call('call-' + id)])
    assert.equal(results().at(-1).reason, 'read_only_followup')
  }
})

test('Qwen probe cancels during handshake and never uploads media', async () => {
  let socket
  class ProbeSocket extends Socket {
    constructor(...args) {
      super(...args)
      socket = this
    }
  }
  const controller = new AbortController()
  const pending = probeQwen(qwenConfig(env), { Socket: ProbeSocket, signal: controller.signal })
  socket.emit('open')
  controller.abort()
  assert.equal(await pending, false)
  assert.equal(socket.readyState, 3)
  await socket.deliver('session.updated')
  assert.deepEqual(socket.sent.map((e) => e.type), ['session.update'])
})

test('Qwen voice preview uses the selected voice and returns bounded PCM without any screen or mic input', async () => {
  let socket
  class PreviewSocket extends Socket {
    constructor(...args) {
      super(...args)
      socket = this
    }
  }
  const pending = probeQwen(qwenConfig({ ...env, QWEN_REALTIME_VOICE: 'Mia', LIVE_AUDIO_OUTPUT: 'false' }),
    { preview: true, Socket: PreviewSocket })
  socket.emit('open')
  await socket.deliver('session.updated')
  assert.equal(socket.sent[0].session.voice, 'Mia')
  assert.deepEqual(socket.sent.map((e) => e.type), ['session.update', 'conversation.item.create', 'response.create'])
  await socket.deliver('response.created', { response: { id: 'r1' } })
  await socket.deliver('response.audio.delta', { response_id: 'r1', delta: 'AAAAAA==' })
  await socket.deliver('response.done', { response: { id: 'r1', status: 'completed', output: [] } })
  assert.deepEqual(await pending, { data: 'AAAAAA==', sampleRate: 24000 })
  assert.equal(socket.readyState, 3)
})
