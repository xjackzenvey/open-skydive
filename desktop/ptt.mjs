// Push-to-talk (PTT) utterance coordinator for the desktop main process.
// Buffers ASR segments while the user holds the panel or global trigger, commits at
// most once on clean release, and discards incomplete/cancelled speech on any
// abort (blur, Esc, suspend, mic disconnect, key-up loss).
import { recordingIntent, unfinished } from './voice-intent.mjs'
import { amendSpeech, awaitingReplacement } from './voice-flow.mjs'

export function joinUtteranceParts(parts) {
  let out = ''
  for (const raw of parts) {
    const part = typeof raw === 'string' ? raw.trim() : ''
    if (!part) continue
    if (!out) {
      out = part
      continue
    }
    // Keep the repair marker distinct from a short label or stop command.
    const needsSpace =
      (/[a-z0-9]$/i.test(out) && /^[a-z0-9]/i.test(part)) ||
      (out.endsWith('不对') && awaitingReplacement(out))
    out += (needsSpace ? ' ' : '') + part
  }
  return out.trim()
}

export class PttSession {
  constructor({ session, isEcho, onPartial, onCommit, onDiscard, onCancel } = {}) {
    this.session = session
    this.isEcho = isEcho
    this.onPartial = onPartial
    this.onCommit = onCommit
    this.onDiscard = onDiscard
    this.onCancel = onCancel
    this.active = null
  }

  isActive() {
    return this.active !== null
  }

  state() {
    return this.active ? this.active.state : 'idle'
  }

  currentId() {
    return this.active ? this.active.id : null
  }

  begin(id, echo = this.isEcho) {
    if (this.active) this.cancel('superseded')
    const pttId = id ?? Symbol('ptt')
    // Bind before microphone permission or decoder startup can yield. A
    // resume can replace the controller without changing the task object.
    const { task, controller } = this.session ?? {}
    this.active = {
      id: pttId,
      echo,
      task,
      runId: task?.runId,
      controller,
      release: this.session?.holdVoiceInput(),
      state: 'holding',
      segments: [],
      partial: '',
    }
    return pttId
  }

  previewText() {
    if (!this.active) return ''
    return joinUtteranceParts([...this.active.segments, this.active.partial])
  }

  current(hold, afterTakeover = false) {
    return hold.task === this.session?.task && hold.runId === hold.task?.runId &&
      (hold.controller === this.session?.controller || (afterTakeover && !this.session?.controller))
  }

  // The global chord itself can register as typing. Still revoke approval,
  // but let this recording address the same, now paused, task.
  keyboardTakeover() {
    const hold = this.active
    const current = hold && this.current(hold)
    this.session.takeOver()
    if (current && hold.controller) hold.controller = null
  }

  onset() {
    const hold = this.active
    if (!hold) return
    hold.awaitingText = true
    hold.onsetId = (hold.onsetId ?? 0) + 1
    return hold.onsetId
  }

  unrecognized() {
    if (this.active) this.active.incomplete = true
  }

  onTranscript(text, final, onsetId) {
    const hold = this.active
    if (!hold || !this.current(hold)) return false
    const clean = typeof text === 'string' ? text.trim() : ''
    if (!clean) return false
    if (final) {
      // A final echo also retires a misheard partial such as "stop".
      hold.partial = ''
      if (onsetId === hold.onsetId) hold.awaitingText = false
    }
    const echo = hold.echo?.(clean)
    hold.uncertainPartial = !final && echo === 'uncertain'
    if (echo) {
      if (final && echo === 'uncertain') hold.incomplete = true
      if (final && recordingIntent(clean) === 'uncertain') hold.possibleQualifier = true
      return false
    }
    if (final) hold.segments.push(clean)
    else hold.partial = clean
    const preview = this.previewText()
    if (preview && hold.state === 'holding') this.onPartial?.(preview)
    return true
  }

  async commit(id, { drain } = {}) {
    const hold = this.active
    if (!hold) return { committed: false, reason: 'idle' }
    if (id !== undefined && id !== null && hold.id !== id) {
      return { committed: false, reason: 'stale-id' }
    }
    if (hold.state !== 'holding') {
      return { committed: false, reason: 'already-committing' }
    }
    hold.state = 'committing'
    let drained = true
    try {
      if (drain) drained = (await drain()) !== false
    } catch {
      drained = false
    }
    if (this.active !== hold) {
      return { committed: false, reason: 'cancelled' }
    }
    this.active = null
    try {
      if (!this.current(hold)) {
        this.onCancel?.('superseded')
        return { committed: false, reason: 'superseded' }
      }
      return this.finish(hold, drained)
    } finally {
      hold.release?.()
    }
  }

  finish(hold, drained) {
    // The undecoded tail could withdraw or correct an otherwise complete command.
    if (!drained || hold.incomplete || hold.awaitingText || hold.uncertainPartial) return this.incomplete('')
    const combined = joinUtteranceParts([...hold.segments, hold.partial])
    if (!combined) {
      this.onDiscard?.('empty', '')
      return { committed: false, reason: 'empty', text: '' }
    }
    // An isolated echo can be ignored, but removing a possible negation
    // from another segment could turn "do not" + "stop" into "stop".
    if (hold.possibleQualifier) return this.incomplete(combined)
    const intent = recordingIntent(combined)
    if (this.session?.task && (intent === 'pause' || intent === 'stop')) {
      if (intent === 'pause') this.session.takeOver('语音暂停')
      else this.session.stop()
      this.onDiscard?.('control', combined)
      return { committed: false, reason: intent }
    }
    if (intent) {
      // Retire approval before dropping an ambiguous draft. Preserve the
      // complete transcript for the discard handler (it may be a question).
      if (intent === 'uncertain') this.session?.takeOver('语音指令不明确，已暂停操作')
      // A synchronous takeover can replace or resume the task.
      if (this.current(hold, true))
        this.onDiscard?.('cancelled', combined)
      return { committed: false, reason: intent === 'uncertain' && hold.task ? intent : 'cancelled', text: combined }
    }
    // pending includes a declined or incompatible correction, even when
    // there is no grammatical reason to wait for another segment.
    const edit = amendSpeech(combined)
    if (unfinished(combined) || edit.pending) {
      return this.incomplete(combined)
    }
    const finalText = (edit.revised ? edit.text : combined).trim()
    if (!finalText || recordingIntent(finalText) || unfinished(finalText)) {
      return this.incomplete(combined)
    }
    this.onCommit?.(finalText)
    return { committed: true, text: finalText }
  }

  incomplete(text) {
    this.session?.takeOver('语音指令不完整，已暂停操作')
    this.onDiscard?.('incomplete', text)
    return { committed: false, reason: 'incomplete', text }
  }

  cancel(reason = 'cancelled') {
    const hold = this.active
    if (!hold) return false
    hold.segments = []
    hold.partial = ''
    this.active = null
    // A lost key-up, disconnected mic or interrupted drain cannot establish
    // that the speaker meant to release a pending desktop action.
    if (this.current(hold) && reason !== 'released-before-ready') this.session?.takeOver('语音输入中断，已暂停操作')
    hold.release?.()
    this.onCancel?.(reason)
    return true
  }
}
