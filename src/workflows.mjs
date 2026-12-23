// Pure browser-compatible ESM for parameterized saved workflows, strict
// redaction/schema validation, trigger parsing, and semantic control matching.
import { action, keys, pointInRawRect, rectIntersectsRawRect } from './actions.mjs'
import { withdrawn } from './local.mjs'
import { isSensitiveLabel, isSensitiveRole, looksLikeSecretText } from './safety-floor.mjs'

export const WORKFLOW_SCHEMA_VERSION = 1
export const WORKFLOW_EXPORT_FORMAT = 'open-skydive-workflows'
export const MAX_WORKFLOWS = 100
export const MAX_WORKFLOW_STEPS = 40
export const MAX_WORKFLOW_PARAMS = 24
export const MAX_WORKFLOW_NAME_LEN = 80
export const MAX_WORKFLOW_DESC_LEN = 240
export const MAX_FIELD_LEN = 240
export const MAX_TEXT_LEN = 500
export const MAX_PARAM_NAME_LEN = 48
export const MAX_PARAM_VALUE_LEN = 500
export const MAX_IMPORT_BYTES = 256 * 1024

export const WORKFLOW_ACTION_NAMES = Object.freeze([
  'click',
  'doubleClick',
  'rightClick',
  'type',
  'key',
  'scroll',
  'drag',
  'wait',
  'mark',
  'arrow',
  'clear',
  'move',
])
const ACTION_NAME_SET = new Set(WORKFLOW_ACTION_NAMES)
const POINTER_ACTIONS = new Set(['click', 'doubleClick', 'rightClick', 'drag', 'mark', 'arrow', 'move'])
const MARK_COLORS = new Set(['blue', 'red', 'green', 'amber', 'white', 'black'])
const MARK_SHAPES = new Set(['circle', 'box', 'label'])
const SCOPES = new Set(['any', 'desktop', 'canvas'])
const CANVAS_TARGETS = new Set(['title', 'sea', 'dusk', 'forest', 'star', 'reset', 'swatches'])

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_RAW_STEP_KEYS = new Set([
  'frame',
  'screenshot',
  'image',
  'imageData',
  'base64',
  'dataUrl',
  'rawRect',
  'screenX',
  'screenY',
  'token',
  'sessionToken',
  'authToken',
  'accessToken',
  'refreshToken',
  'apiKey',
  'apikey',
  'secret',
  'password',
  'passwd',
  'passcode',
  'cookie',
  'cookies',
  'authorization',
  'credentials',
  'sensitiveFocused',
  'protectedRects',
  'protectedHit',
])

const PLACEHOLDER_RE = /\{\{([^{}\r\n]{1,48})\}\}/g
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/
const SINGLE_LINE_CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

const EXTRA_SECRET_PATTERNS = [
  /data:image\/[a-z0-9.+-]+;base64,/i,
  /\b(?:AIza[0-9A-Za-z_-]{20,}|nvapi-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-or-v1-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /\b(?:session[_-]?token|auth[_-]?token|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|passcode|cookie|authorization)\s*[:=]\s*[^\s,;'"`]{4,}/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  // Long raw base64 payloads (e.g. embedded screenshots or binary tokens) without whitespace.
  /(?:^|[^A-Za-z0-9+/=])[A-Za-z0-9+/]{120,}={0,2}(?:$|[^A-Za-z0-9+/=])/,
]

const ROLE_ALIASES = new Map([
  ['axbutton', 'button'],
  ['pushbutton', 'button'],
  ['togglebutton', 'button'],
  ['axtextfield', 'textbox'],
  ['axtextarea', 'textbox'],
  ['edit', 'textbox'],
  ['text', 'textbox'],
  ['entry', 'textbox'],
  ['axsearchfield', 'searchbox'],
  ['axcombobox', 'combobox'],
  ['axcheckbox', 'checkbox'],
  ['axradiobutton', 'radio'],
  ['axmenuitem', 'menuitem'],
  ['axlink', 'link'],
  ['hyperlink', 'link'],
  ['axtab', 'tab'],
  ['axtabitem', 'tab'],
  ['tabitem', 'tab'],
  ['axlistitem', 'listitem'],
  ['axstatictext', 'statictext'],
])

function normText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

export function normalizeRole(role) {
  const n = normText(role)
  if (!n) return ''
  return ROLE_ALIASES.get(n) || n.replace(/^ax/, '')
}

export function assertSafeObjectTree(value, depth = 0) {
  if (depth > 10) throw Error('工作流数据结构嵌套过深')
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) assertSafeObjectTree(item, depth + 1)
    return
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw Error('工作流数据包含不受支持的对象类型')
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw Error('检测到非法字段名（原型污染防护已拦截）')
    }
    assertSafeObjectTree(value[key], depth + 1)
  }
}

export function containsSecretOrSensitive(text) {
  if (typeof text !== 'string' || !text) return false
  if (looksLikeSecretText(text)) return true
  return EXTRA_SECRET_PATTERNS.some((re) => re.test(text))
}

export function assertNoSensitivePayload(serialized) {
  if (typeof serialized !== 'string') throw Error('无效的工作流序列化内容')
  if (containsSecretOrSensitive(serialized)) {
    throw Error('检测到凭据、令牌或原始截图数据，已拒绝保存或导出')
  }
}

export function isSensitiveWorkflowStep(step) {
  if (!step || typeof step !== 'object') return false
  if (step.sensitiveFocused === true || step.protectedHit === true) return true
  if (Array.isArray(step.protectedRects) && step.protectedRects.length > 0 && step.inProtectedRect === true) return true
  if (isSensitiveRole(step.role, step.subrole)) return true
  for (const field of [step.target, step.context, step.label, step.note]) {
    if (typeof field === 'string' && (isSensitiveLabel(field) || containsSecretOrSensitive(field))) return true
  }
  for (const field of [step.text, step.expectedEffect, step.messageReview?.text, step.messageReview?.recipient]) {
    if (typeof field === 'string' && containsSecretOrSensitive(field)) return true
  }
  if (step.messageReview?.recipient && isSensitiveLabel(step.messageReview.recipient)) return true
  return false
}

function cleanSingleLine(value, maxLen, fieldLabel, { required = false, checkSecret = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw Error(`${fieldLabel}不能为空`)
    return ''
  }
  if (typeof value !== 'string') throw Error(`${fieldLabel}格式无效`)
  const trimmed = value.trim()
  if (required && !trimmed) throw Error(`${fieldLabel}不能为空`)
  if (trimmed.length > maxLen) throw Error(`${fieldLabel}超出长度限制（最多 ${maxLen} 字符）`)
  if (SINGLE_LINE_CTRL_RE.test(trimmed)) throw Error(`${fieldLabel}包含非法控制字符`)
  if (checkSecret && containsSecretOrSensitive(trimmed)) {
    throw Error(`${fieldLabel}包含敏感凭据、令牌或截图数据，已拒绝保存`)
  }
  return trimmed
}

function cleanStepText(value, maxLen, fieldLabel, { multiline = false, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw Error(`${fieldLabel}不能为空`)
    return ''
  }
  if (typeof value !== 'string') throw Error(`${fieldLabel}格式无效`)
  const normalized = multiline ? value.replace(/\r\n?/g, '\n') : value
  if (required && !normalized.length) throw Error(`${fieldLabel}不能为空`)
  if (normalized.length > maxLen) throw Error(`${fieldLabel}超出长度限制（最多 ${maxLen} 字符）`)
  if (multiline ? CONTROL_CHAR_RE.test(normalized) : SINGLE_LINE_CTRL_RE.test(normalized)) {
    throw Error(`${fieldLabel}包含非法控制字符`)
  }
  if (containsSecretOrSensitive(normalized)) {
    throw Error(`${fieldLabel}包含敏感凭据、令牌或截图数据，已拒绝保存`)
  }
  return normalized
}

function validateParamName(raw) {
  const name = cleanSingleLine(raw, MAX_PARAM_NAME_LEN, '参数名', { required: true, checkSecret: true })
  if (FORBIDDEN_OBJECT_KEYS.has(name)) throw Error('参数名不能为保留关键字')
  if (!/^[\p{L}\p{N}_\u4e00-\u9fff][\p{L}\p{N}_ \-\u4e00-\u9fff]{0,47}$/u.test(name)) {
    throw Error(`参数名无效：${name}`)
  }
  if (isSensitiveLabel(name)) throw Error(`参数名涉及敏感凭据字段（${name}），已拒绝保存`)
  return name
}

function normalizeRelativePoint(point, fieldLabel = '相对位置') {
  if (point === undefined || point === null) return null
  if (typeof point !== 'object' || Array.isArray(point)) throw Error(`${fieldLabel}格式无效`)
  const x = Number(point.x)
  const y = Number(point.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error(`${fieldLabel}坐标无效`)
  // Support 0..1 normalized ratios as well as 0..1000 viewport thousandths.
  const scaledX = x > 0 && x <= 1 && y >= 0 && y <= 1 && (!Number.isInteger(x) || !Number.isInteger(y))
    ? Math.round(x * 1000)
    : Math.round(x)
  const scaledY = x >= 0 && x <= 1 && y > 0 && y <= 1 && (!Number.isInteger(x) || !Number.isInteger(y))
    ? Math.round(y * 1000)
    : Math.round(y)
  if (scaledX < 0 || scaledX > 1000 || scaledY < 0 || scaledY > 1000) {
    throw Error(`${fieldLabel}须为 0..1000 归一化坐标`)
  }
  return { x: scaledX, y: scaledY }
}

function scanPlaceholdersInString(text, outSet) {
  if (typeof text !== 'string' || !text) return
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const name = match[1].trim()
    if (name && !FORBIDDEN_OBJECT_KEYS.has(name)) outSet.add(name)
  }
}

export function extractPlaceholders(workflow) {
  const found = new Set()
  const steps = Array.isArray(workflow?.steps) ? workflow.steps : []
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    scanPlaceholdersInString(step.text, found)
    scanPlaceholdersInString(step.target, found)
    scanPlaceholdersInString(step.expectedEffect, found)
    scanPlaceholdersInString(step.label, found)
    scanPlaceholdersInString(step.messageReview?.recipient, found)
    scanPlaceholdersInString(step.messageReview?.text, found)
  }
  return [...found]
}

export function makeWorkflowId(seed = '') {
  const slug = String(seed || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const rand = Math.random().toString(36).slice(2, 10)
  const ts = Date.now().toString(36)
  return `${slug ? slug + '-' : 'wf-'}${ts}-${rand}`.slice(0, 64)
}

function validateStep(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error(`第 ${index + 1} 步格式无效`)
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) throw Error('检测到非法字段名（原型污染防护已拦截）')
    if (FORBIDDEN_RAW_STEP_KEYS.has(key)) {
      throw Error(`第 ${index + 1} 步包含禁止落盘的原始敏感字段（${key}）`)
    }
  }
  const name = raw.name
  if (typeof name !== 'string' || !ACTION_NAME_SET.has(name)) {
    throw Error(`第 ${index + 1} 步动作类型不受支持`)
  }
  const target = cleanSingleLine(raw.target, MAX_FIELD_LEN, `第 ${index + 1} 步目标控件`)
  const role = cleanSingleLine(raw.role, 64, `第 ${index + 1} 步控件角色`)
  const context = cleanSingleLine(raw.context, MAX_FIELD_LEN, `第 ${index + 1} 步父面板上下文`)
  const expectedEffect = cleanSingleLine(raw.expectedEffect, MAX_FIELD_LEN, `第 ${index + 1} 步预期效果`)
  const note = cleanSingleLine(raw.note, 200, `第 ${index + 1} 步备注`)

  if (isSensitiveRole(role) || isSensitiveLabel(target) || isSensitiveLabel(context) || isSensitiveLabel(note)) {
    throw Error(`第 ${index + 1} 步涉及密码或敏感控件，禁止保存到工作流`)
  }

  const relativePos = normalizeRelativePoint(raw.relativePos, `第 ${index + 1} 步相对位置`)
  const relativeEnd = normalizeRelativePoint(raw.relativeEnd, `第 ${index + 1} 步终点相对位置`)

  const step = {
    name,
    ...(target ? { target } : {}),
    ...(role ? { role } : {}),
    ...(context ? { context } : {}),
    ...(expectedEffect ? { expectedEffect } : {}),
    ...(note ? { note } : {}),
    ...(relativePos ? { relativePos } : {}),
  }

  if (raw.canvasTarget !== undefined && raw.canvasTarget !== '') {
    if (typeof raw.canvasTarget !== 'string' || !CANVAS_TARGETS.has(raw.canvasTarget)) {
      throw Error(`第 ${index + 1} 步画布目标无效`)
    }
    step.canvasTarget = raw.canvasTarget
  }

  switch (name) {
    case 'type': {
      step.text = cleanStepText(raw.text, MAX_TEXT_LEN, `第 ${index + 1} 步输入文本`, { required: true })
      break
    }
    case 'key': {
      if (typeof raw.key !== 'string' || !keys.has(raw.key)) {
        throw Error(`第 ${index + 1} 步按键组合不受支持`)
      }
      step.key = raw.key
      break
    }
    case 'scroll': {
      const dy = raw.dy == null ? 0 : Math.round(Number(raw.dy))
      const dx = raw.dx == null ? 0 : Math.round(Number(raw.dx))
      if (!Number.isFinite(dy) || !Number.isFinite(dx) || (!dy && !dx)) {
        throw Error(`第 ${index + 1} 步滚动距离无效`)
      }
      if (dy < -1200 || dy > 1200 || dx < -1200 || dx > 1200) {
        throw Error(`第 ${index + 1} 步滚动距离超出范围`)
      }
      if (dy || raw.dy != null) step.dy = dy
      if (dx) step.dx = dx
      break
    }
    case 'wait': {
      const ms = Math.round(Number(raw.ms ?? 450))
      if (!Number.isFinite(ms) || ms < 50 || ms > 3000) {
        throw Error(`第 ${index + 1} 步等待时长须在 50..3000 ms 之间`)
      }
      step.ms = ms
      break
    }
    case 'drag':
    case 'arrow': {
      if (!relativePos || !relativeEnd) throw Error(`第 ${index + 1} 步缺少起点或终点相对位置`)
      step.relativeEnd = relativeEnd
      if (name === 'arrow') {
        step.color = MARK_COLORS.has(raw.color) ? raw.color : 'blue'
        const label = cleanSingleLine(raw.label, 100, `第 ${index + 1} 步标注文字`)
        if (label) step.label = label
      }
      break
    }
    case 'mark': {
      step.color = MARK_COLORS.has(raw.color) ? raw.color : 'blue'
      step.shape = MARK_SHAPES.has(raw.shape) ? raw.shape : 'circle'
      if (raw.width != null) {
        const w = Math.round(Number(raw.width))
        if (!Number.isFinite(w) || w < 4 || w > 1000) throw Error(`第 ${index + 1} 步标注宽度无效`)
        step.width = w
      }
      if (raw.height != null) {
        const h = Math.round(Number(raw.height))
        if (!Number.isFinite(h) || h < 4 || h > 1000) throw Error(`第 ${index + 1} 步标注高度无效`)
        step.height = h
      }
      const label = cleanSingleLine(raw.label, 100, `第 ${index + 1} 步标注文字`)
      if (label) step.label = label
      break
    }
    case 'click':
    case 'doubleClick':
    case 'rightClick':
    case 'move': {
      if (!target && !step.canvasTarget && !relativePos) {
        throw Error(`第 ${index + 1} 步缺少目标控件语义或相对位置参考`)
      }
      break
    }
    case 'clear':
      break
  }

  if (raw.messageReview !== undefined && raw.messageReview !== null) {
    if (name !== 'click' && !(name === 'key' && step.key === 'enter')) {
      throw Error(`第 ${index + 1} 步不允许携带消息发送复核信息`)
    }
    if (typeof raw.messageReview !== 'object' || Array.isArray(raw.messageReview)) {
      throw Error(`第 ${index + 1} 步消息发送复核格式无效`)
    }
    const recipient = cleanSingleLine(raw.messageReview.recipient, 160, `第 ${index + 1} 步收件人`, { required: true })
    const text = cleanStepText(raw.messageReview.text, 2500, `第 ${index + 1} 步消息内容`, {
      multiline: true,
      required: true,
    })
    if (isSensitiveLabel(recipient)) throw Error(`第 ${index + 1} 步包含敏感字段，已拒绝保存`)
    step.messageReview = { recipient, text }
  }

  return step
}

export function validateWorkflow(raw, { generateId = true } = {}) {
  assertSafeObjectTree(raw)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('工作流必须是 JSON 对象')
  }
  const name = cleanSingleLine(raw.name, MAX_WORKFLOW_NAME_LEN, '工作流名称', { required: true })
  const description = cleanSingleLine(raw.description, MAX_WORKFLOW_DESC_LEN, '工作流说明')
  const appHint = cleanSingleLine(raw.appHint, 80, '目标应用提示')
  const scope = raw.scope ?? 'any'
  if (!SCOPES.has(scope)) throw Error('工作流运行范围无效')
  let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
  if (!id) {
    if (!generateId) throw Error('工作流缺少 id')
    id = makeWorkflowId(name)
  } else if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || FORBIDDEN_OBJECT_KEYS.has(id)) {
    throw Error('工作流 id 格式无效')
  }

  if (!Array.isArray(raw.steps) || !raw.steps.length) {
    throw Error('工作流至少需要包含 1 个有效步骤')
  }
  if (raw.steps.length > MAX_WORKFLOW_STEPS) {
    throw Error(`工作流步骤不能超过 ${MAX_WORKFLOW_STEPS} 步`)
  }
  const steps = raw.steps.map((s, i) => validateStep(s, i))

  const rawParams = Array.isArray(raw.params) ? raw.params : []
  if (rawParams.length > MAX_WORKFLOW_PARAMS) {
    throw Error(`工作流参数不能超过 ${MAX_WORKFLOW_PARAMS} 个`)
  }
  const paramMap = new Map()
  for (const p of rawParams) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error('参数定义格式无效')
    const pName = validateParamName(p.name)
    const label = cleanSingleLine(p.label, 80, `参数 ${pName} 标签`) || pName
    const defaultValue = cleanStepText(p.defaultValue ?? '', MAX_PARAM_VALUE_LEN, `参数 ${pName} 默认值`)
    paramMap.set(pName, {
      name: pName,
      label,
      defaultValue,
      required: p.required !== false,
    })
  }
  // Ensure every {{placeholder}} referenced by steps is registered in params.
  for (const placeholder of extractPlaceholders({ steps })) {
    const validName = validateParamName(placeholder)
    if (!paramMap.has(validName)) {
      if (paramMap.size >= MAX_WORKFLOW_PARAMS) {
        throw Error(`工作流参数不能超过 ${MAX_WORKFLOW_PARAMS} 个`)
      }
      paramMap.set(validName, {
        name: validName,
        label: validName,
        defaultValue: '',
        required: true,
      })
    }
  }

  const nowIso = new Date().toISOString()
  const createdAt =
    typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : nowIso
  const updatedAt =
    typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt)) ? raw.updatedAt : nowIso

  const cleaned = {
    version: WORKFLOW_SCHEMA_VERSION,
    id,
    name,
    ...(description ? { description } : {}),
    scope,
    ...(appHint ? { appHint } : {}),
    params: [...paramMap.values()],
    steps,
    createdAt,
    updatedAt,
  }
  assertNoSensitivePayload(JSON.stringify(cleaned))
  return cleaned
}

export function validateWorkflowStore(raw) {
  assertSafeObjectTree(raw)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('工作流存储文件格式无效')
  }
  if (raw.version != null && raw.version !== WORKFLOW_SCHEMA_VERSION) {
    throw Error('不支持的工作流存储版本')
  }
  const list = Array.isArray(raw.workflows) ? raw.workflows : []
  if (list.length > MAX_WORKFLOWS) {
    throw Error(`工作流数量不能超过 ${MAX_WORKFLOWS} 条`)
  }
  const seenIds = new Set()
  const workflows = []
  for (const item of list) {
    const wf = validateWorkflow(item, { generateId: false })
    if (seenIds.has(wf.id)) throw Error(`存在重复的工作流 id：${wf.id}`)
    seenIds.add(wf.id)
    workflows.push(wf)
  }
  const store = { version: WORKFLOW_SCHEMA_VERSION, workflows }
  assertNoSensitivePayload(JSON.stringify(store))
  return store
}

function deriveParamBaseName(step, fallbackIndex) {
  const hint = String(step.target || step.canvasTarget || step.context || '')
    .normalize('NFKC')
    .trim()
    .replace(/[^\p{L}\p{N}_\u4e00-\u9fff]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24)
  if (hint && !isSensitiveLabel(hint) && !FORBIDDEN_OBJECT_KEYS.has(hint)) {
    return hint
  }
  return fallbackIndex === 1 ? '输入内容' : `输入内容${fallbackIndex}`
}

function uniqueParamName(base, used) {
  let candidate = base
  let n = 2
  while (used.has(candidate) || FORBIDDEN_OBJECT_KEYS.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

// Convert a completed task's recorded step trace into a clean, parameterized
// workflow draft ready for user preview and editing before persistence.
export function extractWorkflowDraft(taskRecord, { name, description = '', keepSafeDefaults = false } = {}) {
  if (!taskRecord || typeof taskRecord !== 'object') {
    throw Error('没有可保存的任务记录')
  }
  const rawSteps = Array.isArray(taskRecord.steps)
    ? taskRecord.steps
    : Array.isArray(taskRecord.history)
      ? taskRecord.history
      : []
  const usedParams = new Set()
  const params = []
  const steps = []
  const warnings = []
  let excludedSensitiveCount = 0
  let typeCounter = 0

  // A planner may repeat a typed value in a label or an expected effect.
  const privateValues = rawSteps.flatMap((step) => [
    step?.name === 'type' ? step.text : '',
    step?.messageReview?.text,
    step?.messageReview?.recipient,
  ]).filter((value) => typeof value === 'string' && value.trim())
  const isPrivate = (value) => containsSecretOrSensitive(value) || privateValues.some((text) => value.includes(text))

  for (const item of rawSteps) {
    if (!item || typeof item !== 'object') continue
    if (item.name === 'done' || item.name === 'movePanel') continue
    if (!ACTION_NAME_SET.has(item.name)) continue

    // Strictly exclude password/credential/protected/secret/base64 steps.
    if (isSensitiveWorkflowStep(item)) {
      excludedSensitiveCount++
      continue
    }

    const relativePos = item.relativePos
      ? normalizeRelativePoint(item.relativePos)
      : Number.isFinite(item.x) && Number.isFinite(item.y) && item.x >= 0 && item.x <= 1000 && item.y >= 0 && item.y <= 1000
        ? { x: Math.round(item.x), y: Math.round(item.y) }
        : null
    const relativeEnd = item.relativeEnd
      ? normalizeRelativePoint(item.relativeEnd)
      : Number.isFinite(item.x2) && Number.isFinite(item.y2) && item.x2 >= 0 && item.x2 <= 1000 && item.y2 >= 0 && item.y2 <= 1000
        ? { x: Math.round(item.x2), y: Math.round(item.y2) }
        : null

    const cleanTarget = typeof item.target === 'string' && !isSensitiveLabel(item.target) && !isPrivate(item.target)
      ? item.target.trim().slice(0, MAX_FIELD_LEN)
      : ''
    const cleanRole = typeof item.role === 'string' && !isSensitiveRole(item.role)
      ? item.role.trim().slice(0, 64)
      : ''
    const cleanContext = typeof item.context === 'string' && !isSensitiveLabel(item.context) && !isPrivate(item.context)
      ? item.context.trim().slice(0, MAX_FIELD_LEN)
      : ''
    const cleanEffect = typeof item.expectedEffect === 'string' && !isPrivate(item.expectedEffect)
      ? item.expectedEffect.trim().slice(0, MAX_FIELD_LEN)
      : ''

    const step = {
      name: item.name,
      ...(cleanTarget ? { target: cleanTarget } : {}),
      ...(cleanRole ? { role: cleanRole } : {}),
      ...(cleanContext ? { context: cleanContext } : {}),
      ...(cleanEffect ? { expectedEffect: cleanEffect } : {}),
      ...(relativePos ? { relativePos } : {}),
      ...(relativeEnd ? { relativeEnd } : {}),
      ...(typeof item.canvasTarget === 'string' && CANVAS_TARGETS.has(item.canvasTarget)
        ? { canvasTarget: item.canvasTarget }
        : {}),
    }

    if (item.name === 'type') {
      const rawText = typeof item.text === 'string' ? item.text : ''
      if (!rawText || containsSecretOrSensitive(rawText)) {
        excludedSensitiveCount++
        continue
      }
      typeCounter++
      const paramName = uniqueParamName(deriveParamBaseName(step, typeCounter), usedParams)
      step.text = `{{${paramName}}}`
      params.push({
        name: paramName,
        label: cleanTarget || paramName,
        defaultValue: keepSafeDefaults ? rawText.slice(0, MAX_PARAM_VALUE_LEN) : '',
        required: true,
      })
    } else if (item.name === 'key') {
      if (typeof item.key !== 'string' || !keys.has(item.key)) continue
      step.key = item.key
    } else if (item.name === 'scroll') {
      if (!item.dx && !item.dy) continue
      if (item.dy != null) step.dy = Math.round(item.dy)
      if (item.dx) step.dx = Math.round(item.dx)
    } else if (item.name === 'wait') {
      step.ms = Math.min(3000, Math.max(50, Math.round(Number(item.ms ?? 450))))
    } else if (item.name === 'mark' || item.name === 'arrow') {
      step.color = MARK_COLORS.has(item.color) ? item.color : 'blue'
      if (item.name === 'mark') step.shape = MARK_SHAPES.has(item.shape) ? item.shape : 'circle'
      if (item.width != null) step.width = Math.min(1000, Math.max(4, Math.round(item.width)))
      if (item.height != null) step.height = Math.min(1000, Math.max(4, Math.round(item.height)))
      if (typeof item.label === 'string' && item.label.trim() && !isPrivate(item.label)) {
        step.label = item.label.trim().slice(0, 100)
      }
    }

    if (item.messageReview && typeof item.messageReview === 'object') {
      const rec = String(item.messageReview.recipient || '').trim()
      const msg = String(item.messageReview.text || '').trim()
      if (containsSecretOrSensitive(rec) || containsSecretOrSensitive(msg) || isSensitiveLabel(rec)) {
        excludedSensitiveCount++
        continue
      }
      if (rec && msg) {
        const recipient = uniqueParamName('收件人', usedParams)
        const text = uniqueParamName('消息内容', usedParams)
        params.push({ name: recipient, label: '收件人', defaultValue: '', required: true })
        params.push({ name: text, label: '消息内容', defaultValue: '', required: true })
        step.messageReview = { recipient: `{{${recipient}}}`, text: `{{${text}}}` }
      }
    }

    if (POINTER_ACTIONS.has(step.name) && !step.target && !step.canvasTarget && !step.relativePos) continue
    if (steps.length >= MAX_WORKFLOW_STEPS) {
      warnings.push(`步骤数量超过上限，仅保留前 ${MAX_WORKFLOW_STEPS} 步。`)
      break
    }
    steps.push(step)
  }

  if (excludedSensitiveCount > 0) {
    warnings.push(`已自动排除 ${excludedSensitiveCount} 个涉及密码、凭据或受保护区域的敏感步骤。`)
  }
  if (!steps.length) {
    throw Error(
      excludedSensitiveCount > 0
        ? '该任务仅包含敏感或受保护步骤，已全部排除，无法保存为工作流'
        : '该任务没有可保存的有效操作步骤',
    )
  }

  // The original command can itself contain every value we just removed.
  const draftName = (name && String(name).trim()) || '新工作流'
  const appHint =
    typeof taskRecord.appHint === 'string' && !isPrivate(taskRecord.appHint)
      ? taskRecord.appHint.trim().slice(0, 80)
      : ''
  const scope = SCOPES.has(taskRecord.scope) ? taskRecord.scope : taskRecord.desktop ? 'desktop' : 'canvas'

  const workflow = validateWorkflow({
    id: makeWorkflowId(draftName),
    name: draftName.slice(0, MAX_WORKFLOW_NAME_LEN),
    description: String(description || '').slice(0, MAX_WORKFLOW_DESC_LEN),
    scope,
    ...(appHint ? { appHint } : {}),
    params,
    steps,
  })
  return {
    workflow,
    excludedSensitiveCount,
    warnings,
  }
}

export function assertWorkflowScope(workflow, desktop) {
  if (workflow.scope !== 'any' && workflow.scope !== (desktop ? 'desktop' : 'canvas')) {
    throw Error(workflow.scope === 'desktop' ? '请切换到桌面后运行此工作流' : '请切换到练习画布后运行此工作流')
  }
}

export function resolveWorkflowParams(workflow, providedValues = {}) {
  assertSafeObjectTree(providedValues)
  const valid = validateWorkflow(workflow)
  const values = Object.create(null)
  const missing = []
  for (const param of valid.params) {
    const supplied =
      providedValues &&
      typeof providedValues === 'object' &&
      Object.hasOwn(providedValues, param.name) &&
      typeof providedValues[param.name] === 'string'
        ? providedValues[param.name]
        : ''
    const resolved = supplied !== '' ? supplied : param.defaultValue || ''
    if (resolved === '' && param.required !== false) {
      missing.push({ ...param })
    } else {
      values[param.name] = resolved
    }
  }
  return { values, missing }
}

function replacePlaceholdersOnce(template, values) {
  if (typeof template !== 'string' || !template.includes('{{')) return template
  return template.replace(PLACEHOLDER_RE, (_, rawKey) => {
    const key = rawKey.trim()
    if (!Object.hasOwn(values, key)) {
      throw Error(`缺少工作流参数：${key}`)
    }
    return values[key]
  })
}

function checkSubstitutedSingleLine(value, maxLen, fieldLabel) {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen) {
    throw Error(`替换后的${fieldLabel}为空或超出长度限制（最多 ${maxLen} 字符）`)
  }
  if (containsSecretOrSensitive(trimmed)) throw Error('工作流目标不能包含敏感信息')
  if (SINGLE_LINE_CTRL_RE.test(trimmed)) {
    throw Error(`替换后的${fieldLabel}包含非法控制字符或换行`)
  }
  return trimmed
}

export function renderWorkflowSteps(workflow, providedValues = {}) {
  const valid = validateWorkflow(workflow)
  const { values, missing } = resolveWorkflowParams(valid, providedValues)
  if (missing.length > 0) {
    throw Error(`缺少必填参数：${missing.map((m) => m.name).join('、')}`)
  }
  return valid.steps.map((step) => {
    const out = { ...step }
    if (out.relativePos) out.relativePos = { ...out.relativePos }
    if (out.relativeEnd) out.relativeEnd = { ...out.relativeEnd }
    if (out.text !== undefined) {
      out.text = replacePlaceholdersOnce(out.text, values)
      if (!out.text.length || out.text.length > MAX_TEXT_LEN) {
        throw Error('替换后的输入文本长度超出限制')
      }
      if (SINGLE_LINE_CTRL_RE.test(out.text)) {
        throw Error('替换后的输入文本包含非法控制字符或换行')
      }
    }
    if (out.target !== undefined) {
      if (out.target.includes('{{')) out.parameterizedTarget = true
      out.target = checkSubstitutedSingleLine(replacePlaceholdersOnce(out.target, values), MAX_FIELD_LEN, '目标控件')
    }
    if (out.expectedEffect !== undefined) {
      out.expectedEffect = checkSubstitutedSingleLine(
        replacePlaceholdersOnce(out.expectedEffect, values),
        MAX_FIELD_LEN,
        '预期效果',
      )
    }
    if (out.label !== undefined) {
      out.label = checkSubstitutedSingleLine(replacePlaceholdersOnce(out.label, values), 100, '标注文字')
    }
    if (out.messageReview) {
      const recipient = checkSubstitutedSingleLine(
        replacePlaceholdersOnce(out.messageReview.recipient, values),
        160,
        '收件人',
      )
      const text = replacePlaceholdersOnce(out.messageReview.text, values).replace(/\r\n?/g, '\n')
      if (!text.trim() || text.length > 2500 || CONTROL_CHAR_RE.test(text)) {
        throw Error('替换后的消息内容无效或包含非法控制字符')
      }
      out.messageReview = { recipient, text }
    }
    return out
  })
}

export function exportWorkflowJson(workflowOrList) {
  const rawList = Array.isArray(workflowOrList) ? workflowOrList : [workflowOrList]
  if (!rawList.length || rawList.length > MAX_WORKFLOWS) {
    throw Error('导出的工作流数量无效')
  }
  const workflows = rawList.map((wf) => validateWorkflow(wf))
  const payload = {
    format: WORKFLOW_EXPORT_FORMAT,
    version: WORKFLOW_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    workflows,
  }
  const json = JSON.stringify(payload, null, 2) + '\n'
  assertNoSensitivePayload(json)
  return json
}

export function importWorkflowJson(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    throw Error('导入内容不能为空')
  }
  if (rawJson.length > MAX_IMPORT_BYTES) {
    throw Error('导入的 JSON 体积超出限制')
  }
  assertNoSensitivePayload(rawJson)
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw Error('导入内容不是有效的 JSON')
  }
  assertSafeObjectTree(parsed)
  if (!parsed || typeof parsed !== 'object') {
    throw Error('导入的 JSON 格式无效')
  }
  let rawList
  if (Array.isArray(parsed)) {
    rawList = parsed
  } else if (Array.isArray(parsed.workflows)) {
    if (parsed.format != null && parsed.format !== WORKFLOW_EXPORT_FORMAT) {
      throw Error('不支持的工作流导出格式')
    }
    if (parsed.version != null && parsed.version !== WORKFLOW_SCHEMA_VERSION) {
      throw Error('不支持的工作流版本')
    }
    rawList = parsed.workflows
  } else if (parsed.steps && parsed.name) {
    rawList = [parsed]
  } else {
    throw Error('未在 JSON 中找到有效的工作流列表')
  }
  if (!rawList.length || rawList.length > MAX_WORKFLOWS) {
    throw Error(`导入的工作流数量须在 1 到 ${MAX_WORKFLOWS} 条之间`)
  }
  const workflows = rawList.map((wf) => validateWorkflow(wf))
  assertNoSensitivePayload(JSON.stringify(workflows))
  return workflows
}

function unquote(value) {
  return value
    .trim()
    .replace(/^"([^"]+)"$|^“([^”]+)”$|^「([^」]+)」$|^'([^']+)'$/, '$1$2$3$4')
    .trim()
}

// Parse inline parameter overrides such as: `运行工作流 发日报 标题=周报` or `run workflow Daily title="Sprint 5"`
function parseTriggerTail(rest) {
  const inlineParams = Object.create(null)
  const trimmed = rest.trim()
  if (!trimmed) return { name: '', inlineParams }
  // Check for quoted name first: "Name" key=val ...
  const quoted = /^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」|'([^']+)')(?:\s+([\s\S]+))?$/.exec(trimmed)
  let namePart = ''
  let paramPart = ''
  if (quoted) {
    namePart = (quoted[1] || quoted[2] || quoted[3] || quoted[4] || '').trim()
    paramPart = (quoted[5] || '').trim()
  } else {
    const eqIndex = trimmed.search(/\s+[\p{L}\p{N}_\u4e00-\u9fff-]+\s*[=＝]/u)
    if (eqIndex > 0) {
      namePart = trimmed.slice(0, eqIndex).trim()
      paramPart = trimmed.slice(eqIndex).trim()
    } else {
      namePart = unquote(trimmed)
    }
  }
  if (paramPart) {
    const pairRe = /([\p{L}\p{N}_\u4e00-\u9fff-]+)\s*[=＝]\s*(?:"([^"]*)"|“([^”]*)”|「([^」]*)」|'([^']*)'|(\S+))/gu
    for (const m of paramPart.matchAll(pairRe)) {
      const k = m[1].trim()
      const v = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? ''
      if (k && !FORBIDDEN_OBJECT_KEYS.has(k)) inlineParams[k] = v
    }
  }
  return { name: namePart, inlineParams }
}

export function parseWorkflowTrigger(text) {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  if (!raw || raw.length > 400 || SINGLE_LINE_CTRL_RE.test(raw)) return null
  if (withdrawn(raw)) return null
  const stripped = raw
    .replace(/^(?:(?:could|can|would)\s+you\s+(?:please\s+)?|please\s+)/i, '')
    .replace(/^(?:能不能|可以|能否)?(?:请|麻烦你?)?(?:帮我)?\s*/, '')
    .replace(/[。.!！?？]+$/, '')
    .trim()
  const zh = /^(?:运行|执行|启动)(?:工作流|流程)\s*[:：]?\s*(.+)$/.exec(stripped)
  const en = /^(?:run|execute|start)\s+workflow\s*:?\s*(.+)$/i.exec(stripped)
  const match = zh || en
  if (!match) return null
  const { name, inlineParams } = parseTriggerTail(match[1])
  if (!name || name.length > MAX_WORKFLOW_NAME_LEN) return null
  return {
    name,
    inlineParams,
    raw: raw,
  }
}

export function findWorkflowByNameOrId(workflows, query, { byId = false } = {}) {
  if (!Array.isArray(workflows) || typeof query !== 'string') return null
  const trimmed = query.trim()
  if (!trimmed) return null
  if (byId) return workflows.find((w) => w.id === trimmed) ?? null
  const target = normText(trimmed)
  const matches = workflows.filter((w) => normText(w.name) === target)
  if (matches.length > 1) throw Error('有多个同名工作流，请从工作流面板选择')
  return matches[0] ?? null
}

function isCandidateProtected(candidate, binding, protectedRects) {
  if (!Array.isArray(protectedRects) || !protectedRects.length) return false
  const rect = binding?.rawRect
  if (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.width > 0 && rect.height > 0) {
    const center = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
    if (protectedRects.some((p) => pointInRawRect(center, p?.rawRect) || rectIntersectsRawRect(rect, p?.rawRect))) {
      return true
    }
  }
  return false
}

function matchesControl(step, candidate) {
  return (
    (!step.target || normText(candidate.name) === normText(step.target)) &&
    (!step.role || normalizeRole(candidate.role) === normalizeRole(step.role)) &&
    (!step.context || normText(candidate.context) === normText(step.context))
  )
}

export function assertWorkflowInputFocus(step, observation) {
  const focused = observation?.candidates?.filter((c) => c.focused) ?? []
  if (observation?.sensitiveFocused || observation?.sensitiveBoundaryUnknown ||
      observation?.protectedRects?.some((p) => p.focused) ||
      focused.some((c) => isSensitiveRole(c.role, c.subrole) || isSensitiveLabel(c.name) ||
        isCandidateProtected(c, observation.bindings?.[c.id], observation.protectedRects))) {
    throw Error('检测到敏感输入框，已停止工作流重放。')
  }
  if ((step.target || step.role || step.context) &&
      (focused.length !== 1 || focused[0].disabled || !matchesControl(step, focused[0]))) {
    throw Error('当前输入焦点与录制的控件不符，已停止工作流重放。')
  }
}

// Semantic relocation against a live local AX observation.
// Matches by name + role + parent panel context regardless of window movement.
// Never blindly clicks when multiple same-name controls are ambiguous or when sensitive/protected.
export function matchSemanticControl(step, observation, { selectedCandidate = null } = {}) {
  if (!observation || typeof observation !== 'object') {
    return { status: 'not_found', reason: 'no_observation', message: '未获取到本地控件树。' }
  }
  if (observation.readOnly === true || observation.occlusionVerified === false) {
    return {
      status: 'read_only',
      reason: 'wayland_occlusion_unverified',
      message: '当前会话仅支持只读控件观察，已暂停自动重定位点击。',
    }
  }
  if (observation.sensitiveBoundaryUnknown === true) {
    return {
      status: 'blocked_sensitive',
      reason: 'sensitive_boundary_unknown',
      message: '检测到受保护的敏感控件边界不明确，已阻止重放。',
    }
  }
  const protectedRects = Array.isArray(observation.protectedRects) ? observation.protectedRects : []
  const bindings = observation.bindings && typeof observation.bindings === 'object' ? observation.bindings : {}
  const candidates = Array.isArray(observation.candidates) ? observation.candidates : []

  const validEntries = []
  for (const c of candidates) {
    if (!c || typeof c.id !== 'string' || !c.id || c.disabled === true) continue
    if (!Object.hasOwn(bindings, c.id)) continue
    const b = bindings[c.id]
    if (!b || b.id !== c.id || (observation.windowId && b.windowId && b.windowId !== observation.windowId)) continue
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue
    validEntries.push({ candidate: c, binding: b })
  }

  const checkSafety = (entry) => {
    const { candidate, binding } = entry
    if (
      isSensitiveRole(candidate.role, binding.subrole || candidate.subrole) ||
      isSensitiveLabel(candidate.name) ||
      isSensitiveLabel(candidate.context) ||
      isCandidateProtected(candidate, binding, protectedRects)
    ) {
      return {
        status: 'blocked_sensitive',
        reason: 'sensitive_target',
        message: '目标控件位于密码框或受保护区域，严禁重放操作。',
      }
    }
    return null
  }

  if (!step.target) {
    return { status: 'not_found', reason: 'missing_target_name', message: '该步骤缺少控件语义名称。' }
  }
  const matches = validEntries.filter(({ candidate }) => matchesControl(step, candidate))
  if (selectedCandidate) {
    // AX ids are assigned per observation and can be reused for a different control.
    const picked = matches.find(({ candidate: c }) =>
      c.id === selectedCandidate.id && c.name === selectedCandidate.name &&
      (c.role || 'control') === selectedCandidate.role && (c.context || '') === selectedCandidate.context &&
      c.x === selectedCandidate.x && c.y === selectedCandidate.y,
    )
    if (!picked) return { status: 'stale', message: '所选控件已变化，请重新确认。' }
    return checkSafety(picked) || { status: 'matched', ...picked, confidence: 'disambiguated' }
  }
  if (!matches.length) {
    return {
      status: 'not_found',
      reason: 'target_not_found',
      message: `未在当前窗口中找到名为“${step.target}”的控件。`,
    }
  }

  // If ANY matching candidate is sensitive or in protectedRects and it's the sole match, block it.
  if (matches.length === 1) {
    const blocked = checkSafety(matches[0])
    if (blocked) return blocked
    return {
      status: 'matched',
      candidate: matches[0].candidate,
      binding: matches[0].binding,
      confidence: 'semantic',
    }
  }

  // Multiple same-name controls remain -> NEVER guess or fall back to old coordinates!
  const safeDisambig = matches.filter((e) => !checkSafety(e))
  if (!safeDisambig.length) {
    return {
      status: 'blocked_sensitive',
      reason: 'sensitive_target',
      message: '匹配的控件均位于密码框或受保护区域，已阻止重放。',
    }
  }
  return {
    status: 'ambiguous',
    reason: 'ambiguous_target',
    message: `找到 ${safeDisambig.length} 个名为“${step.target}”的控件，无法唯一确认，请先选择目标。`,
    candidates: safeDisambig.map(({ candidate }) => ({
      id: candidate.id,
      name: candidate.name || '',
      role: candidate.role || 'control',
      context: candidate.context || '',
      x: candidate.x,
      y: candidate.y,
    })),
  }
}

const CANVAS_TARGET_SYNONYMS = new Map([
  ['title', 'title'],
  ['标题', 'title'],
  ['海报标题', 'title'],
  ['sea', 'sea'],
  ['海蓝', 'sea'],
  ['dusk', 'dusk'],
  ['日落', 'dusk'],
  ['sunset', 'dusk'],
  ['forest', 'forest'],
  ['松林', 'forest'],
  ['森林', 'forest'],
  ['star', 'star'],
  ['收藏', 'star'],
  ['favorite', 'star'],
  ['reset', 'reset'],
  ['还原', 'reset'],
  ['swatches', 'swatches'],
  ['配色', 'swatches'],
])

export function matchCanvasControl(step, controls) {
  if (!controls || typeof controls !== 'object') return null
  const key =
    (step.canvasTarget && CANVAS_TARGETS.has(step.canvasTarget) ? step.canvasTarget : null) ||
    CANVAS_TARGET_SYNONYMS.get(normText(step.target))
  if (!key || !Object.hasOwn(controls, key)) return null
  const box = controls[key]
  if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y)) return null
  return { key, x: Math.round(box.x), y: Math.round(box.y), width: box.width, height: box.height }
}

// Shared pure builders for non-pointer steps and practice-canvas steps so
// desktop/workflows.mjs and ui/app.mjs share one exact contract.
export function buildNonPointerWorkflowAction(step) {
  return action({
    name: step.name,
    ...(step.text !== undefined ? { text: step.text } : {}),
    ...(step.key !== undefined ? { key: step.key } : {}),
    ...(step.dy !== undefined ? { dy: step.dy } : {}),
    ...(step.dx !== undefined ? { dx: step.dx } : {}),
    ...(step.ms !== undefined ? { ms: step.ms } : {}),
    ...(step.expectedEffect ? { expectedEffect: step.expectedEffect } : {}),
    ...(step.messageReview ? { messageReview: { ...step.messageReview } } : {}),
  })
}

export function canvasStateChanged(before, after) {
  return Boolean(before && after &&
    ['selected', 'currentTitle', 'favorite', 'hasAnnotations', 'resetVersion', 'focusedTarget'].some(
      (key) => before[key] !== after[key],
    ))
}

export function resolveCanvasWorkflowStep(step, controls) {
  if (!POINTER_ACTIONS.has(step.name)) {
    return {
      status: 'ready',
      mode: 'local',
      controlLabel: step.target || '',
      action: buildNonPointerWorkflowAction(step),
    }
  }
  const matched = matchCanvasControl(step, controls)
  const pt = matched ?? (step.target || step.canvasTarget ? null : step.relativePos)
  if (!pt) {
    return {
      status: 'pause',
      reason: 'target_not_found',
      message: `未在画布上找到目标控件“${step.target || step.name}”，已暂停重放。`,
    }
  }
  return {
    status: 'ready',
    mode: 'canvas',
    controlLabel: step.target || matched?.key || '',
    action: action({
      name: step.name,
      x: pt.x,
      y: pt.y,
      ...(step.relativeEnd ? { x2: step.relativeEnd.x, y2: step.relativeEnd.y } : {}),
      ...(step.name === 'mark'
        ? {
            width: step.width ?? matched?.width,
            height: step.height ?? matched?.height,
            shape: step.shape,
            color: step.color,
            label: step.label,
          }
        : {}),
      ...(step.name === 'arrow' ? { color: step.color, label: step.label } : {}),
      ...(step.expectedEffect ? { expectedEffect: step.expectedEffect } : {}),
      ...(step.messageReview ? { messageReview: { ...step.messageReview } } : {}),
    }),
  }
}

function focusPidFromToken(token) {
  if (typeof token === 'string') {
    const parts = token.split(':')
    if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
      const pid = Number(parts[1])
      if (Number.isInteger(pid) && pid > 0) return pid
    }
  }
  return null
}

// Determine whether two focus observations still belong to the same workflow
// target application (same token, same Windows PID across dialogs, or matching
// non-empty app name). Departure to a foreign app returns false.
export function isSameFocusOwner(expectedFocus, expectedName, currentFocus, currentName) {
  if (currentFocus == null || expectedFocus == null) return false
  if (currentFocus === expectedFocus) return true
  const pidA = focusPidFromToken(expectedFocus)
  const pidB = focusPidFromToken(currentFocus)
  if (pidA !== null || pidB !== null) return pidA === pidB
  const nameA = normText(expectedName)
  const nameB = normText(currentName)
  if (nameA && nameB && nameA === nameB) return true
  return false
}
