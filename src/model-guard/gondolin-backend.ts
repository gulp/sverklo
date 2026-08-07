import { RuntimeArtifactStore, type PreparedRuntimeArtifact, type RuntimeArtifactManifest, type ArtifactBuilder } from './runtime-artifact-store.js'
import type { Backend } from './backend.js'
import type { RunQuotas } from './run-quotas.js'

export interface GondolinCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface GondolinVm {
  shell (options: { command: readonly string[]; cwd: string; attach: false; signal?: AbortSignal }): Promise<GondolinCommandResult>
  close (): Promise<void>
}

export interface GondolinVmFactoryOptions {
  checkpointPath: string
  artifact: PreparedRuntimeArtifact
  workspacePath: string
  memoryMiB: number
  cpuCount: number
  guestMounts?: Readonly<Record<string, string>>
  tcpHosts?: Readonly<Record<string, string>>
}

export type GondolinVmFactory = (options: GondolinVmFactoryOptions) => Promise<GondolinVm>

export interface GondolinBackendOptions {
  artifactStore: RuntimeArtifactStore
  artifactManifest: RuntimeArtifactManifest
  buildArtifact: ArtifactBuilder
  checkpointPath: string
  workspacePath: string
  memoryMiB: number
  cpuCount: number
  guestMounts?: Readonly<Record<string, string>>
  tcpHosts?: Readonly<Record<string, string>>
  createVm: GondolinVmFactory
  quotas?: RunQuotas
}

/** Gondolin adapter that keeps runtime preparation behind the Backend seam. */
export class GondolinBackend implements Backend {
  private artifact: PreparedRuntimeArtifact | undefined
  private vm: GondolinVm | undefined
  private stopping: Promise<void> | undefined
  private guestMounts: Readonly<Record<string, string>> | undefined
  private tcpHosts: Readonly<Record<string, string>> | undefined

  constructor (private readonly options: GondolinBackendOptions) {}

  configure (config: { guestMounts: Readonly<Record<string, string>>; tcpHosts: Readonly<Record<string, string>> }): void {
    if (this.vm != null) throw new Error('GONDOLIN_INVALID: cannot reconfigure an active VM')
    this.guestMounts = { ...config.guestMounts }
    this.tcpHosts = { ...config.tcpHosts }
  }

  async prepare (): Promise<void> {
    this.artifact = await this.options.artifactStore.prepare(this.options.artifactManifest, this.options.buildArtifact)
    await this.options.artifactStore.validate(this.artifact)
  }

  async start (): Promise<void> {
    if (this.artifact == null) throw new Error('GONDOLIN_NOT_PREPARED: runtime artifact is not validated')
    this.vm = await this.options.createVm({
      checkpointPath: this.options.checkpointPath,
      artifact: this.artifact,
      workspacePath: this.options.workspacePath,
      memoryMiB: this.options.memoryMiB,
      cpuCount: this.options.cpuCount,
      guestMounts: this.guestMounts ?? this.options.guestMounts,
      tcpHosts: this.tcpHosts ?? this.options.tcpHosts,
    })
  }

  async executeArgv (argv: readonly string[]): Promise<GondolinCommandResult> {
    if (this.vm == null) throw new Error('GONDOLIN_NOT_STARTED: VM is not active')
    if (argv.length === 0 || argv.some(argument => typeof argument !== 'string')) throw new Error('GONDOLIN_INVALID: argv must be non-empty strings')
    const result = await this.vm.shell({ command: ['/usr/bin/pi', ...argv], cwd: '/workspace', attach: false })
    this.options.quotas?.consume('stdoutBytes', Buffer.byteLength(result.stdout, 'utf8'))
    this.options.quotas?.consume('stderrBytes', Buffer.byteLength(result.stderr, 'utf8'))
    return result
  }

  async stop (force: boolean): Promise<void> {
    if (this.stopping != null) return await this.stopping
    const vm = this.vm
    this.vm = undefined
    if (vm == null) return
    this.stopping = vm.close().catch(error => {
      if (!force) throw error
    })
    try {
      await this.stopping
    } finally {
      this.stopping = undefined
    }
  }
}
