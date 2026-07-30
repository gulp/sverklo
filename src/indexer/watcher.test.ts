import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const watcherState = vi.hoisted(() => ({
  emitter: undefined as (EventEmitter & { close: ReturnType<typeof vi.fn> }) | undefined,
  logError: vi.fn(),
}));

vi.mock("chokidar", () => ({
  watch: () => {
    watcherState.emitter = Object.assign(new EventEmitter(), {
      close: vi.fn(async () => undefined),
    });
    return watcherState.emitter;
  },
}));

vi.mock("../utils/ignore.js", () => ({
  createIgnoreFilter: () => ({ ignores: () => false }),
}));

vi.mock("../utils/logger.js", () => ({
  log: vi.fn(),
  logError: watcherState.logError,
}));

describe("file watcher lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    watcherState.emitter = undefined;
  });

  it("rejects readiness and logs a startup watcher error", async () => {
    const { startWatcher } = await import("./watcher.js");
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
    } as never;
    const watcher = startWatcher(indexer, "/repo");
    const error = new Error("watch unavailable");

    watcherState.emitter!.emit("error", error);

    await expect(watcher.ready).rejects.toBe(error);
    expect(watcher.failure).toBe(error);
    expect(watcherState.logError).toHaveBeenCalledWith(
      "File watcher failed",
      error,
    );
    await watcher.close();
    expect(watcherState.emitter!.close).toHaveBeenCalledOnce();
  });

  it("keeps readiness resolved, retains the first failure, and logs later errors", async () => {
    const { startWatcher } = await import("./watcher.js");
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
    } as never;
    const watcher = startWatcher(indexer, "/repo");

    watcherState.emitter!.emit("ready");
    await watcher.ready;
    const firstError = new Error("watch interrupted");
    const laterError = new Error("watch still interrupted");
    watcherState.emitter!.emit("error", firstError);
    watcherState.emitter!.emit("error", laterError);
    await expect(watcher.ready).resolves.toBeUndefined();
    expect(watcher.failure).toBe(firstError);
    expect(watcherState.logError).toHaveBeenNthCalledWith(
      1,
      "File watcher failed",
      firstError,
    );
    expect(watcherState.logError).toHaveBeenNthCalledWith(
      2,
      "File watcher failed",
      laterError,
    );
    await watcher.close();
    expect(watcherState.emitter!.close).toHaveBeenCalledOnce();
  });
});
