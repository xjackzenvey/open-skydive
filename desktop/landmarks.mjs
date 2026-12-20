// Give the visual model a discrete alternative to estimating coordinates on
// a large screen. Work only on an already cropped, panel-masked frame. These
// regions have no semantic meaning: there is no text recognition or DOM.
function regions(pixels, width, height) {
  if (pixels.length !== width * height * 4) return []
  const rows = []
  let active = []
  for (let y = 0; y < height; y++) {
    const next = []
    let start = -1,
      end = -1,
      edges = 0
    function flush() {
      if (edges < 2) return
      const prev = active.find((b) => start <= b.right && end >= b.left && !next.includes(b))
      if (prev) {
        prev.left = Math.min(prev.left, start)
        prev.right = Math.max(prev.right, end)
        prev.bottom = y
        prev.edges += edges
        next.push(prev)
      } else {
        const box = { left: start, right: end, top: y, bottom: y, edges }
        rows.push(box)
        next.push(box)
      }
    }
    for (let x = 1, i = (y * width + 1) * 4; x < width; x++, i += 4) {
      if (Math.abs(pixels[i + 1] - pixels[i - 3]) < 45 && Math.abs(pixels[i + 2] - pixels[i - 2]) < 65)
        continue
      if (x - end > 10 || start < 0) {
        flush()
        start = x
        edges = 0
      }
      edges++
      end = x
    }
    flush()
    active = next
    if (rows.length > 4000) return []
  }
  return rows.filter((b) => {
    const w = b.right - b.left,
      h = b.bottom - b.top
    return w >= 14 && w <= 240 && h >= 7 && h <= 36 && w > h * 1.25 && b.edges >= w && b.top >= 20
  })
}

// Five-bit rows keep tags platform independent, with no extra font or renderer.
const digits = [
  [14, 17, 17, 17, 17, 17, 14],
  [4, 12, 4, 4, 4, 4, 14],
  [14, 17, 1, 2, 4, 8, 31],
  [30, 1, 1, 14, 1, 1, 30],
  [2, 6, 10, 18, 31, 2, 2],
  [31, 16, 16, 30, 1, 1, 30],
  [14, 16, 16, 30, 17, 17, 14],
  [31, 1, 2, 4, 8, 8, 8],
  [14, 17, 17, 14, 17, 17, 14],
  [14, 17, 17, 15, 1, 1, 14],
]
// Live text and video can arrive out of order. Put the observation ID in the
// JPEG itself, below the captured pixels so no controls are covered.
export function tagLiveFrame(nativeImage, frame, id, options) {
  let source = nativeImage.createFromDataURL(frame)
  const maxScale = options ? 7 : 4
  if (options) {
    const size = source.getSize()
    const ratio = Math.min(1, options.width / size.width, (options.height - 9 * maxScale) / size.height)
    if (ratio < 1) source = source.resize({ width: Math.max(1, Math.floor(size.width * ratio)), quality: 'good' })
  }
  const { width, height } = source.getSize()
  const scale = Math.min(maxScale, Math.floor(width / (id.length * 6 + 2)))
  if (!scale || height < 2) throw Error('共享区域太小，请重新选择')
  const footer = 9 * scale
  const pixels = Buffer.alloc(width * footer * 4, Buffer.from([0, 0, 0, 255]))
  const left = Math.floor((width - (id.length * 6 - 1) * scale) / 2)
  for (let i = 0; i < id.length; i++) {
    for (const [row, bits] of digits[id[i]].entries()) {
      for (let col = 0; col < 5; col++) {
        if (!(bits & (16 >> col))) continue
        for (let y = 0; y < scale; y++) {
          const offset = (((row + 1) * scale + y) * width + left + (i * 6 + col) * scale) * 4
          pixels.fill(255, offset, offset + scale * 4)
        }
      }
    }
  }
  const image = nativeImage.createFromBitmap(Buffer.concat([source.toBitmap({ scaleFactor: 1 }), pixels]), {
    width, height: height + footer,
  })
  // toPoint maps 0..1000 to the first and last pixel centers.
  return { image: 'data:image/jpeg;base64,' + image.toJPEG(options?.quality ?? 86).toString('base64'), scaleY: (height + footer - 1) / (height - 1) }
}

export function numberRegions(pixels, width, height, outline = false) {
  const boxes = regions(pixels, width, height)
  if (boxes.length < 2 || boxes.length > 80) return []
  const points = []
  for (const b of boxes) {
    const cx = Math.floor((b.left + b.right) / 2),
      cy = Math.floor((b.top + b.bottom) / 2)
    const left = cx - 13,
      top = b.top - 20
    if (
      left < 0 ||
      left + 26 > width ||
      boxes.some(
        (p) => p !== b && p.bottom >= top && p.top < top + 18 && p.left < left + 26 && p.right >= left,
      )
    )
      continue
    if (points.some((p) => Math.abs(p.cx - cx) < 27 && Math.abs(p.top - top) < 19)) continue
    // Associate each tag with its own text run, even when a neighboring
    // icon has a tag. Leave every pixel of the actual label untouched.
    if (outline) {
      const l = Math.max(0, b.left - 2), r = Math.min(width - 1, b.right + 2)
      const t = b.top - 2, bottom = b.bottom + 2
      const ink = (x, y) => {
        const offset = (y * width + x) * 4
        pixels[offset] = 176
        pixels[offset + 1] = 0
        pixels[offset + 2] = 110
      }
      for (let x = l; x <= r; x++) {
        ink(x, t)
        if (bottom < height) ink(x, bottom)
      }
      for (let y = t; y < Math.min(height, bottom); y++) {
        if (l < b.left) ink(l, y)
        if (r > b.right) ink(r, y)
      }
    }
    const id = points.length + 1
    points.push({ cx, top, x: Math.round((cx * 1000) / width), y: Math.round((cy * 1000) / height) })
    for (let y = 0; y < 18; y++)
      for (let x = 0; x < 26; x++) {
        const digit = x < 13 ? Math.floor(id / 10) : id % 10
        const row = digits[digit][(y >> 1) - 1]
        const col = ((x - 2) % 12) >> 1
        const ink = x >= 2 && col < 5 && row & (16 >> col)
        const offset = ((y + top) * width + x + left) * 4
        pixels[offset] = ink ? 255 : 176
        pixels[offset + 1] = ink ? 255 : 0
        pixels[offset + 2] = ink ? 255 : 110
      }
  }
  return points.map(({ x, y }) => ({ x, y }))
}

export function landmarks(nativeImage, frame, outline = false) {
  const source = nativeImage.createFromDataURL(frame)
  if (source.isEmpty?.()) return null
  const { width, height } = source.getSize()
  if (width < 1 || height < 1) return null
  const pixels = source.toBitmap({ scaleFactor: 1 })
  const points = numberRegions(pixels, width, height, outline)
  if (points.length < 2) return null
  const annotated = nativeImage.createFromBitmap(pixels, { width, height })
  return { points, image: 'data:image/jpeg;base64,' + annotated.toJPEG(86).toString('base64') }
}
