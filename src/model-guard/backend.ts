export interface Backend {
  configure? (config: { guestMounts: Readonly<Record<string, string>>; tcpHosts: Readonly<Record<string, string>> }): void
  prepare (): Promise<void>
  start (): Promise<void>
  executeArgv (argv: readonly string[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string; signal?: number }>
  stop (force: boolean): Promise<void>
}

export interface FakeBackendOptions {
  failAt?: 'prepare' | 'start' | 'execute' | 'stop'
  executeResult?: { exitCode: number; stdout: string; stderr: string }
}

/** Deterministic backend for lifecycle and argv tests; it never starts a VM. */
export class FakeBackend implements Backend {
  readonly commands: string[][] = []
  readonly stops: boolean[] = []
  configured: { guestMounts: Readonly<Record<string, string>>; tcpHosts: Readonly<Record<string, string>> } | undefined
  configure (config: { guestMounts: Readonly<Record<string, string>>; tcpHosts: Readonly<Record<string, string>> }): void { this.configured = config }
  constructor (private readonly options: FakeBackendOptions = {}) {}

  async prepare (): Promise<void> {
    if (this.options.failAt === 'prepare') throw new Error('FAKE_BACKEND_PREPARE_FAILED')
  }

  async start (): Promise<void> {
    if (this.options.failAt === 'start') throw new Error('FAKE_BACKEND_START_FAILED')
  }

  async executeArgv (argv: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.commands.push([...argv])
    if (this.options.failAt === 'execute') throw new Error('FAKE_BACKEND_EXECUTE_FAILED')
    return this.options.executeResult ?? { exitCode: 0, stdout: '', stderr: '' }
  }

  async stop (force: boolean): Promise<void> {
    this.stops.push(force)
    if (this.options.failAt === 'stop') throw new Error('FAKE_BACKEND_STOP_FAILED')
  }
}
