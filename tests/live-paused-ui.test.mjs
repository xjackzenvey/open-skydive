import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { applyPausedChoice, formatLiveState, sanitizeLivePaused } from '../src/live-paused.mjs'

function extractUiHelpers() {
  const src = readFileSync(new URL('../ui/app.mjs', import.meta.url), 'utf8')
  const startIdx = src.indexOf('function isLivePaused(')
  const endIdx = src.indexOf('function refreshTray(', startIdx)
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'Live paused UI helpers must exist in ui/app.mjs')
  return src.slice(startIdx, endIdx)
}

async function loadLanguage(searchLang) {
  const prev = {
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  const restore = (name, desc) => {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete globalThis[name]
  }
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '?lang=' + searchLang } })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: searchLang } })
    return await import(`../ui/language.mjs?live-paused=${searchLang}-${Math.random()}`)
  } finally {
    restore('location', prev.location)
    restore('localStorage', prev.localStorage)
    restore('navigator', prev.navigator)
  }
}

function makeEl(id, hidden = true) {
  return {
    id,
    hidden,
    textContent: '',
    title: '',
    value: '',
    dataset: {},
    focused: false,
    focus() {
      this.focused = true
    },
    setSelectionRange() {},
  }
}

function createMockUiHarness(tFn) {
  const els = new Map([
    ['feedback', makeEl('feedback', true)],
    ['status', makeEl('status', false)],
    ['dismiss', makeEl('dismiss', false)],
    ['review', makeEl('review', true)],
    ['backgroundResultCard', makeEl('backgroundResultCard', true)],
    ['wfDisambig', makeEl('wfDisambig', true)],
    ['activity', makeEl('activity', true)],
    ['livePaused', makeEl('livePaused', true)],
    ['livePausedTitle', makeEl('livePausedTitle', false)],
    ['livePausedBadge', makeEl('livePausedBadge', true)],
    ['livePausedDetail', makeEl('livePausedDetail', true)],
    ['livePausedWarning', makeEl('livePausedWarning', true)],
    ['livePausedChoiceHint', makeEl('livePausedChoiceHint', true)],
    ['liveContinue', makeEl('liveContinue', false)],
    ['liveRevise', makeEl('liveRevise', false)],
    ['liveStopPaused', makeEl('liveStopPaused', false)],
  ])
  const $ = (id) => els.get(id) || null
  let liveState = { provider: null, state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false, paused: null }
  let phase = 'idle'
  let hideTimer = null
  let refreshCount = 0
  const snippet = extractUiHelpers()
  const factory = new Function(
    'deps',
    `
    let { liveState, phase, hideTimer } = deps
    const { $, t, refresh, clearTimeout, sanitizeLivePaused, pick } = deps
    ${snippet}
    return {
      setLiveState(next) { liveState = next ? { ...next, paused: sanitizeLivePaused(next.paused) } : { provider: null, state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false, paused: null } },
      setPhase(next) { phase = next },
      isLivePaused,
      sanitizeLivePaused,
      renderLivePaused,
    }
    `,
  )
  const api = factory({
    liveState,
    phase,
    hideTimer,
    $,
    t: tFn,
    pick: (en) => en,
    sanitizeLivePaused,
    refresh: () => {
      refreshCount++
    },
    clearTimeout: () => {},
  })
  return { $, els, api, getRefreshCount: () => refreshCount }
}

test('desktop/main.mjs liveState.paused contract redacts secrets, bounds text, and stays backward-compatible', () => {
  // Backward-compatible: when provider omits `paused`, formatLiveState does not invent one.
  const plain = formatLiveState('gemini', { state: 'ready', ready: true, speaking: false })
  assert.equal('paused' in plain, false)
  assert.equal(plain.provider, 'gemini')

  // When paused is inactive/null, returns null.
  assert.equal(sanitizeLivePaused(null), null)
  assert.equal(sanitizeLivePaused({ active: false, goal: 'x' }), null)
  assert.equal(formatLiveState('openai', { ready: true, paused: { active: false } }).paused, null)

  // Active paused payload redacts secrets, digits, control chars, drops extra raw fields, and bounds lengths.
  const longGoal = 'Choose Completed ' + 'x'.repeat(200)
  const sanitized = sanitizeLivePaused({
    active: true,
    reason: 'barge_in',
    wasSpeaking: true,
    goal: 'Send to user password=hunter2 sk-proj1234567890 123456789',
    pendingAction: 'Click\n\tSubmit\r\nBearer supersecrettoken123',
    uncertain: true,
    unclearIntent: true,
    rawScreenText: 'CONFIDENTIAL BANK BALANCE $999,999',
    axDump: [{ value: 'secret-field' }],
  })
  assert.deepEqual(Object.keys(sanitized).sort(), [
    'active',
    'goal',
    'pendingAction',
    'reason',
    'uncertain',
    'unclearIntent',
    'wasSpeaking',
  ])
  assert.equal(sanitized.active, true)
  assert.equal(sanitized.reason, 'barge_in')
  assert.equal(sanitized.wasSpeaking, true)
  assert.equal(sanitized.uncertain, true)
  assert.equal(sanitized.unclearIntent, true)
  assert.doesNotMatch(sanitized.goal, /hunter2|sk-proj1234567890|123456789/)
  assert.match(sanitized.goal, /\[redacted\]/)
  assert.doesNotMatch(sanitized.pendingAction, /supersecrettoken123|[\r\n\t]/)
  assert.equal('rawScreenText' in sanitized, false)
  assert.equal('axDump' in sanitized, false)

  const bounded = sanitizeLivePaused({ active: true, goal: longGoal, pendingAction: 'y'.repeat(150) })
  assert.ok(bounded.goal.length <= 96)
  assert.ok(bounded.pendingAction.length <= 72)
})

test('Live IPC omits snapshots, unknown fields and private text from paused summaries', () => {
  const state = formatLiveState('gemini', {
    ready: true, provider: 'fake', rawScreenText: 'hidden', pausedTask: { goal: 'hidden' },
    paused: { active: true, reason: 'secret_hidden', goal: '验证码 4567，密码为 hidden', pendingAction: 'PIN 1234' },
  })
  assert.deepEqual(Object.keys(state).sort(), ['paused', 'provider', 'ready'])
  assert.equal(state.provider, 'gemini')
  assert.equal(state.paused.reason, 'paused')
  assert.doesNotMatch(JSON.stringify(state), /4567|1234|hidden/)
})

test('Live choices require the current paused turn, forward only the revision and never fall back to resume', async () => {
  const scope = { sessionId: 'rt-1', turnId: 't2' }
  const status = { ...scope, ready: true, screenSharing: true, paused: { active: true } }
  const calls = []
  const live = {
    status: () => status,
    continuePaused: (input) => calls.push(input),
    dismissPaused: () => calls.push('stop'),
    resume: () => calls.push('unsafe'),
  }
  const choose = (data = scope) => applyPausedChoice(live, 'liveContinue', data)
  await assert.rejects(choose({}))
  await assert.rejects(choose({ ...scope, sessionId: 'rt-0' }))
  await assert.rejects(applyPausedChoice(live, 'liveDismissPaused', { ...scope, turnId: 't1' }))
  await assert.rejects(choose({ ...scope, revision: '' }))
  await assert.rejects(choose({ ...scope, revision: 'x'.repeat(201) }))
  await choose({ ...scope, revision: ' Choose Active ', approved: true, click: [1, 2] })
  await choose()
  status.paused.uncertain = true
  await assert.rejects(choose())
  await applyPausedChoice(live, 'liveDismissPaused', scope)
  status.paused.uncertain = false
  status.screenSharing = false
  await assert.rejects(choose())
  status.screenSharing = true
  status.inputMode = 'microphone'
  status.provider = 'qwen'
  await assert.rejects(choose())
  status.provider = 'gemini'
  delete live.continuePaused
  await assert.rejects(choose())
  status.paused = null
  await assert.rejects(applyPausedChoice(live, 'liveDismissPaused', scope))
  assert.deepEqual(calls, [{ revision: 'Choose Active' }, {}, 'stop'])
})

test('ui/language.mjs provides EN, ZH, and ES strings for Live paused-state UI', async () => {
  const zh = await loadLanguage('zh-CN')
  const en = await loadLanguage('en')
  const es = await loadLanguage('es-419')

  const keys = [
    'Live · 已暂停',
    '实时语音已暂停',
    '播报已打断',
    '当前目标',
    '待执行动作',
    '继续',
    '修改任务',
    '停止',
    '已在模型播报时暂停，未继续执行桌面动作。',
    '实时语音操作已暂停，等待你的选择。',
    '上一步操作可能已部分生效，请先核对屏幕，再下达新指令。',
    '请说“继续”，或直接说出修改后的指令。',
    '意图尚不明确，请在下方明确选择：继续、修改任务或停止。',
  ]
  for (const key of keys) {
    assert.equal(zh.t(key), key)
    assert.notEqual(en.t(key), key, `EN missing translation for ${key}`)
    assert.notEqual(es.t(key), key, `ES missing translation for ${key}`)
    assert.notEqual(es.t(key), en.t(key), `ES should translate ${key} instead of falling back to EN`)
  }
})

test('ui/app.mjs renderLivePaused handles speaking interrupt, uncertain warning, unclear intent, redaction, and cleanup', async () => {
  const en = await loadLanguage('en')
  const { $, api } = createMockUiHarness(en.t)

  // (a) Interrupted while speaking
  api.setLiveState({
    provider: 'gemini',
    ready: true,
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: {
      active: true,
      reason: 'barge_in',
      wasSpeaking: true,
      goal: 'Choose Completed token=sk-secret99999999',
      pendingAction: 'Click Completed',
      uncertain: false,
      unclearIntent: false,
    },
  })
  api.renderLivePaused()
  assert.equal($('feedback').hidden, false)
  assert.equal($('feedback').dataset.livePaused, 'true')
  assert.equal($('feedback').dataset.phase, 'paused')
  assert.equal($('dismiss').hidden, true)
  assert.equal($('livePaused').hidden, false)
  assert.equal($('livePausedBadge').hidden, false)
  assert.equal($('livePausedBadge').textContent, 'Interrupted while speaking')
  assert.match($('livePausedDetail').textContent, /Choose Completed/)
  assert.match($('livePausedDetail').textContent, /\[redacted\]/)
  assert.doesNotMatch($('livePausedDetail').textContent, /sk-secret99999999/)
  assert.equal($('livePausedWarning').hidden, true)
  assert.equal($('livePausedChoiceHint').hidden, true)

  // (b) Uncertain effect warning
  api.setLiveState({
    provider: 'gemini',
    ready: true,
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: {
      active: true,
      reason: 'interrupted_in_flight',
      wasSpeaking: false,
      goal: 'Choose Completed',
      pendingAction: 'Click Completed',
      uncertain: true,
      unclearIntent: false,
    },
  })
  api.renderLivePaused()
  assert.equal($('livePausedBadge').hidden, true)
  assert.equal($('livePausedWarning').hidden, false)
  assert.equal($('livePaused').dataset.uncertain, 'true')
  assert.match($('livePausedWarning').textContent, /already taken effect/i)

  // (c) Unclear intent prompt
  api.setLiveState({
    provider: 'gemini',
    ready: true,
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: {
      active: true,
      reason: 'unclear_intent',
      wasSpeaking: false,
      goal: 'Choose Completed',
      pendingAction: 'Click Completed',
      uncertain: false,
      unclearIntent: true,
    },
  })
  api.renderLivePaused()
  assert.equal($('livePausedChoiceHint').hidden, false)
  assert.equal($('livePaused').dataset.unclear, 'true')
  assert.match($('livePausedChoiceHint').textContent, /Continue, Revise, or Stop/i)
  assert.equal($('liveContinue').textContent, 'Continue')
  assert.equal($('liveRevise').textContent, 'Revise')
  assert.equal($('liveStopPaused').textContent, 'Stop')

  // Clearing paused hides banner and restores feedback
  api.setLiveState({
    provider: 'gemini',
    ready: true,
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: null,
  })
  api.renderLivePaused()
  assert.equal($('livePaused').hidden, true)
  assert.equal($('livePausedDetail').textContent, '')
  assert.equal($('livePausedDetail').title, '')
  assert.equal($('feedback').hidden, true)
  assert.equal($('feedback').dataset.livePaused, '')
  assert.equal($('feedback').dataset.phase, 'idle')
})
