// Local-only API key prefix classifier. Never performs network requests and
// never echoes or returns the raw key. Used solely to recommend a destination
// provider and require explicit user confirmation for shared/ambiguous prefixes.

export const PROVIDER_HOSTS = Object.freeze({
  openai: 'https://api.openai.com',
  deepseek: 'https://api.deepseek.com',
  gemini: 'https://generativelanguage.googleapis.com',
  anthropic: 'https://api.anthropic.com',
  openrouter: 'https://openrouter.ai',
  nvidia: 'https://integrate.api.nvidia.com',
})

export const PROVIDER_NAMES = Object.freeze({
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  nvidia: 'NVIDIA NIM',
  proxy: 'Custom endpoint',
})

export const AMBIGUOUS_SK_CANDIDATES = Object.freeze(['openai', 'deepseek', 'proxy'])

// Use the URL parser's canonical hostname in both the renderer and main process.
export function isLoopbackUrl(value) {
  const url = value instanceof URL ? value : URL.parse(value)
  return !!url && ['http:', 'https:'].includes(url.protocol) &&
    (['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
}

export function providerHost(provider) {
  return Object.hasOwn(PROVIDER_HOSTS, provider) ? PROVIDER_HOSTS[provider] : ''
}

export function inspectApiKey(raw) {
  const token = typeof raw === 'string' ? raw.trim() : ''
  if (!token) return { kind: 'empty', provider: null, candidates: [], endpoint: null }
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) {
    return { kind: 'invalid', provider: null, candidates: [], endpoint: null }
  }
  if (/^AIza[\x21-\x7e]{8,}$/.test(token)) {
    return {
      kind: 'suggested',
      provider: 'gemini',
      candidates: ['gemini'],
      endpoint: PROVIDER_HOSTS.gemini,
    }
  }
  if (/^sk-ant-[\x21-\x7e]{6,}$/.test(token)) {
    return {
      kind: 'suggested',
      provider: 'anthropic',
      candidates: ['anthropic'],
      endpoint: PROVIDER_HOSTS.anthropic,
    }
  }
  if (/^sk-or-v1-[\x21-\x7e]{6,}$/.test(token)) {
    return {
      kind: 'suggested',
      provider: 'openrouter',
      candidates: ['openrouter'],
      endpoint: PROVIDER_HOSTS.openrouter,
    }
  }
  if (/^nvapi-[\x21-\x7e]+$/.test(token)) {
    return { kind: 'suggested', provider: 'nvidia', candidates: ['nvidia'], endpoint: PROVIDER_HOSTS.nvidia }
  }
  if (/^sk-[\x21-\x7e]{4,}$/.test(token)) {
    return {
      kind: 'ambiguous',
      provider: null,
      candidates: [...AMBIGUOUS_SK_CANDIDATES],
      endpoint: null,
    }
  }
  return { kind: 'unknown', provider: null, candidates: [], endpoint: null }
}

// Returns true when the pasted key must be explicitly confirmed by the user
// before any remote probe or save can send it to a destination host.
export function requiresProviderConfirmation(detection, currentProvider, confirmedProvider) {
  if (!detection || detection.kind === 'empty' || detection.kind === 'invalid' || detection.kind === 'unknown') {
    return false
  }
  if (detection.kind === 'ambiguous') {
    return !confirmedProvider || confirmedProvider !== currentProvider
  }
  if (detection.kind === 'suggested') {
    if (detection.provider === currentProvider) return false
    return !confirmedProvider || confirmedProvider !== currentProvider
  }
  return false
}
