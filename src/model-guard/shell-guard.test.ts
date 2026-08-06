import { describe, expect, it } from 'vitest'
import { inspectShellCommand } from './shell-guard.js'

describe('inspectShellCommand', () => {
  it.each([
    'br update tracer-1 --claim',
    'br close tracer-1',
    'br dep add tracer-1 tracer-2',
    'env command br --json update tracer-1',
    'echo ok; $(br dep remove tracer-1 tracer-2)',
    'printf ok\n`br close tracer-1`',
  ])('blocks mutation command %s', command => {
    expect(inspectShellCommand(command)).toMatchObject({
      allowed: false,
      reasonCode: 'DIRECT_BEADS_MUTATION',
    })
  })

  it.each([
    'br ready --json',
    'br show tracer-1 --json',
    'bd list',
    'echo "br close tracer-1"',
    "printf 'br update tracer-1'",
    'git status',
  ])('allows read-only or unrelated command %s', command => {
    expect(inspectShellCommand(command)).toEqual({ allowed: true })
  })

  it('does not mistake an escaped token for a command', () => {
    expect(inspectShellCommand('echo \\br close tracer-1')).toEqual({ allowed: true })
  })
})
