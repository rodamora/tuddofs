import { TuddoFsError } from '../errors.js'
import type { ErrorContext } from '../errors.js'

/**
 * A {@link SyncTarget} operation failed: a probe, a scan, a stamp update, or a
 * verification read.
 *
 * This sits beside the §9 taxonomy rather than inside it, because the sync
 * engine itself is not part of the Tier-1 surface yet (§6.2). It is still a
 * typed error carrying full context: a failed scan MUST surface as an error, not
 * as an empty diff (§7.2).
 */
export class SyncTargetError extends TuddoFsError {
  readonly exitCode: number | undefined
  readonly output: string | undefined

  constructor(reason: string, detail: { exitCode?: number; output?: string } = {}, context?: Partial<ErrorContext>) {
    super(detail.exitCode === undefined ? reason : `${reason} (exit ${detail.exitCode})`, context, 'SyncTargetError')
    this.exitCode = detail.exitCode
    this.output = detail.output
  }
}

/**
 * Another engine wrote its owner id into this workspace after this engine
 * claimed it, so this engine has stopped and refuses every later call. A
 * workspace has one owner at a time: the newest engine takes it over and an
 * older one never interleaves captures with it.
 *
 * The check is per workspace root. Engines on different workspaces do not see
 * each other and are not coordinated by it.
 */
export class SyncFencedError extends TuddoFsError {
  constructor(context?: Partial<ErrorContext>) {
    super('sync workspace is owned by another engine', context, 'SyncFencedError')
  }
}

/**
 * A sync limit was exceeded, so the cycle stopped without capturing a partial
 * listing. The message names the option to raise.
 */
export class SyncLimitError extends TuddoFsError {
  readonly option: string

  constructor(option: string, detail: string, context?: Partial<ErrorContext>) {
    super(`${option} exceeded: ${detail}`, context, 'SyncLimitError')
    this.option = option
  }
}

/**
 * An authoritative reconcile committed every path it could, and these paths
 * failed. The message names up to ten of them; `paths` carries all of them and
 * `cause` is the first failure.
 */
export class SyncCaptureError extends TuddoFsError {
  readonly paths: readonly string[]
  readonly cause: Error

  constructor(paths: readonly string[], cause: Error, context?: Partial<ErrorContext>) {
    const shown = paths.slice(0, 10).join(', ')
    const more = paths.length > 10 ? ` and ${paths.length - 10} more` : ''
    super(`capture failed for ${paths.length} path(s): ${shown}${more}`, context, 'SyncCaptureError')
    this.paths = paths
    this.cause = cause
  }
}

/**
 * The store behind a {@link SyncSession} could not be reached, or answered with something that is not a session
 * response. Nothing was decided about any path: the cycle aborts and the next one retries from the same state.
 */
export class SyncSessionUnavailableError extends TuddoFsError {
  constructor(reason = 'sync session is unavailable', context?: Partial<ErrorContext>) {
    super(reason, context, 'SyncSessionUnavailableError')
  }
}
