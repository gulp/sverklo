/**
 * Initialization URL `?repo=` parsing for the native global HTTP owner.
 *
 * The full Streamable HTTP owner lives on `feat/native-streamable-http-owner`.
 * This module owns the selector surface for bead sverklo-c66.2 so MCP and HTTP
 * share one resolution path (`resolveRepoSelector`) and one error grammar.
 */

import { existsSync } from "node:fs";
import {
  type RepoTarget,
  type ResolveRepoDeps,
  type ResolveRepoResult,
} from "../registry/repo-target.js";
import { resolveRepoSelectorWithPolicy } from "../registry/worktree-policy.js";

export class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ParseDefaultRepoOptions {
  /** Injected for tests; production uses resolveRepoSelectorWithPolicy. */
  resolve?: (raw: string) => ResolveRepoResult;
  resolveDeps?: ResolveRepoDeps;
}

/**
 * Parse at most one non-empty `repo` query param into a RepoTarget.
 * Returns undefined when the param is absent (bare `/mcp` compatibility).
 */
export function parseDefaultRepo(
  requestUrl: URL,
  options: ParseDefaultRepoOptions = {},
): RepoTarget | undefined {
  const repoValues = requestUrl.searchParams.getAll("repo");
  if (repoValues.length === 0) return undefined;
  if (repoValues.length > 1) {
    throw new HttpRequestError(
      400,
      -32602,
      'Initialization URL must contain at most one "repo" parameter',
    );
  }
  const repo = repoValues[0];
  if (repo.trim().length === 0) {
    throw new HttpRequestError(
      400,
      -32602,
      'Initialization URL "repo" parameter must not be empty',
    );
  }

  const resolve =
    options.resolve ??
    ((raw: string) =>
      resolveRepoSelectorWithPolicy(raw, {
        ...options.resolveDeps,
        // Session init must not use a stale worktree enumeration, and must
        // refuse paths that vanished before git prune marked them prunable.
        bypassCache: true,
        pathExists: options.resolveDeps?.pathExists ?? existsSync,
      }));
  const result = resolve(repo);
  if (result.kind === "error") {
    throw new HttpRequestError(400, -32602, result.message);
  }
  return result.target;
}
