import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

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
import type { CaptureInput, CaptureUploadSlot, WriteOptions } from '../session.js'
import {
  createRemoteSession,
  createRemoteSessionHandler,
  decodeRemoteRequest,
  decodeRemoteResponse,
  encodeRemoteFrame,
  type RemoteCall,
  type RemoteErrorPayload,
  type RemoteRequest,
  type RemoteResponse,
  type RemoteSessionHandler,
  type RemoteSessionHandlerOptions,
} from '../remote/index.js'
import { reviveError, serializeError } from '../remote/protocol.js'
import type { SyncMount, SyncSession } from '../sync/session.js'
import {
  SyncCaptureError,
  SyncFencedError,
  SyncLimitError,
  SyncSessionUnavailableError,
  SyncTargetError,
} from '../sync/errors.js'
import { InvalidCommitTimestampError, InvalidMountKeyError, InvalidPathError } from '../validation.js'

type FakeSlot = CaptureUploadSlot & { promoted: number; discarded: number }

interface FakeWrite {
  readonly path: string
  readonly bytes: Buffer
  readonly options?: WriteOptions
}

interface Fake {
  readonly session: SyncSession
  readonly calls: string[]
  readonly captures: CaptureInput[]
  readonly writes: FakeWrite[]
  readonly slots: FakeSlot[]
  /** Makes the next session call throw this error. */
  failNext(error: Error): void
}

/** An in-memory session that records what reaches it. Every call is logged in `calls` before it runs. */
function fakeSession(): Fake {
  const calls: string[] = []
  const captures: CaptureInput[] = []
  const writes: FakeWrite[] = []
  const slots: FakeSlot[] = []
  let pending: Error | undefined
  const enter = (call: string): void => {
    calls.push(call)
    const error = pending
    pending = undefined
    if (error) throw error
  }
  const mountOf = (key: string): SyncMount => ({
    async glob(pattern) {
      enter(`${key} glob ${pattern}`)
      return [
        { path: '/a.md', type: 'file', sha256: 'abc', sizeBytes: 12n, mode: 0o644 },
        { path: '/d', type: 'directory', sizeBytes: 7 },
      ]
    },
    async readBytes(path) {
      enter(`${key} readBytes ${path}`)
      return Buffer.from([0, 255, 254, 0, 65])
    },
    async presign(path, options) {
      enter(`${key} presign ${path}`)
      if (options?.method === 'PUT') {
        return {
          checksumEnforced: true,
          url: `https://store.example${path}`,
          headers: { 'x-amz-checksum-sha256': 'abc' },
        }
      }
      return `https://store.example${path}?sig=1`
    },
    async write(path, bytes, options) {
      enter(`${key} write ${path}`)
      const stored = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes)
      writes.push({ path, bytes: stored, options })
      return { path, sha256: 'deadbeef', sizeBytes: BigInt(stored.length), commitSha: 'c1' }
    },
    async history(path) {
      enter(`${key} history ${path}`)
      return [
        {
          commitSha: 'c1',
          parentShas: [],
          path,
          op: 'write',
          authorUser: 'rod',
          agentKind: null,
          threadId: null,
          runId: null,
          createdAt: new Date('2026-01-02T03:04:05.678Z'),
        },
      ]
    },
    async capture(input) {
      enter(`${key} capture`)
      captures.push(input)
      return { commitSha: 'c2', changedPaths: input.writes.map(write => write.path), created: true }
    },
    async beginCaptureUpload(input) {
      enter(`${key} beginCaptureUpload`)
      const slot: FakeSlot = {
        request:
          input.sha256 === 'known'
            ? null
            : { url: `https://store.example/up/${input.sha256}`, headers: {}, checksumEnforced: true },
        promoted: 0,
        discarded: 0,
        async promote() {
          slot.promoted += 1
          return { sha256: input.sha256, sizeBytes: input.sizeBytes }
        },
        async discard() {
          slot.discarded += 1
        },
      }
      slots.push(slot)
      return slot
    },
  })
  const session: SyncSession = {
    async mounts() {
      enter('mounts')
      return [{ key: 'docs', virtual: false, pinned: false, write: 'direct' }]
    },
    async diff(a, b) {
      enter(`diff ${a} ${b}`)
      return []
    },
    mount(key) {
      enter(`mount ${key}`)
      return mountOf(key)
    },
  }
  return {
    session,
    calls,
    captures,
    writes,
    slots,
    failNext(error) {
      pending = error
    },
  }
}

/** Carries a request across the real frame codec in both directions, in process. */
function loopback(handler: RemoteSessionHandler): RemoteCall {
  return async request =>
    decodeRemoteResponse(encodeRemoteFrame(await handler.handle(decodeRemoteRequest(encodeRemoteFrame(request)))))
}

function harness(options?: RemoteSessionHandlerOptions) {
  const fake = fakeSession()
  const handler = createRemoteSessionHandler(fake.session, options)
  return { fake, handler, session: createRemoteSession(loopback(handler)) }
}

/** A request built without validation, so tests can send malformed ones. */
function raw(op: string, args: object = {}, body?: Buffer): RemoteRequest {
  return { op, args, body } as unknown as RemoteRequest
}

function failure(response: RemoteResponse): RemoteErrorPayload {
  if (response.ok) assert.fail('expected an error response')
  return response.error
}

function asBuffer(bytes: Buffer | Uint8Array | string): Buffer {
  return typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes)
}

/** A frame whose header is `json` and whose trailing bytes are `trailer`, with a correct length prefix. */
function frameOf(json: string, trailer = Buffer.alloc(0)): Buffer {
  const header = Buffer.from(json, 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(header.length, 0)
  return Buffer.concat([length, header, trailer])
}

test('mounts, diff and glob round-trip with bigint and number sizes preserved', async () => {
  const { session } = harness()
  assert.deepEqual(await session.mounts(), [{ key: 'docs', virtual: false, pinned: false, write: 'direct' }])
  assert.deepEqual(await session.diff('a', 'b'), [])
  const entries = await session.mount('docs').glob('/**')
  assert.equal(entries[0]?.sizeBytes, 12n)
  assert.equal(entries[0]?.mode, 0o644)
  assert.equal(entries[1]?.sizeBytes, 7)
  assert.equal(typeof entries[1]?.sizeBytes, 'number')
})

test('readBytes returns the exact bytes, including NUL and non-UTF-8 values', async () => {
  const { session } = harness()
  const bytes = await session.mount('docs').readBytes('/bin')
  assert.ok(Buffer.isBuffer(bytes))
  assert.deepEqual([...bytes], [0, 255, 254, 0, 65])
})

test('write sends bytes and options, and returns a bigint size', async () => {
  const { fake, session } = harness()
  const result = await session.mount('docs').write('/bin', Buffer.from([0, 255]), { ifSha: null })
  assert.equal(result.sizeBytes, 2n)
  assert.equal(result.commitSha, 'c1')
  assert.deepEqual(fake.writes[0]?.options, { ifSha: null })
  assert.ok(fake.writes[0]?.bytes.equals(Buffer.from([0, 255])))
})

test('history restores createdAt as a Date', async () => {
  const { session } = harness()
  const [record] = await session.mount('docs').history('/a.md')
  assert.ok(record?.createdAt instanceof Date)
  assert.equal(record.createdAt.toISOString(), '2026-01-02T03:04:05.678Z')
})

test('presign returns a URL string or a checksum-enforced PUT unchanged', async () => {
  const { session } = harness()
  const mount = session.mount('docs')
  assert.equal(await mount.presign('/a.bin'), 'https://store.example/a.bin?sig=1')
  assert.deepEqual(await mount.presign('/a.bin', { method: 'PUT', sha256: 'abc', ttlSeconds: 60 }), {
    checksumEnforced: true,
    url: 'https://store.example/a.bin',
    headers: { 'x-amz-checksum-sha256': 'abc' },
  })
})

test('capture carries inline bytes with modes, uploaded writes, empty bytes and deletes', async () => {
  const { fake, session } = harness()
  const result = await session.mount('docs').capture({
    writes: [
      { path: '/inline.bin', bytes: Buffer.from([0, 1, 2]), mode: 0o755 },
      { path: '/upload.bin', sha256: 'abc', sizeBytes: 9n },
      { path: '/empty.txt', bytes: Buffer.alloc(0) },
      { path: '/num.bin', sha256: 'def', sizeBytes: 4, mode: 0o644 },
      { path: '/text.md', bytes: 'hé' },
    ],
    deletes: ['/gone.txt'],
  })
  assert.deepEqual(result, {
    commitSha: 'c2',
    changedPaths: ['/inline.bin', '/upload.bin', '/empty.txt', '/num.bin', '/text.md'],
    created: true,
  })
  const [capture] = fake.captures
  assert.ok(capture)
  assert.deepEqual(capture.deletes, ['/gone.txt'])
  const [inline, upload, empty, num, text] = capture.writes
  assert.ok(inline && 'bytes' in inline)
  assert.ok(asBuffer(inline.bytes).equals(Buffer.from([0, 1, 2])))
  assert.equal(inline.mode, 0o755)
  assert.ok(upload && 'sha256' in upload)
  assert.equal(upload.sha256, 'abc')
  assert.equal(upload.sizeBytes, 9n)
  assert.ok(empty && 'bytes' in empty)
  assert.equal(asBuffer(empty.bytes).length, 0)
  assert.ok(num && 'sha256' in num)
  assert.equal(num.sizeBytes, 4)
  assert.equal(typeof num.sizeBytes, 'number')
  assert.ok(text && 'bytes' in text)
  assert.ok(asBuffer(text.bytes).equals(Buffer.from('hé', 'utf8')))
})

test('an upload slot promotes, and a known sha yields no request to transfer', async () => {
  const { fake, session } = harness()
  const mount = session.mount('docs')
  const slot = await mount.beginCaptureUpload({ sha256: 'abc', sizeBytes: 9n, ttlSeconds: 60 })
  assert.equal(slot.request?.url, 'https://store.example/up/abc')
  assert.deepEqual(await slot.promote(), { sha256: 'abc', sizeBytes: 9n })
  assert.equal(fake.slots[0]?.promoted, 1)
  await assert.rejects(slot.promote(), NotFoundError)

  const known = await mount.beginCaptureUpload({ sha256: 'known', sizeBytes: 9n })
  assert.equal(known.request, null)
  await known.discard()
  assert.equal(fake.slots[1]?.discarded, 1)
  await assert.rejects(known.discard(), NotFoundError)
})

test('an upload slot left open past its TTL is discarded and refuses promotion', async () => {
  const { fake, session } = harness({ slotTtlMs: 5 })
  const slot = await session.mount('docs').beginCaptureUpload({ sha256: 'abc', sizeBytes: 9n })
  await sleep(40)
  assert.equal(fake.slots[0]?.discarded, 1)
  await assert.rejects(slot.promote(), NotFoundError)
})

test('dispose discards open slots, refuses later requests and is idempotent', async () => {
  const { fake, handler, session } = harness()
  const mount = session.mount('docs')
  const first = await mount.beginCaptureUpload({ sha256: 'a', sizeBytes: 1n })
  await mount.beginCaptureUpload({ sha256: 'b', sizeBytes: 1n })
  await handler.dispose()
  assert.equal(fake.slots[0]?.discarded, 1)
  assert.equal(fake.slots[1]?.discarded, 1)
  await handler.dispose()
  await assert.rejects(first.promote(), { name: 'InvariantError', message: 'Remote session handler is disposed' })
  await assert.rejects(session.mounts(), { name: 'InvariantError', message: 'Remote session handler is disposed' })
})

test('a non-TuddoFs error is sanitized and logged; a TuddoFsError is not logged', async () => {
  const logged: unknown[] = []
  const { fake, handler } = harness({ logger: { error: error => logged.push(error) } })
  const mounts: RemoteRequest = { op: 'mounts', args: {} }

  fake.failNext(new Error('password=hunter2'))
  const driverFailure = failure(await handler.handle(mounts))
  assert.equal(driverFailure.name, 'InvariantError')
  assert.equal(driverFailure.message, 'Remote session operation failed')
  assert.ok(!JSON.stringify(driverFailure).includes('hunter2'))
  assert.equal(logged.length, 1)
  assert.ok(logged[0] instanceof Error && logged[0].message === 'password=hunter2')

  fake.failNext(new NotFoundError('thing'))
  assert.equal(failure(await handler.handle(mounts)).name, 'NotFoundError')
  assert.equal(logged.length, 1)
})

test('every registered error class round-trips as itself', () => {
  const samples: TuddoFsError[] = [
    new SchemaDriftError(),
    new InvariantError('bad state'),
    new PermissionDeniedError(),
    new PreconditionFailedError('a', 'b'),
    new RefConflictError(),
    new NotFoundError('thing'),
    new BranchSettledError('merged'),
    new MergePendingApprovalError(),
    new GrantResolverError(),
    new StorageError(),
    new EditMatchError(2),
    new InvalidPathError('../x', 'dot segment'),
    new InvalidMountKeyError('bad key'),
    new InvalidCommitTimestampError('nope'),
    new SyncTargetError('boom', { exitCode: 2, output: 'x' }),
    new SyncFencedError(),
    new SyncLimitError('maxFiles', '10'),
    new SyncCaptureError(['/a'], new Error('x')),
    new SyncSessionUnavailableError('down'),
  ]
  for (const error of samples) {
    const revived = reviveError(serializeError(error))
    assert.equal(Object.getPrototypeOf(revived), Object.getPrototypeOf(error), error.name)
    assert.equal(revived.name, error.name)
    assert.equal(revived.message, error.message)
  }
})

test('error context survives the wire', () => {
  const revived = reviveError(serializeError(new NotFoundError('thing', { tenant: 't1', mount: 'docs', path: '/a' })))
  assert.equal(revived.tenant, 't1')
  assert.equal(revived.mount, 'docs')
  assert.equal(revived.path, '/a')
})

test('an unregistered or prototype-named error revives as a plain TuddoFsError keeping its name', () => {
  for (const name of ['TarParseError', 'constructor', '__proto__']) {
    const revived = reviveError({ name, message: 'x' })
    assert.ok(revived instanceof TuddoFsError)
    assert.equal(revived.name, name)
    assert.equal(revived.message, 'x')
  }
})

const malformedRequests: Array<{ name: string; request: RemoteRequest; reason: string; maxBodyBytes?: number }> = [
  { name: 'unknown operation', request: raw('bogus'), reason: 'unknown operation' },
  { name: 'unknown argument', request: raw('mounts', { extra: 1 }), reason: 'unknown argument extra' },
  { name: 'non-string mount', request: raw('glob', { mount: 3, pattern: '/**' }), reason: 'mount must be a string' },
  { name: 'body on a bodyless op', request: raw('mounts', {}, Buffer.from('x')), reason: 'mounts takes no body' },
  {
    name: 'write without a body',
    request: raw('write', { mount: 'docs', path: '/a' }),
    reason: 'write requires a body',
  },
  {
    name: 'body over the size limit',
    request: raw('write', { mount: 'docs', path: '/a' }, Buffer.alloc(5)),
    reason: 'body exceeds the size limit',
    maxBodyBytes: 4,
  },
  {
    name: 'presign method other than GET or PUT',
    request: raw('presign', { mount: 'docs', path: '/a', options: { method: 'POST' } }),
    reason: 'method must be GET or PUT',
  },
  {
    name: 'capture lengths short of the body',
    request: raw(
      'capture',
      { mount: 'docs', writes: [{ path: '/a', length: 2 }], deletes: [] },
      Buffer.from([1, 2, 3]),
    ),
    reason: 'write lengths do not match the body',
  },
  {
    name: 'capture lengths past the body',
    request: raw('capture', { mount: 'docs', writes: [{ path: '/a', length: 5 }], deletes: [] }, Buffer.from([1, 2])),
    reason: 'write lengths exceed the body',
  },
  {
    name: 'capture mode outside 0o644 and 0o755',
    request: raw(
      'capture',
      { mount: 'docs', writes: [{ path: '/a', length: 1, mode: 0o600 }], deletes: [] },
      Buffer.from([1]),
    ),
    reason: 'mode must be 0o644 or 0o755',
  },
  {
    name: 'upload size that is not a decimal string',
    request: raw('captureUpload.begin', { mount: 'docs', sha256: 'a', sizeBytes: 'nine' }),
    reason: 'sizeBytes must be a decimal string',
  },
  {
    name: 'ifSha that is neither a string nor null',
    request: raw('write', { mount: 'docs', path: '/a', options: { ifSha: 3 } }, Buffer.alloc(1)),
    reason: 'ifSha must be a string or null',
  },
]

for (const { name, request, reason, maxBodyBytes } of malformedRequests) {
  test(`a malformed request is rejected before the session is touched: ${name}`, async () => {
    const { fake, handler } = harness({ maxBodyBytes })
    const error = failure(await handler.handle(request))
    assert.equal(error.name, 'InvariantError')
    assert.ok(error.message.includes(reason), error.message)
    assert.deepEqual(fake.calls, [])
  })
}

test('round-trips an empty body as present and an absent body as absent', () => {
  const empty = decodeRemoteRequest(
    encodeRemoteFrame({ op: 'write', args: { mount: 'docs', path: '/a' }, body: Buffer.alloc(0) }),
  )
  assert.equal(empty.body?.length, 0)
  const absent = decodeRemoteRequest(encodeRemoteFrame({ op: 'mounts', args: {} }))
  assert.equal(absent.body, undefined)
})

test('frame decoders reject a truncated, mis-sized, unknown or badly typed frame', () => {
  const badRequests = [
    Buffer.from([0, 0]),
    Buffer.from([0, 0, 0, 100, 0x7b, 0x7d]),
    frameOf('not json'),
    frameOf('{"op":"mounts","args":{}}'),
    frameOf('{"op":"mounts","args":{},"hasBody":false}', Buffer.from('x')),
    frameOf('{"op":"bogus","args":{},"hasBody":false}'),
    frameOf('{"op":"mounts","args":"x","hasBody":false}'),
  ]
  for (const frame of badRequests) {
    assert.throws(() => decodeRemoteRequest(frame), InvariantError)
  }
  const badResponses = [
    frameOf('{"hasBody":false}'),
    frameOf('{"ok":true,"hasBody":false}'),
    frameOf('{"ok":false,"hasBody":false,"error":{"name":1,"message":"x"}}'),
  ]
  for (const frame of badResponses) {
    assert.throws(() => decodeRemoteResponse(frame), InvariantError)
  }
})

test('a rejected call surfaces as SyncSessionUnavailableError with the transport failure as its cause', async () => {
  const cause = new Error('socket closed')
  const session = createRemoteSession(async () => {
    throw cause
  })
  await assert.rejects(
    session.mounts(),
    (error: unknown) => error instanceof SyncSessionUnavailableError && error.cause === cause,
  )
})

test('a garbage reply surfaces as SyncSessionUnavailableError', async () => {
  const wrongShape = createRemoteSession(async () => ({ ok: true, result: 'nope' }))
  await assert.rejects(wrongShape.mounts(), SyncSessionUnavailableError)

  const notAResponse = createRemoteSession(async () => ({ nope: 1 }) as unknown as RemoteResponse)
  await assert.rejects(notAResponse.mounts(), SyncSessionUnavailableError)

  const textBody = createRemoteSession(
    async () => ({ ok: true, result: null, body: 'text' }) as unknown as RemoteResponse,
  )
  await assert.rejects(textBody.mount('docs').readBytes('/a'), SyncSessionUnavailableError)
})
