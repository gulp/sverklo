/**
 * Bounded embedding queue with cancel/shutdown boundaries (sverklo-1ht.4.1 + 4.3).
 *
 * Propagates AbortSignal and request deadlines through queue wait, provider
 * calls, and between batches. Shutdown stops admission, settles/cancels
 * work, and clears queue memory. Emits INDEX_CANCELLED or RESOURCE_DEADLINE.
 */

import { ResourceError } from "../utils/resource-errors.js";
import { ResourceBudget } from "../utils/resource-budget.js";

export interface EmbeddingQueueOptions {
  maxActiveJobs: number;
  maxItems: number;
  maxBytes: number;
  maxBatchItems: number;
  maxBatchBytes: number;
}

export interface EmbeddingQueueSnapshot {
  activeJobs: number;
  queuedJobs: number;
  queuedItems: number;
  queuedBytes: number;
  reservedItems: number;
  reservedBytes: number;
  shuttingDown: boolean;
}

export interface EmbeddingEnqueueOptions {
  signal?: AbortSignal;
  /** Absolute epoch ms; when reached, job fails with RESOURCE_DEADLINE. */
  deadlineAtMs?: number;
}

type Runner<T> = (batch: string[], signal: AbortSignal) => Promise<readonly T[]>;

interface Job<T> {
  texts: string[];
  bytes: number;
  run: Runner<T>;
  signal?: AbortSignal;
  deadlineAtMs?: number;
  resolve: (value: T[]) => void;
  reject: (reason: unknown) => void;
  result: T[];
  settled: boolean;
  /** Combined signal passed to the provider (job + shutdown + deadline). */
  combined: AbortController;
  onAbort?: () => void;
  deadlineTimer?: ReturnType<typeof setTimeout>;
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

function positiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function normalizeEnqueueOptions(
  signalOrOptions?: AbortSignal | EmbeddingEnqueueOptions
): EmbeddingEnqueueOptions {
  if (!signalOrOptions) return {};
  if (typeof AbortSignal !== "undefined" && signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions };
  }
  return signalOrOptions as EmbeddingEnqueueOptions;
}

/** FIFO scheduler that never partially admits an embedding request. */
export class EmbeddingQueue {
  readonly options: EmbeddingQueueOptions;
  private readonly jobs: Job<unknown>[] = [];
  private active = 0;
  private reservedItems = 0;
  private reservedBytes = 0;
  private queuedItems = 0;
  private queuedBytes = 0;
  private shuttingDown = false;
  private readonly shutdownController = new AbortController();
  private readonly drainWaiters: Array<() => void> = [];

  constructor(options: EmbeddingQueueOptions) {
    this.options = {
      maxActiveJobs: positiveInt(options.maxActiveJobs, "maxActiveJobs"),
      maxItems: positiveInt(options.maxItems, "maxItems"),
      maxBytes: positiveInt(options.maxBytes, "maxBytes"),
      maxBatchItems: positiveInt(options.maxBatchItems, "maxBatchItems"),
      maxBatchBytes: positiveInt(options.maxBatchBytes, "maxBatchBytes"),
    };
  }

  static fromBudget(budget: ResourceBudget, maxActiveJobs: number): EmbeddingQueue {
    return new EmbeddingQueue({
      maxActiveJobs,
      maxItems: budget.values.embedMaxItems,
      maxBytes: budget.values.embedMaxBytes,
      maxBatchItems: budget.values.embedMaxItems,
      maxBatchBytes: budget.values.embedMaxBytes,
    });
  }

  snapshot(): EmbeddingQueueSnapshot {
    return {
      activeJobs: this.active,
      queuedJobs: this.jobs.length,
      queuedItems: this.queuedItems,
      queuedBytes: this.queuedBytes,
      reservedItems: this.reservedItems,
      reservedBytes: this.reservedBytes,
      shuttingDown: this.shuttingDown,
    };
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Enqueue embedding work. Third argument may be an AbortSignal (legacy)
   * or {@link EmbeddingEnqueueOptions} with signal + deadline.
   */
  enqueue<T>(
    texts: readonly string[],
    run: Runner<T>,
    signalOrOptions?: AbortSignal | EmbeddingEnqueueOptions
  ): Promise<T[]> {
    const opts = normalizeEnqueueOptions(signalOrOptions);
    const input = [...texts];
    const bytes = input.reduce((sum, text) => sum + utf8Bytes(text), 0);
    if (input.length === 0) return Promise.resolve([]);
    if (this.shuttingDown) {
      return Promise.reject(this.cancelled("shutdown"));
    }
    if (opts.signal?.aborted) return Promise.reject(this.cancelled("signal"));
    if (
      opts.deadlineAtMs !== undefined &&
      Number.isFinite(opts.deadlineAtMs) &&
      Date.now() >= opts.deadlineAtMs
    ) {
      return Promise.reject(this.deadlineExceeded());
    }
    if (
      input.length > this.options.maxItems ||
      bytes > this.options.maxBytes ||
      input.some((text) => utf8Bytes(text) > this.options.maxBatchBytes)
    ) {
      return Promise.reject(
        new ResourceError("EMBED_QUEUE_FULL", {
          operation: "embedding_admission",
          details: { items: input.length, bytes, limits: this.options },
        })
      );
    }
    if (
      this.reservedItems + input.length > this.options.maxItems ||
      this.reservedBytes + bytes > this.options.maxBytes
    ) {
      return Promise.reject(
        new ResourceError("EMBED_QUEUE_FULL", {
          operation: "embedding_admission",
          details: {
            items: input.length,
            bytes,
            snapshot: this.snapshot(),
            limits: this.options,
          },
        })
      );
    }

    return new Promise<T[]>((resolve, reject) => {
      const combined = new AbortController();
      const job: Job<T> = {
        texts: input,
        bytes,
        run,
        signal: opts.signal,
        deadlineAtMs: opts.deadlineAtMs,
        resolve,
        reject,
        result: [],
        settled: false,
        combined,
      };

      const abortCombined = (reason: unknown) => {
        if (!combined.signal.aborted) combined.abort(reason);
      };

      if (opts.signal) {
        if (opts.signal.aborted) {
          abortCombined(opts.signal.reason);
        } else {
          const onAbort = () => {
            abortCombined(opts.signal!.reason);
            this.cancelQueuedJob(job, this.cancelled("signal"));
          };
          opts.signal.addEventListener("abort", onAbort, { once: true });
          job.onAbort = () => opts.signal!.removeEventListener("abort", onAbort);
        }
      }

      if (this.shutdownController.signal.aborted) {
        abortCombined(this.shutdownController.signal.reason);
      } else {
        this.shutdownController.signal.addEventListener(
          "abort",
          () => abortCombined(this.shutdownController.signal.reason),
          { once: true }
        );
      }

      if (
        opts.deadlineAtMs !== undefined &&
        Number.isFinite(opts.deadlineAtMs)
      ) {
        const ms = Math.max(0, opts.deadlineAtMs - Date.now());
        job.deadlineTimer = setTimeout(() => {
          abortCombined("deadline");
          this.cancelQueuedJob(job, this.deadlineExceeded());
        }, ms);
        // Don't keep the process alive solely for an idle deadline timer.
        job.deadlineTimer.unref?.();
      }

      this.jobs.push(job as Job<unknown>);
      this.reservedItems += input.length;
      this.reservedBytes += bytes;
      this.queuedItems += input.length;
      this.queuedBytes += bytes;
      this.pump();
    });
  }

  /**
   * Stop admitting work, cancel queued jobs, wait for active jobs to
   * finish or cancel at the next batch boundary, then clear memory.
   * Idempotent.
   */
  async shutdown(options: { timeoutMs?: number } = {}): Promise<void> {
    if (!this.shuttingDown) {
      this.shuttingDown = true;
      if (!this.shutdownController.signal.aborted) {
        this.shutdownController.abort("shutdown");
      }
      // Reject everything still waiting in the FIFO.
      while (this.jobs.length > 0) {
        const job = this.jobs.shift()!;
        this.queuedItems = Math.max(0, this.queuedItems - job.texts.length);
        this.queuedBytes = Math.max(0, this.queuedBytes - job.bytes);
        this.release(job);
        this.reject(job, this.cancelled("shutdown"));
      }
    }

    const timeoutMs = options.timeoutMs ?? 5_000;
    const started = Date.now();
    while (this.active > 0) {
      if (Date.now() - started >= timeoutMs) {
        throw new ResourceError("RESOURCE_DEADLINE", {
          operation: "embedding_queue_shutdown",
          message: "Embedding queue shutdown timed out while jobs were still active",
          details: { ...this.snapshot(), timeout_ms: timeoutMs },
        });
      }
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
        setTimeout(resolve, 25).unref?.();
      });
    }

    // Memory release: drop residual counters (jobs already cleared).
    this.jobs.length = 0;
    this.queuedItems = 0;
    this.queuedBytes = 0;
    this.reservedItems = 0;
    this.reservedBytes = 0;
  }

  private cancelQueuedJob<T>(job: Job<T>, error: ResourceError): void {
    if (job.settled) return;
    const idx = this.jobs.indexOf(job as Job<unknown>);
    if (idx < 0) return; // already running or removed
    this.jobs.splice(idx, 1);
    this.queuedItems = Math.max(0, this.queuedItems - job.texts.length);
    this.queuedBytes = Math.max(0, this.queuedBytes - job.bytes);
    this.release(job);
    this.reject(job, error);
  }

  private pump(): void {
    while (this.active < this.options.maxActiveJobs && this.jobs.length > 0) {
      const job = this.jobs.shift()!;
      this.queuedItems -= job.texts.length;
      this.queuedBytes -= job.bytes;
      if (this.shuttingDown || job.combined.signal.aborted || job.signal?.aborted) {
        this.release(job);
        this.reject(
          job,
          this.shuttingDown || job.combined.signal.reason === "shutdown"
            ? this.cancelled("shutdown")
            : job.combined.signal.reason === "deadline"
              ? this.deadlineExceeded()
              : this.cancelled("signal")
        );
        continue;
      }
      if (
        job.deadlineAtMs !== undefined &&
        Date.now() >= job.deadlineAtMs
      ) {
        this.release(job);
        this.reject(job, this.deadlineExceeded());
        continue;
      }
      this.active += 1;
      void this.run(job);
    }
  }

  private async run<T>(job: Job<T>): Promise<void> {
    try {
      for (let offset = 0; offset < job.texts.length; ) {
        this.throwIfStopped(job);
        const batch: string[] = [];
        let batchBytes = 0;
        while (
          offset < job.texts.length &&
          batch.length < this.options.maxBatchItems
        ) {
          const text = job.texts[offset];
          const size = utf8Bytes(text);
          if (batch.length > 0 && batchBytes + size > this.options.maxBatchBytes) {
            break;
          }
          batch.push(text);
          batchBytes += size;
          offset += 1;
        }
        const values = await job.run(batch, job.combined.signal);
        this.throwIfStopped(job);
        if (values.length !== batch.length) {
          throw new Error(
            `Embedding provider returned ${values.length} vectors for ${batch.length} inputs`
          );
        }
        job.result.push(...values);
      }
      this.release(job);
      this.resolve(job, job.result);
    } catch (error) {
      this.release(job);
      this.reject(job, error);
    } finally {
      this.active = Math.max(0, this.active - 1);
      for (const w of this.drainWaiters.splice(0)) w();
      this.pump();
    }
  }

  private throwIfStopped<T>(job: Job<T>): void {
    if (this.shuttingDown) throw this.cancelled("shutdown");
    if (job.signal?.aborted || job.combined.signal.aborted) {
      if (
        job.combined.signal.reason === "deadline" ||
        (job.deadlineAtMs !== undefined && Date.now() >= job.deadlineAtMs)
      ) {
        throw this.deadlineExceeded();
      }
      throw this.cancelled("signal");
    }
    if (job.deadlineAtMs !== undefined && Date.now() >= job.deadlineAtMs) {
      throw this.deadlineExceeded();
    }
  }

  private release<T>(job: Job<T>): void {
    this.reservedItems = Math.max(0, this.reservedItems - job.texts.length);
    this.reservedBytes = Math.max(0, this.reservedBytes - job.bytes);
  }

  private resolve<T>(job: Job<T>, value: T[]): void {
    if (job.settled) return;
    job.settled = true;
    this.cleanupJob(job);
    job.resolve(value);
  }

  private reject<T>(job: Job<T>, error: unknown): void {
    if (job.settled) return;
    job.settled = true;
    this.cleanupJob(job);
    job.reject(error);
  }

  private cleanupJob<T>(job: Job<T>): void {
    if (job.deadlineTimer) {
      clearTimeout(job.deadlineTimer);
      job.deadlineTimer = undefined;
    }
    job.onAbort?.();
    job.onAbort = undefined;
  }

  private cancelled(reason: string): ResourceError {
    return new ResourceError("INDEX_CANCELLED", {
      operation: "embedding_queue",
      details: { reason },
    });
  }

  private deadlineExceeded(): ResourceError {
    return new ResourceError("RESOURCE_DEADLINE", {
      operation: "embedding_queue",
      message: "Embedding job exceeded request deadline",
    });
  }
}
