// Main process only. Keep the complete connection in one encrypted record so
// that an untrusted edit cannot redirect a previously saved key to a new host.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { join } from 'node:path'
import { providerHost } from '../src/key-detect.mjs'
import { isCodexEffort } from '../src/openai-models.mjs'
import { isOllamaCloudModel } from './local-discovery.mjs'
import { qwenDraft, qwenSettings } from './live/config.mjs'
import { loadConfig } from './config.mjs'
import { isLoopbackUrl, isPrivateNetworkUrl } from './chat-vision.mjs'
import { DEFAULT_GEMINI_MODEL, normalizeGeminiModel } from './gemini-vision.mjs'

const invalidUrl = 'Use an HTTPS base URL or HTTP with localhost or a private IP address.'
const unavailable = 'Secure storage is unavailable.'
const failed = 'Could not update the saved connection.'
const digest = (value) => createHash('sha256').update(value).digest('hex')

function proxyUrl(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (
    text.length > 2048 ||
    !/^https?:\/\/[^/\\?#@]+(?:\/|$)/i.test(text) ||
    /[?#\\\s\x00-\x1f\x7f]/.test(text)
  )
    throw Error(invalidUrl)
  const url = URL.parse(text)
  if (!url || url.username || url.password || url.port === '0') throw Error(invalidUrl)
  if (url.protocol !== 'https:' && !isLoopbackUrl(url) && !isPrivateNetworkUrl(url)) throw Error(invalidUrl)
  return url.href
}

const PROVIDERS = ['openai', 'proxy', 'deepseek', 'gemini', 'anthropic', 'openrouter', 'nvidia', 'ollama', 'lmstudio', 'codex']
const LOCAL_DEFAULTS = { ollama: 'http://127.0.0.1:11434/v1', lmstudio: 'http://127.0.0.1:1234/v1' }

function connection(input) {
  const provider = input?.provider
  if (!PROVIDERS.includes(provider)) throw Error('Choose a provider.')
  if (provider === 'codex') {
    const rawModel = typeof input.model === 'string' ? input.model.trim() : ''
    if (rawModel && !/^[a-z0-9][a-z0-9._+/:@-]{0,159}$/i.test(rawModel)) {
      throw Error('Enter a valid model ID.')
    }
    const effort = input.effort ?? 'low'
    if (!isCodexEffort(effort)) throw Error('Choose a valid Codex reasoning level.')
    return { provider: 'codex', token: '', model: rawModel, effort, alternate: '', baseUrl: '' }
  }
  const localProvider = provider === 'ollama' || provider === 'lmstudio'
  const baseUrl = provider === 'proxy' ? proxyUrl(input.baseUrl) : ''
  const localCustomChat = input.protocol === 'chat' && isLoopbackUrl(baseUrl)
  const token = typeof input.token === 'string' ? input.token.trim() : ''
  if (token) {
    if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw Error('Enter a valid API key.')
  } else if (!localProvider && !localCustomChat) {
    throw Error('Enter a valid API key.')
  }
  if (provider === 'deepseek') return { provider, token }
  const modelId = (value) => {
    if (
      typeof value !== 'string' ||
      !/^[a-z0-9][a-z0-9._+/:@-]{0,159}$/i.test(value.trim()) ||
      (token && value.trim() === token)
    )
      throw Error('Enter a valid model ID.')
    return value.trim()
  }
  if (provider === 'gemini') {
    const rawModel = input.model == null || (typeof input.model === 'string' && !input.model.trim())
      ? DEFAULT_GEMINI_MODEL
      : input.model
    let model
    try {
      model = normalizeGeminiModel(rawModel, token)
    } catch {
      throw Error('Enter a valid model ID.')
    }
    return { provider, token, model, alternate: '', baseUrl: '' }
  }
  const model = modelId(input.model)
  if (provider === 'anthropic') return { provider, token, model, alternate: '', baseUrl: '' }
  if (provider === 'nvidia')
    return { provider, token, model, protocol: 'chat', baseUrl: providerHost(provider) + '/v1' }
  if (provider === 'openrouter') {
    return { provider, token, model, alternate: '', baseUrl: 'https://openrouter.ai/api/v1' }
  }
  if (localProvider) {
    if (provider === 'ollama' && isOllamaCloudModel(model)) throw Error('Choose a local Ollama model.')
    const url = proxyUrl(input.baseUrl || LOCAL_DEFAULTS[provider])
    if (!isLoopbackUrl(url) && !isPrivateNetworkUrl(url)) throw Error(invalidUrl)
    return { provider, token, model, alternate: '', baseUrl: url }
  }
  const protocol = provider === 'proxy' ? input.protocol ?? 'responses' : null
  if (provider === 'proxy' && !['responses', 'chat'].includes(protocol)) throw Error('Choose an API protocol.')
  if (protocol === 'chat') return { provider, token, model, protocol, baseUrl }
  const alternate =
    input.alternate == null || (typeof input.alternate === 'string' && !input.alternate.trim())
      ? ''
      : modelId(input.alternate)
  return { provider, token, model, alternate, baseUrl, ...(protocol && { protocol }) }
}

export function draftConfig(input, base = {}) {
  const { provider, token, baseUrl, model, alternate, protocol, effort } = connection(input)
  // Neither the project .env nor inherited variables may fill missing keys.
  const local = {
    SKYDIVE_ASR_DIR: base.voicePath,
    SKYDIVE_OCR_LANG: base.ocrLang,
    SKYDIVE_PROVIDER: provider,
    VALEN_DISABLED: '1',
    ...(provider === 'openai' && base.openaiRealtimeModel
      ? { OPENAI_REALTIME_MODEL: base.openaiRealtimeModel }
      : {}),
    ...(provider === 'openai' && base.openaiRealtimeVoice
      ? { OPENAI_REALTIME_VOICE: base.openaiRealtimeVoice }
      : {}),
  }
  if (provider === 'codex')
    return loadConfig(devNull, {
      ...local,
      SKYDIVE_CODEX_ENABLED: '1',
      SKYDIVE_CODEX_EFFORT: effort,
      ...(model ? { SKYDIVE_CODEX_MODEL: model } : {}),
    })
  if (provider === 'deepseek') return loadConfig(devNull, { ...local, DEEPSEEK_API_KEY: token })
  if (provider === 'gemini')
    return loadConfig(devNull, { ...local, GEMINI_API_KEY: token, GEMINI_MODEL: model })
  if (provider === 'anthropic')
    return loadConfig(devNull, { ...local, ANTHROPIC_API_KEY: token, ANTHROPIC_MODEL: model })
  if (protocol === 'chat' || provider === 'openrouter' || provider === 'ollama' || provider === 'lmstudio')
    return loadConfig(devNull, { ...local, CHAT_BASE_URL: baseUrl, CHAT_MODEL: model, CHAT_API_KEY: token })
  return loadConfig(devNull, {
    ...local,
    ...(provider === 'proxy' ? { BASE_URL: baseUrl, AUTH_TOKEN: token } : { OPENAI_API_KEY: token }),
    SKYDIVE_MODEL: model,
    SKYDIVE_ALTERNATE_MODEL: alternate,
  })
}

export function createSetup(options) {
  return connectionStore(options, 'connection.json', connection, draftConfig)
}

export function createQwenSetup(options) {
  return connectionStore(options, 'qwen-live.json', qwenDraft, (draft) =>
    qwenSettings(draft, options.preferences),
  )
}

function connectionStore({ safeStorage, directory, base, platform = process.platform }, filename, normalize, build) {
  const file = join(directory, filename)
  let config = base
  let source = 'default'
  let unreadable = false

  function canPersist() {
    try {
      if (
        !safeStorage.isEncryptionAvailable() ||
        typeof safeStorage.encryptString !== 'function' ||
        typeof safeStorage.decryptString !== 'function'
      )
        return false
      return (
        platform !== 'linux' ||
        ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(
          safeStorage.getSelectedStorageBackend(),
        )
      )
    } catch {
      return false
    }
  }
  // Even probing encryption can display a Keychain password dialog on macOS.
  // Advertise the option first. Check actual availability only on explicit use.
  const status = () => ({
    canPersist: platform === 'darwin' || canPersist(),
    source,
    unreadable,
    ...(config?.codexEnabled && { codexModel: config.codexModel, codexEffort: config.codexEffort }),
  })

  function restore(explicit) {
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!stat) {
        if (explicit) throw Error(unavailable)
        return
      }
      if (!stat.isFile() || stat.size > 65536) throw Error(unavailable)
      if (platform === 'darwin' && !explicit) {
        source = 'locked'
        return
      }
      if (!canPersist()) throw Error(unavailable)
      const record = JSON.parse(readFileSync(file, 'utf8'))
      if (record?.version !== 1 || typeof record.encrypted !== 'string' || !record.encrypted)
        throw Error(failed)
      const bytes = Buffer.from(record.encrypted, 'base64')
      if (bytes.toString('base64') !== record.encrypted) throw Error(failed)
      const { payload, checksum } = JSON.parse(safeStorage.decryptString(bytes))
      // Also catch damaged plaintext from backends without integrity checks.
      if (typeof payload !== 'string' || digest(payload) !== checksum) throw Error(failed)
      config = build(normalize(JSON.parse(payload)), base)
      source = 'saved'
      unreadable = false
    } catch {
      if (explicit) throw Error(unavailable)
      unreadable = true
    }
  }
  restore(false)
  function unlock() {
    if (source !== 'locked') throw Error(unavailable)
    restore(true)
    return status()
  }

  function forgetFile() {
    try {
      unlinkSync(file)
    } catch (e) {
      if (e.code !== 'ENOENT') throw Error(failed)
    }
  }

  function store(settings) {
    if (!canPersist()) throw Error(unavailable)
    const temp = join(directory, '.connection-' + randomUUID() + '.tmp')
    try {
      const payload = JSON.stringify(settings)
      const sealed = safeStorage.encryptString(JSON.stringify({ payload, checksum: digest(payload) }))
      if (!Buffer.isBuffer(sealed) || !sealed.length) throw Error(failed)
      const record = JSON.stringify({ version: 1, encrypted: sealed.toString('base64') })
      if (record.length > 65536) throw Error(failed)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(temp, record, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, file)
    } catch {
      try {
        unlinkSync(temp)
      } catch {}
      throw Error(failed)
    }
  }

  const hasSaved = () => {
    try {
      return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true
    } catch {
      return false
    }
  }

  function save(input) {
    const settings = normalize(input, config)
    const next = build(settings, base)
    const persist = input.persist === true
    if (persist) store(settings)
    config = next
    source = persist ? 'saved' : 'session'
    unreadable = false
    return status()
  }

  function clear() {
    const sessionOnly = source === 'session'
    if (!sessionOnly) forgetFile()
    config = base
    source = 'default'
    unreadable = false
    // Ending a temporary override follows the same unlock policy as startup.
    if (sessionOnly) restore(false)
    return status()
  }

  // Non-enumerable so spreading or serializing the controller cannot leak secrets.
  return Object.defineProperty({ status, hasSaved, save, clear, unlock }, 'config', { get: () => config })
}
