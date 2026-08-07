#!/usr/bin/env node

import { access, constants, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { VmCheckpoint } from '@earendil-works/gondolin'

const execFileAsync = promisify(execFile)
const correlationId = `vmpi-${Date.now().toString(36)}`

function event (step, result, details = {}) {
  console.log(JSON.stringify({ correlation_id: correlationId, step, result, ...details }))
}

async function memlockBytes () {
  try {
    const limits = await readFile('/proc/self/limits', 'utf8')
    const line = limits.split('\n').find(value => value.startsWith('Max locked memory'))
    const match = line?.trim().match(/Max locked memory\s+(\d+)\s+(\d+)\s+(bytes|kbytes)$/)
    if (match == null) return undefined
    const multiplier = match[3] === 'kbytes' ? 1024 : 1
    return { soft: Number(match[1]) * multiplier, hard: Number(match[2]) * multiplier }
  } catch { return undefined }
}

async function main () {
  const failures = []
  event('prerequisite.memlock', 'observed', { limit_bytes: await memlockBytes() })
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

  try {
    const qemuCommand = process.env.QEMU_COMMAND ?? 'qemu-system-x86_64'
    const qemu = await execFileAsync(qemuCommand, ['--version'], {
      timeout: Number(process.env.VMPI_STATUS_TIMEOUT_MS ?? 10_000),
      maxBuffer: 1024 * 1024,
    })
    event('prerequisite.qemu', 'ok', { command: qemuCommand, output: qemu.stdout.trim().split('\n')[0] })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    event('prerequisite.qemu', 'infrastructure_unavailable', { reason_code: 'QEMU_UNAVAILABLE', message: detail })
    failures.push('QEMU_UNAVAILABLE')
  }

  try {
    const qemuImgCommand = process.env.QEMU_IMG_COMMAND ?? 'qemu-img'
    const qemuImg = await execFileAsync(qemuImgCommand, ['--version'], {
      timeout: Number(process.env.VMPI_STATUS_TIMEOUT_MS ?? 10_000),
      maxBuffer: 1024 * 1024,
    })
    event('prerequisite.qemu-img', 'ok', { command: qemuImgCommand, output: qemuImg.stdout.trim().split('\n')[0] })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const reasonCode = detail.includes('io_uring') || detail.includes('locked') ? 'QEMU_STORAGE_UNAVAILABLE' : 'QEMU_IMG_UNAVAILABLE'
    event('prerequisite.qemu-img', 'infrastructure_unavailable', { reason_code: reasonCode, message: detail })
    failures.push(reasonCode)
  }

  try {
    await import('@earendil-works/gondolin')
    event('prerequisite.gondolin', 'ok', { package: '@earendil-works/gondolin' })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    event('prerequisite.gondolin', 'infrastructure_unavailable', {
      reason_code: 'GONDOLIN_UNAVAILABLE',
      package: '@earendil-works/gondolin',
      message: detail,
    })
    failures.push('GONDOLIN_UNAVAILABLE')
  }

  event('prerequisite.node', 'ok', { version: process.version })
  const stateDir = process.env.VMPI_STATE_DIR
  if (stateDir == null || stateDir.length === 0) {
    event('prerequisite.state', 'infrastructure_unavailable', {
      reason_code: 'STATE_DIR_UNAVAILABLE',
      message: 'Set VMPI_STATE_DIR to a writable run/checkpoint directory',
    })
    failures.push('STATE_DIR_UNAVAILABLE')
  } else {
    try {
      await mkdir(stateDir, { recursive: true })
      await access(stateDir, constants.R_OK | constants.W_OK)
      const probe = `${stateDir}/.vmpi-write-probe-${process.pid}`
      await writeFile(probe, 'ok', { flag: 'wx' })
      await rm(probe, { force: true })
      event('prerequisite.state', 'ok', { path: stateDir })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      event('prerequisite.state', 'infrastructure_unavailable', { reason_code: 'STATE_DIR_UNAVAILABLE', message: detail })
      failures.push('STATE_DIR_UNAVAILABLE')
    }
  }

  const checkpointPath = process.env.VMPI_CHECKPOINT_PATH
  if (checkpointPath == null || checkpointPath.length === 0) {
    event('prerequisite.checkpoint', 'infrastructure_unavailable', {
      reason_code: 'CHECKPOINT_UNAVAILABLE',
      message: 'Set VMPI_CHECKPOINT_PATH to a validated Gondolin checkpoint',
    })
    failures.push('CHECKPOINT_UNAVAILABLE')
  } else {
    try {
      await access(checkpointPath, constants.R_OK)
      const checkpoint = VmCheckpoint.load(checkpointPath)
      event('prerequisite.checkpoint', 'ok', { path: checkpointPath, guest_asset_build_id: checkpoint.guestAssetBuildId })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const reasonCode = detail.includes('trailer') || detail.includes('checkpoint') ? 'CHECKPOINT_INVALID' : 'CHECKPOINT_UNAVAILABLE'
      event('prerequisite.checkpoint', 'infrastructure_unavailable', { reason_code: reasonCode, message: detail })
      failures.push(reasonCode)
    }
  }
  if (failures.length > 0) {
    event('prerequisite.summary', 'infrastructure_unavailable', { reason_codes: failures })
    process.exitCode = 3
    return
  }

  event('vmpi.tracer', 'not_run', {
    reason_code: 'TRACER_NOT_CONFIGURED',
    message: 'The live Gondolin tracer requires a validated checkpoint, generated guard extension, and broker endpoint.',
  })
  process.exitCode = 3
}

await main()
