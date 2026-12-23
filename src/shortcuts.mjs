// Cross-platform shortcut normalization, validation, conflict detection,
// and physical keycode mapping for Global Push-to-Talk and custom hotkeys.
// Pure ESM with zero Node-only imports so both main process and renderer share it.

export const SHORTCUT_SLOTS = Object.freeze(['globalPtt', 'voiceToggle', 'emergencyStop', 'controlNumbers'])
export const VISIBLE_SHORTCUT_SLOTS = Object.freeze(['globalPtt', 'voiceToggle', 'emergencyStop'])

const MODIFIER_ALIASES = Object.freeze({
  cmdorctrl: 'CommandOrControl',
  commandorcontrol: 'CommandOrControl',
  ctrl: 'Control',
  control: 'Control',
  cmd: 'Command',
  command: 'Command',
  meta: 'Command',
  super: 'Super',
  win: 'Super',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
})

const MODIFIER_ORDER = Object.freeze(['CommandOrControl', 'Command', 'Super', 'Control', 'Alt', 'Shift'])
const MODIFIER_SET = new Set(MODIFIER_ORDER)

const KEY_ALIASES = Object.freeze({
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  return: 'Enter',
  enter: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  esc: 'Escape',
  escape: 'Escape',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pgup: 'PageUp',
  pagedown: 'PageDown',
  pgdn: 'PageDown',
  insert: 'Insert',
  ins: 'Insert',
  plus: '=',
  equal: '=',
  minus: '-',
  backquote: '`',
  grave: '`',
  bracketleft: '[',
  bracketright: ']',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  comma: ',',
  period: '.',
  slash: '/',
})

const DOM_CODE_TO_KEY = Object.freeze({
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
})

const DOM_MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
])

const DOM_MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'OS', 'Super'])

const ALLOWED_PUNCTUATION = new Set(['`', '-', '=', '[', ']', '\\', ';', "'", ',', '.', '/'])
const FUNCTION_KEY_RE = /^F([1-9]|1\d|2[0-4])$/
const SINGLE_LETTER_RE = /^[A-Z]$/
const SINGLE_DIGIT_RE = /^[0-9]$/

// macOS Carbon HIToolbox ANSI US virtual keycodes for CGEventSourceKeyState.
const MAC_KEYCODES = Object.freeze({
  A: 0,
  S: 1,
  D: 2,
  F: 3,
  H: 4,
  G: 5,
  Z: 6,
  X: 7,
  C: 8,
  V: 9,
  B: 11,
  Q: 12,
  W: 13,
  E: 14,
  R: 15,
  Y: 16,
  T: 17,
  1: 18,
  2: 19,
  3: 20,
  4: 21,
  6: 22,
  5: 23,
  '=': 24,
  9: 25,
  7: 26,
  '-': 27,
  8: 28,
  0: 29,
  ']': 30,
  O: 31,
  U: 32,
  '[': 33,
  I: 34,
  P: 35,
  Enter: 36,
  L: 37,
  J: 38,
  "'": 39,
  K: 40,
  ';': 41,
  '\\': 42,
  ',': 43,
  '/': 44,
  N: 45,
  M: 46,
  '.': 47,
  Tab: 48,
  Space: 49,
  '`': 50,
  Backspace: 51,
  Escape: 53,
  F17: 64,
  F18: 79,
  F19: 80,
  F20: 90,
  F5: 96,
  F6: 97,
  F7: 98,
  F3: 99,
  F8: 100,
  F9: 101,
  F11: 103,
  F13: 105,
  F16: 106,
  F14: 107,
  F10: 109,
  F12: 111,
  F15: 113,
  Home: 115,
  PageUp: 116,
  Delete: 117,
  F4: 118,
  End: 119,
  F2: 120,
  PageDown: 121,
  F1: 122,
  Left: 123,
  Right: 124,
  Down: 125,
  Up: 126,
})

const MAC_MODIFIER_MAP = Object.freeze({
  Shift: Object.freeze({ name: 'Shift', flagMask: 1 << 17, keyCodes: Object.freeze([56, 60]) }),
  Control: Object.freeze({ name: 'Control', flagMask: 1 << 18, keyCodes: Object.freeze([59, 62]) }),
  Alt: Object.freeze({ name: 'Alt', flagMask: 1 << 19, keyCodes: Object.freeze([58, 61]) }),
  Command: Object.freeze({ name: 'Command', flagMask: 1 << 20, keyCodes: Object.freeze([55, 54]) }),
  Super: Object.freeze({ name: 'Command', flagMask: 1 << 20, keyCodes: Object.freeze([55, 54]) }),
})

// Windows Virtual-Key codes for user32.dll GetAsyncKeyState.
const WIN_VKS = Object.freeze({
  Backspace: 0x08,
  Tab: 0x09,
  Enter: 0x0d,
  Escape: 0x1b,
  Space: 0x20,
  PageUp: 0x21,
  PageDown: 0x22,
  End: 0x23,
  Home: 0x24,
  Left: 0x25,
  Up: 0x26,
  Right: 0x27,
  Down: 0x28,
  Insert: 0x2d,
  Delete: 0x2e,
  ';': 0xba,
  '=': 0xbb,
  ',': 0xbc,
  '-': 0xbd,
  '.': 0xbe,
  '/': 0xbf,
  '`': 0xc0,
  '[': 0xdb,
  '\\': 0xdc,
  ']': 0xdd,
  "'": 0xde,
})

const WIN_MODIFIER_MAP = Object.freeze({
  Shift: Object.freeze({ name: 'Shift', vks: Object.freeze([0x10, 0xa0, 0xa1]) }),
  Control: Object.freeze({ name: 'Control', vks: Object.freeze([0x11, 0xa2, 0xa3]) }),
  Alt: Object.freeze({ name: 'Alt', vks: Object.freeze([0x12, 0xa4, 0xa5]) }),
  Super: Object.freeze({ name: 'Super', vks: Object.freeze([0x5b, 0x5c]) }),
  Command: Object.freeze({ name: 'Super', vks: Object.freeze([0x5b, 0x5c]) }),
})

// Linux X11 Keysym names for XStringToKeysym + XKeysymToKeycode + XQueryKeymap.
const X11_KEYSYMS = Object.freeze({
  Space: 'space',
  Enter: 'Return',
  Tab: 'Tab',
  Backspace: 'BackSpace',
  Delete: 'Delete',
  Escape: 'Escape',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  Left: 'Left',
  Right: 'Right',
  Up: 'Up',
  Down: 'Down',
  '`': 'grave',
  '-': 'minus',
  '=': 'equal',
  '[': 'bracketleft',
  ']': 'bracketright',
  '\\': 'backslash',
  ';': 'semicolon',
  "'": 'apostrophe',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
})

const X11_MODIFIER_MAP = Object.freeze({
  Shift: Object.freeze({ name: 'Shift', keysyms: Object.freeze(['Shift_L', 'Shift_R']) }),
  Control: Object.freeze({ name: 'Control', keysyms: Object.freeze(['Control_L', 'Control_R']) }),
  Alt: Object.freeze({ name: 'Alt', keysyms: Object.freeze(['Alt_L', 'Alt_R']) }),
  Super: Object.freeze({ name: 'Super', keysyms: Object.freeze(['Super_L', 'Super_R']) }),
  Command: Object.freeze({ name: 'Super', keysyms: Object.freeze(['Super_L', 'Super_R']) }),
})

const SYSTEM_RESERVED_PRIMARY_KEYS = new Set(['C', 'V', 'X', 'Z', 'A', 'Q', 'W', 'S', 'Tab'])

export function defaultShortcuts(platform = 'darwin') {
  if (platform === 'win32') {
    return {
      globalPtt: 'CommandOrControl+Alt+Space',
      voiceToggle: 'Alt+Shift+Space',
      emergencyStop: 'Alt+Shift+X',
      controlNumbers: 'CommandOrControl+Shift+G',
    }
  }
  return {
    globalPtt: 'CommandOrControl+Shift+Space',
    voiceToggle: 'Alt+Space',
    emergencyStop: 'Alt+Shift+X',
    controlNumbers: 'CommandOrControl+Shift+G',
  }
}

export function defaultShortcutConfig(platform = 'darwin') {
  return {
    globalPttEnabled: false,
    shortcuts: defaultShortcuts(platform),
  }
}

function canonicalKeyToken(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === '+') return ''
  const lower = trimmed.toLowerCase()
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower]
  const upper = trimmed.toUpperCase()
  if (SINGLE_LETTER_RE.test(upper)) return upper
  if (SINGLE_DIGIT_RE.test(upper)) return upper
  if (FUNCTION_KEY_RE.test(upper)) return upper
  if (ALLOWED_PUNCTUATION.has(trimmed)) return trimmed
  return ''
}

export function parseAccelerator(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  if (!raw) return null
  const tokens = raw
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (!tokens.length) return null

  const mods = new Set()
  let key = ''
  for (const token of tokens) {
    const mod = MODIFIER_ALIASES[token.toLowerCase()]
    if (mod) {
      mods.add(mod)
      continue
    }
    const canonical = canonicalKeyToken(token)
    if (!canonical || key) return null
    key = canonical
  }

  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m))
  const normalized = key ? [...orderedMods, key].join('+') : orderedMods.join('+')
  return {
    modifiers: orderedMods,
    key,
    normalized,
  }
}

export function normalizeAccelerator(input) {
  const parsed = parseAccelerator(input)
  if (!parsed || !parsed.key) return ''
  return parsed.normalized
}

export function resolveAccelerator(input, platform = 'darwin') {
  const parsed = parseAccelerator(input)
  if (!parsed || !parsed.key) return ''
  const mods = new Set()
  for (const mod of parsed.modifiers) {
    if (mod === 'CommandOrControl') mods.add(platform === 'darwin' ? 'Command' : 'Control')
    else if (mod === 'Super' && platform === 'darwin') mods.add('Command')
    else if (mod === 'Command' && platform !== 'darwin') mods.add('Super')
    else mods.add(mod)
  }
  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m))
  return [...ordered, parsed.key].join('+')
}

export function acceleratorFromKeyEvent(event, platform = 'darwin') {
  if (!event || typeof event !== 'object') return { modifierOnly: false, accelerator: '' }
  const code = typeof event.code === 'string' ? event.code : ''
  const rawKey = typeof event.key === 'string' ? event.key : ''

  if (DOM_MODIFIER_CODES.has(code) || DOM_MODIFIER_KEYS.has(rawKey)) {
    return { modifierOnly: true, accelerator: '' }
  }

  let key = ''
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3)
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5)
  else if (FUNCTION_KEY_RE.test(code)) key = code
  else if (DOM_CODE_TO_KEY[code]) key = DOM_CODE_TO_KEY[code]
  else key = canonicalKeyToken(rawKey)

  if (!key) return { modifierOnly: false, accelerator: '' }

  const mods = []
  if (platform === 'darwin') {
    if (event.metaKey) mods.push('Command')
    if (event.ctrlKey) mods.push('Control')
  } else {
    if (event.ctrlKey) mods.push('Control')
    if (event.metaKey) mods.push('Super')
  }
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')

  const ordered = MODIFIER_ORDER.filter((m) => mods.includes(m))
  const accelerator = [...ordered, key].join('+')
  return { modifierOnly: false, accelerator }
}

export function formatAccelerator(accelerator, platform = 'darwin') {
  const normalized = normalizeAccelerator(accelerator)
  if (!normalized) return ''
  const parsed = parseAccelerator(normalized)
  if (!parsed) return normalized
  const mac = platform === 'darwin'
  const modLabels = parsed.modifiers.map((mod) => {
    if (mod === 'CommandOrControl') return mac ? '⌘' : 'Ctrl'
    if (mod === 'Command') return mac ? '⌘' : 'Super'
    if (mod === 'Super') return mac ? '⌘' : platform === 'win32' ? 'Win' : 'Super'
    if (mod === 'Control') return mac ? '⌃' : 'Ctrl'
    if (mod === 'Alt') return mac ? '⌥' : 'Alt'
    if (mod === 'Shift') return mac ? '⇧' : 'Shift'
    return mod
  })
  return [...modLabels, parsed.key].join(' + ')
}

function winVkForKey(key) {
  if (SINGLE_LETTER_RE.test(key) || SINGLE_DIGIT_RE.test(key)) return key.charCodeAt(0)
  const fn = FUNCTION_KEY_RE.exec(key)
  if (fn) return 0x6f + Number(fn[1])
  return WIN_VKS[key] ?? null
}

function x11KeysymForKey(key) {
  if (SINGLE_LETTER_RE.test(key)) return key.toLowerCase()
  if (SINGLE_DIGIT_RE.test(key)) return key
  if (FUNCTION_KEY_RE.test(key)) return key
  return X11_KEYSYMS[key] ?? null
}

export function acceleratorToPhysicalKeys(accelerator, platform = 'darwin') {
  const resolved = resolveAccelerator(accelerator, platform)
  if (!resolved) return null
  const parsed = parseAccelerator(resolved)
  if (!parsed || !parsed.key) return null

  if (platform === 'darwin') {
    const keyCode = MAC_KEYCODES[parsed.key]
    if (keyCode == null) return null
    const modifiers = []
    for (const mod of parsed.modifiers) {
      const mapped = MAC_MODIFIER_MAP[mod]
      if (!mapped) return null
      modifiers.push(mapped)
    }
    return {
      platform: 'darwin',
      accelerator: normalizeAccelerator(accelerator),
      resolved,
      key: parsed.key,
      keyCode,
      escapeKeyCode: MAC_KEYCODES.Escape,
      modifiers,
    }
  }

  if (platform === 'win32') {
    const vk = winVkForKey(parsed.key)
    if (vk == null) return null
    const modifiers = []
    for (const mod of parsed.modifiers) {
      const mapped = WIN_MODIFIER_MAP[mod]
      if (!mapped) return null
      modifiers.push(mapped)
    }
    return {
      platform: 'win32',
      accelerator: normalizeAccelerator(accelerator),
      resolved,
      key: parsed.key,
      vk,
      escapeVk: WIN_VKS.Escape,
      modifiers,
    }
  }

  if (platform === 'linux') {
    const keysym = x11KeysymForKey(parsed.key)
    if (!keysym) return null
    const modifiers = []
    for (const mod of parsed.modifiers) {
      const mapped = X11_MODIFIER_MAP[mod]
      if (!mapped) return null
      modifiers.push(mapped)
    }
    return {
      platform: 'linux',
      accelerator: normalizeAccelerator(accelerator),
      resolved,
      key: parsed.key,
      keysym,
      escapeKeysym: X11_KEYSYMS.Escape,
      modifiers,
    }
  }

  return null
}

function isSystemReserved(resolvedParsed, platform) {
  const { modifiers, key } = resolvedParsed
  const modSet = new Set(modifiers)
  const count = modifiers.length
  const hasCmd = modSet.has('Command')
  const hasCtrl = modSet.has('Control')
  const hasAlt = modSet.has('Alt')
  const hasShift = modSet.has('Shift')

  // Cmd/Ctrl + C/V/X/Z/A/Q/W/S/Tab (clipboard, undo, select all, quit, close, save, tab switch)
  if (count === 1 && (hasCmd || hasCtrl) && SYSTEM_RESERVED_PRIMARY_KEYS.has(key)) {
    return true
  }
  // Redo: Cmd/Ctrl + Shift + Z, Ctrl + Y
  if (count === 2 && (hasCmd || hasCtrl) && hasShift && key === 'Z') return true
  if (count === 1 && hasCtrl && key === 'Y') return true
  // Window / app switching & close
  if (count === 1 && hasAlt && (key === 'Tab' || key === 'F4')) return true
  // macOS Spotlight, Hide, Minimize
  if (count === 1 && hasCmd && (key === 'Space' || key === 'H' || key === 'M')) return true
  // Windows SAS, IME switch, window system menu
  if (count === 2 && hasCtrl && hasAlt && key === 'Delete') return true
  if (platform === 'win32' && count === 1 && hasCtrl && key === 'Space') return true
  if (platform === 'win32' && count === 1 && hasAlt && key === 'Space') return true
  return false
}

export function validateShortcut(
  accelerator,
  { platform = 'darwin', slot = 'globalPtt', allowEmpty = false } = {},
) {
  if (typeof accelerator !== 'string' || !accelerator.trim()) {
    if (allowEmpty) return { ok: true, normalized: '', resolved: '' }
    return {
      ok: false,
      normalized: '',
      resolved: '',
      reason: 'empty',
      message: '请按下有效的快捷键组合',
    }
  }

  const parsed = parseAccelerator(accelerator)
  if (!parsed) {
    return {
      ok: false,
      normalized: '',
      resolved: '',
      reason: 'invalid',
      message: '不支持的快捷键格式',
    }
  }
  if (!parsed.key) {
    return {
      ok: false,
      normalized: '',
      resolved: '',
      reason: 'modifier-only',
      message: '不能仅使用修饰键，请再按一个主键',
    }
  }

  const normalized = parsed.normalized
  const resolved = resolveAccelerator(normalized, platform)
  const resolvedParsed = parseAccelerator(resolved)
  const isFunctionKey = FUNCTION_KEY_RE.test(parsed.key)

  // Block single unmodified keys (A-Z, 0-9, Enter, Backspace, Tab, Space, Escape, etc.).
  if (resolvedParsed.modifiers.length === 0 && !isFunctionKey) {
    return {
      ok: false,
      normalized,
      resolved,
      reason: 'bare-key',
      message: '禁止将单个按键设为全局快捷键，请至少搭配 Alt、Ctrl 或 Cmd',
    }
  }

  // Physical Escape is reserved across all native key-state readers as fail-closed cancel.
  if (parsed.key === 'Escape') {
    return {
      ok: false,
      normalized,
      resolved,
      reason: 'system-reserved',
      message: '该组合为系统或剪贴板保留快捷键，不能设为全局快捷键',
    }
  }

  // Block Shift-only + typing/control keys so normal uppercase typing is never hijacked.
  if (
    resolvedParsed.modifiers.length === 1 &&
    resolvedParsed.modifiers[0] === 'Shift' &&
    !isFunctionKey
  ) {
    return {
      ok: false,
      normalized,
      resolved,
      reason: 'shift-only',
      message: '仅使用 Shift 组合会干扰正常打字，请搭配 Alt、Ctrl 或 Cmd',
    }
  }

  if (isSystemReserved(resolvedParsed, platform)) {
    return {
      ok: false,
      normalized,
      resolved,
      reason: 'system-reserved',
      message: '该组合为系统或剪贴板保留快捷键，不能设为全局快捷键',
    }
  }

  // Global PTT requires physical key-state mapping on the current platform.
  if (slot === 'globalPtt' && ['darwin', 'win32', 'linux'].includes(platform)) {
    if (!acceleratorToPhysicalKeys(normalized, platform)) {
      return {
        ok: false,
        normalized,
        resolved,
        reason: 'unmappable-key',
        message: '当前平台无法检测该按键的物理松开状态，请换用其他按键组合',
      }
    }
  }

  return { ok: true, normalized, resolved }
}

export function validateShortcutMap(
  shortcuts,
  {
    platform = 'darwin',
    activeSlots = VISIBLE_SHORTCUT_SLOTS,
    globalPttEnabled = true,
    reservedExternal = [],
    allowEmptySlots = [],
  } = {},
) {
  const input = shortcuts && typeof shortcuts === 'object' ? shortcuts : {}
  const allowEmptySet = new Set(allowEmptySlots)
  const normalized = {}
  const resolvedBySlot = {}
  const errors = {}
  const conflicts = {}

  for (const slot of activeSlots) {
    const res = validateShortcut(input[slot] ?? '', {
      platform,
      slot,
      allowEmpty: allowEmptySet.has(slot),
    })
    normalized[slot] = res.normalized
    if (!res.ok) {
      errors[slot] = { reason: res.reason, message: res.message }
    } else if (res.resolved && (slot !== 'globalPtt' || globalPttEnabled)) {
      resolvedBySlot[slot] = res.resolved
    }
  }

  // Internal pairwise conflict detection across active slots.
  const byResolved = new Map()
  for (const slot of activeSlots) {
    const resolved = resolvedBySlot[slot]
    if (!resolved) continue
    const existing = byResolved.get(resolved)
    if (existing) {
      existing.push(slot)
    } else {
      byResolved.set(resolved, [slot])
    }
  }
  for (const slots of byResolved.values()) {
    if (slots.length > 1) {
      for (const slot of slots) {
        const others = slots.filter((s) => s !== slot)
        conflicts[slot] = others
        if (!errors[slot]) {
          errors[slot] = {
            reason: 'internal-conflict',
            message: '与其他快捷操作快捷键冲突，请选择不同按键组合',
            conflictsWith: others,
          }
        }
      }
    }
  }

  // Optional external conflict check (e.g., against show/hide window toggle shortcut).
  const externalResolved = new Set(
    (Array.isArray(reservedExternal) ? reservedExternal : [])
      .map((item) => resolveAccelerator(item, platform))
      .filter(Boolean),
  )
  for (const slot of activeSlots) {
    const resolved = resolvedBySlot[slot]
    if (resolved && externalResolved.has(resolved) && !errors[slot]) {
      conflicts[slot] = [...(conflicts[slot] || []), 'toggle']
      errors[slot] = {
        reason: 'external-conflict',
        message: '与面板唤出快捷键冲突，请选择其他按键组合',
        conflictsWith: ['toggle'],
      }
    }
  }

  return {
    ok: Object.keys(errors).length === 0,
    normalized,
    errors,
    conflicts,
  }
}

export function normalizeShortcutConfig(
  raw,
  { platform = 'darwin', activeSlots = VISIBLE_SHORTCUT_SLOTS } = {},
) {
  const defaults = defaultShortcuts(platform)
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawMap =
    input.shortcuts && typeof input.shortcuts === 'object' && !Array.isArray(input.shortcuts)
      ? input.shortcuts
      : input
  const merged = {}
  for (const slot of SHORTCUT_SLOTS) {
    const candidate = typeof rawMap[slot] === 'string' ? rawMap[slot] : defaults[slot]
    const check = validateShortcut(candidate, { platform, slot })
    merged[slot] = check.ok ? check.normalized : defaults[slot]
  }
  // Ensure persisted config never retains internal conflicts across active slots,
  // including secondary conflicts introduced when resetting a colliding slot to its default.
  const slots = Array.isArray(activeSlots) ? activeSlots : VISIBLE_SHORTCUT_SLOTS
  const globalPttEnabled = input.globalPttEnabled === true
  for (let pass = 0; pass < slots.length; pass++) {
    const mapCheck = validateShortcutMap(merged, { platform, activeSlots: slots, globalPttEnabled })
    if (mapCheck.ok) break
    let changed = false
    for (const slot of Object.keys(mapCheck.errors)) {
      if (Object.hasOwn(defaults, slot) && merged[slot] !== defaults[slot]) {
        merged[slot] = defaults[slot]
        changed = true
      }
    }
    if (!changed) break
  }
  return {
    globalPttEnabled,
    shortcuts: merged,
  }
}

export function isModifierToken(token) {
  return typeof token === 'string' && MODIFIER_SET.has(MODIFIER_ALIASES[token.toLowerCase()] ?? token)
}
