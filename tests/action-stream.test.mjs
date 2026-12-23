import assert from 'node:assert/strict'
import test from 'node:test'
import { planDeepSeek } from '../desktop/deepseek-vision.mjs'
import { planChatVision } from '../desktop/chat-vision.mjs'
import { planAnthropic } from '../desktop/anthropic.mjs'
import { infer } from '../desktop/vision.mjs'
import { Activity } from '../src/activity.mjs'
import { createAxContext, isAxClick, isModelOutputError, resolveAxBinding, sameAction } from '../src/actions.mjs'

const config = { deepseekKey: 'key-must-stay-private' }
const image = 'data:image/jpeg;base64,AAAA'
const task = {
  goal: 'Fill in the field',
  config: { desktop: true, speed: 'fast', incremental: true },
  history: [],
  memory: [],
  rounds: 1,
  onStreamAction() {},
}
const click = { name: 'click', x: 420, y: 700 }
const first = '{"actions":[' + JSON.stringify(click)
const body = first + ']}'
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' }
const run = (send, changes = {}, signal = new AbortController().signal) =>
  planDeepSeek(config, { ...task, ...changes }, image, signal, send)
const json = (content = body) => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
const sse = (text) => new Response(text, { headers })
const event = (content, finish_reason = null, extra = {}) =>
  'data: ' +
  JSON.stringify({
    id: 'same-request',
    choices: [{ index: 0, delta: { content }, finish_reason }],
    ...extra,
  }) +
  '\r\n\r\n'
const done = 'data: [DONE]\r\n\r\n'

function live() {
  let writer
  let cancelled = false
  const response = sse(
    new ReadableStream({
      start(controller) {
        writer = controller
      },
      cancel() {
        cancelled = true
      },
    }),
  )
  return {
    response,
    cancelled: () => cancelled,
    push(text) {
      // Delimiters, escape sequences and multi-byte characters can split anywhere.
      for (const byte of Buffer.from(text)) writer.enqueue(Uint8Array.of(byte))
    },
  }
}

test(
  'a complete reviewed candidate can start verification before the next action arrives',
  { timeout: 2500 },
  async () => {
    const livePlan = live()
    const seen = []
    const firstPreview = Promise.withResolvers()
    const activity = new Activity()
    const result = run(
      (_url, opts) => {
        const wire = JSON.parse(opts.body)
        assert.equal(wire.stream, true)
        assert.equal(wire.thinking.type, 'disabled')
        assert.doesNotMatch(opts.body, /key-must-stay-private/)
        return livePlan.response
      },
      {
        voice: true,
        activity,
        onStreamAction(candidate, index) {
          seen.push([index, { ...candidate }])
          candidate.y = 1
          firstPreview.resolve()
        },
      },
    )
    livePlan.push(': keep-alive\r\n\r\n' + event(first.slice(0, -1)))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(seen, [])
    livePlan.push(event('}'))
    await firstPreview.promise
    assert.equal(seen.length, 1)
    assert.match(seen[0][1].review, /核对/)
    assert.equal(livePlan.cancelled(), false)
    const edit = { name: 'type', text: '表格 "示例" } { \\ 11' }
    const tail = ',' + JSON.stringify(edit) + ']}'
    const at = tail.indexOf('\\') + 1
    livePlan.push(event(tail.slice(0, at)) + event(tail.slice(at)))
    livePlan.push(event(null, 'stop', { usage: { prompt_tokens: 120, completion_tokens: 34 } }) + done)
    const plan = await result
    assert.deepEqual(plan, [{ ...click, review: seen[0][1].review }, edit])
    assert.deepEqual(seen, [
      [0, plan[0]],
      [1, plan[1]],
    ])
    assert.equal(livePlan.cancelled(), true)
    assert.deepEqual(activity.report().tokens, { input: 120, output: 34, total: 154 })
  },
)

test('a replayed SSE event is ignored, a gap, conflicting replay or switched request stops the plan', async () => {
  const seen = []
  const start = 'id: 1\n' + event(first)
  const tail = 'id: 2\n' + event(']}', 'stop')
  const plan = await run(() => sse(start + start + tail + done), {
    onStreamAction(candidate) {
      seen.push(candidate)
    },
  })
  assert.deepEqual(plan, [click])
  assert.deepEqual(seen, plan)
  for (const next of [
    'id: 1\n' + event(']}', 'stop'),
    'id: 3\n' + event(']}', 'stop'),
    event(']}', 'stop', { id: 'different-request' }),
    event(',' + JSON.stringify({ ...click, review: 'again' }) + ']}', 'stop'),
  ])
    await assert.rejects(
      run(() => sse(start + next + done)),
      /响应无效/,
    )
})

test('stream errors, invalid plans and partial successes cannot become inputs or trigger retries', async () => {
  const finished = event(body, 'stop')
  for (const [wire, expected] of [
    [event(body) + done, '模型流式响应无效'],
    [finished, '模型流式响应无效'],
    [finished + finished + done, '模型流式响应无效'],
    [event(body, 'length') + done, '模型流式响应无效'],
    [event(first, 'stop') + done, '模型流式响应无效'],
    [event(body + 'junk', 'stop') + done, '模型流式响应无效'],
    [event(body.slice(0, -1) + ',"actions":[]}', 'stop') + done, '模型流式响应无效'],
    [event('{"actions":[{"name":"click","x":2000,"y":1}]}', 'stop') + done, '动作坐标或数值超出范围'],
    [event('{"actions":[{"name":"key","key":"ctrl+win+bogus"}]}', 'stop') + done, '不支持这个按键组合'],
    [event(JSON.stringify({ actions: [{ name: 'done' }, click] }), 'stop') + done, '模型流式响应无效'],
    [event(JSON.stringify({ actions: Array(9).fill({ name: 'clear' }) }), 'stop') + done, '模型流式响应无效'],
    [event(' '.repeat(65537)) + finished + done, '模型流式响应无效'],
    ['data: {"error":{"message":"key-must-stay-private"}}\n\n', '模型流式响应无效'],
    ['data: private-frame\n\n', null],
    ['event: error\n\n' + finished + done, '模型流式响应无效'],
    ['x'.repeat(2 * 1024 * 1024 + 1), '模型流式响应无效'],
  ]) {
    let requests = 0
    await assert.rejects(
      run(() => {
        requests++
        return sse(wire)
      }),
      (error) =>
        !/private/.test(error.message) &&
        (expected
          ? error.message === expected && isModelOutputError(error)
          : /响应无效/.test(error.message)),
    )
    assert.equal(requests, 1)
  }
})

test(
  'cancellation stops a pending reader and prevents callbacks from the rest of a received packet',
  { timeout: 2500 },
  async () => {
    for (const pending of [true, false]) {
      const control = new AbortController()
      const source = live()
      let count = 0
      const result = run(
        () => source.response,
        {
          onStreamAction() {
            count++
            control.abort()
          },
        },
        control.signal,
      )
      if (pending) {
        await new Promise((resolve) => setImmediate(resolve))
        control.abort()
      } else {
        source.push(event(first + ',{"name":"key","key":"tab"}]}', 'stop') + done)
      }
      await assert.rejects(result, { name: 'AbortError' })
      assert.equal(source.cancelled(), true)
      assert.equal(count, pending ? 0 : 1)
    }
  },
)

test('vision providers release unused error bodies once without masking the HTTP status', async () => {
  const signal = new AbortController().signal
  const chat = { chatUrl: 'http://localhost/v1/chat/completions', model: 'qwen2.5vl' }
  for (const [plan, provider] of [
    [infer, { token: 'test' }],
    [planAnthropic, { anthropicKey: 'test' }],
    [planDeepSeek, config],
    [planChatVision, chat],
  ]) {
    let cancelled = 0
    const send = async () => ({
      ok: false,
      status: 503,
      body: { cancel() { cancelled++ } },
    })
    await assert.rejects(plan(provider, task, image, signal, send), /HTTP 503/)
    assert.equal(cancelled, 1)
  }
})

test('unsupported streaming can fall back once to JSON, but unrelated failures do not retry', async () => {
  for (const rejection of [false, true]) {
    const modes = []
    let previews = 0
    const plan = await run(
      (_url, opts) => {
        modes.push(JSON.parse(opts.body).stream)
        if (rejection && modes.length === 1)
          return Response.json({ error: { message: 'stream is not supported' } }, { status: 400 })
        return json()
      },
      {
        onStreamAction() {
          previews++
        },
      },
    )
    assert.deepEqual(modes, rejection ? [true, undefined] : [true])
    assert.deepEqual(plan, [click])
    assert.equal(previews, 0)
  }
  let attempts = 0
  const error = Response.json({ error: { message: 'bad frame' } }, { status: 400 })
  let cancelled = 0
  error.body.cancel = () => { cancelled++ }
  await assert.rejects(
    run(() => {
      attempts++
      return error
    }),
    /HTTP 400/,
  )
  assert.equal(attempts, 1)
  assert.equal(error.bodyUsed, true)
  assert.equal(cancelled, 0)
})

test('one-step, reviewer, tag, slow and non-subscribed routes keep ordinary JSON; guide stays read-only', async () => {
  for (const route of [
    { unit: true },
    { reviewing: true },
    { landmarks: [click], label: 'Help' },
    { config: { speed: 'normal' } },
    { onStreamAction: undefined },
  ]) {
    await run((_url, opts) => {
      assert.equal(JSON.parse(opts.body).stream, undefined)
      return json(route.landmarks ? '{"id":1}' : body)
    }, route)
  }
  let calls = 0
  await assert.rejects(
    run(() => sse(event(body, 'stop') + done), {
      config: { ...task.config, guide: true },
      onStreamAction() {
        calls++
      },
    }),
  )
  assert.equal(calls, 0)
})

test('compatible chat accepts SSE, plain JSON or one explicit unsupported-parameter retry', async () => {
  for (const mode of ['sse', 'ignore', 'reject', 'refusal']) {
    const calls = [],
      candidates = []
    const result = planChatVision(
      { chatUrl: 'http://localhost/v1/chat/completions', model: 'test' },
      { ...task, onStreamAction: (a) => candidates.push(a) },
      image,
      new AbortController().signal,
      async (_, init) => {
        calls.push(JSON.parse(init.body).stream)
        if (mode === 'reject' && calls.length === 1)
          return Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
        if (mode === 'refusal')
          return sse(
            event(first) +
              'data: {"choices":[{"delta":{"refusal":"declined"}}]}\n\n' +
              event(']}', 'stop') +
              done,
          )
        return mode === 'sse' ? sse(event(body, 'stop') + done) : json()
      },
    )
    if (mode === 'refusal') await assert.rejects(result)
    else assert.deepEqual(await result, [click])
    assert.deepEqual(calls, mode === 'reject' ? [true, undefined] : [true])
    assert.deepEqual(candidates, mode === 'reject' || mode === 'ignore' ? [] : [click])
  }
})

test('a closed numbered choice streams only a point from the current frame, with no extra fields', async () => {
  const tagged = { streamTag: true, landmarks: [click], unit: true, label: 'Reports' }
  const seen = []
  const source = live()
  const result = run(
    (_url, opts) => {
      assert.equal(JSON.parse(opts.body).stream, true)
      return source.response
    },
    { ...tagged, onStreamAction: (a, i) => seen.push([a, i]) },
  )
  source.push(event('{"id":'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(seen, [])
  source.push(event('1}'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(seen, [[click, 0]])
  source.push(event('', 'stop') + done)
  assert.deepEqual(await result, [click])
  for (const payload of ['{"id":0}', '{"id":2}', '{"id":1,"x":1}', '{"id":1,"id":1}', '[{"id":1}]']) {
    const candidates = []
    await assert.rejects(
      run(() => sse(event(payload, 'stop') + done), {
        ...tagged,
        onStreamAction: (a) => candidates.push(a),
      }),
    )
    assert.deepEqual(candidates, [])
  }
  await assert.rejects(run(() => sse(event('{"id":1}') + event('{"id":1}', 'stop') + done), tagged))
  await assert.rejects(run(() => sse(event('{"id":1}')), tagged))
})

test('buffered numbered replies reject duplicate keys, fractional IDs and refusals', async () => {
  const tagged = { streamTag: true, landmarks: [click], unit: true, label: 'Reports' }
  for (const payload of ['{"id":1,"id":1}', '{"id":1.0}', '{"id":1e0}', '{"id":1,"action":"click"}']) {
    await assert.rejects(run(() => json(payload), tagged))
  }
  await assert.rejects(
    run(
      () =>
        Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{"id":1}', refusal: 'declined' } }],
        }),
      tagged,
    ),
  )
})

test('canvas control IDs bind the same local point in the preview and the validated full interaction', async () => {
  const seen = []
  const field = { name: 'click', target: 'title', x: 1, y: 2 }
  const edit = [
    { name: 'key', key: 'primary+a' },
    { name: 'type', text: '松林 } ] “笔记”' },
  ]
  const trace = { controls: { title: click }, onStreamAction: (candidate) => seen.push(candidate) }
  const source = live()
  const pending = run(() => source.response, trace)
  const full = JSON.stringify({ actions: [field, ...edit] })
  const at = full.indexOf('},{') + 2
  source.push(
    'data: {"choices":\r\ndata: ' + JSON.stringify([{ delta: { content: full.slice(0, at) } }]) + '}\r\n\r\n',
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(seen, [click])
  assert.equal(source.cancelled(), false)
  source.push((event(full.slice(at), 'stop') + done).replaceAll('\r\n', '\r'))
  assert.deepEqual(await pending, [click, ...edit])
  assert.deepEqual(seen, [click, ...edit])
  const unknown = JSON.stringify({ actions: [{ ...field, target: 'constructor' }] })
  for (const response of [sse(event(unknown, 'stop') + done), json(unknown)])
    await assert.rejects(run(() => response, trace))
  assert.deepEqual(seen, [click, ...edit])
})

const packet = (event) => 'data: ' + JSON.stringify(event) + '\n\n'
const textDelta = { type: 'response.output_text.delta', delta: body }
const textBlock = { type: 'content_block_delta', delta: { type: 'text_delta', text: body } }
const stopBlock = { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }
const stopMessage = { type: 'message_stop' }
const complete = {
  type: 'response.completed',
  response: {
    status: 'completed',
    usage: { input_tokens: 9, output_tokens: 2 },
    output: [{ type: 'message', content: [{ type: 'output_text', text: body }] }],
  },
}

for (const { provider, plan, prefix, terminal, failures, plain } of [
  {
    provider: 'Responses',
    plan: (t, signal, send) => infer({ token: 'test' }, t, image, signal, send),
    prefix: [textDelta, { type: 'response.output_text.done', text: body }],
    terminal: [complete],
    plain: complete.response,
    failures: [
      [{ type: 'response.refusal.delta', delta: body }, complete],
      [textDelta, { type: 'response.incomplete' }, complete],
      [textDelta, { type: 'response.completed', response: { status: 'failed' } }],
      [textDelta, { type: 'response.completed', response: { output: [] } }],
      [textDelta, { type: 'response.output_text.done', text: 'different' }, complete],
      [
        { ...textDelta, sequence_number: 1 },
        { ...complete, sequence_number: 3 },
      ],
    ],
  },
  {
    provider: 'Anthropic',
    plan: (t, signal, send) => planAnthropic({ anthropicKey: 'test' }, t, image, signal, send),
    prefix: [
      { type: 'message_start', message: { usage: { input_tokens: 9 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: body } },
      textBlock,
    ],
    terminal: [stopBlock, stopMessage],
    plain: { content: [{ type: 'text', text: body }], stop_reason: 'end_turn' },
    failures: [
      [textBlock, stopMessage],
      [textBlock, stopBlock],
      [textBlock, { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, stopMessage],
      [textBlock, { type: 'error' }, stopBlock, stopMessage],
      [textBlock, stopBlock, textBlock, stopMessage],
      [
        { type: 'content_block_start', content_block: { type: 'tool_use' } },
        textBlock,
        stopBlock,
        stopMessage,
      ],
    ],
  },
]) {
  test(provider + ' starts review early but waits for its terminal event and records usage', async () => {
    const source = live()
    const seen = []
    const activity = new Activity()
    const result = plan(
      { ...task, activity, onStreamAction: (candidate) => seen.push(candidate) },
      new AbortController().signal,
      (_, init) => {
        assert.equal(JSON.parse(init.body).stream, true)
        return source.response
      },
    )
    source.push(prefix.map(packet).join(''))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(seen, [click])
    assert.equal(source.cancelled(), false)
    source.push(terminal.map(packet).join(''))
    assert.deepEqual(await result, [click])
    assert.equal(source.cancelled(), true)
    assert.deepEqual(activity.report().tokens, { input: 9, output: 2, total: 11 })
  })

  test(
    provider + ' rejects partial plans, contradictory final output and unsafe events without retry',
    async () => {
      for (const events of [prefix, ...failures]) {
        let attempts = 0
        await assert.rejects(
          plan(task, new AbortController().signal, () => {
            attempts++
            return sse(events.map(packet).join(''))
          }),
          (error) => error.message === '模型流式响应无效' && isModelOutputError(error),
        )
        assert.equal(attempts, 1)
      }
    },
  )

  test(
    provider + ' retries unsupported streaming once and keeps the independent reviewer buffered',
    async () => {
      const modes = []
      const send = (_, init) => {
        modes.push(JSON.parse(init.body).stream)
        return modes.length === 1
          ? Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
          : Response.json(plain)
      }
      for (const reviewing of [false, true])
        assert.deepEqual(await plan({ ...task, reviewing }, new AbortController().signal, send), [click])
      assert.deepEqual(modes, [true, undefined, undefined])
    },
  )
}

test('requestPlan records elapsed request timing on HTTP errors, stream errors, and missing bodies', async () => {
  const { readCompletion } = await import('../desktop/action-stream.mjs')
  await assert.rejects(
    readCompletion({ headers: new Headers(), body: null }, new AbortController().signal),
    /响应无效/,
  )

  const httpActivity = new Activity()
  await assert.rejects(
    run(() => ({ ok: false, status: 503, body: { cancel() {} } }), { activity: httpActivity }),
    /HTTP 503/,
  )
  assert.equal(httpActivity.report().requests.length, 1)
  assert.equal(Number.isInteger(httpActivity.report().requests[0].ms), true)
  assert.equal(httpActivity.report().requests[0].usage, null)

  const streamActivity = new Activity()
  await assert.rejects(
    run(() => sse(event(first, 'stop') + done), { activity: streamActivity }),
    /响应无效/,
  )
  assert.equal(streamActivity.report().requests.length, 1)
  assert.equal(Number.isInteger(streamActivity.report().requests[0].ms), true)
  assert.equal(streamActivity.report().requests[0].usage, null)
})

function streamObservation() {
  return {
    observationId: 'obs-stream-1',
    windowId: 'pid:10:win:1',
    scope: { area: { x: 0, y: 0, width: 1000, height: 1000 } },
    candidates: [
      { id: 'c1', role: 'button', name: 'Save', context: 'Profile', x: 200, y: 300, width: 60, height: 30 },
      { id: 'c2', role: 'button', name: 'Save', context: 'Billing', x: 200, y: 600, width: 60, height: 30 },
    ],
    bindings: {
      c1: { id: 'c1', windowId: 'pid:10:win:1', role: 'button', name: 'Save', context: 'Profile', rawRect: { x: 170, y: 285, width: 60, height: 30 } },
      c2: { id: 'c2', windowId: 'pid:10:win:1', role: 'button', name: 'Save', context: 'Billing', rawRect: { x: 170, y: 585, width: 60, height: 30 } },
    },
    protectedRects: [],
  }
}

for (const mode of ['json', 'stream', 'fallback']) {
  test('a late ' + mode + ' response cannot resolve c1 against the next AX observation', async () => {
    const obs = streamObservation()
    const previews = []
    const request = {
      ...task,
      axContext: createAxContext(obs),
      onStreamAction: mode === 'json' ? undefined : (a) => previews.push(a),
    }
    const reply = JSON.stringify({ actions: [{ name: 'click', target: 'c1' }] })
    const send = (_, init) => {
      const streaming = JSON.parse(init.body).stream
      if (mode === 'json' || streaming) {
        // Profile was removed while the reply was in flight. Billing is now c1.
        request.axContext.invalidate()
        request.axContext = createAxContext({
          ...obs,
          observationId: 'obs-stream-2',
          candidates: [{ ...obs.candidates[1], id: 'c1' }],
          bindings: { c1: { ...obs.bindings.c2, id: 'c1' } },
        })
      }
      if (streaming && mode === 'fallback')
        return Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
      return streaming ? sse(event(reply, 'stop') + done) : json(reply)
    }
    await assert.rejects(planDeepSeek(config, request, image, new AbortController().signal, send))
    assert.deepEqual(previews, [])
  })
}

test('streaming and plain JSON share one AX context, resolve same-name IDs, and reject invalid targets', async () => {
  const obs = streamObservation()
  const axContext = createAxContext(obs)

  // Two same-name Save candidates: stream c2 and verify streamed & final carry identical AX binding.
  const seen = []
  const payload = JSON.stringify({ actions: [{ name: 'click', target: 'c2' }] })
  const mid = payload.indexOf('"c2"') + 4
  const source = live()
  const pending = run(() => source.response, {
    axContext,
    onStreamAction: (candidate) => seen.push(candidate),
  })
  source.push(event(payload.slice(0, mid)))
  await new Promise((resolve) => setImmediate(resolve))
  source.push(event(payload.slice(mid), 'stop') + done)
  const finalPlan = await pending
  assert.equal(seen.length, 1)
  assert.equal(finalPlan.length, 1)
  assert.equal(isAxClick(seen[0]), true)
  assert.equal(sameAction(seen[0], finalPlan[0]), true)
  assert.equal(resolveAxBinding(finalPlan[0], axContext)?.id, 'c2')
  assert.equal(finalPlan[0].x, 200)
  assert.equal(finalPlan[0].y, 600)

  // Unsupported streaming falls back once to plain JSON using the same axContext.
  let attempts = 0
  const fallback = await run(
    (_, init) => {
      attempts++
      const parsed = JSON.parse(init.body)
      return parsed.stream
        ? Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
        : json(JSON.stringify({ actions: [{ name: 'click', target: 'c1' }] }))
    },
    { axContext },
  )
  assert.equal(attempts, 2)
  assert.equal(resolveAxBinding(fallback[0], axContext)?.id, 'c1')
  assert.equal(fallback[0].y, 300)

  // Reject unknown/undisplayed ID, conflicting coordinates, and doubleClick + target in both SSE and JSON.
  for (const bad of [
    { name: 'click', target: 'c99' },
    { name: 'click', target: 'c1', x: 999, y: 999 },
    { name: 'doubleClick', target: 'c1' },
  ]) {
    const rawBad = JSON.stringify({ actions: [bad] })
    for (const response of [sse(event(rawBad, 'stop') + done), json(rawBad)]) {
      await assert.rejects(run(() => response, { axContext }))
    }
  }

  // Reject duplicate IDs in observation even in SSE stream.
  const dupCtx = createAxContext({
    ...obs,
    candidates: [
      { id: 'c1', role: 'button', name: 'Save', x: 200, y: 300, width: 60, height: 30 },
      { id: 'c1', role: 'button', name: 'Delete', x: 400, y: 300, width: 60, height: 30 },
    ],
  })
  const rawC1 = JSON.stringify({ actions: [{ name: 'click', target: 'c1' }] })
  await assert.rejects(run(() => sse(event(rawC1, 'stop') + done), { axContext: dupCtx }))
})

test('streaming accepts matching markdown json fences across chunk splits and rejects unmatched fences', async () => {
  for (const fenced of [
    '```json\n' + body + '\n```',
    '```JSON\r\n' + body + '\r\n```',
    '```\n' + body + '\n```',
  ]) {
    const seen = []
    const source = live()
    const pending = run(() => source.response, { onStreamAction: (candidate) => seen.push(candidate) })
    source.push(event(fenced.slice(0, 12)))
    source.push(event(fenced.slice(12), 'stop') + done)
    assert.deepEqual(await pending, [click])
    assert.deepEqual(seen, [click])
  }

  for (const bad of [
    '```json\n' + body,
    body + '\n```',
    '```json\n' + body + '\n```junk',
    '```yaml\n' + body + '\n```',
    'Sure!\n```json\n' + body + '\n```',
  ]) {
    await assert.rejects(
      run(() => sse(event(bad, 'stop') + done)),
      /响应无效/,
    )
  }
})

test('buffered read-only reviewer retries once on transient 502/503/504 while normal planning never retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const pending = run(
    () => {
      calls++
      if (calls === 1) return new Response('gateway busy', { status: 503 })
      return json(JSON.stringify({ actions: [{ name: 'mark', x: 420, y: 700 }] }))
    },
    { reviewing: true },
  )
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(300)
  const plan = await pending
  assert.equal(calls, 2)
  assert.equal(plan[0].name, 'mark')

  let normalCalls = 0
  await assert.rejects(
    run(() => {
      normalCalls++
      return new Response('gateway busy', { status: 503 })
    }),
    /HTTP 503/,
  )
  assert.equal(normalCalls, 1)
})

test('compatible chat SSE handles gateway metadata chunks, empty or uppercase finish_reason, text parts, and clean EOF after stop', async () => {
  const provider = { chatUrl: 'http://localhost/v1/chat/completions', model: 'agnes-3.0-flash' }
  const activity = new Activity()
  const seen = []
  const gatewayStream =
    'data: {"id":"","choices":[]}\n\n' +
    'data: {"id":"req-1","choices":[{"index":0,"delta":{"role":"assistant","content":[{"type":"text","text":' +
    JSON.stringify(first) +
    '}]},"finish_reason":""}]}\n\n' +
    'data: {"id":"req-1","choices":[{"index":0,"delta":{"content":"]}"},"finish_reason":"STOP"}]}\n\n' +
    'data: {"id":"","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":6}}\n\n'

  const plan = await planChatVision(
    provider,
    { ...task, activity, onStreamAction: (a) => seen.push(a) },
    image,
    new AbortController().signal,
    () => sse(gatewayStream),
  )
  assert.deepEqual(plan, [click])
  assert.deepEqual(seen, [click])
  assert.deepEqual(activity.report().tokens, { input: 15, output: 6, total: 21 })

  // Trailing [DONE] without a final blank line and uppercase END_TURN also succeed.
  const noTrailingBlank =
    'data: {"id":"req-2","choices":[{"index":0,"delta":{"content":' +
    JSON.stringify(body) +
    '},"finish_reason":"END_TURN"}]}\n\ndata: [DONE]'
  assert.deepEqual(
    await planChatVision(provider, task, image, new AbortController().signal, () => sse(noTrailingBlank)),
    [click],
  )

  // Security invariants remain enforced: truncated EOF, conflicting non-empty IDs, non-string finish_reason, and invalid part arrays reject.
  for (const [bad, noPreview] of [
    ['data: {"id":"req-3","choices":[{"index":0,"delta":{"content":' + JSON.stringify(body) + '},"finish_reason":""}]}\n\n', false],
    [
      'data: {"id":"req-3","choices":[{"index":0,"delta":{"content":' +
        JSON.stringify(first) +
        '},"finish_reason":null}]}\n\n' +
        'data: {"id":"req-4","choices":[{"index":0,"delta":{"content":"]}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      false,
    ],
    [
      'data: {"id":"req-5","choices":[{"index":0,"delta":{"content":[{"type":"text","text":' +
        JSON.stringify(first) +
        '},{"type":"tool_use","text":"x"}]},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      true,
    ],
    ['data: {"id":"req-6","choices":[{"index":0,"delta":{"content":' + JSON.stringify(body) + '},"finish_reason":2}]}\n\ndata: [DONE]\n\n', true],
  ]) {
    const previews = []
    await assert.rejects(
      planChatVision(
        provider,
        { ...task, onStreamAction: (a) => previews.push(a) },
        image,
        new AbortController().signal,
        () => sse(bad),
      ),
      /流式响应无效/,
    )
    if (noPreview) assert.deepEqual(previews, [])
  }
})
