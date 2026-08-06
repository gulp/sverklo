import { describe, expect, it } from "vitest";
import { ResourceError } from "../utils/resource-errors.js";
import { ResourceBudget } from "../utils/resource-budget.js";
import { EmbeddingQueue } from "./embedding-queue.js";

const options = {
  maxActiveJobs: 1,
  maxItems: 4,
  maxBytes: 20,
  maxBatchItems: 2,
  maxBatchBytes: 8,
};

describe("EmbeddingQueue", () => {
  it("splits work into bounded batches and drains FIFO", async () => {
    const queue = new EmbeddingQueue(options);
    const calls: string[][] = [];
    const run = async (batch: string[]) => {
      calls.push(batch);
      return batch.map((text) => text.length);
    };

    await expect(queue.enqueue(["one", "two", "three"], run)).resolves.toEqual([3, 3, 5]);
    expect(calls).toEqual([["one", "two"], ["three"]]);
    expect(queue.snapshot()).toEqual({
      activeJobs: 0,
      queuedJobs: 0,
      queuedItems: 0,
      queuedBytes: 0,
      reservedItems: 0,
      reservedBytes: 0,
      shuttingDown: false,
    });
  });

  it("limits active jobs and preserves producer order", async () => {
    const queue = new EmbeddingQueue({ ...options, maxActiveJobs: 1 });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = queue.enqueue(["a"], async (batch) => {
      order.push(batch[0]);
      await gate;
      return batch;
    });
    const second = queue.enqueue(["b"], async (batch) => {
      order.push(batch[0]);
      return batch;
    });
    expect(queue.snapshot()).toMatchObject({
      activeJobs: 1,
      queuedJobs: 1,
      queuedItems: 1,
      reservedItems: 2,
    });
    release();
    await expect(first).resolves.toEqual(["a"]);
    await expect(second).resolves.toEqual(["b"]);
    expect(order).toEqual(["a", "b"]);
  });

  it("rejects atomically at item or byte boundaries", async () => {
    const queue = new EmbeddingQueue(options);
    await expect(queue.enqueue(["12345"], async (batch) => batch)).resolves.toEqual([
      "12345",
    ]);
    await expect(queue.enqueue(["123456789"], async (batch) => batch)).rejects.toMatchObject({
      code: "EMBED_QUEUE_FULL",
    });
    expect(queue.snapshot()).toMatchObject({
      queuedItems: 0,
      queuedBytes: 0,
      reservedItems: 0,
      reservedBytes: 0,
    });
  });

  it("rejects cancellation before admission and during batching", async () => {
    const queue = new EmbeddingQueue(options);
    const before = new AbortController();
    before.abort();
    await expect(
      queue.enqueue(["a"], async (batch) => batch, before.signal)
    ).rejects.toMatchObject({ code: "INDEX_CANCELLED" });

    const during = new AbortController();
    await expect(
      queue.enqueue(
        ["a", "b"],
        async (batch, signal) => {
          during.abort();
          expect(signal.aborted).toBe(true);
          return batch;
        },
        during.signal
      )
    ).rejects.toBeInstanceOf(ResourceError);
  });

  it("does not accept a provider result with the wrong cardinality", async () => {
    const queue = new EmbeddingQueue(options);
    await expect(queue.enqueue(["a"], async () => [])).rejects.toThrow(
      /returned 0 vectors for 1 inputs/
    );
  });

  it("can be constructed from the shared validated budget", () => {
    const budget = new ResourceBudget({
      mode: "bounded",
      maxResidentIndexers: 1,
      sqliteCacheMb: 16,
      embedMaxItems: 2,
      embedMaxBytes: 9,
      retrievalMaxCandidates: 3,
      allowUnbounded: false,
    });
    const queue = EmbeddingQueue.fromBudget(budget, 1);
    expect(queue.options).toMatchObject({
      maxItems: 2,
      maxBytes: 9,
      maxBatchItems: 2,
      maxBatchBytes: 9,
    });
  });
});

describe("EmbeddingQueue cancel / shutdown / deadline (sverklo-1ht.4.3)", () => {
  it("cancels a queued job when AbortSignal fires before it starts", async () => {
    const queue = new EmbeddingQueue({ ...options, maxActiveJobs: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = queue.enqueue(["hold"], async (batch) => {
      await gate;
      return batch;
    });
    const ac = new AbortController();
    const second = queue.enqueue(["queued"], async (batch) => batch, ac.signal);
    expect(queue.snapshot().queuedJobs).toBe(1);
    ac.abort();
    await expect(second).rejects.toMatchObject({ code: "INDEX_CANCELLED" });
    release();
    await expect(first).resolves.toEqual(["hold"]);
    expect(queue.snapshot()).toMatchObject({
      activeJobs: 0,
      queuedJobs: 0,
      reservedItems: 0,
    });
  });

  it("emits RESOURCE_DEADLINE when the deadline elapses mid-job", async () => {
    const queue = new EmbeddingQueue({ ...options, maxBatchItems: 1 });
    const deadlineAtMs = Date.now() + 30;
    await expect(
      queue.enqueue(
        ["a", "b", "c"],
        async (batch) => {
          await new Promise((r) => setTimeout(r, 40));
          return batch;
        },
        { deadlineAtMs }
      )
    ).rejects.toMatchObject({ code: "RESOURCE_DEADLINE" });
  });

  it("shutdown rejects queued work, stops admission, and clears memory", async () => {
    const queue = new EmbeddingQueue({ ...options, maxActiveJobs: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = queue.enqueue(["active"], async (batch, signal) => {
      await gate;
      if (signal.aborted) throw new ResourceError("INDEX_CANCELLED", { operation: "test" });
      return batch;
    });
    const queued = queue.enqueue(["queued"], async (batch) => batch);
    expect(queue.snapshot().queuedJobs).toBe(1);

    const shuttingDown = queue.shutdown({ timeoutMs: 2000 });
    await expect(queued).rejects.toMatchObject({ code: "INDEX_CANCELLED" });
    expect(queue.isShuttingDown).toBe(true);
    await expect(
      queue.enqueue(["late"], async (batch) => batch)
    ).rejects.toMatchObject({ code: "INDEX_CANCELLED" });

    release();
    // Active job sees shutdown abort on combined signal at next check /
    // completion path; either settles ok or cancelled — must not hang.
    await Promise.race([
      active.then(
        () => undefined,
        () => undefined
      ),
      shuttingDown,
    ]);
    await shuttingDown;
    expect(queue.snapshot()).toMatchObject({
      activeJobs: 0,
      queuedJobs: 0,
      queuedItems: 0,
      reservedItems: 0,
      reservedBytes: 0,
      shuttingDown: true,
    });
  });

  it("shutdown is idempotent", async () => {
    const queue = new EmbeddingQueue(options);
    await queue.shutdown();
    await queue.shutdown();
    expect(queue.snapshot().shuttingDown).toBe(true);
  });
});
