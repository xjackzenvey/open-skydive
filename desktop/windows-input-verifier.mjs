// Read-only Windows UI Automation (UIA) input target verifier for #178.
// Strictly local, read-only, authorization-gated, and lazy-loaded:
// - Never reads ValuePattern::CurrentValue or binds SetValue / SetFocus.
// - Never touches the clipboard, simulates keyboard/mouse, clicks, moves focus, or sends.
// - Never returns, logs, or throws actual field text or expected text.
// - AbortSignal cancels before/between synchronous COM calls; it cannot preempt
//   an already-entered blocking native COM call inside the current thread.
import { randomUUID } from 'node:crypto'
import {
  WIN_CONTROL_TYPE,
  isSensitiveControl,
  physicalRectToDip,
  projectWindowsToDip,
  resolveForegroundWindow,
  sanitizeText,
  winAxApi,
} from './ax-windows.mjs'

const DEFAULT_BUDGET_MS = 500
const MAX_PARENT_HOPS = 12

const ALLOWED_INPUT_CONTROL_TYPES = new Set([WIN_CONTROL_TYPE.EDIT, WIN_CONTROL_TYPE.DOCUMENT])

export const VERIFIER_FAILURE_REASONS = Object.freeze({
  UNSUPPORTED_PLATFORM: 'unsupported_platform',
  DISPOSED: 'disposed',
  ABORTED: 'aborted',
  TIMEOUT: 'timeout',
  UNAUTHORIZED: 'unauthorized',
  AUTHORIZATION_MISMATCH: 'authorization_mismatch',
  INVALID_TOKEN: 'invalid_token',
  INVALID_WINDOW: 'invalid_window',
  INVALID_EXPECTED_TEXT: 'invalid_expected_text',
  SCOPE_REVOKED: 'scope_revoked',
  UIA_UNAVAILABLE: 'uia_unavailable',
  ACCESS_DENIED: 'access_denied',
  WINDOW_CHANGED: 'window_changed',
  WINDOW_UNCONFIRMED: 'window_unconfirmed',
  NO_FOCUSED_WINDOW: 'no_focused_window',
  FOCUS_NOT_CONFIRMED: 'focus_not_confirmed',
  TARGET_OCCLUDED: 'target_occluded',
  TARGET_OUT_OF_AREA: 'target_out_of_area',
  SENSITIVE_TARGET: 'sensitive_target',
  READ_ONLY_CONTROL: 'read_only_control',
  UNSUPPORTED_CONTROL_TYPE: 'unsupported_control_type',
  CONTROL_IDENTITY_UNAVAILABLE: 'control_identity_unavailable',
  CONTROL_CHANGED: 'control_changed',
  TARGET_HINT_MISMATCH: 'target_hint_mismatch',
  TEXT_PATTERN_UNSUPPORTED: 'text_pattern_unsupported',
  CARET_UNSUPPORTED_VALUE_ONLY: 'caret_unsupported_value_only',
  SELECTION_UNSUPPORTED: 'selection_unsupported',
  SELECTION_NON_EMPTY: 'selection_non_empty',
  CARET_UNCONFIRMED: 'caret_unconfirmed',
  CARET_MOVED: 'caret_moved',
  INITIAL_NOT_EMPTY: 'initial_not_empty',
  FIELD_EMPTY: 'field_empty',
  TEXT_MISMATCH: 'text_mismatch',
  INVALID_UTF16_BOUNDARY: 'invalid_utf16_boundary',
  CRLF_BOUNDARY_SPLIT: 'crlf_boundary_split',
  PLATFORM_ERROR: 'platform_error',
})

const validRect = (r) =>
  !!r &&
  Number.isFinite(r.x) &&
  Number.isFinite(r.y) &&
  Number.isFinite(r.width) &&
  Number.isFinite(r.height) &&
  r.width > 0 &&
  r.height > 0

const rectsIntersect = (a, b) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

const rectContained = (inner, outer) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height

function isHighSurrogate(unit) {
  return unit >= 0xd800 && unit <= 0xdbff
}

function isLowSurrogate(unit) {
  return unit >= 0xdc00 && unit <= 0xdfff
}

function isValidUtf16Boundary(text, utf16Offset) {
  if (typeof text !== 'string' || !Number.isInteger(utf16Offset)) return false
  if (utf16Offset < 0 || utf16Offset > text.length) return false
  if (utf16Offset === 0 || utf16Offset === text.length) return true
  return !(isHighSurrogate(text.charCodeAt(utf16Offset - 1)) && isLowSurrogate(text.charCodeAt(utf16Offset)))
}

function utf16OffsetToCodePointOffset(text, utf16Offset) {
  if (!isValidUtf16Boundary(text, utf16Offset)) return null
  let cp = 0
  for (let i = 0; i < utf16Offset; ) {
    const code = text.codePointAt(i)
    i += code > 0xffff ? 2 : 1
    cp++
  }
  return cp
}

// Normalizes window references explicitly so desktop/windows.mjs focusToken ("hwnd:pid")
// and desktop/ax-windows.mjs windowId ("pid:hwnd") are never confused.
export function normalizeWindowTarget(spec) {
  if (typeof spec === 'string') {
    const trimmed = spec.trim()
    const parts = trimmed.split(':')
    if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null
    const hwnd = parts[0]
    const pid = Number(parts[1])
    if (!Number.isInteger(pid) || pid <= 0) return null
    return { pid, hwnd, windowId: `${pid}:${hwnd}`, focusToken: `${hwnd}:${pid}` }
  }
  if (!spec || typeof spec !== 'object') return null
  if (spec.pid != null && spec.hwnd != null) {
    const pid = Number(spec.pid)
    const hwnd = String(spec.hwnd)
    if (!Number.isInteger(pid) || pid <= 0 || !/^\d+$/.test(hwnd)) return null
    return { pid, hwnd, windowId: `${pid}:${hwnd}`, focusToken: `${hwnd}:${pid}` }
  }
  if (typeof spec.windowId === 'string') {
    const parts = spec.windowId.split(':')
    if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null
    const pid = Number(parts[0])
    const hwnd = parts[1]
    if (!Number.isInteger(pid) || pid <= 0) return null
    return { pid, hwnd, windowId: `${pid}:${hwnd}`, focusToken: `${hwnd}:${pid}` }
  }
  if (typeof spec.focusToken === 'string') {
    return normalizeWindowTarget(spec.focusToken)
  }
  return null
}

function normalizeAuthId(value) {
  if (typeof value === 'string') return value.trim() ? value : null
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

function validateAuthorization(auth) {
  if (!auth || typeof auth !== 'object') return null
  if (auth.granted !== true) return null
  const taskId = normalizeAuthId(auth.taskId)
  const approvalId = normalizeAuthId(auth.approvalId)
  if (taskId == null && approvalId == null) return null
  const scopeId = normalizeAuthId(auth.scopeId)
  return { taskId, approvalId, scopeId }
}

function validateScopeRequest(scope, savedScope = null) {
  if (scope?.shared === false) return VERIFIER_FAILURE_REASONS.SCOPE_REVOKED
  if (scope?.area !== undefined && scope?.area !== null && !validRect(scope.area)) {
    return VERIFIER_FAILURE_REASONS.SCOPE_REVOKED
  }
  if (savedScope) {
    if (savedScope.requiredShared && scope?.shared !== true) return VERIFIER_FAILURE_REASONS.SCOPE_REVOKED
    if (savedScope.hadArea && !validRect(scope?.area)) return VERIFIER_FAILURE_REASONS.SCOPE_REVOKED
    if (savedScope.displayId != null && scope?.display?.id !== savedScope.displayId) {
      return VERIFIER_FAILURE_REASONS.SCOPE_REVOKED
    }
  }
  return null
}

function extractScopeGeometry(scope) {
  const mapping = { display: scope?.display ?? null, displays: scope?.displays ?? null }
  const panelRects = (scope?.panels ?? (scope?.panel ? [scope.panel] : [])).filter(validRect)
  const maskRects = panelRects.concat(Array.isArray(scope?.maskRects) ? scope.maskRects.filter(validRect) : [])
  return { mapping, maskRects }
}

function checkControlGeometry(rect, scope, occluders, maskRects, mapping) {
  const hasArea = validRect(scope?.area)
  const allMasks = maskRects.concat(occluders || [])
  if (!hasArea && allMasks.length === 0) return null
  const dipRect = validRect(rect) ? physicalRectToDip(rect, mapping) : null
  if (!validRect(dipRect)) {
    return hasArea ? VERIFIER_FAILURE_REASONS.TARGET_OUT_OF_AREA : VERIFIER_FAILURE_REASONS.TARGET_OCCLUDED
  }
  if (hasArea && !rectContained(dipRect, scope.area)) {
    return VERIFIER_FAILURE_REASONS.TARGET_OUT_OF_AREA
  }
  if (allMasks.some((m) => rectsIntersect(dipRect, m))) {
    return VERIFIER_FAILURE_REASONS.TARGET_OCCLUDED
  }
  return null
}

function validateParentChain(api, elem, expectedHwnd, expectedPid, budget, signal) {
  const parents = []
  try {
    let cursor = elem
    let reachedWindow = false
    for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
      if (signal?.aborted) return VERIFIER_FAILURE_REASONS.ABORTED
      if (budget.expired()) return VERIFIER_FAILURE_REASONS.TIMEOUT
      const parent = api.getParent(cursor)
      if (!parent) break
      parents.push(parent)
      if (signal?.aborted) return VERIFIER_FAILURE_REASONS.ABORTED
      if (budget.expired()) return VERIFIER_FAILURE_REASONS.TIMEOUT
      const pInfo = api.getElementInfo(parent)
      if (signal?.aborted) return VERIFIER_FAILURE_REASONS.ABORTED
      if (budget.expired()) return VERIFIER_FAILURE_REASONS.TIMEOUT
      if (!pInfo) return VERIFIER_FAILURE_REASONS.WINDOW_UNCONFIRMED
      if (pInfo.accessDenied) return VERIFIER_FAILURE_REASONS.ACCESS_DENIED
      if (isSensitiveControl(pInfo)) return VERIFIER_FAILURE_REASONS.SENSITIVE_TARGET
      if (pInfo.processId && pInfo.processId !== expectedPid) return VERIFIER_FAILURE_REASONS.WINDOW_CHANGED
      if (pInfo.nativeWindowHandle && String(pInfo.nativeWindowHandle) === expectedHwnd) {
        reachedWindow = true
        break
      }
      if (pInfo.controlType === WIN_CONTROL_TYPE.WINDOW) {
        if (pInfo.nativeWindowHandle && String(pInfo.nativeWindowHandle) !== expectedHwnd) {
          return VERIFIER_FAILURE_REASONS.WINDOW_CHANGED
        }
        // If nativeWindowHandle is missing on an inner WINDOW element, do NOT assume
        // it matches expectedHwnd — continue walking upward to confirm expectedHwnd.
      }
      cursor = parent
    }
    return reachedWindow ? null : VERIFIER_FAILURE_REASONS.WINDOW_UNCONFIRMED
  } finally {
    for (const p of parents) api.release(p)
  }
}

// Strict, zero-normalization comparison between expectedText and readTextState().
// Never includes actual or expected text in returned objects or exceptions.
export function compareVerifiedText(expectedText, textState) {
  if (typeof expectedText !== 'string' || expectedText.length === 0) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.INVALID_EXPECTED_TEXT }
  }
  if (!textState || textState.ok !== true || typeof textState.text !== 'string') {
    return { status: 'unknown', reason: textState?.reason || VERIFIER_FAILURE_REASONS.PLATFORM_ERROR }
  }
  if (textState.isReadOnly !== false) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.READ_ONLY_CONTROL }
  }
  if (textState.selectionCount !== 1) {
    return {
      status: 'unknown',
      reason:
        textState.selectionCount > 1
          ? VERIFIER_FAILURE_REASONS.SELECTION_NON_EMPTY
          : VERIFIER_FAILURE_REASONS.SELECTION_UNSUPPORTED,
    }
  }
  if (textState.selectionEmpty !== true) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.SELECTION_NON_EMPTY }
  }
  if (textState.patterns?.textPattern2) {
    if (
      textState.caretActive !== true ||
      textState.caretDegenerate !== true ||
      textState.caretMatchesSelection !== true
    ) {
      return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.CARET_UNCONFIRMED }
    }
  }
  if (!Number.isInteger(textState.selectionStartUtf16) || !Number.isInteger(textState.selectionEndUtf16)) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.CARET_UNCONFIRMED }
  }
  const fieldText = textState.text
  if (!isValidUtf16Boundary(fieldText, textState.selectionStartUtf16)) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.INVALID_UTF16_BOUNDARY }
  }
  if (textState.caretAtEnd !== true || textState.selectionStartUtf16 !== textState.selectionEndUtf16 ||
      textState.selectionEndUtf16 !== fieldText.length) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.CARET_MOVED }
  }
  if (fieldText === expectedText) {
    return { status: 'complete' }
  }
  if (fieldText.length === 0) {
    return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.FIELD_EMPTY }
  }
  if (expectedText.startsWith(fieldText)) {
    if (!isValidUtf16Boundary(expectedText, fieldText.length)) {
      return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.INVALID_UTF16_BOUNDARY }
    }
    if (
      fieldText.endsWith('\r') &&
      expectedText.length > fieldText.length &&
      expectedText.charCodeAt(fieldText.length) === 0x0a
    ) {
      return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.CRLF_BOUNDARY_SPLIT }
    }
    const prefixLength = utf16OffsetToCodePointOffset(expectedText, fieldText.length)
    if (prefixLength == null || prefixLength <= 0) {
      return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.INVALID_UTF16_BOUNDARY }
    }
    return { status: 'prefix', prefixLength }
  }
  return { status: 'unknown', reason: VERIFIER_FAILURE_REASONS.TEXT_MISMATCH }
}

function unknown(reason) {
  return { status: 'unknown', reason }
}

export function createWindowsInputVerifier({
  api: injectedApi = null,
  apiFactory = winAxApi,
  platform = process.platform,
  now = () => performance.now(),
  defaultBudgetMs = DEFAULT_BUDGET_MS,
  excludePid = process.pid,
} = {}) {
  let api = injectedApi
  let disposed = false
  const entries = new Map()

  function ensureApi() {
    if (disposed) return { ok: false, reason: VERIFIER_FAILURE_REASONS.DISPOSED }
    if (!api && platform !== 'win32') {
      return { ok: false, reason: VERIFIER_FAILURE_REASONS.UNSUPPORTED_PLATFORM }
    }
    let created = null
    try {
      const candidate = api ?? (created = apiFactory())
      if (candidate.isSupported && !candidate.isSupported()) {
        if (created) {
          try {
            created.close?.()
          } catch {}
        }
        return { ok: false, reason: VERIFIER_FAILURE_REASONS.UNSUPPORTED_PLATFORM }
      }
      if (!candidate.isAvailable || !candidate.isAvailable()) {
        if (created) {
          try {
            created.close?.()
          } catch {}
        }
        return { ok: false, reason: VERIFIER_FAILURE_REASONS.UIA_UNAVAILABLE }
      }
      if (!api) api = created
      return { ok: true, api }
    } catch {
      if (created) {
        try {
          created.close?.()
        } catch {}
      }
      return { ok: false, reason: VERIFIER_FAILURE_REASONS.PLATFORM_ERROR }
    }
  }

  function makeBudget(budgetMs) {
    const deadline = now() + Math.max(1, budgetMs ?? defaultBudgetMs)
    return { expired: () => now() >= deadline }
  }

  function inspectFocusedControl(a, win, scope, targetHint, budget, signal) {
    if (signal?.aborted) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ABORTED }
    if (budget.expired()) return { ok: false, reason: VERIFIER_FAILURE_REASONS.TIMEOUT }

    const { mapping, maskRects } = extractScopeGeometry(scope)

    const rawOnScreen = a.onScreenWindows()
    if (signal?.aborted) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ABORTED }
    if (budget.expired()) return { ok: false, reason: VERIFIER_FAILURE_REASONS.TIMEOUT }

    const onScreen = projectWindowsToDip(rawOnScreen, mapping)
    const fg = resolveForegroundWindow(a, win.pid, onScreen, {
      expectedWindowId: win.windowId,
      excludePid,
    })
    if (!fg.ok) {
      return { ok: false, reason: fg.reason || VERIFIER_FAILURE_REASONS.WINDOW_UNCONFIRMED }
    }

    const focusedRes = a.getFocusedElement()
    const ref = focusedRes?.ref || null
    let transferred = false
    try {
      if (signal?.aborted) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ABORTED }
      if (budget.expired()) return { ok: false, reason: VERIFIER_FAILURE_REASONS.TIMEOUT }
      if (focusedRes?.accessDenied) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ACCESS_DENIED }
      if (!ref) return { ok: false, reason: VERIFIER_FAILURE_REASONS.FOCUS_NOT_CONFIRMED }

      const info = a.getElementInfo(ref)
      if (signal?.aborted) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ABORTED }
      if (budget.expired()) return { ok: false, reason: VERIFIER_FAILURE_REASONS.TIMEOUT }
      if (!info) return { ok: false, reason: VERIFIER_FAILURE_REASONS.FOCUS_NOT_CONFIRMED }
      if (info.accessDenied) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ACCESS_DENIED }
      // Check sensitive/password status BEFORE reading any text, automationId, or pattern.
      if (isSensitiveControl(info)) return { ok: false, reason: VERIFIER_FAILURE_REASONS.SENSITIVE_TARGET }
      if (info.processId !== win.pid) return { ok: false, reason: VERIFIER_FAILURE_REASONS.WINDOW_CHANGED }
      if (info.hasKeyboardFocus !== true) return { ok: false, reason: VERIFIER_FAILURE_REASONS.FOCUS_NOT_CONFIRMED }
      if (info.isEnabled === false) return { ok: false, reason: VERIFIER_FAILURE_REASONS.READ_ONLY_CONTROL }
      if (info.isOffscreen === true) return { ok: false, reason: VERIFIER_FAILURE_REASONS.TARGET_OCCLUDED }
      if (!ALLOWED_INPUT_CONTROL_TYPES.has(info.controlType)) {
        return { ok: false, reason: VERIFIER_FAILURE_REASONS.UNSUPPORTED_CONTROL_TYPE }
      }

      const geomErr = checkControlGeometry(info.rect, scope, fg.occluders, maskRects, mapping)
      if (geomErr) return { ok: false, reason: geomErr }

      // Confirm the focused control belongs to the expected HWND and has no sensitive ancestor.
      if (!info.nativeWindowHandle || String(info.nativeWindowHandle) !== win.hwnd) {
        const parentErr = validateParentChain(a, ref, win.hwnd, win.pid, budget, signal)
        if (parentErr) return { ok: false, reason: parentErr }
      }

      if (signal?.aborted) return { ok: false, reason: VERIFIER_FAILURE_REASONS.ABORTED }
      if (budget.expired()) return { ok: false, reason: VERIFIER_FAILURE_REASONS.TIMEOUT }

      const runtimeId = a.getRuntimeId?.(ref)
      if (!runtimeId || typeof runtimeId !== 'string') {
        return { ok: false, reason: VERIFIER_FAILURE_REASONS.CONTROL_IDENTITY_UNAVAILABLE }
      }
      const automationId = sanitizeText(a.getAutomationId?.(ref) || '', 120) || ''
      const frameworkId = sanitizeText(a.getFrameworkId?.(ref) || '', 60) || ''
      const className = sanitizeText(info.className || '', 120) || ''
      const nativeWindowHandle = info.nativeWindowHandle ? String(info.nativeWindowHandle) : null

      // Trusted host binding check (optional). Never accept model-supplied target IDs directly.
      const trustedBinding = targetHint?.binding
      if (trustedBinding && typeof trustedBinding === 'object') {
        if (trustedBinding.windowId && trustedBinding.windowId !== win.windowId) {
          return { ok: false, reason: VERIFIER_FAILURE_REASONS.TARGET_HINT_MISMATCH }
        }
        if (trustedBinding.nativeId && trustedBinding.nativeId !== automationId) {
          return { ok: false, reason: VERIFIER_FAILURE_REASONS.TARGET_HINT_MISMATCH }
        }
      }

      const identity = {
        windowId: win.windowId,
        pid: win.pid,
        hwnd: win.hwnd,
        runtimeId,
        controlType: info.controlType,
        automationId,
        className,
        frameworkId,
        nativeWindowHandle,
      }

      transferred = true
      return { ok: true, ref, owned: true, identity, fg }
    } finally {
      if (ref && !transferred) a.release(ref)
    }
  }

  function identitiesMatch(saved, current) {
    return (
      saved.windowId === current.windowId &&
      saved.pid === current.pid &&
      saved.hwnd === current.hwnd &&
      saved.runtimeId === current.runtimeId &&
      saved.controlType === current.controlType &&
      saved.automationId === current.automationId &&
      saved.className === current.className &&
      saved.frameworkId === current.frameworkId &&
      saved.nativeWindowHandle === current.nativeWindowHandle
    )
  }

  function verifyPostReadStability(a, targetRef, win, scope, expectedIdentity, budget, signal) {
    // Repeat every pre-read check so privacy, geometry and focus rules cannot drift.
    const current = inspectFocusedControl(a, win, scope, null, budget, signal)
    if (!current.ok) return current.reason
    try {
      if (!identitiesMatch(expectedIdentity, current.identity) || a.equal?.(targetRef, current.ref) !== true)
        return VERIFIER_FAILURE_REASONS.CONTROL_CHANGED
      if (signal?.aborted) return VERIFIER_FAILURE_REASONS.ABORTED
      if (budget.expired()) return VERIFIER_FAILURE_REASONS.TIMEOUT
      return null
    } finally {
      a.release(current.ref)
    }
  }

  async function capture(request = {}) {
    if (disposed) return unknown(VERIFIER_FAILURE_REASONS.DISPOSED)
    const signal = request?.signal
    if (signal?.aborted) return unknown(VERIFIER_FAILURE_REASONS.ABORTED)

    const auth = validateAuthorization(request?.authorization)
    if (!auth) return unknown(VERIFIER_FAILURE_REASONS.UNAUTHORIZED)
    const scopeErr = validateScopeRequest(request?.scope)
    if (scopeErr) return unknown(scopeErr)
    if (typeof request?.expectedText !== 'string' || request.expectedText.length === 0 || request.expectedText.length > 500) {
      return unknown(VERIFIER_FAILURE_REASONS.INVALID_EXPECTED_TEXT)
    }
    const win = normalizeWindowTarget(request?.window)
    if (!win) return unknown(VERIFIER_FAILURE_REASONS.INVALID_WINDOW)

    const ready = ensureApi()
    if (!ready.ok) return unknown(ready.reason)

    const a = ready.api
    const budget = makeBudget(request?.budgetMs)
    let targetRef = null
    try {
      const inspected = inspectFocusedControl(a, win, request?.scope, request?.targetHint, budget, signal)
      if (!inspected.ok) return unknown(inspected.reason)
      targetRef = inspected.ref

      if (signal?.aborted) return unknown(VERIFIER_FAILURE_REASONS.ABORTED)
      if (budget.expired()) return unknown(VERIFIER_FAILURE_REASONS.TIMEOUT)

      const textState = a.readTextState(targetRef, { authorized: true, maxLength: 1 })
      if (signal?.aborted) return unknown(VERIFIER_FAILURE_REASONS.ABORTED)
      if (budget.expired()) return unknown(VERIFIER_FAILURE_REASONS.TIMEOUT)
      if (!textState?.ok) {
        return unknown(textState?.reason || VERIFIER_FAILURE_REASONS.PLATFORM_ERROR)
      }
      if (textState.isReadOnly !== false) return unknown(VERIFIER_FAILURE_REASONS.READ_ONLY_CONTROL)
      if (textState.selectionCount !== 1) {
        return unknown(
          textState.selectionCount > 1
            ? VERIFIER_FAILURE_REASONS.SELECTION_NON_EMPTY
            : VERIFIER_FAILURE_REASONS.SELECTION_UNSUPPORTED,
        )
      }
      if (textState.selectionEmpty !== true) return unknown(VERIFIER_FAILURE_REASONS.SELECTION_NON_EMPTY)
      if (textState.patterns?.textPattern2) {
        if (
          textState.caretActive !== true ||
          textState.caretDegenerate !== true ||
          textState.caretMatchesSelection !== true
        ) {
          return unknown(VERIFIER_FAILURE_REASONS.CARET_UNCONFIRMED)
        }
      }
      if (typeof textState.text !== 'string' || textState.text.length !== 0) {
        return unknown(VERIFIER_FAILURE_REASONS.INITIAL_NOT_EMPTY)
      }
      if (
        textState.selectionStartUtf16 !== 0 ||
        textState.selectionEndUtf16 !== 0 ||
        textState.caretAtEnd !== true
      ) {
        return unknown(VERIFIER_FAILURE_REASONS.CARET_UNCONFIRMED)
      }

      const stabilityErr = verifyPostReadStability(
        a,
        targetRef,
        win,
        request?.scope,
        inspected.identity,
        budget,
        signal,
      )
      if (stabilityErr) return unknown(stabilityErr)

      const token = randomUUID()
      entries.set(token, {
        auth,
        identity: inspected.identity,
        scope: {
          requiredShared: request?.scope?.shared === true,
          hadArea: validRect(request?.scope?.area),
          displayId: request?.scope?.display?.id ?? null,
        },
        expectedText: request.expectedText,
      })
      return { status: 'captured', token }
    } catch {
      return unknown(VERIFIER_FAILURE_REASONS.PLATFORM_ERROR)
    } finally {
      if (targetRef) a.release(targetRef)
    }
  }

  async function check(request = {}) {
    if (disposed) return unknown(VERIFIER_FAILURE_REASONS.DISPOSED)
    const signal = request?.signal
    if (signal?.aborted) return unknown(VERIFIER_FAILURE_REASONS.ABORTED)

    const token = request?.token
    const entry = typeof token === 'string' ? entries.get(token) : null
    if (!entry) return unknown(VERIFIER_FAILURE_REASONS.INVALID_TOKEN)

    const checkAuth = validateAuthorization(request?.authorization)
    if (
      !checkAuth ||
      checkAuth.taskId !== entry.auth.taskId ||
      checkAuth.approvalId !== entry.auth.approvalId ||
      checkAuth.scopeId !== entry.auth.scopeId
    ) {
      return unknown(VERIFIER_FAILURE_REASONS.AUTHORIZATION_MISMATCH)
    }
    const scopeErr = validateScopeRequest(request?.scope, entry.scope)
    if (scopeErr) return unknown(scopeErr)

    const win = normalizeWindowTarget(request?.window)
    if (!win) return unknown(VERIFIER_FAILURE_REASONS.INVALID_WINDOW)
    if (win.windowId !== entry.identity.windowId) {
      return unknown(VERIFIER_FAILURE_REASONS.WINDOW_CHANGED)
    }

    const ready = ensureApi()
    if (!ready.ok) return unknown(ready.reason)

    const a = ready.api
    const budget = makeBudget(request?.budgetMs)
    let targetRef = null
    try {
      const inspected = inspectFocusedControl(a, win, request?.scope, request?.targetHint, budget, signal)
      if (!inspected.ok) return unknown(inspected.reason)
      targetRef = inspected.ref

      if (!identitiesMatch(entry.identity, inspected.identity)) {
        return unknown(VERIFIER_FAILURE_REASONS.CONTROL_CHANGED)
      }

      if (signal?.aborted) return unknown(VERIFIER_FAILURE_REASONS.ABORTED)
      if (budget.expired()) return unknown(VERIFIER_FAILURE_REASONS.TIMEOUT)

      const textState = a.readTextState(targetRef, {
        authorized: true,
        // One extra character distinguishes an exact match from a longer document.
        maxLength: entry.expectedText.length + 1,
      })
      if (signal?.aborted) return unknown(VERIFIER_FAILURE_REASONS.ABORTED)
      if (budget.expired()) return unknown(VERIFIER_FAILURE_REASONS.TIMEOUT)

      const stabilityErr = verifyPostReadStability(
        a,
        targetRef,
        win,
        request?.scope,
        entry.identity,
        budget,
        signal,
      )
      if (stabilityErr) return unknown(stabilityErr)

      return compareVerifiedText(entry.expectedText, textState)
    } catch {
      return unknown(VERIFIER_FAILURE_REASONS.PLATFORM_ERROR)
    } finally {
      if (targetRef) a.release(targetRef)
    }
  }

  function release(token) {
    if (typeof token !== 'string') return false
    const entry = entries.get(token)
    if (!entry) return false
    entry.expectedText = ''
    entry.identity = null
    entry.auth = null
    entry.scope = null
    entries.delete(token)
    return true
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const entry of entries.values()) {
      entry.expectedText = ''
      entry.identity = null
      entry.auth = null
      entry.scope = null
    }
    entries.clear()
    try {
      api?.close?.()
    } catch {}
    api = null
  }

  return {
    capture,
    check,
    release,
    dispose,
  }
}
