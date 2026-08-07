import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RuntimeArtifactStore, type RuntimeArtifactManifest } from './runtime-artifact-store.js'

const bytes = Buffer.from('pinned-runtime')
const manifest: RuntimeArtifactManifest = {
  schemaVersion: 1,
  piVersion: 'pi-1.2.3',
  extensionVersion: 'extension-2',
  guardVersion: 'guard-3',
  gondolinGuestAssetBuildId: 'asset-1',
  guestRuntime: { archivePath: 'pi-bundle.tgz', piPath: '/usr/bin/pi' },
  target: { os: 'linux', libc: 'musl', arch: 'x64' },
  files: [{ path: 'pi-bundle.tgz', bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }],
}

describe('RuntimeArtifactStore', () => {
  it('prepares once for concurrent callers and validates the immutable artifact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-artifacts-'))
    try {
      const store = new RuntimeArtifactStore(dir)
      let builds = 0
      const build = async (root: string) => {
        builds += 1
        await writeFile(join(root, 'pi-bundle.tgz'), bytes)
      }
      const [first, second] = await Promise.all([store.prepare(manifest, build), store.prepare(manifest, build)])
      expect(first.identity).toBe(second.identity)
      expect(builds).toBe(1)
      await store.validate(first)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects tampered artifacts and malformed manifests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-artifacts-'))
    try {
      const store = new RuntimeArtifactStore(dir)
      const artifact = await store.prepare(manifest, async root => { await writeFile(join(root, 'pi-bundle.tgz'), bytes) })
      await writeFile(join(artifact.root, 'pi-bundle.tgz'), 'tampered')
      await expect(store.validate(artifact)).rejects.toThrow('ARTIFACT_INVALID')
      await expect(store.prepare({ ...manifest, files: [{ ...manifest.files[0], path: '../escape' }] }, async () => {})).rejects.toThrow('ARTIFACT_INVALID')
      await expect(readFile(join(artifact.root, 'manifest.json'), 'utf8')).resolves.toContain('pi-1.2.3')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects symlinked artifact files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-artifacts-'))
    try {
      const outside = join(dir, 'outside.tgz')
      await writeFile(outside, bytes)
      const store = new RuntimeArtifactStore(join(dir, 'artifacts'))
      await expect(store.prepare(manifest, async root => {
        await symlink(outside, join(root, 'pi-bundle.tgz'))
      })).rejects.toThrow('regular file')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
