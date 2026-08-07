import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { BrokerClient } from './broker-client.js'
import { BrokerServer } from './broker-server.js'
import { encodeFrame } from './protocol.js'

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

  it('rejects expired leases and deduplicates identical request IDs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-broker-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    let server: BrokerServer | undefined
    try {
      await execFileAsync('br', ['init', '--prefix', 'transport', '--json'], { cwd: workDir, timeout: 10_000 })
      server = new BrokerServer({ model: () => 'glm-5.2', dbPath: join(workDir, '.beads', 'beads.db'), timeoutMs: 100 })
      const endpoint = await server.listen()
      await new Promise(resolve => setTimeout(resolve, 650))
      await expect(new BrokerClient(endpoint).request('ready', 'glm-5.2')).rejects.toThrow('LEASE_EXPIRED')

      await server.close()
      server = new BrokerServer({ model: () => 'glm-5.2', dbPath: join(workDir, '.beads', 'beads.db') })
      const live = await server.listen()
      const request = encodeFrame({
        version: 1,
        runId: live.runId,
        leaseId: live.leaseId,
        leaseExpiresAt: live.leaseExpiresAt,
        requestId: 'duplicate-ready',
        token: live.token,
        model: 'glm-5.2',
        operation: 'ready',
      })
      const responses = await new Promise<string[]>((resolve, reject) => {
        const socket = connect(live.port, live.host)
        let buffer = ''
        const lines: string[] = []
        const timer = setTimeout(() => reject(new Error('duplicate request test timed out')), 2_000)
        socket.setEncoding('utf8')
        socket.on('error', reject)
        socket.on('data', chunk => {
          buffer += chunk
          let newline = buffer.indexOf('\n')
          while (newline >= 0) {
            lines.push(buffer.slice(0, newline))
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf('\n')
          }
          if (lines.length === 2) {
            clearTimeout(timer)
            socket.destroy()
            resolve(lines)
          }
        })
        socket.on('connect', () => socket.write(Buffer.concat([request, request])))
      })
      expect(responses).toHaveLength(2)
      expect(JSON.parse(responses[0])).toEqual(JSON.parse(responses[1]))

    } finally {
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds request rate and retained duplicate results', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-broker-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    let server: BrokerServer | undefined
    try {
      await execFileAsync('br', ['init', '--prefix', 'transport', '--json'], { cwd: workDir, timeout: 10_000 })
      server = new BrokerServer({
        model: () => 'glm-5.2',
        dbPath: join(workDir, '.beads', 'beads.db'),
        maxRequestsPerSecond: 1,
        maxRetainedRequests: 1,
      })
      const endpoint = await server.listen()
      await expect(new BrokerClient(endpoint).request('ready', 'glm-5.2')).resolves.toBeDefined()
      await expect(new BrokerClient(endpoint).request('ready', 'glm-5.2')).rejects.toThrow('QUOTA_EXCEEDED')
    } finally {
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects connections above the per-run connection limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-broker-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    let server: BrokerServer | undefined
    let first: ReturnType<typeof connect> | undefined
    try {
      await execFileAsync('br', ['init', '--prefix', 'transport', '--json'], { cwd: workDir, timeout: 10_000 })
      server = new BrokerServer({ model: () => 'glm-5.2', dbPath: join(workDir, '.beads', 'beads.db'), maxConnections: 1 })
      const endpoint = await server.listen()
      first = connect(endpoint.port, endpoint.host)
      await new Promise<void>((resolve, reject) => {
        first!.once('connect', () => resolve())
        first!.once('error', reject)
      })
      const second = connect(endpoint.port, endpoint.host)
      await new Promise<void>((resolve, reject) => {
        second.once('close', () => resolve())
        second.once('error', reject)
      })
    } finally {
      first?.destroy()
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects requests above the in-flight limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-broker-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir)
    const slowBr = join(dir, 'slow-br.mjs')
    writeFileSync(slowBr, '#!/usr/bin/env node\nsetTimeout(() => process.stdout.write(\'[]\'), 250)\n')
    chmodSync(slowBr, 0o755)
    let server: BrokerServer | undefined
    try {
      await execFileAsync('br', ['init', '--prefix', 'transport', '--json'], { cwd: workDir, timeout: 10_000 })
      server = new BrokerServer({
        model: () => 'glm-5.2',
        brCommand: slowBr,
        dbPath: join(workDir, '.beads', 'beads.db'),
        maxInFlight: 1,
        maxRequestsPerSecond: 10,
      })
      const endpoint = await server.listen()
      const first = new BrokerClient(endpoint).request('ready', 'glm-5.2')
      await new Promise(resolve => setTimeout(resolve, 25))
      await expect(new BrokerClient(endpoint).request('ready', 'glm-5.2')).rejects.toThrow('QUOTA_EXCEEDED')
      await expect(first).resolves.toEqual({ eligible: [], otherModel: [] })
    } finally {
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
