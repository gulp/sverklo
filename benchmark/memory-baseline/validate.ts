import {
  REQUIRED_SCENARIOS,
  type BaselineReport,
  type ScenarioResult,
} from "./types.ts";

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function requireSampleFields(
  prefix: string,
  sample: unknown,
  missing: string[]
): void {
  if (!sample || typeof sample !== "object") {
    missing.push(prefix);
    return;
  }
  const s = sample as Record<string, unknown>;
  for (const key of [
    "rss_bytes",
    "heap_used_bytes",
    "heap_total_bytes",
    "external_bytes",
    "array_buffers_bytes",
    "fd_count",
    "sampled_at_ms",
  ]) {
    if (!isFiniteNumber(s[key])) missing.push(`${prefix}.${key}`);
  }
}

function validateScenario(s: ScenarioResult, missing: string[], errors: string[]): void {
  if (!s.name) missing.push("scenario.name");
  if (typeof s.ok !== "boolean") missing.push(`scenarios[${s.name}].ok`);
  if (!isFiniteNumber(s.duration_ms)) missing.push(`scenarios[${s.name}].duration_ms`);
  if (!s.memory) {
    missing.push(`scenarios[${s.name}].memory`);
  } else {
    requireSampleFields(`scenarios[${s.name}].memory.before`, s.memory.before, missing);
    requireSampleFields(`scenarios[${s.name}].memory.after`, s.memory.after, missing);
    for (const key of [
      "peak_rss_bytes",
      "peak_heap_used_bytes",
      "delta_rss_bytes",
      "delta_heap_used_bytes",
    ] as const) {
      if (!isFiniteNumber(s.memory[key])) {
        missing.push(`scenarios[${s.name}].memory.${key}`);
      }
    }
  }
  if (s.latency !== null && s.latency !== undefined) {
    for (const key of ["p50_ms", "p95_ms", "mean_ms", "n"] as const) {
      if (!isFiniteNumber(s.latency[key])) {
        missing.push(`scenarios[${s.name}].latency.${key}`);
      }
    }
    if (!Array.isArray(s.latency.samples_ms)) {
      missing.push(`scenarios[${s.name}].latency.samples_ms`);
    }
  }
  if (!s.phase_timings_ms || typeof s.phase_timings_ms !== "object") {
    missing.push(`scenarios[${s.name}].phase_timings_ms`);
  }
  if (s.error !== null && typeof s.error !== "string") {
    errors.push(`scenarios[${s.name}].error must be string|null`);
  }
  if (!s.ok && !s.error) {
    errors.push(`scenarios[${s.name}] failed without error string`);
  }
}

/**
 * Fail-closed validation: missing measurements are errors, not warnings.
 * Returns a mutated copy of the report with validation filled in.
 */
export function validateReport(report: BaselineReport): BaselineReport {
  const missing: string[] = [];
  const errors: string[] = [];

  if (report.schema_version !== 1) errors.push("schema_version must be 1");
  if (report.kind !== "sverklo-memory-baseline") {
    errors.push("kind must be sverklo-memory-baseline");
  }

  const env = report.environment;
  if (!env) {
    missing.push("environment");
  } else {
    for (const key of [
      "node_version",
      "platform",
      "arch",
      "cpu_model",
      "embedding_provider",
      "embedding_model",
      "fixture_sha256",
      "sverklo_version",
      "started_at",
      "finished_at",
      "harness_version",
    ] as const) {
      if (typeof env[key] !== "string" || env[key].length === 0) {
        missing.push(`environment.${key}`);
      }
    }
    if (!isFiniteNumber(env.cpu_count)) missing.push("environment.cpu_count");
    if (!isFiniteNumber(env.concurrency)) missing.push("environment.concurrency");
    if (!isFiniteNumber(env.embedding_dimensions)) {
      missing.push("environment.embedding_dimensions");
    }
    if (!env.budgets) {
      missing.push("environment.budgets");
    } else {
      if (typeof env.budgets.mode !== "string" || !env.budgets.mode) {
        missing.push("environment.budgets.mode");
      }
      if (env.budgets.source !== "env" && env.budgets.source !== "legacy_unbounded") {
        errors.push("environment.budgets.source invalid");
      }
    }
    if (typeof env.fixture_sha256 === "string" && !/^[a-f0-9]{64}$/.test(env.fixture_sha256)) {
      errors.push("environment.fixture_sha256 must be sha256 hex");
    }
  }

  if (!Array.isArray(report.scenarios)) {
    missing.push("scenarios");
  } else {
    const names = new Set(report.scenarios.map((s) => s.name));
    for (const required of REQUIRED_SCENARIOS) {
      if (!names.has(required)) missing.push(`scenarios.${required}`);
    }
    for (const s of report.scenarios) validateScenario(s, missing, errors);
  }

  const complete = missing.length === 0 && errors.length === 0;
  return {
    ...report,
    validation: { complete, missing_fields: missing, errors },
  };
}

/** True when two reports are comparable baselines (same fixture + env shape). */
export function reportsComparable(a: BaselineReport, b: BaselineReport): string[] {
  const diffs: string[] = [];
  const keys: Array<keyof BaselineReport["environment"]> = [
    "node_version",
    "platform",
    "arch",
    "cpu_model",
    "cpu_count",
    "embedding_provider",
    "embedding_model",
    "embedding_dimensions",
    "concurrency",
    "fixture_sha256",
    "sverklo_version",
    "harness_version",
  ];
  for (const key of keys) {
    if (a.environment[key] !== b.environment[key]) {
      diffs.push(`environment.${key}: ${String(a.environment[key])} != ${String(b.environment[key])}`);
    }
  }
  const aNames = a.scenarios.map((s) => s.name).sort().join(",");
  const bNames = b.scenarios.map((s) => s.name).sort().join(",");
  if (aNames !== bNames) diffs.push(`scenario set differs: ${aNames} vs ${bNames}`);
  return diffs;
}
