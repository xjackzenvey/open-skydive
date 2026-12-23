import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { projectWindowBounds } from '../src/viewport.mjs'

// Read-only Windows UI Automation (UIA) accessibility collector.
// Mirrors the snapshot()/hitTest()/protectedRects/sensitiveFocused/close()
// contract of ax-macos.mjs and ax-linux.mjs. Lazy-loads ole32/oleaut32/user32/
// dwmapi via koffi only on Win64 desktop sessions; never loads DLLs on other
// platforms or on the practice canvas, and never reads ValuePattern/TextPattern.

const DEFAULT_BUDGET_MS = 150
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_MAX_VISITED = 600
const DEFAULT_MAX_NODES = 120
const DEFAULT_MAX_PROMPT_CHARS = 4000
const DEFAULT_MAX_NAME_CHARS = 80
const MAX_CONTEXT_CHARS = 40
const MAX_CHILDREN_PER_NODE = 600
const MAX_HIT_HOPS = 6
const MIN_PARENT_HOPS = 24
const MAX_TOP_LEVEL_WINDOWS = 512

const HRESULT_E_ACCESSDENIED = -2147024891 // 0x80070005
const HRESULT_UIA_ELEMENT_NOT_AVAILABLE = -2147220991 // 0x80040201
const HRESULT_RPC_E_CHANGED_MODE = -2147417850 // 0x80010106
const COINIT_MULTITHREADED = 0x0
const CLSCTX_INPROC_SERVER = 0x1
const GW_HWNDNEXT = 2
const GWL_EXSTYLE = -20
const WS_EX_TRANSPARENT = 0x00000020
const WS_EX_LAYERED = 0x00080000
const DWMWA_EXTENDED_FRAME_BOUNDS = 9
const DWMWA_CLOAKED = 14

// UIA property IDs for read-only state queries (never ValuePattern/TextPattern in snapshot/hitTest).
const UIA_EXPAND_COLLAPSE_STATE_PROPERTY_ID = 30070
const UIA_SELECTION_ITEM_IS_SELECTED_PROPERTY_ID = 30079
const UIA_TOGGLE_STATE_PROPERTY_ID = 30086
const UIA_IS_READ_ONLY_ATTRIBUTE_ID = 40015
const VT_I4 = 3
const VT_BOOL = 11

// Non-secret element metadata property IDs for IUIAutomationCacheRequest.
// Never cache Name, AutomationId, Value, or Text so password controls are
// identified and redacted before any text property is ever queried.
const CACHE_INFO_PROPERTY_IDS = [
  30001, // BoundingRectangle
  30002, // ProcessId
  30003, // ControlType
  30004, // LocalizedControlType
  30008, // HasKeyboardFocus
  30010, // IsEnabled
  30012, // ClassName
  30019, // IsPassword
  30020, // NativeWindowHandle
  30022, // IsOffscreen
  30101, // AriaRole
]
const TREE_SCOPE_ELEMENT_AND_CHILDREN = 3

// UIA pattern IDs and text enums (verified against Windows SDK 10.0.26100.0 UIAutomationCore.h).
export const UIA_PATTERN_ID = Object.freeze({
  VALUE: 10002,
  TEXT: 10014,
  TEXT2: 10024,
})
const TEXT_ENDPOINT_START = 0
const TEXT_ENDPOINT_END = 1
const SUPPORTED_TEXT_SELECTION_NONE = 0

// Standard Windows UIA ControlType IDs from UIAutomationClient.h.
export const WIN_CONTROL_TYPE = Object.freeze({
  BUTTON: 50000,
  CALENDAR: 50001,
  CHECK_BOX: 50002,
  COMBO_BOX: 50003,
  EDIT: 50004,
  HYPERLINK: 50005,
  IMAGE: 50006,
  LIST_ITEM: 50007,
  LIST: 50008,
  MENU: 50009,
  MENU_BAR: 50010,
  MENU_ITEM: 50011,
  PROGRESS_BAR: 50012,
  RADIO_BUTTON: 50013,
  SCROLL_BAR: 50014,
  SLIDER: 50015,
  SPINNER: 50016,
  STATUS_BAR: 50017,
  TAB: 50018,
  TAB_ITEM: 50019,
  TEXT: 50020,
  TOOL_BAR: 50021,
  TOOL_TIP: 50022,
  TREE: 50023,
  TREE_ITEM: 50024,
  CUSTOM: 50025,
  GROUP: 50026,
  THUMB: 50027,
  DATA_GRID: 50028,
  DATA_ITEM: 50029,
  DOCUMENT: 50030,
  SPLIT_BUTTON: 50031,
  WINDOW: 50032,
  PANE: 50033,
  HEADER: 50034,
  HEADER_ITEM: 50035,
  TABLE: 50036,
  TITLE_BAR: 50037,
  SEPARATOR: 50038,
  APP_BAR: 50040,
})

const INPUT_ROLES = new Set([WIN_CONTROL_TYPE.EDIT, WIN_CONTROL_TYPE.COMBO_BOX])
// Exclude DOCUMENT and WINDOW so browser page titles / window titles never leak as context.
const CONTEXT_ROLES = new Set([
  WIN_CONTROL_TYPE.GROUP,
  WIN_CONTROL_TYPE.PANE,
  WIN_CONTROL_TYPE.TOOL_BAR,
  WIN_CONTROL_TYPE.TAB,
  WIN_CONTROL_TYPE.LIST,
  WIN_CONTROL_TYPE.TABLE,
  WIN_CONTROL_TYPE.DATA_GRID,
  WIN_CONTROL_TYPE.TREE,
  WIN_CONTROL_TYPE.TREE_ITEM,
  WIN_CONTROL_TYPE.APP_BAR,
  WIN_CONTROL_TYPE.CUSTOM,
])
const SELECTED_ROLES = new Set(['tab', 'listitem', 'menuitem', 'radio'])
const CHECKED_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitem'])
const EXPANDED_ROLES = new Set(['combobox', 'button', 'listitem'])
const PASSTHROUGH_ROLES = new Set([
  WIN_CONTROL_TYPE.TEXT,
  WIN_CONTROL_TYPE.IMAGE,
  WIN_CONTROL_TYPE.PANE,
  WIN_CONTROL_TYPE.GROUP,
  WIN_CONTROL_TYPE.CUSTOM,
])
// Text may contain links (including in tooltips), and scroll bars can host buttons.
const LEAF_CONTROL_TYPES = new Set([
  WIN_CONTROL_TYPE.IMAGE,
  WIN_CONTROL_TYPE.SEPARATOR,
  WIN_CONTROL_TYPE.THUMB,
  WIN_CONTROL_TYPE.PROGRESS_BAR,
])

// {FF48DBA4-60EF-4201-AA87-54103EEF594E}
const CLSID_CUIAutomation = Buffer.from([
  0xa4, 0xdb, 0x48, 0xff, 0xef, 0x60, 0x01, 0x42, 0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e,
])
// {30CBE57D-D9D0-452A-AB13-7AC5AC4825EE}
const IID_IUIAutomation = Buffer.from([
  0x7d, 0xe5, 0xcb, 0x30, 0xd0, 0xd9, 0x2a, 0x45, 0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee,
])
// {32EBA289-3583-42C9-9C59-3B6D9A1E9B6A}
const IID_IUIAutomationTextPattern = Buffer.from([
  0x89, 0xa2, 0xeb, 0x32, 0x83, 0x35, 0xc9, 0x42, 0x9c, 0x59, 0x3b, 0x6d, 0x9a, 0x1e, 0x9b, 0x6a,
])
// {506A921A-FCC9-409F-B23B-37EB74106872}
const IID_IUIAutomationTextPattern2 = Buffer.from([
  0x1a, 0x92, 0x6a, 0x50, 0xc9, 0xfc, 0x9f, 0x40, 0xb2, 0x3b, 0x37, 0xeb, 0x74, 0x10, 0x68, 0x72,
])
// {A94CD8B1-0844-4CD6-9D2D-640537AB39E9}
const IID_IUIAutomationValuePattern = Buffer.from([
  0xb1, 0xd8, 0x4c, 0xa9, 0x44, 0x08, 0xd6, 0x4c, 0x9d, 0x2d, 0x64, 0x05, 0x37, 0xab, 0x39, 0xe9,
])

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

export function isSensitiveControl({ isPassword = false, className = '', ariaRole = '', localizedControlType = '' } = {}) {
  if (isPassword === true) return true
  const re = /password|secure/i
  return re.test(String(className || '')) || re.test(String(ariaRole || '')) || re.test(String(localizedControlType || ''))
}

export function mapRole(controlType, ariaRole = '') {
  const aria = String(ariaRole || '').trim().toLowerCase()
  switch (controlType) {
    case WIN_CONTROL_TYPE.BUTTON:
    case WIN_CONTROL_TYPE.SPLIT_BUTTON:
      if (aria === 'switch') return 'switch'
      if (aria === 'tab') return 'tab'
      return 'button'
    case WIN_CONTROL_TYPE.CHECK_BOX:
      return aria === 'switch' ? 'switch' : 'checkbox'
    case WIN_CONTROL_TYPE.COMBO_BOX:
      return 'combobox'
    case WIN_CONTROL_TYPE.HYPERLINK:
      return 'link'
    case WIN_CONTROL_TYPE.RADIO_BUTTON:
      return 'radio'
    case WIN_CONTROL_TYPE.TAB_ITEM:
      return 'tab'
    case WIN_CONTROL_TYPE.MENU_ITEM:
      return 'menuitem'
    case WIN_CONTROL_TYPE.EDIT:
      return 'textbox'
    case WIN_CONTROL_TYPE.SLIDER:
      return 'slider'
    case WIN_CONTROL_TYPE.LIST_ITEM:
    case WIN_CONTROL_TYPE.TREE_ITEM:
    case WIN_CONTROL_TYPE.DATA_ITEM:
      return 'listitem'
    default:
      return null
  }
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

function intersectRects(a, b) {
  if (!validRect(a) || !validRect(b)) return null
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
}

const isVisibleRect = (rect, area, maskRects) =>
  Boolean(rect && rectContained(rect, area) && !maskRects.some((m) => rectsIntersect(rect, m)))

const panelRectsFrom = (request) => (request.panels ?? (request.panel ? [request.panel] : [])).filter(validRect)

const masksFrom = (request, panels) =>
  panels.concat(Array.isArray(request.maskRects) ? request.maskRects.filter(validRect) : [])

function displayPhysicalBox(d) {
  if (!d?.bounds || !validRect(d.bounds)) return null
  const scale = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1
  const origin =
    d.physicalOrigin && Number.isFinite(d.physicalOrigin.x) && Number.isFinite(d.physicalOrigin.y)
      ? d.physicalOrigin
      : { x: Math.round(d.bounds.x * scale), y: Math.round(d.bounds.y * scale) }
  return {
    display: { bounds: d.bounds, scaleFactor: scale },
    origin,
    physBounds: {
      x: origin.x,
      y: origin.y,
      width: Math.round(d.bounds.width * scale),
      height: Math.round(d.bounds.height * scale),
    },
  }
}

// Convert a Win32/UIA physical pixel rectangle into Electron logical DIPs,
// supporting negative origins and mixed-DPI multi-monitor setups.
export function physicalRectToDip(physRect, { display = null, displays = null } = {}) {
  if (!validRect(physRect)) return null
  // Keep all layers in the capture display's coordinate space, even for
  // windows centered on another monitor with a different scale.
  const selected = display && displayPhysicalBox(display)
  if (selected) return projectWindowBounds(physRect, selected.display, selected.origin)
  const list = Array.isArray(displays) ? displays.map(displayPhysicalBox).filter(Boolean) : []
  if (list.length > 0) {
    const center = { x: physRect.x + physRect.width / 2, y: physRect.y + physRect.height / 2 }
    const hit =
      list.find((m) => pointInRect(center, m.physBounds)) ??
      list.find((m) => pointInRect({ x: physRect.x, y: physRect.y }, m.physBounds)) ??
      list.find((m) => rectsIntersect(physRect, m.physBounds)) ??
      list[0]
    return projectWindowBounds(physRect, hit.display, hit.origin)
  }
  return { ...physRect }
}

// Convert a logical DIP coordinate (from Electron/overlay) into Win32 physical
// pixels for IUIAutomation::ElementFromPoint on mixed-DPI multi-monitor setups.
export function dipPointToPhysical(dipPoint, { display = null, displays = null } = {}) {
  if (!dipPoint || !Number.isFinite(dipPoint.x) || !Number.isFinite(dipPoint.y)) return null
  const list = Array.isArray(displays) ? displays.map(displayPhysicalBox).filter(Boolean) : []
  const target = (display && displayPhysicalBox(display)) ??
    list.find((m) => pointInRect(dipPoint, m.display.bounds)) ?? list[0]
  if (!target) return { x: Math.round(dipPoint.x), y: Math.round(dipPoint.y) }
  const { bounds, scaleFactor } = target.display
  return {
    x: Math.round(target.origin.x + (dipPoint.x - bounds.x) * scaleFactor),
    y: Math.round(target.origin.y + (dipPoint.y - bounds.y) * scaleFactor),
  }
}

function normalizeRect(rect, area) {
  return {
    x: clamp(Math.round(((rect.x + rect.width / 2 - area.x) * 1000) / Math.max(1, area.width - 1)), 0, 1000),
    y: clamp(Math.round(((rect.y + rect.height / 2 - area.y) * 1000) / Math.max(1, area.height - 1)), 0, 1000),
    width: clamp(Math.round((rect.width * 1000) / Math.max(1, area.width)), 1, 1000),
    height: clamp(Math.round((rect.height * 1000) / Math.max(1, area.height)), 1, 1000),
  }
}

export function projectWindowsToDip(rawWindows, mapping) {
  if (!Array.isArray(rawWindows)) return []
  const out = []
  for (const w of rawWindows) {
    if (!w || w.visible === false || w.cloaked === true || w.minimized === true) continue
    const dip = physicalRectToDip(w.rect, mapping)
    if (!validRect(dip) || dip.width < 2 || dip.height < 2) continue
    out.push({
      hwnd: String(w.hwnd),
      pid: Number(w.pid) || 0,
      rect: dip,
    })
  }
  return out
}

function collectOccluders(onScreen, matched, excludePid) {
  const targetIndex = onScreen.findIndex((w) => w.hwnd === matched.hwnd && w.pid === matched.pid)
  const occluders = []
  for (let i = 0; i < targetIndex; i++) {
    const w = onScreen[i]
    if (w.pid === excludePid) continue
    if (w.rect.width >= 2 && w.rect.height >= 2) occluders.push({ ...w.rect })
  }
  return occluders
}

export function resolveForegroundWindow(api, pid, onScreen, options) {
  const fgRaw = api.getForegroundWindow?.()
  const fgHwnd = fgRaw != null && String(fgRaw) !== '0' ? String(fgRaw) : null
  const wantHwnd = options.expectedWindowId
    ? String(options.expectedWindowId).split(':')[1]
    : options.hwnd != null
      ? String(options.hwnd)
      : fgHwnd

  if (!fgHwnd) return { ok: false, reason: 'no_focused_window' }
  if (wantHwnd && fgHwnd !== wantHwnd) {
    return { ok: false, reason: options.expectedWindowId ? 'window_changed' : 'window_unconfirmed' }
  }
  const matched = onScreen.find((w) => w.hwnd === fgHwnd)
  if (!matched) return { ok: false, reason: 'window_unconfirmed' }
  if (matched.pid !== pid) return { ok: false, reason: options.expectedWindowId ? 'window_changed' : 'window_unconfirmed' }
  const windowId = `${pid}:${matched.hwnd}`
  if (options.expectedWindowId && options.expectedWindowId !== windowId) {
    return { ok: false, reason: 'window_changed' }
  }
  return {
    ok: true,
    matched,
    hwnd: matched.hwnd,
    windowId,
    windowRect: matched.rect,
    occluders: collectOccluders(onScreen, matched, options.excludePid),
  }
}

function walkChildren(api, ref, maxChildren, budget) {
  const refs = []
  while (refs.length < maxChildren && !budget?.expired()) {
    const child = refs.length ? api.getNextSibling(refs.at(-1)) : api.getFirstChild(ref)
    if (!child) break
    refs.push(child)
  }
  return refs
}

function readChildren(api, ref, budget) {
  if (budget.expired()) return { refs: null, timedOut: true }
  const refs = api.getChildren
    ? api.getChildren(ref, MAX_CHILDREN_PER_NODE, budget)
    : walkChildren(api, ref, MAX_CHILDREN_PER_NODE, budget)
  if (budget.expired()) {
    releaseAll(api, refs)
    return { refs: null, timedOut: true }
  }
  return { refs: refs?.length ? refs : null, timedOut: false }
}

function releaseAll(api, refs) {
  if (!refs) return
  for (const r of refs) api.release(r)
}

function probeReadableElement(api, ref, area, maskRects, mapping, budget) {
  if (budget.expired()) return { ok: false, timedOut: true }
  const info = api.getElementInfo(ref)
  if (!info || info.accessDenied) return { ok: false, accessDenied: Boolean(info?.accessDenied) }
  if (isSensitiveControl(info)) return { ok: false }
  if (info.isOffscreen) return { ok: false }
  const rect = physicalRectToDip(info.rect, mapping)
  if (!isVisibleRect(rect, area, maskRects)) return { ok: false }
  return { ok: true, controlType: info.controlType, info }
}

function areSiblings(api, elem, other) {
  const p1 = api.getParent(elem)
  if (!p1) return false
  let p2 = null
  try {
    p2 = api.getParent(other)
    return Boolean(p2 && api.equal(p1, p2))
  } finally {
    if (p2) api.release(p2)
    api.release(p1)
  }
}

function readActionableName(api, ref, info, role, area, maskRects, mapping, maxChars, budget, children) {
  if (budget.expired()) return ''
  const own = sanitizeText(api.getName(ref), maxChars)
  if (own) return own
  const labeledBy = api.getLabeledBy?.(ref)
  if (labeledBy) {
    try {
      if (areSiblings(api, ref, labeledBy)) {
        const probe = probeReadableElement(api, labeledBy, area, maskRects, mapping, budget)
        if (probe.ok) {
          const text = sanitizeText(api.getName(labeledBy), maxChars)
          if (text) return text
        }
      }
    } finally {
      api.release(labeledBy)
    }
  }
  if (INPUT_ROLES.has(info.controlType) || role === 'textbox') return ''
  if (!Array.isArray(children) || children.length === 0 || children.length > 4) return ''
  for (const child of children) {
    if (budget.expired()) return ''
    const probe = probeReadableElement(api, child, area, maskRects, mapping, budget)
    if (!probe.ok) continue
    const text = sanitizeText(api.getName(child), maxChars)
    if (text) return text
    if (probe.controlType === WIN_CONTROL_TYPE.PANE || probe.controlType === WIN_CONTROL_TYPE.GROUP) {
      const grand = readChildren(api, child, budget)
      if (grand.timedOut) return ''
      if (grand.refs) {
        try {
          if (grand.refs.length > 0 && grand.refs.length <= 4) {
            for (const g of grand.refs) {
              if (budget.expired()) return ''
              if (!probeReadableElement(api, g, area, maskRects, mapping, budget).ok) continue
              const label = sanitizeText(api.getName(g), maxChars)
              if (label) return label
            }
          }
        } finally {
          releaseAll(api, grand.refs)
        }
      }
    }
  }
  return ''
}

function readStates(api, ref, info, role) {
  const states = { focused: Boolean(info.hasKeyboardFocus) }
  if (info.isEnabled === true) states.disabled = false
  if (SELECTED_ROLES.has(role)) {
    const selected = api.getIsSelected?.(ref)
    if (typeof selected === 'boolean') states.selected = selected
  }
  if (CHECKED_ROLES.has(role)) {
    const toggle = api.getToggleState?.(ref)
    if (toggle === false || toggle === true || toggle === 'mixed') states.checked = toggle
  }
  if (EXPANDED_ROLES.has(role)) {
    const expanded = api.getExpandedState?.(ref)
    if (typeof expanded === 'boolean') states.expanded = expanded
  }
  return states
}

function validateParents(api, start, expectedHwnd, expectedPid, expectedContext, area, maskRects, mapping, maxHops, budget) {
  if (!expectedHwnd || !expectedPid) return 'window_mismatch'
  const parents = []
  try {
    let cursor = start
    let reachedWindow = false
    let foundContext = null
    for (let hop = 0; hop <= maxHops; hop++) {
      if (budget.expired()) return 'timeout'
      const parent = api.getParent(cursor)
      if (!parent) break
      parents.push(parent)
      const info = api.getElementInfo(parent)
      if (!info) return budget.expired() ? 'timeout' : 'context_mismatch'
      if (info.accessDenied) return 'access_denied'
      if (isSensitiveControl(info)) return 'context_mismatch'
      // Hosted child trees (e.g. UWP SystemSettings inside ApplicationFrameHost,
      // or Chromium/WebView2 subprocesses) expose intermediate nodes — including
      // nested child ControlType.Window nodes like Windows.UI.Core.CoreWindow —
      // with a different HWND and processId. Keep walking up until we reach the
      // expected top-level host HWND and verify its PID; fail closed if we never
      // reach it.
      if (info.nativeWindowHandle && String(info.nativeWindowHandle) === expectedHwnd) {
        if (!info.processId || info.processId !== expectedPid) return 'window_mismatch'
        reachedWindow = true
        break
      }
      if (expectedContext && foundContext === null && CONTEXT_ROLES.has(info.controlType)) {
        const rect = physicalRectToDip(info.rect, mapping)
        if (!info.isOffscreen && rect && isVisibleRect(rect, area, maskRects)) {
          const ctx = sanitizeText(api.getName(parent), MAX_CONTEXT_CHARS)
          if (ctx) foundContext = ctx
        }
      }
      cursor = parent
    }
    if (!reachedWindow) return 'window_mismatch'
    if (!expectedContext) return null
    return foundContext && normKey(foundContext) === normKey(expectedContext) ? null : 'context_mismatch'
  } finally {
    releaseAll(api, parents)
  }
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
      hwnd: winInfo.hwnd,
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

export function createWindowsAxReader(api = winAxApi(), now = () => performance.now()) {
  let closed = false

  function makeBudget(startedAt, budgetMs) {
    const deadline = startedAt + budgetMs
    return {
      expired: () => now() >= deadline,
    }
  }

  function availability() {
    if (closed) return { ok: false, reason: 'closed' }
    if (api.isSupported && !api.isSupported()) return { ok: false, reason: 'unsupported_platform' }
    if (!api.isAvailable || !api.isAvailable()) return { ok: false, reason: 'uia_unavailable' }
    return null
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

    const unavailable = availability()
    if (unavailable) return finish({ ok: false, reason: unavailable.reason })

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
    const mapping = { display: request.display ?? null, displays: request.displays ?? null }
    const panelRects = panelRectsFrom(request)
    const baseMasks = masksFrom(request, panelRects)

    const rawOnScreen = api.onScreenWindows()
    if (budget.expired()) {
      stats.budgetExceeded = true
      return finish({ ok: false, reason: 'timeout' })
    }
    const onScreen = projectWindowsToDip(rawOnScreen, mapping)
    const winInfo = resolveForegroundWindow(api, pid, onScreen, { ...request, excludePid })
    if (!winInfo.ok) return finish({ ok: false, reason: winInfo.reason })

    const rootRes = api.elementFromHandle(winInfo.hwnd)
    if (budget.expired()) {
      if (rootRes?.ref) api.release(rootRes.ref)
      stats.budgetExceeded = true
      return finish({ ok: false, reason: 'timeout' })
    }
    if (rootRes?.accessDenied) return finish({ ok: false, reason: 'access_denied' })
    if (!rootRes?.ref) return finish({ ok: false, reason: rootRes?.reason || 'window_unconfirmed' })

    const winElem = rootRes.ref
    const queue = []
    let head = 0
    try {
      const rootInfo = api.getElementInfo(winElem)
      if (rootInfo?.accessDenied) return finish({ ok: false, reason: 'access_denied' })
      if (!rootInfo || (rootInfo.processId && rootInfo.processId !== pid)) {
        return finish({ ok: false, reason: 'window_unconfirmed' })
      }
      stats.occluderCount = winInfo.occluders.length
      const maskRects = baseMasks.concat(winInfo.occluders)
      const protectedRects = []
      const discovered = []
      let sensitiveFocused = false
      let sensitiveBoundaryUnknown = false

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
          const info = depth === 0 ? rootInfo : api.getElementInfo(ref)
          if (budget.expired()) {
            stats.budgetExceeded = true
            return finish({ ok: false, reason: 'timeout' })
          }
          if (info?.accessDenied) {
            if (depth === 0) return finish({ ok: false, reason: 'access_denied' })
            continue
          }
          if (!info || !Number.isInteger(info.controlType)) continue

          if (isSensitiveControl(info)) {
            if (info.hasKeyboardFocus) sensitiveFocused = true
            const dipRect = physicalRectToDip(info.rect, mapping)
            if (!validRect(dipRect)) {
              sensitiveBoundaryUnknown = true
              sensitiveFocused = true
              stats.protectedCount++
            } else if (
              rectsIntersect(dipRect, area) &&
              !winInfo.occluders.some((m) => rectContained(dipRect, m)) &&
              !baseMasks.some((m) => rectContained(dipRect, m))
            ) {
              protectedRects.push({
                ...normalizeRect(dipRect, area),
                rawRect: dipRect,
                ...(info.hasKeyboardFocus ? { focused: true } : {}),
              })
              stats.protectedCount++
            }
            continue
          }

          if (depth > 0 && info.isOffscreen) continue
          const rect = physicalRectToDip(info.rect, mapping)
          if (rect && depth > 0 && !rectsIntersect(rect, area)) {
            stats.prunedOutOfArea++
            continue
          }

          let nextContext = context
          if (depth > 0 && rect && CONTEXT_ROLES.has(info.controlType) && isVisibleRect(rect, area, maskRects)) {
            const rawContext = sanitizeText(api.getName(ref), MAX_CONTEXT_CHARS)
            if (rawContext) nextContext = rawContext
          }

          const role = depth > 0 ? mapRole(info.controlType, info.ariaRole) : null
          const canDescend = depth === 0 || !LEAF_CONTROL_TYPES.has(info.controlType)
          if (canDescend && (depth < maxDepth || (role && !INPUT_ROLES.has(info.controlType)))) {
            const childRes = readChildren(api, ref, budget)
            if (childRes.timedOut) {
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
            } else if (info.isEnabled === false) {
              stats.skippedDisabled++
            } else if (info.isOffscreen) {
              stats.skippedOccluded++
            } else {
              const isRow = info.controlType === WIN_CONTROL_TYPE.DATA_ITEM || info.controlType === WIN_CONTROL_TYPE.TREE_ITEM
              const name = readActionableName(
                api,
                ref,
                info,
                role,
                area,
                maskRects,
                mapping,
                maxNameChars,
                budget,
                children,
              )
              if (budget.expired()) {
                stats.budgetExceeded = true
                return finish({ ok: false, reason: 'timeout' })
              }
              const nativeId = sanitizeText(api.getAutomationId?.(ref) || '', 120) || null
              if (!name && !nativeId) {
                stats.skippedUnnamed++
              } else if (!isRow || (name && (!children || children.length <= 2))) {
                discovered.push({
                  role,
                  rawRole: info.controlType,
                  name,
                  context: context && context !== name ? context : '',
                  rawRect: rect,
                  norm: normalizeRect(rect, area),
                  states: readStates(api, ref, info, role),
                  nativeId,
                  path,
                })
                stats.discovered++
              }
            }
          }

          if (children) {
            if (depth >= maxDepth) {
              if (children.length > 0) stats.depthCapped = true
              releaseAll(api, children)
            } else {
              for (let i = 0; i < children.length; i++) {
                queue.push({ ref: children[i], owned: true, depth: depth + 1, context: nextContext, path: [...path, i] })
              }
            }
            children = null
          }
        } finally {
          releaseAll(api, children)
          if (owned) api.release(ref)
        }
      }

      // Re-verify active foreground window, bounds, and Z-order occluders before export.
      const recheckStart = now()
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      const freshOnScreen = projectWindowsToDip(api.onScreenWindows(), mapping)
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      const recheckWin = resolveForegroundWindow(api, pid, freshOnScreen, {
        expectedWindowId: winInfo.windowId,
        excludePid,
      })
      stats.recheckMs = Math.round((now() - recheckStart) * 100) / 100
      if (!recheckWin.ok) return finish({ ok: false, reason: recheckWin.reason })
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

      if (sensitiveBoundaryUnknown) {
        const winClip = intersectRects(winInfo.windowRect, area) ?? { ...area }
        protectedRects.push({
          ...normalizeRect(winClip, area),
          rawRect: winClip,
          boundaryUnknown: true,
          focused: true,
        })
      }

      const { candidates, bindings } = sensitiveBoundaryUnknown
        ? { candidates: [], bindings: Object.create(null) }
        : selectCandidates(discovered, { maxNodes, maxPromptChars, pid, winInfo, stats })
      if (sensitiveBoundaryUnknown) stats.exported = 0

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
          ...(sensitiveBoundaryUnknown ? { sensitiveBoundaryUnknown: true } : {}),
        },
      })
    } finally {
      for (let i = head; i < queue.length; i++) {
        if (queue[i].owned) api.release(queue[i].ref)
      }
      api.release(winElem)
    }
  }

  function hitTest(request = {}) {
    const startedAt = now()
    const stats = { elapsedMs: 0, hops: 0, matchedBy: null }
    const finish = (payload) => {
      stats.elapsedMs = Math.round((now() - startedAt) * 100) / 100
      return { ...payload, stats }
    }

    const unavailable = availability()
    if (unavailable) return finish({ ok: false, reason: unavailable.reason })

    const { binding, area, point } = request
    if (!binding || !Number.isInteger(binding.pid) || !binding.windowId) {
      return finish({ ok: false, reason: 'invalid_binding' })
    }
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return finish({ ok: false, reason: 'invalid_point' })
    }
    if (area && !pointInRect(point, area)) return finish({ ok: false, reason: 'out_of_area' })

    const budgetMs = Math.max(1, request.budgetMs ?? DEFAULT_BUDGET_MS)
    const maxContextHops = Math.max(request.maxDepth ?? DEFAULT_MAX_DEPTH, MIN_PARENT_HOPS)
    const budget = makeBudget(startedAt, budgetMs)
    const excludePid = request.excludePid ?? process.pid
    const mapping = { display: request.display ?? null, displays: request.displays ?? null }
    const panelRects = panelRectsFrom(request)
    if (panelRects.some((p) => pointInRect(point, p))) return finish({ ok: false, reason: 'occluded_by_panel' })
    const baseMasks = masksFrom(request, panelRects)
    if (baseMasks.some((m) => pointInRect(point, m))) return finish({ ok: false, reason: 'occluded' })

    const onScreen = projectWindowsToDip(api.onScreenWindows(), mapping)
    if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
    const focused = resolveForegroundWindow(api, binding.pid, onScreen, {
      expectedWindowId: binding.windowId,
      excludePid,
    })
    if (!focused.ok) return finish({ ok: false, reason: focused.reason })
    const targetRect = focused.windowRect
    if (!pointInRect(point, targetRect)) return finish({ ok: false, reason: 'outside_window' })
    if (focused.occluders.some((r) => pointInRect(point, r))) {
      return finish({ ok: false, reason: 'occluded_by_window' })
    }
    const maskRects = baseMasks.concat(focused.occluders)

    const physPt = dipPointToPhysical(point, mapping)
    if (!physPt) return finish({ ok: false, reason: 'invalid_point' })
    if (budget.expired()) return finish({ ok: false, reason: 'timeout' })

    const hit = api.elementFromPoint(physPt.x, physPt.y)
    if (budget.expired()) {
      if (hit?.ref) api.release(hit.ref)
      return finish({ ok: false, reason: 'timeout' })
    }
    if (hit?.accessDenied) return finish({ ok: false, reason: 'access_denied' })
    if (!hit?.ref) return finish({ ok: false, reason: hit?.reason || 'no_hit' })

    let current = hit.ref
    let children = null
    try {
      const checkArea = area ?? targetRect
      for (let hop = 0; hop < MAX_HIT_HOPS && current; hop++) {
        if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
        stats.hops = hop + 1
        const info = api.getElementInfo(current)
        if (!info) return finish({ ok: false, reason: 'unreadable' })
        if (info.accessDenied) return finish({ ok: false, reason: 'access_denied' })
        if (isSensitiveControl(info)) return finish({ ok: false, reason: 'sensitive_target' })
        if (info.controlType === WIN_CONTROL_TYPE.WINDOW) {
          if (
            (info.nativeWindowHandle && String(info.nativeWindowHandle) !== focused.hwnd) ||
            (info.processId && info.processId !== binding.pid)
          ) {
            return finish({ ok: false, reason: 'window_mismatch' })
          }
          break
        }

        const role = mapRole(info.controlType, info.ariaRole)
        if (role != null) {
          if (role !== binding.role) return finish({ ok: false, reason: 'interactive_child_mismatch' })
          if (info.isEnabled === false) return finish({ ok: false, reason: 'disabled' })
          if (info.isOffscreen) return finish({ ok: false, reason: 'occluded' })
          const rect = physicalRectToDip(info.rect, mapping)
          if (!validRect(rect) || !pointInRect(point, rect)) return finish({ ok: false, reason: 'target_moved' })
          if (area && !rectContained(rect, area)) return finish({ ok: false, reason: 'clipped' })
          if (maskRects.some((m) => rectsIntersect(rect, m))) return finish({ ok: false, reason: 'occluded' })
          if (!binding.rawRect || !rectNear(rect, binding.rawRect, 8)) return finish({ ok: false, reason: 'target_moved' })

          const parentErr = validateParents(
            api,
            current,
            focused.hwnd,
            binding.pid,
            binding.context,
            checkArea,
            maskRects,
            mapping,
            maxContextHops,
            budget,
          )
          if (parentErr) return finish({ ok: false, reason: parentErr })

          if (!INPUT_ROLES.has(info.controlType) && role !== 'textbox') {
            const childRes = readChildren(api, current, budget)
            if (childRes.timedOut) return finish({ ok: false, reason: 'timeout' })
            children = childRes.refs
          }
          const name = readActionableName(
            api,
            current,
            info,
            role,
            checkArea,
            maskRects,
            mapping,
            DEFAULT_MAX_NAME_CHARS,
            budget,
            children,
          )
          releaseAll(api, children)
          children = null
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          if (binding.name && normKey(name) !== normKey(binding.name)) {
            return finish({ ok: false, reason: 'name_mismatch' })
          }
          if (binding.nativeId) {
            const actualId = sanitizeText(api.getAutomationId?.(current) || '', 120) || null
            if (actualId !== binding.nativeId) return finish({ ok: false, reason: 'target_mismatch' })
          }

          // Re-verify foreground window and occlusion immediately before returning success.
          const recheckStart = now()
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          const freshOnScreen = projectWindowsToDip(api.onScreenWindows(), mapping)
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          const recheckWin = resolveForegroundWindow(api, binding.pid, freshOnScreen, {
            expectedWindowId: binding.windowId,
            excludePid,
          })
          stats.recheckMs = Math.round((now() - recheckStart) * 100) / 100
          if (!recheckWin.ok) return finish({ ok: false, reason: recheckWin.reason })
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
          return finish({ ok: true, matched: true, bindingId: binding.id })
        }

        if (!PASSTHROUGH_ROLES.has(info.controlType)) return finish({ ok: false, reason: 'unverifiable_hit' })
        const subRect = physicalRectToDip(info.rect, mapping)
        if (!validRect(subRect) || !isVisibleRect(subRect, checkArea, maskRects) || !pointInRect(point, subRect)) {
          return finish({ ok: false, reason: 'unverifiable_hit' })
        }
        const parent = api.getParent(current)
        api.release(current)
        current = parent ?? null
      }
      return finish({ ok: false, reason: 'target_mismatch' })
    } finally {
      releaseAll(api, children)
      if (current) api.release(current)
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

// Lazy COM / UIA + Win32 / DWM bindings via koffi. Never loads DLLs on non-Win64.
export function winAxApi(koffiRef = null) {
  let loaded = false
  let initState = null
  let ownsCoInit = false
  let closed = false
  let fns = null
  let protos = null
  let uia = null
  let walker = null
  let controlViewCond = null
  let cacheReq = null
  const cachedProps = new Set()
  const cachedChildren = new Set()
  const rectBuf = Buffer.alloc(16)
  const dwordBuf = Buffer.alloc(4)
  const variantBuf = Buffer.alloc(24)

  function load() {
    if (loaded) return Boolean(fns)
    loaded = true
    if (!koffiRef && (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch))) {
      return false
    }
    try {
      koffiRef ??= createRequire(import.meta.url)('koffi')
      const ole32 = koffiRef.load('ole32.dll')
      const oleaut32 = koffiRef.load('oleaut32.dll')
      const user32 = koffiRef.load('user32.dll')
      const dwmapi = koffiRef.load('dwmapi.dll')
      const pointStruct = koffiRef.struct({ x: 'int32', y: 'int32' })

      fns = {
        coInit: ole32.func('int32_t CoInitializeEx(void *, uint32_t)'),
        coUninit: ole32.func('void CoUninitialize()'),
        coCreate: ole32.func('int32_t CoCreateInstance(const void *, void *, uint32_t, const void *, _Out_ void **)'),
        sysFreeString: oleaut32.func('void SysFreeString(void *)'),
        sysStringLen: oleaut32.func('uint32_t SysStringLen(void *)'),
        variantClear: oleaut32.func('int32_t VariantClear(void *)'),
        safeArrayGetDim: oleaut32.func('uint32_t SafeArrayGetDim(void *)'),
        safeArrayGetLBound: oleaut32.func('int32_t SafeArrayGetLBound(void *, uint32_t, _Out_ int32_t *)'),
        safeArrayGetUBound: oleaut32.func('int32_t SafeArrayGetUBound(void *, uint32_t, _Out_ int32_t *)'),
        safeArrayAccessData: oleaut32.func('int32_t SafeArrayAccessData(void *, _Out_ void **)'),
        safeArrayUnaccessData: oleaut32.func('int32_t SafeArrayUnaccessData(void *)'),
        safeArrayDestroy: oleaut32.func('int32_t SafeArrayDestroy(void *)'),
        getForegroundWindow: user32.func('uintptr_t GetForegroundWindow()'),
        getTopWindow: user32.func('uintptr_t GetTopWindow(uintptr_t)'),
        getWindow: user32.func('uintptr_t GetWindow(uintptr_t, uint32_t)'),
        isWindowVisible: user32.func('int IsWindowVisible(uintptr_t)'),
        isIconic: user32.func('int IsIconic(uintptr_t)'),
        getWindowRect: user32.func('int GetWindowRect(uintptr_t, void *)'),
        getWindowPid: user32.func('uint32_t GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)'),
        getWindowLong: user32.func('int32_t GetWindowLongW(uintptr_t, int)'),
        getLayeredAttrs: user32.func('int GetLayeredWindowAttributes(uintptr_t, void *, _Out_ uint8_t *, _Out_ uint32_t *)'),
        dwmGetAttr: dwmapi.func('int32_t DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)'),
      }
      // Koffi registers named prototypes globally. AX discovery and the opt-in
      // verifier have independent COM lifetimes and can load in either order.
      protos = {
        release: koffiRef.proto('uint32_t (void *)'),
        compareElements: koffiRef.proto('int32_t (void *, void *, void *, _Out_ int32_t *)'),
        elementFromHandle: koffiRef.proto('int32_t (void *, uintptr_t, _Out_ void **)'),
        elementFromHandleCache: koffiRef.proto('int32_t (void *, uintptr_t, void *, _Out_ void **)'),
        elementFromPoint: koffiRef.proto('int32_t', ['void *', pointStruct, '_Out_ void **']),
        getWalker: koffiRef.proto('int32_t (void *, _Out_ void **)'),
        walkElement: koffiRef.proto('int32_t (void *, void *, _Out_ void **)'),
        buildUpdatedCache: koffiRef.proto('int32_t (void *, void *, _Out_ void **)'),
        addProp: koffiRef.proto('int32_t (void *, int32_t)'),
        putScope: koffiRef.proto('int32_t (void *, int32_t)'),
        putFilter: koffiRef.proto('int32_t (void *, void *)'),
        getArrayElem: koffiRef.proto('int32_t (void *, int32_t, _Out_ void **)'),
        getIntProp: koffiRef.proto('int32_t (void *, _Out_ int32_t *)'),
        getPtrProp: koffiRef.proto('int32_t (void *, _Out_ void **)'),
        getHwndProp: koffiRef.proto('int32_t (void *, _Out_ uintptr_t *)'),
        getRectProp: koffiRef.proto('int32_t (void *, void *)'),
        getVariantProp: koffiRef.proto('int32_t (void *, int32_t, void *)'),
        getPatternAs: koffiRef.proto('int32_t (void *, int32_t, const void *, _Out_ void **)'),
        getCaretRange: koffiRef.proto('int32_t (void *, _Out_ int32_t *, _Out_ void **)'),
        compareEndpoints: koffiRef.proto('int32_t (void *, int32_t, void *, int32_t, _Out_ int32_t *)'),
        getText: koffiRef.proto('int32_t (void *, int32_t, _Out_ void **)'),
        moveEndpointByRange: koffiRef.proto('int32_t (void *, int32_t, void *, int32_t)'),
        getElementAt: koffiRef.proto('int32_t (void *, int32_t, _Out_ void **)'),
      }
      return true
    } catch {
      fns = null
      protos = null
      return false
    }
  }

  function vtableFn(iface, slot, proto) {
    const vtbl = koffiRef.decode(iface, 'void *')
    const entries = koffiRef.decode(vtbl, 'void *', slot + 1)
    return koffiRef.decode(entries[slot], proto)
  }

  function releaseCom(iface) {
    if (!iface || !protos) return
    try {
      vtableFn(iface, 2, protos.release)(iface)
    } catch {}
  }

  function readBstr(bstr) {
    if (!bstr) return ''
    try {
      const len = fns.sysStringLen(bstr)
      if (!len) return ''
      const units = koffiRef.decode(bstr, 'uint16_t', len)
      return Buffer.from(units.buffer, units.byteOffset, units.byteLength).toString('utf16le')
    } finally {
      fns.sysFreeString(bstr)
    }
  }

  function releaseCacheRequest() {
    if (cacheReq) {
      releaseCom(cacheReq)
      cacheReq = null
    }
    if (controlViewCond) {
      releaseCom(controlViewCond)
      controlViewCond = null
    }
    cachedProps.clear()
    cachedChildren.clear()
  }

  function initCacheRequest() {
    try {
      const outCond = [null]
      const hrCond = vtableFn(uia, 18, protos.getPtrProp)(uia, outCond)
      if (hrCond < 0 || !outCond[0]) return
      controlViewCond = outCond[0]
      const outReq = [null]
      const hrReq = vtableFn(uia, 20, protos.getPtrProp)(uia, outReq)
      if (hrReq < 0 || !outReq[0]) {
        releaseCacheRequest()
        return
      }
      cacheReq = outReq[0]
      for (const propId of CACHE_INFO_PROPERTY_IDS) {
        if (vtableFn(cacheReq, 3, protos.addProp)(cacheReq, propId) < 0) {
          releaseCacheRequest()
          return
        }
      }
      if (
        vtableFn(cacheReq, 7, protos.putScope)(cacheReq, TREE_SCOPE_ELEMENT_AND_CHILDREN) < 0 ||
        vtableFn(cacheReq, 9, protos.putFilter)(cacheReq, controlViewCond) < 0
      ) {
        releaseCacheRequest()
      }
    } catch {
      releaseCacheRequest()
    }
  }

  function cleanupInitFailure() {
    releaseCacheRequest()
    if (walker) {
      releaseCom(walker)
      walker = null
    }
    if (uia) {
      releaseCom(uia)
      uia = null
    }
    if (ownsCoInit) {
      ownsCoInit = false
      try {
        fns?.coUninit?.()
      } catch {}
    }
    initState = false
  }

  function ensureInit() {
    if (closed || !load()) return false
    if (initState !== null) return initState
    try {
      const hr = fns.coInit(null, COINIT_MULTITHREADED)
      if (hr === 0 || hr === 1) {
        ownsCoInit = true
      } else if (hr !== HRESULT_RPC_E_CHANGED_MODE) {
        initState = false
        return false
      }
      const outUia = [null]
      const hrCreate = fns.coCreate(CLSID_CUIAutomation, null, CLSCTX_INPROC_SERVER, IID_IUIAutomation, outUia)
      if (hrCreate < 0 || !outUia[0]) {
        cleanupInitFailure()
        return false
      }
      uia = outUia[0]
      const outWalker = [null]
      const hrWalker = vtableFn(uia, 14, protos.getWalker)(uia, outWalker)
      if (hrWalker < 0 || !outWalker[0]) {
        cleanupInitFailure()
        return false
      }
      walker = outWalker[0]
      initCacheRequest()
      initState = true
    } catch {
      cleanupInitFailure()
    }
    return initState
  }

  function getBstrSlot(elem, slot) {
    const out = [null]
    const hr = vtableFn(elem, slot, protos.getPtrProp)(elem, out)
    if (hr < 0 || !out[0]) {
      if (out[0]) {
        try {
          fns.sysFreeString(out[0])
        } catch {}
      }
      return ''
    }
    return readBstr(out[0])
  }

  function getIntSlot(elem, slot) {
    const out = [0]
    const hr = vtableFn(elem, slot, protos.getIntProp)(elem, out)
    return { hr, value: out[0] }
  }

  function readVariantProperty(elem, propId) {
    variantBuf.fill(0)
    try {
      const hr = vtableFn(elem, 10, protos.getVariantProp)(elem, propId, variantBuf)
      if (hr < 0) return null
      const vt = variantBuf.readUInt16LE(0)
      if (vt === VT_I4) return { vt, value: variantBuf.readInt32LE(8) }
      if (vt === VT_BOOL) return { vt, value: variantBuf.readInt16LE(8) !== 0 }
      return null
    } finally {
      try {
        fns.variantClear(variantBuf)
      } catch {}
    }
  }

  function readWindowRect(hwnd) {
    if (fns.dwmGetAttr(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rectBuf, 16) !== 0 && !fns.getWindowRect(hwnd, rectBuf)) {
      return null
    }
    const left = rectBuf.readInt32LE(0)
    const top = rectBuf.readInt32LE(4)
    const right = rectBuf.readInt32LE(8)
    const bottom = rectBuf.readInt32LE(12)
    return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
  }

  return {
    isSupported: () => load(),
    isAvailable: () => ensureInit(),
    getForegroundWindow() {
      if (!ensureInit() || closed) return null
      try {
        const hwnd = fns.getForegroundWindow()
        return hwnd ? String(hwnd) : null
      } catch {
        return null
      }
    },
    onScreenWindows() {
      if (!ensureInit() || closed) return []
      const windows = []
      const seen = new Set()
      try {
        let hwnd = fns.getTopWindow(0n)
        while (hwnd && windows.length < MAX_TOP_LEVEL_WINDOWS) {
          const key = String(hwnd)
          if (seen.has(key)) break
          seen.add(key)
          if (fns.isWindowVisible(hwnd) && !fns.isIconic(hwnd)) {
            dwordBuf.fill(0)
            const cloaked = fns.dwmGetAttr(hwnd, DWMWA_CLOAKED, dwordBuf, 4) === 0 && dwordBuf.readUInt32LE(0) !== 0
            if (!cloaked) {
              const exStyle = fns.getWindowLong(hwnd, GWL_EXSTYLE)
              let transparent = false
              if ((exStyle & WS_EX_LAYERED) !== 0) {
                const alpha = [255]
                const flags = [0]
                if (fns.getLayeredAttrs(hwnd, null, alpha, flags) && (flags[0] & 2) !== 0 && alpha[0] <= 12) {
                  transparent = true
                }
              }
              if (!transparent && !((exStyle & (WS_EX_LAYERED | WS_EX_TRANSPARENT)) === (WS_EX_LAYERED | WS_EX_TRANSPARENT))) {
                const rect = readWindowRect(hwnd)
                if (rect) {
                  const pidOut = [0]
                  fns.getWindowPid(hwnd, pidOut)
                  windows.push({ hwnd: key, pid: pidOut[0], rect })
                }
              }
            }
          }
          hwnd = fns.getWindow(hwnd, GW_HWNDNEXT)
        }
      } catch {
        return windows
      }
      return windows
    },
    elementFromHandle(hwnd) {
      if (!ensureInit() || closed) return { ref: null, reason: 'uia_unavailable' }
      try {
        const out = [null]
        const useCache = Boolean(cacheReq)
        const hr = useCache
          ? vtableFn(uia, 10, protos.elementFromHandleCache)(uia, BigInt(hwnd), cacheReq, out)
          : vtableFn(uia, 6, protos.elementFromHandle)(uia, BigInt(hwnd), out)
        if (hr === HRESULT_E_ACCESSDENIED) return { ref: null, accessDenied: true }
        if (hr === HRESULT_UIA_ELEMENT_NOT_AVAILABLE || hr < 0 || !out[0]) return { ref: null }
        if (useCache) {
          cachedProps.add(out[0])
          cachedChildren.add(out[0])
        }
        return { ref: out[0] }
      } catch {
        return { ref: null }
      }
    },
    elementFromPoint(x, y) {
      if (!ensureInit() || closed) return { ref: null, reason: 'uia_unavailable' }
      try {
        const out = [null]
        const hr = vtableFn(uia, 7, protos.elementFromPoint)(uia, { x: Math.round(x), y: Math.round(y) }, out)
        if (hr === HRESULT_E_ACCESSDENIED) return { ref: null, accessDenied: true }
        if (hr < 0 || !out[0]) return { ref: null }
        return { ref: out[0] }
      } catch {
        return { ref: null }
      }
    },
    getChildren(elem, maxChildren = MAX_CHILDREN_PER_NODE, budget) {
      if (!ensureInit() || closed || !elem) return []
      if (!cacheReq) return walkChildren(this, elem, maxChildren, budget)
      let target = elem
      let ownedTarget = false
      let arr = null
      const refs = []
      try {
        if (!cachedChildren.has(elem)) {
          const outUpd = [null]
          const hrUpd = vtableFn(elem, 9, protos.buildUpdatedCache)(elem, cacheReq, outUpd)
          if (hrUpd < 0 || !outUpd[0]) return []
          target = outUpd[0]
          ownedTarget = true
          if (budget?.expired()) return []
        }
        const outArr = [null]
        const hrArr = vtableFn(target, 19, protos.getPtrProp)(target, outArr)
        if (hrArr < 0 || !outArr[0]) return []
        arr = outArr[0]
        if (budget?.expired()) return []
        const lenRes = getIntSlot(arr, 3)
        const len = lenRes.hr >= 0 ? Math.min(lenRes.value, maxChildren) : 0
        for (let i = 0; i < len && !budget?.expired(); i++) {
          const outEl = [null]
          const hrEl = vtableFn(arr, 4, protos.getArrayElem)(arr, i, outEl)
          if (hrEl >= 0 && outEl[0]) {
            cachedProps.add(outEl[0])
            refs.push(outEl[0])
          }
        }
        return refs
      } catch {
        for (const r of refs) {
          cachedProps.delete(r)
          releaseCom(r)
        }
        return []
      } finally {
        if (arr) releaseCom(arr)
        if (ownedTarget) releaseCom(target)
      }
    },
    getFirstChild(elem) {
      if (!ensureInit() || closed || !elem) return null
      try {
        const out = [null]
        const hr = vtableFn(walker, 4, protos.walkElement)(walker, elem, out)
        return hr >= 0 && out[0] ? out[0] : null
      } catch {
        return null
      }
    },
    getNextSibling(elem) {
      if (!ensureInit() || closed || !elem) return null
      try {
        const out = [null]
        const hr = vtableFn(walker, 6, protos.walkElement)(walker, elem, out)
        return hr >= 0 && out[0] ? out[0] : null
      } catch {
        return null
      }
    },
    getParent(elem) {
      if (!ensureInit() || closed || !elem) return null
      try {
        const out = [null]
        const hr = vtableFn(walker, 3, protos.walkElement)(walker, elem, out)
        return hr >= 0 && out[0] ? out[0] : null
      } catch {
        return null
      }
    },
    getElementInfo(elem) {
      if (!ensureInit() || closed || !elem) return null
      try {
        // Cached* slots on IUIAutomationElement are Current* slots + 32.
        const off = cachedProps.has(elem) ? 32 : 0
        const ct = getIntSlot(elem, 21 + off)
        if (ct.hr === HRESULT_E_ACCESSDENIED) return { accessDenied: true }
        if (ct.hr < 0) return null
        const pidRes = getIntSlot(elem, 20 + off)
        if (pidRes.hr === HRESULT_E_ACCESSDENIED) return { accessDenied: true }
        const pwdRes = getIntSlot(elem, 35 + off)
        const focusRes = getIntSlot(elem, 26 + off)
        const enabledRes = getIntSlot(elem, 28 + off)
        const offscreenRes = getIntSlot(elem, 38 + off)
        const hwndOut = [0n]
        const hwndHr = vtableFn(elem, 36 + off, protos.getHwndProp)(elem, hwndOut)
        rectBuf.fill(0)
        const rectHr = vtableFn(elem, 43 + off, protos.getRectProp)(elem, rectBuf)
        let rect = null
        if (rectHr >= 0) {
          const left = rectBuf.readInt32LE(0)
          const top = rectBuf.readInt32LE(4)
          const right = rectBuf.readInt32LE(8)
          const bottom = rectBuf.readInt32LE(12)
          if (right > left && bottom > top) rect = { x: left, y: top, width: right - left, height: bottom - top }
        }
        // Protect fields whose password status the provider cannot confirm.
        const isPassword = pwdRes.hr < 0 || pwdRes.value !== 0
        return {
          controlType: ct.value,
          processId: pidRes.hr >= 0 ? pidRes.value : 0,
          isPassword,
          hasKeyboardFocus: focusRes.hr < 0 ? isPassword : focusRes.value !== 0,
          isEnabled: enabledRes.hr >= 0 ? enabledRes.value !== 0 : true,
          isOffscreen: offscreenRes.hr >= 0 && offscreenRes.value !== 0,
          nativeWindowHandle: hwndHr >= 0 && hwndOut[0] ? String(hwndOut[0]) : null,
          rect,
          className: isPassword ? '' : getBstrSlot(elem, 30 + off),
          ariaRole: isPassword ? '' : getBstrSlot(elem, 45 + off),
          localizedControlType: isPassword ? '' : getBstrSlot(elem, 22 + off),
        }
      } catch {
        return null
      }
    },
    getName(elem) {
      if (!ensureInit() || closed || !elem) return ''
      try {
        return getBstrSlot(elem, 23)
      } catch {
        return ''
      }
    },
    getAutomationId(elem) {
      if (!ensureInit() || closed || !elem) return ''
      try {
        return getBstrSlot(elem, 29)
      } catch {
        return ''
      }
    },
    getLabeledBy(elem) {
      if (!ensureInit() || closed || !elem) return null
      try {
        const out = [null]
        const hr = vtableFn(elem, 44, protos.getPtrProp)(elem, out)
        return hr >= 0 && out[0] ? out[0] : null
      } catch {
        return null
      }
    },
    getToggleState(elem) {
      if (!ensureInit() || closed || !elem) return null
      const res = readVariantProperty(elem, UIA_TOGGLE_STATE_PROPERTY_ID)
      if (!res || res.vt !== VT_I4) return null
      if (res.value === 0) return false
      if (res.value === 1) return true
      if (res.value === 2) return 'mixed'
      return null
    },
    getIsSelected(elem) {
      if (!ensureInit() || closed || !elem) return null
      const res = readVariantProperty(elem, UIA_SELECTION_ITEM_IS_SELECTED_PROPERTY_ID)
      return res && res.vt === VT_BOOL ? res.value : null
    },
    getExpandedState(elem) {
      if (!ensureInit() || closed || !elem) return null
      const res = readVariantProperty(elem, UIA_EXPAND_COLLAPSE_STATE_PROPERTY_ID)
      if (!res || res.vt !== VT_I4) return null
      if (res.value === 0) return false
      if (res.value === 1 || res.value === 2) return true
      return null
    },
    equal(a, b) {
      if (!a || !b || !ensureInit() || closed) return false
      try {
        const out = [0]
        const hr = vtableFn(uia, 3, protos.compareElements)(uia, a, b, out)
        return hr >= 0 && out[0] !== 0
      } catch {
        return false
      }
    },
    // --- Dedicated read-only helpers for authorized #178 input verification ---
    // Never called from snapshot() or hitTest(). Never binds or calls SetValue/SetFocus.
    getFocusedElement() {
      if (!ensureInit() || closed) return { ref: null, reason: 'uia_unavailable' }
      try {
        const out = [null]
        const hr = vtableFn(uia, 8, protos.getPtrProp)(uia, out)
        if (hr === HRESULT_E_ACCESSDENIED) return { ref: null, accessDenied: true }
        if (hr === HRESULT_UIA_ELEMENT_NOT_AVAILABLE || hr < 0 || !out[0]) return { ref: null }
        return { ref: out[0] }
      } catch {
        return { ref: null }
      }
    },
    getRuntimeId(elem) {
      if (!ensureInit() || closed || !elem) return null
      const out = [null]
      let sa = null
      let accessed = false
      try {
        const hr = vtableFn(elem, 4, protos.getPtrProp)(elem, out)
        if (hr < 0 || !out[0]) {
          if (out[0]) {
            try {
              fns.safeArrayDestroy(out[0])
            } catch {}
          }
          return null
        }
        sa = out[0]
        if (fns.safeArrayGetDim(sa) !== 1) return null
        const lb = [0]
        const ub = [0]
        if (fns.safeArrayGetLBound(sa, 1, lb) < 0 || fns.safeArrayGetUBound(sa, 1, ub) < 0) return null
        const count = ub[0] - lb[0] + 1
        if (count <= 0 || count > 64) return null
        const dataOut = [null]
        if (fns.safeArrayAccessData(sa, dataOut) < 0 || !dataOut[0]) return null
        accessed = true
        const values = koffiRef.decode(dataOut[0], 'int32_t', count)
        return Array.from(values).join('.')
      } catch {
        return null
      } finally {
        if (sa) {
          if (accessed) {
            try {
              fns.safeArrayUnaccessData(sa)
            } catch {}
          }
          try {
            fns.safeArrayDestroy(sa)
          } catch {}
        }
      }
    },
    getFrameworkId(elem) {
      if (!ensureInit() || closed || !elem) return ''
      try {
        return getBstrSlot(elem, 40)
      } catch {
        return ''
      }
    },
    readTextState(elem, { authorized = false, maxLength = 501 } = {}) {
      if (authorized !== true) return { ok: false, reason: 'unauthorized' }
      if (!Number.isSafeInteger(maxLength) || maxLength < 1 || maxLength > 501)
        return { ok: false, reason: 'invalid_expected_text' }
      if (!ensureInit() || closed || !elem) return { ok: false, reason: 'uia_unavailable' }

      let textPattern2 = null
      let textPattern = null
      let valuePattern = null
      let docRange = null
      let selArray = null
      let selRange = null
      let prefixRange = null
      let caretRange = null

      const getPattern = (patternId, iid) => {
        const out = [null]
        const hr = vtableFn(elem, 14, protos.getPatternAs)(elem, patternId, iid, out)
        if (hr === HRESULT_E_ACCESSDENIED) return { ref: null, accessDenied: true }
        if (hr < 0 || !out[0]) return { ref: null }
        return { ref: out[0] }
      }

      const rangeText = (range) => {
        const out = [null]
        const hr = vtableFn(range, 12, protos.getText)(range, maxLength, out)
        if (hr === HRESULT_E_ACCESSDENIED) {
          if (out[0]) {
            try {
              fns.sysFreeString(out[0])
            } catch {}
          }
          return { ok: false, accessDenied: true }
        }
        if (hr < 0) {
          if (out[0]) {
            try {
              fns.sysFreeString(out[0])
            } catch {}
          }
          return { ok: false }
        }
        return { ok: true, text: out[0] ? readBstr(out[0]) : '' }
      }

      const compareEndpoints = (src, srcEnd, dst, dstEnd) => {
        const out = [0]
        const hr = vtableFn(src, 5, protos.compareEndpoints)(src, srcEnd, dst, dstEnd, out)
        if (hr < 0) return null
        return out[0]
      }

      try {
        // Always re-verify non-sensitive status before querying any text pattern.
        const info = this.getElementInfo(elem)
        if (!info) return { ok: false, reason: 'unreadable' }
        if (info.accessDenied) return { ok: false, reason: 'access_denied' }
        if (isSensitiveControl(info)) return { ok: false, reason: 'sensitive_target' }

        const tp2Res = getPattern(UIA_PATTERN_ID.TEXT2, IID_IUIAutomationTextPattern2)
        if (tp2Res.accessDenied) return { ok: false, reason: 'access_denied' }
        textPattern2 = tp2Res.ref

        if (textPattern2) {
          textPattern = textPattern2
        } else {
          const tpRes = getPattern(UIA_PATTERN_ID.TEXT, IID_IUIAutomationTextPattern)
          if (tpRes.accessDenied) return { ok: false, reason: 'access_denied' }
          textPattern = tpRes.ref
        }

        // ValuePattern is queried ONLY for CurrentIsReadOnly (slot 5) and capability reporting.
        // Never bind or call SetValue (slot 3) or get_CurrentValue (slot 4).
        const vpRes = getPattern(UIA_PATTERN_ID.VALUE, IID_IUIAutomationValuePattern)
        if (vpRes.accessDenied) return { ok: false, reason: 'access_denied' }
        valuePattern = vpRes.ref

        const patterns = {
          textPattern2: Boolean(textPattern2),
          textPattern: Boolean(textPattern),
          valuePattern: Boolean(valuePattern),
        }

        if (!textPattern) {
          return {
            ok: false,
            reason: valuePattern ? 'caret_unsupported_value_only' : 'text_pattern_unsupported',
            patterns,
          }
        }

        const supportedSelRes = getIntSlot(textPattern, 8)
        if (supportedSelRes.hr === HRESULT_E_ACCESSDENIED) return { ok: false, reason: 'access_denied', patterns }
        if (supportedSelRes.hr < 0) return { ok: false, reason: 'selection_unsupported', patterns }
        const supportedSelection = supportedSelRes.value
        if (supportedSelection === SUPPORTED_TEXT_SELECTION_NONE) {
          return { ok: false, reason: 'selection_unsupported', patterns, supportedSelection }
        }

        const docOut = [null]
        const docHr = vtableFn(textPattern, 7, protos.getPtrProp)(textPattern, docOut)
        if (docHr === HRESULT_E_ACCESSDENIED) return { ok: false, reason: 'access_denied', patterns }
        if (docHr < 0 || !docOut[0]) return { ok: false, reason: 'text_unreadable', patterns }
        docRange = docOut[0]

        let isReadOnly = null
        if (valuePattern) {
          const roRes = getIntSlot(valuePattern, 5)
          if (roRes.hr >= 0) isReadOnly = roRes.value !== 0
        }
        if (isReadOnly === null) {
          variantBuf.fill(0)
          try {
            const attrHr = vtableFn(docRange, 9, protos.getVariantProp)(
              docRange,
              UIA_IS_READ_ONLY_ATTRIBUTE_ID,
              variantBuf,
            )
            if (attrHr >= 0 && variantBuf.readUInt16LE(0) === VT_BOOL) {
              isReadOnly = variantBuf.readInt16LE(8) !== 0
            }
          } finally {
            try {
              fns.variantClear(variantBuf)
            } catch {}
          }
        }

        if (isReadOnly !== false) return { ok: false, reason: 'read_only_control', patterns }
        const docTextRes = rangeText(docRange)
        if (docTextRes.accessDenied) return { ok: false, reason: 'access_denied', patterns }
        if (!docTextRes.ok) return { ok: false, reason: 'text_unreadable', patterns }
        const text = docTextRes.text

        const selArrOut = [null]
        const selHr = vtableFn(textPattern, 5, protos.getPtrProp)(textPattern, selArrOut)
        if (selHr === HRESULT_E_ACCESSDENIED) return { ok: false, reason: 'access_denied', patterns }
        if (selHr < 0 || !selArrOut[0]) return { ok: false, reason: 'selection_unsupported', patterns }
        selArray = selArrOut[0]

        const lenRes = getIntSlot(selArray, 3)
        if (lenRes.hr < 0) return { ok: false, reason: 'selection_unsupported', patterns }
        const selectionCount = lenRes.value

        let selectionEmpty = false
        let selectionStartUtf16 = null
        let selectionEndUtf16 = null
        let selectionAtStart = false
        let selectionAtEnd = false

        if (selectionCount === 1) {
          const selElemOut = [null]
          const selElemHr = vtableFn(selArray, 4, protos.getElementAt)(selArray, 0, selElemOut)
          if (selElemHr < 0 || !selElemOut[0]) {
            return { ok: false, reason: 'selection_unsupported', patterns }
          }
          selRange = selElemOut[0]

          const emptyCmp = compareEndpoints(selRange, TEXT_ENDPOINT_START, selRange, TEXT_ENDPOINT_END)
          const startCmp = compareEndpoints(selRange, TEXT_ENDPOINT_START, docRange, TEXT_ENDPOINT_START)
          const endCmp = compareEndpoints(selRange, TEXT_ENDPOINT_END, docRange, TEXT_ENDPOINT_END)
          if (emptyCmp === null || startCmp === null || endCmp === null) {
            return { ok: false, reason: 'selection_unsupported', patterns }
          }
          selectionEmpty = emptyCmp === 0
          selectionAtStart = startCmp === 0
          selectionAtEnd = endCmp === 0

          const cloneOut = [null]
          const cloneHr = vtableFn(docRange, 3, protos.getPtrProp)(docRange, cloneOut)
          if (cloneHr < 0 || !cloneOut[0]) return { ok: false, reason: 'caret_unconfirmed', patterns }
          prefixRange = cloneOut[0]

          const moveHr = vtableFn(prefixRange, 15, protos.moveEndpointByRange)(
            prefixRange,
            TEXT_ENDPOINT_END,
            selRange,
            TEXT_ENDPOINT_START,
          )
          if (moveHr < 0) return { ok: false, reason: 'caret_unconfirmed', patterns }
          const prefixRes = rangeText(prefixRange)
          if (!prefixRes.ok) return { ok: false, reason: 'caret_unconfirmed', patterns }
          selectionStartUtf16 = prefixRes.text.length

          if (selectionEmpty) {
            selectionEndUtf16 = selectionStartUtf16
          } else {
            const selTextRes = rangeText(selRange)
            if (!selTextRes.ok) return { ok: false, reason: 'selection_unsupported', patterns }
            selectionEndUtf16 = selectionStartUtf16 + selTextRes.text.length
          }
        }

        let caretActive = null
        let caretDegenerate = null
        let caretMatchesSelection = null
        let caretAtEnd = selectionAtEnd

        if (textPattern2) {
          const activeOut = [0]
          const caretOut = [null]
          const caretHr = vtableFn(textPattern2, 10, protos.getCaretRange)(textPattern2, activeOut, caretOut)
          if (caretHr >= 0 && caretOut[0]) {
            caretRange = caretOut[0]
            caretActive = activeOut[0] !== 0
            const degCmp = compareEndpoints(caretRange, TEXT_ENDPOINT_START, caretRange, TEXT_ENDPOINT_END)
            const endCmp = compareEndpoints(caretRange, TEXT_ENDPOINT_END, docRange, TEXT_ENDPOINT_END)
            caretDegenerate = degCmp === 0
            caretAtEnd = endCmp === 0
            if (selRange) {
              const sCmp = compareEndpoints(caretRange, TEXT_ENDPOINT_START, selRange, TEXT_ENDPOINT_START)
              const eCmp = compareEndpoints(caretRange, TEXT_ENDPOINT_END, selRange, TEXT_ENDPOINT_END)
              caretMatchesSelection = sCmp === 0 && eCmp === 0
            } else {
              caretMatchesSelection = false
            }
          } else {
            caretActive = false
            caretDegenerate = false
            caretMatchesSelection = false
            caretAtEnd = false
          }
        }

        return {
          ok: true,
          patterns,
          supportedSelection,
          isReadOnly,
          text,
          selectionCount,
          selectionEmpty,
          selectionStartUtf16,
          selectionEndUtf16,
          selectionAtStart,
          selectionAtEnd,
          caretActive,
          caretDegenerate,
          caretMatchesSelection,
          caretAtEnd,
        }
      } catch {
        return { ok: false, reason: 'platform_error' }
      } finally {
        if (caretRange) releaseCom(caretRange)
        if (prefixRange) releaseCom(prefixRange)
        if (selRange) releaseCom(selRange)
        if (selArray) releaseCom(selArray)
        if (docRange) releaseCom(docRange)
        if (valuePattern) releaseCom(valuePattern)
        if (textPattern2) {
          releaseCom(textPattern2)
        } else if (textPattern) {
          releaseCom(textPattern)
        }
      }
    },
    release(ref) {
      if (ref) {
        cachedProps.delete(ref)
        cachedChildren.delete(ref)
        releaseCom(ref)
      }
    },
    close() {
      if (closed) return
      closed = true
      releaseCacheRequest()
      if (walker) {
        releaseCom(walker)
        walker = null
      }
      if (uia) {
        releaseCom(uia)
        uia = null
      }
      if (ownsCoInit) {
        ownsCoInit = false
        try {
          fns?.coUninit?.()
        } catch {}
      }
    },
  }
}
