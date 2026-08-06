import { describe, it, expect, vi, afterEach } from "vitest";
import {
  RetrievalBudgetGuard,
  formatIncompleteRetrievalMarker,
  formatRetrievalResourceError,
  INCOMPLETE_RETRIEVAL_MARKER,
  resolveRetrievalMaxCandidates,
} from "./retrieval-budget.js";
import { ResourceError, assertNoSilentFallback } from "../utils/resource-errors.js";
import { resetResourceConfigCache } from "../utils/resource-config.js";

describe("RetrievalBudgetGuard (sverklo-1ht.5.3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetResourceConfigCache();
  });

  it("allows exactly maxCandidates observations then marks incomplete", () => {
    const g = new RetrievalBudgetGuard({
      maxCandidates: 3,
      onExceed: "mark",
      deadlineAtMs: Date.now() + 60_000,
    });
    expect(g.observe()).toBe(true);
    expect(g.observe()).toBe(true);
    expect(g.observe()).toBe(true);
    expect(g.observe()).toBe(false);
    expect(g.snapshot).toMatchObject({
      candidates_seen: 3,
      max_candidates: 3,
      incomplete: true,
      reason: "RETRIEVAL_BUDGET_EXCEEDED",
    });
    expect(formatIncompleteRetrievalMarker(g.snapshot)).toContain(
      INCOMPLETE_RETRIEVAL_MARKER
    );
  });

  it("throws RETRIEVAL_BUDGET_EXCEEDED in throw mode without lowering topK", () => {
    const g = new RetrievalBudgetGuard({
      maxCandidates: 1,
      onExceed: "throw",
      deadlineAtMs: Date.now() + 60_000,
    });
    expect(g.observe()).toBe(true);
    let caught: ResourceError | undefined;
    try {
      g.observe();
    } catch (err) {
      caught = err as ResourceError;
    }
    expect(caught).toBeInstanceOf(ResourceError);
    expect(caught!.code).toBe("RETRIEVAL_BUDGET_EXCEEDED");
    expect(caught!.partialAllowed).toBe(true);
    const formatted = formatRetrievalResourceError(caught!);
    expect(formatted).toMatch(/^ERROR RETRIEVAL_BUDGET_EXCEEDED/);
    expect(formatted).toContain("Silent fallback prohibited");
    assertNoSilentFallback(caught!, { ok: false, error: caught!.code });
    expect(() => assertNoSilentFallback(caught!, { ok: true })).toThrow(
      /SilentFallbackInvariantError|silent fallback/i
    );
  });

  it("throws INDEX_CANCELLED when AbortSignal aborts", () => {
    const ac = new AbortController();
    const g = new RetrievalBudgetGuard({
      maxCandidates: 10,
      signal: ac.signal,
      deadlineAtMs: Date.now() + 60_000,
    });
    expect(g.observe()).toBe(true);
    ac.abort();
    expect(() => g.observe()).toThrow(/INDEX_CANCELLED|cancelled/i);
  });

  it("throws RESOURCE_DEADLINE when past deadline", () => {
    vi.useFakeTimers();
    const g = new RetrievalBudgetGuard({
      maxCandidates: 10,
      deadlineAtMs: Date.now() + 100,
    });
    expect(g.observe()).toBe(true);
    vi.advanceTimersByTime(200);
    expect(() => g.checkGates()).toThrow(/RESOURCE_DEADLINE|deadline/i);
  });

  it("resolveRetrievalMaxCandidates prefers explicit override", () => {
    expect(resolveRetrievalMaxCandidates(42)).toBe(42);
    expect(resolveRetrievalMaxCandidates(0)).toBeGreaterThan(0);
  });

  it("rejects invalid maxCandidates", () => {
    expect(() => new RetrievalBudgetGuard({ maxCandidates: 0 })).toThrow(RangeError);
  });

  it("does not silently replace an invalid configured limit with the default", () => {
    vi.stubEnv("SVERKLO_RETRIEVAL_MAX_CANDIDATES", "not-a-number");
    resetResourceConfigCache();
    expect(() => resolveRetrievalMaxCandidates()).toThrow(/RESOURCE_CONFIG_INVALID/);
  });

  it("honors the explicit legacy rollback without changing bounded default", () => {
    vi.stubEnv("SVERKLO_RETRIEVAL_MODE", "legacy");
    resetResourceConfigCache();
    expect(resolveRetrievalMaxCandidates()).toBe(Number.MAX_SAFE_INTEGER);
    expect(resolveRetrievalMaxCandidates(42)).toBe(42);
    vi.stubEnv("SVERKLO_RETRIEVAL_MODE", "bounded");
    resetResourceConfigCache();
    expect(resolveRetrievalMaxCandidates()).toBe(10_000);
  });
});
