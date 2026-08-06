import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Indexer } from "./indexer.js";
import { getProjectConfig } from "../utils/config.js";
import {
  forceRemoveIndexWriteLock,
  IndexWriteLockError,
  lockPathForDb,
} from "../storage/index-write-lock.js";

/**
 * Regression for sverklo-ute: offline Indexer open must not race a live
 * owner. The lock is the primary gate; deleting it demonstrates the
 * unprotected concurrent-writer defect the bead requires we prove.
 */
describe("Indexer concurrent write lock (sverklo-ute)", () => {
  let tmpRoot: string;
  let dataDir: string | null = null;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sverklo-concurrent-lock-"));
    mkdirSync(join(tmpRoot, "src"), { recursive: true });
    writeFileSync(
      join(tmpRoot, "src", "main.ts"),
      "export function main() { return 1; }\n",
      "utf-8",
    );
    dataDir = getProjectConfig(tmpRoot).dataDir;
  });

  afterEach(() => {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (dataDir) {
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      dataDir = null;
    }
  });

  it("blocks an offline Indexer while the owner holds the lock", () => {
    const cfg = getProjectConfig(tmpRoot);
    const owner = new Indexer(cfg, { lockMode: "owner", lockTimeoutMs: 0 });
    try {
      expect(existsSync(lockPathForDb(cfg.dbPath))).toBe(true);
      expect(() => new Indexer(cfg, { lockMode: "offline", lockTimeoutMs: 0 })).toThrow(
        IndexWriteLockError,
      );
      try {
        new Indexer(cfg, { lockMode: "offline", lockTimeoutMs: 0 });
      } catch (err) {
        const e = err as IndexWriteLockError;
        expect(e.message).toContain("sverklo-owner.service");
        expect(e.code).toBe("ERR_INDEX_WRITE_LOCK");
      }
    } finally {
      owner.close();
    }
  });

  it("allows offline open after the owner releases", () => {
    const cfg = getProjectConfig(tmpRoot);
    const owner = new Indexer(cfg, { lockMode: "owner", lockTimeoutMs: 0 });
    owner.close();
    const offline = new Indexer(cfg, { lockMode: "offline", lockTimeoutMs: 0 });
    try {
      expect(existsSync(lockPathForDb(cfg.dbPath))).toBe(true);
    } finally {
      offline.close();
    }
  });

  it("propagates reindex failures instead of resolving as success", async () => {
    const cfg = getProjectConfig(tmpRoot);
    const indexer = new Indexer(cfg, { lockMode: "owner", lockTimeoutMs: 0 });
    try {
      await expect(
        indexer.reindexFile("src/missing.ts", join(tmpRoot, "src", "missing.ts"), "typescript"),
      ).rejects.toMatchObject({ code: "INDEX_TRANSACTION_FAILED" });
    } finally {
      indexer.close();
    }
  });

  it("releases the lock when Indexer construction fails after acquire", () => {
    const cfg = getProjectConfig(tmpRoot);
    // Make dbPath a directory so SQLite open fails after the lock is held.
    const trapDb = join(cfg.dataDir, "trap.db");
    mkdirSync(trapDb, { recursive: true });
    const badCfg = { ...cfg, dbPath: trapDb };
    expect(() => new Indexer(badCfg, { lockMode: "owner", lockTimeoutMs: 0 })).toThrow();
    // Lock for trap.db lives beside it as index.lock in dataDir — must be gone.
    expect(existsSync(join(cfg.dataDir, "index.lock"))).toBe(false);

    // A subsequent Indexer can acquire cleanly on the real db path.
    const owner = new Indexer(cfg, { lockMode: "owner", lockTimeoutMs: 0 });
    owner.close();
  });

  it("proves deleting the lock file removes protection (defect witness)", () => {
    const cfg = getProjectConfig(tmpRoot);
    const owner = new Indexer(cfg, { lockMode: "owner", lockTimeoutMs: 0 });
    try {
      forceRemoveIndexWriteLock(cfg.dbPath);
      // Without the lock file, a second Indexer can open the same index —
      // the concurrent-writer hazard this bead closes.
      const sneaky = new Indexer(cfg, { lockMode: "offline", lockTimeoutMs: 0 });
      sneaky.close();
    } finally {
      // Owner release is best-effort if we already stole the lock file.
      try {
        owner.close();
      } catch {
        /* ignore */
      }
    }

    // With enforcement restored, contention fails closed again.
    const restored = new Indexer(cfg, { lockMode: "owner", lockTimeoutMs: 0 });
    try {
      expect(() => new Indexer(cfg, { lockMode: "offline", lockTimeoutMs: 0 })).toThrow(
        IndexWriteLockError,
      );
    } finally {
      restored.close();
    }
  });
});
