export interface ResourceBudget {
  maxConcurrent: number
  memoryMiB: number
  cpuCount: number
  maxQueue?: number
}

export interface ResourceLease {
  readonly memoryMiB: number
  readonly cpuCount: number
  release (): void
}

/** Bounds VM admission without relying on a VM runtime to self-limit. */
export class ResourceAdmission {
  private active = 0
  private allocatedMemory = 0
  private readonly waiters: Array<{
    memoryMiB: number
    cpuCount: number
    resolve: (lease: ResourceLease) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []

  constructor (private readonly budget: ResourceBudget) {
    if (!Number.isInteger(budget.maxConcurrent) || budget.maxConcurrent < 1 ||
        !Number.isInteger(budget.memoryMiB) || budget.memoryMiB < 1 ||
        !Number.isInteger(budget.cpuCount) || budget.cpuCount < 1 ||
        (budget.maxQueue != null && (!Number.isInteger(budget.maxQueue) || budget.maxQueue < 0))) throw new RangeError('invalid resource budget')
  }

  get snapshot (): { active: number; allocatedMemoryMiB: number; queued: number } {
    return { active: this.active, allocatedMemoryMiB: this.allocatedMemory, queued: this.waiters.length }
  }

  acquire (memoryMiB: number, cpuCount: number): ResourceLease {
    if (!Number.isInteger(memoryMiB) || memoryMiB < 1 || !Number.isInteger(cpuCount) || cpuCount < 1) throw new Error('RESOURCE_INVALID: VM resource request is invalid')
    if (!this.canAcquire(memoryMiB, cpuCount)) throw new Error('RESOURCE_LIMIT_EXCEEDED: VM admission budget exhausted')
    this.active += 1
    this.allocatedMemory += memoryMiB
    let released = false
    return {
      memoryMiB,
      cpuCount,
      release: () => {
        if (released) return
        released = true
        this.active -= 1
        this.allocatedMemory -= memoryMiB
        this.drain()
      },
    }
  }

  async acquireQueued (memoryMiB: number, cpuCount: number, waitMs: number): Promise<ResourceLease> {
    if (!Number.isInteger(memoryMiB) || memoryMiB < 1 || !Number.isInteger(cpuCount) || cpuCount < 1) throw new Error('RESOURCE_INVALID: VM resource request is invalid')
    if (this.canAcquire(memoryMiB, cpuCount)) return this.acquire(memoryMiB, cpuCount)
    if (!Number.isInteger(waitMs) || waitMs < 1) throw new Error('RESOURCE_INVALID: waitMs must be positive')
    const maxQueue = this.budget.maxQueue ?? 0
    if (this.waiters.length >= maxQueue) throw new Error('RESOURCE_CAPACITY: admission queue is full')
    return await new Promise<ResourceLease>((resolve, reject) => {
      const waiter = {
        memoryMiB,
        cpuCount,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(new Error('RESOURCE_CAPACITY: admission queue wait expired'))
        }, waitMs),
      }
      this.waiters.push(waiter)
    })
  }

  private canAcquire (memoryMiB: number, cpuCount: number): boolean {
    return this.active < this.budget.maxConcurrent &&
      this.allocatedMemory + memoryMiB <= this.budget.memoryMiB &&
      cpuCount <= this.budget.cpuCount
  }

  private drain (): void {
    for (let index = 0; index < this.waiters.length; index += 1) {
      const waiter = this.waiters[index]
      if (!this.canAcquire(waiter.memoryMiB, waiter.cpuCount)) continue
      this.waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(this.acquire(waiter.memoryMiB, waiter.cpuCount))
      index -= 1
    }
  }
}
