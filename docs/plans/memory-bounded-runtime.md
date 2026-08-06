# Sverklo Memory-Bounded Runtime

## Project definition

- **Project:** Sverklo memory-bounded indexing and retrieval runtime
- **Users:** Coding agents and developers running Sverklo locally through MCP across one or more repositories
- **Problem:** A long-lived owner process can retain multiple repositories, materialize complete embedding tables during search, and retain large indexing batches while embeddings run. Under concurrent MCP traffic or large repositories this creates resident-memory spikes, swap thrashing, long pauses, and unreliable request latency.
- **Constraints:** Local-first operation; SQLite remains the durable store; bundled embeddings remain the default; existing MCP tool contracts and HTTP/stdio transports remain unchanged; no remote service is required; no silent fallback; migrations must preserve existing indexes; upstream-compatible changes must avoid fork-specific HTTP configuration.
- **Environment:** TypeScript, Node.js 24, `better-sqlite3`, ONNX/local embedding providers, MCP over stdio or Streamable HTTP, Linux/macOS/Windows.

## Goals

1. Bound memory used by resident repository indexers and embedding providers.
2. Bound peak memory during indexing and retrieval independently of repository size as far as the underlying algorithms permit.
3. Preserve current search, graph, indexing, and MCP response semantics.
4. Make memory pressure, eviction, queueing, cancellation, and degraded operation observable.
5. Fail explicitly when a configured resource budget cannot be honored.
6. Provide reproducible benchmarks and integration tests that catch regressions before release.

### Non-goals

- Replacing SQLite, the embedding model, or the MCP transport.
- Introducing a remote cache or mandatory daemon.
- Changing ranking algorithms or result schemas except for explicit diagnostic metadata.
- Hiding failures by silently switching to grep, a different repository, a smaller query, or a different embedding provider.
- Guaranteeing constant memory for parsing a single pathological source file; such files must instead hit an explicit per-file limit and report it.

### Section acceptance criteria

- Existing MCP contract tests pass without fixture changes to successful responses.
- A configured memory budget is enforced or the operation fails with a typed, logged reason.
- Benchmarks demonstrate bounded resident memory for repeated repository switching and bounded working-set growth for query/index operations.

## Architecture

### Components and boundaries

```text
MCP request
  -> RequestBudget / Cancellation boundary
  -> IndexerPool (bounded resident indexers)
       -> IndexerLease
       -> RepositoryIndexer
            -> SQLite DatabaseHandle (budgeted cache)
            -> File/Chunk/Symbol stores
            -> EmbeddingScheduler (bounded queue)
            -> EmbeddingProviderLease (shared or evictable)
  -> RetrievalPipeline
       -> candidate iterator
       -> bounded TopK heap
       -> response formatter
```

**Transport boundary.** Receives a request and cancellation signal, then calls the existing tool implementation. It must not own repositories, databases, or model instances.

**IndexerPool boundary.** Owns repository lifecycle and leases. It is the only component allowed to create or close a repository indexer in global-server mode. Dedicated single-repository mode may bypass the pool but must use the same resource interfaces.

**RepositoryIndexer boundary.** Owns one repository’s stores, watcher, and indexing state. `close()` must stop timers/watchers, cancel queued work, release provider leases, close the database, and become idempotent.

**EmbeddingScheduler boundary.** Owns bounded in-flight embedding work. It must expose queue depth, bytes queued, active jobs, cancellation, and rejection when limits are exceeded.

**RetrievalPipeline boundary.** Consumes rows incrementally and maintains only bounded candidate state. It must not call an API that returns every embedding as an in-memory array for normal search.

**Database boundary.** Applies per-connection SQLite pragmas and exposes connection close state. It must not decide pool eviction policy.

### Invariants

1. An indexer is either `active`, `idle`, `evicting`, `closed`, or `failed`; no request may use a closed indexer.
2. Every acquired `IndexerLease` is released in a `finally` block.
3. The pool never exceeds `maxResidentIndexers` and never evicts an indexer with a nonzero lease count.
4. A provider lease is released when its indexer closes or an embedding operation completes.
5. Queue admission is atomic: a rejected job does not partially write chunks, embeddings, or reference rows.
6. Retrieval retains at most `maxCandidates` scored items and at most `topK` final results.
7. A cancellation signal stops new work and is checked between database batches, embedding batches, and result-scoring batches.
8. No operation may silently change repository, provider, query scope, ranking mode, or result completeness.
9. Durable state is committed only after all required work for the transaction succeeds; rollback leaves the previous file-owned graph intact.

### Data flow

1. The transport creates a request budget containing deadline, memory class, and cancellation signal.
2. The pool acquires an indexer lease, updates its LRU timestamp, and increments the lease count.
3. The tool executes using bounded database iteration and bounded embedding/retrieval queues.
4. The tool emits metrics and structured logs containing repository identity, operation, budget, queue state, and outcome.
5. The lease is released. If the indexer is idle and the pool is over budget, the pool evicts the least-recently-used eligible indexer.
6. Eviction is asynchronous but bounded: the pool reserves capacity before opening another indexer and reports `POOL_CAPACITY` if no safe capacity exists before the request deadline.

### Section acceptance criteria

- A design-level integration test proves that two concurrent requests cannot observe a closed indexer.
- Pool admission, lease release, and eviction are visible in structured logs.
- A killed or cancelled operation leaves no half-written file graph and releases all leases.

## Data models and schemas

### Runtime models

```ts
type ResourceBudget = {
  maxResidentIndexers: number;
  maxEmbeddingQueueItems: number;
  maxEmbeddingQueueBytes: number;
  maxRetrievalCandidates: number;
  requestDeadlineMs: number;
};

type IndexerLease = {
  repoKey: string;
  leaseId: string;
  acquiredAtMs: number;
  release(): void; // idempotent
};

type PoolEntry = {
  repoKey: string;
  indexer: Indexer;
  state: "active" | "idle" | "evicting" | "closed" | "failed";
  leaseCount: number;
  lastUsedAtMs: number;
  estimatedBytes: number;
};
```

### Persistent schema

No new durable table is required for the first implementation. Existing repository metadata remains authoritative. Runtime state such as leases, queue depth, and eviction timestamps must not be persisted in the repository database.

If later measurement proves that incremental embedding checkpoints are required, add a versioned table:

```sql
CREATE TABLE embedding_jobs (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'complete', 'failed')),
  next_chunk_offset INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  updated_at INTEGER NOT NULL
);
```

Do not add this table until a benchmark shows that bounded in-memory batching cannot meet the target; it adds crash-recovery complexity.

### Configuration

Configuration is explicit and validated at startup:

```text
SVERKLO_MAX_RESIDENT_INDEXERS       default: 2
SVERKLO_SQLITE_CACHE_MB             default: 16
SVERKLO_EMBED_MAX_ITEMS              default: 32
SVERKLO_EMBED_MAX_BYTES              default: 8 MiB
SVERKLO_RETRIEVAL_MAX_CANDIDATES     default: 10,000
SVERKLO_RESOURCE_MODE                default: bounded
SVERKLO_RETRIEVAL_MODE               default: bounded; legacy is a one-release rollback
```

Invalid, negative, or non-finite values are startup errors. `unbounded` is permitted only under an explicit development flag and must be printed in the startup diagnostic.

### Section acceptance criteria

- Configuration validation rejects invalid values with stable error codes.
- Existing databases open without migration when no persistent schema is added.
- If a migration is later added, old and new schema fixtures pass round-trip and rollback tests.

## Performance targets

Targets are measured on a documented fixture and on a large-repository fixture; report median and p95.

| Scenario | Target | Measurement |
|---|---:|---|
| Repeatedly switch among 10 repositories | RSS increase <= 256 MiB after warm-up | process RSS and heap used after each cycle |
| Resident indexer count | Never exceeds configured cap | pool gauge and assertion |
| Idle eviction | <= 2 seconds after capacity pressure | eviction latency histogram |
| Incremental index of 1,000 changed chunks | Peak heap increase <= 256 MiB over baseline | `process.memoryUsage()` plus RSS |
| Retrieval over 100,000 embeddings | Retrieval working set <= 128 MiB above baseline | RSS sampled during scan |
| Top-K retrieval | p95 <= 2 seconds on fixture hardware | end-to-end timer |
| Indexer cancellation | durable cancellation <= 1 second after batch boundary | cancellation latency |
| No-op index | p95 <= 250 ms after warm-up | index duration |

Targets must be recorded with Node version, model, CPU, repository fixture SHA, concurrency, and configured budgets. A benchmark that cannot record those fields is invalid evidence.

## Instrumentation and diagnostics

Emit JSON logs with these fields:

```text
event, timestamp, request_id, repo_key, operation, phase,
deadline_ms, duration_ms, heap_used_bytes, rss_bytes,
resident_indexers, lease_count, queue_items, queue_bytes,
db_cache_mb, candidates_seen, candidates_retained,
outcome, error_code
```

Required counters and histograms:

- `indexer_pool_resident`
- `indexer_pool_evictions_total{reason}`
- `indexer_pool_eviction_duration_ms`
- `embedding_queue_rejected_total{reason}`
- `embedding_queue_bytes`
- `embedding_active_jobs`
- `retrieval_candidates_seen`
- `retrieval_candidates_retained`
- `retrieval_duration_ms`
- `index_duration_ms{phase}`
- `resource_failure_total{error_code}`

Expose a local diagnostic command or MCP status field showing current counts and budgets. Do not expose source contents, embeddings, or absolute paths unless already permitted by the existing status contract.

Sampling must be cheap: no heap snapshots, full embedding dumps, or recursive filesystem scans in the normal diagnostic path.

### Section acceptance criteria

- Every request outcome has one terminal structured event.
- A failed or cancelled request includes an error code and resource counters.
- Diagnostic output can distinguish pool retention, embedding queue pressure, retrieval pressure, and database pressure without inspecting process internals.

## Error handling, retries, and no silent fallback

### Stable error codes

- `POOL_CAPACITY`: no eligible indexer can be admitted before the deadline.
- `INDEXER_CLOSING`: request raced with eviction; caller may retry once through the pool.
- `EMBED_QUEUE_FULL`: configured queue item or byte limit exceeded.
- `RETRIEVAL_BUDGET_EXCEEDED`: candidate scan cannot satisfy the requested operation within its explicit budget.
- `RESOURCE_DEADLINE`: operation exceeded its deadline.
- `INDEX_CANCELLED`: caller cancellation was observed.
- `INDEX_TRANSACTION_FAILED`: rollback was attempted; previous durable state is retained when possible.
- `INDEXER_CLOSE_FAILED`: cleanup failed and the entry is quarantined rather than reused.

### Retry policy

- Retry `INDEXER_CLOSING` once with a fresh lease and the same repository key.
- Do not retry `EMBED_QUEUE_FULL`, `RETRIEVAL_BUDGET_EXCEEDED`, or `RESOURCE_DEADLINE` automatically; retries would amplify pressure.
- Retry transient SQLite busy errors with bounded exponential backoff: 25 ms, 50 ms, 100 ms, maximum three attempts, only before any externally visible mutation.
- Embedding retries must be idempotent by `(file_id, content_hash, chunk_id)` and must not duplicate references.
- Cancellation and process shutdown are never retried.

### No silent fallback policy

If a budget prevents the requested operation, return an explicit error or an explicit partial-result marker already supported by the tool contract. Never silently:

- switch to another repository;
- drop graph edges;
- lower `topK` or query detail;
- switch embedding providers;
- skip files or chunks;
- return a partial answer as complete.

### Section acceptance criteria

- Each error code has a unit test and an integration reproduction.
- Automatic retry counts are bounded and logged.
- A forced budget failure is visible to the MCP caller and cannot produce a success-shaped response.

## Test plan

### Unit tests

1. Pool admission at cap, lease counting, idempotent release, LRU ordering, and non-eviction of leased entries.
2. Eviction state transitions, cleanup ordering, repeated `close()`, and cleanup failure quarantine.
3. Embedding queue item/byte admission, cancellation, bounded batching, and retry idempotency.
4. Retrieval top-K heap retains no more than the configured candidate count and produces the same ordered results as the existing full-sort implementation on small fixtures.
5. Configuration parsing and invalid-value errors.
6. Error-code mapping and no-silent-fallback response formatting.

### Integration tests

1. Open more repositories than the pool cap; verify eviction and reopen behavior.
2. Run concurrent searches while forcing eviction pressure; verify leases prevent use-after-close.
3. Cancel indexing during parsing, embedding, and commit; verify rollback and subsequent successful reindex.
4. Force an embedding failure and verify prior file chunks, references, and embeddings remain queryable.
5. Exercise a large synthetic embedding table and verify bounded retrieval memory and equivalent top-K output.
6. Restart against existing v10/v11 databases and verify schema compatibility and graph counts.
7. Run both stdio and Streamable HTTP transports using the same runtime interfaces; do not change transport behavior.

### End-to-end tests

1. Start the built owner process with a two-repository fixture and configured budgets.
2. Issue overlapping MCP `search`, `refs`, `impact`, and indexing requests.
3. Capture structured logs, process RSS, heap usage, latency, cancellations, and terminal outcomes.
4. Assert no request returns a success response after a resource failure.
5. Repeat the workload for 100 cycles and assert resident indexer count, RSS trend, and file descriptor count remain bounded.

### Logging expectations

- Tests fail if a request has no terminal event.
- Tests fail if a retry occurs without a retry reason and attempt number.
- Tests fail if eviction occurs with a nonzero lease count.
- Tests redact source contents, embeddings, credentials, and user home paths where not required.
- Performance tests print machine-readable JSON summaries, not only human-readable timing lines.

### Section acceptance criteria

- Unit, integration, and E2E suites cover every stable error code.
- The full existing test suite passes unchanged except for intentionally added diagnostics assertions.
- Performance tests pass twice consecutively on the CI fixture or report a classified environmental skip; they may not silently skip.

## Rollout and compatibility

### Phase 0: observe

- Ship instrumentation behind `SVERKLO_RESOURCE_MODE=observe`.
- Preserve current behavior while recording pool count, RSS, queue sizes, candidate counts, and indexing buffers.
- Run the workload against small, medium, and large fixtures for baseline numbers.

### Phase 1: bounded pool and queues

- Enable `bounded` mode by default for new installations.
- Keep an escape hatch for one release: `SVERKLO_RESOURCE_MODE=legacy`, with a startup warning and telemetry event.
- Do not change persistent schema.

### Phase 2: bounded retrieval

- Enable streaming/top-K retrieval after output-equivalence tests pass.
- Roll back independently using `SVERKLO_RETRIEVAL_MODE=legacy` if ranking or latency regressions appear.
- The retrieval rollback disables only the candidate-admission ceiling; request deadlines,
  cancellation, and explicit per-request limits remain authoritative. Startup emits a warning
  when the rollback is active, and the diagnostic includes `retrieval_mode`.

### Phase 3: indexing transaction refinement

- Enable bounded indexing buffers and transaction boundaries after cancellation and rollback tests pass.
- If atomicity changes are necessary, introduce an explicit migration/version and document which failure points are recoverable.

### Operational safeguards

- Add systemd `MemoryHigh` and `MemoryMax` recommendations to deployment documentation, but do not hard-code host-specific limits into the application.
- Restarting the owner process is an operational recovery action, not a correctness mechanism.
- Never push changes to the maintainer repository from this fork.

### Section acceptance criteria

- Each phase has a feature flag, metric comparison, rollback procedure, and owner.
- Existing databases and MCP clients continue to work throughout rollout.
- Legacy mode is removed only after one release with no unresolved correctness or memory regressions.

## Dependency-graph task breakdown

Tasks are intentionally small and dependency-aware.

| ID | Task | Depends on | Deliverable |
|---|---|---|---|
| R0 | Capture baseline workload and RSS/heap metrics | — | Versioned benchmark report and fixture metadata |
| R1 | Define resource configuration and typed error codes | R0 | Config parser, error catalog, tests |
| R2 | Add runtime metrics and structured lifecycle events | R1 | Metrics module and log schema |
| R3 | Add `IndexerLease` and bounded pool admission | R1, R2 | Pool implementation and unit tests |
| R4 | Implement safe idempotent indexer eviction | R3 | Close/quarantine path and integration tests |
| R5 | Add shared/bounded embedding scheduler | R1, R2 | Queue, cancellation, retry tests |
| R6 | Replace full retrieval materialization with bounded iteration/top-K | R1, R2 | Streaming store API, equivalence tests |
| R7 | Bound indexing buffers and define transaction checkpoints | R0, R1, R5 | Indexer implementation, rollback tests |
| R8 | Add database cache budget and benchmark | R0, R1 | Tuned pragma/configuration and SQLite tests |
| R9 | Add stdio/HTTP end-to-end workload gate | R3, R5, R6, R7 | Reproducible E2E runner |
| R10 | Run observe-mode comparison and review regressions | R2, R9 | Go/no-go report |
| R11 | Enable bounded mode and document rollback | R4, R5, R6, R7, R8, R10 | Release configuration and operator runbook |
| R12 | Remove legacy paths after compatibility window | R11 | Cleanup change and migration note |

### Suggested implementation order

`R0 -> (R1, R2) -> R3 -> R4 -> R5 -> (R6, R7, R8) -> R9 -> R10 -> R11 -> R12`

Parallel work is allowed only when the dependency rows are complete. Every task must include focused tests and a machine-readable benchmark or diagnostic result where applicable.

## Definition of done

- No unbounded resident-indexer pool remains in the default runtime.
- Normal retrieval does not materialize the complete embedding table.
- Indexing queue and working buffers have explicit limits.
- Resource failures are typed, logged, visible to callers, and not silently downgraded.
- Existing database fixtures, MCP contract tests, transport tests, and full CI pass.
- The benchmark report meets every target or records an explicitly approved exception with measured evidence.
