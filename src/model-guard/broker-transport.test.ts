import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { BrokerClient } from './broker-client.js'
import { BrokerServer } from './broker-server.js'

const execFileAsync = promisify(execFile)

async function runBr (workDir: string, args: string[]): Promise<unknown> {
  const result = await execFileAsync('br', [...args, '--json'], { cwd: workDir, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })
  return JSON.parse(result.stdout)
}

describe('authenticated broker transport', () => {
  it('exposes only structured model-authorized operations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-broker-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    let server: BrokerServer | undefined
    try {
      await execFileAsync('br', ['init', '--prefix', 'transport', '--json'], { cwd: workDir, timeout: 10_000 })
      const created = await runBr(workDir, ['create', '--title', 'transport leaf', '--type', 'task', '--assignee', 'glm-5.2']) as { id: string }
      server = new BrokerServer({ model: () => 'glm-5.2', dbPath: join(workDir, '.beads', 'beads.db') })
      const endpoint = await server.listen()
      const client = new BrokerClient(endpoint)

      const ready = await client.request('ready', { provider: 'zai', id: 'glm-5.2' }) as { eligible: Array<{ id: string }> }
      expect(ready.eligible.map(bead => bead.id)).toContain(created.id)
      const claimed = await client.request('claim', 'glm-5.2', created.id) as { id: string; status: string; assignee: string }
      expect(claimed).toMatchObject({ id: created.id, status: 'in_progress', assignee: 'glm-5.2' })

      const wrongModel = new BrokerClient(endpoint)
      await expect(wrongModel.request('ready', 'deepseek-v4-flash')).rejects.toThrow('MODEL_NOT_SUPPORTED')
      const wrongToken = new BrokerClient({ ...endpoint, token: 'wrong-token' })
      await expect(wrongToken.request('ready', 'glm-5.2')).rejects.toThrow('UNAUTHORIZED')
    } finally {
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
