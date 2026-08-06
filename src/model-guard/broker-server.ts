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
}

export interface BrokerEndpoint {
  host: string
  port: number
  token: string
}

/**
 * Per-run host broker transport. It accepts only structured, authenticated
 * operations and never exposes a shell or the Beads database to the guest.
 */
export class BrokerServer {
  private readonly server: Server
  private readonly token = newCapabilityToken()
  private readonly options: BrokerServerOptions
  private endpointValue: BrokerEndpoint | undefined

  constructor (options: BrokerServerOptions) {
    this.options = options
    this.server = createServer(socket => this.handleSocket(socket))
  }

  async listen (): Promise<BrokerEndpoint> {
    if (this.endpointValue != null) return this.endpointValue
    const host = this.options.host ?? '127.0.0.1'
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
    this.endpointValue = { host, port: address.port, token: this.token }
    return this.endpointValue
  }

  async close (): Promise<void> {
    if (!this.server.listening) return
    await new Promise<void>((resolve, reject) => this.server.close(error => error == null ? resolve() : reject(error)))
    this.endpointValue = undefined
  }

  private handleSocket (socket: Socket): void {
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
    try {
      const request = decodeFrame(line)
      requestId = request.requestId
      const response = await this.dispatch(request)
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
    }
  }

  private async dispatch (request: GuardRequest): Promise<GuardResponse> {
    if (request.token !== this.token) return this.error(request, 'UNAUTHORIZED', 'invalid capability')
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
