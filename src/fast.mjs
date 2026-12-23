import { action } from './actions.mjs'
import { parseControlNumberCommand, shortcut, withdrawn } from './local.mjs'

// Exact shortcuts only. The broad offline grammar must not swallow
// conditions or negate a user's model request ("scroll down if ...").
const point = /^(click|move|mark|circle|点击|移动|标注|圈出)\s*(-?\d+)\s*[,，]\s*(-?\d+)$/i
const more = /^(?:a (?:little|bit) more|scroll a little more|再多一点|再滚一点|再滚动一点)$/i
const quotedLabel = /^(click |circle |mark |点击|圈出|标注)\s*("[^"\n]*"|“[^”\n]*”|「[^」\n]*」)$/i

// The only two-step shortcut. Require a single matching pair and consume the
// whole command so a trailing condition or third action cannot be dropped.
const findQuery = /^(?:find then type "([^"“”「」]*)"|查找，然后输入“([^"“”「」]*)”)$/i

const chineseAddress = /^(?:请(?:帮我)?\s*)?(?:(在|用)\s*(?:Microsoft\s+)?Edge(?:\s*浏览器)?\s*(?:里|中)?\s*)?打开\s*(.+)$/i
const englishAddress = /^(?:please\s+)?open\s+(.+?)(?:\s+in\s+((?:Microsoft\s+)?Edge)(?:\s+browser)?)?$/i

// URL.parse silently encodes trailing instructions as part of a path. Only
// dispatch a single conservative ASCII token (or a percent-encoded address).
const delimiter = /[^a-z0-9._~:/?#\[\]@&=+%$*-]/i

function addressRequest(text) {
  const command = text.trim().replace(/[。！]$/, '')
  const chinese = chineseAddress.exec(command)
  const english = chinese ? null : englishAddress.exec(command)
  const address = chinese?.[2] ?? english?.[1] ?? ''
  return { address, edge: Boolean(chinese?.[1] ?? english?.[2]) }
}

export function withdrawnAddress(text) {
  const { address } = addressRequest(text)
  if (!/^(?:https?:\/\/|www\.)/i.test(address)) return false
  const tail = address.search(delimiter)
  return tail >= 0 && withdrawn(address.slice(tail))
}

export function browserAddress(text) {
  const { address, edge } = addressRequest(text)
  if (!address || address.length > 2048 || delimiter.test(address)) return null
  if (/%(?![a-f0-9]{2})|%(?:00|0a|0d)|[?]$/i.test(address)) return null
  const input = /^www\./i.test(address) ? 'https://' + address : address
  if (!/^https?:\/\/[^/]/i.test(input)) return null
  const url = URL.parse(input)
  if (!url || url.username || url.password) return null
  return { url: url.href, edge }
}

export function quickPlan(text, cfg, previous, now = performance.now()) {
  if (!cfg.desktop || !['vision', 'local'].includes(cfg.mode)) return null
  const s = text.trim().replace(/[。.!！]$/, '')
  const done = { name: 'done', text: '已完成' }
  const one = (a) => [action(a), done]
  if (more.test(s)) {
    if (cfg.quick !== false && previous && now >= previous.time && now - previous.time < 15000)
      return one(
        previous.axis === 'x'
          ? { name: 'scroll', dx: previous.direction * 200 }
          : { name: 'scroll', dy: previous.direction * 200 },
      )
    // The offline grammar would otherwise interpret "scroll a little more" as down.
    if (cfg.mode === 'local') throw Error('请指定向上或向下滚动')
    return null
  }
  if (cfg.quick === false) return null
  const find = cfg.mode === 'vision' && findQuery.exec(text.trim())
  if (find) {
    const query = find[1] ?? find[2]
    if (!query.trim() || query.length > 120) throw Error('请提供 1 到 120 个字符的查找内容')
    return [action({ name: 'key', key: 'primary+f' }), action({ name: 'type', text: query }), done]
  }
  const quick = shortcut(s)
  if (quick) return one(quick)
  const numbered = parseControlNumberCommand(s)
  if (numbered && (numbered.name === 'controlNumbers' || numbered.explicit || cfg.mode === 'local' || cfg.localAx)) {
    const { explicit: _e, ...cmd } = numbered
    return [cmd, done]
  }
  const dest = point.exec(s)
  if (dest) {
    const name = /^(click|点击)$/i.test(dest[1]) ? 'click' : /^(move|移动)$/i.test(dest[1]) ? 'move' : 'mark'
    return one({ name, x: Number(dest[2]), y: Number(dest[3]) })
  }
  // Only explicit quoted labels on a configured OCR route can avoid the model.
  // An ambiguous label stops locally instead of falling back to coordinates.
  const target = cfg.localOcr && quotedLabel.exec(s)
  if (target) {
    // Strip one layer only. Quotes or separators inside the label are literal.
    const label = target[2].slice(1, -1).trim()
    if (!label || label.length > 90) throw Error('请提供简短的控件文字')
    const gesture = /^(click |点击)$/i.test(target[1]) ? 'click' : 'mark'
    return [{ name: 'locate', gesture, label }, done]
  }
  return null
}
