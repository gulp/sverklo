import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FIXTURE_SPECS,
  hashDirectory,
  materializeAllFixtures,
  mutateFunctions,
} from "./fixtures.ts";
import { latencyStats, percentile, readBudgetsFromEnv } from "./measure.ts";
import { reportsComparable, validateReport } from "./validate.ts";
import { isEnvironmentalSkip, mutationTargetMet, thresholdMet } from "./criteria.ts";
import {
  HARNESS_VERSION,
  REQUIRED_SCENARIOS,
  type BaselineReport,
  type ScenarioResult,
} from "./types.ts";

function sample() {
  return {
    rss_bytes: 100,
    heap_used_bytes: 50,
    heap_total_bytes: 80,
    external_bytes: 1,
    array_buffers_bytes: 0,
    fd_count: 10,
    sampled_at_ms: 1,
  };
}

function fakeScenario(name: ScenarioResult["name"], ok = true): ScenarioResult {
  return {
    name,
    ok,
    duration_ms: 12,
    phase_timings_ms: { work: 12 },
    memory: {
      before: sample(),
      after: sample(),
      peak_rss_bytes: 120,
      peak_heap_used_bytes: 60,
      delta_rss_bytes: 0,
      delta_heap_used_bytes: 0,
    },
    latency: latencyStats([1, 2, 3, 4, 5]),
    details: {},
    error: ok ? null : "boom",
  };
}

function baseReport(overrides: Partial<BaselineReport> = {}): BaselineReport {
  return {
    schema_version: 1,
    kind: "sverklo-memory-baseline",
    environment: {
      node_version: "v24.0.0",
      platform: "linux",
      arch: "x64",
      cpu_model: "test-cpu",
      cpu_count: 4,
      embedding_provider: "default",
      embedding_model: "all-MiniLM-L6-v2",
      embedding_dimensions: 384,
      concurrency: 1,
      fixture_sha256: "a".repeat(64),
      budgets: {
        mode: "legacy_unbounded",
        max_resident_indexers: null,
        sqlite_cache_mb: null,
        embed_max_items: null,
        embed_max_bytes: null,
        retrieval_max_candidates: null,
        source: "legacy_unbounded",
      },
      sverklo_version: "0.29.3",
      started_at: "2026-08-06T00:00:00.000Z",
      finished_at: "2026-08-06T00:01:00.000Z",
      harness_version: HARNESS_VERSION,
    },
    scenarios: REQUIRED_SCENARIOS.map((n) => fakeScenario(n)),
    validation: { complete: false, missing_fields: [], errors: [] },
    ...overrides,
  };
}

describe("memory-baseline validate", () => {
  it("accepts a complete report", () => {
    const v = validateReport(baseReport());
    expect(v.validation.complete).toBe(true);
    expect(v.validation.missing_fields).toEqual([]);
    expect(v.validation.errors).toEqual([]);
  });

  it("fails closed when a scenario is missing", () => {
    const report = baseReport({
      scenarios: REQUIRED_SCENARIOS.slice(1).map((n) => fakeScenario(n)),
    });
    const v = validateReport(report);
    expect(v.validation.complete).toBe(false);
    expect(v.validation.missing_fields.some((m) => m.includes("fixture_sizes"))).toBe(
      true
    );
  });

  it("fails closed when RSS is missing", () => {
    const report = baseReport();
    const broken = report.scenarios[0];
    (broken.memory.before as { rss_bytes?: number }).rss_bytes = undefined;
    const v = validateReport(report);
    expect(v.validation.complete).toBe(false);
    expect(v.validation.missing_fields.length).toBeGreaterThan(0);
  });

  it("fails closed on bad fixture sha", () => {
    const report = baseReport();
    report.environment.fixture_sha256 = "not-a-hash";
    const v = validateReport(report);
    expect(v.validation.complete).toBe(false);
    expect(v.validation.errors.join(" ")).toMatch(/fixture_sha256/);
  });

  it("reportsComparable detects env drift", () => {
    const a = validateReport(baseReport());
    const b = validateReport(baseReport());
    b.environment.node_version = "v25.0.0";
    const diffs = reportsComparable(a, b);
    expect(diffs.some((d) => d.includes("node_version"))).toBe(true);
  });
});

describe("memory-baseline measure helpers", () => {
  it("computes percentiles", () => {
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(latencyStats([10, 20, 30]).n).toBe(3);
  });

  it("reads legacy budgets when env unset", () => {
    const b = readBudgetsFromEnv({});
    expect(b.source).toBe("legacy_unbounded");
    expect(b.mode).toBe("legacy_unbounded");
  });

  it("fails closed when resource env is invalid", () => {
    expect(() =>
      readBudgetsFromEnv({ SVERKLO_MAX_RESIDENT_INDEXERS: "-1" })
    ).toThrow();
  });

  it("requires full mutation coverage", () => {
    expect(mutationTargetMet(1000, 1000)).toBe(true);
    expect(mutationTargetMet(999, 1000)).toBe(false);
    expect(mutationTargetMet(1, 1000)).toBe(false);
    expect(mutationTargetMet(0, 40)).toBe(false);
  });

  it("enforces finite upper-bound thresholds", () => {
    expect(thresholdMet(100, 100)).toBe(true);
    expect(thresholdMet(101, 100)).toBe(false);
    expect(thresholdMet(Number.NaN, 100)).toBe(false);
  });

  it("recognizes only explicitly classified environmental skips", () => {
    expect(isEnvironmentalSkip({
      ok: false,
      details: { environmental_skip: true },
      error: "ENVIRONMENTAL_SKIP: unavailable",
    })).toBe(true);
    expect(isEnvironmentalSkip({
      ok: false,
      details: {},
      error: "unsupported",
    })).toBe(false);
  });
});

describe("memory-baseline fixtures", () => {
  it("hashes deterministically across two materializations", () => {
    const a = mkdtempSync(join(tmpdir(), "memfix-a-"));
    const b = mkdtempSync(join(tmpdir(), "memfix-b-"));
    try {
      materializeAllFixtures(a);
      materializeAllFixtures(b);
      expect(hashDirectory(a)).toBe(hashDirectory(b));
      expect(hashDirectory(a)).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("mutates the requested number of functions when available", () => {
    const root = mkdtempSync(join(tmpdir(), "memfix-mut-"));
    try {
      const fixtures = materializeAllFixtures(root);
      const n = mutateFunctions(fixtures.small, 5);
      expect(n).toBe(5);
      // small has 12*4 = 48 functions
      expect(FIXTURE_SPECS.small.fileCount * FIXTURE_SPECS.small.functionsPerFile).toBeGreaterThanOrEqual(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
