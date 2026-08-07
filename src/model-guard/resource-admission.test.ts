import { describe, expect, it } from 'vitest'
import { ResourceAdmission } from './resource-admission.js'

describe('ResourceAdmission', () => {
  it('enforces concurrency, memory, CPU, and idempotent release', () => {
    const admission = new ResourceAdmission({ maxConcurrent: 1, memoryMiB: 512, cpuCount: 2 })
    const lease = admission.acquire(512, 2)
    expect(admission.snapshot).toEqual({ active: 1, allocatedMemoryMiB: 512, queued: 0 })
    expect(() => admission.acquire(1, 1)).toThrow('RESOURCE_LIMIT_EXCEEDED')
    lease.release()
    lease.release()
    expect(admission.snapshot).toEqual({ active: 0, allocatedMemoryMiB: 0, queued: 0 })
    expect(() => admission.acquire(513, 1)).toThrow('RESOURCE_LIMIT_EXCEEDED')
    expect(() => admission.acquire(1, 3)).toThrow('RESOURCE_LIMIT_EXCEEDED')
  })

  it('queues one waiter and rejects queue overflow or expiry deterministically', async () => {
    const admission = new ResourceAdmission({ maxConcurrent: 1, memoryMiB: 512, cpuCount: 1, maxQueue: 1 })
    const first = admission.acquire(512, 1)
    const queued = admission.acquireQueued(512, 1, 500)
    await expect(admission.acquireQueued(512, 1, 500)).rejects.toThrow('RESOURCE_CAPACITY')
    first.release()
    const second = await queued
    second.release()
  })

  it('reports a bounded queue wait expiry', async () => {
    const admission = new ResourceAdmission({ maxConcurrent: 1, memoryMiB: 512, cpuCount: 1, maxQueue: 1 })
    const first = admission.acquire(512, 1)
    await expect(admission.acquireQueued(512, 1, 10)).rejects.toThrow('wait expired')
    first.release()
  })

  it('leaves no active allocation after a 100-run sequential leak soak', () => {
    const admission = new ResourceAdmission({ maxConcurrent: 2, memoryMiB: 1_024, cpuCount: 2 })
    for (let index = 0; index < 100; index += 1) {
      const lease = admission.acquire(512, 1)
      lease.release()
    }
    expect(admission.snapshot).toEqual({ active: 0, allocatedMemoryMiB: 0, queued: 0 })
  })
})
