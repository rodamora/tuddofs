/**
 * The sync engine: architecture §7, layer 4.
 *
 * Real files on a disk somewhere so any binary works natively, with the kernel
 * remaining the source of truth. Four phases, from §7.3:
 *
 * 1. materialize (acquire)  — probe, claim the workspace owner record, write
 *    the branch view, freeze read-only mounts, seed the index, stamp.
 * 2. write-through          — kernel commit FIRST, then the mirror write, off
 *    the critical path; a failed mirror write marks the path dirty and is
 *    re-materialized on the next touch.
 * 3. exec capture           — one listing exec per cycle, a hash exec only for
 *    files whose fingerprint moved, one in flight per target; extra triggers
 *    coalesce to one follow-up; a failed cycle releases the slot and retries
 *    with backoff.
 * 4. turn-end reconcile     — authoritative full listing, stragglers, then
 *    deletes.
 *
 * Load-bearing invariants:
 * - The engine imports {@link SyncTarget}, never a target implementation and
 *   never a provider SDK (§7.1).
 * - The target is untrusted input. Scan paths are re-validated against mount
 *   mirror directories and shas are recomputed server-side from fetched bytes
 *   (§7.3 steps 2 and 4, §13 never-do list).
 * - A failed scan is an error event, never an empty diff (§7.2).
 * - Deletes happen ONLY at reconcile (§7.4).
 * - Virtual mounts are skipped at materialize and rejected in mirror-path
 *   mapping (§6.1).
 * - The index is a CACHE, rebuildable from heads plus a full scan (§7.3 state).
 * - The straggler guard is WINDOWED, and the window is bounded by BOTH ends of
 *   the ambiguity. It opens at a Phase-2 commit and closes at the first of: a
 *   scan that observes those bytes on disk (the mirror write demonstrably
 *   landed), or an exec (everything the target holds afterwards is that exec's
 *   work). Without the exec bound the guard misreads a revert — a checkout, a
 *   formatter, an undo — as a lost mirror write and silently overwrites the
 *   agent's file; without the scan bound a genuinely lost mirror write is
 *   committed away. Neither signal alone separates the two (§7.3 phase 4).
 * - Across a warm re-acquire the guard is rebuilt from durable history: disk
 *   content the path held anywhere in its lineage is stale-but-known and the
 *   durable head wins, because the crashed process took its in-memory copy with
 *   it (§7.5).
 * - Host callbacks are untrusted: a throwing handler never aborts a capture and
 *   never rejects the fire-and-forget capture chain (§7.2).
 * - A workspace has one owner. A capture that reads another engine's owner
 *   record fences this engine, and a fenced engine refuses every call.
 * - Symlinks are never followed or captured. A file the cycle cannot read, or
 *   whose bytes are still moving, holds the stamp back so the next cycle sees
 *   it again.
 * - Ignore rules prune the listing itself. `limits.maxFiles` is checked on the
 *   listing before any byte moves, and a file over `limits.maxFileBytes` is
 *   reported, never read.
 */
import posix from 'node:path/posix'
import { randomUUID } from 'node:crypto'

import { sha256 } from '../hashing.js'
import { GrantResolverError, InvariantError, NotFoundError, PermissionDeniedError, StorageError } from '../errors.js'
import { InvalidPathError, validateMountKey, validatePath } from '../validation.js'
import type { DiffRecord, HistoryRecord, SessionMount, WriteOptions } from '../session.js'
import type { CaptureResult, CaptureWrite, TuddoFsLogger, WriteResult } from '../kernel.js'
import {
  SyncCaptureError,
  SyncFencedError,
  SyncLimitError,
  SyncSessionUnavailableError,
  SyncTargetError,
} from './errors.js'
import type { SyncSession } from './session.js'
import {
  DEFAULT_IGNORE,
  HYDRATION_MARKER_FILENAME,
  STAMP_FILENAME,
  STAMP_GRANULARITY_MARGIN_MS,
  STATE_DIRNAME,
  cachePairsInput,
  cacheRestoreCommand,
  cacheStoreCommand,
  chmodExecCommand,
  chmodReadOnlyCommand,
  chmodWritableCommand,
  encodeIndex,
  INDEX_FILENAME,
  hashCommand,
  hydrationManifestCommand,
  ignoreMatcher,
  listCommand,
  mirrorDirName,
  parseIndex,
  parseListOutput,
  parseScanRecords,
  pathListInput,
  probeCommand,
  quoteShellArg,
  resolveUnderRoot,
  stampCommand,
  uploadCommand,
  type ListRecord,
  type IndexRow,
} from './paths.js'
import { buildPresignedGuardInput, remotePresignedGuardScript } from './ssh-shell.js'
import { CaptureSlot, type CaptureSlotRetry } from './slot.js'
import type { ExecOptions, ExecResult, SyncTarget } from './target.js'

/**
 * Why a capture cycle left a path out of its commit, reported through
 * `onSkipped`.
 */
export type SkipReason =
  'read-only' | 'symlink' | 'invalid-path' | 'too-large' | 'in-flux' | 'unreadable' | 'error' | 'mass-delete'

/** Host callbacks defined by architecture §7.2. There is no tool loop to piggyback on. */
export interface SyncEngineEvents {
  onCapture(event: { mountKey: string; commitSha: string; paths: readonly string[] }): void
  onCaptureFailed(event: { mountKey?: string; attempt: number; error: Error }): void
  /** Paths the cycle left out, and why. A (path, reason) pair is reported once, then again only after a full scan saw it clear. */
  onSkipped(event: { mountKey: string; paths: readonly string[]; reason: SkipReason; error?: Error }): void
}

/**
 * How large changed files reach object storage (§8.2, §8.3).
 *
 * The choice is the host's and it is not guessable from here: presigned URLs
 * embed the endpoint host in the SigV4 signature, so target-direct upload works
 * only when the target's network can reach the blob endpoint. A LAN-only MinIO
 * behind a remote sandbox cannot, and there is no probe that distinguishes
 * "unreachable" from "slow" in time to be useful mid-capture. So the transport
 * is declared, and a `presigned` engine that cannot presign fails loudly rather
 * than relaying gigabytes through the server behind the host's back.
 */
export interface LargeBlobOptions {
  /**
   * `relay` (the default) pulls every changed file through the server with
   * `readFile`, which is the §8.3 downgrade and the pre-§8.2 behaviour.
   * `presigned` sends files at or above the threshold straight from the target
   * to the store.
   */
  readonly transport?: 'relay' | 'presigned'
  /** Files this size or larger take the direct path; smaller ones stay on `readFile`. */
  readonly thresholdBytes?: number
  /** Presign lifetime; it has to outlast the whole transfer. */
  readonly ttlSeconds?: number
  /** Wall-clock cap on one upload exec; the default is generous because the file may be gigabytes. */
  readonly uploadTimeoutMs?: number
}

/** Bounds one capture cycle enforces before it commits anything. */
export interface SyncLimits {
  /** Files and symlinks in one listing. A listing over this is refused whole; the default is 200_000. */
  readonly maxFiles?: number
  /**
   * Largest file the cycle hashes or captures. Larger files are reported as
   * `too-large` and never deleted. Default: unbounded with the presigned
   * transport, 512 MiB otherwise.
   */
  readonly maxFileBytes?: number

  /**
   * Mass-delete guard for a full scan. A scan that would delete at least `minFiles`
   * files and more than `fraction` of the non-ignored files the index tracks for a
   * mount withholds those deletes: they are reported through `onSkipped` as
   * `mass-delete` and their index entries are kept, while the rest of the commit
   * goes through. `reconcile({ allowMassDelete: true })` lifts it for one cycle.
   * `false` turns the guard off. Default `{ minFiles: 10, fraction: 0.5 }`.
   */
  readonly massDelete?: { readonly minFiles?: number; readonly fraction?: number } | false
}

/** Construction inputs for {@link createSyncEngine}. */
export interface SyncEngineOptions {
  readonly session: SyncSession
  readonly target: SyncTarget
  /** Workspace root inside the target; mounts live at `<root>/<mirrorDir>`. */
  readonly root: string
  readonly events?: Partial<SyncEngineEvents>
  /** Files re-read and re-hashed after materialize to prove the transfer (§7.3 phase 1 step 2). */
  readonly verifySampleSize?: number
  /** Receives host-callback failures; without one they go to `console.error`, exactly as the kernel's `onCommit` hook does. */
  readonly logger?: TuddoFsLogger
  /** Large-blob transport (§8.2); omitted means the §8.3 server-relay downgrade. */
  readonly largeBlobs?: LargeBlobOptions
  /** Basename glob patterns the listing prunes anywhere in the tree. Ignored paths are never captured and never deleted. Default {@link DEFAULT_IGNORE}. */
  readonly ignore?: readonly string[]
  readonly limits?: SyncLimits
  /** Backoff for a failed capture cycle; `false` disables the retry. */
  readonly retry?: CaptureSlotRetry | false
  /**
   * Absolute directory ON THE TARGET, outside `root`, holding files by sha256. Hydration copies verified hits from it instead of
   * relaying bytes from the store, and adds what it relayed. SECURITY: it accumulates the content of every mount hydrated with it;
   * keep it unreadable to agent processes and never share one directory between tenants.
   */
  readonly cacheDir?: string
  /**
   * Re-captures when the target reports a change, debounced. Off by default: the
   * engine then captures only on exec and reconcile. Needs a target with a `watch` verb.
   */
  readonly watch?: boolean | { readonly debounceMs?: number }
}

/** The disk-level runtime for one session against one target. */
export interface SyncEngine {
  readonly root: string
  /** Phase 1. Idempotent: a hydrated workspace takes the warm path (§7.3 phase 1 step 3). */
  materialize(): Promise<void>
  /** Absolute mirror path for a governed path; throws for virtual and unknown mounts (§6.1). */
  mirrorPath(mountKey: string, path: string): string
  /** Phase 2. Commits, then mirrors asynchronously. */
  write(
    mountKey: string,
    path: string,
    bytes: Buffer | Uint8Array | string,
    options?: WriteOptions,
  ): Promise<WriteResult>
  /** Run a shell-capable step and trigger Phase 3 for it, whatever its exit code. */
  exec(cmd: string, options?: ExecOptions): Promise<ExecResult>
  /** Phase 3 trigger for hosts that run their own exec. Fire-and-forget. */
  captureAfterExec(): void
  /**
   * Phase 4. Authoritative. Rejects on failure instead of firing `onCaptureFailed`;
   * a cycle that commits some paths and fails others rejects with a
   * {@link SyncCaptureError} naming the failed ones.
   *
   * A full scan that would delete most of the tracked files is withheld unless
   * `allowMassDelete` is set for this call; see {@link SyncLimits.massDelete}.
   */
  reconcile(options?: { readonly allowMassDelete?: boolean }): Promise<void>
  /** Await pending mirror writes and the capture slot. */
  settle(): Promise<void>
  /**
   * Stop the background capture slot, then await what is still in flight.
   * Closing ends background capture; it does not fence the workspace.
   */
  close(): Promise<void>
}

const DEFAULT_VERIFY_SAMPLE_SIZE = 3

/**
 * Default direct-upload threshold: 8 MiB. Comfortably above the kernel's 128
 * KiB inline ceiling, so no file can be both "direct upload" and "inline", and
 * high enough that the two extra round trips a presign costs are noise against
 * the transfer they replace.
 */
const DEFAULT_LARGE_BLOB_THRESHOLD_BYTES = 8 * 1024 * 1024

/** One batch carries at most this many bytes, bounding target-transfer RSS. */
const MAX_BATCH_PAYLOAD_BYTES = 32 * 1024 * 1024

/** One upload exec may be moving gigabytes over an arbitrary link; an hour, not the two-minute exec default. */
const DEFAULT_UPLOAD_TIMEOUT_MS = 3_600_000

/** Listing cap when `limits.maxFiles` is not set. */
const DEFAULT_MAX_FILES = 200_000

/** Mass-delete guard defaults: at least this many deletes, and more than this share of the tracked files. */
const DEFAULT_MASS_DELETE = { minFiles: 10, fraction: 0.5 } as const

/** Relay-transport cap when `limits.maxFileBytes` is not set: every byte of a relayed file passes through this process. */
const DEFAULT_RELAY_MAX_FILE_BYTES = 512 * 1024 * 1024
/** Quiet period before a target watch event re-captures; a burst of writes is one cycle. */
const WATCH_DEBOUNCE_MS = 500

/** Large-file uploads in flight per capture cycle. */
const UPLOAD_CONCURRENCY = 4
/** Relay reads in flight during hydrate. Each window is written before the next is read. */
const HYDRATE_READ_CONCURRENCY = 8

export interface CurlGetConfigEntry {
  readonly url: string
  readonly output: string
}

/**
 * Build curl's line-oriented config for parallel presigned GETs.
 *
 * Curl config values are double-quoted; only backslash, double quote, and
 * newline need escaping in this format. The caller must root-check output
 * paths before passing them here. The returned text is intended for curl's
 * stdin, never for shell interpolation as individual values.
 */
export function buildCurlGetConfig(entries: readonly CurlGetConfigEntry[]): string {
  const escape = (value: string): string =>
    value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
  return entries
    .flatMap(entry => [`url = "${escape(entry.url)}"`, `output = "${escape(entry.output)}"`])
    .join('\n')
    .concat(entries.length > 0 ? '\n' : '')
}

type IndexEntry = {
  /** Sha the engine believes the mirror holds. */
  sha256: string
  /** Owner-execute mode the branch and the listing describe for the mirror file. Absent means 0o644. */
  mode?: 0o644 | 0o755
  /**
   * Fingerprint of the mirror file at a listing that proves it trustworthy: the
   * file's ctime is older than the listing clock by the stamp granularity
   * margin, so no later write can share the fingerprint. A listed file whose
   * fingerprint still matches is not re-hashed. Any engine write to the entry
   * replaces it and drops this field unless it is granted again.
   */
  stat?: string
  /**
   * Sha a scan last CONFIRMED on the mirror, carried only while the straggler
   * window is open. Disk content equal to it means the Phase-2 mirror write
   * never landed — but only while {@link IndexEntry.writeEpoch} still matches
   * the current exec epoch, because after an exec the same bytes are a revert
   * the agent asked for and re-materializing them destroys its work.
   */
  previousSha256?: string
  /** The Phase-2 mirror write failed; re-materialize before the next touch. */
  dirty?: boolean
  /** No scan has yet observed this Phase-2 write on disk; absence means a lost mirror write, not a delete. */
  unconfirmed?: boolean
  /**
   * Exec epoch this Phase-2 write was issued in, carried alongside
   * `unconfirmed`. Once the epoch moves on, an exec has run against the mirror
   * and owns whatever the next scan finds there.
   */
  writeEpoch?: number
}

/** One Phase-2 mirror write still in flight, named so an exec epoch can find its entry. */
type PendingMirrorWrite = {
  readonly mountKey: string
  readonly path: string
  readonly promise: Promise<void>
}

/**
 * Per-cycle memo for the resume guard's durable-history queries: `history` by
 * `<mountKey>\0<path>`, `deltas` by `<parentSha>..<commitSha>`. Both are
 * per-path server round trips, so they are shared across every divergent path
 * in one capture and thrown away with it.
 */
type LineageCache = {
  readonly history: Map<string, readonly HistoryRecord[]>
  readonly deltas: Map<string, Map<string, DiffRecord>>
}

/** A governed path whose branch content lands on the mirror. */
type MaterializeRequest = {
  readonly mountKey: string
  readonly path: string
}

type MaterializedFile = MaterializeRequest & {
  readonly mirror: string
  readonly bytes: Buffer
  readonly mode: 0o644 | 0o755
}

type BatchReadRequest = {
  readonly path: string
  /** Target-reported size is a chunking hint, never a source of identity. */
  readonly claimedSize?: number
}

/** One changed file awaiting its bytes or its upload, with the listing facts that describe it. */
type ChangedFile = {
  readonly path: string
  readonly mirror: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly mode: 0o644 | 0o755
  /** The listing's fingerprint, granted to the entry only when the committed bytes match the scanned sha. */
  readonly trustedStat: string | undefined
}

/** A file ready to commit, and the index state it leaves behind. */
type Staged = {
  readonly write: CaptureWrite
  readonly path: string
  readonly sha256: string
  readonly mode: 0o644 | 0o755
  readonly stat: string | undefined
}

/** Reasons one mount's cycle skipped, with the paths and the first error for each reason. */
type SkipGroup = { readonly paths: Set<string>; error?: Error }

/** Errors that end the whole cycle: they describe the workspace or the grant, not one path. */
const isMountWideError = (error: unknown): boolean =>
  error instanceof PermissionDeniedError ||
  error instanceof GrantResolverError ||
  error instanceof SyncFencedError ||
  error instanceof SyncSessionUnavailableError

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

/** The mode an index entry carries. Absent means the default, 0o644. */
const modeOf = (entry: IndexEntry | undefined): 0o644 | 0o755 => entry?.mode ?? 0o644

/** Normalise a glob or listed mode the way git does: 0o755 when the owner-execute bit is set. */
const modeFromGlob = (mode: number | undefined): 0o644 | 0o755 => (((mode ?? 0o644) & 0o100) !== 0 ? 0o755 : 0o644)

/** Target-reported size as a chunking hint. An absent or nonsensical size weighs nothing, so it cannot split a batch. */
const sizeHint = (claimedSize: number | undefined): number =>
  claimedSize !== undefined && Number.isFinite(claimedSize) && claimedSize > 0 ? claimedSize : 0

/**
 * Split items into runs whose sizes sum to at most {@link MAX_BATCH_PAYLOAD_BYTES}.
 * An item at or above the limit is its own run: a single file cannot be split
 * at the seam.
 */
function chunkBySize<T>(items: readonly T[], sizeOf: (item: T) => number): T[][] {
  const chunks: T[][] = []
  let chunk: T[] = []
  let chunkBytes = 0
  for (const item of items) {
    const size = sizeOf(item)
    if (chunk.length > 0 && chunkBytes + size > MAX_BATCH_PAYLOAD_BYTES) {
      chunks.push(chunk)
      chunk = []
      chunkBytes = 0
    }
    chunk.push(item)
    chunkBytes += size
    if (size >= MAX_BATCH_PAYLOAD_BYTES) {
      chunks.push(chunk)
      chunk = []
      chunkBytes = 0
    }
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks
}

/** True when `child` is `parent` or lies strictly below it, judged on normalised posix paths. */
function isWithin(child: string, parent: string): boolean {
  const relative = posix.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative))
}

/**
 * Run `fn` over `items` with at most `limit` in flight. Results keep the input
 * order. Once an item rejects, no new item starts, and the first rejection is
 * the one thrown.
 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  const state: { next: number; failed?: { readonly error: unknown } } = { next: 0 }
  const worker = async (): Promise<void> => {
    while (state.failed === undefined && state.next < items.length) {
      const position = state.next
      state.next += 1
      try {
        results[position] = await fn(items[position])
      } catch (error: unknown) {
        state.failed ??= { error }
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (state.failed !== undefined) throw state.failed.error
  return results
}

export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const { session, target } = options
  const root = posix.resolve(options.root)
  const events = options.events ?? {}
  const directUpload = options.largeBlobs?.transport === 'presigned'
  const cacheDir = options.cacheDir
  const verifySampleSize = options.verifySampleSize ?? DEFAULT_VERIFY_SAMPLE_SIZE
  const thresholdBytes = options.largeBlobs?.thresholdBytes ?? DEFAULT_LARGE_BLOB_THRESHOLD_BYTES
  const uploadTtlSeconds = options.largeBlobs?.ttlSeconds
  const uploadTimeoutMs = options.largeBlobs?.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS
  const ignore = options.ignore ?? DEFAULT_IGNORE
  const maxFiles = options.limits?.maxFiles ?? DEFAULT_MAX_FILES
  const maxFileBytesOption = options.limits?.maxFileBytes
  const maxFileBytes = maxFileBytesOption ?? (directUpload ? Number.POSITIVE_INFINITY : DEFAULT_RELAY_MAX_FILE_BYTES)
  const massDeleteOption = options.limits?.massDelete
  const massDelete =
    massDeleteOption === false
      ? false
      : {
          minFiles: massDeleteOption?.minFiles ?? DEFAULT_MASS_DELETE.minFiles,
          fraction: massDeleteOption?.fraction ?? DEFAULT_MASS_DELETE.fraction,
        }
  // Bad transport and limit settings are host mistakes; they fail construction
  // rather than a turn that is already capturing.
  if (!Number.isSafeInteger(thresholdBytes) || thresholdBytes <= 0)
    throw new InvariantError(`largeBlobs.thresholdBytes must be a positive safe integer, got ${thresholdBytes}`)
  if (uploadTtlSeconds !== undefined && (!Number.isInteger(uploadTtlSeconds) || uploadTtlSeconds <= 0))
    throw new InvariantError(`largeBlobs.ttlSeconds must be a positive integer, got ${uploadTtlSeconds}`)
  if (!Number.isFinite(uploadTimeoutMs) || uploadTimeoutMs <= 0)
    throw new InvariantError(`largeBlobs.uploadTimeoutMs must be a positive number, got ${uploadTimeoutMs}`)
  if (!Number.isSafeInteger(maxFiles) || maxFiles <= 0)
    throw new InvariantError(`limits.maxFiles must be a positive safe integer, got ${maxFiles}`)
  if (maxFileBytesOption !== undefined && (!Number.isSafeInteger(maxFileBytesOption) || maxFileBytesOption <= 0))
    throw new InvariantError(`limits.maxFileBytes must be a positive safe integer, got ${maxFileBytesOption}`)
  if (
    massDelete !== false &&
    (!Number.isFinite(massDelete.fraction) || massDelete.fraction < 0 || massDelete.fraction > 1)
  )
    throw new InvariantError(`limits.massDelete.fraction must be between 0 and 1, got ${massDelete.fraction}`)
  if (massDelete !== false && (!Number.isSafeInteger(massDelete.minFiles) || massDelete.minFiles < 0))
    throw new InvariantError(
      `limits.massDelete.minFiles must be a non-negative safe integer, got ${massDelete.minFiles}`,
    )
  const watchOption = options.watch ?? false
  const watchDebounceMs =
    typeof watchOption === 'object' ? (watchOption.debounceMs ?? WATCH_DEBOUNCE_MS) : WATCH_DEBOUNCE_MS
  if (watchOption !== false && target.watch === undefined)
    throw new InvariantError('watch requires a target with a watch verb')
  if (!Number.isSafeInteger(watchDebounceMs) || watchDebounceMs < 0)
    throw new InvariantError(`watch.debounceMs must be a non-negative safe integer, got ${watchDebounceMs}`)
  if (options.cacheDir !== undefined) {
    if (!posix.isAbsolute(options.cacheDir))
      throw new InvariantError(`cacheDir must be an absolute target path, got ${options.cacheDir}`)
    const cache = posix.resolve(options.cacheDir)
    if (isWithin(cache, root) || isWithin(root, cache))
      throw new InvariantError(`cacheDir ${cache} must not overlap the workspace root ${root}`)
  }
  // The listing command is the one place that validates ignore patterns. Building it
  // here fails a malformed pattern at construction, not in the middle of a capture turn.
  listCommand({ root, mirrorDirs: [], changedSince: 'all', ignore })

  const index = new Map<string, Map<string, IndexEntry>>()
  const pendingMirrorWrites = new Set<PendingMirrorWrite>()
  const hydrated = new Set<string>()
  /** The target's watch stop function; undefined while not watching. */
  let stopWatch: (() => void) | undefined
  let watchTimer: NodeJS.Timeout | undefined
  /**
   * Mounts seeded from heads by a warm re-acquire, each against the exec epoch
   * it was seeded in. Their straggler guard lives only in the previous
   * process's memory, so divergence is checked against durable history instead
   * — but only until the first authoritative scan retires the guard, or the
   * first exec of the resumed process claims the mirror. Past either bound,
   * lineage content on disk is a revert an exec asked for, not the stale mirror
   * the crash left behind (§7.3 phase 4, §7.5 line 1 across a crash-resume).
   */
  const resumeGuard = new Map<string, number>()
  /**
   * This engine's claim on the workspace. Written to the owner record at
   * acquire; a capture that reads any other value means another engine took the
   * workspace, so this one fences itself.
   */
  const ownerId = randomUUID()
  let fenced = false
  // Set when an entry's stat changed since the persisted index was last written.
  let indexDirty = false
  let table: readonly SessionMount[] = []
  let mirrorDirs = new Map<string, string>()
  // Set while one mount is being captured so a thrown failure can name it in
  // onCaptureFailed. Safe because capture runs single-threaded inside the slot.
  let capturingMount: string | undefined
  /**
   * Number of execs the engine knows have run against the mirror. It is the
   * second bound on the straggler window: an unconfirmed Phase-2 write is
   * protected only while no exec has run since it was issued, because after
   * one, disk content equal to the pre-write bytes is that exec reverting the
   * file (§7.3 phase 4).
   */
  let execEpoch = 0
  /**
   * Newest instant a clean incremental cycle has listed through, minus the
   * granularity margin. Undefined until the first clean cycle, so the first
   * incremental cycle falls back to the stamp file.
   */
  let watermarkMs: number | undefined
  /** Skip reasons already reported per mount, so a (path, reason) pair reaches `onSkipped` once. */
  const reported = new Map<string, Map<string, SkipReason>>()

  /**
   * Deliver one §7.2 event. Host callbacks are outside the engine's trust
   * boundary: a throwing handler must neither abort a capture cycle nor reject
   * the fire-and-forget capture chain, which Node turns into an unhandled
   * rejection and, by default, a dead process.
   */
  const emit = (name: keyof SyncEngineEvents, deliver: () => void): void => {
    try {
      deliver()
    } catch (error: unknown) {
      try {
        if (options.logger) options.logger.error(error, { event: name })
        else console.error(`TuddoFs sync ${name} handler failed`, error)
      } catch (loggerError: unknown) {
        console.error(`TuddoFs sync ${name} logger failed`, loggerError, { error })
      }
    }
  }

  const slot = new CaptureSlot(
    () => capture(false, false),
    (attempt, error) =>
      emit('onCaptureFailed', () =>
        events.onCaptureFailed?.({ ...(capturingMount ? { mountKey: capturingMount } : {}), attempt, error }),
      ),
    { retry: options.retry },
  )

  /** Stops the target watch and any re-capture it armed. Watch events are a hint: the scan stays authoritative. */
  const stopWatching = (): void => {
    clearTimeout(watchTimer)
    watchTimer = undefined
    stopWatch?.()
    stopWatch = undefined
  }

  /** Paths under the state directory and the stamp are engine bookkeeping, not governed content. */
  const isStatePath = (path: string): boolean =>
    path === STAMP_FILENAME || path === STATE_DIRNAME || path.startsWith(`${STATE_DIRNAME}/`)

  /**
   * Starts the target change feed once the workspace is materialized. The first
   * event of a burst arms one capture and later events ride it, so a process
   * that never stops writing cannot postpone the capture forever. It does not
   * call `noteExec`: the feed also reports this engine's own mirror writes, and
   * treating them as a host exec would close the straggler guard on writes that
   * have not settled.
   */
  const startWatching = (): void => {
    if (!watchOption || target.watch === undefined || fenced || stopWatch !== undefined) return
    stopWatch = target.watch(relativePath => {
      if (watchTimer !== undefined || (relativePath !== null && isStatePath(relativePath))) return
      watchTimer = setTimeout(() => {
        watchTimer = undefined
        slot.trigger()
      }, watchDebounceMs)
      watchTimer.unref()
    })
  }

  /**
   * The workspace now belongs to another engine. This engine stops its capture
   * slot and refuses every later call; it never writes to a workspace it does
   * not own again. Does not coordinate engines on different workspaces.
   */
  const fence = (): SyncFencedError => {
    fenced = true
    slot.dispose()
    stopWatching()
    return new SyncFencedError()
  }

  /** Mirror writes still in flight per mirror path, so two writes to one path land in commit order. */
  const mirrorTails = new Map<string, Promise<void>>()
  let closed = false

  const assertLive = (): void => {
    if (fenced) throw new SyncFencedError()
    if (closed) throw new InvariantError('Sync engine is closed')
  }

  const entriesFor = (mountKey: string): Map<string, IndexEntry> => {
    let entries = index.get(mountKey)
    if (!entries) {
      entries = new Map()
      index.set(mountKey, entries)
    }
    return entries
  }

  /**
   * Replaces or drops one entry. Doing so to an entry that carries a stat leaves
   * the persisted index stale, so it marks the index dirty.
   */
  const setEntry = (entries: Map<string, IndexEntry>, path: string, entry?: IndexEntry): void => {
    if (entries.get(path)?.stat !== undefined || entry?.stat !== undefined) indexDirty = true
    if (entry === undefined) entries.delete(path)
    else entries.set(path, entry)
  }

  const mountFor = (mountKey: string): SessionMount => {
    validateMountKey(mountKey)
    const mount = table.find(candidate => candidate.key === mountKey)
    if (!mount) throw new NotFoundError(`Mount is not materialized: ${mountKey}`, { mount: mountKey })
    return mount
  }

  /** Root-relative mirror path of a kernel path. The caller has validated the mount and the path. */
  const mirrorRelative = (mountKey: string, path: string): string => posix.join(mirrorDirName(mountKey), path.slice(1))

  function mirrorPath(mountKey: string, rawPath: string): string {
    const mount = mountFor(mountKey)
    if (mount.virtual) {
      throw new InvalidPathError(rawPath, 'virtual mounts have no mirror and are never synced', { mount: mountKey })
    }
    const path = validatePath(rawPath, { mount: mountKey })
    return resolveUnderRoot(root, mirrorRelative(mountKey, path))
  }

  const runExec = async (cmd: string, what: string, execOptions?: ExecOptions): Promise<ExecResult> => {
    const result = await target.exec(cmd, execOptions)
    if (result.exitCode !== 0) {
      throw new SyncTargetError(`${what} failed`, { exitCode: result.exitCode, output: result.output })
    }
    return result
  }

  const refreshMountTable = async (): Promise<void> => {
    table = await session.mounts()
    mirrorDirs = new Map(
      table.filter(mount => !mount.virtual).map(mount => [mirrorDirName(mount.key), mount.key] as const),
    )
  }

  /**
   * Write a sequence of already-loaded files in bounded chunks. Targets that
   * expose the optional batch verb own parent-directory creation; the
   * fallback creates each parent directory and writes each file in turn.
   */
  const writeFilesBatched = async (files: readonly { path: string; bytes: Buffer }[]): Promise<void> => {
    if (!target.writeFiles) {
      for (const file of files) {
        await target.mkdir(posix.dirname(file.path))
        await target.writeFile(file.path, file.bytes)
      }
      return
    }
    for (const chunk of chunkBySize(files, file => file.bytes.length)) {
      await target.writeFiles(chunk, { timeoutMs: uploadTimeoutMs })
    }
  }

  /**
   * Fetch files in size-steered chunks. The map is checked for every requested
   * member so a malformed all-or-error target result cannot become an empty
   * capture.
   */
  const readFilesBatched = async (requests: readonly BatchReadRequest[]): Promise<ReadonlyMap<string, Buffer>> => {
    const fetched = new Map<string, Buffer>()
    if (!target.readFiles) {
      for (const request of requests) fetched.set(request.path, await target.readFile(request.path))
      return fetched
    }
    for (const chunk of chunkBySize(requests, request => sizeHint(request.claimedSize))) {
      const paths = chunk.map(request => request.path)
      const result = await target.readFiles(paths, { timeoutMs: uploadTimeoutMs })
      for (const path of paths) {
        const bytes = result?.get(path)
        if (!Buffer.isBuffer(bytes)) throw new SyncTargetError(`Batch read did not return ${path}`)
        fetched.set(path, bytes)
      }
    }
    return fetched
  }

  /**
   * Set the owner-execute bit on mirror files the branch marks executable.
   * `mirrors` are absolute paths under root.
   *
   * The guard runs with parent-only records. It vets the directories the files
   * sit in but does not unlink the files, as the presigned hydration guard does,
   * because these files were just written and are the ones being chmodded. The
   * final component is not guarded, so chmod can follow a symlink planted
   * between the guard and the chmod: the same window presigned hydration carries.
   */
  const applyExecBits = async (mirrors: readonly string[]): Promise<void> => {
    if (mirrors.length === 0) return
    const parents = [...new Set(mirrors.map(mirror => posix.dirname(mirror)))]
    await runExec(remotePresignedGuardScript(root), 'exec bit guard', {
      timeoutMs: uploadTimeoutMs,
      stdin: Buffer.from(parents.map(parent => `P:${parent}\0`).join(''), 'utf8'),
    })
    await runExec(chmodExecCommand(root), 'exec bit', {
      timeoutMs: uploadTimeoutMs,
      stdin: pathListInput(
        root,
        mirrors.map(mirror => posix.relative(root, mirror)),
      ),
    })
  }

  /**
   * Materialize branch files on the mirror without retaining more than one chunk
   * of bytes. Each file keeps the mode its index entry carries.
   */
  const materializeRequests = async (requests: readonly MaterializeRequest[]): Promise<void> => {
    let chunk: MaterializedFile[] = []
    let chunkBytes = 0
    const flush = async (): Promise<void> => {
      if (chunk.length === 0) return
      await writeFilesBatched(chunk.map(file => ({ path: file.mirror, bytes: file.bytes })))
      await applyExecBits(chunk.filter(file => file.mode === 0o755).map(file => file.mirror))
      for (const file of chunk) {
        entriesFor(file.mountKey).set(file.path, { sha256: sha256(file.bytes), mode: file.mode })
      }
      chunk = []
      chunkBytes = 0
    }
    for (const request of requests) {
      const bytes = await session.mount(request.mountKey).readBytes(request.path)
      const file: MaterializedFile = {
        ...request,
        mirror: mirrorPath(request.mountKey, request.path),
        bytes,
        mode: modeOf(entriesFor(request.mountKey).get(request.path)),
      }
      if (chunk.length > 0 && chunkBytes + bytes.length > MAX_BATCH_PAYLOAD_BYTES) await flush()
      chunk.push(file)
      chunkBytes += bytes.length
      if (bytes.length >= MAX_BATCH_PAYLOAD_BYTES) await flush()
    }
    await flush()
  }

  type RelayFile = {
    readonly path: string
    readonly mirror: string
    readonly sizeBytes: number
    readonly sha256: string
  }

  // Cache hits are copied with the same symlink guard the presigned path runs first:
  // `cp` follows a planted link exactly as `curl` would. Only requested paths may come back.
  const restoreFromCache = async (files: readonly RelayFile[], dir: string): Promise<RelayFile[]> => {
    await runExec(remotePresignedGuardScript(root), 'cache hydration guard', {
      timeoutMs: uploadTimeoutMs,
      stdin: Buffer.from(
        buildPresignedGuardInput({ root, realRoot: root, paths: files.map(file => file.mirror) }),
        'utf8',
      ),
    })
    const restored = await runExec(cacheRestoreCommand(root, dir), 'cache restore', {
      timeoutMs: uploadTimeoutMs,
      stdin: cachePairsInput(
        root,
        files.map(file => ({ sha256: file.sha256, relative: file.mirror })),
      ),
    })
    const requested = new Set(files.map(file => posix.relative(root, file.mirror)))
    const hits = new Set(restored.output.split('\0').filter(Boolean))
    for (const path of hits) {
      if (!requested.has(path))
        throw new SyncTargetError('cache restore reported a path it was not asked for', {}, { path })
    }
    return files.filter(file => !hits.has(posix.relative(root, file.mirror)))
  }

  // A failed store costs only future hits, so it is logged and never fails the acquire.
  const storeInCache = async (files: readonly RelayFile[], dir: string): Promise<void> => {
    try {
      await runExec(cacheStoreCommand(root, dir), 'cache store', {
        timeoutMs: uploadTimeoutMs,
        stdin: cachePairsInput(
          root,
          files.map(file => ({ sha256: file.sha256, relative: file.mirror })),
        ),
      })
    } catch (error: unknown) {
      if (options.logger) options.logger.error(error, { event: 'cache-store' })
      else console.error('TuddoFs sync cache store failed', error)
    }
  }

  const hydrate = async (mount: SessionMount): Promise<void> => {
    const handle = session.mount(mount.key)
    const entries = await handle.glob('/**')
    const mountDir = resolveUnderRoot(root, mirrorDirName(mount.key))
    await target.mkdir(mountDir)
    // A previously frozen mount is still `a-w` on disk; unfreeze before rewriting.
    if (mount.write === 'none')
      await runExec(chmodWritableCommand(root, mirrorDirName(mount.key)), 'read-only unfreeze')

    const seeded = new Map<string, IndexEntry>()
    const relay: RelayFile[] = []
    const presigned: CurlGetConfigEntry[] = []
    const executable: string[] = []
    for (const entry of entries) {
      if (entry.sha256 === undefined) {
        throw new InvariantError(`Branch view entry without a sha: ${entry.path}`, { mount: mount.key })
      }
      const mirror = resolveUnderRoot(root, mirrorRelative(mount.key, entry.path))
      const mode = modeFromGlob(entry.mode)
      const sizeBytes = Number(entry.sizeBytes ?? 0)
      seeded.set(entry.path, { sha256: entry.sha256, mode })
      if (mode === 0o755) executable.push(mirror)
      if (!directUpload) {
        relay.push({ path: entry.path, mirror, sizeBytes, sha256: entry.sha256 })
        continue
      }

      try {
        const url = await handle.presign(
          entry.path,
          uploadTtlSeconds === undefined ? { method: 'GET' } : { method: 'GET', ttlSeconds: uploadTtlSeconds },
        )
        if (typeof url !== 'string')
          throw new StorageError('GET presign did not return a URL', { mount: mount.key, path: entry.path })
        presigned.push({ url, output: mirror })
      } catch (error: unknown) {
        // Inline blobs are expected to have no object-store URL. Every other
        // refusal (including missing storage or GET presigning support) is a
        // host misconfiguration and must fail acquire loudly.
        if (error instanceof StorageError && error.message === 'Inline blobs do not have presigned URLs') {
          relay.push({ path: entry.path, mirror, sizeBytes, sha256: entry.sha256 })
          continue
        }
        throw error
      }
    }

    const misses = cacheDir === undefined || relay.length === 0 ? relay : await restoreFromCache(relay, cacheDir)
    // Windows are cut by listed size, so relayed bytes in memory stay within one batch.
    for (const window of chunkBySize(misses, file => file.sizeBytes)) {
      const files = await mapLimit(window, HYDRATE_READ_CONCURRENCY, async file => ({
        path: file.mirror,
        bytes: await handle.readBytes(file.path),
      }))
      await writeFilesBatched(files)
    }
    if (cacheDir !== undefined && misses.length > 0) await storeInCache(misses, cacheDir)
    if (presigned.length > 0) {
      // Guard parent directories and unlink final members before curl. The
      // list rides stdin, so argv stays O(1) in the batch size. The two execs
      // leave only the same guard-then-write TOCTOU window as tar's
      // guard-then-extract path.
      await runExec(remotePresignedGuardScript(root), 'presigned hydration guard', {
        timeoutMs: uploadTimeoutMs,
        stdin: Buffer.from(
          buildPresignedGuardInput({
            root,
            realRoot: root,
            paths: presigned.map(entry => entry.output),
          }),
          'utf8',
        ),
      })
      const config = buildCurlGetConfig(presigned)
      const command = `cd ${quoteShellArg(root)} && curl --parallel --fail --create-dirs --config -`
      await runExec(command, 'presigned hydration', {
        timeoutMs: uploadTimeoutMs,
        stdin: Buffer.from(config, 'utf8'),
      })
    }
    await applyExecBits(executable)

    // Spot-check the transfer rather than trusting the target's write (§7.3).
    const sample = [...seeded.keys()].filter(
      (_path, position, all) =>
        position === 0 || position === all.length - 1 || position === Math.floor(all.length / 2),
    )
    const sampleMirrors = sample
      .slice(0, verifySampleSize)
      .map(path => resolveUnderRoot(root, mirrorRelative(mount.key, path)))
    const observed = await readFilesBatched(sampleMirrors.map(path => ({ path })))
    for (const path of sampleMirrors) {
      const relativePath = posix.relative(mountDir, path)
      const expectedPath = `/${relativePath}`
      if (sha256(observed.get(path) as Buffer) !== seeded.get(expectedPath)?.sha256) {
        throw new SyncTargetError(`Materialized ${mount.key}:${expectedPath} does not match the branch view`)
      }
    }

    if (mount.write === 'none') await runExec(chmodReadOnlyCommand(root, mirrorDirName(mount.key)), 'read-only freeze')
    const previous = index.get(mount.key)
    if (previous && [...previous.values()].some(entry => entry.stat !== undefined)) indexDirty = true
    index.set(mount.key, seeded)
    hydrated.add(mount.key)
    // The hydration marker is written LAST, per mount, so a crash mid-acquire
    // re-hydrates only the mounts that never finished (§7.3 phase 1 step 2).
    await target.writeFile(
      resolveUnderRoot(root, HYDRATION_MARKER_FILENAME),
      Buffer.from(`${[...hydrated].sort().join('\n')}\n`),
    )
  }

  /**
   * Warm re-acquire: index check only, never a per-file probe (§7.3 phase 1
   * step 3).
   *
   * Heads carry no straggler state. A crash between a Phase-2 commit and its
   * mirror write leaves the branch ahead of the disk, and a naive index seeded
   * from heads would read the stale disk bytes back as a change and commit the
   * durable write away. The mount is therefore marked for the history-backed
   * guard until the first authoritative scan retires it, or the first exec of
   * this process takes ownership of the mirror (§7.5 line 1 across resume).
   */
  const seedIndexFromHeads = async (
    mount: SessionMount,
    persisted: ReadonlyMap<string, IndexRow> | undefined,
  ): Promise<void> => {
    const seeded = new Map<string, IndexEntry>()
    for (const entry of await session.mount(mount.key).glob('/**')) {
      if (entry.sha256 === undefined) {
        throw new InvariantError(`Branch view entry without a sha: ${entry.path}`, { mount: mount.key })
      }
      const row = persisted?.get(entry.path)
      const stat = row !== undefined && row.sha256 === entry.sha256 ? row.stat : undefined
      seeded.set(entry.path, {
        sha256: entry.sha256,
        mode: modeFromGlob(entry.mode),
        ...(stat === undefined ? {} : { stat }),
      })
    }
    index.set(mount.key, seeded)
    hydrated.add(mount.key)
    resumeGuard.set(mount.key, execEpoch)
  }

  /**
   * Writes every stat fingerprint to the persisted index. A failed write is logged
   * and leaves the index dirty, so the next reconcile retries it. A stale index
   * costs re-hashing, never a skipped change.
   */
  const persistIndex = async (): Promise<void> => {
    const rows: IndexRow[] = []
    for (const [mountKey, entries] of index) {
      for (const [path, entry] of entries) {
        if (entry.stat !== undefined) rows.push({ mountKey, path, sha256: entry.sha256, stat: entry.stat })
      }
    }
    try {
      await target.writeFile(resolveUnderRoot(root, INDEX_FILENAME), encodeIndex(rows))
      indexDirty = false
    } catch (error: unknown) {
      if (options.logger) options.logger.error(error, { event: 'index-write' })
      else console.error('TuddoFs sync index write failed', error)
    }
  }

  async function materialize(): Promise<void> {
    assertLive()
    // GNU coreutils are required: busybox lacks `--zero` and `-printf`. Fail at
    // acquire, not silently at capture (§7.3 phase 1 step 1).
    await runExec(
      probeCommand({ directUpload, cache: cacheDir !== undefined, requiredBinaries: target.requiredBinaries ?? [] }),
      'GNU coreutils probe',
    )
    const state = await runExec(hydrationManifestCommand(root, ownerId), 'workspace state probe')
    const separator = state.output.indexOf('\0')
    if (separator === -1) throw new SyncTargetError('Workspace state probe printed no index separator')
    const lines = state.output.slice(0, separator).split('\n').filter(Boolean)
    const stampPresent = lines.includes(STAMP_FILENAME)
    const alreadyHydrated = new Set(lines.filter(line => line !== STAMP_FILENAME))
    const persisted = state.output.slice(separator + 1)
    const rows = parseIndex(persisted)
    if (persisted !== '' && rows === undefined) indexDirty = true
    const persistedRows = new Map<string, Map<string, IndexRow>>()
    for (const row of rows ?? []) {
      const byPath = persistedRows.get(row.mountKey) ?? new Map<string, IndexRow>()
      byPath.set(row.path, row)
      persistedRows.set(row.mountKey, byPath)
    }

    await refreshMountTable()
    let cold = false
    for (const mount of table) {
      if (mount.virtual) continue
      if (stampPresent && alreadyHydrated.has(mount.key)) {
        hydrated.add(mount.key)
        await seedIndexFromHeads(mount, persistedRows.get(mount.key))
        continue
      }
      cold = true
      await hydrate(mount)
    }
    // A missing stamp means the workspace contract is broken, so every mount was
    // re-hydrated above and the watermark restarts from the end of acquire. The
    // watermark keeps its granularity margin here even though it makes the first
    // scan re-hash the hydrated files: see stampCommand for why an
    // acquire-tick watermark loses the writes that follow it.
    if (cold || !stampPresent) await runExec(stampCommand(root), 'stamp initialization')
    startWatching()
  }

  const settleMirrorWrites = async (): Promise<void> => {
    while (pendingMirrorWrites.size > 0) await Promise.all([...pendingMirrorWrites].map(pending => pending.promise))
  }

  /**
   * An exec is about to run against the mirror, or the host has just run one.
   * That closes the straggler window on every Phase-2 write already on the
   * wire: from here, disk content equal to a path's pre-write bytes is the
   * exec reverting the file, and re-materializing over it would discard the
   * agent's work, commit nothing and fire no event (§7.3 phase 4).
   *
   * Mirror writes still in flight keep their guard. `exec` settles them first,
   * so this only concerns `captureAfterExec`, where the host ran its own
   * command and nothing orders it against a write the engine has not finished.
   *
   * The residual case, named because it is a deliberate trade and not an
   * oversight: a mirror write that RESOLVED while silently dropping its bytes,
   * followed by an exec, is captured as an exec change and the branch head goes
   * back one version. Ranked against the alternative it is the cheap failure.
   * It needs a target whose `writeFile` lies — a kill rejects the write and
   * marks the path dirty, a crash goes through the resume guard — and its
   * outcome is a `capture` commit with an `onCapture` event, so the superseded
   * bytes stay in history and are recoverable. Guarding instead would delete
   * the exec's output from disk and from the branch, with no commit and no
   * event: silent and permanent.
   */
  const noteExec = (): void => {
    execEpoch += 1
    for (const pending of pendingMirrorWrites) {
      const entry = index.get(pending.mountKey)?.get(pending.path)
      if (entry?.unconfirmed) entry.writeEpoch = execEpoch
    }
  }

  /** True while the in-memory straggler guard still covers this Phase-2 write. */
  const guarded = (entry: IndexEntry): boolean => entry.unconfirmed === true && entry.writeEpoch === execEpoch

  const restageDirty = async (): Promise<void> => {
    const requests: MaterializeRequest[] = []
    for (const [mountKey, entries] of index) {
      for (const [path, entry] of entries) {
        if (entry.dirty) requests.push({ mountKey, path })
      }
    }
    await materializeRequests(requests)
  }
  const pathDelta = async (
    parent: string,
    commitSha: string,
    path: string,
    lineage: LineageCache,
  ): Promise<DiffRecord | undefined> => {
    const pair = `${parent}..${commitSha}`
    let delta = lineage.deltas.get(pair)
    if (!delta) {
      delta = new Map((await session.diff(parent, commitSha)).map(record => [record.path, record]))
      lineage.deltas.set(pair, delta)
    }
    return delta.get(path)
  }

  /** Every commit that changed `path`, newest first, memoized for the cycle. */
  const pathHistory = async (
    mountKey: string,
    path: string,
    lineage: LineageCache,
  ): Promise<readonly HistoryRecord[]> => {
    const key = `${mountKey}\0${path}`
    let records = lineage.history.get(key)
    if (!records) {
      records = await session.mount(mountKey).history(path)
      lineage.history.set(key, records)
    }
    return records
  }

  /**
   * Did `path` ever hold `sha` anywhere in this ref's lineage? Rebuilt from
   * durable history for a warm-acquired mount, whose in-memory guard died with
   * the previous process.
   *
   * Known content on disk means the mirror is stale-but-known — one lost write
   * or ten — and the durable head wins. Unknown content is work an exec did
   * before the crash and reconcile must commit it (§7.5 lines 1 and 2). The
   * newest write's parent alone is not enough: consecutive lost mirror writes
   * leave the disk further back than that, and the branch head is then
   * committed away.
   *
   * A parentless commit is the genesis import, whose tree is empty; the `after`
   * side of any deeper commit reappears as the `before` side of the next one
   * that touched the path, so walking the parented steps covers the whole
   * chain. Cost is one history query plus at most one diff per commit that
   * touched the path, for divergent paths only, once per resume — never per
   * file and never on the write path. The walk short-circuits on the first
   * match, which is the newest commit in the common single-lost-write case.
   */
  const heldInLineage = async (
    mountKey: string,
    path: string,
    sha: string,
    lineage: LineageCache,
  ): Promise<boolean> => {
    for (const record of await pathHistory(mountKey, path, lineage)) {
      const parent = record.parentShas[0]
      if (parent === undefined) continue
      const delta = await pathDelta(parent, record.commitSha, path, lineage)
      if (delta?.beforeSha === sha || delta?.afterSha === sha) return true
    }
    return false
  }

  /**
   * Is the newest durable commit for `path` a Phase-2 write that CREATED it?
   * Then the mirror should hold the file and its absence is a lost write, not a
   * delete. A newest `capture` proves the opposite: those bytes were READ off
   * the mirror, so they were on disk by construction and absence is a removal.
   */
  const createdByNewestWrite = async (mountKey: string, path: string, lineage: LineageCache): Promise<boolean> => {
    const [newest] = await pathHistory(mountKey, path, lineage)
    if (!newest || newest.op !== 'write') return false
    const parent = newest.parentShas[0]
    if (parent === undefined) return true
    return ((await pathDelta(parent, newest.commitSha, path, lineage))?.beforeSha ?? null) === null
  }

  /**
   * Move one large changed file from the target into object storage without it
   * passing through this process (§8.2, §8.3).
   *
   * The claimed sha is what the scan reported and nothing has bound it to
   * anything yet. `promote` is what does: with an enforcing store the PUT
   * itself refuses any body whose digest differs, and without one the object
   * lands in quarantine and is re-hashed server-side before it is allowed near
   * a CAS key. What comes back is the STORE's view — sha and length both — so a
   * target that lied about either cannot reach the tree.
   *
   * Nothing here is caught. The capture loop turns a failed upload into a
   * per-path `skip('error')` and holds the stamp back, so the next cycle lists
   * the same file again; a full reconcile reports it as a `SyncCaptureError`.
   * The only thing the failure path owes is the quarantine object, and
   * `discard` is what settles it.
   */
  const uploadCaptured = async (
    mountKey: string,
    path: string,
    mirror: string,
    claimedSha: string,
    claimedSize: bigint,
  ): Promise<{ sha256: string; sizeBytes: bigint }> => {
    const uploadSlot = await session.mount(mountKey).beginCaptureUpload({
      sha256: claimedSha,
      sizeBytes: claimedSize,
      ...(uploadTtlSeconds === undefined ? {} : { ttlSeconds: uploadTtlSeconds }),
    })
    try {
      if (uploadSlot.request) {
        await runExec(
          uploadCommand(root, { path: mirror, url: uploadSlot.request.url, headers: uploadSlot.request.headers }),
          `large blob upload of ${mountKey}:${path}`,
          { timeoutMs: uploadTimeoutMs },
        )
      }
      return await uploadSlot.promote()
    } catch (error) {
      // Best effort, and never allowed to mask the real failure: an undiscarded
      // quarantine object is an orphan GC sweeps, while a swallowed upload
      // error would be a silent capture loss.
      await uploadSlot.discard().catch(discardError => {
        if (options.logger) options.logger.error(discardError, { mount: mountKey, path, operation: 'upload-discard' })
        else console.error('TuddoFs capture upload discard failed', discardError, { mount: mountKey, path })
      })
      throw error
    }
  }

  /** Non-ignored index paths per mount: the denominator of the mass-delete guard. */
  function trackedCounts(): Map<string, number> {
    const ignored = ignoreMatcher(ignore)
    const counts = new Map<string, number>()
    for (const [mountKey, entries] of index) {
      let count = 0
      for (const path of entries.keys()) if (!ignored(path)) count += 1
      counts.set(mountKey, count)
    }
    return counts
  }

  /**
   * Phases 3 and 4 share one listing-and-commit body. `full` drops the `-newer`
   * cut and enables deletes; §7.4 forbids deleting from an incremental listing,
   * where an unmodified file simply does not appear. A file the cycle cannot
   * read, or whose bytes are still moving, is reported through `onSkipped` and
   * holds the stamp back, so the next cycle sees it again.
   *
   * Resolves true when the cycle left something for the next one, false when it
   * committed everything it saw.
   */
  async function capture(full: boolean, allowMassDelete: boolean): Promise<boolean> {
    capturingMount = undefined
    if (mirrorDirs.size === 0) return false
    // The guard weighs a full scan's deletes against the index as this cycle began.
    const tracked = full ? trackedCounts() : new Map<string, number>()
    const listed = parseListOutput(
      (
        await runExec(
          listCommand({
            root,
            mirrorDirs: [...mirrorDirs.keys()].sort(),
            changedSince: full ? 'all' : (watermarkMs ?? 'stamp'),
            ignore,
          }),
          'capture list',
        )
      ).output,
      mirrorDirs,
    )
    if (listed.owner !== ownerId) throw fence()
    if (listed.records.length > maxFiles) {
      throw new SyncLimitError('limits.maxFiles', `${listed.records.length} entries in one listing, limit ${maxFiles}`)
    }

    const listedByMount = new Map<string, Map<string, ListRecord>>()
    for (const record of listed.records) {
      let byPath = listedByMount.get(record.mountKey)
      if (!byPath) {
        byPath = new Map<string, ListRecord>()
        listedByMount.set(record.mountKey, byPath)
      }
      byPath.set(record.path, record)
    }

    // Only files whose fingerprint moved are hashed. A file the index already
    // holds with the same fingerprint is the same bytes by construction.
    const toHash = listed.records.filter(
      record =>
        record.kind === 'file' &&
        record.sizeBytes <= maxFileBytes &&
        index.get(record.mountKey)?.get(record.path)?.stat !== record.stat,
    )
    const hashed = new Map<string, Map<string, string>>()
    if (toHash.length > 0) {
      const scanned = parseScanRecords(
        (
          await runExec(hashCommand(root), 'capture hash', {
            stdin: pathListInput(
              root,
              toHash.map(record => record.relative),
            ),
            timeoutMs: uploadTimeoutMs,
          })
        ).output,
        mirrorDirs,
      )
      for (const record of scanned) {
        let byPath = hashed.get(record.mountKey)
        if (!byPath) {
          byPath = new Map<string, string>()
          hashed.set(record.mountKey, byPath)
        }
        byPath.set(record.path, record.sha256)
      }
    }

    const skipped = new Map<string, Map<SkipReason, SkipGroup>>()
    const skip = (mountKey: string, reason: SkipReason, path: string, error?: Error): void => {
      let byReason = skipped.get(mountKey)
      if (!byReason) {
        byReason = new Map<SkipReason, SkipGroup>()
        skipped.set(mountKey, byReason)
      }
      let group = byReason.get(reason)
      if (!group) {
        group = { paths: new Set<string>() }
        byReason.set(reason, group)
      }
      group.paths.add(path)
      if (error !== undefined && group.error === undefined) group.error = error
    }
    const failures: { readonly label: string; readonly error: Error }[] = []
    let incomplete = false
    const fail = (mountKey: string, path: string, error: Error): void => {
      skip(mountKey, 'error', path, error)
      incomplete = true
      failures.push({ label: `${mountKey}:${path}`, error })
    }
    for (const invalid of listed.invalid) skip(invalid.mountKey, 'invalid-path', invalid.raw)

    const lineage: LineageCache = { history: new Map(), deltas: new Map() }

    /**
     * Read a chunk of changed files. One unreadable file must not hold back its
     * chunk-mates, so a failed batch is re-read file by file and the failing
     * ones are reported.
     */
    const fetchChunk = async (
      mountKey: string,
      chunk: readonly ChangedFile[],
    ): Promise<ReadonlyMap<string, Buffer>> => {
      try {
        return await readFilesBatched(chunk.map(file => ({ path: file.mirror, claimedSize: file.sizeBytes })))
      } catch (error: unknown) {
        if (isMountWideError(error)) throw error
        const fetched = new Map<string, Buffer>()
        for (const file of chunk) {
          try {
            const single = await readFilesBatched([{ path: file.mirror, claimedSize: file.sizeBytes }])
            for (const [mirror, bytes] of single) fetched.set(mirror, bytes)
          } catch (singleError: unknown) {
            if (isMountWideError(singleError)) throw singleError
            skip(mountKey, 'unreadable', file.path, asError(singleError))
            incomplete = true
          }
        }
        return fetched
      }
    }

    /**
     * Commit one batch. A rejected batch is retried item by item so one bad path
     * cannot hold back the others: a kernel commit is atomic per call, so a
     * single failing item is named by itself.
     */
    const commit = async (mountKey: string, staged: readonly Staged[], deletes: readonly string[]): Promise<void> => {
      if (staged.length === 0 && deletes.length === 0) return
      let result: CaptureResult
      try {
        result = await session.mount(mountKey).capture({ writes: staged.map(item => item.write), deletes })
      } catch (error: unknown) {
        if (isMountWideError(error)) throw error
        if (staged.length + deletes.length > 1) {
          for (const item of staged) await commit(mountKey, [item], [])
          for (const path of deletes) await commit(mountKey, [], [path])
          return
        }
        const single = staged[0]?.path ?? deletes[0]
        if (single !== undefined) fail(mountKey, single, asError(error))
        return
      }
      const entries = entriesFor(mountKey)
      const written = new Set(staged.map(item => item.path))
      for (const path of result.changedPaths) {
        if (!written.has(path)) setEntry(entries, path)
      }
      for (const item of staged) {
        setEntry(entries, item.path, {
          sha256: item.sha256,
          mode: item.mode,
          ...(item.stat === undefined ? {} : { stat: item.stat }),
        })
      }
      for (const path of deletes) setEntry(entries, path)
      if (result.created) {
        emit('onCapture', () =>
          events.onCapture?.({ mountKey, commitSha: result.commitSha, paths: result.changedPaths }),
        )
      }
    }

    for (const mount of table) {
      if (mount.virtual) continue
      const mountKey = mount.key
      capturingMount = mountKey
      const entries = entriesFor(mountKey)
      const listedHere = listedByMount.get(mountKey) ?? new Map<string, ListRecord>()
      const resuming = resumeGuard.get(mountKey) === execEpoch
      const changed: ChangedFile[] = []
      const restage: string[] = []
      for (const [path, record] of listedHere) {
        if (record.kind === 'symlink') {
          skip(mountKey, 'symlink', path)
          continue
        }
        if (record.sizeBytes > maxFileBytes) {
          skip(mountKey, 'too-large', path)
          continue
        }
        const entry = entries.get(path)
        if (entry?.stat === record.stat) continue
        const observedSha = hashed.get(mountKey)?.get(path)
        if (observedSha === undefined) {
          skip(mountKey, 'unreadable', path)
          incomplete = true
          continue
        }
        const file: ChangedFile = {
          path,
          mirror: mirrorPath(mountKey, path),
          sha256: observedSha,
          sizeBytes: record.sizeBytes,
          mode: record.mode,
          trustedStat: record.ctimeMs < listed.nowMs - STAMP_GRANULARITY_MARGIN_MS ? record.stat : undefined,
        }
        if (entry?.sha256 === observedSha) {
          if (modeOf(entry) === record.mode) {
            // Same bytes and mode as the branch: nothing to commit. The scan retires any
            // window still open on this path, and the fingerprint is remembered only when
            // the listing proves it trustworthy.
            delete entry.unconfirmed
            delete entry.previousSha256
            delete entry.writeEpoch
            if (entry.stat !== file.trustedStat) indexDirty = true
            if (file.trustedStat === undefined) delete entry.stat
            else entry.stat = file.trustedStat
          } else {
            // Same bytes under another mode: restaging would discard the mode change, so
            // it is committed as a change.
            changed.push(file)
          }
          continue
        }
        if (entry === undefined) changed.push(file)
        // Straggler guard: disk still holds the sha this path had BEFORE the
        // last Phase-2 write, and no exec has run since that write, so nothing
        // on the target could have put those bytes back — the mirror write
        // never landed. Committing it would revert the agent's own tool write.
        // Once an exec HAS run, the same bytes are that exec's revert and the
        // capture below is what preserves them (§7.3 phase 4).
        else if (guarded(entry) && entry.previousSha256 === observedSha) restage.push(path)
        else if (resuming && !entry.unconfirmed && (await heldInLineage(mountKey, path, observedSha, lineage))) {
          // Warm re-acquire: content the path held anywhere in its durable
          // lineage is a stale mirror, however many writes were lost, and the
          // head wins. Content from nowhere in the lineage is uncaptured exec
          // work from before the crash and is committed.
          restage.push(path)
        } else changed.push(file)
      }

      const deletes: string[] = []
      if (full) {
        const ignored = ignoreMatcher(ignore)
        for (const [path, entry] of entries) {
          if (listedHere.has(path) || ignored(path)) continue
          // Same guard, for a path the branch view never had: no scan has seen
          // the mirror write and no exec has run since it, so the file is
          // absent because the write was lost, not because anything deleted it.
          if (guarded(entry)) restage.push(path)
          else if (resuming && !entry.unconfirmed && (await createdByNewestWrite(mountKey, path, lineage))) {
            restage.push(path)
          } else deletes.push(path)
        }
      }

      // The read-only verdict comes first: a frozen mirror rejects the restage
      // write, and nothing on it can be a straggler anyway — Phase 2 refuses a
      // read-only mount before it commits (§5, §7.3 phase 3 step 5).
      if (mount.write === 'none') {
        const refused = [...changed.map(file => file.path), ...deletes]
        for (const path of refused) skip(mountKey, 'read-only', path)
        // Paths the branch has are restored to its content. Paths the agent created
        // there are reported and left alone.
        const restore = refused.filter(path => entries.has(path))
        if (restore.length > 0) {
          await runExec(chmodWritableCommand(root, mirrorDirName(mountKey)), 'read-only unfreeze')
          try {
            await materializeRequests(restore.map(path => ({ mountKey, path })))
          } finally {
            await runExec(chmodReadOnlyCommand(root, mirrorDirName(mountKey)), 'read-only freeze')
          }
        }
        continue
      }

      // Mass-delete guard: a full scan that would drop most of what the index tracks
      // reads like a wiped or unmounted workspace, not deliberate deletes. The withheld
      // paths keep their index entries, and the rest of the commit goes through.
      if (
        deletes.length > 0 &&
        massDelete !== false &&
        !allowMassDelete &&
        deletes.length >= massDelete.minFiles &&
        deletes.length > massDelete.fraction * (tracked.get(mountKey) ?? 0)
      ) {
        for (const path of deletes) skip(mountKey, 'mass-delete', path)
        deletes.length = 0
      }
      await materializeRequests(restage.map(path => ({ mountKey, path })))
      if (changed.length === 0 && deletes.length === 0) continue

      // Small files come back through the server and the kernel re-hashes them;
      // the target-reported sha is a diff prefilter only (§7.3 step 4, §7.4).
      // Large ones never touch server memory: they go target → store against a
      // presigned PUT, and the store or a server-side re-hash is what binds the
      // claimed sha to the bytes that landed (§8.2).
      const isLarge = (file: ChangedFile): boolean => directUpload && file.sizeBytes >= thresholdBytes
      const large = changed.filter(isLarge)
      const small = changed.filter(file => !isLarge(file))
      const uploaded = (
        await mapLimit(large, UPLOAD_CONCURRENCY, async (file): Promise<Staged | undefined> => {
          try {
            const stored = await uploadCaptured(mountKey, file.path, file.mirror, file.sha256, BigInt(file.sizeBytes))
            return {
              write: { path: file.path, sha256: stored.sha256, sizeBytes: stored.sizeBytes, mode: file.mode },
              path: file.path,
              sha256: stored.sha256,
              mode: file.mode,
              stat: stored.sha256 === file.sha256 ? file.trustedStat : undefined,
            }
          } catch (error: unknown) {
            if (isMountWideError(error)) throw error
            fail(mountKey, file.path, asError(error))
            return undefined
          }
        })
      ).filter((item): item is Staged => item !== undefined)

      try {
        for (const chunk of chunkBySize(small, file => file.sizeBytes)) {
          const fetched = await fetchChunk(mountKey, chunk)
          const ready: Staged[] = []
          for (const file of chunk) {
            const bytes = fetched.get(file.mirror)
            if (bytes === undefined) continue
            const actual = sha256(bytes)
            // The bytes differ from what the listing hashed, so a writer is still active. An
            // incremental cycle defers the file to the next one. A full cycle commits what it
            // read, which is what is on disk now.
            if (!full && actual !== file.sha256) {
              skip(mountKey, 'in-flux', file.path)
              incomplete = true
              continue
            }
            ready.push({
              write: { path: file.path, bytes, mode: file.mode },
              path: file.path,
              sha256: actual,
              mode: file.mode,
              stat: actual === file.sha256 ? file.trustedStat : undefined,
            })
          }
          await commit(mountKey, ready, [])
        }
      } finally {
        // Blobs already promoted into the store are committed even when the chunk walk
        // aborted, so they are referenced rather than left for GC to sweep.
        if (uploaded.length > 0 || deletes.length > 0) await commit(mountKey, uploaded, deletes)
      }
    }
    capturingMount = undefined

    // The first authoritative scan has now classified every divergence with the
    // durable history behind it; from here the in-memory guard is complete.
    if (full) resumeGuard.clear()

    for (const mount of table) {
      if (mount.virtual) continue
      const previous = reported.get(mount.key) ?? new Map<string, SkipReason>()
      const updated = full ? new Map<string, SkipReason>() : new Map(previous)
      for (const [reason, group] of skipped.get(mount.key) ?? new Map<SkipReason, SkipGroup>()) {
        const fresh = [...group.paths].filter(path => previous.get(path) !== reason).sort()
        if (fresh.length > 0) {
          emit('onSkipped', () =>
            events.onSkipped?.({
              mountKey: mount.key,
              paths: fresh,
              reason,
              ...(group.error === undefined ? {} : { error: group.error }),
            }),
          )
        }
        for (const path of group.paths) updated.set(path, reason)
      }
      reported.set(mount.key, updated)
    }

    // Files written during the scan re-appear next cycle; sha-diffing makes the
    // re-capture a no-op (§7.3 phase 3 step 6). A file the cycle could not read or
    // classify holds the watermark back, so the next cycle lists it again.
    if (!incomplete) watermarkMs = listed.nowMs - STAMP_GRANULARITY_MARGIN_MS
    const [firstFailure] = failures
    if (full && firstFailure !== undefined) {
      throw new SyncCaptureError(
        failures.map(failure => failure.label),
        firstFailure.error,
      )
    }
    return incomplete
  }

  const settle = async (): Promise<void> => {
    for (;;) {
      await settleMirrorWrites()
      await slot.settle()
      if (pendingMirrorWrites.size === 0) return
    }
  }

  return {
    root,
    materialize,
    mirrorPath,

    async write(mountKey, rawPath, bytes, writeOptions) {
      assertLive()
      const path = validatePath(rawPath, { mount: mountKey })
      // Rejects virtual mounts before anything is committed (§6.1).
      const mirror = mirrorPath(mountKey, path)
      const result = await session.mount(mountKey).write(path, bytes, writeOptions)
      const entries = entriesFor(mountKey)
      const previous = entries.get(path)
      // The guard compares disk against the last sha a scan CONFIRMED, not
      // against the sha of the previous write. Two writes before the first
      // confirming scan leave the mirror on the older bytes, and forgetting
      // them here would read those bytes back as an agent change. The epoch
      // stamped alongside it is the guard's other bound: it expires the moment
      // an exec runs, because from then on those bytes could be the exec's.
      const confirmed = previous?.unconfirmed === true ? previous.previousSha256 : previous?.sha256
      const mode = modeOf(previous)
      setEntry(entries, path, {
        sha256: result.sha256,
        mode,
        unconfirmed: true,
        writeEpoch: execEpoch,
        ...(confirmed === undefined ? {} : { previousSha256: confirmed }),
      })
      const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
      // Chained per path: overlapping truncate-then-write calls on one file
      // interleave into bytes neither write produced, which the next scan
      // would commit over the agent's own write.
      const mirrored = (mirrorTails.get(mirror) ?? Promise.resolve()).then(async () => {
        try {
          await target.mkdir(posix.dirname(mirror))
          await target.writeFile(mirror, payload)
          if (mode === 0o755) await applyExecBits([mirror])
        } catch {
          // Not catch-and-continue: §7.3 phase 2 prescribes marking the path
          // dirty so the next touch re-materializes it. The commit is durable
          // either way, which is the whole point of committing first.
          const entry = entriesFor(mountKey).get(path)
          if (entry) entry.dirty = true
        }
      })
      mirrorTails.set(mirror, mirrored)
      const pending: PendingMirrorWrite = { mountKey, path, promise: mirrored }
      pendingMirrorWrites.add(pending)
      void mirrored.finally(() => {
        pendingMirrorWrites.delete(pending)
        if (mirrorTails.get(mirror) === mirrored) mirrorTails.delete(mirror)
      })
      return result
    },

    async exec(cmd, execOptions) {
      assertLive()
      await settleMirrorWrites()
      await restageDirty()
      noteExec()
      const result = await target.exec(cmd, execOptions)
      slot.trigger()
      return result
    },

    captureAfterExec() {
      if (fenced || closed) return
      noteExec()
      slot.trigger()
    },

    async reconcile(options?: { readonly allowMassDelete?: boolean }) {
      assertLive()
      await slot.exclusive(async () => {
        await settleMirrorWrites()
        await restageDirty()
        await refreshMountTable()
        await capture(true, options?.allowMassDelete === true)
        if (indexDirty && !fenced && !closed) await persistIndex()
      })
    },

    settle,

    async close() {
      closed = true
      slot.dispose()
      stopWatching()
      await settle()
    },
  }
}
