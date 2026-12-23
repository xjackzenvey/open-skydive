// Test-only controllable virtual editor fixture for #178 recovery verification.
// Pure in-memory state machine: never touches the real desktop, never calls
// production input APIs, never loads Windows DLLs, and never uses timed sleeps.
import { randomUUID } from 'node:crypto'

export function createDeferred() {
  let resolve
  let reject
  let settled = false
  const promise = new Promise((res, rej) => {
    resolve = (value) => {
      if (settled) return
      settled = true
      res(value)
    }
    reject = (reason) => {
      if (settled) return
      settled = true
      rej(reason)
    }
  })
  return {
    promise,
    resolve,
    reject,
    get settled() {
      return settled
    },
  }
}

export function codePointLength(text) {
  return Array.from(String(text ?? '')).length
}

function isLowSurrogate(unit) {
  return unit >= 0xdc00 && unit <= 0xdfff
}

function isHighSurrogate(unit) {
  return unit >= 0xd800 && unit <= 0xdbff
}

export function isValidUtf16Boundary(text, utf16Offset) {
  if (typeof text !== 'string' || !Number.isInteger(utf16Offset)) return false
  if (utf16Offset < 0 || utf16Offset > text.length) return false
  if (utf16Offset === 0 || utf16Offset === text.length) return true
  return !(isHighSurrogate(text.charCodeAt(utf16Offset - 1)) && isLowSurrogate(text.charCodeAt(utf16Offset)))
}

export function utf16OffsetToCodePointOffset(text, utf16Offset) {
  if (!isValidUtf16Boundary(text, utf16Offset)) return null
  let cp = 0
  for (let i = 0; i < utf16Offset; ) {
    const code = text.codePointAt(i)
    i += code > 0xffff ? 2 : 1
    cp++
  }
  return cp
}

export function codePointOffsetToUtf16Offset(text, cpOffset) {
  if (typeof text !== 'string' || !Number.isInteger(cpOffset) || cpOffset < 0) return null
  const chars = Array.from(text)
  if (cpOffset > chars.length) return null
  return chars.slice(0, cpOffset).join('').length
}

function normalizeWindowSpec(spec) {
  if (typeof spec === 'string') {
    const trimmed = spec.trim()
    if (!trimmed) return null
    const parts = trimmed.split(':')
    if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null
    // Bare strings follow desktop/windows.mjs focusToken convention ("hwnd:pid").
    return { hwnd: parts[0], pid: Number(parts[1]), windowId: `${Number(parts[1])}:${parts[0]}`, focusToken: trimmed }
  }
  if (!spec || typeof spec !== 'object') return null
  if (spec.pid != null && spec.hwnd != null) {
    const pid = Number(spec.pid)
    const hwnd = String(spec.hwnd)
    if (!Number.isInteger(pid) || pid <= 0 || !/^\d+$/.test(hwnd)) return null
    return { pid, hwnd, windowId: `${pid}:${hwnd}`, focusToken: `${hwnd}:${pid}` }
  }
  if (typeof spec.windowId === 'string') {
    const [pidPart, hwndPart] = spec.windowId.split(':')
    const pid = Number(pidPart)
    if (!hwndPart || !/^\d+$/.test(hwndPart) || !Number.isInteger(pid) || pid <= 0) return null
    return { pid, hwnd: hwndPart, windowId: `${pid}:${hwndPart}`, focusToken: `${hwndPart}:${pid}` }
  }
  if (typeof spec.focusToken === 'string') {
    return normalizeWindowSpec(spec.focusToken)
  }
  return null
}

function makeFieldState({
  fieldId,
  text = '',
  sensitive = false,
  readOnly = false,
  textPatternSupported = true,
  caretSupported = true,
  selectionStartUtf16,
  selectionEndUtf16,
} = {}) {
  const initialText = String(text ?? '')
  const start = Number.isInteger(selectionStartUtf16) ? selectionStartUtf16 : initialText.length
  const end = Number.isInteger(selectionEndUtf16) ? selectionEndUtf16 : start
  return {
    fieldId,
    text: initialText,
    sensitive: Boolean(sensitive),
    readOnly: Boolean(readOnly),
    textPatternSupported: textPatternSupported !== false,
    caretSupported: caretSupported !== false,
    selectionStartUtf16: start,
    selectionEndUtf16: end,
  }
}

function evaluateTextComparison(expectedText, fieldText, selectionStartUtf16, selectionEndUtf16) {
  if (selectionStartUtf16 !== selectionEndUtf16) {
    return { status: 'unknown', reason: 'selection_non_empty' }
  }
  if (!isValidUtf16Boundary(fieldText, selectionStartUtf16)) {
    return { status: 'unknown', reason: 'invalid_utf16_boundary' }
  }
  if (selectionEndUtf16 !== fieldText.length) {
    return { status: 'unknown', reason: 'caret_moved' }
  }
  if (fieldText === expectedText) {
    return { status: 'complete' }
  }
  if (fieldText.length === 0) {
    return { status: 'unknown', reason: 'field_empty' }
  }
  // Strict code-unit comparison without newline normalization or fuzzy matching.
  if (expectedText.startsWith(fieldText)) {
    if (!isValidUtf16Boundary(expectedText, fieldText.length)) {
      return { status: 'unknown', reason: 'invalid_utf16_boundary' }
    }
    if (
      fieldText.endsWith('\r') &&
      expectedText.length > fieldText.length &&
      expectedText.charCodeAt(fieldText.length) === 0x0a
    ) {
      return { status: 'unknown', reason: 'crlf_boundary_split' }
    }
    const prefixLength = utf16OffsetToCodePointOffset(expectedText, fieldText.length)
    if (prefixLength == null || prefixLength <= 0) {
      return { status: 'unknown', reason: 'invalid_utf16_boundary' }
    }
    return { status: 'prefix', prefixLength }
  }
  return { status: 'unknown', reason: 'text_mismatch' }
}

export function createRecoveryEditor(options = {}) {
  let pid = Number.isInteger(options.pid) ? options.pid : 5000
  let hwnd = options.hwnd != null ? String(options.hwnd) : '1001'
  let windowId = options.windowId ?? `${pid}:${hwnd}`
  let focusToken = options.focusToken ?? `${hwnd}:${pid}`
  let activeFieldId = options.fieldId ?? 'field-main'
  let focused = options.focused !== false
  let shared = options.shared !== false
  let occluded = Boolean(options.occluded)
  let pasteResultUnknown = Boolean(options.pasteResultUnknown)
  let possibleSend = Boolean(options.possibleSend)
  let sendTriggered = Boolean(options.sendTriggered)

  const fields = new Map()
  const keyOf = (winId, fldId) => `${winId}\0${fldId}`

  const initialField = makeFieldState({
    fieldId: activeFieldId,
    text: options.text ?? '',
    sensitive: options.sensitive,
    readOnly: options.readOnly,
    textPatternSupported: options.textPatternSupported,
    caretSupported: options.caretSupported,
    selectionStartUtf16: options.selectionStartUtf16,
    selectionEndUtf16: options.selectionEndUtf16,
  })
  fields.set(keyOf(windowId, activeFieldId), initialField)

  const record = {
    writes: [],
    performCount: 0,
    typePerformCount: 0,
    sendCount: 0,
    sendTriggered,
    possibleSend,
    lateCallbacks: [],
    operations: [],
  }

  let nextPerformId = 1

  function currentField() {
    const k = keyOf(windowId, activeFieldId)
    let fld = fields.get(k)
    if (!fld) {
      fld = makeFieldState({ fieldId: activeFieldId })
      fields.set(k, fld)
    }
    return fld
  }

  function snapshotSelection(fld = currentField()) {
    const startUtf16 = fld.selectionStartUtf16
    const endUtf16 = fld.selectionEndUtf16
    return {
      startUtf16,
      endUtf16,
      startCp: utf16OffsetToCodePointOffset(fld.text, startUtf16),
      endCp: utf16OffsetToCodePointOffset(fld.text, endUtf16),
      hasSelection: startUtf16 !== endUtf16,
      atEnd: endUtf16 === fld.text.length && startUtf16 === endUtf16,
    }
  }

  function getState() {
    const fld = currentField()
    return {
      pid,
      hwnd,
      windowId,
      focusToken,
      fieldId: activeFieldId,
      text: fld.text,
      codePointLength: codePointLength(fld.text),
      utf16Length: fld.text.length,
      selection: snapshotSelection(fld),
      focused,
      shared,
      occluded,
      sensitive: fld.sensitive,
      readOnly: fld.readOnly,
      textPatternSupported: fld.textPatternSupported,
      caretSupported: fld.caretSupported,
      pasteResultUnknown,
      possibleSend,
      sendTriggered,
    }
  }

  function applyInsert(slice, source = 'manual') {
    const fld = currentField()
    const lo = Math.min(fld.selectionStartUtf16, fld.selectionEndUtf16)
    const hi = Math.max(fld.selectionStartUtf16, fld.selectionEndUtf16)
    const inserted = String(slice ?? '')
    fld.text = fld.text.slice(0, lo) + inserted + fld.text.slice(hi)
    const caret = lo + inserted.length
    fld.selectionStartUtf16 = caret
    fld.selectionEndUtf16 = caret
    record.writes.push({
      kind: 'insert',
      source,
      windowId,
      fieldId: activeFieldId,
      text: inserted,
      codePoints: codePointLength(inserted),
      utf16Units: inserted.length,
      resultingText: fld.text,
    })
    return fld.text
  }

  function typeCodePoints(text, count, { source = 'perform' } = {}) {
    const chars = Array.from(String(text ?? ''))
    const n = count == null ? chars.length : Math.max(0, Math.min(chars.length, count))
    const slice = chars.slice(0, n).join('')
    return applyInsert(slice, source)
  }

  function replaceText(newText, { caretAt = 'end', source = 'manual' } = {}) {
    const fld = currentField()
    const next = String(newText ?? '')
    fld.text = next
    let caretUtf16 = next.length
    if (caretAt === 'start') {
      caretUtf16 = 0
    } else if (caretAt === 'end') {
      caretUtf16 = next.length
    } else if (Number.isInteger(caretAt)) {
      const converted = codePointOffsetToUtf16Offset(next, caretAt)
      if (converted == null) throw RangeError(`Invalid code-point caret offset: ${caretAt}`)
      caretUtf16 = converted
    }
    fld.selectionStartUtf16 = caretUtf16
    fld.selectionEndUtf16 = caretUtf16
    record.writes.push({
      kind: 'replace',
      source,
      windowId,
      fieldId: activeFieldId,
      text: next,
      codePoints: codePointLength(next),
      utf16Units: next.length,
      resultingText: fld.text,
    })
    return fld.text
  }

  function clear({ source = 'manual' } = {}) {
    const fld = currentField()
    fld.text = ''
    fld.selectionStartUtf16 = 0
    fld.selectionEndUtf16 = 0
    record.writes.push({
      kind: 'clear',
      source,
      windowId,
      fieldId: activeFieldId,
      text: '',
      codePoints: 0,
      utf16Units: 0,
      resultingText: '',
    })
    return ''
  }

  function moveCaretUtf16(utf16Offset) {
    const fld = currentField()
    if (!Number.isInteger(utf16Offset) || utf16Offset < 0 || utf16Offset > fld.text.length) {
      throw RangeError(`UTF-16 caret offset out of range: ${utf16Offset}`)
    }
    fld.selectionStartUtf16 = utf16Offset
    fld.selectionEndUtf16 = utf16Offset
    record.operations.push({ kind: 'moveCaretUtf16', windowId, fieldId: activeFieldId, utf16Offset })
    return snapshotSelection(fld)
  }

  function moveCaret(cpOffset) {
    const fld = currentField()
    const utf16Offset = codePointOffsetToUtf16Offset(fld.text, cpOffset)
    if (utf16Offset == null) throw RangeError(`Code-point caret offset out of range: ${cpOffset}`)
    return moveCaretUtf16(utf16Offset)
  }

  function setSelectionUtf16(startUtf16, endUtf16) {
    const fld = currentField()
    if (
      !Number.isInteger(startUtf16) ||
      !Number.isInteger(endUtf16) ||
      startUtf16 < 0 ||
      endUtf16 < 0 ||
      startUtf16 > fld.text.length ||
      endUtf16 > fld.text.length
    ) {
      throw RangeError(`UTF-16 selection out of range: [${startUtf16}, ${endUtf16}]`)
    }
    fld.selectionStartUtf16 = Math.min(startUtf16, endUtf16)
    fld.selectionEndUtf16 = Math.max(startUtf16, endUtf16)
    record.operations.push({
      kind: 'setSelectionUtf16',
      windowId,
      fieldId: activeFieldId,
      startUtf16: fld.selectionStartUtf16,
      endUtf16: fld.selectionEndUtf16,
    })
    return snapshotSelection(fld)
  }

  function setSelection(startCp, endCp) {
    const fld = currentField()
    const s = codePointOffsetToUtf16Offset(fld.text, startCp)
    const e = codePointOffsetToUtf16Offset(fld.text, endCp)
    if (s == null || e == null) throw RangeError(`Code-point selection out of range: [${startCp}, ${endCp}]`)
    return setSelectionUtf16(s, e)
  }

  function switchField(newFieldId, opts = {}) {
    if (!newFieldId || typeof newFieldId !== 'string') throw TypeError('fieldId must be a non-empty string')
    activeFieldId = newFieldId
    const k = keyOf(windowId, activeFieldId)
    if (!fields.has(k) || Object.hasOwn(opts, 'text')) {
      const existing = fields.get(k)
      fields.set(
        k,
        makeFieldState({
          fieldId: activeFieldId,
          text: opts.text ?? existing?.text ?? '',
          sensitive: opts.sensitive ?? existing?.sensitive ?? false,
          readOnly: opts.readOnly ?? existing?.readOnly ?? false,
          textPatternSupported: opts.textPatternSupported ?? existing?.textPatternSupported ?? true,
          caretSupported: opts.caretSupported ?? existing?.caretSupported ?? true,
          selectionStartUtf16: opts.selectionStartUtf16,
          selectionEndUtf16: opts.selectionEndUtf16,
        }),
      )
    } else {
      const existing = fields.get(k)
      if (opts.sensitive !== undefined) existing.sensitive = Boolean(opts.sensitive)
      if (opts.readOnly !== undefined) existing.readOnly = Boolean(opts.readOnly)
      if (opts.textPatternSupported !== undefined) existing.textPatternSupported = Boolean(opts.textPatternSupported)
      if (opts.caretSupported !== undefined) existing.caretSupported = Boolean(opts.caretSupported)
    }
    if (opts.focused !== undefined) focused = Boolean(opts.focused)
    record.operations.push({ kind: 'switchField', windowId, fieldId: activeFieldId })
    return getState()
  }

  function switchWindow(newWindowSpec, opts = {}) {
    const parsed =
      typeof newWindowSpec === 'object'
        ? normalizeWindowSpec(newWindowSpec)
        : normalizeWindowSpec(
            opts.pid != null && opts.hwnd != null
              ? { pid: opts.pid, hwnd: opts.hwnd }
              : String(newWindowSpec),
          )
    if (parsed) {
      pid = parsed.pid
      hwnd = parsed.hwnd
      windowId = parsed.windowId
      focusToken = opts.focusToken ?? parsed.focusToken
    } else {
      pid = Number.isInteger(opts.pid) ? opts.pid : pid + 1
      hwnd = opts.hwnd != null ? String(opts.hwnd) : String(Number(hwnd) + 1)
      windowId = typeof newWindowSpec === 'string' && newWindowSpec.includes(':') ? newWindowSpec : `${pid}:${hwnd}`
      focusToken = opts.focusToken ?? `${hwnd}:${pid}`
    }
    activeFieldId = opts.fieldId ?? `field-${windowId}`
    const k = keyOf(windowId, activeFieldId)
    if (!fields.has(k) || Object.hasOwn(opts, 'text')) {
      fields.set(
        k,
        makeFieldState({
          fieldId: activeFieldId,
          text: opts.text ?? '',
          sensitive: opts.sensitive ?? false,
          readOnly: opts.readOnly ?? false,
          textPatternSupported: opts.textPatternSupported ?? true,
          caretSupported: opts.caretSupported ?? true,
        }),
      )
    }
    if (opts.focused !== undefined) focused = Boolean(opts.focused)
    record.operations.push({ kind: 'switchWindow', windowId, focusToken, fieldId: activeFieldId })
    return getState()
  }

  function setFocused(value) {
    focused = Boolean(value)
    record.operations.push({ kind: 'setFocused', focused })
  }

  function setShared(value) {
    shared = Boolean(value)
    record.operations.push({ kind: 'setShared', shared })
  }

  function revokeSharing() {
    setShared(false)
  }

  function setOccluded(value) {
    occluded = Boolean(value)
    record.operations.push({ kind: 'setOccluded', occluded })
  }

  function setSensitive(value) {
    currentField().sensitive = Boolean(value)
    record.operations.push({ kind: 'setSensitive', fieldId: activeFieldId, sensitive: Boolean(value) })
  }

  function setReadOnly(value) {
    currentField().readOnly = Boolean(value)
    record.operations.push({ kind: 'setReadOnly', fieldId: activeFieldId, readOnly: Boolean(value) })
  }

  function setInputModeAvailable({ textPatternSupported, caretSupported, readOnly } = {}) {
    const fld = currentField()
    if (textPatternSupported !== undefined) fld.textPatternSupported = Boolean(textPatternSupported)
    if (caretSupported !== undefined) fld.caretSupported = Boolean(caretSupported)
    if (readOnly !== undefined) fld.readOnly = Boolean(readOnly)
    record.operations.push({
      kind: 'setInputModeAvailable',
      fieldId: activeFieldId,
      textPatternSupported: fld.textPatternSupported,
      caretSupported: fld.caretSupported,
      readOnly: fld.readOnly,
    })
  }

  function markPasteUnknown(value = true) {
    pasteResultUnknown = Boolean(value)
    record.operations.push({ kind: 'markPasteUnknown', pasteResultUnknown })
  }

  function markPossibleSend(value = true) {
    possibleSend = Boolean(value)
    record.possibleSend = possibleSend
    record.operations.push({ kind: 'markPossibleSend', possibleSend })
  }

  function recordSend({ confirmed = true } = {}) {
    record.sendCount++
    possibleSend = true
    record.possibleSend = true
    if (confirmed) {
      sendTriggered = true
      record.sendTriggered = true
    }
    record.operations.push({ kind: 'recordSend', confirmed })
  }

  function beginPerform(action, { signal, reportInputProgress } = {}) {
    const id = nextPerformId++
    const deferred = createDeferred()
    const isType = action?.name === 'type'
    const chars = isType ? Array.from(String(action.text ?? '')) : []
    let appliedCodePoints = 0
    let aborted = Boolean(signal?.aborted)

    record.performCount++
    if (isType) record.typePerformCount++
    record.operations.push({ kind: 'perform', id, actionName: action?.name ?? null })

    const onAbort = () => {
      aborted = true
    }
    if (signal && !aborted) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const emitProgress = (payload) => {
      if (typeof reportInputProgress === 'function') reportInputProgress(payload)
      if (aborted) record.lateCallbacks.push({ id, ...payload })
    }

    const applyNext = (count, { reportProgress = true, uncertain = false } = {}) => {
      if (!isType) return ''
      const remaining = chars.length - appliedCodePoints
      const take = Math.max(0, Math.min(remaining, count))
      const slice = chars.slice(appliedCodePoints, appliedCodePoints + take).join('')
      if (take > 0) {
        applyInsert(slice, 'perform')
        appliedCodePoints += take
      }
      if (reportProgress) {
        emitProgress({
          dispatched: appliedCodePoints,
          ...(uncertain ? { uncertain: true } : {}),
          ...(appliedCodePoints === chars.length && !uncertain ? { complete: true } : {}),
        })
      }
      return slice
    }

    return {
      id,
      action,
      promise: deferred.promise,
      get aborted() {
        return aborted
      },
      get settled() {
        return deferred.settled
      },
      get appliedCodePoints() {
        return appliedCodePoints
      },
      get totalCodePoints() {
        return chars.length
      },
      applyPrefix(count, opts = {}) {
        return applyNext(count, { reportProgress: true, uncertain: false, ...opts })
      },
      applyAll(opts = {}) {
        return applyNext(chars.length - appliedCodePoints, { reportProgress: false, uncertain: false, ...opts })
      },
      reportProgress(payload) {
        emitProgress(payload)
      },
      triggerLateCallback({ dispatched = appliedCodePoints, uncertain = true, complete = false, landCodePoints = 0 } = {}) {
        if (landCodePoints > 0) applyNext(landCodePoints, { reportProgress: false })
        emitProgress({
          dispatched,
          ...(uncertain ? { uncertain: true } : {}),
          ...(complete ? { complete: true } : {}),
        })
      },
      resolve(value) {
        cleanup()
        deferred.resolve(value)
      },
      reject(err) {
        cleanup()
        deferred.reject(err)
      },
    }
  }

  function createPerformHandler(onBegin) {
    return function perform(action, config, signal, assertFocus, beforePress, verifyAx, reportInputProgress) {
      const pending = beginPerform(action, { signal, reportInputProgress })
      onBegin?.(pending, action, { config, signal, assertFocus, beforePress, verifyAx })
      return pending.promise
    }
  }

  // Matches the exact desktop/windows-input-verifier.mjs contract against live virtual editor state.
  function createVerifier() {
    let disposed = false
    const tokens = new Map()

    function checkCommonState(request) {
      if (disposed) return { ok: false, reason: 'disposed' }
      if (request?.signal?.aborted) return { ok: false, reason: 'aborted' }
      const auth = request?.authorization
      if (!auth || typeof auth !== 'object' || auth.granted !== true || !(auth.taskId || auth.approvalId)) {
        return { ok: false, reason: 'unauthorized' }
      }
      if (request?.scope?.shared === false || !shared) {
        return { ok: false, reason: 'scope_revoked' }
      }
      if (occluded) return { ok: false, reason: 'target_occluded' }
      if (possibleSend) return { ok: false, reason: 'possible_send_unverified' }
      if (pasteResultUnknown) return { ok: false, reason: 'unknown_paste_result' }
      const win = normalizeWindowSpec(request?.window)
      if (!win) return { ok: false, reason: 'invalid_window' }
      if (win.windowId !== windowId) return { ok: false, reason: 'window_changed' }
      if (!focused) return { ok: false, reason: 'focus_not_confirmed' }
      const fld = currentField()
      if (fld.sensitive) return { ok: false, reason: 'sensitive_target' }
      if (fld.readOnly) return { ok: false, reason: 'read_only_control' }
      if (!fld.textPatternSupported) return { ok: false, reason: 'text_pattern_unsupported' }
      if (!fld.caretSupported) return { ok: false, reason: 'caret_unsupported_value_only' }
      return { ok: true, auth, win, fld }
    }

    return {
      async capture(request = {}) {
        const pre = checkCommonState(request)
        if (!pre.ok) return { status: 'unknown', reason: pre.reason }
        if (typeof request.expectedText !== 'string' || request.expectedText.length === 0) {
          return { status: 'unknown', reason: 'invalid_expected_text' }
        }
        const { auth, win, fld } = pre
        if (fld.selectionStartUtf16 !== fld.selectionEndUtf16) {
          return { status: 'unknown', reason: 'selection_non_empty' }
        }
        if (fld.text.length !== 0) {
          return { status: 'unknown', reason: 'initial_not_empty' }
        }
        if (fld.selectionStartUtf16 !== 0) {
          return { status: 'unknown', reason: 'caret_unconfirmed' }
        }
        const token = randomUUID()
        tokens.set(token, {
          taskId: auth.taskId ?? null,
          approvalId: auth.approvalId ?? null,
          scopeId: auth.scopeId ?? null,
          windowId: win.windowId,
          fieldId: fld.fieldId,
          expectedText: request.expectedText,
        })
        return { status: 'captured', token }
      },

      async check(request = {}) {
        if (disposed) return { status: 'unknown', reason: 'disposed' }
        if (request?.signal?.aborted) return { status: 'unknown', reason: 'aborted' }
        const entry = typeof request?.token === 'string' ? tokens.get(request.token) : null
        if (!entry) return { status: 'unknown', reason: 'invalid_token' }
        const auth = request?.authorization
        if (
          !auth ||
          typeof auth !== 'object' ||
          auth.granted === false ||
          (entry.taskId != null && auth.taskId !== entry.taskId) ||
          (entry.approvalId != null && auth.approvalId !== entry.approvalId) ||
          (entry.scopeId != null && auth.scopeId !== entry.scopeId)
        ) {
          return { status: 'unknown', reason: 'authorization_mismatch' }
        }
        if (request?.scope?.shared === false || !shared) return { status: 'unknown', reason: 'scope_revoked' }
        if (occluded) return { status: 'unknown', reason: 'target_occluded' }
        if (possibleSend) return { status: 'unknown', reason: 'possible_send_unverified' }
        if (pasteResultUnknown) return { status: 'unknown', reason: 'unknown_paste_result' }
        const win = normalizeWindowSpec(request?.window)
        if (!win) return { status: 'unknown', reason: 'invalid_window' }
        if (win.windowId !== windowId || entry.windowId !== windowId) {
          return { status: 'unknown', reason: 'window_changed' }
        }
        if (!focused) return { status: 'unknown', reason: 'focus_not_confirmed' }
        const fld = currentField()
        if (fld.fieldId !== entry.fieldId) return { status: 'unknown', reason: 'control_changed' }
        if (fld.sensitive) return { status: 'unknown', reason: 'sensitive_target' }
        if (fld.readOnly) return { status: 'unknown', reason: 'read_only_control' }
        if (!fld.textPatternSupported) return { status: 'unknown', reason: 'text_pattern_unsupported' }
        if (!fld.caretSupported) return { status: 'unknown', reason: 'caret_unsupported_value_only' }
        return evaluateTextComparison(
          entry.expectedText,
          fld.text,
          fld.selectionStartUtf16,
          fld.selectionEndUtf16,
        )
      },

      release(token) {
        const entry = tokens.get(token)
        if (!entry) return false
        entry.expectedText = ''
        tokens.delete(token)
        return true
      },

      dispose() {
        disposed = true
        for (const entry of tokens.values()) entry.expectedText = ''
        tokens.clear()
      },
    }
  }

  return {
    getState,
    getText: () => currentField().text,
    getFocusToken: () => focusToken,
    getWindowId: () => windowId,
    getFieldId: () => activeFieldId,
    getSelection: () => snapshotSelection(),
    getRecord: () => ({
      ...record,
      writes: record.writes.map((w) => ({ ...w })),
      lateCallbacks: record.lateCallbacks.map((c) => ({ ...c })),
      operations: record.operations.map((o) => ({ ...o })),
    }),
    typeCodePoints,
    insertText: (text, opts = {}) => applyInsert(text, opts.source ?? 'manual'),
    replaceText,
    clear,
    moveCaret,
    moveCaretUtf16,
    setSelection,
    setSelectionUtf16,
    switchField,
    switchWindow,
    setFocused,
    setShared,
    revokeSharing,
    setOccluded,
    setSensitive,
    setReadOnly,
    setInputModeAvailable,
    markPasteUnknown,
    markPossibleSend,
    recordSend,
    beginPerform,
    createPerformHandler,
    createVerifier,
  }
}
