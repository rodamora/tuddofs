# tuddofs

`tuddofs` is a multi-tenant, permission-confined, branchable filesystem for AI agents. It stores content-addressed files and immutable history in PostgreSQL, with an optional object-storage backend for larger blobs. The package is an embeddable TypeScript library: your application supplies the PostgreSQL pool, actor identity, and grant resolver.

## Current status

The kernel and session layers are implemented and covered by unit and PostgreSQL integration tests. This release includes governed mounts, branch and commit history, merge and merge resolution, restore, tags, pinning, garbage collection, verification, and object-storage streaming.

A sync engine that materializes governed mounts into a real directory, plus a local-directory target and an SSH target for it, are implemented and exercised by the kill-matrix acceptance suite — the same suite, run against both targets. A remote session adapter lets the engine run where no database credentials exist; see [Remote session](#remote-session). They are published through the explicit `tuddofs/internal` subpath rather than the main entry point, because the main entry point is a deliberately fixed Tier-1 surface; see [Sync engine](#sync-engine).

The following are intentionally not promised features of this release:

- sandbox-provider sync targets (E2B, Blaxel, and the like);
- multipart object-storage upload.

The mount-handle streaming methods require a `BlobStore` with stream-capable `put`, server-side `copy`, and the relevant presign method. `session.mount(key).readStream(path)` returns a Node `Readable`; `writeStream(path, source)` hashes into a quarantine key while holding the same tenant GC lease as kernel writes, promotes to `tuddo/<tenant>/<sha256>`, then commits. `presign(path, { method: 'GET' })` returns a read URL. PUT requires a lowercase hexadecimal `{ method: 'PUT', sha256 }` and returns `{ url, headers, checksumEnforced: true }`; clients must send the returned `x-amz-checksum-sha256` header. Core converts the CAS hash to S3's base64 checksum format and rejects adapters whose result does not sign that header or whose store cannot enforce uploaded-byte checksums. Missing or non-enforcing storage capabilities fail with `StorageError`.

These boundaries are reflected in the exported API; do not build a production workflow around capabilities that are not listed there.

## Requirements

- Node.js 20 or newer
- PostgreSQL 13 or newer
- A PostgreSQL-compatible driver and pool supplied by the host application. The examples use `pg`, but `tuddofs` keeps it out of its runtime dependencies so hosts can use another structurally compatible pool.
- Optional object storage implementing the exported `BlobStore` interface
- An `ssh` client binary, only for the SSH sync target; it is spawned, never bundled

The reference S3-compatible implementation is published separately:

```bash
npm install @tuddo/s3
```

It implements the structural `BlobStore` SPI for AWS S3, MinIO, and Cloudflare R2. See [`packages/s3/README.md`](./packages/s3/README.md) for endpoint configuration, checksum-bound presigned PUTs, and the SigV4 host-reachability caveat.

## Install

```bash
npm install tuddofs pg
```

`tuddofs` owns its PostgreSQL schema. Its tables use the `tuddo_*` prefix and are created by `fs.migrate()`; they do not require an ORM migration in the host application.

Migrations and kernel connections default to the `public` schema. Set `schema` on `createTuddoFs` when the package-owned tables belong in another PostgreSQL schema; `fs.migrate()` and every operation use that schema.

## Quickstart

Run this from an empty directory. It installs the published package and its example PostgreSQL driver; no repository checkout or build step is required:

```bash
set -eu
PORT="${TUDDOFS_QUICKSTART_PORT:-55771}"
CONTAINER="tuddofs-quickstart-$$"
WORKDIR="$(mktemp -d)"
trap 'docker rm --force "$CONTAINER" >/dev/null 2>&1 || true; rm -rf "$WORKDIR"' EXIT

cd "$WORKDIR"
npm init --yes
npm install tuddofs pg

cat > demo.mjs <<'EOF'
import { Pool } from 'pg'
import { createDirectAdapter, createTuddoFs } from 'tuddofs'

const pool = new Pool({ connectionString: process.env.TUDDOFS_DATABASE_URL })
const tenant = 'quickstart'
const mount = 'project:notes'
const fs = createTuddoFs({
  pool,
  grants: {
    resolve(actor, requestedMount) {
      return Promise.resolve(
        actor.tenant === tenant && requestedMount.key === mount
          ? { read: true, write: 'direct' }
          : { read: false, write: 'none' },
      )
    },
  },
})

try {
  await fs.migrate()
  const session = await fs.open({
    actor: { id: 'quickstart-agent', tenant },
    sessionId: 'quickstart-run',
    mounts: [mount],
  })
  const tools = createDirectAdapter(session)
  await tools.write_file({ path: `${mount}:/notes/today.md`, content: 'Ship safely.\n' })
  console.log(await tools.read_file({ path: `${mount}:/notes/today.md` }))
} finally {
  await pool.end()
}
EOF

docker run --rm --detach --name "$CONTAINER" \
  --env POSTGRES_USER=tuddofs \
  --env POSTGRES_PASSWORD=tuddofs \
  --env POSTGRES_DB=tuddofs_it \
  --publish "$PORT:5432" \
  postgres:16-alpine
until docker exec "$CONTAINER" pg_isready -U tuddofs -d tuddofs_it >/dev/null 2>&1; do sleep 1; done
TUDDOFS_DATABASE_URL="postgresql://tuddofs:tuddofs@127.0.0.1:${PORT}/tuddofs_it" node demo.mjs
```

The final command prints the file read through the governed session. The `grants` resolver in this example is the host application's policy boundary; see [Security model](#security-model).

For an application, the same setup can be embedded in your service code:

```ts
import { Pool } from 'pg'
import { createTuddoFs } from 'tuddofs'

const pool = new Pool({ connectionString: process.env.TUDDOFS_DATABASE_URL })
const tenant = 'acme'
const mount = 'project:notes'

const fs = createTuddoFs({
  pool,
  grants: {
    async resolve(actor, requestedMount) {
      return actor.tenant === tenant && requestedMount.key === mount
        ? { read: true, write: 'direct' }
        : { read: false, write: 'none' }
    },
  },
})

await fs.migrate()
const session = await fs.open({
  actor: { id: 'agent-1', tenant },
  sessionId: 'run-1',
  mounts: [mount],
})
const notes = session.mount(mount)
await notes.write('/notes/today.md', 'Ship safely.\n')
console.log(await notes.read('/notes/today.md'))
await pool.end()
```

Set `TUDDOFS_DATABASE_URL` to a PostgreSQL connection string before running the example. The grant resolver is called for each protected operation and should be backed by the host application's authorization system.

## Core concepts

### Tenants and grants

Every operation carries an actor with an `id` and `tenant`. A host-provided `GrantResolver` decides whether that actor can read a mount and whether writes are `none`, `direct`, or `staged`. The kernel fails closed when the resolver throws or times out, and authorization is checked at the filesystem boundary rather than delegated to a caller convention.

### Mounts

Sessions can open multiple mounts. Host code selects one with `session.mount(key)` and uses plain absolute paths such as `/notes/today.md`. A normal mount follows its branch, while a pinned mount addresses a selected commit. Virtual mounts can expose a host-managed read/list/write handler without putting those files in the versioned kernel tables. Compound `mount-key:/absolute/path` addressing is reserved for tool adapters such as `createDirectAdapter`.

### Commits and content addressing

Writes create immutable content-addressed blobs, trees, and commits. Tree and commit hashes are deterministic and the golden vectors in `fixtures/golden-hashes.json` pin their byte formats. Optimistic concurrency is available through `ifSha`, so a caller can reject an edit when the file changed since it was read.

### Tree coherence

Directories are implicit: trees store files only, and path segments synthesize the directory view. A tree cannot contain both a file and a descendant beneath that file, such as `/a` and `/a/x.md`. `write` and `edit` reject either direction of this collision with `InvalidPathError` naming the existing entry; delete the existing file first when intentionally replacing a file with a directory-shaped path or the reverse. A merge that would combine two coherent trees into an incoherent result returns conflicts for both paths and commits nothing. `verify()` reports incoherent ref-tip trees created before this enforcement.

### Branches and sessions

Opening a session creates or reuses a tenant-and-mount branch for the supplied `sessionId`. The branch records provenance such as agent kind, thread ID, run ID, and author. An opened session gives the executing agent only the mounts and paths granted to its actor; it does not expose the host application's other data.

## Security model

The host-supplied grant resolver is the policy authority and a trust boundary: `tuddofs` does not infer permissions from a caller's mount list or actor claims. It is consulted at the filesystem boundary for each protected operation. A resolver result is cached only within the process, for at most 30 seconds by default, so a revocation can have a bounded 30-second enforcement window. Call `fs.invalidate(actorId, mountKey, tenant)` when a host revokes access to clear the matching cache entries immediately.

Authorization fails closed. Resolver exceptions, timeouts, malformed results, and omitted permissions become denial rather than ambient access. Keep the resolver close to the host authorization system, and treat its inputs and outputs as security-sensitive. The migration also requires permission to create and inspect the package-owned `tuddo_*` tables in the configured schema; it claims that namespace for the package and should not be shared with unrelated tables.

## API surface

The main `tuddofs` entry point exports only the Tier-1 consumer surface:

- `createTuddoFs(options)` — returns `{ migrate, open, gc, verify, invalidate }`.
- `createDirectAdapter(session)` — exposes compound-addressed, tool-shaped file operations for an agent loop.
- Public option, session, mount-handle, result, grant, storage, and maintenance types.
- The typed error taxonomy: `InvalidPathError`, `InvalidMountKeyError`, `InvalidCommitTimestampError`, `PermissionDeniedError`, `PreconditionFailedError`, `RefConflictError`, `NotFoundError`, `BranchSettledError`, `MergePendingApprovalError`, `GrantResolverError`, `SchemaDriftError`, `StorageError`, `InvariantError`, and `EditMatchError`.

Low-level ref operations, deterministic hashing helpers, `GrantController`, migrations, validation functions, and the sync engine live under the explicit `tuddofs/internal` subpath. `session.mount(key)` owns plain-path file operations, including `readStream`, `writeStream`, and `presign`. Session `edit()` uses `{ oldText, newText, replaceAll? }`; `merge({ mounts?, approver? })` returns a discriminated status for each selected ref-backed mount. `session.mounts()` enumerates the session's mounts with their kind, pin state, and live write mode, and `session.mount(key).capture({ writes, deletes })` commits one workspace scan of that mount as a single commit — both exist for the sync engine and are not tool verbs.

The TypeScript declarations in `dist/index.d.ts` are the authoritative details for option and result shapes.

## Host integration

Running this in production means owning five things the package deliberately does not: the grant resolver, revocation, scheduled `gc()` and `verify()`, `onCommit` wiring, and — if you use the sync engine — the trust boundary around `exec`. [`docs/host-guide.md`](./docs/host-guide.md) covers each with working examples, including a copy-pasteable maintenance job, the multi-worker `invalidate()` bound, virtual-mount handler rules, the SigV4 host-reachability caveat, and an error-to-recovery table. Its examples are compiled and executed in CI alongside the README's.

## Sync engine

The sync engine materializes a session's governed mounts into a real directory so shell tools work natively, and commits what they change back to the kernel. It is exported from `tuddofs/internal`:

```ts
import { createTuddoFs, type GrantResolver, type TuddoFsPool } from 'tuddofs'
import { createLocalDirectoryTarget, createSyncEngine } from 'tuddofs/internal'

declare const pool: TuddoFsPool
declare const grants: GrantResolver

const root = '/tmp/agent-workspace'
const fs = createTuddoFs({ pool, grants })
const session = await fs.open({
  actor: { id: 'agent-1', tenant: 'acme' },
  sessionId: 'run-1',
  mounts: ['project:notes'],
})
const engine = createSyncEngine({
  session,
  target: createLocalDirectoryTarget({ root }),
  root,
  events: {
    onCapture: event => console.log('committed', event.commitSha, event.paths),
    onCaptureFailed: event => console.error('capture attempt', event.attempt, event.error),
    onSkipped: event => console.warn('file not captured', event.mountKey, event.reason, event.paths),
  },
})

await engine.materialize() // write the branch view into the workspace
await engine.write('project:notes', '/today.md', 'Ship safely.\n') // commits, then mirrors
await engine.exec('grep -r TODO .') // runs a real shell, then captures what it changed
await engine.reconcile() // authoritative end-of-turn scan, including deletions
await engine.close() // stop the watcher and wait for in-flight work
```

The kernel stays the source of truth. A file tool commits before it touches the workspace, so a workspace that dies loses nothing already committed. Shell steps are captured asynchronously, one scan in flight at a time; the scan is a single listing of the mirrors, and every transfer decision is made on a server-side sha, with every captured path re-validated against its mount's mirror directory. A scan that fails is reported through `onCaptureFailed`, never as "no changes". Deletions are applied only by `reconcile()`. Virtual mounts are never mirrored or captured.

Event handlers are host code and are treated as such: a handler that throws is caught, reported through the optional `logger` (falling back to `console.error`), and never aborts a capture or takes the process down. `createSyncEngine` accepts the same `logger` shape as `createTuddoFs`.

A tool write is protected from a mirror write that silently fails, but only until the next scan confirms the file on disk. That window is deliberate: once a scan has seen the committed bytes in the workspace, content matching the previous version is treated as a real change — a checkout, a formatter, an undo — and captured, not overwritten. The same protection is rebuilt from commit history when an engine re-attaches to an existing workspace, so a process that dies between a commit and its mirror write does not lose the write on the next `reconcile()`.

Capture reads one listing per cycle: `find` prints type, size, times, inode, mode, and path for every file in the mirrors, and `sha256sum` hashes only files whose stat fingerprint (size, mtime, ctime, inode) is not trusted. A fingerprint is trusted only when the file's ctime is more than a second older than the target's clock at listing time, so a write that lands in the same timestamp tick is always re-hashed. A clean cycle is one target exec; a cycle with changes is two. Changed files are committed in chunks of at most 32 MiB. A rejected chunk is retried one file at a time, so one bad file cannot block the rest.

A file the engine does not capture is reported through `onSkipped` with one of eight reasons: `read-only` (a changed file on a read-only mount, restored from the branch), `symlink` (never followed), `too-large` (over `limits.maxFileBytes`), `in-flux` (its bytes changed between the hash and the read, deferred), `unreadable` (vanished or unreadable), `invalid-path`, `error` (the commit for that file was rejected), and `mass-delete` (a delete withheld by the guard described below). Each `(path, reason)` pair is reported once until a full scan sees it clear.

A cycle that defers a file or fails is retried by the capture slot with exponential backoff: 500 ms doubling to a 30 s ceiling, six attempts. Pass `retry` to change those numbers, or `false` to disable retries; failed cycles still surface through `onCaptureFailed`.

`ignore` takes basename globs (`*` and `?`) and defaults to `.git`, `node_modules`, `__pycache__`, and `.venv`. Ignored paths are neither captured nor deleted by `reconcile()`. `limits.maxFiles` (default 200,000) fails a scan that finds more files with `SyncLimitError` before any byte moves. `limits.maxFileBytes` defaults to unbounded with presigned transport and to 512 MiB with relay.

The mass-delete guard protects against a workspace that looks empty for reasons other than deliberate deletes: a volume mounted over the workspace, a restore that stopped halfway, or a folder that was moved. A full scan (`reconcile()`) that would delete at least `minFiles` paths (default 10) and more than `fraction` (default 0.5) of the mount's tracked, non-ignored paths still commits that mount's writes, but withholds every delete. Withheld paths keep their index entries and are reported through `onSkipped` with reason `mass-delete`. `reconcile({ allowMassDelete: true })` lifts the guard for one cycle, and `limits.massDelete: false` disables it.

The engine also keeps a stat index in the workspace state directory (`.tuddofs/index`). It is written at the end of a `reconcile()` when its fingerprints changed. A warm re-acquire reads it in the same exec as the workspace state probe, so a restarted engine hashes nothing in an unchanged workspace. The index is a cache. A row is applied only when its sha equals the branch head's for that path. A malformed index is ignored, so every file is hashed once. The index never replaces the listing: the next scan still decides what changed.

`watch: true` (or `{ debounceMs }`, 500 ms by default) captures on file change instead of waiting for an `exec`. It needs a target with the `watch` verb, which the local directory target has. A watch event only triggers a scan, so the scan stays authoritative. It is off by default.

`cacheDir` is an absolute target path where hydrated contents are kept by sha256, so a re-hydration copies bytes locally instead of downloading them again. Every entry is verified by hash before use, and the cache must not overlap the workspace root. **The cache holds a copy of the content of every hydrated mount.** Keep it unreadable to agent processes and never share it between tenants.

File mode carries one bit: the owner-execute bit round-trips. A file with it set is captured as `0o755` and restored as `0o755` on hydration and restage; every other file is `0o644`. The kernel's capture writes accept exactly those two modes.

Each engine writes an owner id into the workspace at `materialize()`. When a newer engine takes the same root, the older one throws `SyncFencedError` on its next capture and refuses further calls. Fencing covers one workspace root; engines on different roots are not coordinated. `close()` does not fence.

A target is the `SyncTarget` seam — `exec`, `readFile`, `writeFile`, and `mkdir`, plus an optional `watch` verb — and the engine imports no target implementation and no provider SDK. Targets must provide GNU coreutils: `sha256sum`, `find`, `xargs`, `date`, and `touch` are always required, `curl` joins them under the presigned transport, and `cp` under `cacheDir`. `materialize()` probes for them and fails immediately if they are missing. Two targets ship: the local directory and SSH.

**Both targets confine the filesystem, not the host.** `readFile`, `writeFile`, and `mkdir` refuse any path outside the workspace root and never follow a symlink out of it, so a governed mount cannot be used to read or overwrite files elsewhere on the machine. `exec` has no such protection: it runs a real shell as the target's user, with that user's environment, filesystem, and network. Anything that user can do, a command run through the target can do. For the local target that user is your own host process; run untrusted code in a sandbox and give it its own target.

### SSH target

```ts
import { createSshTarget, createSyncEngine, type SessionFileSystem } from 'tuddofs/internal'

declare const session: SessionFileSystem

const root = '/srv/agents/run-1'
const target = createSshTarget({
  root,
  host: 'build-01.internal',
  user: 'agent',
  port: 22,
  identityFile: '/etc/tuddofs/agent_ed25519',
  knownHostsFile: '/etc/tuddofs/known_hosts',
})
const engine = createSyncEngine({ session, target, root })
```

Requirements, none of them a package dependency:

- An `ssh` client binary on the machine running `tuddofs` (`sshBinary` selects a specific one). The package spawns it rather than bundling a protocol implementation, which is how the core keeps zero runtime dependencies.
- Key-based, non-interactive authentication. `BatchMode=yes`, `PasswordAuthentication=no`, and `KbdInteractiveAuthentication=no` are fixed and cannot be overridden: an agent runtime that can block on a password prompt is a hung agent runtime. Host-key checking defaults to `StrictHostKeyChecking=yes`.
- A POSIX `sh` login shell, GNU coreutils, and GNU `tar` on the remote host. A busybox host fails at `materialize()`, loudly, rather than silently capturing nothing later.

Every interpolated value — path, filename, command — is single-quoted for the remote shell, and paths are checked twice: lexically before anything reaches the network, and again on the host with `pwd -P`, which is what catches a symlinked directory pointing out of the workspace. The remote exit status is reported by the remote itself behind a per-exec nonce, because OpenSSH reports both "the command was killed by a signal" and "the transport failed" as exit 255; a command that never reported its status is a target error, never a plausible exit code. `exec` is bounded on the remote side with `timeout -s KILL`, since killing the local client leaves the remote command running.

There is no connection pooling: one ssh invocation per verb, and one per 32 MiB batch for bulk transfers — hydrate, restage, and capture fetch ride tar-based batch verbs rather than a round trip per file. A host that wants multiplexing passes it through as ordinary ssh configuration, for example `sshOptions: ['ControlMaster=auto', 'ControlPath=/tmp/tuddofs-%C', 'ControlPersist=60']`.

### Remote session

The engine needs a session: mounts, diffs, and the per-mount verbs. Where the engine runs without database credentials — a sandbox, a worker, a machine you do not want holding the pool — `createRemoteSession` carries those calls over a channel you supply, and the real session stays on a host that has the credentials. The host opens that session for an actor it has authenticated, so grants are evaluated there. tuddofs ships no network code: the host moves frames over whatever it already uses, a WebSocket message or an HTTP body. Large files do not cross the adapter; capture bytes travel target-to-object-storage through presigned URLs, as in [Large-blob transport](#large-blob-transport).

```ts
import {
  createLocalDirectoryTarget,
  createRemoteSession,
  createRemoteSessionHandler,
  createSyncEngine,
  decodeRemoteRequest,
  decodeRemoteResponse,
  encodeRemoteFrame,
  type RemoteCall,
} from 'tuddofs/internal'
import type { SessionFileSystem } from 'tuddofs'

// Server: the host that holds the database credentials.
declare const session: SessionFileSystem // opened for the authenticated actor
const handler = createRemoteSessionHandler(session, { maxBodyBytes: 16 * 1024 * 1024 })

async function handle(frame: Buffer): Promise<Buffer> {
  return encodeRemoteFrame(await handler.handle(decodeRemoteRequest(frame)))
}

// Engine side: no database credentials, only the transport.
declare const send: (frame: Buffer) => Promise<Buffer>
const call: RemoteCall = async request => decodeRemoteResponse(await send(encodeRemoteFrame(request)))

const root = '/tmp/agent-workspace'
const engine = createSyncEngine({
  session: createRemoteSession(call),
  target: createLocalDirectoryTarget({ root }),
  root,
})
await engine.materialize()
```

The handler validates every request before it reaches the session. The operation must be one of a fixed list, and each operation accepts only its own arguments. A body is required for `write` and `capture` and refused everywhere else, and it may not exceed `maxBodyBytes` (64 MiB by default). Capture write lengths must account for the whole body, so no byte is unclaimed. Upload slots are held on the server under opaque ids: at most 64 are open at once per session, and a `captureUpload.begin` beyond that is rejected until one is promoted, discarded, or expires. Each slot expires when `slotTtlMs` (two hours by default) passes without a promote or discard. `dispose()` discards every open slot and refuses later requests; call it when the peer disconnects. A malformed frame never reaches `handle`: `decodeRemoteRequest` throws `InvariantError`, and the host decides what to send back.

The peer never names an actor, tenant, or session. Those are fixed when the host opens the session. The peer can name a mount key, paths, and content, and the grant check runs on the server for each of them.

Errors cross the wire by class. A `TuddoFsError` is revived on the engine side as the same subclass, with the same message, context, and fields, so `instanceof` checks behave as they would locally. Any other error is replaced by a generic `InvariantError` that says only that the operation failed; the original goes to the handler's `logger` (falling back to `console.error`) and never leaves the host.

A transport failure does not reach the engine as the transport's error. A rejected `call`, or a response that does not decode into the expected shape, surfaces as `SyncSessionUnavailableError`. The capture cycle treats that as mount-wide and ends; the capture slot's retry runs the cycle again, so an unreachable host costs a backoff, not a partial commit.

### Large-blob transport

By default every byte moves through the server: changed files are pulled back over the seam — per-file reads, or batched tar reads on targets that implement them — and hydration pushes blob bytes down the same channel. Set `largeBlobs.transport` to `'presigned'` and the flag governs both directions. In capture, files at or above `largeBlobs.thresholdBytes` (8 MiB by default) go straight from the target to object storage, over a presigned PUT run by `curl` inside the target — the server only ever holds the sha. In hydration, object-backed files flow store → target over parallel presigned GETs in one `curl` exec; the server ships only URLs and inline blobs:

```ts
import { createLocalDirectoryTarget, createSyncEngine } from 'tuddofs/internal'
import type { SessionFileSystem } from 'tuddofs'

declare const session: SessionFileSystem
declare const root: string

const engine = createSyncEngine({
  session,
  target: createLocalDirectoryTarget({ root }),
  root,
  largeBlobs: { transport: 'presigned', thresholdBytes: 8 * 1024 * 1024 },
})

await engine.materialize()
await engine.exec('curl -sSL https://example.invalid/dataset.tar > dataset.tar')
```

The claimed sha is bound to the bytes that actually landed, never trusted: a store that enforces `x-amz-checksum-sha256` refuses any other body at the PUT, and a store that cannot enforce it receives the upload at a quarantine key that is re-hashed server-side before a server-side copy places it in the CAS. Existence and size are not verification. The commit takes its length from the store, so a target cannot lie about size either, and a sha already in the CAS skips the transfer entirely. `materialize()` extends its probe to `curl` when this transport is selected.

Which transport to use is the host's call and cannot be detected from here: SigV4 presigned URLs embed the endpoint host, so target-direct transfer — upload and download alike — requires the blob endpoint to be reachable from the _target's_ network. A LAN-only MinIO behind a remote sandbox is exactly the case `'relay'` exists for. A `'presigned'` engine whose store cannot presign fails loudly — capture at the upload, hydration at acquire — rather than quietly relaying gigabytes the host did not ask to pay for.

**The local-directory target confines the filesystem, not the host.** Its `readFile`, `writeFile`, and `mkdir` refuse any path outside the workspace root and never follow a symlink out of it, so a governed mount cannot be used to read or overwrite host files. `exec` has no such protection: it runs a real shell as the host process user, with that user's environment, filesystem, and network. Anything that user can do through this target can do. Use it for agents and code you already trust on a machine you already trust; run untrusted code in a sandbox and give it its own target.

## Versioning and releases

The published surface is semantically versioned, and the surface is defined narrowly on purpose: the `tuddofs` main entry, the `tuddofs/internal` subpath, the `tuddo_*` schema, the canonical hash formats, and the documented behavior of each. What that means in practice:

| Change                                                                                       | Release |
| -------------------------------------------------------------------------------------------- | ------- |
| Bug fix that restores documented behavior; performance work; documentation                   | patch   |
| New export on the main entry; new optional option, method, or result field                   | minor   |
| New error class thrown only by a newly added code path                                       | minor   |
| New numbered migration that adds tables or columns (deploy note: hosts must run `migrate()`) | minor   |
| Breaking change on the `tuddofs/internal` subpath                                            | minor   |
| Removing or renaming a main-entry export; changing a signature; narrowing an accepted input  | major   |
| Changing which error class an existing condition throws, or a result discriminant            | major   |
| Changing the frozen `tuddo_*` DDL contract, or the default schema resolution                 | major   |
| Changing the §4.2 canonical tree or commit preimage                                          | never   |

Three of those rows are the load-bearing ones:

- **Hash formats never change.** The golden fixtures in `fixtures/golden-hashes.json` pin the tree and commit preimages byte for byte, and those tests are append-only. A change that would rewrite the identity of every commit ever created is not a major version, it is a different product.
- **Migrations are immutable once released.** Fixing a shipped migration means adding the next one. The frozen-schema check turns a hand-patched database into `SchemaDriftError` at boot rather than into corruption later.
- **`tuddofs/internal` carries a weaker promise than the main entry.** It exists so that low-level ref operations and the sync engine are reachable without widening the Tier-1 storefront, and its shape is still settling. A breaking change there ships in a minor release with a changelog entry; a breaking change to the main entry does not.

While the package is `0.x`, semver's pre-1.0 rule applies on top of the table: everything marked _major_ ships as a minor bump, and everything marked _minor_ or _patch_ ships as a patch bump.

Publishing runs from a tag, and `.github/workflows/release.yml` runs every gate before `npm publish`: format, lint, typecheck, build, the Tier-1 export-set test (`npm run gate:surface`), the documentation compilation gate (`npm run gate:docs`), the units and the S3 adapter suite (`npm test`), the PostgreSQL integration suite, the MinIO streaming acceptance test, the SSH target suite — all four suites with `TUDDOFS_NO_SKIPS=1`, so a skip is a failure — and the clean-container quickstart proof against the packed tarball. The dry-run pack runs with `--ignore-scripts`, since those gates just ran; the real `npm publish` keeps its scripts, so `prepublishOnly` re-runs the build, both gates, and `npm test` in the process that uploads, and a manual publish from a laptop cannot skip them. `@tuddo/s3` has its own `prepublishOnly` covering the same ground for that package.

## Integration tests

Unit tests are hermetic and do not require PostgreSQL:

```bash
npm test
```

Integration tests require a disposable PostgreSQL 13 or newer container. They use `TUDDOFS_DATABASE_URL` and, with the default schema, verify that migrations create exactly these `tuddo_*` tables:

```text
tuddo_blobs
tuddo_commits
tuddo_heads
tuddo_migrations
tuddo_refs
tuddo_tree_entries
tuddo_trees
```

Run them as follows:

```bash
docker run --rm --detach --name tuddofs-it \
  --env POSTGRES_USER=tuddofs \
  --env POSTGRES_PASSWORD=tuddofs \
  --env POSTGRES_DB=tuddofs_it \
  --publish "${TUDDOFS_IT_PORT:-55771}:5432" \
  postgres:16-alpine
until docker exec tuddofs-it pg_isready -U tuddofs -d tuddofs_it >/dev/null 2>&1; do sleep 1; done
TUDDOFS_DATABASE_URL="postgresql://tuddofs:tuddofs@127.0.0.1:${TUDDOFS_IT_PORT:-55771}/tuddofs_it" npm run test:integration
docker rm --force tuddofs-it
```

The MinIO acceptance suites start and stop a pinned MinIO testcontainer themselves. One covers session streaming, the other the sync capture path. Both default to a 2 GiB transfer, sample RSS continuously, assert a 384 MiB growth ceiling, verify MinIO's real checksum-enforced PUT behavior against a lying uploader, and remove their objects afterward. Supply only the disposable PostgreSQL URL:

```bash
TUDDOFS_DATABASE_URL="postgresql://tuddofs:tuddofs@127.0.0.1:${TUDDOFS_IT_PORT:-55771}/tuddofs_it" \
  npm run test:minio
```

Set `TUDDOFS_MINIO_STREAM_BYTES` or `TUDDOFS_MINIO_CAPTURE_BYTES` to a positive byte count only for a smaller CI smoke run; the acceptance default for both remains exactly 2,147,483,648 bytes, and the capture size must be a whole number of MiB. The suites fail loudly rather than skipping when PostgreSQL or Docker is unavailable.

SigV4 presigned URLs embed their endpoint host. Client-direct I/O therefore requires the blob endpoint to be reachable from the client's network; otherwise the host must use the server-relay streaming path.

The SSH acceptance suite runs the same kill matrix as the local target over a real network. By default it builds `fixtures/sshd`, generates a throwaway ed25519 keypair, and starts and disposes its own uniquely named sshd container — twice: a GNU host for the matrix and a busybox host to prove the coreutils probe fails at acquire. It kills the real sshd where the matrix calls for a dead target.

```bash
TUDDOFS_DATABASE_URL="postgresql://tuddofs:tuddofs@127.0.0.1:${TUDDOFS_IT_PORT:-55771}/tuddofs_it" \
  npm run test:ssh
```

To run it against a machine you already have instead, set `TUDDOFS_SSH_HOST` and, as needed, `TUDDOFS_SSH_USER`, `TUDDOFS_SSH_PORT`, `TUDDOFS_SSH_IDENTITY`, `TUDDOFS_SSH_KNOWN_HOSTS`, and `TUDDOFS_SSH_ROOT` (default `/tmp/tuddofs-acceptance`). Workspaces are created and removed per case; the suite never kills a daemon it did not start. Like the MinIO suite, it fails loudly rather than skipping when its prerequisites are missing.

The same command also measures the architecture §12 performance budgets over that network target — the visible cost of a write, a capture trigger, a warm re-acquire, and one remote exec round trip — and asserts them. Every measurement is printed by the suite; the local-target measurements come from `npm run test:integration`.

Never point these commands at a shared development or production database.

## Development commands

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test
```

Three gates exist as their own commands because CI names them individually and a release runs them before publishing:

```bash
npm run gate:surface     # the main entry exports exactly the Tier-1 set
npm run gate:docs        # every TypeScript example in the docs compiles against the shipped surface
npm run gate:quickstart  # the README quickstart and the host-guide maintenance job, in a clean container
```

`gate:quickstart` needs Docker. It packs the package, starts a scratch PostgreSQL and a scratch `node:22-alpine` container on a private network, installs the tarball into an empty project, and runs the two programs the documents hand out verbatim. Nothing from this checkout reaches the consumer container except the tarball.

Set `TUDDOFS_NO_SKIPS=1` on any test command to turn a skipped test into a failure. CI sets it wherever the suite's environment is fully provisioned; without it, skips are still reported separately from passes at the end of the run.

The package is published under the MIT license. See [LICENSE](./LICENSE).
