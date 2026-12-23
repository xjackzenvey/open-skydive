import { createRequire } from 'node:module'
export { modelManifest } from './speech-packs.mjs'
import { voiceDraft } from './voice-intent.mjs'
import {
  DEFAULT_SPEECH_PACK,
  MULTILINGUAL_SPEECH_PACK,
  SILERO_VAD_FILE,
  SILERO_VAD_SPEC,
  SPEECH_LANGUAGES,
  SPEECH_LANGUAGE_META,
  SPEECH_PACKS,
  WHISPER_BASE_MODEL_NAME,
  WHISPER_BASE_SHA256,
  bundledVoiceDirs,
  defaultModel,
  defaultMultilingualModel,
  detectVoiceFiles,
  getSpeechPack,
  languageRequiresMultilingual,
  listSpeechPacks,
  modelName,
  modelSha256,
  normalizeSpeechLanguage,
  normalizeSpeechPackId,
  packModelFiles,
  parseSpeechPackId,
  resolveSpeechSelection,
  resolveVoice,
  resolveVoiceDir,
  resolveVoicePack,
  voiceHome,
  whisperModelFiles,
  zipformerModelFiles,
} from './speech-packs.mjs'

export {
  DEFAULT_SPEECH_PACK,
  MULTILINGUAL_SPEECH_PACK,
  SILERO_VAD_FILE,
  SILERO_VAD_SPEC,
  SPEECH_LANGUAGES,
  SPEECH_LANGUAGE_META,
  SPEECH_PACKS,
  WHISPER_BASE_MODEL_NAME,
  WHISPER_BASE_SHA256,
  bundledVoiceDirs,
  defaultModel,
  defaultMultilingualModel,
  detectVoiceFiles,
  getSpeechPack,
  languageRequiresMultilingual,
  listSpeechPacks,
  modelName,
  modelSha256,
  normalizeSpeechLanguage,
  normalizeSpeechPackId,
  packModelFiles,
  parseSpeechPackId,
  resolveSpeechSelection,
  resolveVoice,
  resolveVoiceDir,
  resolveVoicePack,
  voiceHome,
  whisperModelFiles,
}

export const modelFiles = zipformerModelFiles

export function endpointSilence(speed) {
  return speed === 'fast' ? 0.4 : 0.55
}

const rate = 16000
const padding = new Float32Array(rate * 1.2)
const WHISPER_MIN_SEGMENT_SAMPLES = Math.floor(rate * 0.12)
export const WHISPER_MAX_WINDOW_SAMPLES = rate * 30

// The decoder can mark an endpoint on a repair word while the user is
// already speaking the replacement. Preserve that context for at most
// five 160 ms strides. A real pause, stop or cancellation always wins.
export function pendingRepair(text, quietSamples, deferred) {
  return quietSamples < rate * endpointSilence('fast') && deferred < 5 &&
    /(?:\bactually|\bcorrection|\b(?:en realidad|quise decir|perd[oó]n|mejor dicho|correcci[oó]n)|改成|改为|换成|换为|不对)[,，。.!！]?$/iu.test(text)
}

// Keep one encoder stride of very quiet lead-in, independent of the delay
// between opening the mic and speaking. Preserve the actual consonant onset.
// This is only used before the first sound. Pauses inside a turn go to the
// recognizer unchanged, and no synthetic silence contributes to endpointing.
export class SpeechLead {
  #tail = new Float32Array(rate * 0.16)
  #count = 0

  take(samples) {
    const at = samples.findIndex((sample) => Math.abs(sample) >= 0.003)
    const quiet = at < 0 ? samples : samples.subarray(0, at)
    const n = Math.min(quiet.length, this.#tail.length)
    if (n) {
      this.#tail.copyWithin(0, n)
      this.#tail.set(quiet.subarray(quiet.length - n), this.#tail.length - n)
      this.#count = Math.min(this.#tail.length, this.#count + n)
    }
    if (at < 0) return null
    const onset = new Float32Array(this.#count + samples.length - at)
    onset.set(this.#tail.subarray(this.#tail.length - this.#count))
    onset.set(samples.subarray(at), this.#count)
    this.#tail.fill(0)
    this.#count = 0
    return onset
  }
}

// Use a disposable stream of the same recognizer to ask what a short,
// uninterrupted command would mean if speech ended here. Keep microphone
// samples out of JS history. Only the primary stream may emit a final.
class ShortCommandHint {
  voiced = 0
  quiet = 0
  used = false
  text = ''

  push(decoder, samples, prefix, emit, continuous) {
    let energy = 0
    for (const value of samples) energy += value * value
    if (energy >= samples.length * 0.01 ** 2) {
      if (this.text) {
        this.text = ''
        emit(prefix, false)
      }
      this.quiet = 0
      this.voiced += samples.length
      if (this.voiced > rate * 2.5) this.used = true
    } else this.quiet += samples.length
    if (!this.voiced) return false
    if (!this.used) {
      if (!this.stream) {
        this.stream = decoder.createStream()
        this.stream.acceptWaveform({ sampleRate: rate, samples: padding.subarray(0, rate * 0.16) })
      }
      this.stream.acceptWaveform({ sampleRate: rate, samples })
      const atPause = this.quiet >= rate * 0.18 && this.voiced >= rate * 0.24 && prefix
      if (atPause) this.stream.acceptWaveform({ sampleRate: rate, samples: padding })
      let candidate
      while (decoder.isReady(this.stream)) {
        decoder.decode(this.stream)
        const end = decoder.isEndpoint(this.stream)
        if (!atPause && !end) continue
        const text = decoder.getResult(this.stream).text.trim()
        const allowed = atPause && voiceDraft(text) && text.toLowerCase().startsWith(prefix.toLowerCase())
        if (allowed && (end || candidate === text)) {
          this.text = text
          if (prefix !== text) emit(text, false)
        } else if (!end) {
          candidate = text
          continue
        }
        this.used = true
        break
      }
      if (atPause) this.used = true
    }
    if (this.used) this.stream = null
    // Real silence must reach Fast's ordinary threshold before flushing the
    // primary decoder's remaining lookahead. No synthetic time counts here.
    // A long phrase can use the primary recognizer's own prefix to flush
    // acoustic lookahead. It still needs a real pause and its own endpoint.
    const spoken = continuous && prefix && this.voiced >= rate * 0.24
    if ((this.text || spoken) && !this.flushed && this.quiet >= rate * endpointSilence('fast')) {
      this.flushed = true
      return true
    }
    return false
  }
}

export function normalizeWhisperLanguage(language) {
  const normalized = normalizeSpeechLanguage(language, 'auto')
  return normalized === 'auto' ? '' : normalized
}

export function cleanWhisperTranscript(text) {
  const cleaned = String(text ?? '')
    .normalize('NFC')
    .replace(/\uFFFD/g, '')
    .replace(/<\|[^|]*\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  // Ignore non-speech bracketed annotations or punctuation-only loops from Whisper on noise.
  if (/^(?:\[[^\]]*\]|\([^)]*\)|[\p{P}\p{S}\s-]+)$/u.test(cleaned)) return ''
  return cleaned
}

function buildWhisperConfig(files, language) {
  return {
    featConfig: { sampleRate: rate, featureDim: 80 },
    modelConfig: {
      whisper: {
        encoder: files.encoder,
        decoder: files.decoder,
        language: normalizeWhisperLanguage(language),
        task: 'transcribe',
        tailPaddings: -1,
      },
      tokens: files.tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
  }
}

export class WhisperSpeech {
  constructor(dir, onText, speed = 'normal', options = {}) {
    const resolvedDir = dir || resolveVoiceDir({ pack: MULTILINGUAL_SPEECH_PACK })
    const files = options.files ?? (resolvedDir ? whisperModelFiles(resolvedDir, { vadPath: options.vadPath }) : undefined)
    if (!files) throw Error('缺少多语言离线语音包，请在设置中下载或导入多语言语音包')
    const sherpa = options.sherpa ?? createRequire(import.meta.url)('sherpa-onnx-node')
    this.sherpa = sherpa
    this.files = files
    this.onText = onText
    this.onUnrecognized = options.onUnrecognized
    this.speed = speed
    this.language = normalizeSpeechLanguage(options.language, 'auto')
    this.vad = new sherpa.Vad(
      {
        sileroVad: {
          model: files.vad,
          threshold: 0.45,
          minSilenceDuration: speed === 'fast' ? 0.45 : 0.6,
          minSpeechDuration: 0.2,
          maxSpeechDuration: 15,
          windowSize: 512,
        },
        sampleRate: rate,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      30,
    )
    this.recognizer = new sherpa.OfflineRecognizer(buildWhisperConfig(files, this.language))
    this.engine = 'whisper'
  }

  setLookahead() {
    // Offline segmented Whisper does not run streaming transducer lookahead.
  }

  setLanguage(language) {
    const next = normalizeSpeechLanguage(language, 'auto')
    if (next === this.language) return false
    this.language = next
    const cfg = buildWhisperConfig(this.files, next)
    if (typeof this.recognizer.setConfig === 'function') {
      this.recognizer.setConfig(cfg)
    } else {
      this.recognizer = new this.sherpa.OfflineRecognizer(cfg)
    }
    return true
  }

  reset() {
    this.vad.clear?.()
    this.vad.reset?.()
  }

  #decodeAvailable() {
    while (!this.vad.isEmpty()) {
      // Electron needs V8-owned samples, independent of the popped VAD segment.
      const segment = this.vad.front(false)
      this.vad.pop()
      const samples = segment?.samples
      // VAD found speech. An undecodable segment is not an empty press:
      // it could have corrected or withdrawn an earlier command.
      if (!samples?.length) {
        this.onUnrecognized?.()
        continue
      }
      // Cap/chunk sustained segments to Whisper's 30-second positional window.
      for (let offset = 0; offset < samples.length; offset += WHISPER_MAX_WINDOW_SAMPLES) {
        const end = Math.min(offset + WHISPER_MAX_WINDOW_SAMPLES, samples.length)
        const chunk = offset === 0 && end === samples.length ? samples : samples.subarray(offset, end)
        if (chunk.length < WHISPER_MIN_SEGMENT_SAMPLES) {
          this.onUnrecognized?.()
          continue
        }
        const stream = this.recognizer.createStream()
        // Bengali and Hindi UTF-8 characters expand to 2-3 BPE tokens each; raise
        // the per-second cap from Sherpa-ONNX's 6-token default to prevent clipping.
        stream.setOption?.('max_tokens_per_second', '20')
        stream.acceptWaveform({ sampleRate: rate, samples: chunk })
        this.recognizer.decode(stream)
        const result = this.recognizer.getResult(stream)
        const text = cleanWhisperTranscript(result?.text)
        if (text) this.onText(text, true)
        else this.onUnrecognized?.()
      }
    }
  }

  push(samples) {
    if (!samples?.length) return
    this.vad.acceptWaveform(samples)
    this.#decodeAvailable()
  }

  drain() {
    this.vad.flush()
    this.#decodeAvailable()
    this.reset()
  }
}

export class Speech {
  constructor(dir, onText, speed = 'normal', options = {}) {
    const requestedPack = options?.pack ? normalizeSpeechPackId(options.pack) : null
    const detected = !requestedPack && dir ? detectVoiceFiles(dir) : null
    const useWhisper =
      requestedPack === MULTILINGUAL_SPEECH_PACK || (!requestedPack && detected?.engine === 'whisper')
    if (useWhisper) {
      this.impl = new WhisperSpeech(dir, onText, speed, options)
      this.engine = 'whisper'
      return
    }
    const files = options.files ?? resolveVoicePack(DEFAULT_SPEECH_PACK, dir || {})?.files
    if (!files) throw Error('缺少本地语音包，请运行 npm run voice:install')
    const { tokens, ...transducer } = files
    const { OnlineRecognizer } = options.sherpa ?? createRequire(import.meta.url)('sherpa-onnx-node')
    this.recognizer = new OnlineRecognizer({
      featConfig: { sampleRate: rate, featureDim: 80 },
      modelConfig: { transducer, tokens, numThreads: 2, provider: 'cpu', debug: 0 },
      decodingMethod: 'greedy_search',
      enableEndpoint: true,
      rule1MinTrailingSilence: 1.5,
      rule2MinTrailingSilence: endpointSilence(speed),
      rule3MinUtteranceLength: 18,
    })
    this.onText = onText
    this.fast = speed === 'fast'
    this.engine = 'zipformer'
    this.reset()
  }

  setLookahead(enabled) {
    if (this.impl) return this.impl.setLookahead?.(enabled)
    this.lookahead = this.fast && enabled
    this.lead = this.lookahead === 'continuous' ? new SpeechLead() : null
    this.hint = this.lookahead ? new ShortCommandHint() : null
  }

  setLanguage(language) {
    if (this.impl) return this.impl.setLanguage?.(language) ?? false
    return false
  }

  reset() {
    if (this.impl) return this.impl.reset()
    this.stream = this.recognizer.createStream()
    this.lead = this.lookahead === 'continuous' ? new SpeechLead() : null
    this.last = ''
    this.deferred = 0
    this.hint = this.lookahead ? new ShortCommandHint() : null
  }

  push(samples) {
    if (this.impl) return this.impl.push(samples)
    if (!samples.length) return
    const { recognizer: decoder, stream } = this
    const onset = this.lead ? this.lead.take(samples) : samples
    if (!onset) return
    this.lead = null
    stream.acceptWaveform({ sampleRate: rate, samples: onset })
    if (this.hint?.push(decoder, samples, this.last, this.onText, this.lookahead === 'continuous'))
      stream.acceptWaveform({ sampleRate: rate, samples: padding })
    while (decoder.isReady(stream)) {
      decoder.decode(stream)
      const { text } = decoder.getResult(stream)
      const clean = text.trim()
      if (clean && clean !== this.last) {
        this.last = clean
        if (!this.hint?.text.toLowerCase().startsWith(clean.toLowerCase())) {
          if (this.hint) this.hint.text = ''
          this.onText(clean, false)
        }
      }
      if (decoder.isEndpoint(stream)) {
        if (this.lookahead === 'continuous' && pendingRepair(this.last, this.hint.quiet, this.deferred)) {
          this.deferred++
          continue
        }
        if (this.last) this.onText(this.last, true)
        if (this.hint) {
          this.reset()
          return
        }
        decoder.reset(stream)
        this.last = ''
      }
    }
  }

  drain() {
    if (this.impl) return this.impl.drain()
    const { recognizer: decoder, stream } = this
    if (!stream) return
    stream.acceptWaveform({ sampleRate: rate, samples: padding })
    while (decoder.isReady(stream)) {
      decoder.decode(stream)
      const { text } = decoder.getResult(stream)
      const clean = text.trim()
      if (clean) this.last = clean
    }
    const finalText = this.last
    this.reset()
    if (finalText) this.onText(finalText, true)
  }
}
