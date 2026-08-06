import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { BeadsBroker, BrokerError } from './beads-broker.js'

const execFileAsync = promisify(execFile)

async function br (dbPath: string, args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync('br', [...args, '--db', dbPath, '--json'], {
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    cwd,
  })
  return result.stdout
}

describe('BeadsBroker', () => {
  it('filters and claims only the live model assignment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-model-guard-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    const dbPath = join(workDir, '.beads', 'beads.db')
    try {
      await execFileAsync('br', ['init', '--prefix', 'tracer', '--json'], { cwd: workDir, timeout: 10_000 })
      const glm = JSON.parse(await br(dbPath, ['create', '--title', 'GLM leaf', '--type', 'task', '--assignee', 'glm-5.2'])) as { id: string }
      await br(dbPath, ['create', '--title', 'DeepSeek leaf', '--type', 'task', '--assignee', 'deepseek-v4-flash'])

      const broker = new BeadsBroker({ model: { provider: 'zai', id: 'glm-5.2' }, dbPath })
      const ready = await broker.readyForModel()
      expect(ready.eligible.map(bead => bead.id)).toEqual([glm.id])
      expect(ready.otherModel).toHaveLength(1)

      const claimed = await broker.claim(glm.id)
      expect(claimed).toMatchObject({ id: glm.id, status: 'in_progress', assignee: 'glm-5.2' })

      await expect(broker.claim(glm.id)).rejects.toMatchObject<Partial<BrokerError>>({
        code: 'AUTHORIZATION_DENIED',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a wrong-model claim before mutation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-model-guard-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    const dbPath = join(workDir, '.beads', 'beads.db')
    try {
      await execFileAsync('br', ['init', '--prefix', 'tracer', '--json'], { cwd: workDir, timeout: 10_000 })
      const deepseek = JSON.parse(await br(dbPath, ['create', '--title', 'DeepSeek leaf', '--type', 'task', '--assignee', 'deepseek-v4-flash'])) as { id: string }
      const broker = new BeadsBroker({ model: 'glm-5.2', dbPath })

      await expect(broker.claim(deepseek.id)).rejects.toMatchObject<Partial<BrokerError>>({
        code: 'AUTHORIZATION_DENIED',
      })
      const show = JSON.parse(await br(dbPath, ['show', deepseek.id])) as Array<{ status: string; assignee: string }>
      expect(show[0]).toMatchObject({ status: 'open', assignee: 'deepseek-v4-flash' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('re-reads a model switch before mutation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-model-guard-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    const dbPath = join(workDir, '.beads', 'beads.db')
    try {
      await execFileAsync('br', ['init', '--prefix', 'tracer', '--json'], { cwd: workDir, timeout: 10_000 })
      const glm = JSON.parse(await br(dbPath, ['create', '--title', 'GLM leaf', '--type', 'task', '--assignee', 'glm-5.2'])) as { id: string }
      let reads = 0
      const broker = new BeadsBroker({
        model: () => reads++ === 0 ? 'glm-5.2' : 'deepseek-v4-flash',
        dbPath,
      })
      await expect(broker.claim(glm.id)).rejects.toMatchObject<Partial<BrokerError>>({
        code: 'AUTHORIZATION_DENIED',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed when br output is not JSON', async () => {
    const broker = new BeadsBroker({ model: 'glm-5.2', brCommand: 'printf' })
    await expect(broker.readyForModel()).rejects.toMatchObject<Partial<BrokerError>>({
      code: 'BEADS_MALFORMED',
    })
  })
})
