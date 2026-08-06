/**
 * Bounded wait for initial repository indexing (sverklo-rag).
 *
 * Keeps MCP tool handlers from hanging unbounded on a cold index while
 * still distinguishing "still indexing" from a sticky indexing failure.
 */

import type { Indexer } from "../indexer/indexer.js";
import type { IndexStatus } from "../types/index.js";

export const DEFAULT_INDEX_WAIT_MS = 5_000;

/**
 * Parse the optional cold-index wait bound without silently changing operator
 * intent. An invalid value is a startup/request configuration error rather
 * than an invitation to wait for an unexpected duration.
 */
export function parseIndexWaitTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_INDEX_WAIT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new Error(
      `INDEX_WAIT_CONFIG_INVALID: SVERKLO_INDEX_WAIT_MS must be a non-negative integer, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

export type IndexWaitOutcome =
  | { kind: "ready" }
  | {
      kind: "in_progress";
      elapsedMs: number;
      timeoutMs: number;
      status: IndexStatus;
    }
  | {
      kind: "failed";
      error: unknown;
      status: IndexStatus;
    };

export interface WaitForIndexReadyOptions {
  timeoutMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable delay (defaults to setTimeout). */
  delay?: (ms: number) => Promise<void>;
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True when a resolved wait still looks like a failed/empty cold index.
 * Pool paths often `.catch` indexing errors so `wait()` resolves anyway;
 * treat "never indexed, not indexing, empty" as failure rather than ready.
 */
export function looksLikeFailedColdIndex(status: IndexStatus): boolean {
  return (
    !status.indexing &&
    status.lastIndexedAt === null &&
    status.fileCount === 0 &&
    status.chunkCount === 0
  );
}

/**
 * Await `wait()` up to `timeoutMs`. On timeout, return an in-progress
 * outcome while work is still pending. If wait rejects, or resolves into
 * an empty never-indexed status, surface failure.
 */
export async function waitForIndexReady(
  indexer: Indexer,
  wait: () => Promise<void>,
  opts: WaitForIndexReadyOptions = {},
): Promise<IndexWaitOutcome> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_INDEX_WAIT_MS;
  const now = opts.now ?? Date.now;
  const delay = opts.delay ?? defaultDelay;
  const started = now();

  let settled: "ready" | "failed" | null = null;
  let failure: unknown;

  const waitPromise = wait().then(
    () => {
      settled = "ready";
    },
    (err: unknown) => {
      settled = "failed";
      failure = err;
    },
  );

  await Promise.race([waitPromise, delay(timeoutMs)]);

  if (settled === "failed") {
    return {
      kind: "failed",
      error: failure,
      status: indexer.getStatus(),
    };
  }

  if (settled === "ready") {
    const status = indexer.getStatus();
    if (looksLikeFailedColdIndex(status)) {
      return {
        kind: "failed",
        error: new Error(
          `Indexing finished without producing an index for "${status.projectName}". ` +
            `Check logs for the underlying indexing failure.`,
        ),
        status,
      };
    }
    return { kind: "ready" };
  }

  const status = indexer.getStatus();
  if (status.indexing) {
    return {
      kind: "in_progress",
      elapsedMs: Math.max(0, now() - started),
      timeoutMs,
      status,
    };
  }

  // Race: indexing may not have flipped `indexing` yet, or it finished in
  // the same tick as the timeout. Give the wait promise a brief chance.
  await Promise.race([waitPromise, delay(25)]);
  if (settled === "failed") {
    return {
      kind: "failed",
      error: failure,
      status: indexer.getStatus(),
    };
  }
  if (settled === "ready") {
    const readyStatus = indexer.getStatus();
    if (looksLikeFailedColdIndex(readyStatus)) {
      return {
        kind: "failed",
        error: new Error(
          `Indexing finished without producing an index for "${readyStatus.projectName}". ` +
            `Check logs for the underlying indexing failure.`,
        ),
        status: readyStatus,
      };
    }
    return { kind: "ready" };
  }

  // Wait still pending → report in-progress rather than falling through to
  // an unmarked partial answer (sverklo-rag).
  return {
    kind: "in_progress",
    elapsedMs: Math.max(0, now() - started),
    timeoutMs,
    status: indexer.getStatus(),
  };
}

/** User-facing text for an in-progress cold index (not an error). */
export function formatIndexInProgress(outcome: {
  elapsedMs: number;
  timeoutMs: number;
  status: IndexStatus;
}): string {
  const { status, elapsedMs, timeoutMs } = outcome;
  const progress = status.progress;
  const progressLine =
    progress && progress.total > 0
      ? `Progress: ${progress.done}/${progress.total} files indexed.`
      : status.fileCount > 0
        ? `Progress: ${status.fileCount} files visible so far (initial scan still running).`
        : "Progress: initial scan starting.";

  return [
    "INDEXING_IN_PROGRESS",
    `Repository "${status.projectName}" is still building its index.`,
    progressLine,
    `Elapsed: ${Math.round(elapsedMs)} ms (wait bound ${timeoutMs} ms).`,
    "This is not a failure — poll `status` / `get_indexing_status` until `indexing` is false, then retry the tool.",
    "Partial search results are not served unmarked; wait for the index to finish for complete answers.",
  ].join("\n");
}
