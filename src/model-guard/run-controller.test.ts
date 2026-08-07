import { describe, expect, it } from 'vitest'
import { RunController, RunControllerError, type RunEvent } from './run-controller.js'

function components (calls: string[]) {
  return {
    broker: { start: async () => { calls.push('broker.start') }, stop: async () => { calls.push('broker.stop') } },
    environment: { prepare: async () => { calls.push('environment.prepare') }, start: async () => { calls.push('environment.start') }, stop: async force => { calls.push(`environment.stop:${force}`) } },
    session: { commit: async () => { calls.push('session.commit') }, abort: async () => { calls.push('session.abort') } },
  }
}

describe('RunController', () => {
  it('runs the happy path once and emits ordered terminal events', async () => {
    const calls: string[] = []
    const events: RunEvent[] = []
    const controller = new RunController({ backend: 'vmpi', deadlineMs: 1_000, ...components(calls), emit: event => events.push(event) })
    await controller.start()
    await controller.commit()
    expect(controller.state).toBe('committed')
    expect(calls).toEqual(['broker.start', 'environment.prepare', 'environment.start', 'session.commit', 'environment.stop:false', 'broker.stop'])
    expect(events.map(event => event.event_name)).toEqual([
      'run_broker_ready', 'run_environment_ready', 'run_guest_started',
      'run_active', 'run_stopping', 'run_cleanup', 'run_committed',
    ])
    expect(events.map(event => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('fails closed and cleans up once', async () => {
    const calls: string[] = []
    const controller = new RunController({ backend: 'direct', deadlineMs: 1_000, ...components(calls) })
    await controller.start()
    const error = new Error('guest failed')
    await controller.fail(error)
    await controller.fail(new Error('duplicate failure'))
    expect(controller.state).toBe('failed')
    expect(controller.failure).toBe(error)
    expect(calls).toEqual(['broker.start', 'environment.prepare', 'environment.start', 'session.abort', 'environment.stop:true', 'broker.stop'])
  })

  it('rejects invalid lifecycle operations', async () => {
    const controller = new RunController({ backend: 'vmpi', deadlineMs: 1_000, ...components([]) })
    await expect(controller.commit()).rejects.toMatchObject<Partial<RunControllerError>>({ code: 'INVALID_STATE_TRANSITION' })
  })
})
