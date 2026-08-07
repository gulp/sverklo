import { describe, expect, it } from 'vitest'
import { validateGondolinMounts } from './gondolin-factory.js'

describe('Gondolin mount policy', () => {
  it('allows only staged VMPI paths', () => {
    expect(() => validateGondolinMounts({ '/workspace': '/tmp/staged', '/root/.pi/agent/extensions': '/tmp/ext' })).not.toThrow()
    expect(() => validateGondolinMounts({ '/': '/tmp/staged' })).toThrow('not allowlisted')
    expect(() => validateGondolinMounts({ '/workspace': 'relative' })).toThrow('path is invalid')
  })
})
