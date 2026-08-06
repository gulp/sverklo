# Resource alerts and recovery runbook

This runbook covers the bounded runtime used by the global MCP/HTTP owner and
offline CLI indexers. The service is local-first: diagnostic evidence must stay
on the host unless an operator explicitly exports it. The on-call owner is the
maintainer of `sverklo-owner.service`; the backup owner is the release engineer
for the current deployment.

## Alert contract

The `status` tool exposes the schema-stable resource snapshot. Lifecycle events
are JSON lines on stderr/journal with `request_id`, hashed `repo_key`, outcome,
error code, duration, RSS, and bounded resource counters. Never use source
paths, query text, embeddings, heap snapshots, or full environment dumps as
alert payloads.

| Signal | Warning | Critical | First action |
| --- | --- | --- | --- |
| `pool.resident / budgets.max_resident_indexers` | `>= 0.80` for 5 minutes | capacity reached and every resident has a lease | inspect leases; wait for normal release before restart |
| `queue.items / embed_max_items` or `queue.bytes / embed_max_bytes` | `>= 0.80` for 2 minutes | either limit reached or repeated `EMBED_QUEUE_FULL` | stop admission-producing clients; preserve the evidence window |
| `retrieval.candidates_seen / retrieval_max_candidates` | `>= 0.80` | limit reached, `RETRIEVAL_BUDGET_EXCEEDED`, or repeated `retrieval_incomplete` | narrow scope or raise the budget deliberately; never call partial results complete |
| `resource_failure_total{error_code}` | any new failure | 3 identical failures in 5 minutes | capture the redacted status snapshot and lifecycle event ids |
| cancellation latency | `> 500ms` | `> 1s` or no terminal event after the request deadline plus 2s | identify the request by id; cancel once, then restart only if it remains live |
| owner RSS / heap | RSS above `MemoryHigh` or heap above the configured workload target | systemd `MemoryMax` pressure, OOM kill, or two breaches in 10 minutes | collect journal evidence, then restart the owner |
| terminal lifecycle events | one missing `request_finished` after deadline plus 2s | two missing events in 5 minutes | classify as incomplete evidence; do not infer success |

Pressure is degraded at warning and failing at critical. A single resource
failure makes health degraded; it must not be hidden by a later successful
request. Alert evaluators should use the event timestamp and `request_id`, not
wall-clock ordering of log lines.

## Deployment guardrails

For the long-lived owner, begin with a systemd user-unit policy equivalent to:

```ini
MemoryHigh=2G
MemoryMax=3G
Restart=on-failure
```

Keep these limits in deployment configuration, not application code. Confirm
the active values with `systemctl --user show sverklo-owner.service
--property=MemoryHigh,MemoryMax,Restart` before changing them. A limit change is
a deployment change: record the old value, new value, reason, and rollback
command.

## Triage procedure

1. Record the alert timestamp and alert rule. Do not paste source text,
   absolute repository paths, query strings, or vectors into the incident.
2. Run `sverklo status` (or the MCP `status` tool) and save the structured
   resource section. Verify `schema_version`, `health`, pressure domains,
   `last_failures`, and the configured budgets.
3. Collect bounded owner logs:

   ```bash
   journalctl --user -u sverklo-owner.service --since "5 minutes ago" --no-pager
   systemctl --user status sverklo-owner.service --no-pager
   ```

   Retain request ids, error codes, outcomes, and timings. Redact paths,
   arguments, repository names, tokens, and provider credentials before sharing.
4. For pool pressure, verify leases are eventually released. For queue
   pressure, stop the producer or narrow the indexing scope. For retrieval
   pressure, use the explicit incomplete marker and adjust scope/budget only
   with an operator decision.
5. If RSS is near `MemoryMax`, or a request has no terminal event after the
   grace period, restart the owner once:

   ```bash
   systemctl --user restart sverklo-owner.service
   systemctl --user is-active sverklo-owner.service
   ```

   Expect a brief local MCP outage. Do not restart repeatedly; three failed
   starts in ten minutes is a deployment incident and requires escalation.
6. After recovery, run a read-only status check and one bounded synthetic
   search. Confirm a new lifecycle terminal event, zero new critical pressure,
   and that the previous failure remains visible in the bounded failure ring.

## Rollback and evidence

Rollback is to the previous deployment artifact and previous systemd resource
settings, not to a destructive database reset. Preserve the index database and
WAL files. If a migration or index transaction failed, wait for the process to
finish rollback and verify graph/reference counts before retrying. A retry is
safe only for the operation's documented retryable error; cancellation,
provider incompatibility, and incomplete retrieval are not automatic retries.

The observability validation suite asserts terminal events, retry metadata,
lease-safe eviction, bounded metric cardinality, redaction, and per-domain
alert thresholds. Run it with:

```bash
npx vitest run src/telemetry/observability-suite.test.ts
```

After `npm run build`, run the no-write synthetic canary:

```bash
node scripts/resource-canary.mjs
```

It acquires/releases only an in-memory synthetic lease, exhausts a bounded
retrieval guard, checks diagnostics and one terminal lifecycle event, and
writes a retained `canary.json` artifact under a temporary directory. It does
not open or mutate a user repository, database, watcher, or network endpoint.
Set `SVERKLO_CANARY_ARTIFACT_DIR` to retain artifacts in an operator-owned
directory. A nonzero exit or `ok:false` artifact is an alert-validation failure.

The narrower critical-alert drill also lives in
`src/telemetry/resource-diagnostics.test.ts`. The full release gate must verify
that every request has exactly one terminal lifecycle event and that diagnostics
contain no absolute paths or payload data.
