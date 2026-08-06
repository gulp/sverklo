/**
 * Machine-readable report schema for sverklo-1ht.1.1.
 * Incomplete measurements must fail closed via validateReport().
 */

export type ScenarioName =
  | "repo_switch_10"
  | "incremental_1000_chunks"
  | "retrieval_100k_embeddings"
  | "topk_retrieval"
  | "cancellation"
  | "noop_index"
  | "fixture_sizes";

export interface ProcessSample {
  rss_bytes: number;
  heap_used_bytes: number;
  heap_total_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  fd_count: number;
  sampled_at_ms: number;
}

export interface LatencyStats {
  samples_ms: number[];
  p50_ms: number;
  p95_ms: number;
  mean_ms: number;
  n: number;
}

export interface ResourceBudgets {
  mode: string;
  max_resident_indexers: number | null;
  sqlite_cache_mb: number | null;
  embed_max_items: number | null;
  embed_max_bytes: number | null;
  retrieval_max_candidates: number | null;
  source: "env" | "legacy_unbounded";
}

export interface EnvironmentMeta {
  node_version: string;
  platform: string;
  arch: string;
  cpu_model: string;
  cpu_count: number;
  embedding_provider: string;
  embedding_model: string;
  embedding_dimensions: number;
  concurrency: number;
  fixture_sha256: string;
  budgets: ResourceBudgets;
  sverklo_version: string;
  started_at: string;
  finished_at: string;
  harness_version: string;
}

export interface ScenarioResult {
  name: ScenarioName;
  ok: boolean;
  duration_ms: number;
  phase_timings_ms: Record<string, number>;
  memory: {
    before: ProcessSample;
    after: ProcessSample;
    peak_rss_bytes: number;
    peak_heap_used_bytes: number;
    delta_rss_bytes: number;
    delta_heap_used_bytes: number;
  };
  latency: LatencyStats | null;
  details: Record<string, unknown>;
  error: string | null;
}

export interface BaselineReport {
  schema_version: 1;
  kind: "sverklo-memory-baseline";
  environment: EnvironmentMeta;
  scenarios: ScenarioResult[];
  validation: {
    complete: boolean;
    missing_fields: string[];
    errors: string[];
  };
}

export const HARNESS_VERSION = "1.0.0";

export const REQUIRED_SCENARIOS: ScenarioName[] = [
  "fixture_sizes",
  "repo_switch_10",
  "incremental_1000_chunks",
  "retrieval_100k_embeddings",
  "topk_retrieval",
  "cancellation",
  "noop_index",
];
