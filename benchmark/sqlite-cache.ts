#!/usr/bin/env node
/**
 * Compare SQLite page-cache budgets on one deterministic indexing/retrieval
 * fixture. Run `npm run build` first because this imports the compiled DB
 * adapter, then:
 *
 *   npm run bench:sqlite-cache -- --rows 5000
 *
 * The output is JSON suitable for attaching to the 1ht.7.2 bead. A cache
 * setting is not considered valid evidence unless all counts and checksums
 * match the fixture's expected values.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const { createDatabase, readSqliteCacheMb } = await import(
  "../dist/src/storage/database.js"
);

const CACHE_MIB = [8, 16, 32, 64];
const DEFAULT_ROWS = 5_000;

function positiveInt(raw: string | undefined, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return value;
}

function parseArgs(argv: string[]): { rows: number; single: number | null } {
  let rows = DEFAULT_ROWS;
  let single: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--rows") rows = positiveInt(argv[++i], "--rows");
    else if (argv[i] === "--single") single = positiveInt(argv[++i], "--single");
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: npm run bench:sqlite-cache -- [--rows N]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return { rows, single };
}

function runOne(cacheMb: number, rows: number, root: string) {
  const db = createDatabase(join(root, `cache-${cacheMb}.db`), { cacheMb });
  const insertFile = db.prepare(
    `INSERT INTO files (path, language, hash, last_modified, size_bytes, pagerank, indexed_at)
     VALUES (?, 'typescript', ?, ?, 128, 0.5, ?)`
  );
  const insertChunk = db.prepare(
    `INSERT INTO chunks (file_id, type, name, signature, start_line, end_line, content, description, token_count)
     VALUES (?, 'function', ?, NULL, ?, ?, ?, ?, 16)`
  );
  const insertEmbedding = db.prepare(
    "INSERT INTO embeddings (chunk_id, vector) VALUES (?, ?)"
  );
  const vector = Buffer.alloc(384 * 4, 7);
  const started = performance.now();
  db.exec("BEGIN");
  for (let i = 0; i < rows; i++) {
    const fileId = Number(
      insertFile.run(`src/file-${i}.ts`, `hash-${i}`, i, i).lastInsertRowid
    );
    const chunkId = Number(
      insertChunk.run(
        fileId,
        `fn${i}`,
        i + 1,
        i + 1,
        `export function fn${i}() { return ${i}; }`,
        `function fn${i}`
      ).lastInsertRowid
    );
    insertEmbedding.run(chunkId, vector);
  }
  db.exec("COMMIT");
  const indexMs = performance.now() - started;

  const retrievalStarted = performance.now();
  const result = db
    .prepare(
      `SELECT COUNT(*) AS chunks,
              (SELECT COUNT(*) FROM embeddings) AS embeddings,
              (SELECT COUNT(*) FROM symbol_refs) AS refs
       FROM chunks WHERE content LIKE 'export function fn%'`
    )
    .get() as { chunks: number; embeddings: number; refs: number };
  const retrievalMs = performance.now() - retrievalStarted;
  const observedCacheMb = readSqliteCacheMb(db);
  db.close();

  const correct =
    result.chunks === rows && result.embeddings === rows && result.refs === 0;
  return {
    cache_mb: cacheMb,
    observed_cache_mb: observedCacheMb,
    rows,
    index_ms: Number(indexMs.toFixed(3)),
    retrieval_ms: Number(retrievalMs.toFixed(3)),
    rss_bytes: process.memoryUsage().rss,
    counts: result,
    correct,
  };
}

const { rows, single } = parseArgs(process.argv.slice(2));
if (single !== null) {
  const root = mkdtempSync(join(tmpdir(), "sverklo-cache-bench-"));
  try {
    process.stdout.write(JSON.stringify(runOne(single, rows, root)) + "\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  const results = CACHE_MIB.map((cacheMb) => {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), "--single", String(cacheMb), "--rows", String(rows)],
      { encoding: "utf8" },
    );
    if (child.error || child.status !== 0) {
      throw new Error(
        `cache=${cacheMb} child benchmark failed (${child.status}): ` +
          `${child.error?.message ?? child.stderr.trim()}`,
      );
    }
    return JSON.parse(child.stdout) as ReturnType<typeof runOne>;
  });
  const report = {
    schema_version: 1,
    kind: "sverklo-sqlite-cache-benchmark",
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    rows,
    cache_mib: CACHE_MIB,
    results,
    all_correct: results.every((result) => result.correct),
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.all_correct) process.exitCode = 1;
}
