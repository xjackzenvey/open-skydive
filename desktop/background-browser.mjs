// Strictly isolated hidden Electron BrowserWindow runner for experimental
// read-only background web retrieval and verification.
// Never touches desktop/control.mjs, OS input drivers, clipboard, or user browser profiles.

import { randomUUID } from 'node:crypto'
import {
  isBackgroundUrlAllowed,
  isReadOnlyMethod,
  normalizeBackgroundSearchRequest,
  selectFollowUpLink,
  verifyBackgroundSnapshot,
} from '../src/background-browser.mjs'

const BLOCKED_RESOURCE_TYPES = new Set([
  'websocket',
  'ping',
  'cspreport',
  'object',
  'serviceworker',
  'sharedworker',
  'worker',
])

const EXTRACT_SNAPSHOT_SCRIPT = `(() => {
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false
    const style = window.getComputedStyle(el)
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const clean = (s, max = 400) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max)
  const bodyText = document.body ? String(document.body.innerText || '') : ''
  const boundedText = bodyText
    .split(/\\r?\\n+/)
    .map((line) => line.replace(/\\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\\n')
    .slice(0, 12000)

  const headings = []
  for (const h of document.querySelectorAll('h1, h2, h3')) {
    if (headings.length >= 20) break
    if (!isVisible(h)) continue
    const text = clean(h.innerText, 200)
    if (text) headings.push(text)
  }

  const links = []
  const seenHref = new Set()
  for (const a of document.querySelectorAll('a[href]')) {
    if (links.length >= 40) break
    if (!isVisible(a)) continue
    let href = ''
    try {
      href = new URL(a.getAttribute('href') || '', location.href).href
    } catch {
      continue
    }
    if (!/^https?:/i.test(href) || seenHref.has(href)) continue
    const text = clean(a.innerText || a.getAttribute('aria-label') || a.title, 180)
    if (!text) continue
    seenHref.add(href)
    const container = a.closest('article, li, section, .result, [data-result], tr, p, div')
    const snippet = container ? clean(container.innerText, 260) : ''
    const inMain = Boolean(a.closest('main, article, [role="main"], .results, #results'))
    links.push({ text, href, snippet, inMain })
  }

  const passwordInputs = [...document.querySelectorAll('input[type="password"]')].filter(isVisible)
  const hasPasswordInput = passwordInputs.length > 0
  const hasLoginForm =
    hasPasswordInput ||
    [...document.querySelectorAll('form')].some((form) => {
      if (!isVisible(form)) return false
      const action = String(form.getAttribute('action') || '').toLowerCase()
      const text = clean(form.innerText, 200).toLowerCase()
      return /login|signin|sign-in|auth/.test(action) && /password|密码|登录|sign in|log in/.test(text)
    })

  const hasCaptcha = Boolean(
    document.querySelector(
      '.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], [id*="captcha" i], [class*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], altcha-widget',
    ),
  )

  const hasNoResultsCue = [...document.querySelectorAll(
    '[data-no-results], .no-results, .empty-results, #no-results',
  )].some(isVisible)

  let getSearchForm = null
  for (const form of document.querySelectorAll('form')) {
    if (!isVisible(form)) continue
    const method = String(form.getAttribute('method') || 'get').trim().toLowerCase()
    if (method !== 'get') continue
    const input = form.querySelector(
      'input[type="search"], input[name="q"], input[name="query"], input[name="s"], input[name="search"], input[name="keyword"]',
    )
    if (!input || !isVisible(input)) continue
    const name = String(input.getAttribute('name') || '').trim()
    if (!name) continue
    let actionUrl = location.href
    try {
      actionUrl = new URL(form.getAttribute('action') || location.href, location.href).href
    } catch {
      continue
    }
    getSearchForm = { actionUrl, inputName: name }
    break
  }

  return {
    url: String(location.href),
    title: clean(document.title, 300),
    lang: clean(document.documentElement?.lang || '', 32),
    text: boundedText,
    headings,
    links,
    getSearchForm,
    signals: {
      hasPasswordInput,
      hasLoginForm,
      hasCaptcha,
      hasNoResultsCue,
    },
    fetchedAt: Date.now(),
  }
})()`

function abortError(reason) {
  if (reason instanceof Error) return reason
  const err = new Error('后台检索已取消')
  err.name = 'AbortError'
  return err
}

function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason))
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createBackgroundBrowser(electron, options = {}) {
  const settleMs = Number.isFinite(options.settleMs) ? Math.max(0, options.settleMs) : 120
  const verifyHook = typeof options.onStage === 'function' ? options.onStage : null
  const activeControllers = new Set()
  const pendingCleanups = new Set()
  let runSeq = 0
  let lastTelemetry = null

  function assertSupported() {
    if (!electron?.BrowserWindow || !electron?.session?.fromPartition) {
      throw Error('当前环境不支持后台浏览器检索，已停止，未回退到前台操作。')
    }
  }

  async function run(rawRequest, externalSignal, onProgress) {
    assertSupported()
    const request = rawRequest?.policy
      ? rawRequest
      : normalizeBackgroundSearchRequest(rawRequest, {
          allowLoopbackHttp: options.allowLoopbackHttp === true,
        })
    if (request.error) {
      throw Error(request.error)
    }
    const policy = Object.freeze({
      ...request.policy,
      allowedHosts: Object.freeze([...request.policy.allowedHosts]),
      allowedPorts: Object.freeze([...request.policy.allowedPorts]),
      allowedMethods: Object.freeze(['GET', 'HEAD']),
      readonly: true,
    })

    if (externalSignal?.aborted) throw abortError(externalSignal.reason)

    const generation = ++runSeq
    const startedAt = Date.now()
    const partition = 'temp:skydive-bg-' + randomUUID()

    const internalController = new AbortController()
    activeControllers.add(internalController)
    const onExternalAbort = () => internalController.abort(externalSignal.reason)
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    const signal = internalController.signal

    const ephemeralSession = electron.session.fromPartition(partition, { cache: false })
    const blockedEvents = []
    let disposed = false
    let hardBlock = null
    let hardBlockWaiter = null
    let httpStatus = 0
    let lastMainUrl = request.entryUrl
    let bw = null
    let storageCleared = false
    let cacheCleared = false

    const isStale = () => disposed || signal.aborted

    const recordBlocked = (kind, url = '', extra = {}) => {
      if (isStale()) return
      if (blockedEvents.length < 25) {
        blockedEvents.push({
          kind,
          url: String(url || '').slice(0, 500),
          ...extra,
          at: Date.now(),
        })
      }
    }

    const triggerHardBlock = (code, detail = '') => {
      if (isStale()) return
      if (!hardBlock) {
        hardBlock = { code, detail: String(detail || '').slice(0, 300) }
      }
      if (hardBlockWaiter) {
        const resolve = hardBlockWaiter
        hardBlockWaiter = null
        resolve(hardBlock)
      }
      try {
        if (bw && !bw.isDestroyed()) bw.webContents.stop()
      } catch {
        // Ignore stop errors during concurrent teardown.
      }
    }

    // Strict permission blocking on the isolated session.
    ephemeralSession.setPermissionCheckHandler(() => false)
    ephemeralSession.setPermissionRequestHandler((_wc, permission, callback) => {
      recordBlocked('permission', '', { permission: String(permission || '') })
      callback(false)
    })
    ephemeralSession.setDevicePermissionHandler?.(() => false)

    // Unconditionally cancel all file downloads.
    const onWillDownload = (_event, item) => {
      const url = typeof item?.getURL === 'function' ? item.getURL() : ''
      const filename = typeof item?.getFilename === 'function' ? item.getFilename() : ''
      try {
        item?.cancel?.()
      } catch {
        // Best-effort cancel.
      }
      recordBlocked('download', url, { filename })
      triggerHardBlock('download', filename || url)
    }
    ephemeralSession.on('will-download', onWillDownload)

    // Request-level scope and read-only HTTP method enforcement.
    ephemeralSession.webRequest.onBeforeRequest((details, callback) => {
      if (isStale()) {
        callback({ cancel: true })
        return
      }
      const method = String(details.method || 'GET').toUpperCase()
      const url = String(details.url || '')
      const resourceType = String(details.resourceType || '')

      if (url === 'about:blank' && resourceType === 'mainFrame') {
        callback({ cancel: false })
        return
      }

      if (BLOCKED_RESOURCE_TYPES.has(resourceType.toLowerCase())) {
        recordBlocked('blocked_resource_type', url, { resourceType })
        callback({ cancel: true })
        return
      }

      if (!isReadOnlyMethod(method)) {
        recordBlocked('non_readonly_method', url, { method, resourceType })
        callback({ cancel: true })
        if (resourceType === 'mainFrame') {
          triggerHardBlock('side_effect_method', `${method} ${url}`)
        }
        return
      }

      const check = isBackgroundUrlAllowed(url, policy)
      if (!check.allowed) {
        const kind = check.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_request'
        recordBlocked(kind, url, { reason: check.reason, resourceType })
        callback({ cancel: true })
        if (resourceType === 'mainFrame') {
          triggerHardBlock(
            check.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_navigation',
            url,
          )
        }
        return
      }

      callback({ cancel: false })
    })

    ephemeralSession.webRequest.onBeforeSendHeaders((details, callback) => {
      if (isStale()) {
        callback({ cancel: true })
        return
      }
      const headers = details.requestHeaders || {}
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'service-worker') {
          recordBlocked('service_worker', String(details.url || ''), {
            resourceType: String(details.resourceType || ''),
          })
          callback({ cancel: true })
          return
        }
      }
      callback({ cancel: false })
    })

    ephemeralSession.webRequest.onBeforeRedirect((details) => {
      if (isStale()) return
      const target = String(details.redirectURL || '')
      const resourceType = String(details.resourceType || '')
      const check = isBackgroundUrlAllowed(target, policy)
      if (!check.allowed) {
        recordBlocked('out_of_scope_redirect', target, {
          from: String(details.url || '').slice(0, 300),
          statusCode: details.statusCode,
          resourceType,
          reason: check.reason,
        })
        if (resourceType === 'mainFrame') {
          triggerHardBlock(
            check.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_redirect',
            target,
          )
        }
      }
    })

    ephemeralSession.webRequest.onHeadersReceived((details, callback) => {
      if (isStale()) {
        callback({ cancel: true })
        return
      }
      if (details.resourceType === 'mainFrame') {
        httpStatus = Number(details.statusCode || 0)
        lastMainUrl = String(details.url || lastMainUrl)
      }
      callback({ cancel: false })
    })

    // Create strictly hidden, non-focusable, sandboxed BrowserWindow.
    bw = new electron.BrowserWindow({
      width: 1280,
      height: 800,
      show: false,
      focusable: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        session: ephemeralSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        autoplayPolicy: 'user-gesture-required',
        backgroundThrottling: false,
        spellcheck: false,
        enableWebSQL: false,
        webviewTag: false,
      },
    })

    const wc = bw.webContents
    try {
      wc.audioMuted = true
      wc.setAudioMuted?.(true)
      wc.setBackgroundThrottling?.(false)
    } catch {
      // Ignore if test double omits muting helpers.
    }

    // Block all popups / new windows.
    wc.setWindowOpenHandler(({ url }) => {
      recordBlocked('popup', url)
      return { action: 'deny' }
    })

    // Block out-of-scope navigations and external protocols.
    wc.on('will-navigate', (event, url) => {
      if (isStale()) {
        event.preventDefault()
        return
      }
      const check = isBackgroundUrlAllowed(url, policy)
      if (!check.allowed) {
        event.preventDefault()
        const code = check.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_navigation'
        recordBlocked(code, url, { reason: check.reason })
        triggerHardBlock(code, url)
      }
    })

    wc.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
      if (isStale()) {
        event.preventDefault()
        return
      }
      const check = isBackgroundUrlAllowed(url, policy)
      if (!check.allowed) {
        event.preventDefault()
        const code = check.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_redirect'
        recordBlocked(code, url, { isMainFrame: Boolean(isMainFrame), reason: check.reason })
        if (isMainFrame !== false) {
          triggerHardBlock(code, url)
        }
      }
    })

    // Cancel HTTP Basic/Digest auth prompts immediately without prompting or supplying credentials.
    wc.on('login', (event, details, _authInfo, callback) => {
      event.preventDefault()
      try {
        callback?.()
      } catch {
        // Ignore if already settled.
      }
      const url = details?.url || lastMainUrl
      recordBlocked('login', url)
      triggerHardBlock('login_required', url)
    })

    wc.on('will-attach-webview', (event) => {
      event.preventDefault()
      recordBlocked('webview', '')
    })

    wc.on('certificate-error', (event, url, _error, _certificate, callback) => {
      event.preventDefault()
      try {
        callback?.(false)
      } catch {
        // Ignore.
      }
      recordBlocked('cert_error', url)
      triggerHardBlock('cert_error', url)
    })

    wc.on('render-process-gone', () => {
      triggerHardBlock('renderer_gone', '')
    })

    const onAbortCleanup = () => {
      try {
        if (bw && !bw.isDestroyed()) bw.webContents.stop()
      } catch {
        // Ignore.
      }
    }
    signal.addEventListener('abort', onAbortCleanup, { once: true })

    const deadline = startedAt + request.timeoutMs

    const emitStage = async (stage, extra = {}) => {
      if (isStale()) throw abortError(signal.reason)
      const payload = {
        stage,
        domain: request.domain,
        entryUrl: request.entryUrl,
        query: request.query,
        partition,
        generation,
        ...extra,
      }
      onProgress?.(payload)
      if (verifyHook) await verifyHook(payload, signal)
      if (isStale()) throw abortError(signal.reason)
    }

    const loadAndSettle = async (targetUrl) => {
      const check = isBackgroundUrlAllowed(targetUrl, policy)
      if (!check.allowed) {
        const code = check.reason === 'external_protocol' ? 'external_protocol' : 'out_of_scope_navigation'
        recordBlocked(code, targetUrl, { reason: check.reason })
        triggerHardBlock(code, targetUrl)
        return { blocked: true }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { timedOut: true }

      httpStatus = 0
      lastMainUrl = check.url

      return await new Promise((resolve, reject) => {
        let settled = false
        let timeoutTimer = null
        let finishTimer = null

        const cleanupListeners = () => {
          clearTimeout(timeoutTimer)
          clearTimeout(finishTimer)
          signal.removeEventListener('abort', onAbort)
          wc.removeListener('did-finish-load', onFinishLoad)
          wc.removeListener('did-fail-load', onFailLoad)
          if (hardBlockWaiter === onHardBlock) hardBlockWaiter = null
        }

        const done = (value, isError = false) => {
          if (settled) return
          settled = true
          cleanupListeners()
          if (isError) reject(value)
          else resolve(value)
        }

        const onAbort = () => done(abortError(signal.reason), true)
        const onHardBlock = () => done({ blocked: true })
        const onFinishLoad = () => {
          if (hardBlock) return done({ blocked: true })
          const waitMs = Math.min(settleMs, Math.max(0, deadline - Date.now()))
          clearTimeout(finishTimer)
          finishTimer = setTimeout(() => {
            if (hardBlock) done({ blocked: true })
            else done({ loaded: true })
          }, waitMs)
        }
        const onFailLoad = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
          if (isMainFrame === false) return
          if (signal.aborted) return done(abortError(signal.reason), true)
          if (hardBlock) return done({ blocked: true })
          // Wait briefly for concurrent will-download / will-redirect / login handlers.
          clearTimeout(finishTimer)
          finishTimer = setTimeout(() => {
            if (signal.aborted) return done(abortError(signal.reason), true)
            if (hardBlock) return done({ blocked: true })
            if (Date.now() >= deadline) return done({ timedOut: true })
            done({ failed: true, errorCode, errorDescription, url: validatedURL })
          }, 25)
        }

        if (signal.aborted) return done(abortError(signal.reason), true)
        if (hardBlock) return done({ blocked: true })

        hardBlockWaiter = onHardBlock
        signal.addEventListener('abort', onAbort, { once: true })
        wc.on('did-finish-load', onFinishLoad)
        wc.on('did-fail-load', onFailLoad)
        timeoutTimer = setTimeout(() => {
          try {
            if (bw && !bw.isDestroyed()) wc.stop()
          } catch {
            // Ignore.
          }
          done({ timedOut: true })
        }, remaining)

        wc.loadURL(check.url, {
          extraHeaders: 'Cache-Control: no-cache\nPragma: no-cache\n',
        }).catch((err) => {
          if (settled) return
          if (signal.aborted) return done(abortError(signal.reason), true)
          if (hardBlock) return done({ blocked: true })
          if (Date.now() >= deadline) return done({ timedOut: true })
          // Let did-fail-load or a short tick catch concurrent hard blocks.
          clearTimeout(finishTimer)
          finishTimer = setTimeout(() => {
            if (signal.aborted) return done(abortError(signal.reason), true)
            if (hardBlock) return done({ blocked: true })
            if (Date.now() >= deadline) return done({ timedOut: true })
            done({ failed: true, errorDescription: err?.message || 'load_failed' })
          }, 25)
        })
      })
    }

    const extractSnapshot = async () => {
      if (isStale()) throw abortError(signal.reason)
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { timedOut: true }
      const raw = await new Promise((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve({ timedOut: true })
          }
        }, remaining)
        const onAbort = () => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            reject(abortError(signal.reason))
          }
        }
        signal.addEventListener('abort', onAbort, { once: true })
        wc.executeJavaScript(EXTRACT_SNAPSHOT_SCRIPT, false).then(
          (snapshot) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve({ snapshot })
          },
          (err) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted) reject(abortError(signal.reason))
            else resolve({ error: err })
          },
        )
      })
      if (isStale()) throw abortError(signal.reason)
      return raw
    }

    const buildResult = (snapshot, extraNet = {}) => {
      const result = verifyBackgroundSnapshot(snapshot, { ...request, policy }, {
        httpStatus,
        hardBlock,
        blockedEvents,
        finalUrl: snapshot?.url || lastMainUrl,
        ...extraNet,
      })
      return {
        ...result,
        partition,
        generation,
        durationMs: Date.now() - startedAt,
      }
    }

    try {
      await emitStage('loading', { url: request.entryUrl })
      const firstLoad = await loadAndSettle(request.entryUrl)
      if (isStale()) throw abortError(signal.reason)

      if (firstLoad.timedOut) return buildResult(null, { timedOut: true })
      if (firstLoad.blocked || hardBlock) return buildResult(null)
      if (firstLoad.failed) {
        return buildResult(null, {
          hardBlock: { code: 'load_failed', detail: firstLoad.errorDescription || '' },
        })
      }

      await emitStage('verifying', { url: wc.getURL?.() || lastMainUrl })
      const firstExtract = await extractSnapshot()
      if (firstExtract.timedOut) return buildResult(null, { timedOut: true })
      if (hardBlock) return buildResult(firstExtract.snapshot || null)

      let activeSnapshot = firstExtract.snapshot || null
      let activeResult = buildResult(activeSnapshot)
      let openedResultUrl = null

      // If the entry page is an unrelated landing page with a same-origin GET search form,
      // construct the read-only GET query URL and load it within the same approved scope.
      if (
        activeResult.status === 'unrelated' &&
        activeSnapshot?.getSearchForm &&
        deadline - Date.now() > 150
      ) {
        const searchTarget = URL.parse(activeSnapshot.getSearchForm.actionUrl)
        if (searchTarget) {
          searchTarget.searchParams.set(activeSnapshot.getSearchForm.inputName, request.query)
          const searchUrl = searchTarget.href
          if (searchUrl !== activeSnapshot.url && isBackgroundUrlAllowed(searchUrl, policy).allowed) {
            await emitStage('loading', { url: searchUrl })
            const searchLoad = await loadAndSettle(searchUrl)
            if (isStale()) throw abortError(signal.reason)
            if (searchLoad.timedOut) return buildResult(null, { timedOut: true })
            if (searchLoad.blocked || hardBlock) return buildResult(null)
            if (searchLoad.failed) return buildResult(null, { hardBlock: { code: 'load_failed' } })
            await emitStage('verifying', { url: wc.getURL?.() || searchUrl })
            const searchExtract = await extractSnapshot()
            if (searchExtract.timedOut) return buildResult(null, { timedOut: true })
            if (hardBlock) return buildResult(searchExtract.snapshot || null)
            activeSnapshot = searchExtract.snapshot || null
            activeResult = buildResult(activeSnapshot)
          }
        }
      }

      // Optionally open the top in-scope matching result link (never outside approved scope).
      if (
        request.maxResultOpens > 0 &&
        !hardBlock &&
        activeSnapshot &&
        (activeResult.status === 'matched' || activeResult.status === 'unrelated') &&
        deadline - Date.now() > 150
      ) {
        const followUp = selectFollowUpLink(activeSnapshot, request, policy)
        if (followUp && isBackgroundUrlAllowed(followUp.url, policy).allowed) {
          await emitStage('following_result', { url: followUp.url })
          const detailLoad = await loadAndSettle(followUp.url)
          if (isStale()) throw abortError(signal.reason)
          if (detailLoad.timedOut) return buildResult(null, { timedOut: true, openedResultUrl: followUp.url })
          if (detailLoad.blocked || hardBlock) return buildResult(null, { openedResultUrl: followUp.url })
          if (!detailLoad.failed) {
            await emitStage('verifying', { url: wc.getURL?.() || followUp.url })
            const detailExtract = await extractSnapshot()
            if (detailExtract.timedOut) {
              return buildResult(null, { timedOut: true, openedResultUrl: followUp.url })
            }
            if (hardBlock) {
              return buildResult(detailExtract.snapshot || null, { openedResultUrl: followUp.url })
            }
            if (detailExtract.snapshot) {
              openedResultUrl = followUp.url
              const detailResult = buildResult(detailExtract.snapshot, { openedResultUrl })
              if (detailResult.status === 'matched' || detailResult.status === 'blocked' || activeResult.status !== 'matched') {
                activeResult = detailResult
              } else {
                activeResult = { ...activeResult, openedResultUrl }
              }
            }
          }
        }
      }

      // Small abort check before returning final result.
      await waitAbortable(0, signal)
      return activeResult
    } finally {
      disposed = true
      activeControllers.delete(internalController)
      externalSignal?.removeEventListener('abort', onExternalAbort)
      signal.removeEventListener('abort', onAbortCleanup)

      try {
        ephemeralSession.removeListener?.('will-download', onWillDownload)
        ephemeralSession.off?.('will-download', onWillDownload)
      } catch {
        // Ignore.
      }
      try {
        ephemeralSession.webRequest.onBeforeRequest(null)
        ephemeralSession.webRequest.onBeforeSendHeaders(null)
        ephemeralSession.webRequest.onBeforeRedirect(null)
        ephemeralSession.webRequest.onHeadersReceived(null)
      } catch {
        // Ignore.
      }
      try {
        if (bw && !bw.isDestroyed()) {
          bw.webContents.stop()
          bw.destroy()
        }
      } catch {
        // Ignore.
      }

      const cleanupPromise = Promise.allSettled([
        ephemeralSession.clearStorageData?.(),
        ephemeralSession.clearCache?.(),
        ephemeralSession.clearAuthCache?.(),
        ephemeralSession.clearHostResolverCache?.(),
      ])
      pendingCleanups.add(cleanupPromise)
      let storageRes, cacheRes
      try {
        ;[storageRes, cacheRes] = await cleanupPromise
        storageCleared = storageRes?.status === 'fulfilled'
        cacheCleared = cacheRes?.status === 'fulfilled'
        lastTelemetry = {
          partition,
          generation,
          destroyed: !bw || bw.isDestroyed(),
          storageCleared,
          cacheCleared,
          aborted: signal.aborted,
          durationMs: Date.now() - startedAt,
        }
      } finally {
        pendingCleanups.delete(cleanupPromise)
      }
    }
  }

  function cancel() {
    for (const controller of [...activeControllers]) {
      try {
        controller.abort(abortError())
      } catch {
        // Ignore.
      }
    }
    activeControllers.clear()
  }

  async function whenIdle() {
    while (pendingCleanups.size > 0) {
      await Promise.allSettled([...pendingCleanups])
    }
  }

  return {
    run,
    cancel,
    dispose: cancel,
    whenIdle,
    activeCount: () => activeControllers.size,
    lastRunTelemetry: () => (lastTelemetry ? { ...lastTelemetry } : null),
  }
}
