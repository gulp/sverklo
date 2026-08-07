import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GondolinBackend, type GondolinVm } from './gondolin-backend.js'
import { RuntimeArtifactStore, type RuntimeArtifactManifest } from './runtime-artifact-store.js'
import { createHash } from 'node:crypto'

const payload = Buffer.from('artifact')
const manifest: RuntimeArtifactManifest = {
  schemaVersion: 1,
  piVersion: 'pi-1',
  extensionVersion: 'ext-1',
  guardVersion: 'guard-1',
  target: { os: 'linux', libc: 'musl', arch: 'x64' },
  files: [{ path: 'bundle.tgz', bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }],
}

describe('GondolinBackend', () => {
  it('prepares the pinned artifact and preserves guest argv at the VM seam', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-gondolin-'))
    const commands: string[][] = []
    let closed = 0
    const vm: GondolinVm = {
      shell: async options => {
        commands.push(options.command)
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
      close: async () => { closed += 1 },
    }
    try {
      const backend = new GondolinBackend({
        artifactStore: new RuntimeArtifactStore(join(dir, 'artifacts')),
        artifactManifest: manifest,
        buildArtifact: async root => { await writeFile(join(root, 'bundle.tgz'), payload) },
        checkpointPath: join(dir, 'checkpoint.qcow2'),
        workspacePath: join(dir, 'workspace'),
        memoryMiB: 512,
        cpuCount: 1,
        createVm: async () => vm,
      })
      await backend.prepare()
      await backend.start()
      await expect(backend.executeArgv(['$(touch', '/tmp/should-not-run)', 'a b'])).resolves.toMatchObject({ exitCode: 0 })
      expect(commands).toEqual([['/usr/bin/pi', '$(touch', '/tmp/should-not-run)', 'a b']])
      await backend.stop(false)
      expect(closed).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails closed when execution starts before artifact preparation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-gondolin-'))
    try {
      const backend = new GondolinBackend({
        artifactStore: new RuntimeArtifactStore(join(dir, 'artifacts')),
        artifactManifest: manifest,
        buildArtifact: async () => {},
        checkpointPath: join(dir, 'checkpoint.qcow2'),
        workspacePath: join(dir, 'workspace'),
        memoryMiB: 512,
        cpuCount: 1,
        createVm: async () => ({ shell: async () => ({ exitCode: 0, stdout: '', stderr: '' }), close: async () => {} }),
      })
      await expect(backend.start()).rejects.toThrow('GONDOLIN_NOT_PREPARED')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
