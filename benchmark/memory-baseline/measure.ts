import { readdirSync, existsSync } from "node:fs";
import { cpus, platform, arch } from "node:os";
import type { LatencyStats, ProcessSample, ResourceBudgets } from "./types.ts";
import {
  parseResourceConfig,
} from "../../src/utils/resource-config.ts";

export function sampleProcess(now = performance.now()): ProcessSample {
  const mem = process.memoryUsage();
  return {
    rss_bytes: mem.rss,
    heap_used_bytes: mem.heapUsed,
    heap_total_bytes: mem.heapTotal,
    external_bytes: mem.external,
    array_buffers_bytes: mem.arrayBuffers ?? 0,
    fd_count: countOpenFds(),
    sampled_at_ms: now,
  };
}

export function countOpenFds(): number {
  try {
    if (platform() === "linux" && existsSync("/proc/self/fd")) {
      return readdirSync("/proc/self/fd").length;
    }
  } catch {
    // fall through
  }
  // Best-effort fallback: Node's active handles/requests.
  const proc = process as NodeJS.Process & {
    _getActiveHandles?: () => unknown[];
    _getActiveRequests?: () => unknown[];
  };
  const handles = proc._getActiveHandles?.()?.length ?? 0;
  const requests = proc._getActiveRequests?.()?.length ?? 0;
  return handles + requests;
}

export function cpuModel(): string {
  const list = cpus();
  return list[0]?.model?.trim() || "unknown";
}

export function cpuCount(): number {
  return cpus().length || 1;
}

export function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return NaN;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const rank = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sortedAsc[lo];
  const w = rank - lo;
  return sortedAsc[lo] * (1 - w) + sortedAsc[hi] * w;
}

export function latencyStats(samplesMs: number[]): LatencyStats {
  const samples = samplesMs.filter((n) => Number.isFinite(n));
  const sorted = [...samples].sort((a, b) => a - b);
  const mean =
    samples.length === 0
      ? NaN
      : samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    samples_ms: samples,
    p50_ms: percentile(sorted, 50),
    p95_ms: percentile(sorted, 95),
    mean_ms: mean,
    n: samples.length,
  };
}

export function readBudgetsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ResourceBudgets {
  // When no resource env vars are set, report legacy_unbounded so baseline
  // reports stay honest about today's runtime (defaults exist in the parser
  // but enforcement is not yet wired — sverklo-1ht.1.2 ships validation only).
  const touched =
    env.SVERKLO_RESOURCE_MODE !== undefined ||
    env.SVERKLO_MAX_RESIDENT_INDEXERS !== undefined ||
    env.SVERKLO_SQLITE_CACHE_MB !== undefined ||
    env.SVERKLO_EMBED_MAX_ITEMS !== undefined ||
    env.SVERKLO_EMBED_MAX_BYTES !== undefined ||
    env.SVERKLO_RETRIEVAL_MAX_CANDIDATES !== undefined ||
    env.SVERKLO_ALLOW_UNBOUNDED !== undefined;

  if (!touched) {
    return {
      mode: "legacy_unbounded",
      max_resident_indexers: null,
      sqlite_cache_mb: null,
      embed_max_items: null,
      embed_max_bytes: null,
      retrieval_max_candidates: null,
      source: "legacy_unbounded",
    };
  }

  // Fail closed: invalid env must not produce a silently "valid" report.
  const cfg = parseResourceConfig(env);
  return {
    mode: cfg.mode,
    max_resident_indexers: cfg.maxResidentIndexers,
    sqlite_cache_mb: cfg.sqliteCacheMb,
    embed_max_items: cfg.embedMaxItems,
    embed_max_bytes: cfg.embedMaxBytes,
    retrieval_max_candidates: cfg.retrievalMaxCandidates,
    source: "env",
  };
}

export function maybeGc(): void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === "function") g();
}

export async function withPeakMemory<T>(
  fn: () => Promise<T>,
  sampleIntervalMs = 25
): Promise<{
  result: T;
  before: ProcessSample;
  after: ProcessSample;
  peak_rss_bytes: number;
  peak_heap_used_bytes: number;
  duration_ms: number;
}> {
  maybeGc();
  const before = sampleProcess();
  let peakRss = before.rss_bytes;
  let peakHeap = before.heap_used_bytes;
  const sampler = setInterval(() => {
    const s = sampleProcess();
    peakRss = Math.max(peakRss, s.rss_bytes);
    peakHeap = Math.max(peakHeap, s.heap_used_bytes);
  }, sampleIntervalMs);
  sampler.unref?.();

  const t0 = performance.now();
  try {
    const result = await fn();
    const duration_ms = performance.now() - t0;
    maybeGc();
    const after = sampleProcess();
    peakRss = Math.max(peakRss, after.rss_bytes);
    peakHeap = Math.max(peakHeap, after.heap_used_bytes);
    return {
      result,
      before,
      after,
      peak_rss_bytes: peakRss,
      peak_heap_used_bytes: peakHeap,
      duration_ms,
    };
  } finally {
    clearInterval(sampler);
  }
}

export function hostMeta() {
  return {
    node_version: process.version,
    platform: platform(),
    arch: arch(),
    cpu_model: cpuModel(),
    cpu_count: cpuCount(),
  };
}
