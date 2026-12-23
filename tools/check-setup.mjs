// Exercise the installed UI with a disposable profile, no real key, mic, desktop capture or model request.
import { _electron } from 'playwright-core'
import { join } from 'node:path'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const profile = await mkdtemp(join(tmpdir(), 'open-skydive-connect-'))
const exe = process.env.SKYDIVE_TEST_EXECUTABLE
const flags = [
  '--user-data-dir=' + profile,
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
]
// Tests never need access to a real macOS Keychain.
if (process.platform === 'darwin') flags.push('--use-mock-keychain')
if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')
const CLEAN_ENV = {
  BASE_URL: '',
  AUTH_TOKEN: '',
  OPENAI_BASE_URL: '',
  OPENAI_API_KEY: '',
  OPENAI_REALTIME_MODEL: '',
  OPENAI_REALTIME_VOICE: '',
  SKYDIVE_PROVIDER: '',
  SKYDIVE_MODEL: '',
  SKYDIVE_ALTERNATE_MODEL: '',
  SKYDIVE_EFFORT: '',
  DEEPSEEK_API_KEY: '',
  GEMINI_API_KEY: '',
  GEMINI_MODEL: '',
  GEMINI_LIVE_MODEL: '',
  ANTHROPIC_API_KEY: '',
  ANTHROPIC_MODEL: '',
  CHAT_BASE_URL: '',
  CHAT_API_KEY: '',
  CHAT_MODEL: '',
  OPENROUTER_API_KEY: '',
  OPENROUTER_MODEL: '',
  SKYDIVE_CODEX_ENABLED: '',
  SKYDIVE_CODEX_MODEL: '',
  SKYDIVE_CODEX_EFFORT: '',
  DASHSCOPE_API_KEY: '',
  DASHSCOPE_WORKSPACE_ID: '',
  QWEN_REALTIME_URL: '',
  QWEN_REALTIME_MODEL: '',
  VALEN_API_KEY: '',
  DECISION_BASE_URL: '',
  DECISION_API_KEY: '',
  TYPESAFE_API_KEY: '',
  JEV_API_KEY: '',
}
let app
try {
  const launch = (env = {}) => _electron.launch({
    env: { ...process.env, ...CLEAN_ENV, ...env },
    executablePath: exe || createRequire(import.meta.url)('electron'),
    args: exe ? flags : [...flags, '.'],
    timeout: 30000,
  })
  app = await launch()
  const p = await app.firstWindow()
  p.setDefaultTimeout(6500)
  const $ = (s) => p.locator('#' + s)
  const boot = () => p.evaluate(() => window.sky.call('boot'))
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  await p.waitForSelector('body[data-ready=yes]')
  assert(await $('launch').isVisible())
  const mac = process.platform === 'darwin'
  if (mac) {
    assert(await $('macIntro').isVisible())
    assert(await $('welcome').isHidden())
    await app.evaluate(({ systemPreferences }) => {
      systemPreferences.isTrustedAccessibilityClient = () => globalThis.granted === true
      systemPreferences.getMediaAccessStatus = (kind) =>
        kind === 'screen' && globalThis.granted ? 'granted' : 'not-determined'
      systemPreferences.askForMediaAccess = () => { throw Error('Unexpected microphone request') }
    })
    await $('macNext').click()
    await $('macAccess').waitFor()
    assert(await $('macNext').isDisabled())
    await p.reload()
    await $('macAccess').waitFor()
    await app.evaluate(() => { globalThis.granted = true })
    await $('macCheck').click()
    await $('macNext').click()
    await $('macMicPermission').waitFor()
    await $('macNext').click()
    assert(await $('macKeys').isVisible())
    await $('macNext').click()
    await $('macNext').click()
    await app.evaluate(({ app }) => app.emit('activate'))
    await $('macText').waitFor()
    assert.equal((await boot()).settings.desktop, false)
    await $('macModels').click()
    assert(await $('launchCredentials').isHidden())
    assert(await $('launchCodexPanel').isHidden())
    await $('launchApiKey').click()
  }
  if ((await boot()).standby) await $('launchBack').click()
  if (!mac) {
    assert(await $('launchDemo').isVisible())
    assert(await $('launchKey').isHidden())
    await $('welcomeDesktop').click()
  }
  for (const id of ['launchCodex', 'launchApiKey', 'launchLocal', 'launchCustom'])
    assert(await $(id).isVisible())
  assert.equal(await $('launchApiKey').getAttribute('aria-pressed'), 'true')
  for (const id of ['launchOpenAI', 'launchDeepSeek', 'launchGemini', 'launchNvidia', 'launchAnthropic', 'launchOpenRouter'])
    assert(await $(id).isVisible())
  // A late result must not appear in a new settings form. No network or real keys.
  await app.evaluate(() => {
    globalThis.savedWebSocket = globalThis.WebSocket
    globalThis.WebSocket = class extends EventTarget {
      readyState = 1
      constructor() {
        super()
        globalThis.probeSocket = this
        setTimeout(() => this.dispatchEvent(new Event('open')), 0)
      }
      send(data) { this.sent = JSON.parse(data).type }
      close() { this.readyState = 3 }
    }
  })
  try {
    await $('launchQwen').click()
    assert(await $('settings').isHidden())
    assert(await $('launchModels').isHidden())
    assert(await $('launchKey').isVisible())
    assert(await $('launchOptions').isHidden())
    assert(await $('launchSaveApiKey').isDisabled())
    await $('launchKey').fill('sk-ws-test-fixture-only')
    assert(await $('launchSaveApiKey').isEnabled())
    assert(await $('launchTest').isEnabled())
    await $('launchGemini').click()
    assert.equal(await $('launchKey').inputValue(), '')
    await $('launchQwen').click()
    await $('launchSettings').click()
    await $('qwenKey').fill('test-fixture-only')
    await $('qwenModelPreset').selectOption('qwen3.5-omni-flash-realtime')
    await $('qwenVoicePreset').selectOption('Mia')
    assert.equal(await $('qwenVoice').inputValue(), 'Mia')
    await $('testQwen').click()
    await p.waitForFunction(() => document.getElementById('qwenForm').inert)
    await $('closeSettings').click()
    await $('launchSettings').click()
    assert.equal(await app.evaluate(() => {
      const socket = globalThis.probeSocket
      socket.dispatchEvent(new MessageEvent('message', { data: '{"type":"session.updated"}' }))
      return socket.readyState
    }), 3)
    await boot()
    assert.equal(await $('qwenResult').innerText(), '')
    assert.equal(await $('qwenKey').inputValue(), '')
    assert.equal(await $('qwenVoicePreset').inputValue(), 'Tina')
    assert.equal(await $('qwenModelPreset').inputValue(), 'qwen3.8-omni-flash-realtime')
    assert(await $('liveVoiceToggle').isDisabled())
    await $('closeSettings').click()
    await $('launchOpenAI').click()
  } finally {
    await app.evaluate(() => {
      globalThis.WebSocket = globalThis.savedWebSocket
      delete globalThis.savedWebSocket
      delete globalThis.probeSocket
    })
  }
  assert.match(await $('launchTestNote').innerText(), /兼容性测试通过只表示能处理测试请求|only means the model handled the test request/)
  assert.equal(await $('brainSingle').getAttribute('aria-pressed'), 'true')
  assert.equal(await $('launchPrelocate').isChecked(), false)
  if (!(await boot()).defaultVisionSlot) {
    assert(await $('launchKey').isVisible())
    assert.equal(await $('launchOpenAI').getAttribute('aria-pressed'), 'true')
    assert.match(await $('launchKeyHint').innerText(), /gpt-6\.1-terra/)
    assert.match(await $('launchDisclosure').innerText(), /OpenAI/)
    assert.equal(await $('launchKey').getAttribute('type'), 'password')
    assert(await $('launchStart').isDisabled())
    assert(await $('launchTest').isDisabled())
    await app.evaluate(({ shell }) => {
      globalThis.testOriginalFetch = globalThis.fetch
      globalThis.testOriginalOpenExternal = shell.openExternal
      shell.openExternal = async (url) => { globalThis.testKeyUrl = url }
      globalThis.testFetchCount = 0
      globalThis.fetch = async (url, init) => {
        globalThis.testFetchCount++
        const body = JSON.parse(init.body)
        if (url.href === 'https://api.openai.com/v1/responses') {
          if (body.model !== 'gpt-6.1-terra' || !body.input[0]?.content[1]?.image_url ||
              !['Bearer local-openai-only', 'Bearer sk-ambiguous-test-key'].includes(init.headers.Authorization))
            throw Error('Unexpected OpenAI request')
          return Response.json({
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: '{"color":"blue"}' }] }],
          })
        }
        if (url.href === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent') {
          if (init.headers['x-goog-api-key'] !== 'AIzaLocalGeminiTestKey123' ||
              body.contents?.[0]?.parts?.[1]?.inlineData?.mimeType !== 'image/png')
            throw Error('Expected Gemini visual request')
          return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"color":"blue"}' }] } }],
          })
        }
        if (url.href !== 'https://api.deepseek.com/chat/completions') throw Error('Unexpected host')
        if (body.model !== 'deepseek-flash' || body.messages[0].content[1]?.type !== 'image_url')
          throw Error('Expected DeepSeek visual request')
        if (init.headers.Authorization !== 'Bearer local-setup-only') return new Response(null, { status: 401 })
        return Response.json({
          choices: [{ message: { content: '{"color":"blue"}' }, finish_reason: 'stop' }],
        })
      }
    })
    try {
      await $('launchCreateKey').click()
      assert.equal(await app.evaluate(() => globalThis.testKeyUrl), 'https://platform.openai.com/api-keys')
      // Shared sk- prefix must require explicit provider confirmation before any probe is sent.
      await $('launchKey').fill('sk-ambiguous-test-key')
      assert(await $('launchKeyDetect').isVisible())
      assert.match(await $('launchKeyDetect').innerText(), /api\.openai\.com/)
      assert.match(await $('launchKeyDetect').innerText(), /api\.deepseek\.com/)
      assert(await $('launchTest').isDisabled())
      assert(await $('launchStart').isDisabled())
      assert.equal(await app.evaluate(() => globalThis.testFetchCount), 0)
      await $('launchKeyDetect').locator('button', { hasText: 'OpenAI' }).click()
      assert(await $('launchTest').isEnabled())
      // In-place replacing with another sk- key must immediately revoke prior confirmation.
      await $('launchKey').fill('sk-second-ambiguous-key')
      assert(await $('launchKeyDetect').isVisible())
      assert(await $('launchTest').isDisabled())
      assert(await $('launchStart').isDisabled())
      assert.equal(await app.evaluate(() => globalThis.testFetchCount), 0)
      await $('launchKey').fill('sk-ambiguous-test-key')
      await $('launchKeyDetect').locator('button', { hasText: 'OpenAI' }).click()
      assert(await $('launchTest').isEnabled())
      await $('launchTest').click()
      await p.waitForFunction(() => !document.querySelector('#launchTest').disabled)
      assert.match(await $('launchTestResult').innerText(), /图片测试通过|Image test passed/)
      await $('launchKey').fill('nvapi-local-test-key')
      assert(await $('launchTest').isDisabled())
      const countBeforeNvidia = await app.evaluate(() => globalThis.testFetchCount)
      await $('launchKeyDetect').locator('button', { hasText: 'NVIDIA' }).click()
      assert.equal(await $('launchNvidia').getAttribute('aria-pressed'), 'true')
      assert.match(await $('launchKeyHint').innerText(), /integrate\.api\.nvidia\.com/)
      assert.match(await $('launchDisclosure').innerText(), /NVIDIA NIM/)
      assert(await $('launchTest').isEnabled())
      assert.equal(await app.evaluate(() => globalThis.testFetchCount), countBeforeNvidia)
      await $('launchOpenAI').click()
      assert.equal(await $('launchKey').inputValue(), '')
      // AIza prefix locally recommends Gemini without sending until user confirms and clicks Test.
      const countBeforeGemini = await app.evaluate(() => globalThis.testFetchCount)
      await $('launchKey').fill('AIzaLocalGeminiTestKey123')
      assert(await $('launchKeyDetect').isVisible())
      assert.match(await $('launchKeyDetect').innerText(), /generativelanguage\.googleapis\.com/)
      assert(await $('launchTest').isDisabled())
      assert.equal(await app.evaluate(() => globalThis.testFetchCount), countBeforeGemini)
      await $('launchKeyDetect').locator('button', { hasText: 'Gemini' }).click()
      assert.equal(await $('launchGemini').getAttribute('aria-pressed'), 'true')
      assert.match(await $('launchKeyHint').innerText(), /gemini-helium/)
      await $('launchPresets').getByText('gemini-4-carbon').click()
      await $('launchCreateKey').click()
      assert.equal(await app.evaluate(() => globalThis.testKeyUrl), 'https://aistudio.google.com/apikey')
      await $('launchTest').click()
      await p.waitForFunction(() => !document.querySelector('#launchTest').disabled)
      assert.match(await $('launchTestResult').innerText(), /图片测试通过|Image test passed/)
      await $('launchModelId').fill('my-gemini-model')
      assert(await $('launchTestResult').isHidden())
      assert.match(await $('launchKeyHint').innerText(), /my-gemini-model/)
      await $('launchOpenAI').click()
      assert.equal(await $('launchModelId').inputValue(), '')
      assert.equal(await $('launchKey').inputValue(), '')
      await $('launchKey').fill('local-openai-only')
      await $('launchTest').click()
      await p.waitForFunction(() => !document.querySelector('#launchTest').disabled)
      assert.match(await $('launchTestResult').innerText(), /图片测试通过|Image test passed/)
      await $('launchDeepSeek').click()
      assert.equal(await $('launchKey').inputValue(), '')
      assert(await $('launchTestResult').isHidden())
      await $('launchCreateKey').click()
      assert.equal(await app.evaluate(() => globalThis.testKeyUrl), 'https://platform.deepseek.com/api_keys')
      await $('launchKey').fill('local-invalid-key')
      await $('launchTest').click()
      await p.waitForFunction(() => document.querySelector('#launchTestResult').dataset.error === 'yes')
      assert.match(await $('launchTestResult').innerText(), /拒绝了这个密钥|provider rejected this key/)
      assert.equal(await $('launchKey').inputValue(), 'local-invalid-key')
      await $('launchKey').fill('local-setup-only')
      assert(await $('launchTestResult').isHidden())
      await $('launchTest').click()
      await p.waitForFunction(() => !document.querySelector('#launchTest').disabled)
      assert.match(await $('launchTestResult').innerText(), /图片测试通过|Image test passed/)
      assert.equal((await boot()).connection.source, 'default')
      assert.equal((await boot()).settings.desktop, false)
    } finally {
      await app.evaluate(({ shell }) => {
        globalThis.fetch = globalThis.testOriginalFetch
        shell.openExternal = globalThis.testOriginalOpenExternal
        delete globalThis.testOriginalFetch
        delete globalThis.testOriginalOpenExternal
        delete globalThis.testKeyUrl
        delete globalThis.testFetchCount
      })
    }
    await $('launchOpenAI').click()
    assert(await $('launchTestResult').isHidden())
    assert.equal(await $('launchKey').inputValue(), '')
    await $('launchSettings').click()
    assert.equal(await $('provider').inputValue(), 'openai')
    assert(await $('openaiModel').isVisible())
    assert.equal(await $('openaiModel').inputValue(), 'gpt-6.1-terra')
    assert(await $('createProviderKey').isVisible())
    assert.equal(await $('apiKey').getAttribute('type'), 'password')
    assert(await $('modelId').isHidden())
    await $('closeSettings').click()
  }
  await $('launchBack').click()
  if (mac) await $('macMenu').click()
  // Keep the real pointer stationary. A simulated mouse can snap back to
  // the OS pointer and correctly trigger takeover mid-command on macOS.
  await p.bringToFront()
  const before = await boot()
  await $(mac ? 'macExample' : 'launchDemo').evaluate((button) => button.click())
  await p.waitForFunction(() => document.querySelector('#feedback').dataset.phase === 'done').catch(async (error) => {
    throw Error('The offline demo did not finish: ' + await $('status').textContent(), { cause: error })
  })
  assert.equal(await $('title').inputValue(), 'Golden Hour')
  assert.equal(await $('ink').locator('ellipse').count(), 1)
  await $('guideDesktop').click()
  assert.equal(await $('mode').inputValue(), 'local')
  assert.equal(await $('guide').isChecked(), true)
  assert.equal(await $('target').inputValue(), 'desktop')
  assert.equal((await boot()).settings.desktop, false)
  await $('closeSettings').click()
  if (!before.voice) {
    assert(await $('setupVoice').isVisible())
    await $('setupVoice').click()
    assert(await $('voiceBox').isVisible())
    if (before.canInstallVoice) {
      assert(await $('downloadVoice').isEnabled())
      assert.match(await $('voiceNote').innerText(), /134 MB/)
    }
    await $('closeSettings').click()
  }
  await $('connection').click()
  assert.equal(await $('modelHelp').evaluate((node) => node.open), true)
  await $('closeSettings').click()
  assert.equal(before.connection.source, 'default')
  await $('config').click()
  await $('modelHelp').locator('summary').click()
  await $('provider').selectOption('ollama')
  assert.match(await $('testNote').innerText(), /内网 IP|private IP/)
  assert.match(await $('testNote').innerText(), /明文传输|unencrypted/)
  await $('provider').selectOption('proxy')
  const demo = 'local-test-value-000'
  assert.equal(await $('apiProtocol').inputValue(), 'responses')
  await $('modelId').fill('deepseek-v4.1-flash')
  await $('baseUrl').fill('http://not-local.invalid')
  await $('apiKey').fill(demo)
  await $('testConnection').click()
  await $('connectionError').waitFor()
  assert.equal((await boot()).connection.source, 'default')
  assert.equal(await $('apiKey').inputValue(), demo)
  await $('saveConnection').click()
  await $('connectionError').waitFor()
  assert.equal((await boot()).connection.source, 'default')
  assert.equal(await $('apiKey').inputValue(), '')
  // Stub the main-process transport. Never contact an external service.
  await app.evaluate(() => {
    globalThis.testOriginalFetch = globalThis.fetch
    globalThis.fetch = async () =>
      Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
      })
  })
  try {
    await $('baseUrl').fill('http://127.0.0.1:1/v1')
    await $('apiKey').fill(demo)
    await $('testConnection').click()
    await p.waitForFunction(() => !document.querySelector('#testConnection').disabled)
    assert(await $('testResult').isVisible())
    assert.match(await $('testResult').innerText(), /主模型已回复|primary model replied/)
    assert.equal(await $('apiKey').inputValue(), demo)
    assert.equal((await boot()).connection.source, 'default')
    assert.equal((await boot()).mode, 'local')
    await $('baseUrl').fill('https://example.invalid/v1')
    assert.equal(await $('apiKey').inputValue(), '')
    assert(await $('testResult').isHidden())
  } finally {
    await app.evaluate(() => {
      globalThis.fetch = globalThis.testOriginalFetch
      delete globalThis.testOriginalFetch
    })
  }
  await $('secondModel').fill('example-vision')
  if (process.env.SKYDIVE_SCREENSHOTS) {
    await $('settings').screenshot({ path: join(process.env.SKYDIVE_SCREENSHOTS, 'setup.png') })
  }
  await $('apiKey').fill(demo)
  await $('saveConnection').click()
  await p.waitForFunction(() => document.getElementById('mode').value === 'alternate')
  const after = await boot()
  assert.equal(after.connection.source, 'session')
  assert.equal(after.mode, 'local')
  assert(!JSON.stringify(after).includes(demo))
  assert.equal(after.alternate.model, 'example-vision')
  assert.equal(after.defaultVisionSlot, 'alternate')
  assert.equal(await $('apiKey').inputValue(), '')
  assert(!(await readdir(profile)).includes('connection.json'))
  await $('mode').selectOption('alternate')
  assert((await $('notice').innerText()).includes('example.invalid'))
  await $('apply').click()
  await p.waitForFunction(() => document.querySelector('#model').innerText === 'example-vision')
  await $('config').click()
  await $('modelHelp').locator('summary').click()
  assert.match(await $('clearConnection').innerText(), /清除临时连接|Clear temporary connection/i)
  await $('clearConnection').click()
  await p.waitForFunction(() => document.querySelector('#mode').value === 'local')
  const afterClear = await boot()
  assert.equal(afterClear.connection.source, 'default')
  assert.equal(afterClear.mode, 'local')
  assert.equal(before.model, afterClear.model)
  assert.equal(before.vision, afterClear.vision)
  {
    await $('modelHelp').locator('summary').click()
    await $('provider').selectOption('openai')
    await $('openaiModel').selectOption('')
    assert(await $('modelId').isVisible())
    await $('modelId').fill('example-vision')
    await $('apiKey').fill(demo)
    await app.evaluate(() => {
      globalThis.testOriginalFetch = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        if (url.href !== 'https://api.openai.com/v1/responses' || !body.input[0]?.content[1]?.image_url)
          throw Error('Unexpected test transport')
        if (body.model === 'example-vision') return new Response(null, { status: 404 })
        if (body.model !== 'gpt-6-luna') throw Error('Unexpected preset')
        return Response.json({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: '{"color":"blue"}' }] }],
        })
      }
    })
    try {
      await $('testConnection').click()
      await p.waitForFunction(() => document.querySelector('#testResult').dataset.error === 'yes')
      assert.match(await $('testResult').innerText(), /模型不存在|model is unavailable/)
      await $('openaiModel').selectOption('gpt-6-luna')
      assert(await $('modelId').isHidden())
      assert(await $('testResult').isHidden())
      assert.equal(await $('apiKey').inputValue(), demo)
      await $('testConnection').click()
      await p.waitForFunction(() => !document.querySelector('#testConnection').disabled)
      assert.match(await $('testResult').innerText(), /图片测试通过|Image test passed/)
      assert.equal((await boot()).connection.source, 'default')
      await $('saveConnection').click()
      await p.waitForFunction(() => document.getElementById('mode').value === 'vision')
      const state = await boot()
      assert.equal(state.connection.source, 'session')
      assert.equal(state.mode, 'local')
      assert.equal(state.model, 'gpt-6-luna')
      assert(!JSON.stringify(state).includes(demo))
      assert.equal(await $('apiKey').inputValue(), '')
      assert.match(await $('notice').innerText(), /api\.openai\.com/)
    } finally {
      await app.evaluate(() => {
        globalThis.fetch = globalThis.testOriginalFetch
        delete globalThis.testOriginalFetch
      })
    }
    await $('modelHelp').locator('summary').click()
    await $('clearConnection').click()
    await p.waitForFunction(() => document.querySelector('#mode').value === 'local')
  }
  {
    const provider = 'deepseek',
      model = 'deepseek-flash'
    await $('modelHelp').locator('summary').click()
    await $('provider').selectOption(provider)
    assert.equal(await $('modelId').inputValue(), model)
    assert.equal(await $('modelId').isEditable(), false)
    assert.equal(await $('baseUrl').isVisible(), false)
    await $('apiKey').fill(demo)
    await $('saveConnection').click()
    await p.waitForFunction((k) => document.getElementById('mode').value === k, provider)
    const state = await boot()
    assert.equal(state.mode, 'local')
    assert.equal(state[provider].model, model)
    assert(!JSON.stringify(state).includes(demo))
    assert.equal(await $('apiKey').inputValue(), '')
    assert((await $('notice').innerText()).includes('api.deepseek.com'))
    assert.equal(await $('speed').inputValue(), 'fast')
    assert(await $('incremental').isChecked())
    assert(await $('continuous').isChecked())
    await $('brain').selectOption('dual')
    await $('apply').click()
    await p.waitForFunction(() => document.getElementById('model').textContent === 'deepseek-flash')
    const settings = (await boot()).settings
    assert.equal(settings.modelSlot, 'deepseek')
    assert.equal(settings.brain, 'dual')
    assert.equal(settings.continuous, true)
    await $('config').click()
    await $('modelHelp').locator('summary').click()
    await $('clearConnection').click()
    await p.waitForFunction(() => document.querySelector('#mode').value === 'local')
  }
  {
    // Gemini Settings save -> disclosure -> switch to local Ollama (pure local + dual remote warning) -> clear.
    await $('modelHelp').locator('summary').click()
    await $('provider').selectOption('gemini')
    assert.equal(await $('modelId').inputValue(), 'gemini-helium')
    assert.equal(await $('baseUrl').isVisible(), false)
    await $('apiKey').fill('AIzaSettingsGeminiTest99')
    assert(await $('providerKeyDetect').isVisible())
    await $('saveConnection').click()
    await p.waitForFunction(() => document.getElementById('mode').value === 'gemini')
    const gemState = await boot()
    assert.equal(gemState.defaultVisionSlot, 'gemini')
    assert.equal(gemState.gemini.model, 'gemini-helium')
    assert(!JSON.stringify(gemState).includes('AIzaSettingsGeminiTest99'))
    assert.equal(await $('apiKey').inputValue(), '')
    assert.match(await $('notice').innerText(), /generativelanguage\.googleapis\.com/)
    await $('modelHelp').locator('summary').click()
    // Proxy sk- confirmation requires a valid non-empty baseUrl, survives model/persist edits, and resets on key replacement.
    await $('provider').selectOption('proxy')
    await $('modelId').fill('custom-vision')
    await $('apiKey').fill('sk-proxy-first-key')
    assert(await $('providerKeyDetect').isVisible())
    assert(await $('testConnection').isDisabled())
    assert(await $('saveConnection').isDisabled())
    await $('providerKeyDetect').locator('button').last().click()
    assert(await $('baseUrl').evaluate((node) => node === document.activeElement))
    assert(await $('testConnection').isDisabled())
    assert(await $('saveConnection').isDisabled())
    await $('baseUrl').fill('https://custom.invalid/v1')
    assert.equal(await $('apiKey').inputValue(), '')
    await $('apiKey').fill('sk-proxy-first-key')
    await $('providerKeyDetect').locator('button').last().click()
    assert(await $('testConnection').isEnabled())
    assert(await $('saveConnection').isEnabled())
    await $('modelId').fill('custom-vision-2')
    await $('persist').check()
    assert(await $('testConnection').isEnabled())
    assert(await $('saveConnection').isEnabled())
    await $('persist').uncheck()
    await $('apiKey').fill('sk-proxy-second-key')
    assert(await $('testConnection').isDisabled())
    assert(await $('saveConnection').isDisabled())
    // Only the explicitly confirmed endpoint may receive a key. No real local service is contacted.
    await app.evaluate(() => {
      globalThis.testOriginalFetch = globalThis.fetch
      globalThis.localProbes = []
      globalThis.fetch = async (url, init) => {
        const { model, messages } = JSON.parse(init.body)
        globalThis.localProbes.push([url.origin, !!init.headers.Authorization])
        if (!messages[0].content[1]?.image_url?.url?.startsWith('data:image/png;')) throw Error('Missing test image')
        const content = model === 'text-only' ? 'No image' : '{"color":"blue"}'
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] })
      }
    })
    try {
      const testLocal = async () => {
        await $('testConnection').click()
        await p.waitForFunction(() => !document.getElementById('testConnection').disabled)
      }
      for (const provider of ['lmstudio', 'ollama']) {
        await $('provider').selectOption(provider)
        await $('baseUrl').fill('http://192.168.1.20:11434/v1')
        await $('apiKey').fill('sk-shared-fixture')
        assert(await $('testConnection').isDisabled())
        assert(await $('saveConnection').isDisabled())
        const confirm = $('providerKeyDetect').locator('button')
        assert.match(await confirm.innerText(), /http:\/\/192\.168\.1\.20:11434/)
        await confirm.click()
        assert(await $('testConnection').isEnabled())
        await $('apiKey').fill('AIzaAnotherFixture')
        assert(await $('testConnection').isDisabled())
        await confirm.click()
        await $('baseUrl').fill('http://192.168.1.21:11434/v1')
        assert.equal(await $('apiKey').inputValue(), '')
      }
      assert.deepEqual(await app.evaluate(() => globalThis.localProbes), [])
      // Selecting a discovered model also clears an explicitly authorized LAN credential.
      await $('apiKey').fill('lan-ollama-secret')
      await $('providerKeyDetect').locator('button').click()
      await testLocal()
      assert(await $('saveConnection').isEnabled())
      await p.evaluate(() => {
        const select = document.getElementById('localModelList')
        select.hidden = false
        select.replaceChildren(new Option('Discovered', ''))
        const opt = new Option('Ollama · qwen2.5vl:7b', 'qwen2.5vl:7b')
        opt.dataset.provider = 'ollama'
        opt.dataset.baseUrl = 'http://127.0.0.1:11434/v1'
        select.append(opt)
        select.value = 'qwen2.5vl:7b'
        select.dispatchEvent(new Event('change'))
      })
      assert.equal(await $('baseUrl').inputValue(), 'http://127.0.0.1:11434/v1')
      assert.equal(await $('modelId').inputValue(), 'qwen2.5vl:7b')
      assert.equal(await $('apiKey').inputValue(), '')
      assert(await $('saveConnection').isDisabled())
      const remoteSave = (model) => p.evaluate((model) => window.sky.call('saveConnection', {
        provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', token: '', model,
      }), model)
      assert.match((await remoteSave('qwen2.5vl:7b')).error, /image before saving/)
      await $('modelId').fill('text-only')
      await testLocal()
      assert(await $('saveConnection').isDisabled())
      assert.match(await $('testResult').innerText(), /不支持图片|text-only/)
      await $('modelId').fill('qwen2.5vl:7b')
      await testLocal()
      assert(await $('saveConnection').isEnabled())
      assert.match((await remoteSave('text-only')).error, /image before saving/)
      await $('modelId').fill('another-model')
      assert(await $('saveConnection').isDisabled())
      await $('modelId').fill('qwen2.5vl:7b')
      await testLocal()
      assert.deepEqual(await app.evaluate(() => globalThis.localProbes), [
        ['http://192.168.1.21:11434', true],
        ['http://127.0.0.1:11434', false],
        ['http://127.0.0.1:11434', false],
        ['http://127.0.0.1:11434', false],
      ])
    } finally {
      await app.evaluate(() => {
        globalThis.fetch = globalThis.testOriginalFetch
        delete globalThis.testOriginalFetch
        delete globalThis.localProbes
      })
    }
    await $('saveConnection').click()
    await p.waitForFunction(() => document.getElementById('mode').value === 'chat')
    const localState = await boot()
    assert.equal(localState.defaultVisionSlot, 'chat')
    assert.equal(localState.chat.local, true)
    assert.equal(localState.gemini, undefined)
    assert(!JSON.stringify(localState).includes('AIzaSettingsGeminiTest99'))
    await $('brain').selectOption('single')
    assert.match(await $('notice').innerText(), /127\.0\.0\.1:11434/)
    assert.match(await $('notice').innerText(), /不回退|never fall back/)
    assert.match(await $('notice').innerText(), /可能转发数据|may forward your data/)
    await $('brain').selectOption('dual')
    if (localState.fastDecider) {
      assert.match(await $('notice').innerText(), /远端核验|remote verifier/)
    }
    await $('modelHelp').locator('summary').click()
    await $('clearConnection').click()
    await p.waitForFunction(() => document.querySelector('#mode').value === 'local')
  }
  await $('closeSettings').click()
  await $('home').click()
  if (mac) {
    await $('launchBack').click()
    await $('macModels').click()
  } else await $('welcomeDesktop').click()
  // Test inline Custom Endpoint panel: changing endpoint clears key immediately, and More opens Settings proxy.
  await $('launchCustom').click()
  assert(await $('launchCustomPanel').isVisible())
  assert(await $('launchCustomBaseUrl').evaluate((node) => node === document.activeElement))
  await $('launchCustomBaseUrl').fill('https://first.invalid/v1')
  await $('launchCustomKey').fill('sk-custom-first-key')
  assert(await $('launchCustomKeyDetect').isVisible())
  assert(await $('launchCustomTest').isDisabled())
  await $('launchCustomBaseUrl').fill('https://second.invalid/v1')
  assert.equal(await $('launchCustomKey').inputValue(), '')
  // Pasting an nvapi- key in Custom Endpoint must recognize NVIDIA NIM and offer one-click switch to official provider.
  await $('launchCustomKey').fill('nvapi-custom-switch-test')
  assert(await $('launchCustomKeyDetect').isVisible())
  assert.match(await $('launchCustomKeyDetect').innerText(), /integrate\.api\.nvidia\.com/)
  assert(await $('launchCustomTest').isDisabled())
  assert(await $('launchCustomApply').isDisabled())
  await $('launchCustomKeyDetect').locator('button', { hasText: 'NVIDIA' }).click()
  assert(await $('launchCredentials').isVisible())
  assert.equal(await $('launchApiKey').getAttribute('aria-pressed'), 'true')
  assert.equal(await $('launchNvidia').getAttribute('aria-pressed'), 'true')
  assert.equal(await $('launchKey').inputValue(), 'nvapi-custom-switch-test')
  assert.equal(await $('launchCustomKey').inputValue(), '')
  assert.match(await $('launchKeyHint').innerText(), /integrate\.api\.nvidia\.com/)
  await $('launchCustom').click()
  assert.equal(await $('launchKey').inputValue(), '')
  // The fallback opens the built-in trial and can return to connection setup.
  await $('launchLocal').click()
  assert(await $('launchLocalPanel').isVisible())
  assert(await $('launchFallbackTrial').isVisible())
  assert(await $('launchReselectIntent').isVisible())
  await $('launchFallbackTrial').click()
  await $('launchTrial').waitFor()
  await $('trialConnectModel').click()
  await $('launchDesktop').waitFor()
  await $('launchCustom').click()
  await $('launchCustomMore').click()
  assert.equal(await $('provider').inputValue(), 'proxy')
  assert(await $('baseUrl').evaluate((node) => node === document.activeElement))
  assert(await $('openaiModel').isHidden())
  await $('apiProtocol').selectOption('chat')
  assert.match(await $('testNote').innerText(), /明文传输|unencrypted/)
  assert(await $('secondModel').isHidden())
  await $('baseUrl').fill('https://example.invalid/vision')
  await $('modelId').fill('deepseek-v4.1-flash-1017')
  await $('apiKey').fill(demo)
  await app.evaluate(() => {
    globalThis.testOriginalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      if (
        url.href !== 'https://example.invalid/vision/v1/chat/completions' ||
        body.model !== 'deepseek-v4.1-flash-1017' ||
        body.messages[0]?.content[1]?.type !== 'image_url'
      ) throw Error('Expected the Chat Completions vision probe')
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"color":"blue"}' } }],
      })
    }
  })
  try {
    await $('testConnection').click()
    await p.waitForFunction(() => !document.querySelector('#testConnection').disabled)
    assert.match(await $('testResult').innerText(), /图片测试通过|Image test passed/)
  } finally {
    await app.evaluate(() => {
      globalThis.fetch = globalThis.testOriginalFetch
      delete globalThis.testOriginalFetch
    })
  }
  await $('saveConnection').click()
  await p.waitForFunction(() => document.getElementById('mode').value === 'chat')
  const custom = await boot()
  assert.equal(custom.defaultVisionSlot, 'chat')
  assert.equal(custom.settings.desktop, false)
  assert(!JSON.stringify(custom).includes(demo))
  await $('closeSettings').click()
  // When already connected, clicking any of the 4 intents enters switch mode; cancelling keeps original connection intact.
  assert(await $('launchConnected').isVisible())
  if (mac) await $('launchSwitchConnection').click()
  for (const [id, panelId] of [
    ['launchApiKey', 'launchCredentials'],
    ['launchLocal', 'launchLocalPanel'],
    ['launchCustom', 'launchCustomPanel'],
  ]) {
    await $(id).click()
    assert(await $(panelId).isVisible())
    assert(await $('launchCancelSwitch').isVisible())
  }
  await $('launchCancelSwitch').click()
  assert(await $('launchCredentials').isHidden())
  assert(await $('launchCustomPanel').isHidden())
  assert.equal((await boot()).defaultVisionSlot, 'chat')
  assert.deepEqual(errors, [])
  await app.close()
  app = await launch({ DEEPSEEK_API_KEY: 'local-return-only', GEMINI_API_KEY: 'mock-live-key' })
  const panel = await app.firstWindow()
  await panel.waitForSelector(mac ? '#macText' : 'body.standby[data-ready=yes] #quickCommand')
  const state = await panel.evaluate(() => window.sky.call('boot'))
  assert.equal(state.defaultVisionSlot, 'deepseek')
  assert.equal(state.settings.desktop, false)
  assert(await panel.locator('#welcome').isHidden())
  await panel.locator(mac ? '#macMenu' : '#launchBack').click()
  await panel.locator(mac ? '#macTools' : '#welcome').waitFor()
  if (mac) assert(await panel.locator('#welcome').isHidden())
  assert.equal(await panel.evaluate(async () => (await window.sky.call('boot')).standby), false)
  if (process.platform === 'darwin') {
    // Hold the OS permission prompt open. No real device or network connection.
    await app.evaluate(({ systemPreferences }) => {
      globalThis.permissionEntered = Promise.withResolvers()
      globalThis.micPermission = Promise.withResolvers()
      systemPreferences.askForMediaAccess = () => {
        globalThis.permissionEntered.resolve()
        return globalThis.micPermission.promise
      }
      globalThis.socketStarts = 0
      globalThis.WebSocket = class {
        constructor() {
          globalThis.socketStarts++
          throw Error('Unexpected Live connection')
        }
      }
    })
    await panel.evaluate(() => { window.startingLive = window.sky.call('liveStart', { consent: true }) })
    await app.evaluate(() => globalThis.permissionEntered.promise)
    await panel.evaluate(() => window.sky.call('liveStop'))
    await app.evaluate(() => globalThis.micPermission.resolve(true))
    assert.equal(await panel.evaluate(() => window.startingLive), null)
    assert.equal(await app.evaluate(() => globalThis.socketStarts), 0)
  }
  await app.close()
  app = await launch({
    GEMINI_API_KEY: 'AIzaMisplacedFixture', GEMINI_MODEL: 'models/AIzaMisplacedFixture',
    CHAT_BASE_URL: 'http://127.0.0.1:11434/v1', CHAT_MODEL: 'qwen3-vl:235b-cloud',
  })
  const cloud = await app.firstWindow()
  if (mac) await cloud.locator('#macModels').click()
  else await cloud.waitForSelector('body.standby[data-ready=yes] #quickCommand')
  const bootState = await cloud.evaluate(() => window.sky.call('boot'))
  assert.equal(bootState.defaultVisionSlot, 'chat')
  assert(!JSON.stringify(bootState).includes('AIzaMisplacedFixture'))
  assert.match(await cloud.locator('#launchDisclosure').textContent(), /Ollama Cloud/)
  await cloud.locator('#launchSettings').click()
  await cloud.locator('#settings').waitFor()
  assert.match(await cloud.locator('#notice').innerText(), /Ollama Cloud/)
  await app.close()
  app = await launch({
    OPENAI_API_KEY: 'openai-fixture', GEMINI_API_KEY: 'gemini-fixture',
    DASHSCOPE_API_KEY: 'qwen-fixture', DASHSCOPE_WORKSPACE_ID: 'ws-test',
  })
  const liveWindow = await app.firstWindow()
  await liveWindow.waitForSelector('body[data-ready=yes]')
  await app.evaluate(({ systemPreferences }) => {
    if (process.platform === 'darwin') systemPreferences.askForMediaAccess = async () => true
    globalThis.liveSockets = []
    globalThis.WebSocket = class extends EventTarget {
      readyState = 1
      constructor() {
        super()
        globalThis.liveSockets.push(this)
        setTimeout(() => this.dispatchEvent(new Event('open')), 0)
      }
      send(packet) {
        const event = JSON.parse(packet)
        if (!event.setup && event.type !== 'session.update') return
        const data = JSON.stringify(event.setup ? { setupComplete: {} } : { type: 'session.updated' })
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })))
      }
      close() { this.readyState = 3 }
    }
  })
  for (const provider of ['openai', 'gemini', 'qwen']) {
    const status = await liveWindow.evaluate((provider) =>
      window.sky.call('liveStart', { consent: true, provider, inputMode: 'text' }), provider)
    assert.equal(status?.ready, true, status?.error)
    assert.equal(status.provider, provider)
    assert.equal(status.screenSharing, false)
    assert.equal(status.micActive, provider !== 'qwen')
    assert.equal(await app.evaluate(() => globalThis.liveSockets.filter(s => s.readyState === 1).length), 1)
  }
  await liveWindow.evaluate(() => window.sky.call('liveStop'))
  assert(await app.evaluate(() => globalThis.liveSockets.every(s => s.readyState === 3)))
  console.log('Setup, secret isolation, restore, cancelled probes and Live provider switching passed')
} finally {
  await app?.close()
  await rm(profile, { force: true, recursive: true })
}
