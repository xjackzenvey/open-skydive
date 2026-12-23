import { pick, t, connectionMessage } from './language.mjs'
import { connectionForm } from './connection-form.mjs'
import { LiveAudioPlayer } from './live-audio.mjs'

export function createQwenSettings({ $, call, applied, changed }) {
  const player = new LiveAudioPlayer()
  const form = $('qwenForm')
  const result = $('qwenResult')
  let source
  let probing = false
  let dirty = false
  const actions = connectionForm({
    form, test: $('testQwen'), save: $('saveQwen'), clear: $('clearQwen'), unlock: $('unlockQwen'),
    source: () => source,
    confirmRemoval: () => window.confirm(t('确定要从本机删除已保存的连接吗？')),
    run: update,
  })

  function reset() {
    actions.invalidate()
    if (probing) call('cancelQwenProbe').catch(() => {})
    probing = false
    player.close()
    form.inert = false
    dirty = false
    $('qwenKey').value = ''
    $('testQwen').disabled = true
    result.textContent = ''
  }

  function qwenDestinationChanged() {
    const workspace = $('qwenDestination').value === 'workspace'
    $('qwenWorkspace').hidden = $('qwenWorkspace').labels[0].hidden = !workspace
    $('qwenWorkspace').required = workspace
    const host = workspace ? '{WorkspaceId}.cn-beijing.maas.aliyuncs.com' : 'cn-beijing.maas.qianwenaiapi.com'
    $('qwenHint').textContent = pick(
      'Testing opens a session without microphone or screen access on ',
      '测试只建立会话，不发送麦克风或画面。请确认控制台接入地址为 ',
      'La prueba abre una sesión sin micrófono ni pantalla en ',
    ) + host + pick(
      '. Preview sends a fixed phrase and may incur charges.',
      '。试听会发送固定短句，可能产生费用。',
      '. La escucha envía una frase fija y puede generar cargos.',
    )
  }

  function refresh(caps) {
    const state = caps?.qwenConnection
    if (!state) return
    reset()
    source = state.source
    const info = caps.qwenLive
    const locked = state.source === 'locked'
    const temporary = state.source === 'session'
    $('qwenStatus').textContent = state.unreadable ? pick('Unreadable', '读取失败', 'Error de lectura')
      : locked ? pick('Locked', '待解锁', 'Bloqueada')
      : temporary ? pick('Temporary', '仅本次', 'Temporal')
      : state.source === 'saved' ? pick('Saved', '已保存', 'Guardada')
      : info ? pick('Environment', '环境配置', 'Entorno') : pick('Set up', '配置连接', 'Configurar')
    $('qwenForm').reset()
    $('qwenResult').textContent = ''
    $('qwenKey').placeholder = info ? pick('Blank keeps key for this host', '同一地址留空沿用密钥', 'Vacío conserva la clave del servidor') : 'sk-…'
    const workspace = info?.workspace
    $('qwenDestination').value = workspace ? 'workspace' : 'console'
    $('qwenWorkspace').value = workspace || ''
    $('qwenModel').value = info?.model || $('qwenModel').defaultValue
    $('qwenVoice').value = info?.voice || $('qwenVoice').defaultValue
    $('qwenPersist').disabled = !state.canPersist
    $('qwenPersist').checked = state.canPersist && state.source === 'saved'
    $('qwenRemember').textContent = state.canPersist
      ? pick('Remember securely on this device', '在本机加密保存连接', 'Guardar cifrada en este dispositivo')
      : pick('Secure storage unavailable · temporary only', '系统加密存储不可用，仅本次有效', 'Sin almacenamiento seguro · solo esta sesión')
    $('unlockQwen').hidden = !locked
    $('clearQwen').hidden = state.source === 'default' && !state.unreadable
    $('clearQwen').textContent = temporary ? t('清除临时连接') : t('删除已保存连接')
    $('unlockQwen').textContent = t('解锁已保存的连接')
    $('testQwen').textContent = t('测试连接')
    $('saveQwen').textContent = pick('Apply Qwen', '应用千问连接', 'Aplicar Qwen')
    $('qwenDestination').labels[0].textContent = pick('Endpoint', '接入点', 'Servidor')
    $('qwenWorkspace').labels[0].textContent = pick('Workspace ID', '业务空间 ID', 'ID de espacio')
    $('qwenModelLabel').textContent = pick('Model', '实时模型', 'Modelo')
    $('qwenVoiceLabel').textContent = pick('Voice ID', '音色 ID', 'ID de voz')
    for (const id of ['qwenModel', 'qwenVoice']) {
      const preset = $(id + 'Preset')
      preset.lastElementChild.textContent = pick('Custom…', '自定义…', 'Personalizar…')
      preset.value = [...preset.options].some((o) => o.value === $(id).value) ? $(id).value : ''
      $(id).hidden = !!preset.value
    }
    $('qwenTitle').textContent = pick('Qwen connection settings', '千问连接设置', 'Configuración de Qwen')
    $('previewQwen').textContent = pick('Preview', '试听', 'Escuchar')
    qwenDestinationChanged()
  }

  async function update(op, version) {
    const preview = op === 'previewQwen'
    const testing = preview || op === 'testQwen'
    const draft = testing || op === 'saveQwen' ? {
      destination: $('qwenDestination').value, workspace: $('qwenWorkspace').value,
      token: $('qwenKey').value, model: $('qwenModel').value, voice: $('qwenVoice').value,
      persist: $('qwenPersist').checked,
    } : undefined
    player.stop()
    probing = testing
    form.inert = true
    changed()
    result.dataset.error = 'false'
    result.textContent = preview ? pick('Loading preview…', '正在生成试听…', 'Preparando audio…')
      : testing ? t('正在测试连接…') : ''
    try {
      const response = await call(op, draft)
      if (version !== actions.version) {
        if (!testing) applied(response, op, true)
        return
      }
      if (testing) {
        if (!response) throw Error(pick('Check the endpoint, key, model and voice.', '连接失败，请检查接入点、密钥、模型和音色。', 'Revisa el servidor, la clave, el modelo y la voz.'))
        if (preview) {
          if (!player.enqueue(response)) throw Error(pick('Audio unavailable', '无法播放音频', 'Audio no disponible'))
          result.textContent = pick('Voice sample ready', '试听已生成', 'Audio listo')
        } else result.textContent = pick('Connected. Test session closed.', '测试成功，测试会话已关闭。', 'Conexión correcta. Prueba finalizada.')
        return
      }
      refresh(response)
      applied(response, op)
      if (op !== 'clearQwen') result.textContent = pick(
        'Connect below to chat. Apply desktop settings first for screen sharing.',
        '可在下方连接对话。需要共享画面时，请先应用桌面设置。',
        'Conecta abajo para conversar. Aplica los ajustes del escritorio antes de compartir.',
      )
    } catch (error) {
      if (version !== actions.version) return
      result.dataset.error = 'true'
      result.textContent = connectionMessage(error.message)
    } finally {
      if (version === actions.version) {
        probing = false
        form.inert = false
        if (!testing) {
          $('qwenKey').value = ''
          $('testQwen').disabled = true
        }
        changed()
      }
    }
  }

  for (const id of ['qwenModel', 'qwenVoice']) {
    const preset = $(id + 'Preset')
    preset.onchange = () => {
      $(id).hidden = !!preset.value
      if (preset.value) $(id).value = preset.value
      else {
        $(id).focus()
        $(id).select()
      }
    }
  }
  $('qwenDestination').onchange = qwenDestinationChanged
  $('previewQwen').onclick = () => {
    if (form.reportValidity()) actions.submit($('previewQwen'))
  }
  form.oninput = () => {
    $('testQwen').disabled = !$('qwenKey').value.trim()
    dirty = true
    player.stop()
    result.textContent = ''
    changed()
  }
  return { refresh, reset, get pending() { return dirty || form.inert } }
}
