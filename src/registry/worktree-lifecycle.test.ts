/**
 * Worktree lifecycle: removed worktrees fail loudly and never fall back to
 * the parent index (sverklo-c66.3).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearWorktreeListCache,
  listWorktrees,
  resolveWorktree,
  type WorktreeEntry,
} from "./worktree.js";
import {
  resolveRepoSelector,
  WorktreeGoneError,
  type RepoTarget,
} from "./repo-target.js";
import { parseDefaultRepo } from "../server/http-owner.js";
import { RESOURCE_CONFIG_DEFAULTS } from "../utils/resource-config.js";

const fixtures = vi.hoisted(() => ({
  repos: {} as Record<string, { path: string; name: string; lastIndexed: string }>,
  exists: new Set<string>(),
  instances: [] as Array<{ rootPath: string; close: ReturnType<typeof vi.fn> }>,
}));

vi.mock("../indexer/indexer.js", () => ({
  Indexer: class {
    rootPath: string;
    closed = false;
    index = vi.fn(async () => undefined);
    close = vi.fn(() => {
      this.closed = true;
    });
    constructor(config: { rootPath: string }) {
      this.rootPath = config.rootPath;
      fixtures.instances.push(this);
    }
  },
}));

vi.mock("../utils/config.js", () => ({
  getProjectConfig: (rootPath: string) => ({
    rootPath,
    dbPath: join(rootPath, "index.db"),
  }),
}));

vi.mock("../registry/registry.js", () => ({
  getRegistry: () => fixtures.repos,
}));

const { IndexerPool } = await import("./indexer-pool.js");

/** Countable fake watchers — asserts open/close without chokidar FDs. */
function countingWatchers() {
  let open = 0;
  let started = 0;
  let closed = 0;
  const createWatcher = () => {
    started += 1;
    open += 1;
    let done = false;
    return {
      getFailure: () => null,
      close: async () => {
        if (done) return;
        done = true;
        closed += 1;
        open -= 1;
      },
    };
  };
  return {
    createWatcher,
    stats: () => ({ open, started, closed }),
  };
}

function wt(path: string, opts: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return {
    path,
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    ...opts,
  };
}

describe("worktree lifecycle (sverklo-c66.3)", () => {
  let root: string;
  let mainPath: string;
  let pr1Path: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sverklo-wt-life-"));
    mainPath = join(root, "main");
    pr1Path = join(root, "pr-1");
    mkdirSync(mainPath);
    mkdirSync(pr1Path);
    writeFileSync(join(mainPath, "parentOnly.ts"), "export const parentOnlySymbol = 1;\n");
    writeFileSync(join(pr1Path, "branchOnly.ts"), "export const branchOnlySymbol = 1;\n");
    fixtures.repos = {
      fixture: { path: mainPath, name: "fixture", lastIndexed: "" },
    };
    fixtures.exists = new Set([mainPath, pr1Path]);
    fixtures.instances.length = 0;
    clearWorktreeListCache();
  });

  afterEach(() => {
    clearWorktreeListCache();
    rmSync(root, { recursive: true, force: true });
  });

  it("excludes missing paths when pathExists is supplied", () => {
    const entries = [
      wt(mainPath, { branch: "main" }),
      wt(pr1Path, { branch: "pr-1" }),
      wt(join(root, "gone"), { branch: "gone", prunable: true }),
      wt(join(root, "deleted-dir"), { branch: "deleted" }),
    ];
    const resolved = resolveWorktree(entries, "deleted", {
      pathExists: (p) => fixtures.exists.has(p),
    });
    expect(resolved.kind).toBe("not_found");
    const prunable = resolveWorktree(entries, "gone", {
      pathExists: (p) => fixtures.exists.has(p),
    });
    expect(prunable.kind).toBe("not_found");
  });

  it("resolveWorktree treats a deleted directory as not_found (no parent fallback)", () => {
    const entries = [
      wt(mainPath, { branch: "main" }),
      wt(pr1Path, { branch: "pr-1" }),
    ];
    fixtures.exists.delete(pr1Path);
    const resolved = resolveWorktree(entries, "pr-1", {
      pathExists: (p) => fixtures.exists.has(p),
    });
    expect(resolved.kind).toBe("not_found");
    // Parent main still eligible — proving we did not silently pick it.
    if (resolved.kind === "not_found") {
      expect(resolved.candidates.some((c) => c.branch === "main")).toBe(true);
      expect(resolved.candidates.some((c) => c.branch === "pr-1")).toBe(false);
    }
  });

  it("bypasses the worktree list cache when bypassCache is set", () => {
    let calls = 0;
    const spawnSync = vi.fn(() => {
      calls += 1;
      return {
        status: 0,
        error: undefined,
        stdout: `worktree ${mainPath}\nbranch refs/heads/main\n\n`,
        stderr: "",
        signal: null,
      };
    });
    listWorktrees(mainPath, { spawnSync: spawnSync as never, now: () => 1_000 });
    listWorktrees(mainPath, { spawnSync: spawnSync as never, now: () => 1_100 });
    expect(calls).toBe(1); // cached
    listWorktrees(mainPath, {
      spawnSync: spawnSync as never,
      now: () => 1_200,
      bypassCache: true,
    });
    expect(calls).toBe(2);
  });

  it("HTTP init (bypassCache) rejects a selector after the worktree disappears", () => {
    const entriesAlive = [
      wt(mainPath, { branch: "main" }),
      wt(pr1Path, { branch: "pr-1" }),
    ];
    const entriesGone = [wt(mainPath, { branch: "main" })];
    let listed = entriesAlive;
    const resolve = (raw: string) =>
      resolveRepoSelector(raw, {
        getRegistry: () => ({
          fixture: {
            name: "fixture",
            path: mainPath,
            lastIndexed: "",
          },
        }),
        listWorktrees: () => ({ kind: "ok", entries: listed }),
        pathExists: (p) => fixtures.exists.has(p),
        canonicalPath: (p) => p,
        bypassCache: true,
      });

    const url = new URL("http://127.0.0.1:8713/mcp?repo=fixture@pr-1");
    const target = parseDefaultRepo(url, { resolve });
    expect(target?.path).toBe(pr1Path);

    // Warm a cache hit path for listWorktrees default — init still uses fresh list.
    listed = entriesGone;
    fixtures.exists.delete(pr1Path);
    expect(() => parseDefaultRepo(url, { resolve })).toThrow(/Unknown worktree "pr-1"/);
  });

  it("pool sticky-fails when a worktree path vanishes and never serves the parent", async () => {
    const exists = new Set([mainPath, pr1Path]);
    const watchers = countingWatchers();
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };
    const parentTarget: RepoTarget = { repo: "fixture", path: mainPath };

    const first = await pool.withIndexer(worktreeTarget, (idx) => idx.rootPath);
    expect(first).toBe(pr1Path);
    expect(pool.watcherCount()).toBe(1);
    expect(watchers.stats().open).toBe(1);

    exists.delete(pr1Path);
    const errors: Error[] = [];
    for (let i = 0; i < 3; i++) {
      try {
        await pool.withIndexer(worktreeTarget, (idx) => idx.rootPath);
      } catch (err) {
        errors.push(err as Error);
      }
    }
    expect(errors).toHaveLength(3);
    for (const err of errors) {
      expect(err).toBeInstanceOf(WorktreeGoneError);
      expect(err.message).toContain("pr-1");
      expect(err.message).toMatch(/path:[0-9a-f]{8,}/i);
      expect(err.message).toMatch(/will not fall back/i);
      // Absolute paths must not leak into the error (privacy / QuietWolf).
      expect(err.message).not.toContain(pr1Path);
    }
    // Same sticky instance across calls (third is not a fresh retry).
    expect(errors[0]).toBe(errors[1]);
    expect(errors[1]).toBe(errors[2]);
    expect(pool.watcherCount()).toBe(0);
    expect(watchers.stats().open).toBe(0);

    // Parent remains independently addressable — proves we did not remount
    // the worktree request onto the parent slot.
    const parentRoot = await pool.withIndexer(parentTarget, (idx) => idx.rootPath);
    expect(parentRoot).toBe(mainPath);

    // Re-add requires an explicit clear after a fresh resolve — sticky does
    // not auto-clear when the path reappears (replace-at-same-path guard).
    exists.add(pr1Path);
    await expect(
      pool.withIndexer(worktreeTarget, (idx) => idx.rootPath),
    ).rejects.toBeInstanceOf(WorktreeGoneError);

    pool.clearWorktreeGone(pr1Path);
    const again = await pool.withIndexer(worktreeTarget, (idx) => idx.rootPath);
    expect(again).toBe(pr1Path);
    expect(pool.watcherCount()).toBe(1);

    pool.close();
    expect(pool.watcherCount()).toBe(0);
    expect(watchers.stats().open).toBe(0);
  });

  it("markPathGone from watcher.failure stickies worktree and leaves parent usable", async () => {
    const watchers = countingWatchers();
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => fixtures.exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };
    const parentTarget: RepoTarget = { repo: "fixture", path: mainPath };

    await pool.withIndexer(worktreeTarget, () => undefined);
    await pool.withIndexer(parentTarget, () => undefined);
    expect(pool.residentCount()).toBe(2);
    expect(pool.watcherCount()).toBe(1);

    // Watcher.failure implies the root is gone — keep pathExists in sync.
    fixtures.exists.delete(pr1Path);
    pool.markPathGone(pr1Path, { selector: "fixture@pr-1", repo: "fixture" });
    expect(pool.residentCount()).toBe(1);
    expect(pool.watcherCount()).toBe(0);
    expect(watchers.stats().closed).toBe(1);

    await expect(
      pool.withIndexer(worktreeTarget, (idx) => idx.rootPath),
    ).rejects.toBeInstanceOf(WorktreeGoneError);

    const parentRoot = await pool.withIndexer(parentTarget, (idx) => idx.rootPath);
    expect(parentRoot).toBe(mainPath);

    // Idempotent second mark
    pool.markPathGone(pr1Path, { selector: "fixture@pr-1", repo: "fixture" });
    pool.close();
    pool.close(); // mixed/idempotent shutdown
    expect(pool.residentCount()).toBe(0);
  });

  it("concurrent withIndexer during disappearance all sticky-fail without parent bleed", async () => {
    const exists = new Set([mainPath, pr1Path]);
    const watchers = countingWatchers();
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };
    const parentTarget: RepoTarget = { repo: "fixture", path: mainPath };

    await pool.withIndexer(worktreeTarget, () => undefined);
    exists.delete(pr1Path);

    const results = await Promise.allSettled([
      pool.withIndexer(worktreeTarget, (idx) => idx.rootPath),
      pool.withIndexer(worktreeTarget, (idx) => idx.rootPath),
      pool.withIndexer(worktreeTarget, (idx) => idx.rootPath),
      pool.withIndexer(parentTarget, (idx) => idx.rootPath),
    ]);

    const gone = results.filter((r) => r.status === "rejected");
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(gone).toHaveLength(3);
    expect(ok).toHaveLength(1);
    if (ok[0].status === "fulfilled") {
      expect(ok[0].value).toBe(mainPath);
    }
    for (const r of gone) {
      if (r.status === "rejected") {
        expect(r.reason).toBeInstanceOf(WorktreeGoneError);
        expect(String(r.reason.message)).not.toContain(mainPath);
      }
    }
    pool.close();
  });

  it("add → remove → re-add restores watcher count (no FD/watcher leak)", async () => {
    const exists = new Set([mainPath, pr1Path]);
    const watchers = countingWatchers();
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };

    await pool.withIndexer(worktreeTarget, () => undefined);
    const baseline = watchers.stats();
    expect(pool.residentCount()).toBe(1);
    expect(pool.watcherCount()).toBe(1);
    expect(baseline.open).toBe(1);

    exists.delete(pr1Path);
    pool.markPathGone(pr1Path, { selector: "fixture@pr-1" });
    expect(pool.residentCount()).toBe(0);
    expect(pool.watcherCount()).toBe(0);
    expect(watchers.stats().open).toBe(0);

    exists.add(pr1Path);
    pool.clearWorktreeGone(pr1Path);
    await pool.withIndexer(worktreeTarget, () => undefined);
    expect(pool.residentCount()).toBe(1);
    expect(pool.watcherCount()).toBe(1);
    expect(watchers.stats().open).toBe(1);
    expect(watchers.stats().started).toBe(2);
    expect(watchers.stats().closed).toBe(1);
    pool.close();
    expect(watchers.stats().open).toBe(0);
  });

  it("replace-at-same-path keeps sticky WORKTREE_GONE until clearWorktreeGone", async () => {
    const exists = new Set([mainPath, pr1Path]);
    const watchers = countingWatchers();
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };

    await pool.withIndexer(worktreeTarget, () => undefined);
    exists.delete(pr1Path);
    pool.markPathGone(pr1Path, { selector: "fixture@pr-1" });

    // Different content reappears at the same path — session-held target
    // must still sticky-fail (no silent reindex of the replacement).
    exists.add(pr1Path);
    await expect(
      pool.withIndexer(worktreeTarget, (idx) => idx.rootPath),
    ).rejects.toBeInstanceOf(WorktreeGoneError);

    pool.clearWorktreeGone(pr1Path);
    const root = await pool.withIndexer(worktreeTarget, (idx) => idx.rootPath);
    expect(root).toBe(pr1Path);
    pool.close();
  });

  it("concurrent markPathGone / eviction closes the slot once", async () => {
    const watchers = countingWatchers();
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => fixtures.exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };
    await pool.withIndexer(worktreeTarget, () => undefined);
    const wtIndexer = fixtures.instances.find((i) => i.rootPath === pr1Path);
    expect(wtIndexer).toBeDefined();

    await Promise.all([
      Promise.resolve().then(() =>
        pool.markPathGone(pr1Path, { selector: "fixture@pr-1" }),
      ),
      Promise.resolve().then(() =>
        pool.markPathGone(pr1Path, { selector: "fixture@pr-1" }),
      ),
      Promise.resolve().then(() =>
        pool.markPathGone(pr1Path, { selector: "fixture@pr-1" }),
      ),
    ]);

    expect(pool.residentCount()).toBe(0);
    expect(wtIndexer!.close).toHaveBeenCalledTimes(1);
    expect(watchers.stats().closed).toBe(1);
    expect(watchers.stats().open).toBe(0);
    pool.close();
  });

  it("close() settles mixed bare + worktree slots and continues after a close failure", async () => {
    const watchers = countingWatchers();
    const closeBoom = new Error("close boom");
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => fixtures.exists.has(p),
      createWatcher: watchers.createWatcher,
    });
    const worktreeTarget: RepoTarget = {
      repo: "fixture",
      worktree: "pr-1",
      path: pr1Path,
    };
    const parentTarget: RepoTarget = { repo: "fixture", path: mainPath };

    await pool.withIndexer(worktreeTarget, () => undefined);
    await pool.withIndexer(parentTarget, () => undefined);
    expect(pool.residentCount()).toBe(2);

    const wtIndexer = fixtures.instances.find((i) => i.rootPath === pr1Path)!;
    const parentIndexer = fixtures.instances.find((i) => i.rootPath === mainPath)!;
    wtIndexer.close.mockImplementation(() => {
      throw closeBoom;
    });

    expect(() => pool.close()).not.toThrow();
    expect(pool.residentCount()).toBe(0);
    expect(watchers.stats().open).toBe(0);
    expect(wtIndexer.close).toHaveBeenCalled();
    expect(parentIndexer.close).toHaveBeenCalled();
  });

  it("does not emit absolute worktree paths when cleanup fails", async () => {
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
      pathExists: (p) => fixtures.exists.has(p),
      createWatcher: countingWatchers().createWatcher,
    });
    const target: RepoTarget = { repo: "fixture", worktree: "pr-1", path: pr1Path };
    await pool.withIndexer(target, () => undefined);
    const instance = fixtures.instances.find((i) => i.rootPath === pr1Path)!;
    instance.close.mockImplementation(() => {
      throw new Error("close boom");
    });

    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      pool.markPathGone(pr1Path, { selector: "fixture@pr-1" });
    } finally {
      writeSpy.mockRestore();
    }

    const diagnostic = writes.join("");
    expect(diagnostic).not.toContain(pr1Path);
    expect(diagnostic).toContain("path:");
    pool.close();
  });
});
