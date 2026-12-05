/**
 * Pure mirror-path, shell-quoting, and scan-parsing rules for the sync engine.
 *
 * Spec: architecture §7.3 (four phases), §7.4 (gotchas), §6.1 (virtual mounts
 * are rejected in mirror-path mapping), §4.3 (kernel path contract), §15.1
 * (mirror-root naming; the `:` encoding is pinned by these tests).
 *
 * Invariants enforced here:
 * - Everything interpolated into an exec line is single-quoted (§7.4).
 * - A path that does not resolve strictly under `<root>` is refused before any
 *   destructive exec is emitted (§7.4 root guard).
 * - The capture scan is two execs against the target. `listCommand` lists every
 *   file and symlink with a stat fingerprint (ctime-bounded when incremental,
 *   pruned by ignore rules). The engine then runs `hashCommand` only on the
 *   paths whose fingerprint changed, so hashing cost tracks the change set, not
 *   the workspace size.
 * - Target-reported records are untrusted input: a record that escapes its
 *   mount directory or is malformed is rejected rather than dropped, so a broken
 *   scan surfaces as an error instead of an empty diff (§7.2, §7.3 step 2). A
 *   path the kernel contract cannot represent is returned as `invalid`, so the
 *   caller can report it by name.
 *
 * Paths are POSIX. The local-directory target (§7.1) is a POSIX-host target;
 * the `:` encoding exists so a future Windows target can host the same mirror
 * layout, not so this module can parse Windows paths.
 */
import posix from 'node:path/posix'
import { InvalidMountKeyError, InvalidPathError, validateMountKey, validatePath } from '../validation.js'

/** Ctime watermark for the incremental capture scan (§7.3). */
export const STAMP_FILENAME = '.tuddofs-stamp'
/** Engine-owned state directory; it sits beside the mount mirrors, never inside one. */
export const STATE_DIRNAME = '.tuddofs'
/** Owner of the mirror; its contents lead every list so the engine learns it in the same exec. */
export const OWNER_FILENAME = `${STATE_DIRNAME}/owner`
/** Basename globs pruned from every capture scan unless the caller overrides them. */
export const DEFAULT_IGNORE: readonly string[] = ['.git', 'node_modules', '__pycache__', '.venv']
/** Per-mount hydration marker, written LAST so a crash mid-acquire re-hydrates only what never finished. */
export const HYDRATION_MARKER_FILENAME = `${STATE_DIRNAME}/hydrated`
/** Persisted stat index: one fingerprint per file, read back on warm acquire so an unchanged workspace is not re-hashed. */
export const INDEX_FILENAME = `${STATE_DIRNAME}/index`

/** One persisted index row: the stat fingerprint last seen for `path` while its bytes hashed to `sha256`. */
export interface IndexRow {
  readonly mountKey: string
  readonly path: string
  readonly sha256: string
  readonly stat: string
}

const INDEX_HEADER = 'tuddofs-index 1'
const INDEX_SHA = /^[0-9a-f]{64}$/

/**
 * Encodes the persisted index as UTF-8: the header record, then four NUL-terminated
 * fields per row (mount key, path, sha256, stat). NUL cannot occur in any field, so
 * the framing is unambiguous for any path.
 */
export function encodeIndex(rows: readonly IndexRow[]): Buffer {
  const fields = [INDEX_HEADER]
  for (const row of rows) fields.push(row.mountKey, row.path, row.sha256, row.stat)
  return Buffer.from(`${fields.join('\0')}\0`, 'utf8')
}

/**
 * Parses an index written by {@link encodeIndex}. Returns undefined for anything
 * else: a missing or unknown header, a field count that is not a whole number of
 * rows, or a sha that is not 64 lowercase hex. Callers treat undefined as no index.
 */
export function parseIndex(text: string): readonly IndexRow[] | undefined {
  const fields = text.split('\0')
  if (fields.pop() !== '' || fields[0] !== INDEX_HEADER || (fields.length - 1) % 4 !== 0) return undefined
  const rows: IndexRow[] = []
  for (let i = 1; i < fields.length; i += 4) {
    const sha256 = fields[i + 2]
    if (!INDEX_SHA.test(sha256)) return undefined
    rows.push({ mountKey: fields[i], path: fields[i + 1], sha256, stat: fields[i + 3] })
  }
  return rows
}

/** A single `sha256sum --zero` record resolved back to its mount and kernel path. */
export interface ScanRecord {
  readonly mountKey: string
  readonly path: string
  readonly sha256: string
}

/** Inputs for the listing exec that opens every capture (§7.3 phase 3 step 1, phase 4 full scan). */
export interface ListCommandInput {
  readonly root: string
  readonly mirrorDirs: readonly string[]
  /**
   * Time cut on ctime. `'all'` lists everything; `'stamp'` lists entries newer than the
   * stamp file; a number lists entries newer than that target-clock epoch in milliseconds.
   */
  readonly changedSince: 'all' | 'stamp' | number
  /** Basename glob patterns pruned anywhere in the tree. */
  readonly ignore: readonly string[]
}

/** One listed file or symlink, resolved back to its mount and kernel path. */
export interface ListRecord {
  readonly mountKey: string
  /** Kernel path, e.g. '/src/a.ts'. */
  readonly path: string
  /** Path relative to root exactly as find printed it, e.g. 'project%3Anotes/src/a.ts'. */
  readonly relative: string
  readonly kind: 'file' | 'symlink'
  readonly sizeBytes: number
  /** `${size}:${mtime}:${ctime}:${inode}` — opaque equality fingerprint; changes whenever content could have. */
  readonly stat: string
  /** ctime in epoch milliseconds (floor), for the racy-clean check. */
  readonly ctimeMs: number
  /** Normalised like git: 0o755 when the owner-execute bit is set, else 0o644. */
  readonly mode: 0o644 | 0o755
}

/** Result of one listing exec. */
export interface ListResult {
  /** Contents of the owner file ('' when absent). */
  readonly owner: string
  /** The target's clock when the listing ran, in epoch milliseconds (floored): the only clock stamp arithmetic uses. */
  readonly nowMs: number
  readonly records: readonly ListRecord[]
  /** Entries under a known mount directory whose name the kernel path contract rejects; `raw` is the path as find printed it. */
  readonly invalid: readonly { readonly mountKey: string; readonly raw: string }[]
}

/** Inputs for the §8.2 target-direct upload exec. */
export interface UploadCommandInput {
  /** Mirror path of the file, absolute or relative to the root; re-checked either way. */
  readonly path: string
  /** Presigned PUT URL, quoted by {@link uploadCommand} because it contains `&`. */
  readonly url: string
  /** Headers the presign signed; sent verbatim or the signature does not match. */
  readonly headers: Readonly<Record<string, string>>
}

const COLON_ENCODING = '%3A'
const HEX_SHA256 = /^[0-9a-f]{64}$/u
const OWNER_ID = /^[0-9a-f-]{36}$/u
const DECIMAL_INTEGER = /^(?:0|[1-9][0-9]*)$/u
const OCTAL_MODE = /^[0-7]+$/u
const TIME_FIELD = /^-?[0-9]+(?:\.[0-9]+)?$/u
const REQUIRED_BINARY_NAME = /^[A-Za-z0-9._+-]+$/u
const IGNORE_PATTERN = /^[A-Za-z0-9._*?-]+$/u
const REPLACEMENT_CHARACTER = '\uFFFD'
const OWNER_EXECUTE = 0o100
const LIST_FIELDS_PER_RECORD = 7

/**
 * How far behind the scan start the stamp is set. Filesystem timestamps come
 * from a coarse clock, so an exact stamp can be newer than a write that follows
 * it; §7.4 demands that under-capture be impossible and accepts over-capture as
 * a sha no-op. One second covers every filesystem granularity in practice.
 */
export const STAMP_GRANULARITY_MARGIN_MS = 1_000

/**
 * Mirror directory for a mount key. `:` is legal in a mount key (§4.4) and
 * illegal in a Windows filename, so it is encoded deterministically; `%` cannot
 * appear in a mount key, which keeps the encoding reversible (§7.4, §15.1).
 */
export function mirrorDirName(mountKey: string): string {
  return validateMountKey(mountKey).replaceAll(':', COLON_ENCODING)
}

/**
 * Reverse of {@link mirrorDirName}. Any `%` that is not exactly `%3A` means the
 * directory was not created by this engine, so the name is refused rather than
 * repaired.
 */
export function mountKeyForMirrorDir(dirName: string): string {
  const decoded = dirName.replaceAll(COLON_ENCODING, ':')
  if (decoded.includes('%')) throw new InvalidMountKeyError(dirName)
  return validateMountKey(decoded)
}

/**
 * Single-quote a value for a POSIX shell. Presigned URLs contain `&`, agent
 * filenames contain quotes and newlines, and both reach exec lines (§7.4).
 */
export function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * Resolve `candidate` (absolute, or relative to `root`) and refuse anything that
 * does not land strictly below `root`. This is the guard that survives whatever
 * quoting bug slips through (§7.4).
 */
export function resolveUnderRoot(root: string, candidate: string): string {
  const base = posix.resolve(root)
  const resolved = posix.resolve(base, candidate)
  if (resolved === base || !resolved.startsWith(`${base}/`)) {
    throw new InvalidPathError(candidate, `must resolve strictly under the workspace root ${base}`)
  }
  return resolved
}

/**
 * GNU coreutils probe run at acquire so capture cannot fail silently later
 * (§7.3 phase 1 step 1).
 *
 * `directUpload` adds `curl`, the binary the §8.2 path cannot work without: a
 * target missing it would capture happily until the first large file, then fail
 * mid-turn — which is exactly the silence this probe exists to prevent.
 *
 * Target implementations may add their own acquire-time requirements through
 * `requiredBinaries`; each is checked with `--version` beside the engine's
 * checks (§Design 6 of the sync batching spec).
 */
export function probeCommand(
  options: { directUpload?: boolean; cache?: boolean; requiredBinaries?: readonly string[] } = {},
): string {
  const checks = ['sha256sum --version', 'find --version', 'xargs --version', 'date --version', 'touch --version']
  if (options.directUpload) checks.push('curl --version')
  if (options.cache) checks.push('cp --version')
  for (const binary of new Set(options.requiredBinaries ?? [])) {
    if (typeof binary !== 'string' || !REQUIRED_BINARY_NAME.test(binary)) {
      throw new InvalidPathError(binary, 'required binary name must match /^[A-Za-z0-9._+-]+$/')
    }
    const check = `${binary} --version`
    if (!checks.includes(check)) checks.push(check)
  }
  return checks.join(' && ')
}

/**
 * Read-only mounts are frozen on disk after materialize (§7.3 phase 1 step 2).
 * The root guard runs before the destructive exec is even built (§7.4).
 */
export function chmodReadOnlyCommand(root: string, mirrorDir: string): string {
  return `chmod -R a-w ${quoteShellArg(resolveUnderRoot(root, mirrorDir))}`
}

/**
 * Unfreeze a read-only mirror before re-hydrating it; the same root guard runs
 * first, because this is destructive to whatever it points at (§7.4).
 *
 * `a-w,u+w` is the exact inverse of {@link chmodReadOnlyCommand} over the two
 * states the mirror is allowed to be in: frozen (no write bit anywhere) and
 * writable (owner only). A bare `u+w` would not undo `a-w`, and a bare `a+w`
 * would hand write access to group and other, which the engine never granted
 * — the mirror is engine-owned and the agent runs as its owner.
 */
export function chmodWritableCommand(root: string, mirrorDir: string): string {
  return `chmod -R a-w,u+w ${quoteShellArg(resolveUnderRoot(root, mirrorDir))}`
}

/**
 * Create the engine state directory, claim the workspace for `ownerId`, and report
 * the acquire state in one exec: the stamp filename if the stamp exists, then one
 * hydrated mount key per line. Mount keys cannot contain a newline (§4.4), so the
 * framing is safe.
 *
 * The owner write rides in this exec, so a warm acquire touches no file through
 * the target's file verbs. This is the warm/cold decision (§7.3 phase 1 step 3)
 * in one round trip, not one per file.
 */
export function hydrationManifestCommand(root: string, ownerId: string): string {
  if (!OWNER_ID.test(ownerId)) throw new InvalidPathError(ownerId, 'owner id must be a lowercase UUID')
  const quotedRoot = quoteShellArg(root)
  return (
    `mkdir -p ${quoteShellArg(`${root}/${STATE_DIRNAME}`)} && ` +
    `printf '%s' ${quoteShellArg(ownerId)} > ${quoteShellArg(resolveUnderRoot(root, OWNER_FILENAME))} && ` +
    `cd ${quotedRoot} && ` +
    `{ [ -f ${quoteShellArg(STAMP_FILENAME)} ] && echo ${quoteShellArg(STAMP_FILENAME)}; ` +
    `[ -f ${quoteShellArg(HYDRATION_MARKER_FILENAME)} ] && cat ${quoteShellArg(HYDRATION_MARKER_FILENAME)}; ` +
    `true; } ` +
    `&& printf '\\0' && { cat ${quoteShellArg(INDEX_FILENAME)} 2>/dev/null; true; }`
  )
}

/**
 * The capture listing (§7.3 phase 3 step 1). It prints the owner file, the target's
 * clock, then one NUL-terminated stat record per file and symlink. The clock is read
 * on the target so the stamp never depends on the engine's own clock. A failing
 * `find` fails the whole command: a broken listing must never become an empty
 * diff (§7.2).
 *
 * `-cnewer` compares ctime, not mtime: archive extraction and `cp -p` preserve
 * mtime, so an mtime bound would miss them. `-ignore_readdir_race` makes a file
 * that vanishes mid-traversal a non-event; any other `find` failure still fails.
 */
export function listCommand(input: ListCommandInput): string {
  for (const pattern of input.ignore) {
    if (!IGNORE_PATTERN.test(pattern)) {
      throw new InvalidPathError(pattern, 'ignore pattern must match /^[A-Za-z0-9._*?-]+$/')
    }
  }
  const dirs = input.mirrorDirs.map(quoteShellArg).join(' ')
  const prune =
    input.ignore.length === 0
      ? ''
      : `\\( ${input.ignore.map(pattern => `-name ${quoteShellArg(pattern)}`).join(' -o ')} \\) -prune -o `
  const newer = timeCut(input.changedSince)
  return (
    `cd ${quoteShellArg(input.root)} && ` +
    `{ cat ${quoteShellArg(OWNER_FILENAME)} 2>/dev/null; printf '\\0'; date +%s.%N | tr '\\n' '\\0'; } && ` +
    `find ${dirs} -ignore_readdir_race ${prune}\\( -type f -o -type l \\)${newer} ` +
    `-printf '%y\\0%s\\0%T@\\0%C@\\0%i\\0%m\\0%p\\0'`
  )
}

/**
 * The ctime cut for a listing. `-newerct` takes an `@seconds.millis` epoch; the
 * millisecond part is zero-padded to three digits so the field has a fixed width.
 */
function timeCut(changedSince: ListCommandInput['changedSince']): string {
  if (changedSince === 'all') return ''
  if (changedSince === 'stamp') return ` -cnewer ${quoteShellArg(STAMP_FILENAME)}`
  const seconds = Math.floor(changedSince / 1000)
  const millis = changedSince - seconds * 1000
  return ` -newerct ${quoteShellArg(`@${seconds}.${String(millis).padStart(3, '0')}`)}`
}

/**
 * The §8.2 upload exec: one presigned PUT, streamed off disk by `curl`.
 *
 * `--upload-file` is load-bearing. It makes curl stream the file with a
 * `Content-Length` taken from `stat`, so a 2 GB blob never lands in a shell
 * buffer, in curl's memory, or in the server's (§8.3).
 *
 * Everything interpolated is single-quoted and the path is re-checked against
 * the root before the line exists at all. A presigned URL carries `&` and `;`,
 * either of which ends the command early unquoted; a path outside the root
 * would turn this into an exfiltration primitive with a network attached, which
 * is the symlink hazard of §7.4 pointed outward.
 */
export function uploadCommand(root: string, input: UploadCommandInput): string {
  const target = quoteShellArg(resolveUnderRoot(root, input.path))
  const headers = Object.entries(input.headers)
    .map(([name, value]) => `--header ${quoteShellArg(`${name}: ${value}`)} `)
    .join('')
  return (
    `curl --silent --show-error --fail --write-out '%{http_code}' ` +
    `${headers}--upload-file ${target} ${quoteShellArg(input.url)}`
  )
}

/**
 * Set the stamp one {@link STAMP_GRANULARITY_MARGIN_MS} before the target's clock, so
 * the first incremental cycle of a process sees every write made since acquire.
 *
 * The margin is a trade-off, not a precision choice: filesystem timestamps come from
 * a coarse clock, so an exact stamp can sit newer than a write that follows it and
 * that write would vanish from `find -cnewer`. Over-capture costs one hash pass and
 * commits nothing; under-capture loses the agent's work until turn end. The stamp is
 * not moved after acquire: later cycles use the engine's in-memory watermark.
 */
export function stampCommand(root: string): string {
  const seconds = STAMP_GRANULARITY_MARGIN_MS / 1000
  return `touch -d ${quoteShellArg(`${seconds} second${seconds === 1 ? '' : 's'} ago`)} ${quoteShellArg(resolveUnderRoot(root, STAMP_FILENAME))}`
}

/**
 * The hashing exec (§7.3 phase 3 step 2). It reads the NUL-separated
 * root-relative paths the engine chose on stdin and hashes each one. A path
 * that cannot be read yields no record: a file that vanished after listing is
 * not a scan failure.
 */
export function hashCommand(root: string): string {
  return `cd ${quoteShellArg(root)} && { xargs -0 -r sha256sum --zero 2>/dev/null || true; }`
}

/**
 * stdin payload for {@link hashCommand} and {@link chmodExecCommand}: each path
 * as a root-relative NUL-terminated entry. Every path is resolved under the root
 * first, so an escaping path never reaches an exec.
 */
export function pathListInput(root: string, relativePaths: readonly string[]): Buffer {
  const base = posix.resolve(root)
  const entries = relativePaths.map(path => `${posix.relative(base, resolveUnderRoot(root, path))}\0`)
  return Buffer.from(entries.join(''), 'utf8')
}

/**
 * Grant the owner-execute bit to the NUL-separated root-relative paths on stdin
 * (§7.3 phase 3 step 3). Only the bit the engine normalises is touched, so the
 * group and other bits the target already chose are left alone.
 */
export function chmodExecCommand(root: string): string {
  return `cd ${quoteShellArg(root)} && xargs -0 -r chmod u+x --`
}

const SHA256_HEX = /^[0-9a-f]{64}$/u

/**
 * `sha\0relative\0` per pair on stdin for the cache commands. The sha256 names the
 * cache file; `relative` is the destination under the root.
 */
export function cachePairsInput(root: string, pairs: readonly { sha256: string; relative: string }[]): Buffer {
  const base = posix.resolve(root)
  const entries = pairs.map(pair => {
    if (!SHA256_HEX.test(pair.sha256))
      throw new InvalidPathError(pair.sha256, 'cache key must be a lowercase sha256 hex digest')
    return `${pair.sha256}\0${posix.relative(base, resolveUnderRoot(root, pair.relative))}\0`
  })
  return Buffer.from(entries.join(''), 'utf8')
}

/**
 * Per-pair restore run under `sh -c` with `$1` the cache dir, `$2` the sha256 and
 * `$3` the destination. A hit is a regular cache file whose content hashes to its
 * name; anything else is a silent miss, and only the restored path is printed.
 */
const CACHE_RESTORE_SCRIPT = [
  'src="$1/$2"',
  'dest="$3"',
  '[ -f "$src" ] && [ ! -L "$src" ] && [ "$(sha256sum < "$src" | cut -c1-64)" = "$2" ] || exit 0',
  'mkdir -p -- "$(dirname -- "$dest")" && cp --reflink=auto -- "$src" "$dest" && printf \'%s\\0\' "$dest"',
].join('\n')

/**
 * Per-pair store run under `sh -c`, same positional layout as the restore. The
 * destination must already hash to its name before it is published, and the
 * publish is a rename of a temp file inside the cache dir. A cache file that does
 * not hash to its name is replaced, so one poisoned entry cannot stay a permanent miss.
 */
const CACHE_STORE_SCRIPT = [
  'cache="$1"',
  'sha="$2"',
  'dest="$3"',
  'if [ -f "$cache/$sha" ] && [ ! -L "$cache/$sha" ] && [ "$(sha256sum < "$cache/$sha" | cut -c1-64)" = "$sha" ]; then exit 0; fi',
  '[ "$(sha256sum < "$dest" | cut -c1-64)" = "$sha" ] || exit 0',
  'tmp=$(mktemp "$cache/.tmp.XXXXXX") && cp --reflink=auto -- "$dest" "$tmp" && mv -f -- "$tmp" "$cache/$sha"',
].join('\n')

function absoluteCacheDir(cacheDir: string): string {
  if (!posix.isAbsolute(cacheDir)) throw new InvalidPathError(cacheDir, 'cache dir must be absolute')
  return cacheDir
}

/**
 * Copy verified cache hits into place (§ target cache). The command prints each
 * restored destination NUL-terminated; a miss prints nothing and is not an error.
 */
export function cacheRestoreCommand(root: string, cacheDir: string): string {
  return (
    `cd ${quoteShellArg(root)} && ` +
    `xargs -0 -r -n 2 sh -c ${quoteShellArg(CACHE_RESTORE_SCRIPT)} sh ${quoteShellArg(absoluteCacheDir(cacheDir))}`
  )
}

/**
 * Publish hydrated files into the cache dir, created owner-only. Entries that
 * already hash to their name are left alone.
 */
export function cacheStoreCommand(root: string, cacheDir: string): string {
  const quotedCache = quoteShellArg(absoluteCacheDir(cacheDir))
  return (
    `cd ${quoteShellArg(root)} && ` +
    `mkdir -p ${quotedCache} && chmod 700 ${quotedCache} && ` +
    `xargs -0 -r -n 2 sh -c ${quoteShellArg(CACHE_STORE_SCRIPT)} sh ${quotedCache}`
  )
}

/**
 * True when any segment of a kernel path matches one of the basename glob
 * patterns. `*` matches any run of characters (newlines included), `?` exactly
 * one, and every other character is literal. This is the same rule the listing's
 * `find -name` prune applies, so the engine's view of ignored paths agrees with
 * what the target omitted.
 */
export function ignoreMatcher(patterns: readonly string[]): (kernelPath: string) => boolean {
  const matchers = patterns.map(globToRegExp)
  return kernelPath => kernelPath.split('/').some(segment => matchers.some(matcher => matcher.test(segment)))
}

function globToRegExp(pattern: string): RegExp {
  let source = ''
  for (const character of pattern) {
    if (character === '*') source += '.*'
    else if (character === '?') source += '.'
    else source += character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`^${source}$`, 'su')
}

/**
 * Resolve one target-reported mirror-relative path to its mount key and the
 * path under that mount, refusing anything that escapes a materialized mount
 * directory. Shared by every record parser, so the structural rules are the
 * same for a listed path and a hashed one (§7.3 step 2).
 *
 * `mirrorDirs` maps mirror directory name to mount key and contains ref-backed
 * mounts only, so a record under a virtual mount's directory is rejected exactly
 * like any other unknown directory (§6.1).
 */
function splitMirrorPath(
  relative: string,
  mirrorDirs: ReadonlyMap<string, string>,
): { mountKey: string; rest: string } {
  const segments = relative.split('/')
  if (
    relative.startsWith('/') ||
    segments.length < 2 ||
    segments.some(segment => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new InvalidPathError(relative, 'target path must be a file strictly under a mount mirror directory')
  }
  const mountKey = mirrorDirs.get(segments[0])
  if (mountKey === undefined) {
    throw new InvalidPathError(relative, 'target path escapes every materialized mount directory')
  }
  return { mountKey, rest: segments.slice(1).join('/') }
}

function resolveMirrorRecord(
  relative: string,
  mirrorDirs: ReadonlyMap<string, string>,
): { mountKey: string; path: string } {
  const { mountKey, rest } = splitMirrorPath(relative, mirrorDirs)
  return { mountKey, path: validatePath(`/${rest}`, { mount: mountKey }) }
}

/** Parse `sha256sum --zero` output into mount-scoped kernel paths (§7.3 phase 3 step 2). */
export function parseScanRecords(output: string, mirrorDirs: ReadonlyMap<string, string>): readonly ScanRecord[] {
  if (output.length === 0) return []
  if (!output.endsWith('\0')) {
    throw new InvalidPathError(undefined, 'scan output is not NUL-terminated')
  }
  const records: ScanRecord[] = []
  for (const raw of output.slice(0, -1).split('\0')) {
    if (raw.length < 67 || !HEX_SHA256.test(raw.slice(0, 64)) || raw.slice(64, 66) !== '  ') {
      throw new InvalidPathError(raw, 'scan record is not a sha256sum --zero record')
    }
    const resolved = resolveMirrorRecord(raw.slice(66), mirrorDirs)
    records.push({ mountKey: resolved.mountKey, path: resolved.path, sha256: raw.slice(0, 64) })
  }
  return records
}

/**
 * Parse {@link listCommand} output into mount-scoped records (§7.3 phase 3 step 2).
 *
 * The output is the owner field, the target's clock, then seven NUL-terminated fields per entry:
 * type, size, mtime, ctime, inode, mode, path. Any malformed field, or a path
 * that escapes its mount directory, throws: a broken target is an error, never
 * a silently smaller listing. A path the kernel contract cannot represent, or
 * one whose bytes were not valid UTF-8, is reported in `invalid` instead.
 *
 * `stat` and `ctimeMs` are derived from the raw field text, not from parsed
 * numbers, so the equality fingerprint is exactly what find printed.
 */
export function parseListOutput(output: string, mirrorDirs: ReadonlyMap<string, string>): ListResult {
  if (output.length === 0 || !output.endsWith('\0')) {
    throw new InvalidPathError(undefined, 'list output is empty or not NUL-terminated')
  }
  const fields = output.slice(0, -1).split('\0')
  if ((fields.length - 2) % LIST_FIELDS_PER_RECORD !== 0) {
    throw new InvalidPathError(undefined, 'list output is not an owner field, a clock, and whole records')
  }
  const owner = fields[0]
  if (!TIME_FIELD.test(fields[1])) {
    throw new InvalidPathError(undefined, 'list output clock is not a decimal epoch value')
  }
  const nowMs = Math.floor(Number(fields[1]) * 1000)
  const records: ListRecord[] = []
  const invalid: { mountKey: string; raw: string }[] = []
  for (let index = 2; index < fields.length; index += LIST_FIELDS_PER_RECORD) {
    const [type, rawSize, mtime, ctime, inode, rawMode, relative] = fields.slice(index, index + LIST_FIELDS_PER_RECORD)
    if (type !== 'f' && type !== 'l') {
      throw new InvalidPathError(relative, `list record type ${type} is neither a regular file nor a symlink`)
    }
    if (!DECIMAL_INTEGER.test(rawSize)) {
      throw new InvalidPathError(relative, 'list record size is not a decimal integer')
    }
    if (!TIME_FIELD.test(mtime) || !TIME_FIELD.test(ctime)) {
      throw new InvalidPathError(relative, 'list record time is not a decimal epoch value')
    }
    if (!DECIMAL_INTEGER.test(inode)) {
      throw new InvalidPathError(relative, 'list record inode is not a decimal integer')
    }
    if (!OCTAL_MODE.test(rawMode)) {
      throw new InvalidPathError(relative, 'list record mode is not octal')
    }
    const { mountKey, rest } = splitMirrorPath(relative, mirrorDirs)
    const path = relative.includes(REPLACEMENT_CHARACTER) ? undefined : validateKernelPath(rest, mountKey)
    if (path === undefined) {
      invalid.push({ mountKey, raw: relative })
      continue
    }
    records.push({
      mountKey,
      path,
      relative,
      kind: type === 'f' ? 'file' : 'symlink',
      sizeBytes: Number(rawSize),
      stat: `${rawSize}:${mtime}:${ctime}:${inode}`,
      ctimeMs: Math.floor(Number(ctime) * 1000),
      mode: (Number.parseInt(rawMode, 8) & OWNER_EXECUTE) === 0 ? 0o644 : 0o755,
    })
  }
  return { owner, nowMs, records, invalid }
}

/** The kernel path for `rest` under a mount, or `undefined` when the kernel path contract rejects it. */
function validateKernelPath(rest: string, mountKey: string): string | undefined {
  try {
    return validatePath(`/${rest}`, { mount: mountKey })
  } catch (error) {
    if (error instanceof InvalidPathError) return undefined
    throw error
  }
}
