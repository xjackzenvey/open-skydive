import { createRequire } from 'node:module'
import { delay, keys } from '../src/actions.mjs'
import { assertScreenUnlocked, classifyMacSystemWindow, macWindowLevels } from './window-policy.mjs'

export { CG_DOCK_WINDOW_LEVEL, CG_CURSOR_WINDOW_LEVEL } from './window-policy.mjs'

const codes = {
  a: 0,
  s: 1,
  f: 3,
  z: 6,
  x: 7,
  c: 8,
  b: 11,
  t: 17,
  i: 34,
  u: 32,
  l: 37,
  k: 40,
  n: 45,
  enter: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  escape: 53,
  home: 115,
  pageup: 116,
  delete: 117,
  end: 119,
  pagedown: 121,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
}
const modifiers = [54, 55, 56, 58, 59, 60, 61, 62]
const inputError = 'Mac 未接受输入，请检查窗口和权限'

// Check the session before opening a picker or requesting accessibility access.
// Load native symbols only on first use and read a fresh dictionary each time.
let readLock
export function macScreenLocked() {
  if (!readLock) {
    const koffi = createRequire(import.meta.url)('koffi')
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    const copySession = cg.func('void *CGSessionCopyCurrentDictionary()')
    const string = cf.func('void *CFStringCreateWithCString(void *, str, uint32_t)')
    const get = cf.func('void *CFDictionaryGetValue(void *, void *)')
    const typeId = cf.func('unsigned long CFGetTypeID(void *)')
    const boolType = cf.func('unsigned long CFBooleanGetTypeID()')()
    const boolValue = cf.func('bool CFBooleanGetValue(void *)')
    const release = cf.func('void CFRelease(void *)')
    readLock = () => {
      const session = copySession()
      if (!session) throw Error('No Quartz session')
      let key
      try {
        key = string(null, 'CGSSessionScreenIsLocked', 0x08000100)
        if (!key) throw Error('Cannot create session key')
        const value = get(session, key)
        if (!value) return false
        if (typeId(value) !== boolType) throw Error('Invalid session lock flag')
        return boolValue(value)
      } finally {
        if (key) release(key)
        release(session)
      }
    }
  }
  return readLock()
}

// Lightweight read-only HID key-state query for Global PTT release detection.
// Loads CoreGraphics symbols lazily on macOS only; never posts events or hooks keys.
const HID_SYSTEM_STATE = 1
let macHidApi
function loadMacHidApi() {
  if (process.platform !== 'darwin') throw Error('仅支持在 macOS 上读取 CoreGraphics 物理键态')
  if (!macHidApi) {
    const koffi = createRequire(import.meta.url)('koffi')
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const keyState = cg.func('bool CGEventSourceKeyState(int, uint16_t)')
    const flagsState = cg.func('uint64_t CGEventSourceFlagsState(int)')
    macHidApi = {
      isKeyDown: (keyCode) => Boolean(keyState(HID_SYSTEM_STATE, keyCode)),
      getFlags: () => BigInt(flagsState(HID_SYSTEM_STATE)),
      screenLocked: macScreenLocked,
    }
  }
  return macHidApi
}

export function createMacKeyStateReader(api) {
  let bound = api ?? null
  let closed = false
  const ensure = () => {
    if (closed) throw Error('Mac key state reader closed')
    if (!bound) bound = loadMacHidApi()
    return bound
  }
  const isKeyDown = (keyCode) => Boolean(ensure().isKeyDown(keyCode))
  const getFlags = () => {
    const source = ensure()
    return typeof source.getFlags === 'function' ? BigInt(source.getFlags()) : null
  }
  const isScreenLocked = () => {
    const source = ensure()
    return typeof source.screenLocked === 'function' ? Boolean(source.screenLocked()) : false
  }
  return {
    isKeyDown,
    getFlags,
    isScreenLocked,
    checkChord(descriptor, { skipLockCheck = false } = {}) {
      if (!descriptor || typeof descriptor.keyCode !== 'number') {
        throw Error('Invalid macOS shortcut descriptor')
      }
      if (!skipLockCheck && isScreenLocked()) return { held: false, escaped: false, locked: true }
      if (isKeyDown(descriptor.escapeKeyCode ?? codes.escape)) {
        return { held: false, escaped: true, locked: false }
      }
      if (!isKeyDown(descriptor.keyCode)) {
        return { held: false, escaped: false, locked: false }
      }
      const mods = Array.isArray(descriptor.modifiers) ? descriptor.modifiers : []
      if (mods.length) {
        const flags = getFlags()
        for (const mod of mods) {
          const heldByFlag = flags !== null && typeof mod.flagMask === 'number' && (flags & BigInt(mod.flagMask)) !== 0n
          const heldByCode =
            flags === null && Array.isArray(mod.keyCodes) && mod.keyCodes.some((code) => isKeyDown(code))
          if (!heldByFlag && !heldByCode) {
            return { held: false, escaped: false, locked: false }
          }
        }
      }
      return { held: true, escaped: false, locked: false }
    },
    close() {
      closed = true
    },
  }
}

const MAC_SYSTEM_CHROME_BUNDLES = new Set([
  'com.apple.dock',
  'com.apple.controlcenter',
  'com.apple.notificationcenterui',
])
const MAC_SYSTEM_CHROME_OWNERS = new Set(['Dock', 'Control Center', 'Notification Center'])

export function shouldSkipMacWindow(win) {
  const { layer = 0, owner, bundleId, trial, excludeSystemChrome } = win
  if (!trial && layer !== 0) return true
  if (trial && layer < 0) return true
  if (trial) {
    const { dockBackdrop, cursorWindow } = classifyMacSystemWindow(win)
    if (dockBackdrop || cursorWindow) return true
  }
  // Stage Manager creates auxiliary WindowManager overlays around app thumbnails.
  if (bundleId ? bundleId === 'com.apple.WindowManager' : owner === 'WindowManager') return true
  if (!excludeSystemChrome) return false
  return bundleId ? MAC_SYSTEM_CHROME_BUNDLES.has(bundleId) : MAC_SYSTEM_CHROME_OWNERS.has(owner)
}

function macWorkspace(koffi) {
  koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
  const objc = koffi.load('/usr/lib/libobjc.A.dylib')
  const cls = objc.func('void *objc_getClass(const char *)')
  const sel = objc.func('void *sel_registerName(const char *)')
  const object = objc.func('objc_msgSend', 'void *', ['void *', 'void *'])
  const pid = objc.func('objc_msgSend', 'int', ['void *', 'void *'])
  const workspace = object(cls('NSWorkspace'), sel('sharedWorkspace'))
  const frontSel = sel('frontmostApplication')
  const pidSel = sel('processIdentifier')
  function foreground() {
    const current = workspace && object(workspace, frontSel)
    const id = current && pid(current, pidSel)
    return id && id !== process.pid ? id : null
  }
  return { objc, cls, sel, object, foreground }
}

export function openMacFocus() {
  const { foreground } = macWorkspace(createRequire(import.meta.url)('koffi'))
  return { foreground }
}

// Use private synthetic events at the session tap. The HID activity poll sees
// only input presence, pointer position and Esc. No persistent global key hook.
function macApi({ systemPreferences }) {
  if (process.platform !== 'darwin') throw Error('此系统暂不支持控制桌面')
  if (!systemPreferences.isTrustedAccessibilityClient(true)) {
    throw Error('请在“隐私与安全性 → 辅助功能”中授权当前应用，然后重试')
  }
  const koffi = createRequire(import.meta.url)('koffi')
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  const { objc, cls, sel, object, foreground } = macWorkspace(koffi)
  const point = koffi.struct({ x: 'double', y: 'double' })
  const release = cf.func('void CFRelease(void *)')
  const source = cg.func('void *CGEventSourceCreate(int)')(-1)
  if (!source) throw Error('无法创建控制事件源')
  const mouse = cg.func('CGEventCreateMouseEvent', 'void *', ['void *', 'uint32_t', point, 'uint32_t'])
  const keyboard = cg.func('void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)')
  const unicode = cg.func('void CGEventKeyboardSetUnicodeString(void *, size_t, const void *)')
  const setFlags = cg.func('void CGEventSetFlags(void *, uint64_t)')
  const setValue = cg.func('void CGEventSetIntegerValueField(void *, uint32_t, int64_t)')
  const wheel = cg.func(
    'void *CGEventCreateScrollWheelEvent2(void *, uint32_t, uint32_t, int32_t, int32_t, int32_t)',
  )
  const post = cg.func('void CGEventPost(uint32_t, void *)')
  const pressed = cg.func('bool CGEventSourceKeyState(int, uint16_t)')
  const held = cg.func('bool CGEventSourceButtonState(int, uint32_t)')
  const counter = cg.func('uint32_t CGEventSourceCounterForEventType(int, uint32_t)')
  const copyWindowInfo = cg.func('void *CGWindowListCopyWindowInfo(uint32_t, uint32_t)')
  const rectFromDict = cg.func('bool CGRectMakeWithDictionaryRepresentation(void *, void *)')
  const { dockLevel, cursorLevel } = macWindowLevels(cg)
  const arrayCount = cf.func('long CFArrayGetCount(void *)')
  const arrayValue = cf.func('void *CFArrayGetValueAtIndex(void *, long)')
  const dictValue = cf.func('void *CFDictionaryGetValue(void *, void *)')
  const cfString = cf.func('void *CFStringCreateWithCString(void *, str, uint32_t)')
  const cfStringChars = cf.func('bool CFStringGetCString(void *, void *, long, uint32_t)')
  const cfNumber = cf.func('bool CFNumberGetValue(void *, int, void *)')
  const utf8Encoding = 0x08000100
  const kLayer = cfString(null, 'kCGWindowLayer', utf8Encoding)
  const kPid = cfString(null, 'kCGWindowOwnerPID', utf8Encoding)
  const kNumber = cfString(null, 'kCGWindowNumber', utf8Encoding)
  const kOwner = cfString(null, 'kCGWindowOwnerName', utf8Encoding)
  const kBounds = cfString(null, 'kCGWindowBounds', utf8Encoding)
  const kAlpha = cfString(null, 'kCGWindowAlpha', utf8Encoding)
  const intBuf = Buffer.alloc(4)
  const doubleBuf = Buffer.alloc(8)
  const rectBuf = Buffer.alloc(32)
  const strBuf = Buffer.alloc(256)
  const poolPush = objc.func('void *objc_autoreleasePoolPush()')
  const poolPop = objc.func('void objc_autoreleasePoolPop(void *)')
  const utf8 = objc.func('objc_msgSend', 'str', ['void *', 'void *'])
  const boolMsg = objc.func('objc_msgSend', 'bool', ['void *', 'void *'])
  const lookup = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int'])
  const activate = objc.func('objc_msgSend', 'bool', ['void *', 'void *', 'unsigned long'])
  const runningApp = cls('NSRunningApplication')
  const terminatedSel = sel('isTerminated')
  const lookupSel = sel('runningApplicationWithProcessIdentifier:')
  const bundleSel = sel('bundleIdentifier')
  const utf8Sel = sel('UTF8String')
  const unhideSel = sel('unhide')
  const activateSel = sel('activateWithOptions:')
  function emit(event, configure) {
    if (!event) throw Error('无法生成系统事件')
    try {
      configure?.(event)
      post(1, event)
    } finally {
      release(event)
    }
  }
  function findWindow({ pos = null, target = null, area = null, minSize = 2, excludeSystemChrome = false, trial = false } = {}) {
    // kCGWindowListOptionOnScreenOnly (1) | kCGWindowListExcludeDesktopElements (16)
    const list = copyWindowInfo(17, 0)
    if (!list) return null
    const pool = poolPush()
    try {
      const count = arrayCount(list)
      const bundleCache = new Map()
      const bundleOf = (ownerPid) => {
        if (!runningApp || !ownerPid) return ''
        if (!bundleCache.has(ownerPid)) {
          const targetApp = lookup(runningApp, lookupSel, ownerPid)
          const bundle = targetApp && object(targetApp, bundleSel)
          bundleCache.set(ownerPid, bundle ? utf8(bundle, utf8Sel) || '' : '')
        }
        return bundleCache.get(ownerPid)
      }
      for (let i = 0; i < count; i++) {
        const dict = arrayValue(list, i)
        if (!dict) continue
        const layerRef = kLayer && dictValue(dict, kLayer)
        if (!layerRef || !cfNumber(layerRef, 3, intBuf)) continue
        const layer = intBuf.readInt32LE(0)
        if (!trial && layer !== 0) continue
        if (trial && layer < 0) continue
        const pidRef = kPid && dictValue(dict, kPid)
        if (!pidRef || !cfNumber(pidRef, 3, intBuf)) continue
        const ownerPid = intBuf.readInt32LE(0)
        if (!ownerPid || ownerPid === process.pid || (target && ownerPid !== target)) continue
        const alphaRef = kAlpha && dictValue(dict, kAlpha)
        if (alphaRef && cfNumber(alphaRef, 6, doubleBuf) && doubleBuf.readDoubleLE(0) <= 0) continue
        const boundsRef = kBounds && dictValue(dict, kBounds)
        if (!boundsRef || !rectFromDict(boundsRef, rectBuf)) continue
        const x = rectBuf.readDoubleLE(0)
        const y = rectBuf.readDoubleLE(8)
        const w = rectBuf.readDoubleLE(16)
        const h = rectBuf.readDoubleLE(24)
        if (w < minSize || h < minSize) continue
        if (pos && (pos.x < x || pos.x >= x + w || pos.y < y || pos.y >= y + h)) continue
        if (area && (x + w <= area.x || x >= area.x + area.width || y + h <= area.y || y >= area.y + area.height)) continue
        const ownerRef = kOwner && dictValue(dict, kOwner)
        let owner = ''
        if (ownerRef && cfStringChars(ownerRef, strBuf, strBuf.length, utf8Encoding)) {
          const nul = strBuf.indexOf(0)
          owner = strBuf.toString('utf8', 0, nul >= 0 ? nul : strBuf.length)
        }
        const bundleId = bundleOf(ownerPid)
        if (shouldSkipMacWindow({ layer, owner, bundleId, trial, excludeSystemChrome, dockLevel, cursorLevel })) {
          continue
        }
        if (trial) {
          const number = kNumber && dictValue(dict, kNumber)
          return number && cfNumber(number, 3, intBuf) ? { ownerPid, windowId: intBuf.readUInt32LE(0) } : null
        }
        return { ownerPid, bounds: { x, y, width: w, height: h } }
      }
      return null
    } finally {
      poolPop(pool)
      release(list)
    }
  }
  return {
    close() {
      release(source)
      for (const ref of [kLayer, kPid, kNumber, kOwner, kBounds, kAlpha]) {
        if (ref) release(ref)
      }
    },
    screenLocked: macScreenLocked,
    trialWindowAt(pos, id) {
      const hit = findWindow({ pos, trial: true })
      return hit?.ownerPid === id ? hit.windowId : null
    },
    windowOwnerAt(pos) {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null
      return findWindow({ pos })?.ownerPid ?? null
    },
    windowBounds(id) {
      if (!Number.isInteger(id) || id <= 0) return null
      return findWindow({ target: id })?.bounds ?? null
    },
    topWindowInArea(area) {
      if (!area || !Number.isFinite(area.width) || !Number.isFinite(area.height)) return null
      return findWindow({ area, minSize: 80, excludeSystemChrome: true })
    },
    foreground,
    focusName(id) {
      const target = runningApp && lookup(runningApp, lookupSel, id)
      const name = target && !boolMsg(target, terminatedSel) && object(target, sel('localizedName'))
      return name && utf8(name, sel('UTF8String'))
    },
    exists(id) {
      const target = runningApp && lookup(runningApp, lookupSel, id)
      return Boolean(target && !boolMsg(target, terminatedSel))
    },
    activate(id) {
      const target = runningApp && lookup(runningApp, lookupSel, id)
      if (!target || boolMsg(target, terminatedSel)) return false
      boolMsg(target, unhideSel)
      return Boolean(activate(target, activateSel, 3))
    },
    // Read physical key downs from HID, independently of the private event source above.
    counter: () => counter(1, 10),
    // Read combined-session scroll wheel event count (kCGEventScrollWheel = 22).
    wheelCounter: () => counter(0, 22),
    pressed: (code) => pressed(1, code),
    held: (btn) => held(1, btn),
    move(pos, type, btn) {
      emit(mouse(source, type, pos, btn))
    },
    button(type, pos, btn, count) {
      emit(mouse(source, type, pos, btn), (e) => setValue(e, 1, count))
    },
    wheel(dy, dx = 0) {
      emit(wheel(source, 0, dx ? 2 : 1, -dy, -dx, 0))
    },
    key(code, down, flags) {
      emit(keyboard(source, code, down), (e) => setFlags(e, flags))
    },
    unicode(utf16, length, down) {
      emit(keyboard(source, 0, down), (e) => {
        setFlags(e, 0)
        unicode(e, length, utf16)
      })
    },
  }
}

export function openMac(platform, _display, api = macApi(platform)) {
  const { screen } = platform
  let closed = false
  let held = null
  let keysCounter = api.counter()
  const available = () => {
    assertScreenUnlocked(platform.powerMonitor, api.screenLocked)
    if (closed || modifiers.some((c) => api.pressed(c)) || api.pressed(codes.escape)) throw Error(inputError)
  }
  const foreground = () => {
    if (closed) return null
    const id = api.foreground()
    return id && id !== process.pid ? id : null
  }
  const guardFocus = (target) => {
    available()
    if (!target || foreground() !== target) throw Error('无法确认目标窗口，已取消输入')
    // Only sample() consumes the counter. Do not erase a real keystroke
    // between polls or during an injected key down/up pair.
    if (api.counter() !== keysCounter) throw Error('检测到手动按键，已取消输入')
  }

  function button(which, down, pos = screen.getCursorScreenPoint(), count = 1) {
    const right = which === 'right'
    if (down) {
      available()
      if (held || api.held(0) || api.held(1)) throw Error('请先松开鼠标按键')
      api.button(right ? 3 : 1, pos, right ? 1 : 0, count)
      held = { which, pos, count }
    } else if (held?.which === which) {
      const current = held
      held = null
      api.button(right ? 4 : 2, pos ?? current.pos, right ? 1 : 0, count ?? current.count)
    }
  }

  return {
    foreground,
    screenLocked: () => !closed && Boolean(api.screenLocked?.()),
    trialWindowAt: (pos, id) => closed ? null : api.trialWindowAt?.(pos, id),
    windowOwnerAt: (pos) => (!closed && typeof api.windowOwnerAt === 'function' ? api.windowOwnerAt(pos) : null),
    windowBounds: (id) => (!closed && typeof api.windowBounds === 'function' ? api.windowBounds(id) : null),
    topWindowInArea: (area) => (!closed && typeof api.topWindowInArea === 'function' ? api.topWindowInArea(area) : null),
    focusName: (id) => !closed && api.focusName?.(id),
    activate(id) {
      assertScreenUnlocked(platform.powerMonitor, api.screenLocked)
      if (
        closed ||
        !Number.isInteger(id) ||
        id <= 0 ||
        id === process.pid ||
        !api.exists(id) ||
        (foreground() !== id && !api.activate(id))
      ) {
        throw Error('无法确认目标窗口，已取消输入')
      }
    },
    sample() {
      if (closed) throw Error(inputError)
      const pos = screen.getCursorScreenPoint()
      const esc = Boolean(api.pressed(codes.escape))
      const n = api.counter()
      const typing = n !== keysCounter && !esc
      keysCounter = n
      const wheelSeq = typeof api.wheelCounter === 'function' ? api.wheelCounter() : undefined
      return {
        ...pos,
        esc,
        typing,
        buttons: Number(Boolean(api.held(0))) | (Number(Boolean(api.held(1))) << 2),
        ...(wheelSeq !== undefined ? { wheelSeq } : {}),
      }
    },
    move(pos, dragging) {
      available()
      const right = held?.which === 'right'
      api.move(pos, dragging ? (right ? 7 : 6) : 5, dragging && right ? 1 : 0)
      if (held) held = { ...held, pos }
    },
    button,
    wheel(dy, dx = 0) {
      available()
      if (dx) api.wheel(dy, dx)
      else api.wheel(dy)
    },
    key(name) {
      if (!keys.has(name)) throw Error('不支持这个按键组合')
      const code = codes[name.split('+').at(-1)]
      if (code == null) throw Error('不支持的 Mac 按键')
      guardFocus(foreground())
      // On macOS, Cmd+Tab invokes the system App Switcher; browser and editor tab
      // cycling uses Control+Tab / Control+Shift+Tab (kCGEventFlagMaskControl).
      const primaryFlag = name === 'primary+tab' || name === 'primary+shift+tab' ? 1 << 18 : 1 << 20
      const flags = (name.includes('primary+') ? primaryFlag : 0) | (name.includes('shift+') ? 1 << 17 : 0)
      try {
        api.key(code, true, flags)
      } finally {
        api.key(code, false, flags)
      }
    },
    async type(text, signal, assertFocus, reportInputProgress) {
      const target = foreground()
      // Chunk on Unicode code points, never between surrogate pairs.
      const chars = Array.from(text)
      const total = chars.length
      let dispatched = 0
      while (chars.length) {
        signal.throwIfAborted()
        guardFocus(target)
        assertFocus?.()
        const batch = chars.splice(0, 10)
        const chunk = batch.join('')
        const utf16 = Buffer.from(chunk, 'utf16le')
        try {
          api.unicode(utf16, chunk.length, true)
        } catch (error) {
          reportInputProgress?.({ dispatched, uncertain: true })
          throw error
        } finally {
          try {
            api.unicode(utf16, chunk.length, false)
          } catch (error) {
            reportInputProgress?.({ dispatched, uncertain: true })
            throw error
          }
        }
        dispatched += batch.length
        reportInputProgress?.({ dispatched, complete: dispatched === total })
        if (chars.length) await delay(18, signal)
      }
    },
    close() {
      if (closed) return
      try {
        if (held) button(held.which, false, held.pos, held.count)
      } finally {
        closed = true
        api.close()
      }
    },
  }
}
