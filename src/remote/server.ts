import { randomUUID } from 'node:crypto'
import { InvariantError, NotFoundError, TuddoFsError } from '../errors.js'
import type { CaptureUploadSlot, CaptureUploadInput, PresignOptions, WriteOptions } from '../session.js'
import type { CaptureWrite, TuddoFsLogger } from '../kernel.js'
import type { SyncMount, SyncSession } from '../sync/session.js'
import {
  bigintFromWire,
  isRecord,
  serializeError,
  sizeFromWire,
  sizeToWire,
  type RemoteOp,
  type RemoteRequest,
  type RemoteResponse,
} from './protocol.js'

/** Options for {@link createRemoteSessionHandler}. */
export interface RemoteSessionHandlerOptions {
  /** Receives every non-TuddoFs error. Defaults to `console.error`. */
  readonly logger?: TuddoFsLogger
  /** Largest request body accepted, in bytes. Defaults to 64 MiB. */
  readonly maxBodyBytes?: number
  /** How long an upload slot may stay open before it is discarded. Defaults to 2 hours. */
  readonly slotTtlMs?: number
}

/** The host side of a remote session: one request in, one response out, plus teardown. */
export interface RemoteSessionHandler {
  /** Validate and run one request. Never rejects for a bad request; the failure comes back as an error response. */
  handle(request: RemoteRequest): Promise<RemoteResponse>
  /** Discard every open upload slot and refuse later requests. Idempotent. */
  dispose(): Promise<void>
}

interface Outcome {
  readonly result: unknown
  readonly body?: Buffer
}

interface Slot {
  readonly slot: CaptureUploadSlot
  readonly timer: NodeJS.Timeout
}

type Args = Readonly<Record<string, unknown>>

const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024
const DEFAULT_SLOT_TTL_MS = 2 * 60 * 60 * 1000
/** Open upload slots one peer may hold; the engine uploads four at a time, so this only stops a runaway peer. */
const MAX_OPEN_SLOTS = 64
const BODY_OPS: ReadonlySet<RemoteOp> = new Set<RemoteOp>(['write', 'capture'])

function malformed(reason: string): InvariantError {
  return new InvariantError(`Malformed remote request: ${reason}`)
}

function expectKeys(args: Args, keys: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!keys.includes(key)) throw malformed(`unknown argument ${key}`)
  }
}

function stringArg(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw malformed(`${key} must be a string`)
  return value
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw malformed(`${name} must be an array of strings`)
  }
  return value
}

function presignOptions(value: unknown): PresignOptions | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw malformed('options must be an object')
  expectKeys(value, ['method', 'ttlSeconds', 'sha256'])
  if (value.method !== undefined && value.method !== 'GET' && value.method !== 'PUT') {
    throw malformed('method must be GET or PUT')
  }
  if (value.ttlSeconds !== undefined && typeof value.ttlSeconds !== 'number') {
    throw malformed('ttlSeconds must be a number')
  }
  if (value.sha256 !== undefined && typeof value.sha256 !== 'string') throw malformed('sha256 must be a string')
  return value
}

function writeOptions(value: unknown): WriteOptions | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw malformed('options must be an object')
  expectKeys(value, ['ifSha'])
  if (value.ifSha !== undefined && value.ifSha !== null && typeof value.ifSha !== 'string') {
    throw malformed('ifSha must be a string or null')
  }
  return value
}

function modeField(value: unknown): { mode?: 0o644 | 0o755 } {
  if (value === undefined) return {}
  if (value !== 0o644 && value !== 0o755) throw malformed('mode must be 0o644 or 0o755')
  return { mode: value }
}

/**
 * Decode the capture writes. Bytes-form writes take their bytes from the body
 * in order; the lengths must account for the whole body, so no byte is unclaimed.
 */
function captureWrites(value: unknown, payload: Buffer): CaptureWrite[] {
  if (!Array.isArray(value)) throw malformed('writes must be an array')
  let offset = 0
  const writes = value.map((item): CaptureWrite => {
    if (!isRecord(item)) throw malformed('write must be an object')
    if ('length' in item) {
      expectKeys(item, ['path', 'length', 'mode'])
      const length = item.length
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        throw malformed('write length must be a non-negative integer')
      }
      const start = offset
      offset += length
      if (offset > payload.length) throw malformed('write lengths exceed the body')
      return { path: stringArg(item, 'path'), bytes: payload.subarray(start, offset), ...modeField(item.mode) }
    }
    expectKeys(item, ['path', 'sha256', 'sizeBytes', 'mode'])
    const sizeBytes = sizeFromWire(item.sizeBytes)
    if (sizeBytes === undefined) throw malformed('write sizeBytes must be a size')
    return {
      path: stringArg(item, 'path'),
      sha256: stringArg(item, 'sha256'),
      sizeBytes,
      ...modeField(item.mode),
    }
  })
  if (offset !== payload.length) throw malformed('write lengths do not match the body')
  return writes
}

function checkBody(op: RemoteOp, body: Buffer | undefined, maxBodyBytes: number): void {
  if (BODY_OPS.has(op) && body === undefined) throw malformed(`${op} requires a body`)
  if (!BODY_OPS.has(op) && body !== undefined) throw malformed(`${op} takes no body`)
  if (body !== undefined && body.length > maxBodyBytes) throw malformed('body exceeds the size limit')
}

function requireBody(body: Buffer | undefined): Buffer {
  if (body === undefined) throw malformed('body is required')
  return body
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/**
 * Wrap a live sync session as the host side of a remote session. Every request
 * is validated before it reaches the session; upload slots are held here under
 * opaque ids so the engine never sees a server-side handle.
 */
export function createRemoteSessionHandler(
  session: SyncSession,
  options: RemoteSessionHandlerOptions = {},
): RemoteSessionHandler {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const slotTtlMs = options.slotTtlMs ?? DEFAULT_SLOT_TTL_MS
  const slots = new Map<string, Slot>()
  let disposed = false

  const report = (error: unknown): void => {
    if (options.logger) options.logger.error(error)
    else console.error(error)
  }

  const takeSlot = (id: string): CaptureUploadSlot => {
    const entry = slots.get(id)
    if (!entry) throw new NotFoundError('capture upload slot')
    clearTimeout(entry.timer)
    slots.delete(id)
    return entry.slot
  }

  const registerSlot = (slot: CaptureUploadSlot): string => {
    const id = randomUUID()
    const timer = setTimeout(() => {
      const entry = slots.get(id)
      if (!entry) return
      slots.delete(id)
      entry.slot.discard().catch(report)
    }, slotTtlMs)
    timer.unref()
    slots.set(id, { slot, timer })
    return id
  }

  async function dispatch(request: RemoteRequest): Promise<Outcome> {
    const { op, args, body } = request
    checkBody(op, body, maxBodyBytes)
    const mountOf = (): SyncMount => session.mount(stringArg(args, 'mount'))
    switch (op) {
      case 'mounts':
        expectKeys(args, [])
        return { result: await session.mounts() }
      case 'diff':
        expectKeys(args, ['a', 'b'])
        return { result: await session.diff(stringArg(args, 'a'), stringArg(args, 'b')) }
      case 'glob': {
        expectKeys(args, ['mount', 'pattern'])
        const entries = await mountOf().glob(stringArg(args, 'pattern'))
        return {
          result: entries.map(entry => ({
            ...entry,
            sizeBytes: entry.sizeBytes === undefined ? undefined : sizeToWire(entry.sizeBytes),
          })),
        }
      }
      case 'readBytes': {
        expectKeys(args, ['mount', 'path'])
        const bytes = await mountOf().readBytes(stringArg(args, 'path'))
        return { result: null, body: asBuffer(bytes) }
      }
      case 'presign': {
        expectKeys(args, ['mount', 'path', 'options'])
        const options = presignOptions(args.options)
        return { result: await mountOf().presign(stringArg(args, 'path'), options) }
      }
      case 'write': {
        expectKeys(args, ['mount', 'path', 'options'])
        const payload = requireBody(body)
        const options = writeOptions(args.options)
        const written = await mountOf().write(stringArg(args, 'path'), payload, options)
        return { result: { ...written, sizeBytes: sizeToWire(written.sizeBytes) } }
      }
      case 'history': {
        expectKeys(args, ['mount', 'path'])
        const records = await mountOf().history(stringArg(args, 'path'))
        return { result: records.map(record => ({ ...record, createdAt: record.createdAt.toISOString() })) }
      }
      case 'capture': {
        expectKeys(args, ['mount', 'writes', 'deletes'])
        const payload = requireBody(body)
        const writes = captureWrites(args.writes, payload)
        const deletes = stringArray(args.deletes, 'deletes')
        return { result: await mountOf().capture({ writes, deletes }) }
      }
      case 'captureUpload.begin': {
        expectKeys(args, ['mount', 'sha256', 'sizeBytes', 'ttlSeconds'])
        if (slots.size >= MAX_OPEN_SLOTS) throw new InvariantError('Too many open capture upload slots')
        const sizeBytes = bigintFromWire(args.sizeBytes)
        if (sizeBytes === undefined) throw malformed('sizeBytes must be a decimal string')
        if (args.ttlSeconds !== undefined && typeof args.ttlSeconds !== 'number') {
          throw malformed('ttlSeconds must be a number')
        }
        const input: CaptureUploadInput = {
          sha256: stringArg(args, 'sha256'),
          sizeBytes,
          ...(args.ttlSeconds === undefined ? {} : { ttlSeconds: args.ttlSeconds }),
        }
        const slot = await mountOf().beginCaptureUpload(input)
        if (disposed) {
          await slot.discard()
          throw new InvariantError('Remote session handler is disposed')
        }
        return { result: { slot: registerSlot(slot), request: slot.request } }
      }
      case 'captureUpload.promote': {
        expectKeys(args, ['slot'])
        const slot = takeSlot(stringArg(args, 'slot'))
        const bound = await slot.promote()
        return { result: { sha256: bound.sha256, sizeBytes: sizeToWire(bound.sizeBytes) } }
      }
      case 'captureUpload.discard': {
        expectKeys(args, ['slot'])
        await takeSlot(stringArg(args, 'slot')).discard()
        return { result: null }
      }
      default:
        throw malformed('unknown operation')
    }
  }

  return {
    async handle(request) {
      try {
        if (disposed) throw new InvariantError('Remote session handler is disposed')
        const outcome = await dispatch(request)
        return { ok: true, result: outcome.result, body: outcome.body }
      } catch (error) {
        if (!(error instanceof TuddoFsError)) report(error)
        return { ok: false, error: serializeError(error) }
      }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      const open = [...slots.values()]
      slots.clear()
      await Promise.all(
        open.map(({ slot, timer }) => {
          clearTimeout(timer)
          return slot.discard().catch(report)
        }),
      )
    },
  }
}
