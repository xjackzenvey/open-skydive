import assert from 'node:assert/strict'
import { devNull } from 'node:os'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { loadConfig, selectModel } from '../desktop/config.mjs'
import { executionSettings, nativePlanner, verifyScreenGoal, visualReviewer } from '../desktop/native-route.mjs'
import { needsReview } from '../src/actions.mjs'
import { evaluateApproval } from '../src/safety-floor.mjs'
import { canCountdown } from '../src/session.mjs'

const config = loadConfig(devNull, {
  DEEPSEEK_API_KEY: 'key-deepseek',
  GEMINI_API_KEY: 'key-gemini',
  BASE_URL: 'https://proxy.invalid',
  AUTH_TOKEN: 'key-proxy',
  SKYDIVE_MODEL: 'image-a',
  SKYDIVE_ALTERNATE_MODEL: 'image-b',
  ANTHROPIC_API_KEY: 'key-anthropic',
  CHAT_BASE_URL: 'https://chat.invalid',
  CHAT_API_KEY: 'key-chat',
  VALEN_API_URL: 'https://valen.invalid',
  VALEN_API_KEY: 'key-valen',
})
const desktop = { mode: 'vision', desktop: true }
const task = { goal: 'Click Settings', history: [], memory: [], rounds: 1, config: desktop }
const image = 'data:image/jpeg;base64,QUJDRA=='
const click = { name: 'click', x: 431, y: 729 }
const mark = { ...click, name: 'mark' }
const done = { name: 'done', text: 'Done' }
const signal = new AbortController().signal

test('native vision starts in fast Single and both continuous modes require manual desktop approval', () => {
  for (const brain of [undefined, 'dual']) {
    const cfg = executionSettings({ ...desktop, brain, fastClicks: true, countdown: true }, config)
    assert.equal(cfg.modelSlot, 'deepseek')
    assert.equal(cfg.brain, brain ?? 'single')
    assert.equal(cfg.speed, 'fast')
    assert(cfg.incremental && cfg.continuous)
    assert(!cfg.prelocate && !cfg.localOcr && !cfg.verifyGoal)
    assert(needsReview(click, cfg))
    assert(!canCountdown(click, cfg))
  }
})

test('Dual cannot bypass review even with early execution disabled or legacy fast-click options', () => {
  for (const change of [
    { continuous: false },
    { incremental: false },
    { instructions: 'Use French' },
    { speed: 'normal' },
  ]) {
    const cfg = executionSettings(
      { ...desktop, brain: 'dual', fastClicks: true, taskReview: true, countdown: true, prelocate: true, ...change },
      config,
    )
    assert(!cfg.continuous && !cfg.prelocate && !cfg.fastClicks && cfg.taskReview && !cfg.countdown)
    assert(needsReview(click, cfg))
    assert(!canCountdown(click, cfg))
  }
})

test('task approval is available alongside continuous speech settings in both modes', () => {
  assert.equal(executionSettings(desktop, config).taskReview, false)
  for (const brain of ['single', 'dual']) {
    const cfg = executionSettings({ ...desktop, brain, taskReview: true }, config, false, true)
    assert(cfg.taskReview && cfg.continuous)
    const grouped = executionSettings({ ...desktop, brain, taskReview: true, continuous: false, fastClicks: true }, config)
    assert(grouped.taskReview && !canCountdown(click, grouped))
    assert.equal(grouped.fastClicks, brain === 'single')
    assert.equal(needsReview(click, grouped), brain === 'dual')
    for (const change of [{ desktop: false }, { guide: true }, { taskReview: false }, { mode: 'local' }])
      assert(!executionSettings({ ...desktop, brain, taskReview: true, ...change }, config).taskReview)
  }
})

test('dual fast clicks can be enabled with a decision service and grouped typing', () => {
  const options = { ...desktop, brain: 'dual', taskReview: true, continuous: false, fastClicks: true }
  assert(executionSettings(options, config, false, true).fastClicks)
  assert.equal(executionSettings(options, config, false, false).fastClicks, false)
  assert.equal(executionSettings({ ...options, continuous: true }, config, false, true).fastClicks, false)
})

test('a second screenshot read accepts only an exact completion response and sees no action history', async () => {
  for (const actions of [[{ name: 'done', text: 'complete' }], [done], [click, { name: 'done', text: 'complete' }]]) {
    const confirmed = await verifyScreenGoal((request, frame) => {
      assert(request.verifyingGoal)
      assert.equal(request.goal, task.goal)
      assert.equal(request.history, undefined)
      assert.equal(request.onStreamAction, undefined)
      assert.deepEqual(request.latestScreenText, [['Sunset selected']])
      assert.equal(frame, image)
      return actions
    }, { ...task, history: [click] }, { frame: image, state: { ocrRows: [['Sunset selected']] } }, signal)
    assert.equal(confirmed, actions.length === 1 && actions[0].text === 'complete')
  }
})

test('advance capture needs explicit consent on a supported DeepSeek desktop', () => {
  const options = { ...desktop, prelocate: true, region: { x: 5, y: 6 } }
  assert(executionSettings(options, config).prelocate)
  assert(executionSettings({ ...options, brain: 'dual' }, config).prelocate)
  for (const change of [{ guide: true }, { modelSlot: 'chat' }, { desktop: false }, { mode: 'local' }]) {
    const cfg = executionSettings({ ...options, ...change }, config)
    assert(!cfg.prelocate)
    if (!cfg.desktop) assert.equal(cfg.region, null)
  }
})

test('missing keys never select a hosted endpoint, and text-only or local profiles cannot become native', () => {
  const empty = loadConfig(devNull, {})
  assert.throws(() => executionSettings(desktop, empty), /未配置/)
  assert.equal(executionSettings({ ...desktop, modelSlot: 'valen' }, empty).modelSlot, 'valen')
  assert.throws(() => executionSettings({ ...desktop, modelSlot: 'primary' }, empty), /未配置/)
  assert.throws(() => executionSettings({ ...desktop, mode: 'live' }, config), /未知/)
  assert.throws(() => executionSettings({ ...desktop, brain: 'unknown' }, config), /未知/)
  assert.throws(() => nativePlanner('unknown', config), /原生视觉/)
  assert.throws(() => nativePlanner('chat', null), /原生视觉/)
  const text = loadConfig(devNull, { BASE_URL: 'https://text.invalid', AUTH_TOKEN: 'key-text' })
  assert.throws(() => nativePlanner('primary', selectModel(text)), /原生视觉/)
  const legacy = { ...desktop, brain: 'dual', modelSlot: 'primary', verifyGoal: true, incremental: true }
  const cfg = executionSettings(legacy, text, true)
  assert.equal(cfg.brain, 'single')
  assert(cfg.localOcr && cfg.verifyGoal && !cfg.incremental && !cfg.continuous)
  const local = executionSettings({ ...legacy, mode: 'local' }, empty)
  assert.equal(local.brain, 'single')
  assert(!local.incremental && !local.continuous && !local.verifyGoal)
})

test('every native planner sends an image to only the selected endpoint with its own credential', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const { pathname } = new URL(url)
    const headers = new Headers(request.headers)
    requests.push({ url: String(url), headers, body: JSON.parse(request.body) })
    const text = JSON.stringify({ actions: [done] })
    if (pathname === '/v1/responses')
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      })
    if (pathname === '/v1/messages') return Response.json({ content: [{ type: 'text', text }] })
    if (pathname.startsWith('/v1beta/models/'))
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
      })
    if (pathname === '/v1/decisions') return Response.json({ answers: [] })
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] })
  })
  for (const [slot, url, credential] of [
    ['primary', 'https://proxy.invalid/v1/responses', 'key-proxy'],
    ['alternate', 'https://proxy.invalid/v1/responses', 'key-proxy'],
    ['deepseek', 'https://api.deepseek.com/chat/completions', 'key-deepseek'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:streamGenerateContent?alt=sse', 'key-gemini'],
    ['chat', 'https://chat.invalid/v1/chat/completions', 'key-chat'],
    ['anthropic', 'https://api.anthropic.com/v1/messages', 'key-anthropic'],
    ['valen', 'https://valen.invalid/v1/decisions', 'key-valen'],
  ]) {
    for (const brain of ['single', 'dual']) {
      const cfg = executionSettings({ ...desktop, modelSlot: slot, brain }, config)
      assert.equal(cfg.brain, brain)
      assert.equal(cfg.modelSlot, slot)
      assert(cfg.incremental && cfg.continuous && !cfg.localOcr)
      const provider = selectModel(config, cfg.modelSlot)
      const run = nativePlanner(cfg.modelSlot, provider)
      const [result] = await run({ ...task, config: cfg, onStreamAction() {} }, image, signal)
      assert.equal(result.name, 'done')
      assert.equal(requests.length, 1)
      const sent = requests.pop()
      assert.equal(sent.url, url)
      assert.equal(
        sent.headers.get('authorization'),
        slot === 'anthropic' || slot === 'gemini' ? null : 'Bearer ' + credential,
      )
      assert.equal(sent.headers.get('x-api-key'), slot === 'anthropic' ? credential : null)
      assert.equal(sent.headers.get('x-goog-api-key'), slot === 'gemini' ? credential : null)
      if (slot !== 'gemini') assert.equal(sent.body.model, provider.model)
      assert.equal(sent.body.stream, slot !== 'valen' && slot !== 'gemini' ? true : undefined)
      assert.match(JSON.stringify(sent.body), /QUJDRA==/)
      assert.doesNotMatch(JSON.stringify(sent.body), /key-(proxy|deepseek|gemini|anthropic|chat|valen)/)
    }
  }
})

test('a DeepSeek reviewer uses a buffered independent mark, without forwarding the proposed point', async (t) => {
  let payload
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    payload = JSON.parse(request.body)
    const content = JSON.stringify({ actions: [mark] })
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] })
  })
  const planner = nativePlanner('deepseek', selectModel(config, 'deepseek'), () => ({ width: 1146, height: 553 }))
  const check = visualReviewer(planner, { ...task, config: { ...desktop, brain: 'dual' } }, image, signal)
  await check(click, signal)
  assert.equal(payload.stream, undefined)
  assert.equal(payload.thinking.type, 'disabled')
  assert(payload.max_tokens < 256)
  assert.match(payload.messages[0].content, /1146 pixels wide and 553 pixels tall/)
  const [prompt, frame] = payload.messages.at(-1).content
  assert.equal(frame.image_url.url, image)
  assert.equal(JSON.parse(prompt.text).currentRequest, 'Mark Settings')
  assert.doesNotMatch(prompt.text, /431|729/)
})

test('Chat uses the dimensions of each submitted screenshot and preserves the normalized response', async (t) => {
  const frames = new Map([
    [image, { width: 1146, height: 553 }],
    ['data:image/jpeg;base64,AAAA', { width: 1196, height: 658 }],
  ])
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages } = JSON.parse(request.body)
    const [text, frame] = messages[1].content
    const { width, height } = frames.get(frame.image_url.url)
    assert.ok(messages[0].content.includes(`${width} pixels wide and ${height} pixels tall`))
    assert.match(messages[0].content, /Do not return raw pixel coordinates/)
    assert.equal(JSON.parse(text.text).userPreferences, 'Use English')
    return Response.json({ choices: [{
      finish_reason: 'stop', message: { content: JSON.stringify({ actions: [click] }) },
    }] })
  })
  const planner = nativePlanner('chat', selectModel(config, 'chat'), (frame) => frames.get(frame))
  for (const frame of frames.keys()) {
    const request = { ...task, config: { ...desktop, instructions: 'Use English' } }
    assert.deepEqual(await planner(request, frame, signal), [click])
  }
})

test('an explicit step starts its independent visual read before the proposed click exists', async () => {
  const response = Promise.withResolvers()
  const calls = []
  const timings = []
  const source = { ...task, voice: true, history: [click], memory: ['private history'] }
  const check = visualReviewer(
    (read, frame) => {
      calls.push({ read, frame })
      return response.promise
    },
    source,
    image,
    signal,
    (name) => timings.push(name),
  )
  assert.equal(calls.length, 1)
  const [{ read, frame }] = calls
  assert.equal(frame, image)
  assert.equal(read.goal, 'Mark Settings')
  assert(read.reviewing && read.config.guide && !read.voice && !read.config.incremental)
  assert.deepEqual(read.history, [])
  assert.deepEqual(read.memory, [])
  assert.doesNotMatch(JSON.stringify(read), /431|729|private history/)
  const verdict = check(click, signal)
  response.resolve([mark, done])
  assert.equal(await verdict, undefined)
  assert.equal(calls.length, 1)
  assert.deepEqual(timings, ['visualReviewer'])
  assert.equal(source.goal, 'Click Settings')
  assert.equal(source.config.guide, undefined)
})

test('deferred checks wait for a proposal and allow only one matching normalized mark', async () => {
  for (const result of [[mark], [{ ...mark, x: click.x + 24, y: click.y - 18 }, done]]) {
    let calls = 0
    const check = visualReviewer(
      async () => {
        calls++
        return result
      },
      task,
      image,
    )
    assert.equal(calls, 0)
    await check(click, signal)
    assert.equal(calls, 1)
  }
  for (const result of [
    [],
    [done],
    [click],
    [mark, mark],
    [mark, done, done],
    [mark, click],
    [{ ...mark, x: click.x - 25 }],
    [{ ...mark, y: click.y + 19 }],
    [{ ...mark, x: 431.1 }],
  ]) {
    const check = visualReviewer(async () => result, task, image)
    await assert.rejects(check(click, signal), /定位不一致/)
  }
  const edge = visualReviewer(async () => [{ ...mark, x: 0 }], task, image)
  await assert.rejects(edge({ ...click, x: -1 }, signal), /定位不一致/)
})

test('failed parallel reads never retry or disclose errors, and timeout vetoes even a late match', async (t) => {
  let calls = 0
  const check = visualReviewer(
    async () => {
      calls++
      throw Error('private failure')
    },
    task,
    image,
    signal,
  )
  await tick()
  await assert.rejects(check(click, signal), { message: '视觉核验未完成，已取消点击' })
  assert.equal(calls, 1)
  const timeout = new AbortController()
  const deadline = t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const late = visualReviewer(
    async () => {
      timeout.abort()
      return [mark]
    },
    task,
    image,
  )
  await assert.rejects(late(click, signal), /核验未完成/)
  assert.equal(deadline.mock.calls[0].arguments[0], 4500)
  deadline.mock.restore()

  const multiDeadline = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal)
  const multiStep = visualReviewer(
    async () => [mark],
    { ...task, goal: 'Filter Pending, navigate to page 3, then approve PO-110' },
    image,
  )
  await multiStep(click, signal)
  assert.equal(multiDeadline.mock.calls[0].arguments[0], 14000)
})

test('an aborted consumer cannot use an early or deferred response, even if the provider ignores abort', async () => {
  for (const parallel of [false, true]) {
    const controller = new AbortController()
    const response = Promise.withResolvers()
    let received
    const check = visualReviewer(
      (_task, _image, requestSignal) => {
        received = requestSignal
        return response.promise
      },
      task,
      image,
      parallel ? controller.signal : undefined,
    )
    const verdict = check(click, controller.signal)
    controller.abort()
    assert(received.aborted)
    response.resolve([mark])
    await assert.rejects(verdict, { name: 'AbortError' })
  }
  const cancelled = visualReviewer(async () => [mark], task, image, signal)
  await assert.rejects(cancelled(click, AbortSignal.abort()), { name: 'AbortError' })
})

test('an independent reviewer can distinguish the latest correction from the original target', async () => {
  const goal = { originalRequest: 'Choose Sky', revisions: ['Select Forest', 'Use Sunset instead'] }
  const review = visualReviewer(async (request) => {
    assert.equal(request.latestRevision, goal.revisions.at(-1))
    assert.equal(request.reviewing, true)
    assert.equal(request.onStreamAction, undefined)
    return [mark]
  }, { ...task, goal, onStreamAction() {} }, image)
  await review(click, signal)
})

test('executionSettings supports cross-platform axTree and isolates localAx from model sharing', () => {
  const darwin = { platform: 'darwin', env: {} }
  const win32 = { platform: 'win32', env: {} }
  const linux = { platform: 'linux', env: {} }
  const visionCfg = loadConfig('/missing', {
    OPENAI_API_KEY: 'key-openai',
    SKYDIVE_MODEL: 'gpt-6.1-terra',
    SKYDIVE_ALTERNATE_MODEL: 'gpt-6-luna',
    DEEPSEEK_API_KEY: 'key-ds',
    GEMINI_API_KEY: 'key-gem',
    ANTHROPIC_API_KEY: 'key-ant',
    CHAT_BASE_URL: 'http://127.0.0.1:8080/v1',
    CHAT_MODEL: 'local-vl',
  })

  // Default off unless explicitly requested.
  const def = executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary' }, visionCfg, false, false, darwin)
  assert.equal(def.axTree, false)
  assert.equal(def.localAx, false)
  assert.equal(def.incremental, true)
  assert.equal(def.continuous, true)

  // Cross-platform support on darwin, win32, and linux for single-brain vision axTree.
  for (const rt of [darwin, win32, linux]) {
    for (const modelSlot of ['primary', 'alternate', 'deepseek', 'gemini', 'anthropic', 'chat']) {
      const s = executionSettings(
        {
          desktop: true,
          mode: 'vision',
          modelSlot,
          brain: 'single',
          speed: 'fast',
          axTree: true,
          incremental: true,
          continuous: true,
          prelocate: true,
          askPolicy: 'smart',
        },
        visionCfg,
        false,
        false,
        rt,
      )
      assert.equal(s.axTree, true, `${rt.platform}/${modelSlot}`)
      assert.equal(s.localAx, false, `${rt.platform}/${modelSlot}`)
      assert.equal(s.incremental, true, modelSlot)
      assert.equal(s.continuous, true, modelSlot)
      assert.equal(s.prelocate, false, modelSlot)
      assert.equal(s.speed, 'fast', modelSlot)
      assert.equal(s.askPolicy, 'smart', modelSlot)
    }
  }

  // localAx works in keyless local mode, dual-brain, and single-brain vision, and NEVER auto-enables axTree.
  const keylessCfg = loadConfig('/missing', {})
  for (const rt of [darwin, win32, linux]) {
    const localOnly = executionSettings({ desktop: true, mode: 'local', localAx: true }, keylessCfg, false, false, rt)
    assert.equal(localOnly.localAx, true, rt.platform)
    assert.equal(localOnly.axTree, false, rt.platform)

    const visionLocalOnly = executionSettings(
      { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'single', localAx: true },
      visionCfg,
      false,
      false,
      rt,
    )
    assert.equal(visionLocalOnly.localAx, true, rt.platform)
    assert.equal(visionLocalOnly.axTree, false, rt.platform)

    const dualLocal = executionSettings(
      { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', localAx: true, axTree: true },
      visionCfg,
      false,
      false,
      rt,
    )
    assert.equal(dualLocal.localAx, true, rt.platform)
    assert.equal(dualLocal.axTree, false, rt.platform)
  }

  // Guide mode is allowed with axTree for read-only mark.
  const guideAx = executionSettings(
    { desktop: true, mode: 'vision', modelSlot: 'primary', guide: true, axTree: true },
    visionCfg,
    false,
    false,
    darwin,
  )
  assert.equal(guideAx.axTree, true)
  assert.equal(guideAx.guide, true)

  // Rejected / forced false for env override, unsupported platform, canvas, local, dual, valen, and textOnly OCR.
  const textCfg = loadConfig('/missing', { BASE_URL: 'https://proxy.invalid', AUTH_TOKEN: 'tok', SKYDIVE_MODEL: 'deepseek-v4.1-flash' })
  for (const [label, opts, cfg, rt] of [
    ['env-disabled-darwin', { desktop: true, mode: 'vision', modelSlot: 'primary', axTree: true, localAx: true }, visionCfg, { platform: 'darwin', env: { SKYDIVE_AX_TREE: '0' } }],
    ['env-disabled-win32', { desktop: true, mode: 'vision', modelSlot: 'primary', axTree: true, localAx: true }, visionCfg, { platform: 'win32', env: { SKYDIVE_AX_TREE: '0' } }],
    ['env-disabled-linux', { desktop: true, mode: 'vision', modelSlot: 'primary', axTree: true, localAx: true }, visionCfg, { platform: 'linux', env: { SKYDIVE_AX_TREE: '0' } }],
    ['unsupported-os', { desktop: true, mode: 'vision', modelSlot: 'primary', axTree: true, localAx: true }, visionCfg, { platform: 'freebsd', env: {} }],
    ['canvas', { desktop: false, mode: 'vision', modelSlot: 'primary', axTree: true, localAx: true }, visionCfg, darwin],
    ['local', { desktop: true, mode: 'local', axTree: true }, visionCfg, darwin],
    ['dual', { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', axTree: true }, visionCfg, darwin],
    ['valen', { desktop: true, mode: 'vision', modelSlot: 'valen', axTree: true }, visionCfg, darwin],
    ['textOnly-ocr', { desktop: true, mode: 'vision', modelSlot: 'primary', axTree: true }, textCfg, darwin],
  ]) {
    const out = executionSettings(opts, cfg, false, false, rt)
    assert.equal(out.axTree, false, label)
    if (['env-disabled-darwin', 'env-disabled-win32', 'env-disabled-linux', 'unsupported-os', 'canvas'].includes(label)) {
      assert.equal(out.localAx, false, label)
    }
  }
})

test('Responses slots receive screenshot dimensions and high-detail input images on desktop', async (t) => {
  for (const slot of ['primary', 'alternate']) {
    let payload
    t.mock.method(globalThis, 'fetch', async (_url, request) => {
      payload = JSON.parse(request.body)
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ actions: [click] }) }] }],
      })
    })
    const planner = nativePlanner(slot, selectModel(config, slot), () => ({ width: 1440, height: 900 }))
    assert.deepEqual(await planner(task, image, signal), [click])
    assert.match(payload.instructions, /1440 pixels wide and 900 pixels tall/)
    assert.equal(payload.input[0].content[1].detail, 'high')
  }
})

test('executionSettings unifies askPolicy (smart default, always/turbo explicit, legacy migration) and disables conflicting flags', () => {
  const visionCfg = loadConfig('/missing', { OPENAI_API_KEY: 'key-openai', SKYDIVE_MODEL: 'gpt-6.1-terra' })
  // Fresh desktop vision defaults to recommended smart policy with countdown/fastClicks/taskReview off.
  const fresh = executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary' }, visionCfg)
  assert.equal(fresh.askPolicy, 'smart')
  assert.equal(fresh.autoOrdinary, true)
  assert.equal(fresh.turbo, false)
  assert.equal(fresh.countdown, false)
  assert.equal(fresh.fastClicks, false)
  assert.equal(fresh.taskReview, false)

  // Explicit askPolicy always takes priority over legacy flags.
  const always = executionSettings(
    {
      desktop: true,
      mode: 'vision',
      modelSlot: 'primary',
      askPolicy: 'always',
      autoOrdinary: true,
      turbo: true,
      fastClicks: true,
      taskReview: true,
      countdown: true,
    },
    visionCfg,
  )
  assert.equal(always.askPolicy, 'always')
  assert.equal(always.turbo, false)
  assert.equal(always.autoOrdinary, false)
  assert.equal(always.fastClicks, false)
  assert.equal(always.taskReview, false)
  assert.equal(always.countdown, false)

  // Legacy autoOrdinary migration: 'off' -> always, 'on' -> smart, temporary boolean false does not override default smart.
  assert.equal(
    executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', autoOrdinary: 'off' }, visionCfg).askPolicy,
    'always',
  )
  assert.equal(
    executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', autoOrdinary: 'on' }, visionCfg).askPolicy,
    'smart',
  )
  assert.equal(
    executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', autoOrdinary: false }, visionCfg).askPolicy,
    'smart',
  )

  // Dual supports always, smart, and session-only turbo.
  const dualSmart = executionSettings(
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', askPolicy: 'smart' },
    visionCfg,
    false,
    true,
  )
  assert.equal(dualSmart.askPolicy, 'smart')
  assert.equal(dualSmart.turbo, false)
  const dualTurbo = executionSettings(
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', askPolicy: 'turbo' },
    visionCfg,
    false,
    true,
  )
  assert.equal(dualTurbo.askPolicy, 'turbo')
  assert.equal(dualTurbo.turbo, true)
  assert.equal(dualTurbo.turboAutoSend, true)
  assert.equal(dualTurbo.fastDecision, true)
  assert.equal(dualTurbo.countdown, false)

  // Unknown askPolicy fails closed.
  assert.throws(
    () => executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', askPolicy: 'yolo' }, visionCfg),
    /未知的审批策略/,
  )
})

test('executionSettings enables turbo on single and dual desktop vision and clears it on guide, local, dryRun, or canvas', () => {
  const visionCfg = loadConfig('/missing', { OPENAI_API_KEY: 'key-openai', SKYDIVE_MODEL: 'gpt-6.1-terra' })
  assert.equal(executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary' }, visionCfg).turbo, false)
  for (const opts of [
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'single', askPolicy: 'turbo', countdown: true },
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'single', autoOrdinary: true, turbo: true, continuous: true, countdown: true },
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', askPolicy: 'turbo', countdown: true },
  ]) {
    const enabled = executionSettings(opts, visionCfg, false, opts.brain === 'dual')
    assert.equal(enabled.askPolicy, 'turbo')
    assert.equal(enabled.turbo, true)
    const send = { name: 'key', key: 'enter', messageReview: { recipient: 'Alex', text: 'Hello' } }
    const ctx = opts.brain === 'dual' ? { focus: 'chat', risk: 'low' } : { focus: 'chat' }
    assert.equal(evaluateApproval(send, enabled, ctx).autoAllowed, opts.askPolicy === 'turbo')
    assert.equal(enabled.autoOrdinary, false)
    assert.equal(enabled.countdown, false)
  }
  for (const opts of [
    { desktop: false, mode: 'vision', modelSlot: 'primary', askPolicy: 'turbo' },
    { desktop: true, mode: 'local', askPolicy: 'turbo' },
    { desktop: true, mode: 'vision', modelSlot: 'primary', guide: true, askPolicy: 'turbo' },
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', askPolicy: 'turbo' },
    { desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual', dryRun: true, askPolicy: 'turbo' },
  ]) {
    const res = executionSettings(opts, visionCfg)
    assert.equal(res.turbo, false, JSON.stringify(opts))
  }
})

test('executionSettings enables reviseGoal in both Single and Dual desktop vision', () => {
  const visionCfg = loadConfig('/missing', { OPENAI_API_KEY: 'key-openai', SKYDIVE_MODEL: 'gpt-6.1-terra' })
  assert.equal(executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'single' }, visionCfg).reviseGoal, true)
  assert.equal(executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', brain: 'dual' }, visionCfg).reviseGoal, true)
  assert.equal(executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', guide: true }, visionCfg).reviseGoal, false)
  assert.equal(executionSettings({ desktop: true, mode: 'vision', modelSlot: 'primary', dryRun: true }, visionCfg).reviseGoal, false)
  assert.equal(executionSettings({ desktop: true, mode: 'local' }, visionCfg).reviseGoal, false)
})
