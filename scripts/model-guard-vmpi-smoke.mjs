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
  const failures = []
  try {
    await access('/dev/kvm', constants.R_OK | constants.W_OK)
    event('prerequisite.kvm', 'ok', { path: '/dev/kvm' })
  } catch {
    event('prerequisite.kvm', 'infrastructure_unavailable', {
      reason_code: 'KVM_UNAVAILABLE',
      message: 'vmpi requires readable and writable /dev/kvm; refusing slow TCG fallback',
    })
    failures.push('KVM_UNAVAILABLE')
  }

  const command = process.env.VMPI_COMMAND ?? 'vmpi'
  try {
    const qemu = await execFileAsync(process.env.QEMU_COMMAND ?? 'qemu-system-x86_64', ['--version'], {
      timeout: Number(process.env.VMPI_STATUS_TIMEOUT_MS ?? 10_000),
      maxBuffer: 1024 * 1024,
    })
    event('prerequisite.qemu', 'ok', { command: process.env.QEMU_COMMAND ?? 'qemu-system-x86_64', output: qemu.stdout.trim().split('\n')[0] })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    event('prerequisite.qemu', 'infrastructure_unavailable', { reason_code: 'QEMU_UNAVAILABLE', message: detail })
    failures.push('QEMU_UNAVAILABLE')
  }

  try {
    const result = await execFileAsync(command, ['status'], {
      timeout: Number(process.env.VMPI_STATUS_TIMEOUT_MS ?? 10_000),
      maxBuffer: 1024 * 1024,
    })
    event('prerequisite.vmpi', 'ok', { command, output: result.stdout.trim() })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    event('prerequisite.vmpi', 'infrastructure_unavailable', {
      reason_code: 'VMPI_UNAVAILABLE',
      command,
      message: detail,
    })
    failures.push('VMPI_UNAVAILABLE')
  }

  event('prerequisite.node', 'ok', { version: process.version })
  if (failures.length > 0) {
    event('prerequisite.summary', 'infrastructure_unavailable', { reason_codes: failures })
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
