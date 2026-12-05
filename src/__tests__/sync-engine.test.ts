import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import { InvariantError, StorageError } from '../errors.js'
import {
  OWNER_FILENAME,
  SyncCaptureError,
  SyncFencedError,
  SyncLimitError,
  SyncTargetError,
  buildCurlGetConfig,
  createLocalDirectoryTarget,
  createSyncEngine,
  hashCommand,
  sha256,
  type SessionFileSystem,
  type SkipReason,
  type SyncEngine,
  type SyncLimits,
  type SyncTarget,
} from '../internal.js'
import type { CaptureInput } from '../session.js'
import { INDEX_FILENAME, parseIndex } from '../sync/paths.js'

test('curl GET config round-trips hostile output paths and ampersand URLs', () => {
  const entries = [
    {
      url: 'https://store.example/object?X-Amz-Signature=deadbeef&part=1%2F2',
      output: '/workspace/project%3Adocs/quote"and\\slash\nline.md',
    },
    {
      url: 'https://store.example/object?name=a%26b&x=1',
      output: '/workspace/project%3Adocs/café-日本語.md',
    },
  ]

  assert.equal(
    buildCurlGetConfig(entries),
    'url = "https://store.example/object?X-Amz-Signature=deadbeef&part=1%2F2"\n' +
      'output = "/workspace/project%3Adocs/quote\\"and\\\\slash\\nline.md"\n' +
      'url = "https://store.example/object?name=a%26b&x=1"\n' +
      'output = "/workspace/project%3Adocs/café-日本語.md"\n',
  )
})

test('presigned hydration relays inline blobs and fetches object blobs on the target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-unit-'))
  const sourceDir = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-source-'))
  try {
    const inlinePath = '/inline.txt'
    const objectPath = '/quote"and\\slash\nline%.txt'
    const inlineBytes = Buffer.from('inline bytes')
    const objectBytes = Buffer.from('object bytes')
    const objectSource = join(sourceDir, 'object.bin')
    await writeFile(objectSource, objectBytes)
    const reads: string[] = []
    const presigns: string[] = []
    const presignOptions: { method?: string; ttlSeconds?: number }[] = []
    const mount = {
      key: 'project:docs',
      virtual: false,
      pinned: false,
      write: 'direct' as const,
      async glob() {
        return [
          { path: inlinePath, sha256: sha256(inlineBytes), sizeBytes: BigInt(inlineBytes.length) },
          { path: objectPath, sha256: sha256(objectBytes), sizeBytes: BigInt(objectBytes.length) },
        ]
      },
      async readBytes(path: string) {
        reads.push(path)
        if (path === inlinePath) return inlineBytes
        throw new Error(`object blob was relayed: ${path}`)
      },
      async presign(path: string, options?: { method?: string; ttlSeconds?: number }) {
        presigns.push(path)
        presignOptions.push(options ?? {})
        if (path === inlinePath) throw new StorageError('Inline blobs do not have presigned URLs')
        return pathToFileURL(objectSource).href + '?X-Amz-Signature=deadbeef&part=1'
      },
    }
    const session = {
      async mounts() {
        return [mount]
      },
      mount() {
        return mount
      },
    } as unknown as SessionFileSystem
    const inner = createLocalDirectoryTarget({ root })
    const execs: { command: string; stdin?: Buffer }[] = []
    const target: SyncTarget = {
      async exec(command, options) {
        execs.push({ command, stdin: options?.stdin })
        return inner.exec(command, options)
      },
      readFile: path => inner.readFile(path),
      writeFile: (path, bytes) => inner.writeFile(path, bytes),
      mkdir: path => inner.mkdir(path),
    }
    const engine = createSyncEngine({
      session,
      target,
      root,
      largeBlobs: { transport: 'presigned', ttlSeconds: 321, uploadTimeoutMs: 12_345 },
    })

    await engine.materialize()

    assert.deepEqual(presigns, [inlinePath, objectPath])
    assert.deepEqual(presignOptions, [
      { method: 'GET', ttlSeconds: 321 },
      { method: 'GET', ttlSeconds: 321 },
    ])
    assert.equal(await readFile(engine.mirrorPath('project:docs', inlinePath), 'utf8'), inlineBytes.toString('utf8'))
    assert.equal(await readFile(engine.mirrorPath('project:docs', objectPath), 'utf8'), objectBytes.toString('utf8'))
    const curlExec = execs.find(entry => entry.command.includes('curl --parallel'))
    assert.ok(curlExec)
    assert.match(curlExec.command, /--config -/)
    assert.ok(!curlExec.command.includes('X-Amz-Signature=deadbeef'))
    assert.ok(curlExec.stdin)
    assert.match(curlExec.stdin.toString('utf8'), /quote\\"and\\\\slash\\nline%\.txt/)
    assert.match(curlExec.stdin.toString('utf8'), /X-Amz-Signature=deadbeef&part=1/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(sourceDir, { recursive: true, force: true })
  }
})

test('presign refusal without inline semantics fails acquire as StorageError', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-refusal-'))
  try {
    const path = '/object.bin'
    const bytes = Buffer.from('object bytes')
    const mount = {
      key: 'project:docs',
      virtual: false,
      pinned: false,
      write: 'direct' as const,
      async glob() {
        return [{ path, sha256: sha256(bytes), sizeBytes: BigInt(bytes.length) }]
      },
      async readBytes() {
        throw new Error('unsupported presign must not fall back to relay')
      },
      async presign() {
        throw new StorageError('Object storage does not support GET presigning')
      },
    }
    const session = {
      async mounts() {
        return [mount]
      },
      mount() {
        return mount
      },
    } as unknown as SessionFileSystem
    const engine = createSyncEngine({
      session,
      target: createLocalDirectoryTarget({ root }),
      root,
      largeBlobs: { transport: 'presigned' },
    })

    await assert.rejects(
      engine.materialize(),
      error => error instanceof StorageError && /does not support GET presigning/.test(error.message),
    )
    await assert.rejects(readFile(join(root, '.tuddofs', 'hydrated')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('failed presigned hydration leaves the marker absent and retries cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-retry-'))
  const sourceDir = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-retry-source-'))
  try {
    const path = '/object.bin'
    const bytes = Buffer.from('retry bytes')
    const source = join(sourceDir, 'object.bin')
    await writeFile(source, bytes)
    let reachable = false
    const mount = {
      key: 'project:docs',
      virtual: false,
      pinned: false,
      write: 'direct' as const,
      async glob() {
        return [{ path, sha256: sha256(bytes), sizeBytes: BigInt(bytes.length) }]
      },
      async readBytes() {
        throw new Error('failed direct hydration should not relay')
      },
      async presign() {
        return reachable ? pathToFileURL(source).href : pathToFileURL(join(sourceDir, 'missing')).href
      },
    }
    const session = {
      async mounts() {
        return [mount]
      },
      mount() {
        return mount
      },
    } as unknown as SessionFileSystem
    const target = createLocalDirectoryTarget({ root })
    const engine = createSyncEngine({ session, target, root, largeBlobs: { transport: 'presigned' } })

    await assert.rejects(
      engine.materialize(),
      error => error instanceof SyncTargetError && /presigned hydration failed/.test(error.message),
    )
    await assert.rejects(readFile(join(root, '.tuddofs', 'hydrated')))

    reachable = true
    await engine.materialize()
    assert.deepEqual(await readFile(engine.mirrorPath('project:docs', path)), bytes)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(sourceDir, { recursive: true, force: true })
  }
})
test('presigned hydration replaces an existing member symlink without escaping the root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-file-link-'))
  const sourceDir = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-file-link-source-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-file-link-outside-'))
  try {
    const path = '/member.txt'
    const bytes = Buffer.from('safe payload')
    const source = join(sourceDir, 'member.txt')
    const outside = join(outsideDir, 'outside.txt')
    await writeFile(source, bytes)
    await writeFile(outside, 'must remain unchanged')
    const mountDir = join(root, 'project%3Adocs')
    await mkdir(mountDir, { recursive: true })
    await symlink(outside, join(mountDir, 'member.txt'))
    const mount = {
      key: 'project:docs',
      virtual: false,
      pinned: false,
      write: 'direct' as const,
      async glob() {
        return [{ path, sha256: sha256(bytes), sizeBytes: BigInt(bytes.length) }]
      },
      async readBytes() {
        throw new Error('presigned hydration must not relay')
      },
      async presign() {
        return pathToFileURL(source).href
      },
    }
    const session = {
      async mounts() {
        return [mount]
      },
      mount() {
        return mount
      },
    } as unknown as SessionFileSystem
    const engine = createSyncEngine({
      session,
      target: createLocalDirectoryTarget({ root }),
      root,
      largeBlobs: { transport: 'presigned' },
    })

    await engine.materialize()

    assert.equal(await readFile(engine.mirrorPath('project:docs', path), 'utf8'), bytes.toString('utf8'))
    assert.equal((await lstat(join(mountDir, 'member.txt'))).isSymbolicLink(), false)
    assert.equal(await readFile(outside, 'utf8'), 'must remain unchanged')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(sourceDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('presigned hydration refuses an existing directory symlink in the output hierarchy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-dir-link-'))
  const sourceDir = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-dir-link-source-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'tuddofs-presigned-dir-link-outside-'))
  try {
    const path = '/nested/member.txt'
    const bytes = Buffer.from('must not escape')
    const source = join(sourceDir, 'member.txt')
    const outside = join(outsideDir, 'member.txt')
    await writeFile(source, bytes)
    const mountDir = join(root, 'project%3Adocs')
    await mkdir(mountDir, { recursive: true })
    await symlink(outsideDir, join(mountDir, 'nested'))
    const mount = {
      key: 'project:docs',
      virtual: false,
      pinned: false,
      write: 'direct' as const,
      async glob() {
        return [{ path, sha256: sha256(bytes), sizeBytes: BigInt(bytes.length) }]
      },
      async readBytes() {
        throw new Error('presigned hydration must not relay')
      },
      async presign() {
        return pathToFileURL(source).href
      },
    }
    const session = {
      async mounts() {
        return [mount]
      },
      mount() {
        return mount
      },
    } as unknown as SessionFileSystem
    const engine = createSyncEngine({
      session,
      target: createLocalDirectoryTarget({ root }),
      root,
      largeBlobs: { transport: 'presigned' },
    })

    await assert.rejects(
      engine.materialize(),
      error =>
        error instanceof SyncTargetError &&
        /presigned hydration guard failed|presigned hydration failed/.test(error.message),
    )
    await assert.rejects(readFile(outside))
    assert.equal((await lstat(join(mountDir, 'nested'))).isSymbolicLink(), true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(sourceDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

const STAT_SETTLE_MS = 1_100
const execFileAsync = promisify(execFile)

interface HeadFile {
  readonly bytes: Buffer
  readonly mode: 0o644 | 0o755
}

interface CaptureRecord {
  readonly writes: readonly { readonly path: string; readonly mode?: 0o644 | 0o755 }[]
  readonly deletes: readonly string[]
}

interface SkipRecord {
  readonly reason: SkipReason
  readonly paths: readonly string[]
}

interface Hooks {
  beforeExec?: (command: string) => Promise<void>
  afterExec?: (command: string) => Promise<void>
  rejects?: (path: string) => boolean
  beforeWriteFile?: (path: string) => Promise<void>
}

interface Workspace {
  readonly root: string
  readonly engine: SyncEngine
  readonly head: Map<string, HeadFile>
  readonly captures: CaptureRecord[]
  readonly skipped: SkipRecord[]
  readonly execs: string[]
  readonly reads: string[]
  readonly fileOps: string[]
  readonly hooks: Hooks
  readonly watch: { fire(path: string | null): void; stops(): number }
  mirror(path: string): string
}

interface WorkspaceOptions {
  readonly write?: 'direct' | 'none'
  readonly ignore?: readonly string[]
  readonly limits?: SyncLimits
  readonly watch?: boolean | { readonly debounceMs?: number }
  readonly cacheDir?: string
  readonly root?: string
  readonly head?: Map<string, HeadFile>
}

function file(text: string, mode: 0o644 | 0o755 = 0o644): HeadFile {
  return { bytes: Buffer.from(text), mode }
}

function toBuffer(bytes: Buffer | Uint8Array | string): Buffer {
  return typeof bytes === 'string' ? Buffer.from(bytes) : Buffer.from(bytes)
}

/**
 * A one-mount workspace whose kernel head is an in-memory map and whose target
 * is a real local directory. Every exec is logged; hooks run around it.
 */
async function withWorkspace(
  initial: Readonly<Record<string, HeadFile>>,
  body: (ws: Workspace) => Promise<void>,
  options: WorkspaceOptions = {},
): Promise<void> {
  const owned = options.root === undefined
  const root = options.root ?? (await mkdtemp(join(tmpdir(), 'tuddofs-capture-')))
  const head = options.head ?? new Map(Object.entries(initial))
  const captures: CaptureRecord[] = []
  const skipped: SkipRecord[] = []
  const execs: string[] = []
  const reads: string[] = []
  const fileOps: string[] = []
  const hooks: Hooks = {}
  const watchers: Array<(path: string | null) => void> = []
  let watchStops = 0
  const inner = createLocalDirectoryTarget({ root })
  const table = { key: 'project:docs', virtual: false, pinned: false, write: options.write ?? 'direct' }
  let commits = 0
  const handle = {
    async history() {
      return []
    },
    async glob() {
      return [...head].map(([path, entry]) => ({
        path,
        sha256: sha256(entry.bytes),
        sizeBytes: BigInt(entry.bytes.length),
        mode: entry.mode,
      }))
    },
    async readBytes(path: string) {
      reads.push(path)
      const entry = head.get(path)
      if (!entry) throw new Error(`no such path: ${path}`)
      return entry.bytes
    },
    async presign(): Promise<string> {
      throw new Error('the fixture uses the relay transport')
    },
    async write(path: string, bytes: Buffer | Uint8Array | string) {
      const payload = toBuffer(bytes)
      head.set(path, { bytes: payload, mode: head.get(path)?.mode ?? 0o644 })
      commits += 1
      return { path, sha256: sha256(payload), sizeBytes: BigInt(payload.length), commitSha: `c${commits}` }
    },
    async capture(input: CaptureInput) {
      const writes = input.writes.map(write => {
        if (!('bytes' in write)) throw new Error('the fixture takes only inline bytes')
        return { path: write.path, bytes: toBuffer(write.bytes), mode: write.mode }
      })
      for (const write of writes) {
        if (hooks.rejects?.(write.path)) throw new Error(`kernel rejected ${write.path}`)
      }
      for (const write of writes) head.set(write.path, { bytes: write.bytes, mode: write.mode ?? 0o644 })
      for (const path of input.deletes) head.delete(path)
      commits += 1
      captures.push({ writes: writes.map(({ path, mode }) => ({ path, mode })), deletes: input.deletes })
      return {
        commitSha: `c${commits}`,
        changedPaths: [...writes.map(write => write.path), ...input.deletes],
        created: true,
      }
    },
  }
  const session = {
    async mounts() {
      return [table]
    },
    mount() {
      return handle
    },
  } as unknown as SessionFileSystem
  const target: SyncTarget = {
    async exec(command, execOptions) {
      execs.push(command)
      await hooks.beforeExec?.(command)
      const result = await inner.exec(command, execOptions)
      await hooks.afterExec?.(command)
      return result
    },
    readFile: path => inner.readFile(path),
    writeFile: async (path, bytes) => {
      fileOps.push(`writeFile ${path}`)
      await hooks.beforeWriteFile?.(path)
      await inner.writeFile(path, bytes)
    },
    mkdir: path => {
      fileOps.push(`mkdir ${path}`)
      return inner.mkdir(path)
    },
    watch(onChange) {
      watchers.push(onChange)
      return () => {
        watchStops += 1
      }
    },
  }
  const engine = createSyncEngine({
    session,
    target,
    root,
    retry: false,
    events: {
      onSkipped: event => {
        skipped.push({ reason: event.reason, paths: event.paths })
      },
    },
    ignore: options.ignore,
    limits: options.limits,
    watch: options.watch,
    cacheDir: options.cacheDir,
  })
  const ws: Workspace = {
    root,
    engine,
    head,
    captures,
    skipped,
    execs,
    reads,
    fileOps,
    hooks,
    watch: {
      fire: path => {
        for (const onChange of watchers) onChange(path)
      },
      stops: () => watchStops,
    },
    mirror: path => engine.mirrorPath('project:docs', path),
  }
  try {
    await body(ws)
  } finally {
    await engine.close()
    if (owned) {
      await execFileAsync('chmod', ['-R', 'u+w', root])
      await rm(root, { recursive: true, force: true })
    }
  }
}

test('a full reconcile does not re-hash files whose stat has not changed', async () => {
  await withWorkspace({ '/a.txt': file('one'), '/b.txt': file('two') }, async ws => {
    await ws.engine.materialize()
    await sleep(STAT_SETTLE_MS)
    const hashRuns = () => ws.execs.filter(command => command === hashCommand(ws.root)).length
    await ws.engine.reconcile()
    const hashed = hashRuns()
    assert.ok(hashed > 0)
    await ws.engine.reconcile()
    assert.equal(hashRuns(), hashed)
    assert.deepEqual(ws.captures, [])
  })
})

test('hydration restores cached bytes from the target and relays only misses', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'tuddofs-cache-'))
  try {
    const initial = { '/a.txt': file('one'), '/b.txt': file('two') }
    await withWorkspace(initial, ws => ws.engine.materialize(), { cacheDir })
    await withWorkspace(
      initial,
      async ws => {
        await ws.engine.materialize()
        assert.deepEqual(ws.reads, [])
        assert.equal(await readFile(ws.mirror('/a.txt'), 'utf8'), 'one')
        assert.equal(await readFile(ws.mirror('/b.txt'), 'utf8'), 'two')
      },
      { cacheDir },
    )
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('hydration refuses a poisoned cache entry, relays the real bytes and replaces the entry', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'tuddofs-cache-'))
  try {
    const initial = { '/a.txt': file('one') }
    await withWorkspace(initial, ws => ws.engine.materialize(), { cacheDir })
    await writeFile(join(cacheDir, sha256(Buffer.from('one'))), 'poisoned')
    await withWorkspace(
      initial,
      async ws => {
        await ws.engine.materialize()
        assert.deepEqual(ws.reads, ['/a.txt'])
        assert.equal(await readFile(ws.mirror('/a.txt'), 'utf8'), 'one')
      },
      { cacheDir },
    )
    assert.equal(await readFile(join(cacheDir, sha256(Buffer.from('one'))), 'utf8'), 'one')
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('a cache directory inside the workspace root is refused at construction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-capture-'))
  try {
    assert.throws(
      () =>
        createSyncEngine({
          session: {
            async mounts() {
              return []
            },
            mount() {
              throw new Error('unused')
            },
          } as unknown as SessionFileSystem,
          target: createLocalDirectoryTarget({ root }),
          root,
          cacheDir: join(root, 'cache'),
        }),
      InvariantError,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a file listed but gone before it is hashed is unreadable; the rest commit and the next cycle lists from the stamp', async () => {
  await withWorkspace({ '/a.txt': file('one'), '/b.txt': file('two') }, async ws => {
    await ws.engine.materialize()
    await writeFile(ws.mirror('/a.txt'), 'one changed')
    ws.hooks.beforeExec = async command => {
      if (command === hashCommand(ws.root)) await rm(ws.mirror('/b.txt'), { force: true })
    }
    await ws.engine.reconcile()
    assert.deepEqual(ws.skipped, [{ reason: 'unreadable', paths: ['/b.txt'] }])
    assert.equal(ws.head.get('/a.txt')?.bytes.toString(), 'one changed')
    assert.equal(ws.head.get('/b.txt')?.bytes.toString(), 'two')
    ws.execs.length = 0
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    assert.ok(
      ws.execs.some(command => command.includes("-cnewer '.tuddofs-stamp'")),
      'an incomplete cycle holds the watermark, so the next list still starts at the stamp',
    )
  })
})

test('a warm materialize touches no file through the target verbs', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    ws.fileOps.length = 0
    await ws.engine.materialize()
    assert.deepEqual(ws.fileOps, [])
  })
})

const WATERMARK_EPOCH = /-newerct '@([0-9.]+)'/u

test('an incremental cycle after a clean one lists from the in-memory watermark and runs no touch', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    ws.execs.length = 0
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    assert.ok(
      ws.execs.some(command => WATERMARK_EPOCH.test(command)),
      'the second cycle lists with -newerct',
    )
    assert.ok(!ws.execs.some(command => /\btouch\b/u.test(command)), 'no cycle runs touch to move a stamp')
  })
})

test('an incomplete cycle keeps the previous watermark instead of advancing it', async () => {
  await withWorkspace({ '/a.txt': file('one'), '/b.txt': file('two') }, async ws => {
    await ws.engine.materialize()
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    ws.execs.length = 0
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    const clean = ws.execs.find(command => WATERMARK_EPOCH.test(command))
    ws.execs.length = 0
    await writeFile(ws.mirror('/a.txt'), 'one changed')
    await writeFile(ws.mirror('/b.txt'), 'two changed')
    ws.hooks.beforeExec = async command => {
      if (command === hashCommand(ws.root)) await rm(ws.mirror('/b.txt'), { force: true })
    }
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    ws.hooks.beforeExec = undefined
    assert.deepEqual(ws.skipped, [{ reason: 'unreadable', paths: ['/b.txt'] }])
    const incomplete = ws.execs.find(command => WATERMARK_EPOCH.test(command))
    ws.execs.length = 0
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    const next = ws.execs.find(command => WATERMARK_EPOCH.test(command))
    assert.ok(clean && incomplete && next, 'all three cycles list incrementally')
    assert.equal(next.match(WATERMARK_EPOCH)?.[1], incomplete.match(WATERMARK_EPOCH)?.[1])
    assert.notEqual(incomplete.match(WATERMARK_EPOCH)?.[1], clean.match(WATERMARK_EPOCH)?.[1])
  })
})

test('a target watch event re-captures after the debounce; state and stamp events do not', async () => {
  await withWorkspace(
    { '/a.txt': file('one') },
    async ws => {
      await ws.engine.materialize()
      ws.execs.length = 0
      await writeFile(ws.mirror('/a.txt'), 'two')
      ws.watch.fire('.tuddofs/owner')
      ws.watch.fire('.tuddofs-stamp')
      await sleep(50)
      assert.deepEqual(ws.execs, [])
      ws.watch.fire('a.txt')
      await sleep(50)
      await ws.engine.settle()
      assert.equal(ws.head.get('/a.txt')?.bytes.toString(), 'two')
    },
    { watch: { debounceMs: 10 } },
  )
})

test('closing the engine stops the target watch', async () => {
  await withWorkspace(
    { '/a.txt': file('one') },
    async ws => {
      await ws.engine.materialize()
      await ws.engine.close()
      assert.equal(ws.watch.stops(), 1)
    },
    { watch: true },
  )
})

test('a closed engine refuses further work', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    await ws.engine.close()
    await assert.rejects(ws.engine.reconcile(), InvariantError)
    await assert.rejects(ws.engine.write('project:docs', '/a.txt', 'two'), InvariantError)
    assert.deepEqual(ws.captures, [])
  })
})

test('two writes to one path reach the mirror in commit order even when the first is slower', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    let calls = 0
    ws.hooks.beforeWriteFile = async () => {
      calls += 1
      if (calls === 1) await sleep(50)
    }
    await ws.engine.write('project:docs', '/a.txt', 'a long first write that must not survive')
    await ws.engine.write('project:docs', '/a.txt', 'second')
    await ws.engine.settle()
    assert.equal(await readFile(ws.mirror('/a.txt'), 'utf8'), 'second')
    await ws.engine.reconcile()
    assert.deepEqual(ws.captures, [])
  })
})

test('watch needs a target with a watch verb', () => {
  const target = { exec: async () => ({ output: '', exitCode: 0 }) } as unknown as SyncTarget
  assert.throws(
    () => createSyncEngine({ session: {} as unknown as SessionFileSystem, target, root: '/workspace', watch: true }),
    InvariantError,
  )
})

test('a write the kernel rejects fails alone: its sibling commits and the error names only it', async () => {
  await withWorkspace({ '/good.txt': file('old good'), '/bad.txt': file('old bad') }, async ws => {
    await ws.engine.materialize()
    await writeFile(ws.mirror('/good.txt'), 'new good')
    await writeFile(ws.mirror('/bad.txt'), 'new bad')
    ws.hooks.rejects = path => path === '/bad.txt'
    await assert.rejects(
      ws.engine.reconcile(),
      error => error instanceof SyncCaptureError && error.paths.join() === 'project:docs:/bad.txt',
    )
    assert.equal(ws.head.get('/good.txt')?.bytes.toString(), 'new good')
    assert.equal(ws.head.get('/bad.txt')?.bytes.toString(), 'old bad')
    assert.deepEqual(ws.skipped, [{ reason: 'error', paths: ['/bad.txt'] }])
  })
})

test('a file rewritten while it is hashed is deferred by an incremental cycle and committed by a full one', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    await writeFile(ws.mirror('/a.txt'), 'two')
    ws.hooks.afterExec = async command => {
      if (command !== hashCommand(ws.root)) return
      ws.hooks.afterExec = undefined
      await writeFile(ws.mirror('/a.txt'), 'three')
    }
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    assert.deepEqual(ws.skipped, [{ reason: 'in-flux', paths: ['/a.txt'] }])
    assert.deepEqual(ws.captures, [])
    assert.equal(ws.head.get('/a.txt')?.bytes.toString(), 'one')
    await ws.engine.reconcile()
    assert.equal(ws.head.get('/a.txt')?.bytes.toString(), 'three')
  })
})

test('ignored names are neither captured nor deleted from the head', async () => {
  await withWorkspace(
    { '/build.tmp': file('stale') },
    async ws => {
      await ws.engine.materialize()
      await rm(ws.mirror('/build.tmp'), { force: true })
      await writeFile(ws.mirror('/scratch.tmp'), 'scratch')
      await ws.engine.reconcile()
      assert.equal(ws.head.get('/build.tmp')?.bytes.toString(), 'stale')
      assert.equal(ws.head.has('/scratch.tmp'), false)
      assert.deepEqual(ws.captures, [])
    },
    { ignore: ['*.tmp'] },
  )
})

test('a cycle that lists more files than maxFiles refuses before it hashes anything', async () => {
  await withWorkspace(
    { '/a.txt': file('one'), '/b.txt': file('two') },
    async ws => {
      await ws.engine.materialize()
      await writeFile(ws.mirror('/a.txt'), 'changed')
      await assert.rejects(
        ws.engine.reconcile(),
        error => error instanceof SyncLimitError && /^limits\.maxFiles exceeded: /.test(error.message),
      )
      assert.deepEqual(ws.captures, [])
      assert.equal(ws.execs.includes(hashCommand(ws.root)), false)
    },
    { limits: { maxFiles: 1 } },
  )
})

test('a file larger than maxFileBytes is skipped as too large and its head bytes are kept', async () => {
  await withWorkspace(
    { '/big.txt': file('0123456789') },
    async ws => {
      await ws.engine.materialize()
      await writeFile(ws.mirror('/big.txt'), '0123456789ab')
      await ws.engine.reconcile()
      assert.deepEqual(ws.skipped, [{ reason: 'too-large', paths: ['/big.txt'] }])
      assert.equal(ws.head.get('/big.txt')?.bytes.toString(), '0123456789')
      assert.deepEqual(ws.captures, [])
    },
    { limits: { maxFileBytes: 4 } },
  )
})

test('exec bits survive hydration, an agent write, a new script capture, and a mode-only change', async () => {
  await withWorkspace({ '/run.sh': file('echo one', 0o755) }, async ws => {
    await ws.engine.materialize()
    const runnable = async (path: string) => ((await stat(ws.mirror(path))).mode & 0o100) !== 0
    assert.equal(await runnable('/run.sh'), true)
    await ws.engine.write('project:docs', '/run.sh', 'echo two')
    await ws.engine.settle()
    assert.equal(await readFile(ws.mirror('/run.sh'), 'utf8'), 'echo two')
    assert.equal(await runnable('/run.sh'), true)
    await writeFile(ws.mirror('/tool.sh'), 'exit 0')
    await chmod(ws.mirror('/tool.sh'), 0o755)
    await ws.engine.reconcile()
    assert.equal(ws.head.get('/tool.sh')?.mode, 0o755)
    await chmod(ws.mirror('/run.sh'), 0o644)
    await ws.engine.reconcile()
    assert.equal(ws.head.get('/run.sh')?.mode, 0o644)
    assert.equal(ws.head.get('/run.sh')?.bytes.toString(), 'echo two')
  })
})

test('an owner change fences the engine: the cycle and every later call refuse, and no capture runs', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    await writeFile(join(ws.root, OWNER_FILENAME), 'another-engine')
    await assert.rejects(ws.engine.reconcile(), SyncFencedError)
    await assert.rejects(ws.engine.reconcile(), SyncFencedError)
    await assert.rejects(ws.engine.materialize(), SyncFencedError)
    await assert.rejects(ws.engine.write('project:docs', '/a.txt', 'two'), SyncFencedError)
    ws.engine.captureAfterExec()
    await ws.engine.settle()
    assert.deepEqual(ws.captures, [])
  })
})

test('a read-only mount reports every agent change as skipped and restores the mirror', async () => {
  await withWorkspace(
    { '/ro.txt': file('original') },
    async ws => {
      await ws.engine.materialize()
      const dir = dirname(ws.mirror('/ro.txt'))
      await chmod(dir, 0o755)
      await chmod(ws.mirror('/ro.txt'), 0o644)
      await writeFile(ws.mirror('/ro.txt'), 'tampered')
      await writeFile(join(dir, 'new.txt'), 'agent file')
      await ws.engine.reconcile()
      const refused = ws.skipped
        .filter(event => event.reason === 'read-only')
        .flatMap(event => event.paths)
        .sort()
      assert.deepEqual(refused, ['/new.txt', '/ro.txt'])
      assert.equal(await readFile(ws.mirror('/ro.txt'), 'utf8'), 'original')
      assert.equal(await readFile(join(dir, 'new.txt'), 'utf8'), 'agent file')
      assert.equal(ws.head.get('/ro.txt')?.bytes.toString(), 'original')
      assert.deepEqual(ws.captures, [])
    },
    { write: 'none' },
  )
})

test('a skip reaches onSkipped once per full scan and again only after a scan saw it clear', async () => {
  await withWorkspace({ '/a.txt': file('one') }, async ws => {
    await ws.engine.materialize()
    const link = ws.mirror('/link')
    await symlink('a.txt', link)
    await ws.engine.reconcile()
    await ws.engine.reconcile()
    assert.deepEqual(ws.skipped, [{ reason: 'symlink', paths: ['/link'] }])
    await rm(link)
    await ws.engine.reconcile()
    await symlink('a.txt', link)
    await ws.engine.reconcile()
    assert.deepEqual(ws.skipped, [
      { reason: 'symlink', paths: ['/link'] },
      { reason: 'symlink', paths: ['/link'] },
    ])
  })
})

function manyFiles(count: number): Record<string, HeadFile> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`/f${i}.txt`, file(`body ${i}`)]))
}

async function removeMirrored(ws: Workspace, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await rm(ws.mirror(`/f${i}.txt`))
}

function massDeletedPaths(ws: Workspace): string[] {
  return ws.skipped
    .filter(record => record.reason === 'mass-delete')
    .flatMap(record => record.paths)
    .sort()
}

test('a full scan that would delete most of the tracked files withholds every delete', async () => {
  await withWorkspace(manyFiles(12), async ws => {
    await ws.engine.materialize()
    await removeMirrored(ws, 12)
    await ws.engine.reconcile()
    assert.deepEqual(ws.captures, [])
    assert.equal(ws.head.size, 12)
    assert.deepEqual(massDeletedPaths(ws), Array.from({ length: 12 }, (_, i) => `/f${i}.txt`).sort())
  })
})

test('a withheld mass delete leaves the rest of the cycle to commit', async () => {
  await withWorkspace(manyFiles(12), async ws => {
    await ws.engine.materialize()
    await removeMirrored(ws, 12)
    await writeFile(ws.mirror('/new.txt'), 'fresh')
    await ws.engine.reconcile()
    assert.deepEqual(
      ws.captures.at(-1)?.writes.map(write => write.path),
      ['/new.txt'],
    )
    assert.deepEqual(ws.captures.at(-1)?.deletes, [])
    assert.equal(ws.head.get('/new.txt')?.bytes.toString(), 'fresh')
    assert.equal(ws.head.size, 13)
  })
})

test('reconcile with allowMassDelete lets one cycle delete past the guard', async () => {
  await withWorkspace(manyFiles(12), async ws => {
    await ws.engine.materialize()
    await removeMirrored(ws, 12)
    await ws.engine.reconcile({ allowMassDelete: true })
    assert.equal(ws.captures.at(-1)?.deletes.length, 12)
    assert.equal(ws.head.size, 0)
    assert.deepEqual(massDeletedPaths(ws), [])
  })
})

test('nine of twelve deletes is below the minimum count and is not withheld', async () => {
  await withWorkspace(manyFiles(12), async ws => {
    await ws.engine.materialize()
    await removeMirrored(ws, 9)
    await ws.engine.reconcile()
    assert.equal(ws.captures.at(-1)?.deletes.length, 9)
    assert.equal(ws.head.size, 3)
    assert.deepEqual(massDeletedPaths(ws), [])
  })
})

test('ten of thirty deletes is not more than half of the tracked files and is not withheld', async () => {
  await withWorkspace(manyFiles(30), async ws => {
    await ws.engine.materialize()
    await removeMirrored(ws, 10)
    await ws.engine.reconcile()
    assert.equal(ws.captures.at(-1)?.deletes.length, 10)
    assert.equal(ws.head.size, 20)
    assert.deepEqual(massDeletedPaths(ws), [])
  })
})

test('massDelete false turns the guard off', async () => {
  await withWorkspace(
    manyFiles(12),
    async ws => {
      await ws.engine.materialize()
      await removeMirrored(ws, 12)
      await ws.engine.reconcile()
      assert.equal(ws.captures.at(-1)?.deletes.length, 12)
      assert.deepEqual(massDeletedPaths(ws), [])
    },
    { limits: { massDelete: false } },
  )
})

test('a read-only mount never reaches the guard and restores its mirror', async () => {
  await withWorkspace(
    manyFiles(12),
    async ws => {
      await ws.engine.materialize()
      await execFileAsync('chmod', ['-R', 'u+w', ws.root])
      await removeMirrored(ws, 12)
      await ws.engine.reconcile()
      assert.equal(ws.head.size, 12)
      assert.deepEqual(massDeletedPaths(ws), [])
    },
    { write: 'none' },
  )
})

test('a massDelete minimum that is negative or a fraction outside [0, 1] fails construction', () => {
  const stub = { session: {} as never, target: {} as never, root: tmpdir() }
  assert.throws(() => createSyncEngine({ ...stub, limits: { massDelete: { minFiles: -1 } } }), InvariantError)
  assert.throws(() => createSyncEngine({ ...stub, limits: { massDelete: { fraction: 1.5 } } }), InvariantError)
  assert.throws(() => createSyncEngine({ ...stub, limits: { massDelete: { fraction: Number.NaN } } }), InvariantError)
})

/**
 * Runs one body over a root that outlives every engine built on it, so a later
 * engine restarts on the persisted state.
 */
async function withSharedRoot(
  initial: Readonly<Record<string, HeadFile>>,
  body: (root: string, head: Map<string, HeadFile>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'tuddofs-restart-'))
  try {
    await body(root, new Map(Object.entries(initial)))
  } finally {
    await execFileAsync('chmod', ['-R', 'u+w', root])
    await rm(root, { recursive: true, force: true })
  }
}

async function settleAndReconcile(root: string, head: Map<string, HeadFile>): Promise<void> {
  await withWorkspace(
    {},
    async ws => {
      await ws.engine.materialize()
      await sleep(STAT_SETTLE_MS)
      await ws.engine.reconcile()
    },
    { root, head },
  )
}

async function persistedPaths(root: string): Promise<string[] | undefined> {
  const rows = parseIndex(await readFile(join(root, INDEX_FILENAME), 'utf8'))
  return rows?.map(row => row.path).sort()
}

test('a restarted engine hashes nothing on an unchanged workspace once the index is persisted', async () => {
  await withSharedRoot({ '/a.txt': file('one'), '/b.txt': file('two') }, async (root, head) => {
    await settleAndReconcile(root, head)
    assert.deepEqual(await persistedPaths(root), ['/a.txt', '/b.txt'])
    await withWorkspace(
      {},
      async ws => {
        await ws.engine.materialize()
        const before = ws.execs.filter(command => command === hashCommand(ws.root)).length
        await ws.engine.reconcile()
        assert.equal(ws.execs.filter(command => command === hashCommand(ws.root)).length, before)
        assert.deepEqual(ws.captures, [])
      },
      { root, head },
    )
  })
})

test('a persisted fingerprint whose sha differs from the head is ignored and the file is hashed', async () => {
  await withSharedRoot({ '/a.txt': file('one') }, async (root, head) => {
    await settleAndReconcile(root, head)
    head.set('/a.txt', file('uno'))
    await withWorkspace(
      {},
      async ws => {
        await ws.engine.materialize()
        const before = ws.execs.filter(command => command === hashCommand(ws.root)).length
        await ws.engine.reconcile()
        assert.ok(ws.execs.filter(command => command === hashCommand(ws.root)).length > before)
      },
      { root, head },
    )
  })
})

test('a garbage index file is ignored on restart and replaced by a valid one', async () => {
  await withSharedRoot({ '/a.txt': file('one') }, async (root, head) => {
    await settleAndReconcile(root, head)
    await writeFile(join(root, INDEX_FILENAME), 'not an index')
    await withWorkspace(
      {},
      async ws => {
        await ws.engine.materialize()
        const before = ws.execs.filter(command => command === hashCommand(ws.root)).length
        await ws.engine.reconcile()
        assert.ok(ws.execs.filter(command => command === hashCommand(ws.root)).length > before)
      },
      { root, head },
    )
    assert.deepEqual(await persistedPaths(root), ['/a.txt'])
  })
})

test('a reconcile writes the index only when a stat changed since the last write', async () => {
  await withSharedRoot({ '/a.txt': file('one') }, async (root, head) => {
    await withWorkspace(
      {},
      async ws => {
        await ws.engine.materialize()
        await sleep(STAT_SETTLE_MS)
        await ws.engine.reconcile()
        const before = ws.fileOps.filter(op => op.endsWith(INDEX_FILENAME)).length
        await ws.engine.reconcile()
        assert.equal(ws.fileOps.filter(op => op.endsWith(INDEX_FILENAME)).length, before)
      },
      { root, head },
    )
  })
})
