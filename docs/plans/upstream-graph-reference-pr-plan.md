# Upstream PR Plan: Complete Graph References Outside Retrieval Chunks

Status: proposed
Target: `sverklo/sverklo` `main`
Owner: contributor + upstream maintainer alignment required

## 0. Original intent

Sverklo currently derives graph references from retrieval chunks. Valid calls or
other references that occur outside named parser chunks can therefore be absent
from `refs`, `impact`, audit counts, and PageRank inputs even though the source
file is indexed. The change must make graph coverage complete for the existing
reference extractor without creating artificial retrieval or embedding chunks.

The upstream PR must be independent of the fork's native Streamable HTTP owner,
systemd service, global runtime, session lifecycle, and local configuration work.

## 1. Goals and non-goals

### Goals

- Store every accepted graph reference with owning file identity and an absolute
  source line.
- Preserve retrieval chunks, embeddings, search ranking, and existing chunk
  provenance.
- Make full indexing and incremental `reindexFile()` use the same coverage path.
- Expose file-only references honestly as `file-range` provenance.
- Preserve compatibility for existing databases and API consumers.
- Provide migration, rollback, performance, security, and end-to-end evidence.

### Non-goals

- Do not enlarge or reshape retrieval chunks merely to expose graph references.
- Do not change embedding chunk sizes, PageRank mathematics, search ranking, or
  watcher cadence.
- Do not count imports as call edges unless the existing extractor classifies
  them as edges.
- Do not replace the extractor with a type checker or language server.
- Do not include HTTP transport, systemd, owner lifecycle, or fork-only setup
  changes.

### Acceptance criteria

- A clean worktree based on upstream `main` contains only graph, migration,
  tests, and narrowly related documentation changes.
- Existing chunk-backed behavior is unchanged.
- Previously omitted valid references are returned with exact file and line
  provenance.
- Upstream CI-equivalent checks pass before a PR is opened.

## 2. Maintainer alignment and contribution channel

### Deliverables

1. Open a concise technical issue or General Discussion describing the gap,
   reproduction, proposed compatibility shape, and planned test evidence.
2. Ask whether the maintainer prefers issue-first discussion or a direct PR.
3. Disclose AI assistance in the proposal and PR; claim human review only for
   work actually reviewed and verified.
4. Do not push to the upstream maintainer repository until explicit approval is
   received.

### Rationale

The repository has no explicit contributor or AI-code policy. Existing
Discussions are used for proof receipts and product/design feedback, while
merged engineering work follows focused issue/PR patterns. An alignment step
avoids presenting a large fork seam as an upstream feature and lets the
maintainer choose the preferred venue.

### Acceptance criteria

- The proposal identifies the exact reproduction and does not overclaim total
  semantic/type-aware graph completeness.
- The maintainer's preferred venue is recorded before publication.
- The eventual PR states the AI-assistance disclosure and verification scope.

## 3. Architecture: separate retrieval ownership from graph ownership

### Deliverables

Introduce explicit ownership in `symbol_refs`:

```text
source_file_id   required — authoritative source ownership
source_chunk_id  nullable — optional retrieval/provenance context
target_name      existing target symbol/name
line             absolute one-based source line
```

Use a shared graph-reference pipeline:

```text
source file
  ├─ parser chunks ───────► chunk-backed references
  └─ uncovered ranges ────► file-owned references
                                  │
                                  ▼
                         one symbol_refs table
                                  │
                   refs / impact / audit / PageRank
```

Add a single provenance mapper that returns:

```json
{
  "file_path": "src/example.ts",
  "ref_line": 240,
  "chunk_id": null,
  "chunk_name": null,
  "chunk_type": "file-range",
  "source_kind": "file-range"
}
```

### Architecture improvements

1. Keep range computation, reference extraction, persistence, and response
   mapping as separate modules.
2. Define one internal `GraphReference` type before adapting storage rows.
3. Centralize deletion-and-reinsert behavior for full and incremental indexing.
4. Make provenance explicit instead of using nullable fields as an implicit
   protocol.
5. Keep graph extraction independent of embeddings so the graph safety net does
   not increase model work.

### Rationale and expected benefit

The elegant boundary is ownership, not chunk fabrication. Retrieval chunks are
optimized for context windows; graph references are optimized for source
relationships. Treating them as separate concerns removes the chunk-coverage
coupling, prevents fake context units, simplifies query correctness, and leaves
search behavior stable.

### Constraints

- Every stored row has a file owner and absolute line.
- Existing chunk-backed rows retain their chunk IDs.
- File-only rows never receive fabricated chunk IDs or function/class labels.
- The response mapper must preserve existing fields and ordering.
- No graph-only code may call the embedder.

### Acceptance criteria

- The same source reference cannot be stored once as chunk-owned and once as
  file-owned solely because it crosses a range boundary.
- Full indexing and `reindexFile()` produce equivalent rows for the same file.
- Consumers can distinguish `chunk` and `file-range` provenance without parsing
  nullable fields heuristically.
- Retrieval output for an unchanged file is byte-identical before and after.

## 4. Schema and migration

### Deliverables

1. Add a versioned migration that adds `source_file_id` to legacy rows by
   joining through their existing chunks.
2. Make `source_chunk_id` nullable after file ownership is populated.
3. Add indexes for file-owned and chunk-owned target lookup paths.
4. Update TypeScript types and SQL query helpers.
5. Add a migration checksum/version guard so an unknown partially applied state
   fails loudly rather than being guessed at.

### Security and reliability improvements

- Run the migration inside one transaction.
- Validate foreign keys before and after schema transformation.
- Reject ambiguous legacy rows instead of assigning ownership silently.
- Keep migrations idempotent and crash-safe.
- Do not log source contents, symbol bodies, or private absolute paths.
- Ensure database files retain existing restrictive permissions.

### Rationale and expected benefit

File ownership is the durable invariant. A versioned transaction prevents the
index from entering a state where graph queries silently discard rows or mix
old and new ownership semantics. Explicit refusal on ambiguity is safer than a
best-effort migration that produces plausible but incorrect impact results.

### Acceptance criteria

- A previous-version fixture opens and preserves every reference.
- A fresh database creates the final schema directly.
- Running the migration twice preserves row count, keys, targets, lines, and
  ownership exactly.
- `PRAGMA foreign_key_check` returns zero rows.
- Simulated interruption rolls back the schema/data change cleanly.
- Unknown migration state returns an actionable error and does not continue.

## 5. Uncovered-range extraction

### Deliverables

Create a pure helper such as:

```ts
extractUncoveredReferences({
  sourceText,
  chunks,
  extractReferences,
}): GraphReference[]
```

Algorithm:

1. Normalize parser spans to one-based inclusive intervals.
2. Validate and discard impossible spans with a diagnostic; never produce
   negative or out-of-file lines.
3. Merge overlapping and adjacent covered intervals.
4. Compute complementary uncovered intervals while preserving all source lines.
5. Run the existing extractor for each interval.
6. Translate local matches to absolute lines.
7. Deduplicate exact `(file, target, line)` tuples only.
8. Sort deterministically by file, line, target, and provenance.

### Missing-feature improvements

- Add an explicit extraction budget per file/range to prevent pathological files
  from causing unbounded work.
- Record a bounded diagnostic when a range is skipped due to malformed parser
  output or budget exhaustion.
- Make range processing cancellation-aware so watcher shutdown cannot leave a
  half-written file result.

### Rationale and expected benefit

Complement ranges give complete line coverage without polluting retrieval. A
bounded, cancellation-aware helper also prevents adversarial or unusually large
files from turning the safety net into a denial-of-service vector.

### Acceptance criteria

- A top-level call outside a named chunk is returned at its exact line.
- Calls inside named chunks are not duplicated.
- Adjacent/overlapping spans produce stable ranges and no duplicates.
- Imports, comments, and blank lines preserve line offsets.
- Files with no named chunks are supported.
- Malformed spans fail closed with structured diagnostics.
- Range processing obeys the configured budget and cancellation signal.

## 6. Full and incremental indexing

### Deliverables

Refactor both paths through one file indexing transaction:

1. Start a file-scoped transaction.
2. Delete all prior references owned by the file.
3. Replace current chunk records according to existing indexing semantics.
4. Insert chunk-backed references with file and chunk ownership.
5. Insert uncovered references with file ownership only.
6. Commit all reference, chunk, and file metadata changes atomically.
7. On failure, roll back all writes for that file and preserve the prior valid
   index state.

### Constraints

- Full indexing and `reindexFile()` cannot have separate coverage algorithms.
- Failed embedding must not delete valid prior graph state prematurely.
- A file reindex must not modify unrelated files.
- Stale references must be removed before replacement, within the same commit
  boundary.

### Acceptance criteria

- Full indexing returns every valid fixture call site.
- Incremental reindex adds new uncovered calls.
- Removing one call removes exactly its owned row.
- Forced parser, embedding, cancellation, and transaction failures leave no
  partial file-owned rows.
- Repeated reindexing is idempotent.
- Unchanged retrieval chunks and embeddings remain unchanged.

## 7. Graph consumers and API compatibility

### Deliverables

Update storage queries and response mapping for:

- `refs`;
- `impact`;
- audit and god-node counts;
- PageRank/reference aggregation;
- exact and substring lookup paths.

### Constraints

- Preserve limits, ordering, partitioning, and cross-repository behavior.
- Preserve fields used by existing clients.
- Do not count imports as calls by accident.
- Escape substring/wildcard query input according to current semantics.
- Never represent file-only provenance as a named chunk.

### Acceptance criteria

- `refs createWorkspaceLock` includes previously uncovered call sites.
- `impact createWorkspaceLock` includes file-only callers safely.
- Audit/PageRank counts include each source exactly once.
- Existing chunk-backed responses remain compatible.
- Exact and substring searches both include file-owned rows correctly.
- Query failures return explicit errors rather than silently dropping rows.

## 8. Unit-test plan

### Deliverables

Add deep behavioral tests for:

1. Interval normalization and merging.
2. Empty files and files with no named chunks.
3. First/last-line boundaries.
4. Imports, comments, blank lines, and multiline calls.
5. Duplicate calls on different lines.
6. Malformed/overlapping/out-of-range spans.
7. Extraction budgets and cancellation.
8. Migration idempotency and foreign-key integrity.
9. Query provenance mapping.
10. Exact versus substring matching and wildcard escaping.
11. Transaction rollback after parser, embedder, and database failures.

### Test-quality constraints

- Prefer real parser and SQLite fixtures over shallow mocks.
- Mock only nondeterministic external boundaries such as the embedder, and make
  those mocks assert call counts so graph-only paths prove zero embedding work.
- Assert stored rows and public output together.
- Include regression names tied to the original undercount.

### Acceptance criteria

- Every new branch in range calculation has a behavioral test.
- Success, failure, boundary, concurrency, cancellation, and idempotency paths
  are covered.
- Tests prove no duplicate or fabricated chunk rows.
- Tests prove no source contents or private paths enter telemetry/log output.
- Tests are deterministic under serial and parallel execution.

## 9. Integration and end-to-end test plan

### Deliverables

Build a real fixture workflow:

```text
fixture source
  → real parser
  → real indexer
  → real SQLite migration
  → real refs/impact tool calls
  → file edit
  → real incremental reindex
  → repeat queries
```

Cover:

- legacy database upgrade;
- fresh indexing;
- incremental add/remove/change;
- concurrent reads during reindex;
- cancellation during uncovered extraction;
- parser/embedding failure rollback;
- exact and substring queries;
- unchanged search/embedding invariants;
- representative multi-file repository performance.

### Structured diagnostics

Each integration step must log structured fields:

```json
{
  "test": "uncovered-reference-e2e",
  "step": "incremental-reindex",
  "correlation_id": "...",
  "repo_fixture": "...",
  "file": "fixture.ts",
  "expected_refs": 2,
  "actual_refs": 2,
  "artifact_dir": "..."
}
```

On failure, retain the fixture, migration database, events, query responses,
and normalized status snapshot. Redact source contents and private paths from
the summary.

### Acceptance criteria

- The original frog reproduction passes through public `refs` and `impact`.
- Legacy and fresh databases produce compatible chunk-backed results.
- Incremental edits update only the changed file’s references.
- Concurrent readers never observe a partially replaced file’s rows.
- Failure artifacts identify the failing step and correlation ID.
- End-to-end tests pass on upstream’s supported Node/OS CI matrix.

## 10. Performance, security, and privacy

### Deliverables

Measure before/after:

- indexing duration;
- uncovered-range extraction duration;
- embedding invocation count;
- database size;
- `refs` latency;
- `impact` latency;
- incremental reindex latency;
- memory use on large files.

Add bounded diagnostics for graph-reference counts and migration state.

### Constraints

- No code, query, symbol body, or private source path may be sent to telemetry.
- Graph-only extraction must not invoke remote or local embeddings.
- Per-file and per-run work must obey existing resource limits.
- Error messages must not expose database contents or secrets.
- File permissions must remain restrictive for indexes and retained artifacts.

### Acceptance criteria

- Graph-only extraction produces zero embedding calls.
- Performance overhead stays within an agreed, recorded budget.
- Large-file tests demonstrate bounded memory/work.
- Security tests cover path traversal, malformed spans, injection-shaped symbol
  names, and secret leakage in logs/telemetry.
- Failure reporting contains actionable diagnostics without source disclosure.

## 11. Rollout and rollback

### Deliverables

1. Land migration/readers in a backward-compatible sequence.
2. Reindex affected files after upgrading.
3. Provide upgrade and rollback documentation.
4. If maintainers want staged activation, add a feature flag defaulting to the
   current safe behavior and remove it only after validation.

### Constraints

- Never drop migrated columns or rows during rollback.
- Do not require deleting the user’s entire index.
- Do not silently downgrade schema versions.
- Existing clients may ignore new provenance fields safely.

### Acceptance criteria

- Upgrade from the previous release succeeds.
- Reindexing is safe to repeat.
- Rollback readers can open migrated databases without corrupting data.
- Failed rollout leaves a recoverable index and actionable operator guidance.

## 12. Upstream PR packaging and verification

### Deliverables

Prepare a clean worktree from upstream `main` with three focused commits:

1. `feat(storage): add file-owned symbol reference provenance`
2. `feat(indexer): index references outside retrieval chunks`
3. `test: cover uncovered graph references and migration compatibility`

Add documentation to the closest implementation commit or as a fourth focused
documentation commit.

### Explicit exclusions

- native HTTP owner/runtime;
- systemd units;
- session repository affinity;
- fork-local MCP configuration;
- beads, handoffs, and operational artifacts;
- unrelated refactors or formatting churn.

### Verification commands

```bash
npm ci
npm run build
npm run lint:assets
npm test
git diff --check
```

### Acceptance criteria

- The clean worktree has no merge conflict against upstream `main`.
- The diff contains no HTTP-owner or fork-local files.
- All upstream CI-equivalent commands pass.
- PR body includes reproduction, architecture, migration, compatibility,
  performance, security/privacy, rollback, and test evidence.
- No upstream push or PR creation occurs without explicit authorization.

## 13. Revision record

The following revisions were applied directly to this plan after review:

### Architecture improvement

Separated retrieval ownership from graph ownership, introduced explicit
`GraphReference` provenance, and required a shared full/incremental indexing
pipeline. This prevents synthetic chunks and reduces implementation drift.

### Missing-feature improvements

Added malformed-span handling, extraction budgets, cancellation, exact
idempotency requirements, substring/wildcard coverage, concurrent-reader
behavior, and staged rollout options.

### Security and privacy improvements

Added migration ambiguity refusal, transactional schema changes, path and
symbol-name hardening, bounded memory/resource requirements, secret-redaction
tests, restrictive artifact handling, and telemetry non-disclosure criteria.

### Unit-test improvements

Expanded coverage from basic success cases to malformed ranges, boundaries,
rollback, cancellation, concurrency, idempotency, query escaping, provenance,
and embedder call-count assertions.

### End-to-end-test improvements

Added legacy upgrade, fresh/indexed parity, incremental add/remove, concurrent
readers, failure rollback, structured correlation logging, retained artifacts,
redaction expectations, and supported-OS verification.
