import test from 'node:test'
import assert from 'node:assert/strict'
import { createMacPermissionRequest } from '../desktop/mac-permissions.mjs'

function harness(overrides = {}) {
  const calls = []
  const state = {
    accessibility: false,
    screen: 'not-determined',
    microphone: 'not-determined',
    available: true,
    bundle: '/Applications/Open Skydive.app',
    bundleId: 'org.valenteam.open-skydive',
    dialogResponse: 1,
    ...overrides,
  }
  const systemPreferences = {
    isTrustedAccessibilityClient(prompt) {
      if (prompt) calls.push(['accessibility', true])
      return state.accessibility
    },
    getMediaAccessStatus(kind) {
      return state[kind]
    },
    async askForMediaAccess(kind) {
      calls.push(['microphone', kind])
      return true
    },
  }
  const dialog = {
    async showMessageBox(win, options) {
      calls.push(['dialog', options.message])
      if (state.onDialog) state.onDialog(state)
      return { response: state.dialogResponse }
    },
  }
  const run = async (cmd, args) => {
    calls.push(['run', cmd, args])
    if (cmd === '/usr/bin/plutil') return { stdout: state.bundleId + '\n' }
    return { stdout: '' }
  }
  const request = createMacPermissionRequest({
    systemPreferences,
    dialog,
    win: {},
    bundle: state.bundle,
    available: () => state.available,
    screen: () => {
      calls.push(['screen'])
      return false
    },
    run,
  })
  return { calls, state, request }
}

test('mac permission request invokes only the requested system API and skips unknown, unavailable, or granted kinds', async () => {
  const { calls, state, request } = harness()
  assert.equal(await request('accessibility', false, 'zh'), true)
  assert.equal(await request('screen', false, 'en'), true)
  assert.equal(await request('microphone', false, 'es'), true)
  assert.equal(await request('camera', false, 'en'), false)
  assert.equal(await request('toString', false, 'en'), false)
  state.accessibility = true
  assert.equal(await request('accessibility', false, 'en'), false)
  state.available = false
  assert.equal(await request('screen', false, 'en'), false)
  assert.deepEqual(calls, [
    ['accessibility', true],
    ['screen'],
    ['microphone', 'microphone'],
  ])
})

test('mac permission reset confirms, checks bundle ID, resets only the selected TCC service, and re-requests', async () => {
  const { calls, request } = harness()
  assert.equal(await request('screen', true, 'zh'), true)
  assert.deepEqual(calls, [
    ['dialog', '重新授权「屏幕录制」？'],
    ['run', '/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '/Applications/Open Skydive.app/Contents/Info.plist']],
    ['run', '/usr/bin/tccutil', ['reset', 'ScreenCapture', 'org.valenteam.open-skydive']],
    ['screen'],
  ])
})

test('mac permission reset aborts without calling tccutil when bundle is missing, canceled, mismatched, or granted during dialog', async () => {
  const noBundle = harness({ bundle: null })
  assert.equal(await noBundle.request('accessibility', true, 'en'), false)
  assert.deepEqual(noBundle.calls, [])

  const canceled = harness({ dialogResponse: 0 })
  assert.equal(await canceled.request('microphone', true, 'en'), false)
  assert.equal(canceled.calls.length, 1)

  const wrongId = harness({ bundleId: 'com.example.other' })
  assert.equal(await wrongId.request('screen', true, 'en'), false)
  assert.equal(wrongId.calls.some(([op, cmd]) => op === 'run' && cmd === '/usr/bin/tccutil'), false)

  const grantedDuringDialog = harness({
    onDialog: (s) => { s.screen = 'granted' },
  })
  assert.equal(await grantedDuringDialog.request('screen', true, 'en'), false)
  assert.equal(grantedDuringDialog.calls.some(([op, cmd]) => op === 'run' && cmd === '/usr/bin/tccutil'), false)
})

test('mac permission request blocks concurrent overlapping requests', async () => {
  let release
  const calls = []
  const request = createMacPermissionRequest({
    systemPreferences: {
      isTrustedAccessibilityClient: () => false,
      getMediaAccessStatus: () => 'not-determined',
      askForMediaAccess: () => new Promise((resolve) => {
        calls.push('mic-start')
        release = () => resolve(true)
      }),
    },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    win: {},
    bundle: '/Applications/Open Skydive.app',
    available: () => true,
    screen: () => calls.push('screen'),
    run: async () => ({ stdout: '' }),
  })
  const first = request('microphone', false, 'en')
  assert.equal(await request('screen', false, 'en'), false)
  release()
  assert.equal(await first, true)
  assert.deepEqual(calls, ['mic-start'])
})
