/** Pure acceptance predicates for memory-baseline scenarios. */

/** True when mutation coverage meets the scenario target (fail closed). */
export function mutationTargetMet(mutated: number, target: number): boolean {
  return (
    Number.isFinite(mutated) &&
    Number.isFinite(target) &&
    target > 0 &&
    mutated >= target
  );
}

/** True only when a finite measured value is within its upper bound. */
export function thresholdMet(value: number, target: number): boolean {
  return Number.isFinite(value) && Number.isFinite(target) && target >= 0 && value <= target;
}

/** An unsupported measurement is acceptable only with an explicit skip marker. */
export function isEnvironmentalSkip(scenario: {
  ok: boolean;
  details: Record<string, unknown>;
  error: string | null;
}): boolean {
  return scenario.ok === false &&
    scenario.details.environmental_skip === true &&
    typeof scenario.error === "string" &&
    scenario.error.startsWith("ENVIRONMENTAL_SKIP:");
}
