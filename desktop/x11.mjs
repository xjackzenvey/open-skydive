import { createRequire } from 'node:module'
import { delay, keys } from '../src/actions.mjs'
import { projectWindowBounds } from '../src/viewport.mjs'

const keyNames = {
  primary: 'Control_L',
  shift: 'Shift_L',
  enter: 'Return',
  tab: 'Tab',
  escape: 'Escape',
  space: 'space',
  backspace: 'BackSpace',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  left: 'Left',
  right: 'Right',
  up: 'Up',
  down: 'Down',
  pageup: 'Page_Up',
  pagedown: 'Page_Down',
}

const modifierNames = ['Control_L', 'Control_R', 'Shift_L', 'Shift_R', 'Alt_L', 'Alt_R', 'Super_L', 'Super_R']
const inputError = 'X11 未接受输入，请检查窗口和权限'

// Checked XCB requests keep a destroyed window from raising a fatal Xlib error
// between the focus check and a name or geometry lookup.
function windowReader(koffi, display, root) {
  const bridge = koffi.load('libX11-xcb.so.1')
  const connection = bridge.func('void *XGetXCBConnection(void *)')(display)
  const xcb = koffi.load('libxcb.so.1')
  const cookie = koffi.struct({ sequence: 'unsigned int' })
  const internAtom = xcb.func('xcb_intern_atom', cookie, ['void *', 'uint8_t', 'uint16_t', 'const char *'])
  const internAtomReply = xcb.func('xcb_intern_atom_reply', 'void *', ['void *', cookie, 'void *'])
  const get = xcb.func('xcb_get_property', cookie, [
    'void *', 'uint8_t', 'uint32_t', 'uint32_t', 'uint32_t', 'uint32_t', 'uint32_t',
  ])
  const reply = xcb.func('xcb_get_property_reply', 'void *', ['void *', cookie, 'void *'])
  const value = xcb.func('void *xcb_get_property_value(void *)')
  const length = xcb.func('int xcb_get_property_value_length(void *)')
  const geometry = xcb.func('xcb_get_geometry', cookie, ['void *', 'uint32_t'])
  const geometryReply = xcb.func('xcb_get_geometry_reply', 'void *', ['void *', cookie, 'void *'])
  const translate = xcb.func('xcb_translate_coordinates', cookie, ['void *', 'uint32_t', 'uint32_t', 'int16_t', 'int16_t'])
  const translateReply = xcb.func('xcb_translate_coordinates_reply', 'void *', ['void *', cookie, 'void *'])
  const attrs = xcb.func('xcb_get_window_attributes', cookie, ['void *', 'uint32_t'])
  const attrsReply = xcb.func('xcb_get_window_attributes_reply', 'void *', ['void *', cookie, 'void *'])
  const queryTree = xcb.func('xcb_query_tree', cookie, ['void *', 'uint32_t'])
  const queryTreeReply = xcb.func('xcb_query_tree_reply', 'void *', ['void *', cookie, 'void *'])
  const queryTreeChildren = xcb.func('void *xcb_query_tree_children(void *)')
  const queryTreeChildrenLength = xcb.func('int xcb_query_tree_children_length(void *)')

  const atomCache = new Map()
  function atom(name) {
    if (atomCache.has(name)) return atomCache.get(name)
    if (!connection) return 0
    const rep = internAtomReply(connection, internAtom(connection, 0, Buffer.byteLength(name), name), null)
    if (!rep) {
      atomCache.set(name, 0)
      return 0
    }
    try {
      // xcb_intern_atom_reply_t: atom is uint32 at offset 8.
      const id = koffi.decode(rep, 8, 'uint32_t')
      atomCache.set(name, id)
      return id
    } finally {
      koffi.free(rep)
    }
  }

  function readUint32List(winId, propAtom, typeAtom, maxWords = 256) {
    if (!connection || !propAtom) return []
    const data = reply(connection, get(connection, 0, winId, propAtom, typeAtom, 0, maxWords), null)
    if (!data) return []
    try {
      const bytes = length(data)
      if (bytes < 4) return []
      const count = Math.floor(bytes / 4)
      return Array.from(koffi.decode(value(data), 'uint32_t', count))
    } finally {
      koffi.free(data)
    }
  }

  function parentOf(id) {
    if (!connection) return 0
    const rep = queryTreeReply(connection, queryTree(connection, id), null)
    if (!rep) return 0
    try {
      // xcb_query_tree_reply_t: root @ 8, parent @ 12.
      return koffi.decode(rep, 12, 'uint32_t')
    } finally {
      koffi.free(rep)
    }
  }

  function childrenOf(id, limit = 32) {
    if (!connection || !id) return []
    const rep = queryTreeReply(connection, queryTree(connection, id), null)
    if (!rep) return id === root ? null : []
    try {
      const n = queryTreeChildrenLength(rep)
      // Root children are bottom-to-top. Truncation would discard the top layer.
      if (id === root && n > limit) return null
      if (n <= 0) return []
      return Array.from(koffi.decode(queryTreeChildren(rep), 'uint32_t', Math.min(n, limit)))
    } finally {
      koffi.free(rep)
    }
  }

  function ancestorXids(id, maxDepth = 16) {
    if (!connection || !id) return []
    const chain = []
    const seen = new Set()
    let cursor = id
    for (let depth = 0; depth < maxDepth && cursor && cursor !== root && !seen.has(cursor); depth++) {
      seen.add(cursor)
      chain.push(cursor)
      const next = parentOf(cursor)
      if (!next || next === cursor) break
      cursor = next
    }
    return chain
  }

  function ownPid(id) {
    const CARDINAL = 6
    const pidAtom = atom('_NET_WM_PID')
    if (!pidAtom || !id) return null
    const vals = readUint32List(id, pidAtom, CARDINAL, 1)
    return vals.length && vals[0] > 0 ? vals[0] : null
  }

  // Inspect a top-level or reparented WM frame window for its client _NET_WM_PID.
  function frameClientInfo(frameId) {
    const direct = ownPid(frameId)
    if (direct) return { pid: direct, clientIds: [] }
    const directChildren = childrenOf(frameId, 16)
    const clientIds = []
    for (const childId of directChildren) {
      const childPid = ownPid(childId)
      if (childPid) {
        clientIds.push(childId)
        return { pid: childPid, clientIds }
      }
      for (const grandId of childrenOf(childId, 8)) {
        const grandPid = ownPid(grandId)
        if (grandPid) {
          clientIds.push(childId, grandId)
          return { pid: grandPid, clientIds }
        }
      }
    }
    return { pid: 0, clientIds: [] }
  }

  function focusName(id) {
    const WM_CLASS = 67, STRING = 31
    const data = connection && reply(connection, get(connection, 0, id, WM_CLASS, STRING, 0, 256), null)
    if (!data) return
    try {
      // WM_CLASS contains the instance name followed by the application class.
      const size = length(data)
      if (size > 0) return Buffer.from(koffi.decode(value(data), 'uint8_t', size)).toString().split('\0')[1]
    } finally {
      koffi.free(data)
    }
  }

  function focusPid(id) {
    const CARDINAL = 6
    const pidAtom = atom('_NET_WM_PID')
    if (!pidAtom || !id) return null
    let cursor = id
    for (let depth = 0; depth < 8 && cursor && cursor !== root; depth++) {
      const vals = readUint32List(cursor, pidAtom, CARDINAL, 1)
      if (vals.length && vals[0] > 0) return vals[0]
      const next = parentOf(cursor)
      if (!next || next === cursor) break
      cursor = next
    }
    return null
  }

  function windowRect(id) {
    if (!connection) return null
    // Send both requests before waiting, and drain both replies if the window vanishes.
    const size = geometry(connection, id)
    const origin = translate(connection, id, root, 0, 0)
    const rect = geometryReply(connection, size, null)
    const pos = translateReply(connection, origin, null)
    try {
      // xcb/xproto.h: same_screen, dst_x/dst_y, width/height.
      if (!rect || !pos || !koffi.decode(pos, 1, 'uint8_t')) return null
      const [x, y] = koffi.decode(pos, 12, 'int16_t', 2)
      const [width, height] = koffi.decode(rect, 16, 'uint16_t', 2)
      return { x, y, width, height }
    } finally {
      if (rect) koffi.free(rect)
      if (pos) koffi.free(pos)
    }
  }

  function isViewable(id) {
    if (!connection) return false
    const rep = attrsReply(connection, attrs(connection, id), null)
    if (!rep) return null
    try {
      // xcb_get_window_attributes_reply_t: map_state is uint8 at offset 26 (2 = VIEWABLE).
      return koffi.decode(rep, 26, 'uint8_t') === 2
    } finally {
      koffi.free(rep)
    }
  }

  // Returns visible top-level windows in top-to-bottom Z-order.
  function windowStack() {
    if (!connection) return null
    // Managed client lists omit override-redirect popups. The root tree
    // includes both those windows and the WM frames around managed clients.
    const ids = childrenOf(root, 512)
    if (!ids) return null
    const ATOM = 4
    const stateAtom = atom('_NET_WM_STATE')
    const hiddenAtom = atom('_NET_WM_STATE_HIDDEN')
    const typeAtom = atom('_NET_WM_WINDOW_TYPE')
    const desktopAtom = atom('_NET_WM_WINDOW_TYPE_DESKTOP')
    const windows = []
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i]
      const visible = isViewable(id)
      if (visible == null) return null
      if (!visible) continue
      const states = stateAtom ? readUint32List(id, stateAtom, ATOM, 32) : []
      if (hiddenAtom && states.includes(hiddenAtom)) continue
      const types = typeAtom ? readUint32List(id, typeAtom, ATOM, 16) : []
      if (desktopAtom && types.includes(desktopAtom)) continue
      const rect = windowRect(id)
      if (!rect) return null
      const { pid, clientIds } = frameClientInfo(id)
      windows.push({ id, pid, rect, visible: true, ...(clientIds.length ? { clientIds } : {}) })
    }
    return windows
  }

  function windowAt({ x, y }, id) {
    // Descend through window-manager frames to the focused client. XCB's
    // translate_coordinates reply identifies the top mapped child at the point.
    if (!connection || x < -32768 || x > 32767 || y < -32768 || y > 32767) return null
    let parent = root
    while (parent) {
      const pos = translateReply(connection, translate(connection, root, parent, x, y), null)
      if (!pos) return null
      try {
        if (!koffi.decode(pos, 1, 'uint8_t')) return null
        parent = koffi.decode(pos, 8, 'uint32_t')
        if (parent === id) return id
      } finally {
        koffi.free(pos)
      }
    }
    return null
  }
  return { focusName, focusPid, windowRect, windowAt, windowStack, ancestorXids }
}

function rectNearX11(a, b, tol = 64) {
  return (
    !!a &&
    !!b &&
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  )
}

function rectsMatchX11(winRect, targetRect, tol = 64) {
  if (!winRect || !targetRect) return false
  if (rectNearX11(winRect, targetRect, tol)) return true
  const left = Math.max(winRect.x, targetRect.x)
  const top = Math.max(winRect.y, targetRect.y)
  const right = Math.min(winRect.x + winRect.width, targetRect.x + targetRect.width)
  const bottom = Math.min(winRect.y + winRect.height, targetRect.y + targetRect.height)
  if (right <= left || bottom <= top) return false
  const inter = (right - left) * (bottom - top)
  const areaA = winRect.width * winRect.height
  const areaB = targetRect.width * targetRect.height
  const union = areaA + areaB - inter
  if (union > 0 && inter / union >= 0.72) return true
  const minArea = Math.min(areaA, areaB)
  if (
    minArea > 0 &&
    inter / minArea >= 0.9 &&
    Math.abs(winRect.width - targetRect.width) <= Math.max(tol, 80) &&
    Math.abs(winRect.height - targetRect.height) <= Math.max(tol, 96) &&
    Math.abs(winRect.x + winRect.width / 2 - (targetRect.x + targetRect.width / 2)) <= tol &&
    Math.abs(winRect.y + winRect.height / 2 - (targetRect.y + targetRect.height / 2)) <= tol
  ) {
    return true
  }
  return false
}

// Pure Z-order occlusion resolver over a top-to-bottom X11 window stack.
// Resolves GTK/Qt focus-proxy subwindow XIDs via ancestorXids or falls back to
// PID + CSD/SSD-tolerant geometry matching when xid is not a top-level window.
export function computeX11Occluders(stack, target, excludePid = process.pid, tol = 64) {
  if (!Array.isArray(stack)) return { ok: false, reason: 'occlusion_unverified', occluders: [] }
  const visible = stack.filter(
    (w) =>
      w &&
      w.visible !== false &&
      w.hidden !== true &&
      w.desktop !== true &&
      w.rect &&
      Number.isFinite(w.rect.x) &&
      Number.isFinite(w.rect.y) &&
      w.rect.width >= 2 &&
      w.rect.height >= 2,
  )

  const matchWindowById = (w, id) => w.id === id || (Array.isArray(w.clientIds) && w.clientIds.includes(id))
  const candidateXids = []
  const seenXids = new Set()
  const addXid = (id) => {
    if (Number.isInteger(id) && id > 0 && !seenXids.has(id)) {
      seenXids.add(id)
      candidateXids.push(id)
    }
  }
  addXid(target?.xid)
  if (Array.isArray(target?.ancestorXids)) {
    for (const aid of target.ancestorXids) addXid(aid)
  }

  let targetIndex = -1
  let matchedListedXid = false
  for (const cid of candidateXids) {
    const idx = visible.findIndex((w) => matchWindowById(w, cid))
    if (idx >= 0) {
      matchedListedXid = true
      const w = visible[idx]
      if (
        (!w.pid || !target?.pid || w.pid === target.pid) &&
        (!target?.rect || rectsMatchX11(w.rect, target.rect, tol))
      ) {
        targetIndex = idx
      }
      break
    }
  }

  if (targetIndex < 0) {
    // If an explicit top-level XID WAS found in the stack but failed PID/geometry
    // confirmation, fail closed instead of falling back to another window.
    if (matchedListedXid) return { ok: false, reason: 'window_unconfirmed', occluders: [] }
    const matches = []
    for (let i = 0; i < visible.length; i++) {
      const w = visible[i]
      if (w.pid === target?.pid && target?.rect && rectsMatchX11(w.rect, target.rect, tol)) {
        matches.push(i)
      }
    }
    if (matches.length > 1) return { ok: false, reason: 'window_ambiguous', occluders: [] }
    if (matches.length === 0) return { ok: false, reason: 'window_unconfirmed', occluders: [] }
    targetIndex = matches[0]
  }
  const occluders = []
  for (let i = 0; i < targetIndex; i++) {
    const w = visible[i]
    if (w.pid && w.pid === excludePid) continue
    occluders.push({ ...w.rect })
  }
  return { ok: true, matched: visible[targetIndex], occluders }
}

// Read-only X11 window-stack reader for the Linux AX worker (never loads libXtst).
export function createX11WindowStackReader(koffiRef = null, env = process.env) {
  let loaded = false
  let display = null
  let closeDisplay = null
  let reader = null
  let closed = false

  function ensure() {
    if (closed) return false
    if (loaded) return Boolean(reader)
    loaded = true
    if (
      (!koffiRef && process.platform !== 'linux') ||
      !env?.DISPLAY ||
      env?.XDG_SESSION_TYPE === 'wayland' ||
      env?.WAYLAND_DISPLAY
    ) {
      return false
    }
    try {
      koffiRef ??= createRequire(import.meta.url)('koffi')
      const x = koffiRef.load('libX11.so.6')
      const open = x.func('void *XOpenDisplay(const char *)')
      closeDisplay = x.func('int XCloseDisplay(void *)')
      const rootWindow = x.func('unsigned long XDefaultRootWindow(void *)')
      display = open(null)
      if (!display) return false
      const root = rootWindow(display)
      reader = windowReader(koffiRef, display, root)
      return true
    } catch {
      if (display && closeDisplay) {
        try {
          closeDisplay(display)
        } catch {}
      }
      display = null
      reader = null
      return false
    }
  }

  return {
    onScreenWindows() {
      if (!ensure()) return null
      try {
        return reader.windowStack()
      } catch {
        return null
      }
    },
    ancestorXids(id) {
      if (!ensure()) return []
      try {
        return reader.ancestorXids(id)
      } catch {
        return []
      }
    },
    close() {
      if (closed) return
      closed = true
      reader = null
      if (display && closeDisplay) {
        try {
          closeDisplay(display)
        } catch {}
      }
      display = null
    },
  }
}

export function openX11Focus() {
  return x11Api(true)
}

function x11Api(focusOnly = false) {
  if (!process.env.DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland') throw Error('桌面控制需要 X11 会话')
  const koffi = createRequire(import.meta.url)('koffi')
  const x = koffi.load('libX11.so.6')
  const open = x.func('void *XOpenDisplay(const char *)')
  const close = x.func('int XCloseDisplay(void *)')
  const rootWindow = x.func('unsigned long XDefaultRootWindow(void *)')
  const getFocus = x.func('int XGetInputFocus(void *, _Out_ unsigned long *, _Out_ int *)')
  const focus = (connection, windows) => ({
    close: () => close(connection),
    foreground() {
      const id = [0]
      getFocus(connection, id, [0])
      return Number(id[0]) > 1 ? Number(id[0]) : null
    },
    focusPid: (id) => windows().focusPid(id),
  })
  function connect() {
    const connection = open(null)
    if (!connection) throw Error('无法连接 X11 显示器')
    const root = rootWindow(connection)
    let reader
    const windows = () => (reader ??= windowReader(koffi, connection, root))
    return { connection, root, windows }
  }
  if (focusOnly) {
    const { connection, windows } = connect()
    return focus(connection, windows)
  }
  const test = koffi.load('libXtst.so.6')
  const sync = x.func('int XSync(void *, int)')
  const symbol = x.func('unsigned long XStringToKeysym(const char *)')
  const code = x.func('unsigned char XKeysymToKeycode(void *, unsigned long)')
  const pointer = x.func(
    'int XQueryPointer(void *, unsigned long, _Out_ unsigned long *, _Out_ unsigned long *, _Out_ int *, _Out_ int *, _Out_ int *, _Out_ int *, _Out_ unsigned int *)',
  )
  const keymap = x.func('int XQueryKeymap(void *, void *)')
  const setFocus = x.func('int XSetInputFocus(void *, unsigned long, int, unsigned long)')
  const move = test.func('int XTestFakeMotionEvent(void *, int, int, int, unsigned long)')
  const button = test.func('int XTestFakeButtonEvent(void *, unsigned int, int, unsigned long)')
  const keyboard = test.func('int XTestFakeKeyEvent(void *, unsigned int, int, unsigned long)')
  const { connection, root, windows } = connect()
  const flush = () => sync(connection, 0)
  return {
    ...focus(connection, windows),
    flush,
    scanCode: (name) => code(connection, symbol(keyNames[name] ?? name)),
    focusName: (id) => windows().focusName(id),
    windowRect: (id) => windows().windowRect(id),
    windowStack: () => windows().windowStack(),
    windowAt: (pos, id) => windows().windowAt(pos, id),
    activate(id) {
      setFocus(connection, id, 2, 0)
      flush()
    },
    pointer() {
      const buttons = [0],
        px = [0],
        py = [0]
      pointer(connection, root, [0], [0], px, py, [0], [0], buttons)
      const mask = buttons[0]
      return { x: px[0], y: py[0], buttons: (mask >> 8) & 31, mask }
    },
    keymap() {
      const bits = Buffer.alloc(32)
      keymap(connection, bits)
      return bits
    },
    move(xPos, yPos) {
      move(connection, -1, xPos, yPos, 0)
      flush()
    },
    button(which, down) {
      button(connection, which, Number(down), 0)
    },
    key(keyCode, down) {
      keyboard(connection, keyCode, Number(down), 0)
    },
  }
}

function keyDown(bits, code) {
  return Boolean(code && bits[code >> 3] & (1 << (code & 7)))
}

// Lightweight read-only X11 keymap reader for Global PTT release detection.
// Caches libX11 FFI bindings once and opens/closes only Display * per hold.
// Never loads libX11 on non-X11 or Wayland sessions.
let x11KeyBindings
function loadX11KeyBindings() {
  if (
    process.platform !== 'linux' ||
    !process.env.DISPLAY ||
    process.env.XDG_SESSION_TYPE === 'wayland' ||
    Boolean(process.env.WAYLAND_DISPLAY)
  ) {
    throw Error('全局按键物理状态检测需要 Linux X11 会话')
  }
  if (!x11KeyBindings) {
    const koffi = createRequire(import.meta.url)('koffi')
    const x = koffi.load('libX11.so.6')
    x11KeyBindings = {
      open: x.func('void *XOpenDisplay(const char *)'),
      close: x.func('int XCloseDisplay(void *)'),
      symbol: x.func('unsigned long XStringToKeysym(const char *)'),
      code: x.func('unsigned char XKeysymToKeycode(void *, unsigned long)'),
      keymap: x.func('int XQueryKeymap(void *, void *)'),
    }
  }
  return x11KeyBindings
}

function x11KeyStateApi() {
  const { open, close, symbol, code, keymap } = loadX11KeyBindings()
  const connection = open(null)
  if (!connection) throw Error('无法连接 X11 显示器')
  const bits = Buffer.alloc(32)
  let closed = false
  return {
    scanCode: (name) => {
      if (closed) throw Error('X11 key state reader closed')
      const sym = symbol(name)
      return sym ? code(connection, sym) : 0
    },
    keymap: () => {
      if (closed) throw Error('X11 key state reader closed')
      keymap(connection, bits)
      return bits
    },
    close() {
      if (closed) return
      closed = true
      close(connection)
    },
  }
}

export function createX11KeyStateReader(api) {
  let bound = api ?? null
  let closed = false
  const cache = new Map()
  const ensure = () => {
    if (closed) throw Error('X11 key state reader closed')
    if (!bound) bound = x11KeyStateApi()
    return bound
  }
  const resolveCode = (keysym) => {
    if (!cache.has(keysym)) cache.set(keysym, Number(ensure().scanCode(keysym)) || 0)
    return cache.get(keysym)
  }
  return {
    checkChord(descriptor) {
      if (!descriptor || typeof descriptor.keysym !== 'string') {
        throw Error('Invalid X11 shortcut descriptor')
      }
      const bits = ensure().keymap()
      if (!bits || bits.length < 32) throw Error('Invalid X11 keymap buffer')
      const escCode = resolveCode(descriptor.escapeKeysym ?? 'Escape')
      if (keyDown(bits, escCode)) {
        return { held: false, escaped: true, locked: false }
      }
      const primaryCode = resolveCode(descriptor.keysym)
      if (!primaryCode || !keyDown(bits, primaryCode)) {
        return { held: false, escaped: false, locked: false }
      }
      const mods = Array.isArray(descriptor.modifiers) ? descriptor.modifiers : []
      for (const mod of mods) {
        if (!Array.isArray(mod.keysyms) || !mod.keysyms.some((sym) => keyDown(bits, resolveCode(sym)))) {
          return { held: false, escaped: false, locked: false }
        }
      }
      return { held: true, escaped: false, locked: false }
    },
    close() {
      if (closed) return
      closed = true
      cache.clear()
      try {
        bound?.close?.()
      } catch {}
    },
  }
}

// All X coordinates here are physical pixels on the X11 root window.
// Convert Electron DIPs via screen.dipToScreenPoint / screenToDipPoint when
// available so negative-origin and mixed-DPI multi-monitor layouts map cleanly.
export function openX11({ clipboard, screen }, display, api = x11Api()) {
  let closed = false
  let held = null
  const scale = Number.isFinite(display?.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1
  const hasScreenMap =
    typeof screen?.dipToScreenPoint === 'function' && typeof screen?.screenToDipPoint === 'function'
  const toPhysical = (pos) => {
    if (hasScreenMap) {
      const mapped = screen.dipToScreenPoint({ x: Math.round(pos.x), y: Math.round(pos.y) })
      if (!mapped || !Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) throw Error(inputError)
      return { x: Math.round(mapped.x), y: Math.round(mapped.y) }
    }
    return { x: Math.round(pos.x * scale), y: Math.round(pos.y * scale) }
  }
  const toDip = (pos) => {
    if (hasScreenMap) {
      const mapped = screen.screenToDipPoint({ x: pos.x, y: pos.y })
      if (!mapped || !Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) throw Error(inputError)
      return { x: Math.round(mapped.x), y: Math.round(mapped.y) }
    }
    return { x: Math.round(pos.x / scale), y: Math.round(pos.y / scale) }
  }
  const escape = api.scanCode('escape')
  const modifiers = modifierNames.map((name) => api.scanCode(name)).filter(Boolean)

  const available = () => {
    if (closed) throw Error(inputError)
    const bits = api.keymap()
    if (keyDown(bits, escape) || modifiers.some((c) => keyDown(bits, c))) throw Error(inputError)
  }

  // XGetInputFocus can return None (0) or PointerRoot (1) instead of a window.
  const validWindow = (id) => Number.isInteger(id) && id > 1 && id <= 0xffffffff
  const foreground = () => {
    if (closed) return null
    const id = api.foreground()
    return validWindow(id) ? id : null
  }

  function sendKey(name) {
    available()
    const codes = name.split('+').map((part) => api.scanCode(part))
    if (codes.some((c) => !c)) throw Error('当前键盘布局不支持此快捷键')
    try {
      for (const c of codes) api.key(c, true)
    } finally {
      for (const c of codes.reverse()) api.key(c, false)
      api.flush()
    }
  }

  function button(which, down) {
    const kind = which === 'right' ? 'right' : 'left'
    const btn = kind === 'right' ? 3 : 1
    if (down) {
      available()
      if (held || (api.pointer().buttons & 7)) throw Error('请先松开鼠标按键')
      api.button(btn, true)
      held = kind
      api.flush()
    } else if (held === kind) {
      held = null
      api.button(btn, false)
      api.flush()
    }
  }

  return {
    foreground,
    trialWindowAt: (pos, id) => closed ? null : api.windowAt(toPhysical(pos), id),
    focusName: (id) => !closed && validWindow(id) && api.focusName?.(id),
    focusPid: (id) => (!closed && validWindow(id) ? (api.focusPid?.(id) ?? null) : null),
    activate(id) {
      if (closed || !validWindow(id)) throw Error('无法确认目标窗口，已取消输入')
      api.activate(id)
    },
    windowBounds(id) {
      if (closed || !validWindow(id)) return null
      try {
        const raw = api.windowRect?.(id)
        if (!raw || !(raw.width > 0 && raw.height > 0)) return null
        if (display?.bounds && display.scaleFactor) {
          return projectWindowBounds(raw, display, toPhysical(display.bounds))
        }
        return { ...toDip(raw), width: raw.width / scale, height: raw.height / scale }
      } catch {
        return null
      }
    },
    sample() {
      if (closed) throw Error(inputError)
      const { x, y, buttons, mask } = api.pointer()
      // Never return, retain or log typed keys. Only active input and Esc matter.
      const bits = api.keymap()
      const esc = keyDown(bits, escape)
      const dip = toDip({ x, y })
      // X11 Button4Mask..Button7Mask (0x0800..0x4000) indicate physical scroll wheel ticks.
      const wheel = typeof mask === 'number' ? Boolean(mask & 0x7800) : Boolean(buttons & 0x18)
      return {
        x: dip.x,
        y: dip.y,
        esc,
        typing: bits.some((v) => v !== 0),
        buttons,
        ...(wheel ? { wheel: true } : {}),
      }
    },
    move(pos) {
      available()
      const phys = toPhysical(pos)
      api.move(phys.x, phys.y)
    },
    button,
    wheel(dy, dx = 0) {
      available()
      if (dy) {
        const btn = dy > 0 ? 5 : 4
        for (let i = 0; i < Math.max(1, Math.round(Math.abs(dy) / 90)); i++) {
          api.button(btn, true)
          api.button(btn, false)
        }
      }
      if (dx) {
        const btn = dx > 0 ? 7 : 6
        for (let i = 0; i < Math.max(1, Math.round(Math.abs(dx) / 90)); i++) {
          api.button(btn, true)
          api.button(btn, false)
        }
      }
      if (dy || dx) api.flush()
    },
    key(name) {
      if (!keys.has(name)) throw Error('不支持这个按键组合')
      if (!foreground()) throw Error('无法确认目标窗口，已取消输入')
      sendKey(name)
    },
    async type(text, signal, assertFocus, reportInputProgress) {
      available()
      const target = foreground()
      if (!target) throw Error('无法确认目标窗口，已取消输入')
      // XTest has no Unicode input method. Don't destroy images, HTML or files.
      const formats = (await clipboard.read()).flatMap((item) => item.types)
      if (formats.some((f) => !/^text\/plain\b/i.test(f))) {
        throw Error('剪贴板里有非纯文本数据。为避免覆盖，本次输入已取消。')
      }
      const previous = await clipboard.readText()
      signal.throwIfAborted()
      await clipboard.writeText(text)
      try {
        signal.throwIfAborted()
        if (foreground() !== target) throw Error('无法确认目标窗口，已取消输入')
        // A new utterance can revoke approval even when the window hasn't changed.
        assertFocus?.()
        try {
          sendKey('primary+v')
        } catch (error) {
          reportInputProgress?.({ dispatched: 0, uncertain: true })
          throw error
        }
        reportInputProgress?.({ dispatched: 0, uncertain: true })
        await delay(170, signal)
      } finally {
        if ((await clipboard.readText()) === text) {
          if (previous) await clipboard.writeText(previous)
          else clipboard.clear()
        }
      }
    },
    close() {
      if (closed) return
      try {
        if (held) button(held, false)
      } finally {
        closed = true
        api.close()
      }
    },
  }
}
