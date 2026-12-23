// A single local slot. Only an explicit consumer can send a frame anywhere.
// Post-input barriers always use acquisition START; slowMaxAge allows a bounded slow compositor capture that just completed.
const movingMs = 100
const idleMs = 800
const cancelled = () => new DOMException('Screen capture stopped', 'AbortError')

// Cancelling a reader must not interrupt another reader of the same frame.
function waitFor(work, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

export class VisualStream {
  #run = null
  #flight = null
  #generation = 0

  constructor({ capture, digest, focus, wants, now = () => performance.now() }) {
    Object.assign(this, { capture, digest, focus, wants, now })
  }

  get active() {
    if (!this.#run) return false
    try {
      if (this.wants()) return true
    } catch {
      // A closed panel or missing permission is not a capture opportunity.
    }
    this.stop()
    return false
  }

  start(owner, compact = false) {
    if (this.active && this.#run.owner === owner && this.#run.compact === compact) return
    this.#begin(owner, compact, Symbol())
  }

  #begin(owner, compact, lease, afterInput = false) {
    this.stop()
    const run = (this.#run = {
      owner,
      compact,
      lease,
      generation: ++this.#generation,
      controller: new AbortController(),
      interval: movingMs,
    })
    if (!this.active) return
    // Session records inputAt after perform() returns. A capture started
    // synchronously inside perform() would always miss that barrier. Give
    // the consumer first refusal and otherwise prefetch on the next tick.
    if (afterInput) this.#schedule(run, 0)
    else this.#background(run)
  }

  stop() {
    const run = this.#run
    if (!run) return
    this.#run = null
    run.sample = null
    clearTimeout(run.timer)
    run.controller.abort()
  }

  invalidate() {
    const run = this.#run
    if (!run) return
    this.#begin(run.owner, run.compact, run.lease, true)
  }

  // A clause can wake a sleeping sampler while recognition continues.
  // This is only a hint. read() still checks acquisition time and focus.
  prime({ after = -Infinity, maxAge = 110 } = {}) {
    if (!this.active || this.#flight || this.peek({ after, maxAge })) return
    if (this.#run) this.#background(this.#run)
  }

  #schedule(run, delay) {
    run.timer = setTimeout(() => this.#background(run), delay)
    run.timer.unref?.()
  }

  #background(run) {
    // Opportunistic failures back off. An explicit read still surfaces errors.
    this.#pull(run).catch(() => {})
  }

  async #pull(run) {
    if (this.#run !== run || !this.active) throw cancelled()
    clearTimeout(run.timer)
    if (this.#flight) {
      if (this.#flight.run === run) return this.#flight.work
      // A compositor capture can ignore abort. Serialize across generations too.
      await this.#flight.work.catch(() => {})
      return this.#pull(run)
    }
    const work = this.#sample(run)
    this.#flight = { run, work }
    try {
      return await work
    } finally {
      this.#flight = null
      if (this.#run === run && this.active) this.#schedule(run, run.interval)
    }
  }

  async #sample(run) {
    try {
      const focus = this.focus()
      const startedAt = this.now()
      const frame = await this.capture(run.controller.signal, run.compact)
      const completedAt = this.now()
      if (this.#run !== run || !this.active) throw cancelled()
      if (this.focus() !== focus) {
        run.interval = movingMs
        run.sample = null
        return
      }
      const hash = this.digest(frame)
      const minInterval = Math.min(idleMs, Math.max(movingMs, completedAt - startedAt))
      run.interval =
        hash === run.sample?.hash
          ? Math.min(idleMs, Math.max(minInterval, run.interval * 2))
          : minInterval
      run.sample = Object.freeze({ frame, hash, focus, startedAt, completedAt, generation: run.generation })
    } catch (error) {
      run.sample = null
      run.interval = idleMs
      throw error
    }
  }

  peek({ after = -Infinity, maxAge = 120, slowMaxAge = 0 } = {}) {
    if (!this.active) return null
    const sample = this.#run.sample
    if (!sample) return null
    try {
      if (sample.focus === this.focus()) {
        const now = this.now()
        const age = now - sample.startedAt
        const fresh = age >= 0 && age <= maxAge
        const freshSlow =
          !fresh &&
          slowMaxAge > maxAge &&
          age >= 0 &&
          age <= slowMaxAge &&
          sample.completedAt - sample.startedAt > maxAge &&
          now - sample.completedAt >= 0 &&
          now - sample.completedAt <= maxAge
        return (fresh || freshSlow) && sample.startedAt >= after ? sample : null
      }
    } catch {
      // Never resurrect this slot if the old focus returns.
    }
    this.#run.sample = null
    return null
  }

  async read(signal, options) {
    signal.throwIfAborted()
    if (!this.active) throw cancelled()
    const { lease } = this.#run
    // A shared capture may have started just before an input, changed focus
    // or taken too long. Permit one replacement, never an unbounded spin.
    for (let attempt = 0; attempt <= 2; attempt++) {
      signal.throwIfAborted()
      const run = this.#run
      if (run?.lease !== lease) throw cancelled()
      const sample = this.peek(options)
      if (sample) return sample.frame
      if (attempt === 2) break
      const active = AbortSignal.any([signal, run.controller.signal])
      try {
        await waitFor(this.#pull(run), active)
      } catch (error) {
        // Invalidation after input can replace the slot for the same reader,
        // but stop() followed by start() must invalidate every old request.
        if (this.#run?.lease !== lease || this.#run === run) throw error
      }
    }
    throw Error('屏幕帧已过期，请重新下令')
  }
}
