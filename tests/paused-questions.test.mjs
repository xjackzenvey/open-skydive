import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush, setTimeout as sleep } from 'node:timers/promises'
import { Session, defaults } from '../src/session.mjs'

const filters = { name: 'click', x: 110, y: 210 }
const completed = { name: 'click', x: 210, y: 310 }
const active = { name: 'click', x: 220, y: 390 }
const done = { name: 'done', text: 'OK' }
const goal = 'Open Filters and select Completed'

function fixture(t, { plan, answerQuestion, ...options } = {}) {
  const events = [], plans = [], states = []
  const session = new Session({
    focusToken: () => 'window',
    async plan(task) {
      plans.push({ goal: task.goal, history: task.history.slice(), voice: task.voice })
      await task.observeAfterInput(() => 'frame-' + plans.length, String)
      return plan ? plan(task) : [[filters], [completed], [active], [done]][plans.length - 1]
    },
    answerQuestion,
    perform: (a) => events.push(a),
    openAddress: () => events.push('browser'),
    backgroundSearch: () => events.push('background'),
    resolveWorkflowStep: () => events.push('workflow'),
  }, (state) => states.push(state), options)
  session.config = { ...defaults, mode: 'vision', desktop: true, speed: 'fast', reviseGoal: true,
    countdown: false, taskReview: true, backgroundBrowser: true }
  t.after(() => session.stop())
  return { session, events, plans, states }
}

async function review(session, previous) {
  for (let i = 0; i < 200 && (session.state.phase !== 'review' || session.state.id === previous); i++)
    await sleep(5)
  assert.equal(session.state.phase, 'review', session.state.text)
  assert.notEqual(session.state.id, previous)
  return session.state.id
}

function budget({ goal, history, rounds, spentRounds, spentSteps, stepLimit, roundLimit, checkpoint }) {
  return structuredClone({ goal, history, rounds, spentRounds, spentSteps, stepLimit, roundLimit, checkpoint })
}

for (const [first, second, resume] of [
  ['进度如何？', 'Why did you stop?', '继续'],
  ['Pause. What have you done so far?', '为什么停在这里？', 'resume'],
]) test('two read-only questions then a fresh approval: ' + resume, async (t) => {
  const { session, plans, events } = fixture(t)
  const run = session.submit(goal)
  const firstId = await review(session)
  session.review(firstId, true)
  const stale = await review(session, firstId)
  const task = session.task
  const before = budget(task)
  if (resume === '继续') session.takeOver()
  await session.submit(first, { voice: true })
  await run
  assert.match(session.state.text, /1 步.*点击.*待处理：点击|1 step.*click.*Pending: click/)
  await session.submit(second)
  assert.match(session.state.text, /approval|审批/)
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.canRevise, true)
  assert.equal(session.task, task)
  assert.deepEqual(budget(task), before)
  assert.equal(session.approval, null)
  assert.equal(session.task.approvedFocus, undefined)
  assert.deepEqual(session.memory, [])
  assert.equal(plans.length, 2)
  assert.deepEqual(events, [filters])
  const resumed = session.submit(resume)
  const fresh = await review(session, stale)
  assert.deepEqual(plans[2], { goal, history: [filters], voice: false })
  assert.equal(session.task, task)
  session.review(stale, true)
  await flush()
  assert.deepEqual(events, [filters])
  session.review(fresh, true)
  await resumed
  assert.deepEqual(events, [filters, active])
  assert.equal(session.state.phase, 'done')
})

test('an explicit revision after a question changes only the remaining work', async (t) => {
  for (const revision of ['Leave it as a draft.', '不对，选择进行中，日期范围别动', 'Revise: type “why?”']) {
    const { session, events, plans } = fixture(t)
    const run = session.submit(goal)
    const first = await review(session)
    session.review(first, true)
    const stale = await review(session, first)
    session.takeOver()
    await run
    await session.submit('What is left?')
    const revised = session.submit(revision, { voice: true })
    const fresh = await review(session, stale)
    assert.deepEqual(plans[2], {
      goal: { originalRequest: goal, revisions: [revision.replace(/^(不对，|Revise: )/, '')] },
      history: [filters], voice: true,
    })
    session.review(stale, true)
    session.review(fresh, true)
    await revised
    assert.deepEqual(events, [filters, active])
  }
})

test('ambiguous speech, quoted controls and questions cannot become delayed corrections or launches', async (t) => {
  const { session, events, plans } = fixture(t, { revisionWaitMs: 25 })
  const run = session.submit(goal)
  await review(session)
  const task = session.task
  for (const text of ['“继续”', '"resume"', 'The screen says resume', '“请继续”',
    'The screen says “Click the Resume button”', '“Click the Resume button”', '屏幕显示 Click the Resume button',
    'The message reads "Please resume."', 'The model answered resume', '按钮上写着继续', '嗯', '你现在做到哪一步了', '进展如何',
    '怎么停了', 'Any progress', 'Are we done', 'Actually what have you done so far', '不对，进度如何',
    'actually no', 'Actually click Send then cancel', '改口：打开 https://example.org，先别打开',
    'Can you run workflow Daily?', 'background search example.com for status?', 'open https://example.org?',
    'resume?', 'stop speaking', 'why did you stop', 'What does “resume” mean?']) {
    await session.submit('actually', { voice: true })
    const answer = session.submit(text, { voice: true, route: 'revise' })
    assert.equal(session.state.phase, 'paused', text)
    await answer
    assert.equal(session.state.phase, 'paused', text)
    assert.equal(session.task, task)
    assert.equal(session.state.followUp, true)
    assert.equal(plans.length, 1)
  }
  await run
  await sleep(40)
  assert.equal(session.task, task)
  assert.deepEqual(events, [])
  session.submit('停止')
  assert.equal(session.task, null)
})

test('only bounded facts reach explanations, never a field value, raw question, screen or unrelated history', async (t) => {
  const calls = []
  const draft = { name: 'type', text: 'PRIVATE FIELD' }
  const send = { ...completed, messageReview: { recipient: 'PRIVATE CONTACT', text: draft.text } }
  const { session, events, plans } = fixture(t, {
    plan: ({ rounds }) => rounds === 1 ? [filters, draft] : [send],
    async *answerQuestion(context) {
      calls.push(context)
      yield 'draft'
      yield 'Review'
    },
  })
  session.memory.push({ goal: 'UNRELATED' })
  const run = session.submit('Send PRIVATE GOAL')
  const first = await review(session)
  session.review(first, true)
  await review(session, first)
  session.takeOver()
  await run
  await session.submit('What have you done?')
  await session.submit('What is on the screen?')
  assert.match(session.state.text, /cannot confirm/)
  assert.deepEqual(calls, [])
  await session.submit('Why were you about to click Send? PRIVATE QUESTION')
  assert.match(session.state.text, /paused before dispatch/)
  assert.deepEqual(calls, [{
    steps: 2, last: 'type', pending: 'send', uncertain: null, dispatched: null, checkpoint: false,
    phase: 'review', dryRun: false, reasons: ['draftReview', 'review', 'pending', 'unknown'], tools: [],
  }])
  assert.doesNotMatch(session.state.text, /PRIVATE|UNRELATED/)
  assert.deepEqual(events, [filters, draft])
  assert.equal(plans.length, 2)
})

test('tool calls, instructions, mixed streams, errors and timeouts publish no partial answers', async (t) => {
  const { session, plans, events, states } = fixture(t, { answerTimeoutMs: 25 })
  const run = session.submit(goal)
  await review(session)
  session.takeOver()
  await run
  const start = states.length
  for (const bad of [filters, { tool_calls: ['send'] }, 'Please send the message', 'resume', 'send']) {
    for (const provider of [() => bad, async function* () { yield 'review'; yield bad }]) {
      session.host.answerQuestion = provider
      await session.submit('Why?')
      assert.match(session.state.text, /unavailable/)
    }
  }
  session.host.answerQuestion = () => { throw Error('PRIVATE') }
  await session.submit('Why?')
  session.host.answerQuestion = () => new Promise(() => {})
  // AbortSignal.timeout has an unref'ed timer.
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    await session.submit('Why?')
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(states.length - start, 12)
  for (const s of states.slice(start)) {
    assert.equal(s.phase, 'paused')
    assert.equal(s.text, 'Explanation unavailable. The task is still paused.')
  }
  assert.equal(plans.length, 1)
  assert.deepEqual(events, [])
})

test('late results cannot overwrite stop, reset, scope, replacement, resume or another question', async (t) => {
  for (const action of ['stop', 'forget', 'scope', 'replace', 'resume', 'ask', 'revise']) {
    const late = Promise.withResolvers()
    let signal
    const { session, events, states } = fixture(t, {
      answerQuestion(_, s) { signal = s; return late.promise },
    })
    const run = session.submit(goal)
    await review(session)
    session.takeOver()
    await run
    const task = session.task
    const answer = session.submit('Why did you pause?')
    if (action === 'scope') {
      session.cancelAnswer()
      session.config = { ...session.config, displayId: 'other' }
    } else if (action === 'ask') await session.submit('进度如何？')
    else if (action === 'replace') session.submit('New task: check calendar')
    else if (action === 'revise') session.submit('Revise: use Active')
    else session[action]()
    assert(signal.aborted, action)
    await answer
    await flush()
    if (action === 'replace') {
      assert.notEqual(session.task, task)
      assert.equal(session.task.goal, 'check calendar')
    }
    const count = states.length
    late.resolve('review')
    await flush()
    assert.equal(states.length, count)
    assert.deepEqual(events, [])
  }
})

test('interrupted typing reports only dispatched counts and never enables replay', async () => {
  const session = new Session({
    perform(_a, _cfg, _signal, _focus, _press, _ax, progress) {
      progress({ dispatched: 3, uncertain: true })
      session.takeOver()
    },
  }, () => {})
  const run = session.submitActions([{ name: 'type', text: 'PRIVATE' }])
  session.review(session.state.id, true)
  await run
  await session.submit('How much did you type?')
  assert.match(session.state.text, /3 characters dispatched, outcome unknown/)
  assert.doesNotMatch(session.state.text, /PRIVATE/)
  await session.submit('为什么？')
  assert.match(session.state.text, /无法确认/)
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.canRevise, undefined)
  session.resume()
  assert.equal(session.state.phase, 'idle')
})

test('questions preserve checkpoint limits until explicit resume', async (t) => {
  const { session, plans } = fixture(t, { roundsPerCheckpoint: 1, maxRounds: 2 })
  const run = session.submit(goal)
  session.review(await review(session), true)
  await run
  const before = budget(session.task)
  await session.submit('Why?')
  assert.match(session.state.text, /checkpoint/)
  await session.submit('进度如何')
  assert.deepEqual(budget(session.task), before)
  assert.equal(session.state.checkpoint, true)
  assert.equal(plans.length, 1)
  session.submit('resume')
  await review(session)
  assert.equal(session.task.roundLimit, 2)
})

test('a checkpoint reached on carried spending opens once without resetting the hard cap', async (t) => {
  const { session, plans } = fixture(t, { roundsPerCheckpoint: 2, maxRounds: 4 })
  const first = session.submit(goal)
  await review(session)
  await session.submit('Why?')
  await first
  const revised = session.submit('Revise: select Active')
  await review(session)
  await session.submit('What have you done?')
  await revised
  await session.submit('resume')
  assert.equal(session.state.checkpoint, true)
  assert.equal(session.task.rounds, 1)
  assert.equal(session.task.spentRounds, 2)
  await session.submit('Why?')
  session.submit('resume')
  await review(session)
  assert.equal(session.task.roundLimit, 4)
  assert.equal(session.task.spentRounds, 3)
  assert.equal(plans.length, 3)
})

test('explicit edits and replacements preserve command arguments that sound like questions', async (t) => {
  for (const [prefix, payload, replace = false] of [
    ['改口：', '打开项目进度表'],
    ['改口：', '点击进度条'],
    ['新任务：', '打开项目进度表', true],
    ['改口：', '搜索为什么天空是蓝色的'],
    ['改口：', '把标题改为项目进展'],
    ['不对，', '输入本周进度'],
    ['改口：', '把项目进度表另存为副本'],
    ['改口：', '在搜索框输入为什么鱼会游泳'],
    ['新任务：', '打开本周进展报告，切换到本周', true],
    ['Revise: ', 'search for why the sky is blue'],
    ['New task: ', 'open the progress report', true],
    ['New task: ', 'type “Why did you stop?”', true],
  ]) {
    const late = Promise.withResolvers()
    const calls = []
    const { session, plans, states, events } = fixture(t, {
      answerQuestion(_, signal) { calls.push(signal); return late.promise },
    })
    const run = session.submit(goal)
    const first = await review(session)
    session.review(first, true)
    const stale = await review(session, first)
    session.takeOver()
    await run
    const before = budget(session.task)
    const answer = session.submit('Why did you pause?')
    const next = session.submit(prefix + payload)
    await flush()
    assert.equal(calls.length, 1, payload)
    assert.ok(calls[0].aborted, payload)
    assert.deepEqual(plans[2], {
      goal: replace ? payload : { originalRequest: goal, revisions: [payload] },
      history: replace ? [] : [filters], voice: false,
    }, payload)
    const fresh = await review(session, stale)
    assert.equal(session.task.spentSteps, replace ? 0 : before.spentSteps)
    assert.equal(session.task.spentRounds, replace ? 1 : before.spentRounds + 1)
    const count = states.length
    late.resolve('review')
    await answer
    session.review(stale, true)
    await flush()
    assert.equal(states.length, count)
    assert.deepEqual(events, [filters])
    session.review(fresh, true)
    await next
    assert.deepEqual(events, [filters, active])
  }
})

test('a correction cue or an action in a question cannot grant execution', async (t) => {
  const { session, plans, events } = fixture(t)
  const run = session.submit(goal)
  await review(session)
  session.takeOver()
  await run
  const task = session.task
  const before = budget(task)
  for (const text of [
    '改口：打开项目进度表了吗', '改口：点击进度条会发生什么', '改口：点击进度条前为什么停了',
    '改口：搜索了什么', '新任务：搜索进度如何', '新任务：打开项目进度表？', '改口：进度如何',
    '改口：为什么要打开项目进度表', '新任务：项目进度表在哪', '改口：屏幕显示“请继续”',
    'Revise: Did you open the progress report', 'New task: Why did you stop',
    'Revise: Open the progress report?', 'New task: The screen says “Click Resume”',
    '打开项目进度表', '搜索为什么天空是蓝色的', 'open the progress report',
    '改口：把进度告诉我', '新任务：点击之前先说说进展', '改口：搜索为什么停了',
    '新任务：打开项目进度表了么', '改口：搜索为什么没有声音前先解释刚才为什么发送',
    'Revise: search for why it is blue. Wait. Why did you click Send',
    '新任务：点击进度条请停下', '改口：打开项目进度表，取消', 'New task: type why it happened, stop',
  ]) {
    const result = session.submit(text, { voice: true })
    assert.equal(session.state.phase, 'paused', text)
    await result
    assert.equal(session.state.followUp, true, text)
    assert.equal(session.task, task)
    assert.deepEqual(budget(task), before)
    assert.equal(plans.length, 1)
    assert.deepEqual(events, [])
  }
})

test('a delayed spoken correction distinguishes a question from its search terms', async (t) => {
  for (const [question, command] of [
    ['搜索到哪一步了', '查找为什么没有声音'],
    ['What have you searched for', 'look up why the moon shines'],
  ]) {
    const { session, plans, events } = fixture(t)
    const run = session.submit(goal)
    const stale = await review(session)
    session.submit('actually')
    await run
    const answer = session.submit(question, { voice: true })
    assert.equal(session.state.phase, 'paused')
    await answer
    assert.match(session.state.text, /0 步|0 steps/)
    assert.equal(plans.length, 1)
    session.submit('actually')
    session.submit(command, { voice: true })
    await review(session, stale)
    assert.deepEqual(plans[1], { goal: { originalRequest: goal, revisions: [command] }, history: [], voice: true })
    assert.deepEqual(events, [])
  }
})

test('reported controls, requests for progress and withdrawals stay inert at review or while awaiting an edit', async (t) => {
  for (const text of ['把当前进度报一下', '搜索的进度', '点击进度条了么', '“停止”', 'The screen says “Stop”',
    'I wonder why you clicked Send', 'Please could you explain that', '“Why did you stop?”',
    '搜索为什么月亮会发光 stop', '改口：点击进度条 算了', 'Revise: type why it happened never mind']) {
    for (const waiting of [false, true]) {
      const { session, events, plans } = fixture(t)
      const run = session.submit(goal)
      const stale = await review(session)
      const task = session.task
      if (waiting) session.submit('actually')
      const answer = session.submit(text, { voice: waiting })
      assert.equal(session.state.phase, 'paused', text)
      await answer
      await run
      session.review(stale, true)
      await flush()
      assert.equal(session.task, task)
      assert.equal(session.state.followUp, true)
      assert.equal(plans.length, 1)
      assert.deepEqual(events, [])
    }
  }
})
