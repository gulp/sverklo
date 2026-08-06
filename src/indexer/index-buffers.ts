/**
 * Bounded indexing working buffers (sverklo-1ht.6.1).
 *
 * Embedding texts and reference graphs must not accumulate across an entire
 * index run. Callers flush per file (or smaller), assert explicit item/byte
 * limits, and clear retained strings after durable writes.
 */

import type { EmbeddingStore } from "../storage/embedding-store.js";
import { ResourceError } from "../utils/resource-errors.js";
import {
  writeEmbeddingBatchIdempotent,
  type EmbeddingWriteKey,
} from "./embedding-write.js";

/** Provider-facing embed sub-batch size (matches historical indexer BATCH_SIZE). */
export const INDEX_EMBED_FLUSH_BATCH = 32;

export interface PendingEmbedding {
  chunkId: number;
  text: string;
  fileId: number;
  contentHash: string;
}

export interface IndexBufferLimits {
  maxItems: number;
  maxBytes: number;
}

export function estimateEmbeddingBatchBytes(
  items: ReadonlyArray<{ text: string }>,
): number {
  let bytes = 0;
  for (const item of items) {
    bytes += Buffer.byteLength(item.text, "utf8");
  }
  return bytes;
}

/**
 * Fail explicitly when a single flush unit (typically one file) exceeds the
 * configured working-buffer budget. Never silently truncate.
 */
export function assertEmbeddingBatchWithinBudget(
  items: ReadonlyArray<{ text: string }>,
  limits: IndexBufferLimits,
  operation = "index_working_buffer",
): void {
  if (!Number.isFinite(limits.maxItems) || limits.maxItems <= 0) {
    throw new TypeError("maxItems must be a positive finite number");
  }
  if (!Number.isFinite(limits.maxBytes) || limits.maxBytes <= 0) {
    throw new TypeError("maxBytes must be a positive finite number");
  }
  const bytes = estimateEmbeddingBatchBytes(items);
  if (items.length > limits.maxItems || bytes > limits.maxBytes) {
    throw new ResourceError("EMBED_QUEUE_FULL", {
      operation,
      message:
        `Indexing working buffer exceeds limits ` +
        `(items=${items.length}, bytes=${bytes}, ` +
        `maxItems=${limits.maxItems}, maxBytes=${limits.maxBytes})`,
      details: {
        items: items.length,
        bytes,
        maxItems: limits.maxItems,
        maxBytes: limits.maxBytes,
      },
    });
  }
}

export interface FlushEmbeddingWorkDeps {
  embed: (texts: string[]) => Promise<Float32Array[]>;
  embeddingStore: EmbeddingStore;
  limits: IndexBufferLimits;
  batchSize?: number;
  writeBatch?: typeof writeEmbeddingBatchIdempotent;
}

/**
 * Embed + idempotent write for one flush unit, then clear the array so
 * embedding text strings become unreachable.
 */
export async function flushEmbeddingWork(
  items: PendingEmbedding[],
  deps: FlushEmbeddingWorkDeps,
): Promise<{ written: number; bytes: number }> {
  if (items.length === 0) return { written: 0, bytes: 0 };

  assertEmbeddingBatchWithinBudget(items, deps.limits);
  const bytes = estimateEmbeddingBatchBytes(items);
  const batchSize = deps.batchSize ?? INDEX_EMBED_FLUSH_BATCH;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const writeBatch = deps.writeBatch ?? writeEmbeddingBatchIdempotent;

  let written = 0;
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const texts = batch.map((b) => b.text);
    const vectors = await deps.embed(texts);
    if (vectors.length !== batch.length) {
      throw new ResourceError("EMBED_QUEUE_FULL", {
        operation: "index_embedding_cardinality",
        message:
          `Embedding provider returned ${vectors.length} vectors for ` +
          `${batch.length} requested texts`,
        details: { requested: batch.length, returned: vectors.length },
      });
    }
    await writeBatch(
      deps.embeddingStore,
      batch.map((b, j) => ({
        key: {
          fileId: b.fileId,
          contentHash: b.contentHash,
          chunkId: b.chunkId,
        } satisfies EmbeddingWriteKey,
        vector: vectors[j],
        currentFileHash: b.contentHash,
      })),
    );
    written += batch.length;
    // Drop string payloads promptly after durable write.
    for (const item of batch) {
      (item as { text: string }).text = "";
    }
  }

  items.length = 0;
  return { written, bytes };
}
