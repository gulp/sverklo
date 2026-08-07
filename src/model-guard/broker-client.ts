import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { decodeResponse, encodeFrame, GUARD_PROTOCOL_VERSION, MAX_FRAME_BYTES, type GuardResponse } from './protocol.js'

export interface BrokerClientOptions {
  host: string
  port: number
  token: string
  runId: string
  leaseId: string
  leaseExpiresAt: number
  timeoutMs?: number
}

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
