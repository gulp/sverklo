import type { RunEvent } from './run-controller.js'

export interface RunResult {
  event_version: 1
  run_id: string
  correlation_id: string
  outcome: 'committed' | 'failed' | 'incomplete'
  reason_code?: string
  event_count: number
}

/** Bounded, redaction-by-construction event sink for local run diagnostics. */
export class EventRecorder {
  private readonly events: RunEvent[] = []
  private bytes = 0

  constructor (private readonly maxBytes = 256 * 1024) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes must be positive')
  }

  record (event: RunEvent): void {
    const serialized = JSON.stringify(event)
    const nextBytes = this.bytes + Buffer.byteLength(serialized + '\n', 'utf8')
    if (nextBytes > this.maxBytes) throw new Error('EVENT_LIMIT_EXCEEDED: event artifact is bounded')
    this.events.push({ ...event })
    this.bytes = nextBytes
  }

  get lines (): string[] {
    return this.events.map(event => JSON.stringify(event))
  }

  result (outcome: RunResult['outcome'], reasonCode?: string): RunResult {
    const last = this.events[this.events.length - 1]
    if (last == null) throw new Error('EVENT_INVALID: cannot finalize without events')
    return {
      event_version: 1,
      run_id: last.run_id,
      correlation_id: last.correlation_id,
      outcome,
      ...(reasonCode == null ? {} : { reason_code: reasonCode }),
      event_count: this.events.length,
    }
  }
}
