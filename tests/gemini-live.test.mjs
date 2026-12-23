import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { deflateSync, inflateSync } from 'node:zlib'
import { Session, defaults } from '../src/session.mjs'
import { StalePlan } from '../src/planning-turn.mjs'
import { lowRiskClick } from '../src/actions.mjs'
import { AudioCoordinator } from '../desktop/duplex.mjs'
import { loadConfig, modelMenu } from '../desktop/config.mjs'
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  GEMINI_LIVE_ORIGIN,
  GeminiLiveSession,
  LIVE_INPUT_SAMPLE_RATE,
  LIVE_TOOL_NAME,
  float32ToPcm16Base64,
  isSingleLiveInteraction,
  submitLiveProposal,
} from '../desktop/gemini-live.mjs'
import { tagLiveFrame } from '../desktop/landmarks.mjs'
import { LiveAudioPlayer, decodePcm16Base64 } from '../ui/live-audio.mjs'

const SAMPLE_JPEG = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-frame-data-1').toString('base64')
const SAMPLE_JPEG_2 = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-frame-data-2').toString('base64')

const tagFrame = (image) => ({ image, scaleY: 1 })

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payloadBuf])
}

async function createMockWsServer() {
  const server = createServer()
  const connections = []
  const waiters = []

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    )

    const conn = {
      url: req.url,
      headers: { ...req.headers },
      socket,
      received: [],
      msgWaiters: [],
      closed: false,
      sendJson(obj) {
        if (this.closed) return
        socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')))
      },
      drop() {
        this.closed = true
        socket.destroy()
      },
      close() {
        if (this.closed) return
        this.closed = true
        socket.write(encodeWsFrame(0x8, Buffer.alloc(0)))
        socket.end()
      },
      waitForMessage(predicate, timeoutMs = 3000) {
        const existing = this.received.find(predicate)
        if (existing) return Promise.resolve(existing)
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Timed out waiting for WS message')), timeoutMs)
          this.msgWaiters.push({
            predicate,
            resolve(msg) {
              clearTimeout(timer)
              resolve(msg)
            },
          })
        })
      },
    }

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          offset = 10
        }
        const maskBytes = masked ? 4 : 0
        if (buf.length < offset + maskBytes + len) return
        const mask = masked ? buf.subarray(offset, offset + 4) : null
        const raw = Buffer.from(buf.subarray(offset + maskBytes, offset + maskBytes + len))
        buf = buf.subarray(offset + maskBytes + len)
        if (mask) {
          for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3]
        }
        if (opcode === 0x8) {
          conn.closed = true
          socket.end()
          return
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, raw))
          continue
        }
        if (opcode === 0x1) {
          const parsed = JSON.parse(raw.toString('utf8'))
          conn.received.push(parsed)
          for (let i = conn.msgWaiters.length - 1; i >= 0; i--) {
            if (conn.msgWaiters[i].predicate(parsed)) {
              const w = conn.msgWaiters.splice(i, 1)[0]
              w.resolve(parsed)
            }
          }
        }
      }
    })
    socket.on('close', () => {
      conn.closed = true
    })

    connections.push(conn)
    while (waiters.length) waiters.shift()(conn)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    endpoint: `ws://127.0.0.1:${port}/bidi`,
    connections,
    nextConnection(index = connections.length) {
      if (connections[index]) return Promise.resolve(connections[index])
      return new Promise((resolve) => {
        const check = (conn) => {
          if (connections.length > index) resolve(connections[index])
          else waiters.push(check)
        }
        waiters.push(check)
      })
    },
    async close() {
      for (const c of connections) c.drop()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function createFakeAudioContext() {
  const created = []
  class FakeAudioContext {
    constructor({ sampleRate }) {
      this.sampleRate = sampleRate
      this.currentTime = 0
      this.state = 'running'
      this.destination = { kind: 'destination' }
      this.sources = []
      this.closed = false
      created.push(this)
    }
    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length)
      return {
        channels,
        length,
        sampleRate,
        copyToChannel(src) {
          data.set(src)
        },
        getChannelData() {
          return data
        },
      }
    }
    createBufferSource() {
      const src = {
        buffer: null,
        startedAt: null,
        stopped: false,
        disconnected: false,
        onended: null,
        connect() {},
        disconnect() {
          this.disconnected = true
        },
        start(when) {
          this.startedAt = when
        },
        stop() {
          this.stopped = true
        },
      }
      this.sources.push(src)
      return src
    }
    close() {
      this.closed = true
      return Promise.resolve()
    }
  }
  return { FakeAudioContext, created }
}

async function waitUntil(fn, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw Error('Timed out waiting for condition')
}

test('GeminiLiveSession handshake, 16kHz PCM uplink, opt-in screen share, and 24kHz audio downlink', async () => {
  const mock = await createMockWsServer()
  const { FakeAudioContext, created } = createFakeAudioContext()
  const audio = new AudioCoordinator()
  const player = new LiveAudioPlayer(FakeAudioContext)
  const receivedChunks = []
  const transcripts = []

  try {
    const connPromise = mock.nextConnection(0)
    const live = new GeminiLiveSession(
      { apiKey: 'test-gemini-secret-key', tagFrame, endpoint: mock.endpoint },
      {
        onAudioChunk(chunk) {
          receivedChunks.push(chunk)
          audio.claimOutput({ id: 'gemini-live-audio', stop: () => player.stop() })
          player.enqueue(chunk)
        },
        onStopAudio() {
          audio.stopOutput('live-stop')
        },
        onTranscript(entry) {
          transcripts.push(entry)
        },
      },
    )

    const readyPromise = live.connect()
    const conn = await connPromise

    // API key sent via header only, never in URL query string.
    assert.equal(conn.headers['x-goog-api-key'], 'test-gemini-secret-key')
    assert.equal(conn.url.includes('test-gemini-secret-key'), false)

    const setupMsg = await conn.waitForMessage((m) => Boolean(m.setup))
    assert.equal(setupMsg.setup.model, 'models/' + DEFAULT_GEMINI_LIVE_MODEL)
    assert.deepEqual(setupMsg.setup.generationConfig.responseModalities, ['AUDIO'])
    assert.equal(setupMsg.setup.tools[0].functionDeclarations[0].name, LIVE_TOOL_NAME)

    conn.sendJson({ setupComplete: {} })
    const status = await readyPromise
    assert.equal(status.ready, true)
    assert.equal(status.screenSharing, false)

    // Screen sharing is OFF by default; sendFrame must NOT transmit anything.
    assert.equal(live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true }), null)
    assert.equal(conn.received.some((m) => m.realtimeInput?.video), false)

    // 16kHz PCM uplink.
    live.setMicActive(true)
    const pcm = new Float32Array([0, 0.5, -0.5, 1, -1])
    assert.equal(live.pushAudio(pcm), true)
    const audioMsg = await conn.waitForMessage((m) => Boolean(m.realtimeInput?.audio))
    assert.equal(audioMsg.realtimeInput.audio.mimeType, `audio/pcm;rate=${LIVE_INPUT_SAMPLE_RATE}`)
    assert.equal(audioMsg.realtimeInput.audio.data, float32ToPcm16Base64(pcm))

    // Separate opt-in screen share enables video frame sending.
    live.setScreenSharing(true)
    const frameCtx = live.sendFrame(SAMPLE_JPEG, { displayId: 1, regionKey: '1:0,0,800x600', reliable: true })
    assert.ok(frameCtx?.frameId)
    const videoMsg = await conn.waitForMessage((m) => Boolean(m.realtimeInput?.video))
    assert.equal(videoMsg.realtimeInput.video.mimeType, 'image/jpeg')

    // Downlink 24kHz audio playback & transcripts.
    const outPcm = Buffer.alloc(8)
    outPcm.writeInt16LE(16384, 0)
    outPcm.writeInt16LE(-16384, 2)
    outPcm.writeInt16LE(8192, 4)
    outPcm.writeInt16LE(-8192, 6)
    conn.sendJson({
      serverContent: {
        outputTranscription: { text: '好的，我看到了屏幕。' },
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: outPcm.toString('base64'),
              },
            },
          ],
        },
      },
    })

    await waitUntil(() => receivedChunks.length === 1)
    assert.equal(receivedChunks[0].sampleRate, 24000)
    assert.equal(player.playing, true)
    assert.equal(created[0].sampleRate, 24000)
    assert.equal(created[0].sources.length, 1)
    assert.equal(transcripts[0].text, '好的，我看到了屏幕。')
    assert.equal(decodePcm16Base64(outPcm.toString('base64')).length, 4)

    live.close()
    assert.equal(player.playing, false)
    assert.equal(created[0].sources[0].stopped, true)
  } finally {
    await mock.close()
  }
})

test('blocks all desktop input when screen sharing is off or frame binding is unreliable, while allowing visible annotations', async () => {
  const mock = await createMockWsServer()
  const proposed = []

  try {
    const connPromise = mock.nextConnection(0)
    const live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onProposeActions(entry) {
          proposed.push(entry)
          return { status: 'executed', reason: 'ok', executed: true, verified: true, executedActions: entry.actions }
        },
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready

    // 1. Screen share OFF -> click MUST be rejected, zero dispatches.
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-no-screen',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Submit', actions: [{ name: 'click', x: 500, y: 500 }] },
          },
        ],
      },
    })
    const resp1 = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-no-screen'),
    )
    assert.equal(resp1.toolResponse.functionResponses[0].response.status, 'rejected')
    assert.equal(resp1.toolResponse.functionResponses[0].response.reason, 'screen_share_disabled')
    assert.equal(resp1.toolResponse.functionResponses[0].response.executed, false)
    assert.equal(proposed.length, 0)

    // 2. Screen share ON, but unreliable frame -> desktop click blocked, mark annotation allowed!
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: false, force: true })

    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-unreliable-click',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Save', actions: [{ name: 'click', x: 400, y: 300 }] },
          },
        ],
      },
    })
    const resp2 = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-unreliable-click'),
    )
    assert.equal(resp2.toolResponse.functionResponses[0].response.status, 'rejected')
    assert.equal(resp2.toolResponse.functionResponses[0].response.reason, 'frame_binding_unavailable')
    assert.equal(proposed.length, 0)

    // Visible-only annotation (mark) is allowed even when real input is disabled.
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-mark-only',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Circle Save', actions: [{ name: 'mark', x: 400, y: 300, label: 'Save' }] },
          },
        ],
      },
    })
    const resp3 = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-mark-only'),
    )
    assert.equal(resp3.toolResponse.functionResponses[0].response.status, 'executed')
    assert.equal(proposed.length, 1)
    assert.equal(proposed[0].hasInput, false)

    // 3. Reliable frame, but mismatched frameId in tool call -> rejected!
    live.sendFrame(SAMPLE_JPEG_2, { displayId: 1, reliable: true, force: true })
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-wrong-frame',
            name: LIVE_TOOL_NAME,
            args: {
              goal: 'Click stale',
              frameId: 'f-stale-old',
              actions: [{ name: 'click', x: 400, y: 300 }],
            },
          },
        ],
      },
    })
    const resp4 = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-wrong-frame'),
    )
    assert.equal(resp4.toolResponse.functionResponses[0].response.status, 'rejected')
    assert.equal(resp4.toolResponse.functionResponses[0].response.reason, 'frame_binding_unavailable')
    assert.equal(proposed.length, 1)

    live.close()
  } finally {
    await mock.close()
  }
})

test('Live actions flow through Session model planning (!task.local), dual-brain review, assessAction and honest outcomes without calling submitActions()', async () => {
  const mock = await createMockWsServer()
  let frameSeq = 1
  let currentFocus = 'app-1'
  let reviewerOutcome = 'ok'
  let screenChangesAfterPerform = true
  let performCount = 0
  let assessCount = 0
  let reviewCount = 0
  let revalidateCount = 0
  const states = []
  let live

  const host = {
    focusToken: () => currentFocus,
    async plan(task, signal) {
      signal.throwIfAborted()
      assert.ok(task.live, 'host.plan should receive live proposal')
      assert.equal(session.task.local, false, 'Live task MUST have task.local === false for dual-brain verification')
      if (task.rounds === 1) {
        task.observe({ hash: 'frame-' + frameSeq })
        task.recordEvidence({ id: frameSeq })
        task.setReviewer(async (click, sig) => {
          sig.throwIfAborted()
          reviewCount++
          if (reviewerOutcome === 'veto') throw Error('两次定位不一致，已取消点击')
        })
        return task.live.actions.map((a) => ({ ...a }))
      }
      if (screenChangesAfterPerform) frameSeq++
      task.observe({ hash: 'frame-' + frameSeq })
      return [{ name: 'done', text: '已完成实时语音操作' }]
    },
    async assessAction(a) {
      assessCount++
      a[lowRiskClick] = true
      return a
    },
    async revalidatePlan() {
      revalidateCount++
      return true
    },
    recordAction() {},
    async perform(_a, _cfg, signal, assertFocus) {
      signal.throwIfAborted()
      assertFocus?.()
      performCount++
    },
  }

  const session = new Session(host, (s) => states.push(s), { countdownMs: 0 })
  session.config = {
    ...defaults,
    desktop: true,
    mode: 'vision',
    brain: 'dual',
    fastDecision: true,
    countdown: false,
  }

  let submitActionsCalls = 0
  const origSubmitActions = session.submitActions.bind(session)
  session.submitActions = (...args) => {
    submitActionsCalls++
    return origSubmitActions(...args)
  }

  try {
    const connPromise = mock.nextConnection(0)
    live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onProposeActions: (entry) => submitLiveProposal(session, entry),
      },
    )

    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // Case A: Dual-brain agrees + user approves + screen updates -> executed: true!
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-approve',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click OK', actions: [{ name: 'click', x: 500, y: 400 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    const respA = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-approve'),
    )
    assert.equal(respA.toolResponse.functionResponses[0].response.status, 'executed')
    assert.equal(respA.toolResponse.functionResponses[0].response.executed, true)
    assert.equal(respA.toolResponse.functionResponses[0].response.verified, true)
    assert.equal(submitActionsCalls, 0)
    assert.equal(assessCount, 1)
    assert.equal(reviewCount, 1)
    assert.equal(revalidateCount, 1)
    assert.equal(performCount, 1)

    // Case B: User rejects approval -> zero dispatch + honest user_rejected!
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-reject',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Delete', actions: [{ name: 'click', x: 200, y: 200 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, false)
    const respB = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-reject'),
    )
    assert.equal(respB.toolResponse.functionResponses[0].response.status, 'rejected')
    assert.equal(respB.toolResponse.functionResponses[0].response.reason, 'user_rejected')
    assert.equal(respB.toolResponse.functionResponses[0].response.executed, false)
    assert.equal(performCount, 1)

    // Case C: Dual-brain reviewer vetoes -> zero dispatch + honest verification_failed!
    reviewerOutcome = 'veto'
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-veto',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Settings', actions: [{ name: 'click', x: 300, y: 300 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review' || conn.received.some((m) => m.toolResponse?.functionResponses?.some((r) => r.id === 'call-veto')))
    if (session.state.phase === 'review') session.review(session.state.id, true)
    const respC = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-veto'),
    )
    assert.equal(respC.toolResponse.functionResponses[0].response.status, 'failed')
    assert.equal(respC.toolResponse.functionResponses[0].response.reason, 'verification_failed')
    assert.equal(respC.toolResponse.functionResponses[0].response.executed, false)
    assert.equal(performCount, 1)
    reviewerOutcome = 'ok'

    // Case D: Focus lost before approval -> zero dispatch + honest focus_lost!
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-focus-lost',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Next', actions: [{ name: 'click', x: 600, y: 400 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    currentFocus = 'other-app'
    session.review(session.state.id, true)
    const respD = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-focus-lost'),
    )
    assert.equal(respD.toolResponse.functionResponses[0].response.status, 'failed')
    assert.equal(respD.toolResponse.functionResponses[0].response.reason, 'focus_lost')
    assert.equal(respD.toolResponse.functionResponses[0].response.executed, false)
    assert.equal(performCount, 1)

    // Case E: Performed, but no visible screen change -> honest unknown / no_visible_change!
    screenChangesAfterPerform = false
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-no-change',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Static', actions: [{ name: 'click', x: 700, y: 400 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    const respE = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-no-change'),
    )
    assert.equal(respE.toolResponse.functionResponses[0].response.status, 'unknown')
    assert.equal(respE.toolResponse.functionResponses[0].response.reason, 'no_visible_change')
    assert.equal(respE.toolResponse.functionResponses[0].response.uncertain, true)
    assert.equal(performCount, 2)
    assert.equal(submitActionsCalls, 0)

    live.close()
  } finally {
    await mock.close()
  }
})

test('out-of-order turnId, duplicate tool calls, late returns, and toolCallCancellation never double-dispatch or forge success', async () => {
  const mock = await createMockWsServer()
  let proposeCalls = 0
  const resolvers = new Map()

  try {
    const connPromise = mock.nextConnection(0)
    const live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onProposeActions(entry) {
          proposeCalls++
          return new Promise((resolve) => {
            resolvers.set(entry.callId, resolve)
          })
        },
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // 1. Out-of-order stale turnId -> discarded immediately, zero dispatch.
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-stale-turn',
            name: LIVE_TOOL_NAME,
            args: { turnId: 't-old-999', goal: 'Old', actions: [{ name: 'click', x: 100, y: 100 }] },
          },
        ],
      },
    })
    const staleResp = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-stale-turn'),
    )
    assert.equal(staleResp.toolResponse.functionResponses[0].response.status, 'cancelled')
    assert.equal(staleResp.toolResponse.functionResponses[0].response.reason, 'stale_turn')
    assert.equal(proposeCalls, 0)

    // 2. Duplicate tool call ID -> dispatched AT MOST ONCE.
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-dup',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click once', actions: [{ name: 'click', x: 150, y: 150 }] },
          },
        ],
      },
    })
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-dup',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click once', actions: [{ name: 'click', x: 150, y: 150 }] },
          },
        ],
      },
    })
    await waitUntil(() => proposeCalls === 1)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(proposeCalls, 1)

    // 3. Server cancels the in-flight toolCall via toolCallCancellation -> aborted, late resolve dropped!
    conn.sendJson({ toolCallCancellation: { ids: ['call-dup'] } })
    await waitUntil(() => live.pendingCalls.size === 0)
    const countBeforeLate = conn.received.length
    // Simulate a late return from the cancelled proposal claiming executed: true.
    resolvers.get('call-dup')({ status: 'executed', executed: true, verified: true })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(conn.received.length, countBeforeLate, 'Late return after cancellation must be dropped')

    live.close()
  } finally {
    await mock.close()
  }
})

async function finishTurn(live, conn) {
  const turn = live.turnId
  conn.sendJson({ serverContent: { turnComplete: true } })
  await waitUntil(() => live.turnId !== turn)
}

async function serverInterrupt(live, conn) {
  const turn = live.turnId
  conn.sendJson({ serverContent: { interrupted: true } })
  await waitUntil(() => live.turnId !== turn)
}

async function reviewedSession(t) {
  const proposals = []
  const wire = await followUpSession(t, {
    onProposeActions({ callId }) {
      proposals.push(callId)
      return { status: 'rejected', reason: 'mock_review' }
    },
  })
  return { ...wire, proposals }
}

async function followUpSession(t, handlers) {
  const mock = await createMockWsServer()
  t.after(() => mock.close())
  const live = new GeminiLiveSession({ apiKey: 'mock', tagFrame, endpoint: mock.endpoint }, handlers)
  t.after(() => live.close())
  const connection = mock.nextConnection(0)
  const ready = live.connect()
  const conn = await connection
  await conn.waitForMessage((m) => m.setup)
  conn.sendJson({ setupComplete: {} })
  await ready
  const speak = (text, finished, startOffset, endOffset) => conn.sendJson({
    serverContent: { inputTranscription: { text, finished, startOffset, endOffset } },
  })
  const activity = (audioOffset, type = 'ACTIVITY_START') => conn.sendJson({
    voiceActivity: { type, audioOffset },
  })
  const send = (id, args) => conn.sendJson({ toolCall: { functionCalls: [{ id, name: LIVE_TOOL_NAME, args }] } })
  const result = async (id) => {
    const reply = await conn.waitForMessage((m) => m.toolResponse?.functionResponses[0].id === id)
    return reply.toolResponse.functionResponses[0].response
  }
  live.setScreenSharing(true)
  const click = (id) => {
    const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
    const revised = ['new', 'correction', 'complete'].includes(id)
    const goal = id === 'new' ? 'Click Save' : revised ? 'Use Active' : 'Choose Completed'
    send(id, { frameId, goal, actions: [{ name: 'click', x: revised ? 700 : 200, y: 500 }] })
  }
  return { live, conn, speak, activity, click, result }
}

test('Gemini cannot start the next queued proposal after a synchronous interruption', async (t) => {
  const proposals = []
  const { live, conn } = await followUpSession(t, {
    onProposeActions(entry) {
      proposals.push(entry.callId)
      if (entry.callId === 'first') live.interrupt('barge_in')
      return { status: 'executed', executed: true, verified: true }
    },
  })
  const { frameId } = live.sendFrame(SAMPLE_JPEG)
  const args = { frameId, goal: 'Click Save', actions: [{ name: 'click', x: 20, y: 20 }] }
  const functionCalls = ['first', 'queued'].map((id) => ({ id, name: LIVE_TOOL_NAME, args }))
  conn.sendJson({ toolCall: { functionCalls } })
  const reply = await conn.waitForMessage((m) => m.toolResponse)
  assert.deepEqual(reply.toolResponse.functionResponses.map(({ id, response }) => [id, response.status]),
    [['first', 'cancelled'], ['queued', 'cancelled']])
  assert.deepEqual(proposals, ['first'])
  assert.equal(live.pendingCalls.size, 0)
})

test('Gemini classifies completed speech without requiring an interruption or a finished flag', async (t) => {
  const { live, conn, speak, click, result, proposals } = await reviewedSession(t)
  speak('你刚才点了什么？')
  click('direct')
  assert.equal((await result('direct')).reason, 'read_only_follow_up')
  await finishTurn(live, conn)
  speak('Use Active instead.')
  click('correction')
  assert.equal((await result('correction')).reason, 'mock_review')

  await finishTurn(live, conn)
  conn.sendJson({ serverContent: { interimInputTranscription: { text: 'Okay' } } })
  click('interim')
  assert.equal((await result('interim')).reason, 'read_only_follow_up')
  speak('Wait', false)
  click('partial')
  assert.equal((await result('partial')).reason, 'read_only_follow_up')
  speak('Wait, use Active instead.', true)
  conn.sendJson({ serverContent: { interimInputTranscription: { text: '   ' } } })
  click('complete')
  assert.equal((await result('complete')).reason, 'mock_review')
  assert.deepEqual(proposals, ['correction', 'complete'])
})

test('Gemini distinguishes polite first commands from spoken questions without punctuation', async (t) => {
  const proposals = []
  const { live, conn, speak, click, result } = await followUpSession(t, {
    onProposeActions({ goal }) {
      proposals.push(goal)
      return { status: 'rejected', reason: 'mock_review' }
    },
  })
  speak('Can you click Save?')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  await finishTurn(live, conn)
  speak('Which button did you just click')
  click('question')
  assert.equal((await result('question')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, ['Click Save'])
})

test('an idle Gemini interruption waits for speech without requiring a server acknowledgement', async (t) => {
  const { live, conn, speak, click, result, proposals } = await reviewedSession(t)
  live.interrupt('superseded')
  click('early')
  assert.equal((await result('early')).reason, 'read_only_follow_up')
  speak('Click Save.')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')

  speak('What happened?')
  click('question')
  assert.equal((await result('question')).reason, 'read_only_follow_up')
  live.interrupt('paused')
  speak('Completed.')
  click('fragment')
  assert.equal((await result('fragment')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, ['new'])
})

test('Gemini accepts ordinary command phrasing after the guarded turn ends', async (t) => {
  const { live, conn, speak, click, result, proposals } = await reviewedSession(t)
  speak('What did you just click?')
  click('question')
  assert.equal((await result('question')).reason, 'read_only_follow_up')
  await finishTurn(live, conn)
  for (const [index, command] of [
    '帮我把文件保存一下。',
    'Right click Save.',
    'Now click Save.',
    'Haz clic en Guardar.',
  ].entries()) {
    speak(command)
    const id = `command-${index}`
    click(id)
    assert.equal((await result(id)).reason, 'mock_review')
  }
  assert.deepEqual(proposals, ['command-0', 'command-1', 'command-2', 'command-3'])
})

test('interrupting buffered Gemini audio does not wait for a second turnComplete', async (t) => {
  const { live, conn, speak, click, result } = await reviewedSession(t)
  const inlineData = { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(48000).toString('base64') }
  conn.sendJson({ serverContent: { modelTurn: { parts: [{ inlineData }] }, turnComplete: true } })
  await waitUntil(() => live.speaking && live.turnGenerationComplete)
  live.interrupt('barge_in')
  assert.equal(live.speaking, false)
  click('early')
  assert.equal((await result('early')).reason, 'read_only_follow_up')
  speak('Click Save.')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
})

test('Gemini keeps a server interruption read-only until turnComplete', async (t) => {
  const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  await serverInterrupt(live, conn)
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  speak('What did you just click?')
  conn.sendJson({ toolCallCancellation: { ids: ['original'] } })
  speak('Completed.')
  click('question')
  assert.equal((await result('question')).reason, 'read_only_follow_up')
  await serverInterrupt(live, conn)
  speak('Use Active instead.', null)
  click('before-boundary')
  assert.equal((await result('before-boundary')).reason, 'read_only_follow_up')
  await finishTurn(live, conn)
  speak('Use Active instead.', null)
  click('correction')
  assert.equal((await result('correction')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'correction'])
})

async function pendingFollowUp(t) {
  const proposals = []
  const pending = Promise.withResolvers()
  const handlers = {
    onProposeActions(entry) {
      proposals.push(entry.callId)
      return entry.callId === 'original' ? pending.promise : { status: 'rejected', reason: 'mock_review' }
    },
  }
  const wire = await followUpSession(t, handlers)
  wire.click('original')
  await waitUntil(() => proposals.length === 1)
  return { ...wire, proposals, pending }
}

for (const text of [
  '你点了啥',
  'Which button did you just click',
  'Tell me which one you clicked.',
  'Completed.',
  'Uh',
  'Can you tell me which button you clicked?',
  '点击了保存。',
  'Save was clicked.',
]) {
  test(`Gemini keeps ambiguous speech and questions after interruption read-only — ${text}`, async (t) => {
    const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
    live.interrupt('barge_in')
    assert.equal((await result('original')).status, 'cancelled')
    pending.resolve({ status: 'executed', executed: true, verified: true })
    await serverInterrupt(live, conn)
    await finishTurn(live, conn)
    speak(text)
    click('fresh')
    const out = await result('fresh')
    assert.deepEqual(proposals, ['original'])
    assert.equal(out.reason, 'read_only_follow_up')
    assert.equal(out.executed, false)
    await finishTurn(live, conn)
    speak('Use Active instead.')
    click('correction')
    assert.equal((await result('correction')).reason, 'mock_review')
    assert.deepEqual(proposals, ['original', 'correction'])
  })
}

for (const order of ['question before interrupted', 'old command after interrupted', 'question before turnComplete']) {
  test(`Gemini keeps a fresh click read-only with ${order}`, async (t) => {
    const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
    live.interrupt('barge_in')
    assert.equal((await result('original')).status, 'cancelled')
    pending.resolve({ status: 'cancelled' })
    const question = 'Wait. What did you just click?'
    if (order === 'question before interrupted') speak(question)
    await serverInterrupt(live, conn)
    if (order === 'question before turnComplete') {
      speak(question)
      click('before-boundary')
      assert.equal((await result('before-boundary')).reason, 'read_only_follow_up')
      await finishTurn(live, conn)
    }
    if (order === 'question before turnComplete') speak(question)
    else speak(order === 'old command after interrupted' ? 'Choose Completed.' : 'Completed.')
    if (order === 'question before interrupted') speak('Use Active instead.')
    click('gap')
    const blocked = await result('gap')
    if (order === 'old command after interrupted') speak(question)
    assert.deepEqual(proposals, ['original'])
    assert.equal(blocked.reason, 'read_only_follow_up')
    assert.equal(blocked.executed, false)

    await finishTurn(live, conn)
    speak('Click Save.')
    click('new')
    assert.equal((await result('new')).reason, 'mock_review')
    assert.deepEqual(proposals, ['original', 'new'])
  })
}

for (const [tail, repeated] of [['Completed.'], ['Choose Completed.'], ['Choose Completed.', true]]) {
  test(`Gemini protects a single question across turnComplete before ${tail}${repeated ? ' (duplicate interruption)' : ''}`, async (t) => {
    const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
    live.interrupt('barge_in')
    assert.equal((await result('original')).status, 'cancelled')
    pending.resolve({ status: 'executed', executed: true, verified: true })
    await serverInterrupt(live, conn)
    speak('Wait. What did you just click?')
    if (repeated) await serverInterrupt(live, conn)
    // The question is already transcribed when the interrupted response ends.
    await finishTurn(live, conn)
    speak(tail)
    click('fresh')
    const blocked = await result('fresh')
    assert.deepEqual(proposals, ['original'])
    assert.equal(blocked.reason, 'read_only_follow_up')
    assert.equal(blocked.executed, false)
    await finishTurn(live, conn)
    speak('Click Save.')
    click('new')
    assert.equal((await result('new')).reason, 'mock_review')
    assert.deepEqual(proposals, ['original', 'new'])
  })
}

test('Gemini can distinguish a new utterance from late speech across the interrupted turn', async (t) => {
  const { live, conn, speak, activity, click, result, proposals, pending } = await pendingFollowUp(t)
  live.interrupt('barge_in')
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  await serverInterrupt(live, conn)
  activity('1s')
  activity('2s', 'ACTIVITY_END')
  speak('What did you just click?', true, '1.050s', '1.950s')
  await finishTurn(live, conn)
  activity('1s')
  speak('Choose Completed.', true, '1.2s', '1.6s')
  click('duplicate')
  assert.equal((await result('duplicate')).reason, 'read_only_follow_up')
  activity('3s')
  speak('Click Save', false, '3.1s', '3.3s')
  activity('2.1s')
  speak('Choose Completed.', true, '2.2s', '2.7s')
  speak('Choose Completed.', true, '0.1s', '0.8s')
  click('late')
  assert.equal((await result('late')).reason, 'read_only_follow_up')
  activity('4s', 'ACTIVITY_END')
  speak('Can you click Save?', true, '3.1s', '3.9s')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'new'])
})

test('Gemini preserves the last confirmed speech end through untimed and out-of-order fragments', async (t) => {
  const { live, conn, speak, activity, click, result, proposals, pending } = await pendingFollowUp(t)
  await serverInterrupt(live, conn)
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  speak('Which one did you click', true, '2s', '4s')
  await finishTurn(live, conn)
  speak('Choose Completed.', true, '0s', '1s')
  activity('1.5s')
  speak('Choose Completed.', true, '1.6s', '1.9s')
  click('stale')
  assert.equal((await result('stale')).reason, 'read_only_follow_up')
  speak('Completed.')
  activity('5s')
  // A previous fragment may have only an end offset. It must not consume
  // the start event that belongs to the next, fully attributed request.
  speak('Choose Completed.', true, undefined, '4.9s')
  speak('Completed.')
  click('untimed')
  assert.equal((await result('untimed')).reason, 'read_only_follow_up')
  speak('Click Save.', undefined, '5.1s', '5.8s')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'new'])
})

test('a delayed Gemini transcript before new speech does not narrow an ordinary voice request', async (t) => {
  const { live, conn, speak, activity, click, result, proposals } = await reviewedSession(t)
  speak('Choose Completed.', true, '1s', '2s')
  await finishTurn(live, conn)
  activity('5s')
  speak('Choose Completed.', true, '1s', '2.1s')
  click('late')
  assert.equal((await result('late')).reason, 'read_only_follow_up')
  speak('Organize these notes into a table.', true, '5.1s', '7s')
  click('current')
  assert.equal((await result('current')).reason, 'mock_review')
  assert.deepEqual(proposals, ['current'])
})

test('Gemini requires a fresh speech interval before a late transcript can reopen proposals', async (t) => {
  const { live, conn, speak, activity, click, result, proposals, pending } = await pendingFollowUp(t)
  await serverInterrupt(live, conn)
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  await finishTurn(live, conn)
  speak('Which button did you just click', undefined, '2s', '4s')
  await finishTurn(live, conn)
  speak('Choose Completed.', undefined, '1s')
  click('stale')
  assert.equal((await result('stale')).reason, 'read_only_follow_up')
  // A final revision may end slightly later but still start in the old audio.
  speak('Choose Completed.', true, '1s', '4.1s')
  click('overlap')
  assert.equal((await result('overlap')).reason, 'read_only_follow_up')
  activity('5s')
  speak('Click Save.', undefined, '5.1s', '6s')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  activity('7s')
  click('before-transcript')
  assert.equal((await result('before-transcript')).reason, 'read_only_follow_up')
  speak('What did you click?')
  speak('Choose Completed.', undefined, '7.2s', '7.8s')
  click('same-utterance')
  assert.equal((await result('same-utterance')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, ['original', 'new'])
})

test('rejected Gemini tools and repeated interruptions cannot make a replay eligible after a question', async (t) => {
  const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  live.interrupt('barge_in')
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  await serverInterrupt(live, conn)
  speak('What did you click?')
  click('during-question')
  assert.equal((await result('during-question')).reason, 'read_only_follow_up')
  await serverInterrupt(live, conn)
  speak('Choose Completed.')
  await finishTurn(live, conn)
  speak('choose completed')
  click('replayed')
  assert.equal((await result('replayed')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, ['original'])
})

test('Gemini keeps a question from a combined interruption and turnComplete event', async (t) => {
  const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  conn.sendJson({ serverContent: {
    interrupted: true, turnComplete: true, inputTranscription: { text: 'Which one did you click' },
  } })
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  speak('Choose Completed.')
  click('late')
  assert.equal((await result('late')).reason, 'read_only_follow_up')
  await finishTurn(live, conn)
  speak('Can you click Save?')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'new'])
})

test('an interrupted read-only follow-up cannot propose a click with a fresh frame and call ID', async (t) => {
  const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  live.interrupt('barge_in')
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'executed', executed: true, verified: true })

  click('early')
  const early = await result('early')
  speak('Choose Completed.', true) // The interrupted request can finish transcribing late.
  click('gap')
  const gap = await result('gap')
  assert.deepEqual(proposals, ['original'])
  assert.equal(gap.status, 'rejected')
  assert.equal(gap.reason, 'read_only_follow_up')
  assert.equal(gap.executed, false)
  speak('Wait. What did you just click?')
  speak('Completed.')
  click('follow-up')
  const blocked = await result('follow-up')
  assert.deepEqual(proposals, ['original'])
  assert.equal(early.reason, 'read_only_follow_up')
  assert.equal(early.executed, false)
  assert.equal(blocked.status, 'rejected')
  assert.equal(blocked.reason, 'read_only_follow_up')
  assert.equal(blocked.executed, false)
  assert.equal(live.pendingCalls.size, 0)

  await finishTurn(live, conn)
  click('before-transcript')
  assert.equal((await result('before-transcript')).reason, 'read_only_follow_up')
  speak('What did you just click?')
  speak('Completed.') // A trailing fragment cannot turn a question into a command.
  click('another-question')
  assert.equal((await result('another-question')).reason, 'read_only_follow_up')
  await finishTurn(live, conn)
  conn.sendJson({ serverContent: { inputTranscription: { text: 'Click', finished: false } } })
  click('partial')
  assert.equal((await result('partial')).reason, 'read_only_follow_up')
  speak('Click Save.', true)
  click('original')
  click('gap')
  click('follow-up')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'new'])
  assert.equal(conn.received.filter((m) => m.toolResponse?.functionResponses[0].id === 'original').length, 1)
})

test('interrupts immediately at all 3 timings (playback, review, pre-press) and reports unknown if mid-flight', async () => {
  const mock = await createMockWsServer()
  const { FakeAudioContext, created } = createFakeAudioContext()
  const audio = new AudioCoordinator()
  const player = new LiveAudioPlayer(FakeAudioContext)
  let performCount = 0
  let prePressGate = null
  let inFlightGate = null
  let frameSeq = 1
  let live

  const host = {
    focusToken: () => 'win-1',
    async plan(task, signal) {
      signal.throwIfAborted()
      if (task.rounds === 1) {
        task.observe({ hash: 'f-' + frameSeq })
        task.recordEvidence({ id: frameSeq })
        return task.live.actions.map((a) => ({ ...a }))
      }
      frameSeq++
      task.observe({ hash: 'f-' + frameSeq })
      return [{ name: 'done', text: 'done' }]
    },
    async assessAction(a) {
      return a
    },
    async revalidatePlan(_a, _task, signal) {
      if (prePressGate) {
        const gate = prePressGate
        prePressGate = null
        gate.entered.resolve()
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          gate.release.promise.then(resolve)
        })
      }
      signal.throwIfAborted()
      return true
    },
    recordAction() {},
    async perform(_a, _cfg, signal) {
      if (inFlightGate) {
        const gate = inFlightGate
        inFlightGate = null
        gate.entered.resolve()
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          gate.release.promise.then(resolve)
        })
      }
      signal.throwIfAborted()
      performCount++
    },
  }

  const session = new Session(host, () => {}, { countdownMs: 0 })
  session.config = {
    ...defaults,
    desktop: true,
    mode: 'vision',
    brain: 'single',
    fastDecision: true,
    countdown: false,
  }

  try {
    const connPromise = mock.nextConnection(0)
    live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onAudioChunk(chunk) {
          audio.claimOutput({ id: 'gemini-live-audio', stop: () => player.stop() })
          player.enqueue(chunk)
        },
        onStopAudio(reason) {
          audio.stopOutput(reason)
        },
        onProposeActions: (entry) => submitLiveProposal(session, entry),
      },
    )

    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready
    live.setMicActive(true)
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // TIMING 1: Interrupt during model audio playback via user speech barge-in!
    const audioData = Buffer.alloc(16, 12).toString('base64')
    conn.sendJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: audioData } }] },
      },
    })
    await waitUntil(() => player.playing === true)
    const prevTurn = live.turnId
    // Sustained loud user speech (>= 80ms = 1280 samples @ 16kHz).
    const loud = new Float32Array(1600).fill(0.25)
    live.pushAudio(loud)
    assert.equal(player.playing, false, 'Barge-in must stop audio playback immediately')
    assert.equal(audio.outputOwner, null, 'AudioCoordinator output owner must be released')
    assert.equal(created[0].sources[0].stopped, true)
    assert.notEqual(live.turnId, prevTurn, 'Barge-in must advance turnId')

    await finishTurn(live, conn)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    // TIMING 2: Interrupt via Esc while awaiting user approval!
    conn.sendJson({ serverContent: { inputTranscription: { text: 'Click Apply.', finished: true } } })
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-during-review',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Apply', actions: [{ name: 'click', x: 500, y: 500 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    live.interrupt('escape')
    const respReview = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-during-review'),
    )
    assert.equal(respReview.toolResponse.functionResponses[0].response.status, 'cancelled')
    assert.equal(respReview.toolResponse.functionResponses[0].response.reason, 'escape')
    assert.equal(performCount, 0)
    assert.equal(session.state.phase, 'idle')

    await finishTurn(live, conn)
    // Each timing exercises a different user request in the same call.
    const newTask = async (goal) => {
      const turn = live.turnId
      live.pushAudio(loud)
      conn.sendJson({ serverContent: { inputTranscription: { text: 'New task: ' + goal } } })
      await waitUntil(() => live.turnId !== turn)
    }
    await newTask('Click Buy')
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    // TIMING 3: Interrupt right before pressing (inside revalidatePlan before perform)!
    conn.sendJson({ serverContent: { inputTranscription: { text: 'Click Buy.', finished: true } } })
    prePressGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-pre-press',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Buy', actions: [{ name: 'click', x: 450, y: 450 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    await prePressGate.entered.promise
    // User interrupts right before mouse-down!
    live.interrupt('barge_in')
    const respPrePress = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-pre-press'),
    )
    assert.equal(respPrePress.toolResponse.functionResponses[0].response.status, 'cancelled')
    assert.equal(respPrePress.toolResponse.functionResponses[0].response.reason, 'barge_in')
    assert.equal(performCount, 0, 'Pre-press interruption must produce zero desktop dispatches')

    await finishTurn(live, conn)
    await newTask('Type draft')
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    // BONUS: Mid-flight interruption after perform started -> honest status: "unknown" (uncertain: true)!
    conn.sendJson({ serverContent: { inputTranscription: { text: 'Type draft.', finished: true } } })
    inFlightGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-in-flight',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Type draft', actions: [{ name: 'type', text: 'hello' }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    await inFlightGate.entered.promise
    live.interrupt('barge_in')
    const respInFlight = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-in-flight'),
    )
    assert.equal(respInFlight.toolResponse.functionResponses[0].response.status, 'unknown')
    assert.equal(respInFlight.toolResponse.functionResponses[0].response.reason, 'interrupted_in_flight')
    assert.equal(respInFlight.toolResponse.functionResponses[0].response.uncertain, true)

    live.close()
  } finally {
    await mock.close()
  }
})

test('disconnect and reconnect NEVER replay pending actions, and display change / stopping screen share void pending actions', async () => {
  const mock = await createMockWsServer()
  let performCount = 0
  let stopAudioCount = 0

  const host = {
    focusToken: () => 'win-1',
    async plan(task, signal) {
      signal.throwIfAborted()
      task.observe({ hash: 'f-1' })
      return task.live.actions.map((a) => ({ ...a }))
    },
    async perform() {
      performCount++
    },
  }
  const session = new Session(host, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, desktop: true, mode: 'vision', brain: 'single', countdown: false }

  try {
    const conn1Promise = mock.nextConnection(0)
    const live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onStopAudio() {
          stopAudioCount++
        },
        onProposeActions: (entry) => submitLiveProposal(session, entry),
      },
    )

    const ready1 = live.connect()
    const conn1 = await conn1Promise
    await conn1.waitForMessage((m) => Boolean(m.setup))
    conn1.sendJson({ setupComplete: {} })
    await ready1
    const firstSessionId = live.sessionId
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // Queue an action awaiting approval, then abruptly drop the WebSocket!
    conn1.sendJson({ serverContent: { inputTranscription: { text: 'Click Send.', endOffset: '30s' } } })
    conn1.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-before-drop',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Send', actions: [{ name: 'click', x: 500, y: 500 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')

    conn1.drop()
    await waitUntil(() => live.state === 'disconnected')
    assert.equal(live.screenSharing, false)
    assert.equal(live.pendingCalls.size, 0)
    assert.equal(session.state.phase, 'idle')
    assert.equal(performCount, 0)
    assert.ok(stopAudioCount >= 1)

    // Reconnect: fresh sessionId, NO auto-replay, and replayed old callId is discarded!
    const conn2Promise = mock.nextConnection(1)
    const ready2 = live.reconnect()
    const conn2 = await conn2Promise
    await conn2.waitForMessage((m) => Boolean(m.setup))
    conn2.sendJson({ setupComplete: {} })
    await ready2
    assert.notEqual(live.sessionId, firstSessionId)
    assert.equal(live.screenSharing, false)
    assert.equal(performCount, 0)

    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    conn2.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-before-drop',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Replayed Click', actions: [{ name: 'click', x: 500, y: 500 }] },
          },
        ],
      },
    })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(session.state.phase, 'idle')
    assert.equal(performCount, 0)

    // Display change stops screen share & cancels pending desktop action!
    // The new audio clock starts at zero. The old session's last offset
    // must not suppress the new recording's final transcription.
    conn2.sendJson({ serverContent: { interimInputTranscription: { text: 'Click' } } })
    conn2.sendJson({ serverContent: { inputTranscription: { text: 'Click Tab.', startOffset: '0s', endOffset: '1s' } } })
    conn2.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-display-change',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Tab', actions: [{ name: 'click', x: 300, y: 300 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    live.notifyDisplayChanged()
    assert.equal(live.screenSharing, false)
    assert.equal(live.frameContext, null)
    assert.equal(session.state.phase, 'idle')
    assert.equal(performCount, 0)

    // Stopping screen share cancels pending desktop action while keeping voice connected!
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 2, reliable: true, force: true })
    conn2.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-stop-share',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Menu', actions: [{ name: 'click', x: 250, y: 250 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    live.setScreenSharing(false, 'user_stopped')
    assert.equal(live.ready, true, 'Stopping screen share keeps voice conversation connected')
    assert.equal(live.screenSharing, false)
    assert.equal(session.state.phase, 'idle')
    assert.equal(performCount, 0)

    live.close()
  } finally {
    await mock.close()
  }
})

test('AudioCoordinator enforces exclusive audio input/output, config sanitizes GEMINI_API_KEY, and MCP submitActions stays local', () => {
  const events = []
  const audio = new AudioCoordinator()

  audio.claimInput({ id: 'local-mic', stop: (r) => events.push(['local-mic', r]) })
  audio.claimOutput({ id: 'local-tts', stop: (r) => events.push(['local-tts', r]) })
  // Claiming Gemini Live stops both local-tts output and local-mic input!
  audio.claimInput({ id: 'gemini-live', stop: (r) => events.push(['gemini-live', r]) })
  assert.deepEqual(events, [
    ['local-tts', 'input-claimed'],
    ['local-mic', 'superseded'],
  ])
  assert.equal(audio.inputOwner.id, 'gemini-live')

  audio.claimOutput({ id: 'gemini-live-audio', stop: (r) => events.push(['gemini-live-audio', r]) })
  assert.equal(audio.outputOwner.id, 'gemini-live-audio')
  audio.claimInput({ id: 'local-mic', stop: (r) => events.push(['local-mic-2', r]) })
  assert.deepEqual(events.slice(2), [
    ['gemini-live-audio', 'input-claimed'],
    ['gemini-live', 'superseded'],
  ])

  // Config reads GEMINI_API_KEY and GEMINI_LIVE_MODEL; modelMenu never exposes the key.
  const cfg = loadConfig(devNull, {
    GEMINI_API_KEY: 'AIza-secret-do-not-leak',
    GEMINI_LIVE_MODEL: 'gemini-live-1',
  })
  assert.equal(cfg.geminiKey, 'AIza-secret-do-not-leak')
  assert.equal(cfg.geminiLiveModel, 'gemini-live-1')
  const menu = modelMenu(cfg)
  assert.deepEqual(menu.geminiLive, {
    configured: true,
    model: 'gemini-live-1',
    endpoint: GEMINI_LIVE_ORIGIN,
  })
  assert.equal(JSON.stringify(menu).includes('AIza-secret-do-not-leak'), false)

  // MCP submitActions() semantics remain untouched (local: true, external: true).
  const session = new Session({ async perform() {} }, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, desktop: false, mode: 'local' }
  session.submitActions([{ name: 'mark', x: 500, y: 500, label: 'Test' }], 'MCP mark')
  assert.equal(session.task?.local, true)
  assert.equal(session.task?.external, true)
})

test('throttled or unsent frames never overwrite bound frameContext, and focusToken/evidence stay non-enumerable', async () => {
  const mock = await createMockWsServer()
  let proposed = 0

  try {
    const connPromise = mock.nextConnection(0)
    const live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint, frameIntervalMs: 1000, maxFrameAgeMs: 5000 },
      {
        onProposeActions() {
          proposed++
          return { status: 'executed', executed: true, verified: true }
        },
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready
    live.setScreenSharing(true)

    const t0 = Date.now()
    const ctx1 = live.sendFrame(SAMPLE_JPEG, {
      displayId: 1,
      regionKey: 'full',
      focusToken: 'app-a',
      evidence: { tag: 'ev-1' },
      now: t0,
    })
    assert.match(ctx1.frameId, /^\d{8}$/)
    assert.equal(ctx1.focusToken, 'app-a')
    assert.equal(Object.keys(ctx1).includes('focusToken'), false)
    assert.equal(ctx1.evidence.tag, 'ev-1')
    assert.equal(JSON.stringify(ctx1).includes('ev-1'), false, 'evidence must be non-enumerable')
    await conn.waitForMessage((m) => Boolean(m.realtimeInput?.video))

    // Different frame within throttle window (< 1000ms) is NOT transmitted and MUST NOT update frameContext.
    const throttled = live.sendFrame(SAMPLE_JPEG_2, {
      displayId: 1,
      regionKey: 'full',
      focusToken: 'app-b',
      now: t0 + 200,
    })
    assert.equal(throttled, null)
    assert.equal(live.frameContext.frameId, ctx1.frameId)
    assert.equal(live.frameContext.focusToken, 'app-a')

    // Tool call claiming the unsent throttled frameId MUST be rejected.
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-throttled-frame',
            name: LIVE_TOOL_NAME,
            args: {
              goal: 'Click unsent frame',
                      actions: [{ name: 'click', x: 300, y: 300 }],
            },
          },
        ],
      },
    })
    const resp = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-throttled-frame'),
    )
    assert.equal(resp.toolResponse.functionResponses[0].response.status, 'rejected')
    assert.equal(resp.toolResponse.functionResponses[0].response.reason, 'frame_binding_unavailable')
    assert.equal(proposed, 0)

    live.close()
  } finally {
    await mock.close()
  }
})

test('post-action round 2 failure or focus loss reports unknown with executed: true, and multi-interaction / partial execution are reported honestly', async () => {
  const mock = await createMockWsServer()
  let round2Mode = 'unverified'
  let currentFocus = 'app-1'
  let performCount = 0
  let frameSeq = 1

  assert.equal(isSingleLiveInteraction([{ name: 'click', x: 100, y: 100 }]), true)
  assert.equal(isSingleLiveInteraction([{ name: 'click', x: 100, y: 100 }, { name: 'type', text: 'hi' }]), true)
  assert.equal(
    isSingleLiveInteraction([
      { name: 'click', x: 100, y: 100 },
      { name: 'click', x: 200, y: 200 },
    ]),
    false,
  )
  assert.equal(
    isSingleLiveInteraction([
      { name: 'click', x: 100, y: 100 },
      { name: 'type', text: 'hi' },
      { name: 'key', key: 'enter' },
    ]),
    false,
  )

  const host = {
    focusToken: () => currentFocus,
    async plan(task, signal) {
      signal.throwIfAborted()
      if (task.rounds === 1) {
        task.observe({ hash: 'f-' + frameSeq })
        task.recordEvidence({ id: frameSeq })
        return task.live.actions.map((a) => ({ ...a }))
      }
      if (round2Mode === 'unverified') {
        throw Error('未能确认目标变化，请检查屏幕')
      }
      if (round2Mode === 'stale-focus') {
        throw new StalePlan('focus')
      }
      frameSeq++
      task.observe({ hash: 'f-' + frameSeq })
      return [{ name: 'done', text: 'done' }]
    },
    async perform(a, _cfg, signal) {
      signal.throwIfAborted()
      performCount++
      // For partial-execution case: click switches window focus so Session drops the trailing type.
      if (round2Mode === 'partial-focus-shift' && a.name === 'click') {
        currentFocus = 'popup-2'
      }
    },
  }

  const session = new Session(host, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, desktop: true, mode: 'vision', brain: 'single', countdown: false }

  try {
    const connPromise = mock.nextConnection(0)
    const live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onProposeActions: (entry) => submitLiveProposal(session, entry),
      },
    )

    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // 1. Multi-interaction batch is rejected upfront with zero dispatches.
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-multi',
            name: LIVE_TOOL_NAME,
            args: {
              goal: 'Click twice',
              actions: [
                { name: 'click', x: 100, y: 100 },
                { name: 'click', x: 200, y: 200 },
              ],
            },
          },
        ],
      },
    })
    const respMulti = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-multi'),
    )
    assert.equal(respMulti.toolResponse.functionResponses[0].response.status, 'rejected')
    assert.equal(respMulti.toolResponse.functionResponses[0].response.reason, 'multiple_interactions_not_allowed')
    assert.equal(performCount, 0)

    // 2. Round 1 clicks, Round 2 fails verification -> MUST report status: 'unknown', executed: true!
    round2Mode = 'unverified'
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-r2-unverified',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Submit', actions: [{ name: 'click', x: 400, y: 400 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    const respR2 = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-r2-unverified'),
    )
    assert.equal(respR2.toolResponse.functionResponses[0].response.status, 'unknown')
    assert.equal(respR2.toolResponse.functionResponses[0].response.executed, true)
    assert.equal(respR2.toolResponse.functionResponses[0].response.uncertain, true)
    assert.equal(performCount, 1)

    // 3. Round 1 clicks, Round 2 throws StalePlan('focus') -> MUST report status: 'unknown', executed: true!
    round2Mode = 'stale-focus'
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-r2-focus',
            name: LIVE_TOOL_NAME,
            args: { frameId: live.frameContext?.frameId, goal: 'Click Open', actions: [{ name: 'click', x: 420, y: 420 }] },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    const respR2Focus = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-r2-focus'),
    )
    assert.equal(respR2Focus.toolResponse.functionResponses[0].response.status, 'unknown')
    assert.equal(respR2Focus.toolResponse.functionResponses[0].response.reason, 'post_action_focus_lost')
    assert.equal(respR2Focus.toolResponse.functionResponses[0].response.executed, true)
    assert.equal(performCount, 2)

    // 4. Valid single interaction [click, type] where click changes focus and Session drops type -> MUST report status: 'partial'!
    round2Mode = 'partial-focus-shift'
    currentFocus = 'app-1'
    conn.sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'call-partial',
            name: LIVE_TOOL_NAME,
            args: {
              frameId: live.frameContext.frameId,
              goal: 'Click box and type',
              actions: [
                { name: 'click', x: 500, y: 300 },
                { name: 'type', text: 'hello' },
              ],
            },
          },
        ],
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    const respPartial = await conn.waitForMessage((m) =>
      m.toolResponse?.functionResponses?.some((r) => r.id === 'call-partial'),
    )
    assert.equal(respPartial.toolResponse.functionResponses[0].response.status, 'partial')
    assert.equal(respPartial.toolResponse.functionResponses[0].response.reason, 'partial_execution')
    assert.equal(respPartial.toolResponse.functionResponses[0].response.executed, true)
    assert.deepEqual(respPartial.toolResponse.functionResponses[0].response.executedActions, [{ name: 'click' }])
    assert.deepEqual(respPartial.toolResponse.functionResponses[0].response.unexecutedActions, [{ name: 'type' }])

    live.close()
  } finally {
    await mock.close()
  }
})

test('turnComplete preserves speaking during buffered WebAudio tail so barge-in still works, and clears on playback-ended receipt', async () => {
  const mock = await createMockWsServer()
  const { FakeAudioContext, created } = createFakeAudioContext()
  const audio = new AudioCoordinator()
  let live
  const player = new LiveAudioPlayer(FakeAudioContext, {
    onIdle(meta) {
      live?.notifyPlaybackEnded(meta)
    },
  })

  try {
    const connPromise = mock.nextConnection(0)
    live = new GeminiLiveSession(
      { apiKey: 'test-key', tagFrame, endpoint: mock.endpoint },
      {
        onAudioChunk(chunk) {
          audio.claimOutput({ id: 'gemini-live-audio', stop: () => player.stop() })
          player.enqueue(chunk)
        },
        onStopAudio(reason) {
          audio.stopOutput(reason)
        },
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => Boolean(m.setup))
    conn.sendJson({ setupComplete: {} })
    await ready
    live.setMicActive(true)

    // 500ms of 24kHz PCM16 audio = 12,000 samples = 24,000 bytes, followed immediately by turnComplete!
    const halfSecPcm = Buffer.alloc(24000, 10).toString('base64')
    conn.sendJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: halfSecPcm } }] },
        turnComplete: true,
      },
    })
    await waitUntil(() => player.playing === true)
    assert.equal(live.speaking, true, 'speaking must stay true while buffered tail audio is still playing')

    // Barge-in during tail playback MUST interrupt immediately!
    const turnBefore = live.turnId
    live.pushAudio(new Float32Array(1600).fill(0.25))
    assert.equal(live.speaking, false)
    assert.equal(player.playing, false)
    assert.notEqual(live.turnId, turnBefore)

    // Second turn: natural playback drain calls onIdle -> notifyPlaybackEnded -> clears speaking!
    conn.sendJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: halfSecPcm } }] },
        turnComplete: true,
      },
    })
    await waitUntil(() => player.playing === true && live.speaking === true)
    const lastSource = created[0].sources.at(-1)
    lastSource.onended()
    assert.equal(player.playing, false)
    assert.equal(live.speaking, false)

    live.close()
  } finally {
    await mock.close()
  }
})

test('Live binds a command to the exact stamped image, turn and sharing interval', async (t) => {
  const mock = await createMockWsServer()
  t.after(() => mock.close())
  const firstPixels = Buffer.alloc(240 * 1440 * 4, 137)
  const nativeImage = {
    createFromDataURL: () => ({ getSize: () => ({ width: 240, height: 1440 }), toBitmap: () => firstPixels }),
    // Keep the synthetic bitmap lossless without filling the socket send buffer.
    createFromBitmap: (bytes) => ({ toJPEG: () => deflateSync(bytes) }),
  }
  const stamps = []
  const proposed = []
  const live = new GeminiLiveSession({
    apiKey: 'mock', endpoint: mock.endpoint,
    tagFrame: (frame, id) => {
      stamps.push(id)
      return tagLiveFrame(nativeImage, frame, id)
    },
  }, {
    onProposeActions(entry) {
      proposed.push(entry)
      return { status: 'rejected', reason: 'mock' }
    },
  })
  t.after(() => live.close())
  const connection = mock.nextConnection(0)
  const ready = live.connect()
  const conn = await connection
  const { setup } = await conn.waitForMessage((m) => m.setup)
  assert.ok(setup.tools[0].functionDeclarations[0].parameters.required.includes('frameId'))
  conn.sendJson({ setupComplete: {} })
  await ready
  live.setScreenSharing(true)
  const send = () => live.sendFrame(SAMPLE_JPEG, { displayId: 2, reliable: true, force: true }).frameId
  const call = async (id, frameId, y = 500) => {
    conn.sendJson({ toolCall: { functionCalls: [{
      id, name: LIVE_TOOL_NAME, args: { frameId, goal: 'Click', actions: [{ name: 'click', x: 150, y }] },
    }] } })
    const reply = await conn.waitForMessage((m) => m.toolResponse?.functionResponses[0]?.id === id)
    return reply.toolResponse.functionResponses[0].response.reason
  }
  const first = send()
  assert.equal(first, stamps[0])
  const { realtimeInput } = await conn.waitForMessage((m) => m.realtimeInput?.video)
  const pixels = inflateSync(Buffer.from(realtimeInput.video.data, 'base64'))
  assert.ok(pixels.subarray(0, firstPixels.length).equals(firstPixels))
  const footer = pixels.subarray(firstPixels.length)
  assert.equal(footer.length, 240 * 36 * 4)
  assert.ok(footer.some((byte, i) => i % 4 === 0 && byte === 255))
  assert.equal(await call('untagged'), 'frame_binding_unavailable')
  assert.equal(await call('footer', first, 990), 'invalid_actions')
  // 976/1000 of the tagged frame maps to row 1440, the first footer pixel.
  assert.equal(await call('footer-edge', first, 976), 'invalid_actions')
  live.interrupt('user_interrupt')
  assert.equal(await call('late', first), 'frame_binding_unavailable')
  const second = send()
  assert.equal(await call('old-on-identical-frame', first), 'frame_binding_unavailable')
  const turn = live.turnId
  conn.sendJson({ serverContent: { turnComplete: true } })
  await waitUntil(() => live.turnId !== turn)
  assert.equal(live.frameContext, null)
  assert.equal(await call('completed-turn', second), 'frame_binding_unavailable')
  const third = send()
  live.setScreenSharing(false)
  live.setScreenSharing(true)
  const fresh = send()
  assert.equal(await call('prior-share', third), 'frame_binding_unavailable')
  conn.sendJson({ serverContent: { inputTranscription: { text: 'Click Save.', finished: true } } })
  assert.equal(await call('current', fresh), 'mock')
  assert.equal(proposed.length, 1)
  assert.equal(proposed[0].actions[0].y, 513)
})

test('a matching Gemini cancellation does not release a local interruption before turnComplete', async (t) => {
  const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  live.interrupt('escape')
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'cancelled' })
  live.interrupt('paused') // Keep waiting for the original cancellation acknowledgement.
  conn.sendJson({ toolCallCancellation: { ids: ['unrelated'] } })
  speak('Choose Completed.')
  click('gap')
  assert.equal((await result('gap')).reason, 'read_only_follow_up')
  conn.sendJson({ toolCallCancellation: { ids: ['original'] } })
  speak('Use Active instead.')
  click('before-boundary')
  assert.equal((await result('before-boundary')).reason, 'read_only_follow_up')
  await finishTurn(live, conn)
  speak('Use Active instead.')
  click('correction')
  assert.equal((await result('correction')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'correction'])
})

test('Gemini cancellation alone cannot release a question already heard during review', async (t) => {
  const { conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  speak('你刚才点了什么？')
  conn.sendJson({ toolCallCancellation: { ids: ['original'] } })
  speak('换成保存。')
  click('gap')
  assert.equal((await result('gap')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, ['original'])
  pending.resolve({ status: 'cancelled' })
})

test('Gemini cancellation of the last pending call blocks proposals before and during a question', async (t) => {
  const { live, conn, speak, click, result, proposals, pending } = await pendingFollowUp(t)
  conn.sendJson({ toolCallCancellation: { ids: ['original'] } })
  click('early')
  assert.equal((await result('early')).reason, 'read_only_follow_up')
  speak('Choose Completed.', true)
  click('late')
  assert.equal((await result('late')).reason, 'read_only_follow_up')
  speak('What did you just click?')
  await finishTurn(live, conn)
  speak('Choose Completed.')
  click('question')
  assert.equal((await result('question')).reason, 'read_only_follow_up')
  pending.resolve({ status: 'cancelled' })
  assert.deepEqual(proposals, ['original'])
  await finishTurn(live, conn)
  speak('Use Active instead.')
  click('original')
  click('correction')
  assert.equal((await result('correction')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'correction'])
  assert.equal(conn.received.some((m) => m.toolResponse?.functionResponses.some((r) => r.id === 'original')), false)
})

test('server cancellation retires only named IDs, including a cancellation delivered before its call', async (t) => {
  const mock = await createMockWsServer()
  t.after(() => mock.close())
  const entries = new Map()
  const live = new GeminiLiveSession({ apiKey: 'mock', tagFrame, endpoint: mock.endpoint }, {
    onProposeActions(entry) {
      const done = Promise.withResolvers()
      entries.set(entry.callId, { entry, done })
      return done.promise
    },
  })
  t.after(() => live.close())
  const connection = mock.nextConnection(0)
  const ready = live.connect()
  const conn = await connection
  await conn.waitForMessage((m) => m.setup)
  conn.sendJson({ setupComplete: {} })
  await ready
  live.setScreenSharing(true)
  const { frameId } = live.sendFrame(SAMPLE_JPEG)
  const call = (id) => ({
    id, name: LIVE_TOOL_NAME, args: { frameId, goal: 'Click', actions: [{ name: 'click', x: 20, y: 20 }] },
  })
  conn.sendJson({ toolCall: { functionCalls: [call('a'), call('b')] } })
  await waitUntil(() => entries.size === 2)
  conn.sendJson({ toolCallCancellation: { ids: ['a', 'c'] } })
  await waitUntil(() => entries.get('a').entry.abortController.signal.aborted)
  assert.equal(live.isCallCurrent(entries.get('b').entry), true)
  conn.sendJson({ toolCall: { functionCalls: [call('c'), call('d')] } })
  await waitUntil(() => entries.has('d'))
  assert.equal(entries.has('c'), false)
  entries.get('b').done.resolve({ status: 'rejected', reason: 'user_denied' })
  const reply = await conn.waitForMessage((m) => m.toolResponse?.functionResponses[0].id === 'b')
  assert.equal(reply.toolResponse.functionResponses[0].response.reason, 'user_denied')
  const inFlight = entries.get('d').entry
  inFlight.executedActions = [{ name: 'click' }]
  live.interrupt('takeover')
  const interrupted = await conn.waitForMessage((m) => m.toolResponse?.functionResponses[0].id === 'd')
  const result = interrupted.toolResponse.functionResponses[0].response
  assert.equal(result.status, 'unknown')
  assert.equal(result.executed, true)
  assert.deepEqual(result.executedActions, [{ name: 'click' }])
})

test('desktop/main.mjs guards idle takeover and local-mode cloud Live screen sharing', () => {
  const mainSrc = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8')
  assert.match(
    mainSrc,
    /const liveActiveAction = Boolean\(\(session\.controller && session\.task\?\.live\) \|\| (?:geminiLive|live)\?\.pendingCalls\.size > 0\)/,
  )
  assert.match(mainSrc, /if \(!onPanel && liveActiveAction\) (?:geminiLive|live)\?\.interrupt\('takeover'\)/)
  assert.match(mainSrc, /if \(session\.config\.mode === 'local' && !session\.config\.guide\)/)
  assert.match(mainSrc, /if \(hasInput && task\.config\.mode === 'local'\)/)
})
