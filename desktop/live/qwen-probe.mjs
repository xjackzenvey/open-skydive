import { LiveSession, liveOptions } from './index.mjs'
import { QWEN_FREE_TIER_ERROR } from './config.mjs'

// Disposable text-only input. Never attach capture, microphone or action handlers.
export async function probeQwen(config, { preview = false, signal, Socket } = {}) {
  const qwenLive = { ...config, audioOutput: preview || config.audioOutput }
  const options = liveOptions({ qwenLive }, { provider: 'qwen', inputMode: 'text' })
  const chunks = []
  const done = Promise.withResolvers()
  let bytes = 0
  const probe = new LiveSession({ ...options, Socket, startTimeoutMs: 12000 }, {
    onAudioChunk({ data }) {
      if (!preview) return
      const chunk = Buffer.from(data, 'base64')
      bytes += chunk.length
      if (bytes > 24000 * 2 * 10) return done.resolve(false)
      chunks.push(chunk)
    },
    onTurnComplete: () => done.resolve(true),
    onError: () => done.resolve(false),
    onClose: () => done.resolve(false),
  })
  const cancel = () => probe.close()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, 20000)
  try {
    if (signal?.aborted) return false
    await probe.connect()
    if (!preview) return probe.ready
    await probe.protocol.submit('请只朗读这一句，不要调用工具：你好，我是千问，很高兴见到你。')
    if (!(await done.promise) || !chunks.length || signal?.aborted) return false
    return { data: Buffer.concat(chunks).toString('base64'), sampleRate: 24000 }
  } catch (error) {
    if (error.message === QWEN_FREE_TIER_ERROR) throw error
    return false
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    probe.close()
  }
}
