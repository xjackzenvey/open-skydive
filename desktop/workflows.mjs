// Desktop private persistence (atomic 0600 workflows.json) and stepwise
// semantic relocation + verification runner aligned with local AX access.
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { action, modelAction, observedLabel, toPoint } from '../src/actions.mjs'
import {
  MAX_WORKFLOWS,
  WORKFLOW_SCHEMA_VERSION,
  assertNoSensitivePayload,
  assertSafeObjectTree,
  assertWorkflowInputFocus,
  assertWorkflowScope,
  buildNonPointerWorkflowAction,
  canvasStateChanged,
  exportWorkflowJson,
  findWorkflowByNameOrId,
  importWorkflowJson,
  isSameFocusOwner,
  matchSemanticControl,
  parseWorkflowTrigger,
  renderWorkflowSteps,
  resolveCanvasWorkflowStep,
  resolveWorkflowParams,
  validateWorkflow,
  validateWorkflowStore,
} from '../src/workflows.mjs'
import { defaultWindowsAcl, verifyWindowsSddl } from './bridge.mjs'

const MAX_STORE_BYTES = 512 * 1024
const PERMISSION_ERROR_ZH = '无法确保工作流文件的当前用户私有权限，已拒绝写入'
const POINTER_ACTIONS = new Set(['click', 'doubleClick', 'rightClick', 'drag', 'mark', 'arrow', 'move'])
const NON_MUTATING_ACTIONS = new Set(['wait', 'mark', 'arrow', 'clear', 'move'])

function currentUid(getuid = process.getuid) {
  return typeof getuid === 'function' ? getuid() : null
}

function assertRegularPrivateFile(filePath, { platform, getuid, windowsAcl }) {
  const st = lstatSync(filePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw Error(PERMISSION_ERROR_ZH)
  }
  if (platform === 'win32') {
    if (windowsAcl) {
      const sid = windowsAcl.getCurrentUserSid()
      const check = windowsAcl.verify?.(windowsAcl.readSddl(filePath), sid)
      if (check && !check.ok) throw Error(PERMISSION_ERROR_ZH)
    }
    return
  }
  const uid = currentUid(getuid)
  if ((uid !== null && st.uid !== uid) || (st.mode & 0o777) !== 0o600) {
    throw Error(PERMISSION_ERROR_ZH)
  }
}

export function createWorkflowStore({
  directory,
  fileName = 'workflows.json',
  platform = process.platform,
  getuid = process.getuid,
  windowsAcl = platform === 'win32' ? { ...defaultWindowsAcl(), verify: verifyWindowsSddl } : null,
} = {}) {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw Error('工作流存储目录无效')
  }
  const filePath = join(directory, fileName)

  function readStore() {
    const dirProbe = lstatSync(directory, { throwIfNoEntry: false })
    if (!dirProbe) return { version: WORKFLOW_SCHEMA_VERSION, workflows: [] }
    if (dirProbe.isSymbolicLink() || !dirProbe.isDirectory()) {
      throw Error('工作流存储目录无效（已拒绝符号链接）')
    }
    const probe = lstatSync(filePath, { throwIfNoEntry: false })
    if (!probe) return { version: WORKFLOW_SCHEMA_VERSION, workflows: [] }
    if (probe.isSymbolicLink() || !probe.isFile()) {
      throw Error('工作流文件必须是普通文件（已拒绝符号链接）')
    }
    if (probe.size > MAX_STORE_BYTES) {
      throw Error('工作流文件体积超出限制')
    }
    if (platform === 'win32') assertRegularPrivateFile(filePath, { platform, windowsAcl })
    let fd
    let raw
    try {
      const flags = constants.O_RDONLY | (platform !== 'win32' && constants.O_NOFOLLOW ? constants.O_NOFOLLOW : 0)
      fd = openSync(filePath, flags)
      const st = fstatSync(fd)
      if (!st.isFile() || st.size > MAX_STORE_BYTES) {
        throw Error('工作流文件无效或超出体积限制')
      }
      if (platform !== 'win32') {
        const uid = currentUid(getuid)
        if (uid !== null && st.uid !== uid) {
          throw Error('工作流文件不属于当前操作系统用户，已拒绝读取')
        }
        if ((st.mode & 0o077) !== 0) {
          fchmodSync(fd, 0o600)
        }
      }
      raw = readFileSync(fd, 'utf8')
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
    }
    assertNoSensitivePayload(raw)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw Error('工作流文件 JSON 已损坏')
    }
    assertSafeObjectTree(parsed)
    return validateWorkflowStore(parsed)
  }

  function writeStore(nextStore) {
    const validated = validateWorkflowStore(nextStore)
    const serialized = JSON.stringify(validated, null, 2) + '\n'
    assertNoSensitivePayload(serialized)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_BYTES) {
      throw Error('工作流集合超出存储大小上限')
    }
    mkdirSync(directory, { recursive: true })
    const dirStat = lstatSync(directory)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw Error(PERMISSION_ERROR_ZH)
    }
    const existing = lstatSync(filePath, { throwIfNoEntry: false })
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw Error(PERMISSION_ERROR_ZH)
    }

    const temp = join(directory, `.workflows-${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600, flush: true })
      if (platform === 'win32') {
        if (windowsAcl) {
          const sid = windowsAcl.getCurrentUserSid()
          windowsAcl.restrict(temp, false, sid)
        }
        assertRegularPrivateFile(temp, { platform, getuid, windowsAcl })
        renameSync(temp, filePath)
        assertRegularPrivateFile(filePath, { platform, getuid, windowsAcl })
      } else {
        chmodSync(temp, 0o600)
        assertRegularPrivateFile(temp, { platform, getuid, windowsAcl })
        renameSync(temp, filePath)
        assertRegularPrivateFile(filePath, { platform, getuid, windowsAcl })
      }
      return validated
    } catch (err) {
      try {
        unlinkSync(temp)
      } catch {}
      throw err
    }
  }

  function list() {
    return readStore().workflows
  }

  function get(idOrName, byName = false) {
    return findWorkflowByNameOrId(list(), idOrName, { byId: !byName })
  }

  function save(draft) {
    const store = readStore()
    const nowIso = new Date().toISOString()
    const existingIndex =
      typeof draft?.id === 'string' && draft.id.trim()
        ? store.workflows.findIndex((w) => w.id === draft.id.trim())
        : -1
    const existing = existingIndex >= 0 ? store.workflows[existingIndex] : null
    const workflow = validateWorkflow(
      {
        ...draft,
        createdAt: existing?.createdAt || draft?.createdAt || nowIso,
        updatedAt: nowIso,
      },
      { generateId: true },
    )
    const next = store.workflows.slice()
    if (existingIndex >= 0) {
      next[existingIndex] = workflow
    } else {
      if (next.length >= MAX_WORKFLOWS) {
        throw Error(`最多保存 ${MAX_WORKFLOWS} 条工作流`)
      }
      next.unshift(workflow)
    }
    writeStore({ version: WORKFLOW_SCHEMA_VERSION, workflows: next })
    return workflow
  }

  function remove(id) {
    const store = readStore()
    const next = store.workflows.filter((w) => w.id !== id)
    if (next.length === store.workflows.length) return { removed: false, workflows: next }
    writeStore({ version: WORKFLOW_SCHEMA_VERSION, workflows: next })
    return { removed: true, workflows: next }
  }

  function exportJson(ids = null) {
    const all = list()
    const selected = Array.isArray(ids) && ids.length ? all.filter((w) => ids.includes(w.id)) : all
    if (!selected.length) throw Error('没有可导出的工作流')
    return exportWorkflowJson(selected)
  }

  function importJson(rawJson, { replace = false } = {}) {
    const imported = importWorkflowJson(rawJson)
    const store = replace ? { version: WORKFLOW_SCHEMA_VERSION, workflows: [] } : readStore()
    const byId = new Map(store.workflows.map((w) => [w.id, w]))
    const nowIso = new Date().toISOString()
    const merged = []
    for (const wf of imported) {
      const nextWf = validateWorkflow({ ...wf, updatedAt: nowIso })
      byId.set(nextWf.id, nextWf)
      merged.push(nextWf)
    }
    const workflows = [...byId.values()]
    if (workflows.length > MAX_WORKFLOWS) {
      throw Error(`导入后工作流总数超过上限（${MAX_WORKFLOWS}）`)
    }
    writeStore({ version: WORKFLOW_SCHEMA_VERSION, workflows })
    return { imported: merged, workflows }
  }

  return {
    filePath,
    load: readStore,
    list,
    get,
    save,
    remove,
    exportJson,
    importJson,
  }
}

function summarizeAxState(obs) {
  if (!obs || typeof obs !== 'object') return null
  const focused = Array.isArray(obs.candidates) ? obs.candidates.find((c) => c?.focused === true) : null
  const states = Array.isArray(obs.candidates)
    ? obs.candidates
        .filter((c) => c?.selected === true || c?.checked === true || c?.expanded === true)
        .map((c) => `${c.id}:${c.selected ? 's' : ''}${c.checked ? 'c' : ''}${c.expanded ? 'e' : ''}`)
        .join(',')
    : ''
  return {
    windowId: obs.windowId || '',
    focusedId: focused?.id || '',
    focusedName: focused?.name || '',
    states,
    count: Array.isArray(obs.candidates) ? obs.candidates.length : 0,
  }
}

function axStateChanged(before, after) {
  if (!before || !after) return false
  return (
    before.windowId !== after.windowId ||
    before.focusedId !== after.focusedId ||
    before.focusedName !== after.focusedName ||
    before.states !== after.states ||
    before.count !== after.count
  )
}

export function createWorkflowRunner({
  session,
  store,
  getConfig = () => session.config,
  hasControl = () => false,
  assertDisplay = () => {},
  getArea = () => null,
  getFocusToken = () => null,
  getFocusName = () => '',
  getLocalAx = () => null,
  getCanvasControls = null,
  locateOcr = null,
  hasAuthorizedVisionModel = () => false,
  relocateWithVision = null,
  captureEvidence = null,
  compareEvidence = null,
  verifyEffect = null,
  onEvent = () => {},
} = {}) {
  let pendingParams = null

  async function readLocalAx(signal) {
    const localAx = getLocalAx?.()
    if (!localAx) return null
    if (typeof localAx.isAuthorized === 'function' && !localAx.isAuthorized()) return null
    if (typeof localAx.snapshot !== 'function') return null
    const res = await localAx.snapshot({}, signal)
    signal?.throwIfAborted?.()
    return res
  }

  async function resolveStep(step, stepIndex, ctx, signal) {
    signal.throwIfAborted()
    const cfg = ctx.config ?? getConfig()
    const isDesktop = Boolean(cfg.desktop)

    if (isDesktop) {
      const appHint = ctx.task.workflow.appHint
      if (appHint && ctx.focus != null && getFocusName(ctx.focus) !== appHint) {
        return { status: 'blocked', message: '当前应用与录制工作流的应用不符，请切换后重试。' }
      }
      if (!hasControl()) {
        return {
          status: 'blocked',
          reason: 'unauthorized_scope',
          message: '桌面控制未开启或共享区域未授权，已停止工作流重放。',
        }
      }
      try {
        assertDisplay()
      } catch (err) {
        return {
          status: 'blocked',
          reason: 'unauthorized_scope',
          message: err?.message || '共享显示器或区域已失效，已停止工作流重放。',
        }
      }
    }

    // Read live local AX observation when available on desktop so protectedRects
    // and sensitiveFocused are ALWAYS enforced for every step.
    let axRes = null
    let axObs = null
    let axCtx = null
    if (isDesktop) {
      axRes = await readLocalAx(signal)
      signal.throwIfAborted()
      if (axRes?.ok && axRes.observation) {
        axObs = axRes.observation
        axCtx = ctx.recordObservation(axObs)
      }
    }

    if (ctx.selectedCandidate && !axObs) {
      return { status: 'blocked', message: '无法复核所选控件，请重新运行工作流。' }
    }
    if (axRes && !axObs && !NON_MUTATING_ACTIONS.has(step.name)) {
      return { status: 'blocked', message: axRes.hint || '无法复核本地控件，已停止工作流重放。' }
    }
    if (axObs?.sensitiveBoundaryUnknown && !NON_MUTATING_ACTIONS.has(step.name)) {
      return { status: 'blocked', message: '无法确认敏感控件边界，已停止工作流重放。' }
    }

    const beforeEvidence =
      isDesktop && typeof captureEvidence === 'function' && !NON_MUTATING_ACTIONS.has(step.name)
        ? await captureEvidence(signal)
        : null
    signal.throwIfAborted()
    if (beforeEvidence) ctx.recordEvidence(beforeEvidence)

    const beforeCanvas =
      !isDesktop && typeof getCanvasControls === 'function'
        ? await getCanvasControls(signal)
        : null
    signal.throwIfAborted()

    const beforeFocus = isDesktop ? getFocusToken?.() : undefined
    const meta = {
      beforeEvidence,
      beforeAx: summarizeAxState(axObs),
      beforeCanvas,
      beforeFocus,
      beforeFocusName: isDesktop && beforeFocus != null ? getFocusName?.(beforeFocus) || '' : '',
    }

    // Non-pointer steps: type, key, scroll, wait, clear.
    if (!POINTER_ACTIONS.has(step.name)) {
      if (isDesktop && (step.name === 'type' || step.name === 'key')) {
        assertWorkflowInputFocus(step, axObs)
        if (axObs) {
          meta.recheckFocus = async () => {
            const current = await readLocalAx(signal)
            if (!current?.ok || !current.observation) throw Error('无法复核输入焦点，已停止工作流重放。')
            assertWorkflowInputFocus(step, current.observation)
          }
        }
      }
      return {
        status: 'ready',
        action: buildNonPointerWorkflowAction(step),
        mode: 'local',
        meta,
      }
    }

    // Practice canvas semantic relocation (no model needed).
    if (!isDesktop) {
      const resolvedCanvas = resolveCanvasWorkflowStep(step, beforeCanvas)
      return resolvedCanvas.status === 'ready' ? { ...resolvedCanvas, meta } : resolvedCanvas
    }

    // Desktop pointer steps:
    // Priority 1: Local AX semantic match (name + role + parent panel context).
    if (axObs && axCtx && (step.target || ctx.selectedCandidate)) {
      const match = matchSemanticControl(step, axObs, { selectedCandidate: ctx.selectedCandidate })
      if (match.status === 'blocked_sensitive' || match.status === 'stale') {
        return { status: 'blocked', reason: match.reason, message: match.message }
      }
      if (match.status === 'read_only') {
        return { status: 'pause', reason: match.reason, message: match.message }
      }
      if (match.status === 'ambiguous') {
        return {
          status: 'pause',
          reason: 'ambiguous_target',
          message: match.message,
          candidates: match.candidates,
        }
      }
      if (match.status === 'matched') {
        let built
        if (step.name === 'click' || step.name === 'mark') {
          built = modelAction(
            {
              name: step.name,
              target: match.candidate.id,
              ...(step.expectedEffect ? { expectedEffect: step.expectedEffect } : {}),
              ...(step.name === 'mark'
                ? { shape: step.shape, color: step.color, label: step.label }
                : {}),
              ...(step.messageReview ? { messageReview: { ...step.messageReview } } : {}),
            },
            null,
            axCtx,
          )
        } else {
          built = action({
            name: step.name,
            x: match.candidate.x,
            y: match.candidate.y,
            ...(step.relativeEnd ? { x2: step.relativeEnd.x, y2: step.relativeEnd.y } : {}),
            ...(step.name === 'arrow' ? { color: step.color, label: step.label } : {}),
            ...(step.expectedEffect ? { expectedEffect: step.expectedEffect } : {}),
          })
          if (match.candidate.name) built[observedLabel] = match.candidate.name
        }
        return {
          status: 'ready',
          action: built,
          mode: 'ax',
          controlLabel: match.candidate.name || step.target || '',
          meta,
        }
      }
    }

    // Priority 2: Local OCR when user explicitly enabled localOcr.
    if (cfg.localOcr === true && typeof locateOcr === 'function' && step.target && ['click', 'doubleClick', 'rightClick', 'mark'].includes(step.name)) {
      try {
        const located = await locateOcr({ name: 'locate', gesture: step.name, label: step.target }, signal)
        signal.throwIfAborted()
        if (located) {
          const area = axCtx?.scope?.area ?? getArea?.()
          if (axCtx && area && located.x != null && axCtx.hitsProtected(toPoint(located, area))) {
            return {
              status: 'blocked',
              reason: 'protected_rect',
              message: '目标位于受保护区域，已阻止工作流重放。',
            }
          }
          const built = action({
            ...located,
            ...(step.expectedEffect ? { expectedEffect: step.expectedEffect } : {}),
            ...(step.messageReview ? { messageReview: { ...step.messageReview } } : {}),
          })
          return {
            status: 'ready',
            action: built,
            mode: 'local',
            controlLabel: step.target,
            meta,
          }
        }
      } catch {
        signal.throwIfAborted()
      }
    }

    // Priority 3: Vision planner assisted relocation ONLY when user explicitly
    // configured and authorized a vision model. Never silently send screenshots
    // or blindly click stale coordinates.
    const visionAllowed = Boolean(cfg.mode === 'vision' && hasAuthorizedVisionModel?.() && typeof relocateWithVision === 'function')
    if (!visionAllowed) {
      return {
        status: 'pause',
        reason: 'no_model',
        message: `本地控件未能定位目标“${step.target || step.name}”，且当前未授权视觉模型，已暂停重放（未发生网络请求）。`,
      }
    }

    if (step.parameterizedTarget || !step.target) {
      return { status: 'pause', reason: 'local_target_required', message: '无法在本地确认工作流目标，已暂停重放。' }
    }
    // Only send a static target hint. AX context and parameter values stay local.
    const { name, target, relativePos } = step
    const goal = 'Locate only this control. Return one action or done if uncertain. ' +
      JSON.stringify({ name, target, relativePos })
    const visionResult = await relocateWithVision({
      step,
      task: { config: cfg, goal, rounds: 1, history: [], memory: [] },
      signal,
    })
    signal.throwIfAborted()
    if (!visionResult || visionResult.status !== 'ready' || !visionResult.action) {
      return {
        status: 'pause',
        reason: visionResult?.reason || 'target_not_found',
        message: visionResult?.message || `视觉定位未能确认目标“${step.target || step.name}”，已暂停重放。`,
      }
    }
    const candidateAction = action({
      ...visionResult.action,
      ...(step.expectedEffect && !visionResult.action.expectedEffect ? { expectedEffect: step.expectedEffect } : {}),
      ...(step.messageReview && !visionResult.action.messageReview ? { messageReview: { ...step.messageReview } } : {}),
    })
    const area = axCtx?.scope?.area ?? getArea?.()
    if (axCtx && area && candidateAction.x != null && axCtx.hitsProtected(toPoint(candidateAction, area))) {
      return {
        status: 'blocked',
        reason: 'protected_rect',
        message: '视觉定位落点位于受保护区域，已阻止工作流重放。',
      }
    }
    // Vision coordinates have no local OCR/AX proof of the control underneath:
    // NEVER forge observedLabel or local controlLabel from step.target.
    return {
      status: 'ready',
      action: candidateAction,
      mode: 'vision',
      controlLabel: '',
      meta,
    }
  }

  async function verifyStep(step, executedAction, stepIndex, ctx, signal) {
    signal.throwIfAborted()
    if (NON_MUTATING_ACTIONS.has(step.name)) return { ok: true }
    const cfg = ctx.config ?? getConfig()
    if (cfg.desktop) {
      try {
        assertDisplay()
      } catch (err) {
        return {
          ok: false,
          pause: false,
          reason: 'unauthorized_scope',
          message: err?.message || '共享显示器或区域已变化，已停止工作流重放。',
        }
      }
    }
    if (typeof verifyEffect === 'function') {
      return verifyEffect({ step, executedAction, stepIndex, ctx, signal })
    }
    const unverified = {
      ok: false,
      reason: 'effect_unverified',
      message: `未能确认步骤预期效果（${step.expectedEffect}），已停止重放，请检查屏幕。`,
    }
    if (!cfg.desktop) {
      if (!step.expectedEffect) return { ok: true }
      const afterCanvas = await getCanvasControls?.(signal)
      signal.throwIfAborted()
      return canvasStateChanged(ctx.meta?.beforeCanvas, afterCanvas) ? { ok: true } : unverified
    }
    // Check focus continuity: never treat departure to a foreign app as verified completion.
    const focusNow = getFocusToken?.()
    if (ctx.meta?.beforeFocus !== undefined) {
      if (focusNow == null) {
        return {
          ok: false,
          pause: false,
          reason: 'focus_lost',
          message: '目标窗口焦点已丢失，已停止工作流重放。',
        }
      }
      if (focusNow !== ctx.meta.beforeFocus) {
        const afterFocusName = getFocusName?.(focusNow) || ''
        if (!isSameFocusOwner(ctx.meta.beforeFocus, ctx.meta.beforeFocusName, focusNow, afterFocusName)) {
          return {
            ok: false,
            pause: false,
            reason: 'focus_departed',
            message: '焦点已偏离到其他应用，已停止工作流重放。',
          }
        }
        if (step.expectedEffect) return { ok: true }
      }
    }
    // Desktop post-step check: confirm window/AX/screen state moved when expectedEffect is declared.
    if (!step.expectedEffect) return { ok: true }
    if (ctx.meta?.beforeAx) {
      const afterAxRes = await readLocalAx(signal).catch(() => null)
      signal.throwIfAborted()
      if (afterAxRes?.ok && afterAxRes.observation) {
        if (axStateChanged(ctx.meta.beforeAx, summarizeAxState(afterAxRes.observation))) {
          return { ok: true }
        }
      }
    }
    if (ctx.meta?.beforeEvidence && typeof captureEvidence === 'function' && typeof compareEvidence === 'function') {
      const afterEvidence = await captureEvidence(signal).catch(() => null)
      signal.throwIfAborted()
      if (afterEvidence) {
        const diff = compareEvidence(ctx.meta.beforeEvidence, afterEvidence, executedAction)
        if (diff?.relevant) return { ok: true }
      }
    }
    return unverified
  }

  function trigger(idOrName, { providedParams = {}, voice = false, source = 'ui', byName = false } = {}) {
    const workflow = store.get(idOrName, byName)
    if (!workflow) {
      throw Error(`未找到名为“${idOrName}”的工作流`)
    }
    assertWorkflowScope(workflow, getConfig().desktop)
    const { values, missing } = resolveWorkflowParams(workflow, providedParams)
    if (missing.length > 0) {
      if (session.task) session.stop()
      pendingParams = {
        workflowId: workflow.id,
        workflowName: workflow.name,
        version: JSON.stringify(workflow),
        voice: Boolean(voice),
        source,
        providedParams: { ...providedParams },
      }
      onEvent?.('workflowParamsNeeded', {
        workflow,
        missing,
        providedParams: { ...providedParams },
        voice: Boolean(voice),
        source,
      })
      return {
        status: 'needs_params',
        workflow,
        missing,
        voice: Boolean(voice),
      }
    }
    pendingParams = null
    const renderedSteps = renderWorkflowSteps(workflow, values)
    const runPromise = session.submitWorkflow(
      {
        id: workflow.id,
        name: workflow.name,
        appHint: workflow.appHint,
        goal: `运行工作流：${workflow.name}`,
        steps: renderedSteps,
        resolveStep,
        verifyStep,
      },
      { voice: Boolean(voice) },
    )
    return {
      status: 'started',
      workflow,
      voice: Boolean(voice),
      flow: true,
      promise: runPromise,
    }
  }

  function submitPendingParams({ id, params = {}, voice = false } = {}) {
    const pending = pendingParams
    if (!pending || (id && id !== pending.workflowId)) throw Error('没有等待补齐参数的工作流')
    const targetId = pending.workflowId
    if (JSON.stringify(store.get(targetId)) !== pending.version) {
      pendingParams = null
      throw Error('工作流已更改，请重新运行')
    }
    // Preserve voice provenance from the original spoken trigger even after UI fill-in.
    const effectiveVoice = Boolean(pending?.voice || voice)
    const merged = { ...(pending?.providedParams || {}), ...(params || {}) }
    return trigger(targetId, {
      providedParams: merged,
      voice: effectiveVoice,
      source: pending?.source || 'ui',
    })
  }

  function cancelPendingParams() {
    pendingParams = null
  }

  function handleCommand(text, { voice = false } = {}) {
    const parsed = parseWorkflowTrigger(text)
    if (!parsed) return { matched: false }
    const result = trigger(parsed.name, {
      byName: true,
      providedParams: parsed.inlineParams,
      voice: Boolean(voice),
      source: voice ? 'voice' : 'text',
    })
    return { matched: true, trigger: parsed, ...result }
  }

  function getPendingParams() {
    return pendingParams ? { ...pendingParams } : null
  }

  return {
    trigger,
    submitPendingParams,
    cancelPendingParams,
    handleCommand,
    resolveStep,
    verifyStep,
    getPendingParams,
  }
}
