import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeModelIdentity, type SupportedModelId } from './model-identity.js'

const execFileAsync = promisify(execFile)

export interface BeadRecord {
  id: string
  title?: string
  status?: string
  assignee?: string
  priority?: number
  blocked_by?: string[]
  parent?: string
  [key: string]: unknown
}

export interface ReadyResult {
  eligible: BeadRecord[]
  otherModel: BeadRecord[]
}

export interface BrokerOptions {
  brCommand?: string
  dbPath?: string
  timeoutMs?: number
  /** Live runtime metadata, or a zero-argument reader for model switches. */
  model: unknown | (() => unknown)
}

export class BrokerError extends Error {
  constructor (
    message: string,
    readonly code: 'BEADS_UNAVAILABLE' | 'BEADS_MALFORMED' | 'AUTHORIZATION_DENIED' | 'POSTCONDITION_FAILED',
    readonly exitCode?: number,
    readonly stderr?: string,
  ) {
    super(message)
    this.name = 'BrokerError'
  }
}

/**
 * Minimal host-side broker for the first tracer leaf.
 *
 * The model is normalized at construction and re-read by callers for each
 * operation. No shell is involved in any br invocation.
 */
export class BeadsBroker {
  private readonly brCommand: string
  private readonly dbPath: string | undefined
  private readonly timeoutMs: number

  constructor (private readonly options: BrokerOptions) {
    this.brCommand = options.brCommand ?? 'br'
    this.dbPath = options.dbPath
    this.timeoutMs = options.timeoutMs ?? 10_000
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new RangeError('timeoutMs must be a positive integer')
    }
  }

  async readyForModel (): Promise<ReadyResult> {
    const model = this.currentModel()
    const records = await this.runJson<BeadRecord[]>(['ready'])
    const eligible: BeadRecord[] = []
    const otherModel: BeadRecord[] = []
    for (const record of records) {
      if (record.assignee === model) eligible.push(record)
      else otherModel.push(record)
    }
    return { eligible, otherModel }
  }

  async claim (id: string): Promise<BeadRecord> {
    if (!/^\S+$/.test(id)) {
      throw new BrokerError('Bead ID must be a non-empty token', 'AUTHORIZATION_DENIED')
    }
    let model = this.currentModel()
    const before = await this.show(id)
    if (before.status !== 'open') {
      throw new BrokerError(`Bead ${id} is not open`, 'AUTHORIZATION_DENIED')
    }
    if (before.assignee !== model) {
      throw new BrokerError(`Bead ${id} is assigned to another model`, 'AUTHORIZATION_DENIED')
    }

    // Model selection can change while the initial read is in flight. Refresh
    // immediately before mutation; the subsequent postcondition uses the same
    // live value that authorized the update.
    model = this.currentModel()
    if (before.assignee !== model) {
      throw new BrokerError(`Model changed while claiming ${id}`, 'AUTHORIZATION_DENIED')
    }
    await this.runJson<unknown>(['--actor', model, 'update', id, '--claim'])
    const after = await this.show(id)
    if (after.assignee !== model || after.status !== 'in_progress') {
      throw new BrokerError(`Claim postcondition failed for ${id}`, 'POSTCONDITION_FAILED')
    }
    return after
  }

  async status (id: string): Promise<BeadRecord> {
    if (!/^\S+$/.test(id)) {
      throw new BrokerError('Bead ID must be a non-empty token', 'AUTHORIZATION_DENIED')
    }
    return this.show(id)
  }

  private currentModel (): SupportedModelId {
    const metadata = typeof this.options.model === 'function'
      ? this.options.model()
      : this.options.model
    return normalizeModelIdentity(metadata)
  }

  private async show (id: string): Promise<BeadRecord> {
    const value = await this.runJson<BeadRecord | BeadRecord[]>(['show', id])
    const record = Array.isArray(value) ? value[0] : value
    if (!isRecord(record) || typeof record.id !== 'string') {
      throw new BrokerError(`Malformed br show response for ${id}`, 'BEADS_MALFORMED')
    }
    return record
  }

  private async runJson<T> (commandArgs: string[]): Promise<T> {
    const args = [...(this.dbPath == null ? [] : ['--db', this.dbPath]), '--json', ...commandArgs]
    try {
      const result = await execFileAsync(this.brCommand, args, {
        timeout: this.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
      try {
        return JSON.parse(result.stdout) as T
      } catch {
        throw new BrokerError('br returned malformed JSON', 'BEADS_MALFORMED', 0, result.stderr)
      }
    } catch (error: unknown) {
      if (error instanceof BrokerError) throw error
      const childError = error as NodeJS.ErrnoException & { code?: string | number; status?: number; stderr?: string; killed?: boolean }
      const exitCode = typeof childError.status === 'number' ? childError.status : undefined
      const detail = childError.killed ? ' (timed out)' : childError.message
      throw new BrokerError(`br operation failed${detail == null ? '' : `: ${detail}`}`, 'BEADS_UNAVAILABLE', exitCode, childError.stderr)
    }
  }
}

function isRecord (value: unknown): value is BeadRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
