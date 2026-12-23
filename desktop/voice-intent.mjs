import * as local from '../src/local.mjs'

export function cancelled(text) {
  return (
    local.withdrawnCommand(text) ||
    /^(?:撤销录音|撤回录音|discard (?:this |the )?recording)[。.!！]*$/i.test(text) ||
    /(?:^|[，,。.!！?？\s])(?:请?(?:停|停下|停止|暂停|撤回)(?:操作|执行)?|pause|pausa|paus[aá]|pará|det[eé]n(?:lo|te)?|cancela|cancel[aá])[。.!！?？]*$/iu.test(text)
  )
}

// Only whole control utterances bypass classification. "Cancel saving" can
// change one step of an existing task, and "click Stop" can name a button.
export function localControl(text) {
  const command = text.normalize('NFC').trim().replace(/\s+/g, ' ').replace(/[。.!！।॥]+$/u, '').trim()
    .replace(/,? please$/i, '')
  if (/^(?:请?(?:暂停|先暂停|先等一下|停一下|等一下|等等|先停|先别|别动|(?:先别|不要|别)(?:点击?|滚动?|发送))|(?:please )?(?:pause|wait|hold on|(?:do not|don[’']t) (?:click|send|type|scroll)(?: it| that)?)|অপেক্ষা করুন|রুকুন|रुकिए|थोड़ा रुकें)$/iu.test(command))
    return 'pause'
  if (/^(?:请?(?:停|停止|停下|取消)(?:操作|任务|执行)?|(?:please )?(?:stop|cancel)(?: the (?:whole )?task)?(?: now)?|থামুন|থামো|বাতিল(?: করুন)?|रुकें|रुको|रद्द करें|बंद करें)$/iu.test(command))
    return 'stop'
}

// Rejecting a draft does not authorize a pending click. Only explicit
// withdrawals and unambiguous button labels can release the original hold.
export function recordingIntent(text) {
  const control = localControl(text)
  if (control) return control
  const phrase = text.trim().replace(/\s+/g, ' ').replace(/[。.!！]+$/u, '').trim()
  if (
    /^(?:算了|请?(?:撤销|撤回|取消)(?:这段|本次)?录音|never ?mind|(?:please )?(?:cancel|discard) (?:this |the |my )?recording)$/i.test(phrase) ||
    /^(?:please )?click (?:on )?(?:the )?(?:stop|cancel|pause)(?: button)?$/i.test(phrase)
  ) return 'discard'
  // A question, qualifier or mixed command may contain a veto without
  // being a whole command to stop. Keep the task, retire the approval.
  const words = phrase.replace(/"[^"]*"|“[^”]*”|「[^」]*」/g, '""')
  if (
    cancelled(phrase) || local.declined(phrase) ||
    (/(?:\bresume|继续)(?: button|按钮)?$/iu.test(words) &&
      local.expectsLabel(words.replace(/(?:\bresume|继续)(?: button|按钮)?$/iu, ''))) ||
    /暂停|停止|停下|等一[等下]|稍等|撤销录音|撤回录音|别(?:发|按|输|操作)|\b(?:pause|wait|dont|discard|not yet|hold off)\b/iu.test(words) ||
    /^(?:请?(?:先|暂时)?(?:别|勿|不许|不可以|禁止)|(?:please[ ,]+)?(?:no|nope|not|never)\b)/iu.test(phrase)
  )
    return 'uncertain'
}

// A recognizer can cut a sentence at a hesitation. Only clear grammatical
// cues justify waiting for more speech. Silence is not an affirmative action.
export function unfinished(text) {
  const phrase = text.trim().replace(/[。.!！]$/, '')
  return (
    /(?:[，,、…]|\.{3})$/.test(text) ||
    phrase.search(/(?:\bactually|\bcorrection|不对)$/i) > 0 ||
    /(?:帮我把|请把|导出为|保存为|然后再?|随后|接着|并且)$/.test(phrase) ||
    /^(?:(?:请|请帮我|帮我)?(?:点击|点一下|圈出|指出|把|打开)|please|(?:please )?(?:click|circle|mark)|por favor|(?:por favor )?(?:haz|hac[eé]|clic|click|pincha|pulsa|puls[aá]|aprieta|apret[aá]|toca|toc[aá]|marca|marc[aá]|encierra|encierr[aá]|abre|abr[ií]))$/i.test(
      phrase,
    ) ||
    /\b(?:then|luego|despu[eé]s|click (?:on|(?:on )?the)|clic en(?: el| la)?|(?:export|save) .+ as|(?:exportar|guardar) .+ como)$/i.test(phrase)
  )
}

// A partial can suggest a target, never authorize input. Keep a closed set of
// labels for single-command speculation so a clipped word, a second instruction or arbitrary dictated text
// cannot silently become a speculative command.
const canvas = new Map(
  [
    ['star', ['收藏', '星标', 'favorite', 'favourite', 'star', 'favorito', 'favoritos', 'estrella']],
    ['dusk', ['日落', 'sunset', 'dusk', 'atardecer', 'ocaso']],
    ['sea', ['海蓝', 'sky', 'sea', 'cielo', 'océano', 'oceano', 'mar']],
    ['forest', ['松林', '森林', 'forest', 'bosque']],
    ['title', ['标题', '海报标题', 'title', 'poster title', 'título', 'titulo', 'título del póster', 'titulo del poster']],
    ['reset', ['还原', 'reset', 'restablecer', 'reiniciar']],
  ].flatMap(([target, names]) => names.map((name) => [name, target])),
)
const themes = new Set(['dusk', 'sea', 'forest'])
const iconLabel =
  /^(?:(?:放大镜|齿轮|搜索|日历|设置|主页|菜单|筛选|帮助)(?:图标)?|(?:magnifying glass|gear|calendar|home|menu|settings|search|filter|help) icon|[ií]cono de (?:lupa|engranaje|calendario|inicio|men[uú]|configuraci[oó]n|ajustes|b[uú]squeda|filtro|ayuda))$/i
const commonLabel =
  /^(?:保存(?:笔记|日程)?|上午场|下午场|晚场|晚上场|save(?: note| agenda)?|(?:morning|afternoon|evening) slot|帮助|详情|菜单|预览|设置|上一页|下一页|搜索|查找|筛选|排序|视图|首页|返回|刷新|日历|收件箱|help|details|menu|preview|settings|previous page|next page|search|find|filter|sort|view|home|back|refresh|calendar|inbox|ayuda|detalles|men[uú]|vista previa|configuraci[oó]n|ajustes|p[aá]gina anterior|p[aá]gina siguiente|buscar|filtro|filtrar|ordenar|ver|vista|inicio|atr[aá]s|volver|actualizar|recargar|calendario|bandeja de entrada|guardar(?: nota| agenda)?)$/i

const point =
  /^(点击|单击|点一下|圈出|指出|标注|标出|click (?:on )?|circle |mark |highlight |point to |(?:haz|hacé|hace|da|dá) (?:un )?clic en |clic en |pincha(?:r)? (?:en )?|pulsa(?:r)? |pulsá |aprieta |apretá |toca(?:r)? |tocá |encierra |encerrá |rodea |rodeá |marca |marcá |resalta |resaltá |señala |señalá )(.+)$/i
const themeZh =
  /^(?:(?:把|将)?(?:海报|(?:海报的?)?(?:主题|配色|颜色|底色|背景色?)))?(?:切换到|切换成|切换为|换成|改为|改成|设置为|设为|选用|选择|选中|用) *(.+?)(?:主题|配色)?$/
const themeEn =
  /^(?:use|choose|select|switch to|(?:set|switch|change) (?:the )?(?:poster )?(?:theme|background|color) to) (?:the )?(.+?)(?: theme)?$/i
const themeEs =
  /^(?:usa|usá|pon|poné|elige|eligí|selecciona|seleccioná|cambia(?:r)? (?:a|el tema a|el color a|la paleta a|el fondo a)|cambiá (?:a|el tema a|el color a|la paleta a|el fondo a)) (?:el |la )?(?:tema |paleta |color )?(.+?)(?: tema)?$/i

// The open vocabulary is for previews and bounded spoken clauses. Exclude sentence
// fragments, corrections, additional verbs, private fields and risky actions.
const clauseZh =
  /不|别|勿|稍等|等一下|暂停|停止|撤销|改成|改为|换成|换为|我是说|应该|也许|可能|如果|假如|除非|要是|只要|只有|否则|的话|若|当|或|和|与|以及|并|再|然后|之后|接着|同时|还要|但是|还是|而是|点击|单击|双击|右击|点一下|圈出|标出|标注|指出|按下|拖动|移动|滚动|输入|填写|填入|打字|粘贴|写入|请|帮我|[的后吗呢吧]$/
const clauseEn =
  /\b(?:no|not|never|wait|pause|undo|actually|rather|instead|sorry|oops|mean|meant|maybe|perhaps|except|if|when|unless|provided|otherwise|after|before|while|until|and|or|then|also|but|again|followed|without|only|please|click|tap|press|mark|circle|highlight|drag|scroll|type|enter|input|write|paste|insert|fill)\b/i
const clauseEs =
  /(?:^|[^\p{L}])(?:no|nunca|jam[aá]s|espera|esper[aá]|para|par[aá]|pausa|paus[aá]|deshacer|en realidad|mejor dicho|mejor no|quise decir|perd[oó]n|disculpa|disculp[aá]|quiz[aá]s?|tal vez|salvo|excepto|si|cuando|a menos|sino|despu[eé]s|luego|antes|mientras|hasta|entonces|tambi[eé]n|pero|otra vez|sin|s[oó]lo|por favor|haz|hac[eé]|clic|click|pincha|pinch[aá]|pulsa|puls[aá]|aprieta|apret[aá]|toca|toc[aá]|marca|marc[aá]|encierra|encerr[aá]|resalta|resalt[aá]|se[nñ]ala|se[nñ]al[aá]|arrastra|arrastr[aá]|desplaza|desplaz[aá]|baja|baj[aá]|sube|sub[ií]|escribe|escrib[ií]|pega|peg[aá])(?=$|[^\p{L}])/iu
const sensitiveZh =
  /密码|密钥|验证码|口令|令牌|私钥|隐私|机密|账号|账户|身份证|银行卡|信用卡|电话|手机号|邮箱|地址|登录|授权|允许|同意|确认|批准|提交|发送|转发|发布|分享|上传|下载|删除|移除|清空|重置|还原|退出|关闭|安装|执行|支付|付款|转账|汇款|下单|购买|订阅|充值|提现/
const sensitiveEn =
  /\b(?:key|pin|otp|secret|private|account|card|bank|address|phone|email|sign|log|authorize|approve|allow|accept|confirm|submit|send|forward|post|publish|share|upload|download|delete|remove|erase|clear|reset|quit|close|install|execute|pay|transfer|buy|purchase|subscribe|withdraw)\b/i
const sensitiveEs =
  /(?:^|[^\p{L}])(?:clave|contrase[nñ]a|pin|otp|c[oó]digo|token|secreto|privado|cuenta|tarjeta|banco|direcci[oó]n|tel[eé]fono|celular|m[oó]vil|correo|email|iniciar sesi[oó]n|acceder|autorizar|aprobar|permitir|aceptar|confirmar|enviar|envi[aá]|mandar|mand[aá]|reenviar|publicar|compartir|subir|descargar|borrar|borr[aá]|eliminar|elimin[aá]|quitar|limpiar|restablecer|reiniciar|salir|cerrar|cerr[aá]|cierra|instalar|ejecutar|pagar|pag[aá]|transferir|comprar|compr[aá]|suscribir|retirar)(?=$|[^\p{L}])/iu

function localOnly(label) {
  if (!/^[\p{L}]+(?:[ -](?:[\p{L}]+|\d{1,2})){0,3}$/iu.test(label)) return false
  if (label.length < 2 || label.length > 36) return false
  if (
    /^(?:这里|那里|这个|那个|按钮|控件|(?:this|that)(?: one)?|these|those|here|there|it|button|ok|aqu[íi]|all[íi]|ah[íi]|eso|esto|ese|esa|este|esta|bot[oó]n)$/i.test(
      label,
    )
  )
    return false
  if (/\b(?:a|an|the|on|at|to|for|of|is|this|that|el|la|los|las|un|una|en|de|del|al|para|por|con)$/i.test(label)) return false
  const compact = label.replace(/[ -]/g, '')
  if (local.withdrawn(label) || clauseZh.test(compact) || sensitiveZh.test(compact)) return false
  if (/password|passwd|passcode|token|apikey|secret|login|signin|checkout|payment|contrase[nñ]a|pago|tarjeta/i.test(compact))
    return false
  const words = label.replace(/([a-z])([A-Z])/g, '$1 $2')
  return !clauseEn.test(words) && !sensitiveEn.test(words) && !clauseEs.test(words) && !sensitiveEs.test(words)
}

function unquote(value) {
  return value
    .trim()
    .replace(/^"([^"]+)"$|^“([^”]+)”$|^「([^」]+)」$/, '$1$2$3')
    .trim()
}

function parseCommand(text, allowLocalLabel) {
  if (typeof text !== 'string' || text.length > 140 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return null
  const phrase = text
    .normalize('NFC')
    .trim()
    .replace(/ +/g, ' ')
    .replace(/[。.!！]$/, '')
    .trim()
  // Compare the entire utterance, not an alias, a prefix, or a phonetic guess.
  // Even two phrases addressing the same control may express different intent.
  const key = phrase.toLowerCase()
  const command = phrase.replace(/^(?:请 *(?:帮我 *)?|帮我 *|please |por favor,? |puedes |pod[eé]s |podr[ií]as )/i, '')
  const direct = point.exec(command)
  if (direct) {
    const gesture = /^(?:点击|单击|点一下|click |(?:haz|hacé|hace|da|dá) (?:un )?clic |clic |pincha|pulsa|pulsá|aprieta|apretá|toca|tocá)/i.test(direct[1]) ? 'click' : 'mark'
    const label = unquote(
      direct[2]
        .trim()
        .replace(/^(?:the |el |la |los |las )/i, '')
        .replace(/(?:按钮| button| bot[oó]n)$/i, ''),
    )
    const target = canvas.get(label.toLowerCase())
    if (target) return { key, label, gesture, target }
    if (commonLabel.test(label) || iconLabel.test(label) || (allowLocalLabel && localOnly(label)))
      return { key, label, gesture }
    return null
  }

  const change = themeZh.exec(command) ?? themeEn.exec(command) ?? themeEs.exec(command)
  if (!change) return null
  const label = unquote(change[1])
  const target = canvas.get(label.toLowerCase())
  if (!themes.has(target)) return null
  return { key, label, gesture: 'click', target, desired: true }
}

export function voiceIntent(text) {
  return parseCommand(text, false)
}

// A label alone never authorizes dispatch. A completed clause needs a
// separate boundary check, screenshot grounding and desktop approval.
export function voiceLabel(text) {
  return parseCommand(text, true)
}

// After an explicit sequencing word, keep locating the first control locally
// while the user describes the next step. Never plan against just a prefix.
export function voicePreview(text) {
  const single = voiceLabel(text)
  if (single || typeof text !== 'string' || text.length > 240 || /[\p{C}]/u.test(text)) return single
  const sequence = /^(.+?)(?:[，, ]*(?:然后|接着)|,? (?:and )?then\b|,? (?:y )?(?:luego|despu[eé]s|entonces)\b)(.*)$/i.exec(text)
  const esWord = '(?:^|[^\\p{L}])'
  const esEnd = '(?=$|[^\\p{L}])'
  if (
    !sequence ||
    local.withdrawn(text) ||
    new RegExp(`如果|不要|先别|改成|换成|不是|停|取消|等一下|\\b(if|unless|wait|instead|actually|not|stop)\\b|${esWord}(si|salvo|espera|esperá|en realidad|no|para|pará|cancela|cancelá)${esEnd}`, 'iu').test(
      sequence[2],
    )
  )
    return null
  const first = voiceLabel(sequence[1])
  return first && { ...first, key: 'sequence:' + first.key }
}

// Only a fixed set of ordinary control names can start an early request.
// A match still needs the same final key and a fresh observation at dispatch.
export function voiceDraft(text) {
  const intent = voiceIntent(text)
  if (!intent || intent.target === 'reset' || intent.target === 'title') return ''
  return intent.key
}

// A single requested click has already been delivered. The next observation
// may verify it or report uncertainty, never dispatch a second interaction.
export function verifyOnly(task) {
  return !!(
    task.config.incremental &&
    !task.config.instructions &&
    task.voice &&
    task.rounds === 2 &&
    task.history?.length === 1 &&
    task.history[0].name === 'click' &&
    voiceDraft(task.goal) &&
    voiceIntent(task.goal)?.gesture === 'click'
  )
}

export const verifyPrompt =
  'The one requested click was already dispatched. Inspect the newest image. Return only done with brief visual evidence or say the result cannot be verified. Never repeat the click or act again.'

export function enforceVerification(actions) {
  if (actions.length !== 1 || actions[0].name !== 'done')
    throw Error('已点击一次，无法确认结果，已阻止后续操作')
  return actions
}
