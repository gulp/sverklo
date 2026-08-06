---
type: Plan
title: Complete symbol references outside retrieval chunks
description: Preserve retrieval chunks while storing graph references from uncovered source ranges so refs and impact do not silently omit valid callers.
status: complete
execution: completed
generated: { by: GPT-5, at: 2026-08-06T00:00:00+03:00 }
stale_after: 2026-09-06
sources:
  - id: repository
    resource: /home/gulp/src/sverklo
    title: Sverklo source and index-schema inspection
extraction: { count: 0, mode: fixed }
---

# Implementation Plan — Complete symbol references outside retrieval chunks

**Finding:** `createWorkspaceLock` has 13 exact source occurrences in frog, but Sverklo returns 9 because two real call sites and two imports lie outside indexed chunks; upstream issue #16 fixed skipped declarations, not uncovered code between declarations.
**Change:** Keep semantic retrieval chunks unchanged and add file-owned graph references for uncovered source ranges.

**Fixture drift note:** The numeric finding above is the baseline captured when
this plan was written. The shared frog working tree has since gained additional
`createWorkspaceLock` occurrences, so current verification must assert the
invariant (all call sites are graph-visible while imports and the declaration are
not call edges) in addition to retaining the baseline counts as historical
evidence.

Owner: Sverklo maintainers
Repo: /home/gulp/src/sverklo
Files changed: `src/storage/database.ts`, `src/storage/symbol-ref-store.ts`, `src/indexer/indexer.ts`, `src/indexer/parser.test.ts`, `src/indexer/indexer-*.test.ts`, and migration/schema documentation as needed

## Scope

| Unit | In scope | Boundary that decides inclusion |
|---|---|---|
| Reference storage | `symbol_refs` ownership and migration | Every graph reference has a source file; chunk ownership is optional |
| Indexing | Full and incremental file indexing | Extract references from existing chunks plus uncovered line ranges |
| Graph consumers | `refs`, `impact`, audit/god-node counts, PageRank inputs | Existing output shape remains compatible; file-only references use explicit null/derived chunk metadata |
| Parser | Existing parsed chunk spans | Do not add retrieval chunks solely to make graph coverage complete |
| Tests | TS/JS declaration files and mixed top-level/test code | Reproduce covered and uncovered call sites, including incremental reindex |
| User-facing docs | Index format and limitation notes | Document graph coverage separately from embedding/retrieval coverage |

Verified: the current schema requires `source_chunk_id`, and all indexer paths extract references only from `result.chunks`. Verified: frog’s missing calls are outside chunk spans, while the file hash is current. Assumed: SQLite table rebuilds for the nullable foreign key are acceptable under the project’s existing migration policy; confirm this in §1 before implementation.

## Global constraints

1. **C1.** Do not create artificial retrieval or embedding chunks merely to make graph references visible.
2. **C2.** Every stored reference must retain `source_file_id` and an absolute source line; `source_chunk_id` is optional metadata, never the source of truth for ownership.
3. **C3.** Preserve existing `refs`, `impact`, audit, and PageRank semantics for references already inside named chunks.
4. **C4.** Do not count import declarations as call/reference edges unless the existing extractor explicitly classifies them; acceptance must distinguish exact `rg` occurrences from graph references.
5. **C5.** Full indexing and `reindexFile()` must use the same coverage algorithm, including deletion of stale file-owned references before insertion.
6. **C6.** A migration must be idempotent, preserve all existing rows, and be safe for databases created by older supported versions.
7. **C7.** Never claim complete graph coverage from a chunk count or embedding coverage percentage; report retrieval coverage and graph-reference coverage separately.

## §1 — Verify the migration and compatibility seam

**Deliverable:** A reviewed storage migration design that adds file ownership without breaking existing databases or consumers.

Steps:
1. Record the current schema/data version and all SQL queries that assume `source_chunk_id` is non-null.
2. Add a versioned migration that adds `source_file_id` and permits `source_chunk_id` to be null while preserving existing rows by joining each old reference through `chunks.file_id`.
3. Add indexes for `(source_file_id, target_name)`, `(source_chunk_id, target_name)`, and the existing target lookup path.
4. Update `SymbolRef` and `ImpactResult` types so file-only references are explicit rather than represented by fabricated chunk IDs.
5. Make the migration run twice in a test and assert identical row counts, keys, and target/line values after the second run.

**Acceptance criteria:**
- AC1.1 — A database fixture from the previous schema opens successfully and preserves every pre-migration `symbol_refs` row.
- AC1.2 — A fresh database and a migrated database expose the same public TypeScript types and existing chunk-backed `refs`/`impact` results.
- AC1.3 — Running the migration twice produces no duplicate rows and exits successfully both times.
- AC1.4 — `PRAGMA foreign_key_check` returns zero rows after migration.

## §2 — Add one shared uncovered-range reference extractor (Blocks §3; §3 Gate: §2)

**Deliverable:** A pure indexing helper that partitions a file into covered and uncovered line ranges and emits absolute-line references only for uncovered ranges.

Steps:
1. Build normalized, merged chunk intervals from `ParseResult.chunks` using one-based inclusive line numbers.
2. Compute the complementary uncovered intervals, retaining imports, comments, and blank lines in the input so line offsets remain exact.
3. For each uncovered interval, call the existing `extractReferences` with no synthetic self-name and translate relative line offsets to absolute file lines.
4. Deduplicate only exact `(file, optional chunk, target, line)` rows; do not collapse two calls on different lines.
5. Keep the helper independent of embedding and retrieval ranking.

**Acceptance criteria:**
- AC2.1 — Given a file with a function chunk and a top-level call outside it, the helper emits one file-owned reference at the call’s exact line.
- AC2.2 — Given a call inside an existing chunk, the helper emits no duplicate file-owned row.
- AC2.3 — Given overlapping or adjacent parser spans, the helper emits stable, sorted ranges and no duplicate references.
- AC2.4 — Unit tests prove line numbers remain correct when an uncovered range begins after imports and blank lines.

## §3 — Wire full and incremental indexing

**Deliverable:** Both indexing paths populate complete graph references without changing retrieval chunk counts.

Steps:
1. Before re-indexing a file, delete all `symbol_refs` owned by its `source_file_id`; retain chunk deletion as a separate operation.
2. While inserting each parsed chunk, store references with both `source_file_id` and `source_chunk_id`.
3. Run the §2 helper over uncovered ranges and store those references with `source_chunk_id = NULL`.
4. Apply the identical sequence in `index()` and `reindexFile()`; factor shared insertion logic so the paths cannot drift.
5. Verify that failed parsing/indexing rolls back both chunk-backed and file-owned reference writes with existing transaction behavior.

**Acceptance criteria:**
- AC3.1 — A fresh index of the frog fixture reports the two scheduler call sites for `createWorkspaceLock` at lines 238 and 240 through `refs`/`impact`.
- AC3.2 — On the baseline fixture, the `rg` count remains 13 while graph results increase from 9 to 11 because imports are not call edges under C4; on later fixture revisions, the exact-match count may grow, but every call site is graph-visible and import/declaration-only matches remain excluded.
- AC3.3 — `reindexFile()` after removing one uncovered call removes exactly that file-owned row and leaves unrelated files unchanged.
- AC3.4 — Retrieval chunk count, chunk contents, embeddings, and search results for an unchanged file are byte-for-byte unchanged except for graph-derived metadata.
- AC3.5 — A forced indexing failure leaves no partial file-owned references for the failed file.

## §4 — Make graph consumers file-aware

**Deliverable:** `refs`, `impact`, audit/god-node statistics, and PageRank-related callers include file-owned references with honest provenance.

Steps:
1. Update store queries to join file metadata directly and left-join chunk metadata.
2. For file-only rows, return `chunk_id: null`, `chunk_name: null`, `chunk_type: "file-range"`, and `start_line = end_line = ref_line`.
3. Preserve current ordering, limits, partitioning, deduplication, and cross-repo behavior for chunk-backed rows.
4. Update god-node and audit queries to count source files directly, avoiding inner joins that discard file-only rows.
5. Add response evidence indicating whether a reference came from a named chunk or an uncovered file range.

**Acceptance criteria:**
- AC4.1 — `refs createWorkspaceLock` includes both uncovered scheduler call sites and identifies their file and lines.
- AC4.2 — `impact createWorkspaceLock` includes file-only callers without throwing on null chunk metadata.
- AC4.3 — Audit/god-node counts include file-only rows exactly once and preserve distinct-source-file counts.
- AC4.4 — Existing consumers that only read `file_path`, `ref_line`, and target counts pass unchanged.
- AC4.5 — A response never labels a file-only reference as a function/class chunk.

## §5 — Regression, migration, and performance coverage

**Deliverable:** Tests and documentation that prevent the graph/retrieval coverage regression from returning.

Steps:
1. Add parser/indexer fixtures for declaration-only files, mixed declaration plus top-level calls, test callback calls, imports adjacent to calls, and files with no named symbols.
2. Exercise both cold indexing and incremental `reindexFile()` for every fixture.
3. Add a migration fixture containing legacy chunk-owned rows and assert they remain queryable.
4. Measure indexing time, database size, and query latency before and after on a representative repository; graph-only extraction must not invoke the embedder.
5. Update `docs/index-format.md` to distinguish retrieval chunk coverage from graph reference coverage and explain file-range references.

**Acceptance criteria:**
- AC5.1 — `npm test -- src/indexer/parser.test.ts src/indexer/symbol-extractor.test.ts` passes with the new uncovered-range cases.
- AC5.2 — Integration tests pass for both full indexing and incremental reindex, including the exact frog reproduction.
- AC5.3 — Migration tests pass on a pre-change fixture and a fresh database.
- AC5.4 — The graph-only path adds no embedding rows and stays within the agreed indexing/query budget recorded by the benchmark test.
- AC5.5 — Documentation explicitly states that `refs`/`impact` coverage is independent of embedding chunk coverage.

## Rollback

1. Stop the indexing service before changing schema code.
2. Revert implementation commits in reverse order, leaving migration code available for already-upgraded databases.
3. If the migration has not shipped, remove the new migration and restore the prior schema fixture.
4. If the migration has shipped, do not drop new columns or rows; restore prior consumers by ignoring file-only rows until a forward fix is ready.
5. Reindex affected repositories only after the rollback build passes the legacy migration and query suites.

## Out of scope

- Replacing regex extraction with a full language-server/type-resolver.
- Counting imports as symbol call edges.
- Improving parser recognition of every JavaScript/TypeScript AST construct; uncovered-range extraction is the safety net.
- Changing embedding chunk sizes, PageRank math, search ranking, or watcher cadence.
- Repairing generated indexes in place without the versioned migration and file reindex.
