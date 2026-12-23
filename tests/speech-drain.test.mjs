import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { SpeechPool } from '../desktop/speech-pool.mjs'
import { runSpeechWorker } from '../desktop/speech-worker.mjs'
import { MULTILINGUAL_SPEECH_PACK, Speech } from '../desktop/speech.mjs'

// Run the real pool, worker protocol and Whisper segmentation with a fake
// native decoder. Deliver results independently from incoming PCM.
function fixture(t, transcripts) {
  const events = []
  const sherpa = {
    Vad: class {
      acceptWaveform(samples) {
        if (samples[0]) this.speech = { samples }
        else this.flush()
      }
      isEmpty() { return !this.pending }
      front() { return this.pending }
      pop() { this.pending = null }
      flush() {
        this.pending = this.speech
        this.speech = null
      }
    },
    OfflineRecognizer: class {
      createStream() { return { acceptWaveform() {} } }
      decode() {}
      getResult() { return { text: transcripts.shift() } }
    },
  }
  class Decoder extends Speech {
    constructor(path, emit, speed, options) {
      super(path, emit, speed, { ...options, sherpa, files: {} })
    }
  }
  class Worker extends EventEmitter {
    port = new EventEmitter()
    pending = []
    constructor(url, { workerData }) {
      super()
      this.port.postMessage = (message) => this.pending.push(message)
      this.port.close = () => {}
      runSpeechWorker(this.port, workerData, Decoder)
    }
    postMessage(message) { this.port.emit('message', message) }
    deliver() {
      for (const message of this.pending.splice(0)) this.emit('message', message)
    }
  }
  const pool = new SpeechPool(Worker)
  t.after(() => pool.close())
  const start = () => pool.start({
    path: '/fake',
    pack: MULTILINGUAL_SPEECH_PACK,
    onText: (...args) => events.push(args),
    onUnrecognized: (id) => events.push(['unrecognized', id]),
  })
  start()
  const segment = (onsetId) => {
    pool.push(voice, onsetId)
    pool.push(new Float32Array(3200))
  }
  return { pool, events, start, segment }
}

const voice = new Float32Array(3200).fill(0.1)

test('a late Whisper echo and an undecodable segment each carry their own onset', (t) => {
  const { pool, events, start, segment } = fixture(t, ['echo', '[BLANK_AUDIO]', '暂停', 'old', 'new'])
  segment(1)
  segment(2)
  segment(3)
  pool.worker.deliver()
  assert.deepEqual(events, [['echo', true, 1], ['unrecognized', 2], ['暂停', true, 3]])

  segment(4)
  start()
  segment()
  pool.worker.deliver()
  assert.deepEqual(events.slice(3), [['new', true]])
})

test('Whisper drain accepts the final once at 4.5 s and fails closed on worker loss', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, events, start } = fixture(t, ['stop', 'late'])
  const worker = pool.worker
  pool.push(voice)
  const drained = pool.drain()
  t.mock.timers.tick(4500)
  assert.equal(pool.state, 'running')
  assert.deepEqual(events, [])
  worker.deliver()
  assert.equal(await drained, true)
  assert.deepEqual(events, [['stop', true]])

  start()
  pool.push(voice)
  const failed = pool.drain()
  worker.emit('exit', 1)
  assert.equal(await failed, false)
  worker.deliver()
  assert.deepEqual(events, [['stop', true]])
})

test('a silent press and an unrecognized Whisper tail are distinguishable before commit', async (t) => {
  const { pool, events, start, segment } = fixture(t, ['click Send', ''])
  pool.push(new Float32Array(3200))
  const silent = pool.drain()
  pool.worker.deliver()
  assert.equal(await silent, true)
  assert.deepEqual(events, [])

  start()
  segment()
  pool.push(voice)
  const drained = pool.drain()
  pool.worker.deliver()
  assert.equal(await drained, true)
  assert.deepEqual(events, [['click Send', true], ['unrecognized', undefined]])
})
