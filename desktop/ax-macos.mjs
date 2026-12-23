import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { classifyMacSystemWindow, macWindowLevels } from './window-policy.mjs'

export { CG_DOCK_WINDOW_LEVEL, CG_CURSOR_WINDOW_LEVEL, classifyMacSystemWindow } from './window-policy.mjs'

const UTF8 = 0x08000100
const CF_SINT64 = 4
const CF_FLOAT64 = 6
const AX_POINT = 1
const AX_SIZE = 2
const AX_ERR_SUCCESS = 0
const AX_ERR_CANNOT_COMPLETE = -25204
const AX_ERR_ATTRIBUTE_UNSUPPORTED = -25205
const AX_ERR_API_DISABLED = -25211
const AX_ERR_NO_VALUE = -25212
const CG_ON_SCREEN_NO_DESKTOP = 1 | 16

const DEFAULT_BUDGET_MS = 150
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_MAX_VISITED = 600
const DEFAULT_MAX_NODES = 120
const DEFAULT_MAX_PROMPT_CHARS = 4000
const DEFAULT_MAX_NAME_CHARS = 80
const MAX_CONTEXT_CHARS = 40

const INPUT_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox'])
// Exclude AXWebArea so full browser page/tab titles are never exported as context.
const CONTEXT_ROLES = new Set([
  'AXGroup',
  'AXToolbar',
  'AXTabGroup',
  'AXSheet',
  'AXDialog',
  'AXRow',
  'AXOutlineRow',
  'AXList',
  'AXOutline',
  'AXSplitGroup',
  'AXLandmarkMain',
  'AXLandmarkNavigation',
  'AXLandmarkRegion',
])
const SELECTED_ROLES = new Set(['tab', 'listitem', 'menuitem', 'radio'])
const CHECKED_ROLES = new Set(['checkbox', 'radio', 'switch'])
const EXPANDED_ROLES = new Set(['combobox', 'button', 'listitem'])
// Non-interactive subordinate roles allowed when climbing from hit element to an approved control.
const PASSTHROUGH_ROLES = new Set(['AXStaticText', 'AXImage', 'AXCell', 'AXGroup'])

export function sanitizeText(value, maxChars = DEFAULT_MAX_NAME_CHARS) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
}

const normKey = (value) => sanitizeText(value, DEFAULT_MAX_NAME_CHARS).toLowerCase()

export function isSensitiveRole(role, subrole) {
  if (role === 'AXSecureTextField' || subrole === 'AXSecureTextField') return true
  return /secure|password/i.test(String(role || '')) || /secure|password/i.test(String(subrole || ''))
}

export function mapRole(role, subrole) {
  if (!role) return null
  if (role === 'AXButton') return subrole === 'AXTabButton' ? 'tab' : 'button'
  if (role === 'AXDisclosureTriangle') return 'button'
  if (role === 'AXPopUpButton' || role === 'AXMenuButton' || role === 'AXComboBox') return 'combobox'
  if (role === 'AXLink') return 'link'
  if (role === 'AXRadioButton') return subrole === 'AXTabButton' ? 'tab' : 'radio'
  if (role === 'AXTab') return 'tab'
  if (role === 'AXCheckBox') return subrole === 'AXSwitch' ? 'switch' : 'checkbox'
  if (role === 'AXMenuItem' || role === 'AXMenuBarItem') return 'menuitem'
  if (role === 'AXTextField' || role === 'AXTextArea' || role === 'AXSearchField') return 'textbox'
  if (role === 'AXSlider') return 'slider'
  if (role === 'AXRow' || role === 'AXOutlineRow') return 'listitem'
  return null
}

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

const rectNear = (a, b, tol = 4) =>
  Math.abs(a.x - b.x) <= tol &&
  Math.abs(a.y - b.y) <= tol &&
  Math.abs(a.width - b.width) <= tol &&
  Math.abs(a.height - b.height) <= tol

const pointInRect = (pt, rect) =>
  pt.x >= rect.x && pt.x <= rect.x + rect.width && pt.y >= rect.y && pt.y <= rect.y + rect.height

const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

const isVisibleRect = (rect, area, maskRects) =>
  Boolean(rect && rectContained(rect, area) && !maskRects.some((m) => rectsIntersect(rect, m)))

const panelRectsFrom = (request) => (request.panels ?? (request.panel ? [request.panel] : [])).filter(validRect)

function normalizeRect(rect, area) {
  return {
    x: clamp(Math.round(((rect.x + rect.width / 2 - area.x) * 1000) / Math.max(1, area.width - 1)), 0, 1000),
    y: clamp(Math.round(((rect.y + rect.height / 2 - area.y) * 1000) / Math.max(1, area.height - 1)), 0, 1000),
    width: clamp(Math.round((rect.width * 1000) / Math.max(1, area.width)), 1, 1000),
    height: clamp(Math.round((rect.height * 1000) / Math.max(1, area.height)), 1, 1000),
  }
}

function releaseAttrResult(api, res) {
  if (!res) return
  if (res.kind === 'element' && res.ref) api.release(res.ref)
  else if (res.kind === 'elements' && Array.isArray(res.refs)) {
    for (const r of res.refs) api.release(r)
  }
}

function readScalarAttr(api, elem, attr, applyBudget) {
  applyBudget(elem)
  const res = api.copyAttribute(elem, attr)
  if (res.kind === 'element' || res.kind === 'elements') {
    releaseAttrResult(api, res)
    return { err: res.err, kind: 'other', value: null }
  }
  return res
}

function readElementAttr(api, elem, attr, applyBudget) {
  applyBudget(elem)
  const res = api.copyAttribute(elem, attr)
  if (res.kind === 'element' && res.ref) return { err: res.err, ref: res.ref }
  releaseAttrResult(api, res)
  return { err: res.err, ref: null }
}

function readElementsAttr(api, elem, attr, applyBudget) {
  applyBudget(elem)
  const res = api.copyAttribute(elem, attr)
  if (res.kind === 'elements') return { err: res.err, refs: res.refs }
  releaseAttrResult(api, res)
  return { err: res.err, refs: null }
}

function readRect(api, elem, applyBudget) {
  const pos = readScalarAttr(api, elem, 'AXPosition', applyBudget)
  if (pos.err === AX_ERR_CANNOT_COMPLETE) return { timedOut: true }
  if (pos.kind !== 'point') return { rect: null }
  const size = readScalarAttr(api, elem, 'AXSize', applyBudget)
  if (size.err === AX_ERR_CANNOT_COMPLETE) return { timedOut: true }
  if (size.kind !== 'size') return { rect: null }
  const rect = { x: pos.x, y: pos.y, width: size.width, height: size.height }
  return { rect: validRect(rect) ? rect : null }
}

function collectOccluders(onScreen, matched, excludePid) {
  const targetIndex = onScreen.findIndex((w) => w.id === matched.id && w.pid === matched.pid)
  const occluders = []
  for (let i = 0; i < targetIndex; i++) {
    const w = onScreen[i]
    if (w.pid === excludePid || w.alpha <= 0.05 || w.layer < matched.layer || w.dockBackdrop || w.cursorWindow) continue
    if (w.rect.width >= 2 && w.rect.height >= 2) occluders.push(w.rect)
  }
  return occluders
}

// Shared window identity confirmation for both snapshot() and hitTest().
function matchOnScreenWindow(api, winElem, pid, onScreen, applyBudget) {
  applyBudget(winElem)
  const cgWinId = api.getWindowId(winElem)
  const { rect: axRect, timedOut } = readRect(api, winElem, applyBudget)
  if (timedOut) return { ok: false, reason: 'timeout' }

  const visibleForPid = onScreen.filter((w) => w.pid === pid && w.alpha > 0.05 && validRect(w.rect))
  if (cgWinId != null) {
    const matched = visibleForPid.find((w) => w.id === cgWinId) ?? null
    if (!matched || (axRect && !rectNear(matched.rect, axRect, 6))) {
      return { ok: false, reason: 'window_unconfirmed' }
    }
    return { ok: true, matched, windowId: `${pid}:${matched.id}` }
  }
  if (!axRect || !validRect(axRect)) return { ok: false, reason: 'window_unconfirmed' }
  const sameRect = visibleForPid.filter((w) => w.layer === 0 && rectNear(w.rect, axRect, 2))
  if (sameRect.length > 1) return { ok: false, reason: 'window_ambiguous' }
  if (sameRect.length === 0) return { ok: false, reason: 'window_unconfirmed' }
  return { ok: true, matched: sameRect[0], windowId: `${pid}:${sameRect[0].id}` }
}

// Lazy-load ApplicationServices, CoreFoundation and CoreGraphics via koffi only when called.
export function macAxApi() {
  if (process.platform !== 'darwin') throw Error('macOS AX backend requires darwin')
  const koffi = createRequire(import.meta.url)('koffi')
  const as = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')

  const isTrusted = as.func('bool AXIsProcessTrusted()')
  const createApp = as.func('void *AXUIElementCreateApplication(int32_t)')
  const copyAttr = as.func('int32_t AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)')
  const setMessagingTimeout = as.func('int32_t AXUIElementSetMessagingTimeout(void *, float)')
  const copyAtPos = as.func('int32_t AXUIElementCopyElementAtPosition(void *, float, float, _Out_ void **)')
  const axValGet = as.func('bool AXValueGetValue(void *, int32_t, _Out_ void *)')
  let getWindowIdFn = null
  try {
    getWindowIdFn = as.func('int32_t _AXUIElementGetWindow(void *, _Out_ uint32_t *)')
  } catch {
    getWindowIdFn = null
  }

  const getTypeId = cf.func('unsigned long CFGetTypeID(void *)')
  const retain = cf.func('void *CFRetain(void *)')
  const release = cf.func('void CFRelease(void *)')
  const strCreate = cf.func('void *CFStringCreateWithCString(void *, const char *, uint32_t)')
  const strLen = cf.func('long CFStringGetLength(void *)')
  const strGet = cf.func('bool CFStringGetCString(void *, _Out_ uint8_t *, long, uint32_t)')
  const arrCount = cf.func('long CFArrayGetCount(void *)')
  const arrAt = cf.func('void *CFArrayGetValueAtIndex(void *, long)')
  const boolVal = cf.func('bool CFBooleanGetValue(void *)')
  const numGet = cf.func('bool CFNumberGetValue(void *, long, _Out_ void *)')
  const dictGet = cf.func('void *CFDictionaryGetValue(void *, void *)')
  const copyWins = cg.func('void *CGWindowListCopyWindowInfo(uint32_t, uint32_t)')
  const rectFromDict = cg.func('bool CGRectMakeWithDictionaryRepresentation(void *, _Out_ void *)')
  const { dockLevel, cursorLevel } = macWindowLevels(cg)
  let bundleIdForPid = () => ''
  try {
    koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
    const objc = koffi.load('/usr/lib/libobjc.A.dylib')
    const poolPush = objc.func('void *objc_autoreleasePoolPush()')
    const poolPop = objc.func('void objc_autoreleasePoolPop(void *)')
    const cls = objc.func('void *objc_getClass(const char *)')
    const sel = objc.func('void *sel_registerName(const char *)')
    const lookup = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int'])
    const objMsg = objc.func('objc_msgSend', 'void *', ['void *', 'void *'])
    const utf8Msg = objc.func('objc_msgSend', 'str', ['void *', 'void *'])
    const runningApp = cls('NSRunningApplication')
    const lookupSel = sel('runningApplicationWithProcessIdentifier:')
    const bundleSel = sel('bundleIdentifier')
    const utf8Sel = sel('UTF8String')
    if (runningApp) {
      bundleIdForPid = (pid) => {
        const pool = poolPush()
        try {
          const target = lookup(runningApp, lookupSel, pid)
          const bundle = target && objMsg(target, bundleSel)
          return bundle ? utf8Msg(bundle, utf8Sel) || '' : ''
        } finally {
          poolPop(pool)
        }
      }
    }
  } catch {
    bundleIdForPid = () => ''
  }

  const TYPES = {
    str: cf.func('unsigned long CFStringGetTypeID()')(),
    arr: cf.func('unsigned long CFArrayGetTypeID()')(),
    bool: cf.func('unsigned long CFBooleanGetTypeID()')(),
    num: cf.func('unsigned long CFNumberGetTypeID()')(),
    axElem: as.func('unsigned long AXUIElementGetTypeID()')(),
    axVal: as.func('unsigned long AXValueGetTypeID()')(),
  }

  const keyCache = new Map()
  const key = (name) => {
    let ref = keyCache.get(name)
    if (!ref) {
      ref = strCreate(null, name, UTF8)
      keyCache.set(name, ref)
    }
    return ref
  }

  const readStringRef = (ref) => {
    const n = strLen(ref)
    if (n <= 0) return ''
    const buf = Buffer.alloc(n * 4 + 1)
    if (!strGet(ref, buf, buf.length, UTF8)) return ''
    const zero = buf.indexOf(0)
    return buf.toString('utf8', 0, zero < 0 ? buf.length : zero)
  }

  const readNumberRef = (ref) => {
    const buf = Buffer.alloc(8)
    if (numGet(ref, CF_SINT64, buf)) return Number(buf.readBigInt64LE(0))
    if (numGet(ref, CF_FLOAT64, buf)) return buf.readDoubleLE(0)
    return null
  }

  const readRectFromDict = (dictRef) => {
    if (!dictRef) return null
    const buf = Buffer.alloc(32)
    if (!rectFromDict(dictRef, buf)) return null
    return { x: buf.readDoubleLE(0), y: buf.readDoubleLE(8), width: buf.readDoubleLE(16), height: buf.readDoubleLE(24) }
  }

  const decodeAttr = (ref) => {
    let ownedByCaller = false
    const retainedItems = []
    try {
      const tid = getTypeId(ref)
      if (tid === TYPES.str) return { kind: 'string', value: readStringRef(ref) }
      if (tid === TYPES.bool) return { kind: 'boolean', value: boolVal(ref) }
      if (tid === TYPES.num) return { kind: 'number', value: readNumberRef(ref) }
      if (tid === TYPES.axVal) {
        const buf = Buffer.alloc(16)
        if (axValGet(ref, AX_POINT, buf)) return { kind: 'point', x: buf.readDoubleLE(0), y: buf.readDoubleLE(8) }
        if (axValGet(ref, AX_SIZE, buf)) return { kind: 'size', width: buf.readDoubleLE(0), height: buf.readDoubleLE(8) }
        return { kind: 'other', value: null }
      }
      if (tid === TYPES.axElem) {
        ownedByCaller = true
        return { kind: 'element', ref }
      }
      if (tid === TYPES.arr) {
        const count = arrCount(ref)
        for (let i = 0; i < count; i++) {
          const item = arrAt(ref, i)
          if (item && getTypeId(item) === TYPES.axElem) {
            retain(item)
            retainedItems.push(item)
          }
        }
        return { kind: 'elements', refs: retainedItems.splice(0) }
      }
      return { kind: 'other', value: null }
    } finally {
      for (const leaked of retainedItems) release(leaked)
      if (!ownedByCaller) release(ref)
    }
  }

  return {
    isTrusted: () => Boolean(isTrusted()),
    equal: cf.func('bool CFEqual(void *, void *)'),
    createApplication: (pid) => createApp(pid),
    setTimeout(elem, seconds) {
      if (elem) setMessagingTimeout(elem, Math.max(0.005, seconds))
    },
    copyAttribute(elem, attrName) {
      const out = [null]
      const err = copyAttr(elem, key(attrName), out)
      return err !== AX_ERR_SUCCESS || !out[0] ? { err, value: null } : { err: AX_ERR_SUCCESS, ...decodeAttr(out[0]) }
    },
    elementAtPosition(appElem, x, y) {
      const out = [null]
      const err = copyAtPos(appElem, x, y, out)
      return err !== AX_ERR_SUCCESS || !out[0] ? { err, ref: null } : { err: AX_ERR_SUCCESS, ref: out[0] }
    },
    getWindowId(winElem) {
      if (!getWindowIdFn || !winElem) return null
      const out = [0]
      return getWindowIdFn(winElem, out) === AX_ERR_SUCCESS && out[0] > 0 ? out[0] : null
    },
    release(ref) {
      if (ref) release(ref)
    },
    onScreenWindows() {
      const list = copyWins(CG_ON_SCREEN_NO_DESKTOP, 0)
      if (!list) return []
      try {
        const n = arrCount(list)
        const [kNum, kPid, kLayer, kBounds, kAlpha, kOwner] = [
          'kCGWindowNumber',
          'kCGWindowOwnerPID',
          'kCGWindowLayer',
          'kCGWindowBounds',
          'kCGWindowAlpha',
          'kCGWindowOwnerName',
        ].map(key)
        const windows = []
        const bundleCache = new Map()
        const bundleOf = (pid) => {
          if (!Number.isInteger(pid) || pid <= 0) return ''
          if (!bundleCache.has(pid)) bundleCache.set(pid, bundleIdForPid(pid))
          return bundleCache.get(pid)
        }
        for (let i = 0; i < n; i++) {
          const dict = arrAt(list, i)
          if (!dict) continue
          const idRef = dictGet(dict, kNum)
          const pidRef = dictGet(dict, kPid)
          const layerRef = dictGet(dict, kLayer)
          const alphaRef = dictGet(dict, kAlpha)
          const ownerRef = dictGet(dict, kOwner)
          const id = idRef ? readNumberRef(idRef) : null
          const pid = pidRef ? readNumberRef(pidRef) : null
          const layer = layerRef ? readNumberRef(layerRef) : 0
          const alpha = alphaRef ? readNumberRef(alphaRef) : 1
          const rect = readRectFromDict(dictGet(dict, kBounds))
          if (Number.isInteger(id) && Number.isInteger(pid) && validRect(rect)) {
            const resolvedLayer = layer ?? 0
            let flags = null
            if (resolvedLayer === dockLevel || resolvedLayer === cursorLevel) {
              const owner = ownerRef ? readStringRef(ownerRef) : ''
              const bundleId = bundleOf(pid)
              flags = classifyMacSystemWindow({ layer: resolvedLayer, owner, bundleId, dockLevel, cursorLevel })
            }
            windows.push({
              id,
              pid,
              layer: resolvedLayer,
              alpha: alpha ?? 1,
              rect,
              ...(flags?.dockBackdrop ? { dockBackdrop: true } : {}),
              ...(flags?.cursorWindow ? { cursorWindow: true } : {}),
            })
          }
        }
        return windows
      } finally {
        release(list)
      }
    },
    close() {
      for (const ref of keyCache.values()) release(ref)
      keyCache.clear()
    },
  }
}

function resolveWindow(api, appElem, pid, onScreen, options, applyBudget) {
  let winRes = readElementAttr(api, appElem, 'AXFocusedWindow', applyBudget)
  if (!winRes.ref && options.allowMainWindow && winRes.err !== AX_ERR_API_DISABLED && winRes.err !== AX_ERR_CANNOT_COMPLETE) {
    winRes = readElementAttr(api, appElem, 'AXMainWindow', applyBudget)
  }
  if (winRes.err === AX_ERR_API_DISABLED) return { ok: false, reason: 'permission_denied' }
  if (winRes.err === AX_ERR_CANNOT_COMPLETE) return { ok: false, reason: 'timeout' }
  if (!winRes.ref) return { ok: false, reason: 'no_focused_window' }

  const winElem = winRes.ref
  let transferred = false
  try {
    const check = matchOnScreenWindow(api, winElem, pid, onScreen, applyBudget)
    if (!check.ok) return check
    if (options.expectedWindowId && options.expectedWindowId !== check.windowId) {
      return { ok: false, reason: 'window_changed' }
    }
    transferred = true
    return {
      ok: true,
      winElem,
      windowId: check.windowId,
      cgWinId: check.matched.id,
      windowRect: check.matched.rect,
      occluders: collectOccluders(onScreen, check.matched, options.excludePid),
    }
  } finally {
    if (!transferred) api.release(winElem)
  }
}

// Unsupported and empty optional attributes are normal. Failed IPC isn't.
function attributeFailure({ err }) {
  if (err === AX_ERR_SUCCESS || err === AX_ERR_ATTRIBUTE_UNSUPPORTED || err === AX_ERR_NO_VALUE) return null
  if (err === AX_ERR_CANNOT_COMPLETE) return 'timeout'
  return err === AX_ERR_API_DISABLED ? 'permission_denied' : 'unreadable'
}

function readElementInfo(api, elem, applyBudget) {
  const role = readScalarAttr(api, elem, 'AXRole', applyBudget)
  const subrole = readScalarAttr(api, elem, 'AXSubrole', applyBudget)
  const hidden = readScalarAttr(api, elem, 'AXHidden', applyBudget)
  const reason = attributeFailure(role) || attributeFailure(subrole) || attributeFailure(hidden)
  if (reason) return { reason }
  if (role.kind !== 'string') return { reason: 'unreadable' }
  if (hidden.value === true) return { reason: 'hidden' }
  return { rawRole: role.value, rawSubrole: subrole.value || '' }
}

function probeReadableElement(api, elem, area, maskRects, applyBudget) {
  const { rawRole, rawSubrole, reason } = readElementInfo(api, elem, applyBudget)
  if (reason || isSensitiveRole(rawRole, rawSubrole)) return { ok: false }
  const { rect } = readRect(api, elem, applyBudget)
  if (!isVisibleRect(rect, area, maskRects)) return { ok: false }
  return { ok: true, rawRole }
}

function readShortLabelFromElement(api, elem, area, maskRects, maxChars, applyBudget, allowStaticValue, preProbed) {
  const probe = preProbed ?? probeReadableElement(api, elem, area, maskRects, applyBudget)
  if (!probe.ok) return ''
  const titleRes = readScalarAttr(api, elem, 'AXTitle', applyBudget)
  if (titleRes.kind === 'string') {
    const cleaned = sanitizeText(titleRes.value, maxChars)
    if (cleaned) return cleaned
  }
  if (!allowStaticValue || probe.rawRole !== 'AXStaticText') return ''
  // Never read AXValue from input roles; only from visible AXStaticText caption nodes.
  const valRes = readScalarAttr(api, elem, 'AXValue', applyBudget)
  return valRes.kind === 'string' ? sanitizeText(valRes.value, maxChars) : ''
}

// Only follow a linked label under the same checked parent. Descendants
// must go through the normal wrapper checks below.
function areSiblings(api, elem, label, applyBudget) {
  const parent = readElementAttr(api, elem, 'AXParent', applyBudget).ref
  if (!parent) return false
  let other
  try {
    other = readElementAttr(api, label, 'AXParent', applyBudget).ref
    return other && api.equal(parent, other)
  } finally {
    if (other) api.release(other)
    api.release(parent)
  }
}

function readActionableName(api, elem, rawRole, area, maskRects, maxChars, applyBudget, children) {
  const titleRes = readScalarAttr(api, elem, 'AXTitle', applyBudget)
  if (titleRes.kind === 'string') {
    const cleaned = sanitizeText(titleRes.value, maxChars)
    if (cleaned) return cleaned
  }
  const titleUi = readElementAttr(api, elem, 'AXTitleUIElement', applyBudget)
  if (titleUi.ref) {
    try {
      if (areSiblings(api, elem, titleUi.ref, applyBudget)) {
        const cleaned = readShortLabelFromElement(api, titleUi.ref, area, maskRects, maxChars, applyBudget, true)
        if (cleaned) return cleaned
      }
    } finally {
      api.release(titleUi.ref)
    }
  }
  if (!INPUT_ROLES.has(rawRole) && Array.isArray(children) && children.length > 0 && children.length <= 4) {
    for (const child of children) {
      // Wrapper must pass role, sensitivity, hidden, geometry, area and occlusion checks
      // before reading its own title OR descending one level into its children.
      const probe = probeReadableElement(api, child, area, maskRects, applyBudget)
      if (!probe.ok) continue
      const cleaned = readShortLabelFromElement(api, child, area, maskRects, maxChars, applyBudget, true, probe)
      if (cleaned) return cleaned
      if (probe.rawRole === 'AXCell' || probe.rawRole === 'AXGroup') {
        const grand = readElementsAttr(api, child, 'AXChildren', applyBudget).refs
        if (grand) {
          try {
            if (grand.length > 0 && grand.length <= 4) {
              for (const g of grand) {
                const text = readShortLabelFromElement(api, g, area, maskRects, maxChars, applyBudget, true)
                if (text) return text
              }
            }
          } finally {
            for (const g of grand) api.release(g)
          }
        }
      }
    }
  }
  return ''
}

function readStates(api, elem, role, enabled, applyBudget) {
  const states = {}
  if (enabled === true) states.disabled = false
  const focused = readScalarAttr(api, elem, 'AXFocused', applyBudget)
  if (focused.kind === 'boolean') states.focused = focused.value
  if (SELECTED_ROLES.has(role)) {
    const selected = readScalarAttr(api, elem, 'AXSelected', applyBudget)
    if (selected.kind === 'boolean') states.selected = selected.value
  }
  if (CHECKED_ROLES.has(role)) {
    // Only accept numeric/boolean toggle states; never read string input values.
    const val = readScalarAttr(api, elem, 'AXValue', applyBudget)
    if (val.kind === 'boolean') states.checked = val.value
    else if (val.kind === 'number') {
      if (val.value === 0) states.checked = false
      else if (val.value === 1) states.checked = true
      else if (val.value === 2) states.checked = 'mixed'
    }
  }
  if (EXPANDED_ROLES.has(role)) {
    const exp = readScalarAttr(api, elem, 'AXExpanded', applyBudget)
    if (exp.kind === 'boolean') states.expanded = exp.value
    else {
      const disc = readScalarAttr(api, elem, 'AXDisclosing', applyBudget)
      if (disc.kind === 'boolean') states.expanded = disc.value
    }
  }
  return states
}

// Single source of truth for reading a visible container's own AXTitle as context.
function readContainerContext(api, elem, rawRole, rect, area, maskRects, applyBudget) {
  if (!CONTEXT_ROLES.has(rawRole) || !isVisibleRect(rect, area, maskRects)) {
    return { context: '', timedOut: false }
  }
  const titleRes = readScalarAttr(api, elem, 'AXTitle', applyBudget)
  if (titleRes.err === AX_ERR_CANNOT_COMPLETE) return { context: '', timedOut: true }
  return {
    context: titleRes.kind === 'string' ? sanitizeText(titleRes.value, MAX_CONTEXT_CHARS) : '',
    timedOut: false,
  }
}

// Validate even unnamed ancestors before reading any text on a fresh hit.
function checkParents(api, elem, expectedContext, area, maskRects, maxHops, budget) {
  const parents = []
  try {
    let cursor = elem
    while (parents.length < maxHops) {
      if (budget.expired()) return 'timeout'
      const next = readElementAttr(api, cursor, 'AXParent', budget.apply)
      if (!next.ref) return attributeFailure(next) || 'context_mismatch'
      cursor = next.ref
      const parent = { ref: cursor }
      parents.push(parent)
      const { rawRole, rawSubrole, reason } = readElementInfo(api, cursor, budget.apply)
      if (reason === 'timeout') return reason
      if (reason || isSensitiveRole(rawRole, rawSubrole)) return 'context_mismatch'
      parent.rawRole = rawRole
      if (rawRole === 'AXWindow') break
    }
    if (parents.at(-1)?.rawRole !== 'AXWindow') return 'context_mismatch'
    if (!expectedContext) return null
    for (const { ref, rawRole } of parents) {
      if (!CONTEXT_ROLES.has(rawRole)) continue
      const { rect, timedOut } = readRect(api, ref, budget.apply)
      if (timedOut) return 'timeout'
      const ctx = readContainerContext(api, ref, rawRole, rect, area, maskRects, budget.apply)
      if (ctx.timedOut) return 'timeout'
      if (ctx.context) return normKey(ctx.context) === normKey(expectedContext) ? null : 'context_mismatch'
    }
    return 'context_mismatch'
  } finally {
    for (const parent of parents) api.release(parent.ref)
  }
}

function readNativeId(api, elem, applyBudget) {
  for (const attr of ['AXIdentifier', 'AXDOMIdentifier']) {
    const res = readScalarAttr(api, elem, attr, applyBudget)
    if (res.kind === 'string' && res.value.trim()) return sanitizeText(res.value, 120)
  }
  return null
}

function selectCandidates(discovered, { maxNodes, maxPromptChars, pid, winInfo, stats }) {
  const nameCounts = new Map()
  const sigCounts = new Map()
  const nativeIdCounts = new Map()
  for (const d of discovered) {
    const nk = normKey(d.name)
    if (nk) nameCounts.set(nk, (nameCounts.get(nk) ?? 0) + 1)
    const sk = `${d.role}\0${nk}\0${normKey(d.context)}`
    sigCounts.set(sk, (sigCounts.get(sk) ?? 0) + 1)
    if (d.nativeId) nativeIdCounts.set(d.nativeId, (nativeIdCounts.get(d.nativeId) ?? 0) + 1)
  }

  const eligible = []
  for (const d of discovered) {
    const nk = normKey(d.name)
    const sk = `${d.role}\0${nk}\0${normKey(d.context)}`
    const hasUniqueNativeId = Boolean(d.nativeId && nativeIdCounts.get(d.nativeId) === 1)
    if ((sigCounts.get(sk) ?? 0) > 1 && !hasUniqueNativeId) {
      stats.skippedAmbiguous++
      continue
    }
    eligible.push({
      ...d,
      uniqueNativeId: hasUniqueNativeId ? d.nativeId : null,
      includeContext: Boolean(nk && (nameCounts.get(nk) ?? 0) > 1 && d.context),
    })
  }

  const candidates = []
  const bindings = Object.create(null)
  let promptChars = 2
  for (let i = 0; i < eligible.length; i++) {
    if (candidates.length >= maxNodes) {
      stats.skippedCapped += eligible.length - i
      break
    }
    const d = eligible[i]
    const id = 'c' + (candidates.length + 1)
    const candidate = {
      id,
      role: d.role,
      name: d.name,
      ...(d.includeContext ? { context: d.context } : {}),
      ...d.norm,
      ...d.states,
    }
    const cost = JSON.stringify(candidate).length + 1
    if (candidates.length > 0 && promptChars + cost > maxPromptChars) {
      stats.skippedCapped++
      continue
    }
    promptChars += cost
    candidates.push(candidate)
    bindings[id] = {
      id,
      pid,
      windowId: winInfo.windowId,
      cgWinId: winInfo.cgWinId,
      role: d.role,
      rawRole: d.rawRole,
      name: d.name,
      context: d.context,
      nativeId: d.uniqueNativeId,
      rawRect: d.rawRect,
      path: d.path,
    }
  }
  stats.exported = candidates.length
  return { candidates, bindings }
}

export function createMacAxReader(api = macAxApi(), now = () => performance.now()) {
  let closed = false

  function makeBudget(startedAt, budgetMs) {
    const deadline = startedAt + budgetMs
    return {
      expired: () => now() >= deadline,
      apply(elem) {
        api.setTimeout(elem, Math.min(Math.max(5, deadline - now()), budgetMs) / 1000)
      },
    }
  }

  function snapshot(request = {}) {
    const startedAt = now()
    const stats = {
      elapsedMs: 0,
      visited: 0,
      discovered: 0,
      exported: 0,
      protectedCount: 0,
      skippedClipped: 0,
      skippedOccluded: 0,
      skippedDisabled: 0,
      skippedAmbiguous: 0,
      skippedUnnamed: 0,
      skippedCapped: 0,
      prunedOutOfArea: 0,
      occluderCount: 0,
      nodeCapped: false,
      depthCapped: false,
      budgetExceeded: false,
    }
    const finish = (payload) => {
      stats.elapsedMs = Math.round((now() - startedAt) * 100) / 100
      return { ...payload, stats }
    }

    if (closed) return finish({ ok: false, reason: 'closed' })
    if (!api.isTrusted()) return finish({ ok: false, reason: 'permission_denied' })

    const pid = request.pid
    const excludePid = request.excludePid ?? process.pid
    const area = request.area
    if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) return finish({ ok: false, reason: 'invalid_target' })
    if (!validRect(area)) return finish({ ok: false, reason: 'invalid_area' })

    const budgetMs = Math.max(1, request.budgetMs ?? DEFAULT_BUDGET_MS)
    const maxDepth = request.maxDepth ?? DEFAULT_MAX_DEPTH
    const maxVisited = request.maxVisited ?? DEFAULT_MAX_VISITED
    const maxNodes = request.maxNodes ?? DEFAULT_MAX_NODES
    const maxPromptChars = request.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS
    const maxNameChars = request.maxNameChars ?? DEFAULT_MAX_NAME_CHARS
    const budget = makeBudget(startedAt, budgetMs)
    const panelRects = panelRectsFrom(request)

    const appElem = api.createApplication(pid)
    if (!appElem) return finish({ ok: false, reason: 'app_unavailable' })

    const queue = []
    let head = 0
    let winElem = null
    try {
      const onScreen = api.onScreenWindows()
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      const winInfo = resolveWindow(api, appElem, pid, onScreen, { ...request, excludePid }, budget.apply)
      if (!winInfo.ok) {
        if (winInfo.reason === 'timeout') stats.budgetExceeded = true
        return finish({ ok: false, reason: winInfo.reason })
      }
      winElem = winInfo.winElem
      stats.occluderCount = winInfo.occluders.length
      const extraMasks = Array.isArray(request.maskRects)
        ? request.maskRects.filter(validRect).map((r) => ({ ...r }))
        : []
      const maskRects = [...panelRects, ...extraMasks, ...winInfo.occluders]
      const protectedRects = []
      const discovered = []
      let sensitiveFocused = false

      queue.push({ ref: winElem, owned: false, depth: 0, context: '', path: [] })
      while (head < queue.length) {
        if (budget.expired()) {
          stats.budgetExceeded = true
          return finish({ ok: false, reason: 'timeout' })
        }
        if (stats.visited >= maxVisited) {
          stats.nodeCapped = true
          break
        }
        const { ref, owned, depth, context, path } = queue[head++]
        stats.visited++

        let children = null
        try {
          const { rawRole, rawSubrole, reason } = readElementInfo(api, ref, budget.apply)
          if (reason === 'timeout' && budget.expired()) {
            stats.budgetExceeded = true
            return finish({ ok: false, reason: 'timeout' })
          }
          if (reason) continue

          if (isSensitiveRole(rawRole, rawSubrole)) {
            const focusedRes = readScalarAttr(api, ref, 'AXFocused', budget.apply)
            const focused = focusedRes.kind === 'boolean' && focusedRes.value === true
            if (focused) sensitiveFocused = true
            const { rect, timedOut } = readRect(api, ref, budget.apply)
            if (timedOut) {
              stats.budgetExceeded = true
              return finish({ ok: false, reason: 'timeout' })
            }
            if (rect && rectsIntersect(rect, area) && !winInfo.occluders.some((m) => rectContained(rect, m))) {
              protectedRects.push({ ...normalizeRect(rect, area), rawRect: rect, ...(focused ? { focused: true } : {}) })
              stats.protectedCount++
            }
            continue
          }

          const { rect, timedOut } = readRect(api, ref, budget.apply)
          if (timedOut) {
            stats.budgetExceeded = true
            return finish({ ok: false, reason: 'timeout' })
          }
          if (rect && depth > 0 && !rectsIntersect(rect, area)) {
            stats.prunedOutOfArea++
            continue
          }

          let nextContext = context
          if (depth > 0) {
            const ctx = readContainerContext(api, ref, rawRole, rect, area, maskRects, budget.apply)
            if (ctx.timedOut && budget.expired()) {
              stats.budgetExceeded = true
              return finish({ ok: false, reason: 'timeout' })
            }
            if (ctx.context) nextContext = ctx.context
          }

          const role = depth > 0 ? mapRole(rawRole, rawSubrole) : null
          if (depth < maxDepth || (role && !INPUT_ROLES.has(rawRole))) {
            const childRes = readElementsAttr(api, ref, 'AXChildren', budget.apply)
            if (childRes.err === AX_ERR_CANNOT_COMPLETE && budget.expired()) {
              stats.budgetExceeded = true
              return finish({ ok: false, reason: 'timeout' })
            }
            children = childRes.refs
          }

          if (role) {
            if (!rect || rect.width < 4 || rect.height < 4 || !rectContained(rect, area)) {
              stats.skippedClipped++
            } else if (maskRects.some((m) => rectsIntersect(rect, m))) {
              stats.skippedOccluded++
            } else {
              const enabledRes = readScalarAttr(api, ref, 'AXEnabled', budget.apply)
              const enabled = enabledRes.kind === 'boolean' ? enabledRes.value : null
              if (attributeFailure(enabledRes) || enabled === false) {
                stats.skippedDisabled++
              } else {
                const isRow = rawRole === 'AXRow' || rawRole === 'AXOutlineRow'
                const name = readActionableName(api, ref, rawRole, area, maskRects, maxNameChars, budget.apply, children)
                const nativeId = readNativeId(api, ref, budget.apply)
                if (!name && !nativeId) {
                  stats.skippedUnnamed++
                } else if (!isRow || (name && (!children || children.length <= 2))) {
                  discovered.push({
                    role,
                    rawRole,
                    name,
                    context: context && context !== name ? context : '',
                    rawRect: rect,
                    norm: normalizeRect(rect, area),
                    states: readStates(api, ref, role, enabled, budget.apply),
                    nativeId,
                    path,
                  })
                  stats.discovered++
                }
              }
            }
          }

          if (children) {
            if (depth >= maxDepth) {
              if (children.length > 0) stats.depthCapped = true
              for (const c of children) api.release(c)
            } else {
              for (let i = 0; i < children.length; i++) {
                queue.push({ ref: children[i], owned: true, depth: depth + 1, context: nextContext, path: [...path, i] })
              }
            }
            children = null
          }
        } finally {
          if (children) {
            for (const c of children) api.release(c)
          }
          if (owned) api.release(ref)
        }
      }

      // Re-verify active focused window, bounds, and occlusion before exporting candidates.
      const recheckStart = now()
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      const freshOnScreen = api.onScreenWindows()
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      const recheckWin = resolveWindow(
        api,
        appElem,
        pid,
        freshOnScreen,
        { allowMainWindow: false, expectedWindowId: winInfo.windowId, excludePid },
        budget.apply,
      )
      stats.recheckMs = Math.round((now() - recheckStart) * 100) / 100
      if (!recheckWin.ok) {
        if (recheckWin.reason === 'timeout') stats.budgetExceeded = true
        return finish({ ok: false, reason: recheckWin.reason })
      }
      api.release(recheckWin.winElem)
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      if (!rectNear(recheckWin.windowRect, winInfo.windowRect, 4)) {
        return finish({ ok: false, reason: 'window_moved' })
      }
      if (
        recheckWin.occluders.some(
          (m) => rectsIntersect(m, area) && !winInfo.occluders.some((prev) => rectNear(prev, m, 2)),
        )
      ) {
        return finish({ ok: false, reason: 'occlusion_changed' })
      }

      const { candidates, bindings } = selectCandidates(discovered, { maxNodes, maxPromptChars, pid, winInfo, stats })
      return finish({
        ok: true,
        observation: {
          observationId: request.observationId || randomUUID(),
          windowId: winInfo.windowId,
          capturedAt: startedAt,
          scope: {
            area: { ...area },
            panels: panelRects.map((p) => ({ ...p })),
            display: request.display ? { ...request.display } : null,
          },
          candidates,
          bindings,
          protectedRects,
          ...(sensitiveFocused ? { sensitiveFocused: true } : {}),
        },
      })
    } finally {
      for (let i = head; i < queue.length; i++) {
        if (queue[i].owned) api.release(queue[i].ref)
      }
      if (winElem) api.release(winElem)
      api.release(appElem)
    }
  }

  function hitTest(request = {}) {
    const startedAt = now()
    const stats = { elapsedMs: 0, hops: 0, matchedBy: null }
    const finish = (payload) => {
      stats.elapsedMs = Math.round((now() - startedAt) * 100) / 100
      return { ...payload, stats }
    }

    if (closed) return finish({ ok: false, reason: 'closed' })
    if (!api.isTrusted()) return finish({ ok: false, reason: 'permission_denied' })

    const { binding, area, point } = request
    if (!binding || !Number.isInteger(binding.pid) || !binding.windowId) return finish({ ok: false, reason: 'invalid_binding' })
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return finish({ ok: false, reason: 'invalid_point' })
    if (area && !pointInRect(point, area)) return finish({ ok: false, reason: 'out_of_area' })

    const budgetMs = Math.max(1, request.budgetMs ?? DEFAULT_BUDGET_MS)
    const maxContextHops = request.maxDepth ?? DEFAULT_MAX_DEPTH
    const budget = makeBudget(startedAt, budgetMs)
    const excludePid = request.excludePid ?? process.pid
    const panelRects = panelRectsFrom(request)
    if (panelRects.some((p) => pointInRect(point, p))) return finish({ ok: false, reason: 'occluded_by_panel' })

    const appElem = api.createApplication(binding.pid)
    if (!appElem) return finish({ ok: false, reason: 'app_unavailable' })

    let current = null
    try {
      const onScreen = api.onScreenWindows()
      if (budget.expired()) return finish({ ok: false, reason: 'timeout' })

      // Strictly confirm the app's currently focused window still matches binding.windowId
      // (no AXMainWindow fallback) using the same onScreen snapshot and remaining budget.
      const focused = resolveWindow(
        api,
        appElem,
        binding.pid,
        onScreen,
        { allowMainWindow: false, expectedWindowId: binding.windowId, excludePid },
        budget.apply,
      )
      if (!focused.ok) return finish({ ok: false, reason: focused.reason })
      api.release(focused.winElem)

      const targetRect = focused.windowRect
      if (!pointInRect(point, targetRect)) return finish({ ok: false, reason: 'outside_window' })
      if (focused.occluders.some((r) => pointInRect(point, r))) {
        return finish({ ok: false, reason: 'occluded_by_window' })
      }
      const maskRects = [...panelRects, ...focused.occluders]

      if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
      budget.apply(appElem)
      const hit = api.elementAtPosition(appElem, point.x, point.y)
      if (hit.err === AX_ERR_API_DISABLED) return finish({ ok: false, reason: 'permission_denied' })
      if (hit.err === AX_ERR_CANNOT_COMPLETE) return finish({ ok: false, reason: 'timeout' })
      if (!hit.ref) return finish({ ok: false, reason: 'no_hit' })

      current = hit.ref
      // Fail closed: confirm the hit element belongs to binding.windowId using shared window logic.
      const hitWin = readElementAttr(api, current, 'AXWindow', budget.apply)
      if (hitWin.err === AX_ERR_CANNOT_COMPLETE) return finish({ ok: false, reason: 'timeout' })
      if (!hitWin.ref) return finish({ ok: false, reason: 'window_unconfirmed' })
      try {
        const winCheck = matchOnScreenWindow(api, hitWin.ref, binding.pid, onScreen, budget.apply)
        if (!winCheck.ok) return finish({ ok: false, reason: winCheck.reason })
        if (winCheck.windowId !== binding.windowId) return finish({ ok: false, reason: 'window_mismatch' })
      } finally {
        api.release(hitWin.ref)
      }

      const checkArea = area ?? targetRect
      for (let hop = 0; hop < 6 && current; hop++) {
        if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
        stats.hops = hop + 1
        const { rawRole, rawSubrole, reason } = readElementInfo(api, current, budget.apply)
        if (reason) return finish({ ok: false, reason })
        if (rawRole === 'AXWindow' || rawRole === 'AXApplication') break
        if (isSensitiveRole(rawRole, rawSubrole)) return finish({ ok: false, reason: 'sensitive_target' })

        const role = mapRole(rawRole, rawSubrole)
        if (role != null) {
          // Never climb past another interactive control (even of the same role) to match an ancestor.
          if (role !== binding.role) return finish({ ok: false, reason: 'interactive_child_mismatch' })
          const enabled = readScalarAttr(api, current, 'AXEnabled', budget.apply)
          const failure = attributeFailure(enabled)
          if (failure || enabled.value === false) return finish({ ok: false, reason: failure || 'disabled' })
          const { rect, timedOut } = readRect(api, current, budget.apply)
          if (timedOut) return finish({ ok: false, reason: 'timeout' })
          if (!rect || !pointInRect(point, rect)) return finish({ ok: false, reason: 'target_moved' })
          if (area && !rectContained(rect, area)) return finish({ ok: false, reason: 'clipped' })
          if (maskRects.some((m) => rectsIntersect(rect, m))) return finish({ ok: false, reason: 'occluded' })
          if (!rectNear(rect, binding.rawRect, 8)) return finish({ ok: false, reason: 'target_moved' })
          const parentError = checkParents(api, current, binding.context, checkArea, maskRects, maxContextHops, budget)
          if (parentError) return finish({ ok: false, reason: parentError })

          let children = null
          try {
            if (!INPUT_ROLES.has(rawRole)) {
              children = readElementsAttr(api, current, 'AXChildren', budget.apply).refs
            }
            const name = readActionableName(api, current, rawRole, checkArea, maskRects, DEFAULT_MAX_NAME_CHARS, budget.apply, children)
            if (binding.name && normKey(name) !== normKey(binding.name)) return finish({ ok: false, reason: 'name_mismatch' })
            if (binding.nativeId && readNativeId(api, current, budget.apply) !== binding.nativeId) {
              return finish({ ok: false, reason: 'target_mismatch' })
            }
          } finally {
            if (children) {
              for (const c of children) api.release(c)
            }
          }

          // Re-verify active focused window and fresh occlusion immediately before returning success.
          const recheckStart = now()
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          const freshOnScreen = api.onScreenWindows()
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          const recheckWin = resolveWindow(
            api,
            appElem,
            binding.pid,
            freshOnScreen,
            { allowMainWindow: false, expectedWindowId: binding.windowId, excludePid },
            budget.apply,
          )
          stats.recheckMs = Math.round((now() - recheckStart) * 100) / 100
          if (!recheckWin.ok) return finish({ ok: false, reason: recheckWin.reason })
          api.release(recheckWin.winElem)
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          if (!rectNear(recheckWin.windowRect, targetRect, 4)) return finish({ ok: false, reason: 'window_moved' })
          if (!pointInRect(point, recheckWin.windowRect)) return finish({ ok: false, reason: 'outside_window' })
          if (recheckWin.occluders.some((r) => pointInRect(point, r))) {
            return finish({ ok: false, reason: 'occluded_by_window' })
          }
          if (recheckWin.occluders.some((m) => rectsIntersect(rect, m))) {
            return finish({ ok: false, reason: 'occluded' })
          }

          stats.matchedBy = binding.nativeId
            ? binding.context
              ? 'nativeId_context'
              : 'nativeId'
            : binding.context
              ? 'role_name_context_rect'
              : 'role_name_rect'
          return finish({ ok: true, matched: true })
        }

        // Only climb through provably subordinate decorative/wrapper elements that are visible & unoccluded.
        if (!PASSTHROUGH_ROLES.has(rawRole)) return finish({ ok: false, reason: 'unverifiable_hit' })
        const { rect: subRect, timedOut: subTimedOut } = readRect(api, current, budget.apply)
        if (subTimedOut) return finish({ ok: false, reason: 'timeout' })
        if (!isVisibleRect(subRect, checkArea, maskRects) || !pointInRect(point, subRect)) {
          return finish({ ok: false, reason: 'unverifiable_hit' })
        }

        const next = readElementAttr(api, current, 'AXParent', budget.apply)
        api.release(current)
        current = next.ref
        if (next.err === AX_ERR_CANNOT_COMPLETE) return finish({ ok: false, reason: 'timeout' })
      }
      return finish({ ok: false, reason: 'target_mismatch' })
    } finally {
      if (current) api.release(current)
      api.release(appElem)
    }
  }

  return {
    snapshot,
    hitTest,
    close() {
      if (closed) return
      closed = true
      api.close?.()
    },
  }
}
