import { createHttpHooks, RealFSProvider, VmCheckpoint, type VMOptions } from '@earendil-works/gondolin'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import type { GondolinVm, GondolinVmFactory, GondolinVmFactoryOptions } from './gondolin-backend.js'

export interface GondolinFactoryOptions {
  startTimeoutMs?: number
  debugLog?: VMOptions['debugLog']
  machineType?: string
}

const ALLOWED_GUEST_MOUNTS = new Set(['/workspace', '/root/.pi/agent/extensions'])

/** Reject broad or privileged guest mounts before Gondolin receives them. */
export function validateGondolinMounts (mounts: Readonly<Record<string, string>>): void {
  for (const [guestPath, hostPath] of Object.entries(mounts)) {
    if (!ALLOWED_GUEST_MOUNTS.has(guestPath)) throw new Error(`GONDOLIN_INVALID: guest mount is not allowlisted: ${guestPath}`)
    if (!hostPath.startsWith('/') || hostPath.includes('\0')) throw new Error(`GONDOLIN_INVALID: host mount path is invalid: ${guestPath}`)
  }
}

/**
 * Build the supported Gondolin VM seam used by the VMPI backend.
 *
 * Checkpoint loading is deliberately performed here, rather than trusting a
 * path supplied by a caller. The caller must provide a checkpoint that has
 * already passed CheckpointStore and compatibility validation.
 */
export function createGondolinVmFactory (options: GondolinFactoryOptions = {}): GondolinVmFactory {
  return async (runtime: GondolinVmFactoryOptions): Promise<GondolinVm> => {
    validateGondolinMounts(runtime.guestMounts ?? {})
    try {
      await access('/dev/kvm', constants.R_OK | constants.W_OK)
    } catch {
      throw new Error('KVM_UNAVAILABLE: /dev/kvm must be readable and writable for Gondolin VMPI')
    }
    const checkpoint = VmCheckpoint.load(runtime.checkpointPath)
    if (checkpoint.guestAssetBuildId !== runtime.artifact.manifest.gondolinGuestAssetBuildId) {
      throw new Error('GONDOLIN_INVALID: checkpoint and runtime artifact guest assets differ')
    }
    const { httpHooks } = createHttpHooks({ allowedHosts: [] })
    const mounts: Record<string, RealFSProvider> = {
      '/workspace': new RealFSProvider(runtime.workspacePath),
      '/opt/sverklo/runtime-artifact': new RealFSProvider(runtime.artifact.root),
    }
    for (const [guestPath, hostPath] of Object.entries(runtime.guestMounts ?? {})) {
      mounts[guestPath] = new RealFSProvider(hostPath)
    }
    const vm = await checkpoint.resume({
      memory: `${runtime.memoryMiB}M`,
      cpus: runtime.cpuCount,
      startTimeoutMs: options.startTimeoutMs ?? 30_000,
      httpHooks,
      debugLog: options.debugLog,
      sandbox: { vmm: 'qemu', accel: 'kvm', console: 'none', ...(options.machineType == null ? {} : { machineType: options.machineType }) },
      ...(runtime.tcpHosts == null ? {} : { tcp: { hosts: { ...runtime.tcpHosts } } }),
      vfs: { mounts },
    })
    return vm as unknown as GondolinVm
  }
}
