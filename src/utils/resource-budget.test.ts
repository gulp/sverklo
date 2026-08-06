import { describe, expect, it } from "vitest";
import { ResourceError } from "./resource-errors.js";
import { ResourceBudget } from "./resource-budget.js";

const config = {
  mode: "bounded" as const,
  maxResidentIndexers: 1,
  sqliteCacheMb: 16,
  embedMaxItems: 2,
  embedMaxBytes: 100,
  retrievalMaxCandidates: 3,
  allowUnbounded: false,
};

describe("ResourceBudget", () => {
  it("uses deadline, pool, queue, then retrieval precedence", () => {
    const budget = new ResourceBudget(config, 1000);
    budget.acquireLease("repo-a");

    expect(budget.admit({ deadlineAt: Date.now() - 1, residentIndexers: 1 }).code)
      .toBe("RESOURCE_DEADLINE");
    expect(budget.admit({ residentIndexers: 1 }).code).toBe("POOL_CAPACITY");
    expect(budget.admit({ queueItems: 3 }).code).toBe("EMBED_QUEUE_FULL");
    expect(budget.admit({ retrievalCandidates: 4 }).code).toBe("RETRIEVAL_BUDGET_EXCEEDED");
  });

  it("enforces item and byte limits without partial reservation", () => {
    const budget = new ResourceBudget(config);
    budget.reserveEmbedding(1, 60);
    expect(() => budget.reserveEmbedding(2, 1)).toThrowError(ResourceError);
    expect(budget.snapshot()).toMatchObject({ queueItems: 1, queueBytes: 60 });
    expect(() => budget.reserveEmbedding(1, 41)).toThrowError(ResourceError);
    budget.releaseEmbedding(1, 60);
    expect(budget.snapshot()).toMatchObject({ queueItems: 0, queueBytes: 0 });
  });

  it("makes lease ownership transfer atomic and idempotent", () => {
    const budget = new ResourceBudget(config);
    budget.acquireLease("a");
    budget.acquireLease("a");
    budget.transferLease("a", "b");
    budget.transferLease("b", "b");
    expect(budget.snapshot()).toMatchObject({ residentIndexers: 1, leaseOwners: 1 });
    expect(() => budget.transferLease("missing", "c")).toThrowError(ResourceError);
  });

  it("maps cancellation and deadline to stable resource errors", () => {
    const budget = new ResourceBudget(config);
    const controller = new AbortController();
    controller.abort();
    try {
      budget.assertNotCancelled(controller.signal);
      throw new Error("expected cancellation");
    } catch (error) {
      expect(error).toMatchObject({ code: "INDEX_CANCELLED" });
    }
    try {
      budget.assertDeadline(Date.now() - 1);
      throw new Error("expected deadline");
    } catch (error) {
      expect(error).toMatchObject({ code: "RESOURCE_DEADLINE" });
    }
  });

  it("rejects invalid budget values instead of silently coercing them", () => {
    expect(() => new ResourceBudget({ ...config, embedMaxBytes: 0 })).toThrow(/embedMaxBytes/);
    expect(() => new ResourceBudget(config, Number.NaN)).toThrow(/requestDeadlineMs/);
  });
});
