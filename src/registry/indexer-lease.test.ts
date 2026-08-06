import { describe, it, expect } from "vitest";
import {
  IndexerPoolEntry,
  withIndexerLease,
} from "./indexer-lease.js";
import { ResourceError } from "../utils/resource-errors.js";

describe("IndexerPoolEntry lease state machine (sverklo-1ht.3.1)", () => {
  it("starts idle and transitions idle→active→idle around leases", () => {
    const transitions: string[] = [];
    const entry = new IndexerPoolEntry({
      repoKey: "/repo",
      onTransition: (from, to, reason) => {
        transitions.push(`${from}->${to}:${reason}`);
      },
    });
    expect(entry.getState()).toBe("idle");
    const a = entry.acquireLease();
    expect(entry.getState()).toBe("active");
    expect(entry.getLeaseCount()).toBe(1);
    const b = entry.acquireLease();
    expect(entry.getLeaseCount()).toBe(2);
    a.release();
    expect(entry.getState()).toBe("active");
    expect(entry.getLeaseCount()).toBe(1);
    b.release();
    expect(entry.getState()).toBe("idle");
    expect(entry.getLeaseCount()).toBe(0);
    expect(transitions).toEqual([
      "idle->active:lease_acquired",
      "active->idle:last_lease_released",
    ]);
  });

  it("treats double release as harmless and never underflows", () => {
    const entry = new IndexerPoolEntry({ repoKey: "/repo" });
    const lease = entry.acquireLease();
    lease.release();
    lease.release();
    lease.release();
    expect(entry.getLeaseCount()).toBe(0);
    expect(entry.getState()).toBe("idle");
  });

  it("refuses eviction while leased", () => {
    const entry = new IndexerPoolEntry({ repoKey: "/repo" });
    entry.acquireLease();
    expect(() => entry.beginEviction()).toThrow(ResourceError);
    try {
      entry.beginEviction();
    } catch (err) {
      expect((err as ResourceError).code).toBe("INDEXER_CLOSING");
      expect(entry.getState()).toBe("active");
    }
  });

  it("allows eviction only when leaseCount is zero", () => {
    const entry = new IndexerPoolEntry({ repoKey: "/repo" });
    const lease = entry.acquireLease();
    lease.release();
    entry.beginEviction();
    expect(entry.getState()).toBe("evicting");
    entry.beginEviction(); // idempotent
    expect(entry.getState()).toBe("evicting");
  });

  it("rejects acquire against evicting / closed / failed", () => {
    const evicting = new IndexerPoolEntry({ repoKey: "/a" });
    evicting.beginEviction();
    expect(() => evicting.acquireLease()).toThrow(ResourceError);
    try {
      evicting.acquireLease();
    } catch (err) {
      expect((err as ResourceError).code).toBe("INDEXER_CLOSING");
    }

    const closed = new IndexerPoolEntry({ repoKey: "/b" });
    closed.close();
    expect(() => closed.acquireLease()).toThrow(ResourceError);
    closed.close(); // idempotent
    expect(closed.getState()).toBe("closed");

    const failed = new IndexerPoolEntry({ repoKey: "/c" });
    failed.markFailed("boom");
    expect(failed.getState()).toBe("failed");
    expect(() => failed.acquireLease()).toThrow(ResourceError);
    expect(() => failed.assertUsable()).toThrow(ResourceError);
  });

  it("close clears lease ids so late releases stay no-ops", () => {
    const entry = new IndexerPoolEntry({ repoKey: "/repo" });
    const lease = entry.acquireLease();
    entry.close();
    expect(entry.getLeaseCount()).toBe(0);
    expect(entry.getState()).toBe("closed");
    lease.release();
    expect(entry.getLeaseCount()).toBe(0);
  });

  it("updates lastUsedAtMs on acquire and release", () => {
    let t = 1_000;
    const entry = new IndexerPoolEntry({
      repoKey: "/repo",
      now: () => t,
    });
    expect(entry.getSnapshot().lastUsedAtMs).toBe(1_000);
    t = 2_000;
    const lease = entry.acquireLease();
    expect(entry.getSnapshot().lastUsedAtMs).toBe(2_000);
    t = 3_000;
    lease.release();
    expect(entry.getSnapshot().lastUsedAtMs).toBe(3_000);
  });

  it("withIndexerLease always releases in finally (success and throw)", async () => {
    const entry = new IndexerPoolEntry({ repoKey: "/repo" });
    await withIndexerLease(entry, async () => {
      expect(entry.getLeaseCount()).toBe(1);
      return 42;
    });
    expect(entry.getLeaseCount()).toBe(0);

    await expect(
      withIndexerLease(entry, async () => {
        expect(entry.getLeaseCount()).toBe(1);
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(entry.getLeaseCount()).toBe(0);
  });
});
