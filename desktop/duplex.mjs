import { cancelled, localControl, recordingIntent, unfinished } from './voice-intent.mjs'
import { joinUtteranceParts } from './ptt.mjs'
import { amendSpeech, awaitingReplacement } from './voice-flow.mjs'
import { expectsLabel } from '../src/local.mjs'

// A stalled decoder must not keep an approved input queued indefinitely.
// This is a watchdog, not a speech endpoint or permission to resume.
const holdWatchdogMs = 3000
// Silero can accumulate 15 s of speech before a 5 s Whisper decode.
const offlineWatchdogMs = 20000
// Cap settled partial-stage remote decisions per turn so growing or noisy ASR
// partials cannot trigger unbounded requests. Final transcripts always run.
const maxPartialDecisions = 4

// Restrict speech context to the active request. Never copy session memory,
// submitted field values, assistant responses or unrelated background speech.
function contextLine(text) {
  if (
    typeof text !== 'string' ||
    text.length > 240 ||
    /[“”"「」@]|\d{6}|输入|填入|写入|粘贴|密码|密钥|口令|验证码|邮箱|手机号|身份证|\b(?:type|enter|password|secret|token|passcode|paste|api[ _-]?key)\b/i.test(text)
  )
    return null
  return text
}

export function speechEvidence({ id, text, final, captured, decision, openedAgo, task, phase, fullText }) {
  const active = task && !task.local && !task.external
  const original = active && contextLine(task.goal)
  const revision = active && contextLine(task.revisions?.at(-1))
  const latest = task?.revisions?.length ? revision : original
  const source = Number.isFinite(openedAgo)
    ? `First utterance after microphone toggle-on (${openedAgo} ms). The microphone stays open.`
    : 'The microphone remains open across utterances.'
  // Keep the bounded first action as the question, and preserve the rest of
  // the utterance as evidence about the addressee and any qualifications.
  const context = !final && fullText && fullText !== text
    ? ' Full partial transcript: ' + JSON.stringify(fullText.slice(0, 480))
    : ''
  // The button and keyboard shortcut both toggle an open microphone.
  // Neither reports a held key or a known speaker.
  return {
    decision_ms: decision,
    speech: {
      utterance_id: id, captured_ms: captured, transcript: text,
      stage: final ? 'final' : 'partial', source: 'ambient',
    },
    dialogue: latest ? [{ role: 'user', text: latest }] : [],
    task: task ? {
      id: 'active-task', state: phase === 'paused' ? 'paused' : 'running',
      summary: original && revision ? original + '\nLatest revision: ' + revision : latest || null,
    } : null,
    visible_context: source + context,
  }
}

// Enforce at most one active audio input owner (mic, PTT, Live) and one
// active playback source (local TTS, Live audio) across the desktop app.
export class AudioCoordinator {
  inputOwner = null
  outputOwner = null

  claimInput(owner) {
    if (!owner || typeof owner.id !== 'string' || typeof owner.stop !== 'function')
      throw Error('Invalid audio input owner')
    this.stopOutput('input-claimed')
    if (this.inputOwner && this.inputOwner.id !== owner.id) {
      const prev = this.inputOwner
      this.inputOwner = null
      prev.stop('superseded')
    }
    this.inputOwner = owner
  }

  releaseInput(id) {
    if (this.inputOwner?.id === id) this.inputOwner = null
  }

  claimOutput(owner) {
    if (!owner || typeof owner.id !== 'string' || typeof owner.stop !== 'function')
      throw Error('Invalid audio output owner')
    if (this.outputOwner && this.outputOwner.id !== owner.id) {
      const prev = this.outputOwner
      this.outputOwner = null
      prev.stop('superseded')
    }
    this.outputOwner = owner
  }

  releaseOutput(id) {
    if (this.outputOwner?.id === id) this.outputOwner = null
  }

  stopOutput(reason = 'manual') {
    const prev = this.outputOwner
    this.outputOwner = null
    if (!prev) return false
    return prev.stop(reason) !== false
  }

  stopInput(reason = 'manual') {
    const prev = this.inputOwner
    this.inputOwner = null
    if (!prev) return false
    return prev.stop(reason) !== false
  }

  stopAll(reason = 'manual') {
    const stoppedOutput = this.stopOutput(reason)
    const stoppedInput = this.stopInput(reason)
    return stoppedOutput || stoppedInput
  }
}

function continueSpeech(prefix, text) {
  if (!prefix || text.startsWith(prefix)) return text
  const gap = /不对$/.test(prefix) || (/[a-z]$/i.test(prefix) && /^[a-z]/i.test(text)) ? ' ' : ''
  return prefix + gap + text
}

// Exactly one utterance may submit a task. A draft can prepare but never submit.
// Keep its identity after commit so a late withdrawal can stop that same task.
export class SpeechTurns {
  constructor({
    preview,
    takeover,
    transcript,
    onDiscard,
    submit,
    stop,
    timing,
    prepare,
    incomplete,
    createFlow,
    classify,
    holdInput,
    onBargeIn,
    isEcho,
    followUpOwner,
    expireSpeech,
  }) {
    Object.assign(this, {
      preview,
      takeover,
      transcript,
      onDiscard,
      submit,
      stop,
      timing,
      prepare,
      incomplete,
      createFlow,
      classify,
      holdInput,
      onBargeIn,
      isEcho,
      followUpOwner,
      expireSpeech,
    })
  }

  // Reserve the input gate before the recognizer produces any words. Don't
  // open a turn, send a request or cancel a running task on energy alone.
  // During a growing utterance its semantic gate already owns the input.
  onset(active = () => true, { streaming = true, onsetId, echo } = {}) {
    this.discardSegment = false
    if (this.followUp) this.waitForDecode(this.followUp)
    this.onBargeIn?.('onset')
    if (this.acoustic && !this.acoustic.active()) this.reset(true)
    if (this.acoustic) {
      // VoiceOnset can fire again during one longer VAD segment. Keep
      // the original deadline and ownership until the decoder catches up.
      if (!streaming) {
        this.acoustic.onsetId = onsetId
        clearTimeout(this.acoustic.wait)
      }
      return false
    }
    if (this.current && !this.current.committed) return false
    const release = this.holdInput?.()
    if (streaming && !release && !this.current?.decision) return false
    // A pending final now waits for THIS guard. Its older deadline must
    // not cut short the next speaker's recognition window.
    clearTimeout(this.current?.timeout)
    const guard = (this.acoustic = { release, active, onsetId, firstId: onsetId, echo, ...Promise.withResolvers() })
    guard.timeout = setTimeout(() => {
      if (this.acoustic === guard) this.expire()
    }, streaming ? holdWatchdogMs : offlineWatchdogMs)
    guard.timeout.unref?.()
    return true
  }

  takeGuard() {
    const guard = this.acoustic
    if (guard) {
      this.acoustic = null
      clearTimeout(guard.timeout)
      clearTimeout(guard.wait)
      guard.resolve()
    }
    return guard
  }

  watch(turn) {
    if (!turn.release) return
    clearTimeout(turn.timeout)
    turn.timeout = setTimeout(() => {
      if (this.current === turn && turn.release) this.expire()
    }, holdWatchdogMs)
    turn.timeout.unref?.()
  }

  expire() {
    const missingFinal = !!this.acoustic || !this.current?.committed
    this.reset()
    // A decoder that catches up after the pause must not submit an old
    // segment as a new task. A fresh onset or endpoint ends this quarantine.
    this.discardSegment = missingFinal
  }

  // An echo is not a new command. Release an onset-only hold, discard a
  // provisional draft and leave the last committed command alone.
  discardPending() {
    this.clearFollowUp()
    const guard = this.takeGuard()
    const turn = this.current
    // A new onset replaces the session hold and clears the prior deadline.
    // An echo settles only that onset, not the earlier pending verdict.
    if (
      guard?.release && turn?.committed && turn.decision && turn.release &&
      guard.active() && (turn.acousticOwner?.() ?? true)
    ) {
      turn.release()
      turn.release = guard.release
      turn.acousticOwner = guard.active
      this.watch(turn)
      return
    }
    guard?.release?.()
    if (turn && !turn.committed) this.reset(true)
  }

  begin() {
    const guard = this.takeGuard()
    this.reset(true)
    const assess = this.classify?.()
    if (!assess) this.takeover()
    const turn = (this.current = { start: performance.now(), committed: false, assess })
    if (assess && guard) turn.acousticOwner = guard.active
    if (guard?.release) {
      if (assess && guard.active()) {
        // Transfer the SAME hold across the first partial and final verdict.
        // Releasing and reacquiring it can wake an already approved click.
        turn.release = guard.release
        this.watch(turn)
      } else guard.release()
    }
    turn.draft = this.prepare?.(turn)
    turn.flow = this.createFlow?.(turn)
    return turn
  }

  // Keep the same draft budget across an ASR endpoint that splits an
  // unfinished sentence. Never dispatch a dangling "click" or "and then".
  local(text, final, { offline = false, onsetId } = {}) {
    if (this.discardSegment) {
      if (final && !offline) this.discardSegment = false
      return
    }
    const guard = this.acoustic
    if (offline && guard && !guard.active()) return this.expire()
    // An expired segment cannot address a new guard, even in the same mic run.
    if (offline && guard?.firstId != null && !(onsetId >= guard.firstId)) return
    let echo = guard?.echo?.(text) || this.isEcho?.(text, final)
    if (offline && (!text || echo === 'uncertain')) {
      if (!guard?.release) this.takeover()
      return this.expire()
    }
    // If speech has already restarted, a segment can qualify the next
    // one in either direction ("do not" + "stop", "cancel" + "recording").
    // Keep the original hold and deadline until decoding catches up.
    if (offline && guard && guard.onsetId !== onsetId) {
      if (echo) {
        if (recordingIntent(text) === 'uncertain') this.expire()
        return
      }
      // A stale resume while paused cannot preempt the next speaker.
      if (!guard.release && !guard.prefix && /^(?:resume|继续)[。.!！]*$/i.test(text.trim())) return
      guard.prefix = joinUtteranceParts([guard.prefix, text])
      return
    }
    const heardFinal = final && !echo
    const repairing = guard?.prefix && (awaitingReplacement(guard.prefix) ||
      (expectsLabel(guard.prefix) && amendSpeech(guard.prefix).pending))
    if (guard?.prefix) {
      if (repairing && echo) return this.reset()
      if (repairing && /^no[。.!！?？]*$/i.test(text.trim()))
        return /[?？]/.test(text) ? this.reset() : this.discardPending()
      // Reconstruct before any task, question or withdrawal routing. A
      // replacement label like "Stop" is not an independent instruction.
      text = joinUtteranceParts([guard.prefix, echo ? '' : text])
      echo = false
    }
    const intent = offline && !echo && recordingIntent(text)
    // A discarded recording (including a button label like "click Stop")
    // must never enter question, task or model routing.
    if (echo || intent === 'discard') {
      if (final) this.discardPending()
      return
    }
    this.onBargeIn?.('speech')
    if (offline) {
      if (intent === 'pause' || intent === 'stop') {
        this.takeGuard()
        try {
          this.reset(true)
          return this.submit(text, intent)
        } finally {
          guard?.release?.()
        }
      }
      // Keep a split repair on the acoustic guard. The normal 1.2 s gap
      // only bounds time until speech restarts, never the next decode.
      const queued = guard?.prefix && !repairing && !intent
      const repair = awaitingReplacement(text)
      // A label may sound like a standalone "Stop" or "Resume".
      if (guard && !queued && !intent && (repair || expectsLabel(text))) {
        guard.prefix = text
        guard.wait = setTimeout(() => this.reset(), 1200)
        return
      }
      const incomplete = unfinished(text) || amendSpeech(text).pending
      if (queued || intent === 'uncertain' || incomplete) {
        if (!guard?.release) this.takeover()
        this.reset()
        // A discarded utterance can contain a question. Never submit it as
        // a pending revision, or pass it to a task installed during reset.
        if (heardFinal && !incomplete && guard?.active(true)) this.onDiscard?.('cancelled', text)
        return
      }
    }
    const raw = text
    // Keep questions and paused turns out of speculative capture, voice
    // planning and remote routing. Only a complete utterance can resume.
    const owner = this.followUpOwner?.(text, final && expectsLabel(text))
    const pending = this.followUp
    if (pending && (pending.owner !== owner || pending.runId !== owner?.runId)) {
      // Never reinterpret a late suffix for a different task.
      if (final) {
        this.clearFollowUp()
        this.transcript('', true)
      }
      return
    }
    if (owner) {
      // Retire the old approval before resetting a partial's input hold.
      const runId = owner.runId
      if (!pending) {
        this.takeover()
        this.reset(true)
      }
      if (owner.runId !== runId || this.followUpOwner(text) !== owner) return
      text = continueSpeech(pending?.prefix, text)
      this.transcript(final ? '' : text, final)
      if (!final) {
        this.followUp ??= { owner, runId }
        return this.waitForDecode(this.followUp)
      }
      this.clearFollowUp()
      if (owner.runId !== runId || this.followUpOwner(text) !== owner) return
      if (awaitingReplacement(text) || expectsLabel(text)) {
        const turn = this.followUp = { owner, runId, prefix: text.replace(/[。.!！]$/, '') }
        turn.gap = setTimeout(() => this.clearFollowUp(), 1200)
        turn.gap.unref?.()
        return
      }
      const edit = amendSpeech(text)
      if (edit.pending) return this.onDiscard?.('cancelled', text)
      return this.submitFinal(edit.revised ? edit.text : text, localControl(text))
    }
    const turn = this.current && !this.current.committed ? this.current : this.begin()
    clearTimeout(turn.wait)
    // A clear stop on the next ASR segment overrides a dangling "click" or "then".
    if (turn.assess && localControl(raw)) {
      if (final) return this.finish(turn, raw)
      return this.partial(raw, turn)
    }
    if (turn.prefix) {
      const gap = /不对$/.test(turn.prefix) || (/[a-z]$/i.test(turn.prefix) && /^[a-z]/i.test(text)) ? ' ' : ''
      text = turn.prefix + gap + text
    }
    if (!final) return this.partial(text, turn)
    const declinedRepair = /^no[。.!！?？]*$/i.test(raw.trim()) && awaitingReplacement(turn.prefix)
    if (
      (turn.prefix || (turn.draft && !turn.assess)) &&
      (declinedRepair || cancelled(raw.trim()) || (turn.prefix && cancelled(text.trim())))
    ) {
      const started = !!turn.flow?.started
      this.reset()
      if (!turn.assess || started) return this.stop()
      return
    }
    const waitingRepair = turn.flow ? turn.flow.awaitingReplacement(text) : awaitingReplacement(text)
    if (waitingRepair || (turn.draft && unfinished(text))) {
      turn.prefix = text.replace(/[。.!！]$/, '')
      // The endpoint can revise the last partial. Retire its verdict and
      // debounce before waiting for the rest of the same utterance.
      turn.decision?.abort()
      turn.assessmentText = undefined
      turn.assessmentAccepted = false
      turn.flow?.freeze({ discardLookup: true })
      if (turn.flow?.started) turn.flow.hold = true
      turn.wait = setTimeout(() => {
        if (turn !== this.current || turn.committed) return
        this.reset()
        this.incomplete?.(turn)
      }, 1200)
      return
    }
    this.finish(turn, text)
  }

  partial(text, turn) {
    if (!turn || turn !== this.current || turn.committed) return
    if (!turn.heard) {
      this.timing('firstPartial', turn.start)
      turn.heard = true
    }
    this.transcript(text, false)
    if (turn.assess) {
      // Freeze an earlier task before yielding to ASR debounce or the network.
      // A background verdict can release it. Ordinary continuation of this
      // turn's own running flow must still be able to advance while speaking.
      const interrupt = localControl(text) || cancelled(text) || /^(?:改口|revise\b)/i.test(text.trim())
      if (!turn.flow?.started || interrupt) turn.release ??= this.holdInput?.()
      this.watch(turn)
      if (interrupt) {
        turn.interrupted = true
        turn.decision?.abort()
        turn.flow?.freeze({ discardLookup: true })
        if (turn.flow?.started) turn.flow.hold = true
        turn.draft?.cancel()
        return
      }
      if (turn.interrupted) return
    }
    if (turn.assess && !turn.flow?.started) {
      // Don't abort a still-valid assessment for every syllable of the
      // following clause. VoiceFlow independently checks the current full
      // transcript, stability, and corrections before it can release a step.
      const candidate = turn.flow?.decisionPrefix?.(text) ?? text
      turn.latestText = text
      if (turn.assessmentText === candidate) {
        if (turn.assessmentAccepted) this.preparePartial(turn, text)
        return
      }
      if (turn.assessmentText) turn.flow?.freeze({ discardLookup: true })
      turn.assessmentAccepted = false
      if (unfinished(candidate) || awaitingReplacement(candidate)) {
        turn.decision?.abort()
        turn.assessmentText = undefined
        return
      }
      turn.assessmentText = candidate
      if ((turn.partialDecisions ?? 0) >= maxPartialDecisions) {
        turn.decision?.abort()
        return
      }
      this.check(turn, candidate, false)
      return
    }
    this.preparePartial(turn, text)
  }

  preparePartial(turn, text) {
    turn.flow?.update(text)
    if (turn.flow?.started || turn.flow?.closed) return
    if (turn.draft) turn.draft.partial(text)
    else this.preview.partial(text)
  }

  finish(turn, text) {
    if (!turn || turn !== this.current || turn.committed) return
    turn.committed = true
    clearTimeout(turn.wait)
    if (turn.assess) {
      turn.flow?.freeze()
      if (turn.flow?.started) turn.flow.hold = true
      turn.release ??= this.holdInput?.(turn.flow?.started ? turn.flow : undefined)
      this.watch(turn)
      return this.check(turn, text, true)
    }
    this.commit(turn, text)
  }

  async check(turn, text, final) {
    turn.decision?.abort()
    const job = (turn.decision = new AbortController())
    try {
      const result =
        (final && localControl(text)) ||
        (await turn.assess(text, final, job.signal, turn.draft?.activity, final ? undefined : () => turn.latestText))
      // A previous final can still be in flight when someone starts
      // speaking again, even before there is a Session task to hold.
      if (final && this.acoustic && !job.signal.aborted) await this.acoustic.promise
      if (job.signal.aborted || turn !== this.current) return
      // The task could have paused while the classifier was in flight.
      if (this.followUpOwner?.(text)) return this.reset(true)
      if (final) {
        if (turn.acousticOwner?.() === false) return
        if (result === 'start') return this.commit(turn, text)
        if (turn.flow?.started && (result === 'background' || result === 'unknown')) turn.flow.reject()
        else turn.flow?.cancel()
        turn.draft?.cancel()
        this.preview.cancel()
        this.transcript('', true)
        if (result === 'unknown') this.pauseHeld(turn)
        if (result !== 'background') this.submit(text, result)
        return
      }
      if (!turn.committed) {
        turn.partialDecisions = (turn.partialDecisions ?? 0) + 1
        if (result === 'start') {
          turn.assessmentAccepted = true
          this.preparePartial(turn, turn.latestText ?? text)
        }
      }
    } catch {
      if (!job.signal.aborted && turn === this.current) {
        if (this.followUpOwner?.(text)) return this.reset(true)
        if (!final) {
          turn.partialDecisions = (turn.partialDecisions ?? 0) + 1
          return
        }
        this.pauseHeld(turn)
        turn.flow?.reject()
        turn.draft?.cancel()
        this.preview.cancel()
        this.transcript('', true)
        this.incomplete?.(turn)
      }
    } finally {
      if (turn.decision === job) turn.decision = null
      if (final) this.release(turn)
    }
  }

  release(turn) {
    clearTimeout(turn.timeout)
    turn.release?.()
    turn.release = null
    turn.acousticOwner = null
  }

  pauseHeld(turn) {
    if (turn.release && (turn.acousticOwner?.() ?? true)) this.takeover?.()
  }

  commit(turn, text) {
    const edit = amendSpeech(text)
    const revised = edit.revised ? edit.text : text
    turn.draft?.seal(revised)
    this.preview.cancel()
    this.transcript('', true)
    this.timing('speechEndpoint', turn.start)
    turn.flow?.finish(text)
    if (turn.flow?.started || turn.flow?.closed) return
    this.submitFinal(turn.flow?.finalText ?? revised)
  }

  // begin() may have paused the task since local() checked its owner.
  // A clipped correction cannot become the next executable instruction.
  submitFinal(text, control) {
    if (!control && unfinished(text) && this.followUpOwner?.(text)) return this.submit(text, 'unknown')
    this.submit(text, control)
  }

  cancel(turn) {
    if (!turn || turn !== this.current) return
    this.reset()
    if (turn.committed || turn.flow?.started) this.stop()
  }

  // A new onset replaces the inter-segment gap with one bounded decode
  // window, even when the paused task has no input hold. Noise and partial
  // updates cannot renew it. Retire the decoder before accepting new PCM.
  waitForDecode(turn) {
    if (turn.deadline) return
    clearTimeout(turn.gap)
    turn.deadline = setTimeout(() => {
      if (this.followUp !== turn) return
      this.clearFollowUp()
      this.discardSegment = true
      this.expireSpeech?.()
    }, 20000)
    turn.deadline.unref?.()
  }

  clearFollowUp() {
    clearTimeout(this.followUp?.gap)
    clearTimeout(this.followUp?.deadline)
    this.followUp = null
  }

  reset(preserveFinalFlow = false) {
    this.clearFollowUp()
    this.discardSegment = false
    const guard = this.takeGuard()
    if (guard?.release) {
      if (guard.active()) this.takeover?.()
      guard.release()
    }
    if (!this.current) return
    clearTimeout(this.current.wait)
    this.current.decision?.abort()
    if (!preserveFinalFlow || this.current.interrupted) this.pauseHeld(this.current)
    this.release(this.current)
    if (!preserveFinalFlow || !this.current.flow?.ended) this.current.flow?.cancel()
    this.current.draft?.cancel()
    this.current = null
    this.preview.cancel()
    this.transcript('', true)
  }
}
