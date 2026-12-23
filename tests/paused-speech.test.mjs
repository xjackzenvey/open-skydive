import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { SpeechTurns } from '../desktop/duplex.mjs'
import { PttSession } from '../desktop/ptt.mjs'
import { EchoGuard } from '../desktop/tts.mjs'
import { Session, defaults } from '../src/session.mjs'

async function reviewing(t, { scroll = false, goal = 'Open a tab' } = {}) {
  const events = [], plans = []
  const decision = Promise.withResolvers()
  const session = new Session({
    plan(task) {
      plans.push(task.goal)
      task.observe({ hash: task.rounds })
      if (scroll && plans.length > 1)
        return plans.length === 2 ? [{ name: 'scroll', dy: 120 }] : [{ name: 'done', text: 'OK' }]
      task.setReviewer(() => {})
      return [{ name: 'click', x: 280, y: 620 }]
    },
    assessAction: (a) => a,
    revalidatePlan: () => true,
    recordAction() {},
    perform: (a) => events.push(a.name),
  }, () => {})
  session.config = { ...defaults, mode: 'vision', brain: 'dual', desktop: true, fastDecision: true, quick: false }
  const turns = new SpeechTurns({
    preview: { cancel() {}, partial: () => events.push('preview') },
    timing() {},
    transcript() {},
    incomplete: () => events.push('retry'),
    prepare() { events.push('draft') },
    classify: () => () => {
      events.push('classify')
      return decision.promise
    },
    followUpOwner: (text) => session.isFollowUp(text) && session.task,
    onDiscard: (reason, text) => reason === 'cancelled' && session.answerDiscardedQuestion(text),
    takeover: () => session.takeOver(),
    holdInput: (owner) => session.holdVoiceInput(owner),
    submit(text, route) {
      events.push([text, route])
      if (route === 'pause') return session.takeOver()
      if (route === 'stop') return session.stop()
      if (route !== 'unknown') session.submit(text, { voice: true, route })
    },
  })
  const run = session.submit(goal)
  t.after(() => session.stop())
  await flush()
  assert.equal(session.state.phase, 'review')
  return { session, turns, events, plans, decision, run }
}

test('paused speech accepts only final transcripts without speculation, classification or narration echoes', async (t) => {
  const { session, turns, events, run } = await reviewing(t)
  session.takeOver()
  await run
  const task = session.task
  let now = 0
  const echo = new EchoGuard({ headphones: true, now: () => now })
  turns.isEcho = (text) => echo.isEcho(text)
  turns.onBargeIn = () => echo.onStop()
  turns.local('resume', false)
  turns.local('What does “resume” mean?', true)
  turns.local('进度如何？', true)
  echo.onStart('To resume, use the button.')
  turns.onset()
  turns.local('resume', true)
  echo.onStart('任务已暂停，可以继续。')
  turns.onset()
  turns.local('继续', true)
  assert.deepEqual(events, [['What does “resume” mean?', undefined], ['进度如何？', undefined]])
  assert.equal(session.task, task)
  assert.equal(session.state.phase, 'paused')
  now += 3000
  turns.local('resume', true)
  await flush()
  assert.equal(session.state.phase, 'review')
  assert.equal(session.task, task)
  assert.deepEqual(events.at(-1), ['resume', undefined])
})

test('a question retires an approval before releasing the partial transcript hold', async (t) => {
  const { session, turns, events, decision, run } = await reviewing(t)
  turns.local('select', false)
  assert.ok(session.voiceHold)
  session.review(session.state.id, true)
  turns.local('Pause. What have you done so far?', false)
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.voiceHold, null)
  decision.resolve('start')
  await run
  turns.local('Pause. What have you done so far?', true)
  await flush()
  assert.deepEqual(events, ['draft', 'classify', ['Pause. What have you done so far?', undefined]])
  assert.equal(session.state.phase, 'paused')
})

test('a routing verdict that arrives after a pause cannot resume or replace the task', async (t) => {
  for (const route of ['resume', 'start', 'revise', 'error']) {
    const { session, turns, events, decision, run } = await reviewing(t)
    const task = session.task
    turns.local('select the other option', true)
    session.takeOver()
    if (route === 'error') decision.reject(Error('offline'))
    else decision.resolve(route)
    await run
    await flush()
    assert.deepEqual(events, ['draft', 'classify'])
    assert.equal(session.task, task)
    assert.equal(session.state.phase, 'paused')
    assert.equal(session.voiceHold, null)
  }
})

test('a late final from an expired correction cannot start a task or resume another one', async (t) => {
  for (const replace of [true, false]) {
    const { session, turns, events, run } = await reviewing(t)
    session.config.reviseGoal = true
    session.revisionWaitMs = 20
    session.submit('actually')
    turns.local('What have you done', false)
    await run
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(session.state.phase, 'idle')
    if (replace) {
      session.submit('Open Settings')
      await flush()
      session.takeOver()
    }
    const state = session.state
    turns.local(replace ? 'resume' : 'What have you done so far?', true)
    await flush()
    assert.equal(session.state, state)
    assert.deepEqual(events, [])
  }
})

test('discarded speech can only answer a question, even during a pending revision', async (t) => {
  const { session, events, run } = await reviewing(t)
  session.config.reviseGoal = true
  const task = session.task
  session.submit('actually')
  await run
  for (const text of ['改口：搜索为什么天空是蓝色的 暂停', 'New task: search for why it failed, stop',
    'resume', '停止', '改口：点击进度条']) {
    await session.answerDiscardedQuestion(text)
    await flush()
    assert.equal(session.task, task)
    assert.equal(session.state.phase, 'paused')
    assert.equal(session.approval, null)
  }
  await session.answerDiscardedQuestion('Why did you stop?')
  assert.equal(session.state.followUp, true)
  assert.equal(session.task, task)
  assert.deepEqual(events, [])
})

test('unfinished spoken corrections ask for another utterance without dispatch', async (t) => {
  const { session, events, turns, run } = await reviewing(t)
  session.config.reviseGoal = true
  session.takeOver()
  await run
  const task = session.task
  for (const text of ['改口：点击进度条然后', 'New task: search for why the sky is blue and then']) {
    turns.local(text, true)
    assert.deepEqual(events.pop(), [text, 'unknown'])
    assert.equal(session.task, task)
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(events, [])
  }
})

for (const source of ['offline', 'ptt', 'stream', 'text']) {
  test(source + ' hesitation cannot fill a pending revision or authorize an action', async (t) => {
    const { session, turns, plans, events, run } = await reviewing(t)
    session.config.reviseGoal = true
    session.config.incremental = true
    const task = session.task
    const old = session.state.id
    session.submit('改口：')
    await run
    const ptt = new PttSession({
      session,
      onCommit: (text) => session.submit(text, { voice: true }),
      onDiscard: (reason, text) => reason === 'cancelled' && session.answerDiscardedQuestion(text),
    })
    let id = 0
    async function say(text) {
      if (source === 'offline') {
        turns.onset(() => session.task === task, { streaming: false, onsetId: ++id })
        turns.local(text, true, { offline: true, onsetId: id })
      } else if (source === 'ptt') {
        ptt.begin(++id)
        ptt.onTranscript(text, true)
        await ptt.commit(id, { drain: async () => true })
      } else if (source === 'stream') {
        turns.local(text.slice(0, 2), false)
        turns.local(text, true)
      } else session.submit(text)
      await flush()
    }
    for (const text of [
      '等一下，先别发送', '稍等', 'Wait a second', '请稍等', '请等一下，先别发送',
      'Wait a second please', '请先别发送', 'Please do not send', 'Not yet.',
      '请不要发送邮件', '改口：先别发送邮件', '日期范围别动', '改口：日期范围别动',
      'Please do not send the email', 'Revise: don’t send it',
      '选择进行中，先别动', '选择进行中，别动', '选择进行中，请先别动', 'No.',
      'Wade not yet', 'Click Send not now', '先 别 点', 'No, not yet', 'Click Send. No, thanks', 'Click Sunset no', '不发送',
      '请勿点击发送', 'Wait, not yet', 'Please hold off', 'Hold on, not now', 'Please wait a moment',
      '请先不要提交表单', '先不发送', '别再点击了', '请稍等，先不要提交', '禁止点击发送', '等一等',
      'Revise: please hold off', '改口：请勿发送邮件', 'Never send it', 'Please don’t click that',
      'Click Sunset, actually, no', 'Click Send, actually, no', 'Click Sunset, correction, nope',
      'Click Sunset, actually, no, never mind', 'Click Sunset, actually. No!', '点击日落，不对，不用了', 'Click Send, no', 'Click Sunset, wait',
    ]) {
      await say(text)
      session.review(old, true)
      await flush()
      assert.equal(session.task, task, text)
      assert.equal(session.state.phase, 'paused')
      assert.equal(session.state.awaitingRevision, true, text)
      assert.equal(session.approval, null)
      assert.deepEqual(plans, ['Open a tab'])
      assert.deepEqual(events.filter((event) => typeof event === 'string'), [], text)
    }
    await say('选择进行中')
    assert.deepEqual(plans[1], { originalRequest: 'Open a tab', revisions: ['选择进行中'] })
    assert.equal(session.state.phase, 'review')
    assert.notEqual(session.state.id, old)
  })
}

test('a positive edit keeps the whole restriction, including its object', async (t) => {
  for (const text of ['保存草稿，不要发送邮件', 'Save a draft, do not send the email', 'Do not send the email, save to drafts']) {
    const { session, plans, run } = await reviewing(t)
    session.config.reviseGoal = true
    session.submit('改口：')
    await run
    session.submit(text)
    await flush()
    assert.deepEqual(plans[1], { originalRequest: 'Open a tab', revisions: [text] })
    assert.equal(session.state.phase, 'review')
  }
})

test('an offline question containing a stop word can answer but cannot become a correction', async (t) => {
  const { session, turns, plans, run } = await reviewing(t)
  session.config.reviseGoal = true
  const task = session.task
  session.submit('改口：')
  await run
  turns.onset(() => session.task === task, { streaming: false, onsetId: 1 })
  turns.local('Why did you stop?', true, { offline: true, onsetId: 1 })
  await flush()
  assert.equal(session.state.followUp, true)
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.task, task)
  assert.equal(session.task.awaitingRevision, false)
  assert.deepEqual(plans, ['Open a tab'])
})

test('a pending spoken repair cannot submit its original command as a revision', async (t) => {
  const { session, turns, plans, run } = await reviewing(t)
  session.config.reviseGoal = true
  session.submit('改口：')
  await run
  turns.local('Click Sunset, actually', true)
  await flush()
  assert.equal(session.state.awaitingRevision, true)
  assert.deepEqual(plans, ['Open a tab'])
  turns.local('Click Sunset, actually Sunrise', true)
  await flush()
  assert.deepEqual(plans[1], { originalRequest: 'Open a tab', revisions: ['Click Sunrise'] })
})

test('a replacement installed during takeover cannot receive the previous utterance', async (t) => {
  const { session, turns, plans, run } = await reviewing(t)
  session.config.reviseGoal = true
  session.submit('改口：')
  await run
  turns.takeover = () => {
    session.submit('New task: Open Settings')
    session.takeOver()
  }
  turns.local('Revise: open the calendar', true)
  await flush()
  assert.equal(session.task.goal, 'Open Settings')
  assert.equal(session.task.revisions, undefined)
  assert.equal(session.state.phase, 'paused')
  assert.equal(plans.length, 2)
})

test('a paused endpoint keeps a label attached to its verb, including through partials', async (t) => {
  for (const [prefix, label] of [
    ['Click Sunset, actually click', 'Resume'],
    ['Select Completed, actually select', 'Resume'],
    ['Click Send, actually click', 'Stop'],
    ['Click Send, actually', 'Resume'],
    ['点击日落，不对，点击', '继续'],
    ['Click', 'Resume'],
    ['The screen says', 'Resume'],
    ['按钮上写着', '继续'],
  ]) {
    const { session, turns, plans, events, run } = await reviewing(t)
    session.takeOver()
    await run
    const task = session.task
    turns.local(prefix, true)
    turns.onset()
    turns.local(label.slice(0, 1), false)
    turns.local(label, false)
    turns.local(label, true)
    await flush()
    assert.equal(session.state.phase, 'paused', prefix)
    assert.equal(session.task, task)
    assert.deepEqual(plans, ['Open a tab'])
    assert.deepEqual(events.filter(e => typeof e === 'string'), [])
    turns.local('Resume', true)
    await flush()
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(plans, ['Open a tab', 'Open a tab'])
  }
})

test('a split replacement supplies exactly one complete edit, even with a slow final', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [prefix, suffix, edit] of [
    ['Click Sunset, actually click', 'Sunrise', 'click Sunrise'],
    ['点击日落，不对', '收藏', '点击收藏'],
  ]) {
    const { session, turns, plans, run } = await reviewing(t)
    session.config.reviseGoal = true
    session.submit('改口：')
    await run
    turns.local(prefix, true)
    turns.onset()
    t.mock.timers.tick(1400)
    turns.local(suffix.slice(0, 1), false)
    turns.local(suffix, true)
    await flush()
    assert.deepEqual(plans, ['Open a tab', { originalRequest: 'Open a tab', revisions: [edit] }])
  }
})

test('a paused fragment expires or resets without swallowing the next independent resume', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const end of ['timeout', 'reset', 'echo']) {
    const { session, turns, run } = await reviewing(t)
    session.takeOver()
    await run
    turns.local('Click Sunset, actually click', true)
    if (end === 'timeout') t.mock.timers.tick(1201)
    if (end === 'reset') turns.reset()
    if (end === 'echo') turns.discardPending()
    turns.local('Resume', true)
    await flush()
    assert.equal(session.state.phase, 'review', end)
  }
})

test('a stale repair suffix cannot resume a replacement task', async (t) => {
  const { session, turns, plans, run } = await reviewing(t)
  session.takeOver()
  await run
  turns.local('Click Sunset, actually click', true)
  session.submit('New task: Open Settings')
  await flush()
  session.takeOver()
  turns.local('Resume', true)
  await flush()
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(plans, ['Open a tab', 'Open Settings'])
})

test('a selection with an explicit field to leave unchanged preserves both clauses on every channel', async t => {
  for (const source of ['text', 'stream', 'offline', 'ptt']) {
    const { session, turns, plans, run } = await reviewing(t)
    session.config.reviseGoal = true
    session.config.incremental = true
    session.submit('改口：')
    await run
    const text = '选择进行中，日期范围别动'
    if (source === 'ptt') {
      const ptt = new PttSession({ session, onCommit: text => session.submit(text, { voice: true }) })
      ptt.begin(1)
      ptt.onTranscript(text, true)
      await ptt.commit(1)
    } else if (source === 'text') session.submit(text)
    else {
      const offline = source === 'offline'
      turns.onset(() => true, { streaming: !offline, onsetId: 1 })
      turns.local(text, true, { offline, onsetId: 1 })
    }
    await flush()
    assert.deepEqual(plans, ['Open a tab', { originalRequest: 'Open a tab', revisions: [text] }], source)
  }
})

test('non-requests neither fill nor extend a pending edit, even when the next action needs no review', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const complete of [false, true]) {
    const { session, plans, events, run } = await reviewing(t, { scroll: true })
    session.config.reviseGoal = true
    session.revisionWaitMs = 10000
    const owner = session.task
    session.submit('actually')
    await run
    t.mock.timers.tick(9000)
    for (const [verbs, tails] of [
      [['请勿点击发送', '先别发送邮件', '不要发送邮件'], ['', '，谢谢', '。多谢']],
      [['Wait', 'Please do not send the email'], ['', ', please', '. Thank you']],
    ]) {
      for (const verb of verbs) for (const tail of tails) session.submit(verb + tail)
    }
    for (const text of ['谢谢', 'Let me think', 'Active', '进行中']) session.submit(text)
    await flush()
    t.mock.timers.tick(999)
    assert.equal(session.task, owner)
    assert.equal(session.state.awaitingRevision, true)
    assert.equal(session.approval, null)
    assert.deepEqual(plans, ['Open a tab'])
    assert.deepEqual(events, [])
    if (complete) {
      session.config.countdown = false
      session.submit('Scroll down')
      await flush()
      assert.deepEqual(plans[1].revisions, ['Scroll down'])
      assert.deepEqual(events, ['scroll'])
    } else {
      t.mock.timers.tick(1)
      assert.equal(session.state.phase, 'idle')
    }
  }
})

test('a short replacement needs a matching selection in the original request', async t => {
  for (const [goal, edit] of [['Choose Completed', 'Active'], ['选择已完成', '进行中']]) {
    const { session, plans, run } = await reviewing(t, { goal })
    session.config.reviseGoal = true
    session.submit('actually')
    await run
    session.submit('Thanks')
    session.submit(edit)
    await flush()
    assert.deepEqual(plans, [goal, { originalRequest: goal, revisions: [edit] }])
  }
})

test('a label never becomes a control after partials, decoder expiry or a different run of the same task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const end of ['slow', 'late', 'resumed']) {
    const { session, turns, plans, run } = await reviewing(t)
    session.takeOver()
    await run
    const task = session.task
    turns.local('Click the button', true)
    t.mock.timers.tick(1199)
    turns.onset()
    turns.local('Re', false)
    if (end === 'resumed') {
      session.resume()
      await flush()
      session.takeOver()
    }
    t.mock.timers.tick(end === 'late' ? 30000 : 4500)
    turns.local(end === 'resumed' ? 'Stop' : 'Resume', true)
    await flush()
    assert.equal(session.state.phase, 'paused', end)
    assert.equal(session.task, task)
    assert.equal(plans.length, end === 'resumed' ? 2 : 1)
    turns.onset()
    turns.local('Resume', true)
    await flush()
    assert.equal(session.state.phase, 'review')
  }
})

test('a pending edit accepts free-form instructions and an explicit new task supersedes it', async t => {
  for (const text of ['把配色换成松林', 'Add a title', 'New task: Another draft']) {
    const { session, plans, run } = await reviewing(t)
    session.config.reviseGoal = true
    session.submit('actually')
    await run
    session.submit(text)
    await flush()
    assert.equal(session.state.phase, 'review', text)
    assert.deepEqual(plans[1], text.startsWith('New task:') ? 'Another draft' : {
      originalRequest: 'Open a tab', revisions: [text],
    })
  }
})
