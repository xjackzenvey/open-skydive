// Only the small, public status below may cross the desktop/renderer boundary.
// Never expose an interrupted task snapshot, frame contents or proposed action.
const statusKeys = [
  'state', 'ready', 'sessionId', 'turnId', 'model', 'voice', 'inputMode',
  'micActive', 'screenSharing', 'speaking', 'hasFrame', 'pendingCalls',
]
const reasons = new Set([
  'barge_in', 'interrupted', 'interrupted_in_flight', 'unclear_intent',
  'followup_question', 'read_only_followup', 'cancelled',
])

function redactLivePausedText(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b(?:sk-|AIza|nvapi-|gh[pousr]_|github_pat_|Bearer\s+)[\w./+=-]+/gi, '[redacted]')
    .replace(/(?:\b(?:password|passwd|pwd|secret|token|api[ _-]?key|otp|pin|passcode)\b|密码|验证码|密钥|口令).*/gi, '[redacted]')
    .replace(/\d{4,}/g, '[redacted]')
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + '…' : text
}

export function sanitizeLivePaused(raw) {
  if (!raw || raw.active !== true) return null
  return {
    active: true,
    reason: reasons.has(raw.reason) ? raw.reason : 'paused',
    wasSpeaking: raw.wasSpeaking === true,
    goal: redactLivePausedText(raw.goal, 96),
    pendingAction: redactLivePausedText(raw.pendingAction, 72),
    uncertain: raw.uncertain === true,
    unclearIntent: raw.unclearIntent === true,
  }
}

export function formatLiveState(provider, status) {
  const out = { provider }
  if (!status || typeof status !== 'object') return out
  for (const key of statusKeys) {
    if (['string', 'number', 'boolean'].includes(typeof status[key])) out[key] = status[key]
  }
  if ('paused' in status) out.paused = sanitizeLivePaused(status.paused)
  return out
}

export async function applyPausedChoice(live, op, data) {
  const state = live?.status?.()
  if (!state?.ready || !state.paused?.active || !state.sessionId || !state.turnId ||
      data?.sessionId !== state.sessionId || data?.turnId !== state.turnId)
    throw Error('暂停任务已变化，请重新确认')
  if (op === 'liveDismissPaused' && typeof live.dismissPaused === 'function')
    return live.dismissPaused()
  if (op !== 'liveContinue' || !state.screenSharing || typeof live.continuePaused !== 'function')
    throw Error('当前连接不支持此操作')
  if (state.paused.uncertain) throw Error('上次输入结果不确定，请先核对，再下达新指令')
  if (state.provider === 'qwen' && state.inputMode === 'microphone') throw Error('请用语音继续或修改任务')
  if (data.revision === undefined) return live.continuePaused({})
  const revision = typeof data.revision === 'string' ? data.revision.trim() : ''
  if (!revision || revision.length > 200) throw Error('请重新说明要执行的操作和目标')
  return live.continuePaused({ revision })
}
