import type {
  CaptureUploadRequest,
  CaptureUploadSlot,
  DiffRecord,
  HistoryRecord,
  SessionEntry,
  SessionMount,
} from '../session.js'
import type { CaptureResult, CaptureWrite, ChecksumEnforcedPresignedPut, WriteResult } from '../kernel.js'
import { SyncSessionUnavailableError } from '../sync/errors.js'
import type { SyncMount, SyncSession } from '../sync/session.js'
import {
  bigintFromWire,
  dateFromWire,
  isRecord,
  reviveError,
  sizeFromWire,
  sizeToWire,
  type RemoteCall,
  type RemoteErrorPayload,
  type RemoteOp,
  type RemoteRequest,
} from './protocol.js'

type Args = Readonly<Record<string, unknown>>

interface Reply {
  readonly result: unknown
  readonly body: Buffer | undefined
}

function unavailable(reason: string, cause?: unknown): SyncSessionUnavailableError {
  const error = new SyncSessionUnavailableError(reason)
  return cause === undefined ? error : Object.assign(error, { cause })
}

/** Bytes a caller handed in, as the Buffer the body carries. A view when the input is already binary. */
function toBuffer(bytes: Buffer | Uint8Array | string): Buffer {
  if (typeof bytes === 'string') return Buffer.from(bytes, 'utf8')
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function wireArray(result: unknown, name: string): unknown[] {
  if (!Array.isArray(result)) throw unavailable(`remote ${name} result is not an array`)
  return result
}

function wireRecord(result: unknown, name: string): Record<string, unknown> {
  if (!isRecord(result)) throw unavailable(`remote ${name} result is not an object`)
  return result
}

function wireString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw unavailable(`remote ${name} is not a string`)
  return value
}

function wireBigint(value: unknown, name: string): bigint {
  const decoded = bigintFromWire(value)
  if (decoded === undefined) throw unavailable(`remote ${name} is not a bigint`)
  return decoded
}

function wireSize(value: unknown, name: string): bigint | number | undefined {
  if (value === undefined) return undefined
  const decoded = sizeFromWire(value)
  if (decoded === undefined) throw unavailable(`remote ${name} is not a size`)
  return decoded
}

function wireDate(value: unknown, name: string): Date {
  const decoded = dateFromWire(value)
  if (decoded === undefined) throw unavailable(`remote ${name} is not a date`)
  return decoded
}

/**
 * Build a sync session whose every verb is one call across the transport. A
 * failed transport and a malformed reply both surface as
 * `SyncSessionUnavailableError`; a host-side error is revived as its own class.
 */
export function createRemoteSession(call: RemoteCall): SyncSession {
  const send = async (op: RemoteOp, args: Args, body?: Buffer): Promise<Reply> => {
    const request: RemoteRequest = body === undefined ? { op, args } : { op, args, body }
    let response: unknown
    try {
      response = await call(request)
    } catch (error) {
      throw unavailable(`remote ${op} failed in transport`, error)
    }
    if (!isRecord(response) || typeof response.ok !== 'boolean') {
      throw unavailable(`remote ${op} returned a malformed response`)
    }
    if (response.ok === false) {
      if (!isRecord(response.error) || typeof response.error.name !== 'string') {
        throw unavailable(`remote ${op} returned a malformed error`)
      }
      throw reviveError(response.error as unknown as RemoteErrorPayload)
    }
    if (response.body !== undefined && !Buffer.isBuffer(response.body)) {
      throw unavailable(`remote ${op} returned a malformed body`)
    }
    return { result: response.result, body: response.body }
  }

  const uploadSlot = (id: string, request: CaptureUploadRequest | null): CaptureUploadSlot => ({
    request,
    async promote() {
      const reply = await send('captureUpload.promote', { slot: id })
      const bound = wireRecord(reply.result, 'captureUpload.promote')
      return {
        sha256: wireString(bound.sha256, 'captureUpload.promote sha256'),
        sizeBytes: wireBigint(bound.sizeBytes, 'captureUpload.promote sizeBytes'),
      }
    },
    async discard() {
      await send('captureUpload.discard', { slot: id })
    },
  })

  const captureBody = (writes: readonly CaptureWrite[]): { wire: unknown[]; body: Buffer } => {
    const pieces: Buffer[] = []
    const wire = writes.map(write => {
      if ('bytes' in write) {
        const bytes = toBuffer(write.bytes)
        pieces.push(bytes)
        return { path: write.path, length: bytes.length, mode: write.mode }
      }
      return {
        path: write.path,
        sha256: write.sha256,
        sizeBytes: sizeToWire(write.sizeBytes),
        mode: write.mode,
      }
    })
    return { wire, body: Buffer.concat(pieces) }
  }

  const mountOf = (key: string): SyncMount => ({
    async glob(pattern) {
      const reply = await send('glob', { mount: key, pattern })
      return wireArray(reply.result, 'glob').map((entry): SessionEntry => {
        const record = wireRecord(entry, 'glob entry')
        const sizeBytes = wireSize(record.sizeBytes, 'glob sizeBytes')
        return { ...record, sizeBytes } as SessionEntry
      })
    },
    async readBytes(path) {
      const reply = await send('readBytes', { mount: key, path })
      if (reply.body === undefined) throw unavailable('remote readBytes returned no body')
      return reply.body
    },
    async presign(path, options) {
      const reply = await send('presign', { mount: key, path, options })
      if (typeof reply.result === 'string') return reply.result
      return wireRecord(reply.result, 'presign') as unknown as ChecksumEnforcedPresignedPut
    },
    async write(path, bytes, options) {
      const reply = await send('write', { mount: key, path, options }, toBuffer(bytes))
      const written = wireRecord(reply.result, 'write')
      return {
        path: wireString(written.path, 'write path'),
        sha256: wireString(written.sha256, 'write sha256'),
        sizeBytes: wireBigint(written.sizeBytes, 'write sizeBytes'),
        commitSha: wireString(written.commitSha, 'write commitSha'),
      } satisfies WriteResult
    },
    async history(path) {
      const reply = await send('history', { mount: key, path })
      return wireArray(reply.result, 'history').map((record): HistoryRecord => {
        const row = wireRecord(record, 'history record')
        return { ...row, createdAt: wireDate(row.createdAt, 'history createdAt') } as HistoryRecord
      })
    },
    async capture(input) {
      const { wire, body } = captureBody(input.writes)
      const reply = await send('capture', { mount: key, writes: wire, deletes: [...input.deletes] }, body)
      return wireRecord(reply.result, 'capture') as unknown as CaptureResult
    },
    async beginCaptureUpload(input) {
      const reply = await send('captureUpload.begin', {
        mount: key,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes.toString(),
        ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
      })
      const begun = wireRecord(reply.result, 'captureUpload.begin')
      return uploadSlot(
        wireString(begun.slot, 'captureUpload slot'),
        (begun.request ?? null) as CaptureUploadRequest | null,
      )
    },
  })

  return {
    mount: mountOf,
    async mounts() {
      return wireArray((await send('mounts', {})).result, 'mounts') as SessionMount[]
    },
    async diff(a, b) {
      return wireArray((await send('diff', { a, b })).result, 'diff') as DiffRecord[]
    },
  }
}
