// Pure request parsing, URL/method scope fencing, and content verification for
// the experimental isolated background browser. Contains zero Node/Electron imports.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALLOWED_METHODS = new Set(['GET', 'HEAD'])
const QUERY_PARAM_KEYS = ['q', 'query', 's', 'search', 'keyword', 'keywords', 'wd', 'term', 'text']
const ENGLISH_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'how',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'what',
  'when',
  'where',
  'which',
  'who',
  'with',
])

const CAPTCHA_PATTERN =
  /\b(?:captcha|recaptcha|hcaptcha|turnstile|altcha|verify you are human|are you human|human verification|security check|bot verification|access denied.*bot|cf-challenge)\b|(?:人机验证|安全验证|行为验证|请输入验证码|完成验证码|滑动验证|点击验证|防机器人验证)/i

const LOGIN_WALL_PATTERN =
  /\b(?:(?:sign|log) in to (?:continue|view|read|access)|login required|sign in required|please log in|please sign in|authentication required|members only|create an account to view|enter your password)\b|(?:请先登录|登录后查看|登录后继续|需要登录|账号密码登录|请登录账号|身份验证|仅限登录用户)/i

const NO_RESULTS_PATTERN =
  /\b(?:no results(?: found)?|0 results|zero results|nothing found|no matching (?:results|items|pages|documents|articles)|did not match any|no entries found|couldn'?t find any(?:thing| results))\b|(?:没有找到(?:相关|匹配)?(?:结果|内容)?|未找到(?:相关|匹配)?(?:结果|内容)?|无匹配结果|暂无(?:相关)?(?:搜索)?结果|(?<!\d)0\s*条(?:匹配)?结果|找不到与.+相关)/i

const QUERY_ECHO_ONLY_PATTERN =
  /^(?:search(?:ing)?(?:\s+results)?\s+for|results?\s+for|showing\s+results\s+for|query|搜索(?:结果)?|检索(?:结果)?|查询(?:结果)?)\s*[:：\-–—]?\s*/i

const DOMAIN_LIKE = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d{1,5})?(?:\/[^\s]*)?$/i

export const BACKGROUND_RESULT_STATUSES = Object.freeze([
  'matched',
  'no_results',
  'unrelated',
  'blocked',
  'timeout',
])

export function normalizeHost(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '')
}

function parseIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return octets
}

function isPrivateOrReservedIpv4(octets) {
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10
  if (a === 127) return true // 127.0.0.0/8
  if (a === 169 && b === 254) return true // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  return false
}

function parseIpv6(rawHost) {
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  if (!host.includes(':')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null
  const parsePart = (part) => {
    if (!part) return []
    const items = part.split(':')
    const out = []
    for (let i = 0; i < items.length; i++) {
      const seg = items[i]
      if (i === items.length - 1 && seg.includes('.')) {
        const ipv4 = parseIpv4(seg)
        if (!ipv4) return null
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null
        out.push(parseInt(seg, 16))
      }
    }
    return out
  }
  const left = parsePart(halves[0])
  if (!left) return null
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parsePart(halves[1])
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

function isPrivateOrReservedIpv6(groups) {
  const allZero = groups.every((g) => g === 0)
  if (allZero) return true // ::
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
  if (isLoopback) return true // ::1
  if ((groups[0] & 0xfe00) === 0xfc00) return true // fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10
  // IPv4-mapped ::ffff:0:0/96 (URL.parse canonicalizes [::ffff:127.0.0.1] to [::ffff:7f00:1]).
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return true
  return false
}

export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false
  return LOOPBACK_HOSTS.has(normalizeHost(hostname))
}

export function isPrivateOrReservedHost(hostname) {
  const host = normalizeHost(hostname)
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  const ipv4 = parseIpv4(host)
  if (ipv4) return isPrivateOrReservedIpv4(ipv4)
  const ipv6 = parseIpv6(host)
  if (ipv6) return isPrivateOrReservedIpv6(ipv6)
  return false
}

export function isSafeVerifiedSourceUrl(rawUrl, { allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  const url = URL.parse(rawUrl.trim())
  if (!url || url.username || url.password) return false
  const host = normalizeHost(url.hostname)
  if (!host) return false
  if (url.protocol === 'https:') {
    return !isPrivateOrReservedHost(host)
  }
  if (url.protocol === 'http:') {
    return allowLoopbackHttp === true && isLoopbackHost(host)
  }
  return false
}

export function isReadOnlyMethod(method) {
  if (typeof method !== 'string') return false
  return ALLOWED_METHODS.has(method.trim().toUpperCase())
}

function normalizedPort(url) {
  if (url.port) return url.port
  return url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : ''
}

export function createScopePolicy({
  entryUrl,
  allowedHosts = [],
  allowedPorts = [],
  allowLoopbackHttp = false,
} = {}) {
  const hosts = new Set()
  const ports = new Set()
  for (const h of allowedHosts) {
    const clean = normalizeHost(h)
    if (clean) hosts.add(clean)
  }
  for (const p of allowedPorts) {
    const clean = String(p || '').trim()
    if (clean) ports.add(clean)
  }
  if (entryUrl) {
    const parsed = URL.parse(entryUrl)
    if (parsed) {
      hosts.add(normalizeHost(parsed.hostname))
      const port = normalizedPort(parsed)
      if (port) ports.add(port)
    }
  }
  return Object.freeze({
    allowedHosts: Object.freeze([...hosts]),
    allowedPorts: Object.freeze([...ports]),
    allowLoopbackHttp: allowLoopbackHttp === true,
    readonly: true,
    allowedMethods: Object.freeze(['GET', 'HEAD']),
  })
}

export function isBackgroundUrlAllowed(rawUrl, policy) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { allowed: false, reason: 'invalid_url' }
  }
  const url = URL.parse(rawUrl.trim())
  if (!url) {
    return { allowed: false, reason: 'invalid_url' }
  }
  if (url.username || url.password) {
    return { allowed: false, reason: 'credentials_not_allowed', protocol: url.protocol }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { allowed: false, reason: 'external_protocol', protocol: url.protocol }
  }
  const host = normalizeHost(url.hostname)
  if (!host) {
    return { allowed: false, reason: 'invalid_url' }
  }
  if (url.protocol === 'http:') {
    if (!policy?.allowLoopbackHttp || !isLoopbackHost(host)) {
      return { allowed: false, reason: 'insecure_protocol', protocol: 'http:', host }
    }
  } else if (isPrivateOrReservedHost(host)) {
    return { allowed: false, reason: 'private_or_reserved_host', protocol: url.protocol, host }
  }
  const allowedHosts = Array.isArray(policy?.allowedHosts) ? policy.allowedHosts : []
  if (!allowedHosts.some((h) => normalizeHost(h) === host)) {
    return { allowed: false, reason: 'host_not_allowed', host, protocol: url.protocol }
  }
  const allowedPorts = Array.isArray(policy?.allowedPorts) ? policy.allowedPorts : []
  if (allowedPorts.length > 0) {
    const port = normalizedPort(url)
    if (!allowedPorts.includes(port)) {
      return { allowed: false, reason: 'port_not_allowed', host, port, protocol: url.protocol }
    }
  }
  return { allowed: true, url: url.href, host, protocol: url.protocol }
}

function stripWrappingQuotes(value) {
  const text = String(value || '').trim()
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('“') && text.endsWith('”')) ||
    (text.startsWith('「') && text.endsWith('」'))
  ) {
    return text.slice(1, -1).trim()
  }
  return text
}

function extractQueryFromUrl(url) {
  for (const key of QUERY_PARAM_KEYS) {
    const value = url.searchParams.get(key)
    if (value && value.trim()) return value.trim()
  }
  return ''
}

export function normalizeBackgroundSearchRequest(input, options = {}) {
  const allowLoopbackHttp = options.allowLoopbackHttp === true
  if (!input || typeof input !== 'object') {
    return { error: '后台检索请求无效，请提供目标域名和查询词。' }
  }
  const rawTarget = String(input.entryUrl ?? input.url ?? input.domain ?? '').trim()
  if (!rawTarget || rawTarget.length > 2048) {
    return { error: '请明确指定要检索的目标域名或 HTTPS 网址和查询词，已停止。' }
  }
  let candidate = rawTarget
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (!DOMAIN_LIKE.test(candidate)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
        return { error: '后台浏览器仅允许访问已批准的 HTTPS 域名，已拦截非常规协议。' }
      }
      return { error: '目标域名格式无效，请指定明确的 HTTPS 域名或网址，已停止。' }
    }
    const authority = candidate.split('/', 1)[0]
    const bareHost = authority.startsWith('[')
      ? authority.slice(0, authority.indexOf(']') + 1)
      : authority.split(':', 1)[0]
    candidate = (allowLoopbackHttp && isLoopbackHost(bareHost) ? 'http://' : 'https://') + candidate
  }
  const parsed = URL.parse(candidate)
  if (!parsed) {
    return { error: '目标网址无效，请指定明确的 HTTPS 域名或网址，已停止。' }
  }
  if (parsed.username || parsed.password) {
    return { error: '后台浏览器禁止在网址中包含账号或密码凭据，已停止。' }
  }
  const host = normalizeHost(parsed.hostname)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: '后台浏览器仅允许访问已批准的 HTTPS 域名，已拦截非常规协议。' }
  }
  if (parsed.protocol === 'http:' && (!allowLoopbackHttp || !isLoopbackHost(host))) {
    return { error: '后台浏览器仅允许访问 HTTPS 域名（不接受明文 HTTP），已停止。' }
  }
  if (isPrivateOrReservedHost(host) && !(allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHost(host))) {
    return { error: '后台浏览器禁止访问本机回环、内网或保留地址，已停止。' }
  }
  const query = stripWrappingQuotes(input.query || extractQueryFromUrl(parsed)).replace(/\s+/g, ' ').trim()
  if (!query || query.length > 300) {
    return { error: '请提供 1 到 300 个字符的明确查询词，已停止。' }
  }
  const allowedHosts = [host]
  const allowedPorts = [normalizedPort(parsed)]
  const policy = createScopePolicy({
    entryUrl: parsed.href,
    allowedHosts,
    allowedPorts,
    allowLoopbackHttp,
  })
  const check = isBackgroundUrlAllowed(parsed.href, policy)
  if (!check.allowed) {
    return { error: '目标网址超出已批准的后台检索范围，已停止。' }
  }
  const timeoutMs =
    Number.isFinite(input.timeoutMs) && input.timeoutMs >= 200 && input.timeoutMs <= 60000
      ? Math.round(input.timeoutMs)
      : 15000
  const maxResultOpens =
    Number.isInteger(input.maxResultOpens) && input.maxResultOpens >= 0 && input.maxResultOpens <= 2
      ? input.maxResultOpens
      : input.followResult === false
        ? 0
        : 1
  return {
    entryUrl: parsed.href,
    domain: parsed.host,
    origin: parsed.origin,
    query,
    readonly: true,
    followResult: maxResultOpens > 0,
    maxResultOpens,
    timeoutMs,
    allowLoopbackHttp,
    allowedHosts: policy.allowedHosts,
    allowedPorts: policy.allowedPorts,
    policy,
    scopeSummary: `仅限 ${parsed.host} · 只读 GET 检索 · 独立无登录临时会话`,
  }
}

function splitTargetAndQuery(body) {
  const trimmed = body.trim()
  if (!trimmed) return { target: '', query: '' }
  const firstSpace = trimmed.search(/\s/)
  if (firstSpace < 0) return { target: trimmed, query: '' }
  const first = trimmed.slice(0, firstSpace).trim()
  const rest = trimmed.slice(firstSpace).trim()
  const cleanRest = rest.replace(/^(?:for|about|查询|搜索|检索)\s+/i, '').trim()
  return { target: first, query: cleanRest }
}

export function parseBackgroundSearchRequest(text, options = {}) {
  if (typeof text !== 'string') return null
  const raw = text.trim().replace(/[。.!！]$/, '').trim()
  if (!raw) return null

  const command = raw.replace(/^(?:请\s*(?:帮我\s*)?|帮我\s*|(?:can|could|would) you\s+(?:please\s+)?|please\s+)/i, '')
  const zh = /^(?:在\s*(\S*?)\s*)?(?:用)?后台(?:浏览器)?\s*(?:(?:帮我\s*)?(?:在\s*(\S+?)\s*)?(?:帮我\s*)?)?(?:搜索|检索|查询|查找|查一下|查(?!看))\s*(.*)$/.exec(command)
  const direct = /^(?:(?:do|run|perform)\s+(?:a\s+)?)?(?:background(?:\s+browser)?|bg)\s+(?:search|look\s*up|find|query)\b(?:\s+on\b)?\s*(.*)$/i.exec(command)
  const trailing = /^(?:search|look\s*up|check|find)\s+(.+?)\s+in\s+(?:the\s+)?background(?:\s+(?:for\s+)?(.*))?$/i.exec(command)
  if (zh?.[1] && zh?.[2]) return { error: '后台检索请求无效，请提供目标域名和查询词。' }
  const zhTarget = zh?.[1] || zh?.[2] || ''
  if (zhTarget) return normalizeBackgroundSearchRequest({ url: zhTarget, query: zh[3] }, options)
  if (zh || direct || trailing) {
    const { target, query } = splitTargetAndQuery(zh?.[3] ?? direct?.[1] ?? trailing[1])
    if (query && trailing?.[2]) return { error: '后台检索请求无效，请提供目标域名和查询词。' }
    return normalizeBackgroundSearchRequest({ url: target, query: query || trailing?.[2] }, options)
  }
  // An explicit background lookup with unclear scope must never enter desktop planning.
  const unclearZh = /^(?:在|用|后台|搜索|检索|查询|查找|查一下)/.test(command) &&
    /后台/.test(command) && /搜索|检索|查询|查找|查一下/.test(command)
  const unclearEn =
    /^(?:search|look\s*up|check|find|query|in|do|run|perform)\b/i.test(command) &&
    /\b(?:in (?:the )?background|background (?:browser )?(?:search|lookup))\b/i.test(command) &&
    /\b(?:search|look\s*up|check|find|query)\b/i.test(command)
  if (unclearZh || unclearEn)
    return { error: '后台检索请求无效，请提供目标域名和查询词。' }
  return null
}

export function tokenizeQuery(query) {
  const normalized = String(query || '').trim().toLowerCase()
  if (!normalized) return []
  const tokens = new Set()
  const latinMatches = normalized.match(/[a-z0-9][a-z0-9._+-]*/g) || []
  for (const word of latinMatches) {
    if (word.length >= 2 && !ENGLISH_STOP_WORDS.has(word)) {
      tokens.add(word)
    }
  }
  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run)
    } else if (run.length <= 4) {
      tokens.add(run)
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
    } else {
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
    }
  }
  if (!tokens.size && normalized) tokens.add(normalized)
  return [...tokens]
}

function normalizeSpace(text) {
  return String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isEchoOnlyLine(line, normalizedQuery) {
  const lower = line.toLowerCase()
  if (lower === normalizedQuery) return true
  const stripped = lower.replace(QUERY_ECHO_ONLY_PATTERN, '').replace(/^["'“”「」]|["'“”「」]$/g, '').trim()
  return stripped === normalizedQuery || stripped === ''
}

function splitSubstantiveBlocks(text, normalizedQuery) {
  const rawLines = String(text || '')
    .split(/\r?\n+/)
    .map(normalizeSpace)
    .filter(Boolean)
  const blocks = []
  for (const line of rawLines) {
    if (line.length < 4) continue
    if (isEchoOnlyLine(line, normalizedQuery)) continue
    blocks.push(line)
  }
  return blocks
}

function scoreTextAgainstTokens(text, tokens, normalizedQuery) {
  const lower = String(text || '').toLowerCase()
  if (!lower || !tokens.length) return { hits: 0, ratio: 0, exact: false }
  let hits = 0
  for (const token of tokens) {
    if (lower.includes(token)) hits++
  }
  const exact = normalizedQuery.length >= 2 && lower.includes(normalizedQuery)
  return { hits, ratio: hits / tokens.length, exact }
}

export function selectFollowUpLink(snapshot, request, policy) {
  if (!snapshot || !Array.isArray(snapshot.links) || !snapshot.links.length) return null
  const currentUrl = URL.parse(snapshot.url || '')
  const currentCanonical = currentUrl ? currentUrl.origin + currentUrl.pathname + currentUrl.search : ''
  const tokens = tokenizeQuery(request?.query)
  const normalizedQuery = normalizeSpace(request?.query).toLowerCase()
  let best = null
  for (const link of snapshot.links) {
    if (!link || typeof link.href !== 'string') continue
    const check = isBackgroundUrlAllowed(link.href, policy)
    if (!check.allowed) continue
    const parsed = URL.parse(check.url)
    if (!parsed) continue
    const canonical = parsed.origin + parsed.pathname + parsed.search
    if (canonical === currentCanonical) continue
    const label = normalizeSpace(link.text)
    const snippet = normalizeSpace(link.snippet)
    if (!label) continue
    const combined = `${label} ${snippet}`.trim()
    const score = scoreTextAgainstTokens(combined, tokens, normalizedQuery)
    const weight = score.hits * 10 + (score.exact ? 25 : 0) + (link.inMain ? 5 : 0)
    if (score.hits > 0 && (!best || weight > best.weight)) {
      best = { url: check.url, title: label, snippet, weight, score }
    }
  }
  return best
}

function formatBlockSummary(blockCode) {
  switch (blockCode) {
    case 'captcha':
      return '检测到验证码或人机验证，已立即停止后台检索（未绕过或点击验证码）。'
    case 'login_required':
    case 'http_auth':
      return '目标页面需要登录或身份验证，已安全停止后台检索（不复用个人登录态）。'
    case 'out_of_scope_redirect':
      return '检测到跳往未批准外部域名的重定向，已拦截并暂停后台检索。'
    case 'out_of_scope_navigation':
      return '检测到超出已批准域名范围的导航请求，已拦截并暂停后台检索。'
    case 'external_protocol':
      return '检测到外部协议跳转，已拦截并停止后台检索。'
    case 'download':
      return '检测到文件下载请求，已自动取消并停止后台检索。'
    case 'side_effect_method':
      return '检测到非只读表单或写入请求（如 POST），已拦截并停止后台检索。'
    case 'popup':
      return '检测到弹窗或新窗口请求，已拦截并停止后台检索。'
    case 'http_forbidden':
      return '目标页面拒绝访问（HTTP 403），已安全停止后台检索。'
    case 'http_rate_limited':
      return '目标站点触发频率限制（HTTP 429），已安全停止后台检索。'
    case 'cert_error':
      return '目标站点证书校验失败，已安全停止后台检索。'
    default:
      return '后台检索因安全策略或站点限制已停止。'
  }
}

export function verifyBackgroundSnapshot(snapshot, request, networkState = {}) {
  const policy = request?.policy ?? createScopePolicy(request)
  const blockedEvents = Array.isArray(networkState.blockedEvents) ? networkState.blockedEvents.slice(0, 20) : []
  const domain = request?.domain || ''
  const query = request?.query || ''
  const entryUrl = request?.entryUrl || ''
  const finalUrl = snapshot?.url || networkState.finalUrl || entryUrl

  const base = {
    query,
    domain,
    entryUrl,
    finalUrl,
    blockedEvents,
    fetchedAt: snapshot?.fetchedAt ?? Date.now(),
    openedResultUrl: networkState.openedResultUrl || null,
  }

  if (networkState.timedOut) {
    return {
      ...base,
      status: 'timeout',
      verified: false,
      blockCode: null,
      summary: '后台检索超时，已停止。',
      sources: [],
    }
  }

  if (networkState.hardBlock) {
    const code = networkState.hardBlock.code || 'blocked'
    return {
      ...base,
      status: 'blocked',
      verified: false,
      blockCode: code,
      summary: formatBlockSummary(code),
      sources: [],
    }
  }

  const httpStatus = Number(networkState.httpStatus || 0)
  if (httpStatus && (httpStatus < 200 || httpStatus >= 300 || httpStatus === 204 || httpStatus === 205)) {
    const blockCode = { 401: 'http_auth', 407: 'http_auth', 403: 'http_forbidden', 429: 'http_rate_limited' }[httpStatus] || 'http_error'
    return {
      ...base,
      status: 'blocked',
      verified: false,
      blockCode,
      summary: blockCode === 'http_error' ? 'HTTP ' + httpStatus : formatBlockSummary(blockCode),
      sources: [],
    }
  }

  if (!snapshot || typeof snapshot !== 'object') {
    return {
      ...base,
      status: 'blocked',
      verified: false,
      blockCode: 'empty_snapshot',
      summary: '未能读取页面正文内容，已安全停止后台检索。',
      sources: [],
    }
  }

  const finalCheck = isBackgroundUrlAllowed(snapshot.url, policy)
  if (!finalCheck.allowed) {
    return {
      ...base,
      status: 'blocked',
      verified: false,
      blockCode: finalCheck.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_navigation',
      summary: formatBlockSummary(
        finalCheck.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_navigation',
      ),
      sources: [],
    }
  }

  const fullText = [snapshot.title || '', ...(snapshot.headings || []), snapshot.text || ''].join('\n')
  if (snapshot.signals?.hasCaptcha || CAPTCHA_PATTERN.test(fullText)) {
    return {
      ...base,
      status: 'blocked',
      verified: false,
      blockCode: 'captcha',
      summary: formatBlockSummary('captcha'),
      sources: [],
    }
  }

  if (snapshot.signals?.hasPasswordInput || snapshot.signals?.hasLoginForm || LOGIN_WALL_PATTERN.test(fullText)) {
    return {
      ...base,
      status: 'blocked',
      verified: false,
      blockCode: 'login_required',
      summary: formatBlockSummary('login_required'),
      sources: [],
    }
  }

  if (snapshot.signals?.hasNoResultsCue || NO_RESULTS_PATTERN.test(fullText)) {
    return {
      ...base,
      status: 'no_results',
      verified: true,
      blockCode: null,
      summary: '未找到匹配的搜索结果。',
      sources: [],
    }
  }

  const normalizedQuery = normalizeSpace(query).toLowerCase()
  const tokens = tokenizeQuery(query)
  const blocks = splitSubstantiveBlocks(snapshot.text, normalizedQuery)

  const scoredBlocks = blocks
    .map((block) => ({ block, ...scoreTextAgainstTokens(block, tokens, normalizedQuery) }))
    .filter((item) => item.hits > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.hits - a.hits || b.block.length - a.block.length)

  const matchedTokenSet = new Set()
  for (const item of scoredBlocks) {
    const lower = item.block.toLowerCase()
    for (const token of tokens) {
      if (lower.includes(token)) matchedTokenSet.add(token)
    }
  }

  const requiredDistinct = tokens.length <= 2 ? tokens.length : Math.ceil(tokens.length * 0.6)
  const hasStrongBlock = scoredBlocks.some(
    (item) =>
      item.exact ||
      (tokens.length <= 2 ? item.hits >= tokens.length : item.hits >= Math.max(2, Math.ceil(tokens.length * 0.5))),
  )
  const isMatched =
    scoredBlocks.length > 0 && matchedTokenSet.size >= requiredDistinct && hasStrongBlock

  if (isMatched) {
    // Candidates are navigation hints. Only the page we read can substantiate this excerpt.
    const sources = [{ title: normalizeSpace(snapshot.title || domain).slice(0, 120), url: finalCheck.url }]
    const excerptParts = []
    for (const item of scoredBlocks.slice(0, 2)) {
      if (excerptParts.join(' ').length > 220) break
      excerptParts.push(item.block)
    }
    const excerpt = excerptParts.join(' · ').slice(0, 260)
    const heading = normalizeSpace(snapshot.title).slice(0, 80)
    const summary = heading && !excerpt.toLowerCase().includes(heading.toLowerCase())
      ? `${heading}：${excerpt}`
      : excerpt
    return {
      ...base,
      status: 'matched',
      verified: true,
      blockCode: null,
      summary: summary.slice(0, 300),
      sources,
    }
  }

  return {
    ...base,
    status: 'unrelated',
    verified: true,
    blockCode: null,
    summary: '页面正文与查询无关。',
    sources: [],
  }
}
