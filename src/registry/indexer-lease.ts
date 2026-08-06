/**
 * Lease-safe indexer entry state machine (sverklo-1ht.3.1).
 *
 * States: active | idle | evicting | closed | failed
 *
 * Invariants:
 * - leaseCount never underflows
 * - double release is a no-op
 * - a leased entry cannot enter eviction
 * - acquire against closed/evicting/failed rejects with INDEXER_CLOSING
 * - callers must release in finally (enforced by convention + handle API)
 */

import { randomUUID } from "node:crypto";
import { ResourceError } from "../utils/resource-errors.js";

export type IndexerEntryState =
  | "active"
  | "idle"
  | "evicting"
  | "closed"
  | "failed";

export interface IndexerLease {
  readonly leaseId: string;
  readonly repoKey: string;
  readonly acquiredAtMs: number;
  /** Idempotent. Safe to call more than once or after entry close. */
  release(): void;
}

export interface IndexerPoolEntrySnapshot {
  repoKey: string;
  state: IndexerEntryState;
  leaseCount: number;
  lastUsedAtMs: number;
  createdAtMs: number;
}

export interface IndexerPoolEntryOptions {
  repoKey: string;
  now?: () => number;
  /** Optional hook for lifecycle telemetry. */
  onTransition?: (
    from: IndexerEntryState,
    to: IndexerEntryState,
    reason: string
  ) => void;
}

/**
 * One resident indexer slot. Does not own the Indexer instance itself —
 * IndexerPool (or a later bead) attaches the concrete indexer separately.
 */
export class IndexerPoolEntry {
  readonly repoKey: string;
  private readonly now: () => number;
  private readonly onTransition?: IndexerPoolEntryOptions["onTransition"];
  private state: IndexerEntryState = "idle";
  private leaseCount = 0;
  private readonly liveLeases = new Set<string>();
  private lastUsedAtMs: number;
  private readonly createdAtMs: number;

  constructor(options: IndexerPoolEntryOptions) {
    if (!options.repoKey) throw new TypeError("repoKey must be non-empty");
    this.repoKey = options.repoKey;
    this.now = options.now ?? Date.now;
    this.onTransition = options.onTransition;
    this.createdAtMs = this.now();
    this.lastUsedAtMs = this.createdAtMs;
  }

  getSnapshot(): IndexerPoolEntrySnapshot {
    return {
      repoKey: this.repoKey,
      state: this.state,
      leaseCount: this.leaseCount,
      lastUsedAtMs: this.lastUsedAtMs,
      createdAtMs: this.createdAtMs,
    };
  }

  getState(): IndexerEntryState {
    return this.state;
  }

  getLeaseCount(): number {
    return this.leaseCount;
  }

  /**
   * Atomically acquire a lease. Rejects closed / evicting / failed entries.
   * Transitions idle → active on the first lease.
   */
  acquireLease(): IndexerLease {
    if (
      this.state === "closed" ||
      this.state === "evicting" ||
      this.state === "failed"
    ) {
      throw new ResourceError("INDEXER_CLOSING", {
        message: `Cannot acquire lease for indexer in state=${this.state}`,
        repoKey: this.repoKey,
        operation: "indexer_lease_acquire",
        details: { ...this.getSnapshot() },
      });
    }

    const leaseId = randomUUID();
    this.liveLeases.add(leaseId);
    this.leaseCount = this.liveLeases.size;
    this.lastUsedAtMs = this.now();
    if (this.state === "idle") {
      this.transition("active", "lease_acquired");
    }

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      if (!this.liveLeases.delete(leaseId)) {
        // Already removed (e.g. force-close cleared leases) — still harmless.
        return;
      }
      this.leaseCount = this.liveLeases.size;
      this.lastUsedAtMs = this.now();
      if (
        this.leaseCount === 0 &&
        this.state === "active"
      ) {
        this.transition("idle", "last_lease_released");
      }
    };

    return {
      leaseId,
      repoKey: this.repoKey,
      acquiredAtMs: this.lastUsedAtMs,
      release,
    };
  }

  /**
   * Begin eviction. Refused when any lease is held — a leased entry cannot
   * enter eviction (acceptance criterion).
   */
  beginEviction(): void {
    if (this.leaseCount > 0) {
      throw new ResourceError("INDEXER_CLOSING", {
        message: "Cannot evict indexer while leases are held",
        repoKey: this.repoKey,
        operation: "indexer_begin_eviction",
        details: { ...this.getSnapshot() },
      });
    }
    if (this.state === "closed" || this.state === "failed") {
      throw new ResourceError("INDEXER_CLOSING", {
        message: `Cannot evict indexer in state=${this.state}`,
        repoKey: this.repoKey,
        operation: "indexer_begin_eviction",
        details: { ...this.getSnapshot() },
      });
    }
    if (this.state === "evicting") return; // idempotent
    this.transition("evicting", "begin_eviction");
  }

  /**
   * Mark the entry failed (e.g. close/cleanup error). Rejects new leases.
   * Existing leases may still release idempotently.
   */
  markFailed(reason = "failed"): void {
    if (this.state === "closed") return;
    if (this.state === "failed") return;
    this.transition("failed", reason);
  }

  /**
   * Terminal close. Idempotent. Clears outstanding lease ids so counts
   * cannot go negative if late releases arrive; those releases stay no-ops.
   */
  close(): void {
    if (this.state === "closed") return;
    this.liveLeases.clear();
    this.leaseCount = 0;
    this.transition("closed", "close");
  }

  /**
   * Assert the entry may still serve requests (not closed/evicting/failed).
   */
  assertUsable(operation = "indexer_use"): void {
    if (
      this.state === "closed" ||
      this.state === "evicting" ||
      this.state === "failed"
    ) {
      throw new ResourceError("INDEXER_CLOSING", {
        message: `Indexer not usable in state=${this.state}`,
        repoKey: this.repoKey,
        operation,
        details: { ...this.getSnapshot() },
      });
    }
  }

  private transition(to: IndexerEntryState, reason: string): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.onTransition?.(from, to, reason);
  }
}

/**
 * Helper: acquire, run, always release — the required finally pattern.
 */
export async function withIndexerLease<T>(
  entry: IndexerPoolEntry,
  fn: (lease: IndexerLease) => Promise<T> | T
): Promise<T> {
  const lease = entry.acquireLease();
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}
