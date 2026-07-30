# Sverklo Index Format

_Status: internal and versioned. Stored-data changes bump the `data_version`
row in the `meta` table and run an explicit migration on `Indexer`
construction._

This document explains how sverklo indexes your code on disk so you can reason about its footprint, extend it, or audit it. If you're just using sverklo, you don't need to read this. If you care whether a 50k-file monorepo will fit on your laptop, or whether the on-disk format is auditable, read on.

## Overview

For each project, sverklo builds a single SQLite database at:

```
~/.sverklo/<project-hash>/index.db
```

One file, no sidecars beyond SQLite's `-wal` and `-shm`. Everything — file metadata, parsed symbols, vector embeddings, the dependency graph, PageRank scores, saved memories, telemetry state — lives in this database. SQLite was chosen over a custom binary format for three reasons:

1. **Auditability.** Any user can open the database with `sqlite3` and see exactly what sverklo knows about their code.
2. **Built-in storage binding.** Sverklo uses Node's built-in `node:sqlite`
   binding, with no external database service or native SQLite package.
3. **Crash safety.** SQLite's WAL mode gives us atomic writes and cheap rollback without us writing a single line of crash-recovery code.

Total DB size scales roughly linearly at ~15 KB per source file on mixed-language repos. A 5k-file monorepo lands around 70 MB; react (4,368 files) comes in at 67 MB. The dominant cost is embeddings (4 bytes × 384 dims × chunks ≈ 1.5 KB per chunk).

## Tables

| Table            | Purpose                                                                 |
|------------------|-------------------------------------------------------------------------|
| `meta`           | Schema version, project metadata, last-full-index timestamp            |
| `files`          | One row per source file: path, language, hash, mtime, size, and PageRank |
| `chunks`         | Parsed code and documentation chunks, including symbol spans             |
| `embeddings`     | Dense vectors keyed to chunks                                             |
| `dependencies`   | File-level dependency graph edges                                         |
| `symbol_refs`    | Symbol-reference edges: source chunk → target name                        |
| `chunks_fts`     | SQLite FTS5 virtual table over chunk names, content, and descriptions     |
| `memories`       | Bi-temporal memories with tier, git state, and supersession metadata       |
| `memory_embeddings` | Dense vectors for memories                                            |
| `memories_fts`   | SQLite FTS5 virtual table for memory recall                               |

The current DDL and data-version migrations live in
`src/storage/database.ts`.

## Parsing

Source files are parsed by the built-in language parsers. Tree-sitter is an
opt-in path for supported languages after `sverklo grammars install`; the
default parser remains available as the fallback. Each parser emits:

- A flat list of symbol definitions with their AST spans
- A list of reference sites (call expressions, type references, imports)
- A list of import statements for building the file-level dependency graph

Chunking happens at the symbol boundary where possible and falls back to a sliding window (with overlap) for files that don't yield usable symbol spans. The chunker targets ~400 tokens per chunk for the embedding model.

## Embedding

Chunks are embedded with **all-MiniLM-L6-v2** (384 dimensions, int8-quantized) via `onnxruntime-node`. This model was picked for the Pareto tradeoff:

- Small enough to ship in the first-run download (~90 MB)
- Fast enough to embed a full React monorepo in a couple minutes on an M1
- Accurate enough for hybrid retrieval, where the BM25 side picks up exact-match signal

Embeddings are stored in the `embeddings` table as `BLOB` columns holding raw little-endian float32. We don't use a dedicated vector index (no FAISS, no HNSW, no sqlite-vss) because at the scale sverklo runs at, a straight cosine scan over 50k vectors is sub-10ms and the query cost is dominated by BM25 + PageRank lookups anyway. We revisit this calculus when we add a larger embedding model in Pro.

## Hybrid Search

`search` runs three subqueries in parallel and fuses them with **Reciprocal Rank Fusion (RRF)**:

1. **BM25** over `chunks_fts` for lexical match — catches exact identifiers and string literals.
2. **Cosine similarity** over `embeddings` for semantic match — catches "authentication middleware" style queries.
3. **PageRank boost** multiplied against both signals so structurally important files float up.

RRF is used instead of weighted sum because it's scale-invariant — BM25 scores are unbounded, cosine scores live in `[-1, 1]`, and normalizing them across queries is fragile. RRF just cares about rank, not magnitude. The k parameter is 60 (the common default from the Cormack et al. paper).

PageRank is computed over the file-level dependency graph: file A → file B edge exists if A imports a symbol defined in B. We use damping factor 0.85 and iterate to convergence (typically <40 iterations on real repos). Scores are normalized to [0, 1] and stored in `files.pagerank`.

## Symbol Graph and Impact Analysis

`impact` and `refs` walk the symbol-level graph built from `symbol_refs`. Edges are directional: caller → called. We resolve references lazily — at indexing time we store target _names_, and at query time we join against `symbols` to find matching definitions. This lazy resolution means:

- We don't blow up on polymorphism or duck typing (both common in TS, Python, Ruby)
- We trade some false positives (same-name symbols in different files) for correctness on real-world code
- Query time stays predictable (indexed join, no tree walks during indexing)

Impact analysis is a bounded BFS with a configurable depth (default 3), ranked by PageRank of the containing file × symbol fan-in. A single call typically returns in <1 ms on the indexes we've tested — it's an indexed SQL join, not a string scan.

## Memory Layer

Sverklo's memory is bi-temporal: each memory row carries both a **wall-clock timestamp** and the **git SHA** at the moment of save. Memories are also tagged with:

- **Tier** (`core` / `project` / `archived`) — core memories are auto-injected on every session start, project memories are searchable via `recall`, archived memories are out of the hot path.
- **Staleness flag** — set at load time when the files mentioned in a memory have changed meaningfully since the memory's SHA. Staleness is advisory, not destructive; stale memories still surface but are flagged.

Memory vectors live in `memory_embeddings`, separate from code embeddings.
Lexical recall uses `memories_fts`. Hybrid memory recall combines those stores
without mixing memory vectors into the code `embeddings` table.

## Incremental Updates

The file watcher (`chokidar`) treats add, change, and unlink events as advisory
triggers. Source-file add/change work is queued through the repository runtime;
configuration-file changes request a serialized full index. Unlinks remove the
file from the index through the same queue.

For a source-file add or change, sverklo reads and parses the file, batches its
embedding request, and waits for every vector before publishing. One SQLite
transaction then replaces the file's chunks and symbol references, rebuilds its
outgoing graph edges, and inserts the matching embeddings. Readers keep seeing
the previous complete file snapshot until that transaction commits. If parsing,
embedding, or publication fails, the watcher reports the error and the committed
snapshot remains available.

The watcher does not expose an acknowledgement fence and does not promise event
counts, names, or latency across platforms. Correctness tests therefore prove
atomic publication at the application-owned `reindexFile()` seam and test
watcher-driven visibility separately as an eventual integration behavior.

## Access Patterns and Concurrency

Sverklo opens each repository database in WAL mode with
`synchronous=NORMAL`. SQLite transactions keep readers on a complete committed
snapshot while a file update is published.

In global mode, one owner-scoped `IndexerPool` lazily creates and reuses one
`Indexer` and one watcher per registered repository. Initial indexing,
watcher-driven changes, and explicit mutation tools share a serialized promise
queue per repository. Different repositories do not share a global mutation
queue.

Global MCP sessions share that pool while retaining independent SDK server and
transport state. During shutdown, the owner rejects later tool operations, drains
active handlers, closes watchers, waits for queued repository mutations, and
then closes the indexers. This is an in-process ownership guarantee; sverklo
does not currently enforce a cross-process writer lockfile.

Repository-bound operations wait for initial indexing and watcher readiness.
The pool retains initial-index and readiness failures, while the watcher retains
its first runtime failure. Later waits surface the original cause instead of
serving an empty or stale index as healthy.

## On-Disk Layout (real numbers)

Measurements from the gin/nestjs/react benchmarks in `BENCHMARKS.md`:

| Repo               | Files  | Chunks | DB size | Embeddings share | FTS share | Graph share |
|--------------------|-------:|-------:|--------:|-----------------:|----------:|------------:|
| gin-gonic/gin      |     99 |    612 |    4 MB |             58 % |      28 % |         9 % |
| nestjs/nest        |  1,709 |  7,200 |   11 MB |             62 % |      24 % |        10 % |
| facebook/react     |  4,368 | 38,500 |   67 MB |             66 % |      22 % |         9 % |

Embeddings dominate. If you need a smaller footprint and can accept worse semantic recall, set `embeddings.model = "none"` in `.sverklo/config.json` and sverklo falls back to pure BM25 + PageRank.

## Extending

Schema creation and additive column migrations are idempotent. When a release
changes the meaning of stored data, it increments `CURRENT_DATA_VERSION` and
adds an explicit migration in `Indexer.runDataMigrations()`. A migration may
repair rows directly or invalidate file metadata so the normal incremental
index pass reparses affected files. There is no generic
"schema mismatch means wipe the database" path.

If you want to build a tool on top of the index, open the database read-only:

```js
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("~/.sverklo/<project-hash>/index.db", {
  readOnly: true,
});
const topFiles = db
  .prepare("SELECT path, pagerank FROM files ORDER BY pagerank DESC LIMIT 20")
  .all();
```

There are no API stability guarantees on the SQL shape. Defensive consumers
should read the `data_version` value from `meta` and open the database
read-only.

## Further reading

- `src/storage/database.ts` — DDL and data-version migration logic
- `src/search/hybrid-search.ts` — RRF fusion and PageRank boost
- `src/indexer/indexer.ts` — the top-level indexer loop
- `src/storage/memory-store.ts` — the memory layer
- `BENCHMARKS.md` — real numbers on real repos

Have a question we didn't cover? File an issue with `docs:` in the title.
