import { describe, it, expect } from "vitest";
import {
  formatIndexInProgress,
  looksLikeFailedColdIndex,
  waitForIndexReady,
  DEFAULT_INDEX_WAIT_MS,
  parseIndexWaitTimeout,
} from "./index-wait.js";
import type { Indexer } from "../indexer/indexer.js";
import type { IndexStatus } from "../types/index.js";

function fakeIndexer(status: Partial<IndexStatus>): Indexer {
  return {
    getStatus: () =>
      ({
        projectName: "demo",
        rootPath: "/tmp/demo",
        fileCount: 0,
        chunkCount: 0,
        languages: [] as string[],
        lastIndexedAt: null,
        indexing: false,
        embeddings: {
          chunksEmbedded: 0,
          coveragePct: 0,
          dimensionsObserved: null,
          dimensionsConfigured: null,
          provider: null,
        },
        branch: null,
        ...status,
      }) satisfies IndexStatus,
  } as unknown as Indexer;
}

describe("waitForIndexReady", () => {
  it("defaults the bound to 5s", () => {
    expect(DEFAULT_INDEX_WAIT_MS).toBe(5_000);
  });

  it("returns ready when wait resolves before the timeout", async () => {
    const indexer = fakeIndexer({
      indexing: false,
      fileCount: 10,
      chunkCount: 10,
      lastIndexedAt: Date.now(),
    });
    const outcome = await waitForIndexReady(
      indexer,
      async () => undefined,
      {
        timeoutMs: 50,
        delay: async () => {
          await new Promise((r) => setTimeout(r, 200));
        },
      },
    );
    expect(outcome.kind).toBe("ready");
  });

  it("returns failed when wait resolves into an empty never-indexed status", async () => {
    const indexer = fakeIndexer({
      indexing: false,
      fileCount: 0,
      chunkCount: 0,
      lastIndexedAt: null,
    });
    const outcome = await waitForIndexReady(indexer, async () => undefined, {
      timeoutMs: 50,
      delay: async (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    expect(outcome.kind).toBe("failed");
  });

  it("returns in_progress when still indexing after the bound", async () => {
    const indexer = fakeIndexer({
      indexing: true,
      progress: { done: 3, total: 10 },
      fileCount: 3,
    });
    const outcome = await waitForIndexReady(
      indexer,
      () => new Promise(() => {}), // never resolves
      {
        timeoutMs: 20,
        delay: async (ms) => {
          await new Promise((r) => setTimeout(r, ms));
        },
      },
    );
    expect(outcome.kind).toBe("in_progress");
    if (outcome.kind === "in_progress") {
      expect(outcome.timeoutMs).toBe(20);
      expect(outcome.status.progress).toEqual({ done: 3, total: 10 });
    }
  });

  it("returns in_progress when wait is still pending after timeout even if indexing flag is false", async () => {
    const indexer = fakeIndexer({ indexing: false, lastIndexedAt: null });
    const outcome = await waitForIndexReady(
      indexer,
      () => new Promise(() => {}),
      {
        timeoutMs: 15,
        delay: async (ms) => new Promise((r) => setTimeout(r, ms)),
      },
    );
    expect(outcome.kind).toBe("in_progress");
  });

  it("returns failed when wait rejects", async () => {
    const indexer = fakeIndexer({ indexing: false });
    const outcome = await waitForIndexReady(
      indexer,
      async () => {
        throw new Error("boom");
      },
      { timeoutMs: 50, delay: async (ms) => new Promise((r) => setTimeout(r, ms)) },
    );
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(String(outcome.error)).toContain("boom");
    }
  });

  it("formats an in-progress payload that is not an error tone", () => {
    const text = formatIndexInProgress({
      elapsedMs: 1200,
      timeoutMs: 5000,
      status: fakeIndexer({
        indexing: true,
        progress: { done: 4, total: 20 },
        projectName: "demo",
      }).getStatus(),
    });
    expect(text).toContain("INDEXING_IN_PROGRESS");
    expect(text).toContain("4/20");
    expect(text).toContain("not a failure");
    expect(text).not.toMatch(/\bERROR\b/);
  });

  it("detects failed cold-index shape", () => {
    expect(
      looksLikeFailedColdIndex(
        fakeIndexer({
          indexing: false,
          lastIndexedAt: null,
          fileCount: 0,
          chunkCount: 0,
        }).getStatus(),
      ),
    ).toBe(true);
    expect(
      looksLikeFailedColdIndex(
        fakeIndexer({
          indexing: false,
          lastIndexedAt: 1,
          fileCount: 0,
          chunkCount: 0,
        }).getStatus(),
      ),
    ).toBe(false);
  });
});

describe("parseIndexWaitTimeout", () => {
  it("uses the documented default only when unset", () => {
    expect(parseIndexWaitTimeout(undefined)).toBe(DEFAULT_INDEX_WAIT_MS);
    expect(parseIndexWaitTimeout("")).toBe(DEFAULT_INDEX_WAIT_MS);
  });

  it.each(["abc", "-1", "1.5", "Infinity"])('rejects invalid value %s without fallback', (raw) => {
    expect(() => parseIndexWaitTimeout(raw)).toThrow(/INDEX_WAIT_CONFIG_INVALID/);
  });

  it("accepts zero and integer millisecond bounds", () => {
    expect(parseIndexWaitTimeout("0")).toBe(0);
    expect(parseIndexWaitTimeout("2500")).toBe(2500);
  });
});
