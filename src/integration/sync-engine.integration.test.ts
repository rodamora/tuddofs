/**
 * The §7.5 kill matrix against the local-directory target (§7.1, target 1).
 *
 * The cases live in `sync-kill-matrix.ts` and are shared with the SSH target
 * (`sync-ssh-target.ssh.test.ts`): the engine's contract is the four-verb seam,
 * so its acceptance suite is written once and run against every target. This
 * file is the local half — zero infrastructure, per §11 S1.
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import posix from 'node:path/posix'

import { createLocalDirectoryTarget } from '../internal.js'
import { controlledTarget, killable, localDisk, runKillMatrix, type KillMatrixWorkspace } from './sync-kill-matrix.js'

runKillMatrix({
  name: 'local',
  tenant: 'sync-engine-integration',

  async create(): Promise<KillMatrixWorkspace> {
    // The workspace sits one level inside its own temp directory, so the cases
    // that plant a file OUTSIDE the root still clean up with it.
    const base = await mkdtemp(posix.join(tmpdir(), 'tuddofs-engine-'))
    const root = posix.join(base, 'workspace')
    const killableTarget = killable(createLocalDirectoryTarget({ root }))
    const controlled = controlledTarget(killableTarget.target)
    return {
      root,
      target: controlled.target,
      controls: controlled.controls,
      disk: localDisk,
      async kill() {
        killableTarget.kill()
      },
      async revive() {
        killableTarget.revive()
      },
      async dispose() {
        await chmod(root, 0o755).catch(() => undefined)
        await rm(base, { recursive: true, force: true }).catch(() => undefined)
      },
    }
  },

  async createProbeFailureTarget() {
    const root = await mkdtemp(posix.join(tmpdir(), 'tuddofs-probe-'))
    return {
      root,
      target: {
        exec: async () => ({ exitCode: 127, output: 'sha256sum: not found' }),
        readFile: async () => Buffer.alloc(0),
        writeFile: async () => undefined,
        mkdir: async () => undefined,
      },
    }
  },
})
