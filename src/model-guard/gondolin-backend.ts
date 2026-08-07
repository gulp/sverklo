import { RuntimeArtifactStore, type PreparedRuntimeArtifact, type RuntimeArtifactManifest, type ArtifactBuilder } from './runtime-artifact-store.js'
import type { Backend } from './backend.js'
import type { RunQuotas } from './run-quotas.js'

import type { ExecProcess, ExecOptions } from '@earendil-works/gondolin'

export interface GondolinCommandResult {
  exitCode: number
  stdout: string
  stderr: string
  signal?: number
}

export interface GondolinVm {
  exec (command: readonly string[], options: ExecOptions): ExecProcess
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
  installArtifact?: boolean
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
    if (this.options.installArtifact !== false) await this.installArtifact(this.vm)
  }

  private async installArtifact (vm: GondolinVm): Promise<void> {
    if (this.artifact == null) throw new Error('GONDOLIN_NOT_PREPARED: runtime artifact is not validated')
    const runtime = this.artifact.manifest.guestRuntime
    const archive = `/opt/sverklo/runtime-artifact/${runtime.archivePath}`
    const install = await vm.exec(['/bin/tar', '-xzf', archive, '-C', '/'], { cwd: '/', stdout: 'ignore', stderr: 'ignore' })
    if (install.exitCode !== 0) {
      await vm.close().catch(() => {})
      this.vm = undefined
      throw new Error(`GONDOLIN_RUNTIME_INSTALL_FAILED: tar exited ${install.exitCode}`)
    }
    const verify = await vm.exec(['/usr/bin/test', '-x', runtime.piPath], { cwd: '/', stdout: 'ignore', stderr: 'ignore' })
    if (verify.exitCode !== 0) {
      await vm.close().catch(() => {})
      this.vm = undefined
      throw new Error('GONDOLIN_RUNTIME_INVALID: persistent /usr/bin/pi is unavailable')
    }
  }

  async executeArgv (argv: readonly string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<GondolinCommandResult> {
    if (this.vm == null) throw new Error('GONDOLIN_NOT_STARTED: VM is not active')
    const vm = this.vm
    if (argv.length === 0 || argv.some(argument => typeof argument !== 'string')) throw new Error('GONDOLIN_INVALID: argv must be non-empty strings')
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    let rejectTimeout: ((error: Error) => void) | undefined
    const timeout = options.timeoutMs == null
      ? undefined
      : new Promise<never>((_, reject) => { rejectTimeout = reject })
    const timer = options.timeoutMs == null ? undefined : setTimeout(() => {
      controller.abort()
      rejectTimeout?.(new Error('GONDOLIN_COMMAND_TIMEOUT'))
    }, options.timeoutMs)
    const process = vm.exec(['/usr/bin/pi', ...argv], {
      cwd: '/workspace', stdin: true, pty: true, stdout: 'pipe', stderr: 'pipe',
      signal: controller.signal, windowBytes: 64 * 1024,
    })
    let stdout = ''
    let stderr = ''
    try {
      const execution = (async () => {
        for await (const chunk of process.output()) {
          const bytes = Buffer.byteLength(chunk.data)
          const stream = chunk.stream === 'stdout' ? 'stdoutBytes' : 'stderrBytes'
          this.options.quotas?.consume(stream, bytes)
          if (chunk.stream === 'stdout') stdout += chunk.text
          else stderr += chunk.text
        }
        return await process
      })()
      const result = timeout == null ? await execution : await Promise.race([execution, timeout])
      return { exitCode: result.exitCode, stdout, stderr, ...(result.signal == null ? {} : { signal: result.signal }) }
    } catch (error) {
      controller.abort()
      this.vm = undefined
      await this.vmClose(vm).catch(() => {})
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (timer != null) clearTimeout(timer)
    }
  }

  private async vmClose (vm: GondolinVm): Promise<void> {
    if (this.stopping != null) return await this.stopping
    this.stopping = vm.close()
    try { await this.stopping } finally { this.stopping = undefined }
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
