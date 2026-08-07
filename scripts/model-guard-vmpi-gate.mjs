#!/usr/bin/env node

import { cp, readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const correlationId = `vmpi-gate-${randomUUID()}`
const event = (step, result, details = {}) => console.log(JSON.stringify({ correlation_id: correlationId, step, result, ...details }))
const memlock = (() => {
  try {
    const line = readFileSync('/proc/self/limits', 'utf8').split('\n').find(value => value.startsWith('Max locked memory'))
    const match = line?.trim().match(/Max locked memory\s+(\d+)\s+(\d+)\s+(bytes|kbytes)$/)
    if (match == null) return undefined
    const multiplier = match[3] === 'kbytes' ? 1024 : 1
    return { soft: Number(match[1]) * multiplier, hard: Number(match[2]) * multiplier }
  } catch { return undefined }
})()
const required = ['VMPI_CHECKPOINT_PATH', 'VMPI_ARTIFACT_STORE', 'VMPI_ARTIFACT_MANIFEST', 'VMPI_DB_PATH', 'VMPI_WORKSPACE', 'VMPI_EXTENSION_DIR']
const missing = required.filter(name => !process.env[name])

if (missing.length > 0) {
  event('gate.config', 'infrastructure_unavailable', { reason_code: 'GATE_CONFIG_UNAVAILABLE', missing })
  process.exitCode = 3
} else {
  try {
    execFileSync(process.env.QEMU_IMG_COMMAND ?? 'qemu-img', ['--version'], { stdio: 'ignore' })
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
    event('gate.qemu-img', 'infrastructure_unavailable', { reason_code: 'QEMU_STORAGE_UNAVAILABLE', message, memlock_bytes: memlock })
    process.exitCode = 3
  }
}

if (missing.length === 0 && process.exitCode !== 3) {
  const { GondolinBackend } = await import('../dist/src/model-guard/gondolin-backend.js')
  const { createGondolinVmFactory } = await import('../dist/src/model-guard/gondolin-factory.js')
  const { ResourceAdmission } = await import('../dist/src/model-guard/resource-admission.js')
  const { RuntimeArtifactStore } = await import('../dist/src/model-guard/runtime-artifact-store.js')
  const { VmpiRun } = await import('../dist/src/model-guard/vmpi-run.js')
  const { WorkspacePolicy } = await import('../dist/src/model-guard/workspace-policy.js')
  const model = process.env.VMPI_MODEL ?? 'glm-5.2'
  const memoryMiB = Number(process.env.VMPI_MEMORY_MIB ?? 1024)
  const cpuCount = Number(process.env.VMPI_CPU_COUNT ?? 1)
  const artifactManifest = JSON.parse(await readFile(process.env.VMPI_ARTIFACT_MANIFEST, 'utf8'))
  const buildArtifact = async root => {
    if (process.env.VMPI_ARTIFACT_SOURCE == null) throw new Error('GATE_ARTIFACT_NOT_PREPARED: set VMPI_ARTIFACT_SOURCE or prepopulate VMPI_ARTIFACT_STORE')
    await cp(process.env.VMPI_ARTIFACT_SOURCE, root, { recursive: true, force: false })
  }
  const backend = new GondolinBackend({
    artifactStore: new RuntimeArtifactStore(process.env.VMPI_ARTIFACT_STORE), artifactManifest, buildArtifact,
    checkpointPath: process.env.VMPI_CHECKPOINT_PATH, workspacePath: process.env.VMPI_WORKSPACE, memoryMiB, cpuCount,
    createVm: createGondolinVmFactory({ startTimeoutMs: Number(process.env.VMPI_START_TIMEOUT_MS ?? 30_000), machineType: 'q35' }),
  })
  const run = new VmpiRun({
    dbPath: process.env.VMPI_DB_PATH, model: () => model, extensionDirectory: process.env.VMPI_EXTENSION_DIR,
    memoryMiB, cpuCount, resourceAdmission: new ResourceAdmission({ maxConcurrent: 1, memoryMiB, cpuCount }), backend,
    workspace: new WorkspacePolicy({ sourceRoot: process.env.VMPI_WORKSPACE, exportRoot: `${process.env.VMPI_WORKSPACE}.guest-export` }),
    deadlineMs: Number(process.env.VMPI_DEADLINE_MS ?? 120_000),
  })
  try {
    await run.start()
    const ready = await run.client().request('ready', model)
    event('gate.c.ready', 'ok', { eligible_count: Array.isArray(ready?.eligible) ? ready.eligible.length : 0 })
    const command = await run.execute({ argv: ['--version'], timeoutMs: Number(process.env.VMPI_COMMAND_TIMEOUT_MS ?? 30_000) })
    event('gate.c.pi', command.outcome === 'completed' ? 'ok' : 'failed', { outcome: command.outcome, exit_code: command.exitCode })
    if (command.outcome !== 'completed') throw new Error(`GATE_PI_FAILED: ${command.outcome}`)
    if (process.env.VMPI_GATE_MODE === 'parity') {
      try { await run.client().request('ready', 'deepseek-v4-flash'); throw new Error('GATE_PARITY_WRONG_MODEL_ACCEPTED') } catch (error) {
        if (!String(error).includes('MODEL_NOT_SUPPORTED')) throw error
      }
      event('gate.d.wrong-model', 'ok')
    }
    await run.stop('graceful')
    event('gate.summary', 'ok', { gate: process.env.VMPI_GATE_MODE === 'parity' ? 'D' : 'C' })
  } catch (error) {
    await run.stop('force').catch(() => {})
    const message = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
    event('gate.summary', 'failed', { reason_code: message.split(':', 1)[0], message })
    process.exitCode = 1
  }
}
