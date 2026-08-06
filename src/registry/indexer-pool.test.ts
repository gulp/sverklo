import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ResourceError } from "../utils/resource-errors.js";
import { RESOURCE_CONFIG_DEFAULTS } from "../utils/resource-config.js";
import { lifecycleMetrics } from "../telemetry/lifecycle.js";
import {
  resetResourceRuntimeSnapshotForTest,
  getResourceRuntimeSnapshot,
} from "../telemetry/resource-diagnostics.js";

const fixtures = vi.hoisted(() => ({
  repos: {} as Record<
    string,
    { path: string; name: string; lastIndexed: string }
  >,
  instances: [] as Array<{
    rootPath: string;
    index: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>,
  /** Override next Indexer.index() implementation (reset in beforeEach). */
  indexImpl: null as null | (() => Promise<void>),
  /** When set, next Indexer constructor throws this error (sverklo-joi). */
  ctorError: null as null | Error,
}));

vi.mock("../indexer/indexer.js", () => ({
  Indexer: class {
    rootPath: string;
    index = vi.fn(() =>
      fixtures.indexImpl ? fixtures.indexImpl() : Promise.resolve(),
    );
    close = vi.fn();
    constructor(config: { rootPath: string }, _opts?: unknown) {
      if (fixtures.ctorError) {
        const err = fixtures.ctorError;
        fixtures.ctorError = null;
        throw err;
      }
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

vi.mock("./registry.js", () => ({
  getRegistry: () => fixtures.repos,
}));

const { IndexerPool } = await import("./indexer-pool.js");

const wideConfig = {
  ...RESOURCE_CONFIG_DEFAULTS,
  maxResidentIndexers: 4,
};

describe("IndexerPool repository identity", () => {
  let fixtureRoot: string;
  let canonicalRepo: string;
  let aliasRepo: string;

  beforeEach(() => {
    resetResourceRuntimeSnapshotForTest();
    fixtureRoot = mkdtempSync(join(tmpdir(), "sverklo-indexer-pool-"));
    canonicalRepo = join(fixtureRoot, "repo");
    aliasRepo = join(fixtureRoot, "repo-alias");
    mkdirSync(canonicalRepo);
    symlinkSync(canonicalRepo, aliasRepo, "dir");
    fixtures.repos = {
      primary: { path: canonicalRepo, name: "primary", lastIndexed: "" },
      alias: { path: aliasRepo, name: "alias", lastIndexed: "" },
    };
    fixtures.instances.length = 0;
    fixtures.indexImpl = null;
    fixtures.ctorError = null;
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtures.indexImpl = null;
    fixtures.ctorError = null;
  });

  it("shares one indexer and one initial index promise for path aliases", async () => {
    const pool = new IndexerPool({ resourceConfig: wideConfig });

    const primary = pool.getIndexer("primary");
    const alias = pool.getIndexer("alias");

    expect(alias).toBe(primary);
    expect(fixtures.instances).toHaveLength(1);
    expect(fixtures.instances[0].rootPath).toBe(canonicalRepo);
    await pool.waitForIndex("alias");
    expect(fixtures.instances[0].index).toHaveBeenCalledTimes(1);
  });

  it("uses the same ambiguity error for getIndexer and waitForIndex", async () => {
    const pool = new IndexerPool({ resourceConfig: wideConfig });

    expect(() => pool.getIndexer()).toThrow(/Multiple repositories registered/);
    await expect(pool.waitForIndex()).rejects.toThrow(
      /Multiple repositories registered/,
    );
  });

  it("keeps registry names as the public list output", () => {
    const pool = new IndexerPool({ resourceConfig: wideConfig });

    expect(pool.listRepos()).toEqual(["primary", "alias"]);
    pool.getIndexer("primary");
    pool.getIndexer("alias");
    expect(pool.listRepos()).toEqual(["primary", "alias"]);
  });

  it("closes one shared indexer once when aliases are registered", () => {
    const pool = new IndexerPool({ resourceConfig: wideConfig });

    pool.getIndexer("primary");
    pool.getIndexer("alias");
    pool.close();

    expect(fixtures.instances).toHaveLength(1);
    expect(fixtures.instances[0].close).toHaveBeenCalledTimes(1);
  });

  it("shares one indexer for bare name and matching main-branch target", () => {
    const pool = new IndexerPool({ resourceConfig: wideConfig });
    const bare = pool.getIndexer("primary");
    const asTarget = pool.getIndexer({
      repo: "primary",
      worktree: "main",
      path: canonicalRepo,
    });
    expect(asTarget).toBe(bare);
    expect(fixtures.instances).toHaveLength(1);
  });

  it("creates a distinct indexer for a different worktree path", () => {
    const pool = new IndexerPool({ resourceConfig: wideConfig });
    const worktreePath = join(fixtureRoot, "pr-1");
    mkdirSync(worktreePath);
    const parent = pool.getIndexer("primary");
    const worktree = pool.getIndexer({
      repo: "primary",
      worktree: "pr-1",
      path: worktreePath,
    });
    expect(worktree).not.toBe(parent);
    expect(fixtures.instances).toHaveLength(2);
    expect(fixtures.instances[1].rootPath).toBe(worktreePath);
  });
});

describe("IndexerPool LRU admission (sverklo-1ht.3.2)", () => {
  let fixtureRoot: string;
  let paths: string[];

  beforeEach(() => {
    resetResourceRuntimeSnapshotForTest();
    fixtureRoot = mkdtempSync(join(tmpdir(), "sverklo-pool-lru-"));
    paths = [];
    fixtures.repos = {};
    for (const name of ["a", "b", "c"]) {
      const p = join(fixtureRoot, name);
      mkdirSync(p);
      paths.push(p);
      fixtures.repos[name] = { path: p, name, lastIndexed: "" };
    }
    fixtures.instances.length = 0;
    fixtures.indexImpl = null;
    fixtures.ctorError = null;
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtures.indexImpl = null;
    fixtures.ctorError = null;
  });

  it("evicts the least-recently-used idle indexer at capacity", () => {
    let t = 1_000;
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
      now: () => t,
    });

    pool.getIndexer("a");
    t += 10;
    pool.getIndexer("b");
    t += 10;
    // Touch a so b is LRU
    pool.getIndexer("a");
    t += 10;
    pool.getIndexer("c");

    expect(pool.residentCount()).toBe(2);
    expect(fixtures.instances).toHaveLength(3);
    expect(fixtures.instances[1].close).toHaveBeenCalled();
    expect(fixtures.instances[0].close).not.toHaveBeenCalled();

    const reopened = pool.getIndexer("b");
    expect(reopened.rootPath).toBe(paths[1]);
    expect(pool.residentCount()).toBe(2);
  });

  it("releases admission lease when Indexer construction fails (sverklo-joi)", () => {
    const boom = new Error("db lock failed");
    fixtures.ctorError = boom;
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 1 },
    });

    expect(() => pool.getIndexer("a")).toThrow(boom);
    expect(pool.residentCount()).toBe(0);

    // Leaked lease would fill maxResident=1 and force POOL_CAPACITY on the
    // next admit even with zero residents. Capacity must still be usable.
    const indexer = pool.getIndexer("b");
    expect(indexer.rootPath).toBe(paths[1]);
    expect(pool.residentCount()).toBe(1);
    pool.close();
  });

  it("redacts absolute paths from markPathGone / close failure logs (sverklo-awa)", async () => {
    const logger = await import("../utils/logger.js");
    const lines: string[] = [];
    const spy = vi.spyOn(logger, "logError").mockImplementation((msg, err) => {
      lines.push(msg);
      if (err instanceof Error) lines.push(err.message);
    });

    const privatePath = join(fixtureRoot, "private", "customer", "worktree");
    mkdirSync(privatePath, { recursive: true });
    fixtures.repos = {
      cust: { path: privatePath, name: "cust", lastIndexed: "" },
    };
    fixtures.instances.length = 0;

    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
      createWatcher: () => null,
    });
    const target = {
      repo: "cust",
      worktree: "pr-1",
      path: privatePath,
    };
    await pool.withIndexer(target, () => undefined);
    const inst = fixtures.instances.find((i) => i.rootPath === privatePath)!;
    inst.close.mockImplementation(() => {
      throw new Error(`ENOENT: failed to close ${privatePath}/index.db`);
    });

    pool.markPathGone(privatePath, { selector: "cust@pr-1", repo: "cust" });
    spy.mockRestore();

    const joined = lines.join("\n");
    expect(joined).toMatch(/Close after (?:worktree |path )?gone/);
    expect(joined).toMatch(/path:[0-9a-f]{12}/);
    expect(joined).not.toContain(privatePath);
    expect(joined).not.toContain("/private/customer");
    pool.close();
  });

  it("returns POOL_CAPACITY when every resident is leased", async () => {
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
    });

    await pool.withIndexer("a", async () => {
      await pool.withIndexer("b", async () => {
        await expect(
          pool.withIndexer("c", async () => "nope"),
        ).rejects.toBeInstanceOf(ResourceError);
        await expect(
          pool.withIndexer("c", async () => "nope"),
        ).rejects.toMatchObject({ code: "POOL_CAPACITY" });
      });
    });
    expect(pool.residentCount()).toBe(2);
  });

  it("does not use an indexer after eviction (reopen is a new instance)", () => {
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 1 },
    });
    const first = pool.getIndexer("a");
    const second = pool.getIndexer("b");
    expect(first.close).toHaveBeenCalled();
    expect(second).not.toBe(first);
    expect(pool.residentCount()).toBe(1);

    const again = pool.getIndexer("a");
    expect(again).not.toBe(first);
    expect(second.close).toHaveBeenCalled();
  });

  it("publishes resident/lease gauges while a lease is held", async () => {
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
    });
    await pool.withIndexer("a", async () => {
      const snap = getResourceRuntimeSnapshot();
      expect(snap.residentIndexers).toBe(1);
      expect(snap.leaseCount).toBe(1);
    });
    expect(getResourceRuntimeSnapshot().leaseCount).toBe(0);
  });

  it("records eviction duration metrics under the 2s target when close is sync", () => {
    let t = 5_000;
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 1 },
      now: () => t,
    });
    pool.getIndexer("a");
    t += 50;
    pool.getIndexer("b");
    const metrics = lifecycleMetrics();
    expect(metrics.counters.evictions).toBeGreaterThanOrEqual(1);
    const hist = metrics.histograms.indexer_pool_eviction_duration_ms;
    expect(hist).toBeDefined();
    expect(hist.max).toBeLessThan(2_000);
  });

  it("rejects waitForIndex when initial indexing fails", async () => {
    const boom = new Error("index boom");
    fixtures.indexImpl = async () => {
      throw boom;
    };
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 2 },
    });
    pool.getIndexer("a");
    await expect(pool.waitForIndex("a")).rejects.toThrow("index boom");
    // Failed slots must not be reusable — lease acquire rejects INDEXER_CLOSING.
    expect(() => pool.getIndexer("a")).toThrow(ResourceError);
    expect(() => pool.getIndexer("a")).toThrow(/INDEXER_CLOSING|state=failed/);
  });

  it("close is idempotent across concurrent calls and settles mixed slots", async () => {
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 4 },
    });
    pool.getIndexer("a");
    pool.getIndexer("b");
    const failing = fixtures.instances.find((i) => i.rootPath.includes("b"));
    expect(failing).toBeDefined();
    failing!.close.mockImplementationOnce(() => {
      throw new Error("close blew up");
    });

    await Promise.all([
      Promise.resolve().then(() => pool.close()),
      Promise.resolve().then(() => pool.close()),
    ]);
    expect(pool.residentCount()).toBe(0);
    // Second close is a no-op; first close still drained every slot.
    for (const inst of fixtures.instances) {
      expect(inst.close).toHaveBeenCalled();
    }
  });

  it("does not accumulate residents across admit → capacity-evict cycles", () => {
    const pool = new IndexerPool({
      resourceConfig: { ...RESOURCE_CONFIG_DEFAULTS, maxResidentIndexers: 1 },
    });
    pool.getIndexer("a");
    expect(pool.residentCount()).toBe(1);
    pool.getIndexer("b");
    expect(pool.residentCount()).toBe(1);
    pool.getIndexer("a");
    expect(pool.residentCount()).toBe(1);
    expect(fixtures.instances.length).toBeGreaterThanOrEqual(3);
    pool.close();
    expect(pool.residentCount()).toBe(0);
  });
});
