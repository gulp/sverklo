import { mkdtempSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { Indexer } from "../../dist/src/indexer/indexer.js";
import { getProjectConfig } from "../../dist/src/utils/config.js";
import { createDatabase, transaction } from "../../dist/src/storage/database.js";
import { FileStore } from "../../dist/src/storage/file-store.js";
import { EmbeddingStore } from "../../dist/src/storage/embedding-store.js";
import { handleSearch } from "../../dist/src/server/tools/search.js";

import {
  FIXTURE_SPECS,
  hashDirectory,
  materializeAllFixtures,
  materializeFixture,
  mutateFunctions,
  type FixtureSize,
} from "./fixtures.ts";
import {
  latencyStats,
  maybeGc,
  sampleProcess,
  withPeakMemory,
} from "./measure.ts";
import type { ScenarioResult } from "./types.ts";
import { mutationTargetMet, thresholdMet } from "./criteria.ts";

const EMBED_DIM = 384;

function wipeIndex(dbPath: string): void {
  for (const ext of ["", "-wal", "-shm"]) {
    const p = dbPath + ext;
    if (existsSync(p)) rmSync(p, { force: true });
  }
}

function emptyScenario(
  name: ScenarioResult["name"],
  error: string,
  before = sampleProcess()
): ScenarioResult {
  const after = sampleProcess();
  return {
    name,
    ok: false,
    duration_ms: 0,
    phase_timings_ms: {},
    memory: {
      before,
      after,
      peak_rss_bytes: Math.max(before.rss_bytes, after.rss_bytes),
      peak_heap_used_bytes: Math.max(before.heap_used_bytes, after.heap_used_bytes),
      delta_rss_bytes: after.rss_bytes - before.rss_bytes,
      delta_heap_used_bytes: after.heap_used_bytes - before.heap_used_bytes,
    },
    latency: null,
    details: {},
    error,
  };
}

function toScenario(
  name: ScenarioResult["name"],
  peak: Awaited<ReturnType<typeof withPeakMemory>>,
  extras: {
    ok: boolean;
    phase_timings_ms: Record<string, number>;
    latency?: ScenarioResult["latency"];
    details?: Record<string, unknown>;
    error?: string | null;
  }
): ScenarioResult {
  return {
    name,
    ok: extras.ok,
    duration_ms: peak.duration_ms,
    phase_timings_ms: extras.phase_timings_ms,
    memory: {
      before: peak.before,
      after: peak.after,
      peak_rss_bytes: peak.peak_rss_bytes,
      peak_heap_used_bytes: peak.peak_heap_used_bytes,
      delta_rss_bytes: peak.after.rss_bytes - peak.before.rss_bytes,
      delta_heap_used_bytes: peak.after.heap_used_bytes - peak.before.heap_used_bytes,
    },
    latency: extras.latency ?? null,
    details: extras.details ?? {},
    error: extras.error ?? null,
  };
}

export interface ScenarioContext {
  workRoot: string;
  fixtures: Record<FixtureSize, string>;
  fixtureSha: string;
  /** Scale down expensive scenarios for smoke runs. */
  scale: "full" | "smoke";
}

export function createScenarioContext(scale: "full" | "smoke" = "full"): ScenarioContext {
  const workRoot = mkdtempSync(join(tmpdir(), "sverklo-mem-baseline-"));
  const fixtures = materializeAllFixtures(join(workRoot, "fixtures"));
  const fixtureSha = hashDirectory(join(workRoot, "fixtures"));
  return { workRoot, fixtures, fixtureSha, scale };
}

export function destroyScenarioContext(ctx: ScenarioContext): void {
  rmSync(ctx.workRoot, { recursive: true, force: true });
}

export async function runFixtureSizes(ctx: ScenarioContext): Promise<ScenarioResult> {
  try {
    const peak = await withPeakMemory(async () => {
      const sizes: Record<string, unknown> = {};
      for (const size of Object.keys(FIXTURE_SPECS) as FixtureSize[]) {
        const path = ctx.fixtures[size];
        sizes[size] = {
          path_basename: size,
          sha256: hashDirectory(path),
          ...FIXTURE_SPECS[size],
        };
      }
      return sizes;
    });
    return toScenario("fixture_sizes", peak, {
      ok: true,
      phase_timings_ms: { hash: peak.duration_ms },
      details: {
        fixture_sha256: ctx.fixtureSha,
        sizes: peak.result,
      },
    });
  } catch (err) {
    return emptyScenario("fixture_sizes", err instanceof Error ? err.message : String(err));
  }
}

export async function runRepoSwitch10(ctx: ScenarioContext): Promise<ScenarioResult> {
  const repoCount = ctx.scale === "smoke" ? 3 : 10;
  const reposRoot = join(ctx.workRoot, "switch-repos");
  mkdirSync(reposRoot, { recursive: true });
  const repos: string[] = [];
  for (let i = 0; i < repoCount; i++) {
    const dir = join(reposRoot, `repo_${i}`);
    materializeFixture(dir, "small", {
      size: "small",
      fileCount: 4,
      functionsPerFile: 2,
    });
    // materializeFixture writes under dir/small — flatten by using that path
    repos.push(join(dir, "small"));
  }

  try {
    const peak = await withPeakMemory(async () => {
      const phase: Record<string, number> = {};
      const rssAfterCycle: number[] = [];
      maybeGc();
      const warm = sampleProcess();
      for (let cycle = 0; cycle < 2; cycle++) {
        const tCycle = performance.now();
        for (const root of repos) {
          const config = getProjectConfig(root);
          wipeIndex(config.dbPath);
          const indexer = new Indexer(config);
          try {
            await indexer.index();
          } finally {
            indexer.close();
          }
        }
        phase[`cycle_${cycle}_ms`] = performance.now() - tCycle;
        maybeGc();
        rssAfterCycle.push(sampleProcess().rss_bytes);
      }
      return { warm_rss_bytes: warm.rss_bytes, rssAfterCycle, phase };
    });

    const last = peak.result.rssAfterCycle.at(-1) ?? peak.after.rss_bytes;
    const rssIncrease = last - peak.result.warm_rss_bytes;
    const ok = thresholdMet(rssIncrease, 256 * 1024 * 1024);
    return toScenario("repo_switch_10", peak, {
      ok,
      phase_timings_ms: peak.result.phase,
      details: {
        repo_count: repoCount,
        cycles: 2,
        warm_rss_bytes: peak.result.warm_rss_bytes,
        rss_after_cycles: peak.result.rssAfterCycle,
        rss_increase_bytes: rssIncrease,
        target_rss_increase_bytes: 256 * 1024 * 1024,
      },
      error: ok ? null : `RSS increased by ${rssIncrease} bytes`,
    });
  } catch (err) {
    return emptyScenario("repo_switch_10", err instanceof Error ? err.message : String(err));
  }
}

export async function runIncremental1000(ctx: ScenarioContext): Promise<ScenarioResult> {
  const targetChanges = ctx.scale === "smoke" ? 40 : 1000;
  // Medium fixture has 80*8=640 functions; large has 200*12=2400.
  const size: FixtureSize = targetChanges > 640 ? "large" : "medium";
  const root = ctx.fixtures[size];
  const config = getProjectConfig(root);
  wipeIndex(config.dbPath);

  try {
    const peak = await withPeakMemory(async () => {
      const phase: Record<string, number> = {};
      const indexer = new Indexer(config);
      try {
        const t0 = performance.now();
        await indexer.index();
        phase.cold_index_ms = performance.now() - t0;
        const statusAfterCold = indexer.getStatus();

        maybeGc();
        const baselineHeap = sampleProcess().heap_used_bytes;
        const mutated = mutateFunctions(root, targetChanges);
        const t1 = performance.now();
        await indexer.index();
        phase.incremental_index_ms = performance.now() - t1;
        const statusAfterInc = indexer.getStatus();
        return {
          phase,
          mutated,
          baselineHeap,
          statusAfterCold,
          statusAfterInc,
        };
      } finally {
        indexer.close();
      }
    });

    const heapDelta = peak.after.heap_used_bytes - peak.result.baselineHeap;
    const ok = mutationTargetMet(peak.result.mutated, targetChanges);
    return toScenario("incremental_1000_chunks", peak, {
      ok,
      phase_timings_ms: peak.result.phase,
      details: {
        fixture_size: size,
        target_changes: targetChanges,
        mutated_functions: peak.result.mutated,
        cold_files: peak.result.statusAfterCold.fileCount,
        cold_chunks: peak.result.statusAfterCold.chunkCount,
        incremental_files: peak.result.statusAfterInc.fileCount,
        incremental_chunks: peak.result.statusAfterInc.chunkCount,
        heap_delta_bytes: heapDelta,
        target_heap_delta_bytes: 256 * 1024 * 1024,
      },
      error: ok
        ? null
        : `mutated only ${peak.result.mutated} functions, wanted ${targetChanges}`,
    });
  } catch (err) {
    return emptyScenario(
      "incremental_1000_chunks",
      err instanceof Error ? err.message : String(err)
    );
  }
}

function unitVector(seed: number, dim: number): Float32Array {
  const v = new Float32Array(dim);
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    // Deterministic pseudo-random in [-1, 1]
    const x = Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453;
    const r = x - Math.floor(x);
    v[i] = r * 2 - 1;
    sumSq += v[i] * v[i];
  }
  const inv = 1 / Math.sqrt(sumSq || 1);
  for (let i = 0; i < dim; i++) v[i] *= inv;
  return v;
}

export async function runRetrieval100k(ctx: ScenarioContext): Promise<ScenarioResult> {
  const embeddingCount = ctx.scale === "smoke" ? 2_000 : 100_000;
  const dbPath = join(ctx.workRoot, `embeddings-${embeddingCount}.db`);
  wipeIndex(dbPath);

  try {
    const peak = await withPeakMemory(async () => {
      const phase: Record<string, number> = {};
      const tBuild = performance.now();
      const db = createDatabase(dbPath);
      try {
        const files = new FileStore(db);
        const embeddings = new EmbeddingStore(db);

        const fileId = files.upsert("synthetic/all.ts", "typescript", "hash", Date.now(), 1);
        const insertChunk = db.prepare(
          `INSERT INTO chunks (file_id, type, name, signature, start_line, end_line, content, description, token_count)
           VALUES (?, 'function', ?, null, ?, ?, ?, null, 8)`
        );
        const insertEmb = db.prepare(
          "INSERT OR REPLACE INTO embeddings (chunk_id, vector) VALUES (?, ?)"
        );

        transaction(db, () => {
          for (let i = 0; i < embeddingCount; i++) {
            const chunkId = Number(
              insertChunk.run(fileId, `fn_${i}`, i + 1, i + 1, `function fn_${i}() {}`)
                .lastInsertRowid
            );
            const vec = unitVector(i + 1, EMBED_DIM);
            insertEmb.run(chunkId, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
          }
        });
        phase.build_db_ms = performance.now() - tBuild;

        maybeGc();
        const beforeScan = sampleProcess();
        const tScan = performance.now();
        let checksum = 0;
        let count = 0;
        for (const batch of embeddings.iterateWithMetaBatches({ batchSize: 256 })) {
          count += batch.length;
          for (const row of batch) checksum += row.vector[0] ?? 0;
        }
        phase.scan_ms = performance.now() - tScan;
        const afterScan = sampleProcess();
        return {
          phase,
          count,
          checksum,
          beforeScan,
          afterScan,
          scan_rss_delta: afterScan.rss_bytes - beforeScan.rss_bytes,
        };
      } finally {
        db.close();
      }
    });

    const countOk = peak.result.count === embeddingCount;
    const memoryOk = thresholdMet(peak.result.scan_rss_delta, 128 * 1024 * 1024);
    const ok = countOk && memoryOk;
    return toScenario("retrieval_100k_embeddings", peak, {
      ok,
      phase_timings_ms: peak.result.phase,
      latency: latencyStats([peak.result.phase.scan_ms]),
      details: {
        embedding_count: peak.result.count,
        requested_count: embeddingCount,
        dimensions: EMBED_DIM,
        scan_rss_delta_bytes: peak.result.scan_rss_delta,
        target_working_set_bytes: 128 * 1024 * 1024,
        checksum: peak.result.checksum,
        path: "EmbeddingStore.iterateWithMetaBatches",
      },
      error: ok
        ? null
        : !countOk
          ? `expected ${embeddingCount} embeddings, got ${peak.result.count}`
          : `retrieval RSS delta ${peak.result.scan_rss_delta} exceeds 128 MiB`,
    });
  } catch (err) {
    return emptyScenario(
      "retrieval_100k_embeddings",
      err instanceof Error ? err.message : String(err)
    );
  }
}

export async function runTopK(ctx: ScenarioContext): Promise<ScenarioResult> {
  const root = ctx.fixtures.small;
  const config = getProjectConfig(root);
  wipeIndex(config.dbPath);
  const queries = [
    "bridge function",
    "FILE_ID",
    "return b",
    "synthetic fixture",
    "mod_0",
  ];

  try {
    const peak = await withPeakMemory(async () => {
      const phase: Record<string, number> = {};
      const indexer = new Indexer(config);
      try {
        const t0 = performance.now();
        await indexer.index();
        phase.index_ms = performance.now() - t0;

        const samples: number[] = [];
        for (let i = 0; i < queries.length; i++) {
          const t = performance.now();
          // token_budget keeps the latency path realistic without an unsupported `limit` field.
          await handleSearch(indexer, { query: queries[i], token_budget: 2000 });
          samples.push(performance.now() - t);
        }
        const measured = samples.length > 1 ? samples.slice(1) : samples;
        return { phase, measured };
      } finally {
        indexer.close();
      }
    });

    const stats = latencyStats(peak.result.measured);
    const ok = stats.n > 0 && thresholdMet(stats.p95_ms, 2000);
    return toScenario("topk_retrieval", peak, {
      ok,
      phase_timings_ms: peak.result.phase,
      latency: stats,
      details: {
        queries: queries.length,
        warm_up_dropped: peak.result.measured.length < queries.length,
        target_p95_ms: 2000,
      },
      error: ok ? null : `top-k p95 ${stats.p95_ms}ms exceeds 2000ms`,
    });
  } catch (err) {
    return emptyScenario("topk_retrieval", err instanceof Error ? err.message : String(err));
  }
}

export async function runCancellation(ctx: ScenarioContext): Promise<ScenarioResult> {
  const root = ctx.fixtures.medium;
  const config = getProjectConfig(root);
  wipeIndex(config.dbPath);

  try {
    const peak = await withPeakMemory(async () => {
      const phase: Record<string, number> = {};
      const indexer = new Indexer(config);
      try {
        const cancelApi =
          typeof (indexer as { cancel?: unknown }).cancel === "function" ||
          typeof (indexer as { abort?: unknown }).abort === "function";

        if (!cancelApi) {
          // Phase-0 baseline: absence is an explicit measurement, not a fabricated 0ms latency.
          phase.probe_ms = 0;
          return {
            phase,
            supported: false,
            cancel_latency_ms: null as number | null,
            note: "Indexer exposes no cancel/abort API; baseline records an environmental skip",
          };
        }

        const t0 = performance.now();
        const indexPromise = indexer.index();
        if (typeof (indexer as { cancel?: unknown }).cancel === "function") {
          (indexer as { cancel: () => void }).cancel();
        } else {
          (indexer as { abort: () => void }).abort();
        }
        await indexPromise.catch(() => undefined);
        const cancelLatency = performance.now() - t0;
        phase.cancel_ms = cancelLatency;
        return {
          phase,
          supported: true,
          cancel_latency_ms: cancelLatency,
          note: "cancel invoked",
        };
      } finally {
        indexer.close();
      }
    });

    return toScenario("cancellation", peak, {
      ok: peak.result.supported
        ? thresholdMet(peak.result.cancel_latency_ms ?? Number.NaN, 1000)
        : false,
      phase_timings_ms: peak.result.phase,
      latency:
        peak.result.cancel_latency_ms !== null
          ? latencyStats([peak.result.cancel_latency_ms])
          : null,
      details: {
        cancel_supported: peak.result.supported,
        cancel_latency_ms: peak.result.cancel_latency_ms,
        target_cancel_latency_ms: 1000,
        note: peak.result.note,
        ...(peak.result.supported ? {} : { environmental_skip: true }),
      },
      error: peak.result.supported
        ? thresholdMet(peak.result.cancel_latency_ms ?? Number.NaN, 1000)
          ? null
          : `cancellation took ${peak.result.cancel_latency_ms}ms`
        : "ENVIRONMENTAL_SKIP: Indexer exposes no cancel/abort API",
    });
  } catch (err) {
    return emptyScenario("cancellation", err instanceof Error ? err.message : String(err));
  }
}

export async function runNoopIndex(ctx: ScenarioContext): Promise<ScenarioResult> {
  const root = ctx.fixtures.small;
  const config = getProjectConfig(root);
  wipeIndex(config.dbPath);
  const samplesWanted = ctx.scale === "smoke" ? 3 : 8;

  try {
    const peak = await withPeakMemory(async () => {
      const phase: Record<string, number> = {};
      const indexer = new Indexer(config);
      try {
        const tCold = performance.now();
        await indexer.index();
        phase.cold_index_ms = performance.now() - tCold;

        const samples: number[] = [];
        for (let i = 0; i < samplesWanted; i++) {
          const t = performance.now();
          await indexer.index();
          samples.push(performance.now() - t);
        }
        return { phase, samples };
      } finally {
        indexer.close();
      }
    });

    const stats = latencyStats(peak.result.samples);
    const ok = stats.n === samplesWanted && thresholdMet(stats.p95_ms, 250);
    return toScenario("noop_index", peak, {
      ok,
      phase_timings_ms: peak.result.phase,
      latency: stats,
      details: {
        samples: samplesWanted,
        target_p95_ms: 250,
      },
      error: ok ? null : `no-op p95 ${stats.p95_ms}ms exceeds 250ms`,
    });
  } catch (err) {
    return emptyScenario("noop_index", err instanceof Error ? err.message : String(err));
  }
}

export async function runAllScenarios(ctx: ScenarioContext): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  results.push(await runFixtureSizes(ctx));
  results.push(await runRepoSwitch10(ctx));
  results.push(await runIncremental1000(ctx));
  results.push(await runRetrieval100k(ctx));
  results.push(await runTopK(ctx));
  results.push(await runCancellation(ctx));
  results.push(await runNoopIndex(ctx));
  return results;
}
