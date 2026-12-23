import { Worker } from 'node:worker_threads'
import { DEFAULT_SPEECH_PACK, MULTILINGUAL_SPEECH_PACK } from './speech-packs.mjs'

const DEFAULT_STOP_IDLE_MS = 45000
const DEFAULT_WARM_IDLE_MS = 120000
const DEFAULT_ZIPFORMER_DRAIN_MS = 350
const DEFAULT_WHISPER_DRAIN_MS = 5000

// Keep a single local recognizer worker, never a microphone or recording, between runs.
// warm() loads model weights in the background without opening audio capture or network.
export class SpeechPool {
  constructor(WorkerType = Worker, { stopIdleMs = DEFAULT_STOP_IDLE_MS, warmIdleMs = DEFAULT_WARM_IDLE_MS } = {}) {
    this.WorkerType = WorkerType
    this.stopIdleMs = stopIdleMs
    this.warmIdleMs = warmIdleMs
    this.worker = null
    this.run = null
    this.generation = 0
    this.warmed = false
    this.warming = false
    this.warmWaiters = []
    this.pack = undefined
    this.language = undefined
  }

  get state() {
    if (this.run) return 'running'
    if (this.worker && this.warmed) return 'warm'
    if (this.worker && this.warming) return 'warming'
    return 'idle'
  }

  #sameWorkerConfig({ path, speed = 'normal', pack = DEFAULT_SPEECH_PACK }) {
    return this.path === path && this.speed === speed && this.pack === pack
  }

  isWarmFor({ path, speed = 'normal', pack = DEFAULT_SPEECH_PACK, language } = {}) {
    if (!this.worker || !this.warmed || !this.#sameWorkerConfig({ path, speed, pack })) return false
    if (language !== undefined && this.language !== language) return false
    return true
  }

  spawnWorker(path, speed, pack = DEFAULT_SPEECH_PACK, language = '') {
    this.path = path
    this.speed = speed
    this.pack = pack
    this.language = language
    this.warmed = false
    this.warming = false
    this.active = new Uint32Array(new SharedArrayBuffer(4))
    const worker = (this.worker = new this.WorkerType(new URL('./speech-worker.mjs', import.meta.url), {
      workerData: { path, speed, pack, language, active: this.active },
    }))
    worker.on('error', (error) => this.fail(worker, error))
    worker.on('exit', (code) => this.fail(worker, Error('Speech worker exited: ' + code)))
    worker.on('message', (data) => {
      if (worker !== this.worker) return
      if (data?.warmed) {
        this.warmed = true
        this.warming = false
        for (const waiter of this.warmWaiters.splice(0)) waiter.onWarm?.()
        return
      }
      const run = this.run
      if (!run || data.generation !== run.generation) return
      if (data.drained) {
        this.pendingDrain?.(true)
        this.stop()
        return
      }
      if (data.ready) {
        this.warmed = true
        this.warming = false
        for (const waiter of this.warmWaiters.splice(0)) waiter.onWarm?.()
        const ready = run.onReady
        run.onReady = null
        ready?.()
      } else if (data.unrecognized) {
        run.onUnrecognized?.(data.onsetId)
      } else if (data.onsetId !== undefined) {
        run.onText(data.text, data.final, data.onsetId)
      } else {
        run.onText(data.text, data.final)
      }
    })
    return worker
  }

  scheduleIdle(ms) {
    clearTimeout(this.timer)
    if (!Number.isFinite(ms) || ms <= 0) return
    this.timer = setTimeout(() => {
      if (!this.run) this.close()
    }, ms)
    this.timer.unref?.()
  }

  // Preload local recognizer weights without opening a microphone or accepting PCM.
  warm({
    path,
    speed = 'normal',
    pack = DEFAULT_SPEECH_PACK,
    language = '',
    idleMs = this.warmIdleMs,
    onWarm,
    onError,
  } = {}) {
    if (this.run) {
      if (this.#sameWorkerConfig({ path, speed, pack }) && this.warmed) onWarm?.()
      return false
    }
    if (this.worker && !this.#sameWorkerConfig({ path, speed, pack })) this.close()
    clearTimeout(this.timer)
    if (this.worker && this.warmed) {
      this.language = language
      this.scheduleIdle(idleMs)
      onWarm?.()
      return true
    }
    if (onWarm || onError) this.warmWaiters.push({ onWarm, onError })
    try {
      if (!this.worker) this.spawnWorker(path, speed, pack, language)
      if (!this.warming) {
        this.warming = true
        this.worker.postMessage({ type: 'warm' })
      }
      this.scheduleIdle(idleMs)
      return true
    } catch (error) {
      this.fail(this.worker, error)
      return false
    }
  }

  start({
    path,
    speed = 'normal',
    pack = DEFAULT_SPEECH_PACK,
    language = '',
    onText,
    onUnrecognized,
    onReady,
    onError,
    lookahead = false,
  }) {
    if (this.worker && !this.#sameWorkerConfig({ path, speed, pack })) this.close()
    else this.stop()
    clearTimeout(this.timer)
    const generation = (this.generation = (this.generation + 1) >>> 0 || 1)
    this.language = language
    this.run = { generation, onText, onUnrecognized, onReady, onError, lookahead, pack, language }
    try {
      if (!this.worker) this.spawnWorker(path, speed, pack, language)
      Atomics.store(this.active, 0, generation)
      this.worker.postMessage({
        type: 'start',
        generation,
        lookahead: pack === DEFAULT_SPEECH_PACK && speed === 'fast' && lookahead,
        language,
      })
    } catch (error) {
      this.fail(this.worker, error)
    }
  }

  push(samples, onsetId) {
    if (!this.run) return
    try {
      this.worker.postMessage({ type: 'pcm', generation: this.run.generation, samples, onsetId })
    } catch (error) {
      this.fail(this.worker, error)
    }
  }

  drain(timeoutMs) {
    if (!this.run || !this.worker) return Promise.resolve(false)
    const effectiveTimeout =
      timeoutMs ??
      (this.pack === MULTILINGUAL_SPEECH_PACK ? DEFAULT_WHISPER_DRAIN_MS : DEFAULT_ZIPFORMER_DRAIN_MS)
    const { generation } = this.run
    return new Promise((resolve) => {
      const finish = (ok) => {
        clearTimeout(timer)
        this.pendingDrain = null
        resolve(ok)
      }
      const timer = setTimeout(() => this.stop(), effectiveTimeout)
      this.pendingDrain = finish
      try {
        this.worker.postMessage({ type: 'drain', generation })
      } catch {
        this.close()
      }
    })
  }

  // Rotate the generation on the same worker. This revokes both queued PCM
  // and transcripts already in transit, without reopening the microphone.
  flush() {
    if (this.run) this.start({ path: this.path, speed: this.speed, ...this.run })
  }

  stop() {
    this.pendingDrain?.(false)
    if (!this.run) return
    const { generation } = this.run
    this.run = null
    // Invalidate already queued PCM without waiting for the worker's event loop.
    Atomics.store(this.active, 0, 0)
    try {
      this.worker.postMessage({ type: 'reset', generation })
    } catch {
      this.close()
      return
    }
    this.scheduleIdle(this.stopIdleMs)
  }

  fail(worker, error) {
    if (worker !== this.worker) return
    const run = this.run
    const waiters = this.warmWaiters.splice(0)
    this.close()
    for (const waiter of waiters) waiter.onError?.(error)
    run?.onError?.(error)
  }

  close() {
    this.pendingDrain?.(false)
    clearTimeout(this.timer)
    this.run = null
    this.warmed = false
    this.warming = false
    this.warmWaiters.length = 0
    this.path = undefined
    this.speed = undefined
    this.pack = undefined
    this.language = undefined
    const worker = this.worker
    this.worker = null
    if (worker) {
      Atomics.store(this.active, 0, 0)
      try {
        worker.postMessage({ type: 'close' })
      } catch {
        void worker.terminate()
      }
    }
  }
}
