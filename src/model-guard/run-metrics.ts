export type RunMetricName = 'queueWaitMs' | 'startupMs' | 'brokerMs' | 'commandMs' | 'mergeMs' | 'cleanupMs'

export interface RunMetricSample {
  count: number
  totalMs: number
  maxMs: number
}

/** Bounded in-process latency counters for run diagnostics and smoke budgets. */
export class RunMetrics {
  private readonly values: Record<RunMetricName, RunMetricSample> = {
    queueWaitMs: { count: 0, totalMs: 0, maxMs: 0 },
    startupMs: { count: 0, totalMs: 0, maxMs: 0 },
    brokerMs: { count: 0, totalMs: 0, maxMs: 0 },
    commandMs: { count: 0, totalMs: 0, maxMs: 0 },
    mergeMs: { count: 0, totalMs: 0, maxMs: 0 },
    cleanupMs: { count: 0, totalMs: 0, maxMs: 0 },
  }

  observe (name: RunMetricName, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) throw new RangeError('METRIC_INVALID: duration must be non-negative')
    const sample = this.values[name]
    sample.count += 1
    sample.totalMs += durationMs
    sample.maxMs = Math.max(sample.maxMs, durationMs)
  }

  snapshot (): Readonly<Record<RunMetricName, RunMetricSample>> {
    return Object.fromEntries(Object.entries(this.values).map(([name, sample]) => [name, { ...sample }])) as Record<RunMetricName, RunMetricSample>
  }
}
