// On-demand, user-triggered preparation of the official OpenAI Codex CLI binary.
// Never downloads automatically, never modifies system PATH or ~/.codex,
// and strictly verifies the pinned SHA-256 digest before extracting or installing.
import { execFile as execFileCb } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  createReadStream,
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep, win32 } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCb)

export const CODEX_RELEASE_SOURCE = 'https://github.com/openai/codex/releases'
export const CODEX_RELEASE_TAG = 'rust-v0.179.0'
const CODEX_RELEASE_BASE = `${CODEX_RELEASE_SOURCE}/download/${CODEX_RELEASE_TAG}/`
const MAX_REDIRECTS = 5
const IDLE_TIMEOUT_MS = 30000
const USER_AGENT = 'open-skydive-codex-bootstrap'

export const CODEX_MIRROR_PREFIXES = Object.freeze([
  'https://gh-proxy.org/',
  'https://gh-proxy.com/',
  'https://hk.gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
])

export const CODEX_RELEASE_ASSETS = Object.freeze({
  'darwin-arm64': Object.freeze({
    file: 'codex-aarch64-apple-darwin.tar.gz',
    bytes: 119935290,
    sha256: '284f2bc9c57035c21502ccbec64ffee0f3b10f869f84c639b2cfaf636c9bfb60',
    archiveType: 'tar.gz',
    binaryName: 'codex',
  }),
  'darwin-x64': Object.freeze({
    file: 'codex-x86_64-apple-darwin.tar.gz',
    bytes: 130017036,
    sha256: 'f5fc19594f8154963cb3f38eb9fd1f98c2f5288a6c7f2b3a6ae5b76aab0011ff',
    archiveType: 'tar.gz',
    binaryName: 'codex',
  }),
  'linux-x64': Object.freeze({
    file: 'codex-x86_64-unknown-linux-musl.tar.gz',
    bytes: 125716598,
    sha256: '8b465d21c85547983e2b4c789f5c05075b746fcff7cd67455b65481c78c93e74',
    archiveType: 'tar.gz',
    binaryName: 'codex',
  }),
  'linux-arm64': Object.freeze({
    file: 'codex-aarch64-unknown-linux-musl.tar.gz',
    bytes: 127298425,
    sha256: '822d7addc8c196cb61a6e34a6f5f95bbd8a60932c348784e70d6535582097a04',
    archiveType: 'tar.gz',
    binaryName: 'codex',
  }),
  'win32-x64': Object.freeze({
    file: 'codex-x86_64-pc-windows-msvc.exe.zip',
    bytes: 205904572,
    sha256: 'd82d17aad11c86801df9d00182335bd20e95e6dd412abeef5fde441387e2873d',
    archiveType: 'zip',
    binaryName: 'codex.exe',
  }),
  'win32-arm64': Object.freeze({
    file: 'codex-aarch64-pc-windows-msvc.exe.zip',
    bytes: 190742225,
    sha256: 'd5305aba4639e2d5aeae453427d1939ec8161c6634494dc9d083a2f81de08a78',
    archiveType: 'zip',
    binaryName: 'codex.exe',
  }),
})

function bootstrapError(code, message) {
  const err = Error(message || code)
  err.code = code
  return err
}

export function codexAssetInfo(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`
  const asset = Object.hasOwn(CODEX_RELEASE_ASSETS, key) ? CODEX_RELEASE_ASSETS[key] : null
  if (!asset) return null
  return {
    target: key,
    source: CODEX_RELEASE_SOURCE,
    tag: CODEX_RELEASE_TAG,
    url: CODEX_RELEASE_BASE + asset.file,
    ...asset,
  }
}

export function privateCodexDir(userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) return ''
  return join(userDataDir.trim(), 'bin')
}

export function privateCodexPath(userDataDir, platform = process.platform) {
  const dir = privateCodexDir(userDataDir)
  if (!dir) return ''
  return join(dir, platform === 'win32' ? 'codex.exe' : 'codex')
}

const macBinDirs = ['/opt/homebrew/bin', '/usr/local/bin']

// Finder launches do not inherit the user's shell setup. Look for CLI installs
// without running shell startup files or importing their environment.
function macCodexCandidates(home) {
  const candidates = macBinDirs.map((dir) => posix.join(dir, 'codex'))
  if (home?.startsWith('/')) {
    for (const dir of ['.local/bin', '.npm-global/bin', '.volta/bin']) candidates.push(posix.join(home, dir, 'codex'))
    const nvm = globSync('.nvm/versions/node/v*/bin/codex', { cwd: home })
    nvm.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    for (const file of nvm) candidates.push(posix.join(home, file))
  }
  return candidates
}

// Strict discovery order:
// 1. SKYDIVE_CODEX_PATH
// 2. App private dir: join(userData, 'bin', platform === 'win32' ? 'codex.exe' : 'codex')
// 3. System PATH (plus standard POSIX install locations)
export function resolveCodexCandidates({
  userDataDir = '',
  env = process.env,
  platform = process.platform,
} = {}) {
  const candidates = []
  const explicit = typeof env?.SKYDIVE_CODEX_PATH === 'string' ? env.SKYDIVE_CODEX_PATH.trim() : ''
  if (explicit) candidates.push(explicit)
  const effectiveUserData =
    (typeof userDataDir === 'string' && userDataDir.trim()) ||
    (typeof env?.SKYDIVE_USER_DATA === 'string' ? env.SKYDIVE_USER_DATA.trim() : '')
  const privateBin = privateCodexPath(effectiveUserData, platform)
  if (privateBin) candidates.push(privateBin)
  candidates.push(platform === 'win32' ? 'codex.exe' : 'codex')
  if (platform === 'darwin') candidates.push(...macCodexCandidates(env?.HOME))
  else if (platform === 'linux') candidates.push('/usr/local/bin/codex', '/usr/bin/codex')
  return [...new Set(candidates)]
}

export function resolveCodexBinary({
  binary,
  userDataDir = '',
  env = process.env,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  if (typeof binary === 'string' && binary.trim()) return binary.trim()
  const candidates = resolveCodexCandidates({ userDataDir, env, platform })
  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (exists(candidate)) return candidate
    } else {
      return candidate
    }
  }
  return candidates[0] || (platform === 'win32' ? 'codex.exe' : 'codex')
}

export function secureHttpsUrl(value, base) {
  const url = URL.parse(value, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw bootstrapError('invalidUrl', '下载地址必须是无用户名和密码的 HTTPS 地址')
  }
  return url
}

export function codexDownloadSources(assetUrl, env = process.env, useMirrors = false) {
  const custom = typeof env?.SKYDIVE_CODEX_DOWNLOAD_URL === 'string' ? env.SKYDIVE_CODEX_DOWNLOAD_URL.trim() : ''
  const direct = secureHttpsUrl(custom || assetUrl).href
  if (!useMirrors)
    return [{ id: custom ? 'custom' : 'direct', label: custom ? new URL(direct).host : 'GitHub', url: direct }]
  // Never forward a private download URL to a third party.
  if (custom) return []
  const sources = []
  const configured = String(env?.SKYDIVE_GITHUB_MIRRORS ?? '').trim()
  const prefixes =
    configured === 'off' || configured === '0' || configured === 'none'
      ? []
      : !configured || configured === 'auto'
        ? CODEX_MIRROR_PREFIXES
        : configured.split(',')
  const seen = new Set([direct])
  for (const prefix of prefixes) {
    const base = URL.parse(String(prefix).trim())
    if (!base || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) continue
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    const mirrorUrl = base.href + direct
    if (seen.has(mirrorUrl)) continue
    seen.add(mirrorUrl)
    sources.push({ id: base.host, label: base.host, url: mirrorUrl })
  }
  return sources
}

function readWindowsEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined
  if (env[name] !== undefined) return env[name]
  const lower = name.toLowerCase()
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower && env[k] !== undefined)
  return key === undefined ? undefined : env[key]
}

export function resolveTarCommand({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== 'win32') return 'tar'
  const systemRoot =
    [readWindowsEnv(env, 'SystemRoot'), readWindowsEnv(env, 'WINDIR')]
      .find((value) => typeof value === 'string' && value.trim())
      ?.trim() || 'C:\\Windows'
  const candidate = win32.join(systemRoot, 'System32', 'tar.exe')
  return exists(candidate) ? candidate : 'tar'
}

export function cliEnvironment(env, binary = '', platform = process.platform) {
  const allowed = /^(HOME|USER|USERPROFILE|CODEX_HOME|VOLTA_HOME|PATH|PATHEXT|TMPDIR|TEMP|TMP|LANG|LC_ALL|SYSTEMROOT|WINDIR|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMDATA|HOMEDRIVE|HOMEPATH|COMSPEC)$/i
  const child = Object.fromEntries(Object.entries(env || {}).filter(([name]) => allowed.test(name)))
  // npm's codex launcher uses /usr/bin/env node even when invoked by absolute path.
  if (platform === 'darwin' && binary.startsWith('/')) {
    const dirs = (child.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':')
    const bin = posix.dirname(binary)
    if (!bin.includes(':')) dirs.push(bin)
    child.PATH = [...new Set([...dirs, ...macBinDirs])].join(':')
  }
  return child
}

function checkArchiveEntriesSafe(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw bootstrapError('extractFailed', '组件压缩包为空或格式无效')
  }
  for (const raw of entries) {
    const entry = String(raw || '').trim()
    if (!entry) continue
    if (
      entry.startsWith('/') ||
      entry.startsWith('\\') ||
      /^[a-zA-Z]:/.test(entry) ||
      entry.includes('\0') ||
      entry.split(/[\\/]+/).includes('..')
    ) {
      throw bootstrapError('unsafeArchive', '组件压缩包包含不安全路径，已拒绝解压')
    }
  }
}

async function fetchHttpsWithRedirects(fetchImpl, url, signal) {
  let target = secureHttpsUrl(url)
  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
  for (let hops = 0; ; hops++) {
    signal?.throwIfAborted()
    let response
    try {
      response = await fetchImpl(target.href, { headers, credentials: 'omit', redirect: 'manual', signal })
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw bootstrapError('cancelled', '已取消准备登录组件')
      throw bootstrapError('downloadFailed', '网络下载失败')
    }
    const status = response.status
    if (response.ok) return response
    try {
      await response.body?.cancel?.()
    } catch {}
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers?.get?.('location')
      if (!location || hops >= MAX_REDIRECTS) throw bootstrapError('downloadFailed', '重定向无效或次数过多')
      target = secureHttpsUrl(location, target)
      continue
    }
    throw bootstrapError('downloadFailed', `HTTP ${status}`)
  }
}

function responseSize(headers) {
  const length = headers?.get?.('content-length')
  return /^\d+$/.test(length ?? '') ? Number(length) : undefined
}

async function downloadAndVerifyToFile(
  url,
  file,
  { expectedSha256, expectedBytes, fetchImpl, signal, onProgress, idleTimeoutMs, sourceLabel },
) {
  const hash = createHash('sha256')
  const idleController = new AbortController()
  const combined = signal ? AbortSignal.any([signal, idleController.signal]) : idleController.signal
  let stalled = false
  let timer = null
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      idleController.abort(bootstrapError('timeout', '下载超时'))
    }, idleTimeoutMs)
  }
  let reader = null
  let handle = null
  let received = 0
  const maxBytes = expectedBytes ? expectedBytes : 256 * 1024 * 1024
  const onAbort = () => {
    try {
      reader?.cancel?.().catch?.(() => {})
    } catch {}
  }
  combined.addEventListener('abort', onAbort, { once: true })
  arm()
  try {
    const response = await fetchHttpsWithRedirects(fetchImpl, url, combined)
    const headerTotal = responseSize(response.headers)
    const total = expectedBytes || headerTotal || 0
    if (headerTotal != null && expectedBytes && headerTotal !== expectedBytes) {
      throw bootstrapError('checksumMismatch', '组件包大小与官方固定校验值不符')
    }
    if (headerTotal != null && headerTotal > maxBytes) {
      throw bootstrapError('checksumMismatch', '组件包大小超出限制')
    }
    reader = response.body?.getReader?.()
    if (!reader) throw bootstrapError('downloadFailed', '下载响应为空')
    handle = await open(file, 'w', 0o600)
    onProgress?.({ phase: 'downloading', received: 0, total, percent: 0, source: sourceLabel })
    for (;;) {
      combined.throwIfAborted()
      arm()
      let step
      try {
        step = await reader.read()
      } catch (err) {
        if (signal?.aborted) throw bootstrapError('cancelled', '已取消准备登录组件')
        if (stalled) throw bootstrapError('timeout', '下载超时')
        throw bootstrapError('downloadFailed', err?.message || '下载中断')
      }
      arm()
      if (combined.aborted) {
        if (signal?.aborted) throw bootstrapError('cancelled', '已取消准备登录组件')
        throw bootstrapError('timeout', '下载超时')
      }
      const { value, done } = step
      if (done) break
      if (!value?.byteLength) continue
      if (received + value.byteLength > maxBytes) {
        throw bootstrapError('checksumMismatch', '组件包大小超出官方固定值')
      }
      let offset = 0
      while (offset < value.byteLength) {
        const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset)
        if (!bytesWritten) throw bootstrapError('downloadFailed', '写入临时文件失败')
        offset += bytesWritten
      }
      hash.update(value)
      received += value.byteLength
      const percent = total ? Math.min(100, Math.floor((received / total) * 100)) : 0
      onProgress?.({ phase: 'downloading', received, total, percent, source: sourceLabel })
    }
    if (signal?.aborted) throw bootstrapError('cancelled', '已取消准备登录组件')
    if (expectedBytes && received !== expectedBytes) {
      throw bootstrapError('checksumMismatch', '下载不完整或与官方包体积不符')
    }
    onProgress?.({ phase: 'verifying', received, total: total || received, percent: 100, source: sourceLabel })
    if (hash.digest('hex') !== expectedSha256.toLowerCase()) {
      throw bootstrapError('checksumMismatch', '组件包 SHA-256 校验失败，已丢弃')
    }
    return received
  } catch (err) {
    if (signal?.aborted) throw bootstrapError('cancelled', '已取消准备登录组件')
    if (stalled) throw bootstrapError('timeout', '下载超时')
    throw err
  } finally {
    clearTimeout(timer)
    combined.removeEventListener('abort', onAbort)
    try {
      await reader?.cancel?.()
    } catch {}
    try {
      reader?.releaseLock?.()
    } catch {}
    try {
      await handle?.close?.()
    } catch {}
  }
}

async function stageAndVerifyLocalArchive(sourcePath, stagedFile, { expectedBytes, expectedSha256, signal }) {
  signal?.throwIfAborted()
  const st = lstatSync(sourcePath)
  if (!st.isFile()) throw bootstrapError('invalidArchive', '请选择常规归档文件')
  if (expectedBytes && st.size !== expectedBytes) {
    throw bootstrapError('checksumMismatch', '离线组件包大小与当前平台官方固定包不符')
  }
  const maxBytes = expectedBytes || 256 * 1024 * 1024
  const hash = createHash('sha256')
  const stream = createReadStream(sourcePath)
  let handle = null
  let received = 0
  try {
    handle = await open(stagedFile, 'w', 0o600)
    for await (const chunk of stream) {
      if (signal?.aborted) {
        stream.destroy()
        throw bootstrapError('cancelled', '已取消导入登录组件')
      }
      if (!chunk?.byteLength) continue
      if (received + chunk.byteLength > maxBytes) {
        stream.destroy()
        throw bootstrapError('checksumMismatch', '离线组件包大小超出官方固定值')
      }
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
        if (!bytesWritten) throw bootstrapError('invalidArchive', '写入临时归档文件失败')
        offset += bytesWritten
      }
      hash.update(chunk)
      received += chunk.byteLength
    }
    if (signal?.aborted) throw bootstrapError('cancelled', '已取消导入登录组件')
    if (expectedBytes && received !== expectedBytes) {
      throw bootstrapError('checksumMismatch', '离线组件包大小与当前平台官方固定包不符')
    }
    if (hash.digest('hex') !== expectedSha256.toLowerCase()) {
      throw bootstrapError('checksumMismatch', '离线组件包 SHA-256 校验失败，已拒绝导入')
    }
    return stagedFile
  } finally {
    stream.destroy()
    try {
      await handle?.close?.()
    } catch {}
  }
}

function ensurePrivateBinDir(userDataDir, platform) {
  const binDir = privateCodexDir(userDataDir)
  if (!binDir) throw bootstrapError('invalidConfig', '缺少应用私有目录路径')
  mkdirSync(dirname(binDir), { recursive: true })
  const existing = lstatSync(binDir, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw bootstrapError('unsafePath', '应用私有 bin 目录异常，已拒绝写入')
    }
  } else {
    mkdirSync(binDir, { recursive: true, mode: 0o700 })
  }
  if (platform !== 'win32') chmodSync(binDir, 0o700)
  return binDir
}

function findExtractedBinary(extractDir, binaryName) {
  const rootReal = realpathSync(extractDir)
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        throw bootstrapError('unsafeArchive', '组件包内包含符号链接，已拒绝安装')
      }
      if (st.isDirectory()) {
        walk(full)
        continue
      }
      if (!st.isFile()) continue
      const real = realpathSync(full)
      if (real !== rootReal && !real.startsWith(rootReal + sep)) {
        throw bootstrapError('unsafeArchive', '组件包解压路径越界，已拒绝安装')
      }
      found.push({ path: full, name: entry })
    }
  }
  walk(extractDir)
  const lowerTarget = binaryName.toLowerCase()
  const exact = found.find((f) => f.name.toLowerCase() === lowerTarget)
  if (exact) return exact.path
  const prefixed = found.find((f) =>
    lowerTarget.endsWith('.exe')
      ? /^codex(?:-[a-z0-9._-]+)?\.exe$/i.test(f.name)
      : /^codex(?:-[a-z0-9._-]+)?$/i.test(f.name) && !/\.(?:txt|md|json|sig|sha256|zst|gz|zip)$/i.test(f.name),
  )
  if (prefixed) return prefixed.path
  if (found.length === 1) return found[0].path
  throw bootstrapError('extractFailed', '组件包中未找到可执行的 Codex 程序')
}

async function extractAndInstall({
  archivePath,
  archiveType,
  binaryName,
  binDir,
  tempDir,
  platform,
  env,
  execFile,
  exists,
  signal,
  onProgress,
}) {
  signal?.throwIfAborted()
  onProgress?.({ phase: 'extracting', percent: 100 })
  const tarCmd = resolveTarCommand({ platform, env, exists })
  const listArgs = archiveType === 'zip' ? ['-tf', archivePath] : ['-tzf', archivePath]
  let listOut
  try {
    const res = await execFile(tarCmd, listArgs, {
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal,
    })
    listOut = String(res?.stdout || '')
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw bootstrapError('cancelled', '已取消准备登录组件')
    throw bootstrapError('extractFailed', '无法读取组件压缩包目录')
  }
  const entries = listOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  checkArchiveEntriesSafe(entries)

  const extractDir = join(tempDir, 'extract')
  mkdirSync(extractDir, { recursive: true, mode: 0o700 })
  const extractArgs = archiveType === 'zip' ? ['-xf', archivePath, '-C', extractDir] : ['-xzf', archivePath, '-C', extractDir]
  try {
    await execFile(tarCmd, extractArgs, {
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal,
    })
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw bootstrapError('cancelled', '已取消准备登录组件')
    throw bootstrapError('extractFailed', '解压官方登录组件失败')
  }
  signal?.throwIfAborted()

  const extractedBin = findExtractedBinary(extractDir, binaryName)
  if (platform !== 'win32') chmodSync(extractedBin, 0o700)

  onProgress?.({ phase: 'checking', percent: 100 })
  let version = ''
  try {
    const { stdout } = await execFile(extractedBin, ['--version'], {
      timeout: 15000,
      windowsHide: true,
      env: cliEnvironment(env),
      signal,
    })
    const line = String(stdout || '').trim().split(/\r?\n/)[0] || ''
    version = line.replace(/^codex(?:-cli)?\s+/i, '').trim() || line
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw bootstrapError('cancelled', '已取消准备登录组件')
    throw bootstrapError('selfCheckFailed', '登录组件可执行性自检失败，未替换现有文件')
  }
  if (!version) throw bootstrapError('selfCheckFailed', '登录组件版本自检输出为空')

  signal?.throwIfAborted()
  const targetPath = join(binDir, binaryName)
  const existingTarget = lstatSync(targetPath, { throwIfNoEntry: false })
  if (existingTarget && existingTarget.isSymbolicLink()) {
    throw bootstrapError('unsafePath', '目标二进制路径为符号链接，已拒绝覆盖')
  }
  const stagedPath = join(binDir, `.codex-stage-${randomUUID()}`)
  renameSync(extractedBin, stagedPath)
  try {
    if (platform !== 'win32') chmodSync(stagedPath, 0o700)
    renameSync(stagedPath, targetPath)
    if (platform !== 'win32') chmodSync(targetPath, 0o700)
  } catch (err) {
    try {
      rmSync(stagedPath, { force: true })
    } catch {}
    throw bootstrapError('installFailed', err?.message || '原子替换登录组件失败')
  }
  return { binary: targetPath, version }
}

export async function prepareCodexBinary({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fetchImpl = fetch,
  execFile = execFileAsync,
  exists = existsSync,
  assetOverride = null,
  sourcesOverride = null,
  useMirrors = false,
  signal,
  onProgress,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
} = {}) {
  const asset = assetOverride || codexAssetInfo(platform, arch)
  if (!asset) throw bootstrapError('unsupportedPlatform', `当前平台暂不支持自动准备官方登录组件（${platform}-${arch}）`)
  if (typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(asset.sha256)) {
    throw bootstrapError('invalidConfig', '缺少有效的固定 SHA-256 校验值')
  }
  signal?.throwIfAborted()
  const binDir = ensurePrivateBinDir(userDataDir, platform)
  const tempDir = mkdtempSync(join(binDir, '.codex-tmp-'))
  if (platform !== 'win32') chmodSync(tempDir, 0o700)
  const archiveFile = join(tempDir, asset.file)
  try {
    const sources = Array.isArray(sourcesOverride) && sourcesOverride.length
      ? sourcesOverride.map((item) => {
          const href = secureHttpsUrl(typeof item === 'string' ? item : item.url).href
          return typeof item === 'string' ? { id: 'custom', label: new URL(href).host, url: href } : { ...item, url: href }
        })
      : codexDownloadSources(asset.url, env, useMirrors)
    if (!sources.length) throw bootstrapError('downloadFailed', '没有可用的下载源')
    let lastError = null
    let downloadedFrom = null
    for (const source of sources) {
      signal?.throwIfAborted()
      try {
        await downloadAndVerifyToFile(source.url, archiveFile, {
          expectedSha256: asset.sha256,
          expectedBytes: asset.bytes,
          fetchImpl,
          signal,
          onProgress,
          idleTimeoutMs,
          sourceLabel: source.label,
        })
        downloadedFrom = source.label
        lastError = null
        break
      } catch (err) {
        try {
          rmSync(archiveFile, { force: true })
        } catch {}
        if (err?.code === 'cancelled' || signal?.aborted) throw bootstrapError('cancelled', '已取消准备登录组件')
        lastError = err
      }
    }
    if (lastError) {
      if (!useMirrors && !sourcesOverride && ['downloadFailed', 'timeout', 'checksumMismatch'].includes(lastError.code))
        lastError.offerMirrors = codexDownloadSources(asset.url, env, true).length > 0
      throw lastError
    }
    const installed = await extractAndInstall({
      archivePath: archiveFile,
      archiveType: asset.archiveType,
      binaryName: asset.binaryName,
      binDir,
      tempDir,
      platform,
      env,
      execFile,
      exists,
      signal,
      onProgress,
    })
    onProgress?.({ phase: 'ready', percent: 100, source: downloadedFrom })
    return {
      ok: true,
      binary: installed.binary,
      version: installed.version,
      source: downloadedFrom,
      tag: asset.tag || CODEX_RELEASE_TAG,
    }
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  }
}

export async function importCodexArchive({
  archivePath,
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  execFile = execFileAsync,
  exists = existsSync,
  assetOverride = null,
  signal,
  onProgress,
} = {}) {
  const asset = assetOverride || codexAssetInfo(platform, arch)
  if (!asset) throw bootstrapError('unsupportedPlatform', `当前平台暂不支持导入官方登录组件（${platform}-${arch}）`)
  if (typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(asset.sha256)) {
    throw bootstrapError('invalidConfig', '缺少有效的固定 SHA-256 校验值')
  }
  if (typeof archivePath !== 'string' || !archivePath.trim()) {
    throw bootstrapError('invalidArchive', '未选择组件归档文件')
  }
  const resolvedArchive = resolve(archivePath)
  signal?.throwIfAborted()
  const binDir = ensurePrivateBinDir(userDataDir, platform)
  const tempDir = mkdtempSync(join(binDir, '.codex-import-'))
  if (platform !== 'win32') chmodSync(tempDir, 0o700)
  const stagedArchive = join(tempDir, asset.file)
  try {
    onProgress?.({ phase: 'verifying', percent: 50, source: 'offline' })
    await stageAndVerifyLocalArchive(resolvedArchive, stagedArchive, {
      expectedBytes: asset.bytes,
      expectedSha256: asset.sha256,
      signal,
    })
    const installed = await extractAndInstall({
      archivePath: stagedArchive,
      archiveType: asset.archiveType,
      binaryName: asset.binaryName,
      binDir,
      tempDir,
      platform,
      env,
      execFile,
      exists,
      signal,
      onProgress,
    })
    onProgress?.({ phase: 'ready', percent: 100, source: 'offline' })
    return {
      ok: true,
      binary: installed.binary,
      version: installed.version,
      source: 'offline',
      tag: asset.tag || CODEX_RELEASE_TAG,
    }
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  }
}

export function createCodexBootstrapController({ userDataDir, platform = process.platform, arch = process.arch, env = process.env } = {}) {
  let active = null

  function cancel() {
    if (!active) return false
    active.abort(bootstrapError('cancelled', '已取消准备登录组件'))
    return true
  }

  async function run(fn) {
    if (active) return { ok: false, code: 'busy' }
    const controller = new AbortController()
    active = controller
    try {
      return await fn(controller.signal)
    } catch (err) {
      return { ok: false, code: err?.code || 'downloadFailed', detail: err?.message || '', offerMirrors: err?.offerMirrors === true }
    } finally {
      if (active === controller) active = null
    }
  }

  return {
    assetInfo: () => codexAssetInfo(platform, arch),
    prepare: (opts = {}) =>
      run((signal) => prepareCodexBinary({ userDataDir, platform, arch, env, ...opts, signal })),
    importArchive: (archivePath, opts = {}) =>
      run((signal) => importCodexArchive({ archivePath, userDataDir, platform, arch, env, ...opts, signal })),
    cancel,
    get active() {
      return Boolean(active)
    },
  }
}
