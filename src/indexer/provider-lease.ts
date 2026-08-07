/**
 * Embedding provider lease sharing (sverklo-1ht.3.3).
 *
 * Shares one provider/model session across indexers when fingerprints
 * match; otherwise bounds residency like the indexer pool. Incompatible
 * providers are never silently substituted. Shutdown is idempotent;
 * failed cleanup quarantines the entry (INDEXER_CLOSE_FAILED).
 */

import { randomUUID } from "node:crypto";
import { ResourceError } from "../utils/resource-errors.js";
import { loadResourceConfig } from "../utils/resource-config.js";
import { recordResourceFailure } from "../telemetry/resource-diagnostics.js";
import type {
  EmbeddingFingerprint,
  EmbeddingProvider,
} from "./embedding-providers.js";
import { fingerprintOf } from "./embedding-providers.js";

export type ProviderEntryState =
  | "active"
  | "idle"
  | "evicting"
  | "closed"
  | "failed";

/** Optional dispose hook — providers without native teardown no-op. */
export type ClosableEmbeddingProvider = EmbeddingProvider & {
  close?: () => void | Promise<void>;
};

export interface ProviderLease {
  readonly leaseId: string;
  readonly fingerprint: EmbeddingFingerprint;
  readonly provider: EmbeddingProvider;
  readonly acquiredAtMs: number;
  /** Idempotent. */
  release(): void;
}

export interface ProviderPoolEntrySnapshot {
  fingerprint_key: string;
  fingerprint: EmbeddingFingerprint;
  state: ProviderEntryState;
  lease_count: number;
  last_used_at_ms: number;
}

export interface ProviderLeasePoolSnapshot {
  max_resident: number;
  resident: number;
  entries: ProviderPoolEntrySnapshot[];
}

export function fingerprintKey(fp: EmbeddingFingerprint): string {
  return `${fp.provider}::${fp.dimensions}`;
}

export function fingerprintsCompatible(
  a: EmbeddingFingerprint,
  b: EmbeddingFingerprint
): boolean {
  return a.provider === b.provider && a.dimensions === b.dimensions;
}

interface InternalEntry {
  key: string;
  fingerprint: EmbeddingFingerprint;
  provider: ClosableEmbeddingProvider;
  state: ProviderEntryState;
  leases: Set<string>;
  lastUsedAtMs: number;
}

export interface ProviderLeasePoolOptions {
  /** Hard cap on resident provider sessions. Default: maxResidentIndexers. */
  maxResidentProviders?: number;
  now?: () => number;
}

/**
 * Process-scoped pool of embedding providers. Callers must release leases
 * in `finally` (see {@link withProviderLease}).
 */
export class ProviderLeasePool {
  private readonly maxResident: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, InternalEntry>();

  constructor(options: ProviderLeasePoolOptions = {}) {
    const configured =
      options.maxResidentProviders ??
      loadResourceConfig().maxResidentIndexers;
    if (!Number.isFinite(configured) || !Number.isInteger(configured) || configured <= 0) {
      throw new RangeError(
        `maxResidentProviders must be a positive integer, got ${configured}`
      );
    }
    this.maxResident = configured;
    this.now = options.now ?? Date.now;
  }

  getSnapshot(): ProviderLeasePoolSnapshot {
    return {
      max_resident: this.maxResident,
      resident: this.entries.size,
      entries: [...this.entries.values()].map((e) => ({
        fingerprint_key: e.key,
        fingerprint: { ...e.fingerprint },
        state: e.state,
        lease_count: e.leases.size,
        last_used_at_ms: e.lastUsedAtMs,
      })),
    };
  }

  /**
   * Acquire a lease for a provider session. If a usable entry with the
   * same fingerprint already exists, share it. Otherwise create via
   * `factory`, refusing to install when the produced fingerprint does
   * not match an optional `expected` fingerprint (no silent replace).
   */
  async acquire(
    factory: () => Promise<ClosableEmbeddingProvider>,
    expected?: EmbeddingFingerprint
  ): Promise<ProviderLease> {
    if (expected) {
      const existing = this.entries.get(fingerprintKey(expected));
      if (existing && this.isUsable(existing)) {
        return this.issueLease(existing);
      }
    }

    // Create first, then share-or-install (handles ollama auto-dim).
    const created = await factory();
    const actual = fingerprintOf(created);
    if (expected && !fingerprintsCompatible(expected, actual)) {
      await this.safeClose(created);
      throw new ResourceError("INDEXER_CLOSING", {
        message:
          `Provider factory produced incompatible fingerprint ` +
          `${fingerprintKey(actual)} (expected ${fingerprintKey(expected)}); ` +
          `refusing silent provider substitution`,
        operation: "provider_lease_acquire",
        details: { expected, actual },
      });
    }

    const key = fingerprintKey(actual);
    const existing = this.entries.get(key);
    if (existing && this.isUsable(existing)) {
      await this.safeClose(created);
      return this.issueLease(existing);
    }

    try {
      await this.ensureCapacity();
    } catch (error) {
      // The factory runs before capacity admission so its fingerprint can be
      // inspected. Never strand a native provider when the pool is full.
      await this.safeClose(created).catch(() => {});
      throw error;
    }

    const entry: InternalEntry = {
      key,
      fingerprint: actual,
      provider: created,
      state: "idle",
      leases: new Set(),
      lastUsedAtMs: this.now(),
    };
    this.entries.set(key, entry);
    return this.issueLease(entry);
  }

  /**
   * Release all idle providers and close them. Leased entries are left
   * alone. Idempotent.
   */
  async shutdownIdle(): Promise<void> {
    const idle = [...this.entries.values()].filter(
      (e) => e.state === "idle" && e.leases.size === 0
    );
    for (const entry of idle) {
      await this.evictEntry(entry, "shutdown_idle");
    }
  }

  /** Force-close one fingerprint key. Idempotent. */
  async closeFingerprint(fp: EmbeddingFingerprint): Promise<void> {
    const entry = this.entries.get(fingerprintKey(fp));
    if (!entry) return;
    await this.evictEntry(entry, "close_fingerprint");
  }

  private isUsable(entry: InternalEntry): boolean {
    return entry.state === "active" || entry.state === "idle";
  }

  private issueLease(entry: InternalEntry): ProviderLease {
    if (!this.isUsable(entry)) {
      throw new ResourceError("INDEXER_CLOSING", {
        message: `Cannot lease provider in state=${entry.state}`,
        operation: "provider_lease_acquire",
        details: { fingerprint: entry.fingerprint, state: entry.state },
      });
    }
    const leaseId = randomUUID();
    entry.leases.add(leaseId);
    entry.lastUsedAtMs = this.now();
    if (entry.state === "idle") entry.state = "active";

    let released = false;
    return {
      leaseId,
      fingerprint: { ...entry.fingerprint },
      provider: entry.provider,
      acquiredAtMs: entry.lastUsedAtMs,
      release: () => {
        if (released) return;
        released = true;
        if (!entry.leases.delete(leaseId)) return;
        entry.lastUsedAtMs = this.now();
        if (entry.leases.size === 0 && entry.state === "active") {
          entry.state = "idle";
        }
      },
    };
  }

  private async ensureCapacity(): Promise<void> {
    if (this.entries.size < this.maxResident) return;
    // Evict least-recently-used idle entry.
    const idle = [...this.entries.values()]
      .filter((e) => e.state === "idle" && e.leases.size === 0)
      .sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs);
    if (idle.length === 0) {
      throw new ResourceError("POOL_CAPACITY", {
        message: "No capacity for another embedding provider; all resident providers are leased",
        operation: "provider_lease_acquire",
        details: { ...this.getSnapshot() },
      });
    }
    await this.evictEntry(idle[0], "capacity");
  }

  private async evictEntry(entry: InternalEntry, reason: string): Promise<void> {
    if (entry.leases.size > 0) {
      throw new ResourceError("INDEXER_CLOSING", {
        message: "Cannot evict provider while leases are held",
        operation: "provider_lease_evict",
        details: { fingerprint: entry.fingerprint, reason, lease_count: entry.leases.size },
      });
    }
    if (entry.state === "closed" || entry.state === "failed") {
      this.entries.delete(entry.key);
      return;
    }
    entry.state = "evicting";
    try {
      await this.safeClose(entry.provider);
      entry.state = "closed";
      this.entries.delete(entry.key);
    } catch (err) {
      entry.state = "failed";
      recordResourceFailure("INDEXER_CLOSE_FAILED", "provider_close");
      throw new ResourceError("INDEXER_CLOSE_FAILED", {
        message: `Provider cleanup failed; entry quarantined (${fingerprintKey(entry.fingerprint)})`,
        operation: "provider_lease_evict",
        cause: err,
        details: { fingerprint: entry.fingerprint, reason },
      });
    }
  }

  private async safeClose(provider: ClosableEmbeddingProvider): Promise<void> {
    if (typeof provider.close !== "function") return;
    await provider.close();
  }
}

/** Acquire, run, always release. */
export async function withProviderLease<T>(
  pool: ProviderLeasePool,
  factory: () => Promise<ClosableEmbeddingProvider>,
  fn: (lease: ProviderLease) => Promise<T> | T,
  expected?: EmbeddingFingerprint
): Promise<T> {
  const lease = await pool.acquire(factory, expected);
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}

let sharedPool: ProviderLeasePool | null = null;

/** Process-wide pool used by Indexer instances. */
export function getSharedProviderLeasePool(): ProviderLeasePool {
  if (!sharedPool) sharedPool = new ProviderLeasePool();
  return sharedPool;
}

/** Test helper. */
export function resetSharedProviderLeasePoolForTest(): void {
  sharedPool = null;
}
