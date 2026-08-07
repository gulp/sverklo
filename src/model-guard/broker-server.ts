import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { BeadsBroker, BrokerError, type BrokerOptions } from './beads-broker.js'
import { normalizeModelIdentity } from './model-identity.js'
import {
  decodeFrame,
  encodeFrame,
  GUARD_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  newCapabilityToken,
  type GuardRequest,
  type GuardResponse,
} from './protocol.js'

export interface BrokerServerOptions extends Omit<BrokerOptions, 'model'> {
  /** Host-side source of truth for the currently authorized model. */
  model: () => unknown
  host?: string
  maxConnections?: number
  maxInFlight?: number
  maxRequestsPerSecond?: number
  maxRetainedRequests?: number
}

export interface BrokerEndpoint {
  host: string
  port: number
  token: string
  runId: string
  leaseId: string
  leaseExpiresAt: number
}

/**
 * Per-run host broker transport. It accepts only structured, authenticated
 * operations and never exposes a shell or the Beads database to the guest.
 */
export class BrokerServer {
  private readonly server: Server
  private readonly options: BrokerServerOptions
  private token = newCapabilityToken()
  private runId = randomUUID()
  private leaseExpiresAt = 0
  private active = false
  private readonly requests = new Map<string, { fingerprint: string; response?: GuardResponse; pending?: Promise<GuardResponse> }>()
  private activeConnections = 0
  private inFlight = 0
  private requestWindowStarted = 0
  private requestWindowCount = 0
  private endpointValue: BrokerEndpoint | undefined

  constructor (options: BrokerServerOptions) {
    this.options = options
    for (const [name, value] of Object.entries({
      maxConnections: options.maxConnections,
      maxInFlight: options.maxInFlight,
      maxRequestsPerSecond: options.maxRequestsPerSecond,
      maxRetainedRequests: options.maxRetainedRequests,
    })) {
      if (value != null && (!Number.isInteger(value) || value < 1)) throw new RangeError(`${name} must be a positive integer`)
    }
    this.server = createServer(socket => this.handleSocket(socket))
  }

  async listen (): Promise<BrokerEndpoint> {
    if (this.endpointValue != null) return this.endpointValue
    const host = this.options.host ?? '127.0.0.1'
    this.token = newCapabilityToken()
    this.runId = randomUUID()
    this.leaseExpiresAt = Date.now() + (this.options.timeoutMs ?? 10_000) * 6
    this.active = true
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        this.server.off('error', onError)
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(0, host)
    })
    const address = this.server.address()
    if (address == null || typeof address === 'string') throw new Error('broker did not receive a TCP address')
    this.endpointValue = {
      host,
      port: address.port,
      token: this.token,
      runId: this.runId,
      leaseId: this.runId,
      leaseExpiresAt: this.leaseExpiresAt,
    }
    return this.endpointValue
  }

  async close (): Promise<void> {
    this.active = false
    this.requests.clear()
    if (!this.server.listening) return
    await new Promise<void>((resolve, reject) => this.server.close(error => error == null ? resolve() : reject(error)))
    this.endpointValue = undefined
  }

  private handleSocket (socket: Socket): void {
    const maxConnections = this.options.maxConnections ?? 16
    if (this.activeConnections >= maxConnections) {
      socket.destroy()
      return
    }
    this.activeConnections += 1
    socket.once('close', () => { this.activeConnections -= 1 })
    let buffered = ''
    let frameBytes = 0
    socket.setTimeout(this.options.timeoutMs ?? 10_000, () => socket.destroy())
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      frameBytes += Buffer.byteLength(chunk, 'utf8')
      if (frameBytes > MAX_FRAME_BYTES) {
        socket.destroy()
        return
      }
      buffered += chunk
      let newline = buffered.indexOf('\n')
      while (newline >= 0) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        frameBytes = Buffer.byteLength(buffered, 'utf8')
        void this.handleFrame(socket, line)
        newline = buffered.indexOf('\n')
      }
    })
  }

  private async handleFrame (socket: Socket, line: string): Promise<void> {
    let requestId = 'unknown'
    let admitted = false
    try {
      const request = decodeFrame(line)
      requestId = request.requestId
      const quotaError = this.admitRequest()
      if (quotaError != null) {
        socket.write(encodeFrame(this.error(request, 'QUOTA_EXCEEDED', quotaError)))
        return
      }
      admitted = true
      const response = await this.dispatchOnce(request)
      socket.write(encodeFrame(response))
    } catch (error: unknown) {
      const response: GuardResponse = {
        version: GUARD_PROTOCOL_VERSION,
        requestId,
        ok: false,
        error: error instanceof BrokerError
          ? { code: error.code, message: error.message }
          : { code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : 'invalid request' },
      }
      socket.write(encodeFrame(response))
    } finally {
      if (admitted) this.inFlight -= 1
    }
  }

  private admitRequest (): string | undefined {
    const maxInFlight = this.options.maxInFlight ?? 16
    if (this.inFlight >= maxInFlight) return 'broker in-flight request limit exceeded'
    const now = Date.now()
    if (now - this.requestWindowStarted >= 1_000) {
      this.requestWindowStarted = now
      this.requestWindowCount = 0
    }
    const maxRequests = this.options.maxRequestsPerSecond ?? 64
    if (this.requestWindowCount >= maxRequests) return 'broker request-rate limit exceeded'
    this.inFlight += 1
    this.requestWindowCount += 1
    return undefined
  }

  private async dispatchOnce (request: GuardRequest): Promise<GuardResponse> {
    const fingerprint = createHash('sha256').update(JSON.stringify({
      ...request,
      token: undefined,
    })).digest('hex')
    const previous = this.requests.get(request.requestId)
    if (previous != null) {
      if (previous.fingerprint !== fingerprint) return this.error(request, 'REQUEST_ID_REUSED', 'request ID was reused with a different payload')
      if (previous.response != null) return previous.response
      return await previous.pending!
    }
    const pending = this.dispatch(request)
    this.requests.set(request.requestId, { fingerprint, pending })
    const response = await pending
    this.requests.set(request.requestId, { fingerprint, response })
    const maxRetained = this.options.maxRetainedRequests ?? 1_024
    while (this.requests.size > maxRetained) {
      const oldest = this.requests.keys().next().value
      if (typeof oldest !== 'string') break
      this.requests.delete(oldest)
    }
    return response
  }

  private async dispatch (request: GuardRequest): Promise<GuardResponse> {
    if (!this.active || request.token !== this.token) return this.error(request, 'UNAUTHORIZED', 'invalid capability')
    if (request.runId !== this.runId || request.leaseId !== this.runId) return this.error(request, 'LEASE_INVALID', 'lease is not valid for this run')
    if (request.leaseExpiresAt !== this.leaseExpiresAt || Date.now() >= this.leaseExpiresAt) return this.error(request, 'LEASE_EXPIRED', 'lease has expired')
    const expected = normalizeModelIdentity(this.options.model())
    const supplied = normalizeModelIdentity(request.model)
    if (supplied !== expected) return this.error(request, 'MODEL_NOT_SUPPORTED', 'model is not authorized for this run')

    const broker = new BeadsBroker({ ...this.options, model: supplied })
    if (request.operation === 'ready') {
      return this.ok(request, await broker.readyForModel())
    }
    if (request.beadId == null) return this.error(request, 'INVALID_REQUEST', 'beadId is required')
    if (request.operation === 'status') return this.ok(request, await broker.status(request.beadId))
    return this.ok(request, await broker.claim(request.beadId))
  }

  private ok (request: GuardRequest, data: unknown): GuardResponse {
    return { version: GUARD_PROTOCOL_VERSION, requestId: request.requestId, ok: true, data }
  }

  private error (request: GuardRequest, code: string, message: string): GuardResponse {
    return { version: GUARD_PROTOCOL_VERSION, requestId: request.requestId, ok: false, error: { code, message } }
  }
}
