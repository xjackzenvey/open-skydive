import test from 'node:test'
import assert from 'node:assert/strict'
import { planLocal, parseControlNumberCommand } from '../src/local.mjs'
import { quickPlan } from '../src/fast.mjs'
import { Session } from '../src/session.mjs'
import { evaluateApproval } from '../src/safety-floor.mjs'
import { createAxContext, isAxClick } from '../src/actions.mjs'
import { createMacAxReader } from '../desktop/ax-macos.mjs'
import { makeFakeAxApi } from '../tools/ax-test-helpers.mjs'
import { createLocalAxAccess } from '../desktop/ax.mjs'
import { Control, createDryRunDriver } from '../desktop/control.mjs'
import { openMac } from '../desktop/macos.mjs'
import { openX11 } from '../desktop/x11.mjs'
import { readFileSync } from 'node:fs'
import {
  MAX_CONTROL_NUMBERS,
  createControlNumberController,
  selectControlNumberTargets,
  verifyHitIdentity,
} from '../desktop/control-numbers.mjs'
import { createOverlayCaptureGuard } from '../desktop/virtual-pointer.mjs'
import { createShortcutManager } from '../desktop/global-ptt.mjs'
import { executionSettings } from '../desktop/native-route.mjs'

const AREA = { x: 100, y: 80, width: 1000, height: 800 }

function makeCandidate({
  id,
  name = '',
  role = 'button',
  subrole = '',
  rx,
  ry,
  rw = 80,
  rh = 32,
  disabled = false,
  visible = true,
  occluded = false,
  focused = false,
  windowId = 'pid:42:win:1',
}) {
  const x = Math.max(0, Math.min(1000, Math.round(((rx + rw / 2 - AREA.x) * 1000) / (AREA.width - 1))))
  const y = Math.max(0, Math.min(1000, Math.round(((ry + rh / 2 - AREA.y) * 1000) / (AREA.height - 1))))
  const width = Math.max(4, Math.min(1000, Math.round((rw * 1000) / AREA.width)))
  const height = Math.max(4, Math.min(1000, Math.round((rh * 1000) / AREA.height)))
  return {
    candidate: { id, role, subrole, name, x, y, width, height, disabled, visible, occluded, focused },
    binding: { id, windowId, role, subrole, name, rawRect: { x: rx, y: ry, width: rw, height: rh }, occluded },
  }
}

function makeObservation(entries, extra = {}) {
  const candidates = []
  const bindings = {}
  for (const item of entries) {
    candidates.push(item.candidate)
    bindings[item.candidate.id] = item.binding
  }
  return {
    observationId: extra.observationId || 'obs-local-1',
    windowId: extra.windowId || 'pid:42:win:1',
    scope: {
      area: extra.area ?? AREA,
      panels: extra.panels ?? [],
      ...(extra.occluders ? { occluders: extra.occluders } : {}),
    },
    protectedRects: extra.protectedRects ?? [],
    sensitiveFocused: extra.sensitiveFocused === true,
    readOnly: extra.readOnly === true,
    occlusionVerified: extra.occlusionVerified !== false,
    candidates,
    bindings,
    ...(extra.sensitiveBoundaryUnknown ? { sensitiveBoundaryUnknown: true } : {}),
  }
}

function makeHarness({
  observation,
  hitTestImpl,
  config = {},
  focusToken = 42,
  focusName = 'Notes',
  area = AREA,
  panels = [],
  dryRun = false,
  guide = false,
} = {}) {
  let currentFocus = focusToken
  let currentArea = { ...area }
  let currentPanels = panels.map((p) => ({ ...p }))
  let currentObs = observation
  const overlayEvents = []
  const performed = []
  const hitCalls = []
  const snapshotCalls = []
  const states = []
  let session

  const cfg = {
    desktop: true,
    mode: 'local',
    localAx: true,
    localOcr: false,
    axTree: false,
    dryRun,
    guide,
    askPolicy: 'smart',
    ...config,
  }

  const collector = {
    async snapshot(req) {
      snapshotCalls.push(req)
      if (typeof currentObs === 'function') return currentObs(req)
      return { ok: true, observation: currentObs, stats: { elapsedMs: 5 } }
    },
    async hitTest(req) {
      hitCalls.push(req)
      if (hitTestImpl) return hitTestImpl(req)
      return {
        ok: true,
        matched: true,
        role: req.binding?.role,
        subrole: req.binding?.subrole,
        name: req.binding?.name,
        rawRect: req.binding?.rawRect,
      }
    },
  }

  const localAx = createLocalAxAccess({
    getConfig: () => session.config,
    hasControl: () => true,
    getFocusToken: () => currentFocus,
    getArea: () => currentArea,
    getPanels: () => currentPanels,
    getCollector: () => collector,
    runtime: { platform: 'darwin', env: {} },
    platform: 'darwin',
  })

  const controller = createControlNumberController({
    localAx,
    getConfig: () => session.config,
    getFocusToken: () => currentFocus,
    getArea: () => currentArea,
    getPanels: () => currentPanels,
    overlay: (a) => overlayEvents.push(a),
  })

  const host = {
    focusToken: () => currentFocus,
    focusName: () => focusName,
    plan() {
      throw Error('remote model planner must never be called for offline control numbers')
    },
    controlNumbers: (op, signal) => op === 'hide' ? controller.hide('command') : controller[op](signal),
    resolveControlNumber: (cmd, signal) => controller.resolveNumber(cmd.number, cmd.gesture, signal),
    resolveControlName: (cmd, signal) => controller.resolveByName(cmd.label, cmd.gesture, signal),
    invalidateControlNumbers: (reason) => controller.invalidate(reason),
    onControlNumberActionComplete: () => controller.onActionComplete(),
    hitTest: (req, signal) => localAx.hitTest(req, signal),
    previewAnnotation: (a) => {
      overlayEvents.push(a)
      if (a?.x != null && a.name !== 'pointer') {
        overlayEvents.push({ name: 'pointer', state: 'aim', x: a.x, y: a.y, preview: true })
      }
    },
    clearPreview: () => overlayEvents.push({ name: 'clearPreview' }),
    async perform(a, runCfg, signal, assertFocus, _beforePress, verifyAx) {
      assertFocus?.()
      if (isAxClick(a) && verifyAx?.hitTest) {
        const hit = await verifyAx.hitTest({ point: { x: verifyAx.binding.rawRect.x + 1, y: verifyAx.binding.rawRect.y + 1 } }, signal)
        if (!hit?.ok || !hit.matched) throw Error('目标实时复检未通过 (' + (hit?.reason || 'rejected') + ')')
      }
      performed.push({ action: a, cfg: runCfg })
    },
  }

  session = new Session(host, (st) => states.push({ ...st }))
  session.config = { ...session.config, ...cfg }

  return {
    session,
    controller,
    localAx,
    host,
    overlayEvents,
    performed,
    hitCalls,
    snapshotCalls,
    states,
    setFocus(next) {
      currentFocus = next
      session.observeFocus(next)
      controller.observeFocus(next)
    },
    setArea(next) {
      currentArea = { ...next }
      controller.notifyAreaChanged()
    },
    setObservation(next) {
      currentObs = next
    },
    setPanels(next) {
      currentPanels = next.map((p) => ({ ...p }))
    },
    setLocalAx(enabled) {
      session.config.localAx = enabled
      controller.notifyLocalAxChanged(enabled)
    },
  }
}

test('offline Chinese and English control-number grammar supports text and voice without hijacking coords or quotes', () => {
  for (const [text, expected] of [
    ['显示编号', { name: 'controlNumbers', action: 'show' }],
    ['显示控件编号', { name: 'controlNumbers', action: 'show' }],
    ['请显示编号。', { name: 'controlNumbers', action: 'show' }],
    ['show numbers', { name: 'controlNumbers', action: 'show' }],
    ['Show control numbers.', { name: 'controlNumbers', action: 'show' }],
    ['隐藏编号', { name: 'controlNumbers', action: 'hide' }],
    ['清除编号', { name: 'controlNumbers', action: 'hide' }],
    ['hide numbers', { name: 'controlNumbers', action: 'hide' }],
    ['点击编号 7', { name: 'controlNumber', gesture: 'click', number: 7 }],
    ['点击 7', { name: 'controlNumber', gesture: 'click', number: 7 }],
    ['click 7', { name: 'controlNumber', gesture: 'click', number: 7 }],
    ['click number 7', { name: 'controlNumber', gesture: 'click', number: 7 }],
    ['双击编号 7', { name: 'controlNumber', gesture: 'doubleClick', number: 7 }],
    ['double click 7', { name: 'controlNumber', gesture: 'doubleClick', number: 7 }],
    ['右键编号 7', { name: 'controlNumber', gesture: 'rightClick', number: 7 }],
    ['right click 7', { name: 'controlNumber', gesture: 'rightClick', number: 7 }],
    ['圈出编号 7', { name: 'controlNumber', gesture: 'mark', number: 7 }],
    ['标注编号 7', { name: 'controlNumber', gesture: 'mark', number: 7 }],
    ['mark 7', { name: 'controlNumber', gesture: 'mark', number: 7 }],
  ]) {
    assert.deepEqual(planLocal(text, null, { voice: true })[0], expected, text)
  }

  // Coordinate pairs and quoted literal numbers must remain untouched.
  assert.deepEqual(planLocal('点击 30,40')[0], { name: 'click', x: 30, y: 40 })
  assert.deepEqual(planLocal('click "7"')[0], { name: 'locate', gesture: 'click', label: '7' })
  assert.deepEqual(planLocal('点击保存')[0], { name: 'locate', gesture: 'click', label: '保存' })
  assert.deepEqual(planLocal('右键保存')[0], { name: 'locate', gesture: 'rightClick', label: '保存' })
  assert.deepEqual(planLocal('圈出搜索')[0], { name: 'locate', gesture: 'mark', label: '搜索' })

  // Withdrawn and conditional phrases must be rejected.
  assert.equal(parseControlNumberCommand('算了别点编号 7'), null)
  assert.equal(parseControlNumberCommand('如果可以就点击编号 7'), null)
  assert.throws(() => planLocal('算了别点编号 7'))
  assert.throws(() => planLocal('never mind click 7'))

  // quickPlan handles explicit control-number commands offline even in vision mode.
  const visionCfg = { desktop: true, mode: 'vision', quick: true, localAx: false }
  assert.deepEqual(quickPlan('显示编号', visionCfg)[0], { name: 'controlNumbers', action: 'show' })
  assert.deepEqual(quickPlan('click number 7', visionCfg)[0], { name: 'controlNumber', gesture: 'click', number: 7 })
  assert.equal(quickPlan('click 7', visionCfg), null)
  assert.deepEqual(quickPlan('click 7', { ...visionCfg, localAx: true })[0], {
    name: 'controlNumber',
    gesture: 'click',
    number: 7,
  })
})

test('filtering enforces reading order, 1..48 cap, and excludes disabled, occluded, out-of-area, and protectedRects password fields', () => {
  const entries = [
    // Row 2 right, Row 1 right, Row 1 left, Row 2 left (deliberately shuffled, slightly staggered vertically)
    makeCandidate({ id: 'r2c2', name: 'R2C2', rx: 500, ry: 222 }),
    makeCandidate({ id: 'r1c2', name: 'R1C2', rx: 450, ry: 124 }),
    makeCandidate({ id: 'r1c1', name: 'R1C1', rx: 140, ry: 120 }),
    makeCandidate({ id: 'r2c1', name: 'R2C1', rx: 140, ry: 220 }),
    // Excluded controls:
    makeCandidate({ id: 'dis', name: 'Disabled', rx: 250, ry: 120, disabled: true }),
    makeCandidate({ id: 'hid', name: 'Hidden', rx: 350, ry: 120, visible: false }),
    makeCandidate({ id: 'occ-flag', name: 'OccludedFlag', rx: 250, ry: 220, occluded: true }),
    makeCandidate({ id: 'occ-win', name: 'UnderWindow', rx: 700, ry: 120 }),
    makeCandidate({ id: 'occ-panel', name: 'UnderPanel', rx: 700, ry: 220 }),
    makeCandidate({ id: 'out-area', name: 'Outside', rx: 20, ry: 120 }),
    makeCandidate({ id: 'pwd-role', name: 'Password', role: 'AXSecureTextField', rx: 140, ry: 340 }),
    makeCandidate({ id: 'in-prot', name: 'InsideProtected', rx: 300, ry: 340 }),
    makeCandidate({ id: 'non-inter', name: 'StaticText', role: 'AXStaticText', rx: 450, ry: 340 }),
  ]
  const obs = makeObservation(entries, {
    panels: [{ x: 690, y: 210, width: 120, height: 60 }],
    occluders: [{ x: 690, y: 110, width: 120, height: 60 }],
    protectedRects: [{ rawRect: { x: 290, y: 330, width: 120, height: 50 } }],
  })
  const selected = selectControlNumberTargets(obs)
  assert.deepEqual(
    selected.items.map((item) => [item.number, item.id]),
    [
      [1, 'r1c1'],
      [2, 'r1c2'],
      [3, 'r2c1'],
      [4, 'r2c2'],
    ],
  )

  // Verify 48-item cap with 60 eligible controls.
  const many = []
  for (let row = 0; row < 10; row++) {
    for (let col = 0; col < 6; col++) {
      many.push(
        makeCandidate({
          id: `c-${row}-${col}`,
          name: `Btn ${row}-${col}`,
          rx: 120 + col * 140,
          ry: 100 + row * 60,
          rw: 90,
          rh: 28,
        }),
      )
    }
  }
  const capped = selectControlNumberTargets(makeObservation(many.reverse()))
  assert.equal(capped.totalEligible, 60)
  assert.equal(capped.truncated, true)
  assert.equal(capped.items.length, MAX_CONTROL_NUMBERS)
  assert.equal(capped.items[0].number, 1)
  assert.equal(capped.items[0].id, 'c-0-0')
  assert.equal(capped.items[47].number, 48)
  assert.equal(capped.items[47].id, 'c-7-5')
})

test('offline operation makes zero network calls, zero model history writes, and never guesses coordinates when no targets exist', async (t) => {
  let fetchCalls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++
    throw Error('network forbidden')
  })

  // Empty window (e.g. pure canvas)
  const emptyHarness = makeHarness({ observation: makeObservation([]) })
  await emptyHarness.session.submit('显示编号')
  assert.equal(emptyHarness.session.state.phase, 'error')
  assert.match(emptyHarness.session.state.text, /没有可验证|不会猜测坐标/)
  assert.match(emptyHarness.session.state.text, /滚动|本地命令/)
  assert.equal(emptyHarness.performed.length, 0)
  assert.equal(emptyHarness.session.memory.length, 0)
  assert.equal(fetchCalls, 0)

  // Clicking a number when no targets exist never guesses coordinates
  await emptyHarness.session.submit('click 1')
  assert.equal(emptyHarness.session.state.phase, 'error')
  assert.equal(emptyHarness.performed.length, 0)

  // By-name action when no targets exist never guesses coordinates
  await emptyHarness.session.submit('点击保存')
  assert.equal(emptyHarness.session.state.phase, 'error')
  assert.match(emptyHarness.session.state.text, /没有可验证|不会猜测坐标/)
  assert.equal(emptyHarness.performed.length, 0)
  assert.equal(emptyHarness.session.memory.length, 0)
  assert.equal(fetchCalls, 0)
})

test('same-name Save controls never blindly pick one; overlay highlights only candidate numbers 1 and 2 for selection', async () => {
  const entries = [
    makeCandidate({ id: 'nav-home', name: 'Home', rx: 120, ry: 120 }),
    makeCandidate({ id: 'sidebar-save', name: 'Save', rx: 140, ry: 220 }),
    makeCandidate({ id: 'other-btn', name: 'Cancel', rx: 400, ry: 220 }),
    makeCandidate({ id: 'dialog-save', name: 'Save', rx: 640, ry: 420 }),
  ]
  const h = makeHarness({ observation: makeObservation(entries) })

  // Requesting "click Save" with two "Save" buttons must disambiguate, NOT click.
  await h.session.submit('click Save')
  assert.equal(h.performed.length, 0)
  assert.equal(h.session.state.phase, 'done')
  assert.equal(h.session.state.disambiguate, true)
  assert.match(h.session.state.text, /找到 2 个「Save」控件/)
  assert.match(h.session.state.text, /点击编号 1.*点击编号 2/)

  const lastOverlay = h.overlayEvents.at(-1)
  assert.equal(lastOverlay.name, 'controlNumbers')
  assert.equal(lastOverlay.mode, 'disambiguate')
  assert.deepEqual(
    lastOverlay.items.map((it) => [it.number, it.id]),
    [
      [1, 'sidebar-save'],
      [2, 'dialog-save'],
    ],
  )

  // Now the user selects candidate 2 ("点击编号 2"): triggers approval, then clicks dialog-save!
  const pending = h.session.submit('点击编号 2')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.session.state.phase, 'review')
  h.session.review(h.session.state.id, true)
  await pending
  assert.equal(h.session.state.phase, 'done')
  assert.equal(h.performed.length, 1)
  assert.equal(h.performed[0].action.name, 'click')
  assert.equal(h.performed[0].action.x, entries[3].candidate.x)
  assert.equal(h.performed[0].action.y, entries[3].candidate.y)
  assert.equal(h.session.memory.length, 0)
})

test('focus change, scroll, area change, Esc, and disabling localAx immediately invalidate numbers and reject stale clicks', async () => {
  const entries = [makeCandidate({ id: 'btn-1', name: 'Open', rx: 200, ry: 200 })]
  const triggers = [
    ['focus_changed', (h) => h.setFocus(99)],
    ['scroll', (h) => h.controller.notifyScroll()],
    ['area_changed', (h) => h.setArea({ x: 100, y: 80, width: 900, height: 700 })],
    ['escape', (h) => h.session.escape()],
    ['local_ax_disabled', (h) => h.setLocalAx(false)],
  ]

  for (const [label, trigger] of triggers) {
    const h = makeHarness({ observation: makeObservation(entries) })
    await h.session.submit('显示编号')
    assert.equal(h.session.state.phase, 'done', label)
    assert.equal(h.controller.hasActive(), true, label)

    trigger(h)
    assert.equal(h.controller.hasActive(), false, label)
    assert.equal(h.overlayEvents.at(-1).name, 'clearControlNumbers', label)

    // Subsequent click on stale number 1 must be rejected with zero performed inputs.
    await h.session.submit('点击编号 1')
    assert.equal(h.session.state.phase, 'error', label)
    assert.equal(h.performed.length, 0, label)

    // After disabling localAx, basic 07a local scroll/mark commands must still work independently.
    if (label === 'local_ax_disabled') {
      await h.session.submit('向下滚动')
      assert.equal(h.session.state.phase, 'done')
      assert.equal(h.performed.at(-1).action.name, 'scroll')
      await h.session.submit('圈出 500,500 测试')
      assert.equal(h.session.state.phase, 'done')
      assert.equal(h.performed.at(-1).action.name, 'mark')
    }
  }
})

test('pre-execution verification blocks clicks when target moves, changes role/label, or fails live hitTest', async () => {
  const baseBtn = makeCandidate({ id: 'btn-open', name: 'Open', role: 'button', rx: 240, ry: 200 })
  const failureCases = [
    [
      'position_drifted',
      {
        ok: true,
        matched: true,
        role: 'button',
        name: 'Open',
        rawRect: { x: 310, y: 200, width: 80, height: 32 },
      },
    ],
    [
      'role_mismatch',
      {
        ok: true,
        matched: true,
        role: 'link',
        name: 'Open',
        rawRect: { x: 240, y: 200, width: 80, height: 32 },
      },
    ],
    [
      'label_mismatch',
      {
        ok: true,
        matched: true,
        role: 'button',
        name: 'Delete',
        rawRect: { x: 240, y: 200, width: 80, height: 32 },
      },
    ],
    ['hit_test_mismatch', { ok: false, matched: false, reason: 'target_mismatch' }],
  ]

  for (const [label, hitResult] of failureCases) {
    const h = makeHarness({
      observation: makeObservation([baseBtn]),
      hitTestImpl: async () => hitResult,
    })
    await h.session.submit('show numbers')
    assert.equal(h.session.state.phase, 'done', label)

    const pending = h.session.submit('click 1')
    await new Promise((r) => setImmediate(r))
    assert.equal(h.session.state.phase, 'review', label)
    h.session.review(h.session.state.id, true)
    await pending

    assert.equal(h.session.state.phase, 'error', label)
    assert.match(h.session.state.text, /移动|身份变化|重新说“显示编号”/, label)
    assert.equal(h.performed.length, 0, label)
    assert.equal(h.controller.hasActive(), false, label)
  }

  // Unit-check verifyHitIdentity directly
  assert.equal(
    verifyHitIdentity(
      { role: 'button', name: 'Save', rawRect: { x: 100, y: 100, width: 80, height: 30 } },
      { ok: true, matched: true, role: 'AXButton', name: 'Save', rawRect: { x: 104, y: 102, width: 80, height: 30 } },
    ).ok,
    true,
  )
  assert.equal(
    verifyHitIdentity(
      { role: 'button', name: 'Save', rawRect: { x: 100, y: 100, width: 80, height: 30 } },
      { ok: true, matched: true, role: 'AXButton', name: 'Save', rawRect: { x: 150, y: 100, width: 80, height: 30 } },
    ).reason,
    'position_drifted',
  )
})

test('high-risk verbs, terminal apps, sensitive focus, and controls near protectedRects still trigger safety-floor review', async () => {
  const riskyButtons = [
    ['删除', 'high-risk-action'],
    ['发送', 'high-risk-action'],
    ['支付', 'high-risk-action'],
    ['Delete', 'high-risk-action'],
  ]

  for (const [name, expectedFloor] of riskyButtons) {
    const btn = makeCandidate({ id: 'risk-1', name, rx: 220, ry: 220 })
    const h = makeHarness({
      observation: makeObservation([btn]),
      config: { askPolicy: 'smart', fastClicks: true },
    })
    await h.session.submit('显示编号')
    const pending = h.session.submit('点击编号 1', { voice: true })
    await new Promise((r) => setImmediate(r))
    assert.equal(h.session.state.phase, 'review', name)
    assert.match(h.session.state.review, /发送|删除|支付|发布|授权/, name)
    h.session.review(h.session.state.id, false)
    await pending
    assert.equal(h.performed.length, 0, name)

    // Direct safety-floor evaluation even if policy is turbo/smart
    const decision = evaluateApproval(
      { name: 'click', x: 200, y: 200 },
      { desktop: true, askPolicy: 'turbo', mode: 'local' },
      { local: true, voice: true, axClick: true, axBinding: btn.binding, axCandidate: btn.candidate },
    )
    assert.equal(decision.requiresReview, true, name)
    assert.equal(decision.safetyFloor, expectedFloor, name)
  }

  // Terminal app forces safety-floor confirmation even for an ordinary "Run" button
  const termBtn = makeCandidate({ id: 'term-1', name: 'Tab 1', rx: 220, ry: 220 })
  const termHarness = makeHarness({
    observation: makeObservation([termBtn]),
    focusName: 'Terminal',
    config: { askPolicy: 'smart' },
  })
  await termHarness.session.submit('显示编号')
  const termPending = termHarness.session.submit('点击编号 1')
  await new Promise((r) => setImmediate(r))
  assert.equal(termHarness.session.state.phase, 'review')
  assert.match(termHarness.session.state.review, /终端/)
  termHarness.session.review(termHarness.session.state.id, false)
  await termPending
  assert.equal(termHarness.performed.length, 0)

  // Control immediately adjacent to a protectedRect (password field) triggers safety-floor review
  const nearBtn = makeCandidate({ id: 'near-1', name: 'Continue', rx: 220, ry: 310, rw: 80, rh: 30 })
  const nearObs = makeObservation([nearBtn], {
    protectedRects: [{ rawRect: { x: 220, y: 348, width: 200, height: 32 } }], // 8px below button
  })
  const nearHarness = makeHarness({ observation: nearObs, config: { askPolicy: 'smart' } })
  await nearHarness.session.submit('显示编号')
  const nearPending = nearHarness.session.submit('点击编号 1')
  await new Promise((r) => setImmediate(r))
  assert.equal(nearHarness.session.state.phase, 'review')
  assert.match(nearHarness.session.state.review, /紧邻密码|敏感/)
  nearHarness.session.review(nearHarness.session.state.id, false)
  await nearPending
  assert.equal(nearHarness.performed.length, 0)
})

test('dryRun and Guide-only modes highlight/aim on overlay with zero OS mouse or keyboard input', async () => {
  const entries = [
    makeCandidate({ id: 'b1', name: 'Save', rx: 280, ry: 240 }),
    makeCandidate({ id: 'b2', name: '保存', rx: 480, ry: 240 }),
  ]

  for (const modeFlags of [
    { dryRun: true, guide: false },
    { dryRun: false, guide: true },
  ]) {
    const h = makeHarness({ observation: makeObservation(entries), ...modeFlags })
    await h.session.submit('显示编号')
    assert.equal(h.session.state.phase, 'done')

    for (const cmd of ['点击编号 1', 'double click 1', 'right click 1', '圈出编号 1']) {
      await h.session.submit(cmd)
      assert.equal(h.session.state.phase, 'done', cmd)
      assert.equal(
        h.performed.filter((p) => p.action.name !== 'mark').length,
        0,
        'zero OS input for ' + cmd,
      )
      if (cmd !== '圈出编号 1') {
        assert.ok(
          h.overlayEvents.some((ev) => ev.name === 'pointer' && ev.state === 'aim'),
          'overlay virtual pointer aimed for ' + cmd,
        )
        assert.ok(
          h.overlayEvents.some((ev) => ev.name === 'mark' && ev.preview === true),
          'overlay highlight mark emitted for ' + cmd,
        )
      }
    }

    for (const cmd of ['click Save', '点击保存']) {
      await h.session.submit(cmd)
      assert.equal(h.session.state.phase, 'done', cmd)
      assert.equal(
        h.performed.filter((p) => p.action.name !== 'mark').length,
        0,
        'zero OS input for ' + cmd,
      )
    }
  }

  // Control with createDryRunDriver refuses any OS input even if perform() is called directly
  const overlayOut = []
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }
  const dryControl = new Control(
    {
      screen: {
        getPrimaryDisplay: () => display,
        getAllDisplays: () => [display],
        getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      },
      powerMonitor: { getSystemIdleState: () => 'active' },
    },
    { getBounds: () => ({ x: 10, y: 10, width: 200, height: 60 }), isFocused: () => false, isDestroyed: () => false },
    { dryRun: true, overlay: (a) => overlayOut.push(a), escape() {}, user() {}, fault() {} },
    createDryRunDriver,
    'darwin',
  )
  try {
    await dryControl.perform({ name: 'click', x: 300, y: 300 }, { dryRun: true })
    assert.ok(overlayOut.some((e) => e.name === 'mark'))
    assert.ok(overlayOut.some((e) => e.name === 'pointer' && e.state === 'aim'))
  } finally {
    dryControl.close()
  }
})

test('doubleClick and rightClick by number execute with full AX hitTest verification', async () => {
  const btn = makeCandidate({ id: 'item-1', name: 'Draft.md', rx: 320, ry: 260 })
  for (const [cmd, expectedName] of [
    ['双击编号 1', 'doubleClick'],
    ['right click 1', 'rightClick'],
  ]) {
    const h = makeHarness({ observation: makeObservation([btn]) })
    await h.session.submit('显示编号')
    const pending = h.session.submit(cmd)
    await new Promise((r) => setImmediate(r))
    assert.equal(h.session.state.phase, 'review', cmd)
    h.session.review(h.session.state.id, true)
    await pending
    assert.equal(h.session.state.phase, 'done', cmd)
    assert.equal(h.performed.length, 1, cmd)
    assert.equal(h.performed[0].action.name, expectedName, cmd)
    assert.equal(isAxClick(h.performed[0].action), true, cmd)
    assert.ok(h.hitCalls.length >= 1, 'live hitTest ran for ' + cmd)
  }
})

test('overlay rendering, capture guard, executionSettings localAx/dryRun, and controlNumbers shortcut slot stay aligned', async () => {
  const prevLocation = globalThis.location
  const prevStorage = globalThis.localStorage
  globalThis.location = { search: '?lang=zh' }
  globalThis.localStorage = { getItem: () => null }
  let applyOverlayAction
  try {
    ;({ applyOverlayAction } = await import('../ui/overlay.mjs'))
  } finally {
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }

  // Capture guard tracks controlNumbers visibility
  const guard = createOverlayCaptureGuard({ isAlive: () => true, settleMs: 0, clearGraceMs: 0 })
  guard.noteMark({ name: 'controlNumbers', mode: 'all', items: [{ number: 1, badgeX: 100, badgeY: 100 }] })
  assert.equal(guard.status().controlNumbersVisible, true)
  assert.equal(await guard.hideForCapture(), true)
  guard.restoreAfterCapture()
  guard.noteMark({ name: 'clearControlNumbers' })
  assert.equal(guard.status().controlNumbersVisible, undefined)
  assert.equal(await guard.hideForCapture(), false)

  // Minimal DOM test for applyOverlayAction controlNumbers + clearControlNumbers
  const makeNode = (tag) => {
    const el = {
      tagName: tag,
      id: '',
      className: '',
      dataset: {},
      style: {},
      children: [],
      textContent: '',
      attributes: {},
      setAttribute(k, v) {
        this.attributes[k] = v
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n.isFrag) this.children.push(...n.children)
          else this.children.push(n)
        }
      },
      replaceChildren() {
        this.children.length = 0
      },
    }
    return el
  }
  const fakeDoc = {
    body: makeNode('body'),
    createElement: makeNode,
    createDocumentFragment: () => ({ isFrag: true, children: [], append(n) { this.children.push(n) } }),
  }
  const numbersLayer = makeNode('div')
  numbersLayer.ownerDocument = fakeDoc
  applyOverlayAction(null, null, {
    name: 'controlNumbers',
    mode: 'disambiguate',
    items: [
      { number: 1, id: 'c1', x: 200, y: 200, width: 80, height: 30, badgeX: 160, badgeY: 185 },
      { number: 2, id: 'c2', x: 600, y: 400, width: 80, height: 30, badgeX: 560, badgeY: 385 },
    ],
  }, { numbersLayer })
  assert.equal(numbersLayer.dataset.mode, 'disambiguate')
  assert.equal(numbersLayer.children.filter((c) => c.className.includes('control-number-badge')).length, 2)
  assert.equal(numbersLayer.children.filter((c) => c.className.includes('control-number-ring')).length, 2)
  applyOverlayAction(null, null, { name: 'clearControlNumbers' }, { numbersLayer })
  assert.equal(numbersLayer.children.length, 0)

  const registered = new Map()
  const toggle = () => {}
  const manager = createShortcutManager({
    platform: 'darwin',
    globalShortcut: {
      register(key, handler) { registered.set(key, handler); return true },
      unregister(key) { registered.delete(key) },
    },
    controlNumbersEnabled: () => true,
    handlers: { controlNumbers: toggle },
  })
  const key = 'CommandOrControl+Shift+G'
  assert.equal(manager.status().registered.controlNumbers, key)
  assert.equal(registered.get(key), toggle)
  manager.setSuspended(true)
  assert.equal(registered.has(key), false)
  manager.setSuspended(false)
  assert.equal(registered.get(key), toggle)

  // executionSettings allows localAx in keyless local mode and dryRun mode without enabling remote axTree
  const s = executionSettings(
    { desktop: true, mode: 'local', localAx: true, dryRun: true },
    {},
    false,
    false,
    { platform: 'darwin', env: {} },
  )
  assert.equal(s.localAx, true)
  assert.equal(s.axTree, false)
  assert.equal(s.dryRun, true)
})

test('48 realistic long-named/contextualized controls all bind in axContext and clicking #48 succeeds while remote default cap remains 4000 chars', async () => {
  const entries = []
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 6; col++) {
      const idx = row * 6 + col + 1
      const entry = makeCandidate({
        id: `long-ctrl-${idx}`,
        name: `Action Button Number ${String(idx).padStart(2, '0')} With Realistic Descriptive Label Text`,
        rx: 120 + col * 140,
        ry: 100 + row * 80,
        rw: 110,
        rh: 30,
      })
      entry.candidate.context = `Toolbar Section ${row + 1} Navigation Group`
      entry.binding.context = entry.candidate.context
      entries.push(entry)
    }
  }
  // Reverse raw input order to verify scopedObservation reorders candidates to reading order.
  const obs = makeObservation(entries.slice().reverse())

  // Default remote createAxContext keeps the 4000-char prompt cap unchanged.
  const remoteCtx = createAxContext(obs)
  assert.ok(remoteCtx.promptControls().length < 48, 'default remote prompt cap must remain bounded')

  // Local control-numbers binds all 1..48 badges so clicking #48 resolves, shows #48 label on approval card, and clicks cleanly.
  const h = makeHarness({ observation: obs })
  await h.session.submit('显示编号')
  assert.equal(h.session.state.phase, 'done')
  assert.equal(h.controller.getState().count, 48)

  const snap = await h.localAx.snapshot()
  assert.equal(snap.ok, true)
  assert.equal(Array.isArray(snap.numbered), true)
  assert.equal(snap.numbered.length, 48)
  assert.equal(h.localAx.getCached()?.numbered?.length, 48)

  const pending = h.session.submit('点击编号 48')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.session.state.phase, 'review')
  assert.match(h.session.state.text, /#48 Action Button Number 48/)
  h.session.review(h.session.state.id, true)
  await pending

  assert.equal(h.session.state.phase, 'done')
  assert.equal(h.performed.length, 1)
  assert.equal(h.performed[0].action.name, 'click')
  assert.equal(h.performed[0].action.x, entries[47].candidate.x)
  assert.equal(h.performed[0].action.y, entries[47].candidate.y)
})

test('real macOS wheelSeq and X11 Button4-7 wheel mask immediately invalidate active control numbers via Control.observe()', async () => {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1 }
  const btn = makeCandidate({ id: 'btn-1', name: 'Open', rx: 200, ry: 200 })

  // 1) macOS openMac wheelCounter -> wheelSeq -> Control.observe() -> events.scroll -> invalidate('scroll')
  let macWheelCount = 10
  const macHarness = makeHarness({ observation: makeObservation([btn]) })
  const macControl = new Control(
    {
      screen: {
        getPrimaryDisplay: () => display,
        getAllDisplays: () => [display],
        getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      },
      powerMonitor: { getSystemIdleState: () => 'active' },
    },
    { getBounds: () => ({ x: 10, y: 10, width: 200, height: 60 }), isFocused: () => false, isDestroyed: () => false },
    {
      overlay() {},
      escape() {},
      user() {},
      fault() {},
      scroll: () => macHarness.controller.notifyScroll(),
    },
    (plat, disp) =>
      openMac(plat, disp, {
        foreground: () => 42,
        exists: () => true,
        activate: () => true,
        counter: () => 0,
        wheelCounter: () => macWheelCount,
        pressed: () => false,
        held: () => false,
        move() {},
        button() {},
        wheel() {},
        key() {},
        unicode() {},
        close() {},
      }),
    'darwin',
  )
  try {
    await macHarness.session.submit('显示编号')
    assert.equal(macHarness.controller.hasActive(), true)
    // No wheel increment -> remains active
    macControl.observe()
    assert.equal(macHarness.controller.hasActive(), true)
    // Physical scroll tick increments CGEventSourceCounterForEventType(0, 22)
    macWheelCount = 11
    macControl.observe()
    assert.equal(macHarness.controller.hasActive(), false)
    assert.equal(macHarness.overlayEvents.at(-1).name, 'clearControlNumbers')
    await macHarness.session.submit('点击编号 1')
    assert.equal(macHarness.session.state.phase, 'error')
    assert.equal(macHarness.performed.length, 0)
  } finally {
    macControl.close()
  }

  // 2) X11 openX11 Button4Mask..Button7Mask (0x7800) -> wheel: true -> Control.observe() -> events.scroll -> invalidate('scroll')
  let x11Mask = 0
  const x11Harness = makeHarness({ observation: makeObservation([btn]) })
  const x11Control = new Control(
    {
      screen: {
        getPrimaryDisplay: () => display,
        getAllDisplays: () => [display],
      },
      powerMonitor: { getSystemIdleState: () => 'active' },
    },
    { getBounds: () => ({ x: 10, y: 10, width: 200, height: 60 }), isFocused: () => false, isDestroyed: () => false },
    {
      overlay() {},
      escape() {},
      user() {},
      fault() {},
      scroll: () => x11Harness.controller.notifyScroll(),
    },
    (plat, disp) =>
      openX11(plat, disp, {
        close() {},
        flush() {},
        scanCode: () => 9,
        foreground: () => 42,
        activate() {},
        pointer: () => ({ x: 500, y: 400, buttons: (x11Mask >> 8) & 31, mask: x11Mask }),
        keymap: () => Buffer.alloc(32),
        move() {},
        button() {},
        key() {},
      }),
    'linux',
  )
  try {
    for (const scrollBit of [0x0800, 0x1000, 0x2000, 0x4000]) {
      x11Mask = 0
      x11Control.observe()
      await x11Harness.session.submit('show numbers')
      assert.equal(x11Harness.controller.hasActive(), true)
      x11Mask = scrollBit
      x11Control.observe()
      assert.equal(x11Harness.controller.hasActive(), false, '0x' + scrollBit.toString(16))
      await x11Harness.session.submit('click 1')
      assert.equal(x11Harness.session.state.phase, 'error')
      assert.equal(x11Harness.performed.length, 0)
    }
  } finally {
    x11Control.close()
  }
})

test('main.mjs invalidates controlNumbers on tray emergency-stop, external MCP cancel, and chooseRegion, and guards openAddress in dryRun', async () => {
  const mainSrc = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8')
  assert.match(mainSrc, /onEmergencyStop:\s*\(\)\s*=>\s*triggerEmergencyStop\('tray-emergency-stop'\)[\s\S]*?function triggerEmergencyStop\([^)]*\)\s*\{[\s\S]*?controlNumbers\.invalidate\('stopped'\)/)
  assert.match(mainSrc, /function cancelExternalMcpTask\(\)\s*\{[\s\S]*?controlNumbers\.invalidate\('stopped'\)/)
  assert.match(mainSrc, /async function chooseRegion\([^)]*\)\s*\{[\s\S]*?controlNumbers\.invalidate\('area_changed'\)/)
  assert.match(mainSrc, /async openAddress\([^)]*\)\s*\{[\s\S]*?if\s*\(session\.config\.dryRun\)\s*throw Error/)

  // Verify dryRun interruption never reports executed: true on a live task after previewControlTarget.
  const btn = makeCandidate({ id: 'b1', name: 'Save', rx: 280, ry: 240 })
  const h = makeHarness({ observation: makeObservation([btn]), dryRun: true })
  await h.session.submit('显示编号')
  let settledOutcome = null
  h.session.task = {
    history: [{ name: 'click', x: 280, y: 240 }],
    live: {
      settle(outcome) {
        settledOutcome = outcome
      },
    },
  }
  h.session.interrupt('cancelled')
  assert.equal(settledOutcome?.status, 'cancelled')
  assert.equal(settledOutcome?.executed, false)
})

test('local numbering uses the native reader before model caps and finds a second Save at the end', async () => {
  const children = Array.from({ length: 48 }, (_, i) => 'btn' + i)
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { AXRole: 'AXWindow', cgWinId: 10, rect: AREA, children }],
  ])
  for (const [i, id] of children.entries()) {
    nodes.set(id, {
      parent: 'win1', window: 'win1', AXRole: 'AXButton', AXEnabled: true, AXIdentifier: id,
      AXTitle: i === 0 || i === 47 ? 'Save' : 'Long control ' + id + ' ' + 'a'.repeat(60),
      rect: { x: AREA.x + 10 + (i % 6) * 155, y: AREA.y + 10 + Math.floor(i / 6) * 70, width: 140, height: 36 },
    })
  }
  const windows = [{ id: 10, pid: 5000, layer: 0, alpha: 1, rect: AREA }]
  const reader = createMacAxReader(makeFakeAxApi({ pid: 5000, windows, nodes }), () => 0)
  const h = makeHarness({ focusToken: 5000, observation: (request) => reader.snapshot(request) })
  const capped = await h.localAx.snapshot()
  assert.ok(capped.stats.skippedCapped > 0)
  assert.equal((await h.controller.show()).count, 48)
  assert.equal((await h.controller.resolveNumber(48)).item.name, 'Save')
  const result = await h.controller.resolveByName('Save')
  assert.equal(result.status, 'disambiguate')
  assert.deepEqual(result.items.map((item) => item.id), ['c1', 'c48'])
  assert.equal(h.performed.length, 0)
  h.setObservation((request) => reader.snapshot({ ...request, maxVisited: 20 }))
  await assert.rejects(h.controller.resolveByName('Save'), /无法确认名称唯一/)
})

const saveButton = () => makeObservation([makeCandidate({ id: 'save', name: 'Save', rx: 280, ry: 240 })])

test('late captures cannot restore badges or resolve by name after cancellation or supersession', async () => {
  for (const cancel of [
    (h) => h.session.escape(),
    (h) => h.controller.invalidate('stopped'),
    (h) => h.controller.hide(),
    (h) => h.controller.notifyScroll(),
    (h) => h.controller.notifyAreaChanged(),
    (h) => h.controller.observeFocus(100),
    (h) => h.setLocalAx(false),
  ]) {
    const delayed = Promise.withResolvers()
    const h = makeHarness({ observation: () => delayed.promise })
    const showing = h.controller.show()
    cancel(h)
    delayed.resolve({ ok: true, observation: saveButton() })
    assert.equal((await showing).ok, false)
    assert.equal(h.controller.hasActive(), false)
    assert.equal(h.overlayEvents.some((item) => item.name === 'controlNumbers'), false)
    assert.equal(h.localAx.getCached(), null)
  }
  const delayed = Promise.withResolvers()
  const h = makeHarness({ observation: () => delayed.promise })
  const lookup = h.controller.resolveByName('Save')
  h.setObservation(makeObservation([makeCandidate({ id: 'new', name: 'Open', rx: 320, ry: 240 })]))
  await h.controller.show()
  delayed.resolve({ ok: true, observation: saveButton() })
  await assert.rejects(lookup, /已取消/)
  assert.equal((await h.controller.resolveNumber(1)).item.name, 'Open')
})

test('shortcut and IPC never replace an approval, even if a capture started before review', async () => {
  const delayed = Promise.withResolvers()
  const h = makeHarness({ observation: () => delayed.promise, config: { askPolicy: 'always' } })
  const showing = h.session.changeControlNumbers('toggle')
  const pending = h.session.submit('点击 300,300')
  await new Promise((resolve) => setImmediate(resolve))
  const review = h.session.state
  assert.equal(review.phase, 'review')
  for (const op of ['show', 'hide', 'toggle']) {
    assert.equal((await h.session.changeControlNumbers(op)).reason, 'busy')
  }
  delayed.resolve({ ok: true, observation: saveButton() })
  assert.equal((await showing).ok, false)
  assert.equal(h.session.state, review)
  assert.equal(h.session.approval.id, review.id)
  assert.equal(h.controller.hasActive(), false)
  assert.equal(h.snapshotCalls.length, 1)
  h.session.review(review.id, false)
  await pending
  assert.equal(h.performed.length, 0)
})

test('circling preserves usable badges, rejecting an approval clears the locked snapshot', async () => {
  const h = makeHarness({ observation: saveButton(), config: { askPolicy: 'always' } })
  assert.equal((await h.session.changeControlNumbers('toggle')).count, 1)
  await h.session.submit('圈出编号 1')
  assert.equal(h.controller.hasActive(), true)
  for (const accept of [false, true]) {
    const pending = h.session.submit('点击编号 1')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.session.state.phase, 'review')
    assert.equal((await h.session.changeControlNumbers('toggle')).reason, 'busy')
    h.session.review(h.session.state.id, accept)
    await pending
    assert.equal(h.controller.hasActive(), false)
    assert.equal(h.overlayEvents.at(-1).name, 'clearControlNumbers')
    if (!accept) await h.session.submit('显示编号')
  }
  assert.deepEqual(h.performed.map(({ action }) => action.name), ['mark', 'click'])
})

test('dry-run driver supplies read-only focus to local AX while refusing every input', async () => {
  for (const [platform, token] of [['darwin', 5000], ['win32', '123:5000'], ['linux', 123]]) {
    let closed = false
    const driver = createDryRunDriver({}, { bounds: AREA }, {
      foreground: () => token,
      focusPid: (id) => id === 123 ? 5000 : null,
      close: () => { closed = true },
    })
    const config = executionSettings({ mode: 'local', desktop: true, localAx: true, dryRun: true }, {}, false, false, { platform, env: {} })
    assert.equal(config.axTree, false)
    assert.equal(driver.capabilities.focusTracking, true)
    assert.equal(driver.capabilities.windowActivation, false)
    const args = { getConfig: () => config, getFocusToken: driver.foreground, getArea: () => AREA }
    const localAx = createLocalAxAccess({
      ...args, runtime: { platform, env: {} }, hasControl: () => true, resolvePid: driver.focusPid,
      getCollector: () => ({
        snapshot(request) {
          assert.equal(request.pid, 5000)
          return { ok: true, observation: saveButton() }
        },
      }),
    })
    const controller = createControlNumberController({ ...args, localAx })
    assert.equal((await controller.show()).count, 1)
    assert.equal((await controller.resolveNumber(1)).item.name, 'Save')
    for (const method of ['activate', 'move', 'button', 'wheel', 'key', 'type']) {
      assert.throws(() => driver[method](), /禁止真实系统输入/)
    }
    driver.close()
    assert.equal(closed, true)
    assert.equal(driver.foreground(), null)
  }
})

test('Wayland AT-SPI positions are window-relative, so no control numbers are drawn from them', () => {
  const entries = [makeCandidate({ id: 'c1', name: 'Save', rx: 200, ry: 200 })]
  assert.equal(selectControlNumberTargets(makeObservation(entries), { area: AREA }).items.length, 1)

  const selected = selectControlNumberTargets(
    { ...makeObservation(entries, { readOnly: true, occlusionVerified: false }), sessionType: 'wayland' },
    { area: AREA },
  )
  assert.equal(selected.items.length, 0)
  assert.equal(selected.reason, 'wayland_window_coordinates')
})
