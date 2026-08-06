import { describe, expect, it } from 'vitest'
import { guardPiShellCommand, installModelGuardExtension, type PiToolDefinition } from './pi-extension.js'

function setup () {
  const tools: Record<string, PiToolDefinition> = {}
  const calls: Array<{ operation: string; model: unknown; beadId?: string }> = []
  const client = {
    async request (operation: 'ready' | 'status' | 'claim', model: unknown, beadId?: string) {
      calls.push({ operation, model, beadId })
      return { operation, model, beadId }
    },
  }
  installModelGuardExtension({ registerTool: definition => { tools[definition.name] = definition } }, client)
  return { tools, calls }
}

describe('Pi model guard extension adapter', () => {
  it('registers only structured broker tools', () => {
    const { tools } = setup()
    expect(Object.keys(tools).sort()).toEqual(['bead_status', 'beads_ready_for_model', 'claim_bead'])
    expect(tools.claim_bead.parameters).toMatchObject({ required: ['beadId'] })
  })

  it('reads the live model from each tool context', async () => {
    const { tools, calls } = setup()
    await tools.beads_ready_for_model.execute('1', {}, undefined, undefined, { model: { id: 'glm-5.2' } })
    await tools.claim_bead.execute('2', { beadId: 'tracer-1' }, undefined, undefined, { model: 'deepseek-v4-flash' })
    expect(calls).toEqual([
      { operation: 'ready', model: 'glm-5.2' },
      { operation: 'claim', model: 'deepseek-v4-flash', beadId: 'tracer-1' },
    ])
  })

  it('blocks direct shell mutations while allowing read-only commands', () => {
    expect(guardPiShellCommand('br close tracer-1')).toMatchObject({ block: true })
    expect(guardPiShellCommand('br ready --json')).toEqual({ block: false })
    expect(guardPiShellCommand('echo "br close tracer-1"')).toEqual({ block: false })
  })
})
