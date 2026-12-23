import { formatAccelerator } from '../src/shortcuts.mjs'
import { lang, pick, t } from './language.mjs'
import { paint } from './art.mjs'

const $ = (id) => document.getElementById(id)
const progressKey = 'macSetupV4'
const pages = ['hello', 'access', 'voice', 'keys', 'ready']

export function createMacStart({ call, show, getCaps, listen, practice }) {
  let index = 0
  let page
  const intro = $('macIntro')
  const bar = $('macBar')
  const next = $('macNext')
  const mic = $('macMicPermission')
  const shortcut = () => formatAccelerator(getCaps().hotkey, 'darwin') || 'Dock'
  const finished = () => localStorage.getItem(progressKey) === 'done'
  const tried = new Set()
  let checking = 0
  let requesting = false
  let restoring = false
  async function start(boot = false) {
    if (boot && finished()) {
      const access = await call('permissions')
      restoring = !access.accessibility || !access.screen
    }
    show(true, finished() && !restoring ? 'bar' : 'intro')
  }
  const notice = (text) => {
    $('macNotice').textContent = text
    $('macNotice').hidden = !text
  }

  const rows = [
    ['accessibility', $('macAccessibility'), $('macRepairControl')],
    ['screen', $('macScreen'), $('macRepairScreen')],
  ]
  const repairText = pick(
    'Replaced the app or already on? Reset & request again',
    '覆盖更新后已开启仍无效？清除旧记录并重新授权',
    '¿Actualizaste la app o ya está activado? Restablecer y solicitar',
  )
  const openSettings = pick('Open Settings', '打开设置', 'Abrir ajustes')
  async function check() {
    const id = ++checking
    if (intro.hidden || !['access', 'voice'].includes(page)) return
    const access = await call('permissions')
    if (id !== checking || intro.hidden || !access) return
    if (page === 'voice') {
      const allowed = access.microphone === 'granted'
      mic.hidden = allowed
      if (access.microphone === 'denied') tried.add('microphone')
      mic.textContent = tried.has('microphone') ? t('打开麦克风设置') : pick('Allow microphone', '允许使用麦克风', 'Permitir micrófono')
      $('macRepairMic').hidden = allowed || !access.canReauthorize || !tried.has('microphone')
      next.textContent = allowed ? t('继续') : pick('Type instead', '先用键盘', 'Usar teclado')
      notice(allowed ? pick('Microphone ready · Currently off', '麦克风已授权，当前未收音', 'Micrófono listo y apagado') : '')
      return
    }
    if (page !== 'access') return
    for (const [kind, button, repair] of rows) {
      const allowed = access[kind]
      button.textContent = allowed ? pick('✓ Allowed', '✓ 已允许', '✓ Permitido')
        : tried.has(kind) ? openSettings : pick('Allow', '允许', 'Permitir')
      button.disabled = allowed
      repair.hidden = allowed || !access.canReauthorize || !tried.has(kind)
    }
    next.disabled = !access.accessibility || !access.screen
    notice(next.disabled && rows.some(([kind]) => !access[kind] && tried.has(kind))
      ? pick('Turn on Open Skydive in System Settings. Restart the app if prompted.',
          '请在系统设置中打开 Open Skydive 的开关。如提示重启，请选择「退出并重新打开」。',
          'Activa Open Skydive en Ajustes del Sistema. Si se solicita, reinicia la app.')
      : '')
  }
  async function request(kind, reset = false) {
    if (requesting) return
    requesting = true
    try {
      if (!reset && tried.has(kind)) await call('openSettings', kind)
      else if (await call(reset ? 'macReauthorize' : 'macRequestPermission', { kind, lang })) tried.add(kind)
      requesting = false
      await check()
    } catch {
      notice(pick('Could not request access. Quit Open Skydive and try again.',
        '暂时无法申请权限，请退出并重新打开 Open Skydive 后重试。', 'No se pudo solicitar el permiso. Reinicia Open Skydive e inténtalo de nuevo.'))
    } finally {
      requesting = false
    }
  }
  window.addEventListener('focus', check)
  $('macCheck').onclick = check
  for (const [kind, button, repair] of rows) {
    button.onclick = () => request(kind)
    repair.textContent = repairText
    repair.onclick = () => request(kind, true)
  }
  mic.onclick = () => request('microphone')
  $('macRepairMic').textContent = repairText
  $('macRepairMic').onclick = () => request('microphone', true)

  function display(i) {
    index = i
    page = pages[i]
    if (!finished()) localStorage.setItem(progressKey, page)
    const key = shortcut()
    const content = [
      ['Open Skydive', pick('Use your Mac with your voice or keyboard. Start locally, without an account.',
        '用语音或文字操作 Mac。本地指令无需账号。',
        'Controla tu Mac por voz o texto. Empieza en local sin una cuenta.')],
      [pick('Set up your Mac', '允许 Open Skydive 操作 Mac', 'Configura tu Mac'),
        pick('Grant both permissions for desktop control. You choose when to share your screen.',
          '需要两项权限。你可以决定何时向模型共享画面。',
          'El control requiere estos dos permisos. Tú decides cuándo compartir la pantalla.')],
      [pick('Want to use your voice?', '想用语音吗？', '¿Quieres usar tu voz?'),
        pick('Click the microphone to start listening. Click again to stop. You can always type.',
          '点话筒才会开始听，再点一次停止。也可以只打字，稍后再授权。',
          'Pulsa el micrófono para escuchar y otra vez para parar. También puedes escribir.')],
      [pick('Show or hide the bar', '随时唤出或收起悬浮栏', 'Mostrar u ocultar la barra'),
        pick('Hiding stops the microphone and ends desktop control.', '收起时会停止收音并结束桌面控制。', 'Ocultar detiene el micrófono y el control.')],
      [pick('All set', '准备好了', 'Todo listo'),
        getCaps().hotkey
          ? pick('Finish closes this window. Press ' + key + ' to start.', '点完成收起窗口。按 ' + key + ' 唤出悬浮栏。', 'Al terminar se cierra esta ventana. Pulsa ' + key + ' para empezar.')
          : pick('Click Open Skydive in the Dock to start.', '点击程序坞里的 Open Skydive 唤出悬浮栏。', 'Abre Open Skydive desde el Dock.')],
    ]
    intro.dataset.page = page
    $('macTitle').textContent = content[i][0]
    $('macSubtitle').textContent = content[i][1]
    $('macScene').hidden = page !== 'hello' && page !== 'ready'
    $('macGlyph').hidden = !$('macScene').hidden || page === 'keys'
    $('macAccess').hidden = page !== 'access'
    $('macKeys').hidden = page !== 'keys'
    $('macHotkey').textContent = key
    $('macKeyHint').textContent = pick('⌘ D for voice in the bar · Double Esc to exit control',
      '⌘ D 切换收音 · 双按 Esc 退出控制', '⌘ D para voz · Esc dos veces para salir del control')
    mic.hidden = page !== 'voice'
    $('macRepairMic').hidden = true
    $('macBack').hidden = !i || restoring
    $('macMore').hidden = i !== 0 && page !== 'ready' && page !== 'access'
    $('macMore').textContent = page === 'access' ? pick('Set up later', '稍后设置', 'Configurar después') : i ? pick('Open now', '立即使用', 'Abrir ahora') : pick('More options', '其他使用方式', 'Más opciones')
    next.disabled = page === 'access'
    next.textContent = page === 'ready' ? pick('Done', '完成', 'Listo') : pick('Continue', '继续', 'Continuar')
    notice('')
    $('macTitle').focus({ preventScroll: true })
    void check()
  }

  function finish(hide) {
    localStorage.setItem(progressKey, 'done')
    show(true, 'bar')
    if (hide) void call('macHide')
  }
  $('macBack').onclick = () => display(index - 1)
  $('macMore').onclick = () => page === 'ready' ? finish(false) : show(true, 'tools')
  next.onclick = () => {
    if (restoring) {
      restoring = false
      show(true, 'bar')
    } else if (page === 'ready') finish(true)
    else display(index + 1)
  }
  $('macHide').onclick = () => call('macHide')
  $('macMenu').onclick = () => show(true, 'tools')
  $('macPractice').onclick = $('macExample').onclick = (e) => {
    show(false)
    void call('macSurface', 'studio')
    practice(e.currentTarget === $('macExample'))
  }
  $('macTrial').onclick = () => show(true, 'trial')
  $('macVoice').onclick = () => show(true, 'voice')
  $('macModels').onclick = () => show(true, 'desktop')
  $('macText').oninput = () => { $('macRun').disabled = !$('macText').value.trim() }

  async function local(voice) {
    const text = $('macText').value.trim()
    if (bar.hidden || $('macText').disabled || (!voice && !text)) return
    if (voice && !getCaps().voice) return show(true, 'voice')
    $('macText').disabled = true
    $('macBarError').hidden = true
    try {
      await call('configure', { mode: 'local', desktop: true, quick: true, askPolicy: 'always' })
      if (voice) await listen()
      else await call('submit', text)
    } catch (error) {
      $('macBarError').textContent = t(error.message)
      $('macBarError').hidden = false
    } finally {
      $('macText').disabled = false
    }
  }
  $('macCommand').onsubmit = (e) => { e.preventDefault(); void local(false) }
  $('macSpeak').onclick = () => local(true)
  $('macHide').title = pick('Hide', '收起', 'Ocultar')
  $('macBack').title = pick('Back', '返回', 'Volver')
  $('macTrial').lastChild.textContent = pick('Try desktop control', '预演桌面操作', 'Probar control de escritorio')
  $('macMenu').lastChild.textContent = pick('Tools', '工具', 'Herramientas')
  $('macDemo').textContent = pick('Scroll down a little', '向下滚动一点', 'Baja un poco')
  $('macControlHint').textContent = pick('Click, type and scroll', '点击、输入和滚动', 'Clics, escritura y desplazamiento')
  $('macScreenHint').textContent = pick('Find items on screen', '识别屏幕上的内容', 'Identificar elementos en pantalla')
  $('macText').placeholder = pick('Try “Scroll down a little”', '试试「向下滚动一点」', 'Prueba «Baja un poco»')
  $('macScope').textContent = pick('Local control · Main display', '本地控制 · 主屏幕', 'Control local · Pantalla principal')
  return {
    start,
    render(name) {
      intro.hidden = name !== 'intro'
      bar.hidden = name !== 'bar'
      $('macTools').hidden = name !== 'tools'
      document.body.dataset.mac = name || ''
      if (!name) return
      void call('macSurface', name === 'bar' || name === 'intro' || name === 'tools' ? name : 'models')
      $('launchBack').lastChild.textContent = pick('Back', '返回', 'Volver')
      $('launchBack').title = pick('Back', '返回', 'Volver')
      $('launchDesktop').querySelector('h1').textContent = pick('Connect a model', '连接模型', 'Conectar un modelo')
      $('modelIntro').textContent = pick('Use a provider key, sign in, or connect your own service.',
        '官方密钥选 API Key。有自己的服务地址选自定义端点。', 'Usa una clave oficial, inicia sesión o conecta tu servidor.')
      if (!intro.hidden) {
        if (!$('macSky').dataset.drawn) {
          paint($('macSky'), 'sea')
          $('macSky').dataset.drawn = 'yes'
        }
        display(restoring ? pages.indexOf('access') : Math.max(0, pages.indexOf(localStorage.getItem(progressKey))))
      }
      if (!bar.hidden) {
        restoring = false
        $('macText').value = ''
        $('macBarError').hidden = true
        $('macRun').disabled = true
        $('macModels').textContent = getCaps().defaultVisionSlot || getCaps().connection.source === 'locked'
          ? pick('Use saved model', '使用已有模型', 'Usar modelo configurado')
          : pick('Connect AI', '连接模型', 'Conectar modelo')
        $('macText').focus()
      }
    },
  }
}
