import { describe, expect, it } from 'vitest'
import { normalizeModelIdentity, UnsupportedModelError } from './model-identity.js'

describe('normalizeModelIdentity', () => {
  it.each(['glm-5.2', 'deepseek-v4-flash'])('accepts canonical ID %s', id => {
    expect(normalizeModelIdentity(id)).toBe(id)
  })

  it('accepts runtime metadata with a canonical id', () => {
    expect(normalizeModelIdentity({ provider: 'zai', id: 'glm-5.2' })).toBe('glm-5.2')
  })

  it.each([
    undefined,
    null,
    '',
    'GLM-5.2',
    'glm-5',
    'openai/glm-5.2',
    { provider: 'deepseek' },
    { id: 'deepseek-v4-flash-alias', provider: 'deepseek', alias: 'fast' },
  ])('rejects ambiguous or unsupported metadata %#', metadata => {
    expect(() => normalizeModelIdentity(metadata)).toThrow(UnsupportedModelError)
  })
})
