/**
 * The wire contract between a remote sync host and the sync engine's session.
 *
 * A frame is `[u32 BE header length][header JSON][body bytes]`. The header is
 * the message without its body, plus `hasBody`, so an empty body and an absent
 * body are different on the wire. Bytes travel only in the body; every other
 * value is JSON. Bigints travel as decimal strings and dates as ISO-8601, and
 * both are restored by the side that decodes them, so the engine sees the same
 * types a local session returns.
 *
 * Errors cross the wire as payloads that name the class. Both sides revive them
 * into the same `TuddoFsError` subclass with the same message, context and
 * fields, so `instanceof` checks in the engine behave identically remotely.
 */
import {
  BranchSettledError,
  EditMatchError,
  GrantResolverError,
  InvariantError,
  MergePendingApprovalError,
  NotFoundError,
  PermissionDeniedError,
  PreconditionFailedError,
  RefConflictError,
  SchemaDriftError,
  StorageError,
  TuddoFsError,
} from '../errors.js'
import {
  SyncCaptureError,
  SyncFencedError,
  SyncLimitError,
  SyncSessionUnavailableError,
  SyncTargetError,
} from '../sync/errors.js'
import { InvalidCommitTimestampError, InvalidMountKeyError, InvalidPathError } from '../validation.js'

/** Every operation a remote session can carry. The server rejects any other name. */
export const REMOTE_OPS = [
  'mounts',
  'diff',
  'glob',
  'readBytes',
  'presign',
  'write',
  'history',
  'capture',
  'captureUpload.begin',
  'captureUpload.promote',
  'captureUpload.discard',
] as const

export type RemoteOp = (typeof REMOTE_OPS)[number]

/** One call from the engine side. `body` is present exactly for the ops that carry bytes. */
export interface RemoteRequest {
  readonly op: RemoteOp
  readonly args: Readonly<Record<string, unknown>>
  readonly body?: Buffer
}

/** The server's answer: a result (and body, for `readBytes`) or a revivable error. */
export type RemoteResponse =
  | { readonly ok: true; readonly result: unknown; readonly body?: Buffer }
  | { readonly ok: false; readonly error: RemoteErrorPayload }

/** A serialized error. `details` and `cause` carry the extra fields an error class adds. */
export interface RemoteErrorPayload {
  readonly name: string
  readonly message: string
  readonly context?: Readonly<Record<string, string>>
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: RemoteErrorPayload
}

/**
 * Transport seam: one request in, one response out. Anything that can carry a
 * request and return its response satisfies it — a socket, a pipe, an HTTP
 * POST, or a function in the same process.
 */
export type RemoteCall = (request: RemoteRequest) => Promise<RemoteResponse>

const HEADER_LENGTH_BYTES = 4

/** Error class names the wire may restore, mapped to the prototype that gives each its `instanceof`. */
const ERROR_PROTOTYPES: Readonly<Record<string, object>> = {
  [SchemaDriftError.name]: SchemaDriftError.prototype,
  [InvariantError.name]: InvariantError.prototype,
  [PermissionDeniedError.name]: PermissionDeniedError.prototype,
  [PreconditionFailedError.name]: PreconditionFailedError.prototype,
  [RefConflictError.name]: RefConflictError.prototype,
  [NotFoundError.name]: NotFoundError.prototype,
  [BranchSettledError.name]: BranchSettledError.prototype,
  [MergePendingApprovalError.name]: MergePendingApprovalError.prototype,
  [GrantResolverError.name]: GrantResolverError.prototype,
  [StorageError.name]: StorageError.prototype,
  [EditMatchError.name]: EditMatchError.prototype,
  [InvalidPathError.name]: InvalidPathError.prototype,
  [InvalidMountKeyError.name]: InvalidMountKeyError.prototype,
  [InvalidCommitTimestampError.name]: InvalidCommitTimestampError.prototype,
  [SyncTargetError.name]: SyncTargetError.prototype,
  [SyncFencedError.name]: SyncFencedError.prototype,
  [SyncLimitError.name]: SyncLimitError.prototype,
  [SyncCaptureError.name]: SyncCaptureError.prototype,
  [SyncSessionUnavailableError.name]: SyncSessionUnavailableError.prototype,
}

/** Fields the error base class owns; they are rebuilt from the payload, never copied from `details`. */
const RESERVED_ERROR_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'message',
  'stack',
  'context',
  'tenant',
  'mount',
  'path',
  'ref',
  'cause',
])

/** Serialize a frame. Headers are JSON; the body is appended byte for byte. */
export function encodeRemoteFrame(message: RemoteRequest | RemoteResponse): Buffer {
  const body = 'body' in message ? message.body : undefined
  const header = Buffer.from(JSON.stringify({ ...message, body: undefined, hasBody: body !== undefined }), 'utf8')
  const length = Buffer.allocUnsafe(HEADER_LENGTH_BYTES)
  length.writeUInt32BE(header.length, 0)
  return body === undefined ? Buffer.concat([length, header]) : Buffer.concat([length, header, body])
}

/** Parse a frame into its header object and its body (undefined when the frame carries none). */
function splitFrame(frame: Buffer): { header: Record<string, unknown>; body: Buffer | undefined } {
  const malformed = (): InvariantError => new InvariantError('Malformed remote frame')
  if (frame.length < HEADER_LENGTH_BYTES) throw malformed()
  const headerEnd = HEADER_LENGTH_BYTES + frame.readUInt32BE(0)
  if (headerEnd > frame.length) throw malformed()
  let header: unknown
  try {
    header = JSON.parse(frame.toString('utf8', HEADER_LENGTH_BYTES, headerEnd))
  } catch {
    throw malformed()
  }
  if (!isRecord(header) || typeof header.hasBody !== 'boolean') throw malformed()
  const rest = frame.subarray(headerEnd)
  if (!header.hasBody) {
    if (rest.length !== 0) throw malformed()
    return { header, body: undefined }
  }
  return { header, body: rest }
}

/** Decode and validate a request frame. Unknown ops and non-object args are malformed. */
export function decodeRemoteRequest(frame: Buffer): RemoteRequest {
  const { header, body } = splitFrame(frame)
  if (typeof header.op !== 'string' || !(REMOTE_OPS as readonly string[]).includes(header.op)) {
    throw new InvariantError('Malformed remote frame')
  }
  if (!isRecord(header.args)) throw new InvariantError('Malformed remote frame')
  return body === undefined
    ? { op: header.op as RemoteOp, args: header.args }
    : { op: header.op as RemoteOp, args: header.args, body }
}

/** Decode and validate a response frame. An error response must carry a named, messaged payload. */
export function decodeRemoteResponse(frame: Buffer): RemoteResponse {
  const { header, body } = splitFrame(frame)
  if (header.ok === true) {
    if (!('result' in header)) throw new InvariantError('Malformed remote frame')
    return body === undefined ? { ok: true, result: header.result } : { ok: true, result: header.result, body }
  }
  if (header.ok === false) {
    const error = header.error
    if (!isRecord(error) || typeof error.name !== 'string' || typeof error.message !== 'string') {
      throw new InvariantError('Malformed remote frame')
    }
    return { ok: false, error: error as unknown as RemoteErrorPayload }
  }
  throw new InvariantError('Malformed remote frame')
}

/**
 * Serialize an error for the wire. Only `TuddoFsError`s keep their identity; any
 * other error becomes a generic invariant so driver text never leaves the host.
 */
export function serializeError(error: unknown): RemoteErrorPayload {
  if (!(error instanceof TuddoFsError)) {
    return { name: InvariantError.name, message: 'Remote session operation failed' }
  }
  const context = Object.fromEntries(
    Object.entries(error.context).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const details = Object.fromEntries(
    Object.entries(error).filter(([key, value]) => !RESERVED_ERROR_FIELDS.has(key) && isJsonValue(value)),
  )
  return {
    name: error.name,
    message: error.message,
    context,
    ...(Object.keys(details).length > 0 ? { details } : {}),
    ...(error.cause instanceof Error ? { cause: serializeError(error.cause) } : {}),
  }
}

/** Rebuild an error from its payload: the registered class when the name is known, a plain `TuddoFsError` otherwise. */
export function reviveError(payload: RemoteErrorPayload): TuddoFsError {
  const error = new TuddoFsError(payload.message, payload.context, payload.name)
  if (Object.hasOwn(ERROR_PROTOTYPES, payload.name)) Object.setPrototypeOf(error, ERROR_PROTOTYPES[payload.name])
  const details = Object.entries(payload.details ?? {}).filter(([key]) => !RESERVED_ERROR_FIELDS.has(key))
  Object.assign(error, Object.fromEntries(details))
  if (payload.cause !== undefined) Object.assign(error, { cause: reviveError(payload.cause) })
  return error
}

/** Decode a decimal string back to a bigint; anything else is not a bigint on the wire. */
export function bigintFromWire(wire: unknown): bigint | undefined {
  return typeof wire === 'string' && /^(0|[1-9][0-9]*)$/.test(wire) ? BigInt(wire) : undefined
}

/** Encode a size that may be a bigint or a number: bigints become decimal strings, numbers stay numbers. */
export function sizeToWire(value: bigint | number): string | number {
  return typeof value === 'bigint' ? value.toString() : value
}

/** Decode a size that may be a bigint or a number; the JSON type says which it was. */
export function sizeFromWire(wire: unknown): bigint | number | undefined {
  if (typeof wire === 'number') return Number.isSafeInteger(wire) && wire >= 0 ? wire : undefined
  return bigintFromWire(wire)
}

/** Decode a date that travels as an ISO-8601 string. */
export function dateFromWire(wire: unknown): Date | undefined {
  if (typeof wire !== 'string') return undefined
  const time = Date.parse(wire)
  return Number.isFinite(time) ? new Date(time) : undefined
}

/** The one shape guard for wire values: a plain object, so its fields are checked where they are used. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** True when the value survives a JSON round trip unchanged. */
function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (isRecord(value)) return Object.values(value).every(isJsonValue)
  return false
}
