import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildTrayMenuTemplate } from '../desktop/tray.mjs'
import { voiceIntent, voiceLabel, voicePreview, cancelled, unfinished } from '../desktop/voice-intent.mjs'
import { pendingRepair } from '../desktop/speech.mjs'
import { shortcut, withdrawn, planLocal } from '../src/local.mjs'
import { detectTextLanguage, pickOfflineVoice, summarizeStateForSpeech, LocalTts } from '../desktop/tts.mjs'

async function loadLanguage(searchLang, navLang = 'en-US') {
  const prev = {
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  const restore = (name, desc) => {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete globalThis[name]
  }
  try {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { search: searchLang ? '?lang=' + searchLang : '' },
    })
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => null },
    })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { language: navLang },
    })
    return await import(`../ui/language.mjs?es-test=${searchLang}-${navLang}-${Math.random()}`)
  } finally {
    restore('location', prev.location)
    restore('localStorage', prev.localStorage)
    restore('navigator', prev.navigator)
  }
}

test('es-419 locale detection supports es, es-419, es-AR and navigator fallback', async () => {
  const esExplicit = await loadLanguage('es')
  assert.equal(esExplicit.lang, 'es')
  assert.equal(esExplicit.es, true)
  assert.equal(esExplicit.en, true)

  const esLatam = await loadLanguage('es-419')
  assert.equal(esLatam.lang, 'es')
  assert.equal(esLatam.es, true)

  const esNav = await loadLanguage('', 'es-AR')
  assert.equal(esNav.lang, 'es')
  assert.equal(esNav.es, true)

  const enMod = await loadLanguage('en', 'en-US')
  assert.equal(enMod.lang, 'en')
  assert.equal(enMod.es, false)
  assert.equal(enMod.en, true)

  const zhMod = await loadLanguage('zh-CN', 'es-MX')
  assert.equal(zhMod.lang, 'zh')
  assert.equal(zhMod.es, false)
  assert.equal(zhMod.en, false)
})

test('es-419 translates core UI copy, dynamic messages, and falls back without leaking Chinese', async () => {
  const es = await loadLanguage('es-419')
  assert.equal(es.t('欢迎使用'), 'Bienvenido a')
  assert.equal(es.t('一键体验'), 'Probar la demo')
  assert.equal(es.t('正在聆听…'), 'Escuchando…')
  assert.equal(es.t('DeepSeek 请求失败 (HTTP 401)'), 'Falló la solicitud a DeepSeek (HTTP 401). Revisa la clave de API, acceso y cuota.')
  assert.equal(es.t('点击 100,200'), 'Clic 100,200')
  assert.equal(es.connectionMessage('Enter a valid API key.'), 'Ingresa una clave de API válida.')
  assert.equal(es.probeMessage('key'), 'El proveedor rechazó esta clave. Pega una clave de API válida.')
  assert.equal(
    es.probeMessage('visionRequest', 'proxy', 'responses'),
    'El endpoint personalizado rechazó la prueba de imagen de Responses. Revisa el ID del modelo o cambia el protocolo de API a Chat Completions e inténtalo de nuevo.',
  )
  assert.equal(es.pick('EN', 'ZH', 'ES'), 'ES')
})

test('es-419 covers every English translation entry in ui/language.mjs', () => {
  const src = readFileSync(new URL('../ui/language.mjs', import.meta.url), 'utf8')
  const enMatch = src.match(/const translations = \{([\s\S]*?)\r?\n\}/)
  const esMatch = src.match(/const spanishTranslations = \{([\s\S]*?)\r?\n\}/)
  assert.ok(enMatch, 'translations block missing')
  assert.ok(esMatch, 'spanishTranslations block missing')
  const enMap = new Function('return {' + enMatch[1] + '\n}')()
  const esMap = new Function('return {' + esMatch[1] + '\n}')()
  const missing = [...new Set(Object.values(enMap))].filter((val) => !Object.hasOwn(esMap, val))
  assert.deepEqual(missing, [])
})

test('tray menu renders Spanish labels when language is es', () => {
  const items = buildTrayMenuTemplate({ en: 'es', visible: true, listening: false })
  assert.ok(items.some((i) => i.label === 'Ocultar en la bandeja'))
  assert.ok(items.some((i) => i.label === 'Empezar a escuchar'))
  assert.ok(items.some((i) => i.label === 'Parada de emergencia'))
  assert.ok(items.some((i) => i.label === 'Salir de Open Skydive'))
})

test('Spanish voice intents, safety filters, local shortcuts, repairs, and TTS work across regional variants', () => {
  // Neutral LatAm, Argentine voseo, and Spain phrasings
  assert.equal(voiceIntent('haz clic en Favorito')?.target, 'star')
  assert.equal(voiceIntent('hacé clic en Favorito')?.target, 'star')
  assert.equal(voiceIntent('pincha en Favorito')?.target, 'star')
  assert.equal(voiceIntent('encierra Favorito')?.gesture, 'mark')
  assert.equal(voiceIntent('encerrá Favorito')?.gesture, 'mark')
  assert.equal(voiceIntent('poné atardecer')?.target, 'dusk')
  assert.equal(voiceIntent('cambia el tema a bosque')?.target, 'forest')
  assert.equal(voiceIntent('usa cielo')?.target, 'sea')
  assert.equal(voiceLabel('clic en Configuración')?.label, 'Configuración')
  assert.equal(voicePreview('haz clic en Favorito y luego en Configuración')?.key.startsWith('sequence:'), true)

  // Sensitive Spanish terms must never bypass review via localOnly
  for (const risky of ['clic en Contraseña', 'hacé clic en Pagar', 'pincha en Eliminar cuenta', 'pulsa Enviar', 'tocá Borrar', 'clic en Dirección', 'clic en Código']) {
    assert.equal(voiceLabel(risky), null, 'Expected safety block for: ' + risky)
  }

  // Shortcuts, Unicode word boundaries, and repair cues
  assert.deepEqual(shortcut('nueva pestaña'), { name: 'key', key: 'primary+t' })
  assert.deepEqual(shortcut('deshacer'), { name: 'key', key: 'primary+z' })
  assert.deepEqual(shortcut('bajá un poco'), { name: 'scroll', dy: 200 })
  assert.deepEqual(shortcut('sube'), { name: 'scroll', dy: -380 })
  assert.deepEqual(shortcut('limpiar marcas'), { name: 'clear' })
  assert.equal(withdrawn('pará'), true)
  assert.equal(withdrawn('esperá'), true)
  assert.equal(withdrawn('cancelá'), true)
  assert.equal(withdrawn('mejor no'), true)
  assert.equal(cancelled('esperá'), true)
  assert.equal(unfinished('hacé clic en'), true)
  assert.equal(pendingRepair('en realidad', 1000, 0), true)
  assert.equal(pendingRepair('perdón', 1000, 0), true)

  // TTS offline Spanish selection
  assert.equal(detectTextLanguage('Acción completada', 'en'), 'es')
  assert.equal(detectTextLanguage('Listo', 'es-AR'), 'es')
  const voices = [
    { name: 'en-US', locale: 'en-US', lang: 'en', novelty: false },
    { name: 'es-ES', locale: 'es-ES', lang: 'es', novelty: false },
    { name: 'es-AR', locale: 'es-AR', lang: 'es', novelty: false },
  ]
  assert.equal(pickOfflineVoice(voices, 'es')?.locale, 'es-AR')
})

test('mar selects the sea theme only as a separate word', () => {
  const anchors = { sea: { x: 100, y: 120 }, forest: { x: 800, y: 120 } }
  for (const text of ['Mark the forest theme', 'Marca el tema bosque', 'Marcá el tema bosque']) {
    const [action] = planLocal(text, anchors)
    assert.equal(action.name, 'mark', text)
    assert.equal(action.x, anchors.forest.x, text)
  }
  assert.equal(planLocal('Cambia a mar', anchors)[0].x, anchors.sea.x)
})

test('Spanish demo runs all three steps (theme, title, and Favorite ring) via planLocal', async () => {
  const es = await loadLanguage('es-419')
  const anchors = {
    dusk: { x: 120, y: 120 },
    forest: { x: 160, y: 120 },
    title: { x: 300, y: 200 },
    star: { x: 420, y: 120 },
  }
  const sunsetPrompt = [es.t('把配色换成日落'), es.t('把标题改成 Golden Hour'), es.t('圈出收藏按钮')].join(' y luego ')
  const sunsetActions = planLocal(sunsetPrompt, anchors)
  assert.deepEqual(
    sunsetActions.map((a) => (a.name === 'type' ? `${a.name}:${a.text}` : a.name)),
    ['click', 'click', 'key', 'type:Golden Hour', 'mark', 'done'],
  )
  assert.equal(sunsetActions[0].x, anchors.dusk.x)
  assert.equal(sunsetActions[4].x, anchors.star.x)

  const forestPrompt = [es.t('把配色换成森林'), es.t('把标题改成 Pine Trails'), es.t('圈出收藏按钮')].join(' y luego ')
  const forestActions = planLocal(forestPrompt, anchors)
  assert.deepEqual(
    forestActions.map((a) => (a.name === 'type' ? `${a.name}:${a.text}` : a.name)),
    ['click', 'click', 'key', 'type:Pine Trails', 'mark', 'done'],
  )
  assert.equal(forestActions[0].x, anchors.forest.x)
  assert.equal(forestActions[4].x, anchors.star.x)
})

test('ordinary uses of "para" do not cancel commands while standalone stops still do', () => {
  for (const innocent of [
    'Busca un vuelo para mañana',
    'Escribe una nota para Ana',
    'Abre la configuración para cambiar el idioma',
    'Busca un vuelo para',
  ]) {
    assert.equal(withdrawn(innocent), false, 'withdrawn falsely matched: ' + innocent)
    assert.equal(cancelled(innocent), false, 'cancelled falsely matched: ' + innocent)
  }
  for (const stop of ['para', 'Para.', 'pará', 'por favor pará', 'no, para']) {
    assert.equal(withdrawn(stop), true, 'withdrawn missed stop: ' + stop)
    assert.equal(cancelled(stop), true, 'cancelled missed stop: ' + stop)
  }
})

test('LocalTts preserves Spanish and summarizeStateForSpeech emits Spanish status phrases', () => {
  const tts = new LocalTts({ platform: 'darwin' })
  tts.setLanguage('es')
  assert.equal(tts.language, 'es')
  tts.setLanguage('es-AR')
  assert.equal(tts.language, 'es')
  tts.setLanguage('en-US')
  assert.equal(tts.language, 'en')
  tts.setLanguage('zh-CN')
  assert.equal(tts.language, 'zh')

  assert.equal(summarizeStateForSpeech({ phase: 'review', messageReview: true }, { lang: 'es' }), 'Confirma antes de enviar el mensaje.')
  assert.equal(summarizeStateForSpeech({ phase: 'review', taskReview: true }, { lang: 'es' }), 'Confirma la escritura continua.')
  assert.equal(summarizeStateForSpeech({ phase: 'review' }, { lang: 'es' }), 'Confirma la acción.')
  assert.equal(summarizeStateForSpeech({ phase: 'done' }, { lang: 'es' }), 'Listo.')
  assert.equal(summarizeStateForSpeech({ phase: 'error' }, { lang: 'es' }), 'La tarea se detuvo. Intenta de nuevo.')
  assert.equal(summarizeStateForSpeech({ phase: 'review', messageReview: true }, { lang: 'zh' }), '请确认发送消息')
})
