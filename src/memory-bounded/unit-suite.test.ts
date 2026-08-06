/**
 * Cross-cutting behavioral suite for memory-bounded runtime primitives
 * (sverklo-1ht.8.1). Prefers real stateful components over shallow mocks.
 *
 * Covers: pool admission/cap/LRU/leases, config boundaries, stable errors +
 * retry policy, embed queue item/byte limits + cancellation, provider
 * sharing, and chunk_id embedding upsert idempotency (content_hash-keyed
 * retry semantics land in sverklo-1ht.4.2).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RESOURCE_ERROR_CODES,
  ResourceError,
  isAutomaticallyRetryable,
  mustNotAutoRetry,
  nextSqliteBusyDelayMs,
  shouldRetryIndexerClosing,
  SQLITE_BUSY_MAX_ATTEMPTS,
  assertNoSilentFallback,
} from "../utils/resource-errors.js";
import {
  RESOURCE_CONFIG_DEFAULTS,
  loadResourceConfig,
  parseResourceConfig,
  resetResourceConfigCache,
} from "../utils/resource-config.js";
import { ResourceBudget } from "../utils/resource-budget.js";
import { EmbeddingQueue } from "../indexer/embedding-queue.js";
import {
  ProviderLeasePool,
  resetSharedProviderLeasePoolForTest,
  type ClosableEmbeddingProvider,
} from "../indexer/provider-lease.js";
import { createDatabase } from "../storage/database.js";
import { FileStore } from "../storage/file-store.js";
import { ChunkStore } from "../storage/chunk-store.js";
import { EmbeddingStore } from "../storage/embedding-store.js";
import {
  getResourceRuntimeSnapshot,
  resetResourceRuntimeSnapshotForTest,
} from "../telemetry/resource-diagnostics.js";

const poolFixtures = vi.hoisted(() => ({
  repos: {} as Record<
    string,
    { path: string; name: string; lastIndexed: string }
  >,
  instances: [] as Array<{
    rootPath: string;
    index: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("../indexer/indexer.js", () => ({
  Indexer: class {
    rootPath: string;
    index = vi.fn(async () => undefined);
    close = vi.fn();
    constructor(config: { rootPath: string }) {
      this.rootPath = config.rootPath;
      poolFixtures.instances.push(this);
    }
  },
}));

vi.mock("../utils/config.js", () => ({
  getProjectConfig: (rootPath: string) => ({
    rootPath,
    dbPath: join(rootPath, "index.db"),
  }),
}));

vi.mock("../registry/registry.js", () => ({
  getRegistry: () => poolFixtures.repos,
}));

const { IndexerPool } = await import("../registry/indexer-pool.js");

function fakeProvider(
  name: string,
  dimensions: number,
): ClosableEmbeddingProvider {
  return {
    name,
    dimensions,
    async init() {},
    async embed(texts: string[]) {
      return texts.map(() => new Float32Array(dimensions));
    },
    close: async () => undefined,
  };
}

describe("memory-bounded unit suite (sverklo-1ht.8.1)", () => {
  beforeEach(() => {
    resetResourceRuntimeSnapshotForTest();
    resetSharedProviderLeasePoolForTest();
    poolFixtures.instances.length = 0;
    poolFixtures.repos = {};
  });

  describe("stable errors and retry contract", () => {
    it("constructs every catalog code with kind and default message", () => {
      for (const code of RESOURCE_ERROR_CODES) {
        const err = new ResourceError(code, { operation: "suite" });
        expect(err.code).toBe(code);
        expect(err.kind).toBeTruthy();
        expect(err.message.length).toBeGreaterThan(0);
        expect(err.name).toBe("ResourceError");
      }
    });

    it("only INDEXER_CLOSING is automatically retryable, once", () => {
      for (const code of RESOURCE_ERROR_CODES) {
        if (code === "INDEXER_CLOSING") {
          expect(isAutomaticallyRetryable(code)).toBe(true);
          expect(mustNotAutoRetry(code)).toBe(false);
          expect(shouldRetryIndexerClosing(1)).toBe(true);
          expect(shouldRetryIndexerClosing(2)).toBe(false);
        } else {
          expect(isAutomaticallyRetryable(code)).toBe(false);
          expect(mustNotAutoRetry(code)).toBe(true);
        }
      }
    });

    it("exposes finite SQLite busy backoff then stops", () => {
      // Three attempts total ⇒ delays after failures 1 and 2 only.
      expect(nextSqliteBusyDelayMs(1)).toBe(25);
      expect(nextSqliteBusyDelayMs(2)).toBe(50);
      expect(nextSqliteBusyDelayMs(SQLITE_BUSY_MAX_ATTEMPTS)).toBeNull();
      expect(nextSqliteBusyDelayMs(SQLITE_BUSY_MAX_ATTEMPTS + 1)).toBeNull();
    });

    it("refuses silent fallback when a resource failure is present", () => {
      const failure = new ResourceError("POOL_CAPACITY");
      expect(() =>
        assertNoSilentFallback(failure, { ok: true }),
      ).toThrow(/silent fallback/i);
      expect(() =>
        assertNoSilentFallback(failure, { ok: false, error: failure }),
      ).not.toThrow();
      expect(() => assertNoSilentFallback(null, { ok: true })).not.toThrow();
    });
  });

  describe("configuration boundaries", () => {
    it("rejects non-positive max_resident_indexers", () => {
      expect(() =>
        parseResourceConfig({
          SVERKLO_MAX_RESIDENT_INDEXERS: "0",
        } as NodeJS.ProcessEnv),
      ).toThrow();
    });

    it("loads defaults when env is empty", () => {
      resetResourceConfigCache();
      const cfg = loadResourceConfig({}, { forceReload: true });
      expect(cfg.maxResidentIndexers).toBe(
        RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers,
      );
      expect(cfg.embedMaxItems).toBe(RESOURCE_CONFIG_DEFAULTS.embedMaxItems);
    });
  });

  describe("resource budget admission", () => {
    it("applies hard limits in deadline → pool → queue precedence", () => {
      const budget = new ResourceBudget({
        ...RESOURCE_CONFIG_DEFAULTS,
        maxResidentIndexers: 1,
        embedMaxItems: 2,
        embedMaxBytes: 10,
      });
      expect(budget.admit({ deadlineAt: Date.now() - 1 }).code).toBe(
        "RESOURCE_DEADLINE",
      );
      budget.acquireLease("a");
      expect(budget.admit({ residentIndexers: 1 }).code).toBe("POOL_CAPACITY");
      expect(budget.admit({ queueItems: 3 }).code).toBe("EMBED_QUEUE_FULL");
    });
  });

  describe("indexer pool admission / LRU / leases", () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "sverklo-8.1-pool-"));
      for (const name of ["a", "b", "c"]) {
        const p = join(root, name);
        mkdirSync(p);
        poolFixtures.repos[name] = { path: p, name, lastIndexed: "" };
      }
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it("never exceeds the resident cap under concurrent admits", async () => {
      const pool = new IndexerPool({
        resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
      });
      const results = await Promise.allSettled([
        pool.withIndexer("a", async () => "a"),
        pool.withIndexer("b", async () => "b"),
        pool.withIndexer("c", async () => "c"),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(2);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        code: "POOL_CAPACITY",
      });
      expect(pool.residentCount()).toBeLessThanOrEqual(2);
      expect(getResourceRuntimeSnapshot().residentIndexers).toBeLessThanOrEqual(
        2,
      );
      pool.close();
    });

    it("evicts idle LRU and allows reopen", () => {
      let t = 100;
      const pool = new IndexerPool({
        resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 1 },
        now: () => t,
      });
      const first = pool.getIndexer("a");
      t += 10;
      const second = pool.getIndexer("b");
      expect(first.close).toHaveBeenCalled();
      expect(second).not.toBe(first);
      t += 10;
      const again = pool.getIndexer("a");
      expect(again).not.toBe(first);
      expect(second.close).toHaveBeenCalled();
      pool.close();
    });

    it("idempotent pool.close after concurrent leases finish", async () => {
      const pool = new IndexerPool({
        resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
      });
      await pool.withIndexer("a", async () => "ok");
      pool.close();
      pool.close();
      expect(pool.residentCount()).toBe(0);
    });
  });

  describe("embedding queue limits and cancellation", () => {
    const options = {
      maxActiveJobs: 1,
      maxItems: 3,
      maxBytes: 12,
      maxBatchItems: 2,
      maxBatchBytes: 8,
    };

    it("rejects over-budget work without leaving reserved capacity", async () => {
      const queue = new EmbeddingQueue(options);
      await expect(
        queue.enqueue(["abcdefghijklm"], async (b) => b),
      ).rejects.toMatchObject({ code: "EMBED_QUEUE_FULL" });
      expect(queue.snapshot()).toMatchObject({
        reservedItems: 0,
        reservedBytes: 0,
        queuedItems: 0,
      });
    });

    it("cancels before admission and surfaces INDEX_CANCELLED", async () => {
      const queue = new EmbeddingQueue(options);
      const ac = new AbortController();
      ac.abort();
      await expect(
        queue.enqueue(["a"], async (b) => b, ac.signal),
      ).rejects.toMatchObject({ code: "INDEX_CANCELLED" });
    });
  });

  describe("provider lease sharing", () => {
    it("shares compatible providers and refuses silent substitution", async () => {
      const pool = new ProviderLeasePool({ maxResidentProviders: 2 });
      const a = await pool.acquire(async () => fakeProvider("default", 384));
      const b = await pool.acquire(async () => fakeProvider("default", 384));
      expect(a.provider).toBe(b.provider);
      expect(pool.getSnapshot().resident).toBe(1);
      a.release();
      b.release();

      // Fresh pool: expected fingerprint must match the factory result.
      const strict = new ProviderLeasePool({ maxResidentProviders: 2 });
      await expect(
        strict.acquire(
          async () => fakeProvider("openai:text-embedding-3-small", 1536),
          { provider: "default", dimensions: 384 },
        ),
      ).rejects.toBeInstanceOf(ResourceError);
    });
  });

  describe("embedding write idempotency (chunk_id key)", () => {
    let dir: string;
    let db: ReturnType<typeof createDatabase>;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "sverklo-8.1-embed-"));
      db = createDatabase(join(dir, "index.db"));
    });

    afterEach(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("duplicate delivery of the same chunk_id replaces exactly once", () => {
      const files = new FileStore(db);
      const chunks = new ChunkStore(db);
      const embeds = new EmbeddingStore(db);
      const fileId = files.upsert("src/a.ts", "typescript", "hash-a", 1, 10);
      const chunkId = chunks.insert(
        fileId,
        "function",
        "foo",
        "foo()",
        1,
        2,
        "function foo() {}",
        null,
        5,
      );

      const v1 = new Float32Array([1, 0, 0]);
      const v2 = new Float32Array([0, 1, 0]);
      embeds.insert(chunkId, v1);
      embeds.insert(chunkId, v2); // retry / duplicate delivery

      const rows = db
        .prepare("SELECT COUNT(*) AS n FROM embeddings WHERE chunk_id = ?")
        .get(chunkId) as { n: number };
      expect(rows.n).toBe(1);
      expect([...embeds.get(chunkId)!]).toEqual([0, 1, 0]);
    });
  });
});
