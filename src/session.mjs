import {
  action,
  actionRisk,
  axTarget,
  canShareTaskApproval,
  createAxContext,
  delay,
  describe,
  isAxClick,
  isModelOutputError,
  lowRiskClick,
  observedLabel,
  ocrTarget,
  resolveAxBinding,
  toPoint,
  visibleOnly,
} from './actions.mjs'
import {
  assessSafetyFloor,
  evaluateApproval,
  isEditableLabel,
  isEditableRole,
  isSendAction,
  isSensitiveLabel,
  isSensitiveRole,
  isValidAskPolicy,
  needsDraftReview,
} from './safety-floor.mjs'
import { PlanningTurn, StalePlan, untilAbort } from './planning-turn.mjs'
import { Activity } from './activity.mjs'
import { browserAddress, quickPlan, withdrawnAddress } from './fast.mjs'
import { planLocal, withdrawn } from './local.mjs'

export const COUNTDOWN_MS = 2500
export const ROUNDS_PER_CHECKPOINT = 20
export const MAX_ROUNDS = 60
export const STEPS_PER_CHECKPOINT = 60
export const MAX_STEPS = 180

export function canCountdown(a, config) {
  if (isValidAskPolicy(config.askPolicy)) return false
  if (assessSafetyFloor(a, { observedLabel: a?.[observedLabel], ocrTarget: a?.[ocrTarget] }).blocked) return false
  return (
    config.desktop === true &&
    config.countdown !== false &&
    !config.continuous &&
    config.brain !== 'dual' &&
    a.name === 'click' &&
    !a[ocrTarget] &&
    !isAxClick(a) &&
    !a.messageReview &&
    !a.review
  )
}

export const defaults = Object.freeze({
  desktop: false,
  mode: 'local',
  brain: 'single',
  continuous: false,
  prelocate: false,
  speed: 'normal',
  instructions: '',
  guide: false,
  dryRun: false,
  askPolicy: null,
  fastClicks: false,
  taskReview: false,
  autoOrdinary: false,
  turbo: false,
  countdown: true,
  verifyGoal: false,
  reviseGoal: false,
  fastDecision: false,
  incremental: false,
  quick: true,
  localOcr: false,
  localAx: false,
  axTree: false,
  displayId: null,
  region: null,
  moveTakeover: false,
})

const clicks = new Set(['click', 'doubleClick', 'rightClick'])
const repeatableNavKeys = new Set(['up', 'down', 'left', 'right', 'pageup', 'pagedown', 'tab', 'shift+tab'])
const focusShiftKeys = new Set([
  'tab',
  'shift+tab',
  'escape',
  'enter',
  'shift+enter',
  'space',
  'primary+f',
  'primary+k',
  'primary+l',
  'primary+t',
  'primary+shift+t',
  'primary+n',
  'primary+tab',
  'primary+shift+tab',
])
const isInput = (a) => !visibleOnly.has(a.name) && a.name !== 'move'

function canRecoverValidation(task, config) {
  return Boolean(
    config.desktop &&
      !config.guide &&
      !config.localOcr &&
      !task.voice &&
      !task.flow &&
      (task.evidence != null || task.frame != null),
  )
}

function canRepeatNavigation(task, a, config) {
  if (!config.desktop || config.guide || task.voice || task.flow) return false
  if (a.name !== 'scroll' && !(a.name === 'key' && repeatableNavKeys.has(a.key))) return false
  if (task.before == null || task.frame == null || task.frame === task.before) return false
  const recent = task.history.slice(-6)
  return recent.length < 6 || !recent.every((old) => describe(old) === describe(a))
}

function oscillatingScroll(history, a) {
  if (a.name !== 'scroll' || !a.dy) return false
  const recent = history.slice(-4)
  if (recent.length < 4 || !recent.every((old) => old.name === 'scroll' && old.dy)) return false
  const dirs = [...recent.map((old) => Math.sign(old.dy)), Math.sign(a.dy)]
  let reversals = 0
  for (let i = 1; i < dirs.length; i++) {
    if (dirs[i] !== dirs[i - 1]) reversals++
  }
  return reversals >= 2
}

// Coordinates are in thousandths of the viewport. Ignore small aiming errors.
function sameSpot(a, b) {
  return Math.abs(a.x - b.x) <= 8 && Math.abs(a.y - b.y) <= 8
}

function recentClicks(history) {
  return history.filter((b) => clicks.has(b.name)).slice(-4)
}

// A repeated click needs uninterrupted typing. For safety checks, also inspect
// fragments separated by cursor movement or scrolling.
function justTypedDraft(history, includeEdits = false) {
  let draft = ''
  for (let i = history.length - 1; i >= 0; i--) {
    const action = history[i]
    if (!isInput(action)) continue
    if (action.name === 'type') draft = action.text + draft
    else if (action.name === 'key' && action.key === 'shift+enter') draft = '\n' + draft
    else if (includeEdits && (action.name === 'scroll' || (action.name === 'key' && action.key !== 'enter'))) continue
    else break
  }
  return draft
}

function canRepeatClick(task, a, config) {
  if (
    !config.desktop ||
    config.guide ||
    task.voice ||
    task.flow ||
    a.name !== 'click' ||
    !(a.review || a.messageReview) ||
    a[ocrTarget] ||
    isAxClick(a)
  )
    return false
  if (task.before == null || task.frame == null || task.frame === task.before) return false
  const recent = recentClicks(task.history)
  const same = recent.filter((b) => sameSpot(a, b))
  const previous = same.at(-1)
  if (previous?.name !== 'click' || previous[ocrTarget] || isAxClick(previous)) return false

  // A send cannot double as a pagination retry, even with an explicit review reason.
  if (a.messageReview || previous.messageReview) {
    if (!a.messageReview || !previous.messageReview) return false
    return justTypedDraft(task.history) === a.messageReview.text
  }

  // Reviewed pagination must be consecutive and is capped at three clicks.
  return previous === recent.at(-1) && same.length < 3
}

function repeatedClickFeedback(task, a, config) {
  if (a.messageReview || recentClicks(task.history).findLast((b) => sameSpot(a, b))?.messageReview)
    return 'This Send click repeats a recent action. Check whether the message was already sent. Do not resend it. For another requested reply, type the new draft and verify the recipient and complete text first.'
  const hint = 'This click repeats a recent click at the same spot. If the text field is focused, use primary+a (if replacing) and type directly without clicking again.'
  if (!a.review && canRepeatClick(task, { ...a, review: 'repeat' }, config))
    return hint + ' To repeat a pagination or stepper click on this updated screen, include a short "review" reason explaining why.'
  return hint + ' Otherwise choose a different control or use keyboard navigation.'
}

function goalCorrection(text) {
  const marked =
    /^(?:改口\s*[:：,，。]?\s*|revise\s*[:：]\s*|revise the current task\b\s*[:：,]?\s*)([\s\S]*)$/i.exec(text)
  if (marked) return marked[1].trim()
  if (
    /^(?:只改|只把|改[到成为])/.test(text) &&
    /[,，。；;]\s*[^,，。；;“”「」"\n]*(?:照旧|不变)(?=[,，。；;.!！\s]|$)/.test(
      text.replace(/"[^"]*"|“[^”]*”|「[^」]*」/g, '""'),
    )
  )
    return text
}

function modelGoal(goal, revisions) {
  return revisions ? { originalRequest: goal, revisions } : goal
}

// Ignore intermediate moves/waits, including A-B-A and other short toggle loops.
// Distinct verified OCR labels can legitimately occupy the same location.
function repeatedInput(history, a) {
  if (a.name === 'type') {
    const last = history.findLast((b) => isInput(b) && b.key !== 'primary+a')
    return last?.name === 'type' && last.text === a.text
  }
  if (!clicks.has(a.name)) return false
  return recentClicks(history).some((b) => {
    if (a[ocrTarget] && b[ocrTarget] && a[ocrTarget].toLowerCase() !== b[ocrTarget].toLowerCase())
      return false
    return sameSpot(a, b)
  })
}

// An answer, a limitation or a guide annotation can be useful with zero
// inputs. Only reject affirmative claims about explicit manipulation requests.
function claimedAction(goal, answer) {
  if (/[?？]/.test(goal)) return false
  const request = goal.replace(/^(?:please |请帮我|请|帮我|麻烦你)\s*/i, '')
  const imperative =
    /^(click|press|type|drag|select|open|save|enter|change|choose|toggle|turn on|turn off)\b/i.test(
      request,
    ) ||
    /^(点击|点一下|双击|选择|选中|选(?=[一二两三四五六七八九十0-9])|输入|按下|打开|关闭|拖动|改成|换成|保存)/.test(
      request,
    )
  if (!imperative) return false
  const result = answer.trim().replace(/^(?:i(?:'ve| have)? |我)/i, '')
  return (
    /^(done|completed|success(?:ful(?:ly)?)?|clicked|pressed|typed|entered|dragged|selected|opened|saved|changed|turned|toggled)\b/i.test(
      result,
    ) ||
    /^(已(?:经)?(?:完成|点击|按下|输入|选|打开|关闭|保存|修改|更改|切换|拖动)|完成了|选好了)/.test(result)
  )
}

function checkModelStep(task, a, config) {
  if (a.name === 'done') {
    const acted = task.history.some(isInput)
    if (acted && (task.before == null || task.frame == null || task.before === task.frame))
      throw Error('未观察到界面变化，无法确认操作结果，请检查屏幕')
    if (
      config.desktop &&
      !config.guide &&
      !acted &&
      (claimedAction(task.goal, a.text) || task.revisions?.some((goal) => claimedAction(goal, a.text)))
    )
      throw Error('尚未执行操作，无法确认结果，请检查屏幕')
    return
  }
  const last = task.history.slice(-2)
  const scrollLoop = oscillatingScroll(task.history, a)
  const repeatedNonClick =
    scrollLoop ||
    (!clicks.has(a.name) &&
      last.length === 2 &&
      last.every((old) => describe(old) === describe(a)) &&
      !canRepeatNavigation(task, a, config))
  const repeatedClickOrType = repeatedInput(task.history, a) && !canRepeatClick(task, a, config)
  if (repeatedNonClick || repeatedClickOrType) {
    const fallbackError = Error('检测到连续重复的动作，请接管或换个说法')
    if (canRecoverValidation(task, config) && !a[ocrTarget] && !isAxClick(a)) {
      const reason = clicks.has(a.name)
        ? repeatedClickFeedback(task, a, config)
        : a.name === 'type'
          ? 'This text was already typed in the previous step. Check the current screen and move to the next unsatisfied step, or return done if finished.'
          : scrollLoop
            ? 'You have been scrolling back and forth without acting. Check earlierActionsSummary and completedActions notes for completed items, then act directly on the next visible unprocessed item or return done.'
            : 'This action repeats previous steps. Re-read the current screen and choose a different action or control.'
      throw new StalePlan('validation', {
        data: { rejectedAction: describe(a), reason },
        fallbackError,
      })
    }
    throw fallbackError
  }
}

// Undefined means no desktop guard. A null token is a real observation
// (e.g. the panel is active and no other application has been selected).
function focusChanged(host, expected) {
  return expected !== undefined && host.focusToken?.() !== expected
}

function focusName(host, focus) {
  try {
    const name = host.focusName?.(focus)
    if (typeof name !== 'string') return
    const label = name.trim()
    if (label && label !== String(focus).trim()) return label
  } catch {
    // An unavailable app name must not interrupt an approved action.
  }
}

// A single screenshot can ground one interaction. Keep the field-edit shortcut
// and any explicit settling time, but replan other inputs on the new screen.
function oneInteraction(batch) {
  if (!batch.some(isInput)) return batch
  const first = batch.findIndex((a) => isInput(a) || a.name === 'wait')
  let end = first
  if (batch[end].messageReview) return batch.slice(0, end + 1)
  if (batch[end].name === 'click') end++
  if (batch[end]?.key === 'primary+a' && batch[end + 1]?.name === 'type') end++
  if (batch[end]?.name === 'type') end++
  if (end === first) end++
  while (batch[end]?.name === 'wait') end++
  return batch.slice(0, end)
}

// Share the same validation for ordinary JSON and a completed stream suffix.
function modelBatch(batch, adaptive, before, frame, allowUnchanged = false) {
  if (batch.slice(0, -1).some((a) => a.name === 'done')) throw Error('结束动作必须排在最后')
  // Moving the mask invalidates the rest of the frame, even for guide-only
  // annotations and planners that do not use adaptive input batching.
  const panel = batch.findIndex((a) => a.name === 'movePanel')
  if (panel >= 0) batch = batch.slice(0, panel + 1)
  // An input must be observed before a completion claim can be trusted.
  if (batch.at(-1)?.name === 'done' && batch.some(isInput)) batch.pop()
  const firstAx = batch.findIndex(isAxClick)
  let next
  if (firstAx >= 0) {
    const earlierBoundary = batch.slice(0, firstAx).findIndex((a) => isInput(a) || a.name === 'wait')
    if (earlierBoundary >= 0) {
      // An earlier input or wait invalidates later AX targets from the old frame.
      const beforeAx = batch.slice(0, firstAx)
      next = adaptive ? oneInteraction(beforeAx) : beforeAx
    } else {
      // An AX click ends this frame's batch regardless of adaptive mode.
      next = batch.slice(0, firstAx + 1)
    }
  } else {
    next = adaptive ? oneInteraction(batch) : batch
  }
  if (adaptive && before != null && (frame == null || (frame === before && !allowUnchanged)) && next.some(isInput))
    throw Error('未观察到界面变化，无法确认操作结果，请检查屏幕')
  return next
}

function batchSignature(task, config) {
  const signature = JSON.stringify(task.pending.map((a) => [describe(a), a[ocrTarget]]))
  const allowSingle =
    task.pending.length === 1 &&
    (canRepeatClick(task, task.pending[0], config) || canRepeatNavigation(task, task.pending[0], config))
  if (
    !allowSingle &&
    task.previousBatch === signature &&
    (task.repeatedBatch || task.pending.some((a) => a.name === 'type'))
  ) {
    const fallbackError = Error('检测到连续重复的动作，请接管或换个说法')
    if (canRecoverValidation(task, config) && !task.pending.some((a) => a[ocrTarget] || isAxClick(a))) {
      throw new StalePlan('validation', {
        data: {
          rejectedAction: task.pending.map(describe).join(' → '),
          reason:
            'This batch repeats the previous step. Inspect the current screen and propose a different next action, or return done if the task is already satisfied.',
        },
        fallbackError,
      })
    }
    throw fallbackError
  }
  return signature
}

function scrubAxText(text, task) {
  if (typeof text !== 'string' || !text || !task?.axLabels?.size) return text
  const goalText = typeof task.goal === 'string' ? task.goal : JSON.stringify(task.goal ?? '')
  let out = text
  for (const label of [...task.axLabels].sort((a, b) => b.length - a.length)) {
    if (label.length >= 2 && !goalText.includes(label) && out.includes(label)) {
      out = out.replaceAll(label, '[control]')
    }
  }
  return out
}

function scrubAxAction(a, task) {
  if (!task?.axLabels?.size) return a
  if (a.review) {
    const scrubbed = scrubAxText(a.review, task).trim()
    a.review = scrubbed || '需要确认此操作'
  }
  if (a.expectedEffect) a.expectedEffect = scrubAxText(a.expectedEffect, task)
  if (a.label) a.label = scrubAxText(a.label, task)
  return a
}

// Keep the exact text for approval, dispatch and duplicate-input checks.
function sharedHistory(task) {
  if (!task.axLabels?.size) return task.history
  return task.history.map((a) => a.name === 'type' ? { ...a, text: scrubAxText(a.text, task) } : a)
}

function settleLiveTask(task, outcome) {
  if (!task?.live || task.live._settled) return
  task.live._settled = true
  task.live.settle?.(outcome)
}

const staleMessages = {
  capture_timeout: '屏幕画面读取超时，请重试',
  capture: '无法读取屏幕画面，请重试',
  display: '显示器状态持续变化，请稍后重试',
  target: '目标位置持续变化，请等界面稳定后重试',
  body: '界面持续变化，请等画面稳定后重试',
}

function liveErrorOutcome(task, error, dryRun = false) {
  const msg = error?.message || '操作中断'
  const executedActions = task.history.slice()
  const acted = !dryRun && task.history.some(isInput)
  // Once at least one real input was already dispatched to the OS, any
  // subsequent verification failure, focus switch or error MUST report
  // status="unknown" with executed=true so the model never retries blindly.
  if (acted) {
    const reason = /未观察到界面变化|未能确认目标变化/.test(msg)
      ? 'no_visible_change'
      : /无法确认目标窗口|目标窗口已切换/.test(msg)
        ? 'post_action_focus_lost'
        : 'post_action_unverified'
    return {
      status: 'unknown',
      reason,
      error: msg,
      executed: true,
      verified: false,
      uncertain: true,
      executedActions,
    }
  }
  if (/未观察到界面变化/.test(msg)) {
    return {
      status: 'unknown',
      reason: 'no_visible_change',
      error: msg,
      executed: false,
      verified: false,
      uncertain: true,
      executedActions,
    }
  }
  if (/无法确认目标窗口/.test(msg)) {
    return { status: 'failed', reason: 'focus_lost', error: msg, executed: false, executedActions }
  }
  if (/视觉核验|两次定位不一致/.test(msg)) {
    return { status: 'failed', reason: 'verification_failed', error: msg, executed: false, executedActions }
  }
  if (/仅标注模式|纯本地模式/.test(msg)) {
    return { status: 'rejected', reason: 'guide_only', error: msg, executed: false, executedActions }
  }
  if (error?.cause instanceof StalePlan || /目标已变化|界面持续变化/.test(msg)) {
    return { status: 'failed', reason: 'target_changed', error: msg, executed: false, executedActions }
  }
  return { status: 'failed', reason: 'error', error: msg, executed: false, executedActions }
}

// One local digest per observation. Neither the digest nor a previous frame
// is serialized into the provider request, activity report or chat history.
async function modelPlan(host, task, config, memory, signal, { focus, inputHeld, clearApproval }) {
  const { goal, revisions, history, rounds, activity, voice, before } = task
  let frame
  task.reviewer = null
  let adaptive = false
  let unchangedTurn = false
  if (focus === undefined && config.desktop && !config.guide) focus = host.focusToken?.()
  if (rounds === 1) {
    if (revisions && (focus === null || focus !== task.revisionTarget))
      throw Error('请在原窗口修改进行中的任务，或输入完整要求')
    if (config.reviseGoal) task.revisionTarget = focus
  }
  const turn = task.turn
  task.evidence = undefined
  function discardObservation() {
    task.axContext?.invalidate()
    task.axContext = null
  }
  discardObservation()
  const planTask = {
    watchFrame(frame, compact) {
      signal.throwIfAborted()
      if (config.desktop && host.watchPlanning) {
        turn.watch((options) =>
          host.watchPlanning({
            ...options, frame, compact, initialFocus: focus, baseline: task.evidence,
            strict: () => Boolean(turn.strictWatch),
          }),
        )
      }
    },
    isStreamPrefix: (actions) => turn.isPrefix(actions),
    streamActions(run, requestSignal, guarded) {
      const owner = config.desktop && host.previewAnnotation ? host.focusToken?.() : null
      const preview = owner == null ? null : {
        draw(a) {
          if (!inputHeld() && !task.flow?.hold && !focusChanged(host, owner))
            host.previewAnnotation(a)
        },
        clear: () => host.clearPreview?.(),
      }
      return turn.stream(run, requestSignal, guarded, preview)
    },
    goal: modelGoal(goal, revisions),
    history: sharedHistory(task),
    rounds,
    activity,
    voice,
    flow: task.flow,
    ...(task.live && { live: task.live }),
    inputAt: task.inputAt,
    priorEvidence: task.priorEvidence,
    ...(task.validationFeedback && { validationFeedback: task.validationFeedback }),
    recordEvidence(value) {
      signal.throwIfAborted()
      if (task.evidence != null && task.evidence !== value) discardObservation()
      task.evidence = value
    },
    recordObservation(observation) {
      signal.throwIfAborted()
      discardObservation()
      const ctx = createAxContext(observation)
      task.axContext = ctx
      if (!task.axLabels) task.axLabels = new Set()
      for (const label of ctx.exposedLabels()) task.axLabels.add(label)
      if (turn) turn.axContext = ctx
      return ctx
    },
    get axContext() {
      return task.axContext
    },
    useGoal(text) {
      signal.throwIfAborted()
      if (task.flow && text) task.goal = text
    },
    setReviewer(check) {
      signal.throwIfAborted()
      task.reviewer = check
    },
    config,
    memory: memory.slice(),
    unchanged: (hash) => before != null && hash === before,
    canVerifyGoal: () => before != null && frame != null && frame !== before,
    assertNextStep: (next) =>
      checkModelStep({ goal, revisions, history, before, frame, voice, flow: task.flow }, next, config),
    observe: ({ hash }) => {
      signal.throwIfAborted()
      if (frame != null && frame !== hash) discardObservation()
      frame = hash
    },
    // Inspect immediately, retry locally only when a mutation has not yet
    // appeared. Only the final sample goes through OCR or model inference.
    async observeAfterInput(capture, digest, sufficient) {
      adaptive = true
      const pauses = before != null && isInput(history.at(-1)) ? [0, 50, 150] : [0]
      let sample
      for (const pause of pauses) {
        if (pause) await delay(pause, signal)
        signal.throwIfAborted()
        // A click can open a new window. If the switch happened during
        // capture, discard the ambiguous sample and try the new target.
        if (focus !== undefined && pause) {
          const current = host.focusToken?.()
          if (current !== focus) clearApproval()
          focus = current
        }
        discardObservation()
        sample = await capture()
        signal.throwIfAborted()
        if (focusChanged(host, focus)) {
          clearApproval()
          if (pause !== pauses.at(-1)) continue
          throw Error('无法确认目标窗口，已取消输入')
        }
        frame = digest(sample)
        if (frame !== before && (!sufficient || sufficient(sample))) break
      }
      if (
        before != null &&
        frame != null &&
        frame === before &&
        (task.unchangedConsecutive ?? 0) === 0 &&
        canRecoverValidation({ ...task, frame }, config)
      ) {
        unchangedTurn = true
        if (!planTask.validationFeedback) {
          const prev = history.at(-1)
          planTask.validationFeedback = {
            ...(prev ? { rejectedAction: describe(prev) } : {}),
            reason:
              prev?.name === 'click'
                ? 'The previous click (' +
                  describe(prev) +
                  ') produced no visible change on the screen. If you clicked a text input to focus it, emit primary+a (if replacing) and type directly without clicking it again; otherwise adjust your coordinates or try another control.'
                : 'The previous action (' +
                  (prev ? describe(prev) : 'input') +
                  ') produced no visible change on the screen. Try a different control, adjusted coordinates, or another key, or explain why you are blocked.',
          }
        }
      }
      if (task.inputAt != null) host.timing?.('screenFeedback', task.inputAt)
      return sample
    },
  }
  let plan
  try {
    plan = await untilAbort(host.plan(planTask, signal), signal)
  } catch (error) {
    signal.throwIfAborted()
    if (isModelOutputError(error) && !turn.streaming && canRecoverValidation({ ...task, frame }, config)) {
      throw new StalePlan('validation', {
        data: {
          reason:
            error.message +
            ' Return ONLY valid minified JSON {"actions":[...]} with integer coordinates 0..1000 and allowed actions/keys.',
        },
        fallbackError: error,
      })
    }
    throw error
  }
  signal.throwIfAborted()
  turn.select(plan)
  const next = modelBatch(plan.map(action), adaptive && !config.guide, before, frame, unchangedTurn)
  task.adaptive = adaptive
  task.unchangedTurn = unchangedTurn
  task.focus = focus
  task.frame = frame
  task.inputAt = null
  return next
}

// One owner of the actuator at a time. Every await that can outlive its request
// is followed by an abort check, even for providers that ignore cancellation.
export class Session {
  constructor(
    host,
    publish,
    {
      countdownMs = COUNTDOWN_MS,
      roundsPerCheckpoint = ROUNDS_PER_CHECKPOINT,
      maxRounds = MAX_ROUNDS,
      stepsPerCheckpoint = STEPS_PER_CHECKPOINT,
      maxSteps = MAX_STEPS,
    } = {},
  ) {
    this.host = host
    this.publish = publish
    this.countdownMs = countdownMs
    this.roundsPerCheckpoint = roundsPerCheckpoint
    this.maxRounds = maxRounds
    this.stepsPerCheckpoint = stepsPerCheckpoint
    this.maxSteps = maxSteps
    this.config = { ...defaults }
    this.state = { phase: 'idle', text: '', step: 0 }
    this.memory = []
    this.seq = 0
    this.escAt = -Infinity
  }

  observeFocus(focus) {
    if (!this.task) return
    const prev = this.task.lastObservedFocus !== undefined ? this.task.lastObservedFocus : this.task.focus
    if (prev !== undefined && focus !== prev) {
      this.task.focusEpoch = (this.task.focusEpoch ?? 0) + 1
      this.task.verifiedTarget = null
    }
    this.task.lastObservedFocus = focus
    if (this.task.approvedFocus != null && this.task.approvedFocus !== focus) this.#setApprovedFocus()
  }

  // Approval can change between phase updates. Publish just the display name,
  // without replaying the phase or using the name to authorize an input.
  #setApprovedFocus(focus) {
    this.task.approvedFocus = focus
    const name = focus == null ? undefined : focusName(this.host, focus)
    if (this.state.approvedApp === name) return
    const { approvedApp, ...state } = this.state
    if (name) state.approvedApp = name
    this.state = state
    this.publish(state)
  }

  update(phase, text, extra = {}) {
    this.task?.activity.change(phase, extra.kind)
    if (this.task && ['done', 'error', 'idle'].includes(phase)) extra.report = this.task.activity.report()
    if (this.task?.approvedFocus != null && this.state.approvedApp) extra.approvedApp = this.state.approvedApp
    this.state = { phase, text, step: this.task?.history.length ?? 0, ...extra }
    this.publish(this.state)
  }

  interrupt(reason = 'cancelled') {
    if (this.task) {
      if (this.task.live) {
        const acted = !this.config.dryRun && this.task.history.some(isInput)
        settleLiveTask(
          this.task,
          this.task.inputInFlight || acted
            ? {
                status: 'unknown',
                reason: this.task.inputInFlight ? 'interrupted_in_flight' : 'interrupted_after_action',
                executed: acted,
                verified: false,
                uncertain: true,
                executedActions: this.task.history.slice(),
              }
            : {
                status: 'cancelled',
                reason,
                executed: false,
                executedActions: this.task.history.slice(),
              },
        )
      }
      this.task.axContext?.invalidate()
      this.task.axContext = null
      this.task.verifiedTarget = null
      this.task.turn?.abort()
      this.task.turn = null
      this.task.reviewer = null
      this.#setApprovedFocus()
    }
    this.approval?.clear?.()
    this.approval = null
    this.controller?.abort()
    this.controller = null
    this.host.cancel?.()
  }

  stop(message = '已停止', reason = 'cancelled') {
    this.scroll = null
    this.interrupt(reason)
    this.update('idle', message)
    this.task = null
  }

  forget() {
    this.stop('已重置记忆', 'cancelled')
    this.memory.length = 0
    this.host.forget?.()
  }

  escape(now = performance.now()) {
    if (now - this.escAt <= 1000 && now >= this.escAt) {
      this.escAt = -Infinity
      this.stop(undefined, 'escape')
      this.host.exit?.()
      return
    }
    this.escAt = now
    this.stop('再按一次 Esc 退出', 'escape')
  }

  takeOver(reason = '已由你接管') {
    if (!this.controller || !this.task) return
    this.interrupt('takeover')
    this.update('paused', reason)
  }

  holdVoiceInput(owner) {
    if (!this.controller || !this.task) return
    this.task.voiceEpoch = (this.task.voiceEpoch ?? 0) + 1
    const release = new AbortController()
    const previous = this.voiceHold
    const hold = (this.voiceHold = { task: this.task, owner, signal: release.signal, wake: () => release.abort() })
    // Rebind existing waiters to the new owner before retiring the old hold.
    previous?.wake()
    return () => {
      if (this.voiceHold === hold) this.voiceHold = null
      release.abort()
    }
  }

  async waitForVoiceInput(task, signal) {
    while (this.voiceHold?.task === task && !this.voiceHold.signal.aborted) {
      signal.throwIfAborted()
      const pending = AbortSignal.any([signal, this.voiceHold.signal])
      await new Promise((resolve) => pending.addEventListener('abort', resolve, { once: true }))
    }
    signal.throwIfAborted()
  }

  resume() {
    if (this.state.phase !== 'paused' || !this.task) return
    if (this.task.external) return this.stop('外部操作已中断，请重新下令')
    if (this.task.live) return this.stop('实时语音操作已中断，请重新下令')
    if (this.task.flow?.closed && !this.task.flow.finalText)
      return this.stop('语音步骤已中断，请重新下令')
    if (this.task.flow?.closed) {
      this.task.goal = this.task.flow.finalText
      this.task.flow = null
    }
    // The user may have changed the world. Re-observe instead of continuing a
    // model's stale coordinates. Offline commands retain their pending steps.
    // We cannot know whether an interrupted input landed or changed focus.
    // Never replay it or continue typing into an uncertain target.
    if (this.task.inputInFlight) {
      if (clicks.has(this.task.inputInFlight)) return this.stop('点击已中断，请重新下令')
      return this.stop('操作已中断，请重新下令')
    }
    if (this.task.checkpoint) {
      if (this.task.rounds >= this.task.roundLimit) {
        this.task.roundLimit = Math.min(this.maxRounds, this.task.roundLimit + this.roundsPerCheckpoint)
      }
      if (this.task.history.length >= this.task.stepLimit) {
        this.task.stepLimit = Math.min(this.maxSteps, this.task.stepLimit + this.stepsPerCheckpoint)
      }
      this.task.checkpoint = null
    }
    if (!this.task.local) this.task.pending = []
    return this.advance()
  }

  review(id, accept) {
    if (!this.approval || this.approval.id !== id) return
    if (!accept) {
      settleLiveTask(this.task, {
        status: 'rejected',
        reason: 'user_rejected',
        executed: false,
        executedActions: this.task?.history?.slice() ?? [],
      })
      return this.stop('已取消操作', 'user_rejected')
    }
    const { resolve } = this.approval
    this.approval = null
    resolve()
  }

  ask(a, signal, { grouped, required, messageReview, countdownAllowed = true, reviewReason = '' } = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const countdownMs = !required && countdownAllowed && canCountdown(a, this.config) ? this.countdownMs : 0
      let timer = null
      const clear = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }
      const cancel = () => {
        clear()
        if (this.approval?.id === id) this.approval = null
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.approval = {
        id,
        clear,
        resolve() {
          clear()
          signal.removeEventListener('abort', cancel)
          resolve()
        },
      }
      if (countdownMs > 0) {
        timer = setTimeout(() => this.review(id, true), countdownMs)
      }
      this.update('review', messageReview ? '确认发送消息' : describe(a), {
        id, review: a.review || reviewReason || '', countdownMs, ...(grouped && { taskReview: true, kind: a.name }),
        ...(messageReview && { messageReview }),
      })
    })
  }

  submit(text, { voice = false, voiceActivity, flow, route, live } = {}) {
    text = text.trim()
    if (!text || text.length > 2500) return this.stop('请输入 1 到 2500 个字符')
    if (
      !live &&
      (/^(停止|停下|取消|stop|cancel)[。.!！]?$/i.test(text) ||
        (this.config.desktop && withdrawnAddress(text)) ||
        ((this.config.mode === 'local' || (voice && this.config.incremental)) && withdrawn(text)))
    )
      return this.stop()
    if (!live && /^(继续|resume)[。.!！]?$/i.test(text) && this.state.phase === 'paused') return this.resume()
    const prev = this.task
    const correction =
      !live && this.config.reviseGoal ? (goalCorrection(text) ?? (route === 'revise' ? text : undefined)) : undefined
    let goal = text
    let revisions
    if (correction !== undefined) {
      if (!correction || !prev || prev.local) return this.stop('请在原窗口修改进行中的任务，或输入完整要求')
      goal = prev.goal
      revisions = [...(prev.revisions ?? []), correction]
      if (JSON.stringify(modelGoal(goal, revisions)).length > 2500)
        return this.stop('改口后的任务太长，请重新输入完整要求')
    }
    this.interrupt('superseded')
    if (prev && !revisions) this.remember(prev, '已被新指令打断')
    const previous = this.scroll
    this.scroll = null
    // Direct URL commands are accepted only here, from a complete user request.
    // Model actions and MCP actions cannot dispatch browser launches.
    const navigation =
      !live &&
      (this.host.openAddress || this.config.dryRun) &&
      this.config.desktop &&
      !this.config.guide &&
      this.config.quick !== false &&
      !revisions &&
      !flow?.started
        ? browserAddress(goal)
        : null
    this.task = {
      activity: (voice && !revisions && !navigation && voiceActivity) || new Activity(),
      goal,
      revisions,
      revisionTarget: revisions ? prev.revisionTarget : undefined,
      voice: Boolean(voice || live),
      flow: revisions || navigation || live ? undefined : flow,
      ...(live && { live }),
      history: [],
      pending: [],
      rounds: 0,
      roundLimit: this.roundsPerCheckpoint,
      stepLimit: this.stepsPerCheckpoint,
      checkpoint: null,
      local: !live && (this.config.mode === 'local' || !!navigation),
      ...(navigation && { navigation, external: true }),
    }
    // A local follow-up can only use the immediately preceding scroll. Never
    // include its direction or timestamp in the task given to a model planner.
    return this.advance(previous)
  }

  // Only our local parser can create deferred OCR steps. Never send an external
  // command to the desktop's selected cloud planner or resume it after takeover.
  submitLocalCommand(text, { onAccepted } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 2500) {
      throw Error('请输入 1 到 2500 个字符')
    }
    const plan = planLocal(text.trim())
    // The last step is the local parser's completion marker.
    if (plan.length - 1 > 8) throw Error('每次必须提供 1 到 8 个动作')
    return this.#startExternal(plan, text, { onAccepted })
  }

  submitActions(list, goal = 'MCP action', options = {}) {
    if (!Array.isArray(list) || !list.length || list.length > 8) {
      throw Error('每次必须提供 1 到 8 个动作')
    }
    if (
      list.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item[axTarget] !== undefined || item.target !== undefined || item.observationId !== undefined),
      )
    ) {
      throw Error('外部动作暂不支持无障碍目标标识')
    }
    const validated = list.map(action)
    if (validated.slice(0, -1).some((a) => a.name === 'done')) {
      throw Error('结束动作必须排在最后')
    }
    if (validated.at(-1).name !== 'done') validated.push({ name: 'done', text: '已完成' })
    if (validated.slice(0, -2).some((a) => a.name === 'movePanel'))
      throw Error('移动控制条后请重新观察屏幕再提交动作')
    return this.#startExternal(validated, goal, options)
  }

  #startExternal(pending, goal, { onAccepted, prepare, assertTarget }) {
    if (
      this.config.guide &&
      pending.some((a) => !visibleOnly.has(a.name === 'locate' ? a.gesture : a.name))
    ) {
      throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
    }
    if (!this.config.localOcr && pending.some((a) => a.name === 'locate')) {
      throw Error('请在设置中启用本地文字定位')
    }
    onAccepted?.()
    const prev = this.task
    this.interrupt()
    if (prev) this.remember(prev, '已被新指令打断')
    this.scroll = null
    this.task = {
      activity: new Activity(),
      goal: String(goal || 'MCP action').slice(0, 200),
      voice: false,
      history: [],
      pending,
      prepare,
      assertTarget,
      rounds: 1,
      roundLimit: this.roundsPerCheckpoint,
      stepLimit: this.stepsPerCheckpoint,
      checkpoint: null,
      local: true,
      external: true,
    }
    return this.advance()
  }

  remember(task, result) {
    if (task.external || (task.local && this.config.mode !== 'local')) return
    this.memory.push({
      goal: modelGoal(task.goal, task.revisions),
      actions: sharedHistory(task).slice(-5).map(describe),
      result: scrubAxText(result, task),
    })
    if (this.memory.length > 4) this.memory.shift()
  }

  async advance(previous) {
    const cfg = { ...this.config }
    const task = this.task
    const controller = (this.controller = new AbortController())
    let stale = 0, progress = task.history.length
    for (;;) {
      try {
        await this.runTask(task, cfg, previous, controller.signal)
        return
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof StalePlan && !task.inputInFlight) {
          if (task.turn) {
            this.host.timing?.('planInterrupted', task.turn.started)
            this.host.timing?.('invalidated' + error.reason, task.turn.started)
          }
          task.axContext?.invalidate()
          task.axContext = null
          task.verifiedTarget = null
          task.turn?.abort(error)
          task.turn = null
          task.reviewer = null
          this.#setApprovedFocus()
          task.pending = []
          this.host.discardPlan?.(task)
          if (error.reason === 'focus') {
            const acted = task.history.some(isInput)
            settleLiveTask(
              task,
              acted
                ? {
                    status: 'unknown',
                    reason: 'post_action_focus_lost',
                    error: '目标窗口已切换，请确认后继续',
                    executed: true,
                    verified: false,
                    uncertain: true,
                    executedActions: task.history.slice(),
                  }
                : {
                    status: 'failed',
                    reason: 'focus_lost',
                    error: '目标窗口已切换，请确认后继续',
                    executed: false,
                    executedActions: task.history.slice(),
                  },
            )
            return this.takeOver('目标窗口已切换，请确认后继续')
          }
          if (progress !== task.history.length) {
            stale = 0
            progress = task.history.length
          }
          if (error.feedback) {
            if (task.validationFeedback) {
              error = error.feedback.fallbackError ?? Error('检测到连续重复的动作，请接管或换个说法')
            } else {
              task.validationFeedback = error.feedback.data
              continue
            }
          } else if (++stale <= 2) continue
          else error = Error(staleMessages[error.reason] ?? staleMessages.body, { cause: error })
        }
        settleLiveTask(task, liveErrorOutcome(task, error, cfg.dryRun))
        this.interrupt()
        this.update('error', scrubAxText(error.message || '操作中断', task))
        this.task = null
        return
      }
    }
  }

  async runTask(task, cfg, previous, parent) {
    // Start external preflight under the same cancellation as the input it guards.
    if (task.prepare) {
      await untilAbort(task.prepare(parent), parent)
      parent.throwIfAborted()
      task.assertTarget?.()
    }
    if (task.navigation) {
      task.activity.route = 'local'
      if (cfg.dryRun) {
        const summary = '预演：打开网址 ' + task.navigation.url + '（未执行真实输入）'
        this.host.previewAnnotation?.({
          name: 'mark',
          x: 500,
          y: 500,
          shape: 'label',
          color: 'blue',
          label: '预演：打开网址',
          preview: true,
        })
        this.update('done', summary, { dryRun: true, executed: false })
        this.controller = this.task = null
        return
      }
      this.update('running', '正在打开网址', { kind: 'navigate' })
      parent.throwIfAborted()
      await untilAbort(this.host.openAddress(task.navigation, parent), parent)
      parent.throwIfAborted()
      this.update('done', '已将网址交给浏览器')
      this.controller = this.task = null
      return
    }
    while (true) {
      parent.throwIfAborted()
      let signature
      if (!task.pending.length && task.turn) {
        const candidate = await task.turn.next()
        parent.throwIfAborted()
        if (candidate) task.pending.push(candidate)
        else {
          task.turn.abort()
          task.turn = null
        }
      }
      if (!task.pending.length) {
        const signal = parent
        if (task.rounds >= this.maxRounds) throw Error('已达到 ' + this.maxRounds + ' 轮上限，请重新下令')
        if (task.rounds >= task.roundLimit) {
          task.checkpoint = 'rounds'
          task.pending = []
          this.interrupt()
          this.update('paused', '已完成 ' + task.rounds + ' 轮操作，请确认进度后点「继续执行」', {
            checkpoint: true,
          })
          return
        }
        task.rounds++
        // Sample an existing grant before publishing thinking, then use that
        // same observation as the next plan's initial focus.
        const focus = task.approvedFocus != null ? this.host.focusToken?.() : undefined
        if (task.approvedFocus !== focus) task.approvedFocus = undefined
        this.update('thinking', task.revisions?.at(-1) ?? task.goal)
        signal.throwIfAborted()
        task.activity.route = 'local'
        const quick = !task.live && task.rounds === 1 && !task.flow && !task.revisions ? quickPlan(task.goal, cfg, previous) : null
        task.local = !task.live && (cfg.mode === 'local' || !!quick)
        if (!task.local) task.activity.route = task.live ? (task.live.provider || 'gemini-live') : cfg.mode
        if (!task.local) task.turn = new PlanningTurn(parent, this.host.timing)
        const next =
          quick ??
          (task.local
            ? planLocal(task.goal, this.host.anchors?.(), { voice: task.voice })
            : await modelPlan(this.host, task, cfg, this.memory, task.turn.signal, {
                focus,
                inputHeld: () => this.voiceHold?.task === task,
                clearApproval: () => this.#setApprovedFocus(),
              }))
        signal.throwIfAborted()
        task.pending = next
        if (!task.pending.length) throw Error('没有可执行的动作')
        if (!task.local) signature = batchSignature(task, cfg)
        if (
          cfg.guide &&
          task.pending.some((a) => !visibleOnly.has(a.name === 'locate' ? a.gesture : a.name))
        ) {
          throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
        }
      }
      const signal = task.turn?.signal ?? parent
      signal.throwIfAborted()
      let a = scrubAxAction(task.pending[0], task)
      if (a.name === 'locate') {
        if (!cfg.desktop || !cfg.localOcr) throw Error('请在设置中启用本地文字定位')
        this.update('thinking', a.label)
        signal.throwIfAborted()
        a = action(await this.host.locate(a, signal))
        signal.throwIfAborted()
        if (a.name !== task.pending[0].gesture) throw Error('文字定位结果无效')
      }
      if (a.name === 'movePanel' && !cfg.desktop) throw Error('只能在桌面模式下移动控制条')
      if (cfg.guide && !visibleOnly.has(a.name)) throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
      if (!task.local) checkModelStep(task, a, cfg)
      if (a.name === 'done') {
        await task.turn?.check(a)
        signal.throwIfAborted()
        task.axContext?.invalidate()
        task.axContext = null
        task.turn?.abort()
        if (!cfg.dryRun && task.local && !task.external && task.history.length === 1 && task.history[0].name === 'scroll') {
          const first = task.history[0]
          const horizontal = Boolean(first.dx && !first.dy)
          this.scroll = {
            axis: horizontal ? 'x' : 'y',
            direction: Math.sign(horizontal ? first.dx : first.dy),
            time: performance.now(),
          }
        }
        const cleanDone = scrubAxText(a.text, task)
        this.remember(task, cleanDone)
        task.approvedFocus = undefined
        if (task.live) {
          if (cfg.dryRun) {
            settleLiveTask(task, {
              status: 'previewed',
              reason: 'dry_run',
              dryRun: true,
              executed: false,
              verified: false,
              executedActions: task.history.slice(),
            })
          } else {
            const requestedInputs = Array.isArray(task.live.actions) ? task.live.actions.filter(isInput) : []
            const executedInputs = task.history.filter(isInput)
            if (requestedInputs.length > 0 && executedInputs.length < requestedInputs.length) {
              settleLiveTask(task, {
                status: executedInputs.length > 0 ? 'partial' : 'failed',
                reason: executedInputs.length > 0 ? 'partial_execution' : 'not_executed',
                executed: executedInputs.length > 0,
                verified: executedInputs.length > 0,
                executedActions: task.history.slice(),
                unexecutedActions: requestedInputs.slice(executedInputs.length),
              })
            } else {
              settleLiveTask(task, {
                status: 'executed',
                reason: 'ok',
                executed: true,
                verified: true,
                executedActions: task.history.slice(),
              })
            }
          }
        }
        if (cfg.dryRun) {
          const previewed = task.history.filter((step) => !visibleOnly.has(step.name)).map(describe)
          const message = previewed.length
            ? '预演完成（未执行真实输入）：' + previewed.join(' → ')
            : cleanDone
          this.update('done', message, { dryRun: true, executed: false, previewed })
        } else {
          this.update('done', cleanDone)
        }
        parent.throwIfAborted()
        this.controller = this.task = null
        return
      }
      if (task.history.length >= this.maxSteps) throw Error('已达到 ' + this.maxSteps + ' 步上限，请重新下令')
      if (task.history.length >= task.stepLimit) {
        task.checkpoint = 'steps'
        task.pending = []
        this.interrupt()
        this.update('paused', '已完成 ' + task.history.length + ' 步操作，请确认进度后点「继续执行」', {
          checkpoint: true,
        })
        return
      }
      const focus =
        cfg.desktop && !visibleOnly.has(a.name)
          ? task.local
            ? this.host.focusToken?.()
            : task.focus
          : undefined
      const startFocusEpoch = task.focusEpoch ?? 0
      if (focus !== undefined) task.lastObservedFocus = focus
      let reuseApproval = false
      const assertFocus = () => {
        if (task.flow?.hold) throw Error('指令未确认，已暂停操作')
        // A focus change during review or revalidation revokes approval even if the app returns.
        if (
          focusChanged(this.host, focus) ||
          (focus !== undefined && (task.focusEpoch ?? 0) !== startFocusEpoch) ||
          (reuseApproval && task.approvedFocus !== focus)
        )
          throw Error('无法确认目标窗口，已取消输入')
      }
      // A second model call runs alongside the human decision. It only
      // has veto power. Never release a stale approval after a takeover.
      const crossCheck = cfg.brain === 'dual' && !task.local && clicks.has(a.name)
      if (crossCheck && !task.reviewer) throw Error('视觉核验未完成，已取消点击')
      const checked = (cfg.fastDecision || task.turn?.streaming) && crossCheck
        ? Promise.resolve(task.reviewer(a, signal)).then(() => null, (error) => error)
        : null
      const verifyTarget = async () => {
        if (!checked) return task.reviewer(a, signal)
        const error = await checked
        if (error) throw error
      }
      const explicitPolicy = isValidAskPolicy(cfg.askPolicy) ? cfg.askPolicy : null
      const groupReview =
        !explicitPolicy && cfg.taskReview && cfg.desktop && !task.local && !task.voice && !task.flow
      const groupKeyboard = groupReview && focus != null
      const hitsProtected = (act) => {
        const axArea = task.axContext?.scope?.area
        if (!cfg.desktop || axArea == null) return false
        if (act.name === 'drag' && act.x != null && act.x2 != null) {
          return task.axContext.hitsProtectedDrag(
            toPoint(act, axArea),
            toPoint({ x: act.x2, y: act.y2 }, axArea),
          )
        }
        return (
          !isAxClick(act) &&
          clicks.has(act.name) &&
          act.x != null &&
          task.axContext.hitsProtected(toPoint(act, axArea))
        )
      }
      if (cfg.fastDecision && !task.local && isInput(a)) {
        if (task.flow?.hold) await task.flow.wait(signal, true)
        assertFocus()
        // A fresh sample and the risk vote are independent read-only work.
        // The approved input still needs its own post-review check.
        const prevAx = a[axTarget]
        const allowGroupedRisk = groupKeyboard && !isAxClick(a) && !hitsProtected(a)
        const [assessed] = await untilAbort(Promise.all([
          this.host.assessAction(a, task, signal, allowGroupedRisk),
          task.turn?.check(a),
        ]), signal)
        if (prevAx && assessed && !assessed[axTarget]) {
          const rebuilt = action({ ...assessed, [axTarget]: prevAx })
          if (assessed[actionRisk] !== undefined) {
            Object.defineProperty(rebuilt, actionRisk, { value: assessed[actionRisk], enumerable: false, configurable: true })
          }
          if (assessed[lowRiskClick]) rebuilt[lowRiskClick] = true
          a = rebuilt
        } else a = assessed
        signal.throwIfAborted()
      }
      const axClick = isAxClick(a)
      let resolvedAx = null
      if (axClick) {
        const resolved = resolveAxBinding(a, task.axContext)
        if (!resolved || !task.axContext.lock(resolved.id)) throw new StalePlan('ax')
        const entry = task.axContext.lookup(resolved.id)
        resolvedAx = { ...resolved, candidate: entry?.candidate ?? null }
      }
      const needsSingleLabel =
        !cfg.fastDecision &&
        !cfg.axTree &&
        cfg.desktop &&
        !task.local &&
        !axClick &&
        clicks.has(a.name) &&
        a.x != null &&
        !a[ocrTarget] &&
        !a[observedLabel] &&
        (explicitPolicy === 'smart' || explicitPolicy === 'turbo' || cfg.autoOrdinary || cfg.turbo) &&
        typeof this.host.observeLabel === 'function'
      if (needsSingleLabel) {
        const label = await untilAbort(this.host.observeLabel(a, task, signal), signal)
        signal.throwIfAborted()
        if (typeof label === 'string' && label.trim()) a[observedLabel] = label.trim()
      }
      const protectedHit = hitsProtected(a)
      const sameApprovedFocus = task.approvedFocus === focus && focus != null
      const isOrdinaryLegacyClick = (act) => !isAxClick(act) && !hitsProtected(act) &&
        cfg.desktop && !explicitPolicy && cfg.fastClicks && act.name === 'click' &&
        !act.review && !act.messageReview && !act[ocrTarget] && !task.voice && !task.flow
      if (
        task.turn?.streaming &&
        groupKeyboard &&
        !sameApprovedFocus &&
        !explicitPolicy &&
        !cfg.autoOrdinary &&
        !cfg.turbo &&
        cfg.brain === 'single' &&
        !crossCheck &&
        isOrdinaryLegacyClick(a)
      ) {
        const suffix = await task.turn.finish()
        signal.throwIfAborted()
        if (suffix) {
          task.pending = modelBatch(suffix, task.adaptive && !cfg.guide, task.before, task.frame, task.unchangedTurn)
          signature = batchSignature(task, cfg)
          a = task.pending[0]
        }
      }
      const needsBatchKeyboardConsent =
        groupKeyboard && !sameApprovedFocus && task.pending.some((p) => p !== a && canShareTaskApproval(p))
      const hasAxContext = Boolean(task.axContext?.active && !task.axContext.consumed)
      const sensitiveFocused = Boolean(hasAxContext && task.axContext.sensitiveFocused)
      const axControls = task.axContext?.promptControls?.()
      const focusedControls = axControls?.filter((c) => c.focused === true) ?? []
      const axFocusedControl = focusedControls.length === 1 ? focusedControls[0] : null
      const activeFocusName = focus != null ? focusName(this.host, focus) : undefined
      const resolvedRisk = cfg.fastDecision
        ? a[actionRisk] ?? (a[lowRiskClick] ? 'low' : a.review ? 'needs_review' : null)
        : null
      const approvalContext = {
        draft: explicitPolicy === 'turbo' && a.messageReview ? justTypedDraft(task.history, true) : '',
        previousSend: task.previousSend,
        sensitiveDraft: task.sensitiveDraft,
        local: task.local,
        external: task.external,
        voice: task.voice,
        flow: !!task.flow,
        focus,
        focusName: activeFocusName,
        axClick,
        hasAxContext,
        sensitiveFocused,
        axBinding: resolvedAx?.binding ?? null,
        axCandidate: resolvedAx?.candidate ?? null,
        axFocusedControl,
        observedLabel: a[observedLabel],
        ocrTarget: a[ocrTarget],
        protectedHit,
        verifiedTarget: task.verifiedTarget,
        sameApprovedFocus,
        groupReview,
        groupKeyboard,
        canShareTaskApproval: canShareTaskApproval(a),
        needsBatchKeyboardConsent,
        risk: resolvedRisk,
        lowRiskClick: Boolean(a[lowRiskClick]),
        crossCheck,
      }
      const decision = evaluateApproval(a, cfg, approvalContext)
      const review = decision.requiresReview
      const strictWatch = Boolean(decision.safetyFloor || resolvedRisk === 'unknown')
      if (task.turn) task.turn.strictWatch = strictWatch
      const startApproval = decision.allowGrouped
      reuseApproval = decision.reuseApproval
      if (decision.safetyFloor || (!decision.reuseApproval && !decision.autoAllowed) || !sameApprovedFocus) {
        this.#setApprovedFocus()
      }
      const recheckTarget =
        axClick ||
        (task.evidence &&
          clicks.has(a.name) &&
          this.host.recheck &&
          (review || decision.policy === 'smart' || decision.policy === 'turbo'))
      if (task.turn && a.name !== 'wait' && a.name !== 'movePanel') {
        // The parallel capture may predate a risk vote that made this click sensitive.
        if (!cfg.fastDecision || !isInput(a) || (strictWatch && clicks.has(a.name)))
          await task.turn.check(a)
        signal.throwIfAborted()
        task.turn.preview = !!(review && a.x != null && this.host.preview)
        // Do not mistake our own annotation for an obscured click target.
        if (visibleOnly.has(a.name)) task.turn.target = undefined
      }
      if (review) {
        if (task.flow?.hold) await task.flow.wait(signal, true)
        assertFocus()
        this.host.preview?.(a)
        signal.throwIfAborted()
        const start = performance.now()
        const approval = this.ask(a, signal, {
          grouped: startApproval,
          required:
            Boolean(decision.safetyFloor) ||
            !decision.allowCountdown ||
            groupReview ||
            explicitPolicy != null ||
            cfg.autoOrdinary ||
            cfg.turbo ||
            axClick ||
            protectedHit ||
            !!a.messageReview,
          countdownAllowed: decision.allowCountdown,
          reviewReason: decision.reviewReason,
          messageReview: a.messageReview,
        }).then(() => {
          signal.throwIfAborted()
          this.host.timing?.('approval', start)
          if (crossCheck) this.update('thinking', '正在核对点击位置…', { checkingTarget: true })
        })
        if (crossCheck) await untilAbort(Promise.all([approval, verifyTarget()]), signal)
        else await approval
      } else if (crossCheck) await untilAbort(verifyTarget(), signal)
      signal.throwIfAborted()
      if (review || crossCheck) task.reviewer = null
      // A wait or panel move is also a boundary. Do not take a subsequent click from
      // the old frame just because the two actions arrived separately.
      if (
        task.turn &&
        (!visibleOnly.has(a.name) ||
          a.name === 'movePanel' ||
          (a.name === 'wait' && task.turn.streaming))
      ) {
        const suffix = await task.turn.finish()
        signal.throwIfAborted()
        if (suffix) {
          // A streamed click may be followed by one field edit. Keep
          // exactly the same one-interaction boundary as a JSON plan.
          task.pending = modelBatch(suffix, task.adaptive && !cfg.guide, task.before, task.frame, task.unchangedTurn)
          signature = batchSignature(task, cfg)
        }
        if (axClick && !resolveAxBinding(a, task.axContext)) throw new StalePlan('ax')
        if (a.name === 'movePanel') {
          task.turn.stopWatching()
        } else if (a.name !== 'wait') {
          // The approval badge masks the point. Remove it before looking
          // there again. The native click checks below already do this and
          // wait for the compositor, so avoid a duplicate acquisition.
          const nativeCheck = (cfg.fastDecision && isInput(a)) || recheckTarget
          if (!nativeCheck && task.turn.watcher && (review || suffix || crossCheck)) {
            if (task.turn.preview) {
              this.host.clearPreview?.()
              await delay(40, signal)
              task.turn.preview = false
            }
            await task.turn.check(a)
            signal.throwIfAborted()
          }
          task.turn.stopWatching()
        }
      }
      const guardVoice = (cfg.fastDecision || task.voice || !!task.flow) && isInput(a)
      const needsRevalidate = cfg.fastDecision && !task.local && isInput(a)
      let announced = false
      for (;;) {
        if (guardVoice) await this.waitForVoiceInput(task, signal)
        if (task.flow?.hold) await task.flow.wait(signal, true)
        signal.throwIfAborted()
        const epoch = task.voiceEpoch
        if (needsRevalidate) {
          if (axClick && (task.evidence == null || typeof this.host.revalidatePlan !== 'function')) {
            throw Error('缺少目标复检证据，已取消点击')
          }
          assertFocus()
          if (axClick) this.host.clearPreview?.()
          const current = await untilAbort(this.host.revalidatePlan(a, task, signal), signal)
          signal.throwIfAborted()
          if (!current) throw new StalePlan('revalidation')
        } else if (recheckTarget) {
          if (axClick && (task.evidence == null || typeof this.host.recheck !== 'function')) {
            throw Error('缺少目标复检证据，已取消点击')
          }
          assertFocus()
          if (axClick) this.host.clearPreview?.()
          await untilAbort(this.host.recheck(task.evidence, a, signal, cfg.speed === 'fast' && !cfg.localOcr), signal)
          signal.throwIfAborted()
        }
        if (!announced) this.update('running', describe(a), { kind: a.name })
        announced = true
        signal.throwIfAborted()
        // A voice hold can begin and end during the final capture. Refresh
        // the evidence once it clears, even if no new command was submitted.
        if (task.flow?.hold) continue
        if (!guardVoice || (epoch === task.voiceEpoch && this.voiceHold?.task !== task)) break
      }
      assertFocus()
      if (axClick && !resolveAxBinding(a, task.axContext)) throw new StalePlan('ax')
      if (startApproval && review) {
        this.#setApprovedFocus(focus)
        signal.throwIfAborted()
      }
      // A takeover can discard an unapproved plan. Count the batch only at its first dispatch.
      if (signature !== undefined) {
        task.repeatedBatch = task.previousBatch === signature
        task.previousBatch = signature
      }
      // Dequeue before dispatch so a partially delivered key or drag isn't replayed.
      task.inputInFlight = !cfg.dryRun && isInput(a) ? a.name : null
      if (task.live && task.inputInFlight) task.live.inputStarted = true
      task.pending.shift()
      let dispatchEpoch = task.voiceEpoch
      // The endpoint of the SAME utterance can land during pointer travel.
      // Only resume a still-identical issued clause after final ASR and a
      // new screen check. New speech, a revision or a second hold still vetoes.
      const issued = guardVoice && a.name === 'click' && task.flow?.issued
      const beforePress = issued ? async () => {
        const hold = this.voiceHold
        if (hold?.task !== task || hold.owner !== task.flow || task.flow.ended ||
            task.voiceEpoch !== (dispatchEpoch ?? 0) + 1) return
        const epoch = task.voiceEpoch
        await this.waitForVoiceInput(task, signal)
        const flow = task.flow
        if (flow.closed || !flow.ended || flow.issued !== issued || flow.units[flow.index]?.key !== issued.key ||
            epoch !== task.voiceEpoch) throw Error('指令已更改，已暂停操作')
        assertFocus()
        if (needsRevalidate) {
          if (!await untilAbort(this.host.revalidatePlan(a, task, signal), signal))
            throw Error('目标已变化，请重新下令')
        } else if (task.evidence && typeof this.host.recheck === 'function') {
          await untilAbort(this.host.recheck(task.evidence, a, signal, cfg.speed === 'fast' && !cfg.localOcr), signal)
        }
        signal.throwIfAborted()
        dispatchEpoch = epoch
      } : undefined
      let verifyAx
      if (axClick) {
        const resolved = resolveAxBinding(a, task.axContext)
        if (!resolved) throw Error('无障碍目标绑定已失效')
        const { ctx, id, binding } = resolved
        const assertBinding = () => {
          if (this.task !== task || task.axContext !== ctx || !resolveAxBinding(a, ctx)) {
            throw Error('无障碍目标绑定已失效')
          }
        }
        const runHitTest = typeof this.host.hitTest === 'function' ? this.host.hitTest.bind(this.host) : null
        verifyAx = {
          binding,
          scope: ctx.scope,
          assertBinding,
          ...(runHitTest
            ? {
                hitTest(req, sig) {
                  assertBinding()
                  return runHitTest({ binding, ...req }, sig)
                },
              }
            : {}),
        }
      } else if (
        cfg.desktop &&
        (clicks.has(a.name) || a.name === 'drag') &&
        !protectedHit &&
        task.axContext?.protectedRects?.length > 0
      ) {
        const ctx = task.axContext
        verifyAx = {
          checkProtected: (pt) => ctx.hitsProtected(pt),
          checkProtectedDrag: (start, end) => ctx.hitsProtectedDrag(start, end),
        }
      }
      if (a.name === 'wait') await delay(a.ms, signal)
      else {
        try {
          await this.host.perform(
            a,
            cfg,
            signal,
            (position) => {
              // A new utterance can start during pointer travel or focus restore.
              // Never send a key or mouse-down on the preceding approval then.
              if (guardVoice && (dispatchEpoch !== task.voiceEpoch || this.voiceHold?.task === task))
                throw Error('指令未确认，已暂停操作')
              if (axClick) verifyAx.assertBinding()
              assertFocus()
              task.assertTarget?.(position)
            },
            beforePress,
            verifyAx,
          )
        } finally {
          if (axClick) {
            task.axContext?.consume(a[axTarget].id)
            task.axContext = null
          }
        }
      }
      signal.throwIfAborted()
      if (!task.local && task.inputInFlight) {
        // Only a dispatched input advances the comparison baseline.
        task.priorEvidence = task.evidence
        task.before = task.frame
        task.unchangedConsecutive = task.unchangedTurn ? (task.unchangedConsecutive ?? 0) + 1 : 0
        task.inputAt = performance.now()
        if (cfg.fastDecision) this.host.recordAction(a, task)
        // Clicking into an inactive window can legitimately change focus.
        // Confirm its contents before proposing any follow-up keystrokes.
        if (focusChanged(this.host, focus)) {
          this.#setApprovedFocus()
          task.verifiedTarget = null
          if (a.name === 'click' && task.pending.some(isInput)) task.pending = []
        } else if (a.name === 'click' && focus != null) {
          if (axClick && resolvedAx) {
            const label = String(resolvedAx.binding?.name || resolvedAx.candidate?.name || '').trim()
            const role = String(resolvedAx.binding?.role || resolvedAx.candidate?.role || '').trim()
            const subrole = String(resolvedAx.binding?.subrole || '').trim()
            task.verifiedTarget =
              !isSensitiveRole(role, subrole) && !isSensitiveLabel(label)
                ? { focus, role, subrole, label, editable: isEditableRole(role) || isEditableLabel(label) }
                : null
          } else if (a[observedLabel] || a[ocrTarget]) {
            const label = String(a[observedLabel] || a[ocrTarget] || '').trim()
            task.verifiedTarget =
              label && !isSensitiveLabel(label)
                ? { focus, role: '', subrole: '', label, editable: isEditableLabel(label) }
                : null
          } else {
            task.verifiedTarget = null
          }
        } else if (a.name === 'key' && focusShiftKeys.has(a.key)) {
          task.verifiedTarget = null
        }
      }
      task.inputInFlight = null
      task.validationFeedback = null
      task.history.push(a)
      // Keep only risk flags across clicks, scrolling and cursor movement. A failed
      // or rejected action must never clear the pending draft or count as a send.
      if (explicitPolicy === 'turbo') {
        if (a.name === 'type') {
          task.previousSend = false
          task.sensitiveDraft ||= needsDraftReview(a.text) || needsDraftReview(justTypedDraft(task.history, true))
        } else if (a.name === 'key' && a.key === 'shift+enter') {
          task.sensitiveDraft = true
        } else if (isSendAction(a, approvalContext)) {
          task.previousSend = true
          task.sensitiveDraft = false
        }
      }
      if (task.live) {
        task.live.inputStarted = false
        task.live.executedActions = task.history.slice()
      }
      // An explicit wait or panel move already settled the screen for the next observation.
      if (
        a.name !== 'wait' &&
        a.name !== 'movePanel' &&
        ((!task.local && !task.pending.length && !(task.adaptive && isInput(a))) ||
          task.pending[0]?.name === 'locate')
      ) {
        const simple = ['move', 'type', 'mark', 'clear'].includes(a.name)
        const fastClick = !task.local && a.name === 'click' && task.frame != null
        const settleMs = simple ? 72 : fastClick ? 80 : 160
        await delay(cfg.speed === 'fast' ? settleMs : 160, signal)
      }
    }
  }
}
