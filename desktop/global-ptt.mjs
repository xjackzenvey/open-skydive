// Cross-platform Global Push-to-Talk (Global PTT) engine and custom shortcut
// lifecycle manager for the Electron main process.
// Never registers a persistent global keyboard hook: physical key-state polling
// runs ONLY while a Global PTT hold is active, and fails closed on any error.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  SHORTCUT_SLOTS,
  VISIBLE_SHORTCUT_SLOTS,
  acceleratorToPhysicalKeys,
  defaultShortcutConfig,
  defaultShortcuts,
  normalizeShortcutConfig,
  resolveAccelerator,
  validateShortcutMap,
} from '../src/shortcuts.mjs'
import { createMacKeyStateReader } from './macos.mjs'
import { createWindowsKeyStateReader } from './windows.mjs'
import { createX11KeyStateReader } from './x11.mjs'
import { shortcutCandidates } from './window-policy.mjs'
import { isWaylandSession } from './wayland.mjs'

export const DEFAULT_POLL_INTERVAL_MS = 15
export const MAX_GLOBAL_PTT_HOLD_MS = 60_000

const SHORTCUTS_FILE = 'shortcuts.json'

export function detectGlobalPttCapability({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    return {
      supported: true,
      degraded: false,
      backend: 'macos-hid',
      reason: 'ready',
      fallbackModes: ['ptt', 'toggle'],
    }
  }
  if (platform === 'win32') {
    return {
      supported: true,
      degraded: false,
      backend: 'win32-async-key-state',
      reason: 'ready',
      fallbackModes: ['ptt', 'toggle'],
    }
  }
  if (platform === 'linux') {
    if (isWaylandSession(env)) {
      return {
        supported: false,
        degraded: true,
        backend: 'wayland-degraded',
        reason: 'wayland-no-key-state',
        fallbackModes: ['ptt', 'toggle'],
      }
    }
    if (!env?.DISPLAY) {
      return {
        supported: false,
        degraded: true,
        backend: 'none',
        reason: 'no-display',
        fallbackModes: ['ptt', 'toggle'],
      }
    }
    return {
      supported: true,
      degraded: false,
      backend: 'x11-keymap',
      reason: 'ready',
      fallbackModes: ['ptt', 'toggle'],
    }
  }
  return {
    supported: false,
    degraded: true,
    backend: 'none',
    reason: 'unsupported-platform',
    fallbackModes: ['ptt', 'toggle'],
  }
}

export function createPlatformKeyStateReader({ platform = process.platform, env = process.env } = {}) {
  const cap = detectGlobalPttCapability({ platform, env })
  if (!cap.supported) {
    throw Error('当前会话不支持全局按键物理状态检测：' + cap.reason)
  }
  if (platform === 'darwin') return createMacKeyStateReader()
  if (platform === 'win32') return createWindowsKeyStateReader()
  if (platform === 'linux') return createX11KeyStateReader()
  throw Error('不支持的平台')
}

export function loadShortcutPreferences(
  directory,
  { platform = process.platform, activeSlots = VISIBLE_SHORTCUT_SLOTS } = {},
) {
  if (!directory) return defaultShortcutConfig(platform)
  try {
    const raw = JSON.parse(readFileSync(join(directory, SHORTCUTS_FILE), 'utf8'))
    return normalizeShortcutConfig(raw, { platform, activeSlots })
  } catch {
    return defaultShortcutConfig(platform)
  }
}

export function saveShortcutPreferences(
  directory,
  prefs,
  { platform = process.platform, activeSlots = VISIBLE_SHORTCUT_SLOTS } = {},
) {
  if (!directory) return false
  const normalized = normalizeShortcutConfig(prefs, { platform, activeSlots })
  const target = join(directory, SHORTCUTS_FILE)
  const temp = join(directory, '.shortcuts-' + randomUUID() + '.tmp')
  const payload = JSON.stringify(
    {
      version: 1,
      globalPttEnabled: normalized.globalPttEnabled === true,
      shortcuts: normalized.shortcuts,
    },
    null,
    2,
  )
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(temp, payload + '\n', { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, target)
    return true
  } catch {
    try {
      unlinkSync(temp)
    } catch {}
    return false
  }
}

export function createGlobalPttController({
  platform = process.platform,
  env = process.env,
  accelerator = defaultShortcuts(platform).globalPtt,
  enabled = false,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxHoldMs = MAX_GLOBAL_PTT_HOLD_MS,
  createReader = () => createPlatformKeyStateReader({ platform, env }),
  isScreenLocked = null,
  isCaptureBlocked = null,
  hasVoicePack = () => true,
  isRealtimeActive = () => false,
  onStart,
  onCommit,
  onCancel,
  onBlocked,
  onStateChange,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let state = 'idle' // 'idle' | 'starting' | 'holding' | 'committing'
  let generation = 0
  let sequence = 0
  let activePttId = null
  let pollTimer = null
  let holdWatchdog = null
  let reader = null
  let isEnabled = enabled === true
  let currentAccelerator = ''
  let descriptor = null

  function setAccelerator(next) {
    const mapped = typeof next === 'string' && next.trim() ? acceleratorToPhysicalKeys(next, platform) : null
    currentAccelerator = mapped ? mapped.accelerator : ''
    descriptor = mapped
    return Boolean(mapped)
  }
  setAccelerator(accelerator)

  function clearTimers() {
    if (pollTimer != null) {
      clearTimer(pollTimer)
      pollTimer = null
    }
    if (holdWatchdog != null) {
      clearTimer(holdWatchdog)
      holdWatchdog = null
    }
  }

  function closeReader() {
    const activeReader = reader
    reader = null
    if (activeReader) {
      try {
        activeReader.close?.()
      } catch {}
    }
  }

  function emitState(next, detail = {}) {
    state = next
    onStateChange?.({
      state,
      pttId: activePttId,
      accelerator: currentAccelerator,
      ...detail,
    })
  }

  function checkLockedFailClosed() {
    if (typeof isScreenLocked !== 'function') return { locked: false, error: false }
    try {
      return { locked: Boolean(isScreenLocked()), error: false }
    } catch {
      return { locked: false, error: true }
    }
  }

  function armWatchdog(gen) {
    if (holdWatchdog != null) {
      clearTimer(holdWatchdog)
      holdWatchdog = null
    }
    if (!Number.isFinite(maxHoldMs) || maxHoldMs <= 0) return
    holdWatchdog = setTimer(() => {
      if (gen === generation && (state === 'starting' || state === 'holding')) {
        void cancel('max-hold-timeout')
      }
    }, maxHoldMs)
    holdWatchdog?.unref?.()
  }

  function schedulePoll(gen) {
    if (gen !== generation || (state !== 'starting' && state !== 'holding')) return
    pollTimer = setTimer(() => {
      pollTimer = null
      pollOnce(gen)
    }, pollIntervalMs)
    pollTimer?.unref?.()
  }

  function pollOnce(gen) {
    if (gen !== generation || (state !== 'starting' && state !== 'holding')) return
    const lock = checkLockedFailClosed()
    if (lock.error) {
      void cancel('key-state-error')
      return
    }
    if (lock.locked) {
      void cancel('screen-locked')
      return
    }
    if (!reader || !descriptor) {
      void cancel('key-state-error')
      return
    }
    let sample
    try {
      sample = reader.checkChord(descriptor, { skipLockCheck: typeof isScreenLocked === 'function' })
    } catch {
      void cancel('key-state-error')
      return
    }
    if (gen !== generation) return
    if (!sample || typeof sample !== 'object') {
      void cancel('key-state-error')
      return
    }
    if (sample.locked) {
      void cancel('screen-locked')
      return
    }
    if (sample.escaped) {
      void cancel('escape')
      return
    }
    if (!sample.held) {
      if (state === 'starting') {
        void cancel('released-before-ready')
      } else if (state === 'holding') {
        void commit()
      }
      return
    }
    schedulePoll(gen)
  }

  async function trigger() {
    // Key-repeat idempotency: repeated globalShortcut callbacks while held MUST be ignored.
    if (state !== 'idle') {
      return { started: false, reason: 'already-active', pttId: activePttId }
    }
    const cap = detectGlobalPttCapability({ platform, env })
    if (!cap.supported) {
      onBlocked?.(cap.reason, cap)
      return { started: false, reason: cap.reason }
    }
    if (!isEnabled || !descriptor) {
      return { started: false, reason: 'disabled' }
    }
    if (isCaptureBlocked?.()) {
      onBlocked?.('capture-blocked')
      return { started: false, reason: 'capture-blocked' }
    }
    const lock = checkLockedFailClosed()
    if (lock.error) {
      onBlocked?.('key-state-error')
      return { started: false, reason: 'key-state-error' }
    }
    if (lock.locked) {
      onBlocked?.('screen-locked')
      return { started: false, reason: 'screen-locked' }
    }
    if (isRealtimeActive?.()) {
      onBlocked?.('realtime-active')
      return { started: false, reason: 'realtime-active' }
    }
    if (!hasVoicePack?.()) {
      onBlocked?.('voice-pack-missing')
      return { started: false, reason: 'voice-pack-missing' }
    }

    let nextReader
    try {
      nextReader = createReader()
    } catch {
      onBlocked?.('key-state-error')
      return { started: false, reason: 'key-state-error' }
    }

    const gen = ++generation
    const pttId = 'global-ptt-' + ++sequence
    reader = nextReader
    activePttId = pttId
    emitState('starting', { reason: 'triggered' })
    armWatchdog(gen)
    schedulePoll(gen)

    try {
      const started = await onStart?.(pttId, { accelerator: currentAccelerator })
      if (gen !== generation) {
        if (started !== false) {
          await Promise.resolve(onCancel?.('aborted-after-start', pttId)).catch(() => {})
        }
        return { started: false, reason: 'cancelled-during-start', pttId }
      }
      if (started === false) {
        generation++
        clearTimers()
        closeReader()
        activePttId = null
        emitState('idle', { reason: 'start-rejected' })
        return { started: false, reason: 'start-rejected' }
      }
      emitState('holding', { reason: 'ready' })
      return { started: true, pttId }
    } catch (error) {
      if (gen === generation) {
        generation++
        clearTimers()
        closeReader()
        activePttId = null
        emitState('idle', { reason: 'start-error', error })
        await Promise.resolve(onCancel?.('start-error', pttId)).catch(() => {})
      }
      return { started: false, reason: 'start-error', error }
    }
  }

  async function commit() {
    if (state !== 'holding') return { committed: false, reason: state }
    const gen = generation
    const pttId = activePttId
    clearTimers()
    closeReader()
    emitState('committing', { reason: 'key-released' })
    try {
      const result = await onCommit?.(pttId)
      return result ?? { committed: true }
    } finally {
      if (gen === generation) {
        activePttId = null
        emitState('idle', { reason: 'committed' })
      }
    }
  }

  async function cancel(reason = 'cancelled', expectedId = activePttId) {
    if (state === 'idle' || expectedId !== activePttId) return false
    const pttId = activePttId
    generation++
    clearTimers()
    closeReader()
    activePttId = null
    emitState('idle', { reason })
    await Promise.resolve(onCancel?.(reason, pttId)).catch(() => {})
    return true
  }

  function setEnabled(next) {
    isEnabled = next === true
    if (!isEnabled && state !== 'idle') {
      void cancel('disabled')
    }
  }

  function capability() {
    const cap = detectGlobalPttCapability({ platform, env })
    return {
      ...cap,
      enabled: cap.supported && isEnabled,
      accelerator: currentAccelerator,
      active: state !== 'idle',
      state,
    }
  }

  return {
    trigger,
    commit,
    cancel,
    handleSystemEvent: (reason) => cancel(reason),
    setAccelerator,
    setEnabled,
    capability,
    state: () => state,
    isActive: () => state !== 'idle',
    activeId: () => activePttId,
    isPolling: () => pollTimer !== null,
    dispose: () => cancel('dispose'),
  }
}

export function createShortcutManager({
  globalShortcut,
  platform = process.platform,
  env = process.env,
  directory = null,
  reservedExternal = () => [],
  controlNumbersEnabled = () => false,
  handlers = {},
  onChange,
} = {}) {
  function activeSlots() {
    return controlNumbersEnabled() ? [...SHORTCUT_SLOTS] : [...VISIBLE_SHORTCUT_SLOTS]
  }

  const cap = detectGlobalPttCapability({ platform, env })
  let prefs = loadShortcutPreferences(directory, { platform, activeSlots: activeSlots() })
  if (!cap.supported) prefs.globalPttEnabled = false

  const registeredBySlot = {
    globalPtt: '',
    voiceToggle: '',
    emergencyStop: '',
    controlNumbers: '',
  }
  const osConflicts = {
    globalPtt: false,
    voiceToggle: false,
    emergencyStop: false,
    controlNumbers: false,
  }
  let saveError = ''
  let suspended = false

  function unregisterAllCustom() {
    for (const slot of SHORTCUT_SLOTS) {
      const prev = registeredBySlot[slot]
      registeredBySlot[slot] = ''
      osConflicts[slot] = false
      if (prev && typeof globalShortcut?.unregister === 'function') {
        try {
          globalShortcut.unregister(prev)
        } catch {}
      }
    }
  }

  function tryRegister(accelerator, handler) {
    if (!accelerator || typeof globalShortcut?.register !== 'function' || typeof handler !== 'function') {
      return false
    }
    try {
      return globalShortcut.register(accelerator, handler) === true
    } catch {
      return false
    }
  }

  function applyRegistrations() {
    unregisterAllCustom()
    if (suspended) return
    const externalResolved = new Set(
      (typeof reservedExternal === 'function' ? reservedExternal() : reservedExternal || [])
        .map((item) => resolveAccelerator(item, platform))
        .filter(Boolean),
    )

    const registerSlot = (slot, enabled = true) => {
      if (!enabled) return
      const accel = prefs.shortcuts[slot]
      const handler = handlers[slot]
      if (!accel || typeof handler !== 'function') return
      const candidates =
        slot === 'voiceToggle' && accel === defaultShortcuts(platform).voiceToggle
          ? shortcutCandidates(platform).voice
          : [accel]
      for (const candidate of candidates) {
        if (externalResolved.has(resolveAccelerator(candidate, platform))) continue
        if (tryRegister(candidate, handler)) {
          registeredBySlot[slot] = candidate
          return
        }
      }
      osConflicts[slot] = true
    }

    registerSlot('globalPtt', cap.supported && prefs.globalPttEnabled === true)
    registerSlot('emergencyStop', true)
    registerSlot('controlNumbers', controlNumbersEnabled() === true)
    // A default voice fallback must never take an explicitly bound key.
    registerSlot('voiceToggle')
  }

  function status() {
    return {
      globalPttEnabled: cap.supported && prefs.globalPttEnabled === true,
      values: { ...prefs.shortcuts },
      defaults: defaultShortcuts(platform),
      registered: { ...registeredBySlot },
      conflicts: { ...osConflicts },
      visibleSlots: activeSlots(),
      controlNumbersSupported: controlNumbersEnabled() === true,
      globalPttSupported: cap.supported,
      globalPttDegraded: cap.degraded,
      globalPttReason: cap.reason,
      ...(saveError ? { saveError } : {}),
    }
  }

  applyRegistrations()

  function update(patch = {}) {
    const nextEnabled =
      typeof patch.globalPttEnabled === 'boolean'
        ? cap.supported && patch.globalPttEnabled
        : prefs.globalPttEnabled
    const nextShortcuts = {
      ...prefs.shortcuts,
      ...(patch.shortcuts && typeof patch.shortcuts === 'object' ? patch.shortcuts : {}),
    }
    const ext = typeof reservedExternal === 'function' ? reservedExternal() : reservedExternal || []
    const check = validateShortcutMap(nextShortcuts, {
      platform,
      activeSlots: activeSlots(),
      globalPttEnabled: nextEnabled || patch.shortcuts?.globalPtt !== undefined,
      reservedExternal: ext,
    })
    if (!check.ok) {
      return {
        ok: false,
        errors: check.errors,
        conflicts: check.conflicts,
        status: status(),
      }
    }

    const merged = { ...prefs.shortcuts }
    for (const slot of activeSlots()) {
      merged[slot] = check.normalized[slot]
    }
    prefs = {
      globalPttEnabled: nextEnabled,
      shortcuts: merged,
    }
    suspended = false
    applyRegistrations()
    if (directory) {
      saveError = saveShortcutPreferences(directory, prefs, { platform, activeSlots: activeSlots() })
        ? ''
        : '快捷键设置未能保存到磁盘，重启后可能恢复默认值'
    }
    const nextStatus = status()
    onChange?.(nextStatus)
    return {
      ok: true,
      errors: {},
      conflicts: {},
      status: nextStatus,
    }
  }

  function reset() {
    const defaults = defaultShortcutConfig(platform)
    prefs = {
      globalPttEnabled: false,
      shortcuts: defaults.shortcuts,
    }
    suspended = false
    applyRegistrations()
    if (directory) {
      saveError = saveShortcutPreferences(directory, prefs, { platform, activeSlots: activeSlots() })
        ? ''
        : '快捷键设置未能保存到磁盘，重启后可能恢复默认值'
    }
    const nextStatus = status()
    onChange?.(nextStatus)
    return {
      ok: true,
      errors: {},
      conflicts: {},
      status: nextStatus,
    }
  }

  function setSuspended(next) {
    const want = next === true
    if (suspended === want) return suspended
    suspended = want
    if (suspended) unregisterAllCustom()
    else applyRegistrations()
    return suspended
  }

  return {
    status,
    update,
    reset,
    setSuspended,
    isSuspended: () => suspended,
    unregisterAll: unregisterAllCustom,
    reapply: applyRegistrations,
  }
}
