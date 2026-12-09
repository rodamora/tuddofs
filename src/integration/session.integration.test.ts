import assert from 'node:assert/strict'
import test, { after, before, beforeEach } from 'node:test'

import { Pool } from 'pg'
import {
  BranchSettledError,
  NotFoundError,
  PermissionDeniedError,
  PreconditionFailedError,
  createTuddoFs,
} from '../index.js'
import { migrate } from '../internal.js'

const pool = new Pool({ connectionString: process.env.TUDDOFS_DATABASE_URL })
const tenant = 'session-integration'
const actor = { id: 'user-session', tenant }

before(async () => migrate(pool))
beforeEach(async () => {
  await pool.query(
    'TRUNCATE tuddo_heads, tuddo_refs, tuddo_commits, tuddo_tree_entries, tuddo_trees, tuddo_blobs RESTART IDENTITY CASCADE',
  )
})
after(async () => pool.end())

test('session file API writes, edits, lists, globs, stats, deletes, and maps errors', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-api',
    attribution: { runId: 'run-api' },
    mounts: [{ key: 'project:docs' }],
  })

  const docs = session.mount('project:docs')
  const created = await docs.write('/notes.md', 'hello')
  assert.equal(created.sizeBytes, 5n)
  assert.equal(await docs.read('/notes.md'), 'hello')
  assert.equal((await docs.readBytes('/notes.md')).toString(), 'hello')
  assert.equal((await docs.stat('/notes.md')).sha256, created.sha256)
  assert.deepEqual(
    (await docs.list('/')).map(entry => entry.path),
    ['/notes.md'],
  )
  assert.deepEqual(
    (await docs.glob('/**/*.md')).map(entry => entry.path),
    ['/notes.md'],
  )

  const edited = await docs.edit('/notes.md', [{ oldText: 'hello', newText: 'hello world' }], {
    ifSha: created.sha256,
  })
  assert.equal(await docs.read('/notes.md'), 'hello world')
  assert.notEqual(edited.commitSha, created.commitSha)
  await assert.rejects(docs.write('/notes.md', 'bad', { ifSha: created.sha256 }), PreconditionFailedError)
  assert.ok((await docs.history('/notes.md')).length >= 2)
  assert.ok((await session.timeline({ runId: 'run-api' })).length >= 2)
  assert.ok((await session.diff(created.commitSha, edited.commitSha)).some(item => item.path === '/notes.md'))

  await docs.delete('/notes.md')
  await assert.rejects(docs.read('/notes.md'), NotFoundError)
  await docs.write('/missing', 'x')
  await session.discard()
  await assert.rejects(docs.write('/notes.md', 'x'), BranchSettledError)
})

test('session merge skips virtual mounts and is idempotent after completion', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-mixed-merge',
    mounts: [
      { key: 'project:docs' },
      {
        key: 'team:roster',
        virtual: {
          async list() {
            return []
          },
          async read() {
            return null
          },
        },
      },
    ],
  })

  await session.mount('project:docs').write('/notes.md', 'hello')
  const first = await session.merge()
  assert.deepEqual(first['project:docs'], { status: 'merged' })
  assert.equal(first['team:roster'], undefined)

  const second = await session.merge()
  assert.deepEqual(second, first)
})

test('string mount shorthand and mount handles preserve per-mount merge results', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-mount-handles',
    mounts: ['project:docs', 'project:other'],
  })

  await session.mount('project:docs').write('/notes.md', 'docs')
  await session.mount('project:other').write('/notes.md', 'other')

  assert.deepEqual(await session.merge({ mounts: ['project:docs'] }), {
    'project:docs': { status: 'merged' },
  })
  assert.deepEqual(await session.merge({ mounts: ['project:other'] }), {
    'project:other': { status: 'merged' },
  })
})
test('ref mount listings use UTF-16 code-unit ordering', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-ref-list-order',
    mounts: [{ key: 'project:docs' }],
  })
  const docs = session.mount('project:docs')
  await docs.write('/😀', 'astral')
  await docs.write('/z', 'letter')

  assert.deepEqual(
    (await docs.list('/')).map(entry => entry.path),
    ['/z', '/😀'],
  )
})

test('merge with no branch changes does not create an empty commit', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-noop-merge',
    mounts: [{ key: 'project:docs' }],
  })
  const before = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM tuddo_commits WHERE tenant = $1',
    [tenant],
  )

  assert.deepEqual(await session.merge(), { 'project:docs': { status: 'merged' } })

  const after = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM tuddo_commits WHERE tenant = $1',
    [tenant],
  )
  assert.equal(after.rows[0]?.count, before.rows[0]?.count)
})

test('virtual delete is rejected without fabricating an empty file', async () => {
  let writes = 0
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-virtual-delete',
    mounts: [
      {
        key: 'team:roster',
        virtual: {
          async list() {
            return [{ path: '/alice.md', type: 'file' }]
          },
          async read() {
            return Buffer.from('alice')
          },
          async write() {
            writes += 1
          },
        },
      },
    ],
  })

  const roster = session.mount('team:roster')
  await assert.rejects(roster.delete('/alice.md'), PermissionDeniedError)
  assert.equal(writes, 0)
  assert.equal(await roster.read('/alice.md'), 'alice')
})

test('timeline exposes commit-sha parents and path deltas including deletes', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-timeline-delta',
    mounts: [{ key: 'project:docs' }],
  })
  const docs = session.mount('project:docs')
  await docs.write('/a.md', 'a')
  const bWrite = await docs.write('/b.md', 'b')
  await docs.delete('/a.md')

  const records = await session.timeline()
  const deletion = records.find(record => record.op === 'delete')
  assert.ok(deletion)
  assert.deepEqual(deletion.changedPaths, ['/a.md'])
  assert.equal(deletion.parentShas[0], bWrite.commitSha)
  assert.ok(deletion.parentShas.every(parent => /^[0-9a-f]{64}$/u.test(parent)))
})
test('restore returns a dedicated tree result for created and unchanged restores', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-restore-result',
    mounts: [{ key: 'project:docs' }],
  })
  const created = await session.mount('project:docs').write('/notes.md', 'hello')
  const initial = (await session.timeline()).find(record => record.commitSha !== created.commitSha)
  assert.ok(initial)

  const restored = await session.restore('project:docs', initial.commitSha)
  assert.equal(restored.created, true)
  assert.equal(restored.commitSha.length, 64)
  assert.equal(restored.treeSha.length, 64)
  assert.equal('sha256' in restored, false)

  const unchanged = await session.restore('project:docs', initial.commitSha)
  assert.equal(unchanged.created, false)
  assert.equal(unchanged.treeSha, restored.treeSha)
})

test('virtual glob walks nested handler directories', async () => {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId: 'session-virtual-glob',
    mounts: [
      {
        key: 'team:roster',
        virtual: {
          async list(dir) {
            if (dir === '/') return [{ path: '/nested', type: 'directory' }]
            if (dir === '/nested')
              return [
                {
                  path: '/nested/alice.md',
                  type: 'file',
                  sizeBytes: 5,
                  mode: 420,
                },
              ]
            return []
          },
          async read() {
            return Buffer.from('alice')
          },
        },
      },
    ],
  })

  assert.deepEqual(
    (await session.mount('team:roster').glob('/**/*.md')).map(entry => entry.path),
    ['/nested/alice.md'],
  )
})

async function openCaptureDocs(sessionId: string) {
  const fs = createTuddoFs({
    pool,
    grants: { resolve: async () => ({ read: true, write: 'direct' }) },
  })
  const session = await fs.open({
    actor,
    sessionId,
    mounts: [{ key: 'project:docs' }],
  })
  return session.mount('project:docs')
}

test('capture writes a file mode that glob reports', async () => {
  const docs = await openCaptureDocs('session-capture-mode-new')

  const captured = await docs.capture({
    writes: [{ path: '/run.sh', bytes: Buffer.from('#!/bin/sh\n'), mode: 0o755 }],
    deletes: [],
  })

  assert.equal(captured.created, true)
  assert.deepEqual(captured.changedPaths, ['/run.sh'])
  assert.deepEqual(
    (await docs.glob('/**')).map(entry => [entry.path, entry.mode]),
    [['/run.sh', 0o755]],
  )
})

test('capture of identical bytes with a different mode is a new commit that changes the path', async () => {
  const docs = await openCaptureDocs('session-capture-mode-change')
  const first = await docs.capture({
    writes: [{ path: '/run.sh', bytes: Buffer.from('#!/bin/sh\n'), mode: 0o755 }],
    deletes: [],
  })

  const second = await docs.capture({
    writes: [{ path: '/run.sh', bytes: Buffer.from('#!/bin/sh\n'), mode: 0o644 }],
    deletes: [],
  })

  assert.equal(second.created, true)
  assert.notEqual(second.commitSha, first.commitSha)
  assert.deepEqual(second.changedPaths, ['/run.sh'])
  assert.deepEqual(
    (await docs.glob('/**')).map(entry => [entry.path, entry.mode]),
    [['/run.sh', 0o644]],
  )
})

test('capture without a mode keeps the current mode of an existing file', async () => {
  const docs = await openCaptureDocs('session-capture-mode-keep')
  await docs.capture({
    writes: [{ path: '/run.sh', bytes: Buffer.from('#!/bin/sh\n'), mode: 0o755 }],
    deletes: [],
  })

  const captured = await docs.capture({
    writes: [{ path: '/run.sh', bytes: Buffer.from('#!/bin/sh\necho hi\n') }],
    deletes: [],
  })

  assert.equal(captured.created, true)
  assert.deepEqual(
    (await docs.glob('/**')).map(entry => [entry.path, entry.mode]),
    [['/run.sh', 0o755]],
  )
})

test('capture rejects a mode other than 0o644 or 0o755 and commits nothing', async () => {
  const docs = await openCaptureDocs('session-capture-mode-invalid')
  const before = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM tuddo_commits WHERE tenant = $1',
    [tenant],
  )

  await assert.rejects(
    docs.capture({
      writes: [{ path: '/run.sh', bytes: Buffer.from('#!/bin/sh\n'), mode: 0o777 as number as 0o755 }],
      deletes: [],
    }),
    /Capture mode must be 0o644 or 0o755/,
  )

  const after = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM tuddo_commits WHERE tenant = $1',
    [tenant],
  )
  assert.equal(after.rows[0]?.count, before.rows[0]?.count)
  assert.deepEqual(await docs.glob('/**'), [])
})
