(() => {
  const params = new URLSearchParams(location.search)
  const zh = (params.get('lang') || '').toLowerCase().startsWith('zh')
  const $ = (id) => document.getElementById(id)

  const state = {
    view: 'player',
    settingsOpen: params.get('settings') === 'open',
    captionsOn: params.get('captions') === 'on',
    contrastOn: params.get('contrast') === 'on',
    animating: params.get('anim') === 'on',
    animationTick: 0,
    shiftPx: 0,
  }

  let animTimer = null

  const copy = zh
    ? {
        title: '媒体播放工作台',
        player: '播放器',
        settings: '设置',
        help: '帮助',
        quick: '快捷菜单',
        captions: '字幕',
        captionsDesc: '播放视频时显示实时字幕',
        contrast: '高对比度',
        contrastDesc: '增强界面文字与边框对比度',
        captionOverlay: '实时字幕已开启',
        helpHeading: '帮助与快捷键',
        helpBody: '当前位于无关帮助面板，设置与字幕开关已隐藏。请返回播放器或打开设置。',
        back: '返回播放器',
        on: '已开启',
        off: '已关闭',
        captionsBadgeOn: '字幕：已开启',
        captionsBadgeOff: '字幕：已关闭',
        contrastBadgeOn: '高对比度：已开启',
        contrastBadgeOff: '高对比度：已关闭',
        toggleAnim: '切换背景动画',
        shiftLayout: '移动控件位置',
      }
    : {
        title: 'Media Studio',
        player: 'Player',
        settings: 'Settings',
        help: 'Help',
        quick: 'Quick Menu',
        captions: 'Captions',
        captionsDesc: 'Show live subtitles during playback',
        contrast: 'High Contrast',
        contrastDesc: 'Increase text and border contrast',
        captionOverlay: 'Live captions enabled',
        helpHeading: 'Help & Shortcuts',
        helpBody: 'This unrelated panel hides playback controls and settings. Return to Player or open Settings to configure captions.',
        back: 'Back to Player',
        on: 'On',
        off: 'Off',
        captionsBadgeOn: 'Captions: On',
        captionsBadgeOff: 'Captions: Off',
        contrastBadgeOn: 'High Contrast: On',
        contrastBadgeOff: 'High Contrast: Off',
        toggleAnim: 'Toggle Background Animation',
        shiftLayout: 'Shift Control Positions',
      }

  function applyCopy() {
    document.documentElement.lang = zh ? 'zh-CN' : 'en'
    $('appTitle').textContent = copy.title
    $('playerTab').textContent = copy.player
    $('settingsBtn').textContent = copy.settings
    $('helpTab').textContent = copy.help
    $('quickCaptionsBtn').textContent = copy.quick
    $('settingsHeading').textContent = copy.settings
    $('captionsLabel').textContent = copy.captions
    $('captionsDesc').textContent = copy.captionsDesc
    $('contrastLabel').textContent = copy.contrast
    $('contrastDesc').textContent = copy.contrastDesc
    $('captionOverlay').textContent = copy.captionOverlay
    $('helpHeading').textContent = copy.helpHeading
    $('helpBody').textContent = copy.helpBody
    $('backToPlayerBtn').textContent = copy.back
    $('toggleAnimBtn').textContent = copy.toggleAnim
    $('shiftLayoutBtn').textContent = copy.shiftLayout
  }

  function normalizedRect(el) {
    if (!el || el.hidden) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    return {
      x: Math.round(((rect.left + rect.width / 2) / w) * 1000),
      y: Math.round(((rect.top + rect.height / 2) / h) * 1000),
      width: Math.max(20, Math.round((rect.width / w) * 1000)),
      height: Math.max(20, Math.round((rect.height / h) * 1000)),
    }
  }

  function render() {
    const inHelp = state.view === 'help'
    $('playerView').hidden = inHelp
    $('helpView').hidden = !inHelp
    $('settingsPanel').hidden = inHelp || !state.settingsOpen

    $('playerTab').setAttribute('aria-pressed', String(!inHelp))
    $('helpTab').setAttribute('aria-pressed', String(inHelp))
    $('settingsBtn').setAttribute('aria-expanded', String(!inHelp && state.settingsOpen))

    $('captionsToggle').setAttribute('aria-checked', String(state.captionsOn))
    $('captionsToggle').textContent = state.captionsOn ? copy.on : copy.off
    $('contrastToggle').setAttribute('aria-checked', String(state.contrastOn))
    $('contrastToggle').textContent = state.contrastOn ? copy.on : copy.off

    $('captionOverlay').hidden = !state.captionsOn
    $('captionsBadge').textContent = state.captionsOn ? copy.captionsBadgeOn : copy.captionsBadgeOff
    $('captionsBadge').classList.toggle('on', state.captionsOn)
    $('contrastBadge').textContent = state.contrastOn ? copy.contrastBadgeOn : copy.contrastBadgeOff
    $('contrastBadge').classList.toggle('on', state.contrastOn)
    document.body.classList.toggle('high-contrast', state.contrastOn)

    $('topNav').style.transform = state.shiftPx ? `translateX(${-state.shiftPx}px)` : ''
    $('settingsPanel').style.marginTop = state.shiftPx ? `${state.shiftPx}px` : ''
    $('animTicker').textContent =
      (zh ? '画面流 · ' : 'Stream ready · ') +
      String(Math.floor(state.animationTick / 60)).padStart(2, '0') +
      ':' +
      String(state.animationTick % 60).padStart(2, '0')
    $('animDot').style.opacity = state.animating && state.animationTick % 2 === 1 ? '0.35' : '1'
  }

  function setAnimation(enabled) {
    state.animating = Boolean(enabled)
    if (animTimer) {
      clearInterval(animTimer)
      animTimer = null
    }
    if (state.animating) {
      animTimer = setInterval(() => {
        state.animationTick++
        render()
      }, 120)
    }
    render()
  }

  $('playerTab').onclick = () => {
    state.view = 'player'
    render()
  }
  $('backToPlayerBtn').onclick = () => {
    state.view = 'player'
    render()
  }
  $('helpTab').onclick = () => {
    state.view = 'help'
    render()
  }
  $('settingsBtn').onclick = () => {
    state.view = 'player'
    state.settingsOpen = !state.settingsOpen
    render()
  }
  $('quickCaptionsBtn').onclick = () => {
    state.view = 'player'
    state.settingsOpen = true
    render()
  }
  $('captionsToggle').onclick = () => {
    state.captionsOn = !state.captionsOn
    render()
  }
  $('contrastToggle').onclick = () => {
    state.contrastOn = !state.contrastOn
    render()
  }
  $('toggleAnimBtn').onclick = () => setAnimation(!state.animating)
  $('shiftLayoutBtn').onclick = () => {
    state.shiftPx = state.shiftPx ? 0 : 48
    render()
  }

  window.__walkthroughFixture = {
    getState() {
      return {
        ...state,
        settingsRect: state.view === 'help' ? null : normalizedRect($('settingsBtn')),
        captionsRect: !state.settingsOpen || state.view === 'help' ? null : normalizedRect($('captionsToggle')),
        contrastRect: !state.settingsOpen || state.view === 'help' ? null : normalizedRect($('contrastToggle')),
      }
    },
    shiftLayout(px) {
      state.shiftPx = Number(px) || 0
      render()
    },
    setAnimation,
    tickAnimation() {
      state.animationTick++
      render()
    },
    openWrongPanel() {
      state.view = 'help'
      render()
    },
    returnHome() {
      state.view = 'player'
      render()
    },
    openSettingsViaAlternatePath() {
      state.view = 'player'
      state.settingsOpen = true
      render()
    },
  }

  applyCopy()
  setAnimation(state.animating)
})()
