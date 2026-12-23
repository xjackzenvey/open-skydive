import assert from 'node:assert/strict'
import test from 'node:test'
import { deskCanvasOutside, deskCanvasRect, planChatVision } from '../desktop/chat-vision.mjs'
import { action, parseResult } from '../src/actions.mjs'

const provider = { chatUrl: 'http://127.0.0.1:3400/v1/chat/completions', model: 'local', chatKey: 'private' }
const endpoint = 'http://127.0.0.1:3400/desk/card'
const image = 'data:image/jpeg;base64,AAAA'
const task = { goal: 'Paint', rounds: 1, config: { desktop: true, displayId: 12, speed: 'fast' } }
const canvas = { role: 'Group', name: '在画布上使用 铅笔 工具', x: 500, y: 500, w: 800, h: 600, id: 'private-control' }
const card = { displayId: 12, controls: [canvas, { name: 'private-window', role: 'Button' }] }
const bounds = { left: 101, top: 201, right: 899, bottom: 799 }
const drag = { name: 'drag', x: 0, y: 0, x2: 1000, y2: 1000, space: 'canvas', review: 'Paint' }
const projected = { name: 'drag', x: 101, y: 201, x2: 899, y2: 799, review: 'Paint' }
const click = { name: 'click', x: 10, y: 20 }
const note = { name: 'note', text: 'drawing the head' }
const plan = (...actions) => JSON.stringify({ actions })

function optIn(t) {
  const old = process.env.SKYDIVE_UI_CARD_URL
  t.after(() => {
    if (old === undefined) delete process.env.SKYDIVE_UI_CARD_URL
    else process.env.SKYDIVE_UI_CARD_URL = old
  })
  process.env.SKYDIVE_UI_CARD_URL = endpoint
}

function reply(content, stream = false) {
  if (!stream) return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  const event = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
  return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

test('Paint bounds require a unique, fully visible group and exclude edges', () => {
  assert.deepEqual(deskCanvasRect(card.controls), bounds)
  assert.equal(deskCanvasRect([{ ...canvas, role: 'Button' }]), null)
  assert.equal(deskCanvasRect([{ ...canvas, name: 'Paint canvas (unrelated)' }]), null)
  assert.throws(() => deskCanvasRect([canvas, canvas]))
  for (const invalid of [
    { x: '500' },
    { h: -1 },
    { w: 0 },
    { y: NaN },
    { x: 20 },
    { visible: false },
    { offscreen: true },
  ])
    assert.throws(() => deskCanvasRect([{ ...canvas, ...invalid }]))
  assert.equal(deskCanvasOutside(projected, bounds), false)
  assert.equal(deskCanvasOutside({ ...projected, x2: 900 }, bounds), true)
  assert.equal(
    deskCanvasOutside(
      {
        name: 'draw',
        points: [
          [500, 500],
          [500, 800],
          [400, 400],
        ],
      },
      bounds,
    ),
    true,
  )
  assert.equal(deskCanvasOutside(click, bounds), false)
})

test('model-only shape aliases produce overlays and commentary cannot conceal an input', () => {
  const ellipse = { name: 'ellipse', cx: 500, cy: 500, rx: 100, ry: 100 }
  const rect = { name: 'rectangle', x: 100, y: 100, x2: 300, y2: 200 }
  const parsed = parseResult(plan(note, ellipse, rect))
  assert.deepEqual(
    parsed.map((a) => a.name),
    ['draw', 'draw'],
  )
  assert.equal(parsed[0].points.length, 25)
  assert.equal(parsed[1].points.length, 5)
  assert.throws(() => action(ellipse))
  assert.throws(() => action(drag))
  for (const item of [
    { name: 'undo' },
    { name: 'redo' },
    { ...note, ...click, name: 'note' },
    { ...note, review: 'x' },
    { ...ellipse, target: 'id' },
    { ...rect, x: -100 },
    { ...ellipse, cx: 990 },
    drag,
  ]) {
    assert.throws(() => parseResult(plan(item, click)))
  }
  assert.throws(() => parseResult(plan(note)))
  assert.throws(() => parseResult(plan(...Array(8).fill(note), click)))
})

test('disabled, cross-origin, remote, cropped and review plans never request a card', async (t) => {
  optIn(t)
  const seen = []
  const run = async (url = endpoint, overrides = {}, model = provider) => {
    process.env.SKYDIVE_UI_CARD_URL = url
    seen.length = 0
    await planChatVision(model, { ...task, ...overrides }, image, undefined, async (target, init) => {
      seen.push([target, init.method])
      assert.doesNotMatch(init.body, /drawingArea/)
      return reply(plan(click))
    })
    assert.deepEqual(seen, [[model.chatUrl, 'POST']])
  }
  for (const url of [
    '',
    'invalid',
    endpoint + '?x',
    endpoint + '#x',
    endpoint + '/other',
    endpoint.replace(':3400', ':3401'),
    endpoint.replace('127.', 'user@127.'),
    endpoint.replace('http:', 'https:'),
  ])
    await run(url)
  for (const host of ['example.com', '192.168.1.10']) {
    await run(
      endpoint.replace('127.0.0.1', host),
      {},
      { ...provider, chatUrl: provider.chatUrl.replace('127.0.0.1', host) },
    )
  }
  for (const config of [
    { guide: true },
    { desktop: false },
    { region: {} },
    { dryRun: true },
    { fastDecision: true },
    { brain: 'dual' },
    { backgroundBrowser: true },
  ])
    await run(endpoint, { config: { ...task.config, ...config } })
  for (const overrides of [{ reviewing: true }, { verifyingGoal: true }, { controls: {} }, { walkthrough: {} }])
    await run(endpoint, overrides)
})

test('opt-in GET is credential-free and invalid cards fail before the model request', async (t) => {
  optIn(t)
  for (const response of [
    new Response('bad'),
    new Response('', { status: 404 }),
    Response.json({}),
    Response.json({ ...card, displayId: 13 }),
    Response.json({ ...card, displayId: [12] }),
    Response.json({ controls: [canvas] }),
    Response.json({ ...card, long: 'x'.repeat(128 * 1024) }),
  ]) {
    const calls = []
    await assert.rejects(
      planChatVision(provider, task, image, undefined, async (url, init) => {
        calls.push([url, init.method, init.credentials, init.redirect, init.headers, init.body])
        return response
      }),
      /画布/,
    )
    assert.deepEqual(calls, [[endpoint, 'GET', 'omit', 'error', undefined, undefined]])
  }
})

for (const stream of [false, true]) {
  test('canvas projection, review and metadata are consistent with stream=' + stream, async (t) => {
    optIn(t)
    const previews = []
    const onStreamAction = stream ? (...args) => previews.push(args) : undefined
    let payload
    const items = await planChatVision(provider, { ...task, onStreamAction }, image, undefined, async (url, init) => {
      if (url === endpoint) return Response.json(card)
      payload = JSON.parse(init.body)
      return reply(JSON.stringify({ actions: [note, drag, note], expectedEffect: 'painted', note: 'ok' }), stream)
    })
    assert.equal(!!payload.stream, stream)
    assert.doesNotMatch(JSON.stringify(payload), /private-control|private-window|铅笔/)
    assert.deepEqual(JSON.parse(payload.messages[1].content[0].text).drawingArea, bounds)
    assert.deepEqual(items, [projected])
    assert.deepEqual(previews, stream ? [[projected, 0]] : [])
  })
}

test('canvas coordinates cannot create new target IDs or bypass numeric and gesture checks', async (t) => {
  optIn(t)
  for (const item of [
    { ...click, target: canvas.id },
    { ...click, space: 'canvas' },
    { ...drag, target: canvas.id },
    { ...drag, x: -1 },
    { ...drag, y: '5' },
    { ...drag, x2: 1001 },
  ]) {
    await assert.rejects(
      planChatVision(provider, task, image, undefined, async (url) =>
        url === endpoint ? Response.json(card) : reply(plan(item)),
      ),
    )
  }
  await assert.rejects(
    planChatVision(provider, task, image, undefined, async (url) =>
      url === endpoint ? Response.json({ controls: [] }) : reply(plan(drag)),
    ),
  )
})

test('an out-of-bounds stroke discards the whole streamed proposal and retries just once', async (t) => {
  optIn(t)
  for (const correct of [true, false]) {
    const previews = [],
      requests = []
    const onStreamAction = (item) => previews.push(item)
    const promise = planChatVision(provider, { ...task, onStreamAction }, image, undefined, async (url, init) => {
      if (url === endpoint) return Response.json(card)
      requests.push(JSON.parse(JSON.parse(init.body).messages[1].content[0].text))
      assert.deepEqual(previews, [])
      const bad = plan(click, { ...projected, x2: 950 })
      return reply(correct && requests.length === 2 ? plan(drag) : bad, true)
    })
    if (correct) assert.deepEqual(await promise, [projected])
    else await assert.rejects(promise, /画布区域校验未通过/)
    assert.equal(requests.length, 2)
    assert.match(requests[1].validationFeedback, /101\.\.899/)
    assert.deepEqual(previews, correct ? [projected] : [])
  }
})

test('streamed metadata never extends the action count or admits another tool call', async (t) => {
  optIn(t)
  for (const text of [
    plan(...Array(8).fill(note), click),
    plan(note),
    plan(click) + '</tool_call>',
    '{"actions":[{"name":"click","x":1,"y":1}],"actions":[]}',
    '{"actions":[{"name":"wait"}],"note":42}',
  ]) {
    const previews = []
    await assert.rejects(
      planChatVision(provider, { ...task, onStreamAction: (a) => previews.push(a) }, image, undefined, async (url) =>
        url === endpoint ? Response.json(card) : reply(text, true),
      ),
    )
    assert.deepEqual(previews, [])
  }
})

test('cancelling an in-flight card lookup prevents planning and previews', async (t) => {
  optIn(t)
  const abort = new AbortController()
  const calls = []
  await assert.rejects(
    planChatVision(provider, task, image, abort.signal, async (url, init) => {
      calls.push(url)
      abort.abort()
      init.signal.throwIfAborted()
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(calls, [endpoint])
})
