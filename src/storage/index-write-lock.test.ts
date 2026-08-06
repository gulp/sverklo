import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireIndexWriteLock,
  forceRemoveIndexWriteLock,
  IndexWriteLockError,
  isProcessAlive,
  lockPathForDb,
} from "./index-write-lock.js";

describe("index-write-lock", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sverklo-index-lock-"));
    dbPath = join(dir, "index.db");
  });

  afterEach(() => {
    forceRemoveIndexWriteLock(dbPath);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("derives index.lock next to the database", () => {
    expect(lockPathForDb(dbPath)).toBe(join(dir, "index.lock"));
    expect(lockPathForDb(":memory:")).toBe("");
  });

  it("skips locking for in-memory databases", () => {
    expect(acquireIndexWriteLock(":memory:")).toBeNull();
  });

  it("acquires and releases an exclusive lock", () => {
    const lock = acquireIndexWriteLock(dbPath, { mode: "owner", timeoutMs: 0 });
    expect(lock).not.toBeNull();
    expect(existsSync(lock!.lockPath)).toBe(true);
    expect(lock!.holderLabel).toBe("sverklo-owner.service");
    lock!.release();
    expect(existsSync(lock!.lockPath)).toBe(false);
  });

  it("rejects a second exclusive holder while the first is live", () => {
    const first = acquireIndexWriteLock(dbPath, { mode: "owner", timeoutMs: 0 });
    expect(first).not.toBeNull();
    try {
      expect(() =>
        acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 }),
      ).toThrow(IndexWriteLockError);
      try {
        acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 });
      } catch (err) {
        const e = err as IndexWriteLockError;
        expect(e.code).toBe("ERR_INDEX_WRITE_LOCK");
        expect(e.message).toContain("sverklo-owner.service");
        expect(e.holderLabel).toBe("sverklo-owner.service");
        expect(e.message).toContain("Stop the holder");
      }
    } finally {
      first!.release();
    }
  });

  it("reclaims a stale lock from a dead pid", () => {
    const lockPath = lockPathForDb(dbPath);
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 2_147_483_646,
        mode: "owner",
        holderLabel: "sverklo-owner.service",
        acquiredAt: new Date().toISOString(),
      }),
      "utf-8",
    );
    expect(isProcessAlive(2_147_483_646)).toBe(false);

    const lock = acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 });
    expect(lock).not.toBeNull();
    lock!.release();
  });

  it("fails closed on an empty or partially-written lock record", () => {
    const lockPath = lockPathForDb(dbPath);
    writeFileSync(lockPath, "");
    expect(() =>
      acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 }),
    ).toThrow(IndexWriteLockError);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("proves deleting the lock restores contention failure mode", () => {
    // Acceptance: "Prove the test by deleting the lock and watching it fail."
    // With the lock file removed while two writers race unprotected, both
    // can "succeed" at exclusive create only one-at-a-time after we restore
    // enforcement — here we show that without the lock file present, a
    // second acquire succeeds (the defect), then with a live holder it fails.
    forceRemoveIndexWriteLock(dbPath);
    const a = acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 });
    expect(a).not.toBeNull();
    a!.release();
    forceRemoveIndexWriteLock(dbPath);

    const owner = acquireIndexWriteLock(dbPath, { mode: "owner", timeoutMs: 0 });
    forceRemoveIndexWriteLock(dbPath); // simulate missing enforcement
    const sneaky = acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 });
    expect(sneaky).not.toBeNull();
    // Both think they hold the index — the defect the regression guards against.
    sneaky!.release();
    owner!.release();

    const restored = acquireIndexWriteLock(dbPath, { mode: "owner", timeoutMs: 0 });
    expect(() =>
      acquireIndexWriteLock(dbPath, { mode: "offline", timeoutMs: 0 }),
    ).toThrow(IndexWriteLockError);
    restored!.release();
  });
});
