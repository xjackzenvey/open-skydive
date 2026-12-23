import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { _electron } from 'playwright-core'
import { openPractice } from './launch-practice.mjs'
import { voiceEnvironment } from './voice-trial.mjs'

const goal = 'Set the poster palette to sunset and the title to Twin Peaks.'
const favoriteGoal = 'Remove this poster from favorites. Keep the current title and palette.'
const revisedGoal = {
  originalRequest: 'Set the poster palette to sunset and the title to Twin Peaks, then star it.',
  revisions: ['Use Forest instead of Sunset. Leave the poster unstarred.'],
}
const longTitle = 'A title longer than this canvas allows'
const plannerKey = 'dual-brain-fixture-key'
const plannerModel = 'deepseek-v4.1-flash-1017'
const plannerDone = 'Planner confirmed both poster changes.'
let scenario = 'verified'
const calls = []
const errors = []

// Use the same image endpoint and key for planning and independent checking.
// Retain only a digest to compare the two frames. No real services are used.
const imageKey = 'image-fixture-key'
const imageGoal = 'Click Sunset'
const imageRevision = 'Click Forest instead.'
const nativeDecider = process.env.SKYDIVE_TEST_DUAL_DECIDER || 'valen'
const targetTimeouts = new Set(['fast-target-timeout', 'both-targets-timeout'])
const nativeScenarios = new Set([
  'single', 'double', 'disagree', 'stream', 'stream-broken', 'stream-revision', ...targetTimeouts,
])
let firstFrame
function imageReply(req, body) {
  assert.equal(req.headers.authorization, 'Bearer ' + imageKey)
  assert.equal(body.model, 'image-fixture')
  const [text, image] = body.messages.at(-1).content
  const { currentRequest, practiceCanvasControls: controls, completedActions, stepVerification } = JSON.parse(text.text)
  assert.equal(image.type, 'image_url')
  assert(image.image_url.url.startsWith('data:image/jpeg;base64,'))
  const frame = createHash('sha256').update(image.image_url.url).digest('hex')
  const revised = typeof currentRequest === 'object'
  const reviewing = currentRequest === 'Mark Sunset'
  const stage = reviewing ? 'review' : completedActions.length ? 'result' : revised ? 'revised' : 'plan'
  calls.push({ scenario, provider: 'image', stage, startedAt: performance.now() })
  assert.equal(body.stream, reviewing ? undefined : true)
  let action
  if (reviewing) {
    assert.equal(frame, firstFrame)
    assert.deepEqual(completedActions, [])
    const { x, y } = scenario === 'disagree' ? controls.forest : controls.dusk
    action = { name: 'mark', x, y }
  } else {
    if (revised) assert.deepEqual(currentRequest, { originalRequest: imageGoal, revisions: [imageRevision] })
    else assert.equal(currentRequest, imageGoal)
    if (stage === 'plan' || stage === 'revised') {
      firstFrame = frame
      const { x, y } = revised ? controls.forest : controls.dusk
      const expectedEffect = revised ? 'Forest becomes selected.' : 'Sunset becomes selected.'
      const target = scenario.startsWith('stream') ? { target: revised ? 'forest' : 'dusk' } : { x, y }
      action = { name: 'click', ...target, ...(stepVerification && { expectedEffect }) }
    } else {
      assert.notEqual(frame, firstFrame)
      action = { name: 'done', text: revised ? 'Forest selected.' : 'Sunset selected.' }
    }
  }
  return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ actions: [action] }) } }] }
}

// A completed object may start independent review. Hold the final envelope
// open so the test can prove that the canvas hasn't received input yet.
function streamImage(res, reply, call) {
  const content = reply.choices[0].message.content
  const part = (text, finish_reason = null) =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason }] }) + '\n\n'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.once('close', () => {
    if (!call.ended) call.cancelled = true
  })
  if (call.scenario === 'stream-revision' && call.stage === 'plan') {
    res.write(part(content.slice(0, -3)))
    return
  }
  res.write(part(content.slice(0, -2)))
  call.proposed = true
  if (call.scenario === 'stream-broken') return res.end()
  call.finish = () => {
    call.ended = true
    res.end(part(content.slice(-2), 'stop') + 'data: [DONE]\n\n')
  }
  if (call.scenario !== 'stream' && call.scenario !== 'double') call.finish()
}

function holdUntilCancelled(res, call) {
  res.once('close', () => { call.cancelledAt = performance.now() })
}

// Also exercise the legacy text planner and its optional goal verifier.
const server = createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (req.url === '/image/v1/chat/completions') {
      const reply = imageReply(req, body)
      const call = calls.at(-1)
      if (scenario === 'both-targets-timeout' && call.stage === 'review') {
        holdUntilCancelled(res, call)
        return
      }
      if (body.stream && ['plan', 'revised'].includes(call.stage)) {
        streamImage(res, reply, call)
        return
      }
      if (['double', 'stream', 'stream-revision'].includes(scenario) && call.stage === 'result') await sleep(180)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
      return
    }
    if (req.url === '/decider/v1/decisions' && nativeScenarios.has(scenario)) {
      let input = body.input
      const anchored = body.questions.some(({ name }) => name === 'target')
      if (anchored) {
        assert.equal(typeof input, 'string')
        assert.deepEqual(body.questions.map(({ name }) => name), ['target'])
      } else {
        const [text, image] = input[0].content
        assert(image.image_url.startsWith('data:image/jpeg;base64,'))
        input = text.text
      }
      const evidence = JSON.parse(input)
      const forest = scenario === 'stream-revision'
      const choices = {
        target: scenario === 'disagree' || forest ? 'forest' : 'dusk',
        risk: 'low',
        step_done: 'applied',
        goal_status: 'complete',
        needs_replan: 'keep',
      }
      const answers = body.questions.filter(({ type }) => type === 'choice').map(({ name, choices: allowed }) => {
        const choice = choices[name]
        assert(allowed.some(({ value }) => value === choice))
        if (name === 'step_done') assert.equal(evidence.expected_effect, forest ? 'Forest becomes selected.' : 'Sunset becomes selected.')
        if (name === 'goal_status') assert.match(evidence.visibleState.theme, forest ? /松林|Forest/ : /日落|Sunset/)
        calls.push({ scenario, provider: 'valen', stage: name })
        return { name, type: 'choice', choice, probabilities: [{ value: choice, probability: 0.99 }] }
      })
      if (anchored && targetTimeouts.has(scenario)) {
        holdUntilCancelled(res, calls.at(-1))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ answers }))
      return
    }
    const planner = req.url === '/planner/v1/chat/completions'
    let actions
    if (scenario === 'canvas') {
      assert(planner, 'The canvas state can be checked locally')
      const input = JSON.parse(body.messages.at(-1).content)
      assert.equal(input.currentRequest, favoriteGoal)
      assert.equal(input.practiceCanvasControls.favorite, true)
      assert.deepEqual(input.practiceCanvasCompletion.expected, {
        favorite: false,
        selected: 'dusk',
        currentTitle: 'Twin Peaks',
      })
      actions = [{ name: 'click', target: 'star' }]
      calls.push({ scenario, provider: 'planner', stage: 'initial' })
    }
    if (scenario === 'title-limit') {
      assert(planner)
      const input = JSON.parse(body.messages.at(-1).content)
      assert.equal(input.practiceCanvasControls.titleLimit, 28)
      actions = [
        { name: 'click', target: 'title' },
        { name: 'key', key: 'primary+a' },
        { name: 'type', text: longTitle },
      ]
    }
    if (actions) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ actions }) } }],
        }),
      )
      return
    }
    let state, focusedTarget, requested
    if (planner) {
      assert.equal(req.headers.authorization, 'Bearer ' + plannerKey)
      assert.equal(body.model, plannerModel)
      assert.deepEqual(body.thinking, { type: 'disabled' })
      const input = JSON.parse(body.messages.at(-1).content)
      requested = input.currentRequest
      const { themeLabel, currentTitle, favorite } = input.practiceCanvasControls
      focusedTarget = input.practiceCanvasControls.focusedTarget
      state = { theme: themeLabel, title: currentTitle, favorite }
    } else {
      assert.equal(req.url, '/decider/v1/decisions')
      assert.equal(req.headers.authorization, undefined)
      assert.equal(body.model, 'valen-4b')
      assert.deepEqual(
        body.questions.map(({ name, type }) => [name, type]),
        [['goal_status', 'choice']],
      )
      const input = JSON.parse(body.input)
      assert.deepEqual(Object.keys(input), ['goal', 'visibleState'])
      requested = input.goal
      state = input.visibleState
    }
    const editTitle = [
      { name: 'click', target: 'title' },
      { name: 'key', key: 'primary+a' },
      { name: 'type', text: 'Twin Peaks' },
    ]
    let stage, choice, ms
    if (scenario === 'revision' && typeof requested === 'object') {
      assert.deepEqual(requested, revisedGoal)
      assert.equal(state.favorite, false)
      const forestSelected = /^(松林|Forest)$/.test(state.theme)
      stage = !forestSelected ? 'revised' : state.title === 'Twin Peaks' ? 'revised-finished' : 'revised-partial'
      if (!forestSelected) {
        assert(planner, 'The revised goal must start with a fresh observation')
        if (!body.messages[0].content.includes('previous proposal only clicked')) stage = 'revised-redo'
      }
      choice = stage === 'revised-finished' ? 'complete' : 'incomplete'
      actions = !forestSelected
        ? [{ name: 'click', target: stage === 'revised-redo' ? 'dusk' : 'forest' }]
        : choice === 'incomplete'
          ? [{ name: 'click', target: 'forest' }, ...editTitle]
          : [{ name: 'done', text: plannerDone }]
      ms = planner ? { 'revised-redo': 0, revised: 0, 'revised-partial': 650, 'revised-finished': 1200 }[stage] : 10
    } else {
      assert.equal(requested, scenario === 'revision' ? revisedGoal.originalRequest : goal)
      const sunsetSelected = /^(日落|Sunset)$/.test(state.theme)
      if (!planner) assert(sunsetSelected)
      stage = !sunsetSelected ? 'initial' : state.title === 'Twin Peaks' ? 'finished' : 'partial'
      if (planner) assert.equal(focusedTarget, { initial: null, partial: 'dusk', finished: 'title' }[stage])
      choice = stage === 'finished' ? 'complete' : 'incomplete'
      actions =
        stage === 'initial' || (scenario === 'repeated' && stage === 'finished')
          ? [{ name: 'click', target: 'dusk' }]
          : stage === 'partial'
            ? editTitle
            : [{ name: 'done', text: plannerDone }]
      ms = planner ? { initial: 0, partial: 650, finished: 1200 }[stage] : 10
      if (scenario === 'timeout' && stage === 'finished') ms = planner ? 1900 : 5000
      if (['takeover', 'revision'].includes(scenario) && stage === 'partial') ms = 5000
      if (scenario === 'repeated' && stage === 'finished') ms = planner ? 0 : 400
    }
    const call = { scenario, provider: planner ? 'planner' : 'valen', stage, choice }
    calls.push(call)
    const response = planner
      ? { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ actions }) } }] }
      : {
          answers: [
            {
              name: 'goal_status',
              type: 'choice',
              choice,
              probabilities: [{ value: choice, probability: 0.99 }],
            },
          ],
        }
    const timer = setTimeout(() => {
      call.replied = true
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response))
    }, ms)
    res.once('close', () => {
      clearTimeout(timer)
      if (!res.writableEnded) call.cancelled = true
    })
  } catch (error) {
    errors.push(error)
    res.writeHead(500).end('Unexpected request')
  }
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const endpoint = 'http://127.0.0.1:' + server.address().port
const profile = await mkdtemp(join(tmpdir(), 'open-skydive-dual-brain-'))
const flags = ['--user-data-dir=' + profile, '--disable-gpu', '--disable-dev-shm-usage']
if (process.platform === 'darwin') flags.push('--use-mock-keychain')
if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')
const executable = process.env.SKYDIVE_TEST_EXECUTABLE
let app
try {
  app = await _electron.launch({
    executablePath: executable || createRequire(import.meta.url)('electron'),
    args: executable ? flags : [...flags, '.'],
    env: {
      ...voiceEnvironment(),
      CHAT_BASE_URL: endpoint + '/image',
      CHAT_API_KEY: imageKey,
      CHAT_MODEL: 'image-fixture',
      BASE_URL: endpoint + '/planner',
      AUTH_TOKEN: plannerKey,
      SKYDIVE_MODEL: plannerModel,
      SKYDIVE_ALTERNATE_MODEL: 'gpt-5-mini',
      VALEN_API_URL: endpoint + '/decider',
      VALEN_API_KEY: '',
      VALEN_DISABLED: '0',
      VALEN_MODEL: 'valen-4b',
      SKYDIVE_GOAL_DECIDER: 'valen',
      SKYDIVE_DUAL_DECIDER: nativeDecider,
    },
  })
  const page = await app.firstWindow()
  const $ = (id) => page.locator('#' + id)
  const boot = () => page.evaluate(() => window.sky.call('boot'))
  const reset = () => $('reset').evaluate((button) => button.click())
  const allowCanvasInput = (allow) =>
    page.evaluate((value) => {
      globalThis.allowTestCanvasInput = value
    }, allow)
  const waitPhase = (phase) =>
    page.waitForFunction((phase) => document.querySelector('#feedback').dataset.phase === phase, phase, {
      timeout: 10000,
    })
  const capture = async (name) => {
    if (process.env.SKYDIVE_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.SKYDIVE_SCREENSHOTS, name + '.png') })
  }
  const waitCall = async (provider, stage, field) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const call = calls.find((c) => c.scenario === scenario && c.provider === provider && c.stage === stage)
      if (call && (!field || call[field])) return call
      await sleep(10)
    }
    assert.fail(`Missing ${provider} ${stage} ${field ?? 'call'} during ${scenario}`)
  }
  const finishAfterReview = async () => {
    const stream = await waitCall('image', 'plan', 'proposed')
    if (nativeDecider === 'valen') await waitCall('valen', 'risk')
    else await waitCall('image', 'review')
    assert.equal(stream.ended, undefined)
    assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'sea')
    stream.finish()
    return stream
  }
  const submit = async (text = goal) => {
    await $('prompt').fill(text)
    await $('prompt').press('Enter')
  }
  await openPractice(page)
  await page.bringToFront()
  await page.evaluate(() => {
    const scene = document.getElementById('scene')
    // Ignore physical input in this disposable window except in the takeover exercise.
    for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel']) {
      document.addEventListener(
        type,
        (event) => {
          if (!globalThis.allowTestCanvasInput && event.isTrusted && scene.contains(event.target))
            event.stopImmediatePropagation()
        },
        { capture: true },
      )
    }
  })
  for (const [name, brain, stages] of [
    ['single', 'single', ['plan', 'result']],
    ['double', 'dual', ['plan', 'review', 'result']],
    ['disagree', 'dual', ['plan', 'review']],
  ]) {
    scenario = name
    await $('reset').press('Enter')
    await $('config').press('Enter')
    await $('mode').selectOption('chat')
    await $('brain').selectOption(brain)
    await $('apply').press('Enter')
    await $('settings').waitFor({ state: 'hidden' })
    const state = await boot()
    assert(!JSON.stringify(state).includes(imageKey))
    assert.equal(state.settings.brain, brain)
    assert.equal(state.settings.modelSlot, 'chat')
    assert(state.settings.incremental && state.settings.continuous)
    await submit(imageGoal)
    if (name === 'double') await finishAfterReview()
    await waitPhase(name === 'disagree' ? 'error' : 'done')
    const steps = calls.filter((c) => c.scenario === name).map((c) => c.stage)
    if (brain === 'dual' && nativeDecider === 'valen') {
      assert(steps.includes('target') && steps.includes('risk') && !steps.includes('review'))
      if (name === 'double') assert(steps.includes('step_done') && steps.includes('goal_status'))
      else assert(!steps.includes('result'))
    } else assert.deepEqual(steps, stages)
    assert.equal(
      await page.locator('.poster').getAttribute('data-theme'),
      name === 'disagree' ? 'sea' : 'dusk',
    )
    assert.deepEqual(errors, [])
  }
  console.log('Native vision: single, ' + nativeDecider + ' dual and target-disagreement veto passed.')

  scenario = 'stream'
  await reset()
  await submit(imageGoal)
  const streamed = await finishAfterReview()
  await waitPhase('done')
  assert.equal(streamed.ended, true)
  assert.equal(streamed.cancelled, undefined)
  assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'dusk')

  scenario = 'stream-broken'
  await reset()
  await submit(imageGoal)
  await waitPhase('error')
  assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'sea')
  assert.deepEqual(calls.filter(c => c.scenario === scenario && ['plan', 'result'].includes(c.stage)).map(c => c.stage), ['plan'])

  if (nativeDecider === 'valen') {
    scenario = 'stream-revision'
    await reset()
    await submit(imageGoal)
    await waitCall('image', 'plan')
    assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'sea')
    await submit('Revise: ' + imageRevision)
    await waitCall('image', 'plan', 'cancelled')
    await waitCall('image', 'revised', 'ended')
    await waitPhase('done')
    assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'forest')

    for (const name of targetTimeouts) {
      scenario = name
      const both = name === 'both-targets-timeout'
      await reset()
      await submit(imageGoal)
      const review = await waitCall('image', 'review')
      const target = await waitCall('valen', 'target', 'cancelledAt')
      assert(review.startedAt < target.cancelledAt, 'Visual review must start while target location is pending')
      await waitPhase(both ? 'error' : 'done')
      if (both) await waitCall('image', 'review', 'cancelledAt')
      assert.equal(await page.locator('.poster').getAttribute('data-theme'), both ? 'sea' : 'dusk')
    }
    console.log('Native target timeout: overlapping visual review recovered one click and blocked the double timeout.')
  }
  assert.deepEqual(errors, [])
  console.log('Native streaming: review before response completion and dispatch afterwards, truncated plan rejected' +
    (nativeDecider === 'valen' ? ', and superseded plan cancelled.' : '.'))

  scenario = 'verified'
  await $('reset').press('Enter')
  await $('config').press('Enter')
  await $('mode').selectOption('vision')
  assert.equal(await $('verifyGoal').isChecked(), false)
  assert(await $('verifyGoal').isVisible())
  assert.equal(await $('incremental').isChecked(), false)
  await $('incremental').check()
  await $('guide').check()
  assert(await $('verifyGoal').isHidden())
  await $('guide').uncheck()
  await $('mode').selectOption('alternate')
  assert(await $('verifyGoal').isHidden())
  assert(await $('brain').isVisible())
  assert(await $('incremental').isChecked())
  await $('brain').selectOption('dual')
  await $('mode').selectOption('vision')
  assert(await $('brain').isHidden())
  assert.equal(await $('incremental').isChecked(), false)
  await $('incremental').check()
  await $('speed').selectOption('fast')
  await $('verifyGoal').check()
  assert(await $('incremental').isHidden())
  assert.equal(await $('incremental').isChecked(), false)
  assert(
    (await $('notice').textContent()).includes('Valen (' + endpoint) ||
      (await $('notice').textContent()).includes('Valen（' + endpoint),
  )
  await capture('01-settings')
  await $('apply').press('Enter')
  await page.waitForFunction(() => document.querySelector('#settings').hidden)
  assert.equal((await boot()).settings.verifyGoal, true)
  assert.equal((await boot()).settings.brain, 'single')
  assert.equal((await boot()).settings.incremental, false)
  assert(!JSON.stringify(await boot()).includes(plannerKey))

  await submit()
  const partial = await waitCall('valen', 'partial', 'replied')
  assert.equal(partial.choice, 'incomplete')
  assert.equal(await $('title').inputValue(), 'Above it all')
  await capture('02-partial')
  await waitPhase('done')
  assert.match(await $('status').textContent(), /Valen/)
  assert.equal(await $('title').inputValue(), 'Twin Peaks')
  assert.equal((await waitCall('valen', 'finished', 'replied')).choice, 'complete')
  await waitCall('planner', 'finished', 'cancelled')
  await capture('03-verified')
  console.log(
    'Verified: partial evidence continued to the second change, then Valen won and cancelled the final planner call.',
  )

  scenario = 'repeated'
  await reset()
  await submit()
  await waitCall('planner', 'finished', 'replied')
  await waitPhase('done')
  await waitCall('valen', 'finished', 'replied')
  assert.match(await $('status').textContent(), /Valen/)
  assert.equal(await $('title').inputValue(), 'Twin Peaks')
  console.log('A repeated click from the planner left enough time for Valen to verify completion.')

  scenario = 'timeout'
  await reset()
  await submit()
  await waitCall('valen', 'finished', 'cancelled')
  await waitPhase('done')
  assert.match(await $('status').textContent(), /Planner confirmed/)
  await capture('04-timeout')
  console.log('Timeout: the Decider request was cancelled and the planner completed the task.')

  scenario = 'takeover'
  await reset()
  await submit()
  await waitCall('valen', 'partial')
  await waitCall('planner', 'partial')
  await allowCanvasInput(true)
  await $('title').press('Shift')
  await waitPhase('paused')
  await allowCanvasInput(false)
  await waitCall('planner', 'partial', 'cancelled')
  await waitCall('valen', 'partial', 'cancelled')
  assert.equal(await $('title').inputValue(), 'Above it all')
  const pausedCalls = calls.length
  await submit('进度如何？')
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已执行'))
  await submit('Why did you pause?')
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Planning was interrupted'))
  assert(await $('pausedLabel').isVisible())
  assert(await $('revise').isVisible())
  assert(await $('resume').isVisible())
  assert(await $('stop').isVisible())
  assert.equal(await $('title').inputValue(), 'Above it all')
  assert.equal(calls.length, pausedCalls)
  await capture('05-takeover')
  console.log(
    'Takeover: a physical-input event in the canvas cancelled both requests, leaving the second change unapplied.',
  )

  await page.evaluate(() => window.sky.call('stop'))
  scenario = 'revision'
  await reset()
  await submit(revisedGoal.originalRequest)
  await waitCall('valen', 'partial')
  await waitCall('planner', 'partial')
  await submit('Revise: ' + revisedGoal.revisions[0])
  await waitCall('planner', 'partial', 'cancelled')
  await waitCall('valen', 'partial', 'cancelled')
  await waitCall('planner', 'revised-redo', 'replied')
  await waitCall('planner', 'revised')
  const revisedPartial = await waitCall('valen', 'revised-partial', 'replied')
  assert.equal(revisedPartial.choice, 'incomplete')
  await waitPhase('done')
  assert.equal((await waitCall('valen', 'revised-finished', 'replied')).choice, 'complete')
  assert.match(await $('status').textContent(), /Valen/)
  assert.equal(await $('title').inputValue(), 'Twin Peaks')
  assert.equal(await $('star').getAttribute('aria-pressed'), 'false')
  assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'forest')
  await capture('06-revised')
  console.log('Revision: both old requests were cancelled, redundant clicks skipped, and the revised goal verified.')

  scenario = 'canvas'
  await page.evaluate(() => {
    document.querySelector('.swatches button[data-target="dusk"]').click()
    const title = document.getElementById('title')
    title.value = 'Twin Peaks'
    title.dispatchEvent(new Event('input'))
    document.getElementById('star').click()
  })
  await $('prompt').fill(favoriteGoal)
  await $('prompt').press('Enter')
  await waitCall('planner', 'initial')
  await waitPhase('done')
  assert.match(await $('status').textContent(), /The canvas matches|已核对画布状态/)
  assert.equal(await $('star').getAttribute('aria-pressed'), 'false')
  assert.equal(await $('title').inputValue(), 'Twin Peaks')
  assert.equal(await page.locator('.poster').getAttribute('data-theme'), 'dusk')
  assert.equal(calls.filter((call) => call.scenario === 'canvas').length, 1)
  console.log(
    'Canvas evidence: unstarred once, preserved title and palette, and skipped a second model request.',
  )

  scenario = 'already-satisfied'
  await $('prompt').fill(favoriteGoal)
  await $('prompt').press('Enter')
  await waitPhase('done')
  assert.match(await $('status').textContent(), /The canvas matches|已核对画布状态/)
  assert.equal(calls.filter((call) => call.scenario === 'already-satisfied').length, 0)
  assert.equal(await $('star').getAttribute('aria-pressed'), 'false')
  console.log('The observed canvas already met the goal, so neither model was needed.')

  scenario = 'title-limit'
  await $('prompt').fill('Set the title to “' + longTitle + '”.')
  await $('prompt').press('Enter')
  await waitPhase('error')
  assert.match(await $('status').textContent(), /title is too long|海报标题太长/)
  assert.equal(await $('title').inputValue(), 'Twin Peaks')
  console.log('An oversized title was rejected before editing the field.')

  scenario = 'disabled'
  await $('config').press('Enter')
  await $('verifyGoal').uncheck()
  await $('apply').press('Enter')
  await page.waitForFunction(() => document.querySelector('#settings').hidden)
  assert.equal((await boot()).settings.verifyGoal, false)
  await reset()
  await submit()
  await waitPhase('done')
  assert.equal(calls.filter((c) => c.scenario === 'disabled' && c.provider === 'valen').length, 0)
  assert.deepEqual(errors, [])
  console.log('Disabled: the planner completed the task without sending a Decider request.')
} catch (error) {
  console.error('Fixture requests:', calls)
  if (errors.length) console.error('Fixture errors:', errors)
  const window = app?.windows()[0]
  if (window)
    console.error(
      'Last UI state:',
      await window.locator('#feedback').getAttribute('data-phase'),
      await window.locator('#status').textContent(),
    )
  throw error
} finally {
  await app?.close()
  server.close()
  server.closeAllConnections()
  await rm(profile, { recursive: true, force: true })
}
