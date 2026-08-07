import { describe, expect, it } from 'vitest'
import { RunQuotas } from './run-quotas.js'

describe('RunQuotas', () => {
  it('tracks independent bounded counters', () => {
    const quotas = new RunQuotas({ stdoutBytes: 10, stderrBytes: 10, workspaceFiles: 2, workspaceBytes: 20, artifactBytes: 30 })
    quotas.consume('stdoutBytes', 10)
    quotas.consume('workspaceFiles', 1)
    expect(quotas.snapshot()).toMatchObject({ stdoutBytes: 10, workspaceFiles: 1, stderrBytes: 0 })
  })

  it('fails closed when a counter exceeds its limit', () => {
    const quotas = new RunQuotas({ stdoutBytes: 10, stderrBytes: 10, workspaceFiles: 2, workspaceBytes: 20, artifactBytes: 30 })
    expect(() => quotas.consume('workspaceBytes', 21)).toThrow('QUOTA_EXCEEDED')
    expect(() => quotas.consume('stdoutBytes', -1)).toThrow('QUOTA_INVALID')
  })
})
