/**
 * Retrieval scan budgets (sverklo-1ht.5.3).
 *
 * Threads maxCandidates, request deadline, and AbortSignal through
 * streaming retrieval. When a hard limit prevents a complete scan the
 * caller either receives RETRIEVAL_BUDGET_EXCEEDED / RESOURCE_DEADLINE /
 * INDEX_CANCELLED, or an explicit incomplete marker — never a silent
 * truncation that looks complete.
 */

import { ResourceError, type ResourceErrorCode } from "../utils/resource-errors.js";
import {
  DEFAULT_RESOURCE_DEADLINE_MS,
  type ResourceBudgetValues,
} from "../utils/resource-budget.js";
import {
  loadResourceConfig,
} from "../utils/resource-config.js";
import { log } from "../utils/logger.js";
import { recordResourceFailure } from "../telemetry/resource-diagnostics.js";

/** Explicit marker already used in formatted tool output when a scan stops early. */
export const INCOMPLETE_RETRIEVAL_MARKER = "retrieval_incomplete" as const;

export type RetrievalBudgetExceedMode = "throw" | "mark";

export interface RetrievalBudgetOptions {
  maxCandidates: number;
  /** Absolute epoch ms; defaults to now + DEFAULT_RESOURCE_DEADLINE_MS when omitted. */
  deadlineAtMs?: number;
  signal?: AbortSignal;
  /**
   * What to do when maxCandidates is hit mid-scan.
   * - throw: ResourceError RETRIEVAL_BUDGET_EXCEEDED
   * - mark: stop observing further rows; caller must surface incomplete marker
   */
  onExceed?: RetrievalBudgetExceedMode;
  operation?: string;
}

export interface RetrievalBudgetSnapshot {
  candidates_seen: number;
  max_candidates: number;
  incomplete: boolean;
  reason: ResourceErrorCode | null;
  deadline_at_ms: number;
}

export function resolveRetrievalMaxCandidates(override?: number): number {
  if (
    typeof override === "number" &&
    Number.isFinite(override) &&
    Number.isInteger(override) &&
    override > 0
  ) {
    return override;
  }
  if (loadResourceConfig().retrievalMode === "legacy") {
    // The rollback flag disables candidate admission only. Deadlines,
    // cancellation, and explicit per-request overrides remain authoritative.
    return Number.MAX_SAFE_INTEGER;
  }
  // Invalid configured limits are startup/configuration failures. Falling
  // back here silently widens the caller's resource budget and violates the
  // no-silent-fallback contract.
  return loadResourceConfig().retrievalMaxCandidates;
}

export function resolveRequestDeadlineAtMs(
  overrideDeadlineAtMs?: number,
  budgetValues?: Pick<ResourceBudgetValues, "requestDeadlineMs">
): number {
  if (typeof overrideDeadlineAtMs === "number" && Number.isFinite(overrideDeadlineAtMs)) {
    return overrideDeadlineAtMs;
  }
  const window =
    budgetValues?.requestDeadlineMs ?? DEFAULT_RESOURCE_DEADLINE_MS;
  return Date.now() + window;
}

export class RetrievalBudgetGuard {
  readonly maxCandidates: number;
  readonly deadlineAtMs: number;
  readonly onExceed: RetrievalBudgetExceedMode;
  readonly operation: string;
  readonly signal?: AbortSignal;
  private seen = 0;
  private incomplete = false;
  private reason: ResourceErrorCode | null = null;
  private stopped = false;

  constructor(options: RetrievalBudgetOptions) {
    if (
      !Number.isFinite(options.maxCandidates) ||
      !Number.isInteger(options.maxCandidates) ||
      options.maxCandidates <= 0
    ) {
      throw new RangeError(
        `maxCandidates must be a positive integer, got ${options.maxCandidates}`
      );
    }
    this.maxCandidates = options.maxCandidates;
    this.deadlineAtMs = resolveRequestDeadlineAtMs(options.deadlineAtMs);
    this.signal = options.signal;
    this.onExceed = options.onExceed ?? "throw";
    this.operation = options.operation ?? "retrieval_scan";
  }

  get snapshot(): RetrievalBudgetSnapshot {
    return {
      candidates_seen: this.seen,
      max_candidates: this.maxCandidates,
      incomplete: this.incomplete,
      reason: this.reason,
      deadline_at_ms: this.deadlineAtMs,
    };
  }

  /** True when the scan must not consider further candidates. */
  get shouldStop(): boolean {
    return this.stopped;
  }

  /**
   * Check cancel / deadline. Call at batch boundaries and before work.
   * Throws INDEX_CANCELLED or RESOURCE_DEADLINE.
   */
  checkGates(): void {
    if (this.signal?.aborted) {
      this.reason = "INDEX_CANCELLED";
      this.incomplete = true;
      this.stopped = true;
      throw new ResourceError("INDEX_CANCELLED", {
        message: "Retrieval cancelled",
        cause: this.signal.reason,
        operation: this.operation,
        details: { ...this.snapshot },
      });
    }
    if (Date.now() >= this.deadlineAtMs) {
      this.reason = "RESOURCE_DEADLINE";
      this.incomplete = true;
      this.stopped = true;
      throw new ResourceError("RESOURCE_DEADLINE", {
        message: "Retrieval exceeded request deadline",
        operation: this.operation,
        details: { ...this.snapshot },
      });
    }
  }

  /**
   * Record one candidate that will be scored. Returns false when the
   * caller must stop (mark mode at cap). Throws in throw mode when the
   * next candidate would exceed maxCandidates.
   */
  observe(): boolean {
    if (this.stopped) return false;
    this.checkGates();
    if (this.seen >= this.maxCandidates) {
      this.incomplete = true;
      this.reason = "RETRIEVAL_BUDGET_EXCEEDED";
      this.stopped = true;
      log(
        `[retrieval] budget exceeded op=${this.operation} seen=${this.seen} max=${this.maxCandidates}`
      );
      if (this.onExceed === "mark") {
        return false;
      }
      throw new ResourceError("RETRIEVAL_BUDGET_EXCEEDED", {
        message:
          "Retrieval candidate scan exceeded maxCandidates; refusing silent truncation",
        operation: this.operation,
        partialAllowed: true,
        details: { ...this.snapshot },
      });
    }
    this.seen++;
    return true;
  }

  /** Log terminal counters (budget + completeness). */
  logOutcome(): void {
    const s = this.snapshot;
    log(
      `[retrieval] done op=${this.operation} seen=${s.candidates_seen} max=${s.max_candidates} incomplete=${s.incomplete} reason=${s.reason ?? "ok"}`
    );
  }
}

/**
 * Markdown / tool-body line that makes incompleteness unmistakable.
 * Callers must append this whenever snapshot.incomplete is true and they
 * still return hits (mark mode).
 */
export function formatIncompleteRetrievalMarker(
  snapshot: RetrievalBudgetSnapshot
): string {
  const reason = snapshot.reason ?? "RETRIEVAL_BUDGET_EXCEEDED";
  return (
    `_${INCOMPLETE_RETRIEVAL_MARKER}: scan stopped early ` +
    `(candidates_seen=${snapshot.candidates_seen}, ` +
    `max_candidates=${snapshot.max_candidates}, reason=${reason}). ` +
    `Results are not a complete corpus scan — raise SVERKLO_RETRIEVAL_MAX_CANDIDATES ` +
    `or narrow scope; do not treat this as exhaustive._`
  );
}

/** Format a ResourceError for MCP tool text responses (never success-shaped). */
export function formatRetrievalResourceError(err: ResourceError): string {
  recordResourceFailure(err.code, err.operation);
  const details = err.details ?? {};
  return [
    `ERROR ${err.code}: ${err.message}`,
    err.operation ? `operation: ${err.operation}` : null,
    `partial_allowed: ${err.partialAllowed}`,
    Object.keys(details).length > 0
      ? `details: ${JSON.stringify(details)}`
      : null,
    "_Silent fallback prohibited: do not treat this as a complete result set._",
  ]
    .filter(Boolean)
    .join("\n");
}
