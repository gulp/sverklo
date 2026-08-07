import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GondolinBackend, type GondolinVm } from './gondolin-backend.js'
import { RuntimeArtifactStore, type RuntimeArtifactManifest } from './runtime-artifact-store.js'
import { createHash } from 'node:crypto'
import { RunQuotas } from './run-quotas.js'

const payload = Buffer.from('artifact')
const manifest: RuntimeArtifactManifest = {
  schemaVersion: 1,
  piVersion: 'pi-1',
  extensionVersion: 'ext-1',
  guardVersion: 'guard-1',
  gondolinGuestAssetBuildId: 'asset-1',
  guestRuntime: { archivePath: 'bundle.tgz', piPath: '/usr/bin/pi' },
  target: { os: 'linux', libc: 'musl', arch: 'x64' },
  files: [{ path: 'bundle.tgz', bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }],
}

describe('GondolinBackend', () => {
  it('prepares the pinned artifact and preserves guest argv at the VM seam', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-gondolin-'))
    const commands: string[][] = []
    let closed = 0
    const vm: GondolinVm = {
      exec: (command, _options) => {
        commands.push([...command])
        return {
          output: async function * () { yield { stream: 'stdout' as const, data: Buffer.from('ok'), text: 'ok' } },
          then: (resolve: (value: { exitCode: number; stdout: string; stderr: string }) => unknown) => Promise.resolve(resolve({ exitCode: 0, stdout: 'ok', stderr: '' })),
        } as never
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
        installArtifact: false,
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
        createVm: async () => ({ exec: () => ({ output: async function * () {}, then: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }) } as never), close: async () => {} }),
        installArtifact: false,
      })
      await expect(backend.start()).rejects.toThrow('GONDOLIN_NOT_PREPARED')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('installs the declared runtime archive and verifies the persistent Pi path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-gondolin-'))
    const commands: string[][] = []
    try {
      const backend = new GondolinBackend({
        artifactStore: new RuntimeArtifactStore(join(dir, 'artifacts')),
        artifactManifest: manifest,
        buildArtifact: async root => { await writeFile(join(root, 'bundle.tgz'), payload) },
        checkpointPath: join(dir, 'checkpoint.qcow2'), workspacePath: join(dir, 'workspace'), memoryMiB: 512, cpuCount: 1,
        createVm: async () => ({
          exec: command => {
            commands.push([...command])
            return { then: (resolve: (value: { exitCode: number; stdout: string; stderr: string }) => unknown) => Promise.resolve(resolve({ exitCode: 0, stdout: '', stderr: '' })) } as never
          },
          close: async () => {},
        }),
      })
      await backend.prepare()
      await backend.start()
      expect(commands).toEqual([
        ['/bin/tar', '-xzf', '/opt/sverklo/runtime-artifact/bundle.tgz', '-C', '/'],
        ['/usr/bin/test', '-x', '/usr/bin/pi'],
      ])
      await backend.stop(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('force-closes the VM when streamed output exceeds quota', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-gondolin-'))
    let closed = 0
    try {
      const backend = new GondolinBackend({
        artifactStore: new RuntimeArtifactStore(join(dir, 'artifacts')),
        artifactManifest: manifest,
        buildArtifact: async root => { await writeFile(join(root, 'bundle.tgz'), payload) },
        checkpointPath: join(dir, 'checkpoint.qcow2'), workspacePath: join(dir, 'workspace'), memoryMiB: 512, cpuCount: 1,
        quotas: new RunQuotas({ stdoutBytes: 1, stderrBytes: 1, workspaceFiles: 1, workspaceBytes: 1, artifactBytes: 1 }),
        createVm: async () => ({
          exec: () => ({
            output: async function * () { yield { stream: 'stdout' as const, data: Buffer.from('too large'), text: 'too large' } },
            then: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
          } as never),
          close: async () => { closed += 1 },
        }),
        installArtifact: false,
      })
      await backend.prepare()
      await backend.start()
      await expect(backend.executeArgv(['--version'])).rejects.toThrow('QUOTA_EXCEEDED')
      expect(closed).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('force-closes the VM when the caller cancels a streaming command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sverklo-gondolin-'))
    let closed = 0
    try {
      const backend = new GondolinBackend({
        artifactStore: new RuntimeArtifactStore(join(dir, 'artifacts')),
        artifactManifest: manifest,
        buildArtifact: async root => { await writeFile(join(root, 'bundle.tgz'), payload) },
        checkpointPath: join(dir, 'checkpoint.qcow2'), workspacePath: join(dir, 'workspace'), memoryMiB: 512, cpuCount: 1,
        createVm: async () => ({
          exec: (_command, options) => ({
            output: async function * () {
              await new Promise<void>((resolve, reject) => {
                if (options.signal?.aborted) reject(new Error('GONDOLIN_CANCELLED'))
                else options.signal?.addEventListener('abort', () => reject(new Error('GONDOLIN_CANCELLED')), { once: true })
              })
            },
            then: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
          } as never),
          close: async () => { closed += 1 },
        }),
        installArtifact: false,
      })
      await backend.prepare()
      await backend.start()
      const signal = new AbortController()
      const execution = backend.executeArgv(['--interactive'], { signal: signal.signal })
      signal.abort()
      await expect(execution).rejects.toThrow('GONDOLIN_CANCELLED')
      expect(closed).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
