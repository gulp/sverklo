export interface ResourceBudget {
  maxConcurrent: number
  memoryMiB: number
  cpuCount: number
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

  constructor (private readonly budget: ResourceBudget) {
    if (!Number.isInteger(budget.maxConcurrent) || budget.maxConcurrent < 1 ||
        !Number.isInteger(budget.memoryMiB) || budget.memoryMiB < 1 ||
        !Number.isInteger(budget.cpuCount) || budget.cpuCount < 1) throw new RangeError('invalid resource budget')
  }

  get snapshot (): { active: number; allocatedMemoryMiB: number } {
    return { active: this.active, allocatedMemoryMiB: this.allocatedMemory }
  }

  acquire (memoryMiB: number, cpuCount: number): ResourceLease {
    if (!Number.isInteger(memoryMiB) || memoryMiB < 1 || !Number.isInteger(cpuCount) || cpuCount < 1) throw new Error('RESOURCE_INVALID: VM resource request is invalid')
    if (this.active >= this.budget.maxConcurrent || this.allocatedMemory + memoryMiB > this.budget.memoryMiB || cpuCount > this.budget.cpuCount) throw new Error('RESOURCE_LIMIT_EXCEEDED: VM admission budget exhausted')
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
      },
    }
  }
}
