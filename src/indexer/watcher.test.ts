import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  close: vi.fn(async () => undefined),
  on: vi.fn(),
  handlers: {} as Record<string, (path: string) => void>,
}));

vi.mock("chokidar", () => ({
  watch: vi.fn(() => fake),
}));

const { startWatcher } = await import("./watcher.js");

describe("watcher lifecycle", () => {
  beforeEach(() => {
    fake.close.mockClear();
    fake.on.mockClear();
    fake.handlers = {};
    fake.on.mockImplementation((event: string, handler: (path: string) => void) => {
      fake.handlers[event] = handler;
      return fake;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns an idempotent close handle that stops the underlying watcher", async () => {
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
      sverkloConfig: {},
      reindexFile: vi.fn(async () => undefined),
      index: vi.fn(async () => undefined),
      removeFile: vi.fn(),
    } as never;

    const handle = startWatcher(indexer, "/tmp/sverklo-watcher-test");
    await handle.close();
    await handle.close();

    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("coalesces rapid change events for the same path into one reindex", async () => {
    vi.useFakeTimers();
    const reindexFile = vi.fn(async () => undefined);
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
      sverkloConfig: {},
      reindexFile,
      index: vi.fn(async () => undefined),
      removeFile: vi.fn(),
    } as never;

    const root = "/tmp/sverklo-watcher-coalesce";
    const handle = startWatcher(indexer, root);
    const change = fake.handlers.change;
    expect(change).toBeTypeOf("function");

    const abs = `${root}/src/app.ts`;
    change(abs);
    change(abs);
    change(abs);
    expect(reindexFile).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    // Flush serial queue microtasks
    await vi.runAllTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(reindexFile).toHaveBeenCalledTimes(1);
    expect(reindexFile).toHaveBeenCalledWith(
      "src/app.ts",
      abs,
      expect.any(String),
    );

    await handle.close();
  });

  it("serializes reindex work across distinct files (no concurrent ONNX storm)", async () => {
    vi.useFakeTimers();
    let active = 0;
    let peak = 0;
    const reindexFile = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => setTimeout(r, 20));
      active--;
    });
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
      sverkloConfig: {},
      reindexFile,
      index: vi.fn(async () => undefined),
      removeFile: vi.fn(),
    } as never;

    const root = "/tmp/sverklo-watcher-serial";
    const handle = startWatcher(indexer, root);
    const change = fake.handlers.change!;

    change(`${root}/src/a.ts`);
    change(`${root}/src/b.ts`);
    change(`${root}/src/c.ts`);

    await vi.advanceTimersByTimeAsync(500);
    // Drain debounce + serial queue delays
    await vi.advanceTimersByTimeAsync(200);
    await Promise.resolve();
    await Promise.resolve();

    expect(reindexFile).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);

    await handle.close();
  });

  it("close cancels pending debounce timers before they fire", async () => {
    vi.useFakeTimers();
    const reindexFile = vi.fn(async () => undefined);
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
      sverkloConfig: {},
      reindexFile,
      index: vi.fn(async () => undefined),
      removeFile: vi.fn(),
    } as never;

    const root = "/tmp/sverklo-watcher-cancel";
    const handle = startWatcher(indexer, root);
    fake.handlers.change!(`${root}/src/x.ts`);
    await handle.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reindexFile).not.toHaveBeenCalled();
  });

  it("emits watcher.failure on unlinkDir of the watched root (sverklo-c66.3)", async () => {
    const onFailure = vi.fn();
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
      sverkloConfig: {},
      reindexFile: vi.fn(async () => undefined),
      index: vi.fn(async () => undefined),
      removeFile: vi.fn(),
    } as never;

    const root = "/tmp/sverklo-watcher-root-gone";
    const handle = startWatcher(indexer, root, { onFailure });
    expect(fake.handlers.unlinkDir).toBeTypeOf("function");
    fake.handlers.unlinkDir!(root);

    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0]).toMatchObject({
      event: "watcher.failure",
      rootPath: root,
      reason: "unlinkDir",
    });
    expect(handle.getFailure()?.event).toBe("watcher.failure");

    // Sticky — second event does not re-fire the hook.
    fake.handlers.unlinkDir!(root);
    expect(onFailure).toHaveBeenCalledTimes(1);

    await handle.close();
  });

  it("emits watcher.failure on watcher error events", async () => {
    const onFailure = vi.fn();
    const indexer = {
      invalidateFreshnessCache: vi.fn(),
      sverkloConfig: {},
      reindexFile: vi.fn(async () => undefined),
      index: vi.fn(async () => undefined),
      removeFile: vi.fn(),
    } as never;

    const root = "/tmp/sverklo-watcher-err";
    const handle = startWatcher(indexer, root, { onFailure });
    fake.handlers.error!(new Error("ENOENT watch root"));
    expect(handle.getFailure()).toMatchObject({
      event: "watcher.failure",
      reason: "error",
      detail: "ENOENT watch root",
    });
    await handle.close();
  });
});
