import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

export const RUNTIME_ARTIFACT_SCHEMA_VERSION = 1

export interface RuntimeArtifactFile {
  path: string
  bytes: number
  sha256: string
}

export interface RuntimeArtifactManifest {
  schemaVersion: typeof RUNTIME_ARTIFACT_SCHEMA_VERSION
  piVersion: string
  extensionVersion: string
  guardVersion: string
  gondolinGuestAssetBuildId: string
  guestRuntime: { archivePath: string; piPath: string }
  target: { os: string; libc: string; arch: string }
  files: RuntimeArtifactFile[]
}

export interface PreparedRuntimeArtifact {
  identity: string
  root: string
  manifest: RuntimeArtifactManifest
}

export type ArtifactBuilder = (root: string) => Promise<void>

/** Stores only immutable, integrity-checked runtime inputs. */
export class RuntimeArtifactStore {
  private readonly inFlight = new Map<string, Promise<PreparedRuntimeArtifact>>()

  constructor (private readonly rootDir: string, private readonly maxBytes = 2 * 1024 * 1024 * 1024) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RangeError('ARTIFACT_INVALID: maxBytes must be positive')
  }

  async prepare (manifest: RuntimeArtifactManifest, build: ArtifactBuilder): Promise<PreparedRuntimeArtifact> {
    validateManifest(manifest)
    const identity = digest(Buffer.from(JSON.stringify(manifest)))
    const existing = this.inFlight.get(identity)
    if (existing != null) return existing
    const work = this.prepareOnce(identity, manifest, build)
    this.inFlight.set(identity, work)
    try {
      return await work
    } finally {
      this.inFlight.delete(identity)
    }
  }

  async validate (artifact: PreparedRuntimeArtifact): Promise<void> {
    const expectedRoot = resolve(this.rootDir, artifact.identity)
    if (resolve(artifact.root) !== expectedRoot) throw new Error('ARTIFACT_INVALID: artifact root is outside store')
    validateManifest(artifact.manifest)
    if (digest(Buffer.from(JSON.stringify(artifact.manifest))) !== artifact.identity) throw new Error('ARTIFACT_INVALID: manifest identity mismatch')
    let totalBytes = 0
    for (const file of artifact.manifest.files) {
      const path = resolve(expectedRoot, file.path)
      if (!path.startsWith(`${expectedRoot}${sep}`)) throw new Error('ARTIFACT_INVALID: file escapes artifact root')
      const stat = await lstat(path)
      if (!stat.isFile()) throw new Error(`ARTIFACT_INVALID: ${file.path} is not a regular file`)
      const bytes = await readFile(path)
      if (bytes.byteLength !== file.bytes || digest(bytes) !== file.sha256) throw new Error(`ARTIFACT_INVALID: integrity mismatch for ${file.path}`)
      totalBytes += file.bytes
    }
    if (totalBytes > this.maxBytes) throw new Error('ARTIFACT_QUOTA: artifact cache limit exceeded')
  }

  /** Returns the validated byte total for all complete artifact generations. */
  async cacheBytes (): Promise<number> {
    let total = 0
    let entries: string[]
    try {
      entries = await readdir(this.rootDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    }
    for (const identity of entries) {
      if (!/^[a-f0-9]{64}$/.test(identity)) continue
      try {
        const manifest = JSON.parse(await readFile(join(this.rootDir, identity, 'manifest.json'), 'utf8')) as RuntimeArtifactManifest
        validateManifest(manifest)
        total += manifest.files.reduce((sum, file) => sum + file.bytes, 0)
      } catch {
        // Incomplete generations are not counted; prepare() will rebuild them.
      }
    }
    return total
  }

  private async prepareOnce (identity: string, manifest: RuntimeArtifactManifest, build: ArtifactBuilder): Promise<PreparedRuntimeArtifact> {
    await mkdir(this.rootDir, { recursive: true })
    const root = join(this.rootDir, identity)
    try {
      const existingManifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')) as RuntimeArtifactManifest
      const existing = { identity, root, manifest: existingManifest }
      await this.validate(existing)
      return existing
    } catch {
      await rm(root, { recursive: true, force: true })
    }
    await mkdir(root, { recursive: true })
    await build(root)
    const prepared = { identity, root, manifest }
    await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest) + '\n', { flag: 'wx' })
    await this.validate(prepared)
    if (await this.cacheBytes() > this.maxBytes) {
      await rm(root, { recursive: true, force: true })
      throw new Error('ARTIFACT_QUOTA: artifact cache limit exceeded')
    }
    return prepared
  }
}

function validateManifest (manifest: RuntimeArtifactManifest): void {
  if (manifest.schemaVersion !== RUNTIME_ARTIFACT_SCHEMA_VERSION ||
      [manifest.piVersion, manifest.extensionVersion, manifest.guardVersion, manifest.gondolinGuestAssetBuildId].some(value => typeof value !== 'string' || value.length === 0) ||
      !isRecord(manifest.guestRuntime) || typeof manifest.guestRuntime.archivePath !== 'string' || typeof manifest.guestRuntime.piPath !== 'string' ||
      !manifest.guestRuntime.piPath.startsWith('/usr/bin/') || manifest.guestRuntime.piPath.includes('..') || manifest.guestRuntime.archivePath.startsWith('/') || manifest.guestRuntime.archivePath.includes('..') ||
      !isRecord(manifest.target) ||
      [manifest.target.os, manifest.target.libc, manifest.target.arch].some(value => typeof value !== 'string' || value.length === 0) ||
      !Array.isArray(manifest.files)) throw new Error('ARTIFACT_INVALID: malformed manifest')
  for (const file of manifest.files) {
    if (!isRecord(file) || typeof file.path !== 'string' || file.path.length === 0 || file.path.startsWith('/') || file.path.includes('..') ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error('ARTIFACT_INVALID: malformed file entry')
    }
  }
  if (!manifest.files.some(file => file.path === manifest.guestRuntime.archivePath)) throw new Error('ARTIFACT_INVALID: guest runtime archive is not declared')
}

function digest (value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
