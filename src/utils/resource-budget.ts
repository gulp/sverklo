import { ResourceError, type ResourceErrorCode } from "./resource-errors.js";
import type { ResourceConfig } from "./resource-config.js";

/** Hard limits are admission gates; gauges are measurements only. */
export const RESOURCE_LIMIT_SEMANTICS = Object.freeze({
  residentIndexers: "hard",
  embeddingItems: "hard",
  embeddingBytes: "hard",
  retrievalCandidates: "hard",
  requestDeadline: "hard",
  sqliteCacheMb: "gauge",
} as const);

export const DEFAULT_RESOURCE_DEADLINE_MS = 30_000;

export interface ResourceBudgetValues {
  maxResidentIndexers: number;
  embedMaxItems: number;
  embedMaxBytes: number;
  retrievalMaxCandidates: number;
  requestDeadlineMs: number;
  sqliteCacheMb: number;
}

export interface AdmissionUsage {
  residentIndexers?: number;
  queueItems?: number;
  queueBytes?: number;
  retrievalCandidates?: number;
  deadlineAt?: number;
}

export interface BudgetSnapshot extends ResourceBudgetValues {
  residentIndexers: number;
  queueItems: number;
  queueBytes: number;
  leaseOwners: number;
}

export type AdmissionResult =
  | { admitted: true; snapshot: BudgetSnapshot }
  | { admitted: false; code: ResourceErrorCode; snapshot: BudgetSnapshot };

function positiveFinite(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive finite number`);
  }
  return value;
}

function nonNegative(value: number | undefined, field: string): number {
  const n = value ?? 0;
  if (!Number.isFinite(n) || n < 0) throw new TypeError(`${field} must be non-negative`);
  return n;
}

/**
 * Single in-process owner for resource admission. It does not evict or
 * silently reduce work; callers receive a stable ResourceError code instead.
 */
export class ResourceBudget {
  readonly values: ResourceBudgetValues;
  private resident = 0;
  private queueItems = 0;
  private queueBytes = 0;
  private readonly leases = new Set<string>();

  constructor(config: ResourceConfig, requestDeadlineMs = DEFAULT_RESOURCE_DEADLINE_MS) {
    this.values = Object.freeze({
      maxResidentIndexers: positiveFinite(config.maxResidentIndexers, "maxResidentIndexers"),
      embedMaxItems: positiveFinite(config.embedMaxItems, "embedMaxItems"),
      embedMaxBytes: positiveFinite(config.embedMaxBytes, "embedMaxBytes"),
      retrievalMaxCandidates: positiveFinite(config.retrievalMaxCandidates, "retrievalMaxCandidates"),
      requestDeadlineMs: positiveFinite(requestDeadlineMs, "requestDeadlineMs"),
      sqliteCacheMb: positiveFinite(config.sqliteCacheMb, "sqliteCacheMb"),
    });
  }

  snapshot(): BudgetSnapshot {
    return {
      ...this.values,
      residentIndexers: this.resident,
      queueItems: this.queueItems,
      queueBytes: this.queueBytes,
      leaseOwners: this.leases.size,
    };
  }

  /** Check all hard limits in deterministic precedence order without mutation. */
  admit(usage: AdmissionUsage = {}): AdmissionResult {
    const resident = nonNegative(usage.residentIndexers, "residentIndexers");
    const items = nonNegative(usage.queueItems, "queueItems");
    const bytes = nonNegative(usage.queueBytes, "queueBytes");
    const candidates = nonNegative(usage.retrievalCandidates, "retrievalCandidates");
    const now = Date.now();
    const limits: Array<[boolean, ResourceErrorCode]> = [
      [usage.deadlineAt !== undefined && now >= usage.deadlineAt, "RESOURCE_DEADLINE"],
      [this.resident + resident > this.values.maxResidentIndexers, "POOL_CAPACITY"],
      [this.queueItems + items > this.values.embedMaxItems, "EMBED_QUEUE_FULL"],
      [this.queueBytes + bytes > this.values.embedMaxBytes, "EMBED_QUEUE_FULL"],
      [candidates > this.values.retrievalMaxCandidates, "RETRIEVAL_BUDGET_EXCEEDED"],
    ];
    const failure = limits.find(([hit]) => hit)?.[1];
    const snapshot = this.snapshot();
    return failure ? { admitted: false, code: failure, snapshot } : { admitted: true, snapshot };
  }

  requireAdmission(usage: AdmissionUsage = {}): BudgetSnapshot {
    const result = this.admit(usage);
    if (!result.admitted) {
      throw new ResourceError(result.code, {
        operation: "resource_admission",
        details: { limits: this.values, snapshot: result.snapshot },
      });
    }
    return result.snapshot;
  }

  acquireLease(owner: string): void {
    if (!owner) throw new TypeError("owner must be non-empty");
    if (this.leases.has(owner)) return;
    this.requireAdmission({ residentIndexers: 1 });
    this.leases.add(owner);
    this.resident += 1;
  }

  releaseLease(owner: string): void {
    if (!this.leases.delete(owner)) return;
    this.resident = Math.max(0, this.resident - 1);
  }

  transferLease(from: string, to: string): void {
    if (!this.leases.has(from)) {
      throw new ResourceError("INDEXER_CLOSING", { operation: "lease_transfer" });
    }
    if (!to) throw new TypeError("to owner must be non-empty");
    if (from === to) return;
    this.leases.delete(from);
    this.leases.add(to);
  }

  reserveEmbedding(items: number, bytes: number): void {
    this.requireAdmission({ queueItems: items, queueBytes: bytes });
    this.queueItems += nonNegative(items, "items");
    this.queueBytes += nonNegative(bytes, "bytes");
  }

  releaseEmbedding(items: number, bytes: number): void {
    this.queueItems = Math.max(0, this.queueItems - nonNegative(items, "items"));
    this.queueBytes = Math.max(0, this.queueBytes - nonNegative(bytes, "bytes"));
  }

  assertRetrievalBudget(candidates: number): void {
    this.requireAdmission({ retrievalCandidates: candidates });
  }

  assertDeadline(deadlineAt: number): void {
    this.requireAdmission({ deadlineAt });
  }

  assertNotCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ResourceError("INDEX_CANCELLED", { operation: "resource_admission" });
    }
  }

}
