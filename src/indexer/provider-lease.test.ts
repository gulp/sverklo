import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ProviderLeasePool,
  fingerprintKey,
  fingerprintsCompatible,
  withProviderLease,
  resetSharedProviderLeasePoolForTest,
  type ClosableEmbeddingProvider,
} from "./provider-lease.js";
import type { EmbeddingFingerprint } from "./embedding-providers.js";
import { resetResourceConfigCache } from "../utils/resource-config.js";

function fakeProvider(
  name: string,
  dimensions: number,
  opts: { close?: () => void | Promise<void>; onCloseFail?: boolean } = {}
): ClosableEmbeddingProvider {
  let closed = 0;
  return {
    name,
    dimensions,
    async init() {},
    async embed(texts: string[]) {
      return texts.map(() => new Float32Array(dimensions));
    },
    close: async () => {
      closed += 1;
      if (opts.onCloseFail) throw new Error("close boom");
      await opts.close?.();
    },
    // test helper
    get closeCount() {
      return closed;
    },
  } as ClosableEmbeddingProvider & { closeCount: number };
}

describe("ProviderLeasePool (sverklo-1ht.3.3)", () => {
  beforeEach(() => {
    resetSharedProviderLeasePoolForTest();
    resetResourceConfigCache();
  });

  afterEach(() => {
    resetResourceConfigCache();
    vi.unstubAllEnvs();
  });

  it("surfaces malformed resource configuration instead of defaulting the pool cap", () => {
    vi.stubEnv("SVERKLO_MAX_RESIDENT_INDEXERS", "not-a-number");
    resetResourceConfigCache();
    expect(() => new ProviderLeasePool()).toThrow(/RESOURCE_CONFIG_INVALID/);
  });

  it("shares a provider across leases with the same fingerprint", async () => {
    let factories = 0;
    const pool = new ProviderLeasePool({ maxResidentProviders: 2 });
    const a = await pool.acquire(async () => {
      factories++;
      return fakeProvider("default", 384);
    });
    const b = await pool.acquire(async () => {
      factories++;
      return fakeProvider("default", 384);
    });
    expect(factories).toBe(2); // second factory runs then discards duplicate
    expect(a.provider).toBe(b.provider);
    expect(fingerprintKey(a.fingerprint)).toBe("default::384");
    expect(pool.getSnapshot().resident).toBe(1);
    expect(pool.getSnapshot().entries[0].lease_count).toBe(2);
    a.release();
    b.release();
    expect(pool.getSnapshot().entries[0].state).toBe("idle");
    expect(pool.getSnapshot().entries[0].lease_count).toBe(0);
  });

  it("does not share incompatible fingerprints", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 2 });
    const a = await pool.acquire(async () => fakeProvider("default", 384));
    const b = await pool.acquire(async () => fakeProvider("ollama:nomic", 768));
    expect(a.provider).not.toBe(b.provider);
    expect(pool.getSnapshot().resident).toBe(2);
    a.release();
    b.release();
  });

  it("refuses silent substitution when expected fingerprint mismatches", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 2 });
    const expected: EmbeddingFingerprint = { provider: "default", dimensions: 384 };
    await expect(
      pool.acquire(async () => fakeProvider("openai:text-embedding-3-small", 1536), expected)
    ).rejects.toMatchObject({ code: "INDEXER_CLOSING" });
    expect(pool.getSnapshot().resident).toBe(0);
  });

  it("evicts idle LRU when at capacity", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 1 });
    const first = await pool.acquire(async () => fakeProvider("a", 8));
    first.release();
    const second = await pool.acquire(async () => fakeProvider("b", 16));
    expect(pool.getSnapshot().resident).toBe(1);
    expect(second.fingerprint.provider).toBe("b");
    second.release();
  });

  it("returns POOL_CAPACITY when all resident providers are leased", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 1 });
    const held = await pool.acquire(async () => fakeProvider("a", 8));
    const rejected = fakeProvider("b", 16) as ClosableEmbeddingProvider & { closeCount: number };
    await expect(
      pool.acquire(async () => rejected)
    ).rejects.toMatchObject({ code: "POOL_CAPACITY" });
    expect(rejected.closeCount).toBe(1);
    held.release();
  });

  it("treats double release as harmless", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 1 });
    const lease = await pool.acquire(async () => fakeProvider("a", 8));
    lease.release();
    lease.release();
    expect(pool.getSnapshot().entries[0].lease_count).toBe(0);
  });

  it("quarantines on close failure with INDEXER_CLOSE_FAILED", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 1 });
    const lease = await pool.acquire(async () =>
      fakeProvider("a", 8, { onCloseFail: true })
    );
    lease.release();
    await expect(pool.closeFingerprint(lease.fingerprint)).rejects.toMatchObject({
      code: "INDEXER_CLOSE_FAILED",
    });
    const snap = pool.getSnapshot();
    expect(snap.entries.some((e) => e.state === "failed")).toBe(true);
  });

  it("shutdownIdle is idempotent and closes disposable providers", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 2 });
    const p = fakeProvider("a", 8) as ClosableEmbeddingProvider & { closeCount: number };
    const lease = await pool.acquire(async () => p);
    lease.release();
    await pool.shutdownIdle();
    await pool.shutdownIdle();
    expect(p.closeCount).toBe(1);
    expect(pool.getSnapshot().resident).toBe(0);
  });

  it("withProviderLease always releases", async () => {
    const pool = new ProviderLeasePool({ maxResidentProviders: 1 });
    await withProviderLease(pool, async () => fakeProvider("a", 8), async (lease) => {
      expect(lease.provider.dimensions).toBe(8);
      return 1;
    });
    expect(pool.getSnapshot().entries[0].lease_count).toBe(0);
  });

  it("fingerprintsCompatible is strict on provider and dims", () => {
    expect(
      fingerprintsCompatible(
        { provider: "a", dimensions: 1 },
        { provider: "a", dimensions: 1 }
      )
    ).toBe(true);
    expect(
      fingerprintsCompatible(
        { provider: "a", dimensions: 1 },
        { provider: "a", dimensions: 2 }
      )
    ).toBe(false);
  });
});
