import { describe, expect, it } from 'vitest'
import { ResourceAdmission } from './resource-admission.js'

describe('ResourceAdmission', () => {
  it('enforces concurrency, memory, CPU, and idempotent release', () => {
    const admission = new ResourceAdmission({ maxConcurrent: 1, memoryMiB: 512, cpuCount: 2 })
    const lease = admission.acquire(512, 2)
    expect(admission.snapshot).toEqual({ active: 1, allocatedMemoryMiB: 512 })
    expect(() => admission.acquire(1, 1)).toThrow('RESOURCE_LIMIT_EXCEEDED')
    lease.release()
    lease.release()
    expect(admission.snapshot).toEqual({ active: 0, allocatedMemoryMiB: 0 })
    expect(() => admission.acquire(513, 1)).toThrow('RESOURCE_LIMIT_EXCEEDED')
    expect(() => admission.acquire(1, 3)).toThrow('RESOURCE_LIMIT_EXCEEDED')
  })
})
