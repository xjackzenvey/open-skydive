export const QWEN_FREE_TIER_ERROR = 'Qwen Live 免费额度已用完，当前仅允许使用免费额度。请在百炼控制台检查额度和计费设置。'

// Never forward a DashScope credential to an arbitrary configurable host.
const consoleEndpoint = 'wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime'

function realtimeEndpoint(env) {
  const workspace = env.DASHSCOPE_WORKSPACE_ID?.trim()
  const override = env.QWEN_REALTIME_URL?.trim()
  if (override) {
    if (override !== consoleEndpoint || workspace) throw Error('Qwen Live 实时地址无效或与业务空间冲突')
    return override
  }
  if (!workspace) return null
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspace)) throw Error('百炼业务空间 ID 无效')
  return 'wss://' + workspace + '.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'
}

function bounded(value, min, max, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

export function qwenConfig(env) {
  const apiKey = env.DASHSCOPE_API_KEY?.trim()
  if (!apiKey) return null
  const model = env.QWEN_REALTIME_MODEL?.trim() || 'qwen3.8-omni-flash-realtime'
  if (!/^qwen[\w.-]*omni[\w.-]*realtime[\w.-]*$/i.test(model)) throw Error('Qwen 实时模型名称无效')
  const endpoint = realtimeEndpoint(env)
  if (!endpoint) return null
  return {
    ...qwenPreferences(env),
    apiKey,
    model,
    endpoint,
    workspace: env.DASHSCOPE_WORKSPACE_ID?.trim() || '',
    preferred: env.LIVE_PROVIDER === 'qwen',
    voice: env.QWEN_REALTIME_VOICE?.trim() || 'Tina',
  }
}

export function qwenPreferences(env) {
  const modes = ['text', 'microphone']
  if (process.platform === 'win32') modes.push('synthetic')
  return {
    modes,
    inputMode: modes.includes(env.LIVE_INPUT_MODE) ? env.LIVE_INPUT_MODE : 'text',
    audioOutput: env.LIVE_AUDIO_OUTPUT !== 'false',
    frameIntervalMs: 1000 / bounded(env.LIVE_VIDEO_FPS, 1, 2, 1),
    width: bounded(env.LIVE_VIDEO_WIDTH, 320, 1920, 1280),
    height: bounded(env.LIVE_VIDEO_HEIGHT, 240, 1080, 720),
    quality: bounded(env.LIVE_VIDEO_QUALITY, 40, 95, 84),
  }
}

// Keep the key bound to its original destination when editing model or voice.
export function qwenDraft(input, current) {
  const { destination, workspace = '', token = '', model, voice } = input ?? {}
  if (![workspace, token, model, voice].every((value) => typeof value === 'string'))
    throw Error('请检查千问连接设置')
  if (!['console', 'workspace'].includes(destination)) throw Error('请选择千问接入点')
  const id = destination === 'workspace' ? workspace.trim() : ''
  if (destination === 'workspace' && !id) throw Error('请填写业务空间 ID')
  const target = {
    DASHSCOPE_WORKSPACE_ID: id,
    QWEN_REALTIME_URL: destination === 'console' ? consoleEndpoint : '',
  }
  const endpoint = realtimeEndpoint(target)
  const key = token.trim() || (endpoint === current?.endpoint ? current.apiKey : '')
  if (!key || !/^[!-~]{1,4096}$/.test(key)) throw Error('请填写此接入点的 API Key')
  if (model.length > 128 || !/^[\p{L}\p{N}_.-]{1,80}$/u.test(voice.trim())) throw Error('请检查模型和音色 ID')
  return { destination, workspace: id, token: key, model: model.trim(), voice: voice.trim() }
}

export function qwenSettings(draft, preferences) {
  const config = qwenConfig({
    DASHSCOPE_API_KEY: draft.token,
    DASHSCOPE_WORKSPACE_ID: draft.workspace,
    QWEN_REALTIME_URL: draft.destination === 'console' ? consoleEndpoint : '',
    QWEN_REALTIME_MODEL: draft.model,
    QWEN_REALTIME_VOICE: draft.voice,
    LIVE_PROVIDER: 'qwen',
  })
  return { ...config, ...preferences }
}

export function publicQwenConfig(config) {
  if (!config) return {}
  const { model, voice, workspace, endpoint, modes, inputMode, preferred, frameIntervalMs } = config
  return { qwenLive: { configured: true, model, voice, workspace, endpoint, modes, inputMode, preferred, frameIntervalMs } }
}
