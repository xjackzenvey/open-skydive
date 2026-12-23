import { t } from './language.mjs'
const palette = {
  blue: '#235bff',
  red: '#ec3636',
  green: '#07894f',
  amber: '#ed8100',
  white: '#fff',
  black: '#19202d',
}
const svgNS = 'http://www.w3.org/2000/svg'
function item(tag, attributes) {
  const node = document.createElementNS(svgNS, tag)
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v)
  return node
}

export function ink(layer, a, lifetime = 12000) {
  if (a.name === 'clear') return layer.replaceChildren()
  if (a.name === 'clearPreview') return layer.querySelectorAll('.preview').forEach((el) => el.remove())
  const color = palette[a.color] ?? palette.blue
  const box = document.createElement('div')
  box.className = 'annotation' + (a.preview ? ' preview' : '')
  const svg = item('svg', { viewBox: '0 0 1000 1000', preserveAspectRatio: 'none', fill: 'none' })
  const style = {
    stroke: color,
    'stroke-width': 3.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'vector-effect': 'non-scaling-stroke',
  }
  const { x, y, width: w, height: h } = a
  if (a.name === 'mark') {
    if (a.shape === 'box')
      svg.append(item('rect', { x: x - w / 2, y: y - h / 2, width: w, height: h, rx: 7, ...style }))
    else if (a.shape !== 'label')
      svg.append(item('ellipse', { cx: x, cy: y, rx: w / 2, ry: h / 2, ...style }))
  } else if (a.name === 'arrow') {
    const { x2, y2 } = a
    const theta = Math.atan2((y2 - y) * layer.clientHeight, (x2 - x) * layer.clientWidth)
    const head = (d) => [
      x2 - (14000 * Math.cos(theta + d)) / layer.clientWidth,
      y2 - (14000 * Math.sin(theta + d)) / layer.clientHeight,
    ]
    svg.append(
      item('polyline', { points: [[x, y], [x2, y2], head(0.48), [x2, y2], head(-0.48)].join(' '), ...style }),
    )
  } else if (a.name === 'draw') svg.append(item('polyline', { points: a.points.join(' '), ...style }))
  box.append(svg)
  if (a.label) {
    const label = document.createElement('span')
    label.textContent = t(a.label)
    const mid = x ?? a.points[0][0],
      top = y ?? a.points[0][1]
    label.style.background = color
    if (a.color === 'white') label.style.color = '#111'
    label.style.left = mid / 10 + '%'
    label.style.top = (a.shape === 'label' ? top : top - (h || 0) / 2) / 10 + '%'
    box.append(label)
  }
  // The native desktop overlay is click-through. Only the practice canvas
  // can receive close-button clicks without activating a window underneath.
  if (!a.preview && layer.hasAttribute('data-dismissible')) {
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'dismiss'
    close.title = close.ariaLabel = t('清除标注')
    close.textContent = '×'
    const corner =
      a.name === 'mark'
        ? [x - (w || 0) / 2, y - (h || 0) / 2]
        : a.name === 'arrow'
          ? [Math.min(x, a.x2), Math.min(y, a.y2)]
          : [Math.min(...a.points.map((p) => p[0])), Math.min(...a.points.map((p) => p[1]))]
    close.style.left = Math.max(2, Math.min(98, corner[0] / 10)) + '%'
    close.style.top = Math.max(3, Math.min(97, corner[1] / 10)) + '%'
    close.onclick = (e) => {
      e.stopPropagation()
      box.remove()
    }
    box.append(close)
  }
  // A withdrawn streaming preview must not evict a confirmed annotation.
  if (layer.children.length >= 32) {
    if (a.preview) return
    const oldest = layer.querySelector('.preview') || layer.firstElementChild
    oldest.remove()
  }
  layer.append(box)
  if (a.label) {
    const label = box.querySelector('span')
    const left = label.offsetLeft - label.offsetWidth / 2
    label.style.left = Math.max(4, Math.min(left, layer.clientWidth - label.offsetWidth - 4)) + 'px'
    label.style.top =
      Math.max(
        4,
        Math.min(label.offsetTop - label.offsetHeight - 6, layer.clientHeight - label.offsetHeight - 4),
      ) + 'px'
  }
  if (!a.preview && !a.persistent) setTimeout(() => box.remove(), lifetime)
}
