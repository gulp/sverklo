export interface RunQuotaLimits {
  stdoutBytes: number
  stderrBytes: number
  workspaceFiles: number
  workspaceBytes: number
  artifactBytes: number
}

export type RunQuotaName = keyof RunQuotaLimits

/** Monotonic per-run counters that fail closed at a configured limit. */
export class RunQuotas {
  private readonly used: Record<RunQuotaName, number> = {
    stdoutBytes: 0,
    stderrBytes: 0,
    workspaceFiles: 0,
    workspaceBytes: 0,
    artifactBytes: 0,
  }

  constructor (private readonly limits: RunQuotaLimits) {
    for (const value of Object.values(limits)) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('QUOTA_INVALID: limits must be positive safe integers')
    }
  }

  consume (name: RunQuotaName, amount: number): void {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError('QUOTA_INVALID: amount must be a non-negative safe integer')
    const next = this.used[name] + amount
    if (next > this.limits[name]) throw new Error(`QUOTA_EXCEEDED: ${name} limit exceeded`)
    this.used[name] = next
  }

  snapshot (): Readonly<Record<RunQuotaName, number>> {
    return { ...this.used }
  }
}
