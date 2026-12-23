// Lightweight desktop updater: HTTPS manifest + streaming SHA-256 check + safe post-quit swap.
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const DEFAULT_REPO = 'Valen-Team/open-skydive'
const DEFAULT_BASE_URL = `https://github.com/${DEFAULT_REPO}/releases`
const VERSION_RE = /^\d+\.\d+\.\d+$/
const DIGEST_RE = /^[0-9a-f]{64}$/
const MAX_REDIRECTS = 5
const MAX_METADATA_BYTES = 1024 * 1024
export const MAX_UPDATE_BYTES = 600 * 1024 * 1024
const CHECK_TIMEOUT_MS = 15000
const IDLE_TIMEOUT_MS = 30000
const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const STARTUP_DELAY_MS = 15000
const USER_AGENT = 'open-skydive-updater'

export function compareVersions(left, right) {
  if (!VERSION_RE.test(left) || !VERSION_RE.test(right)) {
    throw Error(`无效的版本号: ${left} / ${right}`)
  }
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  return 0
}

function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}

function parseUpdateUrl(value, base, allowLoopbackHttp = false) {
  const url = URL.parse(String(value ?? '').trim(), base)
  if (!url || url.username || url.password) throw Error('更新地址无效')
  const okProtocol =
    url.protocol === 'https:' || (allowLoopbackHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname))
  if (!okProtocol) throw Error('更新来源必须使用 HTTPS')
  return url
}

function isWritable(path, access = accessSync) {
  try {
    access(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function resolveMacBundlePath(execPath) {
  const normalized = String(execPath || '')
  const marker = '.app/Contents/MacOS/'
  const idx = normalized.indexOf(marker)
  if (idx === -1) return null
  return normalized.slice(0, idx + 4)
}

export function detectInstallTarget({
  platform = process.platform,
  arch = process.arch,
  isPackaged = false,
  execPath = process.execPath,
  access = accessSync,
  stat = statSync,
} = {}) {
  if (platform === 'darwin' && arch === 'arm64') {
    const bundlePath = resolveMacBundlePath(execPath)
    const installRoot = bundlePath ? dirname(bundlePath) : dirname(execPath)
    const canInstallInPlace = Boolean(
      isPackaged &&
        bundlePath &&
        !bundlePath.startsWith('/Volumes/') &&
        isWritable(installRoot, access) &&
        isWritable(bundlePath, access),
    )
    return {
      assetKey: 'darwin-arm64-dmg',
      canInstallInPlace,
      targetPath: bundlePath || execPath,
      installRoot,
    }
  }
  if (platform === 'win32' && arch === 'x64') {
    const installRoot = dirname(execPath)
    const canInstallInPlace = Boolean(isPackaged && /\.exe$/i.test(execPath) && isWritable(installRoot, access))
    return {
      assetKey: 'win32-x64-exe',
      canInstallInPlace,
      targetPath: execPath,
      installRoot,
    }
  }
  if (platform === 'linux' && arch === 'x64') {
    const installRoot = dirname(execPath)
    let setuidSandbox = false
    try {
      setuidSandbox = (stat(join(installRoot, 'chrome-sandbox')).mode & 0o4000) !== 0
    } catch {}
    const canInstallInPlace = Boolean(
      isPackaged &&
        !setuidSandbox &&
        isWritable(installRoot, access) &&
        isWritable(dirname(installRoot), access),
    )
    return {
      assetKey: 'linux-x64-tar',
      canInstallInPlace,
      targetPath: execPath,
      installRoot,
    }
  }
  return {
    assetKey: null,
    canInstallInPlace: false,
    targetPath: execPath,
    installRoot: dirname(execPath),
  }
}

function canonicalAssetName(assetKey, version) {
  if (assetKey === 'darwin-arm64-dmg') return `Open-Skydive-${version}-mac-arm64.dmg`
  if (assetKey === 'win32-x64-exe') return `Open-Skydive-${version}-windows-x64.exe`
  if (assetKey === 'linux-x64-tar') return 'open-skydive-linux-x64.tar.gz'
  return null
}

export async function fileSha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel?.()
  } catch {}
}

async function readBoundedText(response, { maxBytes = MAX_METADATA_BYTES, signal } = {}) {
  const rawLen = response.headers?.get?.('content-length')
  if (/^\d+$/.test(rawLen ?? '') && Number(rawLen) > maxBytes) {
    await cancelResponseBody(response)
    throw Error('更新元数据体积超过安全上限')
  }
  if (signal?.aborted) {
    await cancelResponseBody(response)
    throw signal.reason || Error('请求超时')
  }
  const reader = response.body?.getReader?.()
  if (!reader) {
    const text = typeof response.text === 'function' ? await response.text() : ''
    if (signal?.aborted) throw signal.reason || Error('请求超时')
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw Error('更新元数据体积超过安全上限')
    return text
  }
  let onAbort
  const abortPromise = signal
    ? new Promise((_, reject) => {
        onAbort = () => {
          void reader.cancel().catch(() => {})
          reject(signal.reason || Error('请求超时'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    : null
  const chunks = []
  let received = 0
  try {
    for (;;) {
      const readPromise = reader.read()
      if (abortPromise) readPromise.catch(() => {})
      const { value, done } = abortPromise ? await Promise.race([readPromise, abortPromise]) : await readPromise
      if (done) break
      if (!value?.byteLength) continue
      received += value.byteLength
      if (received > maxBytes) throw Error('更新元数据体积超过安全上限')
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, received).toString('utf8')
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    try {
      await reader.cancel()
    } catch {}
    try {
      reader.releaseLock()
    } catch {}
  }
}

async function fetchChecked(
  fetchImpl,
  rawUrl,
  { allowLoopbackHttp = false, timeoutMs = CHECK_TIMEOUT_MS, read = 'none', maxBytes = MAX_METADATA_BYTES } = {},
) {
  let target = parseUpdateUrl(rawUrl, undefined, allowLoopbackHttp)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(Error('请求超时')), timeoutMs)
  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
  try {
    for (let hops = 0; ; hops++) {
      const response = await fetchImpl(target.href, {
        headers,
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.ok) {
        if (read === 'none') {
          await cancelResponseBody(response)
          return { finalUrl: target }
        }
        const text = await readBoundedText(response, { maxBytes, signal: controller.signal })
        return read === 'json' ? { data: JSON.parse(text), finalUrl: target } : { text, finalUrl: target }
      }
      await cancelResponseBody(response)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || hops >= MAX_REDIRECTS) throw Error('更新重定向无效')
        target = parseUpdateUrl(location, target, allowLoopbackHttp)
        continue
      }
      const err = Error(`HTTP ${response.status}`)
      err.status = response.status
      throw err
    }
  } finally {
    clearTimeout(timer)
  }
}

function validateWindowsInstallRoot(installRoot) {
  const value = String(installRoot ?? '')
  if (!value.trim() || /^\s|\s$/.test(value) || /["\r\n\x00-\x1f\x7f]/.test(value)) {
    throw Error('无效的 Windows 安装目录')
  }
  return value
}

async function streamVerifiedDownload(
  fetchImpl,
  rawUrl,
  destFile,
  { expectedSha256, allowLoopbackHttp = false, idleTimeoutMs = IDLE_TIMEOUT_MS, maxUpdateBytes = MAX_UPDATE_BYTES, onProgress } = {},
) {
  const expected = String(expectedSha256 || '').toLowerCase()
  if (!DIGEST_RE.test(expected)) throw Error('更新包缺少有效的 SHA-256 校验值')
  let target = parseUpdateUrl(rawUrl, undefined, allowLoopbackHttp)
  const controller = new AbortController()
  let timer
  let timedOut = false
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, idleTimeoutMs)
  }
  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
  let reader
  let handle
  arm()
  try {
    let response
    for (let hops = 0; ; hops++) {
      response = await fetchImpl(target.href, {
        headers,
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.ok) break
      try {
        await response.body?.cancel()
      } catch {}
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || hops >= MAX_REDIRECTS) throw Error('更新重定向无效')
        target = parseUpdateUrl(location, target, allowLoopbackHttp)
        continue
      }
      throw Error(`下载更新失败 (HTTP ${response.status})`)
    }
    const rawLen = response.headers?.get?.('content-length')
    const total = /^\d+$/.test(rawLen ?? '') ? Number(rawLen) : undefined
    if (total != null && total > maxUpdateBytes) throw Error('更新包体积超过安全上限')
    reader = response.body?.getReader?.()
    if (!reader) throw Error('更新响应为空')
    const tempFile = `${destFile}.part-${randomUUID()}`
    handle = await open(tempFile, 'w', 0o600)
    const hash = createHash('sha256')
    let received = 0
    try {
      for (;;) {
        arm()
        const { value, done } = await reader.read()
        arm()
        if (done) break
        if (!value?.byteLength) continue
        if (received + value.byteLength > maxUpdateBytes) throw Error('更新包体积超过安全上限')
        if (total != null && received + value.byteLength > total) throw Error('更新包大小异常')
        let offset = 0
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset)
          if (!bytesWritten) throw Error('写入更新包失败')
          offset += bytesWritten
        }
        hash.update(value)
        received += value.byteLength
        onProgress?.(received, total)
      }
      await handle.close()
      handle = null
      if (total != null && received !== total) throw Error('更新包下载不完整')
      if (hash.digest('hex') !== expected) throw Error('更新包 SHA-256 校验未通过')
      renameSync(tempFile, destFile)
    } catch (e) {
      await handle?.close().catch(() => {})
      handle = null
      await rm(tempFile, { force: true }).catch(() => {})
      throw e
    }
  } catch (e) {
    if (timedOut) throw Error('更新下载超时')
    throw e
  } finally {
    clearTimeout(timer)
    try {
      await reader?.cancel?.()
    } catch {}
    try {
      reader?.releaseLock?.()
    } catch {}
    await handle?.close().catch(() => {})
  }
}

export function createUpdater({
  currentVersion,
  directory,
  isPackaged = false,
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  pid = process.pid,
  env = process.env,
  fetchImpl = fetch,
  execFileSyncImpl = execFileSync,
  spawnImpl = spawn,
  installTarget,
  checkTimeoutMs = CHECK_TIMEOUT_MS,
  maxUpdateBytes = MAX_UPDATE_BYTES,
  onStatus,
  quit = () => {},
} = {}) {
  if (!VERSION_RE.test(currentVersion)) throw Error('Invalid currentVersion: ' + currentVersion)
  const customBase = typeof env?.SKYDIVE_UPDATE_URL === 'string' ? env.SKYDIVE_UPDATE_URL.trim() : ''
  const allowLoopbackHttp = Boolean(customBase)
  const baseUrlObj = parseUpdateUrl((customBase || DEFAULT_BASE_URL).replace(/\/+$/, ''), undefined, allowLoopbackHttp)
  const baseHref = baseUrlObj.href.replace(/\/+$/, '')
  const basePrefix = baseHref + '/'

  const target =
    installTarget || detectInstallTarget({ platform, arch, isPackaged, execPath })
  const prefsFile = join(directory, 'updater.json')
  const updatesDir = join(directory, 'updates')

  function readPrefs() {
    try {
      const parsed = JSON.parse(readFileSync(prefsFile, 'utf8'))
      return {
        autoCheck: typeof parsed?.autoCheck === 'boolean' ? parsed.autoCheck : false,
        lastCheckedAt: Number.isFinite(parsed?.lastCheckedAt) ? parsed.lastCheckedAt : 0,
      }
    } catch {
      return { autoCheck: false, lastCheckedAt: 0 }
    }
  }

  function writePrefs(next) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const temp = join(directory, `.updater-${randomUUID()}.tmp`)
      writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600 })
      renameSync(temp, prefsFile)
    } catch {}
  }

  let prefs = readPrefs()
  let state = {
    phase: 'idle',
    currentVersion,
    latestVersion: currentVersion,
    releaseUrl: '',
    progress: null,
    error: '',
    autoCheck: prefs.autoCheck,
    canInstallInPlace: target.canInstallInPlace,
  }
  let downloadedFile = ''
  let expectedSha256 = ''
  let inflight = null
  let applying = null
  let restarting = false
  let startupTimer = null
  let periodicTimer = null

  function snapshotState() {
    return { ...state }
  }

  function emit(patch) {
    state = { ...state, ...patch, autoCheck: prefs.autoCheck, canInstallInPlace: target.canInstallInPlace }
    onStatus?.(snapshotState())
    return snapshotState()
  }

  function safeReleaseUrl(candidate, tag) {
    const fallback = `${baseHref}/tag/${tag}`
    if (!candidate) return fallback
    try {
      const parsed = parseUpdateUrl(candidate, undefined, allowLoopbackHttp)
      return parsed.href.startsWith(basePrefix) ? parsed.href : fallback
    } catch {
      return fallback
    }
  }

  function safeAssetUrl(candidate) {
    const parsed = parseUpdateUrl(candidate, undefined, allowLoopbackHttp)
    if (!parsed.href.startsWith(basePrefix)) {
      throw Error('更新包地址不在受信任的发布源下')
    }
    return parsed.href
  }

  async function resolveLatestRelease() {
    try {
      const { data } = await fetchChecked(fetchImpl, `${baseHref}/latest/download/latest.json`, {
        allowLoopbackHttp,
        timeoutMs: checkTimeoutMs,
        read: 'json',
      })
      const ver = String(data?.version || '').trim()
      if (!VERSION_RE.test(ver)) throw Error('更新清单版本号无效')
      const tag = `v${ver}`
      const releaseUrl = safeReleaseUrl(data?.releaseUrl, tag)
      const entry = target.assetKey ? data?.assets?.[target.assetKey] : null
      let asset = null
      if (entry && typeof entry.name === 'string' && typeof entry.url === 'string' && typeof entry.sha256 === 'string') {
        const digest = entry.sha256.trim().toLowerCase()
        const name = basename(entry.name.trim())
        if (
          DIGEST_RE.test(digest) &&
          name === entry.name.trim() &&
          /^[\w.-]+$/.test(name)
        ) {
          asset = { name, url: safeAssetUrl(entry.url), sha256: digest }
        }
      }
      return { version: ver, tag, releaseUrl, asset }
    } catch (err) {
      if (err?.status !== 404) throw err
    }

    const { finalUrl } = await fetchChecked(fetchImpl, `${baseHref}/latest`, {
      allowLoopbackHttp,
      timeoutMs: checkTimeoutMs,
      read: 'none',
    })
    const match = /\/tag\/v(\d+\.\d+\.\d+)\/?$/.exec(finalUrl.pathname)
    if (!match) throw Error('无法解析最新发布版本')
    const version = match[1]
    const tag = `v${version}`
    const releaseUrl = `${baseHref}/tag/${tag}`
    if (compareVersions(version, currentVersion) <= 0 || !target.assetKey) {
      return { version, tag, releaseUrl, asset: null }
    }
    const name = canonicalAssetName(target.assetKey, version)
    const url = `${baseHref}/download/${tag}/${name}`
    const { text: rawSum } = await fetchChecked(fetchImpl, `${url}.sha256`, {
      allowLoopbackHttp,
      timeoutMs: checkTimeoutMs,
      read: 'text',
    })
    const sumText = rawSum.trim()
    const digest = sumText.split(/\s+/)[0]?.toLowerCase() || ''
    if (!DIGEST_RE.test(digest)) throw Error('发布校验和格式无效')
    return { version, tag, releaseUrl, asset: { name, url, sha256: digest } }
  }

  async function check() {
    if (applying || restarting) return snapshotState()
    if (inflight) return inflight
    inflight = (async () => {
      emit({ phase: 'checking', error: '', progress: null })
      try {
        const latest = await resolveLatestRelease()
        prefs = { ...prefs, lastCheckedAt: Date.now() }
        writePrefs(prefs)
        if (compareVersions(latest.version, currentVersion) <= 0) {
          downloadedFile = ''
          expectedSha256 = ''
          return emit({
            phase: 'up-to-date',
            latestVersion: currentVersion,
            releaseUrl: latest.releaseUrl,
            progress: null,
            error: '',
          })
        }
        if (!target.canInstallInPlace || !latest.asset) {
          downloadedFile = ''
          expectedSha256 = ''
          return emit({
            phase: 'available',
            latestVersion: latest.version,
            releaseUrl: latest.releaseUrl,
            progress: null,
            error: '',
          })
        }
        mkdirSync(updatesDir, { recursive: true, mode: 0o700 })
        const dest = join(updatesDir, latest.asset.name)
        if (existsSync(dest)) {
          try {
            if ((await fileSha256(dest)) === latest.asset.sha256) {
              downloadedFile = dest
              expectedSha256 = latest.asset.sha256
              return emit({
                phase: 'ready',
                latestVersion: latest.version,
                releaseUrl: latest.releaseUrl,
                progress: 100,
                error: '',
              })
            }
          } catch {}
          rmSync(dest, { force: true })
        }
        emit({
          phase: 'downloading',
          latestVersion: latest.version,
          releaseUrl: latest.releaseUrl,
          progress: 0,
          error: '',
        })
        await streamVerifiedDownload(fetchImpl, latest.asset.url, dest, {
          expectedSha256: latest.asset.sha256,
          allowLoopbackHttp,
          maxUpdateBytes,
          onProgress(received, total) {
            const pct = total ? Math.min(99, Math.floor((received / total) * 100)) : null
            if (pct !== state.progress) emit({ progress: pct })
          },
        })
        downloadedFile = dest
        expectedSha256 = latest.asset.sha256
        return emit({
          phase: 'ready',
          latestVersion: latest.version,
          releaseUrl: latest.releaseUrl,
          progress: 100,
          error: '',
        })
      } catch {
        return emit({ phase: 'error', progress: null, error: '检查或下载更新失败，请稍后重试' })
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  function setAutoCheck(enabled) {
    prefs = { ...prefs, autoCheck: Boolean(enabled) }
    writePrefs(prefs)
    if (!prefs.autoCheck) stopSchedule()
    else if (shouldSchedule()) startSchedule()
    return emit({})
  }

  function finishRestart(child) {
    child.unref()
    restarting = true
    stopSchedule()
    emit({ phase: 'restarting', progress: 100, error: '' })
    quit()
    return { action: 'restarting' }
  }

  async function apply() {
    if (restarting) return { action: 'restarting' }
    if (applying) return applying
    applying = applyOnce()
    try {
      return await applying
    } finally {
      applying = null
    }
  }

  async function applyOnce() {
    if (state.phase === 'available' && state.releaseUrl) {
      return { action: 'openExternal', url: state.releaseUrl }
    }
    if (state.phase !== 'ready' || !downloadedFile || !expectedSha256) {
      throw Error('暂无可安装的更新')
    }
    if (!existsSync(downloadedFile) || (await fileSha256(downloadedFile)) !== expectedSha256) {
      rmSync(downloadedFile, { force: true })
      downloadedFile = ''
      expectedSha256 = ''
      emit({ phase: 'error', error: '更新包校验未通过，请重新检查更新' })
      throw Error('更新包校验未通过，请重新检查更新')
    }

    if (platform === 'darwin') {
      const mountPoint = mkdtempSync(join(updatesDir, 'mount-'))
      const stagedApp = join(target.installRoot, `.Open Skydive.update-${pid}.app`)
      rmSync(stagedApp, { recursive: true, force: true })
      let mounted = false
      try {
        execFileSyncImpl('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mountPoint, downloadedFile], {
          stdio: 'ignore',
        })
        mounted = true
        const srcApp = join(mountPoint, 'Open Skydive.app')
        if (!existsSync(srcApp)) throw Error('更新镜像缺少应用包')
        execFileSyncImpl('ditto', [srcApp, stagedApp], { stdio: 'ignore' })
        execFileSyncImpl('hdiutil', ['detach', mountPoint, '-quiet'], { stdio: 'ignore' })
        mounted = false
        try {
          execFileSyncImpl('xattr', ['-dr', 'com.apple.quarantine', stagedApp], { stdio: 'ignore' })
        } catch {}
        execFileSyncImpl('codesign', ['--verify', '--strict', '--deep', stagedApp], { stdio: 'ignore' })
      } catch (e) {
        if (mounted) {
          try {
            execFileSyncImpl('hdiutil', ['detach', '-force', mountPoint, '-quiet'], { stdio: 'ignore' })
          } catch {}
        }
        rmSync(mountPoint, { recursive: true, force: true })
        rmSync(stagedApp, { recursive: true, force: true })
        throw Error('准备 macOS 更新失败: ' + (e.message || '镜像校验失败'))
      }
      rmSync(mountPoint, { recursive: true, force: true })
      const helper = join(updatesDir, `apply-mac-${pid}.sh`)
      writeFileSync(
        helper,
        [
          '#!/bin/sh',
          'old_pid="$1"; dest_app="$2"; staged_app="$3"; dmg_file="$4"; self_script="$5"',
          'i=0',
          'while [ "$i" -lt 120 ] && kill -0 "$old_pid" 2>/dev/null; do sleep 0.25; i=$((i + 1)); done',
          'bak="${dest_app}.bak.$$"',
          'rm -rf "$bak"',
          'if [ -d "$dest_app" ]; then mv "$dest_app" "$bak" || exit 1; fi',
          'if mv "$staged_app" "$dest_app"; then',
          '  rm -rf "$bak" "$dmg_file" "$self_script"',
          '  open "$dest_app" >/dev/null 2>&1 || true',
          'else',
          '  [ -d "$bak" ] && mv "$bak" "$dest_app"',
          '  rm -f "$self_script"',
          '  exit 1',
          'fi',
          '',
        ].join('\n'),
        { mode: 0o700 },
      )
      const child = spawnImpl('/bin/sh', [helper, String(pid), target.targetPath, stagedApp, downloadedFile, helper], {
        detached: true,
        stdio: 'ignore',
      })
      return finishRestart(child)
    }

    if (platform === 'linux') {
      const parentDir = dirname(target.installRoot)
      const extractDir = mkdtempSync(join(parentDir, `.open-skydive.extract-${pid}-`))
      const stagedDir = join(parentDir, `.open-skydive.update-${pid}`)
      rmSync(stagedDir, { recursive: true, force: true })
      try {
        execFileSyncImpl('tar', ['-xzf', downloadedFile, '-C', extractDir], { stdio: 'ignore' })
        const unpacked = join(extractDir, 'open-skydive-linux-x64')
        const bin = join(unpacked, 'open-skydive')
        if (!existsSync(bin)) throw Error('更新归档缺少可执行文件')
        chmodSync(bin, 0o755)
        renameSync(unpacked, stagedDir)
      } catch (e) {
        rmSync(stagedDir, { recursive: true, force: true })
        throw Error('准备 Linux 更新失败: ' + (e.message || '解压失败'))
      } finally {
        rmSync(extractDir, { recursive: true, force: true })
      }
      const helper = join(updatesDir, `apply-linux-${pid}.sh`)
      writeFileSync(
        helper,
        [
          '#!/bin/sh',
          'old_pid="$1"; dest_dir="$2"; staged_dir="$3"; archive_file="$4"; self_script="$5"',
          'i=0',
          'while [ "$i" -lt 120 ] && kill -0 "$old_pid" 2>/dev/null; do sleep 0.25; i=$((i + 1)); done',
          'bak="${dest_dir}.bak.$$"',
          'rm -rf "$bak"',
          'if [ -e "$dest_dir" ]; then mv "$dest_dir" "$bak" || exit 1; fi',
          'if mv "$staged_dir" "$dest_dir"; then',
          '  rm -rf "$bak" "$archive_file" "$self_script"',
          '  nohup "$dest_dir/open-skydive" >/dev/null 2>&1 &',
          'else',
          '  [ -e "$bak" ] && mv "$bak" "$dest_dir"',
          '  rm -f "$self_script"',
          '  exit 1',
          'fi',
          '',
        ].join('\n'),
        { mode: 0o700 },
      )
      const child = spawnImpl('/bin/sh', [helper, String(pid), target.installRoot, stagedDir, downloadedFile, helper], {
        detached: true,
        stdio: 'ignore',
      })
      return finishRestart(child)
    }

    if (platform === 'win32') {
      const installRoot = validateWindowsInstallRoot(target.installRoot)
      const helper = join(updatesDir, `apply-win-${pid}.ps1`)
      writeFileSync(
        helper,
        [
          'param([int]$OldPid, [string]$Installer, [string]$ExpectedSha, [string]$TargetExe, [string]$InstallRoot, [string]$SelfScript)',
          '$ErrorActionPreference = "Stop"',
          'try {',
          '  Wait-Process -Id $OldPid -Timeout 30 -ErrorAction SilentlyContinue',
          '  $hash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()',
          '  if ($hash -ne $ExpectedSha) { throw "SHA-256 mismatch" }',
          '  $proc = Start-Process -FilePath $Installer -ArgumentList "/S /D=$InstallRoot" -Wait -PassThru',
          '  if ($proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $TargetExe)) {',
          '    Remove-Item -LiteralPath $Installer -Force -ErrorAction SilentlyContinue',
          '    Start-Process -FilePath $TargetExe',
          '  }',
          '} finally {',
          '  Remove-Item -LiteralPath $SelfScript -Force -ErrorAction SilentlyContinue',
          '}',
          '',
        ].join('\r\n'),
        { mode: 0o600 },
      )
      const child = spawnImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-File',
          helper,
          String(pid),
          downloadedFile,
          expectedSha256,
          target.targetPath,
          installRoot,
          helper,
        ],
        { detached: true, stdio: 'ignore', windowsHide: true },
      )
      return finishRestart(child)
    }

    throw Error('当前平台不支持自动替换安装')
  }

  function shouldSchedule() {
    if (restarting || env?.SKYDIVE_DISABLE_UPDATER === '1' || env?.SKYDIVE_TEST_SANDBOX === '1') return false
    return Boolean(prefs.autoCheck && (isPackaged || customBase))
  }

  function stopSchedule() {
    if (startupTimer) clearTimeout(startupTimer)
    if (periodicTimer) clearInterval(periodicTimer)
    startupTimer = null
    periodicTimer = null
  }

  function startSchedule() {
    stopSchedule()
    if (!shouldSchedule()) return
    const due = Date.now() - prefs.lastCheckedAt >= AUTO_CHECK_INTERVAL_MS
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (prefs.autoCheck) void check()
    }, due ? STARTUP_DELAY_MS : Math.max(STARTUP_DELAY_MS, AUTO_CHECK_INTERVAL_MS - (Date.now() - prefs.lastCheckedAt)))
    startupTimer.unref?.()
    periodicTimer = setInterval(() => {
      if (prefs.autoCheck) void check()
    }, AUTO_CHECK_INTERVAL_MS)
    periodicTimer.unref?.()
  }

  function dispose() {
    stopSchedule()
    try {
      unlinkSync(join(updatesDir, '.keep'))
    } catch {}
  }

  return {
    status: snapshotState,
    check,
    apply,
    setAutoCheck,
    startSchedule,
    dispose,
  }
}
