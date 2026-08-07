import { describe, expect, it } from 'vitest'
import { FakeBackend } from './backend.js'

describe('FakeBackend', () => {
  it('preserves argv values without shell interpretation', async () => {
    const backend = new FakeBackend()
    const argv = ['pi', 'quote " $() `x` ;', 'line\nvalue']
    await backend.prepare()
    await backend.start()
    await backend.executeArgv(argv)
    expect(backend.commands).toEqual([argv])
  })

  it('records forced cleanup and injects failures', async () => {
    const backend = new FakeBackend({ failAt: 'execute' })
    await expect(backend.executeArgv(['pi'])).rejects.toThrow('FAKE_BACKEND_EXECUTE_FAILED')
    await backend.stop(true)
    expect(backend.stops).toEqual([true])
  })
})
