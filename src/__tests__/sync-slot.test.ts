import assert from 'node:assert/strict'
import test from 'node:test'

import { CaptureSlot } from '../sync/slot.js'

type Deferred = { promise: Promise<void>; resolve: () => void }

function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>(resolveFn => {
    resolve = resolveFn
  })
  return { promise, resolve }
}

test('a trigger starts the capture immediately and extra triggers coalesce to one follow-up', async () => {
  const gate = deferred()
  let started = 0
  const slot = new CaptureSlot(
    () => {
      started += 1
      return started === 1 ? gate.promise : Promise.resolve()
    },
    () => assert.fail('capture must not fail'),
  )

  slot.trigger()
  assert.equal(started, 1)
  slot.trigger()
  slot.trigger()
  slot.trigger()
  assert.equal(started, 1)

  gate.resolve()
  await slot.settle()
  assert.equal(started, 2)
})

test('a failed capture releases the slot, reports the attempt, and never wedges', async () => {
  const failures: { attempt: number; message: string }[] = []
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return runs <= 2 ? Promise.reject(new Error(`scan ${runs}`)) : Promise.resolve()
    },
    (attempt, error) => failures.push({ attempt, message: error.message }),
  )

  slot.trigger()
  await slot.settle()
  slot.trigger()
  await slot.settle()
  assert.deepEqual(failures, [
    { attempt: 1, message: 'scan 1' },
    { attempt: 2, message: 'scan 2' },
  ])
  assert.equal(slot.consecutiveFailures, 2)

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 3)
  assert.equal(slot.consecutiveFailures, 0)
  assert.equal(failures.length, 2)
})

test('a non-Error rejection still reaches the failure callback as an Error', async () => {
  const failures: Error[] = []
  const slot = new CaptureSlot(
    async () => {
      // A dying sandbox rejects with whatever it has; the slot must normalize it.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'target vanished'
    },
    (_attempt, error) => failures.push(error),
  )

  slot.trigger()
  await slot.settle()
  assert.equal(failures.length, 1)
  assert.ok(failures[0] instanceof Error)
  assert.match(String(failures[0]?.message), /target vanished/u)
})

test('a throwing failure handler is contained instead of rejecting the fire-and-forget chain', async () => {
  // trigger() never awaits what it starts. A handler throw that escaped #drain
  // would surface as an unhandled rejection and, under Node's defaults, kill
  // the host process — this test file failing IS that assertion.
  const errors: unknown[] = []
  const original = console.error
  console.error = (...args: unknown[]) => errors.push(args)
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return runs === 1 ? Promise.reject(new Error('scan 1')) : Promise.resolve()
    },
    () => {
      throw new Error('host failure handler exploded')
    },
  )

  try {
    slot.trigger()
    await slot.settle()
    assert.equal(slot.consecutiveFailures, 1)
    assert.equal(errors.length, 1)

    // The slot is released, not wedged: the next capture runs and succeeds.
    slot.trigger()
    await slot.settle()
  } finally {
    console.error = original
  }
  assert.equal(runs, 2)
  assert.equal(slot.consecutiveFailures, 0)
})

test('exclusive work never overlaps a capture and propagates its own errors', async () => {
  const running: string[] = []
  const gate = deferred()
  const slot = new CaptureSlot(async () => {
    running.push('capture:start')
    await gate.promise
    running.push('capture:end')
  })

  slot.trigger()
  const exclusive = slot.exclusive(async () => {
    running.push('reconcile')
    return 'done'
  })
  assert.deepEqual(running, ['capture:start'])

  gate.resolve()
  assert.equal(await exclusive, 'done')
  assert.deepEqual(running, ['capture:start', 'capture:end', 'reconcile'])

  await assert.rejects(
    slot.exclusive(() => Promise.reject(new Error('reconcile failed'))),
    /reconcile failed/u,
  )
  await slot.settle()
})

test('triggers raised during exclusive work run after it, one at a time', async () => {
  const order: string[] = []
  const slot = new CaptureSlot(() => {
    order.push('capture')
    return Promise.resolve()
  })

  await slot.exclusive(async () => {
    order.push('reconcile')
    slot.trigger()
    slot.trigger()
    order.push('reconcile:end')
  })
  await slot.settle()

  assert.deepEqual(order, ['reconcile', 'reconcile:end', 'capture'])
})

test('settle waits for work queued while it is already waiting', async () => {
  const gate = deferred()
  let runs = 0
  const slot = new CaptureSlot(async () => {
    runs += 1
    if (runs === 1) await gate.promise
  })

  slot.trigger()
  const settled = slot.settle()
  slot.trigger()
  gate.resolve()
  await settled

  assert.equal(runs, 2)
})

test('a failed capture is retried by the timer and a clean run resets the backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failures: Error[] = []
  const failedRuns = new Set([1, 2, 4])
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return failedRuns.has(runs) ? Promise.reject(new Error(`scan ${runs}`)) : Promise.resolve()
    },
    (_attempt, error) => failures.push(error),
    { retry: { baseMs: 5, maxMs: 1000, maxAttempts: 4 } },
  )

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)
  assert.equal(slot.consecutiveFailures, 1)

  // No new trigger: the timer alone re-runs the failed capture.
  t.mock.timers.tick(4)
  assert.equal(runs, 1)
  t.mock.timers.tick(1)
  await slot.settle()
  assert.equal(runs, 2)
  assert.equal(slot.consecutiveFailures, 2)

  // Backoff doubled: the second retry waits 10 ms, not 5.
  t.mock.timers.tick(9)
  assert.equal(runs, 2)
  t.mock.timers.tick(1)
  await slot.settle()
  assert.equal(runs, 3)
  assert.equal(slot.consecutiveFailures, 0)

  // The clean run left nothing scheduled.
  t.mock.timers.tick(10_000)
  assert.equal(runs, 3)

  // After the reset the next failure retries after baseMs again, not 20 ms.
  slot.trigger()
  await slot.settle()
  assert.equal(runs, 4)
  assert.equal(slot.consecutiveFailures, 1)
  t.mock.timers.tick(4)
  assert.equal(runs, 4)
  t.mock.timers.tick(1)
  await slot.settle()
  assert.equal(runs, 5)
  assert.deepEqual(
    failures.map(error => error.message),
    ['scan 1', 'scan 2', 'scan 4'],
  )
})

test('a capture resolving true is re-run by the timer without counting as a failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failures: Error[] = []
  let runs = 0
  const slot = new CaptureSlot(
    async () => {
      runs += 1
      return runs === 1 ? true : undefined
    },
    (_attempt, error) => failures.push(error),
    { retry: { baseMs: 5 } },
  )

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)
  assert.equal(slot.consecutiveFailures, 0)
  assert.equal(failures.length, 0)

  t.mock.timers.tick(5)
  await slot.settle()
  assert.equal(runs, 2)
  assert.equal(slot.consecutiveFailures, 0)
  assert.equal(failures.length, 0)

  t.mock.timers.tick(10_000)
  assert.equal(runs, 2)
})

test('after maxAttempts unsuccessful runs nothing is scheduled until an external trigger starts over', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return Promise.reject(new Error(`scan ${runs}`))
    },
    undefined,
    { retry: { baseMs: 5, maxAttempts: 3 } },
  )

  slot.trigger()
  await slot.settle()
  t.mock.timers.tick(5)
  await slot.settle()
  t.mock.timers.tick(10)
  await slot.settle()
  assert.equal(runs, 3)
  assert.equal(slot.consecutiveFailures, 3)

  // The streak is exhausted: no retry no matter how long we wait.
  t.mock.timers.tick(100_000)
  assert.equal(runs, 3)

  // An external trigger starts a fresh streak, so its failure retries again.
  slot.trigger()
  await slot.settle()
  assert.equal(runs, 4)
  t.mock.timers.tick(5)
  await slot.settle()
  assert.equal(runs, 5)
})

test('retry: false schedules nothing while failures still count and triggers still run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failures: Error[] = []
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return Promise.reject(new Error(`scan ${runs}`))
    },
    (_attempt, error) => failures.push(error),
    { retry: false },
  )

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)
  assert.equal(slot.consecutiveFailures, 1)
  assert.equal(failures.length, 1)

  t.mock.timers.tick(100_000)
  assert.equal(runs, 1)

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 2)
  assert.equal(slot.consecutiveFailures, 2)
  t.mock.timers.tick(100_000)
  assert.equal(runs, 2)
})

test('dispose cancels a scheduled retry and makes trigger a no-op', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return Promise.reject(new Error('scan'))
    },
    undefined,
    { retry: { baseMs: 5 } },
  )

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)

  slot.dispose()
  t.mock.timers.tick(100_000)
  assert.equal(runs, 1)

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)
  assert.equal(slot.consecutiveFailures, 1)
})

test('an external trigger while a retry timer is pending cancels the timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let runs = 0
  const slot = new CaptureSlot(
    () => {
      runs += 1
      return runs <= 2 ? Promise.reject(new Error(`scan ${runs}`)) : Promise.resolve()
    },
    undefined,
    { retry: { baseMs: 5 } },
  )

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)

  // Cancels the 5 ms timer and starts the capture now.
  slot.trigger()
  assert.equal(runs, 2)
  await slot.settle()

  // The canceled timer would have fired at t=5; only the new one (10 ms) is live.
  t.mock.timers.tick(5)
  assert.equal(runs, 2)
  t.mock.timers.tick(5)
  await slot.settle()
  assert.equal(runs, 3)
})

test('exclusive while a retry timer is pending cancels the timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const order: string[] = []
  const slot = new CaptureSlot(
    () => {
      order.push('capture')
      return Promise.reject(new Error('scan'))
    },
    undefined,
    { retry: { baseMs: 5 } },
  )

  slot.trigger()
  await slot.settle()
  assert.deepEqual(order, ['capture'])

  assert.equal(
    await slot.exclusive(async () => {
      order.push('reconcile')
      return 'done'
    }),
    'done',
  )

  t.mock.timers.tick(100_000)
  await slot.settle()
  assert.deepEqual(order, ['capture', 'reconcile'])
  assert.equal(slot.consecutiveFailures, 1)
})

test('a retry timer never causes two captures to overlap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = deferred()
  let runs = 0
  let active = 0
  let maxActive = 0
  const slot = new CaptureSlot(
    async () => {
      runs += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (runs === 1) return true
        if (runs === 2) await gate.promise
        return undefined
      } finally {
        active -= 1
      }
    },
    undefined,
    { retry: { baseMs: 5 } },
  )

  slot.trigger()
  await slot.settle()
  assert.equal(runs, 1)

  t.mock.timers.tick(5)
  assert.equal(runs, 2)
  assert.equal(active, 1)

  // A retried capture holding the slot starts no timer of its own.
  t.mock.timers.tick(10_000)
  assert.equal(runs, 2)

  // A trigger during the retried capture coalesces to one follow-up.
  slot.trigger()
  assert.equal(runs, 2)

  gate.resolve()
  await slot.settle()
  assert.equal(runs, 3)
  assert.equal(maxActive, 1)
})
