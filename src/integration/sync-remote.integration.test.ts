/**
 * The §7.5 kill matrix driven through the remote session adapter.
 *
 * The engine talks to a `SyncSession` obtained from `createRemoteSession`, which
 * serialises every call onto a frame and dispatches it to
 * `createRemoteSessionHandler`. The loopback below is the wire itself: each
 * request and each reply crosses `encodeRemoteFrame` and the matching decoder,
 * so a case passing here proves the protocol, not just the handler.
 *
 * The matrix is the same one the local engine test runs, with the same target
 * and the same disk. A case that fails only through this adapter is an adapter
 * bug: fix the protocol, server or client, never the case.
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import posix from 'node:path/posix'

import { createLocalDirectoryTarget } from '../internal.js'
import {
  createRemoteSession,
  createRemoteSessionHandler,
  decodeRemoteRequest,
  decodeRemoteResponse,
  encodeRemoteFrame,
  type RemoteCall,
  type RemoteSessionHandler,
} from '../remote/index.js'
import { controlledTarget, killable, localDisk, runKillMatrix, type KillMatrixWorkspace } from './sync-kill-matrix.js'

/** The wire, in process: every request and reply is encoded and decoded as a frame. */
function loopback(handler: RemoteSessionHandler): RemoteCall {
  return async request =>
    decodeRemoteResponse(encodeRemoteFrame(await handler.handle(decodeRemoteRequest(encodeRemoteFrame(request)))))
}

/** Every handler the matrix opened, so each one is disposed once the matrix is done. */
const handlers: RemoteSessionHandler[] = []

runKillMatrix({
  name: 'remote',
  tenant: 'sync-remote-integration',

  async create(): Promise<KillMatrixWorkspace> {
    // The workspace sits one level inside its own temp directory, so the cases
    // that plant a file OUTSIDE the root still clean up with it.
    const base = await mkdtemp(posix.join(tmpdir(), 'tuddofs-remote-'))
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

  wrapSession(session) {
    const handler = createRemoteSessionHandler(session)
    handlers.push(handler)
    return createRemoteSession(loopback(handler))
  },

  async dispose() {
    await Promise.all(handlers.map(handler => handler.dispose()))
  },
})
