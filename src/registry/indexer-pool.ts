import { Indexer } from "../indexer/indexer.js";
import { startWatcher, type Watcher } from "../indexer/watcher.js";
import { getProjectConfig } from "../utils/config.js";
import { getRegistry, type RegistryEntry } from "./registry.js";
import { log, logError } from "../utils/logger.js";

interface RepositoryRuntime {
  readonly indexer: Indexer;
  readonly watcher: Watcher;
  initialIndexFailure?: unknown;
  startupFailure?: unknown;
  initialization: Promise<void>;
  mutationTail: Promise<void>;
}

/**
 * Manages multiple Indexer instances (one per registered repo).
 * Indexers are lazily created on first access and cached for reuse.
 */
export class IndexerPool {
  private repositories: Map<string, RepositoryRuntime> = new Map();
  private closing = false;
  private closePromise?: Promise<void>;

  private enqueueMutation<T>(
    repository: RepositoryRuntime,
    work: () => Promise<T> | T,
  ): Promise<T> {
    const next = repository.mutationTail.then(work, work);
    repository.mutationTail = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Get an Indexer for the given repo name.
   *
   * - If repoName is provided, resolves that specific repo from the registry.
   * - If repoName is omitted and exactly one repo is registered, uses that one.
   * - If repoName is omitted and multiple repos exist, throws with guidance.
   */
  getIndexer(repoName?: string): Indexer {
    if (this.closing) {
      throw new Error("Indexer pool is closing");
    }
    const repos = getRegistry();
    const repoNames = Object.keys(repos);

    let resolved: string;
    let entry: RegistryEntry;

    if (repoName) {
      if (!repos[repoName]) {
        const available = repoNames.join(", ") || "(none)";
        throw new Error(
          `Repository "${repoName}" not found in registry. ` +
          `Available repos: ${available}. Use sverklo_list_repos to see all.`
        );
      }
      resolved = repoName;
      entry = repos[repoName];
    } else if (repoNames.length === 1) {
      resolved = repoNames[0];
      entry = repos[resolved];
    } else if (repoNames.length === 0) {
      throw new Error(
        "No repositories registered. Run `sverklo init` in a project or " +
        "`sverklo register <path>` to add one."
      );
    } else {
      throw new Error(
        `Multiple repositories registered (${repoNames.join(", ")}). ` +
        `Please specify which repo with the "repo" parameter. ` +
        `Use sverklo_list_repos to see all registered repos.`
      );
    }

    // Return cached indexer if available
    const cached = this.repositories.get(resolved);
    if (cached) {
      return cached.indexer;
    }

    // Lazy-create the indexer
    log(`[pool] Creating indexer for repo "${resolved}" at ${entry.path}`);
    const config = getProjectConfig(entry.path);
    const indexer = new Indexer(config);
    let repository!: RepositoryRuntime;
    let watcher: Watcher;
    try {
      watcher = startWatcher(
        indexer,
        entry.path,
        (work) => this.enqueueMutation(repository, work),
      );
    } catch (error) {
      try {
        indexer.close();
      } catch (closeError) {
        throw new AggregateError(
          [error, closeError],
          `Failed to start repository "${resolved}"`,
        );
      }
      throw error;
    }
    repository = {
      indexer,
      watcher,
      initialization: Promise.resolve(),
      mutationTail: Promise.resolve(),
    };
    this.repositories.set(resolved, repository);

    // Start background indexing
    const initialIndex = this.enqueueMutation(repository, () => indexer.index());
    const indexed = initialIndex.catch((err) => {
      repository.initialIndexFailure = err;
      logError(`[pool] Indexing failed for "${resolved}"`, err);
    });
    repository.initialization = Promise.all([indexed, watcher.ready])
      .then(() => undefined)
      .catch((err) => {
        repository.startupFailure = err;
        logError(`[pool] Repository startup failed for "${resolved}"`, err);
      });

    return indexer;
  }

  runMutation<T>(
    repoName: string | undefined,
    work: (indexer: Indexer) => Promise<T> | T,
  ): Promise<T> {
    this.getIndexer(repoName);
    const resolved = this.resolveRepoName(repoName);
    const repository = this.repositories.get(resolved)!;
    return this.enqueueMutation(repository, () => work(repository.indexer));
  }

  /**
   * Wait for initial indexing and watcher startup to complete.
   * Returns immediately if the indexer hasn't been created yet (lazy).
   */
  async waitForIndex(repoName?: string): Promise<void> {
    const repos = getRegistry();
    const repoNames = Object.keys(repos);

    let resolved: string;
    if (repoName) {
      resolved = repoName;
    } else if (repoNames.length === 1) {
      resolved = repoNames[0];
    } else {
      // If multiple repos and no name specified, getIndexer will throw.
      // Let it handle the error.
      return;
    }

    const repository = this.repositories.get(resolved);
    if (repository) {
      await repository.initialization;
      if (repository.watcher.failure !== undefined) {
        throw new Error(
          `File watcher failed for repository "${resolved}"`,
          { cause: repository.watcher.failure },
        );
      }
      if (repository.initialIndexFailure !== undefined) {
        throw new Error(
          `Initial indexing failed for repository "${resolved}"`,
          { cause: repository.initialIndexFailure },
        );
      }
      if (repository.startupFailure !== undefined) {
        throw new Error(
          `Repository startup failed for "${resolved}"`,
          { cause: repository.startupFailure },
        );
      }
    }
  }

  listRepos(): string[] {
    return Object.keys(getRegistry());
  }

  private resolveRepoName(repoName?: string): string {
    if (repoName) return repoName;
    const repoNames = Object.keys(getRegistry());
    if (repoNames.length === 1) return repoNames[0];
    throw new Error("Cannot resolve repository name");
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      const errors: unknown[] = [];
      const watcherResults = await Promise.allSettled(
        Array.from(
          this.repositories.values(),
          ({ watcher }) => watcher.close(),
        ),
      );
      for (const result of watcherResults) {
        if (result.status === "rejected") errors.push(result.reason);
      }

      const mutationResults = await Promise.allSettled(
        Array.from(
          this.repositories.values(),
          ({ mutationTail }) => mutationTail,
        ),
      );
      for (const result of mutationResults) {
        if (result.status === "rejected") errors.push(result.reason);
      }

      for (const [name, { indexer }] of this.repositories) {
        log(`[pool] Closing indexer for "${name}"`);
        try {
          indexer.close();
        } catch (error) {
          errors.push(error);
        }
      }
      this.repositories.clear();

      if (errors.length > 0) {
        throw new AggregateError(errors, "Failed to close indexer pool");
      }
    })();
    return this.closePromise;
  }
}
