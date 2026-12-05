/**
 * The one-in-flight capture slot required by architecture §7.3 phase 3.
 *
 * Invariants:
 * - Exactly one capture runs per target at a time; triggers raised while one is
 *   running coalesce to exactly one follow-up, never a queue.
 * - The slot is RELEASED on failure as well as success, so N consecutive
 *   failures never wedge it (§7.5).
 * - A trigger starts its capture synchronously, so the scan overlaps the agent's
 *   next step instead of waiting for a microtask turn.
 * - Turn-end reconcile (§7.3 phase 4) is authoritative and runs through
 *   {@link CaptureSlot.exclusive}: it never overlaps a capture, and its errors
 *   propagate to its awaiting caller instead of the failure callback.
 * - The internal chain NEVER rejects. {@link CaptureSlot.trigger} is
 *   fire-and-forget and nothing awaits what it starts, so a rejection there
 *   becomes an unhandled rejection and, under Node's defaults, kills the host
 *   process. Both throw sites inside the drain — the capture itself and the
 *   host's failure callback — are contained.
 * - A run that rejects, or whose capture resolves `true` ("incomplete: run me
 *   again"), is retried. When the drain ends with nothing pending it schedules
 *   at most one unref'd timer for `min(maxMs, baseMs * 2 ** (streak - 1))`,
 *   where `streak` counts consecutive unsuccessful runs. A clean run resets the
 *   streak; at `maxAttempts` scheduling stops until an external
 *   {@link CaptureSlot.trigger} or {@link CaptureSlot.exclusive} starts over.
 *   `settle()` never waits for a scheduled timer.
 * - `trigger`, `exclusive` and `dispose` cancel a scheduled timer. After
 *   `dispose` the slot starts no further capture.
 */
export interface CaptureSlotRetry {
  readonly baseMs?: number
  readonly maxMs?: number
  readonly maxAttempts?: number
}

export interface CaptureSlotOptions {
  readonly retry?: CaptureSlotRetry | false
}

const DEFAULT_RETRY: Required<CaptureSlotRetry> = { baseMs: 500, maxMs: 30_000, maxAttempts: 6 }

export class CaptureSlot {
  readonly #capture: () => Promise<boolean | void>
  readonly #onFailure: ((attempt: number, error: Error) => void) | undefined
  readonly #retry: Required<CaptureSlotRetry> | false
  #chain: Promise<void> = Promise.resolve()
  #busy = false
  #pending = false
  #failures = 0
  #streak = 0
  #timer: NodeJS.Timeout | undefined
  #disposed = false

  constructor(
    capture: () => Promise<boolean | void>,
    onFailure?: (attempt: number, error: Error) => void,
    options?: CaptureSlotOptions,
  ) {
    this.#capture = capture
    this.#onFailure = onFailure
    const retry = options?.retry
    this.#retry =
      retry === false
        ? false
        : {
            baseMs: retry?.baseMs ?? DEFAULT_RETRY.baseMs,
            maxMs: retry?.maxMs ?? DEFAULT_RETRY.maxMs,
            maxAttempts: retry?.maxAttempts ?? DEFAULT_RETRY.maxAttempts,
          }
  }

  /** Consecutive capture failures; reset by the first clean run. */
  get consecutiveFailures(): number {
    return this.#failures
  }

  /** Fire-and-forget Phase-3 trigger. Safe to call after every shell-capable step. */
  trigger(): void {
    if (this.#disposed) return
    this.#clearTimer()
    this.#restartIfExhausted()
    this.#start()
  }

  /** Run authoritative work with the slot held; captures queue behind it. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (!this.#disposed) {
      this.#clearTimer()
      this.#restartIfExhausted()
    }
    while (this.#busy) await this.#chain
    this.#busy = true
    let finished!: () => void
    this.#chain = new Promise<void>(resolve => {
      finished = resolve
    })
    try {
      return await work()
    } finally {
      this.#release()
      finished()
    }
  }

  /** Await every capture and exclusive job, including work queued while waiting. */
  async settle(): Promise<void> {
    let awaited: Promise<void> | undefined
    while (awaited !== this.#chain || this.#busy) {
      awaited = this.#chain
      await awaited
    }
  }

  /** Stop the slot permanently: cancel the retry timer and ignore later triggers. */
  dispose(): void {
    this.#disposed = true
    this.#clearTimer()
  }

  #start(): void {
    if (this.#busy) {
      this.#pending = true
      return
    }
    this.#busy = true
    this.#chain = this.#drain()
  }

  async #drain(): Promise<void> {
    let retry = false
    try {
      for (;;) {
        this.#pending = false
        try {
          const incomplete = (await this.#capture()) === true
          if (incomplete) {
            this.#streak += 1
          } else {
            this.#failures = 0
            this.#streak = 0
          }
          retry = incomplete
        } catch (error) {
          this.#failures += 1
          this.#streak += 1
          retry = true
          this.#notifyFailure(error instanceof Error ? error : new Error(String(error)))
        }
        if (!this.#pending || this.#disposed) break
      }
    } finally {
      this.#busy = false
    }
    if (retry) this.#scheduleRetry()
  }

  #scheduleRetry(): void {
    if (this.#disposed || this.#retry === false) return
    if (this.#streak >= this.#retry.maxAttempts) return
    this.#clearTimer()
    const delay = Math.min(this.#retry.maxMs, this.#retry.baseMs * 2 ** (this.#streak - 1))
    const timer = setTimeout(() => {
      this.#timer = undefined
      this.trigger()
    }, delay)
    timer.unref()
    this.#timer = timer
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #restartIfExhausted(): void {
    if (this.#retry !== false && this.#streak >= this.#retry.maxAttempts) this.#streak = 0
  }

  /**
   * Deliver a capture failure to host code without letting it escape.
   *
   * A throwing handler would reject {@link CaptureSlot.#drain}, and the drain
   * is started by the fire-and-forget {@link CaptureSlot.trigger}; nobody is
   * there to catch it. The handler's own bug is reported and dropped, and the
   * slot goes on to its next capture.
   */
  #notifyFailure(error: Error): void {
    try {
      this.#onFailure?.(this.#failures, error)
    } catch (handlerError: unknown) {
      console.error('TuddoFs capture failure handler threw', handlerError, { error })
    }
  }

  #release(): void {
    this.#busy = false
    if (!this.#pending || this.#disposed) return
    this.#busy = true
    this.#chain = this.#drain()
  }
}
