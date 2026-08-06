import { describe, it, expect } from "vitest";
import {
  INDEXER_CLOSING_MAX_ATTEMPTS,
  RESOURCE_ERROR_CODES,
  ResourceError,
  SILENT_FALLBACK_PROHIBITIONS,
  SQLITE_BUSY_BACKOFF_MS,
  SQLITE_BUSY_MAX_ATTEMPTS,
  assertNoSilentFallback,
  formatResourceErrorDiagnostic,
  isAutomaticallyRetryable,
  isResourceError,
  isResourceErrorCode,
  isSqliteBusyError,
  mustNotAutoRetry,
  nextSqliteBusyDelayMs,
  shouldRetryIndexerClosing,
  toResourceErrorPayload,
} from "./resource-errors.js";

describe("resource error catalog", () => {
  it("includes every plan code plus config invalid", () => {
    for (const code of [
      "POOL_CAPACITY",
      "INDEXER_CLOSING",
      "EMBED_QUEUE_FULL",
      "RETRIEVAL_BUDGET_EXCEEDED",
      "RESOURCE_DEADLINE",
      "INDEX_CANCELLED",
      "INDEX_TRANSACTION_FAILED",
      "INDEXER_CLOSE_FAILED",
      "RESOURCE_CONFIG_INVALID",
    ]) {
      expect(isResourceErrorCode(code)).toBe(true);
    }
    expect(RESOURCE_ERROR_CODES).toHaveLength(9);
  });

  it("constructs caller-visible ResourceError with attempt metadata", () => {
    const err = new ResourceError("POOL_CAPACITY", {
      repoKey: "demo",
      operation: "search",
      attempt: { attempt: 1, maxAttempts: 1 },
      details: { resident: 2 },
    });
    expect(isResourceError(err)).toBe(true);
    expect(err.code).toBe("POOL_CAPACITY");
    expect(err.kind).toBe("capacity");
    expect(err.repoKey).toBe("demo");
    const payload = toResourceErrorPayload(err);
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("POOL_CAPACITY");
    expect(payload.error.silent_fallback_prohibited).toEqual([
      ...SILENT_FALLBACK_PROHIBITIONS,
    ]);
    expect(payload.error.details).toEqual({ resident: 2 });
    expect(formatResourceErrorDiagnostic(err)).toContain("POOL_CAPACITY");
    expect(formatResourceErrorDiagnostic(err)).toContain("attempt=1/1");
  });
});

describe("retry contract", () => {
  it("only INDEXER_CLOSING is automatically retryable among resource codes", () => {
    for (const code of RESOURCE_ERROR_CODES) {
      if (code === "INDEXER_CLOSING") {
        expect(isAutomaticallyRetryable(code)).toBe(true);
        expect(mustNotAutoRetry(code)).toBe(false);
      } else {
        expect(isAutomaticallyRetryable(code)).toBe(false);
        expect(mustNotAutoRetry(code)).toBe(true);
      }
    }
  });

  it("allows exactly one INDEXER_CLOSING retry", () => {
    expect(INDEXER_CLOSING_MAX_ATTEMPTS).toBe(2);
    expect(shouldRetryIndexerClosing(1)).toBe(true);
    expect(shouldRetryIndexerClosing(2)).toBe(false);
    expect(shouldRetryIndexerClosing(0)).toBe(false);
  });

  it("SQLite busy backoff is 25/50/100 ms for three attempts", () => {
    expect(SQLITE_BUSY_MAX_ATTEMPTS).toBe(3);
    expect([...SQLITE_BUSY_BACKOFF_MS]).toEqual([25, 50, 100]);
    expect(nextSqliteBusyDelayMs(1)).toBe(25);
    expect(nextSqliteBusyDelayMs(2)).toBe(50);
    expect(nextSqliteBusyDelayMs(3)).toBeNull();
    expect(nextSqliteBusyDelayMs(0)).toBeNull();
  });

  it("detects SQLITE_BUSY shapes", () => {
    expect(isSqliteBusyError({ code: "SQLITE_BUSY" })).toBe(true);
    expect(isSqliteBusyError({ code: "ERR_SQLITE_BUSY" })).toBe(true);
    expect(isSqliteBusyError({ errcode: 5 })).toBe(true);
    expect(isSqliteBusyError({ message: "database is locked" })).toBe(true);
    expect(isSqliteBusyError({ message: "no such table" })).toBe(false);
    expect(isSqliteBusyError(null)).toBe(false);
  });

  it("never auto-retries cancellation, deadline, or queue-full", () => {
    for (const code of [
      "INDEX_CANCELLED",
      "RESOURCE_DEADLINE",
      "EMBED_QUEUE_FULL",
      "RETRIEVAL_BUDGET_EXCEEDED",
    ] as const) {
      expect(mustNotAutoRetry(code)).toBe(true);
      expect(isAutomaticallyRetryable(code)).toBe(false);
    }
  });
});

describe("no silent fallback", () => {
  it("lists every prohibited silent action from the plan", () => {
    expect(SILENT_FALLBACK_PROHIBITIONS).toEqual([
      "switch_repository",
      "drop_graph_edges",
      "lower_topk_or_detail",
      "switch_embedding_provider",
      "skip_files_or_chunks",
      "return_partial_as_complete",
    ]);
  });

  it("rejects success-shaped outcomes after a resource failure", () => {
    const failure = new ResourceError("RETRIEVAL_BUDGET_EXCEEDED");
    expect(() => assertNoSilentFallback(failure, { ok: true })).toThrow(
      /SilentFallbackInvariantError|silent fallback/
    );
    try {
      assertNoSilentFallback(failure, { ok: true });
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("SilentFallbackInvariantError");
      expect(isResourceError(err)).toBe(false);
    }
    expect(() => assertNoSilentFallback(failure, { ok: false, error: failure })).not.toThrow();
    expect(() => assertNoSilentFallback(null, { ok: true })).not.toThrow();
  });

  it("payload is never success-shaped", () => {
    const payload = toResourceErrorPayload(new ResourceError("RESOURCE_DEADLINE"));
    expect(payload.ok).toBe(false);
    expect("results" in payload).toBe(false);
  });
});
