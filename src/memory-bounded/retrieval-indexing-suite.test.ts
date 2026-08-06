/**
 * Cross-cutting unit suite for retrieval + indexing (sverklo-1ht.8.2).
 *
 * Complements memory-bounded/unit-suite.test.ts (8.1: pool/config/queue).
 * Prefer real stores/heaps/guards over shallow mocks. Empty results alone
 * must never satisfy assertions that require ordered non-empty fixtures.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TopKIdHeap,
  fullSortTopK,
  type RankedId,
} from "../search/topk-heap.js";
import {
  RetrievalBudgetGuard,
  formatIncompleteRetrievalMarker,
  INCOMPLETE_RETRIEVAL_MARKER,
} from "../search/retrieval-budget.js";
import { ResourceError, assertNoSilentFallback } from "../utils/resource-errors.js";
import {
  assertEmbeddingBatchWithinBudget,
  flushEmbeddingWork,
  INDEX_EMBED_FLUSH_BATCH,
  type PendingEmbedding,
} from "../indexer/index-buffers.js";
import {
  INDEX_CHECKPOINTS,
  rollbackFileSavepoint,
  rollbackOpenTransaction,
} from "../indexer/index-transaction.js";
import { createDatabase } from "../storage/database.js";
import { FileStore } from "../storage/file-store.js";
import { ChunkStore } from "../storage/chunk-store.js";
import { EmbeddingStore } from "../storage/embedding-store.js";
import { GraphStore } from "../storage/graph-store.js";
import { getProjectConfig } from "../utils/config.js";
import { Indexer } from "../indexer/indexer.js";
import { resetResourceConfigCache } from "../utils/resource-config.js";

/** Fail closed when a fixture that must yield hits is empty. */
function requireNonEmpty<T>(
  items: readonly T[],
  label: string,
): asserts items is [T, ...T[]] {
  if (items.length === 0) {
    throw new Error(
      `Suite invariant: ${label} produced an empty result — ` +
        "empty acceptance is prohibited for this assertion",
    );
  }
}

function heapEqualsFullSort(
  items: Array<{ id: number; score: number }>,
  k: number,
): void {
  requireNonEmpty(items, `top-K fixture (k=${k})`);
  const heap = new TopKIdHeap(k);
  const withSeq: RankedId[] = [];
  for (let i = 0; i < items.length; i++) {
    heap.offer(items[i].id, items[i].score);
    withSeq.push({ id: items[i].id, score: items[i].score, seq: i });
  }
  const fromHeap = heap.toSortedDesc();
  const fromFull = fullSortTopK(withSeq, k);
  requireNonEmpty(fromHeap, "heap top-K");
  requireNonEmpty(fromFull, "full-sort top-K");
  expect(fromHeap).toEqual(fromFull);
}

describe("retrieval + indexing suite (sverklo-1ht.8.2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetResourceConfigCache();
  });

  describe("Top-K equivalence / tie-breaking", () => {
    it("matches legacy full-sort on a fixed non-empty fixture including ties", () => {
      const items = [
        { id: 3, score: 0.5 },
        { id: 1, score: 0.9 },
        { id: 2, score: 0.9 },
        { id: 4, score: 0.1 },
        { id: 5, score: 0.5 },
        { id: 6, score: 0.7 },
      ];
      heapEqualsFullSort(items, 4);
      const h = new TopKIdHeap(4);
      for (const it of items) h.offer(it.id, it.score);
      // Non-empty ordered ids — must not pass on [].
      expect(h.idsDesc()).toEqual([1, 2, 6, 3]);
      expect(h.idsDesc().length).toBeGreaterThan(0);
    });

    it("never accepts empty top-K when capacity and offers are positive", () => {
      const h = new TopKIdHeap(3);
      h.offer(10, 0.1);
      h.offer(20, 0.2);
      h.offer(30, 0.15);
      const ids = h.idsDesc();
      requireNonEmpty(ids, "positive-capacity heap");
      expect(ids).toEqual([20, 30, 10]);
    });
  });

  describe("candidate limits + retrieval budget", () => {
    it("bounds a streaming scan to maxCandidates and marks incomplete", () => {
      const guard = new RetrievalBudgetGuard({
        maxCandidates: 5,
        onExceed: "mark",
        deadlineAtMs: Date.now() + 60_000,
      });
      const heap = new TopKIdHeap(3);
      let offered = 0;
      for (let i = 0; i < 100; i++) {
        if (!guard.observe()) break;
        heap.offer(i + 1, 1 - i * 0.001);
        offered++;
      }
      expect(offered).toBe(5);
      expect(guard.snapshot.incomplete).toBe(true);
      expect(guard.snapshot.reason).toBe("RETRIEVAL_BUDGET_EXCEEDED");
      requireNonEmpty(heap.idsDesc(), "budget-limited heap");
      expect(heap.size).toBe(3);
      expect(formatIncompleteRetrievalMarker(guard.snapshot)).toContain(
        INCOMPLETE_RETRIEVAL_MARKER,
      );
    });

    it("throws RETRIEVAL_BUDGET_EXCEEDED without a success-shaped payload", () => {
      const guard = new RetrievalBudgetGuard({
        maxCandidates: 1,
        onExceed: "throw",
      });
      expect(guard.observe()).toBe(true);
      let failure: ResourceError | null = null;
      try {
        guard.observe();
      } catch (err) {
        failure = err as ResourceError;
      }
      expect(failure).toBeInstanceOf(ResourceError);
      expect(failure!.code).toBe("RETRIEVAL_BUDGET_EXCEEDED");
      assertNoSilentFallback(failure, { ok: false, error: failure!.code });
      expect(() => assertNoSilentFallback(failure, { ok: true })).toThrow(
        /silent fallback/i,
      );
    });

    it("cancels mid-scan with INDEX_CANCELLED", () => {
      const ac = new AbortController();
      const guard = new RetrievalBudgetGuard({
        maxCandidates: 100,
        signal: ac.signal,
      });
      expect(guard.observe()).toBe(true);
      ac.abort();
      expect(() => guard.observe()).toThrow(ResourceError);
      try {
        guard.observe();
      } catch (err) {
        expect((err as ResourceError).code).toBe("INDEX_CANCELLED");
      }
    });
  });

  describe("embedding iterator cleanup", () => {
    let db: ReturnType<typeof createDatabase>;
    let embeddings: EmbeddingStore;
    let chunks: ChunkStore;
    let files: FileStore;

    beforeEach(() => {
      db = createDatabase(":memory:");
      files = new FileStore(db);
      chunks = new ChunkStore(db);
      embeddings = new EmbeddingStore(db);
      const fileId = files.upsert("a.ts", "typescript", "h", 1, 1);
      for (let i = 0; i < 8; i++) {
        const chunkId = chunks.insert(
          fileId,
          "function",
          `f${i}`,
          null,
          i,
          i + 1,
          `body ${i}`,
          null,
          1,
        );
        const v = new Float32Array(4);
        v[0] = i;
        embeddings.insert(chunkId, v);
      }
    });

    it("early-break cleanup leaves subsequent full iterates intact", () => {
      let seen = 0;
      for (const row of embeddings.iterateWithMeta()) {
        seen++;
        expect(row.vector.length).toBeGreaterThan(0);
        if (seen === 3) break;
      }
      expect(seen).toBe(3);

      const all = [...embeddings.iterateWithMeta()];
      requireNonEmpty(all, "post-cleanup iterateWithMeta");
      expect(all).toHaveLength(8);

      const batches = [...embeddings.iterateWithMetaBatches({ batchSize: 3 })];
      requireNonEmpty(batches, "post-cleanup batches");
      expect(batches.map((b) => b.length)).toEqual([3, 3, 2]);
    });

    it("AbortSignal stops iteration without corrupting the store", () => {
      const ac = new AbortController();
      const iter = embeddings.iterateWithMeta({ signal: ac.signal });
      expect(iter.next().done).toBe(false);
      ac.abort();
      expect(() => [...embeddings.iterateWithMeta({ signal: ac.signal })]).toThrow(
        /INDEX_CANCELLED|cancelled/i,
      );
      const again = [...embeddings.iterateWithMeta()];
      requireNonEmpty(again, "store after cancel");
      expect(again).toHaveLength(8);
    });
  });

  describe("indexing buffer limits", () => {
    it("rejects over-budget flush units (not silent truncate)", () => {
      const items = Array.from({ length: 5 }, (_, i) => ({
        text: `chunk-${i}-${"y".repeat(20)}`,
      }));
      expect(() =>
        assertEmbeddingBatchWithinBudget(items, { maxItems: 2, maxBytes: 10_000 }),
      ).toThrow(ResourceError);
      try {
        assertEmbeddingBatchWithinBudget(items, { maxItems: 2, maxBytes: 10_000 });
      } catch (err) {
        expect((err as ResourceError).code).toBe("EMBED_QUEUE_FULL");
      }
    });

    it("flush clears retained texts and never peak above batch size", async () => {
      const pending: PendingEmbedding[] = [];
      for (let i = 0; i < 40; i++) {
        pending.push({
          chunkId: i + 1,
          text: `t-${i}`,
          fileId: 1,
          contentHash: "h",
        });
      }
      const peaks: number[] = [];
      await flushEmbeddingWork(pending, {
        embed: async (texts) => {
          peaks.push(texts.length);
          return texts.map(() => new Float32Array([1]));
        },
        embeddingStore: {} as never,
        limits: { maxItems: 64, maxBytes: 1_000_000 },
        batchSize: INDEX_EMBED_FLUSH_BATCH,
        writeBatch: async () => ({
          written: 0,
          skipped_stale: 0,
          unique_keys: 0,
        }),
      });
      requireNonEmpty(peaks, "embed batch peaks");
      expect(Math.max(...peaks)).toBeLessThanOrEqual(INDEX_EMBED_FLUSH_BATCH);
      expect(pending).toHaveLength(0);
    });
  });

  describe("transaction rollback visibility", () => {
    it("surfaces ROLLBACK failure as INDEX_TRANSACTION_FAILED", () => {
      const db = {
        exec: vi.fn(() => {
          throw new Error("rollback denied");
        }),
      };
      expect(() =>
        rollbackOpenTransaction(db, {
          operation: "index",
          originalError: new Error("embed boom"),
          checkpoint: INDEX_CHECKPOINTS.commit,
        }),
      ).toThrow(ResourceError);
      try {
        rollbackOpenTransaction(db, {
          operation: "index",
          originalError: new Error("embed boom"),
          checkpoint: INDEX_CHECKPOINTS.commit,
        });
      } catch (err) {
        const re = err as ResourceError;
        expect(re.code).toBe("INDEX_TRANSACTION_FAILED");
        expect(re.details.rollback_failed).toBe(true);
      }
    });

    it("savepoint rollback failures are caller-visible", () => {
      const db = {
        exec: vi.fn((sql: string) => {
          if (String(sql).startsWith("ROLLBACK TO")) {
            throw new Error("no savepoint");
          }
        }),
      };
      expect(() =>
        rollbackFileSavepoint(db, {
          operation: "index",
          originalError: new Error("parse"),
        }),
      ).toThrow(ResourceError);
      try {
        rollbackFileSavepoint(db, {
          operation: "index",
          originalError: new Error("parse"),
        });
      } catch (err) {
        expect((err as ResourceError).code).toBe("INDEX_TRANSACTION_FAILED");
        expect((err as ResourceError).details.rollback_failed).toBe(true);
      }
    });
  });

  describe("graph preservation on embed failure", () => {
    let tmpRoot: string;
    let indexer: Indexer;

    beforeEach(async () => {
      tmpRoot = mkdtempSync(join(tmpdir(), "sverklo-8-2-graph-"));
      mkdirSync(join(tmpRoot, "src"), { recursive: true });
      writeFileSync(
        join(tmpRoot, "src", "a.ts"),
        [
          "export function alpha(): number { return 1; }",
          "export function beta(): number { return alpha(); }",
        ].join("\n"),
        "utf-8",
      );
      indexer = new Indexer(getProjectConfig(tmpRoot));
      await indexer.index();
    });

    afterEach(() => {
      try {
        indexer.close();
      } catch {
        /* ignore */
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it("keeps prior chunks, embeddings, and graph after failed reindex", async () => {
      const file = indexer.fileStore.getByPath("src/a.ts");
      expect(file).toBeTruthy();
      const beforeChunks = indexer.chunkStore.count();
      const beforeEmbeddings = indexer.embeddingStore.count();
      const beforeEdges = indexer.graphStore.getImports(file!.id).length +
        indexer.graphStore.getImporters(file!.id).length;
      requireNonEmpty(
        indexer.chunkStore.getByFile(file!.id),
        "seeded chunks before failure",
      );
      expect(beforeChunks).toBeGreaterThan(0);
      expect(beforeEmbeddings).toBeGreaterThan(0);

      writeFileSync(
        join(tmpRoot, "src", "a.ts"),
        [
          "export function alpha(): number { return 2; }",
          "export function beta(): number { return alpha() * 2; }",
          "export function gamma(): number { return beta(); }",
        ].join("\n"),
        "utf-8",
      );

      const embed = indexer.embed.bind(indexer);
      indexer.embed = async () => {
        throw new Error("forced embed failure");
      };

      await expect(
        indexer.reindexFile("src/a.ts", join(tmpRoot, "src", "a.ts"), "typescript"),
      ).rejects.toMatchObject({ code: "INDEX_TRANSACTION_FAILED" });

      expect(indexer.chunkStore.count()).toBe(beforeChunks);
      expect(indexer.embeddingStore.count()).toBe(beforeEmbeddings);
      const afterEdges = indexer.graphStore.getImports(file!.id).length +
        indexer.graphStore.getImporters(file!.id).length;
      expect(afterEdges).toBe(beforeEdges);

      indexer.embed = embed;
      await indexer.reindexFile(
        "src/a.ts",
        join(tmpRoot, "src", "a.ts"),
        "typescript",
      );
      requireNonEmpty(
        indexer.chunkStore.getByFile(file!.id),
        "chunks after successful reindex",
      );
      expect(indexer.chunkStore.count()).toBeGreaterThanOrEqual(beforeChunks);
    });
  });

  describe("in-memory graph store smoke (non-empty edge fixture)", () => {
    it("records import edges that survive unrelated file upserts", () => {
      const db = createDatabase(":memory:");
      const files = new FileStore(db);
      const graph = new GraphStore(db);
      const a = files.upsert("a.ts", "typescript", "ha", 1, 10);
      const b = files.upsert("b.ts", "typescript", "hb", 1, 10);
      graph.upsert(a, b, 2);
      const imports = graph.getImports(a);
      requireNonEmpty(imports, "graph imports");
      expect(imports[0].target_file_id).toBe(b);
      files.upsert("c.ts", "typescript", "hc", 1, 10);
      requireNonEmpty(graph.getImports(a), "graph imports after unrelated upsert");
    });
  });
});
