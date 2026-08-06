# Upstream PR receipt: complete graph references outside retrieval chunks

## Maintainer routing

The upstream repository has no `CONTRIBUTING.md`, `.github/CONTRIBUTING.md`, or
AI-specific contribution policy. Its README directs proof receipts, corrections,
and grep-better cases to [Discussion #79](https://github.com/sverklo/sverklo/discussions/79),
which is categorized “Show and tell”. Recent merged engineering contributions
use focused pull requests. Proposed sequence: post the reproduction and design
question in the proof discussion or an issue, ask whether the maintainer wants
issue-first discussion, then open a focused PR after alignment.

AI assistance should be disclosed in the PR. The contributor must claim human
review only for behavior and evidence they actually reviewed. No upstream push
or PR creation is authorized by this receipt.

## Proposed PR scope

Sverklo previously derived symbol references only from retrieval chunks. Valid
calls outside those chunks were absent from `refs`, `impact`, and aggregate graph
counts. This patch stores every reference with required file ownership and
optional chunk provenance. Retrieval chunks, embeddings, ranking, and existing
chunk-backed responses remain unchanged.

The implementation is isolated on local branch
`pr/complete-graph-references-upstream`, based directly on upstream `main`:

1. `2d029c9 feat(graph): index references outside retrieval chunks`
2. `f82bded test(graph): update legacy reference fixture`
3. `6485c97 test(graph): prove uncovered references through public refs`
4. `382fae4 fix(index): make graph replacement atomic across embedding failures`
5. `e7cc90e test(graph): cover resource and migration safety`

The fork’s HTTP owner, systemd/runtime, MCP transport, model guard, and other
fork-only changes are excluded.

## Compatibility and safety

- `symbol_refs.source_file_id` is authoritative; `source_chunk_id` is nullable.
- File-only rows use `file-range` provenance and never fabricate chunk identity.
- Pre-v11 rows migrate transactionally through their existing chunks.
- Ambiguous/orphan legacy rows fail loudly rather than silently assigning an owner.
- Full indexing and `reindexFile()` commit file deletion, chunk/reference replacement,
  embeddings, and provider fingerprint together; embedding failure rolls back.
- Exact and escaped substring lookup paths remain supported.
- No graph-only path invokes the embedder; no source contents, symbols, or private
  paths are added to telemetry or failure summaries.

## Verification receipt

Executed in `/tmp/sverklo-upstream-graph-review`:

```text
npm run build                         PASS
npm run lint                          PASS
npm run lint:assets                   PASS
git diff --check                      PASS
npm test -- --maxWorkers=1 --minWorkers=1  PASS: 97 files, 765 passed, 1 skipped
```

Focused coverage includes absolute line mapping, empty/no-chunk files,
overlapping and malformed spans, large-source bounded extraction, public
`refs`/impact provenance, wildcard escaping, legacy migration idempotency and
orphan refusal, and rollback after forced embedding failure.

One built-branch fixture measurement (240-line JavaScript file, deterministic
four-dimensional test provider) recorded: full index `10.05 ms`, incremental
reindex `1.28 ms`, `refs` `0.84 ms`, `impact` `0.34 ms`, two embedding-provider
calls for the two indexing operations, and a 4 KiB SQLite main database. The
20,000-line extraction regression stayed below its 2-second test budget. These
are smoke measurements, not cross-machine performance claims; CI should retain
the bounded-work assertion and maintainers should choose a representative
large-repository baseline before setting a hard overhead budget.

The parallel Vitest run was not used as the release gate: host contention caused
intermittent 10–15 second setup timeouts. The same complete suite passed serially
with one worker; the failures did not reproduce in serial focused or full runs.

## Review questions for maintainers

1. Is issue-first discussion or a direct focused PR preferred for this graph
   coverage correction?
2. Is the explicit `file-range` provenance shape acceptable for existing clients?
3. Should the v11 migration run automatically on database open, or be exposed as
   an operator-visible upgrade step?
4. What performance budget should CI enforce for uncovered-range extraction on
   large files?
