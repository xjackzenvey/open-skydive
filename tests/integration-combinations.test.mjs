import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveOpenAiRealtimeApiKey, validateOpenAiRealtimeEndpoint } from '../desktop/openai-realtime.mjs'
import { selectControlNumberTargets } from '../desktop/control-numbers.mjs'
import { makeBenchmarkControlObservation } from '../tools/benchmark-suite.mjs'
import { Session, defaults } from '../src/session.mjs'
import { observedLabel, toPoint } from '../src/actions.mjs'
import { quickPlan } from '../src/fast.mjs'
import { Control, applyControlCapabilitiesToSettings } from '../desktop/control.mjs'
import { snapshotWithMeta } from '../desktop/capture.mjs'
import { createOverlayCaptureGuard } from '../desktop/virtual-pointer.mjs'
import { loadConfig, selectModel } from '../desktop/config.mjs'
import { createSetup } from '../desktop/setup.mjs'
import { nativePlanner } from '../desktop/native-route.mjs'
import { AudioCoordinator } from '../desktop/duplex.mjs'
import { LocalTts } from '../desktop/tts.mjs'
import { SpeechPool } from '../desktop/speech-pool.mjs'
import { PttSession } from '../desktop/ptt.mjs'
import { createBridgeController, readBridgeDiscovery } from '../desktop/bridge.mjs'
import { createTrayController } from '../desktop/tray.mjs'
import { evaluateWaylandCapabilities } from '../desktop/wayland.mjs'
import { isEligibleAxPlan } from '../desktop/ax.mjs'
import { createMacAxReader } from '../desktop/ax-macos.mjs'
import { makeFakeAxApi } from '../tools/ax-test-helpers.mjs'

function makeDisplay(overrides = {}) {
  return {
    id: 101,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 0, width: 1440, height: 870 },
    size: { width: 1440, height: 900 },
    scaleFactor: 2,
    ...overrides,
  }
}

function makePanel(bounds = { x: 920, y: 14, width: 500, height: 144 }) {
  let focused = false
  return {
    getBounds: () => ({ ...bounds }),
    isFocused: () => focused,
    blur: () => {
      focused = false
    },
  }
}

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (str) => Buffer.from(str, 'utf8'),
    decryptString: (buf) => buf.toString('utf8'),
  }
}

test('Combo 1: smart askPolicy + virtual pointer aims without moving OS cursor on review and borrows/returns on approved click', async () => {
  const display = makeDisplay()
  const cursor = { x: 80, y: 80, buttons: 0, esc: false, typing: false }
  const moves = []
  const clicks = []
  const marks = []

  const driver = {
    sample: () => ({ ...cursor }),
    foreground: () => 'win-browser',
    activate: () => {},
    move: (pos) => {
      cursor.x = pos.x
      cursor.y = pos.y
      moves.push({ ...pos })
    },
    button: (btn, down, pos, count) => {
      clicks.push({ btn, down, x: pos.x, y: pos.y, count })
    },
    wheel: () => {},
    key: () => {},
    type: async () => {},
    close: () => {},
  }

  const control = new Control(
    { screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display } },
    makePanel(),
    {
      displayId: display.id,
      overlay: (m) => marks.push(m),
      focus: () => {},
      escape: () => {},
      user: () => {},
      fault: (err) => {
        throw Error(String(err))
      },
    },
    () => driver,
    'darwin',
  )

  try {
    let planRound = 0
    const session = new Session(
      {
        focusToken: () => 'win-browser',
        focusName: () => 'Browser',
        recheck() {},
        plan: async (task) => {
          await task.observeAfterInput(async () => 'frame-' + task.rounds, String)
          task.recordEvidence({ frame: task.rounds })
          planRound++
          if (planRound === 1) {
            return [{ name: 'click', x: 200, y: 200, [observedLabel]: 'Search' }]
          }
          if (planRound === 2) {
            return [{ name: 'click', x: 500, y: 500 }]
          }
          if (planRound === 3) return [{ name: 'done', text: 'Done' }]
          return [{ name: 'click', x: 400, y: 400, review: 'Delete account' }]
        },
        perform: (a, cfg, sig, assertFocus, beforePress, verifyAx) =>
          control.perform(a, cfg, sig, assertFocus, beforePress, verifyAx),
        mark: (m) => marks.push(m),
      },
      () => {},
    )
    session.config = { ...defaults, desktop: true, mode: 'vision', askPolicy: 'smart', autoOrdinary: true, countdown: false }
    session.observeFocus('win-browser')

    const first = session.submit('search and click target')
    for (let i = 0; i < 60 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(session.state.phase, 'review')
    assert.equal(clicks.filter((c) => c.down).length, 1)
    const searchPt = toPoint({ x: 200, y: 200 }, control.area)
    assert.deepEqual({ x: clicks[0].x, y: clicks[0].y }, searchPt)
    assert.deepEqual({ x: cursor.x, y: cursor.y }, { x: 80, y: 80 })

    session.review(session.state.id, true)
    await first
    assert.equal(session.state.phase, 'done')
    assert.equal(clicks.filter((c) => c.down).length, 2)
    const secondPt = toPoint({ x: 500, y: 500 }, control.area)
    const secondDown = clicks.filter((c) => c.down)[1]
    assert.deepEqual({ x: secondDown.x, y: secondDown.y }, secondPt)
    assert.deepEqual({ x: cursor.x, y: cursor.y }, { x: 80, y: 80 })
    assert.ok(marks.some((m) => m.name === 'pointer' && m.state === 'aim'))
    assert.ok(marks.some((m) => m.name === 'pointer' && m.state === 'click'))

    session.config = { ...session.config, askPolicy: 'turbo', turbo: true }
    const second = session.submit('delete account')
    for (let i = 0; i < 60 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(session.state.phase, 'review')
    assert.deepEqual({ x: cursor.x, y: cursor.y }, { x: 80, y: 80 })
    session.review(session.state.id, false)
    await second
    assert.equal(clicks.filter((c) => c.down).length, 2)
  } finally {
    control.close()
  }
})

test('Combo 2: Gemini Vision, loopback local model, and Codex routes obey askPolicy and Turbo safety floor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-combo2-'))
  try {
    const cfg = loadConfig(join(dir, 'missing.env'), {
      GEMINI_API_KEY: 'AIzaSyTestKeyForIntegration000000000000',
      GEMINI_MODEL: 'gemini-2.5-flash',
      CHAT_BASE_URL: 'http://127.0.0.1:11434/v1',
      CHAT_MODEL: 'qwen2.5vl:7b',
      SKYDIVE_CODEX_ENABLED: '1',
      SKYDIVE_CODEX_MODEL: 'gpt-5.4',
    })
    const geminiAdapter = selectModel(cfg, 'gemini')
    const localAdapter = selectModel(cfg, 'chat')
    const codexAdapter = selectModel(cfg, 'codex')
    assert.equal(geminiAdapter.model, 'gemini-2.5-flash')
    assert.equal(localAdapter.chatUrl.origin, 'http://127.0.0.1:11434')
    assert.equal(codexAdapter.codex, true)

    let sizeCalls = 0
    const size = () => {
      sizeCalls++
      return { width: 1280, height: 800 }
    }
    assert.equal(typeof nativePlanner('gemini', geminiAdapter, size), 'function')
    assert.equal(typeof nativePlanner('chat', localAdapter, size), 'function')
    assert.equal(typeof nativePlanner('codex', codexAdapter, size), 'function')
    assert.equal(sizeCalls, 0)

    const executed = []
    const session = new Session(
      {
        focusToken: () => 'win-mail',
        focusName: () => 'Mail',
        recheck() {},
        plan: async (task) => {
          await task.observeAfterInput(async () => 'mail-' + task.rounds, String)
          task.recordEvidence({ frame: task.rounds })
          return task.rounds === 1
            ? [{ name: 'key', key: 'enter', messageReview: { recipient: 'Alice', text: 'Send email' } }]
            : [{ name: 'done', text: 'Sent' }]
        },
        perform: async (a) => {
          executed.push(a.name)
        },
        mark: () => {},
      },
      () => {},
    )
    session.config = { ...defaults, desktop: true, mode: 'vision', modelSlot: 'codex', askPolicy: 'turbo', turbo: true }
    session.observeFocus('win-mail')
    const run = session.submit('send email', { voice: true })
    for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(session.state.phase, 'review')
    assert.equal(executed.length, 0)
    session.review(session.state.id, false)
    await run
    assert.equal(executed.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Combo 3: AudioCoordinator mutual exclusion between local speech/TTS and Live/Realtime voice + Session safety floor', async () => {
  const audio = new AudioCoordinator()
  const stopped = []
  audio.claimInput({ id: 'local-mic', stop: (r) => stopped.push(['local-mic', r]) })
  audio.claimOutput({ id: 'local-tts', stop: (r) => stopped.push(['local-tts', r]) })

  audio.claimInput({ id: 'live-voice', stop: (r) => stopped.push(['live-voice', r]) })
  audio.claimOutput({ id: 'live-voice-audio', stop: (r) => stopped.push(['live-voice-audio', r]) })
  assert.equal(audio.inputOwner?.id, 'live-voice')
  assert.equal(audio.outputOwner?.id, 'live-voice-audio')
  assert.deepEqual(stopped.slice(0, 2), [
    ['local-tts', 'input-claimed'],
    ['local-mic', 'superseded'],
  ])

  const tts = new LocalTts({
    enabled: false,
    spawnImpl: () => {
      throw Error('must not spawn when disabled')
    },
  })
  assert.equal(tts.status().enabled, false)

  const dispatched = []
  let settledOutcome = null
  const session = new Session(
    {
      plan: async (task) => (task.rounds === 1 ? task.live.actions : [{ name: 'done', text: 'Done' }]),
      perform: async (a) => {
        dispatched.push(a)
      },
      mark: () => {},
    },
    () => {},
  )
  session.config = { ...defaults, desktop: true, mode: 'vision', askPolicy: 'smart', autoOrdinary: true }
  session.observeFocus('win-terminal')
  const run = session.submit('run rm', {
    voice: true,
    live: {
      callId: 'call-1',
      actions: [{ name: 'type', text: 'rm -rf /tmp/demo' }],
      settle: (res) => {
        settledOutcome = res
      },
    },
  })
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(session.state.phase, 'review')
  assert.equal(dispatched.length, 0)
  session.review(session.state.id, false)
  await run
  assert.equal(dispatched.length, 0)
  assert.equal(settledOutcome?.status, 'rejected')
  assert.equal(settledOutcome?.executed, false)
})

test('Combo 4: MCP auto-discovery + secondary display overlay-hidden capture + tray hide 403 suspension & resume', async () => {
  const base = mkdtempSync(join(tmpdir(), 'skydive-combo4-'))
  // Let the bridge create its own private directory and apply the host's permissions.
  const discovery = { dir: join(base, 'mcp'), env: { LOCALAPPDATA: base } }
  let overlayHiddenDuringCapture = false
  let overlayCurrentlyHidden = false
  const guard = createOverlayCaptureGuard({
    isAlive: () => true,
    clearPointer: () => {},
    hideWindow: () => {
      overlayCurrentlyHidden = true
    },
    restoreWindow: () => {
      overlayCurrentlyHidden = false
    },
    settleMs: 1,
    clearGraceMs: 0,
  })
  guard.noteMark({ name: 'pointer', state: 'aim', x: 100, y: 100, preview: true })

  function makeFakeImg(width, height) {
    return {
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      toBitmap: () => Buffer.alloc(width * height * 4, 180),
      crop: (r) => makeFakeImg(r.width, r.height),
      resize: ({ width: rw, height: rh }) => makeFakeImg(rw || width, rh || height),
      toJPEG: () => Buffer.from('jpeg-bytes'),
    }
  }
  const primary = makeDisplay({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } })
  const secondary = makeDisplay({ id: 2, bounds: { x: -1440, y: 0, width: 1440, height: 900 } })
  const fakeThumb = makeFakeImg(2880, 1800)
  const fakePlatform = {
    screen: { getAllDisplays: () => [primary, secondary], getPrimaryDisplay: () => primary },
    desktopCapturer: {
      getSources: async () => {
        overlayHiddenDuringCapture = overlayCurrentlyHidden
        return [
          { id: 'screen:1:0', display_id: '1', thumbnail: fakeThumb },
          { id: 'screen:2:0', display_id: '2', thumbnail: fakeThumb },
        ]
      },
    },
    nativeImage: {
      createFromBitmap: (_buf, { width, height }) => makeFakeImg(width, height),
    },
  }
  const fakeControl = {
    display: secondary,
    area: secondary.bounds,
    capabilities: { captureSource: 'electron' },
    assertDisplay: () => {},
  }
  const fakePanel = makePanel({ x: -500, y: 14, width: 480, height: 144 })

  let trayRef = null
  const bridge = createBridgeController({
    ...discovery,
    handlers: {
      status: () => ({
        desktop: !trayRef?.isHidden(),
        displayId: secondary.id,
      }),
      observe: async (sig) => {
        const meta = await snapshotWithMeta(fakePlatform, fakeControl, fakePanel, null, sig, false, { overlay: guard })
        return meta.image
      },
      annotate: () => {},
      act: () => ({ phase: 'review' }),
      submit: () => ({ phase: 'review' }),
      stop: () => {},
    },
  })

  let winVisible = true
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => winVisible,
    isMinimized: () => false,
    hide: () => {
      winVisible = false
    },
    show: () => {
      winVisible = true
    },
    restore: () => {},
    focus: () => {},
  }
  class FakeTray {
    setToolTip() {}
    setContextMenu() {}
    on() {}
    destroy() {}
  }
  trayRef = createTrayController({
    electron: {
      Tray: FakeTray,
      Menu: { buildFromTemplate: (t) => t },
      nativeImage: {
        createFromPath: () => ({ isEmpty: () => false, resize: () => ({ setTemplateImage() {} }) }),
        createFromDataURL: () => ({ resize: () => ({ setTemplateImage() {} }) }),
      },
    },
    app: { setLoginItemSettings() {}, getLoginItemSettings: () => ({ openAtLogin: false }), dock: { hide() {}, show: async () => {} } },
    directory: base,
    iconPath: join(base, 'icon.png'),
    platform: 'darwin',
    hooks: {
      getWindow: () => fakeWin,
      isMicOn: () => false,
      isDesktopActive: () => true,
      isSelecting: () => false,
      hasGlobalShortcut: () => true,
      canRevealListen: () => false,
      onStopAll: () => bridge.suspendDesktop('Hidden to tray'),
      onResumeDesktopGate: () => {},
      onRevealWindow: () => {
        winVisible = true
      },
      onToggleVoice: () => {},
      onEmergencyStop: () => {},
      onStatusChange: () => {},
      onQuit: () => {},
    },
  })

  try {
    const st = await bridge.setDiscovery(true)
    assert.equal(st.enabled, true)
    const disc = readBridgeDiscovery(discovery)
    assert.equal(disc.ok, true)
    const headers = { authorization: `Bearer ${disc.token}` }

    const obs1 = await fetch(`http://127.0.0.1:${disc.port}/v1/observe`, { headers })
    assert.equal(obs1.status, 200)
    assert.equal(overlayHiddenDuringCapture, true)
    assert.equal(overlayCurrentlyHidden, false)

    trayRef.setPreferences({ trayEnabled: true })
    assert.equal(trayRef.hideToTray('close'), true)

    const obs2 = await fetch(`http://127.0.0.1:${disc.port}/v1/observe`, { headers })
    assert.equal(obs2.status, 403)
    const statusHidden = await (await fetch(`http://127.0.0.1:${disc.port}/v1/status`, { headers })).json()
    assert.equal(statusHidden.desktop, false)
    assert.equal(statusHidden.suspended, true)

    trayRef.reveal()
    bridge.resumeDesktop()
    const obs3 = await fetch(`http://127.0.0.1:${disc.port}/v1/observe`, { headers })
    assert.equal(obs3.status, 200)
  } finally {
    trayRef.destroy()
    await bridge.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Combo 5: Wayland pointer-only skips borrow-return cleanly, hides overlay during PipeWire captureFrame, and guide-only locks settings', async () => {
  const display = makeDisplay({ id: 77, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } })
  const pointerCaps = evaluateWaylandCapabilities(
    {
      devices: 2,
      streams: [{ nodeId: 42, width: 1920, height: 1080 }],
      pipewireCaptureAvailable: true,
    },
    {
      emergencyStopAvailable: true,
      verifiedElectronCapture: false,
    },
  )
  assert.equal(pointerCaps.mode, 'pointer-only')
  assert.equal(pointerCaps.pointerBorrowReturn, false)
  assert.equal(pointerCaps.pointerSample, false)

  const events = []
  let overlayHiddenOnPipeWire = false
  let hiddenFlag = false
  const guard = createOverlayCaptureGuard({
    isAlive: () => true,
    clearPointer: () => {},
    hideWindow: () => {
      hiddenFlag = true
    },
    restoreWindow: () => {
      hiddenFlag = false
    },
    settleMs: 1,
    clearGraceMs: 0,
  })
  guard.noteMark({ name: 'mark', x: 50, y: 50 })

  function makePwImg(width, height) {
    return {
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      toBitmap: () => Buffer.alloc(width * height * 4, 200),
      crop: (r) => makePwImg(r.width, r.height),
      resize: ({ width: rw, height: rh }) => makePwImg(rw || width, rh || height),
      toJPEG: () => Buffer.from('pw'),
    }
  }

  const waylandDriver = {
    capabilities: pointerCaps,
    display,
    sample: () => ({ x: null, y: null, buttons: null, esc: null, typing: null }),
    foreground: () => null,
    captureFrame: async () => {
      overlayHiddenOnPipeWire = hiddenFlag
      return { bitmap: Buffer.alloc(1920 * 1080 * 4, 200), width: 1920, height: 1080 }
    },
    move: async (pt) => {
      events.push(['move', pt.x, pt.y])
    },
    button: async (btn, down, pt) => {
      events.push(['button', btn, down, pt.x, pt.y])
    },
    wheel: async (dy) => {
      events.push(['wheel', dy])
    },
    key: async () => {
      throw Error('must not be called')
    },
    type: async () => {
      throw Error('must not be called')
    },
    close: () => {},
  }

  const control = new Control(
    { screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display } },
    makePanel({ x: 1400, y: 14, width: 500, height: 144 }),
    {
      displayId: display.id,
      overlay: () => {},
      focus: () => {},
      escape: () => {},
      user: () => {},
      fault: (e) => {
        throw Error(String(e))
      },
    },
    () => waylandDriver,
    'linux',
  )

  try {
    const fakePlatform = {
      screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
      desktopCapturer: { getSources: async () => [] },
      nativeImage: {
        createFromBitmap: (_buf, { width, height }) => makePwImg(width, height),
      },
    }
    await snapshotWithMeta(
      fakePlatform,
      control,
      makePanel({ x: 1400, y: 14, width: 500, height: 144 }),
      null,
      new AbortController().signal,
      false,
      { overlay: guard },
    )
    assert.equal(overlayHiddenOnPipeWire, true)
    assert.equal(hiddenFlag, false)

    const expectedPt = toPoint({ x: 250, y: 300 }, control.area)
    await control.perform({ name: 'click', x: 250, y: 300 }, { guide: false, speed: 'fast' }, new AbortController().signal)
    assert.deepEqual(events, [
      ['move', expectedPt.x, expectedPt.y],
      ['button', 'left', true, expectedPt.x, expectedPt.y],
      ['button', 'left', false, expectedPt.x, expectedPt.y],
    ])
    assert.equal(control.lastBorrowMetrics, null)

    await assert.rejects(
      () => control.perform({ name: 'type', text: 'hello' }, { guide: false, speed: 'fast' }, new AbortController().signal),
      /焦点归属/,
    )

    const locked = applyControlCapabilitiesToSettings(
      { guide: false, askPolicy: 'turbo', turbo: true, autoOrdinary: true, fastClicks: true, continuous: true },
      { mode: 'guide-only' },
    )
    assert.equal(locked.guide, true)
    assert.equal(locked.askPolicy, 'always')
    assert.equal(locked.turbo, false)
    assert.equal(locked.autoOrdinary, false)
  } finally {
    control.close()
  }
})

test('Combo 6: pre-warmed SpeechPool coexists with flush() and PTT drain() finalization without dropping or duplicating commands', async () => {
  class MockWorker {
    constructor() {
      this.handlers = { message: [], error: [], exit: [] }
      this.messages = []
      this.partial = ''
    }
    on(ev, fn) {
      this.handlers[ev].push(fn)
    }
    emit(data) {
      for (const fn of this.handlers.message) fn(data)
    }
    postMessage(msg) {
      this.messages.push(msg)
      if (msg.type === 'warm') {
        queueMicrotask(() => this.emit({ warmed: true }))
      } else if (msg.type === 'start') {
        this.gen = msg.generation
        queueMicrotask(() => this.emit({ generation: msg.generation, ready: true }))
      } else if (msg.type === 'pcm') {
        this.partial = 'click Sunset'
        this.emit({ generation: msg.generation, text: 'click Sun', final: false })
      } else if (msg.type === 'flush') {
        this.partial = ''
      } else if (msg.type === 'drain') {
        if (this.partial) {
          this.emit({ generation: msg.generation, text: this.partial, final: true })
          this.partial = ''
        }
        this.emit({ generation: msg.generation, drained: true })
      }
    }
    terminate() {
      return Promise.resolve(0)
    }
  }

  const pool = new SpeechPool(MockWorker)
  const committed = []
  const discarded = []
  const ptt = new PttSession({
    onPartial: () => {},
    onCommit: (text) => committed.push(text),
    onDiscard: (reason) => discarded.push(reason),
    onCancel: () => {},
  })

  try {
    await new Promise((resolveWarm) => pool.warm({ path: 'mock-speech-pack', speed: 'fast', onWarm: resolveWarm }))
    assert.equal(pool.state, 'warm')

    ptt.begin('ptt-1')
    pool.start({
      path: 'mock-speech-pack',
      speed: 'fast',
      onReady: () => {},
      onError: (e) => {
        throw e
      },
      onText: (text, final) => ptt.onTranscript(text, final),
    })
    pool.push(new Float32Array([0.2, 0.3]))
    const res = await ptt.commit('ptt-1', { drain: () => pool.drain() })
    assert.equal(res.committed, true)
    assert.deepEqual(committed, ['click Sunset'])
    assert.deepEqual(discarded, [])

    let toggleTranscripts = 0
    pool.start({
      path: 'mock-speech-pack',
      speed: 'fast',
      onReady: () => {},
      onError: (e) => {
        throw e
      },
      onText: () => {
        toggleTranscripts++
      },
    })
    pool.flush()
    assert.equal(toggleTranscripts, 0)
  } finally {
    pool.close()
  }
})

test('Combo 7: offline keyless first launch runs local commands with zero credentials and zero cloud routes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-combo7-'))
  try {
    const cfg = loadConfig(join(dir, 'missing.env'), {})
    assert.equal(Boolean(cfg.token), false)
    assert.equal(Boolean(cfg.deepseekKey), false)
    assert.equal(Boolean(cfg.geminiKey), false)

    const down = quickPlan('向下滚动', { desktop: true, mode: 'local', quick: true })
    assert.equal(down[0].name, 'scroll')
    assert.ok(down[0].dy > 0)

    const up = quickPlan('scroll up', { desktop: true, mode: 'local', quick: true })
    assert.equal(up[0].name, 'scroll')
    assert.ok(up[0].dy < 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Combo 8: cancelling or failing a provider change preserves existing saved configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-combo8-'))
  try {
    const base = loadConfig(join(dir, 'missing.env'), {})
    const setup = createSetup({
      safeStorage: makeFakeSafeStorage(),
      directory: dir,
      base,
      platform: 'linux',
    })

    setup.save({
      provider: 'openai',
      token: 'sk-existing-valid-key-1234567890',
      model: 'gpt-6.1-terra',
      persist: true,
    })
    assert.equal(setup.status().source, 'saved')
    assert.equal(setup.config.token, 'sk-existing-valid-key-1234567890')
    assert.equal(setup.config.usesProxy, false)

    // Invalid / aborted provider switch must throw without overwriting saved config
    assert.throws(() => {
      setup.save({
        provider: 'proxy',
        baseUrl: 'http://public-unencrypted.example/v1',
        token: '',
        model: '',
        persist: true,
      })
    })
    assert.equal(setup.status().source, 'saved')
    assert.equal(setup.config.token, 'sk-existing-valid-key-1234567890')

    // Reloading from disk confirms persisted config remained intact
    const reloaded = createSetup({
      safeStorage: makeFakeSafeStorage(),
      directory: dir,
      base,
      platform: 'linux',
    })
    assert.equal(reloaded.status().source, 'saved')
    assert.equal(reloaded.config.token, 'sk-existing-valid-key-1234567890')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Combo 9: local control reading is strictly separated from model AX sharing, and passwords stay redacted', () => {
  // Model AX sharing is strictly gated on explicit axTree === true + Single + vision + eligible slot
  assert.equal(
    isEligibleAxPlan(
      { config: { desktop: true, axTree: false, mode: 'vision', brain: 'single', modelSlot: 'primary' } },
      { textOnly: false },
    ),
    false,
  )
  assert.equal(
    isEligibleAxPlan(
      { config: { desktop: true, axTree: true, mode: 'vision', brain: 'dual', modelSlot: 'primary' } },
      { textOnly: false },
    ),
    false,
  )
  assert.equal(
    isEligibleAxPlan(
      { config: { desktop: true, axTree: true, mode: 'local', brain: 'single', modelSlot: 'primary' } },
      { textOnly: false },
    ),
    false,
  )
  assert.equal(
    isEligibleAxPlan(
      { config: { desktop: true, axTree: true, mode: 'vision', brain: 'single', modelSlot: 'codex' } },
      { textOnly: false },
    ),
    false,
  )
  assert.equal(
    isEligibleAxPlan(
      { config: { desktop: true, axTree: true, mode: 'vision', brain: 'single', modelSlot: 'primary' } },
      { textOnly: false },
    ),
    true,
  )

  // Local read-only macOS AX snapshot excludes secure password text and records protectedRects
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    [
      'win1',
      {
        cgWinId: 101,
        AXRole: 'AXWindow',
        rect: { x: 0, y: 0, width: 900, height: 600 },
        children: ['btn', 'pwd'],
      },
    ],
    [
      'btn',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: 'Save',
        AXEnabled: true,
        rect: { x: 100, y: 120, width: 90, height: 30 },
      },
    ],
    [
      'pwd',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXTextField',
        AXSubrole: 'AXSecureTextField',
        AXTitle: 'DO_NOT_LEAK_PASS',
        AXValue: 'DO_NOT_LEAK_PASS',
        rect: { x: 100, y: 180, width: 200, height: 30 },
      },
    ],
  ])
  const windows = [{ id: 101, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 900, height: 600 } }]
  const api = makeFakeAxApi({ pid: 5000, windows, nodes })
  const snap = createMacAxReader(api).snapshot({ pid: 5000, area: { x: 0, y: 0, width: 900, height: 600 } })
  assert.equal(snap.ok, true)
  assert.equal(api.activeRefs, 0)
  assert.equal(JSON.stringify(snap.observation).includes('DO_NOT_LEAK_PASS'), false)
  assert.equal(snap.observation.protectedRects.length, 1)
})

test('Combo 10: Guide-only blocks all real OS input and proxy tokens stay isolated from official credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-combo10-'))
  const display = makeDisplay()
  const osInputCalls = []
  const marks = []
  const driver = {
    sample: () => ({ x: 50, y: 50, buttons: 0, esc: false, typing: false }),
    foreground: () => 'win-target',
    activate: () => osInputCalls.push('activate'),
    move: () => osInputCalls.push('move'),
    button: () => osInputCalls.push('button'),
    wheel: () => osInputCalls.push('wheel'),
    key: () => osInputCalls.push('key'),
    type: async () => osInputCalls.push('type'),
    close: () => {},
  }
  const control = new Control(
    { screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display } },
    makePanel(),
    {
      displayId: display.id,
      overlay: (m) => marks.push(m),
      focus: () => {},
      escape: () => {},
      user: () => {},
      fault: (e) => {
        throw Error(String(e))
      },
    },
    () => driver,
    'darwin',
  )

  try {
    // Guide-only allows read-only overlay marks and rejects real mouse/keyboard input
    await control.perform({ name: 'mark', x: 300, y: 300, label: 'Target' }, { guide: true, speed: 'fast' }, new AbortController().signal)
    await assert.rejects(
      () => control.perform({ name: 'click', x: 300, y: 300 }, { guide: true, speed: 'fast' }, new AbortController().signal),
      /仅标注模式不能控制鼠标和键盘/,
    )
    await assert.rejects(
      () => control.perform({ name: 'type', text: 'never typed' }, { guide: true, speed: 'fast' }, new AbortController().signal),
      /仅标注模式不能控制鼠标和键盘/,
    )
    assert.deepEqual(osInputCalls, [])
    assert.ok(marks.length >= 1)

    // Proxy gateway credentials stay flagged as usesProxy=true and never leak into direct official/native keys
    const proxyCfg = loadConfig(join(dir, 'missing.env'), {
      BASE_URL: 'https://proxy.example.com',
      AUTH_TOKEN: 'proxy-only-token',
    })
    assert.equal(proxyCfg.usesProxy, true)
    assert.equal(proxyCfg.deepseekKey || '', '')
    assert.equal(resolveOpenAiRealtimeApiKey(proxyCfg), '')
    assert.throws(() => validateOpenAiRealtimeEndpoint('wss://proxy.example.com/v1/realtime'))

    const selected = selectControlNumberTargets(makeBenchmarkControlObservation(60))
    assert.equal(selected.items.length, 48)
    assert.equal(selected.truncated, true)
  } finally {
    control.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
