/**
 * Index transaction checkpoints and rollback helpers (sverklo-1ht.6.2).
 *
 * Durable indexing boundaries:
 * - `transaction_open` — BEGIN covering discovery deletions, file work, fingerprint
 * - `file_replace` — SAVEPOINT per file (chunk/ref delete + rewrite + embeds)
 * - `file_release` — RELEASE after successful per-file work
 * - `fingerprint` — stamp provider fingerprint before COMMIT
 * - `commit` — COMMIT; graph/PageRank run after (best-effort / separate)
 *
 * Rollback failures must never be swallowed — they surface as
 * {@link ResourceError} `INDEX_TRANSACTION_FAILED`.
 */

import { ResourceError } from "../utils/resource-errors.js";

/** Named checkpoints for diagnostics and tests. */
export const INDEX_CHECKPOINTS = {
  discovery: "discovery",
  transactionOpen: "transaction_open",
  fileReplace: "file_replace",
  parseEmbed: "parse_embed",
  fileRelease: "file_release",
  fingerprint: "fingerprint",
  commit: "commit",
  graph: "graph",
} as const;

export type IndexCheckpoint =
  (typeof INDEX_CHECKPOINTS)[keyof typeof INDEX_CHECKPOINTS];

export const FILE_SAVEPOINT = "index_file";

export interface SqlExec {
  exec(sql: string): unknown;
}

function errorMeta(err: unknown): { name: string; message: string } {
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { name: "UNKNOWN", message: String(err) };
}

/**
 * ROLLBACK an open transaction. On SQLite failure, throw INDEX_TRANSACTION_FAILED
 * (never silent). When `originalError` is set, it is retained in `cause` / details.
 */
export function rollbackOpenTransaction(
  db: SqlExec,
  options: {
    operation: string;
    originalError?: unknown;
    checkpoint?: IndexCheckpoint;
  },
): void {
  try {
    db.exec("ROLLBACK");
  } catch (rollbackErr) {
    throw new ResourceError("INDEX_TRANSACTION_FAILED", {
      operation: options.operation,
      message:
        "SQLite ROLLBACK failed after an indexing error; " +
        "transaction state may be inconsistent",
      cause:
        options.originalError instanceof Error
          ? options.originalError
          : rollbackErr instanceof Error
            ? rollbackErr
            : undefined,
      details: {
        rollback_failed: true,
        checkpoint: options.checkpoint ?? INDEX_CHECKPOINTS.transactionOpen,
        rollback_error: errorMeta(rollbackErr),
        original_error:
          options.originalError !== undefined
            ? errorMeta(options.originalError)
            : undefined,
      },
    });
  }
}

/**
 * ROLLBACK TO SAVEPOINT + RELEASE. Surfaces savepoint rollback failures as
 * INDEX_TRANSACTION_FAILED.
 */
export function rollbackFileSavepoint(
  db: SqlExec,
  options: {
    operation: string;
    originalError?: unknown;
    savepoint?: string;
  },
): void {
  const name = options.savepoint ?? FILE_SAVEPOINT;
  try {
    db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
    db.exec(`RELEASE SAVEPOINT ${name}`);
  } catch (rollbackErr) {
    throw new ResourceError("INDEX_TRANSACTION_FAILED", {
      operation: options.operation,
      message:
        `SQLite SAVEPOINT rollback failed for ${name}; ` +
        "prior file-owned graph may not have been restored",
      cause:
        options.originalError instanceof Error
          ? options.originalError
          : rollbackErr instanceof Error
            ? rollbackErr
            : undefined,
      details: {
        rollback_failed: true,
        checkpoint: INDEX_CHECKPOINTS.fileReplace,
        savepoint: name,
        rollback_error: errorMeta(rollbackErr),
        original_error:
          options.originalError !== undefined
            ? errorMeta(options.originalError)
            : undefined,
      },
    });
  }
}

/** Wrap a non-resource failure as INDEX_TRANSACTION_FAILED for caller-visible abort. */
export function indexTransactionFailed(
  operation: string,
  message: string,
  cause: unknown,
  details?: Record<string, unknown>,
): ResourceError {
  return new ResourceError("INDEX_TRANSACTION_FAILED", {
    operation,
    message,
    cause: cause instanceof Error ? cause : undefined,
    details: {
      ...details,
      original_error: cause !== undefined ? errorMeta(cause) : undefined,
    },
  });
}
