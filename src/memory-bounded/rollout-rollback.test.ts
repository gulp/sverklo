/**
 * Feature-flag rollout / rollback end-to-end (sverklo-1ht.8.7).
 *
 * Simulates isolated owner "restarts" across observe / bounded / resource-legacy
 * / retrieval-legacy modes without deleting databases. Each phase runs a
 * representative MCP workload, forces a resource failure, and emits go/no-go
 * evidence. Rollback of one flag must not flip the other.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  formatResourceConfigDiagnostic,
  loadResourceConfig,
  parseResourceConfig,
  resetResourceConfigCache,
  resourceConfigWarnings,
} from "../utils/resource-config.js";
import { ResourceError } from "../utils/resource-errors.js";
import { resolveRetrievalMaxCandidates } from "../search/retrieval-budget.js";
import { searchTool } from "../server/tools/search.js";
import { findReferencesTool } from "../server/tools/find-references.js";
import { impactTool } from "../server/tools/impact.js";
import { indexStatusTool } from "../server/tools/index-status.js";
import {
  SharedTransportRuntime,
  assertRequestBudget,
  formatTransportToolError,
  type TransportToolDefinition,
} from "../server/transport-runtime.js";
import {
  beginLifecycle,
  incrementLifecycleCounter,
  resetLifecycleMetricsForTest,
} from "../telemetry/lifecycle.js";
import {
  collectResourceDiagnostics,
  resetResourceRuntimeSnapshotForTest,
} from "../telemetry/resource-diagnostics.js";

export type RolloutPhase =
  | "bounded"
  | "observe"
  | "resource_legacy"
  | "retrieval_legacy"
  | "restore_bounded";

export type GoNoGo = "go" | "no-go";

export interface RolloutPhaseEvidence {
  phase: RolloutPhase;
  decision: GoNoGo;
  reasons: string[];
  resource_mode: string;
  retrieval_mode: string;
  admission_enforced: boolean;
  startup_warnings: string[];
  diagnostic_line: string;
  workload_ok: boolean;
  forced_failure_code: string | null;
  terminal_events: number;
  db_preserved: boolean;
  generated_at: string;
}

const fixtures = vi.hoisted(() => ({
  repos: {} as Record<string, { path: string; name: string; lastIndexed: string }>,
  instances: [] as Array<{ rootPath: string; closed: boolean }>,
}));

vi.mock("../indexer/indexer.js", () => ({
  Indexer: class {
    rootPath: string;
    closed = false;
    index = vi.fn(async () => undefined);
    close = vi.fn(() => {
      this.closed = true;
    });
    constructor(config: { rootPath: string }) {
      this.rootPath = config.rootPath;
      fixtures.instances.push(this as never);
    }
  },
}));

vi.mock("../utils/config.js", () => ({
  getProjectConfig: (rootPath: string) => ({
    rootPath,
    dbPath: join(rootPath, "index.db"),
  }),
}));

vi.mock("../registry/registry.js", () => ({
  getRegistry: () => fixtures.repos,
}));

const { IndexerPool } = await import("../registry/indexer-pool.js");

function injectRepo(tool: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}): TransportToolDefinition {
  const schema = structuredClone(tool.inputSchema) as {
    type: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  schema.properties = {
    ...(schema.properties ?? {}),
    repo: { type: "string", description: "Registered repository name" },
  };
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: schema,
  };
}

const TOOL_SCHEMAS: TransportToolDefinition[] = [
  injectRepo(searchTool),
  injectRepo(findReferencesTool),
  injectRepo(impactTool),
  injectRepo(indexStatusTool),
];

function buildRuntime(pool: IndexerPool): SharedTransportRuntime {
  return new SharedTransportRuntime({
    pool,
    tools: TOOL_SCHEMAS,
    handlers: {
      search: async ({ args, indexer, budget }) => {
        assertRequestBudget(budget, "search");
        return JSON.stringify({
          ok: true,
          tool: "search",
          query: String(args.query ?? ""),
          root: indexer.rootPath,
        });
      },
      refs: async ({ args, indexer, budget }) => {
        assertRequestBudget(budget, "refs");
        return JSON.stringify({
          ok: true,
          tool: "refs",
          symbol: String(args.symbol ?? ""),
          root: indexer.rootPath,
        });
      },
      impact: async ({ args, indexer, budget }) => {
        assertRequestBudget(budget, "impact");
        return JSON.stringify({
          ok: true,
          tool: "impact",
          symbol: String(args.symbol ?? ""),
          root: indexer.rootPath,
        });
      },
      status: async ({ indexer, budget }) => {
        assertRequestBudget(budget, "status");
        return JSON.stringify({
          ok: true,
          tool: "status",
          root: indexer.rootPath,
          resident: pool.residentCount(),
        });
      },
    },
  });
}

async function connectStdio(runtime: SharedTransportRuntime) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = runtime.createServer();
  await server.connect(serverTransport);
  const client = new Client({ name: "rollout-test", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function envFor(phase: RolloutPhase): Record<string, string> {
  const base = {
    SVERKLO_MAX_RESIDENT_INDEXERS: "1",
    SVERKLO_EMBED_MAX_ITEMS: "8",
    SVERKLO_EMBED_MAX_BYTES: "1MiB",
    SVERKLO_RETRIEVAL_MAX_CANDIDATES: "100",
    SVERKLO_SQLITE_CACHE_MB: "16",
  };
  switch (phase) {
    case "bounded":
    case "restore_bounded":
      return {
        ...base,
        SVERKLO_RESOURCE_MODE: "bounded",
        SVERKLO_RETRIEVAL_MODE: "bounded",
      };
    case "observe":
      return {
        ...base,
        SVERKLO_RESOURCE_MODE: "observe",
        SVERKLO_RETRIEVAL_MODE: "bounded",
      };
    case "resource_legacy":
      return {
        ...base,
        SVERKLO_RESOURCE_MODE: "legacy",
        SVERKLO_RETRIEVAL_MODE: "bounded",
      };
    case "retrieval_legacy":
      return {
        ...base,
        SVERKLO_RESOURCE_MODE: "bounded",
        SVERKLO_RETRIEVAL_MODE: "legacy",
      };
  }
}

function evaluatePhase(opts: {
  phase: RolloutPhase;
  cfg: ReturnType<typeof parseResourceConfig>;
  warnings: string[];
  diagnostic: string;
  workloadOk: boolean;
  forcedFailureCode: string | null;
  terminalEvents: number;
  dbPreserved: boolean;
  now: string;
}): RolloutPhaseEvidence {
  const reasons: string[] = [];
  if (!opts.workloadOk) reasons.push("representative MCP workload failed");
  if (opts.terminalEvents < 1) reasons.push("missing terminal lifecycle event");
  if (!opts.dbPreserved) reasons.push("database was deleted or rebuilt");

  if (opts.phase === "observe") {
    if (opts.cfg.admissionEnforced) reasons.push("observe must not enforce admission");
    if (!opts.warnings.some((w) => w.includes("resource_mode=observe"))) {
      reasons.push("observe startup warning missing");
    }
  }
  if (opts.phase === "resource_legacy") {
    if (opts.cfg.admissionEnforced) reasons.push("legacy must not enforce admission");
    if (opts.cfg.retrievalMode !== "bounded") {
      reasons.push("resource legacy must not flip retrieval mode");
    }
    if (!opts.warnings.some((w) => w.includes("resource_mode=legacy"))) {
      reasons.push("legacy resource startup warning missing");
    }
  }
  if (opts.phase === "retrieval_legacy") {
    if (!opts.cfg.admissionEnforced) {
      reasons.push("retrieval legacy must keep resource admission enforced");
    }
    if (opts.cfg.retrievalMode !== "legacy") {
      reasons.push("retrieval legacy not active");
    }
    if (!opts.warnings.some((w) => w.includes("retrieval_mode=legacy"))) {
      reasons.push("retrieval legacy startup warning missing");
    }
  }
  if (opts.phase === "bounded" || opts.phase === "restore_bounded") {
    if (!opts.cfg.admissionEnforced) reasons.push("bounded must enforce admission");
    if (opts.cfg.retrievalMode !== "bounded") reasons.push("bounded retrieval expected");
    if (opts.warnings.length > 0) reasons.push("bounded mode must not warn");
  }
  if (opts.forcedFailureCode !== "POOL_CAPACITY" && opts.phase === "bounded") {
    reasons.push("bounded phase must surface POOL_CAPACITY under pressure");
  }
  if (!opts.diagnostic.includes(`resource_mode=${opts.cfg.mode}`)) {
    reasons.push("startup diagnostic missing resource_mode");
  }

  return {
    phase: opts.phase,
    decision: reasons.length === 0 ? "go" : "no-go",
    reasons,
    resource_mode: opts.cfg.mode,
    retrieval_mode: opts.cfg.retrievalMode ?? "bounded",
    admission_enforced: opts.cfg.admissionEnforced,
    startup_warnings: opts.warnings,
    diagnostic_line: opts.diagnostic,
    workload_ok: opts.workloadOk,
    forced_failure_code: opts.forcedFailureCode,
    terminal_events: opts.terminalEvents,
    db_preserved: opts.dbPreserved,
    generated_at: opts.now,
  };
}

describe("feature-flag rollout and rollback (sverklo-1ht.8.7)", () => {
  let fixtureRoot: string;
  let dbPath: string;
  let dbMarker: string;
  const stderrLines: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "sverklo-rollout-"));
    const alpha = join(fixtureRoot, "alpha");
    const beta = join(fixtureRoot, "beta");
    mkdirSync(alpha);
    mkdirSync(beta);
    dbPath = join(alpha, "index.db");
    dbMarker = `rollout-sentinel-${Date.now()}`;
    writeFileSync(dbPath, dbMarker);
    writeFileSync(join(beta, "index.db"), "beta-db");
    fixtures.repos = {
      alpha: { path: alpha, name: "alpha", lastIndexed: "" },
      beta: { path: beta, name: "beta", lastIndexed: "" },
    };
    fixtures.instances = [];
    stderrLines.length = 0;
    resetResourceConfigCache();
    resetLifecycleMetricsForTest();
    resetResourceRuntimeSnapshotForTest();
    writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    writeSpy.mockRestore();
    resetResourceConfigCache();
    resetLifecycleMetricsForTest();
    resetResourceRuntimeSnapshotForTest();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it("rolls each flag independently with go/no-go evidence and preserves the DB", async () => {
    const phases: RolloutPhase[] = [
      "bounded",
      "observe",
      "resource_legacy",
      "retrieval_legacy",
      "restore_bounded",
    ];
    const evidence: RolloutPhaseEvidence[] = [];
    const beforeSize = statSync(dbPath).size;
    let legacyModeStarts = 0;
    let observeModeStarts = 0;

    for (const phase of phases) {
      // Simulate owner restart: new config + new pool, same on-disk DB.
      resetResourceConfigCache();
      resetLifecycleMetricsForTest();
      fixtures.instances = [];
      const env = envFor(phase);
      const cfg = loadResourceConfig(env, { forceReload: true });
      if (cfg.mode === "observe") {
        incrementLifecycleCounter("observe_mode_starts");
        observeModeStarts += 1;
      }
      if (
        cfg.mode === "legacy" ||
        cfg.mode === "unbounded" ||
        cfg.retrievalMode === "legacy"
      ) {
        incrementLifecycleCounter("legacy_mode_starts");
        legacyModeStarts += 1;
      }
      const warnings = resourceConfigWarnings(cfg);
      const diagnostic = formatResourceConfigDiagnostic(cfg);

      const pool = new IndexerPool({
        resourceConfig: cfg,
        now: () => Date.now(),
      });
      const runtime = buildRuntime(pool);
      const stdio = await connectStdio(runtime);

      let workloadOk = true;
      let terminalEvents = 0;
      try {
        const lifecycle = beginLifecycle("search", fixtures.repos.alpha.path);
        const search = await stdio.client.callTool({
          name: "search",
          arguments: { query: `phase-${phase}`, repo: "alpha" },
        });
        const refs = await stdio.client.callTool({
          name: "refs",
          arguments: { symbol: "Indexer", repo: "alpha" },
        });
        const status = await stdio.client.callTool({
          name: "status",
          arguments: { repo: "alpha" },
        });
        lifecycle.finish({ outcome: "ok", phase: "dispatch" });
        terminalEvents = stderrLines.filter((l) =>
          l.includes('"event":"request_finished"'),
        ).length;
        for (const result of [search, refs, status]) {
          const block = (result as { content: Array<{ text?: string }>; isError?: boolean })
            .content[0];
          const body = JSON.parse(String(block?.text ?? "{}"));
          if ((result as { isError?: boolean }).isError || body.ok !== true) {
            workloadOk = false;
          }
        }
      } catch {
        workloadOk = false;
      }

      let forcedFailureCode: string | null = null;
      try {
        // Hold the only resident slot under lease, then admit a second repo.
        await pool.withIndexer("alpha", async () => {
          try {
            await pool.withIndexer("beta", async () => undefined);
          } catch (err) {
            if (err instanceof ResourceError) {
              forcedFailureCode = err.code;
              const formatted = formatTransportToolError(err);
              expect(formatted.isError).toBe(true);
              const payload = JSON.parse(String(formatted.content[0].text));
              expect(payload.ok).toBe(false);
            } else {
              throw err;
            }
          }
        });
      } catch (err) {
        if (err instanceof ResourceError) forcedFailureCode = err.code;
      }

      // Independent flag checks
      if (phase === "retrieval_legacy") {
        expect(resolveRetrievalMaxCandidates()).toBe(Number.MAX_SAFE_INTEGER);
        expect(resolveRetrievalMaxCandidates(42)).toBe(42);
        expect(cfg.maxResidentIndexers).toBe(1);
      }
      if (phase === "resource_legacy" || phase === "observe") {
        expect(cfg.maxResidentIndexers).toBe(Number.MAX_SAFE_INTEGER);
        expect(resolveRetrievalMaxCandidates()).toBe(100);
      }
      if (phase === "bounded" || phase === "restore_bounded") {
        expect(cfg.maxResidentIndexers).toBe(1);
        expect(resolveRetrievalMaxCandidates()).toBe(100);
      }

      const dbPreserved =
        existsSync(dbPath) &&
        readFileSync(dbPath, "utf8") === dbMarker &&
        statSync(dbPath).size === beforeSize;

      const phaseEvidence = evaluatePhase({
        phase,
        cfg,
        warnings,
        diagnostic,
        workloadOk,
        forcedFailureCode,
        terminalEvents,
        dbPreserved,
        now: new Date().toISOString(),
      });
      evidence.push(phaseEvidence);

      await stdio.close();
      pool.close();

      // Diagnostics remain schema-shaped after each mode.
      const diag = collectResourceDiagnostics({ config: cfg });
      expect(diag.schema_version).toBe(1);
      expect(["healthy", "degraded", "failing"]).toContain(diag.health);
    }

    // Persist machine-readable evidence for the release gate.
    const outPath = join(fixtureRoot, "rollout-gonogo.json");
    writeFileSync(outPath, JSON.stringify({ phases: evidence }, null, 2));
    expect(existsSync(outPath)).toBe(true);

    for (const e of evidence) {
      expect(e.decision, `${e.phase}: ${e.reasons.join("; ")}`).toBe("go");
      expect(e.db_preserved).toBe(true);
    }

    // Rollback independence: retrieval legacy did not lift pool; resource
    // legacy did not change retrieval mode (asserted in evaluatePhase).
    const retrieval = evidence.find((e) => e.phase === "retrieval_legacy")!;
    const resource = evidence.find((e) => e.phase === "resource_legacy")!;
    expect(retrieval.admission_enforced).toBe(true);
    expect(resource.retrieval_mode).toBe("bounded");
    expect(legacyModeStarts).toBeGreaterThanOrEqual(2); // resource + retrieval
    expect(observeModeStarts).toBe(1);
    // Final restore left bounded admissions.
    const restore = evidence.find((e) => e.phase === "restore_bounded")!;
    expect(restore.resource_mode).toBe("bounded");
    expect(restore.admission_enforced).toBe(true);
  });
});
