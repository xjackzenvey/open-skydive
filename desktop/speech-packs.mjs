// Speech pack catalog, resolution, digest verification, offline archive import
// and atomic install with rollback. Never leave partial packs or disturb an
// already-working pack when a download, import or checksum fails.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  constants,
  copyFileSync,
  linkSync,
  realpathSync,
  rmdirSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { downloadVoiceArchive, voiceArchiveUrl } from '../tools/voice-download.mjs'

export const DEFAULT_SPEECH_PACK = 'zh-en'
export const MULTILINGUAL_SPEECH_PACK = 'multilingual'

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
const MAX_VAD_BYTES = 4 * 1024 * 1024

export const modelName =
  'sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05'
export const modelSha256 = '8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399'

export const SILERO_VAD_FILE = 'silero_vad.onnx'
export const SILERO_VAD_SPEC = Object.freeze({
  fileName: SILERO_VAD_FILE,
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
  sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
  sizeBytes: 643854,
  license: 'MIT',
})

export const WHISPER_BASE_MODEL_NAME = 'sherpa-onnx-whisper-base'
export const WHISPER_BASE_SHA256 =
  '911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de'

export const SPEECH_LANGUAGES = Object.freeze(['zh', 'en', 'bn', 'hi', 'pl', 'auto'])

export const SPEECH_LANGUAGE_META = Object.freeze({
  zh: Object.freeze({
    code: 'zh',
    native: '中文',
    labelZh: '中文',
    labelEn: 'Chinese (zh)',
    requiresMultilingual: false,
  }),
  en: Object.freeze({
    code: 'en',
    native: 'English',
    labelZh: '英文',
    labelEn: 'English (en)',
    requiresMultilingual: false,
  }),
  bn: Object.freeze({
    code: 'bn',
    native: 'বাংলা',
    labelZh: '孟加拉语（বাংলা）',
    labelEn: 'Bengali (বাংলা · bn)',
    requiresMultilingual: true,
  }),
  hi: Object.freeze({
    code: 'hi',
    native: 'हिन्दी',
    labelZh: '印地语（हिन्दी）',
    labelEn: 'Hindi (हिन्दी · hi)',
    requiresMultilingual: true,
  }),
  pl: Object.freeze({
    code: 'pl',
    native: 'Polski',
    labelZh: '波兰语（Polski）',
    labelEn: 'Polish (Polski · pl)',
    requiresMultilingual: true,
  }),
  auto: Object.freeze({
    code: 'auto',
    native: 'Auto',
    labelZh: '自动识别（多语）',
    labelEn: 'Auto-detect (multilingual)',
    requiresMultilingual: true,
  }),
})

export const SPEECH_PACKS = Object.freeze({
  [DEFAULT_SPEECH_PACK]: Object.freeze({
    id: DEFAULT_SPEECH_PACK,
    engine: 'zipformer',
    streaming: true,
    default: true,
    modelName,
    sha256: modelSha256,
    url: voiceArchiveUrl(modelName),
    sizeBytes: 140500000,
    sizeLabel: '134 MB',
    license: 'Apache-2.0',
    languages: Object.freeze(['zh', 'en']),
    vad: null,
  }),
  [MULTILINGUAL_SPEECH_PACK]: Object.freeze({
    id: MULTILINGUAL_SPEECH_PACK,
    engine: 'whisper',
    streaming: false,
    default: false,
    modelName: WHISPER_BASE_MODEL_NAME,
    sha256: WHISPER_BASE_SHA256,
    url: voiceArchiveUrl(WHISPER_BASE_MODEL_NAME),
    sizeBytes: 207557382,
    sizeLabel: '198 MB',
    license: 'MIT',
    languages: Object.freeze(['auto', 'bn', 'hi', 'pl', 'zh', 'en']),
    vad: SILERO_VAD_SPEC,
  }),
})

// Extracted from the pinned archive. Check sizes on lookup and hashes during
// packaging so the desktop main thread never hashes a full model on startup.
export const modelManifest = {
  'tokens.txt': [58806, 'b818a60878b9aae978cbb8ad594acbd403d76d1af2e31ef4197c84e2dbdba27c'],
  'encoder.int8.onnx': [155278641, '68633dced8b8891be5b9309496cd939bbeba9188f1c1774957196f11a491aa25'],
  'decoder.onnx': [11309084, 'a1cbc9eac2d5e3fb6617a218c67ad6daaa7f4e0fd225f08b2c22ab0413c8c257'],
  'joiner.int8.onnx': [2581422, 'aedb7fa697b2ab43f20499826fff7c997eea7d67db77be97769aeeeb726e63b3'],
  'bpe.model': [119265, 'f87a38025a5fdd1e4e9591f6a44bb81295097ce0b80df6f4ab9f44e52c64ca5f'],
}

export const voiceHome = join(homedir(), '.cache', 'open-skydive')
export const defaultModel = join(voiceHome, modelName)
export const defaultMultilingualModel = join(voiceHome, WHISPER_BASE_MODEL_NAME)
const defaultAppRoot = dirname(dirname(fileURLToPath(import.meta.url)))

export function parseSpeechPackId(value) {
  if (typeof value !== 'string') return null
  const clean = value.trim().toLowerCase()
  if (['zh-en', 'default', 'zipformer', modelName.toLowerCase()].includes(clean)) {
    return DEFAULT_SPEECH_PACK
  }
  if (
    [
      'multilingual',
      'whisper',
      'whisper-base',
      'multilingual-whisper-base',
      WHISPER_BASE_MODEL_NAME.toLowerCase(),
    ].includes(clean)
  ) {
    return MULTILINGUAL_SPEECH_PACK
  }
  return null
}

export function normalizeSpeechPackId(value, fallback = DEFAULT_SPEECH_PACK) {
  return parseSpeechPackId(value) ?? fallback
}

export function getSpeechPack(packId = DEFAULT_SPEECH_PACK) {
  return SPEECH_PACKS[normalizeSpeechPackId(packId)]
}

export function normalizeSpeechLanguage(value, fallback = 'zh') {
  if (typeof value !== 'string') return fallback
  const clean = value.trim().toLowerCase()
  if (!clean) return fallback
  if (clean === 'auto') return 'auto'
  const prefix = clean.split(/[-_]/)[0]
  if (SPEECH_LANGUAGES.includes(prefix)) return prefix
  return fallback
}

export function languageRequiresMultilingual(language) {
  const normalized = normalizeSpeechLanguage(language, 'zh')
  return Boolean(SPEECH_LANGUAGE_META[normalized]?.requiresMultilingual)
}

export function nonEmptyFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  return Boolean(info?.isFile() && info.size > 0)
}

export function zipformerModelFiles(dir = defaultModel, { pinned = false, followDirectory = false } = {}) {
  if (!dir || typeof dir !== 'string') return
  try {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (followDirectory && info?.isSymbolicLink()) dir = realpathSync(dir)
    else if (!info?.isDirectory()) return
    const names = pinned ? Object.keys(modelManifest) : readdirSync(dir)
    const files = { tokens: join(dir, 'tokens.txt') }
    for (const component of ['encoder', 'decoder', 'joiner']) {
      const match = names.find((s) => s.startsWith(component) && s.endsWith('.onnx'))
      if (!match) return
      files[component] = join(dir, match)
    }
    const paths = Object.values(files)
    if (names.includes('bpe.model')) paths.push(join(dir, 'bpe.model'))
    for (const path of paths) {
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (!file?.isFile() || !file.size || (pinned && file.size !== modelManifest[basename(path)][0])) return
      accessSync(path, constants.R_OK)
    }
    return files
  } catch (error) {
    // An inaccessible or disappearing candidate must not prevent app boot.
    if (!error.code) throw error
  }
}

export function whisperModelFiles(dir = defaultMultilingualModel, { vadPath } = {}) {
  if (!dir || typeof dir !== 'string') return
  try {
    return findWhisperFiles(dir, vadPath)
  } catch (error) {
    if (!error.code) throw error
  }
}

function findWhisperFiles(dir, vadPath) {
  const dirInfo = lstatSync(dir, { throwIfNoEntry: false })
  if (!dirInfo?.isDirectory()) return
  const names = readdirSync(dir)
  const matchesRole = (name, role) => {
    const lower = name.toLowerCase()
    return (
      lower.includes(role) &&
      lower.endsWith('.onnx') &&
      !lower.includes('silero') &&
      !lower.includes('vad')
    )
  }
  const pickOnnx = (role, { preferInt8 = true } = {}) => {
    const int8 = names.find((s) => matchesRole(s, role) && s.toLowerCase().endsWith('.int8.onnx'))
    const fp32 = names.find((s) => matchesRole(s, role) && !s.toLowerCase().endsWith('.int8.onnx'))
    return preferInt8 ? int8 || fp32 : fp32 || int8
  }
  // Keep INT8 encoder for speed, but prefer FP32 decoder over INT8 because
  // INT8 quantization on Whisper's 51,865-token output projection degrades
  // multi-byte Bengali/Hindi BPE logits.
  const encoder = pickOnnx('encoder', { preferInt8: true })
  const decoder = pickOnnx('decoder', { preferInt8: false })
  const tokens =
    names.find((s) => s === 'tokens.txt') ||
    names.find((s) => s.toLowerCase().endsWith('-tokens.txt')) ||
    names.find((s) => s.toLowerCase().endsWith('tokens.txt'))
  if (!encoder || !decoder || !tokens) return
  const vadCandidates = [
    typeof vadPath === 'string' && vadPath.trim() ? vadPath.trim() : '',
    join(dir, SILERO_VAD_FILE),
    join(dirname(dir), SILERO_VAD_FILE),
  ].filter(Boolean)
  const vad = vadCandidates.find(nonEmptyFile)
  if (!vad) return
  const files = {
    encoder: join(dir, encoder),
    decoder: join(dir, decoder),
    tokens: join(dir, tokens),
    vad,
  }
  if (!Object.values(files).every(nonEmptyFile)) return
  return files
}

export function packModelFiles(packId = DEFAULT_SPEECH_PACK, dir, options = {}) {
  const pack = getSpeechPack(packId)
  if (pack.engine === 'whisper') return whisperModelFiles(dir ?? defaultMultilingualModel, options)
  return zipformerModelFiles(dir ?? defaultModel, options)
}

export function detectVoiceFiles(dir, options = {}) {
  const zipformer = zipformerModelFiles(dir)
  if (zipformer) return { pack: DEFAULT_SPEECH_PACK, engine: 'zipformer', files: zipformer }
  const whisper = whisperModelFiles(dir, options)
  if (whisper) return { pack: MULTILINGUAL_SPEECH_PACK, engine: 'whisper', files: whisper }
  return null
}

export function bundledVoiceDirs({ resourcesPath, appRoot, modelName: name = modelName } = {}) {
  const candidates = []
  const add = (dir) => {
    if (dir && !candidates.includes(dir)) candidates.push(dir)
  }
  const resolvedResources =
    resourcesPath === undefined
      ? typeof process.resourcesPath === 'string' && process.resourcesPath
        ? process.resourcesPath
        : ''
      : typeof resourcesPath === 'string'
        ? resourcesPath.trim()
        : ''
  if (resolvedResources) add(join(resolvedResources, 'voice', name))

  const resolvedAppRoot =
    appRoot === undefined ? defaultAppRoot : typeof appRoot === 'string' ? appRoot.trim() : ''
  if (resolvedAppRoot) {
    // Support packaged CLI/worker invocations (e.g. ELECTRON_RUN_AS_NODE=1) where
    // process.resourcesPath may be absent while appRoot is <resources>/app.
    if (
      basename(resolvedAppRoot) === 'app' &&
      /^resources$/i.test(basename(dirname(resolvedAppRoot)))
    ) {
      add(join(dirname(resolvedAppRoot), 'voice', name))
    }
    add(join(resolvedAppRoot, 'resources', 'voice', name))
  }
  return candidates
}

function resolveUserCacheHome({ env = process.env, home } = {}) {
  if (typeof home === 'string' && home.trim()) return home.trim()
  const baseHome =
    env === process.env
      ? homedir()
      : (typeof env?.HOME === 'string' && env.HOME.trim()) ||
        (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) ||
        ''
  return baseHome ? join(baseHome, '.cache', 'open-skydive') : ''
}

// Strict resolution priority:
// 1. Explicit SKYDIVE_ASR_DIR override (never silently falls back when misconfigured)
// 2. User cache (~/.cache/open-skydive/<modelName>) validated by packModelFiles()
// 3. Bundled voice resource directory (process.resourcesPath/voice/<modelName> or app resources/voice/<modelName>)
export function resolveVoicePack(packId = DEFAULT_SPEECH_PACK, input = {}) {
  const opts = typeof input === 'string' ? { voicePath: input } : input || {}
  const pack = getSpeechPack(packId)
  const env = opts.env ?? process.env
  const rawExplicit =
    typeof opts.voicePath === 'string'
      ? opts.voicePath
      : typeof env?.SKYDIVE_ASR_DIR === 'string'
        ? env.SKYDIVE_ASR_DIR
        : ''
  const explicit = rawExplicit.trim()
  if (explicit) {
    const files =
      packModelFiles(pack.id, explicit, { pinned: true, followDirectory: true }) ??
      packModelFiles(pack.id, explicit, { followDirectory: true })
    return files ? { pack: pack.id, engine: pack.engine, dir: dirname(files.tokens), source: 'env', files } : null
  }

  const cacheHome = resolveUserCacheHome({ env, home: opts.home })
  if (cacheHome) {
    const cachedDir = join(cacheHome, pack.modelName)
    const cachedFiles = packModelFiles(pack.id, cachedDir, { pinned: true })
    if (cachedFiles) {
      return { pack: pack.id, engine: pack.engine, dir: cachedDir, source: 'cache', files: cachedFiles }
    }
  }

  for (const bundledDir of bundledVoiceDirs({
    resourcesPath: opts.resourcesPath,
    appRoot: opts.appRoot,
    modelName: pack.modelName,
  })) {
    const bundledFiles = packModelFiles(pack.id, bundledDir, { pinned: true })
    if (bundledFiles) {
      return {
        pack: pack.id,
        engine: pack.engine,
        dir: bundledDir,
        source: 'bundled',
        files: bundledFiles,
      }
    }
  }
  return null
}

export function resolveVoice(input = {}) {
  const opts = typeof input === 'string' ? { voicePath: input } : input || {}
  if (opts.pack) return resolveVoicePack(opts.pack, opts)
  const defaultHit = resolveVoicePack(DEFAULT_SPEECH_PACK, opts)
  if (defaultHit) return defaultHit
  const env = opts.env ?? process.env
  const explicit =
    typeof opts.voicePath === 'string'
      ? opts.voicePath.trim()
      : typeof env?.SKYDIVE_ASR_DIR === 'string'
        ? env.SKYDIVE_ASR_DIR.trim()
        : ''
  if (explicit) {
    return resolveVoicePack(MULTILINGUAL_SPEECH_PACK, opts)
  }
  return null
}

export function resolveVoiceDir(input = {}) {
  return resolveVoice(input)?.dir
}

export function listSpeechPacks(input = {}) {
  return Object.values(SPEECH_PACKS).map((pack) => {
    const resolved = resolveVoicePack(pack.id, input)
    return {
      id: pack.id,
      engine: pack.engine,
      streaming: pack.streaming,
      default: pack.default,
      modelName: pack.modelName,
      sizeLabel: pack.sizeLabel,
      sizeBytes: pack.sizeBytes,
      license: pack.license,
      languages: [...pack.languages],
      installed: Boolean(resolved),
      source: resolved?.source ?? null,
      dir: resolved?.dir ?? null,
    }
  })
}

export function resolveSpeechSelection({
  pack,
  language = 'zh',
  packs = {},
} = {}) {
  const normalizedLang = normalizeSpeechLanguage(language, 'zh')
  const requestedPack = normalizeSpeechPackId(pack, DEFAULT_SPEECH_PACK)
  const requiresMultilingual = languageRequiresMultilingual(normalizedLang)
  const installed = (id) => Boolean(packs?.[id]?.installed ?? packs?.[id])
  let effectivePack = requestedPack
  if (requiresMultilingual) {
    effectivePack = MULTILINGUAL_SPEECH_PACK
  } else if (!pack && !installed(effectivePack)) {
    if (installed(DEFAULT_SPEECH_PACK)) effectivePack = DEFAULT_SPEECH_PACK
    else if (installed(MULTILINGUAL_SPEECH_PACK)) effectivePack = MULTILINGUAL_SPEECH_PACK
  }
  return {
    pack: requestedPack,
    language: normalizedLang,
    requiresMultilingual,
    effectivePack,
    ready: installed(effectivePack),
  }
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

// Read only the two download settings. Never copy provider credentials into
// downloader options or override a value set by the launching process.
function voiceSettings(env, file, packId) {
  let dot = {}
  try {
    dot = parseEnv(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return {
    SKYDIVE_VOICE_URL:
      packId === DEFAULT_SPEECH_PACK
        ? env.SKYDIVE_VOICE_URL ?? dot.SKYDIVE_VOICE_URL
        : env.SKYDIVE_MULTILINGUAL_VOICE_URL ?? dot.SKYDIVE_MULTILINGUAL_VOICE_URL,
    SKYDIVE_GITHUB_MIRRORS: env.SKYDIVE_GITHUB_MIRRORS ?? dot.SKYDIVE_GITHUB_MIRRORS,
  }
}

function assertValidSha256(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) {
    throw Error('语音包缺少有效的 SHA-256 校验值')
  }
  return value.toLowerCase()
}

export async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file)) hash.update(data)
  return hash.digest('hex')
}

export async function identifyVoiceArchive(archivePath) {
  const info = lstatSync(archivePath, { throwIfNoEntry: false })
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > MAX_ARCHIVE_BYTES) {
    return { pack: null, sha256: null }
  }
  const digest = await sha256File(archivePath)
  for (const pack of Object.values(SPEECH_PACKS)) {
    if (pack.sha256 === digest) return { pack: pack.id, sha256: digest }
  }
  return { pack: null, sha256: digest }
}

// Single-pass TOCTOU-safe copy into a private temp file while hashing and
// enforcing size limits. Rejects symlinks, non-files and oversized inputs
// before streaming any bytes.
async function stageLocalFile(
  srcPath,
  destPath,
  {
    expectedSha256 = null,
    maxBytes = MAX_ARCHIVE_BYTES,
    missingError = '离线语音归档不存在或为空',
    symlinkError = '拒绝导入符号链接文件',
    sizeError = '离线语音归档超过大小上限',
    mismatchError = '语音模型校验失败',
    signal,
  } = {},
) {
  if (signal?.aborted) throw Error('下载已取消')
  const info = lstatSync(srcPath, { throwIfNoEntry: false })
  if (!info) throw Error(missingError)
  if (info.isSymbolicLink()) throw Error(symlinkError)
  if (!info.isFile() || info.size <= 0) throw Error(missingError)
  if (info.size > maxBytes) throw Error(sizeError)

  const expected = expectedSha256 ? assertValidSha256(expectedSha256) : null
  const hash = createHash('sha256')
  const readStream = createReadStream(srcPath)
  let handle
  let received = 0
  try {
    handle = await open(destPath, 'w', 0o600)
    for await (const chunk of readStream) {
      if (signal?.aborted) throw Error('下载已取消')
      if (!chunk?.byteLength) continue
      if (received + chunk.byteLength > maxBytes) throw Error(sizeError)
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
        if (!bytesWritten) throw Error('写入失败')
        offset += bytesWritten
      }
      hash.update(chunk)
      received += chunk.byteLength
    }
    if (received <= 0) throw Error(missingError)
    const digest = hash.digest('hex')
    if (expected && digest !== expected) throw Error(mismatchError)
    return { file: destPath, sha256: digest, bytes: received }
  } catch (error) {
    readStream.destroy()
    await handle?.close().catch(() => {})
    handle = null
    await rm(destPath, { force: true }).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

function assertNoSymlinks(dir) {
  const rootInfo = lstatSync(dir, { throwIfNoEntry: false })
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw Error('语音包包含非法符号链接或文件类型')
  }
  for (const name of readdirSync(dir)) {
    const entryPath = join(dir, name)
    const info = lstatSync(entryPath, { throwIfNoEntry: false })
    if (!info || info.isSymbolicLink()) {
      throw Error('语音包包含非法符号链接或文件类型')
    }
    if (info.isDirectory()) {
      assertNoSymlinks(entryPath)
    } else if (!info.isFile()) {
      throw Error('语音包包含非法符号链接或文件类型')
    }
  }
}

function findExtractedModelDir(temp, expectedName, checkFiles, extraOptions) {
  const direct = join(temp, expectedName)
  if (checkFiles(direct, extraOptions)) return direct
  for (const entry of readdirSync(temp, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('backup-')) continue
    const candidate = join(temp, entry.name)
    if (checkFiles(candidate, extraOptions)) return candidate
  }
  return null
}

async function resolveVerifiedVad({
  vadSpec,
  vadFile,
  archive,
  home,
  target,
  temp,
  allowVadDownload,
  downloadEnv,
  fetchImpl,
  log,
  signal,
  resourcesPath,
  appRoot,
}) {
  const candidates = []
  const add = (p, explicit = false) => {
    if (typeof p !== 'string' || !p.trim()) return
    const resolved = resolve(p.trim())
    if (!candidates.some((c) => c.path === resolved)) candidates.push({ path: resolved, explicit })
  }
  if (vadFile) add(vadFile, true)
  if (archive) add(join(dirname(resolve(archive)), vadSpec.fileName))
  add(join(target, vadSpec.fileName))
  add(join(home, vadSpec.fileName))
  for (const dir of bundledVoiceDirs({ resourcesPath, appRoot, modelName: WHISPER_BASE_MODEL_NAME })) {
    add(join(dir, vadSpec.fileName))
  }
  const stagedVad = join(temp, vadSpec.fileName)
  for (const candidate of candidates) {
    const info = lstatSync(candidate.path, { throwIfNoEntry: false })
    if (!info) {
      if (candidate.explicit) throw Error('VAD 文件不存在或无效')
      continue
    }
    if (info.isSymbolicLink()) {
      if (candidate.explicit) throw Error('拒绝导入符号链接文件')
      continue
    }
    if (!info.isFile() || info.size <= 0 || info.size > MAX_VAD_BYTES) {
      if (candidate.explicit) throw Error('VAD 模型校验失败')
      continue
    }
    try {
      await stageLocalFile(candidate.path, stagedVad, {
        expectedSha256: vadSpec.sha256,
        maxBytes: MAX_VAD_BYTES,
        missingError: 'VAD 文件不存在或无效',
        sizeError: 'VAD 文件超过大小上限',
        mismatchError: 'VAD 模型校验失败',
        signal,
      })
      return stagedVad
    } catch (error) {
      if (candidate.explicit || signal?.aborted) throw error
    }
  }
  if (!allowVadDownload) {
    throw Error('离线导入多语言语音包需要同目录下的 silero_vad.onnx')
  }
  await downloadVoiceArchive({
    url: vadSpec.url,
    file: stagedVad,
    expectedSha256: vadSpec.sha256,
    env: { SKYDIVE_GITHUB_MIRRORS: downloadEnv.SKYDIVE_GITHUB_MIRRORS },
    maxBytes: MAX_VAD_BYTES,
    fetchImpl,
    log,
    signal,
  })
  return stagedVad
}

function atomicInstallDirectory(stagedDir, target, backup, swap) {
  if (!lstatSync(target, { throwIfNoEntry: false })) return swap(stagedDir, target)
  swap(target, backup)
  try {
    swap(stagedDir, target)
  } catch (error) {
    try {
      if (lstatSync(target, { throwIfNoEntry: false })) throw error
      swap(backup, target)
    } catch (cause) {
      throw Error('无法恢复旧语音包，备份保留在 ' + backup, { cause })
    }
    throw error
  }
  rmSync(backup, { recursive: true, force: true })
}

export async function installSpeechPack({
  pack,
  archive,
  downloadOnly,
  vadFile,
  allowVadDownload = true,
  force = false,
  envFile = new URL('../.env', import.meta.url),
  fetchImpl = fetch,
  exec = execFileSync,
  swap = renameSync,
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  home = voiceHome,
  target,
  expectedSha256,
  checkFiles,
  log = console.log,
  onProgress,
  signal,
  resourcesPath,
  appRoot,
} = {}) {
  if (signal?.aborted) throw Error('下载已取消')
  if (!allowVadDownload && !archive) throw Error('--offline-only requires an archive')

  let packId = pack === 'auto' ? null : parseSpeechPackId(pack)
  if (pack !== undefined && pack !== 'auto' && !packId) {
    throw Error(`不支持的语音包: ${pack}`)
  }

  if (expectedSha256 !== undefined) assertValidSha256(expectedSha256)

  if (downloadOnly) {
    const spec = getSpeechPack(packId ?? DEFAULT_SPEECH_PACK)
    const resolvedSha = assertValidSha256(expectedSha256 ?? spec.sha256)
    const dest = resolve(downloadOnly)
    const info = lstatSync(dest, { throwIfNoEntry: false })
    if (info?.isDirectory()) {
      throw Error('Expected a file path for --download-only, not a directory: ' + dest)
    }
    if (info?.isSymbolicLink()) throw Error('拒绝写入符号链接路径')
    if (info?.isFile() && info.size > 0 && info.size <= MAX_ARCHIVE_BYTES && (await sha256File(dest)) === resolvedSha) {
      log('离线语音归档已就绪', dest)
      return { installed: false, pack: spec.id, file: dest }
    }
    if (info) throw Error('Refusing to overwrite existing file: ' + dest)
    const parent = dirname(dest)
    mkdirSync(parent, { recursive: true })
    const temp = mkdtempSync(join(parent, 'download-'))
    try {
      const staged = join(temp, `${spec.id}.tar.bz2`)
      await downloadVoiceArchive({
        url: spec.url,
        file: staged,
        expectedSha256: resolvedSha,
        env: voiceSettings(env, envFile, spec.id),
        fetchImpl,
        log,
        onProgress,
        signal,
      })
      if (signal?.aborted) throw Error('下载已取消')
      // Never replace files created while the download was running.
      linkSync(staged, dest)
      log('离线语音归档下载完成', dest)
      return { installed: true, pack: spec.id, file: dest }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  const resolvedHome = resolve(home)
  const initialTargetParent = target ? dirname(resolve(target)) : resolvedHome
  const verifiedArchivePath = archive ? resolve(archive) : null

  // A caller-supplied directory is never a managed cache, even if its name matches.
  const managed = target === undefined
  const targetInfo = managed ? null : lstatSync(resolve(target), { throwIfNoEntry: false })
  if (targetInfo) {
    if (!targetInfo.isDirectory()) throw Error('Expected an empty directory: ' + target)
    if (readdirSync(target).length) throw Error('Refusing to overwrite non-empty directory: ' + target)
  }

  // Pre-check target safety and already-ready fast path when pack is already known.
  if (managed && !verifiedArchivePath && !force) {
    const knownSpec = getSpeechPack(packId ?? DEFAULT_SPEECH_PACK)
    const knownTarget = resolve(target ?? join(resolvedHome, knownSpec.modelName))
    const knownValidate = checkFiles ?? ((dir, opts) => packModelFiles(knownSpec.id, dir, opts))
    if (knownValidate(knownTarget, { pinned: true })) {
      log('本地语音包已就绪', knownTarget)
      return { installed: false, pack: knownSpec.id, dir: knownTarget }
    }
  }

  mkdirSync(initialTargetParent, { recursive: true })
  const temp = mkdtempSync(join(initialTargetParent, 'download-'))
  const backup = join(temp, 'previous-pack')
  try {
    let stagedArchive
    let resolvedPackId = packId
    let resolvedSha = expectedSha256 ? assertValidSha256(expectedSha256) : null

    if (verifiedArchivePath) {
      // Single-pass TOCTOU-safe copy + SHA-256 verification into private temp file.
      const staged = await stageLocalFile(verifiedArchivePath, join(temp, 'archive.tar.bz2'), {
        expectedSha256: resolvedPackId ? (resolvedSha ?? getSpeechPack(resolvedPackId).sha256) : resolvedSha,
        maxBytes: MAX_ARCHIVE_BYTES,
        signal,
      })
      stagedArchive = staged.file
      if (!resolvedPackId) {
        const matched = Object.values(SPEECH_PACKS).find((p) => p.sha256 === staged.sha256)
        if (matched) {
          resolvedPackId = matched.id
        } else if (pack === undefined && resolvedSha && staged.sha256 === resolvedSha) {
          resolvedPackId = DEFAULT_SPEECH_PACK
        } else {
          throw Error('语音模型校验失败')
        }
      }
      resolvedSha = resolvedSha ?? getSpeechPack(resolvedPackId).sha256
      if (staged.sha256 !== resolvedSha) throw Error('语音模型校验失败')
    } else {
      resolvedPackId = resolvedPackId ?? DEFAULT_SPEECH_PACK
    }

    const spec = getSpeechPack(resolvedPackId)
    const resolvedTarget = resolve(target ?? join(resolvedHome, spec.modelName))
    const validate = checkFiles ?? ((dir, opts) => packModelFiles(spec.id, dir, opts))

    const downloadEnv = voiceSettings(env, envFile, spec.id)
    if (!stagedArchive) {
      resolvedSha = assertValidSha256(resolvedSha ?? spec.sha256)
      stagedArchive = join(temp, `${spec.id}.tar.bz2`)
      await downloadVoiceArchive({
        url: spec.url,
        file: stagedArchive,
        expectedSha256: resolvedSha,
        env: downloadEnv,
        fetchImpl,
        log,
        onProgress,
        signal,
      })
    }

    if (signal?.aborted) throw Error('下载已取消')

    let stagedVad = null
    if (spec.vad) {
      stagedVad = await resolveVerifiedVad({
        vadSpec: spec.vad,
        vadFile,
        archive: verifiedArchivePath,
        home: resolvedHome,
        target: resolvedTarget,
        temp,
        allowVadDownload,
        downloadEnv,
        fetchImpl,
        log,
        signal,
        resourcesPath,
        appRoot,
      })
    }

    if (signal?.aborted) throw Error('下载已取消')

    // Always extract ONLY from the verified private archive inside temp (zero TOCTOU).
    exec(resolveTarCommand({ platform, env, exists }), ['-xjf', stagedArchive, '-C', temp], {
      windowsHide: true,
    })

    const candidateDir =
      findExtractedModelDir(temp, spec.modelName, validate, stagedVad ? { vadPath: stagedVad } : {}) ||
      (lstatSync(join(temp, spec.modelName), { throwIfNoEntry: false })?.isDirectory()
        ? join(temp, spec.modelName)
        : null)

    if (!candidateDir) throw Error('语音包缺少必要文件')

    assertNoSymlinks(candidateDir)

    if (stagedVad) {
      const targetVadInPack = join(candidateDir, spec.vad.fileName)
      copyFileSync(stagedVad, targetVadInPack)
    }

    if (!validate(candidateDir)) throw Error('语音包缺少必要文件')

    if (signal?.aborted) throw Error('下载已取消')

    if (managed) atomicInstallDirectory(candidateDir, resolvedTarget, backup, swap)
    else {
      // rmdir fails if a caller populated the directory while we waited.
      if (targetInfo) rmdirSync(resolvedTarget)
      swap(candidateDir, resolvedTarget)
    }

    // Keep a verified copy of silero_vad.onnx in home for future offline imports.
    if (managed && stagedVad && !nonEmptyFile(join(resolvedHome, spec.vad.fileName))) {
      try {
        mkdirSync(resolvedHome, { recursive: true })
        const homeVadTmp = join(resolvedHome, `.vad-${process.pid}-${Date.now()}.tmp`)
        copyFileSync(stagedVad, homeVadTmp)
        renameSync(homeVadTmp, join(resolvedHome, spec.vad.fileName))
      } catch {}
    }

    log('语音包安装完成', resolvedTarget)
    return { installed: true, pack: spec.id, dir: resolvedTarget }
  } finally {
    // A failed rollback can leave the only working copy in this directory.
    if (!lstatSync(backup, { throwIfNoEntry: false })) rmSync(temp, { recursive: true, force: true })
  }
}
