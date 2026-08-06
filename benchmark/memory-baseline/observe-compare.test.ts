import { describe, expect, it } from "vitest";
import {
  compareObserveToBaseline,
  type ObserveCompareReport,
} from "./observe-compare.ts";
import type { BaselineReport, ScenarioResult } from "./types.ts";
import { HARNESS_VERSION, REQUIRED_SCENARIOS } from "./types.ts";

function sample(n: number) {
  return {
    rss_bytes: n,
    heap_used_bytes: n,
    heap_total_bytes: n,
    external_bytes: 0,
    array_buffers_bytes: 0,
    fd_count: 10,
    sampled_at_ms: 1,
  };
}

function scenario(name: ScenarioResult["name"], ok = true): ScenarioResult {
  return {
    name,
    ok,
    duration_ms: 10,
    phase_timings_ms: { total: 10 },
    memory: {
      before: sample(1000),
      after: sample(1100),
      peak_rss_bytes: 1200,
      peak_heap_used_bytes: 800,
      delta_rss_bytes: 100,
      delta_heap_used_bytes: 50,
    },
    latency: { samples_ms: [1, 2], p50_ms: 1, p95_ms: 2, mean_ms: 1.5, n: 2 },
    details: {},
    error: ok ? null : "boom",
  };
}

function report(mode: string, tweak?: (r: BaselineReport) => void): BaselineReport {
  const r: BaselineReport = {
    schema_version: 1,
    kind: "sverklo-memory-baseline",
    environment: {
      node_version: "v22.0.0",
      platform: "linux",
      arch: "x64",
      cpu_model: "test-cpu",
      cpu_count: 4,
      embedding_provider: "default",
      embedding_model: "minilm",
      embedding_dimensions: 384,
      concurrency: 1,
      fixture_sha256: "a".repeat(64),
      budgets: {
        mode,
        max_resident_indexers: 2,
        sqlite_cache_mb: 16,
        embed_max_items: 32,
        embed_max_bytes: 8 * 1024 * 1024,
        retrieval_max_candidates: 10_000,
        source: "env",
      },
      sverklo_version: "0.0.0-test",
      started_at: "2026-01-01T00:00:00.000Z",
      finished_at: "2026-01-01T00:01:00.000Z",
      harness_version: HARNESS_VERSION,
    },
    scenarios: REQUIRED_SCENARIOS.map((name) => scenario(name)),
    validation: { complete: false, missing_fields: [], errors: [] },
  };
  tweak?.(r);
  return r;
}

describe("compareObserveToBaseline", () => {
  it("returns go when observe and baseline reports match and succeed", () => {
    const result = compareObserveToBaseline(
      report("observe"),
      report("bounded"),
      { now: () => "2026-08-06T00:00:00.000Z" },
    );
    expect(result.decision).toBe("go");
    expect(result.reasons).toEqual([]);
    expect(result.observe_mode).toBe("observe");
    expect(result.baseline_mode).toBe("bounded");
    expect(result.scenarios.length).toBeGreaterThan(0);
  });

  it("returns no-go on failed scenarios or incomparable environments", () => {
    const failed: ObserveCompareReport = compareObserveToBaseline(
      report("observe", (r) => {
        r.scenarios[0] = scenario(r.scenarios[0].name, false);
      }),
      report("bounded"),
    );
    expect(failed.decision).toBe("no-go");
    expect(failed.reasons.some((x) => x.includes("scenario failed"))).toBe(true);

    const mismatch = compareObserveToBaseline(
      report("observe", (r) => {
        r.environment.node_version = "v99.0.0";
      }),
      report("bounded"),
    );
    expect(mismatch.decision).toBe("no-go");
    expect(mismatch.comparable).toBe(false);
  });
});
