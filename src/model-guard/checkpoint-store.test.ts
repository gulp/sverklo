import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CheckpointStore, type GuardCheckpointMetadata } from './checkpoint-store.js'
import { VmCheckpoint } from '@earendil-works/gondolin'

const metadata: GuardCheckpointMetadata = {
  schemaVersion: 1,
  piVersion: 'pi-1',
  extensionFingerprint: 'ext-1',
  guestPackageFingerprint: 'pkg-1',
  runtimeArtifactManifestHash: 'artifact-1',
  guardVersion: 'guard-1',
  backendPolicy: 'deny-all',
  gondolinAssetId: 'asset-1',
  createdAt: new Date().toISOString(),
}

describe('CheckpointStore', () => {
  it('publishes and loads an atomic generation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-checkpoint-'))
    try {
      const source = join(dir, 'source.qcow2')
      writeFileSync(source, 'checkpoint')
      VmCheckpoint.writeTrailer(source, { version: 1, name: 'test', createdAt: new Date().toISOString(), diskFile: 'source.qcow2', guestAssetBuildId: 'asset-1', snapshotKind: 'disk' })
      const store = new CheckpointStore(join(dir, 'store'))
      const published = await store.publish(source, metadata)
      const loaded = await store.loadCurrent()
      expect(loaded.manifest).toEqual(published)
      expect(loaded.metadata).toEqual(metadata)
      expect(loaded.diskPath).toContain(published.generation)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects tampered current generations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-checkpoint-'))
    try {
      const source = join(dir, 'source.qcow2')
      writeFileSync(source, 'checkpoint')
      VmCheckpoint.writeTrailer(source, { version: 1, name: 'test', createdAt: new Date().toISOString(), diskFile: 'source.qcow2', guestAssetBuildId: 'asset-1', snapshotKind: 'disk' })
      const store = new CheckpointStore(join(dir, 'store'))
      const published = await store.publish(source, metadata)
      writeFileSync(join(dir, 'store', published.generation, published.diskFile), 'tampered')
      await expect(store.loadCurrent()).rejects.toThrow('hash mismatch')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a concurrent publisher while the lock exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-checkpoint-'))
    try {
      const storeDir = join(dir, 'store')
      mkdirSync(storeDir)
      writeFileSync(join(storeDir, 'LOCK'), 'held')
      const source = join(dir, 'source.qcow2')
      writeFileSync(source, 'checkpoint')
      await expect(new CheckpointStore(storeDir).publish(source, metadata)).rejects.toThrow('CHECKPOINT_BUSY')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
