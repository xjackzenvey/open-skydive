import { execFile as execFileCb, spawn as spawnChild } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import { parseResult } from '../src/actions.mjs'
import { isCodexEffort } from '../src/openai-models.mjs'
import {
  cliEnvironment,
  codexAssetInfo,
  privateCodexPath,
  resolveCodexBinary as resolveBootstrapBinary,
  resolveCodexCandidates as resolveBootstrapCandidates,
} from './codex-bootstrap.mjs'
import { plannerInstructions, requestText, withScreenshotCoordinates } from './vision.mjs'

const execFileAsync = promisify(execFileCb)

const PROBE_PROMPT = 'What color is the square? Reply in JSON as {"color":"one lowercase English word"}.'
const PROBE_IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['color'],
  properties: { color: { type: 'string' } },
}

// Strict OpenAI Structured Outputs schema for action plans (no minItems/maxItems;
// action count 1..8 is validated by src/actions.mjs parseResult).
export const ACTION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['actions'],
  properties: {
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'name', 'x', 'y', 'x2', 'y2', 'width', 'height', 'shape',
          'points', 'dx', 'dy', 'text', 'key', 'ms', 'color', 'label', 'corner',
          'target', 'observationId', 'expectedEffect', 'note', 'review', 'messageReview',
          'verifiedStep', 'stepEvidence',
        ],
        properties: {
          name: {
            type: 'string',
            enum: [
              'move', 'click', 'doubleClick', 'rightClick', 'drag', 'scroll',
              'type', 'key', 'wait', 'movePanel', 'mark', 'arrow', 'draw', 'clear', 'done',
            ],
          },
          x: { type: ['integer', 'null'] },
          y: { type: ['integer', 'null'] },
          x2: { type: ['integer', 'null'] },
          y2: { type: ['integer', 'null'] },
          width: { type: ['integer', 'null'] },
          height: { type: ['integer', 'null'] },
          shape: { type: ['string', 'null'] },
          points: { type: ['array', 'null'], items: { type: 'array', items: { type: 'integer' } } },
          dx: { type: ['integer', 'null'] },
          dy: { type: ['integer', 'null'] },
          text: { type: ['string', 'null'] },
          key: { type: ['string', 'null'] },
          ms: { type: ['integer', 'null'] },
          color: { type: ['string', 'null'] },
          label: { type: ['string', 'null'] },
          corner: { type: ['string', 'null'], enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right', null] },
          target: { type: ['string', 'null'] },
          observationId: { type: ['string', 'null'] },
          expectedEffect: { type: ['string', 'null'] },
          verifiedStep: { type: ['string', 'null'] },
          stepEvidence: { type: ['string', 'null'] },
          note: { type: ['string', 'null'] },
          review: { type: ['string', 'null'] },
          messageReview: {
            anyOf: [
              { type: 'null' },
              {
                type: 'object',
                additionalProperties: false,
                required: ['recipient', 'text'],
                properties: { recipient: { type: 'string' }, text: { type: 'string' } },
              },
            ],
          },
        },
      },
    },
  },
}

export const DISABLED_FEATURES = Object.freeze([
  'apply_patch_freeform',
  'apps',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'code_mode',
  'code_mode_host',
  'code_mode_only',
  'computer_use',
  'deferred_executor',
  'enable_fanout',
  'enable_mcp_apps',
  'goals',
  'guardian_approval',
  'hooks',
  'image_generation',
  'in_app_browser',
  'in_app_chat',
  'in_app_dictation',
  'in_app_local_automation',
  'in_app_updates',
  'in_app_voice',
  'js_repl',
  'js_repl_tools_only',
  'memories',
  'mentions_v2',
  'multi_agent',
  'multi_agent_v2',
  'plugin_hooks',
  'plugin_sharing',
  'plugins',
  'remote_plugin',
  'request_permissions_tool',
  'search_tool',
  'shell_snapshot',
  'shell_tool',
  'shell_zsh_fork',
  'skill_mcp_dependency_install',
  'skill_search',
  'sleep_tool',
  'standalone_web_search',
  'tool_call_mcp_elicitation',
  'tool_search',
  'tool_suggest',
  'unified_exec',
  'unified_exec_tty',
  'unified_exec_zsh_fork',
  'view_image',
  'workspace_dependencies',
])

export const REQUIRED_DISABLED_FEATURES = Object.freeze([
  'apply_patch_freeform',
  'apps',
  'browser_use',
  'code_mode',
  'code_mode_host',
  'code_mode_only',
  'computer_use',
  'deferred_executor',
  'enable_fanout',
  'enable_mcp_apps',
  'hooks',
  'in_app_browser',
  'in_app_local_automation',
  'js_repl',
  'js_repl_tools_only',
  'multi_agent',
  'multi_agent_v2',
  'plugin_hooks',
  'plugins',
  'request_permissions_tool',
  'search_tool',
  'shell_tool',
  'shell_zsh_fork',
  'standalone_web_search',
  'tool_search',
  'unified_exec',
  'unified_exec_zsh_fork',
  'view_image',
])

// Strict allowlist for ThreadItem types observed during an isolated planning turn.
// Any other item (including functionCallOutput, hookPrompt, commandExecution, mcpToolCall, etc.) aborts the turn.
export const ALLOWED_ITEM_TYPES = new Set(['userMessage', 'agentMessage', 'reasoning'])

const OPTIONAL_EMPTY_STRING_FIELDS = new Set([
  'target',
  'observationId',
  'shape',
  'color',
  'label',
  'expectedEffect',
  'verifiedStep',
  'stepEvidence',
  'note',
  'review',
  'key',
])

const SAFE_MCP_KEY = /^[A-Za-z0-9_-]+$/
const activeServers = new Set()
let configuredUserDataDir = ''

export function setCodexUserDataDir(dir) {
  configuredUserDataDir = typeof dir === 'string' ? dir.trim() : ''
}

const CODE_MESSAGES = Object.freeze({
  codexMissing: '无法运行 Codex CLI。若已安装，请用终端的 PATH 重新启动 Open Skydive。',
  codexUnauthenticated: 'Codex 账号尚未登录，请先在设置中点击登录',
  codexAccountUnavailable: '当前 Codex 账号或套餐不可用，请检查账号状态',
  codexQuota: 'Codex 账号已达到用量或频率限制，请稍后重试',
  codexNoVision: '所选 Codex 模型不支持图片输入，请更换支持视觉的模型',
  codexEffort: '所选 Codex 模型不支持此推理强度，请在设置中重新选择。',
  codexIsolation: 'Codex CLI 的服务地址或只读隔离校验失败，已阻止连接',
  codexToolBlocked: 'Codex 规划会话尝试调用外部工具，已拦截并中止本轮规划',
  unavailableModel: '所选 Codex 模型不可用，请检查模型名称',
  timeout: 'Codex 规划超时，请稍后重试',
  service: 'Codex 服务暂不可用，请稍后重试',
  network: 'Codex 连接中断或响应异常，请重试',
  invalid: 'Codex 没有返回有效的规划结果',
})

const KNOWN_CODES = new Set(['vision', 'cancelled', ...Object.keys(CODE_MESSAGES)])

function codedError(code, detail) {
  const err = Error(CODE_MESSAGES[code] || CODE_MESSAGES.network)
  err.code = code
  if (detail) err.detail = detail
  return err
}

export function buildIsolationArgs(disabledMcpServers = []) {
  const args = [
    'app-server',
    '--stdio',
    '-c', 'sandbox_mode="read-only"',
    '-c', 'approval_policy="on-request"',
    '-c', 'approvals_reviewer="user"',
    '-c', 'web_search="disabled"',
    '-c', 'history.persistence="none"',
    '-c', 'project_doc_max_bytes=0',
    '-c', 'project_doc_fallback_filenames=[]',
    '-c', 'instructions=""',
    '-c', 'developer_instructions=""',
    '-c', 'cloud.skills.enabled=false',
    '-c', 'skills.include_instructions=false',
    '-c', 'tools.experimental_request_user_input.enabled=false',
    '-c', 'tools.update_plan.enabled=false',
    '-c', 'analytics.enabled=false',
    '-c', 'check_for_update_on_startup=false',
    '-c', 'suppress_unstable_features_warning=true',
    '--enable', 'skip_host_skill_discovery',
    '--enable', 'omit_skill_descriptions',
    ...DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
  ]
  for (const name of disabledMcpServers) {
    if (typeof name === 'string' && SAFE_MCP_KEY.test(name)) {
      args.push('-c', `mcp_servers.${name}.enabled=false`)
    }
  }
  return args
}

// Fail-closed runtime verification against config/read and mcpServerStatus/list.
export function verifyIsolation(configResponse, mcpStatusResponse) {
  const reasons = []
  const cfg = configResponse?.config
  if (!cfg || typeof cfg !== 'object') return { ok: false, reasons: ['missing config'] }
  if (cfg.model_provider != null && cfg.model_provider !== 'openai') reasons.push('custom_provider')
  if (cfg.model_providers?.openai != null) reasons.push('provider_override')
  if (cfg.openai_base_url != null && !['https://api.openai.com/v1', 'https://api.openai.com/v1/'].includes(cfg.openai_base_url)) {
    reasons.push('custom_openai_endpoint')
  }
  if (cfg.chatgpt_base_url != null && !['https://chatgpt.com/backend-api', 'https://chatgpt.com/backend-api/'].includes(cfg.chatgpt_base_url)) {
    reasons.push('custom_chatgpt_endpoint')
  }
  if (cfg.approval_policy !== 'on-request') reasons.push('approval_policy')
  if (cfg.sandbox_mode !== 'read-only') reasons.push('sandbox_mode:' + String(cfg.sandbox_mode))
  if (cfg.web_search !== 'disabled') reasons.push('web_search:' + String(cfg.web_search))
  if (cfg.history?.persistence !== 'none') reasons.push('history:' + String(cfg.history?.persistence))
  if (cfg.project_doc_max_bytes !== 0) reasons.push('project_doc_max_bytes:' + String(cfg.project_doc_max_bytes))
  if (cfg.instructions) reasons.push('instructions_present')
  if (cfg.developer_instructions) reasons.push('developer_instructions_present')

  const mcpServers = cfg.mcp_servers && typeof cfg.mcp_servers === 'object' ? cfg.mcp_servers : {}
  for (const [name, entry] of Object.entries(mcpServers)) {
    if (entry?.enabled !== false) reasons.push('mcp_enabled:' + name)
  }

  const statuses = Array.isArray(mcpStatusResponse?.data) ? mcpStatusResponse.data : null
  if (!statuses) {
    reasons.push('mcp_status_missing')
  } else {
    for (const server of statuses) {
      const tools = server?.tools
      if (!tools || typeof tools !== 'object' || Array.isArray(tools) || Object.keys(tools).length) {
        reasons.push('mcp_tools:' + String(server?.name || 'unknown'))
      }
    }
  }

  const features = cfg.features && typeof cfg.features === 'object' ? cfg.features : null
  if (!features) {
    reasons.push('features_missing')
  } else {
    for (const name of REQUIRED_DISABLED_FEATURES) {
      if (features[name] !== false) reasons.push('feature_not_disabled:' + name)
    }
  }

  return { ok: reasons.length === 0, reasons }
}

export function serverRequestRefusal(method) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'cancel' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    case 'item/tool/call':
      return { success: false, contentItems: [] }
    case 'item/tool/requestUserInput':
      return { answers: {} }
    case 'mcpServer/elicitation/request':
      return { action: 'cancel', content: null }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'abort' }
    default:
      return null
  }
}

export function normalizeStructuredActions(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return rawText
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  let data
  try {
    data = JSON.parse(cleaned)
  } catch {
    return rawText
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.actions)) return cleaned
  const actions = data.actions.map((item) => {
    if (!item || typeof item !== 'object') return item
    const next = {}
    for (const [k, v] of Object.entries(item)) {
      if (v === null || v === undefined) continue
      if (v === '' && OPTIONAL_EMPTY_STRING_FIELDS.has(k)) continue
      next[k] = v
    }
    return next
  })
  return JSON.stringify({ actions })
}

export function classifyCodexError(error) {
  if (!error) return 'network'
  if (typeof error === 'string') return error
  if (typeof error.code === 'string' && KNOWN_CODES.has(error.code)) return error.code
  if (error.code === 'ENOENT' || error.errno === -2) return 'codexMissing'
  if (error.name === 'TimeoutError') return 'timeout'
  if (error.name === 'AbortError') return 'cancelled'
  const info = error.codexErrorInfo ?? error.turnError?.codexErrorInfo
  const status =
    error.httpStatusCode ??
    info?.httpConnectionFailed?.httpStatusCode ??
    info?.responseStreamConnectionFailed?.httpStatusCode ??
    info?.responseStreamDisconnected?.httpStatusCode ??
    info?.responseTooManyFailedAttempts?.httpStatusCode
  const msg = String(error.message || error.turnError?.message || '').toLowerCase()

  if (info === 'unauthorized' || status === 401 || /not logged in|unauthenticated|login required|sign in/.test(msg)) {
    return 'codexUnauthenticated'
  }
  if (
    [
      'usageLimitExceeded',
      'rateLimitExceeded',
      'sessionBudgetExceeded',
      'apiKeySpendLimitExceeded',
      'projectSpendLimitExceeded',
      'organizationSpendLimitExceeded',
    ].includes(info) ||
    status === 402 ||
    status === 429 ||
    /rate limit|usage limit|quota|too many requests/.test(msg)
  ) {
    return 'codexQuota'
  }
  if (
    ['cyberPolicy', 'bioPolicy', 'policyCapacityUnavailable', 'misalignmentPolicyViolation'].includes(info) ||
    status === 403 ||
    /account unavailable|not available on your plan|workspace.*not allowed|forbidden/.test(msg)
  ) {
    return 'codexAccountUnavailable'
  }
  if (/does not support image|image input.*not supported|images are not supported|unsupported.*image|modality/.test(msg)) {
    return 'codexNoVision'
  }
  if (info === 'modelNotFound' || status === 404 || /model.*not found|unknown model/.test(msg)) {
    return 'unavailableModel'
  }
  if (['serverOverloaded', 'internalServerError', 'flexUnavailable'].includes(info) || (typeof status === 'number' && status >= 500)) {
    return 'service'
  }
  if (info === 'badRequest' || status === 400 || status === 422) return 'invalid'
  return 'network'
}

export function resolveCodexCandidates({
  userDataDir = configuredUserDataDir,
  env = process.env,
  platform = process.platform,
} = {}) {
  return resolveBootstrapCandidates({ userDataDir, env, platform })
}

export function resolveCodexBinary({
  binary,
  userDataDir = configuredUserDataDir,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  return resolveBootstrapBinary({ binary, userDataDir, env, platform, exists })
}

// Keep the CLI's own profile and OS paths without inheriting API keys or endpoint overrides.
export async function detectCodexCli({
  binary,
  userDataDir = configuredUserDataDir,
  env = process.env,
  platform = process.platform,
  execFile = execFileAsync,
  exists = existsSync,
} = {}) {
  const explicit = typeof env?.SKYDIVE_CODEX_PATH === 'string' ? env.SKYDIVE_CODEX_PATH.trim() : ''
  const effectiveUserData =
    (typeof userDataDir === 'string' && userDataDir.trim()) ||
    (typeof env?.SKYDIVE_USER_DATA === 'string' ? env.SKYDIVE_USER_DATA.trim() : '')
  const privateBin = privateCodexPath(effectiveUserData, platform)
  const candidates = binary ? [binary] : resolveCodexCandidates({ userDataDir, env, platform })
  for (const candidate of candidates) {
    if ((candidate.includes('/') || candidate.includes('\\')) && !exists(candidate)) continue
    try {
      const { stdout } = await execFile(candidate, ['--version'], {
        timeout: 3000,
        windowsHide: true,
        env: cliEnvironment(env, candidate, platform),
      })
      const line = String(stdout || '').trim().split(/\r?\n/)[0] || ''
      const version = line.replace(/^codex(?:-cli)?\s+/i, '').trim() || line
      if (version) {
        const source =
          binary ? 'custom' : explicit && candidate === explicit ? 'env' : privateBin && candidate === privateBin ? 'private' : 'system'
        return { binary: candidate, version, source }
      }
    } catch {}
  }
  return null
}

function createIsolatedDir() {
  const dir = mkdtempSync(join(tmpdir(), 'open-skydive-codex-'))
  if (process.platform !== 'win32') chmodSync(dir, 0o500)
  return dir
}

function validateImageDataUrl(image) {
  if (typeof image !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)) {
    throw codedError('invalid', 'invalid screenshot data URL')
  }
  return image
}

function validateAuthUrl(url) {
  try {
    const parsed = new URL(String(url || ''))
    return ['https://auth.openai.com', 'https://chatgpt.com'].includes(parsed.origin) &&
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password
      ? parsed.href
      : null
  } catch {
    return null
  }
}

function raceSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason || codedError('cancelled'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || codedError('cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

export class CodexAppServer {
  #child = null
  #cwd = null
  #nextId = 1
  #pending = new Map()
  #turns = new Map()
  #listeners = new Set()
  #buffer = ''
  #closed = false
  #killTimer = null
  #killTimeoutMs = 1500

  constructor({ binary, args, cwd, spawn = spawnChild, env = process.env, platform = process.platform, killTimeoutMs = 1500 }) {
    this.#cwd = cwd
    this.#killTimeoutMs = killTimeoutMs
    activeServers.add(this)
    const childEnv = cliEnvironment(env, binary, platform)
    // Pin CODEX_HOME to the real Codex profile, then point HOME at the empty cwd
    // so Codex does not walk ~/.agents/skills (which can symlink into ~/Desktop).
    if (platform !== 'win32' && cwd && childEnv.HOME) {
      const realHome = childEnv.HOME
      if (!childEnv.CODEX_HOME) childEnv.CODEX_HOME = posix.join(realHome, '.codex')
      if (!childEnv.VOLTA_HOME && (String(binary).includes('.volta') || String(childEnv.PATH || '').includes('.volta'))) {
        childEnv.VOLTA_HOME = posix.join(realHome, '.volta')
      }
      childEnv.HOME = cwd
    }
    this.#child = spawn(binary, args, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.#child.on('error', (err) => {
      this.close(err?.code === 'ENOENT' ? codedError('codexMissing') : codedError('network'))
    })

    this.#child.on('exit', (code, signal) => {
      this.close(codedError('network', `exit:${code}:${signal}`))
      this.#clearKillTimer()
      // Windows can keep the working directory locked until the process exits.
      this.#cleanupCwd()
    })

    const disconnected = () => this.close(codedError('network'))
    this.#child.stdin.on('error', disconnected)
    this.#child.stdout.on('error', disconnected)
    this.#child.stdout.setEncoding('utf8')
    this.#child.stdout.on('data', (text) => this.#handleStdout(text))
    this.#child.stdout.on('end', disconnected)
    this.#child.stderr?.on('data', () => {})
  }

  get cwd() {
    return this.#cwd
  }

  get closed() {
    return this.#closed
  }

  subscribe(onMessage, onDisconnect) {
    const listener = { onMessage, onDisconnect }
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #isAlive() {
    return Boolean(this.#child && this.#child.exitCode === null && this.#child.signalCode === null)
  }

  #clearKillTimer() {
    if (this.#killTimer) {
      clearTimeout(this.#killTimer)
      this.#killTimer = null
    }
  }

  #cleanupCwd() {
    if (!this.#cwd) return
    try {
      rmSync(this.#cwd, { recursive: true, force: true })
      this.#cwd = null
    } catch {}
  }

  #write(msg) {
    if (this.#closed || !this.#child?.stdin || this.#child.stdin.destroyed) {
      throw codedError('network', 'stdin-closed')
    }
    this.#child.stdin.write(JSON.stringify(msg) + '\n')
  }

  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
  }

  request(method, params, { signal, timeoutMs = 15000 } = {}) {
    if (this.#closed) return Promise.reject(codedError('network', 'closed'))
    if (signal?.aborted) return Promise.reject(signal.reason || codedError('cancelled'))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.#pending.delete(id)
      }
      const onAbort = () => {
        cleanup()
        reject(signal.reason || codedError('cancelled'))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(codedError('timeout'))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, {
        resolve: (value) => {
          cleanup()
          resolve(value)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      })
      try {
        this.#write({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        cleanup()
        reject(err)
      }
    })
  }

  #handleStdout(text) {
    if (this.#closed) return
    this.#buffer += text
    let nl
    while ((nl = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, nl).trim()
      this.#buffer = this.#buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.close(codedError('invalid', 'malformed-jsonrpc'))
        return
      }
      this.#dispatch(msg)
      if (this.#closed) return
    }
  }

  #dispatch(msg) {
    if (!msg || typeof msg !== 'object') return

    // Server-initiated request: refuse immediately and abort active turns.
    if (msg.id !== undefined && typeof msg.method === 'string') {
      const refusal = serverRequestRefusal(msg.method)
      try {
        this.#write(
          refusal !== null
            ? { jsonrpc: '2.0', id: msg.id, result: refusal }
            : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method denied in isolated planner mode' } },
        )
      } catch {}
      for (const turn of [...this.#turns.values()]) {
        turn.onSecurityViolation?.('codexToolBlocked', msg.params?.turnId)
      }
      this.close(codedError('codexToolBlocked'))
      return
    }

    if (msg.id !== undefined && !msg.method) {
      const entry = this.#pending.get(msg.id)
      if (!entry) return
      if (msg.error) {
        const err = Error(msg.error.message || 'Codex RPC error')
        err.code = classifyCodexError(err)
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (typeof msg.method === 'string') {
      for (const listener of this.#listeners) {
        try {
          listener.onMessage(msg)
        } catch {}
      }
      const threadId = msg.params?.threadId
      if (threadId && this.#turns.has(threadId)) this.#turns.get(threadId).onNotification(msg)
    }
  }

  registerTurn(threadId, handler) {
    this.#turns.set(threadId, handler)
    return () => {
      if (this.#turns.get(threadId) === handler) this.#turns.delete(threadId)
    }
  }

  #failAll(err) {
    for (const entry of [...this.#pending.values()]) entry.reject(err)
    this.#pending.clear()
    for (const turn of [...this.#turns.values()]) turn.onDisconnect?.(err)
    this.#turns.clear()
  }

  close(reason = codedError('cancelled')) {
    if (this.#closed) return
    this.#closed = true
    activeServers.delete(this)
    this.#failAll(reason)
    for (const listener of this.#listeners) listener.onDisconnect?.(reason)
    this.#listeners.clear()
    try {
      this.#child?.stdin?.end()
    } catch {}
    if (this.#isAlive()) {
      try {
        this.#child.kill('SIGTERM')
      } catch {}
      this.#killTimer = setTimeout(() => {
        if (this.#isAlive()) {
          try {
            this.#child.kill('SIGKILL')
          } catch {}
        }
      }, this.#killTimeoutMs)
      this.#killTimer.unref?.()
    }
    this.#cleanupCwd()
  }
}

export function closeAllCodexServers() {
  for (const server of [...activeServers]) server.close()
}

async function openIsolatedServer({ binary, spawn = spawnChild, env = process.env, platform, signal, timeoutMs = 12000 } = {}) {
  const initParams = {
    clientInfo: { name: 'open-skydive', title: 'Open Skydive', version: '0.6.3' },
    capabilities: { experimentalApi: false },
  }

  const startWith = async (disabledMcpServers) => {
    const server = new CodexAppServer({
      binary,
      args: buildIsolationArgs(disabledMcpServers),
      cwd: createIsolatedDir(),
      spawn,
      env,
      platform,
    })
    try {
      await server.request('initialize', initParams, { signal, timeoutMs })
      server.notify('initialized')
      const cfg = await server.request('config/read', { includeLayers: false }, { signal, timeoutMs })
      return { server, cfg }
    } catch (err) {
      server.close()
      throw err
    }
  }

  // Pass 1: read effective config without starting lazy MCP servers.
  let { server, cfg } = await startWith([])
  const enabledNames = Object.entries(cfg?.config?.mcp_servers || {})
    .filter(([, v]) => v?.enabled !== false)
    .map(([k]) => k)

  if (enabledNames.length > 0) {
    server.close()
    if (enabledNames.some((n) => !SAFE_MCP_KEY.test(n))) {
      throw codedError('codexIsolation', 'unoverridable-mcp-key')
    }
    ;({ server, cfg } = await startWith(enabledNames))
  }

  try {
    const seen = new Set()
    let cursor
    do {
      const page = await server.request('mcpServerStatus/list', cursor ? { cursor } : {}, { signal, timeoutMs })
      const isolation = verifyIsolation(cfg, page)
      if (!isolation.ok) throw codedError('codexIsolation', isolation.reasons.join(','))
      cursor = page.nextCursor
      if (cursor == null) break
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw codedError('codexIsolation', 'invalid-mcp-cursor')
      seen.add(cursor)
    } while (cursor)
    return server
  } catch (err) {
    server.close()
    throw err
  }
}

async function readChatGptAccount(server, options) {
  const result = await server.request('account/read', { refreshToken: false }, options)
  if (result?.requiresOpenaiAuth !== true) throw codedError('codexIsolation')
  if (result.account && result.account.type !== 'chatgpt') throw codedError('codexAccountUnavailable')
  return result.account
}

// Unified bootstrap shared by planning, status checks and probes.
async function bootstrapCodexSession({
  binary,
  userDataDir = configuredUserDataDir,
  spawn = spawnChild,
  execFile = execFileAsync,
  exists = existsSync,
  env = process.env,
  platform = process.platform,
  signal,
  timeoutMs = 12000,
  requireAuth = true,
} = {}) {
  const cli = binary ? { binary, version: 'custom', source: 'custom' } : await detectCodexCli({ userDataDir, env, platform, execFile, exists })
  if (!cli) throw codedError('codexMissing')
  const server = await openIsolatedServer({ binary: cli.binary, spawn, env, platform, signal, timeoutMs })
  try {
    const account = await readChatGptAccount(server, { signal, timeoutMs })
    const loggedIn = Boolean(account)
    if (requireAuth && !loggedIn) throw codedError('codexUnauthenticated')
    let models = []
    if (loggedIn) {
      const modelsRes = await server.request('model/list', { limit: 50 }, { signal, timeoutMs })
      models = Array.isArray(modelsRes?.data) ? modelsRes.data : []
    }
    return {
      cli,
      server,
      loggedIn,
      accountType: account?.type || null,
      planType: account?.planType || null,
      models,
    }
  } catch (err) {
    server.close()
    throw err
  }
}

function reasoningEfforts(model) {
  if (!Array.isArray(model.supportedReasoningEfforts)) return []
  return model.supportedReasoningEfforts.map((option) => option?.reasoningEffort).filter(isCodexEffort)
}

function selectTargetModel(modelsData, requestedModel, effort) {
  const list = Array.isArray(modelsData) ? modelsData : []
  const wanted = typeof requestedModel === 'string' ? requestedModel.trim() : ''
  const entry = wanted
    ? list.find((m) => m?.id === wanted || m?.model === wanted) || null
    : list.find((m) => m?.isDefault && !m?.hidden) || list.find((m) => !m?.hidden) || list[0] || null
  if (!entry) return { found: false, model: wanted, supportsImage: null }
  const efforts = reasoningEfforts(entry)
  if (efforts.length && !efforts.includes(effort)) throw codedError('codexEffort')
  const modalities = Array.isArray(entry.inputModalities) ? entry.inputModalities : ['text', 'image']
  return { found: true, model: entry.model || entry.id, supportsImage: modalities.includes('image') }
}

async function runIsolatedTurn(
  server,
  { model, effort = 'low', baseInstructions, promptText, image, outputSchema, signal, timeoutMs = 45000 },
) {
  signal?.throwIfAborted()
  const imageUrl = validateImageDataUrl(image)
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

  let threadId = null
  let turnId = null
  let unregister = null
  let settled = false

  try {
    const threadRes = await server.request(
      'thread/start',
      {
        cwd: server.cwd,
        ephemeral: true,
        modelProvider: 'openai',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        baseInstructions,
        ...(model ? { model } : {}),
      },
      { signal: combined, timeoutMs },
    )
    threadId = threadRes?.thread?.id
    if (!threadId) throw codedError('invalid', 'missing-thread-id')
    if (threadRes.modelProvider !== 'openai' || threadRes.approvalPolicy !== 'on-request' ||
        threadRes.sandbox?.type !== 'readOnly' || threadRes.sandbox.networkAccess !== false) {
      server.close()
      throw codedError('codexIsolation')
    }
    combined.throwIfAborted()

    let finalText = ''
    let deltaText = ''
    let bufferedNotifications = []

    return await new Promise((resolve, reject) => {
      let interrupted = false
      const finish = (fn, val) => {
        if (settled) return
        settled = true
        combined.removeEventListener('abort', onAbort)
        unregister?.()
        fn(val)
      }

      const interruptBestEffort = (explicitTurnId) => {
        if (interrupted) return
        const idToInterrupt = turnId || explicitTurnId
        if (threadId && idToInterrupt && !server.closed) {
          interrupted = true
          server.request('turn/interrupt', { threadId, turnId: idToInterrupt }, { timeoutMs: 2000 }).catch(() => {})
        }
      }

      const onAbort = () => {
        interruptBestEffort()
        finish(reject, signal?.aborted ? signal.reason || codedError('cancelled') : codedError('timeout'))
        server.close()
      }
      combined.addEventListener('abort', onAbort, { once: true })

      const checkItems = (items, id) => {
        if (Array.isArray(items) && items.every((item) => ALLOWED_ITEM_TYPES.has(item?.type))) return true
        interruptBestEffort(id)
        const err = codedError('codexToolBlocked')
        finish(reject, err)
        server.close(err)
        return false
      }

      const processNotification = (msg) => {
        if (settled) return
        const { method, params } = msg
        if (params?.threadId && params.threadId !== threadId) return
        const msgTurnId = params?.turnId || params?.turn?.id
        if (turnId && msgTurnId && msgTurnId !== turnId) return
        if ((method === 'turn/started' || method === 'turn/completed') && !checkItems(params?.turn?.items, msgTurnId)) return
        if ((method === 'item/started' || method === 'item/completed') && !checkItems([params?.item], msgTurnId)) return
        if (!turnId) {
          bufferedNotifications.push(msg)
          return
        }

        if (method === 'item/completed' && params.item.type === 'agentMessage' && typeof params.item.text === 'string') {
          finalText = params.item.text
          return
        }

        if (method === 'item/agentMessage/delta' && typeof params?.delta === 'string') {
          deltaText += params.delta
          return
        }

        if (method === 'error' && params?.willRetry === false) {
          finish(reject, codedError(classifyCodexError({ turnError: params.error, message: params.error?.message })))
          return
        }

        if (method === 'turn/completed') {
          const turn = params?.turn
          if (turn?.status === 'completed') {
            const fromTurn = turn.items
              .filter((i) => i?.type === 'agentMessage' && typeof i.text === 'string' && i.text.trim())
              .at(-1)?.text
            finish(resolve, fromTurn || finalText || deltaText)
          } else if (turn?.status === 'interrupted') {
            finish(reject, signal?.aborted ? signal.reason : codedError('cancelled'))
          } else {
            finish(reject, codedError(classifyCodexError({ turnError: turn?.error, message: turn?.error?.message })))
          }
        }
      }

      unregister = server.registerTurn(threadId, {
        onNotification: processNotification,
        onSecurityViolation: (code, msgTurnId) => {
          interruptBestEffort(msgTurnId)
          finish(reject, codedError(code))
        },
        onDisconnect: (err) => finish(reject, err),
      })

      server
        .request(
          'turn/start',
          {
            threadId,
            cwd: server.cwd,
            approvalPolicy: 'on-request',
            approvalsReviewer: 'user',
            sandboxPolicy: { type: 'readOnly', networkAccess: false },
            effort,
            outputSchema,
            ...(model ? { model } : {}),
            input: [
              { type: 'text', text: promptText },
              { type: 'image', url: imageUrl, detail: 'high' },
            ],
          },
          { signal: combined, timeoutMs },
        )
        .then((turnRes) => {
          const id = turnRes?.turn?.id
          if (settled) {
            if (id && !turnId) interruptBestEffort(id)
            return
          }
          if (!id) return server.close(codedError('invalid', 'missing-turn-id'))
          turnId = id
          if (!checkItems(turnRes.turn.items, id)) return
          const replay = bufferedNotifications
          bufferedNotifications = []
          for (const msg of replay) processNotification(msg)
        })
        .catch((err) => {
          finish(reject, err)
          if (err.code === 'timeout') server.close()
        })
    })
  } finally {
    unregister?.()
    if (threadId && !server.closed) {
      server.request('thread/unsubscribe', { threadId }, { timeoutMs: 1500 }).catch(() => {})
    }
  }
}

export function createCodexRuntime({
  binary,
  userDataDir,
  spawn = spawnChild,
  execFile = execFileAsync,
  exists = existsSync,
  env = process.env,
  platform = process.platform,
} = {}) {
  // Keep one warm CLI, but never share a process between overlapping turns.
  // An unacknowledged turn can only be cancelled by stopping its CLI.
  let idle = null
  const busy = new Set()
  let starting = null
  let initController = null
  let generation = 0

  function close() {
    generation++
    initController?.abort(codedError('cancelled'))
    initController = starting = null
    idle?.server.close()
    idle = null
    for (const server of busy) server.close()
    busy.clear()
  }

  function startSession() {
    if (starting) return starting
    const myGen = generation
    initController = new AbortController()
    starting = bootstrapCodexSession({
      binary,
      userDataDir: userDataDir ?? configuredUserDataDir,
      spawn,
      execFile,
      exists,
      env,
      platform,
      signal: initController.signal,
    })
      .then((session) => {
        if (myGen !== generation) {
          session.server.close()
          throw codedError('cancelled')
        }
        idle = session
      })
      .finally(() => {
        if (myGen === generation) initController = starting = null
      })
    return starting
  }

  async function plan(provider, task, image, signal) {
    signal?.throwIfAborted()
    const myGen = generation
    const requestedModel = provider?.model && provider.model !== 'codex' ? provider.model : ''
    let ready
    let text
    try {
      while (!idle || idle.server.closed) {
        await raceSignal(startSession(), signal)
        signal?.throwIfAborted()
        if (myGen !== generation) throw codedError('cancelled')
        if (idle?.server.closed) throw codedError('network')
      }
      ready = idle
      idle = null
      busy.add(ready.server)
      const effort = provider?.effort || 'low'
      const selected = selectTargetModel(ready.models, requestedModel, effort)
      if (requestedModel && !selected.found) throw codedError('unavailableModel')
      if (selected.supportsImage === false) throw codedError('codexNoVision')

      const baseInstructions =
        withScreenshotCoordinates(plannerInstructions(task), task.screenshotSize) +
        '\nReturn ONLY valid JSON matching the output schema. Set unused optional action properties to null.'

      text = await runIsolatedTurn(ready.server, {
        model: selected.model || undefined,
        effort,
        baseInstructions,
        promptText: requestText(task),
        image,
        outputSchema: ACTION_OUTPUT_SCHEMA,
        signal,
      })
    } catch (err) {
      signal?.throwIfAborted()
      if (myGen !== generation) throw codedError('cancelled')
      throw codedError(classifyCodexError(err))
    } finally {
      if (ready) {
        busy.delete(ready.server)
        if (!idle && !starting && !ready.server.closed && myGen === generation) idle = ready
        else ready.server.close()
      }
    }
    signal?.throwIfAborted()
    if (myGen !== generation) throw codedError('cancelled')
    if (!text || !text.trim()) throw codedError('invalid')
    return parseResult(normalizeStructuredActions(text), task.controls, task.axContext)
  }

  return { plan, close }
}

const sharedRuntime = createCodexRuntime()

export function closeCodexRuntime() {
  cancelCodexLogin()
  sharedRuntime.close()
  closeAllCodexServers()
}

export function planCodex(provider, task, image, signal) {
  return sharedRuntime.plan(provider, task, image, signal)
}

// The CLI loads its profile. Checking status never starts an interactive login.
export async function readCodexStatus(options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const asset = codexAssetInfo(platform, arch)
  let session
  try {
    session = await bootstrapCodexSession({ ...options, requireAuth: false })
    const models = session.models
      .filter((m) => m && !m.hidden)
      .map((m) => ({
        id: String(m.model || m.id || ''),
        displayName: String(m.displayName || m.model || m.id || ''),
        isDefault: Boolean(m.isDefault),
        supportsImage: Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : true,
        efforts: reasoningEfforts(m),
        defaultEffort: isCodexEffort(m.defaultReasoningEffort) ? m.defaultReasoningEffort : undefined,
      }))
      .filter((m) => m.id)
    // Match selectTargetModel when the CLI omits the default marker.
    if (models.length && !models.some((m) => m.isDefault)) models[0].isDefault = true
    const defaultModel = models.find((m) => m.isDefault)?.id || ''
    return {
      ok: session.loggedIn,
      code: session.loggedIn ? 'ready' : 'codexUnauthenticated',
      installed: true,
      cliVersion: session.cli.version,
      binarySource: session.cli.source || null,
      isolated: true,
      loggedIn: session.loggedIn,
      accountType: session.accountType,
      planType: session.planType,
      models,
      defaultModel,
      asset,
    }
  } catch (err) {
    const code = classifyCodexError(err)
    const cli = code === 'codexMissing' ? null : await detectCodexCli(options)
    return {
      ok: false,
      code,
      installed: Boolean(cli),
      cliVersion: cli?.version || '',
      binarySource: cli?.source || null,
      isolated: false,
      loggedIn: false,
      accountType: null,
      planType: null,
      models: [],
      defaultModel: '',
      asset,
    }
  } finally {
    session?.server?.close()
  }
}

// End-to-end probe for setup/probe.mjs: verifies CLI, isolation, login, image modality, and built-in image test.
export async function probeCodex({ model = '', effort = 'low', image, timeout = 30000, signal, ...options } = {}) {
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(codedError('timeout')), timeout)
  let session
  try {
    session = await bootstrapCodexSession({ ...options, signal: combined, timeoutMs: timeout, requireAuth: true })
    const selected = selectTargetModel(session.models, model, effort)
    if (model && !selected.found) return 'unavailableModel'
    if (selected.supportsImage === false) return 'codexNoVision'

    const reply = await runIsolatedTurn(session.server, {
      model: selected.model || undefined,
      effort,
      baseInstructions: 'Inspect the attached image and answer strictly in JSON.',
      promptText: PROBE_PROMPT,
      image,
      outputSchema: PROBE_IMAGE_SCHEMA,
      signal: combined,
      timeoutMs: timeout,
    })
    try {
      return JSON.parse(String(reply || '').trim())?.color === 'blue' ? 'vision' : 'invalid'
    } catch {
      return 'invalid'
    }
  } catch (err) {
    if (controller.signal.aborted && !signal?.aborted) return 'timeout'
    return classifyCodexError(err)
  } finally {
    clearTimeout(timer)
    session?.server?.close()
  }
}

// Explicit user-triggered official Codex login flow. Never invoked automatically.
let activeLogin = null

export function cancelCodexLogin() {
  if (!activeLogin) return false
  activeLogin.cancel()
  return true
}

export async function startCodexLogin({
  onAuthUrl,
  binary,
  userDataDir = configuredUserDataDir,
  spawn = spawnChild,
  execFile = execFileAsync,
  exists = existsSync,
  env = process.env,
  platform = process.platform,
  signal,
  timeoutMs = 180000,
} = {}) {
  if (activeLogin) return { ok: false, code: 'busy' }

  let server = null
  let loginId = null
  let settled = false
  let unsubscribe = null
  let timer = null

  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal

  const cancel = () => {
    if (settled) return
    if (loginId && server && !server.closed) {
      server.request('account/login/cancel', { loginId }, { timeoutMs: 2000 }).catch(() => {})
    }
    controller.abort(codedError('cancelled'))
  }
  activeLogin = { cancel }

  try {
    const cli = binary ? { binary } : await detectCodexCli({ userDataDir, env, platform, execFile, exists })
    combined.throwIfAborted()
    if (!cli) return { ok: false, code: 'codexMissing' }
    server = await openIsolatedServer({ binary: cli.binary, spawn, env, platform, signal: combined, timeoutMs: 12000 })
    const outcome = await new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        combined.removeEventListener('abort', onAbort)
        unsubscribe?.()
        fn(value)
      }
      const onAbort = () => finish(reject, codedError('cancelled'))
      combined.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        if (loginId && server && !server.closed) {
          server.request('account/login/cancel', { loginId }, { timeoutMs: 2000 }).catch(() => {})
        }
        finish(reject, codedError('timeout'))
      }, timeoutMs)

      unsubscribe = server.subscribe((msg) => {
        if (msg.method !== 'account/login/completed') return
        const params = msg.params || {}
        if (loginId && params.loginId && params.loginId !== loginId) return
        if (params.success) return finish(resolve, { ok: true, code: 'ready' })
        const code = classifyCodexError({ message: params.error || '' })
        finish(resolve, { ok: false, code: code === 'network' ? 'codexUnauthenticated' : code })
      }, (err) => finish(reject, err))

      server
        .request('account/login/start', { type: 'chatgpt' }, { signal: combined, timeoutMs: 15000 })
        .then(async (res) => {
          if (settled) return
          loginId = res?.loginId || null
          const authUrl = validateAuthUrl(res?.authUrl)
          if (!authUrl) return finish(reject, codedError('invalid', 'invalid-auth-url'))
          await onAuthUrl?.(authUrl)
        })
        .catch((err) => finish(reject, err))
    })

    if (outcome.ok) {
      const account = await readChatGptAccount(server, { signal: combined, timeoutMs: 5000 })
      if (!account) throw codedError('codexUnauthenticated')
      return {
        ok: true,
        code: 'ready',
        loggedIn: true,
        accountType: account.type,
        planType: account.planType || null,
      }
    }
    return outcome
  } catch (err) {
    return { ok: false, code: classifyCodexError(err) }
  } finally {
    settled = true
    clearTimeout(timer)
    unsubscribe?.()
    if (activeLogin?.cancel === cancel) activeLogin = null
    server?.close()
  }
}
