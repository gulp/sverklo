import { describe, it, expect, beforeEach } from "vitest";
import {
  collectResourceDiagnostics,
  assertResourceDiagnosticsSchema,
  formatResourceDiagnosticsMarkdown,
  classifyHealth,
  recordResourceFailure,
  setResourceRuntimeSnapshot,
  resetResourceRuntimeSnapshotForTest,
  type ResourcePressure,
} from "./resource-diagnostics.js";
import {
  loadResourceConfig,
  resetResourceConfigCache,
  RESOURCE_CONFIG_DEFAULTS,
} from "../utils/resource-config.js";
import { resetLifecycleMetricsForTest } from "./lifecycle.js";

describe("resource diagnostics (sverklo-1ht.2.2)", () => {
  beforeEach(() => {
    resetResourceRuntimeSnapshotForTest();
    resetResourceConfigCache();
    resetLifecycleMetricsForTest();
  });

  it("emits a schema-valid healthy snapshot with defaults", () => {
    const d = collectResourceDiagnostics({
      config: loadResourceConfig({}),
      now: new Date("2026-08-06T15:00:00.000Z"),
    });
    assertResourceDiagnosticsSchema(d);
    expect(d.health).toBe("healthy");
    expect(d.build.name).toBe("sverklo");
    expect(d.budgets.max_resident_indexers).toBe(
      RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers
    );
    expect(d.pressure).toEqual({
      pool: "ok",
      queue: "ok",
      retrieval: "ok",
      database: "ok",
    });
    expect(d.generated_at).toBe("2026-08-06T15:00:00.000Z");
  });

  it("distinguishes pool / queue / retrieval pressure domains", () => {
    setResourceRuntimeSnapshot({
      residentIndexers: 2,
      leaseCount: 2,
      queueItems: 30,
      queueBytes: 100,
      candidatesSeen: 9000,
    });
    const d = collectResourceDiagnostics({
      config: {
        ...RESOURCE_CONFIG_DEFAULTS,
        maxResidentIndexers: 2,
        embedMaxItems: 32,
        retrievalMaxCandidates: 10_000,
      },
    });
    assertResourceDiagnosticsSchema(d);
    expect(d.pressure.pool).toBe("critical"); // at cap + fully leased
    expect(d.pressure.queue).toBe("pressure"); // 30/32 >= 0.8
    expect(d.pressure.retrieval).toBe("pressure"); // 9000/10000
    expect(d.health).toBe("failing");
  });

  it("marks retrieval critical at the candidate ceiling", () => {
    const d = collectResourceDiagnostics({
      config: RESOURCE_CONFIG_DEFAULTS,
      runtime: { candidatesSeen: RESOURCE_CONFIG_DEFAULTS.retrievalMaxCandidates },
    });
    expect(d.pressure.retrieval).toBe("critical");
    expect(d.health).toBe("failing");
  });

  it("records last_failures without absolute paths", () => {
    recordResourceFailure("POOL_CAPACITY", "pool_admit");
    recordResourceFailure("EMBED_QUEUE_FULL", "embed_enqueue");
    const d = collectResourceDiagnostics({ config: RESOURCE_CONFIG_DEFAULTS });
    assertResourceDiagnosticsSchema(d);
    expect(d.last_failures).toHaveLength(2);
    expect(d.last_failures[0].code).toBe("POOL_CAPACITY");
    expect(d.health).toBe("degraded");
    const md = formatResourceDiagnosticsMarkdown(d);
    expect(md).toContain("## Resources (degraded)");
    expect(md).toContain("POOL_CAPACITY");
    expect(md).not.toMatch(/\/home\//);
  });

  it("classifyHealth maps pressure correctly", () => {
    const ok: ResourcePressure = {
      pool: "ok",
      queue: "ok",
      retrieval: "ok",
      database: "ok",
    };
    expect(classifyHealth(ok, 0)).toBe("healthy");
    expect(classifyHealth({ ...ok, queue: "pressure" }, 0)).toBe("degraded");
    expect(classifyHealth({ ...ok, pool: "critical" }, 0)).toBe("failing");
  });

  it("completes well under a tight latency budget (no scans)", () => {
    const start = performance.now();
    for (let i = 0; i < 200; i++) {
      collectResourceDiagnostics({ config: RESOURCE_CONFIG_DEFAULTS });
    }
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(200); // 200 collects ≪ 200ms
  });

  it("supports the critical-alert drill without exposing payload data", () => {
    setResourceRuntimeSnapshot({
      residentIndexers: RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
      leaseCount: RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
      queueItems: RESOURCE_CONFIG_DEFAULTS.embedMaxItems,
      queueBytes: RESOURCE_CONFIG_DEFAULTS.embedMaxBytes,
      candidatesSeen: RESOURCE_CONFIG_DEFAULTS.retrievalMaxCandidates,
    });
    recordResourceFailure("POOL_CAPACITY", "pool_admit");

    const d = collectResourceDiagnostics({
      config: RESOURCE_CONFIG_DEFAULTS,
      now: new Date("2026-08-06T15:05:00.000Z"),
    });

    expect(d.health).toBe("failing");
    expect(d.pressure).toEqual({
      pool: "critical",
      queue: "critical",
      retrieval: "critical",
      database: "ok",
    });
    expect(JSON.stringify(d)).not.toMatch(/\/(?:home|tmp)\//);
    expect(JSON.stringify(d)).not.toMatch(/query|embedding|token/i);
  });
});
