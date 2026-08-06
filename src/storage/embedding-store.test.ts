import { describe, it, expect, beforeEach } from "vitest";
import type { Database } from "./database.js";
import { createDatabase } from "./database.js";
import { EmbeddingStore } from "./embedding-store.js";
import { ChunkStore } from "./chunk-store.js";
import { FileStore } from "./file-store.js";

// Regression for issue #59 (v0.25.0). The bug surfaced as 384-dim
// vectors in the embeddings table after a user configured Ollama with
// a 1024-dim Qwen3 model. Two layers were involved: (1) the indexer
// silently ignored .sverklo.yaml `embeddings.provider` and fell back
// to the bundled 384-dim MiniLM, and (2) it was unclear whether the
// storage layer itself was truncating non-384-dim input.
//
// This test pins (2) down: the embedding store must round-trip
// arbitrary-dimensional Float32Array buffers without truncation. The
// schema is `vector BLOB NOT NULL` with no length constraint, so this
// is mostly a guard against a future "let's normalize the BLOB width"
// refactor that would re-introduce the silent-truncation failure mode.

describe("EmbeddingStore — dim-agnostic storage (issue #59)", () => {
  let db: Database;
  let embeddingStore: EmbeddingStore;
  let chunkStore: ChunkStore;
  let fileStore: FileStore;
  let chunkId: number;

  beforeEach(() => {
    db = createDatabase(":memory:");
    fileStore = new FileStore(db);
    chunkStore = new ChunkStore(db);
    embeddingStore = new EmbeddingStore(db);

    const fileId = fileStore.upsert("src/a.ts", "typescript", "hash", 1000, 500);
    chunkId = chunkStore.insert(
      fileId,
      "function",
      "hello",
      null,
      1,
      3,
      "export function hello() {}",
      null,
      5,
    );
  });

  it("round-trips a 1024-dim vector (e.g. Ollama qwen3-embedding:0.6b)", () => {
    // Pattern: every i-th element is i/1024 so we can detect any
    // truncation by checking the tail values, not just the length.
    const dim = 1024;
    const input = new Float32Array(dim);
    for (let i = 0; i < dim; i++) input[i] = i / dim;

    embeddingStore.insert(chunkId, input);

    const out = embeddingStore.get(chunkId);
    expect(out).toBeDefined();
    expect(out!.length).toBe(dim);
    // Tail check: if storage truncates to 384, this is 0 instead of 1023/1024.
    expect(out![dim - 1]).toBeCloseTo((dim - 1) / dim, 5);
    expect(out![dim - 2]).toBeCloseTo((dim - 2) / dim, 5);
    expect(out![0]).toBeCloseTo(0, 5);
  });

  it("round-trips a 384-dim vector (bundled MiniLM) without dimensional drift", () => {
    const dim = 384;
    const input = new Float32Array(dim);
    for (let i = 0; i < dim; i++) input[i] = Math.sin(i);

    embeddingStore.insert(chunkId, input);

    const out = embeddingStore.get(chunkId);
    expect(out).toBeDefined();
    expect(out!.length).toBe(dim);
    expect(out![dim - 1]).toBeCloseTo(Math.sin(dim - 1), 4);
  });

  it("reports the same dim back from getAll() that was inserted", () => {
    // Spot-check that the bulk read path doesn't slice either.
    const dim = 1536; // text-embedding-3-small width
    const v = new Float32Array(dim);
    v[1535] = 0.42;
    embeddingStore.insert(chunkId, v);

    const all = embeddingStore.getAll();
    const got = all.get(chunkId);
    expect(got).toBeDefined();
    expect(got!.length).toBe(dim);
    expect(got![1535]).toBeCloseTo(0.42, 5);
  });

  it("persists a Float32Array view without sibling floats (byteOffset)", () => {
    const backing = new Float32Array(8);
    for (let i = 0; i < 8; i++) backing[i] = i + 1;
    const view = backing.subarray(2, 6); // [3,4,5,6]
    embeddingStore.insert(chunkId, view);
    const out = embeddingStore.get(chunkId)!;
    expect(Array.from(out)).toEqual([3, 4, 5, 6]);
  });
});

describe("EmbeddingStore — iterateWithMeta (sverklo-1ht.5.1)", () => {
  let db: Database;
  let embeddingStore: EmbeddingStore;
  let chunkStore: ChunkStore;
  let fileStore: FileStore;
  let fileA: number;
  let fileB: number;
  const chunkIds: number[] = [];

  function vec(n: number): Float32Array {
    const v = new Float32Array(4);
    v[0] = n;
    return v;
  }

  beforeEach(() => {
    db = createDatabase(":memory:");
    fileStore = new FileStore(db);
    chunkStore = new ChunkStore(db);
    embeddingStore = new EmbeddingStore(db);
    chunkIds.length = 0;

    fileA = fileStore.upsert("src/a.ts", "typescript", "ha", 1, 1);
    fileB = fileStore.upsert("README.md", "markdown", "hb", 1, 1);

    const specs: Array<{
      fileId: number;
      type: string;
      name: string;
      n: number;
    }> = [
      { fileId: fileA, type: "function", name: "fa", n: 1 },
      { fileId: fileA, type: "class", name: "ca", n: 2 },
      { fileId: fileB, type: "doc_section", name: "sb", n: 3 },
      { fileId: fileB, type: "function", name: "fb", n: 4 },
      { fileId: fileA, type: "function", name: "fc", n: 5 },
    ];

    for (const s of specs) {
      const id = chunkStore.insert(
        s.fileId,
        s.type,
        s.name,
        null,
        1,
        2,
        `${s.name} body`,
        null,
        1
      );
      chunkIds.push(id);
      embeddingStore.insert(id, vec(s.n));
    }
  });

  it("matches getAllWithMeta decode semantics and ascending chunk_id order", () => {
    const bulk = embeddingStore.getAllWithMeta();
    const streamed = [...embeddingStore.iterateWithMeta()];
    expect(streamed).toHaveLength(bulk.length);
    expect(streamed.map((r) => r.chunk_id)).toEqual(
      [...bulk.map((r) => r.chunk_id)].sort((a, b) => a - b)
    );
    for (let i = 0; i < bulk.length; i++) {
      const a = streamed[i];
      const b = bulk.find((r) => r.chunk_id === a.chunk_id)!;
      expect(a.chunk_type).toBe(b.chunk_type);
      expect(a.file_id).toBe(b.file_id);
      expect(Array.from(a.vector)).toEqual(Array.from(b.vector));
    }
  });

  it("yields nothing for an empty embeddings table", () => {
    const empty = createDatabase(":memory:");
    const store = new EmbeddingStore(empty);
    expect([...store.iterateWithMeta()]).toEqual([]);
    expect([...store.iterateWithMetaBatches({ batchSize: 10 })]).toEqual([]);
  });

  it("filters by chunkTypes and fileIds without materializing the unfiltered set", () => {
    const rows = [
      ...embeddingStore.iterateWithMeta({
        chunkTypes: ["function"],
        fileIds: [fileA],
      }),
    ];
    expect(rows.every((r) => r.chunk_type === "function")).toBe(true);
    expect(rows.every((r) => r.file_id === fileA)).toBe(true);
    expect(rows).toHaveLength(2);
  });

  it("batches with a hard upper bound per yield", () => {
    const batches = [...embeddingStore.iterateWithMetaBatches({ batchSize: 2 })];
    expect(batches.map((b) => b.length)).toEqual([2, 2, 1]);
    expect(batches.flat().map((r) => r.chunk_id)).toEqual(
      [...chunkIds].sort((a, b) => a - b)
    );
  });

  it("keeps batch retrieval bounded while preserving every row", () => {
    const batches = [...embeddingStore.iterateWithMetaBatches({ batchSize: 2 })];
    expect(Math.max(...batches.map((batch) => batch.length))).toBeLessThanOrEqual(2);
    expect(batches.flat()).toHaveLength(chunkIds.length);
  });

  it("rejects non-positive batchSize", () => {
    expect(() => [
      ...embeddingStore.iterateWithMetaBatches({ batchSize: 0 }),
    ]).toThrow(RangeError);
    expect(() => [
      ...embeddingStore.iterateWithMetaBatches({ batchSize: 1.5 }),
    ]).toThrow(RangeError);
  });

  it("throws INDEX_CANCELLED when AbortSignal is already aborted", () => {
    const ac = new AbortController();
    ac.abort("stop");
    expect(() => [...embeddingStore.iterateWithMeta({ signal: ac.signal })]).toThrow(
      /cancelled/i
    );
  });

  it("throws INDEX_CANCELLED when aborted mid-iteration", () => {
    const ac = new AbortController();
    const iter = embeddingStore.iterateWithMeta({ signal: ac.signal });
    expect(iter.next().done).toBe(false);
    ac.abort();
    expect(() => iter.next()).toThrow(/cancelled/i);
  });

  it("closes cleanly on early break (no throw)", () => {
    let seen = 0;
    for (const _ of embeddingStore.iterateWithMeta()) {
      seen++;
      if (seen === 2) break;
    }
    expect(seen).toBe(2);
    // Cursor released: a subsequent full scan still works.
    expect([...embeddingStore.iterateWithMeta()]).toHaveLength(5);
  });
});
