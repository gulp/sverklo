import { randomBytes } from 'node:crypto'

export const GUARD_PROTOCOL_VERSION = 1
export const MAX_FRAME_BYTES = 64 * 1024

export type GuardOperation = 'ready' | 'status' | 'claim'

export interface GuardRequest {
  version: typeof GUARD_PROTOCOL_VERSION
  runId: string
  leaseId: string
  leaseExpiresAt: number
  requestId: string
  token: string
  model: unknown
  operation: GuardOperation
  beadId?: string
}

export interface GuardResponse {
  version: typeof GUARD_PROTOCOL_VERSION
  requestId: string
  ok: boolean
  data?: unknown
  error?: {
    code: string
    message: string
  }
}

export function newCapabilityToken (): string {
  return randomBytes(32).toString('hex')
}

export function encodeFrame (value: unknown): Buffer {
  const frame = Buffer.from(JSON.stringify(value) + '\n', 'utf8')
  if (frame.byteLength > MAX_FRAME_BYTES) throw new RangeError('guard frame exceeds maximum size')
  return frame
}

export function decodeFrame (line: string): GuardRequest {
  if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) throw new Error('guard frame exceeds maximum size')
  const value: unknown = JSON.parse(line)
  if (!isRecord(value) || value.version !== GUARD_PROTOCOL_VERSION ||
      typeof value.runId !== 'string' || value.runId.length === 0 || value.runId.length > 128 ||
      typeof value.leaseId !== 'string' || value.leaseId.length === 0 || value.leaseId.length > 128 ||
      typeof value.leaseExpiresAt !== 'number' || !Number.isSafeInteger(value.leaseExpiresAt) || value.leaseExpiresAt <= 0 ||
      typeof value.requestId !== 'string' || value.requestId.length === 0 || value.requestId.length > 128 ||
      typeof value.token !== 'string' || value.token.length === 0 || value.token.length > 256 ||
      (value.operation !== 'ready' && value.operation !== 'status' && value.operation !== 'claim')) {
    throw new Error('invalid guard request')
  }
  if (value.operation !== 'ready' && typeof value.beadId !== 'string') {
    throw new Error('beadId is required for this operation')
  }
  return value as unknown as GuardRequest
}

export function decodeResponse (line: string): GuardResponse {
  if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) throw new Error('guard frame exceeds maximum size')
  const value: unknown = JSON.parse(line)
  if (!isRecord(value) || value.version !== GUARD_PROTOCOL_VERSION ||
      typeof value.requestId !== 'string' || value.requestId.length === 0 || value.requestId.length > 128 ||
      typeof value.ok !== 'boolean') {
    throw new Error('invalid guard response')
  }
  if (!value.ok && (!isRecord(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string')) {
    throw new Error('invalid guard error response')
  }
  return value as unknown as GuardResponse
}

function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
