// Direct GitHub access is the default. Probe mirrors only when explicitly enabled.
// Always verify the pinned digest before accepting an archive from any source.
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { open, rm } from 'node:fs/promises'

const MAX_BYTES = 256 * 1024 * 1024
const MAX_REDIRECTS = 5
const PROBE_BYTES = 512 * 1024
const PROBE_TIMEOUT_MS = 5000
const MIN_DIRECT_BYTES_PER_SECOND = 1024 * 1024
const IDLE_TIMEOUT_MS = 30000
const USER_AGENT = 'open-skydive-voice-install'

export const MIRROR_PREFIXES = [
  'https://gh-proxy.org/',
  'https://gh-proxy.com/',
  'https://hk.gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
]

export function voiceArchiveUrl(modelName) {
  return `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${modelName}.tar.bz2`
}

function secureURL(value, base) {
  const url = URL.parse(value, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new VoiceSourceError('语音包来源必须是无用户名和密码的 HTTPS 地址')
  }
  return url
}

export function voiceSources(url, env = process.env) {
  const custom = typeof env?.SKYDIVE_VOICE_URL === 'string' ? env.SKYDIVE_VOICE_URL.trim() : ''
  if (custom) {
    const target = secureURL(custom)
    return [{ id: 'custom', label: target.host, url: target.href }]
  }
  const configured = String(env?.SKYDIVE_GITHUB_MIRRORS ?? '').trim()
  const prefixes = configured === 'auto' ? MIRROR_PREFIXES : configured.split(',')
  const direct = secureURL(url).href
  const sources = [{ id: 'direct', label: 'GitHub', url: direct }]
  const seen = new Set([direct])
  for (const prefix of prefixes) {
    const base = URL.parse(prefix.trim())
    if (!base || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash)
      continue
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    const mirrorUrl = base.href + direct
    if (seen.has(mirrorUrl)) continue
    seen.add(mirrorUrl)
    sources.push({ id: base.host, label: base.host, url: mirrorUrl })
  }
  return sources
}

export class VoiceSourceError extends Error {}
class TransientFailure extends VoiceSourceError {}

// Validate each Location before following it. Never forward ambient credentials.
async function fetchArchive(fetchImpl, url, signal, range) {
  let target = secureURL(url)
  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
  if (range) headers.range = range
  for (let hops = 0; ; hops++) {
    let response
    try {
      response = await fetchImpl(target.href, { headers, credentials: 'omit', redirect: 'manual', signal })
    } catch {
      throw new TransientFailure('连接失败')
    }
    const status = response.status
    if (response.ok) return response
    try {
      await response.body?.cancel()
    } catch {}
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers.get('location')
      if (!location || hops >= MAX_REDIRECTS) throw new VoiceSourceError('重定向无效或次数过多')
      target = secureURL(location, target)
      continue
    }
    if (status === 408 || status === 429 || status >= 500) throw new TransientFailure('HTTP ' + status)
    throw new VoiceSourceError('HTTP ' + status)
  }
}

function responseSize(headers) {
  const total = headers?.get?.('content-range')?.match(/\/(\d+)\s*$/)?.[1]
  if (total) return Number(total)
  const length = headers?.get?.('content-length')
  return /^\d+$/.test(length ?? '') ? Number(length) : undefined
}

export async function probeSource(
  source,
  { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS, sampleBytes = PROBE_BYTES, signal } = {},
) {
  if (signal?.aborted) throw Error('下载已取消')
  const started = Date.now()
  const controller = new AbortController()
  let timedOut = false
  let canceled = false
  const onAbort = () => {
    canceled = true
    controller.abort()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const response = await fetchArchive(
      fetchImpl,
      source.url,
      controller.signal,
      `bytes=0-${sampleBytes - 1}`,
    )
    const total = responseSize(response.headers)
    const reader = response.body?.getReader?.()
    if (!reader) throw Error('响应没有内容')
    let bytes = 0
    try {
      while (bytes < sampleBytes) {
        const { value, done } = await reader.read()
        if (done) break
        if (value?.byteLength) bytes += Math.min(value.byteLength, sampleBytes - bytes)
      }
    } catch (error) {
      if (!timedOut || bytes === 0) throw error
    } finally {
      try {
        await reader.cancel?.()
      } catch {}
      try {
        reader.releaseLock?.()
      } catch {}
    }
    if (!bytes) throw Error('探测响应为空')
    const elapsedMs = Math.max(1, Date.now() - started)
    return { ...source, ok: true, total, bytes, elapsedMs, bytesPerSecond: bytes / (elapsedMs / 1000) }
  } catch (error) {
    if (canceled || signal?.aborted) throw Error('下载已取消')
    if (timedOut) throw Error('连接超时')
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

export function rankSources(probes, { minDirectBytesPerSecond = MIN_DIRECT_BYTES_PER_SECOND } = {}) {
  const usable = (probes ?? []).filter((probe) => probe?.ok && probe.bytes > 0)
  const rate = (probe) => (Number.isFinite(probe.bytesPerSecond) ? probe.bytesPerSecond : 0)
  const direct = usable.find((probe) => probe.id === 'direct')
  const mirrors = usable.filter((probe) => probe.id !== 'direct').sort((a, b) => rate(b) - rate(a))
  if (direct && rate(direct) >= minDirectBytesPerSecond) return [direct, ...mirrors]
  return direct ? [...mirrors, direct] : mirrors
}

export async function resolveVoiceSources(url, options = {}) {
  const {
    env = process.env,
    fetchImpl = fetch,
    timeoutMs = PROBE_TIMEOUT_MS,
    sampleBytes = PROBE_BYTES,
    minDirectBytesPerSecond = MIN_DIRECT_BYTES_PER_SECOND,
    signal,
  } = options
  if (signal?.aborted) throw Error('下载已取消')
  const sources = voiceSources(url, env)
  // A single source needs no speed comparison. It may not support Range requests.
  if (sources.length === 1) return { probes: [], ranked: sources }
  const probes = await Promise.all(
    sources.map(async (source) => {
      try {
        return await probeSource(source, { fetchImpl, timeoutMs, sampleBytes, signal })
      } catch (error) {
        return { ...source, ok: false, error }
      }
    }),
  )
  if (signal?.aborted) throw Error('下载已取消')
  return { probes, ranked: rankSources(probes, { minDirectBytesPerSecond }) }
}

async function downloadFile(
  url,
  file,
  { fetchImpl, log, onProgress, idleTimeoutMs, expectedSha256, maxBytes = MAX_BYTES, signal },
) {
  if (signal?.aborted) throw Error('下载已取消')
  const hash = createHash('sha256')
  const controller = new AbortController()
  let stalled = false
  let canceled = false
  const onAbort = () => {
    canceled = true
    controller.abort()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  let timer
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      controller.abort()
    }, idleTimeoutMs)
  }
  let reader, handle
  let received = 0
  const maxMiB = Math.round(maxBytes / (1024 * 1024))
  arm()
  try {
    const response = await fetchArchive(fetchImpl, url, controller.signal)
    const total = responseSize(response.headers)
    reader = response.body?.getReader?.()
    if (!reader) throw new VoiceSourceError('响应没有内容')
    if (total > maxBytes) throw new VoiceSourceError(`语音包超过 ${maxMiB} MiB 上限`)
    handle = await open(file, 'w')
    let loggedAt = Date.now()
    for (;;) {
      if (canceled || signal?.aborted) throw Error('下载已取消')
      arm()
      const { value, done } = await reader.read().catch(() => {
        if (canceled || signal?.aborted) throw Error('下载已取消')
        throw new TransientFailure('下载中断')
      })
      arm()
      if (done) break
      if (!value?.byteLength) continue
      if (received + value.byteLength > maxBytes) throw new VoiceSourceError(`语音包超过 ${maxMiB} MiB 上限`)
      if (total != null && received + value.byteLength > total) throw new VoiceSourceError('响应大小超过预期')
      let offset = 0
      while (offset < value.byteLength) {
        const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset)
        if (!bytesWritten) throw Error('写入失败')
        offset += bytesWritten
      }
      hash.update(value)
      received += value.byteLength
      onProgress?.(received, total)
      const now = Date.now()
      if (now - loggedAt >= 2000) {
        loggedAt = now
        const amount = (received / 1048576).toFixed(1)
        const percent = total ? ` ${Math.floor((received / total) * 100)}%` : ''
        log(`已下载 ${amount} MB${percent}`)
      }
    }
    if (total != null && received !== total) throw new TransientFailure(`下载不完整（${received}/${total}）`)
    if (hash.digest('hex') !== expectedSha256) throw new VoiceSourceError('语音模型校验失败')
    return received
  } catch (error) {
    if (canceled || signal?.aborted) throw Error('下载已取消')
    if (stalled && error instanceof TransientFailure) throw new TransientFailure('下载超时')
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    try {
      await reader?.cancel?.()
    } catch {}
    try {
      reader?.releaseLock?.()
    } catch {}
    await handle?.close()
  }
}

export async function downloadVoiceArchive({
  url,
  file,
  expectedSha256,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
  onProgress,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  minDirectBytesPerSecond = MIN_DIRECT_BYTES_PER_SECOND,
  maxBytes = MAX_BYTES,
  signal,
} = {}) {
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw Error('语音包缺少有效的 SHA-256 校验值')
  }
  if (signal?.aborted) throw Error('下载已取消')
  const { probes, ranked } = await resolveVoiceSources(url, {
    env,
    fetchImpl,
    timeoutMs: probeTimeoutMs,
    minDirectBytesPerSecond,
    signal,
  })
  if (!ranked.length) {
    const detail = probes.map((probe) => `${probe.label}: ${probe.error?.message ?? '不可用'}`).join('; ')
    throw new VoiceSourceError('无法连接 GitHub 或镜像' + (detail ? `（${detail}）` : ''))
  }
  const options = {
    fetchImpl,
    log,
    onProgress,
    idleTimeoutMs,
    expectedSha256: expectedSha256.toLowerCase(),
    maxBytes,
    signal,
  }
  const failures = []
  for (const source of ranked) {
    if (signal?.aborted) throw Error('下载已取消')
    const speed = source.bytesPerSecond ? `，约 ${(source.bytesPerSecond / 1048576).toFixed(1)} MB/s` : ''
    log(`语音包下载: ${source.label}${speed}`)
    for (let attempt = 0; ; attempt++) {
      try {
        await downloadFile(source.url, file, options)
        return source
      } catch (error) {
        await rm(file, { force: true })
        if (signal?.aborted) throw Error('下载已取消')
        if (!(error instanceof VoiceSourceError)) throw error
        // Try another source immediately if available. Retry transient errors only.
        if (ranked.length === 1 && error instanceof TransientFailure && attempt < 2) {
          await sleep(250 * 2 ** attempt)
          continue
        }
        failures.push(`${source.label}: ${error.message}`)
        log(`语音包下载失败（${source.label}）: ${error.message}`)
        break
      }
    }
  }
  throw new VoiceSourceError('语音包下载失败: ' + failures.join('; '))
}
