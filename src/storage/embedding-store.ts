import type { Database, Statement } from "./database.js";
import { ResourceError } from "../utils/resource-errors.js";

export interface EmbeddingWithMeta {
  chunk_id: number;
  vector: Float32Array;
  chunk_type: string;
  file_id: number;
}

export interface EmbeddingIterateOptions {
  /**
   * Checked between rows. When aborted, iteration throws INDEX_CANCELLED
   * and releases the underlying statement cursor.
   */
  signal?: AbortSignal;
  /** When set, only rows whose chunk type is in this list are yielded. */
  chunkTypes?: readonly string[];
  /** When set, only rows whose file_id is in this list are yielded. */
  fileIds?: readonly number[];
}

export interface EmbeddingBatchIterateOptions extends EmbeddingIterateOptions {
  /** Max rows per yielded batch. Must be a positive finite integer. Default 256. */
  batchSize?: number;
}

type EmbeddingMetaRow = {
  chunk_id: number;
  vector: Buffer;
  chunk_type: string;
  file_id: number;
};

type EmbeddingOnlyRow = {
  chunk_id: number;
  vector: Buffer;
};

function copyVector(buf: Buffer): Float32Array {
  const arr = new Float32Array(buf.byteLength / 4);
  const view = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  arr.set(view);
  return arr;
}

function decodeWithMeta(row: EmbeddingMetaRow): EmbeddingWithMeta {
  return {
    chunk_id: row.chunk_id,
    vector: copyVector(row.vector),
    chunk_type: row.chunk_type,
    file_id: row.file_id,
  };
}

function assertPositiveBatchSize(batchSize: number): number {
  if (!Number.isFinite(batchSize) || !Number.isInteger(batchSize) || batchSize <= 0) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }
  return batchSize;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ResourceError("INDEX_CANCELLED", {
      message: "Embedding iteration cancelled",
      cause: signal.reason,
      operation: "embedding_iterate",
    });
  }
}

/**
 * Build a stable ORDER BY chunk_id query with optional IN filters.
 * Placeholders are positional and returned alongside the SQL.
 */
function buildMetaQuery(
  chunkTypes: readonly string[] | undefined,
  fileIds: readonly number[] | undefined
): { sql: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (chunkTypes && chunkTypes.length > 0) {
    clauses.push(`c.type IN (${chunkTypes.map(() => "?").join(",")})`);
    params.push(...chunkTypes);
  }
  if (fileIds && fileIds.length > 0) {
    clauses.push(`c.file_id IN (${fileIds.map(() => "?").join(",")})`);
    params.push(...fileIds);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT e.chunk_id, e.vector, c.type AS chunk_type, c.file_id
    FROM embeddings e
    JOIN chunks c ON c.id = e.chunk_id
    ${where}
    ORDER BY e.chunk_id ASC
  `;
  return { sql, params };
}

export class EmbeddingStore {
  private insertStmt: Statement;
  private getStmt: Statement;
  private getAllStmt: Statement;
  private getAllWithMetaStmt: Statement;
  private deleteByChunkStmt: Statement;

  constructor(private db: Database) {
    this.insertStmt = db.prepare(
      "INSERT OR REPLACE INTO embeddings (chunk_id, vector) VALUES (?, ?)"
    );
    this.getStmt = db.prepare(
      "SELECT vector FROM embeddings WHERE chunk_id = ?"
    );
    this.getAllStmt = db.prepare(
      "SELECT chunk_id, vector FROM embeddings ORDER BY chunk_id ASC"
    );
    this.getAllWithMetaStmt = db.prepare(
      // JOIN against chunks once so callers can scope-filter / type-bucket
      // without a per-row chunkStore.getById round-trip. Used by the
      // broadcast vector-search path (search/investigate.ts).
      // ORDER BY keeps iterate/getAllWithMeta equivalent for small fixtures.
      `SELECT e.chunk_id, e.vector, c.type AS chunk_type, c.file_id
       FROM embeddings e
       JOIN chunks c ON c.id = e.chunk_id
       ORDER BY e.chunk_id ASC`
    );
    this.deleteByChunkStmt = db.prepare(
      "DELETE FROM embeddings WHERE chunk_id = ?"
    );
  }

  insert(chunkId: number, vector: Float32Array): void {
    // Respect byteOffset/byteLength so a view into a larger ArrayBuffer
    // does not silently persist sibling floats.
    this.insertStmt.run(
      chunkId,
      Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
    );
  }

  get(chunkId: number): Float32Array | undefined {
    const row = this.getStmt.get(chunkId) as
      | { vector: Buffer }
      | undefined;
    if (!row) return undefined;
    return new Float32Array(
      row.vector.buffer,
      row.vector.byteOffset,
      row.vector.byteLength / 4
    );
  }

  getAll(): Map<number, Float32Array> {
    const map = new Map<number, Float32Array>();
    const rows = this.getAllStmt.all() as EmbeddingOnlyRow[];
    for (const row of rows) {
      map.set(row.chunk_id, copyVector(row.vector));
    }
    return map;
  }

  /**
   * Broadcast scan that JOINs embeddings with chunk metadata in one
   * SQLite query. Avoids the N+1 pattern in callers that need to
   * score every vector AND know each chunk's type/file_id (e.g. the
   * runVectorSplit code/doc split in search/investigate.ts).
   *
   * Prefer {@link iterateWithMeta} on the normal retrieval path so the
   * full result set is never materialized as one array.
   */
  getAllWithMeta(): EmbeddingWithMeta[] {
    const rows = this.getAllWithMetaStmt.all() as EmbeddingMetaRow[];
    const out: EmbeddingWithMeta[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      out[i] = decodeWithMeta(rows[i]);
    }
    return out;
  }

  /**
   * Incremental embedding+meta reader. Yields one decoded row at a time
   * from a live SQLite cursor — no intermediate EmbeddingWithMeta[] for
   * the full table.
   *
   * Ordering: ascending `chunk_id` (stable, matches getAllWithMeta).
   * Cleanup: the underlying cursor is released on normal completion,
   * thrown errors, AbortSignal abort, and early `break`/`return`.
   */
  *iterateWithMeta(
    options: EmbeddingIterateOptions = {}
  ): Generator<EmbeddingWithMeta, void, undefined> {
    throwIfAborted(options.signal);
    const { sql, params } = buildMetaQuery(options.chunkTypes, options.fileIds);
    // Keep an explicit statement reference so GC cannot finalize mid-iterate
    // (node:sqlite issue #57493).
    const stmt = this.db.prepare(sql);
    const raw = stmt.iterate(...params) as IterableIterator<EmbeddingMetaRow>;
    try {
      while (true) {
        throwIfAborted(options.signal);
        const next = raw.next();
        if (next.done) break;
        yield decodeWithMeta(next.value);
      }
    } finally {
      try {
        raw.return?.(undefined);
      } catch {
        /* ignore double-close */
      }
      void stmt;
    }
  }

  /**
   * Chunked reader: yields bounded arrays of at most `batchSize` rows
   * without ever assembling the full table into one array.
   */
  *iterateWithMetaBatches(
    options: EmbeddingBatchIterateOptions = {}
  ): Generator<EmbeddingWithMeta[], void, undefined> {
    const batchSize = assertPositiveBatchSize(options.batchSize ?? 256);
    let batch: EmbeddingWithMeta[] = [];
    for (const row of this.iterateWithMeta(options)) {
      batch.push(row);
      if (batch.length >= batchSize) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) yield batch;
  }

  delete(chunkId: number): void {
    this.deleteByChunkStmt.run(chunkId);
  }

  count(): number {
    return (
      this.db.prepare("SELECT COUNT(*) as c FROM embeddings").get() as {
        c: number;
      }
    ).c;
  }

  /**
   * Read the dimension of one stored vector (any row). Returns null if
   * the table is empty. Used by sverklo doctor / status to surface
   * dim mismatches against the configured provider (#59 / #60).
   *
   * Cheap: SELECT … LIMIT 1, then divide blob length by 4 (Float32).
   */
  dimensionsObserved(): number | null {
    const row = this.db
      .prepare("SELECT length(vector) AS bytes FROM embeddings LIMIT 1")
      .get() as { bytes: number } | undefined;
    if (!row || row.bytes === 0) return null;
    return Math.floor(row.bytes / 4);
  }
}
