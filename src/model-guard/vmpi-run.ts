import { mkdir, rm, writeFile } from 'node:fs/promises'
import { newSyntheticBrokerHostname, buildGuestExtension, buildVmpiConfig, type VmpiConfigDocument } from './vmpi-config.js'
import { BrokerClient } from './broker-client.js'
import { BrokerServer, type BrokerEndpoint } from './broker-server.js'
import { ResourceAdmission, type ResourceLease } from './resource-admission.js'
import { RunController } from './run-controller.js'
import type { Backend } from './backend.js'
import { normalizeModelIdentity } from './model-identity.js'
import { EventRecorder, type RunResult } from './event-recorder.js'
import { WorkspacePolicy, type WorkspaceExport } from './workspace-policy.js'
import type { CleanupResult, GuestCommand, GuestCommandResult, GuestRun } from './guest-run.js'

export interface VmpiRunOptions {
  dbPath: string
  model: () => unknown
  extensionDirectory: string
  memoryMiB: number
  cpuCount: number
  resourceAdmission: ResourceAdmission
  backend: Backend
  workspace?: WorkspacePolicy
  events?: EventRecorder
  deadlineMs?: number
  now?: () => number
}

/** Host-owned composition of broker, lifecycle, resources, and guest config. */
export class VmpiRun implements GuestRun {
  private readonly broker: BrokerServer
  private readonly controller: RunController
  private readonly recorder: EventRecorder
  private readonly guestHostname = newSyntheticBrokerHostname()
  private endpoint: BrokerEndpoint | undefined
  private config: VmpiConfigDocument | undefined
  private resourceLease: ResourceLease | undefined
  private workspaceExport: WorkspaceExport | undefined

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
          this.workspaceExport = await options.workspace?.createExport()
          await mkdir(options.extensionDirectory, { recursive: true })
          if (this.endpoint == null) throw new Error('VMPI_BROKER_NOT_READY')
          const guestBroker = {
            ...this.endpoint,
            host: this.guestHostname,
            modelId: normalizeModelIdentity(options.model()),
          }
          await writeFile(`${options.extensionDirectory}/model-guard.mjs`, buildGuestExtension(guestBroker), { flag: 'wx' })
          this.config = buildVmpiConfig(guestBroker, options.extensionDirectory, this.workspaceExport?.root)
          options.backend.configure?.({
            guestMounts: Object.fromEntries(this.config.mounts.map(mount => [mount.guest, mount.host])),
            tcpHosts: Object.fromEntries(this.config.network.localServices.map(service => [`${service.hostname}:${service.port}`, `127.0.0.1:${service.port}`])),
          })
        },
        start: async () => { await options.backend.prepare(); await options.backend.start() },
        stop: async force => {
          try { await options.backend.stop(force) } finally {
            this.resourceLease?.release()
            this.resourceLease = undefined
            await rm(options.extensionDirectory, { recursive: true, force: true })
            await options.workspace?.cleanup()
            this.workspaceExport = undefined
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
  async execute (request: GuestCommand): Promise<GuestCommandResult> {
    try {
      const result = await this.executeArgv(request.argv, { signal: request.signal, timeoutMs: request.timeoutMs })
      return {
        outcome: result.signal == null && result.exitCode === 0 ? 'completed' : 'vm_failed',
        exitCode: result.exitCode,
        ...(result.signal == null ? {} : { signal: result.signal }),
        stdout: result.stdout,
        stderr: result.stderr,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const outcome = message.includes('TIMEOUT') ? 'timed_out' : message.includes('CANCEL') || request.signal?.aborted ? 'cancelled' : message.includes('QUOTA_EXCEEDED') ? 'quota_exceeded' : 'vm_failed'
      await this.fail(error)
      return { outcome, stdout: '', stderr: '' }
    }
  }
  async executeArgv (argv: readonly string[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string; signal?: number }> {
    if (this.state !== 'active') throw new Error('VMPI_RUN_NOT_ACTIVE')
    return await this.options.backend.executeArgv(argv, options)
  }
  async commit (): Promise<void> { await this.controller.commit() }
  async fail (error: unknown): Promise<void> { await this.controller.fail(error) }
  async stop (mode: 'graceful' | 'force'): Promise<CleanupResult> {
    if (this.state === 'active' && mode === 'graceful') await this.commit()
    else if (this.state !== 'committed' && this.state !== 'failed') await this.fail(new Error('VMPI_RUN_FORCED_STOP'))
    return { mode, leaked: false }
  }

  /** Host-side probe used by parity tests; the guest uses the same protocol. */
  client (): BrokerClient {
    if (this.endpoint == null) throw new Error('VMPI_RUN_NOT_STARTED')
    return new BrokerClient(this.endpoint)
  }
}
