import { ink } from './ink.mjs'

let clickTimer = null

export function clearVirtualPointer(pointerEl) {
  if (clickTimer) {
    clearTimeout(clickTimer)
    clickTimer = null
  }
  if (!pointerEl) return
  pointerEl.hidden = true
  delete pointerEl.dataset.state
  delete pointerEl.dataset.button
  delete pointerEl.dataset.count
}

function positionPointer(pointerEl, x, y) {
  const clampedX = Math.max(0, Math.min(1000, Number(x) || 0))
  const clampedY = Math.max(0, Math.min(1000, Number(y) || 0))
  pointerEl.style.left = clampedX / 10 + '%'
  pointerEl.style.top = clampedY / 10 + '%'
}

function clampNorm(value) {
  return Math.max(0, Math.min(1000, Number(value) || 0))
}

function ensureNumbersLayer(layer, explicitLayer) {
  if (explicitLayer) return explicitLayer
  const doc = layer?.ownerDocument ?? globalThis.document
  if (!doc) return null
  const existing = doc.getElementById?.('control-numbers')
  if (existing) return existing
  if (!doc.body) return null
  const created = doc.createElement('div')
  created.id = 'control-numbers'
  created.setAttribute('aria-hidden', 'true')
  doc.body.append(created)
  return created
}

export function clearControlNumbers(numbersLayer) {
  if (!numbersLayer) return
  numbersLayer.replaceChildren()
  delete numbersLayer.dataset.mode
}

export function renderControlNumbers(numbersLayer, action) {
  if (!numbersLayer) return
  const items = Array.isArray(action?.items) ? action.items.slice(0, 48) : []
  if (!items.length) {
    clearControlNumbers(numbersLayer)
    return
  }
  const doc = numbersLayer.ownerDocument ?? globalThis.document
  const mode = action.mode === 'disambiguate' ? 'disambiguate' : 'all'
  numbersLayer.replaceChildren()
  numbersLayer.dataset.mode = mode
  const frag = doc.createDocumentFragment ? doc.createDocumentFragment() : null
  for (const item of items) {
    const num = Number(item?.number)
    if (!Number.isInteger(num) || num < 1 || num > 48) continue
    if (mode === 'disambiguate' && item.x != null && item.y != null) {
      const ring = doc.createElement('div')
      ring.className = 'control-number-ring'
      ring.dataset.number = String(num)
      const w = Math.max(12, Math.min(1000, Number(item.width) || 40))
      const h = Math.max(12, Math.min(1000, Number(item.height) || 24))
      const left = clampNorm(item.x - w / 2)
      const top = clampNorm(item.y - h / 2)
      ring.style.left = left / 10 + '%'
      ring.style.top = top / 10 + '%'
      ring.style.width = w / 10 + '%'
      ring.style.height = h / 10 + '%'
      if (frag) frag.append(ring)
      else numbersLayer.append(ring)
    }
    const badge = doc.createElement('div')
    const bx = clampNorm(item.badgeX ?? (item.x != null ? item.x - (item.width || 0) / 2 : 0))
    const by = clampNorm(item.badgeY ?? (item.y != null ? item.y - (item.height || 0) / 2 : 0))
    const classes = ['control-number-badge']
    if (mode === 'disambiguate') classes.push('disambiguate')
    if (by < 26) classes.push('edge-top')
    if (bx < 18) classes.push('edge-left')
    if (bx > 965) classes.push('edge-right')
    badge.className = classes.join(' ')
    badge.dataset.number = String(num)
    if (item.id) badge.dataset.controlId = String(item.id)
    badge.dataset.mode = mode
    badge.textContent = String(num)
    badge.style.left = bx / 10 + '%'
    badge.style.top = by / 10 + '%'
    if (frag) frag.append(badge)
    else numbersLayer.append(badge)
  }
  if (frag) numbersLayer.append(frag)
}

export function applyOverlayAction(
  layer,
  pointerEl,
  action,
  { draw = ink, body = globalThis.document?.body, numbersLayer = null, clickFadeMs = 480 } = {},
) {
  if (!action || typeof action !== 'object') return
  if (action.name === 'overlayVisibility') {
    if (body) body.style.visibility = action.hidden ? 'hidden' : ''
    return
  }
  if (action.name === 'controlNumbers') {
    const target = ensureNumbersLayer(layer, numbersLayer)
    renderControlNumbers(target, action)
    return
  }
  if (action.name === 'clearControlNumbers') {
    const target = ensureNumbersLayer(layer, numbersLayer)
    clearControlNumbers(target)
    return
  }
  if (action.name === 'pointer') {
    if (!pointerEl) return
    if (action.state === 'clear') {
      clearVirtualPointer(pointerEl)
      return
    }
    if (clickTimer) {
      clearTimeout(clickTimer)
      clickTimer = null
    }
    if (action.x != null && action.y != null) positionPointer(pointerEl, action.x, action.y)
    pointerEl.hidden = false
    if (action.state === 'click') {
      // Restart click pulse animation cleanly on consecutive clicks.
      pointerEl.dataset.state = ''
      void pointerEl.offsetWidth
      pointerEl.dataset.state = 'click'
      pointerEl.dataset.button = action.button || 'left'
      pointerEl.dataset.count = String(action.count || 1)
      if (clickFadeMs > 0) {
        clickTimer = setTimeout(() => clearVirtualPointer(pointerEl), clickFadeMs)
        clickTimer.unref?.()
      }
    } else {
      pointerEl.dataset.state = 'aim'
      delete pointerEl.dataset.button
      delete pointerEl.dataset.count
    }
    return
  }
  if (action.name === 'clear' || action.name === 'clearPreview') {
    clearVirtualPointer(pointerEl)
  }
  if (action.name === 'clear') {
    const target = ensureNumbersLayer(layer, numbersLayer)
    clearControlNumbers(target)
  }
  if (layer) draw(layer, action)
}

if (typeof window !== 'undefined' && window.overlay?.listen) {
  window.overlay.listen((a) =>
    applyOverlayAction(document.getElementById('ink'), document.getElementById('vpointer'), a, {
      numbersLayer: document.getElementById('control-numbers'),
    }),
  )
}
