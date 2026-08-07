import { randomUUID } from 'node:crypto'

export type RunState =
  | 'created'
  | 'broker_ready'
  | 'environment_ready'
  | 'guest_started'
  | 'active'
  | 'stopping'
  | 'committed'
  | 'failed'

export interface RunEvent {
  event_name: string
  event_version: 1
  sequence: number
  timestamp: number
  correlation_id: string
  run_id: string
  backend: 'direct' | 'vmpi'
  phase: RunState
  outcome: 'started' | 'completed' | 'failed' | 'cleanup'
  reason_code?: string
  duration_ms?: number
}

export interface RunComponent {
  prepare?: () => Promise<void>
  start?: () => Promise<void>
  stop?: (force: boolean) => Promise<void>
}

export interface SessionComponent {
  prepare?: () => Promise<void>
  commit?: () => Promise<void>
  abort?: () => Promise<void>
}

export interface RunControllerOptions {
  backend: 'direct' | 'vmpi'
  runId?: string
  correlationId?: string
  deadlineMs: number
  broker: RunComponent
  environment: RunComponent
  session?: SessionComponent
  now?: () => number
  emit?: (event: RunEvent) => void
}

/** Coordinates one run and makes cleanup/terminalization exactly-once. */
export class RunController {
  readonly runId: string
  readonly correlationId: string
  private readonly now: () => number
  private readonly startedAt: number
  private readonly deadline: number
  private sequence = 0
  private stateValue: RunState = 'created'
  private terminalized = false
  private cleanupPromise: Promise<void> | undefined
  private failureValue: unknown

  constructor (private readonly options: RunControllerOptions) {
    if (!Number.isInteger(options.deadlineMs) || options.deadlineMs < 1) {
      throw new RangeError('deadlineMs must be a positive integer')
    }
    this.runId = options.runId ?? randomUUID()
    this.correlationId = options.correlationId ?? randomUUID()
    this.now = options.now ?? Date.now
    this.startedAt = this.now()
    this.deadline = this.startedAt + options.deadlineMs
  }

  get state (): RunState {
    return this.stateValue
  }

  get failure (): unknown {
    return this.failureValue
  }

  async start (): Promise<void> {
    this.assertState('created')
    try {
      await this.call('broker', () => this.options.broker.start?.())
      this.transition('broker_ready', 'started')
      await this.call('environment.prepare', () => this.options.environment.prepare?.())
      this.transition('environment_ready', 'started')
      await this.call('environment.start', () => this.options.environment.start?.())
      this.transition('guest_started', 'started')
      this.transition('active', 'started')
    } catch (error) {
      await this.fail(error)
      throw error
    }
  }

  async commit (): Promise<void> {
    this.assertState('active')
    this.transition('stopping', 'completed')
    try {
      await this.call('session.commit', () => this.options.session?.commit?.())
      await this.cleanup(false)
      this.terminalized = true
      this.transition('committed', 'completed')
    } catch (error) {
      await this.fail(error)
      throw error
    }
  }

  async fail (error: unknown): Promise<void> {
    if (this.terminalized) return
    this.failureValue = error
    if (this.stateValue !== 'stopping') this.transition('stopping', 'failed', reasonCode(error))
    try {
      await this.call('session.abort', () => this.options.session?.abort?.())
      await this.cleanup(true)
    } finally {
      this.terminalized = true
      this.transition('failed', 'failed', reasonCode(error))
    }
  }

  private async cleanup (force: boolean): Promise<void> {
    if (this.cleanupPromise != null) return this.cleanupPromise
    this.cleanupPromise = (async () => {
      this.emit('run_cleanup', 'cleanup')
      await this.call('environment.stop', () => this.options.environment.stop?.(force))
      await this.call('broker.stop', () => this.options.broker.stop?.(force))
    })()
    return this.cleanupPromise
  }

  private async call (operation: string, action: () => Promise<void> | undefined): Promise<void> {
    const remaining = this.deadline - this.now()
    if (remaining <= 0) throw new RunControllerError('RUN_DEADLINE_EXCEEDED', `deadline exceeded before ${operation}`)
    await withTimeout(action() ?? Promise.resolve(), remaining, operation)
  }

  private transition (next: RunState, outcome: RunEvent['outcome'], reasonCodeValue?: string): void {
    const allowed: Record<RunState, RunState[]> = {
      created: ['broker_ready', 'stopping'],
      broker_ready: ['environment_ready', 'stopping'],
      environment_ready: ['guest_started', 'stopping'],
      guest_started: ['active', 'stopping'],
      active: ['stopping'],
      stopping: ['committed', 'failed'],
      committed: [],
      failed: [],
    }
    if (!allowed[this.stateValue].includes(next)) {
      throw new RunControllerError('INVALID_STATE_TRANSITION', `${this.stateValue} -> ${next}`)
    }
    this.stateValue = next
    this.emit(`run_${next}`, outcome, reasonCodeValue)
  }

  private emit (eventName: string, outcome: RunEvent['outcome'], reasonCodeValue?: string): void {
    this.sequence += 1
    this.options.emit?.({
      event_name: eventName,
      event_version: 1,
      sequence: this.sequence,
      timestamp: this.now(),
      correlation_id: this.correlationId,
      run_id: this.runId,
      backend: this.options.backend,
      phase: this.stateValue,
      outcome,
      ...(reasonCodeValue == null ? {} : { reason_code: reasonCodeValue }),
      duration_ms: this.now() - this.startedAt,
    })
  }

  private assertState (expected: RunState): void {
    if (this.stateValue !== expected) throw new RunControllerError('INVALID_STATE_TRANSITION', `expected ${expected}, got ${this.stateValue}`)
  }
}

export class RunControllerError extends Error {
  constructor (readonly code: 'RUN_DEADLINE_EXCEEDED' | 'INVALID_STATE_TRANSITION', message: string) {
    super(message)
    this.name = 'RunControllerError'
  }
}

function reasonCode (error: unknown): string {
  return error instanceof RunControllerError ? error.code : 'RUN_FAILED'
}

async function withTimeout<T> (promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new RunControllerError('RUN_DEADLINE_EXCEEDED', `${operation} exceeded deadline`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer != null) clearTimeout(timer)
  }
}
