import { parentPort, workerData } from 'node:worker_threads'
import { Speech } from './speech.mjs'

export function runSpeechWorker(port, { path, speed, pack, language, active }, Decoder = Speech) {
  let current = 0
  // Tag results with the latest onset processed here. The main process may
  // already have heard another utterance while Whisper was decoding this one.
  let onsetId
  const emit = (result) => {
    if (current && current === Atomics.load(active, 0))
      port.postMessage({ generation: current, onsetId, ...result })
  }
  const speech = new Decoder(
    path,
    (text, final) => emit({ text, final }),
    speed,
    { pack, language, onUnrecognized: () => emit({ unrecognized: true }) },
  )
  port.on('message', ({ type, generation, samples, onsetId: onset, lookahead, language: nextLanguage }) => {
    // Let native model initialization or inference return before unloading
    // the addon. Forced termination during initialization can abort Node.
    if (type === 'close') {
      current = 0
      port.close()
      return
    }
    // Capture-free model warmup: Decoder is already initialized before port messages run.
    if (type === 'warm') {
      port.postMessage({ warmed: true })
      return
    }
    // Messages from the same port are ordered. A reset must replace the stream
    // even if the next start has already updated the shared generation.
    if (type === 'reset') {
      if (generation === current) {
        current = 0
        speech.reset()
      }
      return
    }
    if (type === 'drain') {
      if (generation && generation === current && generation === Atomics.load(active, 0)) {
        speech.drain?.()
        current = 0
      }
      port.postMessage({ generation, drained: true })
      return
    }
    if (!generation || generation !== Atomics.load(active, 0)) return
    if (type === 'start') {
      current = generation
      onsetId = undefined
      if (nextLanguage !== undefined) speech.setLanguage?.(nextLanguage)
      speech.setLookahead?.(lookahead)
      port.postMessage({ generation, ready: true })
    } else if (type === 'pcm' && generation === current) {
      if (onset !== undefined) onsetId = onset
      speech.push(samples)
    }
  })
}

if (parentPort) runSpeechWorker(parentPort, workerData)
