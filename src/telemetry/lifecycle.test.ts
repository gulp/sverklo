import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginLifecycle,
  incrementLifecycleCounter,
  lifecycleMetrics,
  observeLifecycleMetric,
  resetLifecycleMetricsForTest,
} from "./lifecycle.js";

describe("lifecycle telemetry", () => {
  const writes: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writes.length = 0;
    resetLifecycleMetricsForTest();
    writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
  });

  afterEach(() => writeSpy.mockRestore());

  it("emits one privacy-safe terminal event with bounded repository identity", () => {
    const lifecycle = beginLifecycle("search", "/private/project/with-secret-name", 5000);
    const event = lifecycle.finish({
      candidates_seen: 12,
      candidates_retained: 4,
      outcome: "ok",
    });

    expect(event.event).toBe("request_finished");
    expect(event.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.repo_key).toMatch(/^[0-9a-f]{16}$/);
    expect(event.repo_key).not.toContain("secret");
    expect(event.duration_ms).toBeGreaterThanOrEqual(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toContain("/private/project");
    expect(writes[0]).not.toContain("secret-name");
  });

  it("is idempotent and records failures and timeouts", () => {
    const lifecycle = beginLifecycle("embed", "/repo");
    lifecycle.finish({ outcome: "timeout", error_code: "RESOURCE_DEADLINE" });
    lifecycle.finish({ outcome: "ok" });

    expect(writes).toHaveLength(1);
    const metrics = lifecycleMetrics();
    expect(metrics.counters.requests).toBe(1);
    expect(metrics.counters.timeouts).toBe(1);
    expect(metrics.counters.errors).toBe(0);
    expect(metrics.counters.resource_failures).toBe(1);
    expect(metrics.active_requests).toBe(0);
    expect(metrics.histograms.request_duration_ms.count).toBe(1);
  });

  it("counts every stable resource error code, not only the legacy alias", () => {
    const lifecycle = beginLifecycle("search", "/repo");
    lifecycle.finish({ outcome: "error", error_code: "POOL_CAPACITY" });
    expect(lifecycleMetrics().counters.resource_failures).toBe(1);
  });

  it("keeps recorded durations non-negative", () => {
    const lifecycle = beginLifecycle("index");
    lifecycle.finish();
    expect(lifecycleMetrics().histograms.request_duration_ms.max).toBeGreaterThanOrEqual(0);
  });

  it("exposes bounded queue and eviction metrics without dynamic labels", () => {
    incrementLifecycleCounter("queue_rejections", 2);
    incrementLifecycleCounter("evictions");
    incrementLifecycleCounter("evictions", Number.NaN);
    observeLifecycleMetric("queue_active_jobs", 3);
    observeLifecycleMetric("retrieval_duration_ms", 17);
    observeLifecycleMetric("not-a-number", Number.NaN);

    const metrics = lifecycleMetrics();
    expect(metrics.counters.queue_rejections).toBe(2);
    expect(metrics.counters.evictions).toBe(1);
    expect(metrics.histograms.queue_active_jobs).toEqual({ count: 1, sum: 3, max: 3 });
    expect(metrics.histograms.retrieval_duration_ms).toEqual({ count: 1, sum: 17, max: 17 });
    expect(metrics.histograms["not-a-number"]).toBeUndefined();
  });

  it("keeps legacy-mode startup telemetry as a bounded counter", () => {
    incrementLifecycleCounter("legacy_mode_starts", 2);
    expect(lifecycleMetrics().counters.legacy_mode_starts).toBe(2);
  });
});
