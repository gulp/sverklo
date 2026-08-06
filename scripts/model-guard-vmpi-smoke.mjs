#!/usr/bin/env node

import { access, constants } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const correlationId = `vmpi-${Date.now().toString(36)}`

function event (step, result, details = {}) {
  console.log(JSON.stringify({ correlation_id: correlationId, step, result, ...details }))
}

async function main () {
  try {
    await access('/dev/kvm', constants.R_OK | constants.W_OK)
  } catch {
    event('prerequisite.kvm', 'infrastructure_unavailable', {
      reason_code: 'KVM_UNAVAILABLE',
      message: 'vmpi requires readable and writable /dev/kvm; refusing slow TCG fallback',
    })
    process.exitCode = 3
    return
  }

  const command = process.env.VMPI_COMMAND ?? 'vmpi'
  try {
    const result = await execFileAsync(command, ['status'], {
      timeout: Number(process.env.VMPI_STATUS_TIMEOUT_MS ?? 10_000),
      maxBuffer: 1024 * 1024,
    })
    event('vmpi.status', 'ok', { command, output: result.stdout.trim() })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    event('vmpi.status', 'infrastructure_unavailable', {
      reason_code: 'VMPI_UNAVAILABLE',
      command,
      message: detail,
    })
    process.exitCode = 3
    return
  }

  event('vmpi.tracer', 'not_run', {
    reason_code: 'GUARD_EXTENSION_NOT_INSTALLED',
    message: 'The full direct-vmpi parity path requires the model guard Pi extension and broker endpoint.',
  })
  process.exitCode = 3
}

await main()
