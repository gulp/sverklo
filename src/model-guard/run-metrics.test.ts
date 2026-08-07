import { describe, expect, it } from 'vitest'
import { RunMetrics } from './run-metrics.js'

describe('RunMetrics', () => {
  it('records bounded latency samples without exposing mutable state', () => {
    const metrics = new RunMetrics()
    metrics.observe('startupMs', 12)
    metrics.observe('startupMs', 8)
    expect(metrics.snapshot().startupMs).toEqual({ count: 2, totalMs: 20, maxMs: 12 })
  })

  it('rejects invalid latency values', () => {
    expect(() => new RunMetrics().observe('cleanupMs', -1)).toThrow('METRIC_INVALID')
  })
})
