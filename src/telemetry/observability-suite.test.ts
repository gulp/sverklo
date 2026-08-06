/**
 * Observability / redaction / alert behavioral suite (sverklo-1ht.8.6).
 *
 * Asserts the logging expectations from docs/plans/memory-bounded-runtime.md
 * and the alert contract in docs/operations/resource-alerts.md:
 *   - exactly one terminal lifecycle event per request
 *   - retries carry reason + attempt
 *   - eviction never occurs while leases are held
 *   - metrics cardinality is bounded (fixed counters, capped spans/traces)
 *   - sensitive fields are redacted
 *   - diagnostic pressure + alert thresholds fire per pressure class
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexerPoolEntry } from "../registry/indexer-lease.js";
import {
  RESOURCE_ERROR_CODES,
  ResourceError,
  formatResourceErrorDiagnostic,
  shouldRetryIndexerClosing,
  toResourceErrorPayload,
} from "../utils/resource-errors.js";
import { RESOURCE_CONFIG_DEFAULTS } from "../utils/resource-config.js";
import {
  beginLifecycle,
  incrementLifecycleCounter,
  lifecycleMetrics,
  observeLifecycleMetric,
  resetLifecycleMetricsForTest,
} from "./lifecycle.js";
import {
  MAX_RETAINED_TRACES,
  MAX_SPANS_PER_REQUEST,
  beginRequestTrace,
  getRequestTrace,
  listRequestTraceIds,
  redactTraceAttrs,
  resetRequestTracesForTest,
  setRequestTracingEnabled,
} from "./request-trace.js";
import {
  collectResourceDiagnostics,
  formatResourceDiagnosticsMarkdown,
  recordResourceFailure,
  resetResourceRuntimeSnapshotForTest,
  setResourceRuntimeSnapshot,
  type PressureLevel,
} from "./resource-diagnostics.js";

const FORBIDDEN_LEAK =
  /\/(?:home|Users)\/|\/tmp\/[^"\\\s]+|password=\S|Bearer\s+\S|sk-[a-zA-Z0-9]{8,}|Float32Array/i;

describe("observability suite (sverklo-1ht.8.6)", () => {
  const writes: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writes.length = 0;
    resetLifecycleMetricsForTest();
    resetRequestTracesForTest();
    resetResourceRuntimeSnapshotForTest();
    setRequestTracingEnabled(true);
    writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    writeSpy.mockRestore();
    resetRequestTracesForTest();
    resetResourceRuntimeSnapshotForTest();
  });

  it("emits exactly one terminal event per request (success and failure)", () => {
    const ok = beginLifecycle("search", "/home/gulp/secret-repo");
    ok.finish({ outcome: "ok", phase: "dispatch" });
    ok.finish({ outcome: "error", error_code: "POOL_CAPACITY" }); // idempotent

    const fail = beginLifecycle("embed", "/home/gulp/secret-repo");
    fail.finish({
      outcome: "error",
      error_code: "EMBED_QUEUE_FULL",
      phase: "dispatch",
    });

    const terminals = writes
      .map((line) => JSON.parse(line.trim()) as { event: string; request_id: string })
      .filter((e) => e.event === "request_finished");
    expect(terminals).toHaveLength(2);
    expect(new Set(terminals.map((t) => t.request_id)).size).toBe(2);
    expect(lifecycleMetrics().counters.requests).toBe(2);
    expect(lifecycleMetrics().active_requests).toBe(0);
    for (const line of writes) {
      expect(line).not.toMatch(FORBIDDEN_LEAK);
      expect(line).not.toContain("secret-repo");
      expect(line).not.toContain("/home/gulp");
    }
  });

  it("requires retries to carry reason and attempt number", () => {
    expect(shouldRetryIndexerClosing(1)).toBe(true);
    const err = new ResourceError("INDEXER_CLOSING", {
      message: "slot closing",
      operation: "pool_acquire",
      attempt: { attempt: 1, maxAttempts: 2, backoffMs: 0 },
    });
    expect(err.attempt?.attempt).toBe(1);
    expect(err.attempt?.maxAttempts).toBe(2);

    const payload = toResourceErrorPayload(err);
    expect(payload.ok).toBe(false);
    expect(payload.error.attempt?.attempt).toBe(1);
    expect(payload.error.code).toBe("INDEXER_CLOSING");
    expect(formatResourceErrorDiagnostic(err)).toMatch(/attempt=1\/2/);
    expect(formatResourceErrorDiagnostic(err)).toContain("INDEXER_CLOSING");

    const lifecycle = beginLifecycle("search", "/repo");
    lifecycle.span("retry", {
      attrs: {
        reason: err.code,
        attempt: err.attempt!.attempt,
        // must not leak into span attrs
        query: "SELECT password FROM users",
        path: "/home/gulp/src/secret.ts",
      },
      errorCode: err.code,
    });
    lifecycle.finish({ outcome: "error", error_code: err.code });

    const snap = getRequestTrace(lifecycle.requestId)!;
    const retry = snap.spans.find((s) => s.name === "retry");
    expect(retry?.attrs?.reason).toBe("INDEXER_CLOSING");
    expect(retry?.attrs?.attempt).toBe(1);
    expect(retry?.attrs?.query).toBe("[redacted]");
    expect(String(retry?.attrs?.path)).toMatch(/^path:[0-9a-f]{12}$/);
    expect(JSON.stringify(snap)).not.toMatch(FORBIDDEN_LEAK);
  });

  it("never allows eviction while lease_count > 0", () => {
    const entry = new IndexerPoolEntry({ repoKey: "repo:hashed" });
    const lease = entry.acquireLease();
    expect(entry.getLeaseCount()).toBe(1);
    expect(() => entry.beginEviction()).toThrow(ResourceError);
    expect(() => entry.beginEviction()).toThrow(/lease/i);
    expect(entry.getState()).toBe("active");
    // Eviction counter must not advance on refused eviction.
    const before = lifecycleMetrics().counters.evictions;
    expect(before).toBe(0);
    lease.release();
    entry.beginEviction();
    expect(entry.getState()).toBe("evicting");
    expect(entry.getLeaseCount()).toBe(0);
  });

  it("keeps metrics cardinality bounded (fixed counters + capped traces)", () => {
    const counterKeys = Object.keys(lifecycleMetrics().counters).sort();
    incrementLifecycleCounter("evictions");
    incrementLifecycleCounter("queue_rejections", 3);
    incrementLifecycleCounter("observe_mode_starts");
    observeLifecycleMetric("queue_active_jobs", 2);
    // Dynamic / invalid names must not expand the counter map.
    observeLifecycleMetric("dynamic_label_" + Math.random(), Number.NaN);
    expect(Object.keys(lifecycleMetrics().counters).sort()).toEqual(counterKeys);

    const trace = beginRequestTrace("card-1", "search", "rk");
    for (let i = 0; i < MAX_SPANS_PER_REQUEST + 25; i++) {
      trace.span("embed_batch", { attrs: { i, content: "src leak" } });
    }
    trace.span("terminal", { attrs: { outcome: "ok" } });
    expect(trace.snapshot().spans.length).toBeLessThanOrEqual(MAX_SPANS_PER_REQUEST);

    for (let i = 0; i < MAX_RETAINED_TRACES + 5; i++) {
      const t = beginRequestTrace(`card-ret-${i}`, "search", "rk");
      t.span("terminal");
    }
    expect(listRequestTraceIds().length).toBeLessThanOrEqual(MAX_RETAINED_TRACES);
  });

  it("redacts credentials, embeddings, and home paths across surfaces", () => {
    const attrs = redactTraceAttrs({
      content: "function secret() {}",
      embedding: [0.1, 0.2],
      vector: new Float32Array([1, 2]),
      token: "sk-live-abc",
      password: "hunter2",
      path: "/home/gulp/.config/credentials.json",
      attempt: 2,
    })!;
    expect(attrs.content).toBe("[redacted]");
    expect(attrs.embedding).toBe("[redacted]");
    expect(attrs.vector).toBe("[redacted]");
    expect(attrs.token).toBe("[redacted]");
    expect(attrs.password).toBe("[redacted]");
    expect(String(attrs.path)).not.toContain("gulp");
    expect(JSON.stringify(attrs)).not.toMatch(FORBIDDEN_LEAK);

    recordResourceFailure("POOL_CAPACITY", "pool_admit");
    const d = collectResourceDiagnostics({ config: RESOURCE_CONFIG_DEFAULTS });
    const md = formatResourceDiagnosticsMarkdown(d);
    expect(JSON.stringify(d)).not.toMatch(FORBIDDEN_LEAK);
    expect(md).not.toMatch(FORBIDDEN_LEAK);
  });

  it("fires diagnostic pressure / alert thresholds for each pressure class", () => {
    const wide = {
      ...RESOURCE_CONFIG_DEFAULTS,
      maxResidentIndexers: 10,
      embedMaxItems: 100,
      embedMaxBytes: 10_000_000,
      retrievalMaxCandidates: 10_000,
      diagnosticBudgets: {
        maxResidentIndexers: 10,
        embedMaxItems: 100,
        embedMaxBytes: 10_000_000,
        retrievalMaxCandidates: 10_000,
      },
    };
    const cases: Array<{
      name: string;
      runtime: Parameters<typeof setResourceRuntimeSnapshot>[0];
      expect: Partial<Record<"pool" | "queue" | "retrieval", PressureLevel>>;
      health: "degraded" | "failing";
    }> = [
      {
        name: "pool warning (≥80%)",
        runtime: { residentIndexers: 8, leaseCount: 0 },
        expect: { pool: "pressure" },
        health: "degraded",
      },
      {
        name: "pool critical (at cap + fully leased)",
        runtime: { residentIndexers: 10, leaseCount: 10 },
        expect: { pool: "critical" },
        health: "failing",
      },
      {
        name: "queue warning (≥80% items)",
        runtime: { queueItems: 80 },
        expect: { queue: "pressure" },
        health: "degraded",
      },
      {
        name: "queue critical (at item cap)",
        runtime: { queueItems: 100 },
        expect: { queue: "critical" },
        health: "failing",
      },
      {
        name: "retrieval warning (≥80%)",
        runtime: { candidatesSeen: 8000 },
        expect: { retrieval: "pressure" },
        health: "degraded",
      },
      {
        name: "retrieval critical (at ceiling)",
        runtime: { candidatesSeen: 10_000 },
        expect: { retrieval: "critical" },
        health: "failing",
      },
    ];

    for (const c of cases) {
      resetResourceRuntimeSnapshotForTest();
      resetLifecycleMetricsForTest();
      setResourceRuntimeSnapshot(c.runtime);
      const d = collectResourceDiagnostics({ config: wide });
      for (const [domain, level] of Object.entries(c.expect) as Array<
        [keyof typeof c.expect, PressureLevel]
      >) {
        expect(d.pressure[domain!], c.name).toBe(level);
      }
      expect(d.health, c.name).toBe(c.health);
      expect(JSON.stringify(d), c.name).not.toMatch(FORBIDDEN_LEAK);
    }
  });

  it("simulates a runbook-compatible critical alert with actionable evidence", () => {
    setResourceRuntimeSnapshot({
      residentIndexers: RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
      leaseCount: RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
      queueItems: RESOURCE_CONFIG_DEFAULTS.embedMaxItems,
      queueBytes: RESOURCE_CONFIG_DEFAULTS.embedMaxBytes,
      candidatesSeen: RESOURCE_CONFIG_DEFAULTS.retrievalMaxCandidates,
    });
    recordResourceFailure("POOL_CAPACITY", "pool_admit");
    recordResourceFailure("EMBED_QUEUE_FULL", "embed_enqueue");
    recordResourceFailure("RETRIEVAL_BUDGET_EXCEEDED", "retrieval");

    const lifecycle = beginLifecycle("search", "/home/gulp/customer-private");
    const event = lifecycle.finish({
      outcome: "error",
      error_code: "POOL_CAPACITY",
      resident_indexers: RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
      lease_count: RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
    });

    const d = collectResourceDiagnostics({
      config: RESOURCE_CONFIG_DEFAULTS,
      now: new Date("2026-08-06T16:00:00.000Z"),
    });

    // Runbook: failing health, all three domains critical, actionable ids.
    expect(d.health).toBe("failing");
    expect(d.pressure.pool).toBe("critical");
    expect(d.pressure.queue).toBe("critical");
    expect(d.pressure.retrieval).toBe("critical");
    expect(d.last_failures.map((f) => f.code)).toEqual(
      expect.arrayContaining([
        "POOL_CAPACITY",
        "EMBED_QUEUE_FULL",
        "RETRIEVAL_BUDGET_EXCEEDED",
      ]),
    );
    expect(event.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.error_code).toBe("POOL_CAPACITY");
    expect(writes).toHaveLength(1);

    const evidence = {
      alert: "resource.critical",
      request_id: event.request_id,
      health: d.health,
      pressure: d.pressure,
      last_failures: d.last_failures.map((f) => f.code),
      error_codes: [...RESOURCE_ERROR_CODES],
    };
    expect(JSON.stringify(evidence)).not.toMatch(FORBIDDEN_LEAK);
    expect(JSON.stringify(d)).not.toMatch(/customer-private|query|token/i);
  });
});
