import { mkdir, rm, writeFile } from 'node:fs/promises'
import { newSyntheticBrokerHostname, buildGuestExtension, buildVmpiConfig, type VmpiConfigDocument } from './vmpi-config.js'
import { BrokerClient } from './broker-client.js'
import { BrokerServer, type BrokerEndpoint } from './broker-server.js'
import { ResourceAdmission, type ResourceLease } from './resource-admission.js'
import { RunController } from './run-controller.js'
import type { Backend } from './backend.js'
import { normalizeModelIdentity } from './model-identity.js'
import { EventRecorder, type RunResult } from './event-recorder.js'

export interface VmpiRunOptions {
  dbPath: string
  model: () => unknown
  extensionDirectory: string
  memoryMiB: number
  cpuCount: number
  resourceAdmission: ResourceAdmission
  backend: Backend
  events?: EventRecorder
  deadlineMs?: number
  now?: () => number
}

/** Host-owned composition of broker, lifecycle, resources, and guest config. */
export class VmpiRun {
  private readonly broker: BrokerServer
  private readonly controller: RunController
  private readonly recorder: EventRecorder
  private readonly guestHostname = newSyntheticBrokerHostname()
  private endpoint: BrokerEndpoint | undefined
  private config: VmpiConfigDocument | undefined
  private resourceLease: ResourceLease | undefined

  constructor (private readonly options: VmpiRunOptions) {
    this.recorder = options.events ?? new EventRecorder()
    this.broker = new BrokerServer({ dbPath: options.dbPath, model: options.model })
    this.controller = new RunController({
      backend: 'vmpi',
      deadlineMs: options.deadlineMs ?? 60_000,
      now: options.now,
      emit: event => this.recorder.record(event),
      broker: {
        start: async () => { this.endpoint = await this.broker.listen() },
        stop: async () => { await this.broker.close() },
      },
      environment: {
        prepare: async () => {
          this.resourceLease = options.resourceAdmission.acquire(options.memoryMiB, options.cpuCount)
          await mkdir(options.extensionDirectory, { recursive: true })
          if (this.endpoint == null) throw new Error('VMPI_BROKER_NOT_READY')
          const guestBroker = {
            ...this.endpoint,
            host: this.guestHostname,
            modelId: normalizeModelIdentity(options.model()),
          }
          await writeFile(`${options.extensionDirectory}/model-guard.mjs`, buildGuestExtension(guestBroker), { flag: 'wx' })
          this.config = buildVmpiConfig(guestBroker, options.extensionDirectory)
        },
        start: async () => { await options.backend.prepare(); await options.backend.start() },
        stop: async force => {
          try { await options.backend.stop(force) } finally {
            this.resourceLease?.release()
            this.resourceLease = undefined
            await rm(options.extensionDirectory, { recursive: true, force: true })
          }
        },
      },
    })
  }

  get state () { return this.controller.state }
  get runId () { return this.controller.runId }
  get guestConfig () { return this.config }
  get brokerEndpoint () { return this.endpoint }
  get result (): RunResult { return this.recorder.result(this.state === 'committed' ? 'committed' : this.state === 'failed' ? 'failed' : 'incomplete') }

  async start (): Promise<void> { await this.controller.start() }
  async commit (): Promise<void> { await this.controller.commit() }
  async fail (error: unknown): Promise<void> { await this.controller.fail(error) }

  /** Host-side probe used by parity tests; the guest uses the same protocol. */
  client (): BrokerClient {
    if (this.endpoint == null) throw new Error('VMPI_RUN_NOT_STARTED')
    return new BrokerClient(this.endpoint)
  }
}
