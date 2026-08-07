/** Caller-facing VMPI execution contract. No Gondolin types cross this seam. */
export interface GuestCommand {
  argv: readonly string[]
  signal?: AbortSignal
  timeoutMs?: number
}

export type GuestCommandOutcome = 'completed' | 'timed_out' | 'cancelled' | 'quota_exceeded' | 'vm_failed'

export interface GuestCommandResult {
  outcome: GuestCommandOutcome
  exitCode?: number
  signal?: number
  stdout: string
  stderr: string
}

export interface CleanupResult {
  mode: 'graceful' | 'force'
  leaked: boolean
}

export interface GuestRun {
  start (): Promise<void>
  execute (request: GuestCommand): Promise<GuestCommandResult>
  stop (mode: 'graceful' | 'force'): Promise<CleanupResult>
}
