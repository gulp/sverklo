#!/usr/bin/env node

import { BrokerServer } from '../dist/src/model-guard/broker-server.js'

const args = new Map()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1])

const dbPath = args.get('--db')
const model = args.get('--model')
if (dbPath == null || model == null) {
  console.error('usage: model-guard-broker --db <path> --model <canonical-model-id>')
  process.exit(2)
}

const server = new BrokerServer({ dbPath, model: () => model })
const endpoint = await server.listen()
console.log(JSON.stringify({ host: endpoint.host, port: endpoint.port, token: endpoint.token }))

const shutdown = async () => {
  await server.close()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
await new Promise(() => {})
