import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { deflateSync, inflateSync } from 'node:zlib'
import { Session, defaults } from '../src/session.mjs'
import { StalePlan } from '../src/planning-turn.mjs'
import { lowRiskClick, observedLabel } from '../src/actions.mjs'
import { AudioCoordinator } from '../desktop/duplex.mjs'
import { hasExplicitOpenAiKey, loadConfig, modelMenu } from '../desktop/config.mjs'
import { draftConfig } from '../desktop/setup.mjs'
import {
  DEFAULT_OPENAI_REALTIME_MODEL,
  DEFAULT_OPENAI_REALTIME_VOICE,
  LIVE_TOOL_NAME,
  OPENAI_REALTIME_INPUT_RATE,
  OPENAI_REALTIME_ORIGIN,
  OPENAI_REALTIME_SAMPLE_RATE,
  OpenAiRealtimeSession,
  encodeRealtimeAudioBase64,
  resampleFloat32,
  resolveOpenAiRealtimeApiKey,
  submitRealtimeProposal,
} from '../desktop/openai-realtime.mjs'
import { openMac } from '../desktop/macos.mjs'
import { tagLiveFrame } from '../desktop/landmarks.mjs'
import { LiveAudioPlayer } from '../ui/live-audio.mjs'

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

async function createMockRealtimeWsServer() {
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
      sendTool(item, beforeDone, metadata) {
        const id = 'resp_' + item.call_id
        this.sendJson({ type: 'response.created', response: { id, status: 'in_progress', metadata } })
        beforeDone?.()
        this.sendJson({
          type: 'response.done',
          response: { id, status: 'completed', metadata, output: [{ type: 'function_call', status: 'completed', ...item }] },
        })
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
    endpoint: `ws://127.0.0.1:${port}/v1/realtime`,
    connections,
    nextConnection(index = connections.length) {
      if (connections[index]) return Promise.resolve(connections[index])
      return new Promise((resolve) => {
        const check = () => {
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

function findToolOutput(conn, callId) {
  const msg = conn.received.find(
    (m) => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output' && m.item?.call_id === callId,
  )
  return msg ? JSON.parse(msg.item.output) : null
}

async function waitForToolOutput(conn, callId) {
  const msg = await conn.waitForMessage(
    (m) => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output' && m.item?.call_id === callId,
  )
  return JSON.parse(msg.item.output)
}

async function connectedRealtime(t, handlers, options = {}) {
  const mock = await createMockRealtimeWsServer()
  const live = new OpenAiRealtimeSession({ apiKey: 'sk-test-key', endpoint: mock.endpoint, tagFrame, ...options }, handlers)
  t.after(async () => {
    live.close()
    await mock.close()
  })
  const pending = mock.nextConnection(0)
  const ready = live.connect()
  const conn = await pending
  await conn.waitForMessage((m) => m.type === 'session.update')
  conn.sendJson({ type: 'session.updated' })
  await ready
  return { live, conn }
}

test('only completed responses may submit actions, even if the arguments arrived before cancellation', async (t) => {
  const proposed = []
  const transcripts = []
  const { live, conn } = await connectedRealtime(t, {
    onTranscript: (entry) => transcripts.push(entry.text),
    onProposeActions(entry) {
      proposed.push(entry.callId)
      return { status: 'executed', executed: true }
    },
  })
  live.setScreenSharing(true)
  for (const [status, itemStatus] of [
    ['cancelled', 'completed'], ['incomplete', 'incomplete'], ['failed', 'completed'],
    ['completed', 'incomplete'], ['completed', 'in_progress'], ['completed', 'completed'],
  ]) {
    const id = status + '_' + itemStatus
    const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
    const args = {
      name: LIVE_TOOL_NAME,
      call_id: 'call_' + id,
      arguments: JSON.stringify({ frameId, goal: 'scroll', actions: [{ name: 'scroll', dy: 120 }] }),
    }
    conn.sendJson({ type: 'response.created', response: { id, status: 'in_progress' } })
    conn.sendJson({
      type: 'response.function_call_arguments.done', response_id: id, item_id: 'fc_' + id, output_index: 0, ...args,
    })
    // Use the next socket message as a barrier, without a timing-dependent sleep.
    conn.sendJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: id })
    await waitUntil(() => transcripts.includes(id))
    assert.deepEqual(proposed, [])
    const output = [{ type: 'function_call', id: 'fc_' + id, status: itemStatus, ...args }]
    conn.sendJson({ type: 'response.done', response: { id: 'old', status: 'completed', output } })
    conn.sendJson({ type: 'response.done', response: { id, status, output } })
    await waitUntil(() => !live.responseActive)
    if (status === 'completed' && itemStatus === 'completed') {
      assert.equal((await waitForToolOutput(conn, args.call_id)).status, 'executed')
      assert.deepEqual(proposed, [args.call_id])
    } else {
      assert.deepEqual(proposed, [])
      assert.equal(live.pendingCalls.size, 0)
    }
  }
})

test('unknown outcomes block retries until a new voice input is committed and transcribed', async (t) => {
  let scrolls = 0
  const session = new Session({
    focusToken: () => 'win-1',
    async plan(task) {
      if (task.rounds > 1) throw Error('未能确认目标变化')
      task.observe({ hash: 'first' })
      return task.live.actions
    },
    async perform() { scrolls++ },
  }, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, desktop: true, mode: 'vision', brain: 'single', countdown: false }
  const { live, conn } = await connectedRealtime(t, {
    onProposeActions: (entry) => submitRealtimeProposal(session, entry),
  })
  live.setScreenSharing(true)
  const scroll = async (id) => {
    const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
    conn.sendTool({
      name: LIVE_TOOL_NAME,
      call_id: id,
      arguments: JSON.stringify({ frameId, goal: 'scroll', actions: [{ name: 'scroll', dy: 120 }] }),
    })
    return waitForToolOutput(conn, id)
  }
  assert.equal((await scroll('first')).status, 'unknown')
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'new' })
  assert.equal((await scroll('retry')).reason, 'new_user_input_required')
  assert.equal(scrolls, 1)
  assert.equal(conn.received.some((m) => m.type === 'response.create'), false)
  conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'new' })
  assert.equal((await scroll('before-transcript')).reason, 'read_only_follow_up')
  assert.equal(scrolls, 1)
  conn.sendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'new', transcript: 'Scroll down.' })
  assert.equal((await scroll('new-instruction')).status, 'unknown')
  assert.equal(scrolls, 2)
})

test('focus loss between macOS typing chunks reports uncertain dispatch instead of a retryable failure', async (t) => {
  let pid = process.pid + 1
  let typed = ''
  const driver = openMac({ screen: {} }, null, {
    foreground: () => pid,
    counter: () => 0,
    pressed: () => false,
    screenLocked: () => false,
    unicode(bytes, _count, down) {
      if (down) {
        typed += bytes.toString('utf16le')
        pid++
      }
    },
    close() {},
  })
  t.after(() => driver.close())
  const session = new Session({
    focusToken: () => pid,
    async plan(task) {
      task.observe({ hash: 'first' })
      return task.live.actions
    },
    perform: (a, _cfg, signal) => driver.type(a.text, signal),
  }, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, desktop: true, mode: 'vision', brain: 'single', countdown: false }
  const { live, conn } = await connectedRealtime(t, {
    onProposeActions: (entry) => submitRealtimeProposal(session, entry),
  })
  live.setScreenSharing(true)
  const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
  conn.sendTool({
    name: LIVE_TOOL_NAME, call_id: 'partial',
    arguments: JSON.stringify({ frameId, goal: 'type', actions: [{ name: 'type', text: 'abcdefghijklmnopqrst' }] }),
  })
  await waitUntil(() => session.state.phase === 'review')
  session.review(session.state.id, true)
  const result = await waitForToolOutput(conn, 'partial')
  assert.equal(typed, 'abcdefghij')
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'post_action_focus_lost')
  assert.equal(result.executed, true)
  assert.equal(result.uncertain, true)
  assert.equal(result.verified, false)
  assert.deepEqual(result.executedActions, [])
})

test('manual and VAD interrupts exclude audio underruns and use the renderer clock for the interrupted item', async (t) => {
  const { FakeAudioContext, created } = createFakeAudioContext()
  const receipts = []
  const player = new LiveAudioPlayer(FakeAudioContext, { onIdle: (meta) => receipts.push(meta) })
  let now = 10_000
  const { live, conn } = await connectedRealtime(t, {
    onAudioChunk: (chunk) => player.enqueue(chunk),
    async onStopAudio(_reason, playback) {
      if (playback) return player.stopPlayback(playback)
      player.stop()
    },
  }, { now: () => now })
  const delta = Buffer.alloc(4800).toString('base64') // 100 ms
  for (const id of ['manual', 'vad']) {
    const chunk = { type: 'response.output_audio.delta', response_id: id, item_id: id, content_index: 0, delta }
    conn.sendJson({ type: 'response.created', response: { id } })
    conn.sendJson(chunk)
    await waitUntil(() => player.playing)
    const ctx = created[0]
    const start = ctx.currentTime
    ctx.currentTime = start + 0.1
    ctx.sources.at(-1).onended()
    ctx.currentTime = start + 0.5
    now += 500
    conn.sendJson(chunk)
    await waitUntil(() => player.playing)
    ctx.currentTime += 0.01
    // The main process thinks all audio is over. Even a late idle receipt
    // for the first chunk must not discard the still-playing second chunk.
    now += 150
    conn.sendJson({ type: 'response.done', response: { id, status: 'completed', output: [] } })
    await waitUntil(() => !live.responseActive)
    assert.equal(live.notifyPlaybackEnded(receipts.at(-1)), false)
    assert.equal(live.speaking, true)
    assert.equal(live.activeAudioItemId, id)
    assert.equal(player.playedMs(), 110)
    assert.equal(player.stopPlayback({ sessionId: live.sessionId, turnId: 'stale', itemId: id }), 0)
    assert.equal(player.playing, true)
    if (id === 'manual') {
      const playedMs = player.playedMs()
      player.stop()
      live.interrupt('user_interrupt', { playedMs })
    } else {
      conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'user' })
    }
    const msg = await conn.waitForMessage((m) => m.type === 'conversation.item.truncate' && m.item_id === id)
    assert.equal(msg.audio_end_ms, 110)
    assert.equal(player.playing, false)
  }
  player.close()
})

test('a final renderer receipt arriving before response.done still drains the turn', async (t) => {
  const { FakeAudioContext, created } = createFakeAudioContext()
  const player = new LiveAudioPlayer(FakeAudioContext, { onIdle: (meta) => live.notifyPlaybackEnded(meta) })
  const { live, conn } = await connectedRealtime(t, { onAudioChunk: (chunk) => player.enqueue(chunk) })
  conn.sendJson({ type: 'response.created', response: { id: 'early' } })
  conn.sendJson({
    type: 'response.output_audio.delta', response_id: 'early', item_id: 'audio', content_index: 0,
    delta: Buffer.alloc(4800).toString('base64'),
  })
  await waitUntil(() => player.playing)
  created[0].currentTime = 0.1
  created[0].sources[0].onended()
  conn.sendJson({ type: 'response.done', response: { id: 'early', status: 'completed', output: [] } })
  await waitUntil(() => !live.responseActive)
  assert.equal(live.speaking, false)
  assert.equal(live.activeAudioItemId, null)
  player.close()
})

test('strict official OpenAI credential isolation makes ZERO network requests for Codex, proxy, custom base URL, or third-party keys', () => {
  let socketConstructed = 0
  class SpySocket {
    constructor() {
      socketConstructed++
    }
  }

  const disallowedConfigs = [
    ['empty', loadConfig(devNull, {})],
    ['codex subscription only', loadConfig(devNull, { SKYDIVE_CODEX_ENABLED: '1' })],
    ['codex draftConfig', draftConfig({ provider: 'codex', model: '' })],
    ['proxy AUTH_TOKEN only', loadConfig(devNull, { BASE_URL: 'https://proxy.invalid/v1', AUTH_TOKEN: 'proxy-token' })],
    [
      'proxy BASE_URL overrides OPENAI_API_KEY',
      loadConfig(devNull, {
        BASE_URL: 'https://proxy.invalid/v1',
        AUTH_TOKEN: 'proxy-token',
        OPENAI_API_KEY: 'sk-should-not-cross-proxy',
      }),
    ],
    ['proxy draftConfig', draftConfig({ provider: 'proxy', baseUrl: 'https://proxy.invalid/v1', token: 'proxy-token', model: 'm1' })],
    [
      'custom OPENAI_BASE_URL redirect',
      loadConfig(devNull, {
        OPENAI_BASE_URL: 'https://custom-gateway.invalid/v1',
        OPENAI_API_KEY: 'sk-custom-gateway-key',
      }),
    ],
    [
      'custom path on api.openai.com',
      loadConfig(devNull, {
        OPENAI_BASE_URL: 'https://api.openai.com/custom',
        OPENAI_API_KEY: 'sk-custom-path-key',
      }),
    ],
    ['nvidia prefix in OPENAI_API_KEY', loadConfig(devNull, { OPENAI_API_KEY: 'nvapi-thirdparty-key-1234' })],
    ['gemini prefix in OPENAI_API_KEY', loadConfig(devNull, { OPENAI_API_KEY: 'AIzaSyThirdPartyKey123456' })],
    ['anthropic prefix in OPENAI_API_KEY', loadConfig(devNull, { OPENAI_API_KEY: 'sk-ant-api03-thirdpartykey' })],
    ['openrouter prefix in OPENAI_API_KEY', loadConfig(devNull, { OPENAI_API_KEY: 'sk-or-v1-thirdpartykey123' })],
    ['deepseek only', loadConfig(devNull, { DEEPSEEK_API_KEY: 'ds-key' })],
    ['gemini only', loadConfig(devNull, { GEMINI_API_KEY: 'AIza-key' })],
    ['anthropic only', loadConfig(devNull, { ANTHROPIC_API_KEY: 'sk-ant-key' })],
    ['openrouter only', loadConfig(devNull, { OPENROUTER_API_KEY: 'sk-or-key' })],
    ['nvidia draftConfig', draftConfig({ provider: 'nvidia', token: 'nvapi-key', model: 'nvidia/vlm' })],
    ['custom chat endpoint', loadConfig(devNull, { CHAT_BASE_URL: 'https://compat.invalid/v1', CHAT_API_KEY: 'compat-key' })],
  ]

  for (const [label, cfg] of disallowedConfigs) {
    assert.equal(hasExplicitOpenAiKey(cfg), false, `${label}: hasExplicitOpenAiKey must be false`)
    assert.equal(resolveOpenAiRealtimeApiKey(cfg), '', `${label}: resolveOpenAiRealtimeApiKey must be empty`)
    assert.equal(modelMenu(cfg).openaiRealtime, undefined, `${label}: modelMenu must not advertise openaiRealtime`)
    assert.throws(
      () => new OpenAiRealtimeSession({ config: cfg, tagFrame, Socket: SpySocket }),
      /官方 OpenAI API 密钥/,
      `${label}: constructor must reject before opening any socket`,
    )
  }

  for (const thirdPartyKey of [
    'nvapi-direct-key-1234',
    'AIzaSyDirectGeminiKey1234',
    'sk-ant-api03-directkey',
    'sk-or-v1-directkey123',
  ]) {
    assert.throws(
      () => new OpenAiRealtimeSession({ apiKey: thirdPartyKey, tagFrame, Socket: SpySocket }),
      /官方 OpenAI API 密钥/,
      `Direct { apiKey } must reject recognized third-party prefix: ${thirdPartyKey.slice(0, 8)}`,
    )
  }

  // Non-official remote WebSocket host must also be rejected with zero socket requests.
  const officialCfg = loadConfig(devNull, { OPENAI_API_KEY: 'sk-official-realtime-secret' })
  assert.equal(hasExplicitOpenAiKey(officialCfg), true)
  assert.equal(resolveOpenAiRealtimeApiKey(officialCfg), 'sk-official-realtime-secret')
  assert.deepEqual(modelMenu(officialCfg).openaiRealtime, {
    configured: true,
    model: DEFAULT_OPENAI_REALTIME_MODEL,
    voice: DEFAULT_OPENAI_REALTIME_VOICE,
    endpoint: OPENAI_REALTIME_ORIGIN,
  })
  assert.equal(JSON.stringify(modelMenu(officialCfg)).includes('sk-official-realtime-secret'), false)

  assert.throws(
    () =>
      new OpenAiRealtimeSession({
        config: officialCfg,
        endpoint: 'wss://evil-proxy.invalid/v1/realtime',
        tagFrame,
        Socket: SpySocket,
      }),
    /官方 wss:\/\/api\.openai\.com/,
  )
  assert.equal(socketConstructed, 0, 'Zero network socket attempts allowed when credentials or endpoint are disallowed')
})

test('OpenAiRealtimeSession handshake, 16kHz->24kHz PCM resampling, opt-in input_image screen share, and 24kHz audio downlink', async () => {
  const mock = await createMockRealtimeWsServer()
  const { FakeAudioContext, created } = createFakeAudioContext()
  const audio = new AudioCoordinator()
  let live
  const player = new LiveAudioPlayer(FakeAudioContext, {
    onIdle(meta) {
      live?.notifyPlaybackEnded(meta)
    },
  })
  const receivedChunks = []
  const transcripts = []

  // Verify 16kHz -> 24kHz linear resampling ratio and values.
  const ramp16k = new Float32Array([0, 0.5, 1.0, 0.5, 0, -0.5, -1.0, -0.5])
  const resampled24k = resampleFloat32(ramp16k, 16000, 24000)
  assert.equal(resampled24k.length, 12)
  assert.equal(resampled24k[0], 0)
  assert.ok(Math.abs(resampled24k[3] - 1.0) < 0.01)

  try {
    const connPromise = mock.nextConnection(0)
    const cfg = loadConfig(devNull, {
      OPENAI_API_KEY: 'sk-official-test-key',
      OPENAI_REALTIME_MODEL: 'gpt-realtime',
      OPENAI_REALTIME_VOICE: 'marin',
    })
    live = new OpenAiRealtimeSession(
      {
        config: cfg,
        model: cfg.openaiRealtimeModel,
        voice: cfg.openaiRealtimeVoice,
        endpoint: mock.endpoint,
        tagFrame,
      },
      {
        onAudioChunk(chunk) {
          receivedChunks.push(chunk)
          audio.claimOutput({ id: 'openai-realtime-audio', stop: () => player.stop() })
          player.enqueue(chunk)
        },
        onStopAudio(reason) {
          audio.stopOutput(reason)
        },
        onTranscript(entry) {
          transcripts.push(entry)
        },
      },
    )

    const readyPromise = live.connect()
    const conn = await connPromise

    // Authorization header only; API key never placed in URL query string.
    assert.equal(conn.headers.authorization, 'Bearer sk-official-test-key')
    assert.equal(conn.url.includes('sk-official-test-key'), false)
    assert.match(conn.url, /model=gpt-realtime/)

    const updateMsg = await conn.waitForMessage((m) => m.type === 'session.update')
    assert.equal(updateMsg.session.type, 'realtime')
    assert.equal(updateMsg.session.audio.input.format.rate, OPENAI_REALTIME_SAMPLE_RATE)
    assert.equal(updateMsg.session.audio.output.voice, 'marin')
    assert.equal(updateMsg.session.tools[0].name, LIVE_TOOL_NAME)

    conn.sendJson({ type: 'session.created', session: { id: 'sess_1' } })
    conn.sendJson({ type: 'session.updated', session: { id: 'sess_1' } })
    const status = await readyPromise
    assert.equal(status.ready, true)
    assert.equal(status.provider, 'openai')
    assert.equal(status.voice, 'marin')
    assert.equal(status.screenSharing, false)

    // Screen sharing is OFF by default; sendFrame must NOT transmit anything.
    assert.equal(live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true }), null)
    assert.equal(conn.received.some((m) => m.type === 'conversation.item.create'), false)

    // 16kHz PCM uplink streams continuously across chunks into 24kHz PCM16 Base64 via input_audio_buffer.append.
    live.setMicActive(true)
    const full16k = new Float32Array(320)
    for (let i = 0; i < full16k.length; i++) full16k[i] = Math.sin((i / 160) * Math.PI * 2) * 0.25
    const chunk1 = full16k.subarray(0, 160)
    const chunk2 = full16k.subarray(160, 320)
    assert.equal(live.pushAudio(chunk1, OPENAI_REALTIME_INPUT_RATE), true)
    const audioMsg1 = await conn.waitForMessage((m) => m.type === 'input_audio_buffer.append')
    assert.equal(live.pushAudio(chunk2, OPENAI_REALTIME_INPUT_RATE), true)
    await waitUntil(() => conn.received.filter((m) => m.type === 'input_audio_buffer.append').length === 2)
    const [msg1, msg2] = conn.received.filter((m) => m.type === 'input_audio_buffer.append')
    assert.equal(msg1.audio, audioMsg1.audio)
    const pcm1 = Buffer.from(msg1.audio, 'base64')
    const pcm2 = Buffer.from(msg2.audio, 'base64')
    assert.equal(pcm1.length, 239 * 2)
    assert.equal(pcm2.length, 240 * 2)
    // Verify streaming boundary sample at t = 159 + 1/3 matches continuous interpolation between chunk1[159] and chunk2[0].
    const expectedBoundary = Math.round((chunk1[159] + (chunk2[0] - chunk1[159]) * (1 / 3)) * 32767)
    assert.ok(Math.abs(pcm2.readInt16LE(0) - expectedBoundary) <= 1)
    // Standalone stateless encoder remains intact.
    assert.equal(Buffer.from(encodeRealtimeAudioBase64(chunk1, 16000, 24000), 'base64').length, 240 * 2)

    // Separate opt-in screen share enables input_image via conversation.item.create.
    live.setScreenSharing(true)
    const frameCtx = live.sendFrame(SAMPLE_JPEG, { displayId: 1, regionKey: '1:0,0,800x600', reliable: true })
    assert.ok(frameCtx?.frameId)
    const imgMsg = await conn.waitForMessage(
      (m) => m.type === 'conversation.item.create' && m.item?.content?.[0]?.type === 'input_image',
    )
    assert.ok(imgMsg.item.content[0].image_url.startsWith('data:image/jpeg;base64,'))

    // Downlink 24kHz audio playback (both GA response.output_audio.delta and beta response.audio.delta) + tail drain!
    const halfSecPcm = Buffer.alloc(24000, 10).toString('base64')
    conn.sendJson({ type: 'response.created', response: { id: 'resp_1' } })
    conn.sendJson({
      type: 'response.output_audio.delta',
      response_id: 'resp_1',
      item_id: 'item_audio_1',
      content_index: 0,
      delta: halfSecPcm,
    })
    conn.sendJson({
      type: 'response.audio.delta',
      response_id: 'resp_1',
      item_id: 'item_audio_1',
      content_index: 0,
      delta: Buffer.alloc(4800, 5).toString('base64'),
    })
    conn.sendJson({
      type: 'response.output_audio_transcript.done',
      response_id: 'resp_1',
      item_id: 'item_audio_1',
      transcript: '我看到了当前屏幕区域。',
    })
    conn.sendJson({ type: 'response.done', response: { id: 'resp_1', status: 'completed', output: [] } })

    await waitUntil(() => receivedChunks.length === 2)
    assert.equal(receivedChunks[0].sampleRate, 24000)
    assert.equal(player.playing, true)
    assert.equal(live.speaking, true, 'speaking stays true while WebAudio tail is draining')
    assert.equal(created[0].sampleRate, 24000)
    assert.equal(transcripts.at(-1).text, '我看到了当前屏幕区域。')

    // Drain WebAudio queue -> onIdle -> notifyPlaybackEnded clears speaking!
    for (const src of created[0].sources) src.onended()
    assert.equal(player.playing, false)
    assert.equal(live.speaking, false)

    live.close()
  } finally {
    await mock.close()
  }
})

test('out-of-order turns, duplicate call_id interception, and disconnect/reconnect NEVER replay old actions', async () => {
  const mock = await createMockRealtimeWsServer()
  let performCount = 0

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
    const live = new OpenAiRealtimeSession(
      { apiKey: 'sk-test-key', endpoint: mock.endpoint, tagFrame },
      {
        onProposeActions: (entry) => submitRealtimeProposal(session, entry),
      },
    )
    const ready1 = live.connect()
    const conn1 = await conn1Promise
    await conn1.waitForMessage((m) => m.type === 'session.update')
    conn1.sendJson({ type: 'session.updated' })
    await ready1
    const firstSessionId = live.sessionId
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // 1. Out-of-order stale turnId -> cancelled immediately with zero dispatch.
    conn1.sendTool({
      call_id: 'call-stale-turn',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        turnId: 't-old-99',
        frameId: live.frameContext.frameId,
        goal: 'Old click',
        actions: [{ name: 'click', x: 100, y: 100 }],
      }),
    })
    const staleOut = await waitForToolOutput(conn1, 'call-stale-turn')
    assert.equal(staleOut.status, 'cancelled')
    assert.equal(staleOut.reason, 'stale_turn')
    assert.equal(performCount, 0)

    // 2. Duplicate call_id (sent twice + echoed in response.done output) -> dispatched AT MOST ONCE.
    const dupArgs = JSON.stringify({
      frameId: live.frameContext.frameId,
      goal: 'Click once',
      actions: [{ name: 'click', x: 300, y: 300 }],
    })
    conn1.sendJson({ type: 'response.created', response: { id: 'resp_dup' } })
    conn1.sendJson({
      type: 'response.function_call_arguments.done',
      response_id: 'resp_dup',
      call_id: 'call-dup-1',
      name: LIVE_TOOL_NAME,
      arguments: dupArgs,
    })
    conn1.sendJson({
      type: 'response.function_call_arguments.done',
      response_id: 'resp_dup',
      call_id: 'call-dup-1',
      name: LIVE_TOOL_NAME,
      arguments: dupArgs,
    })
    conn1.sendJson({
      type: 'response.done',
      response: {
        id: 'resp_dup',
        status: 'completed',
        output: Array(2).fill({ type: 'function_call', call_id: 'call-dup-1', name: LIVE_TOOL_NAME, arguments: dupArgs }),
      },
    })
    await waitUntil(() => session.state.phase === 'review')
    assert.equal(live.pendingCalls.size, 1)

    // 3. Abrupt WebSocket drop cancels pending approval; reconnect NEVER replays old call_id!
    conn1.drop()
    await waitUntil(() => live.state === 'disconnected')
    assert.equal(live.screenSharing, false)
    assert.equal(live.pendingCalls.size, 0)
    assert.equal(session.state.phase, 'idle')
    assert.equal(performCount, 0)

    const conn2Promise = mock.nextConnection(1)
    const ready2 = live.reconnect()
    const conn2 = await conn2Promise
    await conn2.waitForMessage((m) => m.type === 'session.update')
    conn2.sendJson({ type: 'session.updated' })
    await ready2
    assert.notEqual(live.sessionId, firstSessionId)
    assert.equal(live.screenSharing, false)

    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    conn2.sendTool({
      call_id: 'call-dup-1',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Replayed click',
        actions: [{ name: 'click', x: 300, y: 300 }],
      }),
    })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(session.state.phase, 'idle')
    assert.equal(performCount, 0)

    live.close()
  } finally {
    await mock.close()
  }
})

function transcribe(conn, item_id, transcript) {
  conn.sendJson({ type: 'input_audio_buffer.committed', item_id })
  conn.sendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
}

async function followUpSession(t, pending) {
  const proposals = []
  const transcripts = []
  const { live, conn } = await connectedRealtime(t, {
    onTranscript: ({ text }) => transcripts.push(text),
    onProposeActions(entry) {
      proposals.push(entry.callId)
      if (pending && entry.callId === 'original') return pending.promise
      return { status: 'rejected', reason: 'mock_review' }
    },
  })
  live.setScreenSharing(true)
  const result = (id) => waitForToolOutput(conn, id)
  const click = (id, beforeDone, metadata) => {
    const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
    const [goal, x] = { save: ['Click Save', 400], new: ['Use Active', 700] }[id] ?? ['Choose Completed', 200]
    const args = { frameId, goal, actions: [{ name: 'click', x, y: 500 }] }
    conn.sendTool({ call_id: id, name: LIVE_TOOL_NAME, arguments: JSON.stringify(args) }, beforeDone, metadata)
  }
  return { live, conn, result, click, proposals, transcripts }
}

for (const text of [
  '你点了啥',
  'Which button did you just click',
  'Tell me which one you clicked.',
  'Completed.',
  'Uh',
  'Can you tell me which button you clicked?',
]) {
  test(`OpenAI keeps ambiguous speech and questions after interruption read-only — ${text}`, async (t) => {
    const pending = Promise.withResolvers()
    const { live, conn, result, click, proposals } = await followUpSession(t, pending)
    click('original')
    await waitUntil(() => proposals.length === 1)
    live.interrupt('barge_in')
    assert.equal((await result('original')).status, 'cancelled')
    pending.resolve({ status: 'executed', executed: true, verified: true })
    transcribe(conn, 'question', text)
    click('fresh')
    const out = await result('fresh')
    assert.deepEqual(proposals, ['original'])
    assert.equal(out.reason, 'read_only_follow_up')
    assert.equal(out.executed, false)
    assert.equal(conn.received.some((m) => m.type === 'response.create'), false)
    transcribe(conn, 'correction', 'Use Active instead.')
    click('new')
    assert.equal((await result('new')).reason, 'mock_review')
    assert.deepEqual(proposals, ['original', 'new'])
  })
}

for (const previous of ['response.create', 'pending transcription']) {
  test(`OpenAI blocks a late reply as soon as speech starts after ${previous}`, async (t) => {
    const { live, conn, result, click, proposals } = await followUpSession(t)
    live.setMicActive(true)
    if (previous === 'response.create') {
      transcribe(conn, 'first', 'Choose Completed.')
      click('original')
      assert.equal((await result('original')).reason, 'mock_review')
      await conn.waitForMessage((m) => m.type === 'response.create')
    } else {
      conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'first' })
    }
    const expected = [...proposals]
    conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'question' })
    conn.sendJson({
      type: 'conversation.item.input_audio_transcription.completed', item_id: 'first', transcript: 'Choose Completed.',
    })
    click('late')
    const out = await result('late')
    assert.deepEqual(proposals, expected)
    assert.equal(out.reason, 'read_only_follow_up')
    assert.equal(out.executed, false)
    conn.sendJson({ type: 'input_audio_buffer.speech_stopped', item_id: 'question' })
    transcribe(conn, 'question', 'Wait. What did you just click?')
    click('fresh')
    assert.equal((await result('fresh')).reason, 'read_only_follow_up')
    assert.deepEqual(proposals, expected)
    assert.equal(conn.received.filter((m) => m.type === 'response.create').length, expected.length)
    assert.equal(conn.received.some((m) => m.type === 'response.cancel' || m.type === 'conversation.item.truncate'), false)
    transcribe(conn, 'correction', 'Use Active instead.')
    click('new')
    assert.equal((await result('new')).reason, 'mock_review')
    assert.deepEqual(proposals, [...expected, 'new'])
  })
}

async function requestedFollowUp(t) {
  const wire = await followUpSession(t)
  transcribe(wire.conn, 'first', 'Choose Completed.')
  wire.click('original')
  assert.equal((await wire.result('original')).reason, 'mock_review')
  const request = await wire.conn.waitForMessage((m) => m.type === 'response.create')
  return { ...wire, request }
}

for (const text of ['Completed.', 'Uh', 'Can you click Save?']) {
  test(`OpenAI checks new speech in the response.create gap after commit — ${text}`, async (t) => {
    const { conn, click, result, proposals } = await requestedFollowUp(t)
    conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'next' })
    transcribe(conn, 'next', text)
    const command = text === 'Can you click Save?'
    const id = command ? 'save' : 'fresh'
    click(id)
    assert.equal((await result(id)).reason, command ? 'mock_review' : 'read_only_follow_up')
    assert.deepEqual(proposals, command ? ['original', 'save'] : ['original'])
    assert.equal(conn.received.some((m) => m.type === 'response.cancel' || m.type === 'conversation.item.truncate'), false)
  })
}

for (const timing of ['no new speech', 'before new transcript', 'after new transcript']) {
  test(`OpenAI identifies the requested tool follow-up arriving with ${timing}`, async (t) => {
    const { conn, click, result, proposals, request } = await requestedFollowUp(t)
    const complete = () => conn.sendJson({
      type: 'conversation.item.input_audio_transcription.completed', item_id: 'next', transcript: 'Can you click Save?',
    })
    if (timing !== 'no new speech') {
      conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'next' })
      conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'next' })
    }
    if (timing === 'after new transcript') complete()
    // Echo the actual client request metadata, as opposed to a VAD response.
    click('follow-up', undefined, request.response?.metadata)
    if (timing === 'before new transcript') complete()
    const outcome = await result('follow-up')
    if (timing === 'no new speech') {
      assert.equal(outcome.reason, 'mock_review')
      assert.deepEqual(proposals, ['original', 'follow-up'])
      return
    }
    assert.deepEqual(proposals, ['original'])
    assert.equal(outcome.reason, 'read_only_follow_up')
    assert.equal(conn.received.filter((m) => m.type === 'response.create').length, 1)
    click('save')
    assert.equal((await result('save')).reason, 'mock_review')
    assert.deepEqual(proposals, ['original', 'save'])
  })
}

test('OpenAI ignores an obsolete tool reply without retiring the current request', async (t) => {
  const { conn, click, result, proposals, request: first } = await requestedFollowUp(t)
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'next' })
  transcribe(conn, 'next', 'Click Save.')
  click('save')
  assert.equal((await result('save')).reason, 'mock_review')
  const next = await conn.waitForMessage((m) => m.type === 'response.create' && m !== first)
  click('obsolete', undefined, first.response.metadata)
  assert.equal((await result('obsolete')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, ['original', 'save'])
  click('current', undefined, next.response.metadata)
  assert.equal((await result('current')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'save', 'current'])
})

test('OpenAI ignores replayed recordings before and after the question is committed', async (t) => {
  const { conn, click, result, proposals } = await followUpSession(t)
  transcribe(conn, 'first', 'Choose Completed.')
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'abandoned' })
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'question' })
  transcribe(conn, 'first', 'Choose Completed.')
  transcribe(conn, 'late-commit', 'Choose Completed.')
  click('during-speech')
  assert.equal((await result('during-speech')).reason, 'read_only_follow_up')
  transcribe(conn, 'question', 'What did you click?')
  for (const id of ['first', 'abandoned', 'late-commit']) {
    transcribe(conn, id, 'Choose Completed.')
    click(id)
    assert.equal((await result(id)).reason, 'read_only_follow_up')
    assert.deepEqual(proposals, [])
  }
  transcribe(conn, 'correction', 'Use Active instead.')
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['new'])
})

test('OpenAI does not apply a new utterance to an already active response', async (t) => {
  const { conn, click, result, proposals } = await followUpSession(t)
  transcribe(conn, 'first', 'Choose Completed.')
  click('late', () => transcribe(conn, 'correction', 'Use Active instead.'))
  assert.equal((await result('late')).reason, 'read_only_follow_up')
  assert.deepEqual(proposals, [])
  click('new')
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['new'])
})

test('OpenAI duplicate VAD events leave a late polite request eligible for review exactly once', async (t) => {
  const { live, conn, click, result, proposals } = await followUpSession(t)
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'abandoned' })
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'save' })
  conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'save' })
  click('save')
  await waitUntil(() => live.pendingCalls.has('save') || findToolOutput(conn, 'save'))
  assert.equal(live.pendingCalls.has('save'), true)
  assert.deepEqual(proposals, [])
  conn.sendJson({ type: 'input_audio_buffer.speech_started', item_id: 'save' })
  transcribe(conn, 'save', 'Can you click Save?')
  assert.equal((await result('save')).reason, 'mock_review')
  assert.deepEqual(proposals, ['save'])
})

for (const scenario of ['command', 'question', 'interruption', 'new input', 'new frame', 'failed transcription', 'timeout']) {
  test(`OpenAI waits for ordinary input transcription after response.done — ${scenario}`, async (t) => {
    const proposals = []
    const { live, conn } = await connectedRealtime(t, {
      onProposeActions(entry) {
        proposals.push(entry.callId)
        return { status: 'rejected', reason: 'mock_review' }
      },
    }, scenario === 'timeout' ? { maxFrameAgeMs: 250 } : {})
    live.setScreenSharing(true)
    conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'save' })
    const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
    const args = { frameId, goal: 'Click Save', actions: [{ name: 'click', x: 700, y: 500 }] }
    const turn = live.turnId
    const tool = { call_id: 'first', name: LIVE_TOOL_NAME, arguments: JSON.stringify(args) }
    conn.sendTool(tool)
    const complete = (item_id, transcript) => conn.sendJson({
      type: 'conversation.item.input_audio_transcription.completed', item_id, transcript,
    })
    complete('unrelated', 'Click Save.')
    await waitUntil(() => live.pendingCalls.has('first') || conn.received.some((m) => m.item?.call_id === 'first'))
    assert.equal(live.pendingCalls.has('first'), true)
    assert.deepEqual(proposals, [])
    if (scenario === 'interruption') live.interrupt('barge_in')
    if (scenario === 'new input') transcribe(conn, 'next', 'Click Apply.')
    if (scenario === 'new frame') live.sendFrame(SAMPLE_JPEG, { force: true })
    if (scenario === 'failed transcription') {
      conn.sendJson({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'save' })
    }
    if (scenario !== 'timeout') complete('save', scenario === 'question' ? 'What did you click?' : 'Click Save.')
    const out = await waitForToolOutput(conn, 'first')
    if (scenario === 'command') assert.equal(out.reason, 'mock_review')
    else if (scenario === 'interruption') assert.equal(out.status, 'cancelled')
    else if (scenario === 'new frame') assert.equal(out.reason, 'frame_binding_unavailable')
    else {
      assert.equal(out.reason, 'read_only_follow_up')
      assert.notEqual(live.turnId, turn)
      assert.equal(conn.received.some((m) => m.type === 'response.create'), false)
    }
    assert.deepEqual(proposals, scenario === 'command' ? ['first'] : [])
    assert.equal(live.pendingCalls.size, 0)
  })
}

test('OpenAI accepts a new command whose transcript arrives after the previous question ends', async (t) => {
  const proposals = []
  const { live, conn } = await connectedRealtime(t, {
    onProposeActions(entry) {
      proposals.push(entry.callId)
      return { status: 'rejected', reason: 'mock_review' }
    },
  })
  live.setScreenSharing(true)
  transcribe(conn, 'question', 'What did you click?')
  const answeredTurn = live.turnId
  conn.sendJson({ type: 'response.created', response: { id: 'answer' } })
  conn.sendJson({ type: 'response.done', response: { id: 'answer', status: 'completed', output: [] } })
  await waitUntil(() => live.turnId !== answeredTurn)
  conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'next' })
  const { frameId } = live.sendFrame(SAMPLE_JPEG, { force: true })
  conn.sendTool({
    call_id: 'command',
    name: LIVE_TOOL_NAME,
    arguments: JSON.stringify({ frameId, goal: 'Save the file', actions: [{ name: 'click', x: 700, y: 500 }] }),
  })
  await waitUntil(() => live.pendingCalls.has('command'))
  assert.deepEqual(proposals, [])
  conn.sendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'next', transcript: 'Save the file.' })
  assert.equal((await waitForToolOutput(conn, 'command')).reason, 'mock_review')
  assert.deepEqual(proposals, ['command'])
})

test('an interrupted read-only follow-up cannot propose a click with a fresh frame and call ID', async (t) => {
  const pending = Promise.withResolvers()
  const { live, conn, result, click, proposals, transcripts } = await followUpSession(t, pending)
  click('original')
  await waitUntil(() => proposals.length === 1)
  live.interrupt('barge_in')
  assert.equal((await result('original')).status, 'cancelled')
  pending.resolve({ status: 'executed', executed: true, verified: true })

  conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'question' })
  conn.sendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'old', transcript: 'Click.' })
  click('early')
  const early = await result('early')
  conn.sendJson({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'question', transcript: 'Wait. What did you just click?',
  })
  click('follow-up')
  const blocked = await result('follow-up')
  assert.deepEqual(proposals, ['original'])
  assert.equal(early.reason, 'read_only_follow_up')
  assert.equal(early.executed, false)
  assert.equal(blocked.status, 'rejected')
  assert.equal(blocked.reason, 'read_only_follow_up')
  assert.equal(blocked.executed, false)
  assert.equal(live.pendingCalls.size, 0)

  // A different user input cannot release an answer already in progress.
  click('late', () => {
    transcribe(conn, 'other', 'Click Save.')
    // A duplicate start must not reclassify the old answer using the new input.
    conn.sendJson({ type: 'response.created', response: { id: 'resp_late' } })
  })
  assert.equal((await result('late')).reason, 'read_only_follow_up')
  click('original')
  click('follow-up')
  // Use the next transcript as a barrier. Each response invalidates its frame.
  transcribe(conn, 'barrier', 'What happened?')
  await waitUntil(() => transcripts.includes('What happened?'))
  click('direct')
  assert.equal((await result('direct')).reason, 'read_only_follow_up')
  assert.equal(conn.received.some((m) => m.type === 'response.create'), false)
  conn.sendJson({ type: 'input_audio_buffer.committed', item_id: 'again' })
  click('new', () => conn.sendJson({
    type: 'conversation.item.input_audio_transcription.completed', item_id: 'again', transcript: 'Use Active instead.',
  }))
  assert.equal((await result('new')).reason, 'mock_review')
  assert.deepEqual(proposals, ['original', 'new'])
  assert.equal(conn.received.filter((m) => m.item?.call_id === 'original').length, 1)
})

test('interrupts at all 3 timings (playback truncate, review cancel, pre-press cancel) and reports unknown (executed: true) mid-flight without retry', async () => {
  const mock = await createMockRealtimeWsServer()
  const { FakeAudioContext, created } = createFakeAudioContext()
  const audio = new AudioCoordinator()
  const player = new LiveAudioPlayer(FakeAudioContext)
  let fakeNow = 10_000
  let performCount = 0
  let prePressGate = null
  let inFlightGate = null
  let round2Fail = false
  let frameSeq = 1
  const receivedChunks = []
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
      if (round2Fail) throw Error('未能确认目标变化，请检查屏幕')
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
    live = new OpenAiRealtimeSession(
      { apiKey: 'sk-test-key', endpoint: mock.endpoint, tagFrame, now: () => fakeNow },
      {
        onAudioChunk(chunk) {
          receivedChunks.push(chunk)
          audio.claimOutput({ id: 'openai-realtime-audio', stop: () => player.stop() })
          player.enqueue(chunk)
        },
        onStopAudio(reason) {
          audio.stopOutput(reason)
        },
        onProposeActions: (entry) => submitRealtimeProposal(session, entry),
      },
    )

    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => m.type === 'session.update')
    conn.sendJson({ type: 'session.updated' })
    await ready
    live.setMicActive(true)
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // TIMING 1: Playback barge-in -> immediately sends response.cancel + conversation.item.truncate(audio_end_ms),
    // clears WebAudio, and drops late audio deltas from the cancelled response!
    // 1000ms of 24kHz PCM16 = 24,000 samples = 48,000 bytes.
    const oneSecPcm = Buffer.alloc(48000, 12).toString('base64')
    conn.sendJson({ type: 'response.created', response: { id: 'resp_speak' } })
    conn.sendJson({
      type: 'response.output_audio.delta',
      response_id: 'resp_speak',
      item_id: 'item_speak_1',
      content_index: 0,
      delta: oneSecPcm,
    })
    await waitUntil(() => player.playing === true)
    fakeNow += 320 // 320ms elapsed out of 1000ms buffered
    const prevTurn = live.turnId
    // Sustained loud user speech (>= 80ms @ 16kHz = 1280 samples).
    live.pushAudio(new Float32Array(1600).fill(0.25))

    const cancelMsg = await conn.waitForMessage((m) => m.type === 'response.cancel')
    assert.equal(cancelMsg.type, 'response.cancel')
    const truncateMsg = await conn.waitForMessage((m) => m.type === 'conversation.item.truncate')
    assert.equal(truncateMsg.item_id, 'item_speak_1')
    assert.equal(truncateMsg.content_index, 0)
    assert.equal(truncateMsg.audio_end_ms, 320)
    assert.equal(player.playing, false)
    assert.equal(audio.outputOwner, null)
    assert.equal(created[0].sources[0].stopped, true)
    assert.notEqual(live.turnId, prevTurn)

    // Late delta for the cancelled response must be dropped completely!
    const countBeforeLate = receivedChunks.length
    conn.sendJson({
      type: 'response.output_audio.delta',
      response_id: 'resp_speak',
      item_id: 'item_speak_1',
      content_index: 0,
      delta: oneSecPcm,
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(receivedChunks.length, countBeforeLate, 'Late audio delta from cancelled response must be dropped')
    assert.equal(player.playing, false)

    // TIMING 2: Interrupt (Esc) while awaiting user confirmation dialog!
    transcribe(conn, 'apply', 'Click Apply.')
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    conn.sendTool({
      call_id: 'call-review-esc',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Click Apply',
        actions: [{ name: 'click', x: 500, y: 500 }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    live.interrupt('escape')
    const outReview = await waitForToolOutput(conn, 'call-review-esc')
    assert.equal(outReview.status, 'cancelled')
    assert.equal(outReview.reason, 'escape')
    assert.equal(outReview.executed, false)
    assert.equal(performCount, 0)
    assert.equal(session.state.phase, 'idle')

    // TIMING 3: Interrupt right before dispatch (inside revalidatePlan before perform)!
    // Each timing exercises a different user request in the same call.
    const newTask = async (goal) => {
      const turn = live.turnId
      conn.sendJson({ type: 'input_audio_buffer.committed', item_id: goal })
      conn.sendJson({
        type: 'conversation.item.input_audio_transcription.completed', item_id: goal, transcript: 'New task: ' + goal,
      })
      await waitUntil(() => live.turnId !== turn)
    }
    await newTask('Click Confirm')
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    prePressGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    conn.sendTool({
      call_id: 'call-pre-press',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Click Confirm',
        actions: [{ name: 'click', x: 450, y: 450 }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    await prePressGate.entered.promise
    live.interrupt('barge_in')
    const outPrePress = await waitForToolOutput(conn, 'call-pre-press')
    assert.equal(outPrePress.status, 'cancelled')
    assert.equal(outPrePress.reason, 'barge_in')
    assert.equal(outPrePress.executed, false)
    assert.equal(performCount, 0)

    // TIMING 4A: Mid-flight interruption after perform started -> MUST report status: 'unknown', executed: true, NO retry!
    await newTask('Type draft')
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    inFlightGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    conn.sendTool({
      call_id: 'call-in-flight',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Type draft',
        actions: [{ name: 'type', text: 'hello' }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    await inFlightGate.entered.promise
    live.interrupt('barge_in')
    const outInFlight = await waitForToolOutput(conn, 'call-in-flight')
    assert.equal(outInFlight.status, 'unknown')
    assert.equal(outInFlight.reason, 'interrupted_in_flight')
    assert.equal(outInFlight.executed, true)
    assert.equal(outInFlight.uncertain, true)

    conn.sendTool({ call_id: 'unknown-retry', name: LIVE_TOOL_NAME, arguments: '{}' })
    assert.equal((await waitForToolOutput(conn, 'unknown-retry')).reason, 'new_user_input_required')

    // TIMING 4B: Post-action round 2 verification failure -> MUST report status: 'unknown', executed: true, NO auto-retry!
    await newTask('Click Save')
    round2Fail = true
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })
    conn.sendTool({
      call_id: 'call-r2-fail',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Click Save',
        actions: [{ name: 'click', x: 420, y: 420 }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    session.review(session.state.id, true)
    const outR2 = await waitForToolOutput(conn, 'call-r2-fail')
    assert.equal(outR2.status, 'unknown')
    assert.equal(outR2.executed, true)
    assert.equal(outR2.uncertain, true)
    assert.equal(performCount, 1, 'Must never auto-retry an unknown post-action outcome')
    assert.equal(conn.received.some((m) => m.type === 'response.create'), false)

    live.close()
  } finally {
    await mock.close()
  }
})

test('blocks desktop actions without screen share, rejects >5000ms stale frames, and blocks focus drift & footer targeting', async () => {
  const mock = await createMockRealtimeWsServer()
  let fakeNow = 50_000
  let currentFocus = 'app-1'
  let performCount = 0

  const firstPixels = Buffer.alloc(240 * 1440 * 4, 137)
  const nativeImage = {
    createFromDataURL: () => ({ getSize: () => ({ width: 240, height: 1440 }), toBitmap: () => firstPixels }),
    createFromBitmap: (bytes) => ({ toJPEG: () => deflateSync(bytes) }),
  }

  const host = {
    focusToken: () => currentFocus,
    async plan(task, signal) {
      signal.throwIfAborted()
      if (task.rounds === 1) {
        task.observe({ hash: 'f-1' })
        return task.live.actions.map((a) => ({ ...a }))
      }
      task.observe({ hash: 'f-2' })
      return [{ name: 'done', text: 'ok' }]
    },
    async perform(_a, _cfg, signal, assertFocus) {
      signal.throwIfAborted()
      assertFocus?.()
      performCount++
    },
  }
  const session = new Session(host, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, desktop: true, mode: 'vision', brain: 'single', countdown: false }

  try {
    const connPromise = mock.nextConnection(0)
    const live = new OpenAiRealtimeSession(
      {
        apiKey: 'sk-test-key',
        endpoint: mock.endpoint,
        maxFrameAgeMs: 5000,
        now: () => fakeNow,
        tagFrame: (frame, id) => tagLiveFrame(nativeImage, frame, id),
      },
      {
        onProposeActions: (entry) => submitRealtimeProposal(session, entry),
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => m.type === 'session.update')
    conn.sendJson({ type: 'session.updated' })
    await ready

    // 1. Screen share OFF -> rejected immediately with screen_share_disabled.
    conn.sendTool({
      call_id: 'call-no-share',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: '12345678',
        goal: 'Click',
        actions: [{ name: 'click', x: 500, y: 500 }],
      }),
    })
    const outNoShare = await waitForToolOutput(conn, 'call-no-share')
    assert.equal(outNoShare.status, 'rejected')
    assert.equal(outNoShare.reason, 'screen_share_disabled')
    assert.equal(performCount, 0)

    // 2. Enable screen share, send tagged frame, verify footer pixel stamping & non-enumerable metadata.
    live.setScreenSharing(true)
    const ctx = live.sendFrame(SAMPLE_JPEG, {
      displayId: 1,
      regionKey: 'full',
      focusToken: 'app-1',
      evidence: { tag: 'secret-ev' },
      reliable: true,
      force: true,
    })
    assert.match(ctx.frameId, /^\d{8}$/)
    assert.equal(Object.keys(ctx).includes('focusToken'), false)
    assert.equal(JSON.stringify(ctx).includes('secret-ev'), false)

    const imgMsg = await conn.waitForMessage(
      (m) => m.type === 'conversation.item.create' && m.item?.content?.[0]?.type === 'input_image',
    )
    const b64 = imgMsg.item.content[0].image_url.slice('data:image/jpeg;base64,'.length)
    const pixels = inflateSync(Buffer.from(b64, 'base64'))
    assert.ok(pixels.subarray(0, firstPixels.length).equals(firstPixels))
    assert.equal(pixels.length, firstPixels.length + 240 * 36 * 4)

    // Targeting the footer itself is rejected!
    conn.sendTool({
      call_id: 'call-footer',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: ctx.frameId,
        goal: 'Click footer',
        actions: [{ name: 'click', x: 500, y: 990 }],
      }),
    })
    const outFooter = await waitForToolOutput(conn, 'call-footer')
    assert.equal(outFooter.status, 'rejected')
    assert.equal(outFooter.reason, 'invalid_actions')

    // 3. Stale frame (> 5000 ms old) -> rejected with frame_binding_unavailable!
    fakeNow += 5001
    conn.sendTool({
      call_id: 'call-stale-frame',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: ctx.frameId,
        goal: 'Click stale',
        actions: [{ name: 'click', x: 500, y: 500 }],
      }),
    })
    const outStale = await waitForToolOutput(conn, 'call-stale-frame')
    assert.equal(outStale.status, 'rejected')
    assert.equal(outStale.reason, 'frame_binding_unavailable')
    assert.equal(performCount, 0)

    // 4. Fresh frame, but window focus drifts before approval -> blocked with focus_lost, zero dispatches!
    const fresh = live.sendFrame(SAMPLE_JPEG_2, {
      displayId: 1,
      regionKey: 'full',
      focusToken: 'app-1',
      reliable: true,
      force: true,
    })
    conn.sendTool({
      call_id: 'call-focus-drift',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: fresh.frameId,
        goal: 'Click Next',
        actions: [{ name: 'click', x: 500, y: 400 }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    currentFocus = 'other-window'
    session.review(session.state.id, true)
    const outFocus = await waitForToolOutput(conn, 'call-focus-drift')
    assert.equal(outFocus.status, 'failed')
    assert.equal(outFocus.reason, 'focus_lost')
    assert.equal(outFocus.executed, false)
    assert.equal(performCount, 0)

    live.close()
  } finally {
    await mock.close()
  }
})

test('single-brain Turbo mode STILL forces manual human confirmation for realtime voice message sends', async () => {
  const mock = await createMockRealtimeWsServer()
  let performCount = 0
  let frameSeq = 1
  let nextObservedLabel = ''

  const host = {
    focusToken: () => 'chat-app-1',
    focusName: () => 'Messages',
    async observeLabel() {
      return nextObservedLabel
    },
    async plan(task, signal) {
      signal.throwIfAborted()
      if (task.rounds === 1) {
        task.observe({ hash: 'f-' + frameSeq })
        task.recordEvidence({ id: frameSeq })
        return task.live.actions.map((a) => ({ ...a }))
      }
      frameSeq++
      task.observe({ hash: 'f-' + frameSeq })
      return [{ name: 'done', text: 'sent' }]
    },
    async perform(_a, _cfg, signal) {
      signal.throwIfAborted()
      performCount++
    },
  }

  const session = new Session(host, () => {}, { countdownMs: 0 })
  // Single-brain Turbo desktop vision configuration!
  session.config = {
    ...defaults,
    desktop: true,
    mode: 'vision',
    brain: 'single',
    askPolicy: 'turbo',
    turbo: true,
    countdown: false,
  }

  try {
    const connPromise = mock.nextConnection(0)
    const live = new OpenAiRealtimeSession(
      { apiKey: 'sk-test-key', endpoint: mock.endpoint, tagFrame },
      {
        onProposeActions: (entry) => submitRealtimeProposal(session, entry),
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => m.type === 'session.update')
    conn.sendJson({ type: 'session.updated' })
    await ready
    live.setScreenSharing(true)
    live.sendFrame(SAMPLE_JPEG, { displayId: 1, reliable: true, force: true })

    // Case 1: messageReview click via OpenAI Realtime under Turbo MUST require manual review!
    conn.sendTool({
      call_id: 'call-turbo-msg-review',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Send message to Alice',
        actions: [
          {
            name: 'click',
            x: 800,
            y: 900,
            messageReview: { recipient: 'Alice', text: 'See you at 5pm' },
          },
        ],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    assert.equal(session.task.voice, true, 'Realtime task must preserve voice: true')
    assert.equal(session.task.liveSource, 'openai-realtime', 'Realtime task must preserve external realtime tool source')
    assert.equal(session.task.activity.route, 'openai-realtime')
    assert.equal(performCount, 0, 'Turbo must NOT auto-send a realtime voice messageReview action')
    session.review(session.state.id, false)
    const out1 = await waitForToolOutput(conn, 'call-turbo-msg-review')
    assert.equal(out1.status, 'rejected')
    assert.equal(out1.reason, 'user_rejected')
    assert.equal(performCount, 0)

    // Case 2: Click on a "Send" / "发送" button via OpenAI Realtime under Turbo MUST require manual review!
    nextObservedLabel = 'Send'
    conn.sendTool({
      call_id: 'call-turbo-send-btn',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Click Send',
        actions: [{ name: 'click', x: 800, y: 900 }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    assert.equal(performCount, 0, 'Turbo must NOT auto-click a Send button from realtime voice')
    session.review(session.state.id, true)
    const out2 = await waitForToolOutput(conn, 'call-turbo-send-btn')
    assert.equal(out2.status, 'executed')
    assert.equal(out2.executed, true)
    assert.equal(performCount, 1)

    // Case 3: Enter key via OpenAI Realtime under Turbo MUST require manual review!
    nextObservedLabel = ''
    conn.sendTool({
      call_id: 'call-turbo-enter',
      name: LIVE_TOOL_NAME,
      arguments: JSON.stringify({
        frameId: live.frameContext.frameId,
        goal: 'Press Enter to send',
        actions: [{ name: 'key', key: 'enter' }],
      }),
    })
    await waitUntil(() => session.state.phase === 'review')
    assert.equal(performCount, 1, 'Turbo must NOT auto-press Enter from realtime voice')
    session.review(session.state.id, false)
    const out3 = await waitForToolOutput(conn, 'call-turbo-enter')
    assert.equal(out3.status, 'rejected')
    assert.equal(performCount, 1)

    live.close()
  } finally {
    await mock.close()
  }
})

test('AudioCoordinator guarantees single-source mic arbitration across PTT, Gemini Live, OpenAI Realtime, and TTS with zero dual capture', () => {
  const events = []
  const audio = new AudioCoordinator()
  let activeCaptures = new Set()

  const claim = (id) => {
    audio.claimInput({
      id,
      stop(reason) {
        activeCaptures.delete(id)
        events.push(['stop-in', id, reason])
      },
    })
    activeCaptures.add(id)
    assert.equal(activeCaptures.size, 1, `Expected single mic owner after claiming ${id}`)
  }

  // 1. Start PTT (local-mic) + local TTS.
  claim('local-mic')
  audio.claimOutput({ id: 'local-tts', stop: (r) => events.push(['stop-out', 'local-tts', r]) })

  // 2. Switch to OpenAI Realtime -> stops TTS and PTT immediately!
  claim('openai-realtime')
  assert.equal(audio.inputOwner.id, 'openai-realtime')
  assert.equal(activeCaptures.has('local-mic'), false)
  assert.equal(activeCaptures.has('openai-realtime'), true)

  // 3. OpenAI Realtime playback claims output, then switching to Gemini Live stops both OpenAI output and input!
  audio.claimOutput({ id: 'openai-realtime-audio', stop: (r) => events.push(['stop-out', 'openai-realtime-audio', r]) })
  claim('gemini-live')
  assert.equal(audio.inputOwner.id, 'gemini-live')
  assert.equal(activeCaptures.has('openai-realtime'), false)

  // 4. Switching back to PTT stops Gemini Live immediately!
  claim('local-mic')
  assert.equal(audio.inputOwner.id, 'local-mic')
  assert.equal(activeCaptures.has('gemini-live'), false)

  assert.deepEqual(events, [
    ['stop-out', 'local-tts', 'input-claimed'],
    ['stop-in', 'local-mic', 'superseded'],
    ['stop-out', 'openai-realtime-audio', 'input-claimed'],
    ['stop-in', 'openai-realtime', 'superseded'],
    ['stop-in', 'gemini-live', 'superseded'],
  ])
})

test('truncate audio_end_ms never exceeds exact sample duration across non-24-multiple chunks and LiveAudioPlayer resets clock per itemId', async () => {
  const mock = await createMockRealtimeWsServer()
  const { FakeAudioContext, created } = createFakeAudioContext()
  const player = new LiveAudioPlayer(FakeAudioContext)
  let fakeNow = 20_000

  try {
    const connPromise = mock.nextConnection(0)
    const live = new OpenAiRealtimeSession(
      { apiKey: 'sk-test-key', endpoint: mock.endpoint, tagFrame, now: () => fakeNow },
      {
        onAudioChunk(chunk) {
          player.enqueue(chunk)
        },
        onStopAudio() {
          player.stop()
        },
      },
    )
    const ready = live.connect()
    const conn = await connPromise
    await conn.waitForMessage((m) => m.type === 'session.update')
    conn.sendJson({ type: 'session.updated' })
    await ready

    // Send 50 small chunks of 25 samples each (50 bytes) = 1250 samples total @ 24kHz.
    // Exact server duration = floor(1250 * 1000 / 24000) = 52 ms (summing ceil per chunk would falsely yield 100 ms!).
    const tinyChunk = Buffer.alloc(50, 4).toString('base64')
    conn.sendJson({ type: 'response.created', response: { id: 'resp_tiny' } })
    for (let i = 0; i < 50; i++) {
      conn.sendJson({
        type: 'response.output_audio.delta',
        response_id: 'resp_tiny',
        item_id: 'item_tiny_1',
        content_index: 0,
        delta: tinyChunk,
      })
    }
    await waitUntil(() => live.audioBufferedSamples === 1250)

    // Advance wall clock far past actual item duration and also pass an oversized explicit playedMs.
    fakeNow += 500
    live.interrupt('user_interrupt', { playedMs: 999 })
    const truncateMsg = await conn.waitForMessage((m) => m.type === 'conversation.item.truncate')
    assert.equal(truncateMsg.item_id, 'item_tiny_1')
    assert.equal(truncateMsg.audio_end_ms, 52, 'audio_end_ms must never exceed exact sample-based item duration')

    // Verify LiveAudioPlayer resets playback clock when a new itemId arrives in the same sessionId & turnId.
    const pcm200ms = Buffer.alloc(4800 * 2, 7).toString('base64') // 4800 samples @ 24kHz = 200 ms
    player.enqueue({ data: pcm200ms, sampleRate: 24000, sessionId: 'rt-1', turnId: 't1', itemId: 'item_1' })
    const ctx = created[0]
    ctx.currentTime = 0.08
    assert.equal(player.playedMs(), 80)

    // Post-tool follow-up item_2 arrives later in the same turn (t = 2.0s).
    ctx.currentTime = 2.0
    player.enqueue({ data: pcm200ms, sampleRate: 24000, sessionId: 'rt-1', turnId: 't1', itemId: 'item_2' })
    ctx.currentTime = 2.075
    assert.equal(player.playedMs(), 75, 'item_2 must not inherit item_1 turnStartTime')
    ctx.currentTime = 3.5
    assert.equal(player.playedMs(), 200, 'playedMs must be bounded by active item scheduled sample duration')

    live.close()
  } finally {
    await mock.close()
  }
})

test('desktop/main.mjs and tools/stage-app.mjs register OpenAI Realtime and enforce credential/capture guards', () => {
  const stageSrc = readFileSync(new URL('../tools/stage-app.mjs', import.meta.url), 'utf8')
  const mainSrc = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8')
  assert.match(stageSrc, /'openai-realtime\.mjs'/)
  assert.match(mainSrc, /resolveOpenAiRealtimeApiKey\(config\)/)
  assert.match(mainSrc, /id: 'openai-realtime'/)
  assert.match(mainSrc, /createOverlayCaptureGuard/)
  assert.match(mainSrc, /if \(hasInput && task\.config\.mode === 'local'\)/)
  assert.match(mainSrc, /if \(session\.config\.mode === 'local' && !session\.config\.guide\)/)
})
