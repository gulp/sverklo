import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

export interface SessionChange {
  relativePath: string
  originalSha256: string | null
  guestContent: Buffer
  operation: 'create' | 'replace' | 'append'
}

export interface SessionMergeManifest {
  schemaVersion: 1
  generation: string
  entries: Array<{
    relativePath: string
    operation: SessionChange['operation']
    originalSha256: string | null
    guestSha256: string
    resultSha256: string
  }>
  committedAt: string
}

/** Stages and idempotently publishes guest session changes under a host lock. */
export class SessionStore {
  constructor (private readonly hostDir: string, private readonly stateDir = join(hostDir, '.merge-state')) {}

  async commit (generation: string, changes: SessionChange[]): Promise<SessionMergeManifest> {
    if (!/^[A-Za-z0-9._-]+$/.test(generation)) throw new Error('SESSION_INVALID: invalid generation')
    await mkdir(this.hostDir, { recursive: true })
    await mkdir(this.stateDir, { recursive: true })
    const committedPath = join(this.stateDir, `${generation}.json`)
    try {
      const existing = JSON.parse(await readFile(committedPath, 'utf8')) as SessionMergeManifest
      if (existing.generation === generation) return existing
    } catch { /* not committed yet */ }
    return await this.withLock(async () => {
      try {
        const existing = JSON.parse(await readFile(committedPath, 'utf8')) as SessionMergeManifest
        if (existing.generation === generation) return existing
      } catch { /* not committed yet */ }
      const stageDir = join(this.stateDir, `.${generation}-${randomUUID()}`)
      const entries: SessionMergeManifest['entries'] = []
      const originals = new Map<string, boolean>()
      try {
        await mkdir(stageDir, { recursive: true })
        for (const change of changes) {
          await assertSafeParents(this.hostDir, change.relativePath)
          const path = safePath(this.hostDir, change.relativePath)
          const current = await readFile(path).catch(error => (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : Promise.reject(error))
          const currentHash = current == null ? null : digest(current)
          if (currentHash !== change.originalSha256) throw new Error(`SESSION_CONFLICT: ${change.relativePath} changed during guest run`)
          if (change.operation === 'create' && current != null) throw new Error(`SESSION_CONFLICT: ${change.relativePath} already exists`)
          const result = change.operation === 'append' ? Buffer.concat([current ?? Buffer.alloc(0), change.guestContent]) : change.guestContent
          const staged = join(stageDir, change.relativePath)
          await mkdir(dirname(staged), { recursive: true })
          await writeFile(staged, result, { flag: 'wx' })
          originals.set(change.relativePath, current != null)
          entries.push({ relativePath: change.relativePath, operation: change.operation, originalSha256: change.originalSha256, guestSha256: digest(change.guestContent), resultSha256: digest(result) })
        }
        const published: string[] = []
        const backupDir = join(stageDir, '.originals')
        for (const entry of entries) {
          const staged = join(stageDir, entry.relativePath)
          const target = safePath(this.hostDir, entry.relativePath)
          await assertSafeParents(this.hostDir, entry.relativePath)
          await mkdir(dirname(target), { recursive: true })
          if (originals.get(entry.relativePath)) {
            const backup = join(backupDir, entry.relativePath)
            await mkdir(dirname(backup), { recursive: true })
            await rename(target, backup)
          }
          try {
            await rename(staged, target)
            published.push(entry.relativePath)
          } catch (error) {
            // Restore every path touched so a failed multi-file merge does
            // not leave a partially published host session.
            for (const relativePath of [...published, entry.relativePath].reverse()) {
              await rm(safePath(this.hostDir, relativePath), { force: true }).catch(() => {})
              const backup = join(backupDir, relativePath)
              await rename(backup, safePath(this.hostDir, relativePath)).catch(() => {})
            }
            throw error
          }
        }
        const manifest: SessionMergeManifest = { schemaVersion: 1, generation, entries, committedAt: new Date().toISOString() }
        await writeFile(committedPath, JSON.stringify(manifest) + '\n', { flag: 'wx' })
        return manifest
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      }
    })
  }

  private async withLock<T> (action: () => Promise<T>): Promise<T> {
    const lockPath = join(this.stateDir, 'LOCK')
    let handle
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        let owner = 'unreadable'
        try { owner = (await readFile(lockPath, 'utf8')).slice(0, 256) } catch { /* fail closed */ }
        throw new Error(`SESSION_BUSY: session merge is locked (${owner})`)
      }
      throw error
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }))
      return await action()
    } finally {
      await handle.close().catch(() => {})
      await rm(lockPath, { force: true }).catch(() => {})
    }
  }
}

function safePath (root: string, child: string): string {
  if (child.length === 0 || child.includes('\0')) throw new Error('SESSION_INVALID: empty or NUL path')
  const full = resolve(root, child)
  if (full !== resolve(root) && !full.startsWith(resolve(root) + sep)) throw new Error('SESSION_INVALID: path escapes session directory')
  return full
}

async function assertSafeParents (root: string, child: string): Promise<void> {
  const full = safePath(root, child)
  const relativePath = relative(resolve(root), full)
  const components = relativePath.split(sep).slice(0, -1)
  let current = resolve(root)
  for (const component of components) {
    current = join(current, component)
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error(`SESSION_INVALID: symlink parent is not allowed (${child})`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      break
    }
  }
}

function digest (value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}
