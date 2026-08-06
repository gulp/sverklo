/**
 * Observe-mode baseline comparison (sverklo-1ht.9.1).
 *
 * Compares an observe-mode harness report against an R0 / prior baseline and
 * emits a go/no-go decision. Never silently accepts incomplete reports.
 */

import type { BaselineReport, ScenarioResult } from "./types.ts";
import { reportsComparable, validateReport } from "./validate.ts";
import { isEnvironmentalSkip } from "./criteria.ts";

export type GoNoGo = "go" | "no-go";

export interface ObserveCompareScenarioDelta {
  name: string;
  observe_ok: boolean;
  baseline_ok: boolean;
  rss_delta_bytes: number | null;
  heap_delta_bytes: number | null;
  latency_p95_delta_ms: number | null;
}

export interface ObserveCompareReport {
  decision: GoNoGo;
  reasons: string[];
  baseline_mode: string | null;
  observe_mode: string | null;
  comparable: boolean;
  comparison_diffs: string[];
  scenarios: ObserveCompareScenarioDelta[];
  generated_at: string;
}

function scenarioMap(report: BaselineReport): Map<string, ScenarioResult> {
  return new Map(report.scenarios.map((s) => [s.name, s]));
}

/**
 * Produce a go/no-go report. Fail closed when either report is incomplete or
 * environments are not comparable.
 */
export function compareObserveToBaseline(
  observe: BaselineReport,
  baseline: BaselineReport,
  opts: { now?: () => string } = {},
): ObserveCompareReport {
  const reasons: string[] = [];
  const observeValidated = validateReport(observe);
  const baselineValidated = validateReport(baseline);

  if (!observeValidated.validation.complete) {
    reasons.push(
      `observe report incomplete: ${[
        ...observeValidated.validation.missing_fields,
        ...observeValidated.validation.errors,
      ].join("; ")}`,
    );
  }
  if (!baselineValidated.validation.complete) {
    reasons.push(
      `baseline report incomplete: ${[
        ...baselineValidated.validation.missing_fields,
        ...baselineValidated.validation.errors,
      ].join("; ")}`,
    );
  }

  const comparison_diffs = reportsComparable(observeValidated, baselineValidated);
  const comparable = comparison_diffs.length === 0;
  if (!comparable) {
    reasons.push(`reports not comparable: ${comparison_diffs.join("; ")}`);
  }

  const observeMode = observeValidated.environment.budgets?.mode ?? null;
  const baselineMode = baselineValidated.environment.budgets?.mode ?? null;

  const baseScenarios = scenarioMap(baselineValidated);
  const deltas: ObserveCompareScenarioDelta[] = [];

  for (const obs of observeValidated.scenarios) {
    if (isEnvironmentalSkip(obs)) continue;
    const base = baseScenarios.get(obs.name);
    if (!base || isEnvironmentalSkip(base)) {
      reasons.push(`missing baseline scenario: ${obs.name}`);
      deltas.push({
        name: obs.name,
        observe_ok: obs.ok,
        baseline_ok: false,
        rss_delta_bytes: null,
        heap_delta_bytes: null,
        latency_p95_delta_ms: null,
      });
      continue;
    }
    if (!obs.ok || !base.ok) {
      reasons.push(
        `scenario failed: ${obs.name} (observe_ok=${obs.ok}, baseline_ok=${base.ok})`,
      );
    }
    const latO = obs.latency?.p95_ms;
    const latB = base.latency?.p95_ms;
    deltas.push({
      name: obs.name,
      observe_ok: obs.ok,
      baseline_ok: base.ok,
      rss_delta_bytes: obs.memory.peak_rss_bytes - base.memory.peak_rss_bytes,
      heap_delta_bytes:
        obs.memory.peak_heap_used_bytes - base.memory.peak_heap_used_bytes,
      latency_p95_delta_ms:
        typeof latO === "number" && typeof latB === "number" ? latO - latB : null,
    });
  }

  if (deltas.length === 0 && reasons.length === 0) {
    reasons.push("no comparable scenarios with measurements");
  }

  const decision: GoNoGo =
    reasons.length === 0 &&
    comparable &&
    observeValidated.validation.complete &&
    baselineValidated.validation.complete
      ? "go"
      : "no-go";

  return {
    decision,
    reasons,
    baseline_mode: baselineMode,
    observe_mode: observeMode,
    comparable,
    comparison_diffs,
    scenarios: deltas,
    generated_at: (opts.now ?? (() => new Date().toISOString()))(),
  };
}
