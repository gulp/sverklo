import { inspectShellCommand } from './shell-guard.js'
import { normalizeModelIdentity } from './model-identity.js'

export interface GuardClientLike {
  request (operation: 'ready' | 'status' | 'claim', model: unknown, beadId?: string): Promise<unknown>
}

export interface PiToolDefinition {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute: (toolCallId: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: PiContext) => Promise<{
    content: Array<{ type: 'text'; text: string }>
    details: Record<string, unknown>
  }>
}

export interface PiContext {
  model?: unknown
}

export interface PiExtensionLike {
  registerTool (definition: PiToolDefinition): void
}

const EMPTY_PARAMETERS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const BEAD_PARAMETERS = {
  type: 'object',
  properties: { beadId: { type: 'string', minLength: 1 } },
  required: ['beadId'],
  additionalProperties: false,
}

/**
 * Install the Pi-facing tools without coupling this repository to Pi's
 * extension package. The caller supplies the transport client, so direct and
 * vmpi sessions share exactly the same broker semantics.
 */
export function installModelGuardExtension (pi: PiExtensionLike, client: GuardClientLike): void {
  pi.registerTool(tool('beads_ready_for_model', 'Beads Ready', 'List only work assigned to the active model.', EMPTY_PARAMETERS, async (_id, _params, _signal, _update, ctx) => {
    return result(await client.request('ready', currentModel(ctx)))
  }))
  pi.registerTool(tool('bead_status', 'Bead Status', 'Read one bead through the host guard broker.', BEAD_PARAMETERS, async (_id, params, _signal, _update, ctx) => {
    return result(await client.request('status', currentModel(ctx), requiredBeadId(params)))
  }))
  pi.registerTool(tool('claim_bead', 'Claim Bead', 'Claim an assigned open bead through the host guard broker.', BEAD_PARAMETERS, async (_id, params, _signal, _update, ctx) => {
    return result(await client.request('claim', currentModel(ctx), requiredBeadId(params)))
  }))
}

/** Apply the same shell policy to a Pi bash/tool-call event before execution. */
export function guardPiShellCommand (command: unknown): { block: boolean; reason?: string } {
  if (typeof command !== 'string') return { block: true, reason: 'ambiguous shell command payload' }
  const decision = inspectShellCommand(command)
  return decision.allowed ? { block: false } : { block: true, reason: decision.message }
}

function currentModel (ctx: PiContext): string {
  return normalizeModelIdentity(ctx.model)
}

function requiredBeadId (params: Record<string, unknown>): string {
  if (typeof params.beadId !== 'string' || params.beadId.length === 0) throw new Error('beadId is required')
  return params.beadId
}

function tool (
  name: string,
  label: string,
  description: string,
  parameters: Record<string, unknown>,
  execute: PiToolDefinition['execute'],
): PiToolDefinition {
  return { name, label, description, parameters, execute }
}

function result (data: unknown): { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> } {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], details: { data } }
}
