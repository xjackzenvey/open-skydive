import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_GEMINI_MODEL, geminiEndpoint, isGemini25Flash, normalizeGeminiModel, planGemini } from '../desktop/gemini-vision.mjs'
import { Activity } from '../src/activity.mjs'
import { createAxContext, isModelOutputError, resolveAxBinding } from '../src/actions.mjs'

const IMAGE = 'data:image/jpeg;base64,QUJDRA=='
const provider = { geminiKey: 'AIzaSecretGeminiKey99999', model: DEFAULT_GEMINI_MODEL }
const baseTask = {
  goal: 'Click Save',
  config: { desktop: true, speed: 'fast', incremental: true },
  history: [],
  memory: [],
  rounds: 1,
  onStreamAction() {},
}
const sseHeaders = { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }
const sse = (text) => new Response(text, sseHeaders)
const chunk = (parts, finishReason, extra = {}) =>
  'data: ' +
  JSON.stringify({
    responseId: 'gem-resp-1',
    candidates: [
      {
        index: 0,
        ...(parts ? { content: { role: 'model', parts } } : {}),
        ...(finishReason ? { finishReason } : {}),
      },
    ],
    ...extra,
  }) +
  '\r\n\r\n'

function liveStream() {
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
      for (const byte of Buffer.from(text)) writer.enqueue(Uint8Array.of(byte))
    },
    close() {
      writer.close()
    },
  }
}

test('Gemini validates model IDs and puts credentials only in x-goog-api-key header', async () => {
  assert.equal(normalizeGeminiModel('models/gemini-2.5-flash'), 'gemini-2.5-flash')
  assert.equal(
    geminiEndpoint('gemini-2.5-flash', true).href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  )
  assert.equal(
    geminiEndpoint('gemini-2.5-flash', false).href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
  )
  let sent = 0
  for (const bad of ['', '   ', '../other', 'gemini?key=x', 'gemini/flash', provider.geminiKey, 'models/' + provider.geminiKey]) {
    await assert.rejects(
      planGemini({ geminiKey: provider.geminiKey, model: bad }, baseTask, IMAGE, new AbortController().signal, () => {
        sent++
      }),
      /模型名称无效/,
    )
  }
  await assert.rejects(
    planGemini({ geminiKey: '', model: DEFAULT_GEMINI_MODEL }, baseTask, IMAGE, new AbortController().signal, () => {
      sent++
    }),
    /未配置 Gemini/,
  )
  await assert.rejects(
    planGemini(provider, baseTask, 'not-an-image', new AbortController().signal, () => {
      sent++
    }),
    /截图无效/,
  )
  assert.equal(sent, 0)
})

test('Gemini SSE streams early action previews, ignores thought parts, and records usageMetadata', async () => {
  const live = liveStream()
  const seen = []
  const firstPreview = Promise.withResolvers()
  const activity = new Activity()
  const click = { name: 'click', x: 420, y: 700 }
  const type = { name: 'type', text: 'hello' }
  const firstPart = '{"actions":[' + JSON.stringify(click)

  const pending = planGemini(
    provider,
    {
      ...baseTask,
      activity,
      screenshotSize: { width: 1440, height: 900 },
      onStreamAction(candidate, index) {
        seen.push([index, { ...candidate }])
        firstPreview.resolve()
      },
    },
    IMAGE,
    new AbortController().signal,
    async (url, init) => {
      assert.equal(
        url,
        `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:streamGenerateContent?alt=sse`,
      )
      assert.equal(init.headers['x-goog-api-key'], provider.geminiKey)
      assert.equal(init.headers.Authorization, undefined)
      assert.equal(init.redirect, 'error')
      assert.doesNotMatch(url, /AIzaSecretGeminiKey99999/)
      assert.doesNotMatch(init.body, /AIzaSecretGeminiKey99999/)
      const body = JSON.parse(init.body)
      assert.equal(body.stream, undefined)
      assert.match(body.systemInstruction.parts[0].text, /1440 pixels wide and 900 pixels tall/)
      assert.equal(body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg')
      assert.equal(body.contents[0].parts[1].inlineData.data, 'QUJDRA==')
      assert.equal(body.generationConfig.responseMimeType, 'application/json')
      return live.response
    },
  )

  live.push(chunk([{ thought: true, text: 'thinking about target' }]))
  live.push(chunk([{ text: firstPart.slice(0, -1) }]))
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(seen, [])
  live.push(chunk([{ text: '}' }]))
  await firstPreview.promise
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], [0, click])
  live.push(
    chunk([{ text: ',' + JSON.stringify(type) + ']}' }], 'STOP', {
      usageMetadata: { promptTokenCount: 210, candidatesTokenCount: 45, totalTokenCount: 255 },
    }),
  )
  const actions = await pending
  assert.deepEqual(actions, [click, type])
  assert.equal(live.cancelled(), true)
  assert.deepEqual(activity.report().tokens, { input: 210, output: 45, total: 255 })
})

test('Gemini handles SSE duplicate events, rejects conflicting replays, switched responseId, and duplicate actions', async () => {
  const click = { name: 'click', x: 300, y: 400 }
  const part1 = 'id: 1\n' + chunk([{ text: '{"actions":[' + JSON.stringify(click) }])
  const part2 = 'id: 2\n' + chunk([{ text: ']}' }], 'STOP')

  // Exact replayed SSE event ID is safely ignored.
  const seen = []
  const ok = await planGemini(
    provider,
    { ...baseTask, onStreamAction: (c) => seen.push(c) },
    IMAGE,
    new AbortController().signal,
    async () => sse(part1 + part1 + part2),
  )
  assert.deepEqual(ok, [click])
  assert.equal(seen.length, 1)

  // Conflicting replay for same SSE ID fails without retry.
  let attempts = 0
  const conflict = 'id: 1\n' + chunk([{ text: '{"actions":[{"name":"click","x":1,"y":2}' }])
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () => {
      attempts++
      return sse(part1 + conflict + part2)
    }),
    /流式响应无效/,
  )
  assert.equal(attempts, 1)

  // Duplicate chunk without SSE ID producing malformed/duplicate JSON fails without retry.
  attempts = 0
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () => {
      attempts++
      return sse(
        chunk([{ text: '{"actions":[' + JSON.stringify(click) }]) +
          chunk([{ text: ',' + JSON.stringify(click) + ']}' }], 'STOP'),
      )
    }),
    /流式响应无效/,
  )
  assert.equal(attempts, 1)

  // Switched responseId mid-stream fails cleanly.
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () =>
      sse(
        chunk([{ text: '{"actions":[' + JSON.stringify(click) }]) +
          chunk([{ text: ']}' }], 'STOP', { responseId: 'gem-resp-2' }),
      ),
    ),
    /流式响应无效/,
  )
})

test('Gemini requires STOP for a buffered action and skips previews from rejected SSE events', async () => {
  const text = '{"actions":[{"name":"click","x":100,"y":200}]}'
  for (const finishReason of [undefined, '', 'FINISH_REASON_UNSPECIFIED']) {
    const send = async () => Response.json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] })
    await assert.rejects(
      planGemini(provider, { ...baseTask, onStreamAction: undefined }, IMAGE, new AbortController().signal, send),
      /没有完成响应/,
    )
  }
  for (const reason of ['SAFETY', 'MAX_TOKENS', 'RECITATION', 'OTHER']) {
    const seen = []
    const task = { ...baseTask, onStreamAction: (action) => seen.push(action) }
    await assert.rejects(
      planGemini(provider, task, IMAGE, new AbortController().signal, async () => sse(chunk([{ text }], reason))),
      /安全策略拦截|流式响应无效/,
    )
    assert.deepEqual(seen, [], reason)
  }
})

test('Gemini rejects truncated streams, MAX_TOKENS, safety refusals, and functionCall without retry', async () => {
  const click = { name: 'click', x: 100, y: 200 }

  // EOF before finishReason STOP (truncated stream) never retries.
  let attempts = 0
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () => {
      attempts++
      return sse(chunk([{ text: '{"actions":[' + JSON.stringify(click) + ']}' }]))
    }),
    (err) => err.message === '模型流式响应无效' && isModelOutputError(err),
  )
  assert.equal(attempts, 1)

  // finishReason MAX_TOKENS fails without retry.
  attempts = 0
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () => {
      attempts++
      return sse(chunk([{ text: '{"actions":[' + JSON.stringify(click) }], 'MAX_TOKENS'))
    }),
    (err) => err.message === '模型流式响应无效' && isModelOutputError(err),
  )
  assert.equal(attempts, 1)

  // Safety refusal in stream or buffered mode throws clear non-retried error.
  for (const body of [
    sse(chunk([{ text: '' }], 'SAFETY')),
    sse('data: ' + JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }) + '\n\n'),
  ]) {
    attempts = 0
    await assert.rejects(
      planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () => {
        attempts++
        return body
      }),
      (err) => /安全策略/.test(err.message) && !isModelOutputError(err),
    )
    assert.equal(attempts, 1)
  }

  // Buffered safety block & functionCall rejection.
  await assert.rejects(
    planGemini(provider, { ...baseTask, config: { desktop: true, speed: 'normal' } }, IMAGE, new AbortController().signal, async () =>
      Response.json({ promptFeedback: { blockReason: 'SAFETY' } }),
    ),
    /安全策略/,
  )
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () =>
      sse(chunk([{ functionCall: { name: 'exec', args: {} } }], 'STOP')),
    ),
    /流式响应无效/,
  )
})

test('Gemini cancels pending SSE stream on AbortSignal and releases unused HTTP error bodies', async () => {
  const live = liveStream()
  const controller = new AbortController()
  let notified = 0
  const pending = planGemini(
    provider,
    { ...baseTask, onStreamAction: () => notified++ },
    IMAGE,
    controller.signal,
    async () => live.response,
  )
  live.push(chunk([{ text: '{"actions":[{"name":"click","x":10' }]))
  await new Promise((r) => setImmediate(r))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(live.cancelled(), true)
  assert.equal(notified, 0)

  // Unused HTTP error body is cancelled and never echoed.
  let cancelled = 0
  const errBody = new ReadableStream({
    pull(c) {
      c.enqueue(Buffer.from('secret-server-body-' + provider.geminiKey))
    },
    cancel() {
      cancelled++
    },
  })
  await assert.rejects(
    planGemini(provider, baseTask, IMAGE, new AbortController().signal, async () => new Response(errBody, { status: 403 })),
    (err) => err.message.includes('HTTP 403') && !err.message.includes('secret-server-body') && !err.message.includes(provider.geminiKey),
  )
  await new Promise((r) => setImmediate(r))
  assert.equal(cancelled, 1)
})

test('Gemini falls back once to buffered generateContent when streaming is unsupported, and honors AX invalidation', async () => {
  const urls = []
  const actions = await planGemini(
    provider,
    baseTask,
    IMAGE,
    new AbortController().signal,
    async (url) => {
      urls.push(url)
      if (urls.length === 1) {
        return Response.json(
          { error: { code: 400, message: 'Streaming is not supported for this model' } },
          { status: 400 },
        )
      }
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"actions":[{"name":"click","x":250,"y":350}]}' }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
      })
    },
  )
  assert.equal(urls.length, 2)
  assert.match(urls[0], /:streamGenerateContent\?alt=sse$/)
  assert.match(urls[1], /:generateContent$/)
  assert.deepEqual(actions, [{ name: 'click', x: 250, y: 350 }])

  // Late AX response cannot resolve after invalidation.
  const axContext = createAxContext({
    observationId: 'obs-gem-1',
    windowId: 'pid:9:win:1',
    scope: { area: { x: 0, y: 0, width: 1000, height: 1000 } },
    candidates: [{ id: 'c1', role: 'button', name: 'Save', x: 200, y: 300, width: 80, height: 30 }],
    bindings: { c1: { id: 'c1', windowId: 'pid:9:win:1', nativeId: 'N1', rawRect: { x: 160, y: 285, width: 80, height: 30 } } },
    protectedRects: [],
  })
  const gate = Promise.withResolvers()
  const late = planGemini(
    provider,
    { ...baseTask, config: { desktop: true, speed: 'normal', axTree: true }, axContext },
    IMAGE,
    new AbortController().signal,
    async () => {
      await gate.promise
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"actions":[{"name":"click","target":"c1"}]}' }] } }],
      })
    },
  )
  axContext.invalidate()
  gate.resolve()
  await assert.rejects(late, /无障碍控件|无障碍观测已失效/)
  assert.equal(resolveAxBinding({ name: 'click' }, axContext), null)
})

test('Gemini sets dynamic-thinking token budgets safely, treats unspecified finishReason as in-progress, and counts thoughtsTokenCount', async () => {
  assert.equal(isGemini25Flash('gemini-2.5-flash'), true)
  assert.equal(isGemini25Flash('gemini-2.5-flash-lite'), true)
  assert.equal(isGemini25Flash('models/gemini-2.5-flash-preview-05-20'), true)
  assert.equal(isGemini25Flash('gemini-2.5-pro'), false)
  assert.equal(isGemini25Flash('gemini-2.0-flash'), false)

  // Normal planning uses 4096 maxOutputTokens and LOW thinkingLevel on default Gemini Helium.
  let normalBody
  const activity1 = new Activity()
  const click = { name: 'click', x: 500, y: 500 }
  const sseRes = await planGemini(
    provider,
    { ...baseTask, activity: activity1 },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      normalBody = JSON.parse(init.body)
      return sse(
        'data: ' +
          JSON.stringify({
            responseId: 'r-mid',
            candidates: [{ index: 0, content: { parts: [{ text: '{"actions":[' }] }, finishReason: '' }],
          }) +
          '\r\n\r\n' +
          'data: ' +
          JSON.stringify({
            responseId: 'r-mid',
            candidates: [
              {
                index: 0,
                content: { parts: [{ text: JSON.stringify(click) }] },
                finishReason: 'FINISH_REASON_UNSPECIFIED',
              },
            ],
            usageMetadata: { promptTokenCount: 100, thoughtsTokenCount: 60 },
          }) +
          '\r\n\r\n' +
          'data: ' +
          JSON.stringify({
            responseId: 'r-mid',
            candidates: [{ index: 0, content: { parts: [{ text: ']}' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, thoughtsTokenCount: 75 },
          }) +
          '\r\n\r\n',
      )
    },
  )
  assert.deepEqual(sseRes, [click])
  assert.equal(normalBody.generationConfig.maxOutputTokens, 4096)
  assert.deepEqual(normalBody.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' })
  assert.deepEqual(activity1.report().tokens, { input: 100, output: 100, total: 200 })

  // Thoughts-only usageMetadata (missing candidatesTokenCount) is still recorded cleanly.
  const activity2 = new Activity()
  await planGemini(
    provider,
    { ...baseTask, activity: activity2, config: { desktop: true, speed: 'normal' } },
    IMAGE,
    new AbortController().signal,
    async () =>
      Response.json({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: '{"actions":[{"name":"done","text":"ok"}]}' }] },
          },
        ],
        usageMetadata: { promptTokenCount: 90, thoughtsTokenCount: 40 },
      }),
  )
  assert.deepEqual(activity2.report().tokens, { input: 90, output: 40, total: 130 })

  // shortReview uses 2048 tokens; thinkingConfig matches each Gemini model family.
  for (const [model, reviewing, expectedThinking] of [
    ['gemini-helium', false, { thinkingLevel: 'LOW' }],
    ['gemini-helium', true, { thinkingLevel: 'MINIMAL' }],
    ['gemini-4-hydrogen', false, { thinkingLevel: 'LOW' }],
    ['gemini-4-neon', true, { thinkingLevel: 'LOW' }],
    ['gemini-4-carbon', false, { thinkingLevel: 'LOW' }],
    ['gemini-2.5-flash', true, { thinkingBudget: 0 }],
    ['gemini-2.5-flash', false, undefined],
    ['gemini-2.5-pro', true, undefined],
    ['gemini-2.0-flash', true, undefined],
  ]) {
    let seenBody
    await planGemini(
      { geminiKey: provider.geminiKey, model },
      reviewing ? { ...baseTask, reviewing: true } : baseTask,
      IMAGE,
      new AbortController().signal,
      async (_url, init) => {
        seenBody = JSON.parse(init.body)
        return Response.json({
          candidates: [
            { finishReason: 'STOP', content: { parts: [{ text: '{"actions":[{"name":"mark","x":100,"y":100}]}' }] } },
          ],
        })
      },
    )
    assert.equal(seenBody.generationConfig.maxOutputTokens, reviewing ? 2048 : 4096, model)
    assert.deepEqual(seenBody.generationConfig.thinkingConfig, expectedThinking, `${model} reviewing=${reviewing}`)
  }
})
