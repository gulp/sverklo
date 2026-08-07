import { describe, expect, it } from 'vitest'
import { buildGuestExtension, buildVmpiConfig, newSyntheticBrokerHostname, type VmpiBrokerConfig } from './vmpi-config.js'

function broker (): VmpiBrokerConfig {
  return { host: newSyntheticBrokerHostname(), port: 35_229, runId: 'run-1', leaseId: 'lease-1', leaseExpiresAt: Date.now() + 10_000, token: 'a'.repeat(64), modelId: 'glm-5.2' }
}

describe('VMPI guest configuration', () => {
  it('creates a deny-all config with only the broker service and extension mount', () => {
    const value = buildVmpiConfig(broker(), '/tmp/extension-dir')
    expect(value.network.policy).toBe('deny-all')
    expect(value.network.localServices).toHaveLength(1)
    expect(value.mounts).toEqual([{ host: '/tmp/extension-dir', guest: '/root/.pi/agent/extensions' }])
  })

  it('does not generate shell commands and rejects invalid or expired leases', () => {
    const extension = buildGuestExtension(broker())
    expect(extension).toContain("pi.on('session_start'")
    expect(extension).not.toContain('/bin/sh')
    expect(() => buildVmpiConfig({ ...broker(), host: '127.0.0.1' }, '/tmp/extension-dir')).toThrow('synthetic')
    expect(() => buildGuestExtension({ ...broker(), leaseExpiresAt: Date.now() - 1 })).toThrow('expired')
  })
})
