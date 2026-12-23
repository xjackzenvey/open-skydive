import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { parseResult } from '../src/actions.mjs'
import { createGuideEscape } from '../desktop/window-policy.mjs'
import { Session, defaults } from '../src/session.mjs'
import { Control, createGuideOnlyDriver } from '../desktop/control.mjs'
import { snapshotWithMeta } from '../desktop/capture.mjs'
import { createOverlayCaptureGuard, shouldTakeOver } from '../desktop/virtual-pointer.mjs'
import { inspectWalkthroughScreen } from '../desktop/native-route.mjs'
import { textPlan } from '../desktop/text-model.mjs'
import { plannerInstructions, requestText, walkthroughInstructions } from '../desktop/vision.mjs'
import {
  GuidedWalkthrough,
  isWalkthroughPauseCommand,
  isWalkthroughRequest,
  parseWalkthroughRevision,
  sanitizeWalkthroughProposal,
} from '../desktop/walkthrough.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFixtureWorld(initial = {}) {
  const world = {
    view: initial.view ?? 'player', // 'player' | 'help'
    settingsOpen: initial.settingsOpen ?? false,
    captionsOn: initial.captionsOn ?? false,
    contrastOn: initial.contrastOn ?? false,
    animationTick: initial.animationTick ?? 0,
    shiftX: initial.shiftX ?? 0,
    shiftY: initial.shiftY ?? 0,
    cursorX: 100,
    cursorY: 100,
  }
  const rect = (baseX, baseY, w = 110, h = 52) => ({
    x: baseX + world.shiftX,
    y: baseY + world.shiftY,
    width: w,
    height: h,
  })
  const observeState = () => {
    const visible = {
      view: world.view,
      settingsOpen: world.view === 'player' && world.settingsOpen,
      captionsOn: world.captionsOn,
      contrastOn: world.contrastOn,
      animationTick: world.animationTick,
      settingsRect: world.view === 'player' ? rect(760, 80) : null,
      captionsRect: world.view === 'player' && world.settingsOpen ? rect(720, 340) : null,
      contrastRect: world.view === 'player' && world.settingsOpen ? rect(720, 440) : null,
    }
    const frame = JSON.stringify(visible)
    const hash = createHash('sha256').update(frame).digest('hex')
    return { frame, hash, state: visible }
  }
  const inspectWorld = (context, obs) => {
    const s = obs.state
    const wantContrast = /high contrast|高对比度/i.test(
      typeof context.goal === 'string' ? context.goal : context.goal.revisions?.at(-1) || context.goal.originalRequest,
    )
    const zh = context.language === 'zh'

    if (wantContrast) {
      if (s.contrastOn) {
        return {
          status: 'complete',
          message: zh ? '高对比度已开启，教学完成。' : 'High Contrast is now on. Walkthrough complete.',
          evidence: 'High Contrast switch is visibly On.',
        }
      }
      if (s.view !== 'player') {
        return {
          status: 'paused',
          reason: 'wrong_panel',
          message: zh ? '当前在帮助页，请返回播放器或打开设置后点继续。' : 'You are on Help. Return to Player or open Settings, then resume.',
        }
      }
      if (!s.settingsOpen) {
        return {
          status: 'step',
          stepNumber: 1,
          totalSteps: 2,
          stepKey: 'open-settings',
          instruction: zh ? '请点击「设置」按钮' : 'Click Settings to open the settings panel.',
          expectedVisibleState: zh ? '设置面板已展开并显示高对比度开关' : 'Settings panel is visibly open.',
          highlight: { name: 'mark', ...s.settingsRect, shape: 'box', color: 'blue', label: zh ? '点击设置' : 'Settings' },
        }
      }
      return {
        status: 'step',
        stepNumber: 2,
        ...(context.currentStep?.stepKey === 'open-settings' && {
          verifiedStep: 'open-settings',
          stepEvidence: 'The Settings panel is open.',
        }),
        totalSteps: 2,
        stepKey: 'toggle-contrast',
        instruction: zh ? '请打开「高对比度」开关' : 'Turn on the High Contrast switch.',
        expectedVisibleState: zh ? '高对比度开关显示已开启' : 'High Contrast toggle is visibly On.',
        highlight: { name: 'mark', ...s.contrastRect, shape: 'box', color: 'blue', label: zh ? '开启高对比度' : 'High Contrast' },
      }
    }

    // Default Settings -> Captions goal
    if (s.captionsOn) {
      return {
        status: 'complete',
        message: zh
          ? '字幕已经开启，无需再操作。'
          : 'Captions are already turned on. Walkthrough complete.',
        evidence: 'Captions toggle and live caption preview are visibly On.',
      }
    }
    if (s.view !== 'player') {
      return {
        status: 'paused',
        reason: 'wrong_panel',
        message: zh
          ? '当前在无关面板，找不到「设置」或「字幕」，请返回播放器后点击继续引导。'
          : 'Settings and Captions are hidden on this panel. Return to Player and click Resume guide.',
      }
    }
    if (!s.settingsOpen) {
      return {
        status: 'step',
        stepNumber: 1,
        totalSteps: 2,
        stepKey: 'open-settings',
        instruction: zh ? '请点击右上角的「设置」按钮' : 'Click Settings to open the settings panel.',
        expectedVisibleState: zh ? '设置面板已打开，并可见「字幕」开关' : 'Settings panel is visibly open and shows Captions.',
        highlight: {
          name: 'mark',
          ...s.settingsRect,
          shape: 'box',
          color: 'blue',
          label: zh ? '设置' : 'Settings',
        },
      }
    }
    return {
      status: 'step',
      stepNumber: 2,
      ...(context.currentStep?.stepKey === 'open-settings' && {
        verifiedStep: 'open-settings',
        stepEvidence: 'The Settings panel is open.',
      }),
      totalSteps: 2,
      stepKey: 'toggle-captions',
      instruction: zh ? '请点击「字幕」开关将其开启' : 'Turn on the Captions toggle.',
      expectedVisibleState: zh ? '「字幕」开关显示为已开启，且画面出现字幕提示' : 'Captions toggle is visibly On.',
      highlight: {
        name: 'mark',
        ...s.captionsRect,
        shape: 'box',
        color: 'blue',
        label: zh ? '开启字幕' : 'Captions',
      },
    }
  }
  return { world, observeState, inspectWorld }
}

function makeWalkthroughSession({ world, observeState, inspectWorld, backoffMs = [5, 10, 20, 40], maxIdlePolls = 30, maxVerifyCallsPerStep = 10, onSleep, customObserve, customInspect } = {}) {
  const states = []
  const overlays = []
  const sleepCalls = []
  const inputCalls = []
  const planCalls = []

  const engine = new GuidedWalkthrough({
    observe: customObserve ?? (async (signal) => {
      signal.throwIfAborted()
      return observeState()
    }),
    inspect: customInspect ?? (async (context, obs, signal) => {
      signal.throwIfAborted()
      return inspectWorld(context, obs)
    }),
    overlay: (a) => overlays.push(a),
    backoffMs,
    maxIdlePolls,
    maxVerifyCallsPerStep,
    sleep: async (ms, signal) => {
      sleepCalls.push(ms)
      if (onSleep) await onSleep(ms, signal, sleepCalls.length)
      else await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        const timer = setTimeout(resolve, ms)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        }, { once: true })
      })
    },
  })

  const host = {
    walkthrough: {
      shouldStart: (text, cfg) => Boolean(cfg?.guide && isWalkthroughRequest(text)),
      parseRevision: (text) => parseWalkthroughRevision(text),
      isPause: (text) => isWalkthroughPauseCommand(text),
      cancel: (reason) => engine.cancel(reason),
      run: (opts) => engine.run(opts),
    },
    async plan(task, signal) {
      planCalls.push(task.goal)
      signal.throwIfAborted()
      return [
        { name: 'mark', x: 760, y: 80, width: 110, height: 52, shape: 'box', color: 'blue', label: 'Settings' },
        { name: 'done', text: '已标注设置' },
      ]
    },
    async perform(a) {
      if (!['mark', 'arrow', 'draw', 'clear', 'wait', 'movePanel', 'done'].includes(a.name)) {
        inputCalls.push(a)
        throw Error('Unexpected synthetic input: ' + a.name)
      }
      overlays.push(a)
    },
  }

  const session = new Session(host, (s) => states.push(structuredClone(s)))
  session.config = { ...defaults, desktop: true, mode: 'vision', guide: true }
  return { session, engine, host, states, overlays, sleepCalls, inputCalls, planCalls }
}

test('intent classification detects EN/ZH walkthroughs and preserves single-step guide requests', async () => {
  for (const text of [
    'Show me how to turn on captions. Let me do the clicking.',
    'Walk me through turning on captions',
    'Guide me step by step to enable captions',
    'Teach me how to turn on subtitles',
    'How do I turn on captions?',
    '教我怎么开启字幕，我自己来点',
    '一步一步教我打开字幕',
    '逐步引导我开启字幕',
    '带我开启字幕',
    '怎么开启字幕',
    '如何打开字幕',
  ]) {
    assert.equal(isWalkthroughRequest(text), true, 'expected walkthrough: ' + text)
  }

  for (const text of [
    'Show me Settings',
    'Show me the Settings button',
    'Circle Settings',
    'Mark Settings',
    'Highlight Favorite',
    'Point to Settings',
    '圈出设置',
    '圈出收藏按钮',
    '指出设置',
    '标出字幕按钮',
    'use sunset',
    '把配色换成日落',
    'stop',
    'pause',
    'resume',
    '停止',
    '暂停',
    '继续',
  ]) {
    assert.equal(isWalkthroughRequest(text), false, 'expected single-step/non-walkthrough: ' + text)
  }

  // Revision parsing in EN & ZH.
  assert.equal(parseWalkthroughRevision('改口：开启高对比度'), '开启高对比度')
  assert.equal(parseWalkthroughRevision('改为开启高对比度'), '开启高对比度')
  assert.equal(parseWalkthroughRevision('Revise: turn on High Contrast'), 'turn on High Contrast')
  assert.equal(parseWalkthroughRevision('Actually, show me how to enable High Contrast'), 'show me how to enable High Contrast')
  assert.equal(parseWalkthroughRevision('Turn on High Contrast instead'), 'Turn on High Contrast')

  // Single-step request in Session(guide: true) must NOT start a multi-step walkthrough.
  const fx = makeFixtureWorld()
  const { session, states, overlays, planCalls, inputCalls } = makeWalkthroughSession(fx)
  await session.submit('Show me Settings')
  assert.deepEqual(planCalls, ['Show me Settings'])
  assert.equal(states.at(-1).phase, 'done')
  assert.equal(states.at(-1).walkthrough, undefined)
  assert.equal(overlays.filter((a) => a.name === 'mark').length, 1)
  assert.equal(inputCalls.length, 0)

  // Chinese single-step request also stays single-step.
  await session.submit('圈出设置')
  assert.equal(planCalls.length, 2)
  assert.deepEqual(overlays.map((a) => a.name), ['mark', 'mark'])
  assert.equal(states.at(-1).phase, 'done')
  assert.equal(states.at(-1).walkthrough, undefined)

  // Non-walkthrough operate command in local guide mode still rejects cleanly.
  const localSession = new Session(
    {
      walkthrough: {
        shouldStart: (text, cfg) => Boolean(cfg?.guide && isWalkthroughRequest(text)),
        parseRevision: parseWalkthroughRevision,
        isPause: isWalkthroughPauseCommand,
      },
      anchors: () => ({ dusk: { x: 200, y: 200, width: 80, height: 40 } }),
      perform: async () => assert.fail('must not perform in guide mode'),
    },
    (s) => states.push(s),
  )
  localSession.config = { ...defaults, desktop: false, mode: 'local', guide: true }
  await localSession.submit('use sunset')
  assert.equal(states.at(-1).phase, 'error')
  assert.match(states.at(-1).text, /仅标注模式/)
})

test('AC1: delayed click keeps Step 2 hidden until Settings opens, then confirms only when Captions is visibly On', async () => {
  const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
  let tick = 0
  const seenInstructionsAtTick = []

  const { session, states, overlays, inputCalls } = makeWalkthroughSession({
    ...fx,
    onSleep: async (_ms, signal) => {
      signal.throwIfAborted()
      tick++
      const latest = states.at(-1)
      seenInstructionsAtTick.push({ tick, text: latest?.text, stepKey: latest?.walkthrough?.stepKey })
      // User delays clicking Settings for 3 polls (moving mouse on poll 2 shouldn't advance!).
      if (tick === 2) {
        fx.world.cursorX = 760
        fx.world.cursorY = 80
      }
      if (tick === 4) {
        // User finally clicks Settings -> Settings panel opens, Captions is still OFF.
        fx.world.settingsOpen = true
      }
      if (tick === 7) {
        // User clicks Captions toggle -> Captions becomes visibly ON!
        fx.world.captionsOn = true
      }
    },
  })

  await session.submit('Show me how to turn on captions. Let me do the clicking.')

  // During ticks 1..4 (before Settings opened), Step 2 ("Captions") was NEVER shown!
  for (const entry of seenInstructionsAtTick.slice(0, 4)) {
    assert.equal(entry.stepKey, 'open-settings')
    assert.doesNotMatch(entry.text, /caption/i)
  }
  // During ticks 5..7 (after Settings opened, before Captions turned On), Step 2 was active and NOT complete!
  assert.equal(seenInstructionsAtTick[4].stepKey, 'toggle-captions')
  assert.match(seenInstructionsAtTick[4].text, /caption/i)
  assert.equal(seenInstructionsAtTick[6].stepKey, 'toggle-captions')

  // Final state: completed only after Captions became visibly ON, old highlights cleared, 0 synthetic inputs.
  const final = states.at(-1)
  assert.equal(final.phase, 'done')
  assert.equal(final.walkthrough?.status, 'complete')
  assert.equal(final.walkthrough?.completedSteps, 2)
  assert.equal(overlays.at(-1)?.name, 'clear')
  assert.equal(inputCalls.length, 0)

  // Every active highlight was cleared before drawing the next one (never 2 simultaneous highlights).
  let visibleHighlights = 0
  for (const a of overlays) {
    if (a.name === 'clear') visibleHighlights = 0
    else if (a.name === 'mark' || a.name === 'arrow') {
      visibleHighlights++
      assert.equal(visibleHighlights, 1, 'at most one highlight on screen at a time')
    }
  }
})

test('AC2a: Captions already enabled initially completes immediately without asking user to turn it off', async () => {
  const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: true })
  const { session, states, overlays, sleepCalls, inputCalls } = makeWalkthroughSession(fx)

  await session.submit('Show me how to turn on captions. Let me do the clicking.')

  const final = states.at(-1)
  assert.equal(final.phase, 'done')
  assert.equal(final.walkthrough?.status, 'complete')
  assert.equal(final.walkthrough?.alreadyComplete, true)
  assert.doesNotMatch(final.text, /turn off|disable|关闭/i)
  // No target highlight was ever drawn and no poll loop ran.
  assert.equal(overlays.filter((a) => a.name === 'mark').length, 0)
  assert.equal(sleepCalls.length, 0)
  assert.equal(inputCalls.length, 0)
})

test('AC2b: alternate path, wrong panel pause + fresh resume, relocated control, and unrelated background animation', async () => {
  // 1) Alternate equivalent path: Settings opened directly -> guides straight from Step 2 (Captions).
  {
    const fx = makeFixtureWorld({ settingsOpen: true, captionsOn: false })
    let polls = 0
    const { session, states } = makeWalkthroughSession({
      ...fx,
      onSleep: async () => {
        polls++
        if (polls === 2) fx.world.captionsOn = true
      },
    })
    await session.submit('Show me how to turn on captions. Let me do the clicking.')
    const guidingSteps = states.filter((s) => s.walkthrough?.status === 'guiding').map((s) => s.walkthrough.stepKey)
    assert.deepEqual(guidingSteps, ['toggle-captions'])
    assert.equal(states.at(-1).phase, 'done')
  }

  // 2) Wrong panel pauses and clears stale highlight; resume captures fresh frame and continues without skipping.
  {
    const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
    let observeCount = 0
    let polls = 0
    const { session, states, overlays } = makeWalkthroughSession({
      ...fx,
      customObserve: async (signal) => {
        signal.throwIfAborted()
        observeCount++
        return fx.observeState()
      },
      onSleep: async () => {
        polls++
        if (polls === 1) fx.world.view = 'help' // user navigated to wrong panel!
        if (polls === 2) fx.world.settingsOpen = true // after resume, user opens Settings
        if (polls === 3) fx.world.captionsOn = true // then enables Captions
      },
    })

    await session.submit('Show me how to turn on captions. Let me do the clicking.')
    assert.equal(states.at(-1).phase, 'paused')
    assert.equal(states.at(-1).walkthrough?.reason, 'wrong_panel')
    assert.equal(overlays.at(-1)?.name, 'clear', 'stale highlight cleared on wrong panel')

    const obsBeforeResume = observeCount
    fx.world.view = 'player' // user returns to main view
    await session.resume()
    assert(observeCount > obsBeforeResume, 'resume must capture a brand-new frame')
    assert.equal(states.at(-1).phase, 'done')
  }

  // 3) Relocated control redraws highlight at updated coordinates without advancing/skipping step.
  {
    const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
    let polls = 0
    const { session, states, overlays } = makeWalkthroughSession({
      ...fx,
      onSleep: async () => {
        polls++
        if (polls === 1) fx.world.shiftX = -90 // Settings button moves left!
        if (polls === 2) fx.world.settingsOpen = true
        if (polls === 3) fx.world.captionsOn = true
      },
    })
    await session.submit('Show me how to turn on captions. Let me do the clicking.')
    const settingsMarks = overlays.filter((a) => a.name === 'mark' && a.label === 'Settings')
    assert.equal(settingsMarks.length, 2)
    assert.equal(settingsMarks[0].x, 760)
    assert.equal(settingsMarks[1].x, 670)
    assert.equal(states.at(-1).phase, 'done')
  }

  // 4) Unrelated background animation never advances Step 1 and respects bounded backoff & verify budget.
  {
    const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
    let inspectCalls = 0
    const { session, states, sleepCalls } = makeWalkthroughSession({
      ...fx,
      backoffMs: [10, 20, 40, 80],
      maxVerifyCallsPerStep: 5,
      customInspect: async (context, obs, signal) => {
        signal.throwIfAborted()
        inspectCalls++
        return fx.inspectWorld(context, obs)
      },
      onSleep: async () => {
        // Continuous unrelated animation mutates frame hash on every poll!
        fx.world.animationTick++
      },
    })
    await session.submit('Show me how to turn on captions. Let me do the clicking.')
    // Must NEVER advance to Step 2 or complete; pauses cleanly at verify cap with bounded backoff!
    assert.equal(states.at(-1).phase, 'paused')
    assert.equal(states.at(-1).walkthrough?.reason, 'poll_budget')
    assert.equal(
      states.some((s) => s.walkthrough?.stepKey === 'toggle-captions'),
      false,
      'background animation must never advance to Step 2',
    )
    assert.deepEqual(sleepCalls, [10, 20, 40, 80, 80])
    assert.equal(inspectCalls, 6) // 1 initial assess + 5 bounded verify calls
  }
})

test('AC3: generationId fence discards late in-flight verification after revision, pause, stop, Esc, and scope change', async () => {
  // 1) In-flight verification + Revision ("改口"): late gen-1 response must NOT advance gen-2 or redraw old highlight!
  {
    const fx = makeFixtureWorld({ settingsOpen: true, captionsOn: false, contrastOn: false })
    const slowGen1 = deferred()
    let calls = 0
    let polls = 0
    const { session, engine, states, overlays } = makeWalkthroughSession({
      ...fx,
      customInspect: async (context, obs, signal) => {
        calls++
        if (calls === 1) {
          // Intentionally ignore AbortSignal to simulate a late-resolving network response!
          return slowGen1.promise
        }
        signal.throwIfAborted()
        return fx.inspectWorld(context, obs)
      },
      onSleep: async (_ms, signal) => {
        signal.throwIfAborted()
        polls++
        if (polls === 1) {
          // Resolve stale gen-1 response mid-gen-2 with a bogus "complete" + stale highlight!
          slowGen1.resolve({ status: 'complete', message: 'STALE GEN 1 COMPLETE' })
          await new Promise((r) => setTimeout(r, 10))
        }
        if (polls === 2) {
          fx.world.contrastOn = true
        }
      },
    })

    const run1 = session.submit('教我怎么开启字幕，我自己来点')
    // Wait until gen-1 is stuck in-flight inside inspect().
    await new Promise((r) => setTimeout(r, 15))
    const gen1 = engine.generationId

    // User revises goal mid-flight!
    const run2 = session.submit('改口：开启高对比度')
    assert(engine.generationId > gen1, 'revision must strictly increment generationId')

    await Promise.all([run1, run2])

    // Stale gen-1 message must NEVER appear in states!
    assert.equal(
      states.some((s) => String(s.text).includes('STALE GEN 1')),
      false,
    )
    // Revised walkthrough guided High Contrast and completed cleanly!
    assert.equal(
      states.some((s) => s.walkthrough?.stepKey === 'toggle-contrast'),
      true,
    )
    assert.equal(states.at(-1).phase, 'done')
    assert.match(states.at(-1).text, /高对比度/)
    assert.equal(overlays.filter((a) => a.label === '开启字幕').length, 0)
  }

  // 2) In-flight verification + Stop / Esc / ScopeChange: late response causes 0 redraws and 0 extra captures!
  for (const stopper of ['stop', 'escape', 'scopeChange']) {
    const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
    const slowInspect = deferred()
    let observeCount = 0
    const { session, engine, states, overlays } = makeWalkthroughSession({
      ...fx,
      customObserve: async (signal) => {
        signal.throwIfAborted()
        observeCount++
        return fx.observeState()
      },
      customInspect: async () => slowInspect.promise, // ignores AbortSignal
    })

    const run = session.submit('Show me how to turn on captions. Let me do the clicking.')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(observeCount, 1)

    if (stopper === 'stop') session.stop()
    else if (stopper === 'escape') session.escape(1000)
    else {
      engine.scopeChange('region-changed')
      session.stop('切换共享区域')
    }

    const overlaysAfterStop = overlays.length
    const statesAfterStop = states.length
    const observesAfterStop = observeCount

    // Now resolve the stale in-flight verification LATE with a highlight!
    slowInspect.resolve({
      status: 'step',
      stepKey: 'open-settings',
      instruction: 'STALE HIGHLIGHT AFTER STOP',
      expectedVisibleState: 'Settings opens',
      highlight: { name: 'mark', x: 760, y: 80, width: 110, height: 52, shape: 'box', color: 'blue', label: 'STALE' },
    })
    await run
    await new Promise((r) => setTimeout(r, 25))

    assert.equal(overlays.length, overlaysAfterStop, `${stopper}: late response must not redraw overlay`)
    assert.equal(states.length, statesAfterStop, `${stopper}: late response must not emit state`)
    assert.equal(observeCount, observesAfterStop, `${stopper}: late response must not schedule another capture`)
  }
})

test('AC4: zero synthetic input even when planner proposes click/key, authorized region+mask capture, and zero Accessibility permission', async () => {
  // 1) Misbehaving planner proposes click and key -> inspectWalkthroughScreen & sanitizeWalkthroughProposal block all OS inputs!
  const clickProposal = await inspectWalkthroughScreen(
    async (task) => {
      assert.equal(task.config.guide, true)
      assert.match(plannerInstructions(task), /Never output click/)
      assert.match(requestText(task), /Guide only walkthrough/)
      return [{ name: 'click', x: 760, y: 80, expectedEffect: 'Settings panel opens', note: 'Settings panel opens' }]
    },
    { goal: 'Show me how to turn on captions', config: { desktop: true, guide: true }, walkthrough: { phase: 'assess', language: 'en' } },
    { frame: 'data:image/jpeg;base64,abc', state: {} },
    new AbortController().signal,
  )
  assert.equal(clickProposal.status, 'step')
  assert.equal(clickProposal.highlight.name, 'mark')
  assert.equal(clickProposal.highlight.x, 760)
  assert.equal(clickProposal.highlight.y, 80)
  assert.equal(clickProposal.sanitizedFromInput, true)
  assert.equal(clickProposal.blockedInputAction, 'click')

  const keyProposal = sanitizeWalkthroughProposal([{ name: 'key', key: 'enter' }], { language: 'en' })
  assert.equal(keyProposal.status, 'paused')
  assert.equal(keyProposal.blockedInput, true)
  assert.equal(keyProposal.blockedInputAction, 'key')
  assert.match(keyProposal.message, /Press enter yourself/)

  // 2) Guide-only Control on macOS NEVER requests Accessibility permission and rejects all input actions!
  let accessibilityChecks = 0
  const display = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 } }
  const panelBounds = { x: 600, y: 10, width: 300, height: 100 }
  const platform = {
    screen: {
      getPrimaryDisplay: () => display,
      getAllDisplays: () => [display],
    },
    powerMonitor: { getSystemIdleState: () => 'active' },
    systemPreferences: {
      isTrustedAccessibilityClient() {
        accessibilityChecks++
        return false
      },
    },
  }
  const panel = {
    getBounds: () => panelBounds,
    isFocused: () => false,
    isDestroyed: () => false,
    setPosition() {},
  }
  // The fixture owns both lock signals, even when the host Mac is locked.
  let locked = false
  const control = new Control(
    platform,
    panel,
    {
      displayId: 1,
      region: { x: 100, y: 50, width: 800, height: 600, displayId: 1, scale: 1, screenWidth: 1000, screenHeight: 800 },
      guide: true,
      overlay() {},
      escape() {},
      user() {},
      fault() {},
    },
    (host, screen) => createGuideOnlyDriver(host, screen, { os: 'darwin', screenLocked: () => locked }),
    'darwin',
  )
  try {
    assert.equal(accessibilityChecks, 0, 'Guide-only mode must NEVER request Accessibility permission')
    assert.equal(control.capabilities.mode, 'guide-only')
    assert.equal(control.capabilities.pointerInject, false)
    assert.equal(control.capabilities.keyboardInject, false)
    await assert.rejects(
      control.perform({ name: 'click', x: 500, y: 500 }, { guide: true }),
      /仅标注模式不能控制鼠标和键盘/,
    )
    await assert.rejects(
      control.perform({ name: 'key', key: 'enter' }, { guide: true }),
      /仅标注模式不能控制鼠标和键盘/,
    )
    assert.equal(shouldTakeOver({ phase: 'running', guide: true, changedFocus: true }), false)

    // 3) Verify authorized region crop + panel mask + overlay/pointer hiding in snapshotWithMeta!
    let overlayHiddenDuringCapture = false
    let pointerCleared = 0
    let overlayHidden = false
    const overlayGuard = createOverlayCaptureGuard({
      isAlive: () => true,
      clearPointer: () => pointerCleared++,
      hideWindow: () => {
        overlayHidden = true
      },
      restoreWindow: () => {
        overlayHidden = false
      },
      settleMs: 1,
      clearGraceMs: 1,
    })
    overlayGuard.noteMark({ name: 'mark', x: 500, y: 500, width: 100, height: 60 })
    overlayGuard.noteMark({ name: 'pointer', state: 'aim', x: 500, y: 500, preview: true })

    // Create a fake 1000x800 BGRA thumbnail image where every pixel is solid blue (255, 0, 0, 255).
    const makeImage = (buf, width, height) => ({
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      crop({ x, y, width: cw, height: ch }) {
        const out = Buffer.alloc(cw * ch * 4)
        for (let row = 0; row < ch; row++) {
          const srcOffset = ((y + row) * width + x) * 4
          buf.copy(out, row * cw * 4, srcOffset, srcOffset + cw * 4)
        }
        return makeImage(out, cw, ch)
      },
      resize({ width: rw, height: rh }) {
        return makeImage(Buffer.alloc(rw * rh * 4, 200), rw, rh)
      },
      toBitmap: () => Buffer.from(buf),
      toJPEG: () => Buffer.from(buf),
    })
    const fullBuf = Buffer.alloc(1000 * 800 * 4)
    for (let i = 0; i < fullBuf.length; i += 4) {
      fullBuf[i] = 255
      fullBuf[i + 1] = 10
      fullBuf[i + 2] = 10
      fullBuf[i + 3] = 255
    }
    let capturedMaskedBitmap = null
    const capturePlatform = {
      ...platform,
      nativeImage: {
        createFromBitmap(pixels, { width, height }) {
          capturedMaskedBitmap = { pixels: Buffer.from(pixels), width, height }
          return makeImage(pixels, width, height)
        },
      },
      desktopCapturer: {
        async getSources() {
          overlayHiddenDuringCapture = overlayHidden
          return [{ display_id: '1', thumbnail: makeImage(fullBuf, 1000, 800) }]
        },
      },
    }

    const region = { x: 100, y: 50, width: 800, height: 600, displayId: 1, scale: 1, screenWidth: 1000, screenHeight: 800 }
    const snap = await snapshotWithMeta(
      capturePlatform,
      control,
      panel,
      region,
      new AbortController().signal,
      true,
      { overlay: overlayGuard },
    )
    assert.equal(overlayHiddenDuringCapture, true, 'overlay must be hidden during screenshot capture')
    assert.equal(overlayHidden, false, 'overlay must be restored after capture')
    assert(pointerCleared >= 1, 'virtual pointer must be cleared before capture')
    assert.deepEqual(snap.area, { x: 100, y: 50, width: 800, height: 600 })
    assert.equal(capturedMaskedBitmap.width, 800)
    assert.equal(capturedMaskedBitmap.height, 600)
    // Panel overlaps region at x: 600..900 (region-local 500..800), y: 50..110 (region-local 0..60).
    // Check a pixel inside the panel overlap is masked to panel color [239, 233, 228, 255]:
    const maskedOffset = (20 * 800 + 600) * 4
    assert.deepEqual(
      [...capturedMaskedBitmap.pixels.subarray(maskedOffset, maskedOffset + 4)],
      [239, 233, 228, 255],
      'panel overlap must be masked inside captured region',
    )
    // Check a pixel outside the panel overlap keeps original content color [255, 10, 10, 255]:
    const unmaskedOffset = (300 * 800 + 100) * 4
    assert.deepEqual(
      [...capturedMaskedBitmap.pixels.subarray(unmaskedOffset, unmaskedOffset + 4)],
      [255, 10, 10, 255],
    )
    locked = true
    assert.throws(() => control.assertUnlocked(), /屏幕已锁定/)
  } finally {
    control.close()
  }
})

test('AC5: Chinese multi-step walkthrough runs end-to-end and Settings->Captions fixture respects CSP', async () => {
  const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
  let polls = 0
  const { session, states, overlays, inputCalls } = makeWalkthroughSession({
    ...fx,
    onSleep: async () => {
      polls++
      if (polls === 2) fx.world.settingsOpen = true
      if (polls === 4) fx.world.captionsOn = true
    },
  })

  await session.submit('教我怎么开启字幕，我自己来点')
  const stepTexts = states.filter((s) => s.walkthrough?.status === 'guiding').map((s) => s.text)
  assert.equal(stepTexts.length, 2)
  assert.match(stepTexts[0], /设置/)
  assert.doesNotMatch(stepTexts[0], /字幕/)
  assert.match(stepTexts[1], /字幕/)
  assert.equal(states.at(-1).phase, 'done')
  assert.match(states.at(-1).text, /字幕/)
  assert.equal(overlays.at(-1)?.name, 'clear')
  assert.equal(inputCalls.length, 0)

  // Verify local Settings -> Captions fixture files exist and obey CSP (external script only).
  const html = await readFile(new URL('../tools/fixtures/captions-walkthrough.html', import.meta.url), 'utf8')
  const js = await readFile(new URL('../tools/fixtures/captions-walkthrough.js', import.meta.url), 'utf8')
  assert.match(html, /Content-Security-Policy/)
  assert.match(html, /id="settingsBtn"/)
  assert.match(html, /id="captionsToggle"/)
  assert.match(html, /src="\.\/captions-walkthrough\.js"/)
  assert.match(js, /window\.__walkthroughFixture/)
})

test('regression: Case-2 real-LLM mark.label drift on animated background never falsely advances and respects maxTotalVerifyCalls', async () => {
  assert.match(walkthroughInstructions, /walkthrough\.currentStep\.instruction verbatim as mark\.label/)

  // 1) Same target geometry with drifting mark.label wording across animated frames -> stays on Step 1 and hits maxVerifyCallsPerStep.
  {
    const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
    const driftingLabels = [
      'Click Settings',
      'Tap the Settings button',
      'Open Settings panel',
      'Select Settings in the top bar',
      'Press Settings icon',
    ]
    let inspectCalls = 0
    const overlays = []
    const states = []
    const engine = new GuidedWalkthrough({
      backoffMs: [5, 10, 20],
      maxIdlePolls: 20,
      maxVerifyCallsPerStep: 4,
      maxTotalVerifyCalls: 20,
      observe: async (signal) => {
        signal.throwIfAborted()
        return fx.observeState()
      },
      inspect: async (context, obs, signal) => {
        const idx = inspectCalls++
        const label = driftingLabels[idx % driftingLabels.length]
        return inspectWalkthroughScreen(
          async () => [
            {
              name: 'mark',
              x: 760 + (idx % 2), // within 12px geometry tolerance
              y: 80,
              width: 110,
              height: 52,
              shape: 'box',
              color: 'blue',
              label,
              note: 'Settings panel opens',
            },
          ],
          { goal: context.goal, config: { desktop: true, guide: true }, walkthrough: context },
          obs,
          signal,
        )
      },
      overlay: (a) => overlays.push(a),
      sleep: async () => {
        fx.world.animationTick++
      },
    })

    const result = await engine.run({
      goal: 'Show me how to turn on captions. Let me do the clicking.',
      update: (phase, text, extra) => states.push({ phase, text, ...extra }),
    })
    assert.equal(result.status, 'paused')
    assert.equal(result.reason, 'poll_budget')
    assert.equal(result.completedSteps.length, 0, 'drifting mark.label at same spot must not append completedSteps')
    assert.equal(inspectCalls, 5, '1 initial assess + 4 bounded verify calls')
    assert.equal(
      overlays.filter((a) => a.name === 'mark').length,
      1,
      'must not redraw or flicker highlight on label drift at same spot',
    )
    assert.equal(states.filter((s) => s.walkthrough?.status === 'guiding').length, 1)
  }

  // 2) Pathological oscillating Case-2 LLM bouncing between two distinct coordinates/labels -> capped by hard maxTotalVerifyCalls!
  {
    const fx = makeFixtureWorld({ settingsOpen: false, captionsOn: false })
    let inspectCalls = 0
    const engine = new GuidedWalkthrough({
      backoffMs: [5, 10],
      maxIdlePolls: 50,
      maxVerifyCallsPerStep: 4,
      maxTotalVerifyCalls: 6,
      observe: async (signal) => {
        signal.throwIfAborted()
        return fx.observeState()
      },
      inspect: async (context, obs, signal) => {
        const idx = inspectCalls++
        const alt = idx % 2 === 0
        return inspectWalkthroughScreen(
          async () => [
            {
              name: 'mark',
              x: alt ? 200 : 800,
              y: alt ? 100 : 500,
              width: 110,
              height: 52,
              shape: 'box',
              color: 'blue',
              label: alt ? 'Step A' : 'Step B',
              note: 'Visible change',
              verifiedStep: context.currentStep?.stepKey,
              stepEvidence: 'The previous panel is visibly open.',
            },
          ],
          { goal: context.goal, config: { desktop: true, guide: true }, walkthrough: context },
          obs,
          signal,
        )
      },
      overlay() {},
      sleep: async () => {
        fx.world.animationTick++
      },
    })

    const result = await engine.run({
      goal: 'Show me how to turn on captions. Let me do the clicking.',
      update() {},
    })
    assert.equal(result.status, 'paused')
    assert.equal(result.reason, 'poll_budget')
    assert.equal(inspectCalls, 7, '1 initial assess + exactly 6 total verify calls')
  }
})

test('regression: valen slot falls back to single-step guide and textPlan supports walkthroughInstructions', async () => {
  // 1) valen exclusion in desktop/main.mjs wiring + Session fallback.
  const mainSrc = await readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8')
  assert.match(mainSrc, /cfg\.modelSlot === 'valen'/)
  assert.doesNotMatch(mainSrc, /cancel\(\)\s*\{\s*walkthroughEngine\.cancel/)

  let walkthroughRuns = 0
  const plannedGoals = []
  const states = []
  const session = new Session(
    {
      walkthrough: {
        shouldStart: (text, cfg) =>
          Boolean(cfg?.guide && !(cfg.mode === 'vision' && cfg.modelSlot === 'valen') && isWalkthroughRequest(text)),
        parseRevision: parseWalkthroughRevision,
        isPause: isWalkthroughPauseCommand,
        run: async () => {
          walkthroughRuns++
          return { status: 'complete', message: 'unexpected' }
        },
      },
      async plan(task) {
        plannedGoals.push(task.goal)
        return [
          { name: 'mark', x: 760, y: 80, width: 110, height: 52, shape: 'box', color: 'blue', label: 'Settings' },
          { name: 'done', text: '已标注设置' },
        ]
      },
      async perform() {},
    },
    (s) => states.push(s),
  )
  session.config = { ...defaults, desktop: true, mode: 'vision', modelSlot: 'valen', guide: true }
  await session.submit('Show me how to turn on captions. Let me do the clicking.')
  assert.equal(walkthroughRuns, 0, 'valen slot must not enter multi-step walkthrough')
  assert.equal(plannedGoals.length, 1)
  assert.equal(typeof plannedGoals[0], 'string')
  assert.equal(states.at(-1).phase, 'done')

  // 2) textPlan wires walkthroughInstructions and resolves OCR mark + complete: done cleanly.
  const sentBodies = []
  const fakeProvider = { token: 'test-key', model: 'deepseek-chat', responses: 'https://api.example.invalid/v1/responses' }
  const ocrLabels = [{ text: 'Settings', x: 760, y: 80, width: 90, height: 32 }]

  const stepActions = await textPlan(
    fakeProvider,
    {
      goal: 'Show me how to turn on captions',
      config: { desktop: true, mode: 'vision', guide: true },
      history: [],
      memory: [],
      rounds: 1,
      walkthrough: { phase: 'assess', language: 'en', currentStep: null, completedSteps: [] },
    },
    ocrLabels,
    new AbortController().signal,
    async (_url, init) => {
      sentBodies.push(JSON.parse(init.body))
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                actions: [{ name: 'mark', target: 't0', label: 'Click Settings', note: 'Settings panel opens' }],
              }),
            },
          },
        ],
      })
    },
  )
  assert.match(sentBodies[0].messages[0].content, /Read only\. Guide the user one step at a time/)
  const stepDecision = sanitizeWalkthroughProposal(stepActions, { language: 'en' })
  assert.equal(stepDecision.status, 'step')
  assert.equal(stepDecision.highlight.x, 760)
  assert.equal(stepDecision.highlight.y, 80)

  const verifiedActions = await textPlan(
    fakeProvider,
    {
      goal: guideGoal,
      config: { desktop: true, guide: true },
      history: [], memory: [], rounds: 1,
      walkthrough: { phase: 'verify', language: 'en', currentStep: stepDecision, completedSteps: [] },
    },
    [{ text: 'Captions', x: 760, y: 80, width: 90, height: 32 }],
    new AbortController().signal,
    async (_url, init) => {
      assert.match(JSON.parse(init.body).messages[0].content, /verifiedStep.*stepEvidence/)
      const actions = [{ ...captionsMark, target: 't0', ...settingsProof }]
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ actions }) } }] })
    },
  )
  const verified = sanitizeWalkthroughProposal(verifiedActions, { currentStep: stepDecision })
  assert.equal(verified.stepEvidence, settingsProof.stepEvidence)
  assert.equal(verified.highlight.stepEvidence, undefined)

  const completeActions = await textPlan(
    fakeProvider,
    {
      goal: 'Show me how to turn on captions',
      config: { desktop: true, mode: 'vision', guide: true },
      history: [],
      memory: [],
      rounds: 1,
      walkthrough: { phase: 'verify', language: 'en', currentStep: { instruction: 'Turn on Captions' }, completedSteps: [] },
    },
    [{ text: 'Captions: On', x: 300, y: 400, width: 120, height: 28 }],
    new AbortController().signal,
    async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify({ actions: [{ name: 'done', text: 'complete: Captions are now on.' }] }) },
          },
        ],
      }),
  )
  const doneDecision = sanitizeWalkthroughProposal(completeActions, { language: 'en' })
  assert.equal(doneDecision.status, 'complete')
  assert.match(doneDecision.message, /Captions are now on/)
})

const guideGoal = 'Show me how to turn on captions'
const settingsMark = { name: 'mark', x: 760, y: 80, label: 'Click Settings', note: 'Settings opens' }
const captionsMark = { ...settingsMark, label: 'Enable captions', note: 'Captions on' }
const settingsProof = { verifiedStep: 'click settings', stepEvidence: 'Settings panel is visible' }

function nativeSteps(steps) {
  return (context, obs, signal) => inspectWalkthroughScreen(
    async () => parseResult(JSON.stringify({ actions: [steps.shift()] })),
    { goal: context.goal, config: { guide: true }, walkthrough: context },
    obs,
    signal,
  )
}

test('moving and renaming a control cannot verify it, but a verified next step may occupy the same spot', async () => {
  const fx = makeFixtureWorld()
  const { session, states, overlays } = makeWalkthroughSession({
    ...fx,
    customInspect: nativeSteps([
      settingsMark,
      { ...settingsMark, x: 550, label: 'Open Settings' },
      { ...captionsMark, x: 550, ...settingsProof },
      { name: 'done', text: 'complete: Captions are on' },
    ]),
    onSleep: () => { fx.world.animationTick++ },
  })
  await session.submit(guideGoal)
  const guiding = states.filter((s) => s.phase === 'running')
  assert.deepEqual(guiding.map((s) => [s.walkthrough.stepNumber, s.text]), [
    [1, 'Click Settings'], [1, 'Click Settings'], [2, 'Enable captions'],
  ])
  assert.deepEqual(overlays.filter((a) => a.name === 'mark').map((a) => a.x), [760, 550, 550])
  assert.equal(session.state.walkthrough.completedSteps, 2)
})

test('an unverified or mismatched new target pauses without showing it', async () => {
  for (const proof of [{}, { verifiedStep: 'click settings' }, { ...settingsProof, verifiedStep: 'wrong step' }]) {
    const fx = makeFixtureWorld()
    const { session, overlays } = makeWalkthroughSession({
      ...fx,
      customInspect: nativeSteps([settingsMark, { ...captionsMark, x: 320, ...proof }]),
      onSleep: () => { fx.world.animationTick++ },
    })
    await session.submit(guideGoal)
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(session.task.completedSteps, [])
    assert.deepEqual(overlays.filter((a) => a.name === 'mark').map((a) => a.label), ['Click Settings'])
  }
})

test('a moved arrow tip or changed stroke refreshes the highlight without advancing', async () => {
  for (const shape of ['arrow', 'draw']) {
    const fx = makeFixtureWorld()
    const highlight = (x) => shape === 'arrow'
      ? { ...settingsMark, name: 'arrow', x2: x, y2: 150 }
      : { name: 'draw', label: settingsMark.label, note: settingsMark.note, points: [[100, 80], [x, 150]] }
    const { session, overlays } = makeWalkthroughSession({
      ...fx,
      maxVerifyCallsPerStep: 1,
      customInspect: nativeSteps([highlight(710), highlight(355)]),
      onSleep: () => { fx.world.animationTick++ },
    })
    await session.submit(guideGoal)
    assert.deepEqual(overlays.filter((a) => a.name === shape).map((a) => a.x2 ?? a.points.at(-1)[0]), [710, 355])
    assert.deepEqual(session.task.completedSteps, [])
  }
})

test('manual and spoken pause keep verified history and numbering on a fresh resume', async () => {
  for (const voice of [false, true]) {
    const fx = makeFixtureWorld()
    const reached = deferred()
    let resumed
    const inspect = nativeSteps([settingsMark, { ...captionsMark, ...settingsProof }, captionsMark,
      { name: 'done', text: 'complete: Captions on' }])
    const { session, states } = makeWalkthroughSession({
      ...fx,
      customInspect(context, obs, signal) {
        if (context.phase === 'resume') resumed = context
        return inspect(context, obs, signal)
      },
      async onSleep(ms, signal, tick) {
        fx.world.animationTick++
        if (tick === 2) {
          reached.resolve()
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        }
      },
    })
    const task = session.submit(guideGoal)
    await reached.promise
    assert.equal(session.state.walkthrough.stepNumber, 2)
    if (voice) await session.submit('pause', { voice: true })
    else session.takeOver()
    await task
    assert.equal(session.state.phase, 'paused')
    await session.resume()
    assert.deepEqual(resumed.completedSteps.map((s) => s.stepKey), ['click settings'])
    assert.equal(resumed.completedSteps[0].evidence, settingsProof.stepEvidence)
    assert.deepEqual(states.filter((s) => s.phase === 'running').map((s) => s.walkthrough.stepNumber), [1, 2, 2])
    assert.equal(session.state.walkthrough.completedSteps, 2)
  }
})

test('normal desktop commands preserve earlier annotations and never cancel a non-existent guide', async () => {
  const { session, overlays, host } = makeWalkthroughSession(makeFixtureWorld())
  Object.assign(session.config, { mode: 'local', guide: false })
  host.walkthrough.cancel = () => assert.fail('no walkthrough to cancel')
  await session.submit('圈出 300,300 A')
  await session.submit('圈出 500,500 B')
  assert.deepEqual(overlays.map((a) => a.name), ['mark', 'mark'])
})

test('guide Escape stops pending inspection and releases only a shortcut it owns', async () => {
  const pending = deferred()
  const entered = deferred()
  const { session, overlays } = makeWalkthroughSession({
    ...makeFixtureWorld(),
    customInspect: () => { entered.resolve(); return pending.promise },
  })
  const keys = new Map()
  const bind = createGuideEscape({
    register(key, handler) {
      if (keys.has(key)) return false
      keys.set(key, handler)
      return true
    },
    unregister: (key) => keys.delete(key),
  }, () => session.escape(1000))
  session.publish = (state) => bind(state.walkthrough?.active && !state.walkthrough.paused)
  const run = session.submit(guideGoal)
  await entered.promise
  const press = keys.get('Escape')
  press()
  assert.equal(session.state.phase, 'idle')
  assert.equal(keys.size, 0)
  pending.resolve([settingsMark])
  await run
  assert.equal(overlays.some((a) => a.name === 'mark'), false)
  keys.set('Escape', 'reserved')
  assert.equal(bind(true), false)
  bind(false)
  assert.equal(keys.get('Escape'), 'reserved')
})

test('an independent AbortError from inspection leaves no running task or stale highlight', async () => {
  const fx = makeFixtureWorld()
  const { session, overlays } = makeWalkthroughSession({
    ...fx,
    customInspect(context) {
      if (context.phase === 'verify') throw new DOMException('Capture interrupted', 'AbortError')
      return [settingsMark]
    },
    onSleep: () => { fx.world.animationTick++ },
  })
  await session.submit(guideGoal)
  assert.equal(session.state.phase, 'error')
  assert.equal(session.controller, null)
  assert.equal(overlays.at(-1).name, 'clear')
})

test('a background query containing how-to instructions cannot start or revise a foreground guide', async () => {
  const { session, host } = makeWalkthroughSession(makeFixtureWorld())
  let runs = 0
  host.walkthrough.run = async () => { runs++; return { status: 'paused' } }
  const query = 'background search docs.example.com for how to enable captions'
  await session.submit(query)
  assert.equal(session.state.backgroundBrowser.fallbackPrevented, true)
  assert.equal(runs, 0)
  await session.submit(guideGoal)
  assert.equal(runs, 1)
  session.config.backgroundBrowser = true
  host.backgroundSearch = () => assert.fail('requires approval')
  const revision = session.submit('Actually, ' + query, { voice: true })
  assert.equal(session.state.phase, 'review')
  assert.equal(session.state.backgroundApproval.domain, 'docs.example.com')
  assert.equal(runs, 1)
  session.review(session.state.id, false)
  await revision
})

test('walkthroughInstructions specifies 0..1000 coordinates and practiceCanvasControls target IDs', () => {
  assert.match(walkthroughInstructions, /0\.\.1000/)
  assert.match(walkthroughInstructions, /practiceCanvasControls/)
})

test('sanitizeWalkthroughProposal normalizes case and whitespace when matching verifiedStep', () => {
  const currentStep = {
    stepKey: 'open settings.',
    instruction: 'Open Settings.',
    expectedVisibleState: 'The Settings panel is visible.',
  }
  const fromStructured = sanitizeWalkthroughProposal(
    {
      status: 'step',
      stepKey: 'Toggle-Captions',
      verifiedStep: '  Open   Settings. ',
      stepEvidence: 'Settings panel is now open.',
      instruction: 'Click Captions',
      expectedVisibleState: 'Captions are on.',
      highlight: { name: 'mark', x: 500, y: 400, width: 120, height: 60, shape: 'box', color: 'blue', label: 'Click Captions' },
    },
    { language: 'en', currentStep },
  )
  assert.equal(fromStructured.verifiedStep, 'open settings.')
  assert.equal(fromStructured.stepEvidence, 'Settings panel is now open.')
  assert.equal(fromStructured.stepKey, 'toggle-captions')

  const fromActions = sanitizeWalkthroughProposal(
    [
      {
        name: 'mark',
        x: 500,
        y: 400,
        width: 120,
        height: 60,
        shape: 'box',
        color: 'blue',
        label: 'Click Captions',
        note: 'Captions are on.',
        verifiedStep: 'OPEN SETTINGS.',
        stepEvidence: 'Settings panel appeared.',
      },
    ],
    { language: 'en', currentStep },
  )
  assert.equal(fromActions.verifiedStep, 'open settings.')
  assert.equal(fromActions.stepEvidence, 'Settings panel appeared.')

  // Mismatched verifiedStep still fails closed and strips verification metadata.
  const mismatch = sanitizeWalkthroughProposal(
    [
      {
        name: 'mark',
        x: 500,
        y: 400,
        width: 120,
        height: 60,
        shape: 'box',
        color: 'blue',
        label: 'Click Captions',
        verifiedStep: 'Different Step',
        stepEvidence: 'Unrelated change.',
      },
    ],
    { language: 'en', currentStep },
  )
  assert.equal(mismatch.verifiedStep, undefined)
  assert.equal(mismatch.stepEvidence, undefined)
})
