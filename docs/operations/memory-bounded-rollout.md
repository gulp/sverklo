# Memory-bounded runtime rollout and compatibility guide

This guide is the executable release procedure for the bounded runtime. It
applies to the local stdio server, the long-lived global owner, and the
Streamable HTTP adapter. It does not change MCP schemas, database schemas, or
the fork-specific HTTP owner seam.

## Compatibility contract

| Surface | Existing installations | New installations | Verification |
| --- | --- | --- | --- |
| SQLite databases | Open in place; no migration is required for runtime limits | Same schema as the release artifact | Start against a v10/v11 fixture, run `status`, `search`, `refs`, and `impact` |
| MCP clients | Stdio and Streamable HTTP tool names and successful response shapes remain unchanged | Same | Run `src/memory-bounded/transport-compat.test.ts` |
| Resource limits | Defaults apply unless an operator sets environment variables | `bounded` is the default | Check the redacted `[resource]` startup diagnostic |
| Retrieval rollback | `SVERKLO_RETRIEVAL_MODE=legacy` disables only implicit candidate admission | `bounded` is the default | `resolveRetrievalMaxCandidates()` tests; deadline/cancel tests remain green |
| Linux | systemd limits are deployment configuration, not application defaults | Same | `systemctl --user show ...` and bounded synthetic search |
| macOS | Run the owner or CLI with the same validated environment variables | Same | Start/stop smoke test and full test suite |
| Windows | Run the owner or CLI with the same validated environment variables; use the platform service manager for host limits | Same | Start/stop smoke test and full test suite |

The runtime does not persist leases, queue state, resource modes, or provider
state in SQLite. A restart therefore preserves the existing index while
discarding only in-memory admission state. Never delete the database or WAL as
a first recovery action.

## Migration decision gate

The bounded-runtime release adds no persistent table and therefore requires no
runtime migration. The compatibility gate is executable with:

```bash
npx vitest run src/storage/migration-compatibility.test.ts src/indexer/migration.test.ts
```

The fixtures cover current v11 file-owned references, v10 chunk-owned legacy
rows, idempotent reopen, foreign-key integrity, and rollback preservation when
a legacy row cannot be mapped. A future `embedding_jobs` table is prohibited
until a benchmark demonstrates that bounded in-memory batching misses the
published memory target; that change must include a schema version, forward
and backward fixtures, a failed-migration rollback test, and an operator
rollback procedure before release.

## Configuration and rollback

Use a bounded configuration first and change one switch at a time:

```text
SVERKLO_RESOURCE_MODE=bounded
SVERKLO_RETRIEVAL_MODE=bounded
SVERKLO_MAX_RESIDENT_INDEXERS=2
SVERKLO_SQLITE_CACHE_MB=16
SVERKLO_EMBED_MAX_ITEMS=32
SVERKLO_EMBED_MAX_BYTES=8MiB
SVERKLO_RETRIEVAL_MAX_CANDIDATES=10000
```

Values are validated at startup. Empty, negative, non-finite, malformed, or
ambiguous byte values fail with `RESOURCE_CONFIG_INVALID`; they are not
silently replaced by defaults. `SVERKLO_RESOURCE_MODE=unbounded` additionally
requires `SVERKLO_ALLOW_UNBOUNDED=1` and is for development diagnostics only.

If ranking or latency regresses, set only:

```text
SVERKLO_RETRIEVAL_MODE=legacy
```

This preserves request deadlines, cancellation, explicit per-request limits,
and incomplete-result signaling. It does not disable pool or embedding
admission. If pool or embedding admission causes an application compatibility
issue, set only:

```text
SVERKLO_RESOURCE_MODE=legacy
```

This restores the previous admission behavior by using an explicit unbounded
limit for the pool and embedding buffers. It does not change retrieval mode.
Both rollback modes emit a startup warning and increment the bounded
`legacy_mode_starts` counter. Keep either mode for one release only; record the
owner, reason, start time, and removal target in the deployment log.

## Linux owner deployment

Place host limits in the user systemd unit or an override, never in application
code. A conservative starting point for the owner is:

```ini
[Service]
MemoryHigh=2G
MemoryMax=3G
Restart=on-failure
```

Apply and verify without changing the maintainer repository:

```bash
systemctl --user daemon-reload
systemctl --user restart sverklo-owner.service
systemctl --user show sverklo-owner.service \
  --property=MemoryHigh,MemoryMax,Restart,ActiveState
```

Record the old values before changing them. A restart causes a brief local MCP
outage and is a recovery action, not proof that the underlying leak is fixed.
Do not repeatedly restart: three failed starts in ten minutes is a deployment
incident. Preserve the index and WAL files while investigating.

## Release procedure

1. Run `npm run build` and the host-capable full suite. The authoritative result
   is `124` test files passing with no new skips; a sandbox `ENOENT` for
   `~/.sverklo` or subprocess `EPERM` is an environment classification, not a
   release result.
2. Run the memory baseline twice consecutively and retain both machine-readable
   JSON reports. Confirm the configured RSS, retrieval, top-K, and no-op
   thresholds, plus an explicit cancellation skip only when the host cannot
   deliver the required signal.
3. Start the owner with bounded modes. Capture the redacted startup diagnostic
   and verify `resource_mode=bounded retrieval_mode=bounded`.
4. Exercise `status`, `search`, `refs`, `impact`, and one indexing operation over
   both stdio and Streamable HTTP. Confirm each request has one terminal
   lifecycle event and no absolute paths, source content, embeddings, or
   credentials in logs.
5. Compare latency, RSS, resident indexer count, queue pressure, and failure
   counters with the previous release. Do not approve a green result that lacks
   terminal evidence or machine-readable benchmark output.
6. If a rollback is needed, change one mode, restart once, confirm its warning
   and telemetry, and rerun the same workload. Restore bounded mode after the
   incident window.

Automated verification of independent flag rollback (observe → resource legacy →
retrieval legacy → restore bounded), MCP workload compatibility, forced
`POOL_CAPACITY`, terminal events, and database preservation:

```bash
npx vitest run src/memory-bounded/rollout-rollback.test.ts
```

## Failure and recovery matrix

| Observation | Meaning | Action | Automatic retry |
| --- | --- | --- | --- |
| `INDEXER_CLOSING` | Lease raced with eviction | Acquire a fresh lease for the same repository | One retry only |
| `POOL_CAPACITY` | No safe resident capacity before deadline | Narrow concurrency or wait for leases | No |
| `EMBED_QUEUE_FULL` | Item or byte admission limit reached | Reduce producer pressure or batch size | No |
| `RETRIEVAL_BUDGET_EXCEEDED` / `retrieval_incomplete` | Candidate work was explicitly bounded | Narrow scope or raise an operator-approved limit | No |
| `RESOURCE_DEADLINE` / `INDEX_CANCELLED` | Request ended at its deadline or cancellation | Inspect request id and terminal event | No |
| `INDEX_TRANSACTION_FAILED` | Durable work rolled back or rollback failed | Preserve database/WAL, inspect error details, retry only after diagnosis | No automatic retry |
| Missing terminal event | Evidence is incomplete | Classify the run as failed/incomplete; investigate before release | No |

No recovery action may switch repositories, drop graph edges, lower `topK`,
switch providers, skip chunks, or turn an incomplete answer into success.

## Upstream boundary

Changes in this fork are upstreamable only when they preserve the upstream
main branch's transport and owner interfaces. Do not include fork-specific
HTTP configuration, owner-only routes, local service-unit files, or maintainer
repository operations in an upstream PR. Before proposing a PR:

```bash
git fetch upstream main
git merge --no-commit --no-ff upstream/main
npm run build
npm test
git merge --abort
```

Use the actual configured upstream remote for the fork; do not push to the
maintainer repository from this workspace. A clean merge and green CI are
preconditions for an upstream PR, not post-merge cleanup tasks.

## Removal criteria

Remove the legacy switches only after one released bounded version has:

- no unresolved correctness, cancellation, retry, or memory regressions;
- two consecutive passing memory-baseline reports on the release fixture;
- no active rollback owners or incident records;
- compatibility evidence for existing databases and both MCP transports; and
- an explicit migration note that environment variables are rejected rather
  than silently ignored after removal.

The removal change must delete the parser, warning, telemetry, tests, and
operator documentation together. It must not alter SQLite schema or MCP
response contracts as a side effect.
