import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { VmCheckpoint } from '@earendil-works/gondolin'

export const CHECKPOINT_SCHEMA_VERSION = 1

export interface GuardCheckpointMetadata {
  schemaVersion: typeof CHECKPOINT_SCHEMA_VERSION
  piVersion: string
  extensionFingerprint: string
  guestPackageFingerprint: string
  runtimeArtifactManifestHash: string
  guardVersion: string
  backendPolicy: string
  gondolinAssetId: string
  createdAt: string
}

export interface CheckpointManifest {
  schemaVersion: typeof CHECKPOINT_SCHEMA_VERSION
  generation: string
  diskFile: string
  metadataFile: string
  diskSha256: string
  metadataSha256: string
  publishedAt: string
}

export class CheckpointStore {
  constructor (private readonly rootDir: string) {}

  async publish (diskPath: string, metadata: GuardCheckpointMetadata): Promise<CheckpointManifest> {
    validateMetadata(metadata)
    await mkdir(this.rootDir, { recursive: true })
    return await this.withLock(async () => {
      const generation = `generation-${Date.now()}-${randomUUID()}`
      const temporary = join(this.rootDir, `.${generation}.tmp`)
      const finalDir = join(this.rootDir, generation)
      const diskFile = 'checkpoint.qcow2'
      const metadataFile = 'metadata.json'
      try {
        await mkdir(temporary, { recursive: true })
        await copyFile(diskPath, join(temporary, diskFile))
        const metadataBytes = Buffer.from(JSON.stringify(metadata) + '\n', 'utf8')
        await writeFile(join(temporary, metadataFile), metadataBytes, { flag: 'wx' })
        const manifest: CheckpointManifest = {
          schemaVersion: CHECKPOINT_SCHEMA_VERSION,
          generation,
          diskFile,
          metadataFile,
          diskSha256: await sha256(join(temporary, diskFile)),
          metadataSha256: digest(metadataBytes),
          publishedAt: new Date().toISOString(),
        }
        await validateGeneration(temporary, manifest)
        await rename(temporary, finalDir)
        const currentTemporary = join(this.rootDir, `.CURRENT-${randomUUID()}.tmp`)
        await writeFile(currentTemporary, JSON.stringify(manifest) + '\n', { flag: 'wx' })
        await rename(currentTemporary, join(this.rootDir, 'CURRENT'))
        return manifest
      } catch (error) {
        await rm(temporary, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    })
  }

  async loadCurrent (): Promise<{ manifest: CheckpointManifest; metadata: GuardCheckpointMetadata; diskPath: string }> {
    const current = await readFile(join(this.rootDir, 'CURRENT'), 'utf8')
    const manifest = parseManifest(current)
    const generationDir = resolve(this.rootDir, manifest.generation)
    if (!generationDir.startsWith(resolve(this.rootDir) + sep)) throw new Error('checkpoint generation escapes store')
    await validateGeneration(generationDir, manifest)
    const metadata = parseMetadata(await readFile(join(generationDir, manifest.metadataFile), 'utf8'))
    return { manifest, metadata, diskPath: join(generationDir, manifest.diskFile) }
  }

  private async withLock<T> (action: () => Promise<T>): Promise<T> {
    const lockPath = join(this.rootDir, 'LOCK')
    let handle
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        let owner = 'unreadable'
        try { owner = (await readFile(lockPath, 'utf8')).slice(0, 256) } catch { /* fail closed */ }
        throw new Error(`CHECKPOINT_BUSY: checkpoint store is locked (${owner})`)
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

async function validateGeneration (dir: string, manifest: CheckpointManifest): Promise<void> {
  if (manifest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION || !/^generation-[A-Za-z0-9-]+$/.test(manifest.generation)) throw new Error('CHECKPOINT_INVALID: invalid manifest')
  if (!/^[A-Za-z0-9._-]+$/.test(manifest.diskFile) || !/^[A-Za-z0-9._-]+$/.test(manifest.metadataFile)) throw new Error('CHECKPOINT_INVALID: invalid file name')
  if (await sha256(join(dir, manifest.diskFile)) !== manifest.diskSha256) throw new Error('CHECKPOINT_INVALID: checkpoint hash mismatch')
  if (await sha256(join(dir, manifest.metadataFile)) !== manifest.metadataSha256) throw new Error('CHECKPOINT_INVALID: metadata hash mismatch')
  const metadata = parseMetadata(await readFile(join(dir, manifest.metadataFile), 'utf8'))
  let checkpoint: VmCheckpoint
  try {
    checkpoint = VmCheckpoint.load(join(dir, manifest.diskFile))
  } catch (error) {
    throw new Error(`CHECKPOINT_INVALID: Gondolin trailer is missing or invalid (${String(error)})`)
  }
  if (checkpoint.guestAssetBuildId !== metadata.gondolinAssetId) {
    throw new Error('CHECKPOINT_INVALID: Gondolin guest asset identity mismatch')
  }
}

async function sha256 (path: string): Promise<string> {
  return digest(await readFile(path))
}

function digest (value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function parseManifest (value: string): CheckpointManifest {
  const parsed: unknown = JSON.parse(value)
  if (!isRecord(parsed) || parsed.schemaVersion !== CHECKPOINT_SCHEMA_VERSION ||
      typeof parsed.generation !== 'string' || typeof parsed.diskFile !== 'string' ||
      typeof parsed.metadataFile !== 'string' || typeof parsed.diskSha256 !== 'string' ||
      typeof parsed.metadataSha256 !== 'string') throw new Error('CHECKPOINT_INVALID: malformed manifest')
  return parsed as unknown as CheckpointManifest
}

function parseMetadata (value: string): GuardCheckpointMetadata {
  const parsed: unknown = JSON.parse(value)
  if (!isRecord(parsed)) throw new Error('CHECKPOINT_INVALID: malformed metadata')
  validateMetadata(parsed as unknown as GuardCheckpointMetadata)
  return parsed as unknown as GuardCheckpointMetadata
}

function validateMetadata (metadata: GuardCheckpointMetadata): void {
  const fields: Array<keyof GuardCheckpointMetadata> = [
    'piVersion', 'extensionFingerprint', 'guestPackageFingerprint', 'runtimeArtifactManifestHash',
    'guardVersion', 'backendPolicy', 'gondolinAssetId', 'createdAt',
  ]
  if (metadata.schemaVersion !== CHECKPOINT_SCHEMA_VERSION || fields.some(field => typeof metadata[field] !== 'string' || metadata[field].length === 0)) {
    throw new Error('CHECKPOINT_INVALID: incomplete metadata')
  }
  if (Number.isNaN(Date.parse(metadata.createdAt))) throw new Error('CHECKPOINT_INVALID: invalid creation time')
}

function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
