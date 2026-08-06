import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RETAINED_TRACES,
  MAX_SPANS_PER_REQUEST,
  beginRequestTrace,
  correlateRequestSpans,
  getRequestTrace,
  isRequestTracingEnabled,
  listRequestTraceIds,
  redactTraceAttrs,
  resetRequestTracesForTest,
  setRequestTracingEnabled,
} from "./request-trace.js";
import {
  beginLifecycle,
  resetLifecycleMetricsForTest,
} from "./lifecycle.js";

describe("request-trace redaction", () => {
  it("redacts sensitive keys, vectors, and absolute paths", () => {
    const attrs = redactTraceAttrs({
      query: "how does auth work",
      content: "secret source",
      vector: new Float32Array([1, 2, 3]),
      path: "/home/gulp/secret/project/src/a.ts",
      attempt: 2,
      ok: true,
    })!;
    expect(attrs.content).toBe("[redacted]");
    expect(attrs.vector).toBe("[redacted]");
    expect(String(attrs.path)).toMatch(/^path:[0-9a-f]{12}$/);
    expect(attrs.path).not.toContain("gulp");
    expect(attrs.query).toBe("[redacted]");
    expect(attrs.attempt).toBe(2);
    expect(attrs.ok).toBe(true);
  });

  it("does not retain short selector values that can contain secrets", () => {
    const attrs = redactTraceAttrs({
      query: "password=super-secret",
      symbol: "privateToken",
      scope: "src/internal",
      pattern: "Authorization: Bearer secret",
      repo: "customer-private",
    })!;
    expect(attrs).toEqual({
      query: "[redacted]",
      symbol: "[redacted]",
      scope: "[redacted]",
      pattern: "[redacted]",
      repo: "[redacted]",
    });
    expect(JSON.stringify(attrs)).not.toContain("super-secret");
  });
});

describe("request-trace correlation (sverklo-1ht.2.4)", () => {
  beforeEach(() => {
    resetRequestTracesForTest();
    setRequestTracingEnabled(true);
  });

  afterEach(() => {
    resetRequestTracesForTest();
  });

  it("correlates spans for a failed request under one request_id", () => {
    const trace = beginRequestTrace("req-fail-1", "search", "abcd1234abcd1234");
    trace.span("indexer_acquire", { attrs: { resident: 1 } });
    trace.span("retrieval_scan", {
      durationMs: 12,
      attrs: { candidates_seen: 100 },
    });
    trace.span("retry", {
      attrs: { reason: "INDEXER_CLOSING", attempt: 2 },
      errorCode: "INDEXER_CLOSING",
    });
    trace.span("terminal", {
      errorCode: "POOL_CAPACITY",
      attrs: { outcome: "error" },
    });

    const names = correlateRequestSpans("req-fail-1");
    expect(names[0]).toBe("admission");
    expect(names).toContain("indexer_acquire");
    expect(names).toContain("retrieval_scan");
    expect(names).toContain("retry");
    expect(names.at(-1)).toBe("terminal");

    const snap = getRequestTrace("req-fail-1")!;
    expect(snap.terminal).toBe(true);
    expect(snap.spans.some((s) => s.error_code === "POOL_CAPACITY")).toBe(true);
    // No absolute path leakage in serialized form
    expect(JSON.stringify(snap)).not.toMatch(/\/home\//);
  });

  it("bounds span cardinality per request", () => {
    const trace = beginRequestTrace("req-bound", "index", "rk");
    for (let i = 0; i < MAX_SPANS_PER_REQUEST + 40; i++) {
      trace.span("embed_batch", { attrs: { i } });
    }
    trace.span("terminal", { attrs: { outcome: "ok" } });
    const snap = trace.snapshot();
    expect(snap.spans.length).toBeLessThanOrEqual(MAX_SPANS_PER_REQUEST);
    expect(snap.spans.some((s) => s.name === "admission")).toBe(true);
    expect(snap.spans.at(-1)?.name).toBe("terminal");
  });

  it("bounds retained traces in the ring buffer", () => {
    for (let i = 0; i < MAX_RETAINED_TRACES + 10; i++) {
      const t = beginRequestTrace(`req-${i}`, "search", "rk");
      t.span("terminal");
    }
    expect(listRequestTraceIds().length).toBeLessThanOrEqual(MAX_RETAINED_TRACES);
    expect(getRequestTrace("req-0")).toBeUndefined();
    expect(getRequestTrace(`req-${MAX_RETAINED_TRACES + 9}`)).toBeTruthy();
  });

  it("can be disabled without changing caller control flow", () => {
    setRequestTracingEnabled(false);
    expect(isRequestTracingEnabled()).toBe(false);
    const trace = beginRequestTrace("req-off", "search", "rk");
    trace.span("indexer_acquire");
    trace.span("terminal");
    expect(getRequestTrace("req-off")).toBeUndefined();
    expect(correlateRequestSpans("req-off")).toEqual([]);
  });
});

describe("lifecycle ↔ request-trace integration", () => {
  const writes: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writes.length = 0;
    resetLifecycleMetricsForTest();
    resetRequestTracesForTest();
    setRequestTracingEnabled(true);
    writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    writeSpy.mockRestore();
    resetRequestTracesForTest();
  });

  it("attaches spans to lifecycle request_id and reconstructs failure", () => {
    const lifecycle = beginLifecycle("search", "/private/home/user/repo", 1000);
    lifecycle.span("indexer_acquire", { attrs: { path: "/private/home/user/repo" } });
    lifecycle.span("retrieval_scan", {
      attrs: { candidates_seen: 50, content: "SHOULD_NOT_LEAK" },
    });
    const event = lifecycle.finish({
      outcome: "error",
      error_code: "RETRIEVAL_BUDGET_EXCEEDED",
      phase: "retrieval",
      candidates_seen: 50,
      candidates_retained: 10,
    });

    const names = correlateRequestSpans(event.request_id);
    expect(names).toEqual([
      "admission",
      "indexer_acquire",
      "retrieval_scan",
      "terminal",
    ]);
    const snap = getRequestTrace(event.request_id)!;
    const acquire = snap.spans.find((s) => s.name === "indexer_acquire")!;
    expect(String(acquire.attrs?.path)).toMatch(/^path:[0-9a-f]{12}$/);
    expect(JSON.stringify(snap)).not.toContain("SHOULD_NOT_LEAK");
    expect(JSON.stringify(snap)).not.toContain("/private/home");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain(event.request_id);
  });

  it("propagates acquire/release spans through AsyncLocalStorage", async () => {
    const { lifecycleStorage, currentLifecycle } = await import("./lifecycle.js");
    const lifecycle = beginLifecycle("search", "/repo");
    await lifecycleStorage.run(lifecycle, async () => {
      expect(currentLifecycle()?.requestId).toBe(lifecycle.requestId);
      currentLifecycle()?.span("indexer_acquire");
      currentLifecycle()?.span("indexer_release");
    });
    lifecycle.finish({ outcome: "ok" });
    expect(correlateRequestSpans(lifecycle.requestId)).toEqual([
      "admission",
      "indexer_acquire",
      "indexer_release",
      "terminal",
    ]);
  });
});
