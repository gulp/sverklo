/**
 * Cheap resource diagnostics (sverklo-1ht.2.2).
 *
 * Produces a schema-stable snapshot of budgets, pool/queue/retrieval/db
 * pressure, and recent resource failures — without heap snapshots,
 * embedding dumps, recursive scans, source text, or unauthorized
 * absolute paths.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadResourceConfig,
  type ResourceConfig,
  type ResourceMode,
} from "../utils/resource-config.js";
import type { ResourceErrorCode } from "../utils/resource-errors.js";
import {
  lifecycleMetrics,
  type LifecycleMetricsSnapshot,
} from "./lifecycle.js";

export const RESOURCE_DIAGNOSTICS_SCHEMA_VERSION = 1 as const;

export type ResourceHealth = "healthy" | "degraded" | "failing";
export type PressureLevel = "ok" | "pressure" | "critical";

export interface ResourcePressure {
  pool: PressureLevel;
  queue: PressureLevel;
  retrieval: PressureLevel;
  database: PressureLevel;
}

export interface ResourceFailureRecord {
  code: ResourceErrorCode | string;
  at: string;
  operation?: string;
}

/** Live gauges optionally fed by pool / embed queue (later beads). */
export interface ResourceRuntimeSnapshot {
  residentIndexers?: number;
  leaseCount?: number;
  queueItems?: number;
  queueBytes?: number;
  activeEmbedJobs?: number;
  /** Last retrieval scan counters (observational). */
  candidatesSeen?: number;
  candidatesRetained?: number;
  /** Observational SQLite cache gauge when known. */
  sqliteCacheMbObserved?: number;
}

export interface ResourceDiagnostics {
  schema_version: typeof RESOURCE_DIAGNOSTICS_SCHEMA_VERSION;
  generated_at: string;
  health: ResourceHealth;
  build: {
    name: "sverklo";
    version: string;
    node: string;
  };
  budgets: {
    mode: ResourceMode;
    admission_enforced: boolean;
    /** Enforced admission ceilings (may be unbounded in observe/legacy). */
    max_resident_indexers: number;
    embed_max_items: number;
    embed_max_bytes: number;
    retrieval_max_candidates: number;
    sqlite_cache_mb: number;
    /** Configured bounded budgets used for pressure gauges. */
    diagnostic_max_resident_indexers: number;
    diagnostic_embed_max_items: number;
    diagnostic_embed_max_bytes: number;
    diagnostic_retrieval_max_candidates: number;
  };
  pool: {
    resident: number;
    max: number;
    lease_count: number;
  };
  queue: {
    items: number;
    max_items: number;
    bytes: number;
    max_bytes: number;
    active_jobs: number;
  };
  retrieval: {
    max_candidates: number;
    candidates_seen: number | null;
    candidates_retained: number | null;
  };
  database: {
    cache_mb_configured: number;
    cache_mb_observed: number | null;
  };
  pressure: ResourcePressure;
  last_failures: ResourceFailureRecord[];
  metrics: {
    active_requests: number;
    resource_failures: number;
    queue_rejections: number;
    evictions: number;
  };
}

const MAX_FAILURES = 8;
const failureRing: ResourceFailureRecord[] = [];
let runtimeSnapshot: ResourceRuntimeSnapshot = {};

let cachedVersion: string | null = null;

function readPackageVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ["..", "../..", "../../..", "../../../.."]) {
      try {
        const pkg = JSON.parse(readFileSync(join(here, rel, "package.json"), "utf-8"));
        if (pkg.name === "sverklo" && typeof pkg.version === "string") {
          const version = pkg.version;
          cachedVersion = version;
          return version;
        }
      } catch {
        /* try next */
      }
    }
  } catch {
    /* fall through */
  }
  cachedVersion = "unknown";
  return cachedVersion;
}

/** Update live gauges. Merges; omit fields to leave previous values. */
export function setResourceRuntimeSnapshot(
  partial: ResourceRuntimeSnapshot
): void {
  runtimeSnapshot = { ...runtimeSnapshot, ...partial };
}

export function getResourceRuntimeSnapshot(): ResourceRuntimeSnapshot {
  return { ...runtimeSnapshot };
}

export function resetResourceRuntimeSnapshotForTest(): void {
  runtimeSnapshot = {};
  failureRing.length = 0;
}

/** Record a resource failure for diagnostics (no paths / payloads). */
export function recordResourceFailure(
  code: ResourceErrorCode | string,
  operation?: string,
  at = new Date()
): void {
  failureRing.push({
    code,
    at: at.toISOString(),
    operation,
  });
  while (failureRing.length > MAX_FAILURES) failureRing.shift();
}

function ratioPressure(used: number, max: number): PressureLevel {
  if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return "ok";
  if (used >= max) return "critical";
  if (used / max >= 0.8) return "pressure";
  return "ok";
}

function worst(...levels: PressureLevel[]): PressureLevel {
  if (levels.includes("critical")) return "critical";
  if (levels.includes("pressure")) return "pressure";
  return "ok";
}

export function classifyHealth(
  pressure: ResourcePressure,
  recentFailures: number
): ResourceHealth {
  if (
    pressure.pool === "critical" ||
    pressure.queue === "critical" ||
    pressure.retrieval === "critical" ||
    pressure.database === "critical"
  ) {
    return "failing";
  }
  if (
    pressure.pool !== "ok" ||
    pressure.queue !== "ok" ||
    pressure.retrieval !== "ok" ||
    pressure.database !== "ok" ||
    recentFailures > 0
  ) {
    return "degraded";
  }
  return "healthy";
}

export function collectResourceDiagnostics(options?: {
  config?: ResourceConfig;
  runtime?: ResourceRuntimeSnapshot;
  metrics?: LifecycleMetricsSnapshot;
  now?: Date;
}): ResourceDiagnostics {
  const config = options?.config ?? loadResourceConfig();
  const runtime = { ...runtimeSnapshot, ...options?.runtime };
  const metrics = options?.metrics ?? lifecycleMetrics();
  const now = options?.now ?? new Date();

  const resident = runtime.residentIndexers ?? 0;
  const leases = runtime.leaseCount ?? 0;
  const queueItems = runtime.queueItems ?? 0;
  const queueBytes = runtime.queueBytes ?? 0;
  const activeJobs = runtime.activeEmbedJobs ?? 0;

  // Pressure always uses configured (diagnostic) budgets so observe mode can
  // surface would-be bounded pressure without enforcing admission.
  const diag = config.diagnosticBudgets;
  const poolPressure = ratioPressure(resident, diag.maxResidentIndexers);
  const poolCritical =
    resident >= diag.maxResidentIndexers && leases >= diag.maxResidentIndexers;
  const pressure: ResourcePressure = {
    pool: poolCritical ? "critical" : poolPressure,
    queue: worst(
      ratioPressure(queueItems, diag.embedMaxItems),
      ratioPressure(queueBytes, diag.embedMaxBytes)
    ),
    retrieval:
      runtime.candidatesSeen != null &&
      runtime.candidatesSeen >= diag.retrievalMaxCandidates
        ? "critical"
        : runtime.candidatesSeen != null &&
            runtime.candidatesSeen / diag.retrievalMaxCandidates >= 0.8
          ? "pressure"
          : "ok",
    database: "ok", // cache is a gauge; failures surface via last_failures
  };

  const last_failures = failureRing.slice(-MAX_FAILURES);
  const health = classifyHealth(
    pressure,
    metrics.counters.resource_failures + last_failures.length
  );

  return {
    schema_version: RESOURCE_DIAGNOSTICS_SCHEMA_VERSION,
    generated_at: now.toISOString(),
    health,
    build: {
      name: "sverklo",
      version: readPackageVersion(),
      node: process.version,
    },
    budgets: {
      mode: config.mode,
      admission_enforced: config.admissionEnforced,
      max_resident_indexers: config.maxResidentIndexers,
      embed_max_items: config.embedMaxItems,
      embed_max_bytes: config.embedMaxBytes,
      retrieval_max_candidates: config.retrievalMaxCandidates,
      sqlite_cache_mb: config.sqliteCacheMb,
      diagnostic_max_resident_indexers: diag.maxResidentIndexers,
      diagnostic_embed_max_items: diag.embedMaxItems,
      diagnostic_embed_max_bytes: diag.embedMaxBytes,
      diagnostic_retrieval_max_candidates: diag.retrievalMaxCandidates,
    },
    pool: {
      resident,
      max: diag.maxResidentIndexers,
      lease_count: leases,
    },
    queue: {
      items: queueItems,
      max_items: diag.embedMaxItems,
      bytes: queueBytes,
      max_bytes: diag.embedMaxBytes,
      active_jobs: activeJobs,
    },
    retrieval: {
      max_candidates: diag.retrievalMaxCandidates,
      candidates_seen: runtime.candidatesSeen ?? null,
      candidates_retained: runtime.candidatesRetained ?? null,
    },
    database: {
      cache_mb_configured: config.sqliteCacheMb,
      cache_mb_observed: runtime.sqliteCacheMbObserved ?? null,
    },
    pressure,
    last_failures,
    metrics: {
      active_requests: metrics.active_requests,
      resource_failures: metrics.counters.resource_failures,
      queue_rejections: metrics.counters.queue_rejections,
      evictions: metrics.counters.evictions,
    },
  };
}

/** Fail-closed schema check for tests / CLI --json consumers. */
export function assertResourceDiagnosticsSchema(
  value: unknown
): asserts value is ResourceDiagnostics {
  if (!value || typeof value !== "object") {
    throw new TypeError("diagnostics must be an object");
  }
  const d = value as Record<string, unknown>;
  if (d.schema_version !== RESOURCE_DIAGNOSTICS_SCHEMA_VERSION) {
    throw new TypeError(`schema_version must be ${RESOURCE_DIAGNOSTICS_SCHEMA_VERSION}`);
  }
  for (const key of [
    "generated_at",
    "health",
    "build",
    "budgets",
    "pool",
    "queue",
    "retrieval",
    "database",
    "pressure",
    "last_failures",
    "metrics",
  ] as const) {
    if (!(key in d)) throw new TypeError(`missing field ${key}`);
  }
  if (!["healthy", "degraded", "failing"].includes(d.health as string)) {
    throw new TypeError(`invalid health ${String(d.health)}`);
  }
  const pressure = d.pressure as ResourcePressure;
  for (const domain of ["pool", "queue", "retrieval", "database"] as const) {
    if (!["ok", "pressure", "critical"].includes(pressure[domain])) {
      throw new TypeError(`invalid pressure.${domain}`);
    }
  }
  if (!Array.isArray(d.last_failures)) {
    throw new TypeError("last_failures must be an array");
  }
  // Redaction: never allow absolute home paths in the payload.
  const blob = JSON.stringify(value);
  if (blob.includes("/home/") || blob.includes("/Users/")) {
    throw new TypeError("diagnostics must not embed absolute user home paths");
  }
}

export function formatResourceDiagnosticsMarkdown(
  d: ResourceDiagnostics
): string {
  const lines: string[] = [];
  lines.push(`## Resources (${d.health})`);
  lines.push(
    `- build: ${d.build.name}@${d.build.version} · node ${d.build.node}`
  );
  lines.push(
    `- budgets: mode=${d.budgets.mode} · indexers≤${d.budgets.max_resident_indexers} · ` +
      `embed≤${d.budgets.embed_max_items}/${d.budgets.embed_max_bytes}B · ` +
      `retrieval≤${d.budgets.retrieval_max_candidates} · sqlite_cache=${d.budgets.sqlite_cache_mb}MiB`
  );
  lines.push(
    `- pool: ${d.pool.resident}/${d.pool.max} resident · leases=${d.pool.lease_count} · pressure=${d.pressure.pool}`
  );
  lines.push(
    `- queue: ${d.queue.items}/${d.queue.max_items} items · ${d.queue.bytes}/${d.queue.max_bytes}B · ` +
      `active=${d.queue.active_jobs} · pressure=${d.pressure.queue}`
  );
  lines.push(
    `- retrieval: seen=${d.retrieval.candidates_seen ?? "—"} retained=${d.retrieval.candidates_retained ?? "—"} ` +
      `max=${d.retrieval.max_candidates} · pressure=${d.pressure.retrieval}`
  );
  lines.push(
    `- database: cache_configured=${d.database.cache_mb_configured}MiB ` +
      `observed=${d.database.cache_mb_observed ?? "—"} · pressure=${d.pressure.database}`
  );
  lines.push(
    `- metrics: active_requests=${d.metrics.active_requests} · ` +
      `resource_failures=${d.metrics.resource_failures} · ` +
      `queue_rejections=${d.metrics.queue_rejections} · evictions=${d.metrics.evictions}`
  );
  if (d.last_failures.length > 0) {
    lines.push(`- last_failures:`);
    for (const f of d.last_failures.slice(-5)) {
      lines.push(
        `  - ${f.at} ${f.code}${f.operation ? ` op=${f.operation}` : ""}`
      );
    }
  }
  return lines.join("\n");
}
