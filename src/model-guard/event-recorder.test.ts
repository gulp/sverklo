import { describe, expect, it } from 'vitest'
import { EventRecorder } from './event-recorder.js'

const event = { event_name: 'run_active', event_version: 1 as const, sequence: 1, timestamp: 1, correlation_id: 'c', run_id: 'r', backend: 'vmpi' as const, phase: 'active' as const, outcome: 'started' as const }

describe('EventRecorder', () => {
  it('records bounded structured events and finalizes a result', () => {
    const recorder = new EventRecorder(1024)
    recorder.record(event)
    expect(JSON.parse(recorder.lines[0])).toMatchObject({ event_name: 'run_active', run_id: 'r' })
    expect(recorder.result('committed')).toMatchObject({ run_id: 'r', event_count: 1, outcome: 'committed' })
  })

  it('rejects over-size artifacts instead of silently truncating', () => {
    const recorder = new EventRecorder(10)
    expect(() => recorder.record(event)).toThrow('EVENT_LIMIT_EXCEEDED')
  })
})
