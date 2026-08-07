import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { FakeBackend } from './backend.js'
import { ResourceAdmission } from './resource-admission.js'
import { VmpiRun } from './vmpi-run.js'
import { WorkspacePolicy } from './workspace-policy.js'

const execFileAsync = promisify(execFile)

describe('VmpiRun', () => {
  it('composes a host broker, generated guest config, backend, and cleanup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-vmpi-run-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    const extensionDirectory = join(dir, 'extension')
    try {
      await execFileAsync('br', ['init', '--prefix', 'vmpirun', '--json'], { cwd: workDir, timeout: 10_000 })
      writeFileSync(join(workDir, 'source.ts'), 'export const source = true\n')
      const bead = JSON.parse((await execFileAsync('br', ['create', '--title', 'VMPI tracer leaf', '--type', 'task', '--assignee', 'glm-5.2', '--json'], { cwd: workDir, timeout: 10_000 })).stdout) as { id: string }
      const backend = new FakeBackend()
      const run = new VmpiRun({
        dbPath: join(workDir, '.beads', 'beads.db'),
        model: () => 'glm-5.2',
        extensionDirectory,
        memoryMiB: 512,
        cpuCount: 1,
        resourceAdmission: new ResourceAdmission({ maxConcurrent: 1, memoryMiB: 512, cpuCount: 1 }),
        backend,
        workspace: new WorkspacePolicy({ sourceRoot: workDir, exportRoot: join(dir, 'workspace-export') }),
      })
      await run.start()
      expect(run.state).toBe('active')
      expect(run.guestConfig?.network.policy).toBe('deny-all')
      expect(run.guestConfig?.network.localServices[0].hostname).toMatch(/\.local$/)
      expect(run.guestConfig?.mounts.some(mount => mount.guest === '/workspace')).toBe(true)
      expect(backend.configured?.guestMounts['/root/.pi/agent/extensions']).toBe(extensionDirectory)
      const service = run.guestConfig!.network.localServices[0]
      expect(backend.configured?.tcpHosts[`${service.hostname}:${service.port}`]).toMatch(/^127\.0\.0\.1:\d+$/)
      expect(existsSync(join(dir, 'workspace-export', '.beads'))).toBe(false)
      expect(readFileSync(join(extensionDirectory, 'model-guard.mjs'), 'utf8')).toContain('MODEL_NOT_SUPPORTED')
      const ready = await run.client().request('ready', { id: 'glm-5.2' }) as { eligible: Array<{ id: string }> }
      expect(ready.eligible.map(item => item.id)).toContain(bead.id)
      await run.executeArgv(['$(touch', '/tmp/should-not-run)', 'a b'])
      expect(backend.commands).toEqual([['$(touch', '/tmp/should-not-run)', 'a b']])
      await expect(run.execute({ argv: ['--version'] })).resolves.toMatchObject({ outcome: 'completed', exitCode: 0 })
      await run.commit()
      expect(run.state).toBe('committed')
      expect(existsSync(join(dir, 'workspace-export'))).toBe(false)
      expect(backend.stops).toEqual([false])
      expect(run.result).toMatchObject({ outcome: 'committed', event_count: 7 })
      await expect(run.stop('graceful')).resolves.toEqual({ mode: 'graceful', leaked: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
