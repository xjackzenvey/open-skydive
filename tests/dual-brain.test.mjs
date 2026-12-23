import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { SpeechTurns } from '../desktop/duplex.mjs'
import { devNull } from 'node:os'
import { loadConfig } from '../desktop/config.mjs'
import { executionSettings } from '../desktop/native-route.mjs'
import { actionEvidence, checkRisk, confirmListSelection, createActionAssessor, createDecider, decisionQuestion, decisionReviewer, matchObservedLabel, riskReview, routeSpeech, verdict } from '../desktop/dual-brain.mjs'
import { action, actionRisk, lowRiskClick, observedLabel, sameAction } from '../src/actions.mjs'
import { Session, defaults } from '../src/session.mjs'

const { signal } = new AbortController()
const click = { name: 'click', x: 250, y: 400, expectedEffect: 'The draft opens.' }

function answer(name, choice, probability = 0.99) {
  return { name, type: 'choice', choice, probabilities: [{ value: choice, probability }] }
}

test('the fast brain abstains on timeout, invalid labels, and missing probability', async () => {
  const question = decisionQuestion('risk')
  const decide = createDecider({ valenUrl: 'http://localhost/v1/decisions' }, async () => {
    throw Error('unavailable')
  })
  assert.deepEqual(await decide({ input: { action: 'Enter' }, questions: [question], signal }), [])
  for (const result of [answer('risk', 'authorization'), answer('risk', 'low', 2), {
    ...answer('risk', 'low'), probabilities: [null],
  }])
    assert.equal(verdict([result], question), 'unknown')
})

test('an abstaining risk check allows scoped typing while explicit risk and submission still prompt', () => {
  const type = { name: 'type', text: 'sample' }
  const check = (a, risk, grouped = true) => riskReview(a, risk, 'Valen', grouped)
  for (const a of [click, type, { name: 'key', key: 'tab' }]) {
    assert.equal(check(a, 'unknown'), undefined)
    assert.match(check(a, 'unknown', false), /风险待确认/)
    assert.match(check(a, 'needs_review'), /需确认/)
    assert.equal(check({ ...a, review: 'Verify destination' }, 'unknown'), 'Verify destination')
  }
  assert.match(check({ name: 'key', key: 'enter' }, 'unknown'), /风险待确认/)
})

test('Dual disagreement vetoes a click approved together with subsequent typing', async () => {
  const performed = []
  const vote = Promise.withResolvers()
  const session = new Session({
    focusToken: () => 'browser',
    plan(task) {
      task.setReviewer(() => vote.promise)
      return [click, { name: 'type', text: 'sample' }]
    },
    assessAction: (a) => a,
    perform: (a) => performed.push(a),
  }, () => {})
  session.config = { ...defaults, mode: 'vision', desktop: true, brain: 'dual', fastDecision: true, taskReview: true }
  const work = session.submit('Fill in the search field')
  await flush()
  assert.equal(session.state.taskReview, true)
  session.review(session.state.id, true)
  vote.reject(Error('两次定位不一致'))
  await work
  assert.equal(session.state.phase, 'error')
  assert.deepEqual(performed, [])
})

test('dual fast clicks still need a low risk vote, target agreement and a fresh scene', async () => {
  for (const result of ['low', 'unknown', 'flagged', 'send', 'disagreement', 'stale']) {
    const actions = []
    const states = []
    const messageReview = { recipient: 'Design team', text: 'Test draft.' }
    const proposal = result === 'send' ? { ...click, messageReview } : click
    let checked = false
    let current = false
    const session = new Session({
      focusToken: () => 'app',
      plan(task) {
        task.observe({ hash: task.rounds })
        if (task.rounds > 1) return [{ name: 'done', text: 'Finished.' }]
        task.setReviewer(() => {
          if (result === 'disagreement') throw Error('两次定位不一致')
          checked = true
        })
        return [proposal]
      },
      assessAction: (a) => ({
        ...a,
        ...(result !== 'unknown' && { [lowRiskClick]: true }),
        ...(result === 'flagged' && { review: 'Review this.' }),
      }),
      revalidatePlan: () => current = result !== 'stale',
      recordAction() {},
      perform(a) {
        assert(checked && current)
        actions.push(a)
      },
    }, (state) => states.push(state))
    session.config = {
      ...defaults, mode: 'vision', desktop: true, quick: false, brain: 'dual',
      fastDecision: true, fastClicks: true, taskReview: true,
    }
    const work = session.submit('Open the search field')
    try {
      await flush()
      if (['unknown', 'flagged', 'send'].includes(result)) {
        assert.equal(session.state.phase, 'review', result)
        assert.equal(session.state.countdownMs, 0, result)
        assert.deepEqual(actions, [], result)
        session.review(session.state.id, false)
      }
      await work
      if (['low', 'disagreement', 'stale'].includes(result)) {
        assert.equal(states.some((s) => s.phase === 'review'), false, result)
        assert.equal(actions.length, result === 'low' ? 1 : 0, result)
      }
    } finally {
      session.stop()
      await work
    }
  }
})

test('an unqualified Save cannot pick between duplicate labels, even beyond the model candidates', async () => {
  const labels = [
    { text: 'Save', x: click.x, y: click.y },
    ...Array.from({ length: 40 }, (_, i) => ({ text: 'Row ' + i, x: 30, y: i * 20 })),
    { text: ' ＳＡＶＥ ', x: 800, y: 400 },
  ]
  let requests = 0
  const decide = async () => {
    requests++
    return [answer('target', 'ocr-0')]
  }
  const fallback = () => assert.fail('An ambiguous repeated label cannot become a click')
  for (const goal of ['Click Save', '点击 Save 按钮']) {
    const review = decisionReviewer(decide, { goal }, 'frame', {}, fallback, labels)
    await assert.rejects(review(click, signal), /不一致/)
  }
  assert.equal(requests, 0)
})

test('a pane-qualified request can distinguish duplicate labels and still requires coordinate agreement', async () => {
  const task = { goal: 'Click Save in the left pane' }
  const labels = [
    { text: 'Save', x: click.x, y: click.y },
    { text: 'Save', x: 800, y: 400 },
  ]
  const fallback = () => assert.fail('A decisive target needs no visual fallback')
  const agree = decisionReviewer(async () => [answer('target', 'ocr-0')], task, 'frame', {}, fallback, labels)
  await agree(click, signal)
  for (const choice of ['ambiguous', 'ocr-1']) {
    const mismatch = decisionReviewer(async () => [answer('target', choice)], task, 'frame', {}, fallback, labels)
    await assert.rejects(mismatch(click, signal), /不一致/)
  }
})

const paletteTask = { goal: 'Set the palette to Sunset and change the title to Twin Peaks.' }
const controls = { dusk: click, forest: { x: 800, y: 400 } }

test('low confidence sends the proposed click to independent visual verification immediately', async () => {
  const fallback = async (proposed) => assert.equal(proposed, click)
  const review = decisionReviewer(async () => [answer('target', 'dusk', 0.7363)], paletteTask, 'frame', controls, fallback)
  await review(click, signal)
})

test('a slow fast brain starts visual verification once and waits for its vote before releasing the click', async () => {
  const vote = Promise.withResolvers()
  const started = Promise.withResolvers()
  let calls = 0
  const review = decisionReviewer(() => vote.promise, paletteTask, 'frame', controls, async () => {
    calls++
    started.resolve()
  })
  let released = false
  const pending = review(click, signal).then(() => { released = true })
  await started.promise
  assert.equal(released, false)
  vote.resolve([])
  await pending
  assert.equal(calls, 1)
})

test('strong disagreement cancels an outstanding speculative review', async () => {
  const vote = Promise.withResolvers()
  const started = Promise.withResolvers()
  const review = decisionReviewer(() => vote.promise, paletteTask, 'frame', controls, (_click, signal) => {
    started.resolve(signal)
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const pending = review(click, signal)
  const visual = await started.promise
  vote.resolve([answer('target', 'forest')])
  await assert.rejects(pending, /不一致/)
  assert.equal(visual.aborted, true)
})

test('failed visual review cannot release a click after the fast brain abstains', async () => {
  const vote = Promise.withResolvers()
  const started = Promise.withResolvers()
  const review = decisionReviewer(() => vote.promise, paletteTask, 'frame', controls, async () => {
    started.resolve()
    throw Error('visual timed out')
  })
  const pending = review(click, signal)
  await started.promise
  await flush()
  vote.resolve([])
  await assert.rejects(pending, /visual timed out/)
})

test('task cancellation invalidates both reviews even when the fast brain responds late', async () => {
  const controller = new AbortController()
  const vote = Promise.withResolvers()
  const started = Promise.withResolvers()
  const review = decisionReviewer(() => vote.promise, paletteTask, 'frame', controls, async (_click, signal) => {
    started.resolve(signal)
  })
  const pending = review(click, controller.signal)
  const visual = await started.promise
  controller.abort(Error('revision'))
  assert.equal(visual.aborted, true)
  vote.resolve([answer('target', 'dusk')])
  await assert.rejects(pending, /revision/)
})

test('trusted canvas controls only need a choice and include progress context', async () => {
  const goal = { originalRequest: 'Use Sunset, then star it', revisions: ['Use Forest instead.'] }
  const task = { goal, history: [click] }
  const star = { name: 'click', x: 800, y: 900 }
  const controls = { star, selected: 'forest', favorite: false }
  const review = decisionReviewer(async ({ input, image, questions }) => {
    assert.deepEqual(questions.map(({ name }) => name), ['target'])
    assert.match(questions[0].instructions, /Later revisions replace conflicting instructions/)
    assert.equal(image, undefined)
    assert.equal(input.latest_revision, goal.revisions.at(-1))
    assert.deepEqual(input.request, goal)
    assert.equal(input.current.selected, 'forest')
    assert.equal(input.current.favorite, false)
    assert.equal(input.completed_actions[0].type, 'click')
    return [answer('target', 'star')]
  }, task, 'frame', controls, () => assert.fail('The anchored control already corroborates the proposal'))
  await review(star, signal)
})

test('late recognition from a superseded utterance cannot submit a stale command', async () => {
  const requests = [], submitted = []
  const turns = new SpeechTurns({
    preview: { cancel() {}, partial() {} },
    timing() {},
    takeover() { assert.fail('Microphone onset is not evidence of an addressed request') },
    transcript() {},
    classify: () => (_text, _final, signal) => new Promise((resolve) => requests.push({ resolve, signal })),
    submit: (...args) => submitted.push(args),
  })
  const first = turns.begin()
  const pending = turns.finish(first, 'Click Save')
  const second = turns.begin()
  assert.equal(requests[0].signal.aborted, true)
  requests[0].resolve('start')
  await pending
  const current = turns.finish(second, '改晚场')
  requests[1].resolve('revise')
  await current
  assert.deepEqual(submitted, [['改晚场', 'revise']])
})

test('an explicit mic gesture or revision prefix can resolve an uncertain addressee', () => {
  const uncertain = { addressed: 'unknown', complete: 'ready', route: 'start' }
  assert.equal(routeSpeech(uncertain, {}), 'unknown')
  assert.equal(routeSpeech(uncertain, { justOpened: true }), 'start')
  assert.equal(routeSpeech(uncertain, { explicitRevision: true }), 'revise')
  assert.equal(routeSpeech({ ...uncertain, addressed: 'background' }, { justOpened: true }), 'background')
  assert.equal(routeSpeech({ ...uncertain, complete: 'wait' }, { explicitRevision: true }), 'unknown')
})

test('a review-approved action that becomes stale is discarded before dispatch', async () => {
  const performed = [], approvals = []
  const session = new Session({
    focusToken: () => 'window-a',
    plan(task) {
      task.observe({ hash: task.rounds })
      task.setReviewer(() => {})
      if (task.rounds === 1) return [click]
      if (task.rounds === 2) return [{ ...click, x: 800 }]
      return [{ name: 'done', text: 'The draft is open.' }]
    },
    assessAction: (a) => ({ ...a, review: 'Valen · 风险待确认' }),
    revalidatePlan: (a) => a.x === 800,
    recordAction() {},
    perform: (a) => performed.push(a),
  }, (state) => {
    if (state.phase === 'review') {
      approvals.push(state)
      queueMicrotask(() => session.review(state.id, true))
    }
  })
  session.config = { ...defaults, mode: 'vision', brain: 'dual', fastDecision: true, desktop: true, quick: false }
  await session.submit('Open a draft')
  assert.equal(session.state.phase, 'done')
  assert.equal(approvals.length, 2)
  assert.notEqual(approvals[0].id, approvals[1].id)
  assert.deepEqual(performed.map(({ x, expectedEffect }) => [x, expectedEffect]), [[800, click.expectedEffect]])
})

test('a focus switch during the fresh-screen check prevents an approved key press', async () => {
  let focus = 'window-a'
  const checking = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const session = new Session({
    focusToken: () => focus,
    plan: () => [{ name: 'key', key: 'enter', review: 'Confirm the search' }],
    assessAction: (a) => a,
    revalidatePlan() {
      checking.resolve()
      return finish.promise
    },
    perform() { assert.fail('The key must not be sent into the new window') },
  }, (state) => {
    if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
  })
  session.config = {
    ...defaults, mode: 'vision', brain: 'dual', fastDecision: true, desktop: true, quick: false,
  }
  const task = session.submit('Run the search')
  await checking.promise
  focus = 'window-b'
  finish.resolve(true)
  await task
  assert.equal(session.state.phase, 'error')
})

test('an old approval cannot dispatch while a semantic voice revision is being classified', async () => {
  const queue = []
  const session = new Session({
    focusToken: () => 'window-a',
    plan(task) {
      queue.push(task.goal)
      task.setReviewer(() => {})
      return typeof task.goal === 'string' ? [click] : [{ name: 'done', text: 'The draft is ready for editing.' }]
    },
    assessAction: (a) => ({ ...a, review: 'Valen · 需确认' }),
    revalidatePlan: () => true,
    perform() { assert.fail('The old reviewed action must never run') },
  }, () => {})
  session.config = {
    ...defaults, mode: 'vision', brain: 'dual', fastDecision: true, reviseGoal: true,
    desktop: true, quick: false, countdown: false,
  }
  const classification = Promise.withResolvers()
  let replacement
  const turns = new SpeechTurns({
    preview: { cancel() {} },
    timing() {},
    transcript() {},
    classify: () => () => classification.promise,
    holdInput: () => session.holdVoiceInput(),
    submit: (text, route) => { replacement = session.submit(text, { voice: true, route }) },
  })
  const initial = session.submit('Save the draft')
  await flush()
  assert.equal(session.state.phase, 'review')
  const oldId = session.state.id
  const routed = turns.finish(turns.begin(), '只填内容，先别保存')
  session.review(oldId, true)
  await flush()
  assert.equal(queue.length, 1)
  classification.resolve('revise')
  await routed
  await Promise.all([initial, replacement])
  assert.deepEqual(queue[1], { originalRequest: 'Save the draft', revisions: ['只填内容，先别保存'] })
  assert.equal(session.state.phase, 'done')
})

test('background speech releases a pending action without replacing its task', async () => {
  const performed = []
  const session = new Session({
    plan(task) {
      return task.history.length ? [{ name: 'done', text: 'Finished' }] : [{ name: 'key', key: 'enter' }]
    },
    assessAction: (a) => ({ ...a, review: 'Valen · 需确认' }),
    revalidatePlan: () => true,
    recordAction() {},
    perform: (a) => performed.push(a.key),
  }, () => {})
  session.config = { ...defaults, mode: 'vision', brain: 'dual', fastDecision: true, desktop: true, quick: false, countdown: false }
  const classification = Promise.withResolvers()
  const turns = new SpeechTurns({
    preview: { cancel() {} },
    transcript() {},
    classify: () => () => classification.promise,
    holdInput: () => session.holdVoiceInput(),
    submit: () => assert.fail('Background speech must not submit a task'),
  })
  const task = session.submit('Apply the current selection')
  await flush()
  const routed = turns.finish(turns.begin(), '小王，改晚场')
  session.review(session.state.id, true)
  await flush()
  assert.deepEqual(performed, [])
  classification.resolve('background')
  await Promise.all([routed, task])
  assert.deepEqual(performed, ['enter'])
})

test('a new utterance during pointer travel blocks mouse-down on the old approval', async () => {
  let moved = false, pressed = false
  const session = new Session({
    focusToken: () => 'window-a',
    plan(task) {
      task.setReviewer(() => {})
      return [click]
    },
    assessAction: (a) => ({ ...a, review: 'Confirm' }),
    revalidatePlan: () => true,
    perform(_action, _config, _signal, assertFocus) {
      moved = true
      const release = session.holdVoiceInput()
      try {
        assertFocus()
        pressed = true
      } finally {
        release()
      }
    },
  }, (state) => {
    if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
  })
  session.config = { ...defaults, mode: 'vision', brain: 'dual', fastDecision: true, desktop: true, quick: false }
  await session.submit('Open a draft')
  assert.equal(moved, true)
  assert.equal(pressed, false)
  assert.equal(session.state.phase, 'error')
})

test('a subtle filter update requires a fresh, high-confidence selection verdict', async () => {
  const options = { action: click, label: 'Assigned', frame: 'latest', signal }
  for (const [choice, probability, expected] of [
    ['bottom', 0.98, true],
    ['bottom', 0.78, false],
    ['bottom', 0.8395, false],
    ['top', 0.99, false],
    ['unknown', 0.99, false],
  ]) {
    const decide = async ({ questions, input, image }) => {
      assert.equal(questions.length, 1)
      assert.equal(questions[0].name, 'selection')
      assert.deepEqual(input, { target_label: 'Assigned' })
      assert.equal(image, 'latest')
      return [answer('selection', choice, probability)]
    }
    assert.equal(await confirmListSelection(decide, options), expected)
  }
  const shouldSkip = () => assert.fail('missing label, frame or click')
  for (const problem of [{ label: '' }, { frame: null }, { action: { name: 'type' } }])
    assert(!await confirmListSelection(shouldSkip, { ...options, ...problem }))
  const cancelled = new AbortController()
  await assert.rejects(confirmListSelection(async () => {
    cancelled.abort()
    return [answer('selection', 'bottom')]
  }, { ...options, signal: cancelled.signal }), { name: 'AbortError' })
})

test('typed tag review vetoes repeated OCR labels and non-unique adjacent coordinates', async () => {
  const decide = async () => [{
    name: 'target_bbox', type: 'bbox', confidence: 0.75,
    bbox: [0.21, 0.38, 0.29, 0.42], point: [0.25, 0.4],
  }]
  const review = (labels, landmarks) => decisionReviewer(decide, {
    goal: 'Click Details', streamTag: true, label: 'Details', landmarks,
    tagLabels: Promise.resolve(labels),
  }, 'frame', null, () => assert.fail('no fallback on ambiguity'))
  const repeated = [{ text: 'Details' }, { text: ' details ' }]
  await assert.rejects(review(repeated, [click])(click, signal), /多个/)
  await assert.rejects(review([], [click, { x: 265, y: 400 }])(click, signal), /不一致/)
  await review([{ text: 'Details' }], [click])(click, signal)
})

test('a revision takes precedence even when the only question is a desktop box', async () => {
  const goal = { originalRequest: 'Click Help', revisions: ['Click Inbox instead'] }
  const review = decisionReviewer(async ({ questions, input, image }) => {
    assert.deepEqual(questions.map((q) => q.name), ['target_bbox'])
    assert.match(questions[0].instructions, /latest_revision/)
    assert.equal(input.latest_revision, goal.revisions.at(-1))
    assert.equal(image, 'unmarked')
    return [{ name: 'target_bbox', type: 'bbox', confidence: 0.93,
      bbox: [0.21, 0.38, 0.29, 0.42], point: [0.25, 0.4] }]
  }, { goal }, 'unmarked', null, () => assert.fail('the desktop reader already located the target'))
  await review(click, signal)
})

test('a cancelled early read also revokes an in-flight visual fallback', async () => {
  const draft = new AbortController()
  const active = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const review = decisionReviewer(async () => [], paletteTask, 'frame', controls, (_click, check) => {
    active.resolve(check)
    return finish.promise
  }, null, draft.signal)
  const result = review(click, signal)
  const visual = await active.promise
  draft.abort(Error('withdrawn'))
  assert.equal(visual.aborted, true)
  finish.resolve()
  await assert.rejects(result, /withdrawn/)
})

test('observedLabel feeds risk checks and invalidates unlabeled preparedRisk without marking an OCR click', async () => {
  const labeled = action({ name: 'click', x: 250, y: 400, [observedLabel]: 'Save draft' })
  assert.equal(labeled[observedLabel], 'Save draft')
  assert.equal(sameAction(labeled, action({ name: 'click', x: 250, y: 400, [observedLabel]: 'Save draft' })), true)
  assert.equal(sameAction(labeled, click), false)
  assert.equal(sameAction(labeled, action({ name: 'click', x: 250, y: 400, [observedLabel]: 'Delete draft' })), false)
  assert.equal(actionEvidence(labeled).target_id, 'Save draft')

  let seen = null
  const risk = await checkRisk(
    async ({ input }) => {
      seen = input
      return [answer('risk', 'needs_review')]
    },
    { action: labeled, scene: { frame: 'frame', state: {} }, signal },
  )
  assert.equal(risk, 'needs_review')
  assert.equal(seen.proposed_action.target_id, 'Save draft')
  assert.equal(seen.control, 'Save draft')

  const review = decisionReviewer(
    async ({ questions }) => {
      if (questions[0].name === 'risk') return [answer('risk', 'low')]
      return [
        {
          name: 'target_bbox',
          type: 'bbox',
          confidence: 0.96,
          bbox: [0.21, 0.38, 0.29, 0.42],
          point: [0.25, 0.4],
        },
      ]
    },
    { goal: 'Click Save draft', unit: true, landmarks: [{ x: 250, y: 400 }] },
    'frame',
    null,
    () => assert.fail('fallback not needed'),
    undefined,
    signal,
  )
  await flush()
  await review(click, signal)
  assert.equal(await review.preparedRisk(click, { frame: 'frame', state: {} }), 'low')
  assert.equal(review.preparedRisk(labeled, { frame: 'frame', state: {} }), undefined)
})

test('dual-brain checkRisk evaluates focus, control, text and key semantics, and blocks safety floor locally without remote call', async () => {
  let remoteCalls = 0
  const calls = []
  const decide = async ({ input }) => {
    remoteCalls++
    calls.push(input)
    return [answer('risk', 'low', 0.96)]
  }
  // Safe draft typing sends focused app, control, and non-sensitive text metadata.
  const draftRisk = await checkRisk(decide, {
    action: { name: 'type', text: 'project alpha' },
    scene: { frame: 'f1', state: { focusedApp: 'Notes', focusedTarget: 'Search' } },
    focusName: 'Notes',
    control: 'Search',
    signal,
  })
  assert.equal(draftRisk, 'low')
  assert.equal(remoteCalls, 1)
  assert.equal(calls[0].proposed_action.text_length, 'project alpha'.length)
  assert.equal(Object.hasOwn(calls[0].proposed_action, 'text'), false)
  assert.doesNotMatch(JSON.stringify(calls[0]), /project alpha/)
  assert.equal(calls[0].proposed_action.multiline, false)
  assert.equal(calls[0].focus.app, 'Notes')
  assert.equal(calls[0].control, 'Search')

  // Key semantics are included for Enter in Search.
  const enterRisk = await checkRisk(decide, {
    action: { name: 'key', key: 'enter' },
    scene: { frame: 'f1', state: { focusedApp: 'Firefox', focusedTarget: 'Search' } },
    focusName: 'Firefox',
    control: 'Search',
    signal,
  })
  assert.equal(enterRisk, 'low')
  assert.equal(calls[1].proposed_action.key_semantics, 'submit_or_confirm')

  // Terminal app, password field, multiline text, and secret-looking text fail closed locally with ZERO remote calls.
  const beforeCalls = remoteCalls
  for (const [act, opts] of [
    [{ name: 'type', text: 'ls -la' }, { focusName: 'iTerm2', control: 'Shell' }],
    [{ name: 'type', text: 'hunter2' }, { focusName: 'Firefox', control: 'Password' }],
    [{ name: 'type', text: 'line1\nline2' }, { focusName: 'Notes', control: 'Draft' }],
    [{ name: 'type', text: 'sk-1234567890abcdef' }, { focusName: 'Notes', control: 'Draft' }],
    [{ name: 'key', key: 'delete' }, { focusName: 'Notes', control: 'Draft' }],
  ]) {
    const r = await checkRisk(decide, { action: act, scene: { frame: 'f1', state: {} }, signal, ...opts })
    assert.equal(r, 'needs_review')
  }
  assert.equal(remoteCalls, beforeCalls)
})

test('dual-brain smart policy runs low-risk click and separately verified type, never carries click ticket to type, and never downgrades on reviewer/decider failure', async () => {
  // 1. Click gets low-risk ticket, follow-up type gets its own low-risk vote -> both auto-run; Send still prompts!
  {
    const performed = []
    const assessed = []
    const send = { name: 'click', x: 900, y: 900, messageReview: { recipient: 'Alex', text: 'draft' } }
    const session = new Session(
      {
        focusToken: () => 'chat',
        focusName: () => 'Feishu',
        plan(task) {
          task.observe({ hash: String(task.rounds) })
          task.setReviewer(() => {})
          if (task.rounds === 1) return [click, { name: 'type', text: 'draft' }]
          if (task.rounds === 2) return [send]
          return [{ name: 'done', text: 'Sent' }]
        },
        assessAction(a) {
          assessed.push(a.name)
          if (a.messageReview) return a
          const out = { ...a }
          Object.defineProperty(out, actionRisk, { value: 'low', enumerable: false })
          if (a.name === 'click') out[lowRiskClick] = true
          return out
        },
        revalidatePlan: () => true,
        recordAction() {},
        perform: (a) => performed.push(a),
      },
      () => {},
    )
    session.config = {
      ...defaults,
      mode: 'vision',
      desktop: true,
      brain: 'dual',
      fastDecision: true,
      askPolicy: 'smart',
      quick: false,
    }
    const work = session.submit('Open search box, type draft, then send')
    for (let i = 0; i < 60 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(session.state.messageReview, send.messageReview)
    assert.deepEqual(performed.map((a) => a.name), ['click', 'type'])
    assert.deepEqual(assessed, ['click', 'type', 'click'])
    session.review(session.state.id, false)
    await work
  }

  // 2. Click gets low-risk ticket, follow-up type risk returns 'unknown' (timeout/abstention) -> click ticket NEVER carries over!
  {
    const performed = []
    const session = new Session(
      {
        focusToken: () => 'chat',
        focusName: () => 'Feishu',
        plan(task) {
          task.observe({ hash: String(task.rounds) })
          task.setReviewer(() => {})
          if (task.rounds === 1) return [click, { name: 'type', text: 'draft' }]
          return [{ name: 'done', text: 'Done' }]
        },
        assessAction(a) {
          const out = { ...a }
          if (a.name === 'click') {
            Object.defineProperty(out, actionRisk, { value: 'low', enumerable: false })
            out[lowRiskClick] = true
          } else {
            Object.defineProperty(out, actionRisk, { value: 'unknown', enumerable: false })
          }
          return out
        },
        revalidatePlan: () => true,
        recordAction() {},
        perform: (a) => performed.push(a),
      },
      () => {},
    )
    session.config = {
      ...defaults,
      mode: 'vision',
      desktop: true,
      brain: 'dual',
      fastDecision: true,
      askPolicy: 'smart',
      quick: false,
    }
    const work = session.submit('Open search box and type draft')
    for (let i = 0; i < 60 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.countdownMs, 0)
    assert.deepEqual(performed.map((a) => a.name), ['click'])
    session.stop()
    await work
  }

  // 3. Dual-brain without fastDecision (or reviewer failure) NEVER downgrades to single-brain auto-click!
  {
    const performed = []
    const session = new Session(
      {
        focusToken: () => 'browser',
        focusName: () => 'Firefox',
        plan(task) {
          task.observe({ hash: String(task.rounds) })
          task.setReviewer(() => {
            throw Error('视觉核验未完成，已取消点击')
          })
          return [{ name: 'click', x: 250, y: 400, [observedLabel]: 'Bookmarks' }]
        },
        perform: (a) => performed.push(a),
      },
      () => {},
    )
    session.config = {
      ...defaults,
      mode: 'vision',
      desktop: true,
      brain: 'dual',
      fastDecision: false,
      askPolicy: 'smart',
      quick: false,
    }
    await session.submit('Open Bookmarks')
    assert.equal(session.state.phase, 'error')
    assert.deepEqual(performed, [])
  }
})

test('matchObservedLabel resolves unique exact or padded OCR hits and rejects ambiguous overlaps', () => {
  const labels = [
    { text: 'Search', x: 150, y: 40, width: 60, height: 24 },
    { text: 'Send', x: 900, y: 900, width: 50, height: 24 },
    { text: 'Alpha', x: 400, y: 400, width: 40, height: 20 },
    { text: 'Beta', x: 410, y: 400, width: 40, height: 20 },
  ]
  assert.equal(matchObservedLabel({ x: 150, y: 40 }, labels), 'Search')
  // Slight button padding around text still matches uniquely.
  assert.equal(matchObservedLabel({ x: 185, y: 40 }, labels), 'Search')
  // Overlapping boxes at (405, 400) are ambiguous -> null.
  assert.equal(matchObservedLabel({ x: 405, y: 400 }, labels), null)
  assert.equal(matchObservedLabel({ x: 600, y: 600 }, labels), null)
})

test('dual-brain batched [click, type] sets task.inputAt after click so assessAction refreshes scene before typing risk check', async () => {
  const seenInputAt = []
  const performed = []
  const session = new Session(
    {
      focusToken: () => 'chat',
      focusName: () => 'Feishu',
      plan(task) {
        task.observe({ hash: String(task.rounds) })
        task.setReviewer(() => {})
        if (task.rounds === 1) return [click, { name: 'type', text: 'draft' }]
        return [{ name: 'done', text: 'Done' }]
      },
      assessAction(a, task) {
        seenInputAt.push({ name: a.name, hadInputAt: task.inputAt != null })
        const out = { ...a }
        Object.defineProperty(out, actionRisk, { value: 'low', enumerable: false })
        if (a.name === 'click') out[lowRiskClick] = true
        return out
      },
      revalidatePlan: () => true,
      recordAction() {},
      perform: (a) => performed.push(a),
    },
    () => {},
  )
  session.config = {
    ...defaults,
    mode: 'vision',
    desktop: true,
    brain: 'dual',
    fastDecision: true,
    askPolicy: 'smart',
    quick: false,
  }
  await session.submit('Open search and type draft')
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(seenInputAt, [
    { name: 'click', hadInputAt: false },
    { name: 'type', hadInputAt: true },
  ])
  assert.deepEqual(performed.map((a) => a.name), ['click', 'type'])
})

const draft = { name: 'type', text: 'Hello' }
const messageReview = { recipient: 'Alex', text: draft.text }
const sendClick = { name: 'click', x: 910, y: 920, messageReview }
const sendEnter = { name: 'key', key: 'enter', messageReview }

async function runDualTurbo(steps, { vote = () => 'low', veto = false, voice = false, label = 'Send' } = {}) {
  const performed = [], reviews = [], checked = [], requests = []
  const decide = async ({ input, questions }) => {
    requests.push({ input, question: questions[0] })
    return [answer('risk', vote(input.proposed_action))]
  }
  const session = new Session({
    focusToken: () => 'chat',
    focusName: () => 'Feishu',
    plan(task) {
      task.observe({ hash: 'frame-' + task.rounds })
      const reviewer = (a) => {
        checked.push(a.name)
        if (veto) throw Error('快脑定位与计划不一致，已取消点击')
      }
      // A speculative click vote must never stand in for a send assessment.
      reviewer.preparedRisk = (a) => a.messageReview ? 'needs_review' : undefined
      task.setReviewer(reviewer)
      return [steps[task.rounds - 1] ?? { name: 'done', text: 'Done' }]
    },
    assessAction: createActionAssessor(() => ({
      decide,
      provider: 'Test',
      scene: {
        frame: 'unmarked',
        state: { focusedApp: 'Feishu' },
        labels: [{ x: sendClick.x, y: sendClick.y, text: label }],
      },
    })),
    revalidatePlan: () => true,
    recordAction() {},
    perform: (a) => performed.push(a.name),
  }, (state) => {
    if (state.phase !== 'review') return
    reviews.push(state)
    queueMicrotask(() => session.review(state.id, false))
  })
  session.config = executionSettings(
    { desktop: true, mode: 'vision', brain: 'dual', askPolicy: 'turbo', quick: false },
    loadConfig(devNull, { OPENAI_API_KEY: 'test' }),
    false,
    true,
  )
  await session.submit('Reply Hello to Alex and send', { voice })
  return { performed, reviews, checked, requests, state: session.state }
}

test('Dual Turbo checks each gesture and uses a fresh risk vote for a matching typed send', async () => {
  const steps = [click, { name: 'doubleClick', x: 220, y: 120 }, { name: 'rightClick', x: 260, y: 160 }, draft]
  for (const send of [sendClick, sendEnter]) {
    const { performed, reviews, checked, requests, state } = await runDualTurbo([...steps, send])
    assert.equal(state.phase, 'done')
    assert.deepEqual(performed, ['click', 'doubleClick', 'rightClick', 'type', send.name])
    assert.deepEqual(reviews, [])
    const gestures = ['click', 'doubleClick', 'rightClick']
    assert.deepEqual(checked, send === sendClick ? [...gestures, 'click'] : gestures)
    assert.equal(requests.length, 5)
    assert.ok(requests.slice(0, -1).every(({ question }) => !/Turbo mode/i.test(question.instructions)))
    assert.equal(requests.at(-1).question.name, 'risk')
    assert.match(requests.at(-1).question.instructions, /Turbo mode/i)
    assert.doesNotMatch(JSON.stringify(requests), /Hello|Alex/)
  }
})

test('Dual Turbo keeps sends local when the draft or target fails the safety checks', async () => {
  for (const [steps, options] of [
    [[sendClick]],
    [[{ ...draft, text: 'Different' }, sendClick]],
    [[draft, sendEnter], { voice: true }],
    [[draft, sendClick], { label: 'Delete' }],
    [[draft, { name: 'click', x: sendClick.x, y: sendClick.y }]],
    [[draft, { ...sendClick, messageReview: { ...messageReview, recipient: 'All staff' } }]],
    [[draft, sendEnter, sendClick]],
  ]) {
    const { performed, reviews, requests } = await runDualTurbo(steps, options)
    assert.deepEqual(performed, steps.slice(0, -1).map((a) => a.name))
    assert.equal(requests.length, performed.length)
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].countdownMs, 0)
    assert.deepEqual(reviews[0].messageReview, steps.at(-1).messageReview)
  }
})

test('Dual Turbo pauses on risk abstention or rejection and cancels a vetoed send', async () => {
  for (const risk of ['unknown', 'needs_review']) {
    const result = await runDualTurbo([draft, sendClick], { vote: (a) => a.type === 'click' ? risk : 'low' })
    assert.deepEqual(result.performed, ['type'])
    assert.equal(result.requests.length, 2)
    assert.equal(result.reviews.length, 1)
    assert.deepEqual(result.reviews[0].messageReview, messageReview)
  }
  const result = await runDualTurbo([draft, sendClick], { veto: true })
  assert.equal(result.state.phase, 'error')
  assert.match(result.state.text, /快脑定位与计划不一致/)
  assert.deepEqual(result.performed, ['type'])
})

test('Dual Turbo sends both drag endpoints and asks before an unsafe or uncertain drop', async () => {
  const drag = { name: 'drag', x: 200, y: 300, x2: 420, y2: 300 }
  for (const risk of ['needs_review', 'unknown']) {
    const result = await runDualTurbo([drag, { ...drag, x2: 910, y2: 920 }], {
      vote: (a) => a.drop_point?.[0] === 0.42 ? 'low' : risk,
    })
    const [first, second] = result.requests
    assert.deepEqual(first.input.proposed_action.point, [0.2, 0.3])
    assert.deepEqual(first.input.proposed_action.drop_point, [0.42, 0.3])
    assert.deepEqual(second.input.proposed_action.drop_point, [0.91, 0.92])
    assert.match(second.question.instructions, /drop_point/)
    assert.deepEqual(result.performed, ['drag'])
    assert.equal(result.reviews.length, 1)
    assert.equal(result.reviews[0].countdownMs, 0)
  }
})
