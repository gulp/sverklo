import { Indexer } from "../indexer/indexer.js";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { getProjectConfig } from "../utils/config.js";
import { getRegistry, type RegistryEntry } from "./registry.js";
import { WorktreeGoneError, type RepoTarget } from "./repo-target.js";
import {
  IndexerPoolEntry,
  type IndexerLease,
} from "./indexer-lease.js";
import {
  startWatcher,
  type StartWatcherOptions,
  type WatcherHandle,
} from "../indexer/watcher.js";
import { log, logError } from "../utils/logger.js";
import {
  loadResourceConfig,
  type ResourceConfig,
} from "../utils/resource-config.js";
import { ResourceBudget } from "../utils/resource-budget.js";
import { ResourceError } from "../utils/resource-errors.js";
import {
  incrementLifecycleCounter,
  observeLifecycleMetric,
  currentLifecycle,
} from "../telemetry/lifecycle.js";
import {
  recordResourceFailure,
  setResourceRuntimeSnapshot,
} from "../telemetry/resource-diagnostics.js";
import {
  formatPathDiagKey,
  redactAbsolutePathsForLog,
} from "./worktree-policy.js";

interface PoolSlot {
  entry: IndexerPoolEntry;
  indexer: Indexer;
  indexPromise: Promise<void>;
  /** Present when this resident was admitted via a worktree selector. */
  worktree?: { repo: string; selector: string; path: string };
  /** Worktree-backed slots own a filesystem watcher (sverklo-c66.3). */
  watcher?: WatcherHandle;
}


export type PoolCreateWatcher = (
  indexer: Indexer,
  rootPath: string,
  options: StartWatcherOptions,
) => WatcherHandle | null;

export interface IndexerPoolOptions {
  /** Validated resource config; defaults to loadResourceConfig(). */
  resourceConfig?: ResourceConfig;
  /** Injected clock for LRU ordering in tests. */
  now?: () => number;
  /** Injected existence check (tests / worktree liveness). */
  pathExists?: (path: string) => boolean;
  /**
   * Factory for worktree watchers. Defaults to `startWatcher`.
   * Tests inject a counter / no-op to assert open/close without chokidar.
   */
  createWatcher?: PoolCreateWatcher;
}

/**
 * Manages multiple Indexer instances (one per live repository path).
 * Indexers are lazily created on first access and cached for reuse.
 * Registry names are aliases; canonical paths are identities (sverklo-9wj).
 * Worktree selectors arrive as RepoTarget with the worktree path (c66.2).
 * Resident count is capped at maxResidentIndexers with idle LRU eviction (1ht.3.2).
 */
export class IndexerPool {
  private readonly slots = new Map<string, PoolSlot>();
  private readonly budget: ResourceBudget;
  private readonly maxResident: number;
  private readonly now: () => number;
  /** Sticky WORKTREE_GONE errors keyed by worktree path (survives eviction). */
  private readonly stickyWorktreeGone = new Map<string, WorktreeGoneError>();
  private readonly pathExists: (path: string) => boolean;
  private readonly createWatcher: PoolCreateWatcher;

  constructor(options: IndexerPoolOptions = {}) {
    const resourceConfig = options.resourceConfig ?? loadResourceConfig();
    this.budget = new ResourceBudget(resourceConfig);
    this.maxResident = resourceConfig.maxResidentIndexers;
    this.now = options.now ?? Date.now;
    this.pathExists = options.pathExists ?? existsSync;
    this.createWatcher = options.createWatcher ?? startWatcher;
  }

  /**
   * Resolve the user-facing registry selector once and derive the identity
   * used by the on-disk index. Registry names are aliases; canonical paths
   * are identities. Keeping this in one method prevents getIndexer() and
   * waitForIndex() from disagreeing about the selected repository.
   */
  private resolveRepository(repoName?: string): {
    key: string;
    name: string;
    entry: RegistryEntry;
  } {
    const repos = getRegistry();
    const repoNames = Object.keys(repos);

    let name: string;
    if (repoName) {
      if (!repos[repoName]) {
        const available = repoNames.join(", ") || "(none)";
        throw new Error(
          `Repository "${repoName}" not found in registry. ` +
            `Available repos: ${available}. Use sverklo_list_repos to see all.`,
        );
      }
      name = repoName;
    } else if (repoNames.length === 1) {
      name = repoNames[0];
    } else if (repoNames.length === 0) {
      throw new Error(
        "No repositories registered. Run `sverklo init` in a project or " +
          "`sverklo register <path>` to add one.",
      );
    } else {
      throw new Error(
        `Multiple repositories registered (${repoNames.join(", ")}). ` +
          `Please specify which repo with the "repo" parameter. ` +
          `Use sverklo_list_repos to see all registered repos.`,
      );
    }

    const entry = repos[name];
    return { key: canonicalPath(entry.path), name, entry };
  }

  private resolveTarget(repo?: string | RepoTarget): {
    key: string;
    name: string;
    rootPath: string;
  } {
    if (repo && typeof repo === "object") {
      return {
        key: repo.path,
        name: repo.worktree ? `${repo.repo}@${repo.worktree}` : repo.repo,
        rootPath: repo.path,
      };
    }
    const { key, name, entry } = this.resolveRepository(repo);
    return { key, name, rootPath: entry.path };
  }

  private publishRuntime(): void {
    let leaseCount = 0;
    for (const slot of this.slots.values()) {
      leaseCount += slot.entry.getLeaseCount();
    }
    setResourceRuntimeSnapshot({
      residentIndexers: this.slots.size,
      leaseCount,
    });
  }

  /** Idle slots ordered least-recently-used first. */
  private idleLru(): PoolSlot[] {
    return [...this.slots.values()]
      .filter(
        (s) =>
          s.entry.getState() === "idle" && s.entry.getLeaseCount() === 0,
      )
      .sort(
        (a, b) =>
          a.entry.getSnapshot().lastUsedAtMs -
          b.entry.getSnapshot().lastUsedAtMs,
      );
  }

  /**
   * Evict one idle slot. Caller must ensure the slot is idle and unleased.
   * Target: complete within 2s when resources are available (close is sync).
   */
  private closeWatcher(slot: PoolSlot): void {
    if (!slot.watcher) return;
    const watcher = slot.watcher;
    slot.watcher = undefined;
    void watcher.close().catch((err) => {
      logError(
        `[pool] Watcher close failed for "${formatPathDiagKey(slot.entry.repoKey)}"`,
        sanitizePoolError(err),
      );
    });
  }

  private closeSlot(slot: PoolSlot, reason: string): void {
    this.closeWatcher(slot);
    try {
      slot.indexer.close();
      slot.entry.close();
    } catch (err) {
      slot.entry.markFailed(reason);
      logError(
        `[pool] Close failed for "${formatPathDiagKey(slot.entry.repoKey)}"`,
        sanitizePoolError(err),
      );
      throw err;
    }
  }

  private evictSlot(slot: PoolSlot, reason: string): void {
    const key = slot.entry.repoKey;
    const started = this.now();
    slot.entry.beginEviction();
    try {
      this.closeSlot(slot, "eviction_failed");
    } catch (err) {
      throw err;
    } finally {
      this.slots.delete(key);
      this.budget.releaseLease(key);
      const durationMs = Math.max(0, this.now() - started);
      incrementLifecycleCounter("evictions");
      observeLifecycleMetric("indexer_pool_eviction_duration_ms", durationMs);
      currentLifecycle()?.span("eviction", {
        durationMs,
        attrs: { reason },
      });
      log(
        `[pool] Evicted indexer "${key}" reason=${reason} duration_ms=${durationMs}`,
      );
      this.publishRuntime();
    }
  }

  /** Free one resident slot or throw POOL_CAPACITY. */
  private ensureCapacity(): void {
    if (this.slots.size < this.maxResident) return;

    const idle = this.idleLru();
    if (idle.length === 0) {
      recordResourceFailure("POOL_CAPACITY", "pool_admit");
      throw new ResourceError("POOL_CAPACITY", {
        operation: "pool_admit",
        message:
          "No eligible indexer could be admitted before the deadline " +
          `(resident=${this.slots.size}, max=${this.maxResident}, all leased)`,
        details: {
          resident: this.slots.size,
          max: this.maxResident,
          leaseOwners: this.budget.snapshot().leaseOwners,
        },
      });
    }
    this.evictSlot(idle[0], "capacity");
  }

  private createSlot(
    key: string,
    name: string,
    worktree?: PoolSlot["worktree"],
  ): PoolSlot {
    this.ensureCapacity();
    this.budget.acquireLease(key);
    // If Indexer/config construction throws before the slot is resident,
    // release the admission lease so capacity does not leak (sverklo-joi).
    let admitted = false;
    try {
      log(`[pool] Creating indexer for repo "${name}" at ${formatPathDiagKey(key)}`);
      const entry = new IndexerPoolEntry({
        repoKey: key,
        now: this.now,
      });
      const config = getProjectConfig(key);
      const indexer = new Indexer(config, { lockMode: "owner" });
      // Preserve rejection so waitForIndex / waitForIndexReady can distinguish
      // a failed cold index from success (no silent swallow).
      const indexPromise = indexer.index().catch((err) => {
        logError(`[pool] Indexing failed for "${name}"`, err);
        entry.markFailed("index_failed");
        throw err;
      });
      // Keep rejection visible to waitForIndex awaiters, but avoid an
      // unhandledRejection window before the first waiter attaches.
      void indexPromise.catch(() => undefined);
      const slot: PoolSlot = { entry, indexer, indexPromise, worktree };
      this.slots.set(key, slot);
      admitted = true;
      if (worktree) {
        try {
          const watcher = this.createWatcher(indexer, key, {
            onFailure: () => {
              this.markPathGone(key, {
                selector: worktree.selector,
                repo: worktree.repo,
              });
            },
          });
          if (watcher) slot.watcher = watcher;
        } catch (err) {
          logError(`[pool] Watcher start failed for "${name}"`, err);
        }
      }
      this.publishRuntime();
      return slot;
    } finally {
      if (!admitted) {
        this.budget.releaseLease(key);
        this.publishRuntime();
      }
    }
  }

  /**
   * When a worktree-backed path vanishes, fail sticky and never open the
   * parent registry path under the same request (sverklo-c66.3).
   */
  private failWorktreeGone(target: RepoTarget): never {
    const selector = target.worktree
      ? `${target.repo}@${target.worktree}`
      : target.repo;
    const err =
      this.stickyWorktreeGone.get(target.path) ??
      new WorktreeGoneError(selector, target.path);
    this.stickyWorktreeGone.set(target.path, err);
    const existing = this.slots.get(target.path);
    if (existing) {
      try {
        existing.entry.markFailed("worktree_gone");
        this.closeSlot(existing, "worktree_gone");
      } catch (closeErr) {
        logError(
          `[pool] Close after worktree gone for "${formatPathDiagKey(target.path)}"`,
          sanitizePoolError(closeErr),
        );
      }
      this.slots.delete(target.path);
      this.budget.releaseLease(target.path);
      this.publishRuntime();
    }
    throw err;
  }

  private getOrCreateSlot(repo?: string | RepoTarget): PoolSlot {
    const { key, name } = this.resolveTarget(repo);
    const worktreeMeta =
      repo && typeof repo === "object" && repo.worktree
        ? {
            repo: repo.repo,
            selector: `${repo.repo}@${repo.worktree}`,
            path: repo.path,
          }
        : undefined;

    if (worktreeMeta) {
      const sticky = this.stickyWorktreeGone.get(key);
      if (sticky) {
        // Sticky until clearWorktreeGone() — do not auto-clear on pathExists
        // (replace-at-same-path must not silently reuse a gone session).
        throw sticky;
      }
      if (!this.pathExists(key)) {
        this.failWorktreeGone(repo as RepoTarget);
      }
    }

    const existing = this.slots.get(key);
    if (existing) {
      if (existing.worktree && !this.pathExists(existing.worktree.path)) {
        const wtSel = existing.worktree.selector.includes("@")
          ? existing.worktree.selector.slice(
              existing.worktree.selector.indexOf("@") + 1,
            )
          : existing.worktree.selector;
        this.failWorktreeGone({
          repo: existing.worktree.repo,
          worktree: wtSel,
          path: existing.worktree.path,
        });
      }
      existing.entry.assertUsable();
      return existing;
    }
    return this.createSlot(key, name, worktreeMeta);
  }

  /**
   * Admit (and maybe create) an indexer, acquire a lease, run `fn`, always
   * release. Preferred request path — satisfies the finally-release invariant.
   */
  async withIndexer<T>(
    repo: string | RepoTarget | undefined,
    fn: (indexer: Indexer, lease: IndexerLease) => Promise<T> | T,
  ): Promise<T> {
    const slot = this.getOrCreateSlot(repo);
    const lease = slot.entry.acquireLease();
    this.publishRuntime();
    currentLifecycle()?.span("indexer_acquire", {
      attrs: { resident: this.slots.size },
    });
    try {
      return await fn(slot.indexer, lease);
    } finally {
      lease.release();
      currentLifecycle()?.span("indexer_release", {
        attrs: { resident: this.slots.size },
      });
      this.publishRuntime();
    }
  }

  /**
   * Get an Indexer for the given repo name or resolved RepoTarget.
   *
   * Does not hold a lease across the return — safe only for sync identity
   * checks or when followed immediately by withIndexer. Prefer withIndexer
   * for any awaited tool work.
   */
  getIndexer(repo?: string | RepoTarget): Indexer {
    const slot = this.getOrCreateSlot(repo);
    // Touch LRU without retaining a lease for the caller.
    const lease = slot.entry.acquireLease();
    lease.release();
    this.publishRuntime();
    return slot.indexer;
  }

  /**
   * Wait for the indexer's initial indexing to complete.
   * Returns immediately if the indexer hasn't been created yet (lazy).
   */
  async waitForIndex(repo?: string | RepoTarget): Promise<void> {
    const { key } = this.resolveTarget(repo);
    const slot = this.slots.get(key);
    if (slot) await slot.indexPromise;
  }

  /** Resident indexer count (for tests / diagnostics). */
  residentCount(): number {
    return this.slots.size;
  }

  /** Open worktree watchers (for tests / diagnostics). */
  watcherCount(): number {
    let n = 0;
    for (const slot of this.slots.values()) {
      if (slot.watcher) n += 1;
    }
    return n;
  }

  /**
   * Sticky-fail a worktree-backed path after watcher.failure / explicit
   * disappearance. Idempotent. Bare (non-worktree) paths are closed and
   * dropped without sticky WorktreeGoneError.
   */
  markPathGone(path: string, opts: { selector?: string; repo?: string } = {}): void {
    const key = canonicalPath(path);
    const slot = this.slots.get(key);
    if (slot?.worktree) {
      const selector = opts.selector ?? slot.worktree.selector;
      const err =
        this.stickyWorktreeGone.get(key) ??
        new WorktreeGoneError(selector, slot.worktree.path);
      this.stickyWorktreeGone.set(key, err);
    }
    if (slot) {
      try {
        slot.entry.markFailed(slot.worktree ? "worktree_gone" : "path_gone");
        this.closeSlot(slot, slot.worktree ? "worktree_gone" : "path_gone");
      } catch (closeErr) {
        logError(
          `[pool] Close after path gone for "${formatPathDiagKey(key)}"`,
          sanitizePoolError(closeErr),
        );
      }
      this.slots.delete(key);
      this.budget.releaseLease(key);
      this.publishRuntime();
    }
  }

  /**
   * Clear sticky WORKTREE_GONE after a fresh resolve / intentional re-add.
   * Callers must re-resolve the selector; do not reuse a stale RepoTarget
   * from before the disappearance (sverklo-c66.3 / CalmSeal).
   */
  clearWorktreeGone(path: string): void {
    this.stickyWorktreeGone.delete(canonicalPath(path));
  }

  listRepos(): string[] {
    return Object.keys(getRegistry());
  }

  /** Idempotent pool shutdown — worktree and bare slots share this path. */
  close(): void {
    for (const [key, slot] of [...this.slots.entries()]) {
      log(`[pool] Closing indexer for "${formatPathDiagKey(key)}"`);
      try {
        this.closeSlot(slot, "pool_close");
      } catch (err) {
        logError(
          `[pool] Close failed for "${formatPathDiagKey(key)}"`,
          sanitizePoolError(err),
        );
      }
      this.slots.delete(key);
      this.budget.releaseLease(key);
    }
    this.stickyWorktreeGone.clear();
    this.publishRuntime();
  }
}

/** Never let absolute paths escape through Error.message into always-on stderr. */
function sanitizePoolError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const scrubbed = redactAbsolutePathsForLog(err.message);
  if (scrubbed === err.message) return err;
  const copy = new Error(scrubbed);
  copy.name = err.name;
  copy.stack = err.stack;
  return copy;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    // Registration normally points at an existing project. Resolve the
    // fallback deterministically so a missing path still has one identity
    // until the caller receives the eventual indexer error.
    return resolve(path);
  }
}
