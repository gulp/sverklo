import { describe, expect, it } from 'vitest'
import { assertFallbackAllowed, resolveRunPolicy } from './policy.js'

describe('run policy', () => {
  it('defaults to enforce/direct and rejects implicit fallback', () => {
    const policy = resolveRunPolicy({})
    expect(policy).toEqual({ guardMode: 'enforce', backend: 'direct', explicitFallback: false })
    expect(() => assertFallbackAllowed({ ...policy, backend: 'vmpi' }, 'direct')).toThrow('EXPLICIT')
  })

  it('requires a separate explicit enforce-mode fallback run', () => {
    const policy = resolveRunPolicy({ PI_BEADS_GUARD_MODE: 'enforce', PI_BEADS_GUARD_BACKEND: 'vmpi', PI_BEADS_GUARD_FALLBACK: '1' })
    expect(() => assertFallbackAllowed(policy, 'direct')).toThrow('NEW_EXPLICIT_RUN')
    expect(resolveRunPolicy({ PI_BEADS_GUARD_MODE: 'warn', PI_BEADS_GUARD_BACKEND: 'vmpi', PI_BEADS_GUARD_FALLBACK: '1' }).backend).toBe('vmpi')
  })
})
