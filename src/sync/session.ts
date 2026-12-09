import type { MountFileSystem, SessionFileSystem } from '../session.js'

/** The mount verbs the sync engine calls. A local `MountFileSystem` satisfies it structurally. */
export type SyncMount = Pick<
  MountFileSystem,
  'glob' | 'readBytes' | 'presign' | 'write' | 'history' | 'capture' | 'beginCaptureUpload'
>

/** The session verbs the sync engine calls: the whole contract between the engine and the store. */
export type SyncSession = Pick<SessionFileSystem, 'mounts' | 'diff'> & { mount(key: string): SyncMount }
