import { describe, expect, it, vi } from "vitest";
import {
  INDEX_EMBED_FLUSH_BATCH,
  assertEmbeddingBatchWithinBudget,
  estimateEmbeddingBatchBytes,
  flushEmbeddingWork,
  type PendingEmbedding,
} from "./index-buffers.js";
import { ResourceError } from "../utils/resource-errors.js";

describe("index working buffers (sverklo-1ht.6.1)", () => {
  it("estimates utf8 bytes across pending embedding texts", () => {
    expect(
      estimateEmbeddingBatchBytes([{ text: "abc" }, { text: "dé" }]),
    ).toBe(3 + Buffer.byteLength("dé", "utf8"));
  });

  it("rejects a flush unit that exceeds item or byte limits", () => {
    expect(() =>
      assertEmbeddingBatchWithinBudget(
        [{ text: "a" }, { text: "b" }, { text: "c" }],
        { maxItems: 2, maxBytes: 1000 },
      ),
    ).toThrow(ResourceError);

    expect(() =>
      assertEmbeddingBatchWithinBudget([{ text: "abcdefghij" }], {
        maxItems: 10,
        maxBytes: 5,
      }),
    ).toThrow(/EMBED_QUEUE_FULL|exceeds limits/);
  });

  it("flushes in bounded batches, writes once, and clears retained texts", async () => {
    const items: PendingEmbedding[] = [];
    for (let i = 0; i < 40; i++) {
      items.push({
        chunkId: i + 1,
        text: `chunk-${i}-${"x".repeat(8)}`,
        fileId: 1,
        contentHash: "abc",
      });
    }
    const peakTexts: number[] = [];
    const embed = vi.fn(async (texts: string[]) => {
      peakTexts.push(texts.length);
      return texts.map(() => new Float32Array([1, 0, 0]));
    });
    const writeBatch = vi.fn(async () => ({
      written: 0,
      skipped_stale: 0,
      unique_keys: 0,
    }));

    const result = await flushEmbeddingWork(items, {
      embed,
      embeddingStore: {} as never,
      limits: { maxItems: 64, maxBytes: 1024 * 1024 },
      batchSize: INDEX_EMBED_FLUSH_BATCH,
      writeBatch: writeBatch as never,
    });

    expect(result.written).toBe(40);
    expect(peakTexts.every((n) => n <= INDEX_EMBED_FLUSH_BATCH)).toBe(true);
    expect(Math.max(...peakTexts)).toBe(INDEX_EMBED_FLUSH_BATCH);
    expect(items).toHaveLength(0);
    expect(writeBatch).toHaveBeenCalled();
  });

  it("never retains cross-file accumulation when callers flush per file", async () => {
    const retainedPeaks: number[] = [];
    const working: PendingEmbedding[] = [];

    async function ingestFile(fileId: number, chunkCount: number): Promise<void> {
      for (let i = 0; i < chunkCount; i++) {
        working.push({
          chunkId: fileId * 1000 + i,
          text: `f${fileId}-c${i}`,
          fileId,
          contentHash: `h${fileId}`,
        });
        retainedPeaks.push(working.length);
        if (working.length >= INDEX_EMBED_FLUSH_BATCH) {
          await flushEmbeddingWork(working, {
            embed: async (texts) => texts.map(() => new Float32Array([0])),
            embeddingStore: {} as never,
            limits: { maxItems: INDEX_EMBED_FLUSH_BATCH, maxBytes: 1_000_000 },
            writeBatch: async () => ({
              written: 0,
              skipped_stale: 0,
              unique_keys: 0,
            }),
          });
        }
      }
      await flushEmbeddingWork(working, {
        embed: async (texts) => texts.map(() => new Float32Array([0])),
        embeddingStore: {} as never,
        limits: { maxItems: INDEX_EMBED_FLUSH_BATCH, maxBytes: 1_000_000 },
        writeBatch: async () => ({
          written: 0,
          skipped_stale: 0,
          unique_keys: 0,
        }),
      });
    }

    // 1000 chunks across 10 files — peak retained pending texts stays ≤ batch.
    for (let f = 1; f <= 10; f++) {
      await ingestFile(f, 100);
    }
    expect(Math.max(...retainedPeaks)).toBeLessThanOrEqual(INDEX_EMBED_FLUSH_BATCH);
    expect(working).toHaveLength(0);
  });

  it("rejects invalid batch sizes and provider cardinality mismatches", async () => {
    const item: PendingEmbedding = {
      chunkId: 1,
      text: "one",
      fileId: 1,
      contentHash: "h1",
    };
    await expect(
      flushEmbeddingWork([item], {
        embed: async () => [new Float32Array([1]), new Float32Array([2])],
        embeddingStore: {} as never,
        limits: { maxItems: 2, maxBytes: 100 },
      }),
    ).rejects.toMatchObject({ code: "EMBED_QUEUE_FULL" });
    await expect(
      flushEmbeddingWork([item], {
        embed: async (texts) => texts.map(() => new Float32Array([1])),
        embeddingStore: {} as never,
        limits: { maxItems: 2, maxBytes: 100 },
        batchSize: 0,
      }),
    ).rejects.toThrow(/batchSize must be a positive integer/);
  });
});
