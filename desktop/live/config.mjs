const endpoint = 'wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime'

function bounded(value, min, max, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

export function qwenConfig(env) {
  const apiKey = env.DASHSCOPE_API_KEY?.trim()
  if (!apiKey) return null
  const model = env.QWEN_REALTIME_MODEL?.trim() || 'qwen3.8-omni-flash-realtime'
  if (!/^qwen[\w.-]*omni[\w.-]*realtime[\w.-]*$/i.test(model)) throw Error('Qwen 实时模型名称无效')
  const modes = ['text', 'microphone']
  if (process.platform === 'win32') modes.push('synthetic')
  return {
    apiKey,
    model,
    endpoint,
    modes,
    preferred: env.LIVE_PROVIDER === 'qwen',
    inputMode: modes.includes(env.LIVE_INPUT_MODE) ? env.LIVE_INPUT_MODE : 'text',
    voice: env.QWEN_REALTIME_VOICE?.trim() || 'Tina',
    audioOutput: env.LIVE_AUDIO_OUTPUT !== 'false',
    frameIntervalMs: 1000 / bounded(env.LIVE_VIDEO_FPS, 1, 2, 1),
    width: bounded(env.LIVE_VIDEO_WIDTH, 320, 1920, 1280),
    height: bounded(env.LIVE_VIDEO_HEIGHT, 240, 1080, 720),
    quality: bounded(env.LIVE_VIDEO_QUALITY, 40, 95, 84),
  }
}

export function publicQwenConfig(config) {
  if (!config) return {}
  const { model, endpoint, modes, inputMode, preferred } = config
  return { qwenLive: { configured: true, model, endpoint, modes, inputMode, preferred } }
}
