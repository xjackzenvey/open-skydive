import { installStudio } from './studio.mjs'
import { DEFAULT_OPENAI_MODEL, OPENAI_MODELS } from '../src/openai-models.mjs'
import { inspectApiKey, providerHost, requiresProviderConfirmation } from '../src/key-detect.mjs'
import { downloadPoster } from './poster-file.mjs'
import { en, lang, pick, t, localize, connectionMessage, probeMessage } from './language.mjs'
import { defaults, Session } from '../src/session.mjs'
import { showReport } from './activity.mjs'
import { icons } from './icons.mjs'
import { ink } from './ink.mjs'
import { anchors, bounds, canvasControls, perform, setupLab, cancelLab } from './lab.mjs'
import {
  askPolicyNote,
  askPolicyPreference,
  axDisclosure,
  axSlotSupported,
  codexPrepareErrorMessage,
  confirmCodexLogin,
  createLaunch,
  displayShortName,
  dualDisclosure,
  formatCodexAssetMeta,
  formatCodexProgress,
  hasValidCustomBaseUrl as isValidCustomBaseUrl,
  LAUNCH_MODELS,
  localAxDisclosure,
  openKeylessTrial,
  preferredAskPolicy,
  preferredBrain,
  preferredMoveTakeover,
  revokeScopeConsent,
  saveAskPolicy,
  syncDisplayOptions,
} from './launch.mjs'
import { LiveAudioPlayer } from './live-audio.mjs'
import { openMic, endMic, listMicrophones } from './media.mjs'
import { createPttController } from './ptt.mjs'
import {
  SHORTCUT_SLOTS,
  VISIBLE_SHORTCUT_SLOTS,
  acceleratorFromKeyEvent,
  defaultShortcuts,
  formatAccelerator,
  validateShortcut,
  validateShortcutMap,
} from '../src/shortcuts.mjs'

const $ = (id) => document.getElementById(id)
const field = $('prompt')
const native = window.sky
const practiceHint = $('hint').textContent
let caps = {},
  onSettingsCodexProgress = null,
  cfg = { ...defaults },
  phase = 'idle',
  reviewId,
  region = null,
  selectedDisplayId = null,
  settingsOpen = false
const MIC_DEVICE_KEY = 'micDeviceId'
const VOICE_TRIGGER_KEY = 'voiceInputMode'
function readSavedVoiceTriggerMode() {
  try {
    return localStorage.getItem(VOICE_TRIGGER_KEY) === 'ptt' ? 'ptt' : 'toggle'
  } catch {
    return 'toggle'
  }
}
function saveVoiceTriggerMode(mode) {
  try {
    localStorage.setItem(VOICE_TRIGGER_KEY, mode === 'ptt' ? 'ptt' : 'toggle')
  } catch {}
}
function resolveApprovalTier(settings) {
  if (['always', 'smart', 'turbo'].includes(settings?.askPolicy)) return settings.askPolicy
  if (settings?.turbo === true) return 'turbo'
  if (settings?.autoOrdinary === true) return 'smart'
  return 'always'
}
function readSavedMicDeviceId() {
  try {
    const value = localStorage.getItem(MIC_DEVICE_KEY)
    return typeof value === 'string' && value.trim() && value.trim() !== 'default' ? value.trim() : ''
  } catch {
    return ''
  }
}
function saveMicDeviceId(id) {
  try {
    if (id) localStorage.setItem(MIC_DEVICE_KEY, id)
    else localStorage.removeItem(MIC_DEVICE_KEY)
  } catch {}
}
let acting,
  micOn = false,
  micDeviceId = native ? readSavedMicDeviceId() : '',
  voiceTriggerMode = native ? readSavedVoiceTriggerMode() : 'toggle',
  pttState = 'idle',
  globalPttState = 'idle',
  activeGlobalPttId = null,
  recordingShortcutSlot = null,
  shortcutErrorText = '',
  settingsReturnFocus = null,
  micListRun = 0,
  voiceReady = false,
  retryHint = '',
  compactVoice = false,
  axReservedHeight = 0,
  launch,
  desktopFromLaunch = false,
  probeVersion = 0,
  voiceState = 'idle',
  voiceProgress = '',
  voiceError = '',
  speechWarmup = true,
  ttsState = { available: null, enabled: false, headphones: false, speaking: false, engine: null, voices: 0, reason: null },
  updateState = null,
  liveState = { state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false },
  liveBusy = false,
  blockedAudioTurn = '',
  mcpBridgeState = null,
  mcpBridgeBusy = false,
  hideTimer,
  countdownTimer
const liveAudio = new LiveAudioPlayer(undefined, {
  onIdle(meta) {
    if (native) call('livePlaybackEnded', meta).catch(() => {})
  },
})
const local = native
  ? null
  : new Session(
      {
        anchors,
        perform,
        cancel: cancelLab,
        exit: () => {
          endListening()
          $('ink').replaceChildren()
          field.blur()
        },
      },
      render,
    )

async function call(op, data) {
  if (native) {
    const result = await native.call(op, data)
    if (result?.error) throw Error(result.error)
    return result
  }
  switch (op) {
    case 'submit':
      return local.submit(data)
    case 'pause':
      local.takeOver()
      break
    case 'resume':
      return local.resume()
    case 'reset':
      local.forget()
      break
    case 'stop':
      local.stop()
      $('ink').replaceChildren()
      break
    case 'escape':
      local.escape()
      break
    case 'configure':
      local.forget()
      local.config = { ...data, desktop: false, mode: 'local' }
      configure(local.config)
      break
  }
}

function refresh() {
  const active = ['running', 'thinking', 'paused', 'review'].includes(phase)
  const demo = cfg.mode === 'local' && !cfg.desktop && !cfg.guide
  studio.enable(demo && !active)
  studio.setMic(!!native, micOn)
  $('runDemo').hidden = !demo
  $('runDemo').disabled = active || micOn
  $('connectLabel').hidden = !native || cfg.mode !== 'local'
  $('guideDesktop').hidden = !native || cfg.desktop
  $('setupVoice').hidden = !native || cfg.desktop || !!caps.voice
  $('hint').textContent = t(
    demo
      ? practiceHint
      : cfg.guide
        ? '只标注已开启。试试“圈出收藏按钮”。'
        : cfg.incremental && caps.voice
          ? cfg.continuous
            ? '试说“点击日落，然后点击收藏”。说后半句时，第一步就可以执行。'
            : '试说“点击日落”。蓝圈表示预览，说完才执行。'
          : '在这里试用语音或文字指令，操作仅作用于这张海报。',
  )
  $('home').disabled = active || micOn || $('mic').disabled
  $('pause').hidden = !cfg.desktop || !['running', 'thinking'].includes(phase)
  $('stop').hidden = !active
  $('stopTts').hidden = !native || !ttsState.speaking
  $('submit').hidden = active && !field.value.trim()
  $('submit').disabled = !field.value.trim()
  const isPtt = native && voiceTriggerMode === 'ptt'
  const pttActive = pttState !== 'idle'
  const globalPttActive = globalPttState !== 'idle'
  const toggleActiveInPtt = isPtt && micOn && !pttActive && !globalPttActive
  const listeningNow = micOn || pttActive || globalPttActive
  $('mic').dataset.voiceMode = isPtt ? 'ptt' : 'toggle'
  $('mic').dataset.ptt = globalPttActive ? globalPttState : pttState
  $('mic').setAttribute('aria-pressed', String(listeningNow))
  // The recognizer can take seconds to load. Audio queues meanwhile, so say so.
  $('mic').setAttribute(
    'aria-busy',
    String(
      (micOn && !voiceReady) ||
        pttState === 'arming' ||
        pttState === 'committing' ||
        globalPttState === 'starting' ||
        globalPttState === 'committing',
    ),
  )
  $('mic').title = isPtt
    ? toggleActiveInPtt
      ? t('断开语音')
      : t('按住说话（松开提交，Esc 取消）')
    : t(micOn ? '断开语音' : '开始说话')
  $('mic').setAttribute('aria-label', $('mic').title)
  $('mic').querySelector('i').hidden = listeningNow
  $('mic').querySelector('.wave').hidden = !listeningNow
  const policyBadge = $('panelPolicyBadge')
  if (policyBadge) {
    const showPolicy = cfg.desktop && !cfg.guide && (!$('panelPolicy') || $('panelPolicy').hidden)
    const tier = resolveApprovalTier(cfg)
    policyBadge.hidden = !showPolicy
    policyBadge.dataset.policy = tier
    policyBadge.textContent = showPolicy
      ? tier === 'turbo'
        ? 'Turbo'
        : t(tier === 'smart' ? '智能审批' : '逐次确认')
      : ''
  }
  const audioPill = $('panelAudioState')
  if (audioPill) {
    let audioText = ''
    let audioKind = ''
    if (ttsState.speaking) {
      audioText = t('播报中')
      audioKind = 'speaking'
    } else if (globalPttState === 'holding') {
      audioText = t('全局按住说话中…')
      audioKind = 'global-ptt'
    } else if (globalPttState === 'starting') {
      audioText = t('准备全局语音…')
      audioKind = 'preparing'
    } else if (globalPttState === 'committing') {
      audioText = t('处理语音…')
      audioKind = 'global-ptt'
    } else if (pttState === 'holding') {
      audioText = t('按住说话中…')
      audioKind = 'ptt'
    } else if (pttState === 'committing') {
      audioText = t('处理语音…')
      audioKind = 'ptt'
    } else if (pttState === 'arming' || (micOn && !voiceReady)) {
      audioText = t('准备语音…')
      audioKind = 'preparing'
    } else if (micOn) {
      audioText = t('录音中')
      audioKind = 'listening'
    }
    audioPill.hidden = !cfg.desktop || !audioText
    audioPill.dataset.audio = audioKind
    audioPill.textContent = audioText
  }
  if (compactVoice) {
    $('voiceStage').textContent = t('正在规划…')
    $('voiceStage').hidden = !!field.value
  } else if (field.value) $('voiceStage').hidden = true
  field.placeholder = retryHint || t(
    globalPttState === 'holding'
      ? '全局按住说话中…'
      : globalPttState === 'committing'
        ? '处理语音…'
        : pttState === 'holding'
          ? '按住说话中…'
          : pttState === 'committing'
            ? '处理语音…'
            : micOn
              ? voiceReady
                ? '正在聆听…'
                : '正在准备语音…'
              : active
                ? '输入新的指令以调整…'
                : cfg.desktop && cfg.mode === 'local' && cfg.guide
                  ? '试试“圈出 500,500 中心”'
                  : native
                    ? '说出或输入你想做的事…'
                    : en
                      ? 'Type a command…'
                      : '输入你想做的事…',
  )
}

function render(state) {
  clearTimeout(hideTimer)
  clearInterval(countdownTimer)
  countdownTimer = null
  phase = state.phase
  // The first fresh desktop frame must mask the same panel bounds as the
  // draft. Reserve any previous report's height before replacing its DOM.
  if (
    state.compactVoice === true &&
    phase === 'thinking' &&
    cfg.desktop &&
    cfg.incremental &&
    !settingsOpen
  ) {
    if (!compactVoice) $('dock').style.minHeight = $('dock').offsetHeight + 'px'
    compactVoice = true
  } else if (compactVoice) clearVoiceHints()
  showReport(state.report)
  const review = phase === 'review'
  // The launch pane hides the dock. Keep the same review details, IDs and
  // approval handlers in view while a trial command awaits a decision.
  const feedback = $('feedback')
  if (review && launch?.isTrialActive()) {
    $('trialStatus').before(feedback)
  } else if (feedback.parentElement === $('launchTrial')) {
    $('panel').before(feedback)
  }
  if (review || phase === 'error') clearVoiceHints()
  $('feedback').dataset.phase = phase
  $('feedback').hidden = compactVoice || !state.text
  if (state.text) {
    const prefix =
      (en
        ? {
            done: state.report?.requests.length ? 'Model reply  ·  ' : '',
            thinking: 'Observing  ·  ',
            review: 'Review  ·  ',
            running: 'Acting  ·  ',
          }
        : {
            done: state.report?.requests.length ? '模型回复  ·  ' : '',
            thinking: '正在观察  ·  ',
            review: '请确认  ·  ',
            running: '执行中  ·  ',
          })[phase] || ''
    $('status').textContent = prefix + t(state.text)
    $('status').title = state.text
  }
  const badge = $('approvedApp')
  badge.hidden = !state.approvedApp
  badge.textContent = state.approvedApp ? t('已允许连续输入') + ' · ' + state.approvedApp : ''
  badge.title = badge.textContent
  $('review').hidden = !review
  $('messageRecipient').hidden = !review || !state.messageReview
  if ($('messageRecipient').hidden) $('messageRecipient').textContent = ''
  $('resume').hidden = phase !== 'paused'
  $('dismiss').hidden = review || ['paused', 'running', 'thinking'].includes(phase)
  if (review) {
    const ms = state.countdownMs > 0 ? state.countdownMs : 0
    const groupedLabel = state.kind === 'click' ? '确认点击并允许输入' : '允许连续输入'
    $('allow').textContent = t(state.messageReview ? '确认发送' : state.taskReview ? groupedLabel : ms ? '立即执行' : '确认执行')
    if (state.messageReview) {
      const { recipient, text } = state.messageReview
      $('messageRecipient').textContent = t('收件人') + ' · ' + recipient
      $('why').textContent = text
    } else if (state.taskReview) {
      $('why').textContent = t('允许本条指令在当前应用连续输入文字和使用导航键。需复核的点击和提交将另行确认。')
    } else if (ms) {
      const deadline = performance.now() + ms
      const tick = () => {
        const left = Math.max(0.1, (deadline - performance.now()) / 1000).toFixed(1)
        $('why').textContent = en
          ? `Auto-approving in ${left} s — move pointer or press Esc to cancel.`
          : `${left} 秒后自动执行 — 移动鼠标或按 Esc 取消。`
      }
      tick()
      countdownTimer = setInterval(tick, 100)
    } else {
      $('why').textContent = t(state.review || '请检查执行目标和内容。')
    }
    if (reviewId !== state.id) {
      $('why').scrollTop = 0
      $('feedback').scrollTop = 0
    }
  }
  reviewId = state.id
  if (review && launch?.isTrialActive()) feedback.scrollIntoView({ block: 'nearest' })
  if (!state.report?.requests.length && ['done', 'idle'].includes(phase) && state.text?.length < 28)
    hideTimer = setTimeout(() => {
      if (!$('activity').open) $('feedback').hidden = true
    }, 5000)
  launch?.onTrialState?.(state)
  refresh()
}

function report(e) {
  render({ phase: 'error', text: e.message || String(e) })
}

function modeChoice(settings) {
  if (
    settings.mode === 'vision' &&
    ['alternate', 'deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(settings.modelSlot)
  )
    return settings.modelSlot
  return settings.mode
}

function visionProfile(choice) {
  if (choice === 'vision') return caps
  if (['alternate', 'deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(choice)) return caps[choice]
}

function refreshPreset() {
  $('fastVoice').hidden =
    $('incrementalBox').hidden ||
    $('brainBox').hidden ||
    ($('speed').value === 'fast' && $('incremental').checked)
}

function canRunSteps() {
  const model = visionProfile($('mode').value)
  return (
    !$('incrementalBox').hidden &&
    $('incremental').checked &&
    $('speed').value === 'fast' &&
    !!model &&
    !model.textOnly &&
    !$('instructions').value
  )
}

function canPrelocate() {
  return (
    $('mode').value === 'deepseek' &&
    $('continuous').checked &&
    $('target').value === 'desktop' &&
    !$('guide').checked &&
    !$('axTree').checked &&
    ($('ocrBox').hidden || !$('localOcr').checked)
  )
}

function incrementalOptions(model, desktop) {
  const supported = !!model
  $('brainBox').hidden = !native || !supported || model.textOnly
  const verifying = !$('verifyGoalBox').hidden && $('verifyGoal').checked
  $('incrementalBox').hidden = !native || !supported || verifying
  $('continuousBox').hidden = !canRunSteps()
  if ($('continuousBox').hidden) $('continuous').checked = false
  // Sending an image before any speech needs fresh consent for this exact
  // configuration. Never inherit it from a preset or a prior settings draft.
  $('prelocateBox').hidden = !canPrelocate()
  $('prelocate').checked = false
  refreshPreset()
  $('speedLabel').textContent = t(supported ? '速度' : '鼠标速度')
  if ($('incrementalBox').hidden) {
    $('incremental').checked = false
    return
  }
  const data = t(!model?.textOnly ? '当前截图' : desktop ? '当前 OCR 文字和位置' : '当前画布控件和文字')
  const info = en
    ? `If enabled, the same model may receive stable transcript fragments and ${data} before you finish speaking. Extra API charges may apply.`
    : `开启后，可能在您说完前将稳定的转写片段和${data}发给同一模型，可能额外计费。`
  $('incrementalNote').textContent =
    info +
    ($('continuous').checked ? '' : t('提前拟定的操作须与最终指令一致，并按原有规则通过审批后才能执行。'))
}

function clearAxDockReservation() {
  axReservedHeight = 0
  document.body.classList.remove('ax-stable')
  $('dock').style.minHeight = ''
  $('feedback').style.maxHeight = ''
}

// Reserve enough height in the floating dock for review controls before the
// first AX capture so review/checking/running never resize or shift the panel.
function reserveAxDock() {
  if (!cfg.desktop || !cfg.axTree || settingsOpen) {
    clearAxDockReservation()
    return
  }
  const dock = $('dock')
  const feedback = $('feedback')
  const review = $('review')
  const status = $('status')
  const why = $('why')
  const dismiss = $('dismiss')
  const resume = $('resume')
  const activity = $('activity')
  const prev = {
    dockMin: dock.style.minHeight,
    fbMax: feedback.style.maxHeight,
    fbHidden: feedback.hidden,
    revHidden: review.hidden,
    dismissHidden: dismiss.hidden,
    resumeHidden: resume.hidden,
    activityHidden: activity.hidden,
    statusText: status.textContent,
    whyText: why.textContent,
  }
  dock.style.minHeight = ''
  feedback.style.maxHeight = ''
  feedback.hidden = false
  review.hidden = false
  dismiss.hidden = true
  resume.hidden = true
  activity.hidden = true
  status.textContent = pick('Review  ·  Click (500, 500)', '请确认  ·  点击 (500, 500)', 'Revisar  ·  Clic (500, 500)')
  why.textContent = t('请检查执行目标和内容。')
  const fbHeight = Math.ceil(feedback.getBoundingClientRect().height)
  const dockHeight = Math.ceil(dock.getBoundingClientRect().height)
  feedback.hidden = prev.fbHidden
  review.hidden = prev.revHidden
  dismiss.hidden = prev.dismissHidden
  resume.hidden = prev.resumeHidden
  activity.hidden = prev.activityHidden
  status.textContent = prev.statusText
  why.textContent = prev.whyText
  axReservedHeight = dockHeight
  document.body.classList.add('ax-stable')
  dock.style.minHeight = dockHeight + 'px'
  feedback.style.maxHeight = fbHeight + 'px'
  if (native) call('layout', dockHeight)
}

function configure(settings) {
  if (!cfg.desktop && settings.desktop) desktopFromLaunch = !$('launch').hidden
  const leaving = cfg.desktop && !settings.desktop
  cfg = settings
  clearVoiceHints()
  clearAxDockReservation()
  document.body.classList.toggle('desktop', cfg.desktop)
  const choice = modeChoice(cfg)
  const model = visionProfile(choice)
  if (native) $('mic').hidden = choice === 'qwen-live'
  $('model').textContent = choice === 'qwen-live' ? 'Qwen Live' : model?.model || t('本地模式')
  $('panelBrain').hidden = !model || model.textOnly
  $('panelBrain').textContent = t(cfg.brain === 'dual' ? '双脑' : '单脑')
  const canPanelPolicy = cfg.desktop && !!model && !model.textOnly && !cfg.guide
  const activePolicy = cfg.askPolicy || (cfg.turbo ? 'turbo' : cfg.autoOrdinary ? 'smart' : 'always')
  $('panelPolicy').hidden = !canPanelPolicy
  if (canPanelPolicy) {
    $('panelPolicy').querySelector('[value=turbo]').disabled = cfg.brain === 'dual'
    $('panelPolicy').value = cfg.brain === 'dual' && activePolicy === 'turbo' ? 'smart' : activePolicy
    $('panelPolicy').dataset.policy = $('panelPolicy').value
    $('panelPolicy').title = askPolicyNote($('panelPolicy').value, { dual: cfg.brain === 'dual' })
  }
  if (native && model && !model.textOnly) localStorage.setItem('brain', cfg.brain || 'single')
  $('model').title = $('model').textContent
  const screenName = displayShortName(caps.displays, cfg.displayId ?? cfg.region?.displayId ?? null)
  $('scope').textContent =
    (cfg.region ? screenName + ' · ' + t('工作区') + ' ' + cfg.region.width + '×' + cfg.region.height : screenName) +
    '  ·  ' +
    $('model').textContent +
    (cfg.axTree ? '  ·  AX' : cfg.localAx ? pick('  ·  Local AX', '  ·  本地 AX', '  ·  AX local') : '') +
    (cfg.dryRun ? pick('  ·  Dry-run', '  ·  预演', '  ·  Previsualización') : '') +
    (cfg.guide ? pick('  ·  Guide only', '  ·  仅标注', '  ·  Solo guía') : '')
  $('scope').title = $('scope').textContent
  $('prompt').value = ''
  $('ink').replaceChildren()
  closeSettings()
  render({ phase: 'idle' })
  refreshLive()
  if (cfg.desktop && cfg.axTree) reserveAxDock()
  launch?.onTrialConfigured?.(cfg)
  const inTrial = Boolean(launch?.isTrialActive?.())
  if (!inTrial && (cfg.desktop || leaving)) launch?.show(leaving && desktopFromLaunch && cfg.mode === 'local', 'desktop')
  if ($('launch').hidden) field.focus({ preventScroll: true })
}

function notice() {
  const desktop = $('target').value === 'desktop'
  const mode = $('mode').value
  const model = visionProfile(mode)
  selectedDisplayId = syncDisplayOptions($('display'), caps.displays, selectedDisplayId)
  const missingDisplay = desktop && selectedDisplayId === ''
  if (missingDisplay) {
    region = null
    revokeScopeConsent($('axTree'), $('askPolicy'), $('prelocate'), $('localAx'))
  }
  $('apply').disabled = $('askPolicy').disabled = missingDisplay
  const screenName = displayShortName(caps.displays, selectedDisplayId)
  const area = desktop
    ? region
      ? en
        ? `the selection on ${screenName}`
        : `${screenName}所选区域`
      : en
        ? `Full ${screenName}`
        : `整个${screenName}`
    : t('练习画布')
  const liveOnly = mode === 'qwen-live'
  if (liveOnly && !desktop) $('apply').disabled = true
  $('quickBox').hidden = !desktop || liveOnly
  $('voiceBox').hidden = !native
  $('micDeviceBox').hidden = !native
  $('voiceTriggerBox').hidden = !native
  $('voiceTriggerMode').value = voiceTriggerMode
  $('pttNote').hidden = !native || voiceTriggerMode !== 'ptt'
  if (!$('pttNote').hidden) {
    $('pttNote').textContent = t(
      '按住麦克风按钮，或聚焦麦克风按钮后按住空格键说话，松开后提交；失焦、按 Esc 或断开麦克风会立即取消且不发送残缺语句。全局快捷键仍保持切换模式。',
    )
  }
  refreshShortcuts()
  refreshSpeechPrefs()
  $('voiceNote').hidden = $('voiceBox').hidden || (caps.voice && voiceState !== 'ready')
  $('ocrBox').hidden = !desktop || mode !== 'local'
  $('displayBox').hidden = !desktop || !Array.isArray(caps.displays)
  $('regionBox').hidden = !desktop || missingDisplay
  $('fullScreen').hidden = !region
  $('regionLabel').textContent = region ? region.width + ' × ' + region.height : pick(`Full ${screenName}`, `整个${screenName}`, `Toda ${screenName}`)
  $('moveTakeoverBox').hidden = !desktop || $('guide').checked
  $('preferences').hidden = mode === 'local' || liveOnly
  $('verifyGoalBox').hidden = !native || !model?.textOnly || !caps.goalVerifier || $('guide').checked
  incrementalOptions(model, desktop)
  $('advancedMode').textContent = $('continuous').checked ? t('语音分步执行') : ''
  const dual = !$('brainBox').hidden && $('brain').value === 'dual'
  const slot = mode === 'vision' ? 'primary' : mode
  const localAxPlatformReady = !!caps.axTree?.supported && desktop
  const canLocalAx = localAxPlatformReady && !missingDisplay
  $('localAxBox').hidden = !localAxPlatformReady
  if (!canLocalAx) $('localAx').checked = false
  $('localAx').disabled = !canLocalAx
  $('localAxNote').textContent = localAxPlatformReady ? localAxDisclosure(caps, { area }) : ''
  const axPlatformReady = !!caps.axTree?.supported && desktop && axSlotSupported(slot, model)
  const canAx = axPlatformReady && !dual && !missingDisplay
  $('axBox').hidden = !axPlatformReady
  if (!canAx) $('axTree').checked = false
  $('axTree').disabled = !canAx
  const axEnabled = canAx && $('axTree').checked
  if (axEnabled) {
    $('prelocate').checked = false
    $('prelocateBox').hidden = true
  }
  const axEndpoint = model
    ? ['deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(mode)
      ? model.endpoint
      : caps.endpoint
    : ''
  $('axNote').textContent = axPlatformReady
    ? axDisclosure(caps, { modelName: model?.model, endpoint: axEndpoint, area, dual })
    : ''
  $('askPolicyBox').hidden = !desktop || !model || $('guide').checked
  const turboOption = $('askPolicy').querySelector('[value=turbo]')
  if (turboOption) turboOption.disabled = dual
  if (dual && $('askPolicy').value === 'turbo') $('askPolicy').value = 'smart'
  const askPolicy = !$('askPolicyBox').hidden ? $('askPolicy').value : 'always'
  const pref = askPolicyPreference()
  $('askPolicyNote').textContent = !$('askPolicyBox').hidden
    ? askPolicyNote(askPolicy, { dual, migrated: pref.migrated && askPolicy === pref.policy })
    : ''
  const parts = []
  const localPlanner = mode === 'chat' && !!model?.local
  if (dual && !$('guide').checked) parts.push(dualDisclosure(mode !== 'valen' && caps.fastDecider, localPlanner))
  if (desktop && $('continuous').checked && !$('guide').checked) parts.push(t('边说边执行，并按当前审批档位核验。'))
  if (!$('askPolicyBox').hidden) parts.push(askPolicyNote(askPolicy, { dual }))
  if (desktop && $('guide').checked) parts.push(t('只在屏幕上标注，不点击或输入。1 秒内双按 Esc 退出。'))
  else if (desktop)
    parts.push(
      $('moveTakeover').checked
        ? en
          ? 'Actual clicks briefly borrow the cursor and may switch the foreground window. Move the mouse to take over. Press Esc twice in one second to exit desktop control.'
          : '将获得鼠标及键盘控制权；实际点击会短暂借用光标并可能切换目标前台窗口。移动鼠标可接管，1 秒内双按 Esc 退出。'
        : en
          ? 'Actual clicks briefly borrow the cursor and may switch the foreground window. Moving the mouse while planning will not interrupt; click, type or press Esc anytime to take over, or press Esc twice in one second to exit.'
          : '实际点击会短暂借用光标并可能切换目标前台窗口。规划期间移动鼠标不中断任务；随时点击、按键或按 Esc 接管，1 秒内双按 Esc 退出。',
    )
  if (model) {
    const endpoint = ['deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(mode)
      ? model.endpoint
      : caps.endpoint
    const recipient =
      mode === 'deepseek'
        ? 'DeepSeek (' + endpoint + ')'
        : mode === 'gemini'
          ? 'Gemini (' + endpoint + ')'
          : mode === 'anthropic'
            ? 'Anthropic (' + endpoint + ')'
            : mode === 'valen'
              ? 'Valen-Decision (' + endpoint + ')'
              : mode === 'codex'
                ? pick('OpenAI (Codex CLI)', 'OpenAI（Codex CLI）', 'OpenAI (Codex CLI)')
                : model.ollamaCloud ? 'Ollama Cloud (' + endpoint + ')' : endpoint
    if (model.textOnly) {
      const data = desktop
        ? en
          ? 'text and positions from local OCR of ' + area + ' (requires Tesseract)'
          : '本机 Tesseract 从' + area + '提取的文字和位置'
        : en
          ? 'canvas controls and text'
          : '练习画布的控件与文字'
      parts.push(
        en
          ? 'Sends ' + data + ', instructions and recent actions to ' + endpoint + '. No images.'
          : '将' + data + '、指令和近期操作发给 ' + endpoint + '。不发送图片。',
      )
    } else if (localPlanner) {
      parts.push(
        en
          ? 'The local endpoint (' +
              recipient +
              ') receives screenshots of ' +
              area +
              ', instructions and recent actions. Speech is transcribed locally. Failures never fall back to cloud services.'
          : '本机服务（' +
              recipient +
              '）接收' +
              area +
              '的截图、指令和近期操作。语音在本机转写。失败时不回退到云端。',
      )
      parts.push(t('请确认该服务在本机推理，服务本身可能转发数据。'))
      if (axEnabled) parts.push(axDisclosure(caps, { modelName: model.model, endpoint: recipient, area }))
    } else {
      parts.push(
        en
          ? 'Each step sends a screenshot of ' +
              area +
              ', instructions and recent actions to ' +
              recipient +
              '. Speech is transcribed locally.'
          : '每轮会向 ' + recipient + ' 发送' + area + '的截图、指令和近期操作。语音在本机转写。',
      )
      if (axEnabled) parts.push(axDisclosure(caps, { modelName: model.model, endpoint: recipient, area }))
    }
    const verifier = !$('verifyGoalBox').hidden && $('verifyGoal').checked ? caps.goalVerifier : null
    if (verifier)
      parts.push(
        en
          ? 'When model verification is needed, ' + verifier.name + ' (' + verifier.endpoint + ') receives your goal and current ' +
            (desktop ? 'OCR text' : 'canvas state') + ' to check completion.'
          : '需要模型核验时，会将任务目标和当前' + (desktop ? 'OCR 文字' : '画布状态') +
            '发给 ' + verifier.name + '（' + verifier.endpoint + '）核对是否完成。',
      )
    if (endpoint?.startsWith('http:') || verifier?.endpoint.startsWith('http:'))
      parts.push(
        en
          ? 'Unencrypted HTTP. Only test non-sensitive data on a trusted network.'
          : '当前使用明文 HTTP，仅在可信网络测试非敏感内容。',
      )
  } else if (liveOnly) {
    parts.push(en
      ? 'Choose Desktop and apply, then connect Qwen in Live and enable screen sharing separately. Desktop input requires approval.'
      : '请选择桌面并应用，再在 Live 中连接千问，单独开启画面共享。桌面输入需要审批。')
  } else if (desktop) {
    parts.push(
      en
        ? 'Local mode works offline. Coordinates run from 0 to 1000. Try “mark 500,500 Center”.'
        : '本地模式不连接模型。坐标范围为 0 到 1000，例如“圈出 500,500 中心”。',
    )
  } else {
    parts.push(
      en
        ? 'Try “Use forest then change title to The Summit”. Local mode works offline.'
        : '可试试“换成松林，然后把标题改成 远山”。本地模式不连接模型。',
    )
  }
  if (mode === 'valen')
    parts.push(
      en
        ? 'No API key required on the default endpoint. Deletions, payments and credential fields always require approval.'
        : '默认免费接口无需 API 密钥。删除、付款或凭据等高风险操作始终需要确认。',
    )
  if (mode === 'codex')
    parts.push(
      en
        ? 'Uses your signed-in Codex account through an isolated read-only local Codex CLI session with no API key required on verified versions.'
        : '通过隔离只读的本机 Codex CLI 使用已登录 Codex 账号，在已验证版本下免填 API 密钥。',
    )
  if (mode === 'deepseek' || mode === 'gemini' || mode === 'anthropic' || (mode === 'chat' && !model?.local))
    parts.push(t('可能产生 API 费用。连接失败时不会切换到其他服务。'))
  if (mode === 'chat' && model?.local)
    parts.push(
      en
        ? 'Runs against your local server with no API key required.'
        : '连接本机本地模型服务，无需 API 密钥。',
    )
  if (!$('ocrBox').hidden && $('localOcr').checked)
    parts.push(
      en
        ? 'Tesseract reads a local screen capture to find one exact text match. Try “circle Save note”.'
        : '用 Tesseract 在本机截屏，按文字精确匹配唯一控件。例如“圈出 Save note”。',
    )
  if (model && desktop && $('quick').checked)
    parts.push(
      en
        ? 'Exact shortcuts such as “scroll down” run locally without a model call.'
        : '“向下滚动”等明确快捷指令由本机执行，不调用模型。',
    )
  if (desktop && region)
    parts.push(
      en
        ? 'Pointer targets stay in the selection. Keyboard input still goes to the focused window.'
        : '仅在选区内定位指针。键盘输入仍由焦点窗口接收。',
    )
  $('notice').textContent = missingDisplay
    ? pick('Select a display to continue.', '请重新选择要共享的屏幕。', 'Selecciona una pantalla para continuar.')
    : parts.join(' ')
  $('apply').textContent =
    model && !model.textOnly
      ? desktop
        ? en
          ? 'Allow screenshots & control'
          : '允许截图并控制'
        : en
          ? 'Allow canvas screenshots'
          : '允许画布截图'
      : t(desktop ? '开启桌面控制' : mode === 'local' ? '应用' : '同意并启用')
  if (desktop && mode === 'local' && $('guide').checked) $('apply').textContent = t('启用桌面标注')
}

function showSettings(desktop = cfg.desktop) {
  launch?.stopCheck()
  if (settingsOpen) return closeSettings()
  if (pttController.isActive()) void pttController.cancel('open-settings')
  settingsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  call('pause')
  if (micOn || $('mic').disabled) call('mic', false)
  clearVoiceHints()
  clearAxDockReservation()
  settingsOpen = true
  $('launch').inert = true
  $('advanced').open = $('launch').hidden && !cfg.desktop
  $('settings').hidden = false
  $('target').value = desktop ? 'desktop' : 'lab'
  region = cfg.region ?? null
  selectedDisplayId = cfg.displayId ?? region?.displayId ?? null
  $('moveTakeover').checked = desktop === cfg.desktop ? cfg.moveTakeover === true : preferredMoveTakeover()
  $('mode').value = modeChoice(cfg)
  const profile = visionProfile($('mode').value)
  const vision = !!profile && !profile.textOnly
  $('brain').value = vision ? cfg.brain || 'single' : preferredBrain()
  $('speed').value = cfg.speed
  $('instructions').value = cfg.instructions ?? ''
  $('guide').checked = cfg.guide
  $('localOcr').checked = !!cfg.localOcr
  $('quick').checked = cfg.quick !== false
  $('modelHelp').hidden = !native || cfg.desktop
  if ($('reopenLaunchBox')) $('reopenLaunchBox').hidden = !native
  $('settings').scrollTop = 0
  const sameDesktop = desktop === cfg.desktop
  const currentPolicy =
    sameDesktop && cfg.askPolicy
      ? cfg.askPolicy
      : sameDesktop && cfg.turbo === true
        ? 'turbo'
        : preferredAskPolicy()
  $('askPolicy').value = currentPolicy
  $('verifyGoal').checked = cfg.verifyGoal === true
  $('incremental').checked = cfg.incremental === true && (vision || desktop === cfg.desktop)
  $('continuous').checked = cfg.continuous === true && vision
  $('localAx').checked = cfg.localAx === true && desktop === cfg.desktop
  $('axTree').checked = cfg.axTree === true && desktop === cfg.desktop
  notice()
  refreshMicDevices()
}
function closeSettings(restoreFocus = false) {
  settingsOpen = false
  setRecordingSlot(null)
  shortcutErrorText = ''
  $('launch').inert = false
  resetProbe()
  $('modelHelp').open = false
  $('liveBox').open = false
  $('apiKey').value = ''
  $('providerKeyDetect').hidden = true
  $('providerKeyDetect').replaceChildren()
  $('connectionError').hidden = true
  $('settings').hidden = true
  if (cfg.desktop && cfg.axTree) reserveAxDock()
  if (restoreFocus && settingsReturnFocus && !settingsReturnFocus.hidden && document.contains(settingsReturnFocus)) {
    settingsReturnFocus.focus({ preventScroll: true })
  }
  settingsReturnFocus = null
}
function submit(value) {
  if (!value.trim()) return
  if (cfg.mode === 'qwen-live' && !liveState.ready) {
    $('panelLive').click()
    return
  }
  retryHint = ''
  field.value = ''
  closeSettings()
  refresh()
  const toLive = liveState.ready && liveState.provider === 'qwen' && liveState.inputMode !== 'microphone'
  call(toLive ? 'liveSubmit' : 'submit', value).catch(report)
}

function clearVoiceHints() {
  if (compactVoice) {
    compactVoice = false
    $('dock').style.minHeight = ''
  }
  $('voiceStage').hidden = true
  $('voiceStage').textContent = ''
  ink($('ink'), { name: 'clearPreview' })
}

function acceptsVoiceHints() {
  return micOn && cfg.incremental === true && !settingsOpen && phase !== 'review' && !studio.active
}

function endListening({ keepRetryHint = false } = {}) {
  endMic()
  micOn = false
  voiceReady = false
  if (!keepRetryHint) retryHint = ''
  clearVoiceHints()
  $('mic').disabled = false
  refresh()
}

async function refreshMicDevices() {
  if (!native) return
  const run = ++micListRun
  const devices = await listMicrophones()
  if (run !== micListRun) return
  const select = $('micDevice')
  const options = [new Option(t('系统默认'), '')]
  devices.forEach((device, index) => {
    options.push(new Option(device.label || `${t('麦克风')} ${index + 1}`, device.deviceId))
  })
  select.replaceChildren(...options)
  select.value = micDeviceId && devices.some((d) => d.deviceId === micDeviceId) ? micDeviceId : ''
}

function openSpeechSetup() {
  if (!settingsOpen) showSettings()
  $('voiceBox').scrollIntoView({ block: 'center' })
  if (!$('downloadVoice').hidden) $('downloadVoice').focus()
}

const pttController = createPttController({
  async onStart(pttId) {
    if (settingsOpen || !$('launch').hidden || !native || studio.active || globalPttState !== 'idle') return false
    if (!caps.voice) {
      if (studio.active) studio.close()
      openSpeechSetup()
      return false
    }
    voiceReady = false
    retryHint = ''
    try {
      const rate = await call('mic', { ptt: true, pttId })
      if (pttController.activeId() !== pttId) return false
      if (!rate || settingsOpen || studio.active) {
        await call('mic', { action: 'cancel', pttId, reason: 'start-aborted' }).catch(() => {})
        return false
      }
      const opened = await openMic(rate, {
        deviceId: micDeviceId,
        onFallback() {
          micDeviceId = ''
          saveMicDeviceId('')
          $('micDevice').value = ''
        },
        onEnded() {
          void pttController.cancel('device-ended')
        },
      })
      if (pttController.activeId() !== pttId) return false
      if (!opened || settingsOpen || studio.active) {
        endMic()
        await call('mic', { action: 'cancel', pttId, reason: 'open-aborted' }).catch(() => {})
        return false
      }
      micOn = true
      refreshMicDevices()
      refresh()
      return true
    } catch (e) {
      if (pttController.activeId() !== pttId) return false
      endMic()
      await call('mic', { action: 'cancel', pttId, reason: 'start-error' }).catch(() => {})
      const message = e.name === 'NotAllowedError' ? '请允许使用麦克风并重试' : e.message
      if (studio.active) studio.status(t(message))
      else report(message)
      return false
    }
  },
  async onCommit(pttId) {
    endMic()
    try {
      await call('mic', { action: 'commit', pttId })
    } catch (e) {
      report(e)
    } finally {
      if (pttController.activeId() === pttId) endListening({ keepRetryHint: true })
    }
  },
  async onCancel(reason, pttId) {
    endListening()
    if (native) {
      await call('mic', { action: 'cancel', pttId, reason }).catch(() => {})
    }
  },
  onStateChange({ state }) {
    pttState = state
    refresh()
  },
})

async function listen() {
  if (settingsOpen || !$('launch').hidden || $('mic').disabled || globalPttState !== 'idle') return
  if (!native) return report('浏览器练习页只接收文字。桌面版支持本地中英语音输入。')
  if (micOn) return call('mic', false)
  if (!caps.voice) {
    if (studio.active) studio.close()
    return openSpeechSetup()
  }
  $('mic').disabled = true
  $('home').disabled = true
  try {
    const inStudio = studio.active
    voiceReady = false
    const rate = await call('mic', inStudio ? 'studio' : true)
    if (settingsOpen || studio.active !== inStudio) return call('mic', false)
    if (
      rate &&
      (await openMic(rate, {
        deviceId: micDeviceId,
        onFallback() {
          micDeviceId = ''
          saveMicDeviceId('')
          $('micDevice').value = ''
        },
      }))
    ) {
      if (settingsOpen || studio.active !== inStudio) {
        endMic()
        return call('mic', false)
      }
      micOn = true
      refreshMicDevices()
      if (inStudio) studio.status(t(voiceReady ? '正在聆听…' : '正在准备语音…'))
      refresh()
    }
  } catch (e) {
    await call('mic', false)
    const message = e.name === 'NotAllowedError' ? '请允许使用麦克风并重试' : e.message
    if (studio.active) studio.status(t(message))
    else report(message)
  } finally {
    $('mic').disabled = false
    refresh()
  }
}

async function reply({ id, op, value }) {
  try {
    let result
    if (op === 'bounds') result = bounds()
    else if (op === 'controls') result = canvasControls()
    else if (op === 'perform') {
      acting = new AbortController()
      await perform(value.action, value, acting.signal)
    }
    native.reply(id, result)
  } catch (e) {
    native.reply(id, { error: e.message })
  }
}

function event(op, data) {
  switch (op) {
    case 'state':
      render(data)
      break
    case 'configured':
      configure(data)
      break
    case 'error':
      if (studio.active) studio.status(t(data))
      else {
        report(data)
        if (!$('launch').hidden) {
          $('launchError').textContent = t(data)
          $('launchError').hidden = false
          $('launchError').scrollIntoView({ block: 'nearest' })
        }
      }
      break
    case 'request':
      reply(data)
      break
    case 'cancel':
      clearVoiceHints()
      acting?.abort()
      cancelLab()
      break
    case 'endMic':
      activeGlobalPttId = null
      launch?.stopCheck()
      endListening({ keepRetryHint: pttState === 'committing' || globalPttState === 'committing' })
      break
    case 'globalPttStart': {
      const pttId = data?.pttId
      const sampleRate = data?.sampleRate
      if (!native || !pttId || !sampleRate) break
      if (settingsOpen || !$('launch').hidden || studio.active) {
        void call('globalPttEvent', { action: 'cancel', pttId, reason: 'screen-unavailable' }).catch(() => {})
        break
      }
      if (pttController.isActive()) void pttController.cancel('global-ptt')
      activeGlobalPttId = pttId
      voiceReady = false
      retryHint = ''
      openMic(sampleRate, {
        deviceId: micDeviceId,
        onFallback() {
          micDeviceId = ''
          saveMicDeviceId('')
          $('micDevice').value = ''
        },
        onEnded() {
          if (activeGlobalPttId === pttId) {
            void call('globalPttEvent', { action: 'mic-lost', pttId, reason: 'mic-lost' }).catch(() => {})
          }
        },
      })
        .then((opened) => {
          if (activeGlobalPttId !== pttId) return
          if (!opened) {
            void call('globalPttEvent', { action: 'mic-error', pttId, reason: 'mic-open-failed' }).catch(() => {})
            return
          }
          micOn = true
          refreshMicDevices()
          refresh()
        })
        .catch((e) => {
          if (activeGlobalPttId !== pttId) return
          activeGlobalPttId = null
          endMic()
          const reason = e?.name === 'NotAllowedError' ? 'mic-permission-denied' : 'mic-error'
          void call('globalPttEvent', { action: 'mic-error', pttId, reason }).catch(() => {})
          report(e?.name === 'NotAllowedError' ? '请允许使用麦克风并重试' : e?.message || '麦克风打开失败')
        })
      break
    }
    case 'globalPttState': {
      globalPttState = data?.state || 'idle'
      if (globalPttState === 'committing') {
        activeGlobalPttId = null
        endMic()
      } else if (globalPttState === 'idle') {
        activeGlobalPttId = null
        endListening({ keepRetryHint: data?.reason === 'committed' })
      }
      refresh()
      break
    }
    case 'globalPttBlocked': {
      const blockedMessages = {
        'voice-pack-missing': '未安装离线语音包，请先在设置中下载中英语音包（文字输入不受影响）',
        'realtime-active': '实时语音通话进行中，已暂停全局按住说话以避免双重收音',
        'wayland-no-key-state': 'Wayland 会话不支持全局松键检测，已自动降级为面板内按住说话或快捷键点按切换',
        'screen-locked': '屏幕已锁定，已取消全局语音输入',
        'key-state-error': '系统键态读取异常，已安全停止全局收音',
        'capture-blocked': '应用已暂停，请先唤出窗口后再使用语音',
      }
      const message = blockedMessages[data?.reason]
      if (message) report(message)
      break
    }
    case 'shortcutsUpdated':
      syncShortcutsPayload(data)
      break
    case 'powerSuspend':
      launch?.stopCheck()
      if (pttController.isActive()) void pttController.cancel('power-suspend')
      globalPttState = 'idle'
      activeGlobalPttId = null
      endListening()
      break
    case 'trayStatus':
      caps.tray = data
      refreshTray()
      launch?.refresh(caps)
      break
    case 'voiceProgress':
      if (voiceState === 'loading') {
        voiceProgress = data
        showVoiceProgress()
      }
      break
    case 'codexProgress':
      launch?.codexProgress(data)
      onSettingsCodexProgress?.(data)
      break
    case 'voiceReady':
      voiceReady = true
      if (studio.active && micOn) studio.status(t('正在聆听…'))
      refresh()
      break
    case 'voiceTest':
      launch?.phraseTranscript(data)
      break
    case 'studioTranscript':
      if (studio.active && micOn) {
        if (data.final) studio.submit(data.text)
        else studio.status(data.text)
      }
      break
    case 'transcript':
      if (data.final) clearVoiceHints()
      if (micOn || data.ptt) {
        retryHint = data.final && data.hint && data.text ? t(data.text) : ''
        if (data.final) refresh()
        else field.placeholder = data.text
      }
      break
    case 'voiceStage': {
      if (compactVoice && !['following', 'revising', 'checking'].includes(data)) {
        $('voiceStage').textContent = t('正在规划…')
        break
      }
      const stage = {
        preparing: '正在定位…',
        located: '已找到目标',
        planning: '正在规划…',
        following: '等待后半句',
        revising: '已更新指令',
        checking: '核对结果',
      }[data]
      $('voiceStage').hidden = !acceptsVoiceHints() || !!field.value || !stage
      $('voiceStage').textContent = t(stage) || ''
      break
    }
    case 'voicePreview': {
      const layer = $('ink')
      if (data?.name === 'clearPreview') ink(layer, data)
      else if (!cfg.desktop && acceptsVoiceHints() && data?.name === 'mark' && data.preview === true) {
        ink(layer, { name: 'clearPreview' })
        // ink evicts the oldest annotation at capacity. A preview must never do that.
        if (layer.childElementCount < 32) ink(layer, data)
      }
      break
    }
    case 'voiceToggle':
      if (globalPttState === 'starting' || globalPttState === 'holding') {
        void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'voice-hotkey' }).catch(() => {})
        break
      }
      if (pttController.isActive()) return pttController.cancel('voice-hotkey')
      if (data?.fromTray && !$('launch').hidden && !cfg.desktop && !settingsOpen) $('launchPractice').click()
      if (native && $('launch').hidden && !$('mic').disabled) {
        if (settingsOpen) closeSettings()
        listen()
      }
      break
    case 'ttsState':
      if (data && typeof data === 'object') {
        ttsState = { ...ttsState, ...data }
        refreshSpeechPrefs()
        refresh()
      }
      break
    case 'updateStatus':
      refreshUpdate(data)
      break
    case 'liveState':
      liveState = data || { state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false }
      if (!liveState.ready) {
        blockedAudioTurn = ''
        liveAudio.stop()
      } else if (blockedAudioTurn && `${liveState.sessionId || ''}:${liveState.turnId || ''}` !== blockedAudioTurn) {
        blockedAudioTurn = ''
      }
      refreshLive()
      break
    case 'liveAudioChunk':
      if (
        liveState.ready &&
        data &&
        data.sessionId === liveState.sessionId &&
        data.turnId === liveState.turnId &&
        `${data.sessionId || ''}:${data.turnId || ''}` !== blockedAudioTurn
      ) {
        liveAudio.enqueue(data)
      }
      break
    case 'liveAudioStop':
      if (liveState.sessionId && liveState.turnId) {
        blockedAudioTurn = `${liveState.sessionId}:${liveState.turnId}`
      }
      liveAudio.stop()
      break
    case 'liveTranscript':
      if (liveState.ready && data?.text && phase !== 'review') {
        const prefix = data.role === 'user' ? pick('Live you · ', '实时语音 · ', 'Live tú · ') : 'Live · '
        $('feedback').hidden = false
        $('feedback').dataset.phase = phase === 'idle' ? 'done' : phase
        $('status').textContent = prefix + data.text
      }
      break
    case 'displays':
      caps.displays = Array.isArray(data) ? data : []
      refreshLive()
      if (settingsOpen) notice()
      launch?.refresh(caps)
      break
  }
}

localize()
icons()
const studio = installStudio({
  onChange() {
    if (native && ttsState.speaking) call('stopTts').catch(() => {})
    if (micOn || $('mic').disabled) {
      endListening()
      if (native) call('mic', false).catch(report)
    }
  },
})
$('studioMic').onclick = listen
$('studioExport').onclick = () => {
  if (studio.active) downloadPoster(studio.poster)
}
if (native) {
  document.body.classList.add('native', 'starting')
  document.querySelector('.traffic').hidden = false
  native.listen(event)
  caps = await call('boot', lang)
  speechWarmup = caps.speechWarmup !== false && !caps.speechWarmupDisabledByEnv
  if (caps.tts) ttsState = { ...ttsState, ...caps.tts }
  const savedTts = localStorage.getItem('ttsEnabled') === 'on'
  const savedHeadphones = localStorage.getItem('ttsHeadphones') === 'on'
  const savedWarmupOff = localStorage.getItem('speechWarmup') === 'off'
  if (savedTts || savedHeadphones || savedWarmupOff) {
    speechWarmup = !savedWarmupOff && !caps.speechWarmupDisabledByEnv
    const synced = await call('setSpeechPrefs', {
      speechWarmup,
      ttsEnabled: savedTts,
      ttsHeadphones: savedHeadphones,
      language: lang,
    })
    if (synced?.tts) ttsState = { ...ttsState, ...synced.tts }
    if (typeof synced?.speechWarmup === 'boolean') speechWarmup = synced.speechWarmup
  }
  updateState = caps.updater || null
  mcpBridgeState = caps.mcpBridge || null
  refreshHelpHints()
  refreshShortcuts()
  new ResizeObserver(() => {
    if (cfg.desktop && $('launch').hidden) {
      const h = axReservedHeight && !settingsOpen ? Math.max(axReservedHeight, $('dock').offsetHeight) : $('dock').offsetHeight
      call('layout', h)
    }
  }).observe($('dock'))
  new ResizeObserver(() => {
    if (document.body.classList.contains('standby') || document.body.classList.contains('trial-floating'))
      call('layout', document.querySelector('.launchPane').offsetHeight + document.querySelector('header').offsetHeight + 2)
  }).observe(document.querySelector('.launchContent'))
} else {
  $('computer').hidden = true
  $('mic').hidden = true
  $('target').disabled = true
}
document.addEventListener('keydown', (e) => {
  if (recordingShortcutSlot) return
  if (e.key === 'Escape' && globalPttState !== 'idle') {
    e.preventDefault()
    void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'escape' }).catch(() => {})
    return
  }
  if (e.key === 'Escape' && pttController.isActive()) {
    e.preventDefault()
    void pttController.cancel('escape')
    return
  }
  if (
    e.key === 'Escape' &&
    !settingsOpen &&
    !$('launch').hidden &&
    launch?.isTrialActive?.() &&
    cfg.desktop
  ) {
    e.preventDefault()
    void launch.stopTrial()
    return
  }
  if (
    e.key === 'Escape' &&
    !settingsOpen &&
    !$('launch').hidden &&
    !document.body.classList.contains('standby') &&
    !$('launchBack').hidden
  ) {
    e.preventDefault()
    $('launchBack').click()
    return
  }
  if (native && ttsState.speaking && !e.repeat && !e.isComposing) {
    if (e.key === 'Escape') {
      call('stopTts').catch(() => {})
    } else if (document.activeElement === field && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
      call('stopTts').catch(() => {})
    }
  }
  // Let the Moon Beat dialog handle its own Escape, Return and mic controls.
  if (
    (!$('launch').hidden && !settingsOpen) ||
    e.defaultPrevented ||
    e.repeat ||
    e.isComposing ||
    studio.active
  )
    return
  const inPrompt = document.activeElement === field || document.activeElement === document.body
  const primary = caps.platform === 'darwin' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  if (native && primary && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
    if (settingsOpen || (!inPrompt && document.activeElement !== $('mic')) || $('mic').disabled) return
    e.preventDefault()
    const wasMic = micOn
    listen()
    if (wasMic) field.focus({ preventScroll: true })
    return
  }
  if (e.key === 'Escape') {
    if (settingsOpen) {
      e.preventDefault()
      closeSettings(true)
      return
    }
    // The desktop driver owns the emergency stop, even while the panel has focus.
    if (cfg.desktop) return
    e.preventDefault()
    if (document.activeElement === field && field.value.length) {
      field.value = ''
      refresh()
    } else call('escape').catch(report)
    return
  }
  if (
    e.key === 'Enter' &&
    !e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !settingsOpen &&
    !field.value.trim() &&
    inPrompt
  ) {
    if (phase === 'paused') {
      e.preventDefault()
      call('resume').catch(report)
    } else if (phase === 'review' && reviewId != null && document.activeElement === field) {
      e.preventDefault()
      call('review', { id: reviewId, accept: true }).catch(report)
    }
  }
})

function resetProbe() {
  probeVersion++
  $('testResult').hidden = true
  $('testResult').textContent = ''
}

function refreshSpeechPrefs() {
  $('speechWarmupBox').hidden = !native || !caps.voice
  $('speechWarmup').disabled = !!caps.speechWarmupDisabledByEnv
  $('speechWarmup').checked = !!speechWarmup && !caps.speechWarmupDisabledByEnv
  $('ttsSection').hidden = !native
  $('ttsEnabled').checked = !!ttsState.enabled
  $('ttsHeadphonesBox').hidden = !native || !ttsState.enabled
  $('ttsHeadphones').checked = !!ttsState.headphones
  const note = $('ttsNote')
  if (ttsState.available === false && ttsState.enabled) {
    note.textContent = t(
      '未检测到可用的本机离线语音引擎或音色，已退回仅显示屏幕文字。可在“环境与权限自检”中查看说明。',
    )
  } else if (ttsState.enabled && ttsState.headphones) {
    note.textContent = t('耳机模式已启用：播报期间开口说话、按 Esc 或点击按钮均可立即打断，并过滤残留回声。')
  } else if (ttsState.enabled) {
    note.textContent = t(
      '外放防回声已启用：播报期间暂缓收音，避免自激或误触发指令。按 Esc 或点击停止播报可立即打断；佩戴耳机可开启耳机模式。',
    )
  } else {
    note.textContent = t('默认关闭。开启后用本机离线音色播报固定的完成、中断和确认提示，不朗读具体内容。')
  }
}

function showVoiceProgress() {
  $('launchVoiceState').textContent = $('voiceNote').textContent = voiceProgress
    ? t('已下载') + ' ' + voiceProgress
    : t('正在后台下载语音包…')
}

function refreshVoice() {
  launch?.refresh(caps, voiceState)
  const busy = voiceState === 'loading' || voiceState === 'importing'
  const failed = voiceState === 'failed' || voiceState === 'importFailed'
  $('voiceLabel').textContent = caps.voice
    ? pick('Offline speech · Ready', '离线语音 · 已就绪', 'Voz sin conexión · Lista')
    : t('离线语音')
  $('downloadVoice').hidden = $('importVoice').hidden = caps.voice || !caps.canInstallVoice
  $('downloadVoice').disabled = $('importVoice').disabled = busy
  $('downloadVoice').textContent = t(voiceState === 'loading' ? '正在下载…' : voiceState === 'failed' ? '重新下载' : '下载语音包')
  const note = $('voiceNote')
  note.dataset.error = failed ? 'yes' : 'no'
  note.hidden = $('voiceBox').hidden || (caps.voice && voiceState !== 'ready')
  if (caps.voice) note.textContent = t('关闭设置，点击麦克风开始说话。再次点击波形可停止收音。')
  else if (voiceState === 'importing') note.textContent = t('正在校验并导入离线语音包…')
  else if (voiceState === 'loading') showVoiceProgress()
  else if (failed)
    $('launchVoiceState').textContent = note.textContent = t(voiceError || (voiceState === 'importFailed' ? '导入失败' : '下载失败，请检查网络或镜像后重试'))
  else if (!caps.canInstallVoice) note.textContent = t('请检查语音包路径')
  else
    note.textContent = pick(
      'Download 134 MB from GitHub or import a local .tar.bz2 archive to recognize Mandarin and English locally. Typing works without it.',
      '从 GitHub 下载 134 MB，或导入本地 .tar.bz2 离线归档，在本机识别中文和英语。只打字可跳过。',
      'Descarga 134 MB desde GitHub o importa un archivo local .tar.bz2 para voz sin conexión (chino e inglés). Puedes omitirlo si prefieres escribir.',
    )
}

function refreshModels() {
  const primary = $('mode').querySelector('[value=vision]')
  $('mode').querySelector('[value=alternate]')?.remove()
  primary.disabled = !caps.vision
  if (!native) return
  const qwenOption = $('mode').querySelector('[value="qwen-live"]')
  qwenOption.disabled = qwenOption.hidden = !caps.qwenLive
  const label = (profile) => (profile.textOnly ? 'OCR · ' : pick('Vision · ', '视觉 · ', 'Visión · ')) + profile.model
  primary.textContent = caps.vision ? label(caps) : t('视觉模型')
  if (caps.vision && caps.alternate) primary.after(new Option(label(caps.alternate), 'alternate'))
  for (const provider of ['valen', 'gemini', 'anthropic', 'chat', 'deepseek', 'codex']) {
    const option = $('mode').querySelector('[value=' + provider + ']')
    option.hidden = option.disabled = !caps[provider]
    if (caps[provider])
      option.textContent =
        provider === 'valen'
          ? 'Valen · ' +
            caps.valen.model +
            (caps.valen.endpoint === 'https://api.valen-team.workers.dev'
              ? pick(' (Free)', '（免费）', ' (Gratis)')
              : '')
          : provider === 'gemini'
            ? 'Gemini · ' + caps.gemini.model
            : provider === 'anthropic'
              ? 'Claude · ' + caps.anthropic.model
              : provider === 'chat'
                ? (caps.chat.local ? pick('Local · ', '本地 · ', 'Local · ') : 'Chat · ') + caps.chat.model
                : provider === 'codex'
                  ? caps.codex.model && caps.codex.model !== 'codex' ? 'Codex · ' + caps.codex.model : 'Codex'
                : t('DeepSeek 视觉') + ' · ' + caps.deepseek.model
  }
  const { source, canPersist, unreadable } = caps.connection
  $('unlockConnection').hidden = source !== 'locked'
  $('modelStatus').textContent =
    source === 'locked'
      ? en
        ? 'Locked'
        : '已锁定'
      : unreadable
        ? en
          ? 'Key unavailable'
          : '密钥不可用'
        : source === 'saved'
          ? en
            ? 'Encrypted'
            : '已加密'
          : source === 'session'
            ? en
              ? 'This session'
              : '仅本次'
            : caps.vision || caps.deepseek || caps.gemini || caps.anthropic || caps.chat || caps.codex
              ? en
                ? 'From environment'
                : '来自环境配置'
              : en
                ? 'Optional'
                : '可选'
  $('persist').checked = false
  $('persist').disabled = !canPersist
  $('clearConnection').hidden = source === 'default' && !unreadable
  $('clearConnection').textContent = source === 'session' ? t('清除临时连接') : t('删除已保存连接')
  $('modelSetup').textContent = canPersist
    ? en
      ? 'Only remembering a connection replaces the saved one. Clearing a temporary connection restores the previous settings.'
      : '仅勾选记住连接时才会替换已保存的连接。清除临时连接会恢复之前的设置。'
    : en
      ? 'Secure storage is unavailable. Temporary connections last until you quit and preserve any saved connection.'
      : '系统加密存储不可用，临时连接仅本次有效，保留已保存的连接。'
  if (caps.platform === 'darwin')
    $('modelSetup').textContent += en
      ? ' Saving or unlocking may ask for Keychain access.'
      : '保存或解锁时，系统可能会请求访问钥匙串。'
  refreshVoice()
  refreshLive()
  refreshUpdate()
  refreshTray()
  refreshMcpBridge(caps.mcpBridge ?? mcpBridgeState)
}

function refreshMcpBridge(next = mcpBridgeState, errorMessage = '') {
  mcpBridgeState = next
  if (caps && typeof caps === 'object') caps.mcpBridge = next
  const box = $('mcpBridgeBox')
  const toggle = $('mcpBridge')
  const note = $('mcpBridgeNote')
  if (!box || !toggle || !note) return
  if (!native || !next) {
    box.hidden = true
    return
  }
  box.hidden = false
  toggle.checked = Boolean(next.enabled)
  toggle.disabled = mcpBridgeBusy || next.mode === 'env'
  if (errorMessage) {
    note.dataset.error = 'yes'
    note.textContent = t(errorMessage)
    return
  }
  note.dataset.error = 'no'
  if (next.mode === 'env') {
    note.textContent = en
      ? `MCP bridge is active via environment variables (127.0.0.1:${next.port}), taking priority over auto-discovery.`
      : `已通过环境变量启用 MCP 桥接（127.0.0.1:${next.port}），优先于自动发现文件。`
  } else if (next.enabled) {
    note.textContent = en
      ? `Local auto-discovery is on (127.0.0.1:${next.port}). Other local processes under the same OS account may read this discovery file; turning this off or quitting revokes the token immediately.`
      : `已开启本机自动发现（127.0.0.1:${next.port}）。同一操作系统账号下的本机进程可能读取该发现信息；关闭开关或退出应用会立即撤销令牌。`
  } else {
    note.textContent = en
      ? 'Off by default. Writes a loopback port and fresh random token to your private user directory for local coding agents. Other local processes under the same OS account may read this file. MCP never expands your shared area and still obeys Guide-only mode and approvals.'
      : '默认关闭。开启后会在当前用户私有目录写入本地端口与随机令牌，供本机编码助手连接。同一操作系统账号下的本机进程可能读取该发现信息。接入 MCP 不会扩大当前共享选区，执行动作仍受仅标注模式与确认门控限制。'
  }
}

function refreshLive() {
  const box = $('liveBox')
  const pill = $('panelLive')
  if (!native) {
    box.hidden = pill.hidden = true
    return
  }
  box.hidden = false
  const connected = liveState.ready === true
  const connecting = liveState.state === 'connecting'
  const provider = $('liveProvider')
  const input = $('liveInput')
  const locked = liveBusy || connected || connecting
  const qwenOnly = cfg.mode === 'qwen-live'
  provider.options[1].disabled = !caps.qwenLive
  provider.disabled = locked || qwenOnly
  input.disabled = locked
  if (!locked && (qwenOnly || !provider.dataset.initialized)) {
    provider.value = qwenOnly || (caps.qwenLive && (!caps.geminiLive || caps.qwenLive.preferred)) ? 'qwen' : 'gemini'
    if (caps.qwenLive || caps.geminiLive) provider.dataset.initialized = 'yes'
  }
  const qwen = provider.value === 'qwen'
  const info = (qwen ? caps.qwenLive : caps.geminiLive) || { configured: false }
  $('liveProviderLabel').textContent = en ? 'Live model' : '实时模型'
  $('liveInputLabel').textContent = en ? 'Input' : '指令来源'
  $('liveInputRow').hidden = !qwen
  if (qwen && !input.options.length) {
    const labels = en ? { text: 'Text', synthetic: 'Simulated voice', microphone: 'Microphone' }
      : { text: '文字', synthetic: '模拟语音', microphone: '麦克风' }
    for (const mode of info.modes || []) input.add(new Option(labels[mode], mode))
    input.value = info.inputMode
  }
  const typed = qwen && input.value !== 'microphone'
  pill.title = en ? 'Live session' : '实时会话'
  const source = qwen ? input.selectedOptions[0]?.textContent : en ? 'microphone' : '麦克风'
  const name = qwen ? 'Qwen Live' : 'Gemini Live'
  const sharing = connected && liveState.screenSharing === true
  const speaking = connected && liveState.speaking === true
  const displayId = cfg.displayId ?? cfg.region?.displayId
  const missing = displayId != null && !caps.displays?.some((d) => String(d.id) === String(displayId))
  const screen = missing ? pick('Display unavailable', '屏幕不可用', 'Pantalla no disponible') : displayShortName(caps.displays, displayId)
  const area = !cfg.desktop ? t('桌面选区') : cfg.region
    ? screen + ' · ' + t('工作区') + ' ' + cfg.region.width + '×' + cfg.region.height
    : screen
  const recipient = qwen ? 'Alibaba Cloud' : 'Google Gemini'
  $('liveDisclosure').textContent = !info.configured ? '' : en
    ? `Starting sends ${source} and tool results to ${recipient} (${info.model}, ${info.endpoint}). API charges may apply. Sharing ${area} is separate and required for desktop input.`
    : `连接后，${source}输入和操作结果会发送到${qwen ? '阿里云百炼' : 'Google Gemini'}（${info.model}，${info.endpoint}），可能产生费用。单独开启共享后才会发送${area}画面并允许受控桌面操作。`
  const status = sharing ? t('已连接 · 画面共享') : connected ? (en ? 'Connected' : '已连接') : connecting ? t('连接中…') : t('未开启')
  $('liveBadge').textContent = status
  $('liveStatus').textContent = name + ' · ' + status
  const toggle = $('liveVoiceToggle')
  toggle.textContent = connected || connecting ? (en ? 'Disconnect' : '断开连接') : (en ? 'Connect' : '连接')
  toggle.disabled = liveBusy || (!connected && !connecting && !info.configured)
  $('liveInterrupt').hidden = !speaking && !(connected && qwen)
  $('liveInterrupt').textContent = en ? 'Interrupt' : '中断'
  const screenToggle = $('liveScreenToggle')
  const canShareScreen = !missing && cfg.desktop && (cfg.mode === 'vision' || qwenOnly || cfg.guide)
  screenToggle.checked = sharing
  screenToggle.disabled = liveBusy || !connected || (!sharing && !canShareScreen)
  const note = $('liveNote')
  if (!info.configured) {
    note.textContent = t('请先配置 Gemini API 密钥，再开启 Gemini Live。')
  } else if (!connected || !cfg.desktop) {
    note.textContent = en ? 'Apply the desktop settings first, then connect and enable screen sharing.' : '如需操作电脑，先应用桌面设置，再连接并开启画面共享。'
  } else if (missing) {
    note.textContent = pick('Select the display again before sharing.', '请重新选择屏幕后再共享。', 'Vuelve a elegir la pantalla antes de compartir.')
  } else if (!canShareScreen) {
    note.textContent = t('纯本地模式下禁止开启云端画面共享，请切换到视觉模式或开启仅标注模式。')
  } else {
    note.textContent = sharing
      ? (en ? 'Sharing the selected area. Esc interrupts actions.' : '正在共享选区，动作需核验。按 Esc 可中断。')
      : (en ? 'No screen sharing. Desktop input is disabled.' : '未共享画面，不能操作桌面。')
  }
  if (connected && typed) note.textContent += en ? ' Close settings without applying again, then use the command box.' : ' 直接关闭设置后在主输入框下达指令，重新应用设置会断开连接。'
  pill.hidden = !connected && !qwenOnly
  if (!connected) pill.textContent = en ? 'Connect Live' : '连接 Live'
  else if (speaking) pill.textContent = t('Live · 播报中')
  else if (sharing) pill.textContent = t('Live · 画面')
  else pill.textContent = 'Live · ' + source
  pill.dataset.speaking = String(speaking)
}

function refreshTray() {
  const box = $('residentBox')
  if (!box) return
  const tray = caps.tray
  if (!native || !tray) {
    box.hidden = true
    return
  }
  box.hidden = false
  $('trayEnabled').checked = tray.trayEnabled === true
  $('openAtLoginRow').hidden = !tray.openAtLoginSupported
  $('openAtLogin').checked = tray.openAtLoginSupported && tray.openAtLogin === true
  $('listenOnReveal').checked = tray.listenOnReveal === true
  $('traySummary').textContent = t(tray.trayEnabled ? '托盘常驻' : '关窗即退出')
  $('trayNote').textContent = t(
    '默认关闭。开启常驻后，隐藏到托盘前会立即停止麦克风、屏幕采集、活动任务与 MCP 桌面访问；再次唤出需重新授权桌面共享，不会恢复未完成操作。关闭此项即恢复关窗退出。',
  )
  if (tray.loginSyncError) $('trayNote').textContent = t(tray.loginSyncError)
  const hotkeyStatus = $('hotkeyStatus')
  const conflicts = caps.shortcutConflicts
  const conflictParts = []
  if (conflicts?.toggle) conflictParts.push(t('切换快捷键冲突'))
  if (conflicts?.voice) conflictParts.push(t('语音快捷键冲突'))
  if (conflicts?.globalPtt) conflictParts.push(t('全局按住说话快捷键冲突'))
  if (conflicts?.emergencyStop) conflictParts.push(t('紧急停止快捷键冲突'))
  if (conflictParts.length) {
    hotkeyStatus.hidden = false
    hotkeyStatus.dataset.error = 'yes'
    hotkeyStatus.textContent = conflictParts.join(' · ') + ' — ' + t('全局快捷键存在冲突，请使用面板或托盘操作。')
  } else {
    hotkeyStatus.hidden = true
    hotkeyStatus.dataset.error = 'no'
    hotkeyStatus.textContent = ''
  }
}

function currentShortcutsState() {
  const platform = caps.platform || 'darwin'
  const fallback = defaultShortcuts(platform)
  const raw = caps.shortcuts && typeof caps.shortcuts === 'object' ? caps.shortcuts : null
  const wayland = Boolean(caps.linuxSession?.wayland || caps.globalPtt?.reason === 'wayland-no-key-state')
  const globalPttSupported = caps.globalPtt ? caps.globalPtt.supported === true : !wayland
  return {
    platform,
    globalPttEnabled: globalPttSupported && raw?.globalPttEnabled === true,
    values: { ...fallback, ...(raw?.values || {}) },
    defaults: { ...fallback, ...(raw?.defaults || {}) },
    registered: { ...(raw?.registered || {}) },
    conflicts: { ...(raw?.conflicts || {}) },
    globalPttSupported,
    globalPttDegraded: caps.globalPtt?.degraded === true || wayland,
    globalPttReason: caps.globalPtt?.reason || (wayland ? 'wayland-no-key-state' : 'ready'),
    controlNumbersSupported: caps.controlNumbers === true || raw?.controlNumbersSupported === true,
    saveError: raw?.saveError || '',
  }
}

function syncShortcutsPayload(payload) {
  if (!payload || typeof payload !== 'object') return
  const nextShortcuts = payload.status || payload.shortcuts
  if (nextShortcuts) caps.shortcuts = nextShortcuts
  if (payload.globalPtt) caps.globalPtt = payload.globalPtt
  if (typeof payload.hotkey === 'string') caps.hotkey = payload.hotkey
  if (typeof payload.voiceHotkey === 'string') caps.voiceHotkey = payload.voiceHotkey
  if (payload.shortcutConflicts) caps.shortcutConflicts = payload.shortcutConflicts
  refreshShortcuts()
  refreshTray()
  refreshHelpHints()
  refresh()
}

function setRecordingSlot(slot) {
  const next = slot || null
  const wasActive = Boolean(recordingShortcutSlot)
  const nowActive = Boolean(next)
  recordingShortcutSlot = next
  if (native && wasActive !== nowActive) {
    void call('setShortcutRecording', nowActive).catch(() => {})
  }
}

function refreshHelpHints() {
  if (!native) return
  const platform = caps.platform || 'darwin'
  const formatKey = (key) => formatAccelerator(key, platform) || key.replaceAll('+', ' + ')
  const st = currentShortcutsState()
  const hints = []
  if (caps.hotkey) hints.push(formatKey(caps.hotkey) + (en ? ' to toggle' : ' 唤出/收起'))
  if (st.globalPttEnabled && st.registered.globalPtt) {
    hints.push(formatKey(st.registered.globalPtt) + (en ? ' global PTT' : ' 全局按住说话'))
  }
  if (caps.voiceHotkey) {
    hints.push(formatKey(caps.voiceHotkey) + (en ? ' to speak' : ' 一键语音'))
  }
  hints.push(en ? 'Double Esc to exit' : '双按 Esc 退出')
  $('help').textContent = hints.join('   ·   ')
}

function refreshShortcuts() {
  const section = $('shortcutsSection')
  if (!section) return
  if (!native) {
    section.hidden = true
    return
  }
  section.hidden = false
  const st = currentShortcutsState()
  const toggle = $('globalPttEnabled')
  toggle.checked = st.globalPttEnabled
  toggle.disabled = !st.globalPttSupported
  const note = $('globalPttNote')
  if (st.globalPttSupported) {
    note.textContent = t(
      '按住全局快捷键即可在不切换当前窗口的情况下说话，松开后提交一次；按 Esc、锁屏、休眠或超过 60 秒会自动取消收音。',
    )
  } else if (st.globalPttReason === 'wayland-no-key-state') {
    note.textContent = t(
      'Wayland 会话不向后台应用提供可靠的全局松键状态，已自动降级：请使用面板内按住说话或快捷键点按切换收音，悬浮栏会实时显示收音状态。',
    )
  } else {
    note.textContent = t('当前环境不支持全局松键检测，请使用面板内按住说话或快捷键点按切换收音。')
  }
  $('shortcutRowControlNumbers').hidden = !st.controlNumbersSupported

  const slotButtons = [
    ['globalPtt', $('recordGlobalPtt')],
    ['voiceToggle', $('recordVoiceToggle')],
    ['emergencyStop', $('recordEmergencyStop')],
    ['controlNumbers', $('recordControlNumbers')],
  ]
  for (const [slot, btn] of slotButtons) {
    if (!btn) continue
    const recording = recordingShortcutSlot === slot
    btn.dataset.recording = recording ? 'yes' : 'no'
    btn.dataset.conflict = st.conflicts[slot] ? 'yes' : 'no'
    const accelerator = st.registered[slot] || st.values[slot]
    btn.dataset.accelerator = accelerator || ''
    btn.textContent = recording ? t('请按下组合键…') : formatAccelerator(accelerator, st.platform) || '—'
  }

  const errEl = $('shortcutError')
  const msg = shortcutErrorText || (st.saveError ? t(st.saveError) : '')
  errEl.hidden = !msg
  errEl.textContent = msg
}

function refreshUpdate(next = updateState) {
  updateState = next
  const box = $('updateBox')
  const autoBox = $('autoUpdateBox')
  const note = $('updateNote')
  const badge = $('updateBadge')
  if (!native || !next) {
    box.hidden = autoBox.hidden = note.hidden = badge.hidden = true
    return
  }
  box.hidden = autoBox.hidden = false
  $('autoUpdate').checked = next.autoCheck !== false
  $('updateLabel').textContent = pick('Updates · v', '软件更新 · v', 'Actualizaciones · v') + next.currentVersion
  const busy = next.phase === 'checking' || next.phase === 'downloading'
  $('checkUpdate').disabled = busy
  $('checkUpdate').textContent = t(next.phase === 'checking' ? '正在检查…' : '检查更新')
  const actionable = next.phase === 'ready' || next.phase === 'available'
  $('applyUpdate').hidden = !actionable
  $('applyUpdate').textContent = t(next.phase === 'ready' ? '重启并更新' : '查看新版本')
  badge.hidden = !actionable || cfg.desktop
  badge.textContent =
    next.phase === 'ready'
      ? pick('Update v', '更新 v', 'Actualizar v') + next.latestVersion
      : pick('New v', '新版本 v', 'Nueva v') + next.latestVersion
  note.dataset.error = next.phase === 'error' ? 'yes' : 'no'
  if (next.phase === 'downloading') {
    const pct = Number.isFinite(next.progress) ? ` (${next.progress}%)` : ''
    note.textContent = pick(
      `Downloading v${next.latestVersion} and verifying SHA-256…`,
      `正在下载并校验 v${next.latestVersion}…`,
      `Descargando v${next.latestVersion} y verificando SHA-256…`,
    ) + pct
    note.hidden = false
  } else if (next.phase === 'ready') {
    note.textContent = pick(
      `v${next.latestVersion} verified and ready. Restart to finish updating.`,
      `v${next.latestVersion} 已校验就绪，点击「重启并更新」完成安装。`,
      `v${next.latestVersion} verificada y lista. Reinicia para completar la actualización.`,
    )
    note.hidden = false
  } else if (next.phase === 'available') {
    note.textContent = pick(
      `v${next.latestVersion} is available on GitHub Releases.`,
      `发现新版本 v${next.latestVersion}，可前往发布页下载更新。`,
      `v${next.latestVersion} disponible en GitHub Releases.`,
    )
    note.hidden = false
  } else if (next.phase === 'up-to-date') {
    note.textContent = t('当前已是最新版本')
    note.hidden = false
  } else if (next.phase === 'error') {
    note.textContent = t(next.error || '检查或下载更新失败，请稍后重试')
    note.hidden = false
  } else {
    note.hidden = true
  }
}
if (native) {
  launch = createLaunch({
    call,
    micDevice: () => micDeviceId,
    getCfg: () => cfg,
    closeSettings,
    connected(next) {
      caps = next
      refreshModels()
    },
    settings(slot, brain, provider) {
      if (settingsOpen) return closeSettings()
      showSettings(true)
      if (!$('launchAudio').hidden && !caps.voice && voiceState !== 'idle') {
        openSpeechSetup()
        return
      }
      $('brain').value = brain
      if (slot) {
        $('mode').value = slot === 'primary' ? 'vision' : slot
        changeRoute()
        $('brain').focus()
      } else {
        $('modelHelp').open = true
        if (provider) {
          $('provider').value = provider
          $('provider').onchange()
          const targetId =
            { deepseek: 'apiKey', gemini: 'apiKey', anthropic: 'apiKey', openrouter: 'apiKey', nvidia: 'apiKey', openai: 'openaiModel', ollama: 'baseUrl', lmstudio: 'baseUrl', proxy: 'baseUrl', codex: 'modelId' }[
              provider
            ] || 'provider'
          $(targetId).focus()
        } else {
          $('provider').focus()
        }
      }
    },
    practice(demo) {
      // The first local command can arrive before ResizeObserver delivers the new layout.
      const points = anchors()
      if (points) call('anchors', points).catch(report)
      field.focus({ preventScroll: true })
      if (demo) $('runDemo').click()
    },
  })
  $('home').onclick = async () => {
    if (settingsOpen) closeSettings()
    if (native && ttsState.speaking) call('stopTts').catch(() => {})
    if (cfg.mode !== 'local' || cfg.guide || cfg.dryRun) await call('configure', { ...defaults })
    launch.show(true)
  }
  if ($('reopenLaunch')) {
    $('reopenLaunch').onclick = async () => {
      closeSettings()
      if (native && ttsState.speaking) call('stopTts').catch(() => {})
      if (launch?.isTrialActive?.()) {
        await launch.endTrial({ exitDesktop: true, notify: false })
      } else if (cfg.desktop || cfg.mode !== 'local' || cfg.guide || cfg.dryRun) {
        await call('configure', { ...defaults }).catch(report)
      }
      launch.show(true, 'welcome')
    }
  }
}
export { openKeylessTrial }
refreshModels()
if (native) {
  launch.show(!caps.settings.desktop, caps.standby ? 'compact' : 'welcome')
  if (caps.settings.mode !== 'local' || caps.settings.desktop) configure(caps.settings)
  $('openaiModel').prepend(
    ...OPENAI_MODELS.map((id) => new Option(id === DEFAULT_OPENAI_MODEL ? id + ' · ' + t('推荐') : id, id)),
  )
  function showModelInput() {
    const openai = $('provider').value === 'openai'
    const preset = openai && !!$('openaiModel').value
    $('modelIdLabel').hidden = $('modelId').hidden = $('modelId').disabled = preset
  }
  $('openaiModel').onchange = showModelInput
  const localProvider = (provider) => provider === 'ollama' || provider === 'lmstudio'
  let verifiedLocalVersion = null
  let confirmedSettingsKeyProvider = null
  let connectionLocked = false
  let codexStatusVersion = 0
  let codexLoggingIn = false
  let codexPreparing = false
  let codexPrepareFailed = false
  let settingsCodexReady = false
  let settingsCodexConfirmed = false
  const settingsProviderNames = {
    openai: 'OpenAI',
    deepseek: 'DeepSeek',
    gemini: 'Gemini',
    anthropic: 'Anthropic',
    openrouter: 'OpenRouter',
    nvidia: 'NVIDIA NIM',
    proxy: t('自定义服务'),
  }
  const hasValidCustomBaseUrl = () => isValidCustomBaseUrl($('baseUrl').value)
  function settingsKeyNeedsConfirm() {
    const provider = $('provider').value
    if (provider === 'codex') {
      return !settingsCodexReady || !settingsCodexConfirmed || codexPreparing || codexLoggingIn
    }
    if (localProvider(provider)) {
      return !!$('apiKey').value.trim() && (!hasValidCustomBaseUrl() || confirmedSettingsKeyProvider !== provider)
    }
    const det = inspectApiKey($('apiKey').value)
    if (provider === 'proxy' && confirmedSettingsKeyProvider === 'proxy' && !hasValidCustomBaseUrl()) {
      return true
    }
    return requiresProviderConfirmation(det, provider, confirmedSettingsKeyProvider)
  }
  function syncSettingsKeyLock() {
    const blocked = connectionLocked || settingsKeyNeedsConfirm()
    $('testConnection').disabled = blocked
    $('saveConnection').disabled = blocked || (localProvider($('provider').value) && verifiedLocalVersion !== probeVersion)
  }
  function renderSettingsKeyDetect() {
    const box = $('providerKeyDetect')
    const provider = $('provider').value
    if (localProvider(provider)) {
      box.replaceChildren()
      box.hidden = !$('apiKey').value.trim()
      const needsConfirm = settingsKeyNeedsConfirm()
      box.dataset.state = needsConfirm ? 'warn' : 'ok'
      if (!box.hidden && hasValidCustomBaseUrl()) {
        const endpoint = new URL($('baseUrl').value.trim()).origin
        if (needsConfirm) {
          const button = document.createElement('button')
          button.type = 'button'
          button.textContent = pick(`Send this key to ${endpoint}`, `确认将密钥发往 ${endpoint}`, `Enviar esta clave a ${endpoint}`)
          button.onclick = () => {
            confirmedSettingsKeyProvider = provider
            renderSettingsKeyDetect()
          }
          box.append(button)
        } else {
          box.textContent = pick(`Destination confirmed: ${endpoint}`, `已确认密钥接收地址：${endpoint}`, `Destino confirmado: ${endpoint}`)
        }
      } else if (!box.hidden) {
        box.textContent = pick('Enter a local endpoint first.', '请先填写本机或内网服务地址。', 'Ingresa primero una dirección local.')
      }
      syncSettingsKeyLock()
      return
    }
    const det = inspectApiKey($('apiKey').value)
    if (provider === 'proxy' && confirmedSettingsKeyProvider === 'proxy' && !hasValidCustomBaseUrl()) {
      confirmedSettingsKeyProvider = null
    }
    const needsConfirm = requiresProviderConfirmation(det, provider, confirmedSettingsKeyProvider)
    box.replaceChildren()
    const switchWithKey = (nextProvider) => {
      const currentKey = $('apiKey').value
      $('provider').value = nextProvider
      $('provider').onchange()
      $('apiKey').value = currentKey
      confirmedSettingsKeyProvider = nextProvider
      renderSettingsKeyDetect()
    }
    if (det.kind === 'ambiguous' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const text = document.createElement('p')
      text.textContent = en
        ? 'This sk- prefix is shared by multiple providers. Confirm the destination before testing or saving:'
        : '此 sk- 前缀可能属于多个服务商。请先确认目标服务商（确认前不会发送密钥）：'
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      for (const candidate of det.candidates) {
        const btn = document.createElement('button')
        btn.type = 'button'
        if (candidate === 'proxy') {
          const customHost = provider === 'proxy' && hasValidCustomBaseUrl() ? $('baseUrl').value.trim() : ''
          btn.textContent = customHost ? `${t('自定义服务')} (${customHost})` : t('自定义服务')
          btn.onclick = () => {
            if (provider === 'proxy') {
              if (!hasValidCustomBaseUrl()) {
                $('baseUrl').focus()
                return
              }
              confirmedSettingsKeyProvider = 'proxy'
              renderSettingsKeyDetect()
            } else {
              $('provider').value = 'proxy'
              $('provider').onchange()
              $('baseUrl').focus()
            }
          }
        } else {
          const host = providerHost(candidate).replace(/^https?:\/\//, '')
          btn.textContent = `${settingsProviderNames[candidate]} (${host})`
          btn.onclick = () => {
            if (provider === candidate) {
              confirmedSettingsKeyProvider = candidate
              renderSettingsKeyDetect()
            } else {
              switchWithKey(candidate)
            }
          }
        }
        actions.append(btn)
      }
      box.append(text, actions)
    } else if (det.kind === 'suggested' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const suggestedLabel = settingsProviderNames[det.provider] || det.provider
      const suggestedHost = det.endpoint.replace(/^https?:\/\//, '')
      const curLabel = settingsProviderNames[provider] || provider
      const curHost = (providerHost(provider) || (hasValidCustomBaseUrl() ? $('baseUrl').value.trim() : '')).replace(/^https?:\/\//, '')
      const text = document.createElement('p')
      text.textContent = en
        ? `Locally recognized as a ${suggestedLabel} key (${suggestedHost}). Confirm destination before sending:`
        : `本地识别为 ${suggestedLabel} 密钥（将发往 ${suggestedHost}）。请先确认目标服务商：`
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      const useSuggested = document.createElement('button')
      useSuggested.type = 'button'
      useSuggested.textContent = en
        ? `Switch to ${suggestedLabel} (${suggestedHost})`
        : `切换至 ${suggestedLabel}（${suggestedHost}）`
      useSuggested.onclick = () => switchWithKey(det.provider)
      const keepCurrent = document.createElement('button')
      keepCurrent.type = 'button'
      keepCurrent.textContent = curHost
        ? en
          ? `Keep ${curLabel} (${curHost})`
          : `仍发往 ${curLabel}（${curHost}）`
        : en
          ? `Keep ${curLabel}`
          : `仍使用 ${curLabel}`
      keepCurrent.onclick = () => {
        if (provider === 'proxy' && !hasValidCustomBaseUrl()) {
          $('baseUrl').focus()
          return
        }
        confirmedSettingsKeyProvider = provider
        renderSettingsKeyDetect()
      }
      actions.append(useSuggested, keepCurrent)
      box.append(text, actions)
    } else if (det.kind === 'suggested' && det.provider === provider) {
      box.hidden = false
      box.dataset.state = 'ok'
      const label = settingsProviderNames[det.provider] || det.provider
      const host = det.endpoint.replace(/^https?:\/\//, '')
      box.textContent = en
        ? `Locally recognized as ${label} key · Destination: ${host}`
        : `本地识别为 ${label} 密钥 · 将发往 ${host}`
    } else if (det.kind === 'ambiguous' && confirmedSettingsKeyProvider === provider) {
      box.hidden = false
      box.dataset.state = 'ok'
      const label = settingsProviderNames[provider] || provider
      const host = (providerHost(provider) || $('baseUrl').value.trim()).replace(/^https?:\/\//, '')
      box.textContent = host
        ? en
          ? `Destination confirmed: ${label} (${host})`
          : `已确认目标服务商：${label}（${host}）`
        : en
          ? `Destination confirmed: ${label}`
          : `已确认目标服务商：${label}`
    } else {
      box.hidden = true
    }
    syncSettingsKeyLock()
  }
  function updateProtocol() {
    const provider = $('provider').value
    const codex = provider === 'codex'
    const custom = provider === 'proxy'
    const customChat = custom && $('apiProtocol').value === 'chat'
    const localChat = localProvider(provider)
    $('secondLabel').hidden =
      $('secondModel').hidden =
      $('secondModel').disabled =
        !(provider === 'openai' || (custom && !customChat))
    const imageTest = ['openai', 'deepseek', 'gemini', 'nvidia'].includes(provider) || customChat
    $('testNote').textContent = codex
      ? t('测试会向 OpenAI 发送内置蓝方块图片和固定短文本，可能消耗 ChatGPT / Codex 账号额度。兼容性测试通过只表示能处理测试请求。')
      : imageTest
        ? t('测试只发送内置图片和固定短文本，可能产生 API 费用。兼容性测试通过只表示能处理测试请求。')
        : localChat
          ? t('请使用本机地址或内网 IP。保存前须通过图片测试。测试会发送内置蓝方块图片、固定短文本和已填写的密钥。HTTP 为明文传输。兼容性测试通过只表示能处理测试请求。')
          : t('测试会给主模型发送固定短文本，不含画面或声音。可能产生费用。兼容性测试通过只表示能处理测试请求。')
    if (custom) $('testNote').textContent += ' ' + t('请先核对服务地址，测试会将密钥发给该服务。HTTP 为明文传输。')
    if (provider === 'deepseek' || provider === 'gemini' || provider === 'nvidia')
      $('testNote').textContent += ' ' + t('应用连接后，请先确认画面共享范围。')
  }
  $('apiProtocol').onchange = updateProtocol
  $('createProviderKey').onclick = () => call('openApiKeys', $('provider').value).catch(report)
  onSettingsCodexProgress = (progress) => {
    if (!codexPreparing || $('provider').value !== 'codex') return
    const el = $('codexProgress')
    el.dataset.error = 'no'
    el.textContent = formatCodexProgress(progress)
    el.hidden = !el.textContent
  }
  async function refreshCodexStatus({ preserveConfirmed = false } = {}) {
    if ($('provider').value !== 'codex') return
    const version = ++codexStatusVersion
    $('codexMirrorOption').hidden = true
    const statusText = $('codexStatusText')
    settingsCodexReady = false
    if (!preserveConfirmed) settingsCodexConfirmed = false
    statusText.dataset.error = 'no'
    statusText.textContent = t('正在检查本机 Codex CLI…')
    $('codexLogin').hidden = true
    $('codexPrepBox').hidden = true
    $('codexReuseBox').hidden = true
    $('codexRefresh').disabled = true
    syncSettingsKeyLock()
    try {
      const info = await call('codexStatus')
      if (version !== codexStatusVersion || $('provider').value !== 'codex') return
      const asset = info?.asset || null
      $('codexAssetMeta').textContent = formatCodexAssetMeta(asset)
      $('codexPrepare').textContent = codexPrepareFailed ? t('重试下载') : t('准备官方登录组件')
      $('codexPrepare').disabled = codexPreparing || !asset
      $('codexImport').disabled = codexPreparing || !asset
      $('codexCancelPrepare').hidden = !codexPreparing
      if (!info?.installed || info.code === 'codexMissing') {
        statusText.dataset.error = 'no'
        statusText.textContent = probeMessage('codexMissing', 'codex') + ' ' + t('也可以在下方下载或离线导入官方登录组件。')
        $('codexPrepBox').hidden = false
      } else if (info?.isolated && info.code === 'codexUnauthenticated') {
        statusText.dataset.error = 'no'
        statusText.textContent =
          pick(`Codex CLI ${info.cliVersion} (isolated) · `, `Codex CLI ${info.cliVersion}（隔离校验通过）· `, `Codex CLI ${info.cliVersion} (aislado) · `) +
          probeMessage('codexUnauthenticated', 'codex')
        $('codexLogin').hidden = false
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      } else if (!info?.isolated || !info.loggedIn) {
        statusText.dataset.error = 'yes'
        statusText.textContent = probeMessage(info?.code || 'network', 'codex')
      } else {
        settingsCodexReady = true
        const plan = info.planType ? ` (${info.planType})` : ''
        const def = info.defaultModel ? pick(`, default: ${info.defaultModel}`, `，默认模型：${info.defaultModel}`, `, modelo predeterminado: ${info.defaultModel}`) : ''
        if (!$('modelId').value && info.defaultModel) $('modelId').placeholder = info.defaultModel
        if (!settingsCodexConfirmed) {
          statusText.dataset.error = 'no'
          statusText.textContent = en
            ? `Codex CLI ${info.cliVersion} · isolated${plan}${def}`
            : `Codex CLI ${info.cliVersion} · 只读隔离已验证${plan}${def}`
          $('codexReuseText').textContent =
            t('检测到本机已有 ChatGPT 登录状态，是否沿用？') + (plan ? ` ${plan}` : '')
          $('codexReuseBox').hidden = false
        } else {
          statusText.dataset.error = 'no'
          statusText.textContent = en
            ? `Codex CLI ${info.cliVersion} · isolated · signed in${plan}${def} (verified CLI & account; no API key required)`
            : `Codex CLI ${info.cliVersion} · 只读隔离已验证 · 已登录${plan}${def}（已验证版本与账号，无需填写 API 密钥）`
        }
      }
    } catch {
      if (version !== codexStatusVersion || $('provider').value !== 'codex') return
      statusText.dataset.error = 'yes'
      statusText.textContent = probeMessage('network', 'codex')
    } finally {
      if (version === codexStatusVersion) {
        $('codexRefresh').disabled = false
        syncSettingsKeyLock()
      }
    }
  }
  $('codexRefresh').onclick = () => refreshCodexStatus()
  async function runSettingsCodexPrepare(source) {
    if (codexPreparing || codexLoggingIn) return
    const isImport = source === 'offline'
    codexPreparing = true
    codexPrepareFailed = false
    $('codexMirrorOption').hidden = true
    const progressEl = $('codexProgress')
    progressEl.dataset.error = 'no'
    progressEl.textContent = isImport ? t('正在验证 SHA-256 校验值…') : t('正在准备官方登录组件…')
    progressEl.hidden = false
    $('codexPrepare').disabled = true
    $('codexImport').disabled = true
    $('codexCancelPrepare').hidden = false
    $('codexRefresh').disabled = true
    syncSettingsKeyLock()
    try {
      const res = await (isImport ? call('codexImportArchive') : call('codexPrepare', source))
      if ($('provider').value !== 'codex') return
      if (res?.ok) {
        progressEl.dataset.error = 'no'
        progressEl.textContent = t('官方登录组件已就绪。')
        codexPreparing = false
        await refreshCodexStatus()
      } else {
        codexPrepareFailed = res?.code !== 'cancelled'
        $('codexMirrorOption').hidden = !res?.offerMirrors
        progressEl.dataset.error = res?.code === 'cancelled' ? 'no' : 'yes'
        progressEl.textContent = codexPrepareErrorMessage(res?.code)
      }
    } catch (e) {
      if ($('provider').value === 'codex') {
        codexPrepareFailed = true
        progressEl.dataset.error = 'yes'
        progressEl.textContent = connectionMessage(e.message)
      }
    } finally {
      codexPreparing = false
      $('codexPrepare').disabled = false
      $('codexImport').disabled = false
      $('codexCancelPrepare').hidden = true
      $('codexRefresh').disabled = false
      $('codexPrepare').textContent = codexPrepareFailed ? t('重试下载') : t('准备官方登录组件')
      syncSettingsKeyLock()
    }
  }
  $('codexPrepare').onclick = () => runSettingsCodexPrepare('direct')
  $('codexMirrorRetry').onclick = () => runSettingsCodexPrepare('mirrors')
  $('codexImport').onclick = () => runSettingsCodexPrepare('offline')
  $('codexCancelPrepare').onclick = () => call('codexCancelPrepare').catch(() => {})
  $('codexReuseConfirm').onclick = () => {
    settingsCodexConfirmed = true
    $('codexReuseBox').hidden = true
    $('codexStatusText').dataset.error = 'no'
    $('codexStatusText').textContent = t('已确认沿用本机 ChatGPT 登录状态。可先测试兼容性，或确认切换到此连接。')
    syncSettingsKeyLock()
  }
  async function runSettingsCodexLogin() {
    if (codexLoggingIn) {
      await call('codexCancelLogin').catch(() => {})
      return
    }
    if (codexPreparing || !confirmCodexLogin()) return
    const version = codexStatusVersion
    codexLoggingIn = true
    settingsCodexConfirmed = false
    const statusText = $('codexStatusText')
    statusText.dataset.error = 'no'
    statusText.textContent = t('正在等待浏览器完成 Codex 登录…')
    $('codexReuseBox').hidden = true
    $('codexLogin').hidden = false
    $('codexLogin').textContent = t('取消登录')
    $('codexRefresh').disabled = true
    syncSettingsKeyLock()
    try {
      const outcome = await call('codexLogin')
      if (version !== codexStatusVersion || $('provider').value !== 'codex') return
      if (outcome?.ok) {
        settingsCodexConfirmed = true
        await refreshCodexStatus({ preserveConfirmed: true })
      } else if (outcome?.code === 'cancelled') {
        statusText.dataset.error = 'no'
        statusText.textContent = t('已取消 Codex 登录。')
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      } else {
        statusText.dataset.error = 'yes'
        statusText.textContent = probeMessage(outcome?.code || 'codexUnauthenticated', 'codex')
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      }
    } catch (e) {
      if (version === codexStatusVersion && $('provider').value === 'codex') {
        statusText.dataset.error = 'yes'
        statusText.textContent = connectionMessage(e.message)
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      }
    } finally {
      codexLoggingIn = false
      if (version === codexStatusVersion && settingsCodexReady) {
        $('codexReuseBox').hidden = false
        $('codexLogin').hidden = true
      }
      $('codexRefresh').disabled = false
      syncSettingsKeyLock()
    }
  }
  $('codexLogin').onclick = () => runSettingsCodexLogin()
  $('codexRelogin').onclick = () => runSettingsCodexLogin()
  $('discoverLocal').onclick = async () => {
    const provider = $('provider').value
    const status = $('localDiscoverStatus')
    const select = $('localModelList')
    $('discoverLocal').disabled = true
    status.textContent = t('正在检测本机 Ollama 与 LM Studio…')
    select.hidden = true
    select.replaceChildren()
    try {
      const result = await call('discoverLocalModels')
      const preferred = result.services?.find((s) => s.provider === provider)
      const models = preferred?.models?.length
        ? preferred.models.map((m) => ({ ...m, provider: preferred.provider, baseUrl: preferred.baseUrl }))
        : (result.services ?? []).flatMap((s) =>
            (s.models ?? []).map((m) => ({ ...m, provider: s.provider, baseUrl: s.baseUrl })),
          )
      if (!models.length) {
        status.textContent = t('未检测到运行中的本机服务，或尚未拉取模型。可手动填写地址，或先进入练习画布。')
        return
      }
      status.textContent = en
        ? `Found ${models.length} local model${models.length === 1 ? '' : 's'}.`
        : `检测到 ${models.length} 个本机模型。`
      select.append(new Option(t('已发现的本机模型'), ''))
      for (const m of models) {
        const prefix = m.provider === 'ollama' ? 'Ollama' : 'LM Studio'
        const tag = m.visionLikely ? ' · ' + t('视觉推荐') : ''
        const opt = new Option(`${prefix} · ${m.id}${tag}`, m.id)
        opt.dataset.provider = m.provider
        opt.dataset.baseUrl = m.baseUrl
        select.append(opt)
      }
      select.hidden = false
    } catch (e) {
      status.textContent = connectionMessage(e.message)
    } finally {
      $('discoverLocal').disabled = false
    }
  }
  $('localModelList').onchange = () => {
    const opt = $('localModelList').selectedOptions?.[0]
    if (!opt || !opt.value) return
    const nextProvider = opt.dataset.provider
    const nextBaseUrl = opt.dataset.baseUrl
    const nextModel = opt.value
    if (nextProvider && nextProvider !== $('provider').value) {
      $('provider').value = nextProvider
      $('provider').onchange()
    }
    if (nextBaseUrl) $('baseUrl').value = nextBaseUrl
    $('modelId').value = nextModel
    $('apiKey').value = ''
    confirmedSettingsKeyProvider = null
    resetProbe()
    renderSettingsKeyDetect()
    $('connectionError').hidden = true
  }
  $('provider').onchange = () => {
    codexStatusVersion++
    const provider = $('provider').value
    const openai = provider === 'openai'
    const codex = provider === 'codex'
    if (!codex && codexLoggingIn) call('codexCancelLogin').catch(() => {})
    if (!codex && codexPreparing) call('codexCancelPrepare').catch(() => {})
    settingsCodexReady = false
    settingsCodexConfirmed = false
    resetProbe()
    $('connectionError').hidden = true
    confirmedSettingsKeyProvider = null
    const localChat = localProvider(provider)
    const custom = provider === 'proxy'
    const needsBase = custom || localChat
    const fixedModel = provider === 'deepseek' ? 'deepseek-flash' : null
    const defaultModels = {
      gemini: 'gemini-2.5-flash',
      anthropic: 'claude-sonnet-4-5',
      openrouter: 'anthropic/claude-sonnet-4.5',
      nvidia: LAUNCH_MODELS.nvidia,
      ollama: 'qwen2.5vl',
      lmstudio: 'qwen2.5-vl-7b-instruct',
    }
    const defaultUrls = {
      ollama: 'http://127.0.0.1:11434/v1',
      lmstudio: 'http://127.0.0.1:1234/v1',
    }
    $('baseLabel').hidden = $('baseUrl').hidden = $('baseUrl').disabled = !needsBase
    $('baseUrl').required = needsBase
    $('baseUrl').value = defaultUrls[provider] || ''
    $('localDiscoverBox').hidden = !localChat
    $('localDiscoverStatus').textContent = ''
    $('localModelList').hidden = true
    $('localModelList').replaceChildren()
    $('protocolLabel').hidden = $('apiProtocol').hidden = $('apiProtocol').disabled = !custom
    $('apiProtocol').value = 'responses'
    $('openaiModelLabel').hidden = $('openaiModel').hidden = $('openaiModel').disabled = !openai
    $('openaiModel').value = DEFAULT_OPENAI_MODEL
    $('modelId').value = fixedModel || defaultModels[provider] || ''
    $('modelId').readOnly = !!fixedModel
    $('modelId').required = !codex
    $('modelId').placeholder = codex ? t('可选（留空使用 Codex 默认视觉模型）') : ''
    showModelInput()
    $('secondModel').value = $('apiKey').value = ''
    $('apiKeyLabel').hidden = $('apiKey').hidden = $('apiKey').disabled = codex
    $('codexPanel').hidden = !codex
    $('apiKey').required = !localChat && !codex
    $('apiKey').placeholder =
      openai
        ? 'sk-…'
        : provider === 'gemini'
          ? 'AIza…'
          : provider === 'anthropic'
            ? 'sk-ant-…'
            : provider === 'openrouter'
              ? 'sk-or-v1-…'
              : localChat
                ? t('可选（本机或内网无需密钥）')
                : t('输入新密钥')
    const keyHelpMap = {
      openai: ['粘贴 OpenAI Platform 上创建的密钥本身（通常以 sk- 开头）。', '创建 OpenAI API 密钥'],
      deepseek: ['粘贴 DeepSeek 开放平台创建的 API 密钥。', '创建 DeepSeek API 密钥'],
      gemini: ['粘贴 Google AI Studio 创建的 Gemini API 密钥（通常以 AIza 开头）。', '创建 Gemini API 密钥'],
      anthropic: ['粘贴 Anthropic Console 创建的 API 密钥（通常以 sk-ant- 开头）。', '创建 Anthropic API 密钥'],
      openrouter: ['粘贴 OpenRouter 创建的 API 密钥（通常以 sk-or-v1- 开头）。', '创建 OpenRouter API 密钥'],
      nvidia: ['粘贴 NVIDIA 创建的 API 密钥（通常以 nvapi- 开头）。', '创建 NVIDIA NIM API 密钥'],
    }
    const help = keyHelpMap[provider]
    $('providerKeyHelp').hidden = !help
    if (help) {
      $('apiKey').setAttribute('aria-describedby', 'providerKeyHint')
      $('providerKeyHint').textContent = t(help[0])
      $('createProviderKey').textContent = t(help[1])
    } else {
      $('apiKey').removeAttribute('aria-describedby')
    }
    renderSettingsKeyDetect()
    updateProtocol()
    if (codex && $('modelHelp').open) refreshCodexStatus()
  }
  $('provider').onchange()
  $('apiKey').oninput = () => {
    confirmedSettingsKeyProvider = null
  }
  $('providerForm').oninput = (event) => {
    if (event.target === $('persist')) return
    $('prelocate').checked = $('axTree').checked = false
    resetProbe()
    $('connectionError').hidden = true
    renderSettingsKeyDetect()
  }
  $('baseUrl').oninput = () => {
    $('apiKey').value = ''
    confirmedSettingsKeyProvider = null
    renderSettingsKeyDetect()
  }
  $('modelHelp').ontoggle = () => {
    if (!$('modelHelp').open) {
      codexStatusVersion++
      $('codexRefresh').disabled = false
      if (codexLoggingIn) call('codexCancelLogin').catch(() => {})
      if (codexPreparing) call('codexCancelPrepare').catch(() => {})
      settingsCodexReady = false
      settingsCodexConfirmed = false
      $('apiKey').value = ''
      confirmedSettingsKeyProvider = null
      resetProbe()
      renderSettingsKeyDetect()
    } else if ($('provider').value === 'codex' && !$('codexRefresh').disabled) {
      refreshCodexStatus()
    }
  }
  function draft() {
    return {
      provider: $('provider').value,
      baseUrl: $('baseUrl').value,
      protocol: $('apiProtocol').value,
      token: $('apiKey').value,
      model: $('modelId').disabled ? $('openaiModel').value : $('modelId').value,
      alternate: $('secondModel').value,
    }
  }
  function lockConnection(disabled) {
    connectionLocked = disabled
    for (const id of ['unlockConnection', 'saveConnection', 'clearConnection', 'testConnection'])
      $(id).disabled = disabled
    if (!disabled) syncSettingsKeyLock()
  }
  async function updateConnection(op) {
    if ((op === 'testConnection' || op === 'saveConnection') && settingsKeyNeedsConfirm()) return
    lockConnection(true)
    const version = ++probeVersion
    $('connectionError').hidden = true
    const desktop = $('target').value === 'desktop'
    const selection = region
    const displayId = selectedDisplayId
    const brain = $('brain').value
    try {
      if (op === 'testConnection') {
        const result = $('testResult')
        result.dataset.error = 'no'
        result.hidden = false
        result.textContent = t('正在测试连接…')
        result.scrollIntoView({ block: 'nearest' })
        const input = draft()
        const code = await call(op, input)
        if (version !== probeVersion) return
        if (localProvider(input.provider) && code === 'vision') verifiedLocalVersion = version
        result.dataset.error = code === 'text' || code === 'vision' ? 'no' : 'yes'
        result.textContent = probeMessage(code, input.provider)
        result.scrollIntoView({ block: 'nearest' })
        return
      }
      caps =
        op !== 'saveConnection'
          ? await call(op)
          : await call('saveConnection', { ...draft(), persist: $('persist').checked })
      $('providerForm').reset()
      $('provider').onchange()
      refreshModels()
      // Connection swaps return their new state in the same reply. A separate
      // configured event may race the reply and close this model picker.
      configure(caps.settings)
      showSettings(desktop)
      region = selection
      selectedDisplayId = displayId
      $('brain').value = brain
      // A saved connection exposes one provider only. Keep the session local until explicit consent.
      $('mode').value =
        op === 'clearConnection' ? 'local' : modeChoice({ mode: 'vision', modelSlot: caps.defaultVisionSlot })
      changeRoute()
      $('mode').focus()
    } catch (e) {
      if (version !== probeVersion) return
      resetProbe()
      $('connectionError').hidden = false
      $('connectionError').textContent = connectionMessage(e.message)
      $('connectionError').scrollIntoView({ block: 'nearest' })
    } finally {
      if (op !== 'testConnection') $('apiKey').value = ''
      lockConnection(false)
    }
  }
  $('providerForm').onsubmit = (e) => {
    e.preventDefault()
    if (!$('saveConnection').disabled) updateConnection('saveConnection')
  }
  $('testConnection').onclick = () => {
    if ($('providerForm').reportValidity()) updateConnection('testConnection')
  }
  $('clearConnection').onclick = () => {
    if (caps.connection.source !== 'session' && !window.confirm(t('确定要从本机删除已保存的连接吗？'))) return
    updateConnection('clearConnection')
  }
  $('unlockConnection').onclick = () => updateConnection('unlockConnection')
  $('doctorBox').hidden = false
  async function loadDoctor() {
    const list = $('doctorList')
    list.textContent = t('正在检查环境…')
    try {
      const data = await call('doctor')
      list.replaceChildren()
      for (const item of data.checks) {
        const entry = document.createElement('div')
        entry.className = 'doctorItem'
        if (item.id) entry.dataset.check = item.id
        const row = document.createElement('div')
        row.className = 'doctorRow'
        const left = document.createElement('span')
        const dot = item.status === 'ok' ? '● ' : item.status === 'warn' ? '◐ ' : '○ '
        left.textContent = dot + item.label + ': ' + item.detail
        row.append(left)
        if (item.status !== 'ok' && item.settingsUrl) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'outline'
          btn.textContent = t('打开系统设置')
          btn.onclick = () => call('openSettings', item.settingsUrl).catch(report)
          row.append(btn)
        }
        entry.append(row)
        const fix = typeof item.fix === 'string' ? item.fix.trim() : ''
        if (item.status !== 'ok' && fix) {
          const hint = document.createElement('div')
          hint.className = 'doctorFix'
          hint.textContent = fix
          entry.append(hint)
        }
        list.append(entry)
      }
    } catch (e) {
      list.textContent = e.message || String(e)
    }
  }
  $('doctorBox').ontoggle = () => {
    if ($('doctorBox').open) loadDoctor()
  }
  $('refreshDoctor').onclick = loadDoctor
  $('checkUpdate').onclick = () => {
    call('checkUpdate').then(refreshUpdate).catch(report)
  }
  $('applyUpdate').onclick = () => {
    call('applyUpdate').then(refreshUpdate).catch(report)
  }
  $('autoUpdate').onchange = () => {
    call('setAutoUpdate', $('autoUpdate').checked).then(refreshUpdate).catch(report)
  }
  $('mcpBridge').onchange = async () => {
    const desired = $('mcpBridge').checked
    mcpBridgeBusy = true
    refreshMcpBridge(mcpBridgeState)
    try {
      const next = await call('setMcpBridge', desired)
      mcpBridgeBusy = false
      refreshMcpBridge(next)
    } catch (e) {
      mcpBridgeBusy = false
      refreshMcpBridge(mcpBridgeState, e?.message || String(e))
    }
  }
  $('updateBadge').onclick = () => {
    if (!settingsOpen) showSettings()
    $('updateBox').scrollIntoView({ block: 'center' })
    if (!$('applyUpdate').hidden) $('applyUpdate').focus()
  }
  $('liveProvider').onchange = refreshLive
  $('liveInput').onchange = refreshLive
  $('liveVoiceToggle').onclick = async () => {
    if (liveBusy) return
    liveBusy = true
    refreshLive()
    try {
      if (liveState.ready || liveState.state === 'connecting') {
        liveAudio.stop()
        endMic()
        await call('liveStop')
      } else {
        const res = await call('liveStart', { consent: true, provider: $('liveProvider').value, inputMode: $('liveInput').value })
        if (res?.sampleRate) {
          await openMic(res.sampleRate, {
            deviceId: micDeviceId,
            onFallback() {
              micDeviceId = ''
              saveMicDeviceId('')
              $('micDevice').value = ''
            },
            onEnded: () => {
              liveAudio.stop()
              call('liveStop').catch(() => {})
            },
          })
        }
      }
    } catch (e) {
      liveAudio.stop()
      endMic()
      await call('liveStop').catch(() => {})
      report(e)
    } finally {
      liveBusy = false
      refreshLive()
    }
  }
  $('liveScreenToggle').onchange = async () => {
    const want = $('liveScreenToggle').checked
    liveBusy = true
    refreshLive()
    try {
      const next = await call('liveScreenShare', { enabled: want, consent: want })
      if (next) liveState = { ...liveState, ...next }
    } catch (e) {
      $('liveScreenToggle').checked = false
      report(e)
    } finally {
      liveBusy = false
      refreshLive()
    }
  }
  $('liveInterrupt').onclick = () => {
    if (liveState.sessionId && liveState.turnId) blockedAudioTurn = `${liveState.sessionId}:${liveState.turnId}`
    liveAudio.stop()
    call('liveInterrupt').catch(report)
  }
  $('panelLive').onclick = () => {
    if (liveState.speaking) {
      if (liveState.sessionId && liveState.turnId) blockedAudioTurn = `${liveState.sessionId}:${liveState.turnId}`
      liveAudio.stop()
      call('liveInterrupt').catch(report)
      return
    }
    if (!settingsOpen) showSettings()
    $('liveBox').open = true
    $('liveBox').scrollIntoView({ block: 'center' })
  }
  $('setupVoice').onclick = openSpeechSetup
  $('micDevice').onchange = () => {
    micDeviceId = $('micDevice').value
    saveMicDeviceId(micDeviceId)
  }
  $('voiceTriggerMode').onchange = () => {
    if (pttController.isActive()) void pttController.cancel('mode-change')
    voiceTriggerMode = $('voiceTriggerMode').value === 'ptt' ? 'ptt' : 'toggle'
    saveVoiceTriggerMode(voiceTriggerMode)
    notice()
    refresh()
    launch?.refresh(caps)
  }
  $('globalPttEnabled').onchange = () => {
    shortcutErrorText = ''
    call('setShortcuts', { globalPttEnabled: $('globalPttEnabled').checked })
      .then((res) => {
        syncShortcutsPayload(res)
        if (res && res.ok === false && res.errors) {
          const first = Object.values(res.errors)[0]
          if (first?.message) {
            shortcutErrorText = t(first.message)
            refreshShortcuts()
          }
        }
      })
      .catch(report)
  }
  for (const btn of document.querySelectorAll('.shortcutBtn')) {
    btn.onclick = () => {
      const slot = btn.dataset.shortcutSlot
      shortcutErrorText = ''
      setRecordingSlot(recordingShortcutSlot === slot ? null : slot)
      refreshShortcuts()
    }
  }
  $('resetShortcuts').onclick = () => {
    setRecordingSlot(null)
    shortcutErrorText = ''
    call('resetShortcuts')
      .then((res) => syncShortcutsPayload(res))
      .catch(report)
  }
  window.addEventListener(
    'keydown',
    (e) => {
      if (!recordingShortcutSlot || !settingsOpen) return
      e.preventDefault()
      e.stopPropagation()
      const slot = recordingShortcutSlot
      const st = currentShortcutsState()
      const { modifierOnly, accelerator } = acceleratorFromKeyEvent(e, st.platform)
      if (modifierOnly) return
      const single = validateShortcut(accelerator, { platform: st.platform, slot })
      if (!single.ok) {
        setRecordingSlot(null)
        shortcutErrorText = t(single.message)
        refreshShortcuts()
        return
      }
      const nextMap = { ...st.values, [slot]: single.normalized }
      const activeSlots = st.controlNumbersSupported ? SHORTCUT_SLOTS : VISIBLE_SHORTCUT_SLOTS
      const mapCheck = validateShortcutMap(nextMap, {
        platform: st.platform,
        activeSlots,
        globalPttEnabled: st.globalPttEnabled || slot === 'globalPtt',
        reservedExternal: caps.hotkey ? [caps.hotkey] : [],
      })
      if (!mapCheck.ok) {
        setRecordingSlot(null)
        shortcutErrorText = t(mapCheck.errors[slot]?.message || '与其他快捷操作快捷键冲突，请选择不同按键组合')
        refreshShortcuts()
        return
      }
      setRecordingSlot(null)
      shortcutErrorText = ''
      call('setShortcuts', { shortcuts: { [slot]: single.normalized } })
        .then((res) => {
          syncShortcutsPayload(res)
          if (res && res.ok === false) {
            const first = res.errors?.[slot] || Object.values(res.errors || {})[0]
            shortcutErrorText = t(first?.message || res.error || '与其他快捷操作快捷键冲突，请选择不同按键组合')
            refreshShortcuts()
          }
        })
        .catch((err) => {
          shortcutErrorText = t(err?.message || String(err))
          refreshShortcuts()
        })
    },
    true,
  )
  document.addEventListener('pointerdown', (e) => {
    if (recordingShortcutSlot && !(e.target instanceof Element && e.target.closest('.shortcutBtn'))) {
      setRecordingSlot(null)
      refreshShortcuts()
    }
  })
  const updateTrayPref = (patch) => {
    call('setTrayPreferences', patch)
      .then((next) => {
        if (next) {
          caps.tray = next
          refreshTray()
          launch?.refresh(caps)
        }
      })
      .catch(report)
  }
  $('trayEnabled').onchange = () => updateTrayPref({ trayEnabled: $('trayEnabled').checked })
  $('openAtLogin').onchange = () => updateTrayPref({ openAtLogin: $('openAtLogin').checked })
  $('listenOnReveal').onchange = () => updateTrayPref({ listenOnReveal: $('listenOnReveal').checked })
  window.addEventListener('blur', () => {
    if (recordingShortcutSlot) {
      setRecordingSlot(null)
      refreshShortcuts()
    }
    if (pttController.isActive()) void pttController.cancel('blur')
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && pttController.isActive()) void pttController.cancel('hidden')
  })
  window.addEventListener('pagehide', () => {
    if (pttController.isActive()) void pttController.cancel('pagehide')
  })
  window.addEventListener('keyup', (e) => {
    if (pttController.triggerKind() === 'key') void pttController.release('key', e.code)
  })
  async function syncSpeechPrefs() {
    speechWarmup = $('speechWarmup').checked && !caps.speechWarmupDisabledByEnv
    const ttsEnabled = $('ttsEnabled').checked
    const ttsHeadphones = ttsEnabled && $('ttsHeadphones').checked
    try {
      localStorage.setItem('speechWarmup', speechWarmup ? 'on' : 'off')
      localStorage.setItem('ttsEnabled', ttsEnabled ? 'on' : 'off')
      localStorage.setItem('ttsHeadphones', ttsHeadphones ? 'on' : 'off')
    } catch {}
    try {
      const updated = await call('setSpeechPrefs', {
        speechWarmup,
        ttsEnabled,
        ttsHeadphones,
        language: lang,
      })
      if (updated?.tts) ttsState = { ...ttsState, ...updated.tts }
      if (typeof updated?.speechWarmup === 'boolean') speechWarmup = updated.speechWarmup
    } catch (e) {
      report(e)
    } finally {
      refreshSpeechPrefs()
      refresh()
    }
  }
  $('speechWarmup').onchange = syncSpeechPrefs
  $('ttsEnabled').onchange = syncSpeechPrefs
  $('ttsHeadphones').onchange = syncSpeechPrefs
  $('advanced').ontoggle = () => {
    if ($('advanced').open) refreshMicDevices()
  }
  navigator.mediaDevices?.addEventListener?.('devicechange', refreshMicDevices)
  refreshMicDevices()
  async function installVoice(mode) {
    if (voiceState === 'loading' || voiceState === 'importing') return
    const offline = mode === 'offline' || (mode === 'watch' && caps.voiceImporting)
    voiceProgress = mode === 'watch' ? caps.voiceDownload : ''
    voiceError = ''
    $('launchMirrorOption').hidden = $('mirrorOption').hidden = true
    voiceState = offline ? 'importing' : 'loading'
    refreshVoice()
    if (settingsOpen) $('voiceNote').scrollIntoView({ block: 'nearest' })
    try {
      const info = await (mode === 'offline' ? call('importVoice') : call('installVoice', mode))
      if (info.canceled) {
        voiceState = 'idle'
        return
      }
      caps.voice = info.voice
      caps.voiceSource = info.voiceSource ?? caps.voiceSource
      voiceState = info.voice ? 'ready' : 'failed'
      $('launchMirrorOption').hidden = $('mirrorOption').hidden = !info.offerMirrors
    } catch (error) {
      voiceError = error.message
      voiceState = offline ? 'importFailed' : 'failed'
    } finally {
      refreshVoice()
      refresh()
    }
  }
  $('launchImportVoice').onclick = $('importVoice').onclick = () => installVoice('offline')
  $('launchVoice').onclick = $('downloadVoice').onclick = () => installVoice()
  $('launchMirrorRetry').onclick = $('mirrorRetry').onclick = () => installVoice('mirrors')
  if (caps.voiceDownload != null || caps.voiceImporting) void installVoice('watch')
}
setupLab(
  () => {
    if (['running', 'thinking'].includes(phase)) call('pause')
  },
  (a) => {
    if (native && a) call('anchors', a)
  },
)
$('compose').onsubmit = (e) => {
  e.preventDefault()
  submit(field.value)
}
field.oninput = refresh
$('apply').onclick = async () => {
  $('apply').disabled = true
  try {
    const choice = $('mode').value
    const verifyGoal = !$('verifyGoalBox').hidden && $('verifyGoal').checked
    const localAx = !$('localAxBox').hidden && !$('localAx').disabled && $('localAx').checked
    const axTree = !$('axBox').hidden && !$('axTree').disabled && $('axTree').checked
    const continuous = !verifyGoal && canRunSteps() && $('continuous').checked
    const brain = $('brainBox').hidden ? 'single' : $('brain').value
    const rawPolicy = !$('askPolicyBox').hidden ? $('askPolicy').value : 'always'
    const askPolicy = brain === 'dual' && rawPolicy === 'turbo' ? 'smart' : rawPolicy
    await call('configure', {
      displayId: selectedDisplayId,
      region,
      moveTakeover: !$('moveTakeoverBox').hidden && $('moveTakeover').checked,
      localOcr: !$('ocrBox').hidden && $('localOcr').checked,
      quick: $('quick').checked,
      desktop: $('target').value === 'desktop',
      mode: visionProfile(choice) ? 'vision' : choice,
      modelSlot: ['alternate', 'deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(choice)
        ? choice
        : 'primary',
      brain,
      speed: $('speed').value,
      instructions: $('instructions').value,
      guide: $('guide').checked,
      askPolicy,
      localAx,
      axTree,
      continuous,
      prelocate: !axTree && continuous && canPrelocate() && $('prelocate').checked,
      countdown: false,
      verifyGoal,
      incremental: !verifyGoal && !$('incrementalBox').hidden && $('incremental').checked,
    })
    if (!$('askPolicyBox').hidden && (askPolicy === 'always' || askPolicy === 'smart')) {
      saveAskPolicy(askPolicy)
    }
    if (!$('moveTakeoverBox').hidden)
      localStorage.setItem('moveTakeover', $('moveTakeover').checked ? 'on' : 'off')
    if (!$('launch').hidden && !cfg.desktop) launch.show(false)
  } catch (e) {
    closeSettings()
    if ($('launch').hidden) report(e)
    else {
      $('launchError').textContent = t(e.message)
      $('launchError').hidden = false
      $('launchError').scrollIntoView({ block: 'nearest' })
    }
  } finally {
    $('apply').disabled = $('target').value === 'desktop' && selectedDisplayId === ''
  }
}

function changeRoute() {
  const model = visionProfile($('mode').value)
  const vision = !!model && !model.textOnly
  if (vision) $('speed').value = 'fast'
  $('incremental').checked = $('continuous').checked = vision
  $('axTree').checked = false
  if ($('askPolicy').value === 'turbo') $('askPolicy').value = preferredAskPolicy()
  notice()
}

$('fastVoice').onclick = () => {
  if ($('fastVoice').hidden) return
  $('speed').value = 'fast'
  $('incremental').checked = true
  notice()
  $('incremental').focus({ preventScroll: true })
  $('incrementalBox').scrollIntoView({ block: 'nearest' })
}
$('localAx').onchange = notice
$('axTree').onchange = () => {
  if ($('axTree').checked) $('prelocate').checked = false
  notice()
}
for (const id of ['incremental', 'continuous']) {
  $(id).onchange = notice
}
$('speed').onchange = notice
function changeScope() {
  if (visionProfile($('mode').value)?.textOnly) $('incremental').checked = false
  revokeScopeConsent($('axTree'), $('askPolicy'), $('prelocate'), $('localAx'))
  notice()
}
$('mode').onchange = changeRoute
for (const id of ['target', 'localOcr']) $(id).onchange = changeScope
$('display').onchange = () => {
  selectedDisplayId = $('display').value
  region = null
  changeScope()
}
$('moveTakeover').onchange = notice
$('brain').onchange = () => {
  $('axTree').checked = false
  if ($('brain').value === 'dual' && $('askPolicy').value === 'turbo') {
    $('askPolicy').value = preferredAskPolicy()
  }
  notice()
}
for (const id of ['askPolicy', 'verifyGoal', 'quick']) $(id).onchange = notice
$('instructions').oninput = notice
$('guide').onchange = () => {
  $('continuous').checked = false
  $('axTree').checked = false
  if ($('askPolicy').value === 'turbo') $('askPolicy').value = preferredAskPolicy()
  notice()
}
for (const id of ['config', 'more']) $(id).onclick = () => showSettings()
$('connection').onclick = () => {
  if (!native || cfg.desktop) return showSettings()
  if (!settingsOpen) showSettings()
  $('modelHelp').open = true
  const control = $('unlockConnection').hidden ? $('provider') : $('unlockConnection')
  control.focus()
  $('modelHelp').scrollIntoView({ block: 'nearest' })
}
$('guideDesktop').onclick = () => {
  if (!native || cfg.desktop) return
  if (!settingsOpen) showSettings(true)
  $('target').value = 'desktop'
  $('mode').value = 'local'
  $('guide').checked = true
  $('localOcr').checked = false
  $('modelHelp').open = false
  $('advanced').open = true
  notice()
  $('guide').focus()
  $('apply').scrollIntoView({ block: 'nearest' })
}
$('runDemo').onclick = () => {
  if ($('runDemo').hidden || $('runDemo').disabled || cfg.desktop || cfg.mode !== 'local') return
  closeSettings()
  const sunset = document.querySelector('.poster').dataset.theme !== 'dusk'
  const theme = t(sunset ? '把配色换成日落' : '把配色换成森林')
  const title = t(sunset ? '把标题改成 Golden Hour' : '把标题改成 Pine Trails')
  const prompt = [theme, title, t('圈出收藏按钮')].join(pick(' then ', '，然后', ' y luego '))
  // Use the ordinary local planner and practice cursor. Leave any draft in the input intact.
  call('submit', prompt).catch(report)
}
$('computer').onclick = () => showSettings(true)
$('crop').onclick = async () => {
  $('crop').disabled = true
  try {
    const label = displayShortName(caps.displays, selectedDisplayId)
    const selected = await call('selectRegion', {
      language: lang,
      displayId: selectedDisplayId,
      label,
    })
    if (selected) {
      region = selected
      selectedDisplayId = selected.displayId ?? selectedDisplayId
      changeScope()
    }
  } catch (e) {
    report(e)
  } finally {
    $('crop').disabled = false
  }
}
$('fullScreen').onclick = () => {
  region = null
  changeScope()
}
$('closeSettings').onclick = () => closeSettings(true)
$('forget').onclick = () => {
  closeSettings()
  call('reset')
}
$('dismiss').onclick = () => {
  $('feedback').hidden = true
}
$('allow').onclick = () => call('review', { id: reviewId, accept: true })
$('deny').onclick = () => call('review', { id: reviewId, accept: false })
$('pause').onclick = () => call('pause')
$('panelBrain').onclick = () => {
  if (!settingsOpen) showSettings()
  $('brain').focus()
}
$('panelPolicy').onchange = () => {
  if (!cfg.desktop || cfg.guide) return
  const raw = $('panelPolicy').value
  const nextPolicy = cfg.brain === 'dual' && raw === 'turbo' ? 'smart' : raw
  if (nextPolicy === 'always' || nextPolicy === 'smart') saveAskPolicy(nextPolicy)
  call('configure', {
    ...cfg,
    askPolicy: nextPolicy,
    turbo: nextPolicy === 'turbo',
    autoOrdinary: nextPolicy === 'smart',
    countdown: false,
  }).catch(report)
}
$('stop').onclick = () => call('stop')
$('stopTts').onclick = () => call('stopTts').catch(report)
$('erase').onclick = () => call('erase')
$('resume').onclick = () => call('resume')
$('mic').onclick = () => {
  if (globalPttState === 'starting' || globalPttState === 'holding') {
    void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'mic-button' }).catch(() => {})
    return
  }
  if (native && voiceTriggerMode === 'ptt') {
    if (micOn && !pttController.isActive()) call('mic', false)
    return
  }
  listen()
}
$('mic').addEventListener('pointerdown', (e) => {
  if (!native || voiceTriggerMode !== 'ptt' || e.button !== 0 || $('mic').disabled) return
  if (globalPttState === 'starting' || globalPttState === 'holding') {
    e.preventDefault()
    void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'mic-button' }).catch(() => {})
    return
  }
  if (micOn && !pttController.isActive()) {
    e.preventDefault()
    call('mic', false)
    return
  }
  e.preventDefault()
  try {
    $('mic').setPointerCapture?.(e.pointerId)
  } catch {}
  void pttController.start('pointer', e.pointerId)
})
$('mic').addEventListener('pointerup', (e) => {
  if (pttController.triggerKind() === 'pointer') {
    e.preventDefault()
    void pttController.release('pointer', e.pointerId)
  }
})
$('mic').addEventListener('pointercancel', () => {
  if (pttController.triggerKind() === 'pointer') void pttController.cancel('pointer-cancel')
})
$('mic').addEventListener('lostpointercapture', () => {
  if (pttController.triggerKind() === 'pointer') void pttController.cancel('pointer-capture-lost')
})
$('mic').addEventListener('pointermove', (e) => {
  if (pttController.triggerKind() === 'pointer') pttController.handlePointerMove(e.buttons)
})
$('mic').addEventListener('keydown', (e) => {
  if (!native || voiceTriggerMode !== 'ptt' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || $('mic').disabled) return
  if (e.code === 'Space' || e.code === 'Enter') {
    e.preventDefault()
    if (globalPttState === 'starting' || globalPttState === 'holding') {
      void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'mic-button' }).catch(() => {})
      return
    }
    if (micOn && !pttController.isActive()) {
      call('mic', false)
      return
    }
    void pttController.start('key', e.code)
  }
})
$('leave').onclick = () => call('exit')
for (const id of ['quit', 'minimize', 'maximize']) $(id).onclick = () => call(id)
for (const b of $('ideas').children) b.onclick = () => submit(b.dataset.prompt)
document.addEventListener('pointerdown', (e) => {
  if (
    settingsOpen &&
    !e.target.closest('#settings,#config,#connection,#computer,#more,#launchSettings,#panelBrain,#panelLive,#updateBadge')
  )
    closeSettings()
})
refresh()
document.body.dataset.ready = 'yes'
