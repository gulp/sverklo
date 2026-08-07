import { randomUUID } from 'node:crypto'

export interface VmpiBrokerConfig {
  host: string
  port: number
  runId: string
  leaseId: string
  leaseExpiresAt: number
  token: string
  modelId: string
}

export interface VmpiConfigDocument {
  network: {
    policy: 'deny-all'
    localServices: Array<{ hostname: string; port: number }>
  }
  mounts: Array<{ host: string; guest: string }>
}

export function buildVmpiConfig (broker: VmpiBrokerConfig, extensionHostDirectory: string, workspaceHostDirectory?: string): VmpiConfigDocument {
  validateBrokerConfig(broker)
  if (!extensionHostDirectory.startsWith('/')) throw new Error('VMPI_INVALID: extension host directory must be absolute')
  if (workspaceHostDirectory != null && !workspaceHostDirectory.startsWith('/')) throw new Error('VMPI_INVALID: workspace host directory must be absolute')
  const mounts: VmpiConfigDocument['mounts'] = [{ host: extensionHostDirectory, guest: '/root/.pi/agent/extensions' }]
  if (workspaceHostDirectory != null) mounts.push({ host: workspaceHostDirectory, guest: '/workspace' })
  return {
    network: {
      policy: 'deny-all',
      localServices: [{ hostname: broker.host, port: broker.port }],
    },
      mounts,
  }
}

/** Generates a guest adapter without shell commands or mutable global state. */
export function buildGuestExtension (broker: VmpiBrokerConfig): string {
  validateBrokerConfig(broker)
  const payload = JSON.stringify({
    host: broker.host,
    port: broker.port,
    runId: broker.runId,
    leaseId: broker.leaseId,
    leaseExpiresAt: broker.leaseExpiresAt,
    token: broker.token,
    modelId: broker.modelId,
  })
  return `const broker = ${payload};\nexport default function modelGuard(pi) {\n  pi.on('session_start', async (_event, ctx) => {\n    if (ctx.model?.id !== broker.modelId) throw new Error('MODEL_NOT_SUPPORTED');\n  });\n}\n`
}

export function newSyntheticBrokerHostname (): string {
  return `guard-${randomUUID().replaceAll('-', '')}.local`
}

function validateBrokerConfig (broker: VmpiBrokerConfig): void {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(broker.host)) throw new Error('VMPI_INVALID: broker host must be a synthetic .local hostname')
  if (!Number.isInteger(broker.port) || broker.port < 1 || broker.port > 65_535) throw new Error('VMPI_INVALID: broker port is invalid')
  for (const [name, value] of Object.entries(broker)) {
    if (name !== 'port' && (typeof value !== 'string' && typeof value !== 'number')) throw new Error(`VMPI_INVALID: ${name} is invalid`)
  }
  if (broker.runId.length === 0 || broker.leaseId.length === 0 || broker.token.length < 32 || broker.modelId.length === 0) throw new Error('VMPI_INVALID: incomplete broker lease')
  if (!Number.isSafeInteger(broker.leaseExpiresAt) || broker.leaseExpiresAt <= Date.now()) throw new Error('VMPI_INVALID: expired broker lease')
}
