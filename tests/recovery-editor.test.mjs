import test from 'node:test'
import assert from 'node:assert/strict'
import {
  codePointLength,
  createRecoveryEditor,
  utf16OffsetToCodePointOffset,
} from './helpers/recovery-editor.mjs'
import { RECOVERY_SCENARIOS, getRecoveryScenario } from './fixtures/recovery-scenarios.mjs'

function makeAuth(overrides = {}) {
  return { granted: true, taskId: 'task-1', approvalId: 'appr-1', scopeId: 'scope-1', ...overrides }
}

test('recovery-editor fixture reproduces every scenario in RECOVERY_SCENARIOS without hidden writes or sends', async () => {
  for (const scenario of RECOVERY_SCENARIOS) {
    const editor = createRecoveryEditor(scenario.initialOptions ?? {})
    const verifier = editor.createVerifier()
    const auth = makeAuth({ taskId: `task-${scenario.id}` })
    const windowSpec = { windowId: editor.getWindowId() }

    const cap = await verifier.capture({
      authorization: auth,
      window: windowSpec,
      scope: { shared: true },
      expectedText: scenario.expectedText,
    })

    if (scenario.expectedCapture) {
      assert.deepEqual(cap, scenario.expectedCapture, `${scenario.id}: capture mismatch`)
      assert.equal(editor.getText(), scenario.expectedFieldText, `${scenario.id}: field text`)
      assert.equal(editor.getRecord().sendCount, 0)
      continue
    }

    assert.equal(cap.status, 'captured', `${scenario.id}: expected capture to succeed`)
    scenario.apply(editor)

    assert.equal(editor.getText(), scenario.expectedFieldText, `${scenario.id}: field text mismatch`)

    const res = await verifier.check({
      token: cap.token,
      authorization: auth,
      window: windowSpec,
      scope: { shared: true },
    })
    assert.deepEqual(res, scenario.expectedCheck, `${scenario.id}: check mismatch`)

    if (res.status === 'prefix') {
      const actualSuffix = Array.from(scenario.expectedText).slice(res.prefixLength).join('')
      assert.equal(actualSuffix, scenario.allowedSuffix, `${scenario.id}: suffix mismatch`)
    } else if (res.status === 'unknown') {
      assert.equal(res.reason, scenario.pauseReason, `${scenario.id}: pauseReason mismatch`)
    }

    // Confirm check() never mutates text or triggers send.
    assert.equal(editor.getText(), scenario.expectedFieldText, `${scenario.id}: check mutated text`)
    assert.equal(editor.getRecord().sendCount, 0, `${scenario.id}: unexpected send`)
    assert.equal(editor.getRecord().sendTriggered, false, `${scenario.id}: unexpected sendTriggered`)

    // Confirm field text is never leaked in verifier results.
    if (scenario.expectedFieldText) {
      assert.equal(JSON.stringify(res).includes(scenario.expectedFieldText), false, `${scenario.id}: leaked field text`)
    }
    verifier.dispose()
  }

  // Coincidental manual prefix limitation is documented explicitly rather than masked.
  const coincidental = getRecoveryScenario('manual_edit_coincidental_prefix')
  assert.ok(coincidental.evidenceLimitation && coincidental.evidenceLimitation.includes('Snapshot-only'))
})

test('effect and acknowledgement are independently controllable for prefix, delayed full ack, and late abort callbacks', async () => {
  const editor = createRecoveryEditor()
  const verifier = editor.createVerifier()
  const auth = makeAuth({ taskId: 'race-task' })
  const cap = await verifier.capture({
    authorization: auth,
    window: { windowId: editor.getWindowId() },
    scope: { shared: true },
    expectedText: '发布🚀完成👍',
  })
  assert.equal(cap.status, 'captured')

  // Track progress callbacks and simulate Session passing host.perform + AbortSignal.
  const progressEvents = []
  let activeHandle = null
  const perform = editor.createPerformHandler((handle) => {
    activeHandle = handle
  })

  const ac = new AbortController()
  const runPromise = perform(
    { name: 'type', text: '发布🚀完成👍' },
    { desktop: true },
    ac.signal,
    () => {},
    () => {},
    () => {},
    (p) => progressEvents.push(p),
  )

  // 1. Prefix lands in buffer while perform() Promise is still pending.
  activeHandle.applyPrefix(3)
  assert.equal(activeHandle.settled, false)
  assert.equal(editor.getText(), '发布🚀')
  assert.equal(utf16OffsetToCodePointOffset(editor.getText(), editor.getText().length), 3)
  assert.deepEqual(progressEvents.at(-1), { dispatched: 3 })

  // 2. Remaining text lands (full text present) while ack is still withheld.
  activeHandle.applyAll({ reportProgress: false })
  assert.equal(activeHandle.settled, false)
  assert.equal(editor.getText(), '发布🚀完成👍')
  assert.equal(codePointLength(editor.getText()), 6)
  const checkFull = await verifier.check({
    token: cap.token,
    authorization: auth,
    window: { windowId: editor.getWindowId() },
    scope: { shared: true },
  })
  assert.deepEqual(checkFull, { status: 'complete' })

  // 3. Caller aborts and a late progress callback arrives afterwards.
  ac.abort(Error('cancelled'))
  assert.equal(activeHandle.aborted, true)
  activeHandle.triggerLateCallback({ dispatched: 3, uncertain: true })
  assert.equal(editor.getRecord().lateCallbacks.length, 1)
  assert.equal(editor.getRecord().performCount, 1)
  assert.equal(editor.getRecord().typePerformCount, 1)

  activeHandle.reject(ac.signal.reason)
  await assert.rejects(() => runPromise, /cancelled/)
  verifier.dispose()
})

test('same-window field switch preserves windowId/focusToken while separating buffers and identities', async () => {
  const editor = createRecoveryEditor({ windowId: '5000:1001', focusToken: '1001:5000', fieldId: 'title' })
  const verifier = editor.createVerifier()
  const auth = makeAuth({ taskId: 'field-switch' })

  const cap = await verifier.capture({
    authorization: auth,
    window: { focusToken: editor.getFocusToken() },
    scope: { shared: true },
    expectedText: 'Title',
  })
  assert.equal(cap.status, 'captured')
  editor.typeCodePoints('Title', 2)

  const beforeWindow = editor.getWindowId()
  const beforeFocusToken = editor.getFocusToken()
  editor.switchField('body', { text: 'existing body' })

  assert.equal(editor.getWindowId(), beforeWindow)
  assert.equal(editor.getFocusToken(), beforeFocusToken)
  assert.equal(editor.getFieldId(), 'body')
  assert.equal(editor.getText(), 'existing body')

  const res = await verifier.check({
    token: cap.token,
    authorization: auth,
    window: { focusToken: editor.getFocusToken() },
    scope: { shared: true },
  })
  assert.deepEqual(res, { status: 'unknown', reason: 'control_changed' })

  // Switching back keeps original field buffer intact.
  editor.switchField('title')
  assert.equal(editor.getText(), 'Ti')
  const backRes = await verifier.check({
    token: cap.token,
    authorization: auth,
    window: { focusToken: editor.getFocusToken() },
    scope: { shared: true },
  })
  assert.deepEqual(backRes, { status: 'prefix', prefixLength: 2 })
  verifier.dispose()
})

test('input mode unavailability, window switch, focus loss, and token lifecycle fail closed', async () => {
  const editor = createRecoveryEditor()
  const verifier = editor.createVerifier()
  const auth = makeAuth({ taskId: 'modes' })

  editor.setInputModeAvailable({ textPatternSupported: false })
  assert.deepEqual(
    await verifier.capture({
      authorization: auth,
      window: { windowId: editor.getWindowId() },
      scope: { shared: true },
      expectedText: 'abc',
    }),
    { status: 'unknown', reason: 'text_pattern_unsupported' },
  )

  editor.setInputModeAvailable({ textPatternSupported: true, caretSupported: false })
  assert.deepEqual(
    await verifier.capture({
      authorization: auth,
      window: { windowId: editor.getWindowId() },
      scope: { shared: true },
      expectedText: 'abc',
    }),
    { status: 'unknown', reason: 'caret_unsupported_value_only' },
  )

  editor.setInputModeAvailable({ textPatternSupported: true, caretSupported: true, readOnly: true })
  assert.deepEqual(
    await verifier.capture({
      authorization: auth,
      window: { windowId: editor.getWindowId() },
      scope: { shared: true },
      expectedText: 'abc',
    }),
    { status: 'unknown', reason: 'read_only_control' },
  )

  editor.setInputModeAvailable({ readOnly: false })
  const cap = await verifier.capture({
    authorization: auth,
    window: { windowId: editor.getWindowId() },
    scope: { shared: true },
    expectedText: 'abc',
  })
  assert.equal(cap.status, 'captured')

  // Cross-task token reuse rejected.
  assert.deepEqual(
    await verifier.check({
      token: cap.token,
      authorization: makeAuth({ taskId: 'other-task' }),
      window: { windowId: editor.getWindowId() },
      scope: { shared: true },
    }),
    { status: 'unknown', reason: 'authorization_mismatch' },
  )

  // Focus loss and window switch.
  editor.setFocused(false)
  assert.deepEqual(
    await verifier.check({
      token: cap.token,
      authorization: auth,
      window: { windowId: editor.getWindowId() },
      scope: { shared: true },
    }),
    { status: 'unknown', reason: 'focus_not_confirmed' },
  )
  editor.setFocused(true)
  editor.switchWindow('6000:2002', { text: '' })
  assert.deepEqual(
    await verifier.check({
      token: cap.token,
      authorization: auth,
      window: { windowId: '5000:1001' },
      scope: { shared: true },
    }),
    { status: 'unknown', reason: 'window_changed' },
  )

  // Release clears token.
  assert.equal(verifier.release(cap.token), true)
  assert.equal(verifier.release(cap.token), false)
  assert.deepEqual(
    await verifier.check({
      token: cap.token,
      authorization: auth,
      window: { windowId: '5000:1001' },
      scope: { shared: true },
    }),
    { status: 'unknown', reason: 'invalid_token' },
  )
})
