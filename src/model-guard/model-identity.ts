/** Canonical model IDs accepted by the model-aware Beads broker. */
export const SUPPORTED_MODEL_IDS = ['glm-5.2', 'deepseek-v4-flash'] as const

export type SupportedModelId = typeof SUPPORTED_MODEL_IDS[number]

/** Thrown when runtime metadata cannot identify one supported model exactly. */
export class UnsupportedModelError extends Error {
  readonly code = 'MODEL_NOT_SUPPORTED'

  constructor (value: unknown) {
    const rendered = typeof value === 'string' ? value : JSON.stringify(value)
    super(`Unsupported or ambiguous model identity: ${rendered ?? '<missing>'}`)
    this.name = 'UnsupportedModelError'
  }
}

/**
 * Normalize runtime model metadata to the exact Beads assignee ID.
 *
 * Aliases, provider-only values, prompt text, and missing values are rejected
 * rather than guessed. The caller must pass the live model metadata for each
 * authorization-sensitive operation.
 */
export function normalizeModelIdentity (metadata: unknown): SupportedModelId {
  const candidate = typeof metadata === 'string'
    ? metadata
    : isModelMetadata(metadata)
      ? metadata.id
      : undefined

  if (candidate === 'glm-5.2' || candidate === 'deepseek-v4-flash') return candidate
  throw new UnsupportedModelError(metadata)
}

function isModelMetadata (value: unknown): value is { id: string } {
  return typeof value === 'object' && value !== null &&
    typeof (value as { id?: unknown }).id === 'string'
}
