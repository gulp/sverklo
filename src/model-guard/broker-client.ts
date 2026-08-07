import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { decodeResponse, encodeFrame, GUARD_PROTOCOL_VERSION, MAX_FRAME_BYTES, type GuardResponse } from './protocol.js'
import { normalizeModelIdentity } from './model-identity.js'

export interface BrokerClientOptions {
  host: string
  port: number
  token: string
  runId: string
  leaseId: string
  leaseExpiresAt: number
  timeoutMs?: number
}

export type ClaimReconciliation =
  | { outcome: 'claimed'; record: unknown }
  | { outcome: 'ambiguous'; record?: unknown }

/** Transport-only client shared by direct and vmpi Pi adapters. */
export class BrokerClient {
  constructor (private readonly options: BrokerClientOptions) {}

  async request (operation: 'ready' | 'status' | 'claim', model: unknown, beadId?: string): Promise<unknown> {
    const requestId = randomUUID()
    const frame = encodeFrame({
      version: GUARD_PROTOCOL_VERSION,
      runId: this.options.runId,
      leaseId: this.options.leaseId,
      leaseExpiresAt: this.options.leaseExpiresAt,
      requestId,
      token: this.options.token,
      model,
      operation,
      ...(beadId == null ? {} : { beadId }),
    })
    const response = await this.exchange(frame, requestId)
    if (!response.ok) throw new Error(`${response.error?.code ?? 'BROKER_ERROR'}: ${response.error?.message ?? 'request denied'}`)
    return response.data
  }

  /**
   * Reconciles a lost claim response without replaying the mutation. A claim
   * timeout is deliberately not converted into a second claim request.
   */
  async claimWithReconciliation (model: unknown, beadId: string): Promise<ClaimReconciliation> {
    try {
      return { outcome: 'claimed', record: await this.request('claim', model, beadId) }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('BROKER_TIMEOUT:')) throw error
      const record = await this.request('status', model, beadId).catch(() => undefined)
      if (isClaimedBy(record, model)) return { outcome: 'claimed', record }
      return record === undefined ? { outcome: 'ambiguous' } : { outcome: 'ambiguous', record }
    }
  }

  private async exchange (frame: Buffer, requestId: string): Promise<GuardResponse> {
    const timeoutMs = this.options.timeoutMs ?? 10_000
    return await new Promise<GuardResponse>((resolve, reject) => {
      const socket = connect(this.options.port, this.options.host)
      let buffered = ''
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('BROKER_TIMEOUT: broker request timed out'))
      }, timeoutMs)
      const finish = (error?: Error, response?: GuardResponse) => {
        clearTimeout(timer)
        socket.destroy()
        if (error != null) reject(error)
        else if (response == null || response.requestId !== requestId) reject(new Error('BROKER_PROTOCOL: response ID mismatch'))
        else resolve(response)
      }
      socket.setEncoding('utf8')
      socket.once('error', error => finish(error))
      socket.on('data', (chunk: string) => {
        buffered += chunk
        if (Buffer.byteLength(buffered, 'utf8') > MAX_FRAME_BYTES) {
          finish(new Error('BROKER_PROTOCOL: response frame exceeds maximum size'))
          return
        }
        const newline = buffered.indexOf('\n')
        if (newline < 0) return
        try {
          const value = decodeResponse(buffered.slice(0, newline))
          finish(undefined, value)
        } catch (error) {
          finish(error instanceof Error ? error : new Error('BROKER_PROTOCOL: malformed response'))
        }
      })
      socket.once('connect', () => socket.write(frame))
    })
  }
}

function isClaimedBy (value: unknown, model: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as { status?: unknown; assignee?: unknown }
  try { return record.status === 'in_progress' && record.assignee === normalizeModelIdentity(model) } catch { return false }
}
