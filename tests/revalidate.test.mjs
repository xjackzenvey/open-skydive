import test from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '../src/session.mjs'
import { action, needsReview, observedLabel, ocrTarget } from '../src/actions.mjs'
import { resolveLabel, verifyOcrClick } from '../desktop/ocr.mjs'
import { textPlan } from '../desktop/text-model.mjs'

const button = { x: 300, y: 450, width: 80, height: 40, text: 'Save draft' }
const replacement = { ...button, text: 'Delete draft' }
const moved = { ...button, x: 550 }
const command = { label: button.text, gesture: 'click' }
const controller = new AbortController()

async function modelClick(labels, click, controls) {
  return textPlan(
    { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' },
    { goal: button.text, config: {}, memory: [], history: [], controls },
    labels,
    controller.signal,
    async () =>
      Response.json({
        choices: [{ message: { content: JSON.stringify({ actions: [click] }) } }],
      }),
  )
}

test('model OCR clicks bind to a unique observed label and cannot bypass approval', async () => {
  for (const name of ['click', 'rightClick', 'doubleClick']) {
    const [raw] = await modelClick([button], { name, target: 't0', x: 1, y: 2 })
    const a = action(raw)
    assert.equal(a[ocrTarget], button.text)
    assert.equal(a.x, button.x)
    assert.equal(needsReview(a, { desktop: true, fastClicks: true }), true)
    const [coords] = await modelClick([button], { name, x: button.x, y: button.y })
    assert.equal(coords[ocrTarget], button.text)
    await assert.rejects(modelClick([button], { name, x: 2, y: 3 }), /未找到/)
    await assert.rejects(modelClick([button, moved], { name, target: 't0' }), /多个/)
  }
  const [canvas] = await modelClick(null, { name: 'click', target: 'dusk' }, { dusk: button })
  assert.equal(canvas[ocrTarget], undefined)
  assert.equal(action({ ...canvas, ocrTarget: 'fake' })[ocrTarget], undefined)
})

test('text planner asks for a fresh proposal after an ambiguous OCR click', async () => {
  const fieldLabel = { ...button, x: 250, text: 'Draft name' }
  let calls = 0
  const [click] = await textPlan(
    { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' },
    { goal: 'Edit the draft name', config: {}, memory: [], history: [] },
    [button, moved, fieldLabel],
    controller.signal,
    async (_url, { body }) => {
      calls++
      if (calls === 2) assert.match(JSON.parse(body).messages[0].content, /previous proposal was invalid/)
      const actions = [{ name: 'click', target: calls === 1 ? 't0' : 't2' }]
      return Response.json({ choices: [{ message: { content: JSON.stringify({ actions }) } }] })
    },
  )
  assert.equal(calls, 2)
  assert.equal(click[ocrTarget], fieldLabel.text)
  assert.equal(needsReview(click, { desktop: true, fastClicks: true }), true)
})

test('an OCR field edit keeps the binding and can follow a reviewed focus click without clicking again', async () => {
  const field = { ...button, text: 'Enter name' }
  const proposal = { name: 'edit', label: field.text, text: 'Revised title' }
  const config = { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' }
  const task = { goal: 'Replace the name', config: {}, memory: [], history: [] }
  const send = async () => Response.json({ choices: [{ message: { content: JSON.stringify({ actions: [proposal] }) } }] })
  const plan = await textPlan(config, task, [field], controller.signal, send)
  assert.deepEqual(plan.map((step) => step.name), ['click', 'key', 'type'])
  assert.equal(plan[0][ocrTarget], field.text)
  assert(plan.every((item) => needsReview(item, { desktop: true, fastClicks: true })))
  const focusedTask = { ...task, history: [plan[0]], canVerifyGoal: () => true }
  const focused = await textPlan(config, focusedTask, [field], controller.signal, send)
  assert.deepEqual(focused.map((step) => step.name), ['key', 'type'])
  await assert.rejects(textPlan(config, focusedTask, [field, { ...field, x: 100 }], controller.signal, send), /多个/)
})

test('text planner preserves observedLabel from history for completedActions, recentFieldEdits and focus reuse', async () => {
  const field = { ...button, text: 'Enter name' }
  const proposal = { name: 'edit', label: field.text, text: 'Updated title' }
  const config = { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' }
  let seenInput = null
  const send = async (_url, { body }) => {
    seenInput = JSON.parse(JSON.parse(body).messages.at(-1).content)
    return Response.json({ choices: [{ message: { content: JSON.stringify({ actions: [proposal] }) } }] })
  }
  const history = [
    { name: 'click', x: field.x, y: field.y, [observedLabel]: field.text },
    { name: 'type', text: 'First title' },
    { name: 'click', x: field.x, y: field.y, [observedLabel]: field.text },
  ]
  const focused = await textPlan(
    config,
    { goal: 'Replace the name', config: {}, memory: [], history, canVerifyGoal: () => true },
    [field],
    controller.signal,
    send,
  )
  assert.equal(seenInput.completedActions[0].observedLabel, field.text)
  assert.deepEqual(seenInput.recentFieldEdits, [{ label: field.text, text: 'First title' }])
  assert.deepEqual(focused.map((step) => step.name), ['key', 'type'])
})

test('local and model clicks stop when a reviewed target is replaced, moved or duplicated', async () => {
  const [model] = await modelClick([button], { name: 'click', target: 't0' })
  for (const raw of [resolveLabel(command, [button]), model]) {
    const a = action(raw)
    const verify = (labels) => verifyOcrClick(a, (cmd) => resolveLabel(cmd, labels), controller.signal)
    await verify([button])
    await verify([{ ...button, x: button.x + 1 }])
    await assert.rejects(verify([]), /未找到/)
    await assert.rejects(verify([replacement]), /未找到/)
    await assert.rejects(verify([moved, replacement]), /已移动/)
    await assert.rejects(verify([button, moved]), /多个/)
  }
})

test('takeover cancels a pending recheck even when the recognizer returns late', async () => {
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const dispatched = []
  const session = new Session(
    {
      locate: (cmd) => resolveLabel(cmd, [button]),
      async perform(a, cfg, signal) {
        await verifyOcrClick(
          a,
          () => {
            started.resolve()
            return result.promise
          },
          signal,
        )
        dispatched.push(a)
      },
    },
    () => {},
  )
  Object.assign(session.config, { desktop: true, localOcr: true, fastClicks: true })
  const pending = session.submit('click "Save draft" then type "draft"')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await started.promise
  session.takeOver()
  result.resolve(resolveLabel(command, [button]))
  await pending
  assert.equal(session.state.phase, 'paused')
  await session.resume()
  assert.equal(session.state.phase, 'paused')
  assert.match(session.state.text, /核验|确认/)
  assert.deepEqual(dispatched, [])
})

test('OCR target replacement still fails closed under smart and turbo askPolicy', async () => {
  for (const askPolicy of ['smart', 'turbo']) {
    const dispatched = []
    const session = new Session(
      {
        focusToken: () => 'notes',
        focusName: () => 'Notes',
        locate: (cmd) => resolveLabel(cmd, [button]),
        plan: () => [action({ name: 'click', x: button.x, y: button.y, [ocrTarget]: button.text })],
        async perform(a, _cfg, signal) {
          // Control was replaced with "Delete draft" before dispatch.
          await verifyOcrClick(a, (cmd) => resolveLabel(cmd, [replacement]), signal)
          dispatched.push(a)
        },
      },
      (s) => {
        if (s.phase === 'review') queueMicrotask(() => session.review(s.id, true))
      },
    )
    Object.assign(session.config, { desktop: true, mode: 'vision', localOcr: true, askPolicy, quick: false })
    await session.submit('Save draft')
    assert.equal(session.state.phase, 'error', askPolicy)
    assert.match(session.state.text, /未找到/, askPolicy)
    assert.deepEqual(dispatched, [], askPolicy)
  }
})
