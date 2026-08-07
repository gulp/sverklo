export type GuardMode = 'observe' | 'warn' | 'enforce'
export type BackendMode = 'direct' | 'vmpi'

export interface RunPolicy {
  guardMode: GuardMode
  backend: BackendMode
  explicitFallback: boolean
}

export function resolveRunPolicy (env: Record<string, string | undefined> = process.env): RunPolicy {
  const guardMode = parseGuardMode(env.PI_BEADS_GUARD_MODE)
  const backend = parseBackend(env.PI_BEADS_GUARD_BACKEND)
  return { guardMode, backend, explicitFallback: env.PI_BEADS_GUARD_FALLBACK === '1' }
}

export function assertFallbackAllowed (policy: RunPolicy, requestedBackend: BackendMode): void {
  if (requestedBackend === policy.backend) return
  if (!policy.explicitFallback) throw new Error('BACKEND_FALLBACK_REQUIRES_EXPLICIT_OPT_IN')
  if (policy.guardMode === 'enforce') throw new Error('BACKEND_FALLBACK_REQUIRES_NEW_EXPLICIT_RUN')
}

function parseGuardMode (value: string | undefined): GuardMode {
  if (value == null || value === 'enforce') return 'enforce'
  if (value === 'observe' || value === 'warn') return value
  throw new Error(`INVALID_GUARD_MODE: ${value}`)
}

function parseBackend (value: string | undefined): BackendMode {
  if (value == null || value === 'direct') return 'direct'
  if (value === 'vmpi') return value
  throw new Error(`INVALID_BACKEND: ${value}`)
}
