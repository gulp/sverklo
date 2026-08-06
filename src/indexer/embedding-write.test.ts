import { describe, it, expect, beforeEach, vi } from "vitest";
import { createDatabase } from "../storage/database.js";
import { EmbeddingStore } from "../storage/embedding-store.js";
import { ChunkStore } from "../storage/chunk-store.js";
import { FileStore } from "../storage/file-store.js";
import {
  writeEmbeddingIdempotent,
  writeEmbeddingBatchIdempotent,
  embeddingWriteDedupeKey,
} from "./embedding-write.js";

describe("idempotent embedding writes (sverklo-1ht.4.2)", () => {
  let embeddingStore: EmbeddingStore;
  let chunkId: number;
  let fileId: number;

  beforeEach(() => {
    const db = createDatabase(":memory:");
    const fileStore = new FileStore(db);
    const chunkStore = new ChunkStore(db);
    embeddingStore = new EmbeddingStore(db);
    fileId = fileStore.upsert("src/a.ts", "typescript", "hash-v1", 1, 1);
    chunkId = chunkStore.insert(
      fileId,
      "function",
      "hello",
      null,
      1,
      2,
      "export function hello() {}",
      null,
      1
    );
  });

  it("duplicate delivery of the same key updates exactly one row", async () => {
    const key = { fileId, contentHash: "hash-v1", chunkId };
    const v1 = new Float32Array([1, 0, 0, 0]);
    const v2 = new Float32Array([0, 1, 0, 0]);
    await writeEmbeddingIdempotent(embeddingStore, key, v1);
    await writeEmbeddingIdempotent(embeddingStore, key, v2);
    expect(embeddingStore.count()).toBe(1);
    expect(Array.from(embeddingStore.get(chunkId)!)).toEqual([0, 1, 0, 0]);
  });

  it("batch collapse prevents duplicate keys from multiplying rows", async () => {
    const key = { fileId, contentHash: "hash-v1", chunkId };
    const result = await writeEmbeddingBatchIdempotent(embeddingStore, [
      { key, vector: new Float32Array([1, 0, 0, 0]) },
      { key, vector: new Float32Array([0, 0, 1, 0]) },
      { key, vector: new Float32Array([0, 0, 0, 1]) },
    ]);
    expect(result.unique_keys).toBe(1);
    expect(result.written).toBe(1);
    expect(embeddingStore.count()).toBe(1);
    expect(Array.from(embeddingStore.get(chunkId)!)).toEqual([0, 0, 0, 1]);
  });

  it("skips stale content when file hash moved on", async () => {
    const key = { fileId, contentHash: "hash-v1", chunkId };
    const outcome = await writeEmbeddingIdempotent(
      embeddingStore,
      key,
      new Float32Array([1, 0, 0, 0]),
      { currentFileHash: "hash-v2" }
    );
    expect(outcome).toBe("skipped_stale");
    expect(embeddingStore.count()).toBe(0);
  });

  it("retries SQLITE_BUSY with bounded backoff then succeeds", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const key = { fileId, contentHash: "hash-v1", chunkId };
    const outcome = await writeEmbeddingIdempotent(
      embeddingStore,
      key,
      new Float32Array([1, 2, 3, 4]),
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        beforeWrite: (attempt) => {
          calls += 1;
          if (attempt < 3) {
            const err = new Error("database is locked");
            (err as Error & { code?: string }).code = "SQLITE_BUSY";
            throw err;
          }
        },
      }
    );
    expect(outcome).toBe("written");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([25, 50]);
    expect(embeddingStore.count()).toBe(1);
  });

  it("exhausts busy retries and rethrows", async () => {
    const key = { fileId, contentHash: "hash-v1", chunkId };
    await expect(
      writeEmbeddingIdempotent(embeddingStore, key, new Float32Array([1, 0, 0, 0]), {
        sleep: async () => {},
        beforeWrite: () => {
          const err = new Error("database is locked");
          (err as Error & { code?: string }).code = "ERR_SQLITE_BUSY";
          throw err;
        },
      })
    ).rejects.toThrow(/locked|BUSY/i);
    expect(embeddingStore.count()).toBe(0);
  });

  it("embeddingWriteDedupeKey is stable", () => {
    expect(
      embeddingWriteDedupeKey({ fileId: 1, contentHash: "abc", chunkId: 9 })
    ).toBe("1:abc:9");
  });
});
