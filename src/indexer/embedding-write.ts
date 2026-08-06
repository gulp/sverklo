/**
 * Idempotent embedding writes (sverklo-1ht.4.2).
 *
 * Keys work by (file_id, content_hash, chunk_id). Retries of the same key
 * update the same embeddings row exactly once (INSERT OR REPLACE on
 * chunk_id). Stale keys (content_hash ≠ current file hash) are skipped
 * rather than writing orphan vectors. SQLite busy is retried only before
 * the mutation commits, with attempt/delay logging.
 */

import type { EmbeddingStore } from "../storage/embedding-store.js";
import {
  isSqliteBusyError,
  nextSqliteBusyDelayMs,
} from "../utils/resource-errors.js";
import { log } from "../utils/logger.js";

export interface EmbeddingWriteKey {
  fileId: number;
  contentHash: string;
  chunkId: number;
}

export type EmbeddingWriteOutcome = "written" | "skipped_stale";

export interface EmbeddingWriteOptions {
  /**
   * Current on-disk file content hash. When set and different from
   * `key.contentHash`, the write is skipped (stale work item).
   */
  currentFileHash?: string;
  /** Test seam for busy-retry delays. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam to inject transient busy errors before success. */
  beforeWrite?: (attempt: number) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function embeddingWriteDedupeKey(key: EmbeddingWriteKey): string {
  return `${key.fileId}:${key.contentHash}:${key.chunkId}`;
}

/**
 * Write one embedding vector idempotently.
 *
 * - Same (fileId, contentHash, chunkId) → replaces the same row (no dupes).
 * - Stale contentHash vs currentFileHash → skipped.
 * - SQLITE_BUSY → bounded backoff (25/50/100 ms, max 3 attempts) before giving up.
 */
export async function writeEmbeddingIdempotent(
  store: EmbeddingStore,
  key: EmbeddingWriteKey,
  vector: Float32Array,
  options: EmbeddingWriteOptions = {}
): Promise<EmbeddingWriteOutcome> {
  if (
    options.currentFileHash !== undefined &&
    options.currentFileHash !== key.contentHash
  ) {
    return "skipped_stale";
  }

  const sleep = options.sleep ?? defaultSleep;
  let attempt = 1;
  for (;;) {
    try {
      options.beforeWrite?.(attempt);
      // Mutation happens here — busy retries only wrap this call.
      store.insert(key.chunkId, vector);
      return "written";
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      const delay = nextSqliteBusyDelayMs(attempt);
      if (delay === null) throw err;
      log(
        `[embedding-write] SQLITE_BUSY chunk_id=${key.chunkId} ` +
          `file_id=${key.fileId} attempt=${attempt} backoff_ms=${delay}`
      );
      await sleep(delay);
      attempt += 1;
    }
  }
}

/**
 * Apply a batch of embedding writes, collapsing duplicate keys so a
 * retried/replayed delivery cannot multiply rows. Last vector for a
 * given dedupe key wins (matches INSERT OR REPLACE semantics).
 */
export async function writeEmbeddingBatchIdempotent(
  store: EmbeddingStore,
  items: ReadonlyArray<{
    key: EmbeddingWriteKey;
    vector: Float32Array;
    currentFileHash?: string;
  }>,
  options: Omit<EmbeddingWriteOptions, "currentFileHash"> = {}
): Promise<{ written: number; skipped_stale: number; unique_keys: number }> {
  const collapsed = new Map<
    string,
    { key: EmbeddingWriteKey; vector: Float32Array; currentFileHash?: string }
  >();
  for (const item of items) {
    collapsed.set(embeddingWriteDedupeKey(item.key), item);
  }

  let written = 0;
  let skipped_stale = 0;
  for (const item of collapsed.values()) {
    const outcome = await writeEmbeddingIdempotent(store, item.key, item.vector, {
      ...options,
      currentFileHash: item.currentFileHash,
    });
    if (outcome === "written") written += 1;
    else skipped_stale += 1;
  }
  return { written, skipped_stale, unique_keys: collapsed.size };
}
