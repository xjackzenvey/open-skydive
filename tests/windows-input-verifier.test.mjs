// Mocked unit tests for desktop/windows-input-verifier.mjs.
// NOTE: These tests use injected fakes and DO NOT prove real Windows UIA editor capability.
// Real Windows capability evidence is collected separately via tools/check-windows-input-verifier.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { WIN_CONTROL_TYPE } from '../desktop/ax-windows.mjs'
import {
  VERIFIER_FAILURE_REASONS,
  compareVerifiedText,
  createWindowsInputVerifier,
  normalizeWindowTarget,
} from '../desktop/windows-input-verifier.mjs'

function makeFakeVerifierApi({
  supported = true,
  available = true,
  foregroundHwnd = '1001',
  windows = [{ hwnd: '1001', pid: 5000, rect: { x: 0, y: 0, width: 1200, height: 800 } }],
  focusedNode = null,
  nodes = new Map(),
  textStateFn = null,
  throwOn = null,
  onReadTextState = null,
  onGetParent = null,
  onGetElementInfo = null,
  onGetRuntimeId = null,
  onOnScreenWindows = null,
  onGetFocusedElement = null,
} = {}) {
  const retained = new Map()
  let nextToken = 0
  let closed = false
  let textReads = 0
  let writeCalls = 0
  let doubleReleases = 0
  let parentCalls = 0
  const calls = []

  const makeRef = (id) => {
    const ref = { id, token: ++nextToken }
    retained.set(ref.token, id)
    return ref
  }

  const nodeOf = (ref) => nodes.get(ref?.id)

  const api = {
    get activeRefs() {
      return retained.size
    },
    get doubleReleases() {
      return doubleReleases
    },
    get closed() {
      return closed
    },
    get textReads() {
      return textReads
    },
    get writeCalls() {
      return writeCalls
    },
    calls,
    windows,
    foregroundHwnd,
    focusedNode,
    isSupported: () => supported,
    isAvailable: () => available,
    onScreenWindows() {
      calls.push('onScreenWindows')
      onOnScreenWindows?.(api)
      if (throwOn === 'onScreenWindows') throw Error('secret-throw-text')
      return api.windows.map((w) => ({ ...w, rect: { ...w.rect } }))
    },
    getForegroundWindow() {
      calls.push('getForegroundWindow')
      return api.foregroundHwnd
    },
    getFocusedElement() {
      calls.push('getFocusedElement')
      onGetFocusedElement?.(api)
      if (throwOn === 'getFocusedElement') throw Error('secret-throw-text')
      if (!api.focusedNode || !nodes.has(api.focusedNode)) return { ref: null }
      if (nodes.get(api.focusedNode).focusAccessDenied) return { ref: null, accessDenied: true }
      return { ref: makeRef(api.focusedNode) }
    },
    getElementInfo(ref) {
      calls.push(['getElementInfo', ref?.id])
      onGetElementInfo?.(ref, api)
      if (throwOn === 'getElementInfo') throw Error('secret-throw-text')
      const n = nodeOf(ref)
      if (!n) return null
      if (n.accessDenied) return { accessDenied: true }
      return {
        controlType: n.controlType ?? WIN_CONTROL_TYPE.EDIT,
        processId: n.pid ?? 5000,
        isPassword: n.isPassword === true,
        hasKeyboardFocus: n.focused !== false,
        isEnabled: n.enabled !== false,
        isOffscreen: n.offscreen === true,
        nativeWindowHandle: Object.prototype.hasOwnProperty.call(n, 'hwnd') ? n.hwnd : '1001',
        rect: Object.prototype.hasOwnProperty.call(n, 'rect')
          ? n.rect
            ? { ...n.rect }
            : null
          : { x: 40, y: 40, width: 300, height: 100 },
        className: n.className ?? 'Edit',
        ariaRole: n.ariaRole ?? '',
        localizedControlType: n.localizedControlType ?? 'edit',
      }
    },
    getParent(ref) {
      parentCalls++
      calls.push(['getParent', ref?.id])
      onGetParent?.(parentCalls, ref, api)
      if (throwOn === 'getParent') throw Error('secret-throw-text')
      const p = nodeOf(ref)?.parent
      return p ? makeRef(p) : null
    },
    getRuntimeId(ref) {
      calls.push(['getRuntimeId', ref?.id])
      onGetRuntimeId?.(ref, api)
      if (throwOn === 'getRuntimeId') throw Error('secret-throw-text')
      return nodeOf(ref)?.runtimeId ?? null
    },
    getAutomationId(ref) {
      calls.push(['getAutomationId', ref?.id])
      return nodeOf(ref)?.automationId ?? ''
    },
    getFrameworkId(ref) {
      calls.push(['getFrameworkId', ref?.id])
      return nodeOf(ref)?.frameworkId ?? 'Win32'
    },
    equal(a, b) {
      return Boolean(a && b && a.id === b.id)
    },
    readTextState(ref, opts = {}) {
      textReads++
      calls.push(['readTextState', ref?.id, opts.authorized])
      onReadTextState?.(ref, api)
      if (throwOn === 'readTextState') throw Error('SUPER_SECRET_FIELD_VALUE')
      if (opts.authorized !== true) return { ok: false, reason: 'unauthorized' }
      const n = nodeOf(ref)
      if (isSensitiveNode(n)) return { ok: false, reason: 'sensitive_target' }
      if (textStateFn) return textStateFn(n)
      const text = n?.text ?? ''
      const start = n?.selectionStartUtf16 ?? text.length
      const end = n?.selectionEndUtf16 ?? start
      return {
        ok: true,
        patterns: n?.patterns ?? { textPattern2: true, textPattern: true, valuePattern: true },
        supportedSelection: n?.supportedSelection ?? 1,
        isReadOnly: n?.isReadOnly ?? false,
        text,
        selectionCount: n?.selectionCount ?? 1,
        selectionEmpty: start === end,
        selectionStartUtf16: start,
        selectionEndUtf16: end,
        selectionAtStart: start === 0,
        selectionAtEnd: end === text.length,
        caretActive: n?.caretActive ?? true,
        caretDegenerate: n?.caretDegenerate ?? start === end,
        caretMatchesSelection: n?.caretMatchesSelection ?? true,
        caretAtEnd: n?.caretAtEnd ?? (start === end && end === text.length),
      }
    },
    // Guard against accidental mutation/write calls.
    setValue() {
      writeCalls++
      throw Error('must never write')
    },
    setFocus() {
      writeCalls++
      throw Error('must never focus')
    },
    release(ref) {
      if (!ref) return
      if (!retained.has(ref.token)) {
        doubleReleases++
        return
      }
      retained.delete(ref.token)
    },
    close() {
      closed = true
    },
  }
  return api
}

function isSensitiveNode(n) {
  return Boolean(
    n?.isPassword ||
      /password|secure/i.test(n?.className ?? '') ||
      /password|secure/i.test(n?.ariaRole ?? ''),
  )
}

function makeEditNode(overrides = {}) {
  return {
    controlType: WIN_CONTROL_TYPE.EDIT,
    pid: 5000,
    hwnd: '1001',
    runtimeId: '42.1001.1',
    automationId: 'editor-main',
    className: 'Edit',
    frameworkId: 'Win32',
    text: '',
    ...overrides,
  }
}

function auth(overrides = {}) {
  return { granted: true, taskId: 'task-1', approvalId: 'appr-1', scopeId: 'scope-1', ...overrides }
}

test('non-Windows platforms never invoke native apiFactory', async () => {
  let factoryCalls = 0
  const verifier = createWindowsInputVerifier({
    platform: 'darwin',
    apiFactory: () => {
      factoryCalls++
      throw Error('must not load DLLs on macOS')
    },
  })
  const res = await verifier.capture({
    authorization: auth(),
    window: { windowId: '5000:1001' },
    expectedText: 'hello',
  })
  assert.deepEqual(res, { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.UNSUPPORTED_PLATFORM })
  assert.equal(factoryCalls, 0)
  verifier.dispose()
})

test('normalizeWindowTarget preserves hwnd:pid focusToken vs pid:hwnd windowId distinction', () => {
  assert.deepEqual(normalizeWindowTarget('1001:5000'), {
    hwnd: '1001',
    pid: 5000,
    windowId: '5000:1001',
    focusToken: '1001:5000',
  })
  assert.deepEqual(normalizeWindowTarget({ windowId: '5000:1001' }), {
    hwnd: '1001',
    pid: 5000,
    windowId: '5000:1001',
    focusToken: '1001:5000',
  })
  assert.deepEqual(normalizeWindowTarget({ pid: 5000, hwnd: '1001' }), {
    hwnd: '1001',
    pid: 5000,
    windowId: '5000:1001',
    focusToken: '1001:5000',
  })
  assert.equal(normalizeWindowTarget('bad'), null)
  assert.equal(normalizeWindowTarget({ windowId: '0:1001' }), null)
})

test('unauthorized capture performs zero native calls and zero text reads', async () => {
  let factoryCalls = 0
  const verifier = createWindowsInputVerifier({
    platform: 'win32',
    apiFactory: () => {
      factoryCalls++
      return makeFakeVerifierApi()
    },
  })
  for (const badAuth of [undefined, null, { granted: false, taskId: 't1' }, { granted: true }]) {
    const res = await verifier.capture({
      authorization: badAuth,
      window: { windowId: '5000:1001' },
      expectedText: '项目计划',
    })
    assert.deepEqual(res, { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.UNAUTHORIZED })
  }
  assert.equal(factoryCalls, 0)
})

test('capture only probes for emptiness and verification reads at most one extra character', async () => {
  const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes: new Map([['e1', makeEditNode()]]) })
  const read = api.readTextState
  const limits = []
  api.readTextState = (ref, opts) => {
    limits.push(opts.maxLength)
    return read(ref, opts)
  }
  const verifier = createWindowsInputVerifier({ api })
  const request = { authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'a😀' }
  const { token } = await verifier.capture(request)
  await verifier.check({ ...request, token })
  assert.deepEqual(limits, [1, request.expectedText.length + 1])
  verifier.dispose()
})

test('capture rejects initially non-empty, sensitive/unknown-password, read-only, unsupported, and ValuePattern-only controls', async () => {
  // 1. Initially non-empty
  {
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes: new Map([['e1', makeEditNode({ text: 'existing' })]]),
    })
    const v = createWindowsInputVerifier({ api })
    assert.deepEqual(
      await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
      { status: 'unknown', reason: 'initial_not_empty' },
    )
    assert.equal(api.activeRefs, 0)
    assert.equal(api.writeCalls, 0)
  }

  // 2. Password field and unknown password property (isPassword fails closed to true) stop BEFORE readTextState
  for (const overrides of [
    { isPassword: true },
    { className: 'PasswordBox', isPassword: false },
    { ariaRole: 'password', isPassword: false },
  ]) {
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes: new Map([['e1', makeEditNode(overrides)]]),
    })
    const v = createWindowsInputVerifier({ api })
    assert.deepEqual(
      await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'secret' }),
      { status: 'unknown', reason: 'sensitive_target' },
    )
    assert.equal(api.textReads, 0)
    assert.equal(api.activeRefs, 0)
    assert.equal(api.writeCalls, 0)
  }

  // 3. ValuePattern-only (no TextPattern) MUST return unknown (cannot verify caret/insertion point)
  {
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes: new Map([['e1', makeEditNode()]]),
      textStateFn: () => ({
        ok: false,
        reason: 'caret_unsupported_value_only',
        patterns: { textPattern2: false, textPattern: false, valuePattern: true },
      }),
    })
    const v = createWindowsInputVerifier({ api })
    assert.deepEqual(
      await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
      { status: 'unknown', reason: 'caret_unsupported_value_only' },
    )
    assert.equal(api.activeRefs, 0)
    assert.equal(api.writeCalls, 0)
  }

  // 4. TextPattern completely unsupported
  {
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes: new Map([['e1', makeEditNode()]]),
      textStateFn: () => ({
        ok: false,
        reason: 'text_pattern_unsupported',
        patterns: { textPattern2: false, textPattern: false, valuePattern: false },
      }),
    })
    const v = createWindowsInputVerifier({ api })
    assert.deepEqual(
      await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
      { status: 'unknown', reason: 'text_pattern_unsupported' },
    )
    assert.equal(api.activeRefs, 0)
  }

  // 5. Read-only control
  {
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes: new Map([['e1', makeEditNode({ isReadOnly: true })]]),
    })
    const v = createWindowsInputVerifier({ api })
    assert.deepEqual(
      await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
      { status: 'unknown', reason: 'read_only_control' },
    )
    assert.equal(api.activeRefs, 0)
  }
})

test('check verifies complete text, Chinese/emoji prefixes, strict CRLF, caret/selection, edits, and identity/window/focus changes', async () => {
  const nodes = new Map([
    ['e1', makeEditNode({ text: '' })],
    ['e2', makeEditNode({ runtimeId: '42.1001.2', automationId: 'editor-other', text: '' })],
  ])
  const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes })
  const v = createWindowsInputVerifier({ api })
  const scope = { shared: true, area: { x: 0, y: 0, width: 1200, height: 800 } }
  const expected = '发布🚀完成👍'

  const cap = await v.capture({
    authorization: auth(),
    window: { focusToken: '1001:5000' },
    targetHint: { binding: { windowId: '5000:1001', nativeId: 'editor-main' } },
    scope,
    expectedText: expected,
  })
  assert.equal(cap.status, 'captured')

  // Partial emoji prefix: 3 code points, 4 UTF-16 code units.
  nodes.get('e1').text = '发布🚀'
  nodes.get('e1').selectionStartUtf16 = 4
  nodes.get('e1').selectionEndUtf16 = 4
  const prefixRes = await v.check({
    token: cap.token,
    authorization: auth(),
    window: { focusToken: '1001:5000' },
    scope,
  })
  assert.deepEqual(prefixRes, { status: 'prefix', prefixLength: 3 })
  assert.equal(JSON.stringify(prefixRes).includes('发布'), false)

  // Complete text
  nodes.get('e1').text = expected
  nodes.get('e1').selectionStartUtf16 = expected.length
  nodes.get('e1').selectionEndUtf16 = expected.length
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'complete' },
  )

  // Surrogate-split caret
  nodes.get('e1').text = '发布🚀'
  nodes.get('e1').selectionStartUtf16 = 3
  nodes.get('e1').selectionEndUtf16 = 3
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'invalid_utf16_boundary' },
  )

  // Caret moved away from end
  nodes.get('e1').selectionStartUtf16 = 1
  nodes.get('e1').selectionEndUtf16 = 1
  nodes.get('e1').caretAtEnd = false
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'caret_moved' },
  )

  // Non-empty selection
  nodes.get('e1').selectionStartUtf16 = 0
  nodes.get('e1').selectionEndUtf16 = 2
  nodes.get('e1').caretAtEnd = true
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'selection_non_empty' },
  )

  // Manual edit (diverged text)
  nodes.get('e1').text = '手动修改'
  nodes.get('e1').selectionStartUtf16 = 4
  nodes.get('e1').selectionEndUtf16 = 4
  const edited = await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope })
  assert.deepEqual(edited, { status: 'unknown', reason: 'text_mismatch' })
  assert.equal(JSON.stringify(edited).includes('手动修改'), false)

  // Cleared field
  nodes.get('e1').text = ''
  nodes.get('e1').selectionStartUtf16 = 0
  nodes.get('e1').selectionEndUtf16 = 0
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'field_empty' },
  )

  // Same window, different control runtimeId
  api.focusedNode = 'e2'
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'control_changed' },
  )

  // Window changed
  api.focusedNode = 'e1'
  api.foregroundHwnd = '2002'
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'window_changed' },
  )

  // Focus lost
  api.foregroundHwnd = '1001'
  nodes.get('e1').focused = false
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope }),
    { status: 'unknown', reason: 'focus_not_confirmed' },
  )

  // Scope revoked
  nodes.get('e1').focused = true
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: auth(),
      window: { windowId: '5000:1001' },
      scope: { shared: false },
    }),
    { status: 'unknown', reason: 'scope_revoked' },
  )

  // No write/focus operations anywhere
  assert.equal(api.writeCalls, 0)
  assert.equal(api.activeRefs, 0)
  v.dispose()
  assert.equal(api.closed, true)
})

test('compareVerifiedText forbids newline normalization and catches split CRLF boundaries', () => {
  const mkState = (text) => ({
    ok: true,
    patterns: { textPattern2: true, textPattern: true, valuePattern: true },
    isReadOnly: false,
    text,
    selectionCount: 1,
    selectionEmpty: true,
    selectionStartUtf16: text.length,
    selectionEndUtf16: text.length,
    caretActive: true,
    caretDegenerate: true,
    caretMatchesSelection: true,
    caretAtEnd: true,
  })
  assert.equal(compareVerifiedText('ab', { ...mkState('ab'), selectionStartUtf16: 0 }).status, 'unknown')
  assert.equal(compareVerifiedText('ab', { ...mkState('ab'), isReadOnly: null }).status, 'unknown')
  assert.deepEqual(compareVerifiedText('a\nb', mkState('a\r\nb')), { status: 'unknown', reason: 'text_mismatch' })
  assert.deepEqual(compareVerifiedText('a\r\nb', mkState('a\r')), { status: 'unknown', reason: 'crlf_boundary_split' })
  assert.deepEqual(compareVerifiedText('a\r\nb', mkState('a\r\n')), { status: 'prefix', prefixLength: 3 })
  assert.deepEqual(compareVerifiedText('a\r\nb', mkState('a\r\nb')), { status: 'complete' })
})

test('cancellation, token isolation, release/dispose, and platform errors fail closed without leaking text', async () => {
  const nodes = new Map([['e1', makeEditNode({ text: '' })]])
  const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes })
  const v = createWindowsInputVerifier({ api })

  // Pre-aborted signal
  const preAborted = AbortSignal.abort(Error('stop'))
  assert.deepEqual(
    await v.capture({
      authorization: auth(),
      window: { windowId: '5000:1001' },
      expectedText: 'SECRET_ABC',
      signal: preAborted,
    }),
    { status: 'unknown', reason: 'aborted' },
  )

  const cap = await v.capture({
    authorization: auth({ taskId: 't1', approvalId: 'a1' }),
    window: { windowId: '5000:1001' },
    expectedText: 'SECRET_ABC',
  })
  assert.equal(cap.status, 'captured')

  // Cross-task reuse rejected
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: auth({ taskId: 't2', approvalId: 'a1' }),
      window: { windowId: '5000:1001' },
    }),
    { status: 'unknown', reason: 'authorization_mismatch' },
  )

  // Invalid / unknown token
  assert.deepEqual(
    await v.check({
      token: 'nonexistent',
      authorization: auth(),
      window: { windowId: '5000:1001' },
    }),
    { status: 'unknown', reason: 'invalid_token' },
  )

  // Platform throw inside readTextState never leaks secret text
  const throwApi = makeFakeVerifierApi({
    focusedNode: 'e1',
    nodes: new Map([['e1', makeEditNode({ text: 'SUPER_SECRET_FIELD_VALUE' })]]),
    throwOn: 'readTextState',
  })
  const vThrow = createWindowsInputVerifier({ api: throwApi })
  const throwRes = await vThrow.capture({
    authorization: auth(),
    window: { windowId: '5000:1001' },
    expectedText: 'SUPER_SECRET_FIELD_VALUE',
  })
  assert.deepEqual(throwRes, { status: 'unknown', reason: 'platform_error' })
  assert.equal(JSON.stringify(throwRes).includes('SUPER_SECRET'), false)
  assert.equal(throwApi.activeRefs, 0)
  vThrow.dispose()

  // Release invalidates token; dispose invalidates verifier and closes api.
  assert.equal(v.release(cap.token), true)
  assert.equal(v.release(cap.token), false)
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' } }),
    { status: 'unknown', reason: 'invalid_token' },
  )
  v.dispose()
  v.dispose()
  assert.equal(api.closed, true)
  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
  assert.deepEqual(
    await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
    { status: 'unknown', reason: 'disposed' },
  )
})

test('target switching edge cases: same-PID window switch, null-HWND WINDOW ancestors, frameworkId/hwnd change, and mid-read TOCTOU', async () => {
  // 1. Different top-level window of same process (pid: 5000, hwnd: 2002)
  {
    const nodes = new Map([['e1', makeEditNode({ text: '' })]])
    const api = makeFakeVerifierApi({
      foregroundHwnd: '1001',
      windows: [
        { hwnd: '2002', pid: 5000, rect: { x: 200, y: 200, width: 400, height: 300 } },
        { hwnd: '1001', pid: 5000, rect: { x: 0, y: 0, width: 1200, height: 800 } },
      ],
      focusedNode: 'e1',
      nodes,
    })
    const v = createWindowsInputVerifier({ api })
    const cap = await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' })
    assert.equal(cap.status, 'captured')
    const readsBefore = api.textReads
    api.foregroundHwnd = '2002'
    assert.deepEqual(
      await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' } }),
      { status: 'unknown', reason: 'window_changed' },
    )
    assert.equal(api.textReads, readsBefore)
    assert.equal(api.activeRefs, 0)
    assert.equal(api.doubleReleases, 0)
    v.dispose()
  }

  // 2. Nested WINDOW ancestor with null nativeWindowHandle must NOT confirm expectedHwnd
  {
    const nodes = new Map([
      ['e1', makeEditNode({ hwnd: null, parent: 'innerWin', text: '' })],
      ['innerWin', { controlType: WIN_CONTROL_TYPE.WINDOW, pid: 5000, hwnd: null, parent: null }],
    ])
    const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes })
    const v = createWindowsInputVerifier({ api })
    assert.deepEqual(
      await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
      { status: 'unknown', reason: 'window_unconfirmed' },
    )
    assert.equal(api.textReads, 0)
    assert.equal(api.activeRefs, 0)
    assert.equal(api.doubleReleases, 0)
    v.dispose()
  }

  // 3. Nested WINDOW ancestor with null hwnd that DOES sit under expectedHwnd walks upward and succeeds
  {
    const nodes = new Map([
      ['e1', makeEditNode({ hwnd: null, parent: 'innerWin', text: '' })],
      ['innerWin', { controlType: WIN_CONTROL_TYPE.WINDOW, pid: 5000, hwnd: null, parent: 'outerWin' }],
      ['outerWin', { controlType: WIN_CONTROL_TYPE.WINDOW, pid: 5000, hwnd: '1001', parent: null }],
    ])
    const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes })
    const v = createWindowsInputVerifier({ api })
    const cap = await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' })
    assert.equal(cap.status, 'captured')
    assert.equal(api.activeRefs, 0)
    assert.equal(api.doubleReleases, 0)
    v.dispose()
  }

  // 4. frameworkId and nativeWindowHandle mismatch both report control_changed with zero text reads
  for (const mutate of [
    (n) => {
      n.frameworkId = 'WPF'
    },
    (n) => {
      n.hwnd = '9999'
    },
  ]) {
    const node = makeEditNode({ text: '', parent: 'outerWin' })
    const nodes = new Map([
      ['e1', node],
      ['outerWin', { controlType: WIN_CONTROL_TYPE.WINDOW, pid: 5000, hwnd: '1001', parent: null }],
    ])
    const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes })
    const v = createWindowsInputVerifier({ api })
    const cap = await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' })
    assert.equal(cap.status, 'captured')
    const readsBefore = api.textReads
    mutate(node)
    assert.deepEqual(
      await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' } }),
      { status: 'unknown', reason: 'control_changed' },
    )
    assert.equal(api.textReads, readsBefore)
    assert.equal(api.activeRefs, 0)
    assert.equal(api.doubleReleases, 0)
    v.dispose()
  }

  // 5. Mid-readTextState TOCTOU: window switch, control switch, and foreign occluder appearing mid-read
  for (const scenario of [
    {
      name: 'window_changed',
      mutate: (api) => {
        api.foregroundHwnd = '2002'
      },
      expected: 'window_changed',
    },
    {
      name: 'control_changed',
      mutate: (api) => {
        api.focusedNode = 'e2'
      },
      expected: 'control_changed',
    },
    {
      name: 'target_occluded',
      mutate: (api) => {
        api.windows.unshift({ hwnd: '3003', pid: 8888, rect: { x: 20, y: 20, width: 200, height: 150 } })
      },
      expected: 'target_occluded',
    },
  ]) {
    let shouldMutate = false
    const nodes = new Map([
      ['e1', makeEditNode({ text: '' })],
      ['e2', makeEditNode({ runtimeId: '42.1001.2', text: '' })],
    ])
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes,
      onReadTextState: (_ref, a) => {
        if (shouldMutate) scenario.mutate(a)
      },
    })
    const v = createWindowsInputVerifier({ api })
    const cap = await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' })
    assert.equal(cap.status, 'captured', scenario.name)
    nodes.get('e1').text = 'abc'
    nodes.get('e1').selectionStartUtf16 = 3
    nodes.get('e1').selectionEndUtf16 = 3
    shouldMutate = true
    assert.deepEqual(
      await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' } }),
      { status: 'unknown', reason: scenario.expected },
      scenario.name,
    )
    assert.equal(api.activeRefs, 0, scenario.name)
    assert.equal(api.doubleReleases, 0, scenario.name)
    v.dispose()
  }
})

test('sharing revocation, missing rect fail-closed, and HiDPI 125% coordinate checks', async () => {
  const display125 = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1536, height: 960 },
    scaleFactor: 1.25,
    physicalOrigin: { x: 0, y: 0 },
  }
  const nodes = new Map([
    [
      'e1',
      makeEditNode({
        text: '',
        // Physical rect: (125, 125, 250x100) => DIP (100, 100, 200x80) at 125%
        rect: { x: 125, y: 125, width: 250, height: 100 },
      }),
    ],
  ])
  const api = makeFakeVerifierApi({
    windows: [{ hwnd: '1001', pid: 5000, rect: { x: 0, y: 0, width: 1920, height: 1200 } }],
    focusedNode: 'e1',
    nodes,
  })
  const v = createWindowsInputVerifier({ api })
  const scopedArea = { x: 80, y: 80, width: 300, height: 200 }
  const goodScope = { shared: true, area: scopedArea, display: display125, displays: [display125] }

  // Capture with invalid area fails before any native calls
  assert.deepEqual(
    await v.capture({
      authorization: auth(),
      window: { windowId: '5000:1001' },
      scope: { shared: true, area: { x: 0, y: 0, width: 0, height: 0 } },
      expectedText: 'abc',
    }),
    { status: 'unknown', reason: 'scope_revoked' },
  )
  assert.equal(api.calls.length, 0)

  // Capture with valid 125% DIP scope succeeds
  const cap = await v.capture({
    authorization: auth(),
    window: { windowId: '5000:1001' },
    scope: goodScope,
    expectedText: 'abc',
  })
  assert.equal(cap.status, 'captured')
  const callsAfterCap = api.calls.length

  // Omitting scope, dropping shared:true, dropping area, invalid area, or switching display.id all fail closed with 0 native calls
  for (const badScope of [
    undefined,
    {},
    { shared: false, area: scopedArea, display: display125 },
    { shared: true, display: display125 },
    { shared: true, area: { x: 0, y: 0, width: -10, height: 20 }, display: display125 },
    { shared: true, area: scopedArea, display: { ...display125, id: 2 }, displays: [{ ...display125, id: 2 }] },
  ]) {
    assert.deepEqual(
      await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope: badScope }),
      { status: 'unknown', reason: 'scope_revoked' },
    )
  }
  assert.equal(api.calls.length, callsAfterCap)

  // Shrinking DIP area excludes control (0 text reads)
  const readsBefore = api.textReads
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: auth(),
      window: { windowId: '5000:1001' },
      scope: { ...goodScope, area: { x: 0, y: 0, width: 120, height: 120 } },
    }),
    { status: 'unknown', reason: 'target_out_of_area' },
  )
  assert.equal(api.textReads, readsBefore)

  // Foreign physical occluder intersecting DIP rect (100,100,200x80) blocks check (0 text reads)
  api.windows.unshift({ hwnd: '2002', pid: 7777, rect: { x: 200, y: 150, width: 150, height: 150 } })
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope: goodScope }),
    { status: 'unknown', reason: 'target_occluded' },
  )
  assert.equal(api.textReads, readsBefore)
  api.windows.shift()

  // Missing info.rect with scope.area fails closed (target_out_of_area, 0 text reads)
  nodes.get('e1').rect = null
  assert.deepEqual(
    await v.check({ token: cap.token, authorization: auth(), window: { windowId: '5000:1001' }, scope: goodScope }),
    { status: 'unknown', reason: 'target_out_of_area' },
  )
  assert.equal(api.textReads, readsBefore)

  // Missing info.rect with foreign occluder (no scope.area) fails closed (target_occluded, 0 text reads)
  const apiNoArea = makeFakeVerifierApi({
    windows: [
      { hwnd: '2002', pid: 7777, rect: { x: 0, y: 0, width: 100, height: 100 } },
      { hwnd: '1001', pid: 5000, rect: { x: 0, y: 0, width: 1200, height: 800 } },
    ],
    focusedNode: 'e1',
    nodes: new Map([['e1', makeEditNode({ text: '', rect: null })]]),
  })
  const vNoArea = createWindowsInputVerifier({ api: apiNoArea })
  assert.deepEqual(
    await vNoArea.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' }),
    { status: 'unknown', reason: 'target_occluded' },
  )
  assert.equal(apiNoArea.textReads, 0)
  assert.equal(apiNoArea.activeRefs, 0)
  assert.equal(apiNoArea.doubleReleases, 0)
  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
  vNoArea.dispose()
  v.dispose()
})

test('approval-period focus roundtrip, numeric approvalId, and strict granted===true on check', async () => {
  const nodes = new Map([
    ['e1', makeEditNode({ text: '' })],
    ['e2', makeEditNode({ runtimeId: '42.1001.2', automationId: 'other', text: '' })],
    ['btn', { controlType: WIN_CONTROL_TYPE.BUTTON, pid: 5000, hwnd: '1001', runtimeId: '42.1001.3', className: 'Button' }],
    ['pwd', makeEditNode({ runtimeId: '42.1001.4', isPassword: true, className: 'PasswordBox', text: '' })],
  ])
  const api = makeFakeVerifierApi({
    windows: [
      { hwnd: '9999', pid: 9001, rect: { x: 200, y: 200, width: 300, height: 150 } },
      { hwnd: '1001', pid: 5000, rect: { x: 0, y: 0, width: 1200, height: 800 } },
    ],
    foregroundHwnd: '1001',
    focusedNode: 'e1',
    nodes,
  })
  const v = createWindowsInputVerifier({ api })

  // Numeric approvalId works cleanly and matches stringified form on check
  const cap = await v.capture({
    authorization: { granted: true, taskId: 'task-num', approvalId: 42 },
    window: { windowId: '5000:1001' },
    expectedText: '项目计划',
  })
  assert.equal(cap.status, 'captured')

  // granted: undefined on check MUST be rejected with zero native calls
  const callsBeforeAuth = api.calls.length
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: { taskId: 'task-num', approvalId: 42 },
      window: { windowId: '5000:1001' },
    }),
    { status: 'unknown', reason: 'authorization_mismatch' },
  )
  assert.equal(api.calls.length, callsBeforeAuth)

  // Approval popup steals focus -> window_changed, 0 text reads, token stays valid
  nodes.get('e1').text = '项目'
  nodes.get('e1').selectionStartUtf16 = 2
  nodes.get('e1').selectionEndUtf16 = 2
  api.foregroundHwnd = '9999'
  const readsBefore = api.textReads
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: { granted: true, taskId: 'task-num', approvalId: '42' },
      window: { windowId: '5000:1001' },
    }),
    { status: 'unknown', reason: 'window_changed' },
  )
  assert.equal(api.textReads, readsBefore)

  // Focus returns to wrong controls in same window -> rejected with 0 text reads
  api.foregroundHwnd = '1001'
  for (const [nodeId, expectedReason] of [
    ['e2', 'control_changed'],
    ['btn', 'unsupported_control_type'],
    ['pwd', 'sensitive_target'],
  ]) {
    api.focusedNode = nodeId
    assert.deepEqual(
      await v.check({
        token: cap.token,
        authorization: { granted: true, taskId: 'task-num', approvalId: 42 },
        window: { windowId: '5000:1001' },
      }),
      { status: 'unknown', reason: expectedReason },
    )
    assert.equal(api.textReads, readsBefore)
  }

  // Focus returns to original control with selection / moved caret -> rejected
  api.focusedNode = 'e1'
  nodes.get('e1').selectionStartUtf16 = 0
  nodes.get('e1').selectionEndUtf16 = 2
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: { granted: true, taskId: 'task-num', approvalId: 42 },
      window: { windowId: '5000:1001' },
    }),
    { status: 'unknown', reason: 'selection_non_empty' },
  )
  nodes.get('e1').selectionStartUtf16 = 1
  nodes.get('e1').selectionEndUtf16 = 1
  nodes.get('e1').caretAtEnd = false
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: { granted: true, taskId: 'task-num', approvalId: 42 },
      window: { windowId: '5000:1001' },
    }),
    { status: 'unknown', reason: 'caret_moved' },
  )

  // Focus returns cleanly with caret at end -> succeeds
  nodes.get('e1').selectionStartUtf16 = 2
  nodes.get('e1').selectionEndUtf16 = 2
  nodes.get('e1').caretAtEnd = true
  assert.deepEqual(
    await v.check({
      token: cap.token,
      authorization: { granted: true, taskId: 'task-num', approvalId: 42 },
      window: { windowId: '5000:1001' },
    }),
    { status: 'prefix', prefixLength: 2 },
  )
  assert.equal(api.writeCalls, 0)
  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
  v.dispose()
})

test('resource release across throws, mid-call aborts at every stage, and lazy apiFactory init failure', async () => {
  // 1. Throws at each discrete UIA stage leak zero refs and zero text
  for (const stage of ['onScreenWindows', 'getFocusedElement', 'getElementInfo', 'getParent', 'getRuntimeId', 'readTextState']) {
    const nodes = new Map([
      ['e1', makeEditNode({ hwnd: stage === 'getParent' ? null : '1001', parent: 'p1', text: '' })],
      ['p1', { controlType: WIN_CONTROL_TYPE.PANE, pid: 5000, hwnd: null, parent: 'p2' }],
      ['p2', { controlType: WIN_CONTROL_TYPE.WINDOW, pid: 5000, hwnd: '1001', parent: null }],
    ])
    const api = makeFakeVerifierApi({ focusedNode: 'e1', nodes, throwOn: stage })
    const v = createWindowsInputVerifier({ api })
    const res = await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'SECRET' })
    assert.deepEqual(res, { status: 'unknown', reason: 'platform_error' }, stage)
    assert.equal(api.activeRefs, 0, stage)
    assert.equal(api.doubleReleases, 0, stage)
    v.dispose()
  }

  // 2. Mid-call aborts during parent chain hop 2 and post-read stability recheck release every ref
  for (const abortStage of ['parentHop2', 'focused', 'postRead']) {
    const ctrl = new AbortController()
    let readCount = 0
    const nodes = new Map([
      ['e1', makeEditNode({ hwnd: abortStage === 'parentHop2' ? null : '1001', parent: 'p1', text: '' })],
      ['p1', { controlType: WIN_CONTROL_TYPE.PANE, pid: 5000, hwnd: null, parent: 'p2' }],
      ['p2', { controlType: WIN_CONTROL_TYPE.WINDOW, pid: 5000, hwnd: '1001', parent: null }],
    ])
    const api = makeFakeVerifierApi({
      focusedNode: 'e1',
      nodes,
      onGetParent: (count) => {
        if (abortStage === 'parentHop2' && count === 2) ctrl.abort()
      },
      onGetFocusedElement: () => {
        if (abortStage === 'focused') ctrl.abort()
      },
      onOnScreenWindows: () => {
        if (abortStage === 'postRead' && readCount > 0) ctrl.abort()
      },
      onReadTextState: () => {
        readCount++
      },
    })
    const v = createWindowsInputVerifier({ api })
    const res = await v.capture({
      authorization: auth(),
      window: { windowId: '5000:1001' },
      expectedText: 'SECRET',
      signal: ctrl.signal,
    })
    assert.deepEqual(res, { status: 'unknown', reason: 'aborted' }, abortStage)
    assert.equal(api.activeRefs, 0, abortStage)
    assert.equal(api.doubleReleases, 0, abortStage)
    v.dispose()
  }

  // 3. Lazy apiFactory closes created handle immediately when isAvailable() returns false or throws
  for (const mode of ['unavailable', 'throw']) {
    let closedCount = 0
    let factoryCalls = 0
    const v = createWindowsInputVerifier({
      platform: 'win32',
      apiFactory: () => {
        factoryCalls++
        return {
          isSupported: () => true,
          isAvailable: () => {
            if (mode === 'throw') throw Error('boom')
            return false
          },
          close: () => {
            closedCount++
          },
        }
      },
    })
    const res = await v.capture({ authorization: auth(), window: { windowId: '5000:1001' }, expectedText: 'abc' })
    assert.equal(res.status, 'unknown')
    assert.equal(res.reason, mode === 'throw' ? 'platform_error' : 'uia_unavailable')
    assert.equal(factoryCalls, 1)
    assert.equal(closedCount, 1)
    v.dispose()
  }
})
