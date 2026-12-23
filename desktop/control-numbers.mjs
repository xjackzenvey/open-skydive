// Offline control-number generation (1..48), by-name control targeting with
// same-name candidate disambiguation, immediate invalidation, and live
// pre-execution verification. Zero network calls and zero model history writes.

import {
  action,
  axTarget,
  createAxContext,
  pointInRawRect,
  rectIntersectsRawRect,
} from '../src/actions.mjs'
import { isSensitiveRole } from '../src/safety-floor.mjs'

export const MAX_CONTROL_NUMBERS = 48
export const CONTROL_NUMBER_PROXIMITY_PX = 16
export const CONTROL_DRIFT_TOLERANCE_PX = 16

const LOCAL_COMMANDS_HINT =
  '可用本地命令：向下滚动、向上滚动、圈出 500,500、按键或输入文字。'

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'checkbox',
  'radio',
  'switch',
  'textbox',
  'searchbox',
  'combobox',
  'slider',
  'listitem',
  'option',
  'treeitem',
  'spinbutton',
  'control',
  'axbutton',
  'axdisclosuretriangle',
  'axpopupbutton',
  'axmenubutton',
  'axcombobox',
  'axlink',
  'axradiobutton',
  'axtab',
  'axcheckbox',
  'axmenuitem',
  'axmenubaritem',
  'axtextfield',
  'axtextarea',
  'axsearchfield',
  'axslider',
  'axrow',
  'axoutlinerow',
])

const ROLE_ALIASES = new Map([
  ['axbutton', 'button'],
  ['axdisclosuretriangle', 'button'],
  ['axpopupbutton', 'combobox'],
  ['axmenubutton', 'combobox'],
  ['axcombobox', 'combobox'],
  ['axlink', 'link'],
  ['axradiobutton', 'radio'],
  ['axtab', 'tab'],
  ['axcheckbox', 'checkbox'],
  ['axswitch', 'switch'],
  ['axmenuitem', 'menuitem'],
  ['axmenubaritem', 'menuitem'],
  ['axtextfield', 'textbox'],
  ['axtextarea', 'textbox'],
  ['axsearchfield', 'textbox'],
  ['searchbox', 'textbox'],
  ['axslider', 'slider'],
  ['axrow', 'listitem'],
  ['axoutlinerow', 'listitem'],
])

const GESTURE_VERBS = Object.freeze({
  click: '点击',
  doubleClick: '双击',
  rightClick: '右键',
  mark: '圈出',
})

const WAYLAND_COORDS_MESSAGE =
  'Wayland 会话中控件坐标是相对窗口的，无法对应屏幕位置，未生成编号，也不会猜测坐标。'

const INVALIDATION_MESSAGES = Object.freeze({
  focus_changed: '前台窗口已切换，控件编号已失效，请重新说“显示编号”',
  scroll: '页面已滚动，控件编号已失效，请重新说“显示编号”',
  area_changed: '共享屏幕或区域已变化，控件编号已失效，请重新说“显示编号”',
  local_ax_disabled: '已关闭“允许在本地读取控件”，控件编号已清除。' + LOCAL_COMMANDS_HINT,
  escape: '已按 Esc 清除控件编号，请重新说“显示编号”',
  executed: '界面可能已变化，请重新说“显示编号”',
  reverify_failed: '目标控件已移动或身份变化，已取消操作，请重新说“显示编号”',
})

function validRawRect(r) {
  return (
    !!r &&
    Number.isFinite(r.x) &&
    Number.isFinite(r.y) &&
    Number.isFinite(r.width) &&
    Number.isFinite(r.height) &&
    r.width > 0 &&
    r.height > 0
  )
}

function sameRect(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function rectContained(inner, outer) {
  return (
    validRawRect(inner) &&
    validRawRect(outer) &&
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

function expandRect(rect, margin) {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + margin * 2,
    height: rect.height + margin * 2,
  }
}

function rectCenter(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

export function canonicalControlRole(role, subrole) {
  const s = String(subrole || '').trim().toLowerCase()
  if (s === 'axswitch') return 'switch'
  if (s === 'axtabbutton') return 'tab'
  const r = String(role || '').trim().toLowerCase()
  if (!r) return ''
  return ROLE_ALIASES.get(r) ?? r
}

export function isInteractiveRole(role, interactive) {
  if (interactive === false) return false
  if (interactive === true) return true
  const r = String(role || '').trim().toLowerCase()
  return Boolean(r && INTERACTIVE_ROLES.has(r))
}

export function normalizeControlLabel(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function stripLabelDecorators(value) {
  return normalizeControlLabel(value)
    .replace(/^the\s+/i, '')
    .replace(/(?:\s*button|按钮)$/i, '')
    .trim()
}

function extractRawRects(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    const r = item?.rawRect ?? item
    if (validRawRect(r)) out.push(r)
  }
  return out
}

// Sort top-to-bottom by visual rows, then left-to-right within each row.
// Row clustering avoids non-transitive comparator bugs on slightly staggered toolbars.
export function sortInReadingOrder(entries) {
  if (!Array.isArray(entries) || entries.length <= 1) return entries ? entries.slice() : []
  const byVertical = entries.slice().sort((a, b) => {
    const ca = a.rawRect.y + a.rawRect.height / 2
    const cb = b.rawRect.y + b.rawRect.height / 2
    if (ca !== cb) return ca - cb
    if (a.rawRect.x !== b.rawRect.x) return a.rawRect.x - b.rawRect.x
    return a.id.localeCompare(b.id)
  })
  const rows = []
  for (const entry of byVertical) {
    const cy = entry.rawRect.y + entry.rawRect.height / 2
    const lastRow = rows.at(-1)
    if (lastRow) {
      const refCy = lastRow.anchorCy
      const minH = Math.min(lastRow.anchorH, entry.rawRect.height)
      const tol = Math.max(12, Math.round(minH * 0.6))
      const overlapY =
        Math.min(lastRow.maxBottom, entry.rawRect.y + entry.rawRect.height) -
        Math.max(lastRow.minTop, entry.rawRect.y)
      const sameRow = Math.abs(cy - refCy) <= tol || (minH > 0 && overlapY >= minH * 0.5)
      if (sameRow) {
        lastRow.items.push(entry)
        lastRow.minTop = Math.min(lastRow.minTop, entry.rawRect.y)
        lastRow.maxBottom = Math.max(lastRow.maxBottom, entry.rawRect.y + entry.rawRect.height)
        continue
      }
    }
    rows.push({
      anchorCy: cy,
      anchorH: entry.rawRect.height,
      minTop: entry.rawRect.y,
      maxBottom: entry.rawRect.y + entry.rawRect.height,
      items: [entry],
    })
  }
  const out = []
  for (const row of rows) {
    row.items.sort((a, b) => {
      if (a.rawRect.x !== b.rawRect.x) return a.rawRect.x - b.rawRect.x
      if (a.rawRect.y !== b.rawRect.y) return a.rawRect.y - b.rawRect.y
      return a.id.localeCompare(b.id)
    })
    for (const item of row.items) out.push(item)
  }
  return out
}

function computeBadgeAnchor(item, placed) {
  // Place badge at top-left edge so the center text of the control stays unobstructed.
  const left = clamp(Math.round(item.x - (item.width || 0) / 2), 8, 988)
  const top = clamp(Math.round(item.y - (item.height || 0) / 2), 10, 988)
  let bx = left
  let by = top
  for (let step = 0; step < 6; step++) {
    const collides = placed.some((p) => Math.abs(p.badgeX - bx) < 22 && Math.abs(p.badgeY - by) < 22)
    if (!collides) break
    // Nudge slightly up or right along the border without covering the middle label.
    if (by > 28) by = clamp(by - 20, 10, 988)
    else bx = clamp(bx + 24, 8, 988)
  }
  return { badgeX: bx, badgeY: by }
}

export function selectControlNumberTargets(
  observation,
  {
    area = null,
    panels = null,
    occluders = null,
    protectedRects = null,
    maxCount = MAX_CONTROL_NUMBERS,
    proximityPx = CONTROL_NUMBER_PROXIMITY_PX,
  } = {},
) {
  if (!observation || typeof observation !== 'object' || !Array.isArray(observation.candidates)) {
    return { items: [], totalEligible: 0, truncated: false, readOnly: false, occlusionVerified: false, reason: 'invalid_observation' }
  }
  if (observation.sensitiveBoundaryUnknown === true) {
    return {
      items: [],
      totalEligible: 0,
      truncated: false,
      readOnly: true,
      occlusionVerified: false,
      reason: 'sensitive_boundary_unknown',
    }
  }
  // AT-SPI on Wayland reports window-relative positions, so a badge drawn from
  // them would point at the wrong place on screen.
  if (observation.sessionType === 'wayland') {
    return {
      items: [],
      totalEligible: 0,
      truncated: false,
      readOnly: true,
      occlusionVerified: false,
      reason: 'wayland_window_coordinates',
    }
  }
  const readOnly = observation.readOnly === true || observation.occlusionVerified === false
  const bindings = observation.bindings && typeof observation.bindings === 'object' ? observation.bindings : {}
  const effectiveArea = validRawRect(area) ? area : validRawRect(observation.scope?.area) ? observation.scope.area : null
  const panelRects = extractRawRects(panels ?? observation.scope?.panels)
  const occluderRects = extractRawRects(occluders ?? observation.occluders ?? observation.scope?.occluders)
  const blockingRects = [...panelRects, ...occluderRects]
  const sensitiveRects = extractRawRects(protectedRects ?? observation.protectedRects)

  const idCounts = new Map()
  for (const c of observation.candidates) {
    if (typeof c?.id === 'string' && c.id) idCounts.set(c.id, (idCounts.get(c.id) ?? 0) + 1)
  }

  const eligible = []
  for (const c of observation.candidates) {
    if (!c || typeof c.id !== 'string' || !c.id || idCounts.get(c.id) !== 1) continue
    if (c.disabled === true || c.enabled === false) continue
    if (c.visible === false || c.hidden === true) continue
    if (c.occluded === true || c.sensitive === true) continue
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || c.x < 0 || c.x > 1000 || c.y < 0 || c.y > 1000) continue
    if (!Object.hasOwn(bindings, c.id)) continue
    const binding = bindings[c.id]
    if (
      !binding ||
      typeof binding !== 'object' ||
      binding.id !== c.id ||
      (observation.windowId && binding.windowId && binding.windowId !== observation.windowId) ||
      binding.occluded === true ||
      binding.sensitive === true ||
      !validRawRect(binding.rawRect)
    ) {
      continue
    }
    const role = binding.role || c.role || ''
    const subrole = binding.subrole || c.subrole || ''
    if (!isInteractiveRole(role, c.interactive)) continue
    if (isSensitiveRole(role, subrole) || isSensitiveRole(c.role, c.subrole)) continue
    const rawRect = { ...binding.rawRect }
    const center = rectCenter(rawRect)
    if (effectiveArea && !rectContained(rawRect, effectiveArea)) continue
    if (blockingRects.some((r) => rectIntersectsRawRect(rawRect, r) || pointInRawRect(center, r))) continue
    if (sensitiveRects.some((r) => rectIntersectsRawRect(rawRect, r) || pointInRawRect(center, r))) continue
    const nearProtected =
      proximityPx > 0 && sensitiveRects.some((r) => rectIntersectsRawRect(rawRect, expandRect(r, proximityPx)))
    eligible.push({
      id: c.id,
      role: canonicalControlRole(role, subrole) || String(role || 'control'),
      rawRole: String(role || ''),
      subrole: String(subrole || ''),
      name: typeof c.name === 'string' ? c.name.trim() : typeof binding.name === 'string' ? binding.name.trim() : '',
      context: typeof c.context === 'string' ? c.context.trim() : typeof binding.context === 'string' ? binding.context.trim() : '',
      x: Math.round(c.x),
      y: Math.round(c.y),
      width: Number.isFinite(c.width) ? clamp(Math.round(c.width), 4, 1000) : 40,
      height: Number.isFinite(c.height) ? clamp(Math.round(c.height), 4, 1000) : 24,
      rawRect,
      nearProtected,
      focused: c.focused === true,
    })
  }

  const ordered = sortInReadingOrder(eligible)
  const cap =
    maxCount === Infinity
      ? ordered.length
      : Math.max(1, Math.min(MAX_CONTROL_NUMBERS, Number(maxCount) || MAX_CONTROL_NUMBERS))
  const sliced = ordered.slice(0, cap)
  const placed = []
  const items = sliced.map((entry, idx) => {
    const anchor = computeBadgeAnchor(entry, placed)
    const item = Object.freeze({
      ...entry,
      number: idx + 1,
      badgeX: anchor.badgeX,
      badgeY: anchor.badgeY,
      rawRect: Object.freeze({ ...entry.rawRect }),
    })
    placed.push(item)
    return item
  })

  return {
    items,
    totalEligible: ordered.length,
    truncated: ordered.length > items.length,
    readOnly,
    occlusionVerified: !readOnly,
    reason: items.length ? null : 'no_targets',
  }
}

export function matchControlTargetsByName(items, query) {
  if (!Array.isArray(items) || !items.length) return []
  const exactKey = normalizeControlLabel(query)
  if (!exactKey) return []
  const exact = items.filter((item) => normalizeControlLabel(item.name) === exactKey)
  if (exact.length) return exact
  const stripped = stripLabelDecorators(query)
  if (!stripped) return []
  return items.filter((item) => stripLabelDecorators(item.name) === stripped)
}

export function verifyHitIdentity(expected, hit, { driftPx = CONTROL_DRIFT_TOLERANCE_PX } = {}) {
  if (!hit || hit.ok !== true || hit.matched !== true) {
    return { ok: false, reason: hit?.reason || 'hit_test_failed' }
  }
  if (hit.readOnly === true) {
    return { ok: false, reason: 'read_only' }
  }
  if (hit.sensitive === true || isSensitiveRole(hit.role, hit.subrole)) {
    return { ok: false, reason: 'sensitive_target' }
  }
  if (hit.role && expected.role) {
    const actualRole = canonicalControlRole(hit.role, hit.subrole)
    const expectedRole = canonicalControlRole(expected.role, expected.subrole)
    if (actualRole && expectedRole && actualRole !== expectedRole) {
      return { ok: false, reason: 'role_mismatch' }
    }
  }
  if (typeof hit.name === 'string' && expected.name) {
    if (normalizeControlLabel(hit.name) !== normalizeControlLabel(expected.name)) {
      return { ok: false, reason: 'label_mismatch' }
    }
  }
  if (validRawRect(hit.rawRect) && validRawRect(expected.rawRect)) {
    const ec = rectCenter(expected.rawRect)
    const hc = rectCenter(hit.rawRect)
    if (
      Math.abs(hc.x - ec.x) > driftPx ||
      Math.abs(hc.y - ec.y) > driftPx ||
      Math.abs(hit.rawRect.x - expected.rawRect.x) > driftPx ||
      Math.abs(hit.rawRect.y - expected.rawRect.y) > driftPx
    ) {
      return { ok: false, reason: 'position_drifted' }
    }
  }
  return { ok: true, reason: null }
}

function toOverlayItems(items) {
  return items.map((item) => ({
    number: item.number,
    id: item.id,
    x: item.x,
    y: item.y,
    width: item.width,
    height: item.height,
    badgeX: item.badgeX,
    badgeY: item.badgeY,
    name: item.name,
  }))
}

function buildBoundAction(item, gesture, axContext, { nearProtected = false, showNumber = true } = {}) {
  const resolved = axContext.lookup(item.id)
  if (!resolved) throw Error('目标控件已失效，请重新说“显示编号”')
  const { token } = resolved
  const displayLabel = showNumber
    ? item.name
      ? '#' + item.number + ' ' + item.name
      : '#' + item.number
    : item.name || '#' + item.number
  const base =
    gesture === 'mark'
      ? {
          name: 'mark',
          x: item.x,
          y: item.y,
          width: item.width,
          height: item.height,
          shape: 'box',
          color: 'blue',
          label: displayLabel,
          [axTarget]: token,
        }
      : {
          name: gesture,
          x: item.x,
          y: item.y,
          note: displayLabel,
          ...(nearProtected ? { review: '目标紧邻密码或敏感控件，请确认后再操作' } : {}),
          [axTarget]: token,
        }
  return action(base)
}

export function createControlNumberController({
  localAx,
  getConfig = () => ({}),
  getFocusToken = () => null,
  getArea = () => null,
  getPanels = () => [],
  getOccluders,
  overlay = () => {},
  onStateChange = () => {},
  maxCount = MAX_CONTROL_NUMBERS,
  driftPx = CONTROL_DRIFT_TOLERANCE_PX,
} = {}) {
  let snapshot = null
  let lastInvalidationReason = null
  let pending = null

  function emitState() {
    onStateChange(getState())
  }

  function getState() {
    if (!snapshot || snapshot.mode === 'single') {
      return {
        active: false,
        mode: null,
        count: 0,
        items: [],
        queryLabel: '',
        invalidatedReason: lastInvalidationReason,
      }
    }
    return {
      active: true,
      mode: snapshot.mode,
      count: snapshot.items.length,
      items: toOverlayItems(snapshot.items),
      queryLabel: snapshot.queryLabel || '',
      invalidatedReason: null,
    }
  }

  function invalidate(reason = 'cleared') {
    const hadSnapshot = Boolean(snapshot)
    const capturing = Boolean(pending)
    pending = null
    if (snapshot) {
      snapshot.axContext?.invalidate?.()
      snapshot = null
    }
    lastInvalidationReason = reason
    if (capturing || reason === 'local_ax_disabled' || reason === 'scope_changed' || reason === 'area_changed') {
      localAx?.clear?.()
    }
    overlay?.({ name: 'clearControlNumbers' })
    if (hadSnapshot || reason === 'local_ax_disabled') emitState()
    return hadSnapshot
  }

  function assertLocalAxReady() {
    const cfg = getConfig?.() ?? {}
    if (!cfg.desktop) {
      invalidate('not_desktop')
      throw Error('控件编号仅在桌面模式下可用，请先切换到桌面屏幕。')
    }
    if (cfg.localAx !== true || (typeof localAx?.isAuthorized === 'function' && !localAx.isAuthorized())) {
      invalidate('local_ax_disabled')
      throw Error('未开启“允许在本地读取控件”，无法使用控件编号。' + LOCAL_COMMANDS_HINT)
    }
  }

  function checkSnapshotFresh(expected = snapshot) {
    if (!expected || snapshot !== expected) {
      const msg =
        (lastInvalidationReason && INVALIDATION_MESSAGES[lastInvalidationReason]) ||
        '当前没有可用的控件编号，请先说“显示编号”'
      return { ok: false, reason: lastInvalidationReason || 'no_snapshot', message: msg }
    }
    const cfg = getConfig?.() ?? {}
    if (!cfg.desktop || cfg.localAx !== true) {
      invalidate('local_ax_disabled')
      return { ok: false, reason: 'local_ax_disabled', message: INVALIDATION_MESSAGES.local_ax_disabled }
    }
    const currentFocus = getFocusToken?.()
    if (currentFocus !== expected.focusToken) {
      invalidate('focus_changed')
      return { ok: false, reason: 'focus_changed', message: INVALIDATION_MESSAGES.focus_changed }
    }
    const currentArea = getArea?.()
    if (expected.area && !sameRect(currentArea, expected.area)) {
      invalidate('area_changed')
      return { ok: false, reason: 'area_changed', message: INVALIDATION_MESSAGES.area_changed }
    }
    return { ok: true, reason: null, message: '' }
  }

  function buildVerifier(snap, item) {
    return async function verifyLocalControl(_act, signal) {
      signal?.throwIfAborted()
      const fresh = checkSnapshotFresh(snap)
      if (!fresh.ok) throw Error(fresh.message)
      if (snap.readOnly) {
        invalidate('read_only')
        throw Error('当前会话无法可靠核验窗口遮挡，仅支持只读观察，无法点击该控件')
      }
      if (!snap.axContext?.active || snap.axContext.consumed) {
        invalidate('reverify_failed')
        throw Error(INVALIDATION_MESSAGES.reverify_failed)
      }
      const binding = snap.axContext.bindingFor(item.id)
      if (!binding) {
        invalidate('reverify_failed')
        throw Error(INVALIDATION_MESSAGES.reverify_failed)
      }
      const point = rectCenter(item.rawRect)
      const currentPanels = extractRawRects(getPanels?.())
      if (currentPanels.some((p) => pointInRawRect(point, p))) {
        invalidate('reverify_failed')
        throw Error('目标控件已被悬浮面板遮挡，已取消操作，请重新说“显示编号”')
      }
      if (snap.axContext.hitsProtected(point)) {
        invalidate('reverify_failed')
        throw Error('目标落点位于密码或受保护区域，已阻止操作')
      }
      const hit = await localAx.hitTest({ binding, point }, signal)
      signal?.throwIfAborted()
      const afterFresh = checkSnapshotFresh(snap)
      if (!afterFresh.ok) throw Error(afterFresh.message)
      const check = verifyHitIdentity(item, hit, { driftPx })
      if (!check.ok) {
        invalidate('reverify_failed')
        throw Error(INVALIDATION_MESSAGES.reverify_failed)
      }
      return { ok: true, hit }
    }
  }

  async function captureFresh(signal, limit, apply) {
    assertLocalAxReady()
    // Starting a read replaces the AX cache, so the previous badges are no longer usable.
    if (snapshot) invalidate('refresh')
    const request = { focus: getFocusToken?.() }
    pending = request
    let res
    try {
      res = await localAx.snapshot({ controlNumbers: true }, signal)
      signal?.throwIfAborted()
    } catch (error) {
      if (pending !== request) return { ok: false, reason: 'superseded' }
      pending = null
      throw error
    }
    if (pending !== request) return { ok: false, reason: 'superseded' }
    pending = null
    if (!res?.ok || !res.observation) {
      invalidate(res?.reason || 'ax_unavailable')
      return {
        ok: false,
        reason: res?.reason || 'ax_unavailable',
        message:
          res?.hint ||
          '无法读取当前窗口控件，未生成编号，也不会猜测坐标。' + LOCAL_COMMANDS_HINT,
      }
    }
    if (request.focus !== getFocusToken?.()) {
      invalidate('focus_changed')
      return { ok: false, reason: 'focus_changed', message: INVALIDATION_MESSAGES.focus_changed }
    }
    const focusToken = request.focus
    const area = res.area ?? getArea?.() ?? res.observation.scope?.area ?? null
    const panels = res.panels ?? getPanels?.() ?? res.observation.scope?.panels ?? []
    const occluders = getOccluders?.()
    const selected = selectControlNumberTargets(res.observation, {
      area,
      panels,
      occluders,
      maxCount: limit,
    })
    const stats = res.stats
    return apply({
      partial: Boolean(stats?.skippedCapped || stats?.nodeCapped || stats?.depthCapped),
      observation: res.observation,
      focusToken,
      area: area ? { ...area } : null,
      selected,
    })
  }

  function scopedObservation(observation, items) {
    const byId = new Map()
    for (const c of observation.candidates || []) {
      if (c && typeof c.id === 'string' && !byId.has(c.id)) byId.set(c.id, c)
    }
    const candidates = items.map((item) => byId.get(item.id)).filter(Boolean)
    return {
      ...observation,
      candidates,
    }
  }

  function installSnapshot({ observation, focusToken, area, selected }, items, mode, queryLabel = '') {
    const axContext = createAxContext(scopedObservation(observation, items), { maxPromptChars: Infinity })
    snapshot = { mode, queryLabel, focusToken, area, axContext, items, readOnly: selected.readOnly }
    lastInvalidationReason = null
    if (mode === 'single') overlay({ name: 'clearControlNumbers' })
    else overlay({ name: 'controlNumbers', mode, items: toOverlayItems(items) })
    emitState()
    return snapshot
  }

  function show(signal) {
    return captureFresh(signal, maxCount, showSnapshot)
  }

  function showSnapshot(cap) {
    const { selected } = cap
    if (!selected.items.length) {
      invalidate(selected.reason || 'no_targets')
      const message =
        selected.reason === 'sensitive_boundary_unknown'
          ? '检测到密码或敏感区域边界未确认，已停止生成控件编号，也不会猜测坐标。' + LOCAL_COMMANDS_HINT
          : selected.reason === 'wayland_window_coordinates'
            ? WAYLAND_COORDS_MESSAGE + LOCAL_COMMANDS_HINT
            : '当前窗口没有可验证的交互控件（如纯画布或受限窗口），未生成编号，也不会猜测坐标。' + LOCAL_COMMANDS_HINT
      return { ok: false, reason: selected.reason || 'no_targets', count: 0, items: [], message }
    }
    installSnapshot(cap, selected.items, 'all')
    const suffix = selected.truncated ? `（已按阅读顺序显示前 ${selected.items.length} 个）` : ''
    const message = `已标出 ${selected.items.length} 个控件编号${suffix}，请说“点击编号 1”或“圈出编号 1”`
    return {
      ok: true,
      count: selected.items.length,
      totalEligible: selected.totalEligible,
      truncated: selected.truncated,
      items: toOverlayItems(selected.items),
      message,
    }
  }

  function hide(reason = 'user') {
    invalidate(reason)
    return { ok: true, count: 0, items: [], message: '已隐藏控件编号' }
  }

  async function toggle(signal) {
    if (pending || (snapshot && snapshot.mode !== 'single')) return hide('toggle')
    return show(signal)
  }

  async function resolveNumber(number, gesture = 'click', signal) {
    assertLocalAxReady()
    if (!snapshot || snapshot.mode === 'single') {
      const msg =
        (lastInvalidationReason && INVALIDATION_MESSAGES[lastInvalidationReason]) ||
        '当前没有可用的控件编号，请先说“显示编号”'
      throw Error(msg)
    }
    const fresh = checkSnapshotFresh(snapshot)
    if (!fresh.ok) throw Error(fresh.message)
    if (!Number.isInteger(number) || number < 1 || number > maxCount) {
      throw Error(`编号 ${number} 超出有效范围（1–${maxCount}），请重新确认或说“显示编号”`)
    }
    const item = snapshot.items.find((entry) => entry.number === number)
    if (!item) {
      throw Error(`未找到编号 ${number}（当前有效编号 1–${snapshot.items.length}），请重新说“显示编号”`)
    }
    const cfg = getConfig?.() ?? {}
    if (snapshot.readOnly && gesture !== 'mark' && !cfg.dryRun && !cfg.guide) {
      invalidate('read_only')
      throw Error('当前会话无法可靠核验窗口遮挡，仅支持只读观察，无法点击该控件')
    }
    const snap = snapshot
    const built = buildBoundAction(item, gesture, snap.axContext, { nearProtected: item.nearProtected })
    return {
      status: 'resolved',
      action: built,
      item,
      axContext: snap.axContext,
      nearProtected: item.nearProtected,
      label: item.name || '#' + item.number,
      verify: gesture === 'mark' ? null : buildVerifier(snap, item),
    }
  }

  async function resolveByName(label, gesture = 'click', signal) {
    const cleanLabel = String(label || '').trim()
    if (!cleanLabel) throw Error('请提供控件名称')
    const result = await captureFresh(signal, Infinity, (cap) => resolveNameSnapshot(cap, cleanLabel, gesture))
    if (!result.status) throw Error(result.message || '控件读取已取消，请重新说“显示编号”')
    return result
  }

  function resolveNameSnapshot(cap, cleanLabel, gesture) {
    const { selected } = cap
    if (!selected.items.length) {
      invalidate(selected.reason || 'no_targets')
      throw Error(
        (selected.reason === 'wayland_window_coordinates'
          ? WAYLAND_COORDS_MESSAGE
          : '当前窗口没有可验证的交互控件，不会猜测坐标。') + LOCAL_COMMANDS_HINT,
      )
    }
    const matches = matchControlTargetsByName(selected.items, cleanLabel)
    if (matches.length === 0) {
      invalidate('not_found')
      throw Error(
        `未找到名为「${cleanLabel}」的可验证控件，不会猜测坐标。可先说“显示编号”查看可用控件。`,
      )
    }
    if (matches.length === 1 && cap.partial) {
      invalidate('incomplete')
      throw Error('未能读取全部控件，无法确认名称唯一。请说“显示编号”后按编号选择。')
    }
    if (matches.length >= 2) {
      const placed = []
      const candidates = matches.slice(0, maxCount).map((entry, idx) => {
        const anchor = computeBadgeAnchor(entry, placed)
        const numbered = Object.freeze({
          ...entry,
          number: idx + 1,
          badgeX: anchor.badgeX,
          badgeY: anchor.badgeY,
        })
        placed.push(numbered)
        return numbered
      })
      installSnapshot(cap, candidates, 'disambiguate', cleanLabel)
      const verb = GESTURE_VERBS[gesture] || '点击'
      const promptChoices =
        candidates.length === 2
          ? `「${verb}编号 1」或「${verb}编号 2」`
          : `「${verb}编号 1」到「${verb}编号 ${candidates.length}」`
      const message = `找到 ${candidates.length} 个「${cleanLabel}」控件，已仅标出候选编号。请说${promptChoices}选择。`
      return {
        status: 'disambiguate',
        count: candidates.length,
        items: toOverlayItems(candidates),
        message,
      }
    }
    const match = matches[0]
    const cfg = getConfig?.() ?? {}
    if (selected.readOnly && gesture !== 'mark' && !cfg.dryRun && !cfg.guide) {
      invalidate('read_only')
      throw Error('当前会话无法可靠核验窗口遮挡，仅支持只读观察，无法点击该控件')
    }
    // Track the binding during approval without showing a numbered badge.
    const singleSnap = installSnapshot(cap, [match], 'single', cleanLabel)
    const { axContext } = singleSnap
    const built = buildBoundAction(match, gesture, axContext, {
      nearProtected: match.nearProtected,
      showNumber: false,
    })
    return {
      status: 'resolved',
      action: built,
      item: match,
      axContext,
      nearProtected: match.nearProtected,
      label: match.name || cleanLabel,
      verify: gesture === 'mark' ? null : buildVerifier(singleSnap, match),
    }
  }

  return {
    hasActive: () => Boolean(snapshot && snapshot.mode !== 'single'),
    getState,
    show,
    hide,
    toggle,
    resolveNumber,
    resolveByName,
    invalidate,
    observeFocus(token) {
      if ((pending && token !== pending.focus) || (snapshot && token !== snapshot.focusToken)) {
        invalidate('focus_changed')
      }
    },
    notifyScroll() {
      if (pending || snapshot) invalidate('scroll')
    },
    notifyAreaChanged() {
      if (pending || snapshot) invalidate('area_changed')
    },
    notifyLocalAxChanged(enabled) {
      if (!enabled) invalidate('local_ax_disabled')
    },
    onActionComplete() {
      if (pending || snapshot) invalidate('executed')
    },
  }
}
