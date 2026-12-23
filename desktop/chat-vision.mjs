import { parseResult, sameAction } from '../src/actions.mjs'
import { plannerInstructions, requestText, withScreenshotCoordinates } from './vision.mjs'
import { StreamError, requestPlan } from './action-stream.mjs'
import { isDeepSeekTextModel } from './text-model.mjs'
import { isLoopbackUrl } from '../src/key-detect.mjs'

export { isLoopbackUrl }

export function isDeepSeekVisionModel(model) {
  const name = typeof model === 'string' ? model.trim() : ''
  return Boolean(name) && (isDeepSeekTextModel(name) || /(?:^|\/)deepseek(?:[-_.]|$)/i.test(name))
}

function isPrivateIpv4([a, b, c, d]) {
  if ([a, b, c, d].some((octet) => octet > 255)) return false
  return (
    a === 10 || // RFC 1918 10.0.0.0/8
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918 172.16.0.0/12
    (a === 192 && b === 168) || // RFC 1918 192.168.0.0/16
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10 (e.g. Tailscale)
    (a === 169 && b === 254) // link-local 169.254.0.0/16
  )
}

// Only IP literals establish a private destination. Even a short name or a
// name ending in .lan can resolve to a public address.
export function isPrivateNetworkUrl(value) {
  const url = value instanceof URL ? value : URL.parse(typeof value === 'string' ? value.trim() : '')
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false
  if (url.hostname.startsWith('[')) {
    const host = url.hostname.slice(1, -1)
    // IPv6 unique-local fc00::/7 and link-local fe80::/10.
    const first = Number.parseInt(host.split(':')[0] || '0', 16)
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true
    // IPv4-mapped ::ffff:a.b.c.d (URL normalises it to ::ffff:xxxx:xxxx).
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (!mapped) return false
    const high = Number.parseInt(mapped[1], 16)
    const low = Number.parseInt(mapped[2], 16)
    return isPrivateIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff])
  }
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(url.hostname)) return false
  return isPrivateIpv4(url.hostname.split('.').map(Number))
}

// Optional local Paint integration. Card text and IDs are untrusted. Project
// one drawing surface to geometry only, never into the app's trusted AX map.
const canvasName = /^(?:在画布上使用.+工具|drawing canvas|paint canvas)$/i
export function deskCanvasRect(controls) {
  if (!Array.isArray(controls)) throw Error('画布信息无效')
  const matches = controls.filter((c) => typeof c?.name === 'string' && canvasName.test(c.name.trim()) &&
    typeof c.role === 'string' && c.role.toLowerCase() === 'group')
  if (!matches.length) return null
  const { x, y, w, h, visible, offscreen, enabled } = matches[0]
  if (matches.length !== 1 || visible === false || offscreen === true || enabled === false ||
      ![x, y, w, h].every(Number.isFinite) || w < 4 || h < 4 ||
      x - w / 2 < 0 || y - h / 2 < 0 || x + w / 2 > 1000 || y + h / 2 > 1000) {
    throw Error('无法确定唯一的可见画布范围')
  }
  // Round inward and keep strokes clear of the window border and toolbar.
  return {
    left: Math.floor(x - w / 2) + 1, right: Math.ceil(x + w / 2) - 1,
    top: Math.floor(y - h / 2) + 1, bottom: Math.ceil(y + h / 2) - 1,
  }
}

function deskCanvasToScreen(a, r) {
  const sx = (x) => r.left + Math.round((x / 1000) * (r.right - r.left))
  const sy = (y) => r.top + Math.round((y / 1000) * (r.bottom - r.top))
  if (a.name === 'draw') return { ...a, points: a.points.map(([x, y]) => [sx(x), sy(y)]) }
  return { ...a, x: sx(a.x), y: sy(a.y), x2: sx(a.x2), y2: sy(a.y2) }
}

export function deskCanvasOutside(a, r) {
  const outside = (x, y) => x < r.left || x > r.right || y < r.top || y > r.bottom
  if (a.name === 'draw') return a.points.some(([x, y]) => outside(x, y))
  return (a.name === 'drag' || a.name === 'arrow') && (outside(a.x, a.y) || outside(a.x2, a.y2))
}

async function paintBounds(task, chatUrl, signal, send) {
  const endpoint = process.env.SKYDIVE_UI_CARD_URL?.trim()
  const { config } = task
  if (!endpoint || !isLoopbackUrl(chatUrl) || !config.desktop || config.region || config.guide || config.dryRun ||
      config.brain === 'dual' || config.fastDecision || config.backgroundBrowser ||
      task.reviewing || task.verifyingGoal || task.walkthrough || task.controls || task.landmarks || task.unit) return null
  const url = URL.parse(endpoint)
  if (!url || url.origin !== chatUrl.origin || url.href !== url.origin + '/desk/card') return null
  try {
    const response = await send(url.href, {
      method: 'GET', redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
    })
    if (!response.ok || !response.body) throw Error()
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > 128 * 1024) throw Error()
      chunks.push(chunk)
    }
    const card = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const rect = deskCanvasRect(card.controls)
    if (rect && (config.displayId == null || !['string', 'number'].includes(typeof card.displayId) ||
        String(card.displayId) !== String(config.displayId))) throw Error()
    return rect
  } catch {
    signal.throwIfAborted()
    throw Error('无法安全读取本机画布范围，请检查画布服务和显示器设置')
  }
}

const canvasInstructions = 'For drag, arrow and draw on the visible Paint canvas, keep all points inside drawingArea. ' +
  'Use "space":"canvas" to express stroke coordinates relative to that area, from (0,0) to (1000,1000). ' +
  'Otherwise use whole-image coordinates. Never draw on a toolbar.'

// Generic OpenAI-compatible Chat Completions vision planner (Ollama, LM Studio,
// OpenRouter, Qwen-VL, etc.). Empty API keys are permitted on loopback and private-network hosts only.
export async function planChatVision(provider, task, image, signal, send = fetch) {
  signal?.throwIfAborted()
  if (!provider?.chatUrl) throw Error('未配置兼容视觉模型地址')
  const url = provider.chatUrl instanceof URL ? provider.chatUrl : new URL(String(provider.chatUrl))
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('未配置兼容视觉模型地址')
  const key = provider.chatKey?.trim() || ''
  if (!key && !isLoopbackUrl(url) && !isPrivateNetworkUrl(url)) throw Error('远程视觉模型需要 API 密钥')
  const model = typeof provider.model === 'string' ? provider.model.trim() : ''
  if (!model) throw Error('未配置兼容视觉模型名称')
  if (typeof image !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)) {
    throw Error('视觉模型截图无效')
  }
  const headers = { 'Content-Type': 'application/json' }
  if (key) headers.Authorization = 'Bearer ' + key
  const deepseek = isDeepSeekVisionModel(model)
  const shortReview = (task.reviewing || task.verifyingGoal) && deepseek
  const timeout = AbortSignal.timeout(45000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const bounds = process.env.SKYDIVE_UI_CARD_URL ? await paintBounds(task, url, combined, send) : null
  const mapCanvas = bounds ? (a) => deskCanvasToScreen(a, bounds) : undefined
  const prompt = plannerInstructions(task) + (bounds ? '\n' + canvasInstructions : '')
  const userText = requestText(task)
  const canvasRequest = bounds ? { ...JSON.parse(userText), drawingArea: bounds } : null
  const baseBody = {
    model,
    temperature: 0,
    max_tokens: shortReview ? 192 : 1400,
    ...(shortReview
      ? { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } }
      : deepseek
        ? { reasoning_effort: 'low', response_format: { type: 'json_object' } }
        : {}),
    messages: [
      { role: 'system', content: withScreenshotCoordinates(prompt, task.screenshotSize) },
      {
        role: 'user',
        content: [
          { type: 'text', text: bounds ? JSON.stringify(canvasRequest) : userText },
          { type: 'image_url', image_url: { url: image } },
        ],
      },
    ],
  }
  const optionalParams = deepseek ? ['thinking', 'reasoning_effort', 'response_format'] : undefined
  let retriedCanvas = false
  let maxTokens = baseBody.max_tokens
  let buffered = false
  let retriedLength = false
  for (;;) {
    let res, data, axContext
    // A later stroke can invalidate the entire plan. Hold the channel until
    // all points pass, so a corrective retry cannot repeat an earlier input.
    const pending = []
    const planTask = bounds && typeof task.onStreamAction === 'function'
      ? { ...task, onStreamAction: (candidate) => pending.push(candidate) }
      : task
    try {
      const request = ({ omit, ...options }) => {
        if (omit) for (const name of omit) delete baseBody[name]
        return send(url.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...baseBody, max_tokens: maxTokens, ...options }),
          redirect: 'error',
          signal: combined,
        })
      }
      ;({ res, data, axContext } = await requestPlan(planTask, combined, request, {
        protocol: 'chat',
        mapCanvas,
        buffered,
        optionalParams: optionalParams?.filter((name) => Object.hasOwn(baseBody, name)),
      }))
    } catch (e) {
      signal?.throwIfAborted()
      if (e?.message === '无障碍观测已失效') throw e
      if (e instanceof StreamError) {
        if (e.truncated && !e.emitted && !retriedLength) {
          retriedLength = true
          buffered = true
          maxTokens = Math.min(3200, Math.max(768, maxTokens * 2))
          continue
        }
        throw Error(e.message)
      }
      throw Error(e.name === 'TimeoutError' ? '模型 45 秒内没有响应' : '模型连接失败，请检查网络和基础地址')
    }
    signal?.throwIfAborted()
    if (!res.ok) throw Error('模型请求失败 (HTTP ' + res.status + ')，请检查模型名称、权限和额度')
    const choice = data?.choices?.[0]
    const rawFinish = choice?.finish_reason
    const finishReason = typeof rawFinish === 'string' ? rawFinish.trim().toLowerCase() : rawFinish
    if (finishReason === 'length' && !choice?.message?.refusal && !retriedLength) {
      retriedLength = true
      buffered = true
      maxTokens = Math.min(3200, Math.max(768, maxTokens * 2))
      continue
    }
    if (
      choice?.message?.refusal ||
      (finishReason != null && finishReason !== '' && !['stop', 'end_turn'].includes(finishReason))
    ) {
      throw Error('模型没有完成响应')
    }
    const content = choice?.message?.content
    const text = Array.isArray(content)
      ? content
          .filter((c) => c?.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join('')
      : content
    if (typeof text !== 'string' || !text.trim()) throw Error('模型没有完成响应')
    const actions = parseResult(text, task.controls, axContext, mapCanvas)
    if (bounds && actions.some((a) => deskCanvasOutside(a, bounds))) {
      if (retriedCanvas) throw Error('画布区域校验未通过，请在画布内绘制')
      retriedCanvas = true
      canvasRequest.validationFeedback = 'A stroke exceeded drawingArea. Keep every stroke inside x ' +
        bounds.left + '..' + bounds.right + ' and y ' + bounds.top + '..' + bounds.bottom + ' in screenshot coordinates.'
      baseBody.messages[1].content[0].text = JSON.stringify(canvasRequest)
      continue
    }
    if (pending.length && (pending.length !== actions.length || pending.some((a, i) => !sameAction(a, actions[i]))))
      throw Error('流式动作与最终计划不匹配')
    for (const [i, candidate] of pending.entries()) {
      if (axContext && (!axContext.active || axContext.consumed)) throw Error('无障碍观测已失效')
      combined.throwIfAborted()
      task.onStreamAction(candidate, i)
    }
    return actions
  }
}
