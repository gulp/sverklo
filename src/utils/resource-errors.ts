/**
 * Stable resource-error catalog and retry contract (sverklo-1ht.1.3).
 *
 * Spec: docs/plans/memory-bounded-runtime.md § Error handling, retries,
 * and no silent fallback.
 *
 * This module defines caller-visible codes and retry *policy*. Enforcement
 * in the pool/scheduler/retrieval paths lands in later beads.
 */

import { RESOURCE_CONFIG_ERROR_CODE } from "./resource-config.js";

/** Canonical resource / runtime failure codes. */
export const RESOURCE_ERROR_CODES = [
  "POOL_CAPACITY",
  "INDEXER_CLOSING",
  "EMBED_QUEUE_FULL",
  "RETRIEVAL_BUDGET_EXCEEDED",
  "RESOURCE_DEADLINE",
  "INDEX_CANCELLED",
  "INDEX_TRANSACTION_FAILED",
  "INDEXER_CLOSE_FAILED",
  RESOURCE_CONFIG_ERROR_CODE,
] as const;

export type ResourceErrorCode = (typeof RESOURCE_ERROR_CODES)[number];

export type ResourceErrorKind =
  | "capacity"
  | "lifecycle"
  | "budget"
  | "deadline"
  | "cancellation"
  | "transaction"
  | "config";

export interface ResourceErrorAttemptMeta {
  /** 1-based attempt index that produced this error. */
  attempt: number;
  /** Maximum attempts allowed for this error class (including the first try). */
  maxAttempts: number;
  /** Milliseconds waited before this attempt, if any. */
  backoffMs?: number;
}

export interface ResourceErrorOptions {
  message?: string;
  cause?: unknown;
  repoKey?: string;
  operation?: string;
  attempt?: ResourceErrorAttemptMeta;
  details?: Record<string, unknown>;
  /** When true, response may include an explicit partial marker (never silent). */
  partialAllowed?: boolean;
}

const KIND_BY_CODE: Record<ResourceErrorCode, ResourceErrorKind> = {
  POOL_CAPACITY: "capacity",
  INDEXER_CLOSING: "lifecycle",
  EMBED_QUEUE_FULL: "budget",
  RETRIEVAL_BUDGET_EXCEEDED: "budget",
  RESOURCE_DEADLINE: "deadline",
  INDEX_CANCELLED: "cancellation",
  INDEX_TRANSACTION_FAILED: "transaction",
  INDEXER_CLOSE_FAILED: "lifecycle",
  RESOURCE_CONFIG_INVALID: "config",
};

const DEFAULT_MESSAGE: Record<ResourceErrorCode, string> = {
  POOL_CAPACITY: "No eligible indexer could be admitted before the deadline",
  INDEXER_CLOSING: "Indexer is closing or being evicted; retry once with a fresh lease",
  EMBED_QUEUE_FULL: "Embedding queue item or byte limit exceeded",
  RETRIEVAL_BUDGET_EXCEEDED:
    "Retrieval candidate scan exceeded the configured budget",
  RESOURCE_DEADLINE: "Operation exceeded its resource deadline",
  INDEX_CANCELLED: "Indexing was cancelled by the caller",
  INDEX_TRANSACTION_FAILED:
    "Index transaction failed; prior durable state retained when possible",
  INDEXER_CLOSE_FAILED: "Indexer cleanup failed; entry is quarantined",
  RESOURCE_CONFIG_INVALID: "Resource configuration is invalid",
};

/**
 * Actions that must never happen silently when a budget or resource error
 * prevents the requested operation.
 */
export const SILENT_FALLBACK_PROHIBITIONS = [
  "switch_repository",
  "drop_graph_edges",
  "lower_topk_or_detail",
  "switch_embedding_provider",
  "skip_files_or_chunks",
  "return_partial_as_complete",
] as const;

export type SilentFallbackProhibition = (typeof SILENT_FALLBACK_PROHIBITIONS)[number];

/** SQLite busy backoff before any externally visible mutation (ms). */
export const SQLITE_BUSY_BACKOFF_MS = [25, 50, 100] as const;
export const SQLITE_BUSY_MAX_ATTEMPTS = 3;
/** INDEXER_CLOSING: one automatic retry (2 attempts total). */
export const INDEXER_CLOSING_MAX_ATTEMPTS = 2;

export class ResourceError extends Error {
  readonly code: ResourceErrorCode;
  readonly kind: ResourceErrorKind;
  readonly repoKey?: string;
  readonly operation?: string;
  readonly attempt?: ResourceErrorAttemptMeta;
  readonly details: Record<string, unknown>;
  readonly partialAllowed: boolean;

  constructor(code: ResourceErrorCode, options: ResourceErrorOptions = {}) {
    super(options.message ?? DEFAULT_MESSAGE[code], {
      cause: options.cause,
    });
    this.name = "ResourceError";
    this.code = code;
    this.kind = KIND_BY_CODE[code];
    this.repoKey = options.repoKey;
    this.operation = options.operation;
    this.attempt = options.attempt;
    this.details = options.details ?? {};
    this.partialAllowed = options.partialAllowed ?? false;
  }
}

export function isResourceErrorCode(value: string): value is ResourceErrorCode {
  return (RESOURCE_ERROR_CODES as readonly string[]).includes(value);
}

export function isResourceError(err: unknown): err is ResourceError {
  return err instanceof ResourceError;
}

/**
 * Whether the runtime may automatically retry this failure.
 * Cancellation and shutdown are never retried.
 */
export function isAutomaticallyRetryable(code: ResourceErrorCode): boolean {
  return code === "INDEXER_CLOSING";
}

/**
 * INDEXER_CLOSING may be retried once (attempt 1 failed → attempt 2 allowed).
 * `failedAttempt` is the attempt that just failed (1-based).
 */
export function shouldRetryIndexerClosing(failedAttempt: number): boolean {
  return failedAttempt >= 1 && failedAttempt < INDEXER_CLOSING_MAX_ATTEMPTS;
}

/**
 * Delay before the next SQLite busy retry after `failedAttempt` (1-based).
 * Returns null when the budget is exhausted (max 3 attempts).
 */
export function nextSqliteBusyDelayMs(failedAttempt: number): number | null {
  if (failedAttempt < 1 || failedAttempt >= SQLITE_BUSY_MAX_ATTEMPTS) return null;
  return SQLITE_BUSY_BACKOFF_MS[failedAttempt - 1] ?? null;
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string; errcode?: number };
  if (e.code === "ERR_SQLITE_BUSY" || e.code === "SQLITE_BUSY") return true;
  if (typeof e.errcode === "number" && e.errcode === 5) return true;
  if (typeof e.message === "string" && /database is locked|SQLITE_BUSY/i.test(e.message)) {
    return true;
  }
  return false;
}

/**
 * Codes that must never be auto-retried (amplify pressure / hide cancellation).
 * Inverse of {@link isAutomaticallyRetryable} for catalog codes. SQLite busy
 * retries are separate ({@link nextSqliteBusyDelayMs}) and are not catalog codes.
 */
export function mustNotAutoRetry(code: ResourceErrorCode): boolean {
  return !isAutomaticallyRetryable(code);
}

/** Caller-visible MCP / tool error payload — never success-shaped. */
export interface ResourceErrorPayload {
  ok: false;
  error: {
    code: ResourceErrorCode;
    kind: ResourceErrorKind;
    message: string;
    repo_key?: string;
    operation?: string;
    attempt?: ResourceErrorAttemptMeta;
    details?: Record<string, unknown>;
    partial_allowed: boolean;
    silent_fallback_prohibited: readonly SilentFallbackProhibition[];
  };
}

export function toResourceErrorPayload(err: ResourceError): ResourceErrorPayload {
  return {
    ok: false,
    error: {
      code: err.code,
      kind: err.kind,
      message: err.message,
      repo_key: err.repoKey,
      operation: err.operation,
      attempt: err.attempt,
      details: Object.keys(err.details).length > 0 ? err.details : undefined,
      partial_allowed: err.partialAllowed,
      silent_fallback_prohibited: SILENT_FALLBACK_PROHIBITIONS,
    },
  };
}

/** Human-readable one-liner for logs / stderr diagnostics. */
export function formatResourceErrorDiagnostic(err: ResourceError): string {
  const parts = [`${err.code}`, err.message];
  if (err.operation) parts.push(`op=${err.operation}`);
  if (err.repoKey) parts.push(`repo=${err.repoKey}`);
  if (err.attempt) {
    parts.push(`attempt=${err.attempt.attempt}/${err.attempt.maxAttempts}`);
    if (err.attempt.backoffMs !== undefined) {
      parts.push(`backoff_ms=${err.attempt.backoffMs}`);
    }
  }
  return parts.join(" | ");
}

/**
 * Assert a tool/handler outcome is not a silent success after a resource failure.
 * Throws if `outcome` looks success-shaped while an error was observed.
 *
 * Uses a dedicated Error (not a catalog ResourceError code) so invariant
 * violations are not confused with legitimate INDEX_* failures.
 */
export function assertNoSilentFallback(
  resourceFailure: ResourceError | null,
  outcome: { ok?: boolean; error?: unknown } | null | undefined
): void {
  if (!resourceFailure) return;
  if (outcome && outcome.ok === true && outcome.error === undefined) {
    const err = new Error(
      `Invariant violated: resource failure ${resourceFailure.code} produced a success-shaped response (silent fallback)`
    );
    err.name = "SilentFallbackInvariantError";
    (err as Error & { cause?: unknown }).cause = resourceFailure;
    throw err;
  }
}
