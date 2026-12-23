const CG_DOCK_WINDOW_LEVEL_KEY = 7
const CG_CURSOR_WINDOW_LEVEL_KEY = 19
export const CG_DOCK_WINDOW_LEVEL = 20
export const CG_CURSOR_WINDOW_LEVEL = 2147483630

export function macWindowLevels(cg) {
  try {
    const levelForKey = cg.func('int32_t CGWindowLevelForKey(int32_t)')
    return {
      dockLevel: levelForKey(CG_DOCK_WINDOW_LEVEL_KEY),
      cursorLevel: levelForKey(CG_CURSOR_WINDOW_LEVEL_KEY),
    }
  } catch {
    return { dockLevel: CG_DOCK_WINDOW_LEVEL, cursorLevel: CG_CURSOR_WINDOW_LEVEL }
  }
}

// AX and the desktop trial must agree on which overlays cannot cover a target.
export function classifyMacSystemWindow({
  layer,
  owner,
  bundleId,
  dockLevel = CG_DOCK_WINDOW_LEVEL,
  cursorLevel = CG_CURSOR_WINDOW_LEVEL,
}) {
  // Dock's owner name is localized. Only fall back to it when the bundle is unavailable.
  const dockBackdrop = layer === dockLevel && (bundleId ? bundleId === 'com.apple.dock' : owner === 'Dock')
  // Window Server has no app bundle. A missing bundle alone also matches unrelated windows.
  const cursorWindow = layer === cursorLevel && !bundleId && owner === 'Window Server'
  return { dockBackdrop, cursorWindow }
}

export function sameWindowUrl(actual, expected, platform = process.platform) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false
  if (actual === expected) return true
  if (platform !== 'win32') return false
  try {
    const a = new URL(actual)
    const b = new URL(expected)
    if (a.protocol !== 'file:' || b.protocol !== 'file:') return false
    if (a.host !== b.host || a.search !== b.search || a.hash !== b.hash) return false
    return a.pathname.toLowerCase() === b.pathname.toLowerCase()
  } catch {
    return false
  }
}

export function shortcutCandidates(platform = process.platform) {
  if (platform === 'win32') {
    // Avoid hijacking Windows CJK IME switching (Control+Space) and the window
    // system menu / launchers (Alt+Space).
    return {
      toggle: ['Control+Shift+Space', 'Control+Alt+Space'],
      voice: ['Alt+Shift+Space', 'Control+Alt+V'],
    }
  }
  return {
    toggle: ['Control+Space', 'Control+Shift+Space'],
    voice: ['Alt+Space', 'Alt+Shift+Space'],
  }
}

// Guide-only drivers never poll the keyboard. Own Escape only while guiding
// and never unregister an accelerator another feature already owns.
export function createGuideEscape(globalShortcut, escape) {
  let registered = false
  return (active) => {
    if (!active && registered) {
      registered = false
      globalShortcut.unregister('Escape')
    } else if (active && !registered) {
      try {
        registered = globalShortcut.register('Escape', () => {
          if (registered) escape()
        })
      } catch {
        // Some desktops do not allow a global unmodified key.
        return false
      }
    }
    return registered
  }
}

export function registerShortcuts(globalShortcut, platform = process.platform, handlers = {}) {
  const candidates = shortcutCandidates(platform)
  const result = {
    toggle: '',
    voice: '',
    conflicts: { toggle: false, voice: false },
    attempted: { toggle: [...candidates.toggle], voice: [...candidates.voice] },
  }
  const tryRegister = (key, handler) => {
    if (typeof globalShortcut?.register !== 'function' || typeof handler !== 'function') return false
    try {
      return globalShortcut.register(key, handler) === true
    } catch {
      return false
    }
  }
  if (handlers.toggle) {
    for (const key of candidates.toggle) {
      if (tryRegister(key, handlers.toggle)) {
        result.toggle = key
        break
      }
    }
    result.conflicts.toggle = !result.toggle
  }
  if (handlers.voice) {
    for (const key of candidates.voice) {
      if (tryRegister(key, handlers.voice)) {
        result.voice = key
        break
      }
    }
    result.conflicts.voice = !result.voice
  }
  return result
}

export function shouldMinimizeOnClose(platform, shortcut, voiceShortcut, trayEnabled = false) {
  if (trayEnabled) return false
  return platform !== 'darwin' && !shortcut && !voiceShortcut
}

// An app started while locked may only see "idle" and miss the lock event.
export function assertScreenUnlocked(powerMonitor, nativeLocked) {
  let locked
  try {
    locked = powerMonitor?.getSystemIdleState(1) === 'locked' || nativeLocked?.()
  } catch {
    throw Error('无法确认屏幕状态，已暂停桌面控制')
  }
  if (locked) throw Error('屏幕已锁定，请解锁后再开启桌面控制')
}

// On macOS, calling setResizable(false) on a frameless BrowserWindow causes
// AppKit to expand the window upward by 32 px on the first ScreenCaptureKit
// desktopCapturer.getSources() call, breaking panel-stability checks in AX
// capture and Local AX workflow replay. Lock the exact dimensions via min/max
// bounds on darwin instead, while preserving setResizable() on other platforms.
export function applyPanelBounds(win, bounds, { platform = process.platform, initial = false } = {}) {
  const { width, height } = bounds
  if (platform === 'darwin') {
    win.setMinimumSize(1, 1)
    win.setMaximumSize?.(0, 0)
    win.setBounds(bounds)
    win.setMinimumSize(width, height)
    win.setMaximumSize?.(width, height)
    return
  }
  if (initial) {
    win.setMinimumSize(300, 60)
    win.setResizable(false)
  }
  win.setBounds(bounds)
}

export function applyStudioBounds(win, bounds, minSize, platform = process.platform) {
  if (platform === 'darwin') {
    win.setMaximumSize?.(0, 0)
    win.setMinimumSize(minSize.width, minSize.height)
    win.setBounds(bounds)
    return
  }
  win.setResizable(true)
  win.setMinimumSize(minSize.width, minSize.height)
  win.setBounds(bounds)
}
