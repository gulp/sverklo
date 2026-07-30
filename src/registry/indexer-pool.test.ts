import { beforeEach, describe, expect, it, vi } from "vitest";

const poolState = vi.hoisted(() => ({
  indexError: undefined as Error | undefined,
  indexerClose: vi.fn(),
  watcherClose: vi.fn(async () => undefined),
  watcherReady: Promise.resolve() as Promise<void>,
  watcherFailure: undefined as unknown,
  watcherStartError: undefined as Error | undefined,
}));

vi.mock("../indexer/indexer.js", () => ({
  Indexer: class {
    index = vi.fn(async () => {
      if (poolState.indexError) throw poolState.indexError;
    });
    close = poolState.indexerClose;
  },
}));

vi.mock("../indexer/watcher.js", () => ({
  startWatcher: () => {
    if (poolState.watcherStartError) throw poolState.watcherStartError;
    return {
      ready: poolState.watcherReady,
      get failure() {
        return poolState.watcherFailure;
      },
      close: poolState.watcherClose,
    };
  },
}));

vi.mock("../utils/config.js", () => ({
  getProjectConfig: () => ({
    rootPath: "/repo",
    name: "fixture",
    dataDir: "/repo/.sverklo",
    dbPath: "/repo/.sverklo/index.db",
  }),
}));

vi.mock("./registry.js", () => ({
  getRegistry: () => ({
    fixture: {
      name: "fixture",
      path: "/repo",
      lastIndexed: new Date(0).toISOString(),
    },
  }),
}));

describe("IndexerPool repository startup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    poolState.indexError = undefined;
    poolState.watcherReady = Promise.resolve();
    poolState.watcherFailure = undefined;
    poolState.watcherStartError = undefined;
  });

  it("closes the indexer when watcher construction fails", async () => {
    const error = new Error("watcher construction failed");
    poolState.watcherStartError = error;
    const { IndexerPool } = await import("./indexer-pool.js");
    const pool = new IndexerPool();

    expect(() => pool.getIndexer("fixture")).toThrow(error);
    expect(poolState.indexerClose).toHaveBeenCalledOnce();
    await pool.close();
  });

  it("surfaces watcher readiness failure to repository callers", async () => {
    const error = new Error("watcher could not become ready");
    poolState.watcherReady = Promise.reject(error);
    poolState.watcherFailure = error;
    const { IndexerPool } = await import("./indexer-pool.js");
    const pool = new IndexerPool();

    pool.getIndexer("fixture");
    await expect(pool.waitForIndex("fixture")).rejects.toMatchObject({
      message: 'File watcher failed for repository "fixture"',
      cause: error,
    });
    await pool.close();
    expect(poolState.watcherClose).toHaveBeenCalledOnce();
    expect(poolState.indexerClose).toHaveBeenCalledOnce();
  });

  it("surfaces readiness rejection even without watcher failure metadata", async () => {
    const error = new Error("readiness rejected without metadata");
    poolState.watcherReady = Promise.reject(error);
    const { IndexerPool } = await import("./indexer-pool.js");
    const pool = new IndexerPool();

    pool.getIndexer("fixture");
    await expect(pool.waitForIndex("fixture")).rejects.toMatchObject({
      message: 'Repository startup failed for "fixture"',
      cause: error,
    });

    await pool.close();
  });

  it("surfaces initial indexing failure to every repository caller", async () => {
    const error = new Error("initial index failed");
    poolState.indexError = error;
    const { IndexerPool } = await import("./indexer-pool.js");
    const pool = new IndexerPool();

    pool.getIndexer("fixture");
    await expect(pool.waitForIndex("fixture")).rejects.toMatchObject({
      message: 'Initial indexing failed for repository "fixture"',
      cause: error,
    });
    await expect(pool.waitForIndex("fixture")).rejects.toMatchObject({
      message: 'Initial indexing failed for repository "fixture"',
      cause: error,
    });

    await pool.close();
    expect(poolState.watcherClose).toHaveBeenCalledOnce();
    expect(poolState.indexerClose).toHaveBeenCalledOnce();
  });

  it("surfaces a watcher failure recorded after readiness", async () => {
    const { IndexerPool } = await import("./indexer-pool.js");
    const pool = new IndexerPool();

    pool.getIndexer("fixture");
    await expect(pool.waitForIndex("fixture")).resolves.toBeUndefined();

    const error = new Error("watcher failed after readiness");
    poolState.watcherFailure = error;
    await expect(pool.waitForIndex("fixture")).rejects.toMatchObject({
      message: 'File watcher failed for repository "fixture"',
      cause: error,
    });

    await pool.close();
  });
});
